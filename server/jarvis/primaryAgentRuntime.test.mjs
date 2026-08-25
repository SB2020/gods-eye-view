import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ApprovalStore } from './approvalStore.js';
import { ArtifactStore } from './artifactStore.js';
import { MissionStore } from './missionStore.js';
import { PrimaryAgentRuntime } from './primaryAgentRuntime.js';

const input = {
  objective: 'Inspect this fresh Chicago view.',
  context: {
    schema_version: 1,
    source: 'gods-eye-view',
    captured_at: '2026-08-25T20:59:59.000Z',
    view: { camera: { latitude: 41.8781, longitude: -87.6298 } },
  },
};

function scriptedPort({ available = true } = {}) {
  return {
    availability: () => ({
      available,
      provider: 'scripted-test',
      model: 'fresh-context-fixture',
      ...(available ? {} : { reason: 'test provider is unavailable' }),
    }),
    async runPrimaryAgent({ tools, executeTool }) {
      assert.deepEqual(tools.map((tool) => tool.name), ['inspect_mission_context']);
      const inspected = await executeTool('inspect_mission_context', {}, 'call_context_1');
      return {
        provider: 'scripted-test',
        model: 'fresh-context-fixture',
        response_id: 'response_fresh_1',
        usage: { total_tokens: 42 },
        tool_calls: [{ call_id: 'call_context_1', name: 'inspect_mission_context' }],
        output: {
          summary: `Captured latitude ${inspected.context.view.camera.latitude}.`,
          observations: [{ statement: 'The persisted view is centered on Chicago.', classification: 'observed' }],
          proposed_actions: [{
            title: 'Prepare a source review',
            rationale: 'The context is ready for a later source-backed research step.',
            requires_external_approval: true,
          }],
          approval_prompt: 'Approve this context-only brief?',
        },
      };
    },
  };
}

async function stores(rootDir, now) {
  const missionStore = await new MissionStore({ rootDir, now }).init();
  const artifactStore = await new ArtifactStore({ rootDir, now }).init();
  const approvalStore = await new ApprovalStore({ rootDir, now }).init();
  return { missionStore, artifactStore, approvalStore };
}

test('one primary agent creates one reviewable artifact and durable decision', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-runtime-'));
  const now = () => new Date('2026-08-25T21:00:00.000Z');
  try {
    const state = await stores(rootDir, now);
    const created = await state.missionStore.create(input);
    const runtime = await new PrimaryAgentRuntime({ ...state, modelPort: scriptedPort() }).init();
    const first = await runtime.run(created.mission.mission_id);
    assert.equal(first.mission.status, 'awaiting_approval');
    assert.equal(first.artifact.content.summary, 'Captured latitude 41.8781.');
    assert.equal(first.approval.artifact_sha256, first.artifact.sha256);

    const retry = await runtime.run(created.mission.mission_id);
    assert.equal(retry.reused, true);
    assert.equal(retry.artifact.artifact_id, first.artifact.artifact_id);

    const decided = await runtime.decide(first.approval.approval_id, {
      decision: 'approved',
      note: 'Proceed to the source-backed research slice.',
    });
    assert.equal(decided.mission.status, 'approved');
    assert.equal(decided.approval.status, 'approved');

    const restarted = await stores(rootDir, now);
    const recovered = await restarted.missionStore.get(created.mission.mission_id);
    assert.equal(recovered.status, 'approved');
    assert.equal((await restarted.missionStore.readEvents(created.mission.mission_id)).at(-1).type, 'approval.decided');
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('unavailable providers do not mutate missions and interrupted runs recover as failed', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-runtime-failure-'));
  const now = () => new Date('2026-08-25T21:30:00.000Z');
  try {
    const state = await stores(rootDir, now);
    const created = await state.missionStore.create(input);
    const unavailable = new PrimaryAgentRuntime({ ...state, modelPort: scriptedPort({ available: false }) });
    await assert.rejects(() => unavailable.run(created.mission.mission_id), /test provider is unavailable/);
    assert.equal((await state.missionStore.get(created.mission.mission_id)).status, 'active');

    await state.missionStore.transition(created.mission.mission_id, 'running');
    const restarted = await new PrimaryAgentRuntime({ ...state, modelPort: scriptedPort() }).init();
    assert.ok(restarted);
    const recovered = await state.missionStore.get(created.mission.mission_id);
    assert.equal(recovered.status, 'failed');
    assert.match(recovered.error_state, /interrupted/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('primary-agent concurrency is bounded across different missions', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-runtime-concurrency-'));
  try {
    const state = await stores(rootDir, () => new Date());
    const first = await state.missionStore.create(input);
    const second = await state.missionStore.create({ ...input, objective: 'Second mission waits.' });
    let release;
    let signalStarted;
    const started = new Promise((resolve) => { signalStarted = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const basePort = scriptedPort();
    const blockingPort = {
      availability: basePort.availability,
      async runPrimaryAgent(args) {
        signalStarted();
        await gate;
        return basePort.runPrimaryAgent(args);
      },
    };
    const runtime = new PrimaryAgentRuntime({ ...state, modelPort: blockingPort, maxConcurrent: 1 });
    const firstRun = runtime.run(first.mission.mission_id);
    await started;
    await assert.rejects(() => runtime.run(second.mission.mission_id), /already running another mission/);
    assert.equal((await state.missionStore.get(second.mission.mission_id)).status, 'active');
    release();
    assert.equal((await firstRun).mission.status, 'awaiting_approval');
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
