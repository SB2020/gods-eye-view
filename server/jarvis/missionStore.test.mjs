import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MissionStore } from './missionStore.js';

async function withStore(run) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-'));
  try {
    const store = await new MissionStore({
      rootDir,
      now: () => new Date('2026-08-25T18:00:00.000Z'),
    }).init();
    await run(store, rootDir);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

const input = {
  objective: 'Preserve the current Austin view.',
  context: {
    schema_version: 1,
    source: 'gods-eye-view',
    captured_at: '2026-08-25T17:59:59.000Z',
    view: { camera: { latitude: 30.2672, longitude: -97.7431 } },
  },
  requested_outputs: ['context_snapshot'],
};

test('mission store persists a mission and event across store restart', async () => {
  await withStore(async (store, rootDir) => {
    const created = await store.create(input, { idempotencyKey: 'fresh-austin-context' });
    assert.equal(created.reused, false);
    assert.match(created.mission.mission_id, /^mission_/);
    assert.equal(created.mission.status, 'active');
    assert.deepEqual(created.mission.forbidden_actions, ['publish', 'external_action']);
    assert.deepEqual(created.mission.knowledge_requirements, [
      'iia_framework',
      'narrative_model',
      'repository_links',
    ]);
    assert.deepEqual(created.mission.knowledge_versions, []);

    const restarted = await new MissionStore({ rootDir }).init();
    const recovered = await restarted.get(created.mission.mission_id);
    assert.deepEqual(recovered, created.mission);
    assert.deepEqual(await restarted.list(), [created.mission]);

    const events = (await readFile(restarted.eventPath(created.mission.mission_id), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'mission.created');
    assert.equal(events[0].data.context_captured_at, input.context.captured_at);
  });
});

test('concurrent retries with one idempotency key create one mission', async () => {
  await withStore(async (store) => {
    const results = await Promise.all([
      store.create(input, { idempotencyKey: 'same-request' }),
      store.create(input, { idempotencyKey: 'same-request' }),
      store.create(input, { idempotencyKey: 'same-request' }),
    ]);
    assert.equal(new Set(results.map((result) => result.mission.mission_id)).size, 1);
    assert.equal(results.filter((result) => result.reused).length, 2);
    assert.equal((await store.list()).length, 1);
  });
});

test('mission validation rejects missing objectives, unsafe ids, and oversized context', async () => {
  await withStore(async (store) => {
    await assert.rejects(() => store.create({ ...input, objective: '' }), /objective is required/);
    await assert.rejects(() => store.get('../../outside'), /mission id is invalid/);
    await assert.rejects(() => store.create({
      ...input,
      context: { payload: 'x'.repeat(300 * 1024) },
    }), /context exceeds/);
  });
});
