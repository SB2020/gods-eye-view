import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MissionStore } from './missionStore.js';
import { createJarvisMissionMiddleware, isLoopbackAddress } from './plugin.js';

async function withApi(run) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-api-'));
  const store = await new MissionStore({ rootDir }).init();
  const middleware = createJarvisMissionMiddleware(store);
  const server = createServer((req, res) => middleware(req, res, () => {
    res.statusCode = 404;
    res.end('not found');
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(rootDir, { recursive: true, force: true });
  }
}

test('Jarvis mission API creates, reads, lists, and deduplicates a fresh mission', async () => {
  await withApi(async (baseUrl) => {
    const body = {
      objective: 'Capture the current globe view.',
      context: {
        schema_version: 1,
        source: 'gods-eye-view',
        captured_at: '2026-08-25T19:00:00.000Z',
        view: { camera: { latitude: 41.8781, longitude: -87.6298 } },
      },
    };
    const create = () => fetch(`${baseUrl}/api/jarvis/missions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'api-fresh-chicago' },
      body: JSON.stringify(body),
    });
    const first = await create();
    assert.equal(first.status, 201);
    const firstPayload = await first.json();
    assert.equal(firstPayload.ok, true);

    const retry = await create();
    assert.equal(retry.status, 200);
    const retryPayload = await retry.json();
    assert.equal(retryPayload.reused, true);
    assert.equal(retryPayload.mission.mission_id, firstPayload.mission.mission_id);

    const get = await fetch(`${baseUrl}/api/jarvis/missions/${firstPayload.mission.mission_id}`);
    assert.equal(get.status, 200);
    assert.equal((await get.json()).mission.context.view.camera.latitude, 41.8781);

    const list = await fetch(`${baseUrl}/api/jarvis/missions`);
    assert.equal((await list.json()).missions.length, 1);
  });
});

test('Jarvis mission API rejects malformed input and recognizes loopback addresses', async () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.10'), false);
  await withApi(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/jarvis/missions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ objective: '', context: {} }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /objective is required/);
  });
});
