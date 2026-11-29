import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { unlinkedFactsStats, unlinkedFactsVerdict } from '../src/commands/doctor/checks/unlinked-facts.ts';
import { operationsByName } from '../src/core/operations.ts';
import { applyHoldingFactAttribution, previewHoldingFactAttribution } from '../src/core/repair/holding-fact-attribution.ts';
import { applyHoldingFactSubject, previewHoldingFactSubject } from '../src/core/repair/holding-fact-subject.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';

test('the scoped repairs clear the warning while preserving the active IDs and an unresolved fact', async () => {
  await managedBrain(async ({ engine, ctx, root }) => {
    await engine.executeRaw(`UPDATE sources SET config=config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    const holding = 'memory/unattributed';
    const subject = 'media/harbor-example';
    const remember = async (fact: string, entity?: string) => {
      const saved = await operationsByName.remember!.handler(ctx, {
        fact, provenance: 'Synthetic archive, version 3', ...(entity ? { entity } : {}),
        visibility: 'private', content_origin: 'tool_output', request_id: randomUUID(),
      }) as { id: string };
      return Number(saved.id);
    };
    const ids = [];
    for (let n = 1; n <= 6; n++) ids.push(await remember(`The assistant logged viewing observation number ${n}.`));
    for (let n = 1; n <= 3; n++) ids.push(await remember(`Harbor Example contains scene number ${n}.`));
    ids.push(await remember('The synthetic source gives no single subject for this observation.'));
    await operationsByName.put_page!.handler(ctx, {
      slug: subject,
      content: '---\ntitle: Harbor Example\ntype: media\n---\n\n# Harbor Example\n\nA synthetic film.\n',
      request_id: randomUUID(),
    });
    for (let n = 1; n <= 23; n++) await remember(`Linked example fact number ${n}.`, subject);
    await settleManagedGitEffects(engine);
    const stats = () => unlinkedFactsStats(engine, ['default']);
    const before = await stats();
    expect(before?.new_7d).toMatchObject({ facts: 33, unlinked: 10 });
    expect(unlinkedFactsVerdict(before).status).toBe('warn');
    const move = { sourceId: 'default', entity: subject, ids: ids.slice(6, 9), evidence: 'Synthetic release, version 3' };
    const stale = await previewHoldingFactSubject(engine, move);
    const correction = { sourceId: 'default', slug: holding, ids: ids.slice(0, 6), attributedTo: 'assistant' as const, evidence: 'Synthetic viewing archive, version 3' };
    const speaker = await previewHoldingFactAttribution(engine, correction);
    await applyHoldingFactAttribution(engine, correction, speaker.preview_hash);
    await expect(applyHoldingFactSubject(engine, move, stale.preview_hash)).rejects.toMatchObject({ code: 'revision_conflict' });
    const current = await previewHoldingFactSubject(engine, move);
    await applyHoldingFactSubject(engine, move, current.preview_hash);
    await settleManagedGitEffects(engine);

    const after = await stats();
    expect(after?.new_7d).toMatchObject({ facts: 27, unlinked: 1 });
    expect(unlinkedFactsVerdict(after).status).toBe('ok');
    const rows = await engine.executeRaw(`SELECT id,entity_slug,attributed_to,visibility,source_markdown_slug
      FROM facts WHERE source_id='default' AND id=ANY($1::bigint[]) AND expired_at IS NULL ORDER BY id`, [ids]);
    expect(rows.map(row => Number(row.id))).toEqual(ids);
    expect(rows.every(row => row.visibility === 'private')).toBe(true);
    expect(rows.slice(0, 6).every(row => row.attributed_to === 'assistant' && row.source_markdown_slug === holding)).toBe(true);
    expect(rows.slice(6, 9).every(row => row.entity_slug === subject && row.source_markdown_slug === subject)).toBe(true);
    expect(rows[9]).toMatchObject({ attributed_to: null, entity_slug: null, source_markdown_slug: holding });
  }, { setup: ({ root }) => {
    writeFileSync(join(root, '.gitignore'), '\n');
    durableGitRepo(root, ['.gitignore']);
  } });
}, 120_000);
