import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { parseFactsFenceFor } from '../src/core/facts-fence.ts';
import { unlinkedFactsStats } from '../src/commands/doctor/checks/unlinked-facts.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { operationsByName } from '../src/core/operations.ts';
import { applyHoldingFactAttribution, previewHoldingFactAttribution } from '../src/core/repair/holding-fact-attribution.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const slug = 'memory/unattributed';

async function remember(ctx: OperationContext, fact: string, entity?: string) {
  const saved = await operationsByName.remember!.handler(ctx, {
    fact, provenance: 'Sample fixture, revision 3', visibility: 'private', content_origin: 'tool_output',
    valid_from: '2026-01-02T03:04:05.456Z', request_id: randomUUID(), ...(entity ? { entity } : {}),
  }) as { id: string };
  return Number(saved.id);
}

for (const backend of testBackends()) test(`${backend}: an explicitly verified speaker is corrected on the original managed facts and durable fence`, async () => {
  await managedBrain(async ({ engine, ctx, root }) => {
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id = 'default'`);
    const claims = ['The assistant counted three set pieces.', 'The assistant noted an exterior shot.', 'This synthetic claim still needs review.'];
    const first = await remember(ctx, claims[0]!);
    const second = await remember(ctx, claims[1]!);
    const controlEntity = 'people/retained-example';
    const control = await remember(ctx, claims[2]!, controlEntity);
    await settleManagedGitEffects(engine);
    const path = join(root, slug + '.md');
    const original = readFileSync(path, 'utf8');
    const sql = `SELECT id, fact, source, entity_slug, source_markdown_slug, row_num, attributed_to, visibility, write_origin,
      trust_tier, created_at::text, valid_from::text, valid_until::text, expired_at, superseded_by FROM facts ORDER BY id`;
    const before = await engine.executeRaw(sql);
    expect(before.find(row => Number(row.id) === control)).toMatchObject({ entity_slug: controlEntity, source_markdown_slug: slug });
    const originalPage = await engine.readPageSnapshot(slug, { sourceId: 'default' });
    const eligible = await unlinkedFactsStats(engine, ['default']);
    const selection = {
      sourceId: 'default', slug, ids: [first, second], attributedTo: 'assistant' as const, evidence: 'Sample review, revision 3, lines 1–2',
    };
    const preview = await previewHoldingFactAttribution(engine, selection);
    expect(preview.intent.changes.map(change => [change.id, change.prior])).toEqual([[first, null], [second, null]]);
    await expect(applyHoldingFactAttribution(engine, { ...selection, evidence: 'Different evidence' }, preview.preview_hash))
      .rejects.toMatchObject({ code: 'revision_conflict' });
    await expect(previewHoldingFactAttribution(engine, { ...selection, ids: [first, 100_000] }))
      .rejects.toMatchObject({ code: 'invalid_params' });
    expect(await engine.executeRaw(sql)).toEqual(before);
    expect(readFileSync(path, 'utf8')).toBe(original);
    await runRepairCommand(engine, ['fact-attribution', '--source', 'default', '--slug', slug,
      '--fact-id', String(first), '--fact-id', String(second), '--speaker', selection.attributedTo,
      '--evidence', selection.evidence, '--apply', '--expect', preview.preview_hash]);
    const [receipt] = await engine.executeRaw('SELECT state,outcome FROM persistence_requests WHERE request_id=$1', [preview.request_id]);
    expect(receipt).toMatchObject({ state: 'committed', outcome: { corrected_fact_ids: [first, second] } });
    const embedding = await engine.executeRaw(`SELECT 1 FROM persistence_effects e JOIN persistence_requests p ON p.id=e.request_id
        WHERE p.request_id=$1 AND e.kind='embedding'`, [preview.request_id]);
    expect(embedding).toEqual([]);
    await settleManagedGitEffects(engine);
    expect(await engine.executeRaw(sql)).toEqual(before.map(row => [first, second].includes(Number(row.id)) ? { ...row, attributed_to: 'assistant' } : row));
    const facts = parseFactsFenceFor(readFileSync(path, 'utf8'), { slug }).facts;
    expect(facts.map(fact => fact.attributedTo ?? null)).toEqual(['assistant', 'assistant', null]);
    expect(facts.find(fact => fact.claim === claims[2])).toMatchObject({ entity: controlEntity });
    const saved = await engine.readPageSnapshot(slug, { sourceId: 'default' });
    expect(saved?.page).toMatchObject({
      source_kind: originalPage?.page.source_kind, ingested_at: originalPage?.page.ingested_at, source_uri: originalPage?.page.source_uri,
    });
    expect(saved?.revision).not.toBe(originalPage?.revision);
    expect((await unlinkedFactsStats(engine, ['default']))?.new_7d.unlinked).toBe(eligible!.new_7d.unlinked - 2);
    expect((await previewHoldingFactAttribution(engine, selection)).intent.changes).toEqual([]);
  }, {
    databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined,
    setup: ({ root }) => {
      writeFileSync(join(root, '.gitignore'), '\n');
      durableGitRepo(root, ['.gitignore']);
    },
  });
}, 120_000);
