import { parseArgs } from 'node:util';
import type { BrainEngine } from '../core/engine.ts';
import { opError } from '../core/ops/contract.ts';
import { trustedCliRequired } from '../core/ops/op-fix.ts';
import { applyHoldingFactSubject, previewHoldingFactSubject } from '../core/repair/holding-fact-subject.ts';

export async function runHeldFactSubjectRepair(engine: BrainEngine, args: string[]): Promise<void> {
  if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) throw trustedCliRequired('Exact holding relink requires the brain host’s operator.');
  const usage = 'Use gbrain repair held-fact-subject --source <id> --entity <slug> --fact-id <id> --evidence <reference>.';
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      source: { type: 'string' }, entity: { type: 'string' }, 'fact-id': { type: 'string', multiple: true },
      evidence: { type: 'string' }, apply: { type: 'boolean' }, expect: { type: 'string' }, json: { type: 'boolean' },
    } }));
  } catch {
    throw opError('invalid_params', 'Invalid held fact relink arguments.', usage);
  }
  const { source, entity, evidence, apply, expect } = values;
  const ids = values['fact-id'];
  if (!source || !entity || !evidence || !ids?.length || !ids.every(id => /^[1-9]\d*$/.test(id))) {
    throw opError('invalid_params', 'Choose the source, exact target, original fact IDs, and evidence.', usage);
  }
  if (Boolean(apply) !== Boolean(expect)) throw opError('invalid_params', 'Applying requires the hash from the read-only preview.', 'Repeat the command with --apply --expect <preview_hash>.');
  const selection = { sourceId: source, entity, ids: ids.map(Number), evidence };
  if (apply) {
    console.log(JSON.stringify(await applyHoldingFactSubject(engine, selection, expect!), null, 2));
    return;
  }
  const { preview_hash, request_id, holding_revision, destination_revision } = await previewHoldingFactSubject(engine, selection);
  console.log(JSON.stringify({
    status: 'preview', source_id: source, entity, fact_ids: selection.ids,
    holding_revision, destination_revision, preview_hash, request_id,
  }, null, 2));
}
