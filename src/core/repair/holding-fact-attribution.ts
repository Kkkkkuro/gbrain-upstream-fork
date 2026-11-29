import type { GBrainConfig } from '../config.ts';
import type { BrainEngine, FactAttribution } from '../engine.ts';
import { isHoldingSlug } from '../facts-fence.ts';
import { planFactsFenceRewrite } from '../facts/fence-fact-append.ts';
import { opError } from '../ops/contract.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { withTrustKeep } from '../persistence/context.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { digest } from '../persistence/digest.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { preparePageMutation } from '../persistence/page-prepare.ts';
import { maintenancePreflight, maintenanceRequestId, readFacts, submitMaintenanceIntent, type FactSnapshot } from '../persistence/prepared-maintenance.ts';

export const HOLDING_FACT_ATTRIBUTION = 'managed_maintenance_holding_fact_attribution';

type Selection = {
  sourceId: string;
  slug: string;
  ids: number[];
  attributedTo: FactAttribution;
  evidence: string;
};

type Change = { id: number; rowNum: number; prior: FactAttribution | null; factHash: string };
type Intent = {
  kind: typeof HOLDING_FACT_ATTRIBUTION;
  expected_revision: string;
  attributed_to: FactAttribution;
  evidence: string;
  changes: Change[];
};

function inputError(message: string) {
  return opError('invalid_params', message, 'Choose the affected active fact IDs on one holding page, with the verified speaker and source evidence.');
}

function changed(message: string) {
  return opError('revision_conflict', message, 'Preview the repair again against the current facts and page revision.');
}

async function holdingPage(engine: BrainEngine, sourceId: string, slug: string): Promise<PageSnapshot> {
  if (!isHoldingSlug(slug)) throw inputError('The page is not a facts holding page.');
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  if (!snapshot || !snapshot.revision) throw inputError('The holding page has no current revision.');
  return snapshot;
}

function planChange(fact: FactSnapshot, slug: string): Change {
  if (fact.value.source_markdown_slug !== slug || fact.value.expired_at !== null || fact.value.superseded_by !== null || fact.value.row_num === null) {
    throw inputError(`Fact #${fact.id} is not an active row of the selected holding page.`);
  }
  const rowNum = Number(fact.value.row_num);
  const prior = fact.value.attributed_to as FactAttribution | null;
  return { id: fact.id, rowNum, prior, factHash: digest(fact.value) };
}

export async function previewHoldingFactAttribution(engine: BrainEngine, selection: Selection) {
  const { sourceId, slug, ids, attributedTo, evidence } = selection;
  if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw inputError('Supply distinct fact IDs.');
  }
  if (!['user', 'assistant', 'other'].includes(attributedTo) || !evidence.trim()) {
    throw inputError('A recognized speaker and evidence are required.');
  }
  const snapshot = await holdingPage(engine, sourceId, slug);
  const facts = await readFacts(engine, sourceId, ids);
  if (facts.length !== ids.length) throw inputError('Some selected fact IDs are absent from the named source.');
  const changes = facts.map(fact => planChange(fact, slug)).filter(change => change.prior !== attributedTo);
  const intent: Intent = { kind: HOLDING_FACT_ATTRIBUTION, expected_revision: snapshot.revision!, attributed_to: attributedTo, evidence, changes };
  const preview_hash = digest({ sourceId, slug, intent });
  const request_id = changes.length ? maintenanceRequestId({ operation: HOLDING_FACT_ATTRIBUTION, preview_hash }) : null;
  return { preview_hash, request_id, intent };
}

export async function applyHoldingFactAttribution(engine: BrainEngine, selection: Selection, expectedHash: string) {
  const { preview_hash, request_id, intent } = await previewHoldingFactAttribution(engine, selection);
  if (preview_hash !== expectedHash) throw changed('The facts or evidence changed after preview.');
  if (!intent.changes.length) return { status: 'unchanged', corrected_fact_ids: [] };
  const authority = await maintenancePreflight(engine, selection.sourceId);
  if (!authority) throw trustedCliRequired('This repair requires the holding page’s managed writer.');
  const receipt = await submitMaintenanceIntent(engine, authority, selection.slug, intent, request_id!);
  return { ...receipt, request_id };
}

export async function prepareHoldingFactAttribution(engine: BrainEngine, row: WriteRequest, config: GBrainConfig): Promise<PreparedMutation> {
  const intent = row.intent as Intent;
  const snapshot = await holdingPage(engine, row.source_id, row.slug);
  if (snapshot.revision !== intent.expected_revision) throw changed('The holding page changed after preview.');
  const ids = intent.changes.map(change => change.id);
  const pinned = await readFacts(engine, row.source_id, ids);
  const current = pinned.map(fact => planChange(fact, row.slug));
  if (digest(current) !== digest(intent.changes)) throw changed('A selected fact changed after preview.');

  const positions = new Map(current.map((change, index) => [change.rowNum, pinned[index]!]));
  const rewritten = await planFactsFenceRewrite(engine, row.source_id, row.slug, 'fact attribution repair', {
    matches: fact => positions.has(fact.rowNum),
    rewrite: facts => {
      for (const [rowNum, fact] of positions) {
        const cell = facts.find(cell => cell.rowNum === rowNum);
        if (!cell?.active || cell.claim !== fact.value.fact || cell.visibility !== fact.value.visibility || (cell.attributedTo ?? null) !== fact.value.attributed_to) {
          throw changed(`Fact #${fact.id} and its holding-page row disagree.`);
        }
      }
      return facts.map(fact => positions.has(fact.rowNum) ? { ...fact, attributedTo: intent.attributed_to } : fact);
    },
  });
  if (!rewritten || rewritten.snapshot.revision !== snapshot.revision) throw changed('The holding page or its fence changed during preparation.');
  const page = await preparePageMutation(engine, { ...row, intent: {
    kind: 'managed_maintenance_page', content: rewritten.content, expected_revision: snapshot.revision,
  } }, config);
  if (page.observedRevision !== snapshot.revision) throw changed('The holding page changed during preparation.');
  return {
    ...page,
    deferEmbedding: true,
    validate: async tx => {
      await page.validate?.(tx);
      if (digest(await readFacts(tx, row.source_id, ids, true)) !== digest(pinned)) throw changed('A selected fact changed before publication.');
    },
    apply: (tx, preimage) => withTrustKeep(tx, ['pages', 'facts'], async () => {
      const outcome = await page.apply(tx, preimage);
      const expected = pinned.map(fact => ({ ...fact, value: { ...fact.value, attributed_to: intent.attributed_to } }));
      if (digest(await readFacts(tx, row.source_id, ids)) !== digest(expected)) throw changed('The repair did not project to the original facts.');
      return { ...outcome, corrected_fact_ids: ids };
    }),
  };
}
