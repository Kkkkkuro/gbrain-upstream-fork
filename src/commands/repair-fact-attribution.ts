import { parseArgs } from 'node:util';
import type { BrainEngine, FactAttribution } from '../core/engine.ts';
import { opError } from '../core/ops/contract.ts';
import { trustedCliRequired } from '../core/ops/op-fix.ts';
import { applyHoldingFactAttribution, previewHoldingFactAttribution } from '../core/repair/holding-fact-attribution.ts';

export async function runFactAttributionRepair(engine: BrainEngine, args: string[]): Promise<void> {
  if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) throw trustedCliRequired('Fact attribution repair requires the brain host’s operator.');
  const usage = 'Use gbrain repair fact-attribution --source <id> --slug <page> --fact-id <id> --speaker <user|assistant|other> --evidence <reference>.';
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      source: { type: 'string' }, slug: { type: 'string' }, 'fact-id': { type: 'string', multiple: true },
      speaker: { type: 'string' }, evidence: { type: 'string' }, apply: { type: 'boolean' },
      expect: { type: 'string' }, json: { type: 'boolean' },
    } }));
  } catch {
    throw opError('invalid_params', 'Invalid fact attribution repair arguments.', usage);
  }
  const { source, slug, speaker, evidence, apply, expect } = values;
  const ids = values['fact-id'];
  if (!source || !slug || !ids?.length || !ids.every(id => /^[1-9]\d*$/.test(id)) || !speaker || !evidence) {
    throw opError('invalid_params', 'Choose one source, one holding page, the original fact IDs, and the verified speaker.', usage);
  }
  if (Boolean(apply) !== Boolean(expect)) throw opError('invalid_params', 'Applying requires the hash from the read-only preview.', 'Repeat the command with --apply --expect <preview_hash>.');
  const selection = { sourceId: source, slug, ids: ids.map(Number), attributedTo: speaker as FactAttribution, evidence };
  if (apply) {
    console.log(JSON.stringify(await applyHoldingFactAttribution(engine, selection, expect!), null, 2));
    return;
  }
  const { preview_hash, request_id, intent } = await previewHoldingFactAttribution(engine, selection);
  console.log(JSON.stringify({
    status: 'preview', source_id: source, slug, revision: intent.expected_revision, preview_hash, request_id,
    changes: intent.changes.map(({ id, rowNum, prior }) => ({ id, row_num: rowNum, from: prior, to: intent.attributed_to })),
  }, null, 2));
}
