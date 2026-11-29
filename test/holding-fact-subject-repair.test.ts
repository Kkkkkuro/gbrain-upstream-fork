import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFactsFenceFor } from '../src/core/facts-fence.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { strikeFenceRow } from '../src/core/facts/forget.ts';
import { planManagedPage, type UnfencedFactRow } from '../src/core/facts/unfenced-facts.ts';
import { operationsByName } from '../src/core/operations.ts';
import { maintenancePreflight, publishMaintenancePage, submitPlannedFactFenceAdoption } from '../src/core/persistence/prepared-maintenance.ts';
import { applyHoldingFactSubject, previewHoldingFactSubject } from '../src/core/repair/holding-fact-subject.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) test(`${backend}: an exact held move preserves the original ID and keeps assistant observations off target cards`, async () => {
  await managedBrain(async ({ engine, ctx, root }) => {
    const holding = 'memory/unattributed';
    const target = 'media/cedar-example';
    const claim = 'The sample film uses a static title card.';
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id = 'default'`);
    const saved = await operationsByName.remember!.handler(ctx, {
      fact: claim, provenance: 'Synthetic source revision 3', visibility: 'private', content_origin: 'tool_output',
      valid_from: '2026-01-01T01:02:03Z', request_id: randomUUID(),
    }) as { id: string; page: string };
    expect(saved.page).toBe(holding);
    await operationsByName.put_page!.handler(ctx, {
      slug: target, content: '---\ntitle: Cedar Example\ntype: media\n---\n\n# Cedar Example\n\nA synthetic film.\n',
      request_id: randomUUID(), content_origin: 'tool_output',
    });
    await settleManagedGitEffects(engine);
    const beforeHolding = await engine.readPageSnapshot(holding, { sourceId: 'default' });
    const read = () => engine.executeRaw<UnfencedFactRow & { source_markdown_slug: string; row_num: number; expired_at: null; trust_tier: string; write_origin: unknown; created_at: Date }>(
      `SELECT f.*,true AS page_exists FROM facts f WHERE source_id='default' AND fact=$1`, [claim]);
    const [before] = await read();
    expect(before).toMatchObject({ entity_slug: null, source_markdown_slug: holding, visibility: 'private' });
    expect(before?.write_origin).not.toBeNull();
    const authority = (await maintenancePreflight(engine, 'default'))!;
    const selection = { sourceId: 'default', entity: target, ids: [Number(saved.id)], evidence: 'Synthetic source revision 3' };
    const plan = await previewHoldingFactSubject(engine, selection);
    expect(plan.holding_revision).toBe(beforeHolding!.revision);
    await expect(applyHoldingFactSubject(engine, { ...selection, evidence: 'Different evidence' }, plan.preview_hash))
      .rejects.toMatchObject({ code: 'revision_conflict' });
    expect(await read()).toEqual([before]);
    await runRepairCommand(engine, ['held-fact-subject', '--source', 'default', '--entity', target,
      '--fact-id', saved.id, '--evidence', selection.evidence, '--apply', '--expect', plan.preview_hash]);
    const [receipt] = await engine.executeRaw('SELECT state,outcome FROM persistence_requests WHERE request_id=$1', [plan.request_id]);
    expect(receipt).toMatchObject({ state: 'committed', outcome: { facts_adopted: 1 } });
    expect(await engine.executeRaw(`SELECT 1 FROM persistence_effects e JOIN persistence_requests p ON p.id=e.request_id
      WHERE p.request_id=$1 AND e.kind='embedding'`, [plan.request_id])).toEqual([]);
    await settleManagedGitEffects(engine);

    const active = await read();
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      id: before?.id, source_markdown_slug: target, entity_slug: target, visibility: before?.visibility, trust_tier: before?.trust_tier,
      source: before?.source, created_at: before?.created_at, valid_from: before?.valid_from, expired_at: null,
      write_origin: before?.write_origin,
    });
    const final = parseFactsFenceFor(readFileSync(join(root, target + '.md'), 'utf8'), { slug: target });
    expect(final.facts[0]).toMatchObject({ claim, active: true, visibility: 'private' });
    const original = parseFactsFenceFor(readFileSync(join(root, holding + '.md'), 'utf8'), { slug: holding });
    expect(original.facts.find(row => row.claim === claim)).toMatchObject({ active: false });
    const history = await engine.executeRaw('SELECT id FROM page_versions WHERE page_id=$1 AND compiled_truth=$2',
      [beforeHolding?.page.id, beforeHolding?.page.compiled_truth]);
    expect(history.length).toBeGreaterThan(0);

    const observation = 'The assistant recorded a second title card.';
    await operationsByName.remember!.handler(ctx, {
      fact: observation, provenance: 'Synthetic observation, revision 4', visibility: 'private', content_origin: 'tool_output', request_id: randomUUID(),
    });
    const [assigned] = await engine.executeRaw<UnfencedFactRow & { row_num: number }>(
      'SELECT f.*,true AS page_exists FROM facts f WHERE source_id=$1 AND fact=$2', ['default', observation]);
    const held = await operationsByName.get_page!.handler(ctx, { slug: holding, include_content: true }) as { content: string; revision: string };
    const attributed = strikeFenceRow(held.content, Number(assigned?.row_num), row => ({ ...row, attributedTo: 'assistant' }));
    expect(attributed).toBeString();
    await publishMaintenancePage(engine, authority, holding, attributed!, { expectedRevision: held.revision, requestId: randomUUID() });
    await settleManagedGitEffects(engine);
    const [assistant] = await engine.executeRaw<UnfencedFactRow>(
      'SELECT f.*,true AS page_exists FROM facts f WHERE source_id=$1 AND fact=$2', ['default', observation]);
    expect(assistant).toMatchObject({ attributed_to: 'assistant', entity_slug: null });
    await expect(previewHoldingFactSubject(engine, { ...selection, ids: [Number(assistant?.id)] }))
      .rejects.toMatchObject({ code: 'invalid_params' });
    const invalid = await planManagedPage(engine, authority, 'default', target, [assistant!], {
      note: `moved to ${target}`, from_unattributed: {
        revision: (await engine.readPageSnapshot(holding, { sourceId: 'default' }))!.revision!, evidence: 'Synthetic observation, revision 4',
      },
    });
    expect(invalid.kind).toBe('submit');
    if (invalid.kind !== 'submit') throw new Error('The test must reach publication.');
    await expect(submitPlannedFactFenceAdoption(engine, authority, target, invalid.request, true)).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(readFileSync(join(root, target + '.md'), 'utf8')).not.toContain(observation);
  }, {
    databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined,
    setup: ({ root }) => {
      writeFileSync(join(root, '.gitignore'), '\n');
      durableGitRepo(root, ['.gitignore']);
    },
  });
}, 120_000);
