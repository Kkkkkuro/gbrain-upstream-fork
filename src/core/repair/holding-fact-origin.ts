import type { BrainEngine } from '../engine.ts';
import { readMovedFactOrigin, restoreMovedFactOrigin } from '../engine-sql/facts-trust.ts';
import { UNATTRIBUTED_MEMORY_SLUG } from '../facts-fence.ts';
import { opError } from '../ops/contract.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { prepareCoreGuard } from '../persistence/core-guard.ts';
import { digest } from '../persistence/digest.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { HELD_FACT_MOVE, maintenancePreflight, maintenanceRequestId, submitDatabaseMaintenanceIntent } from '../persistence/prepared-maintenance.ts';
import { requestChannelTrust } from '../trust/channel.ts';

const REPAIR = 'managed_maintenance_restore_held_fact_origin';
type Selection = { sourceId: string; entity: string; id: number };

function originUnavailable(message: string) {
  return opError('invalid_params', message, 'Select one moved fact with a missing write origin and both original receipts intact.');
}

async function originPlan(engine: BrainEngine, { sourceId, entity, id }: Selection, lock = false) {
  if (!Number.isSafeInteger(id) || id < 1) throw originUnavailable('Select an original fact ID.');
  const value = await readMovedFactOrigin(engine, sourceId, id, lock);
  if (!value || value.write_origin !== null || value.expired_at !== null || value.superseded_by !== null
    || value.row_num === null || value.source_markdown_slug !== entity || value.entity_slug !== entity
    || typeof value.write_request_id !== 'string' || typeof value.last_write_request_id !== 'string') {
    throw originUnavailable('The selected row does not have a missing origin on its current canonical subject.');
  }
  const original = await engine.readWriteRequestById(value.write_request_id);
  const move = await engine.readWriteRequestById(value.last_write_request_id);
  if (!original || original.state !== 'committed' || original.operation !== 'remember' || original.source_id !== sourceId
    || original.slug !== UNATTRIBUTED_MEMORY_SLUG || original.principal_kind !== value.write_principal_kind
    || original.principal_id !== value.write_principal_id || Number(original.outcome?.id) !== id
    || original.intent?.fact !== value.fact || original.intent?.provenance !== value.source
    || original.intent?.visibility !== value.visibility) {
    throw originUnavailable('The original remember receipt no longer proves this exact fact and its provenance.');
  }
  const moved = move?.intent?.facts;
  if (!move || move.state !== 'committed' || move.source_id !== sourceId || move.source_incarnation !== original.source_incarnation
    || move.slug !== entity || move.intent?.kind !== HELD_FACT_MOVE || !move.intent?.from_unattributed
    || !Array.isArray(moved) || !moved.some(item => item?.id === id)) {
    throw originUnavailable('The latest write is not the verified holding-page move for this fact.');
  }
  const origin = requestChannelTrust(original)?.origin;
  if (!origin) throw originUnavailable('The original remember receipt cannot reconstruct a write origin.');
  return { original_request: original.id, move_request: move.id, fact_digest: digest(value), origin };
}

export async function previewHoldingFactOriginRestore(engine: BrainEngine, selection: Selection) {
  const { sourceId, entity, id } = selection;
  const page = await engine.readPageSnapshot(entity, { sourceId });
  if (!page?.revision) throw originUnavailable('The fact’s canonical subject revision is missing.');
  const plan = await originPlan(engine, selection);
  const intent = { kind: REPAIR, expected_revision: page.revision, fact_id: id, plan_digest: digest(plan) };
  const preview_hash = digest({ sourceId, entity, intent });
  const request_id = maintenanceRequestId({ operation: REPAIR, preview_hash });
  return { status: 'preview', source_id: sourceId, entity, fact_id: id, preview_hash, request_id,
    original_request: plan.original_request, move_request: plan.move_request, intent };
}

export async function restoreHoldingFactOrigin(engine: BrainEngine, selection: Selection, expectedHash: string) {
  const preview = await previewHoldingFactOriginRestore(engine, selection);
  if (expectedHash !== preview.preview_hash) throw opError('revision_conflict', 'The fact or its receipts changed after preview.', 'Preview the origin repair again.');
  const authority = await maintenancePreflight(engine, selection.sourceId);
  if (!authority) throw trustedCliRequired('Origin repair requires the source’s managed writer.');
  const receipt = await submitDatabaseMaintenanceIntent(engine, authority, selection.entity, preview.intent, preview.request_id);
  return { ...receipt, request_id: preview.request_id };
}

export async function prepareHoldingFactOriginRestore(engine: BrainEngine, row: WriteRequest): Promise<PreparedMutation> {
  if (row.authority.remote) throw trustedCliRequired('Origin repair requires the brain host’s operator.');
  const selection = { sourceId: row.source_id, entity: row.slug, id: Number(row.intent?.fact_id) };
  const page = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id });
  if (!page?.revision || page.revision !== row.intent?.expected_revision) {
    throw opError('revision_conflict', 'The canonical subject changed after preview.', 'Preview the origin repair again.');
  }
  const checked = async (db: BrainEngine, lock: boolean) => {
    const plan = await originPlan(db, selection, lock);
    if (digest(plan) !== row.intent?.plan_digest) throw opError('revision_conflict', 'The fact or its receipts changed after preview.', 'Preview the origin repair again.');
    return plan;
  };
  await checked(engine, false);
  const core = await prepareCoreGuard(engine, { row, snapshot: page, incoming: page.page });
  return { observedRevision: page.revision, noop: true, deferEmbedding: true,
    exclusiveSources: core?.exclusiveSources, validate: async tx => { await core?.validate(tx); },
    apply: async tx => {
      const plan = await checked(tx, true);
      if (!await restoreMovedFactOrigin(tx, row.source_id, selection.id, plan.move_request, plan.origin)) {
        throw opError('revision_conflict', 'The original fact changed before publication.', 'Read the repair receipt before previewing again.');
      }
      return { origin_restored: selection.id, original_request: plan.original_request, move_request: plan.move_request };
    } };
}
