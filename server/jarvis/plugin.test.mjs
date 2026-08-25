import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ApprovalStore } from './approvalStore.js';
import { ArtifactStore } from './artifactStore.js';
import { KnowledgeStore } from './knowledgeStore.js';
import { MissionStore } from './missionStore.js';
import { PrimaryAgentRuntime } from './primaryAgentRuntime.js';
import { createJarvisMissionMiddleware, isLoopbackAddress } from './plugin.js';

function scriptedModelPort({ available = true } = {}) {
  return {
    availability: () => ({
      available,
      provider: 'scripted-api-test',
      model: 'scripted-1',
      ...(available ? {} : { reason: 'OPENAI_API_KEY is not set' }),
    }),
    async runPrimaryAgent({ executeTool }) {
      const inspected = await executeTool('inspect_mission_inputs', {}, 'call_api_inputs');
      return {
        provider: 'scripted-api-test',
        model: 'scripted-1',
        response_id: 'response_api_1',
        usage: { total_tokens: 24 },
        tool_calls: [{ name: 'inspect_mission_inputs', call_id: 'call_api_inputs' }],
        output: {
          summary: `Captured ${inspected.context.view.camera.latitude}.`,
          observations: [{ statement: 'The camera context is durable.', classification: 'observed' }],
          proposed_actions: [],
          knowledge_references: [],
          approval_prompt: 'Approve this API-produced brief?',
        },
      };
    },
  };
}

async function withApi(run, { modelPort = scriptedModelPort() } = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-api-'));
  const missionStore = await new MissionStore({ rootDir }).init();
  const artifactStore = await new ArtifactStore({ rootDir }).init();
  const approvalStore = await new ApprovalStore({ rootDir }).init();
  const knowledgeStore = await new KnowledgeStore({ rootDir }).init();
  const runtime = await new PrimaryAgentRuntime({
    missionStore,
    artifactStore,
    approvalStore,
    knowledgeStore,
    modelPort,
  }).init();
  const middleware = createJarvisMissionMiddleware({
    missionStore,
    artifactStore,
    approvalStore,
    knowledgeStore,
    runtime,
  });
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

test('Jarvis API creates, runs, reviews, approves, reads, lists, and deduplicates a mission', async () => {
  await withApi(async (baseUrl) => {
    const knowledge = await fetch(`${baseUrl}/api/jarvis/knowledge`);
    assert.equal(knowledge.status, 200);
    assert.deepEqual((await knowledge.json()).sources, []);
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

    const run = await fetch(`${baseUrl}/api/jarvis/missions/${firstPayload.mission.mission_id}/run`, {
      method: 'POST',
    });
    assert.equal(run.status, 201);
    const runPayload = await run.json();
    assert.equal(runPayload.mission.status, 'awaiting_approval');
    assert.equal(runPayload.artifact.content.summary, 'Captured 41.8781.');
    assert.equal(runPayload.approval.artifact_sha256, runPayload.artifact.sha256);

    const artifact = await fetch(`${baseUrl}/api/jarvis/artifacts/${runPayload.artifact.artifact_id}`);
    assert.equal((await artifact.json()).artifact.sha256, runPayload.artifact.sha256);
    const events = await fetch(`${baseUrl}/api/jarvis/missions/${firstPayload.mission.mission_id}/events`);
    assert.equal((await events.json()).events.at(-1).type, 'approval.requested');

    const decision = await fetch(`${baseUrl}/api/jarvis/approvals/${runPayload.approval.approval_id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approved', note: 'API proof accepted.' }),
    });
    assert.equal(decision.status, 200);
    assert.equal((await decision.json()).mission.status, 'approved');

    const rerun = await fetch(`${baseUrl}/api/jarvis/missions/${firstPayload.mission.mission_id}/run`, {
      method: 'POST',
    });
    assert.equal(rerun.status, 200);
    assert.equal((await rerun.json()).reused, true);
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

test('Jarvis run fails closed without a provider and leaves the mission active', async () => {
  await withApi(async (baseUrl) => {
    const create = await fetch(`${baseUrl}/api/jarvis/missions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ objective: 'Remain active.', context: { source: 'test' } }),
    });
    const created = await create.json();
    const run = await fetch(`${baseUrl}/api/jarvis/missions/${created.mission.mission_id}/run`, {
      method: 'POST',
    });
    assert.equal(run.status, 503);
    assert.match((await run.json()).error, /OPENAI_API_KEY/);
    const get = await fetch(`${baseUrl}/api/jarvis/missions/${created.mission.mission_id}`);
    assert.equal((await get.json()).mission.status, 'active');
  }, { modelPort: scriptedModelPort({ available: false }) });
});
