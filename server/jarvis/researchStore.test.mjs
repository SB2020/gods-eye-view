import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ArtifactStore } from './artifactStore.js';
import { MissionStore } from './missionStore.js';
import { ResearchStore } from './researchStore.js';

test('research store binds one immutable source ledger to one approved plan hash across restart', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-research-'));
  const now = () => new Date('2026-08-25T22:00:00.000Z');
  try {
    const missions = await new MissionStore({ rootDir, now }).init();
    const artifacts = await new ArtifactStore({ rootDir, now }).init();
    const store = await new ResearchStore({ rootDir, now }).init();
    const { mission } = await missions.create({ objective: 'Research Chicago.', context: { source: 'test' } });
    const plan = await artifacts.create({
      missionId: mission.mission_id,
      kind: 'primary_agent_brief',
      content: { research_request: { needed: true, query: 'Chicago' } },
    });
    const input = {
      missionId: mission.mission_id,
      planArtifactId: plan.artifact_id,
      planArtifactSha256: plan.sha256,
      connectorResult: {
        provider: 'scripted',
        retrieved_at: '2026-08-25T22:00:00.000Z',
        request: { query: 'Chicago', timespan: '48h', max_sources: 6 },
        sources: [{ source_id: 'source_1234567890abcdef12345678', title: 'Fresh headline' }],
      },
    };
    const results = await Promise.all([store.createOrGet(input), store.createOrGet(input), store.createOrGet(input)]);
    assert.equal(new Set(results.map((result) => result.research.research_run_id)).size, 1);
    assert.equal(results.filter((result) => result.reused).length, 2);
    assert.match(results[0].research.sha256, /^[a-f0-9]{64}$/);

    const restarted = await new ResearchStore({ rootDir }).init();
    const recovered = await restarted.findByPlanArtifactSha(plan.sha256);
    assert.deepEqual(recovered, results[0].research);
    assert.deepEqual(await restarted.listForMission(mission.mission_id), [results[0].research]);

    const researchPath = restarted.researchPath(recovered.research_run_id);
    const tampered = JSON.parse(await readFile(researchPath, 'utf8'));
    tampered.connector_result.sources[0].title = 'Changed behind the stored hash';
    await writeFile(researchPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
    await assert.rejects(() => restarted.get(recovered.research_run_id), /integrity check failed/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
