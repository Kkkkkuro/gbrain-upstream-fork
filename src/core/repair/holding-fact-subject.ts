import type { BrainEngine } from '../engine.ts';
import { isHoldingSlug, UNATTRIBUTED_MEMORY_SLUG } from '../facts-fence.ts';
import { entityLinkable } from '../facts/attribution.ts';
import { heldDestinationVisible } from '../facts/held-fact-move.ts';
import { pageHasFile, planManagedPage, type UnfencedFactRow } from '../facts/unfenced-facts.ts';
import { opError } from '../ops/contract.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import { digest } from '../persistence/digest.ts';
import { maintenancePreflight, readFacts, submitPlannedFactFenceAdoption, type FactSnapshot } from '../persistence/prepared-maintenance.ts';

type Selection = { sourceId: string; entity: string; ids: number[]; evidence: string };

function inputError(message: string) {
  return opError('invalid_params', message, 'Select only the verified holding fact IDs and their exact destination page in the same source.');
}

function holdingCandidate({ id, value }: FactSnapshot, now: number): UnfencedFactRow {
  const { valid_until, valid_from, attributed_to } = value;
  if (value.source_markdown_slug !== UNATTRIBUTED_MEMORY_SLUG || value.row_num === null
    || value.expired_at !== null || value.superseded_by !== null || value.entity_slug !== null
    || (valid_until != null && Date.parse(String(valid_until)) <= now)
    || !entityLinkable(attributed_to as UnfencedFactRow['attributed_to'])) {
    throw inputError('Some selected facts are no longer active, unattributed entity-linkable rows of the holding page.');
  }
  return {
    ...value, id: String(id), page_exists: true,
    valid_from: valid_from == null ? null : new Date(String(valid_from)),
    valid_until: valid_until == null ? null : new Date(String(valid_until)),
  } as UnfencedFactRow;
}

/** The existing held-move writer owns both canonical files; this plans only explicitly verified holding facts. */
export async function previewHoldingFactSubject(engine: BrainEngine, selection: Selection) {
  const { sourceId, entity, ids, evidence } = selection;
  if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length || !evidence.trim()) {
    throw inputError('Distinct fact IDs and source evidence are required.');
  }
  if (isHoldingSlug(entity)) throw inputError('Choose the verified destination page.');
  const original = await engine.readPageSnapshot(UNATTRIBUTED_MEMORY_SLUG, { sourceId });
  const destination = await engine.readPageSnapshot(entity, { sourceId });
  if (!original?.revision || !destination || !await heldDestinationVisible(engine, sourceId, entity)
    || !await pageHasFile(engine, sourceId, entity, destination.page)) {
    throw inputError('The holding page and an existing canonical destination with ordinary source visibility are required.');
  }
  const facts = await readFacts(engine, sourceId, ids);
  if (facts.length !== ids.length) throw inputError('Some selected facts are absent from the named source.');
  const now = Date.now();
  const candidates = facts.map(fact => holdingCandidate(fact, now));
  const authority = await maintenancePreflight(engine, sourceId);
  if (!authority) throw trustedCliRequired('Explicit holding fact relink requires the source’s managed writer.');
  const plan = await planManagedPage(engine, authority, sourceId, entity, candidates, {
    note: `moved to ${entity}`, from_unattributed: { revision: original.revision, evidence },
  });
  if (plan.kind !== 'submit' || plan.fence.assignments.length !== ids.length) {
    throw inputError('The destination Facts fence cannot safely represent all of the selected facts.');
  }
  return {
    preview_hash: digest({ sourceId, entity, intent: plan.request.intent }),
    request_id: plan.request.requestId, holding_revision: original.revision, destination_revision: plan.snapshot.revision,
    ids: candidates.map(fact => Number(fact.id)), authority, request: plan.request,
  };
}

export async function applyHoldingFactSubject(engine: BrainEngine, selection: Selection, expectedHash: string) {
  const preview = await previewHoldingFactSubject(engine, selection);
  if (preview.preview_hash !== expectedHash) {
    throw opError('revision_conflict', 'A fact, its evidence, or a page changed after preview.', 'Preview the exact relink again.');
  }
  const receipt = await submitPlannedFactFenceAdoption(engine, preview.authority, selection.entity, preview.request, true);
  return { ...receipt, request_id: preview.request_id };
}
