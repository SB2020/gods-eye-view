import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ApprovalStore } from './approvalStore.js';
import { ArtifactStore } from './artifactStore.js';
import { KnowledgeStore } from './knowledgeStore.js';
import { MissionStore } from './missionStore.js';
import { PrimaryAgentRuntime } from './primaryAgentRuntime.js';
import { ResearchStore } from './researchStore.js';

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
      assert.deepEqual(tools.map((tool) => tool.name), ['inspect_mission_inputs']);
      const inspected = await executeTool('inspect_mission_inputs', {}, 'call_inputs_1');
      return {
        provider: 'scripted-test',
        model: 'fresh-context-fixture',
        response_id: 'response_fresh_1',
        usage: { total_tokens: 42 },
        tool_calls: [{ call_id: 'call_inputs_1', name: 'inspect_mission_inputs' }],
        output: {
          summary: `Captured latitude ${inspected.context.view.camera.latitude}.`,
          observations: [{ statement: 'The persisted view is centered on Chicago.', classification: 'observed' }],
          proposed_actions: [{
            title: 'Prepare a source review',
            rationale: 'The context is ready for a later source-backed research step.',
            requires_external_approval: true,
          }],
          knowledge_references: [],
          research_request: {
            needed: true,
            query: 'Chicago current events',
            rationale: 'The mission asks for fresh external reporting.',
            timespan: '48h',
            max_sources: 6,
          },
          approval_prompt: 'Approve this context-only brief?',
        },
      };
    },
    async runSourceBackedAgent({ tools, executeTool }) {
      assert.deepEqual(tools.map((tool) => tool.name), ['inspect_research_inputs']);
      const inspected = await executeTool('inspect_research_inputs', {}, 'call_research_inputs_1');
      const sourceId = inspected.approved_research.sources[0].source_id;
      return {
        provider: 'scripted-test',
        model: 'fresh-context-fixture',
        response_id: 'response_source_backed_1',
        usage: { total_tokens: 64 },
        tool_calls: [{ call_id: 'call_research_inputs_1', name: 'inspect_research_inputs' }],
        output: {
          summary: 'Fresh indexed reporting is ready for review.',
          findings: [{
            statement: 'A fresh Chicago headline was indexed.',
            classification: 'source_reported',
            source_references: [sourceId],
          }],
          proposed_actions: [],
          knowledge_references: [],
          source_references: [sourceId],
          limitations: ['Only headline metadata was retrieved.'],
          approval_prompt: 'Approve this exact source-backed brief?',
        },
      };
    },
  };
}

function scriptedConnector({ available = true } = {}) {
  const connector = {
    calls: 0,
    availability: () => available
      ? { available: true, providers: ['scripted-news'] }
      : { available: false, providers: [], reason: 'scripted research is unavailable' },
    async search(request) {
      connector.calls += 1;
      return {
        provider: 'scripted-news',
        retrieved_at: '2026-08-25T21:00:00.000Z',
        request: {
          query: request.query,
          timespan: request.timespan,
          max_sources: request.max_sources,
        },
        source_count: 1,
        sources: [{
          source_id: 'source_1234567890abcdef12345678',
          provider: 'scripted-news',
          title: 'Fresh Chicago headline',
          url: 'https://example.test/chicago',
          publisher_name: 'Example',
          publisher_url: 'https://example.test/',
          source_domain: 'example.test',
          published_at: '2026-08-25T20:55:00.000Z',
          source_country: 'United States',
          evidence_scope: 'indexed_headline_and_metadata_only',
          authority: 'none',
          truth_status: 'externally_reported_unverified',
        }],
        boundary: 'Indexed headline metadata only.',
      };
    },
  };
  return connector;
}

async function stores(rootDir, now) {
  const missionStore = await new MissionStore({ rootDir, now }).init();
  const artifactStore = await new ArtifactStore({ rootDir, now }).init();
  const approvalStore = await new ApprovalStore({ rootDir, now }).init();
  const knowledgeStore = await new KnowledgeStore({ rootDir, now }).init();
  const researchStore = await new ResearchStore({ rootDir, now }).init();
  return {
    missionStore,
    artifactStore,
    approvalStore,
    knowledgeStore,
    researchStore,
    researchConnector: scriptedConnector(),
  };
}

test('one primary agent connects two durable review gates to an explicit source-backed pass', async () => {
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
    assert.equal(state.researchConnector.calls, 0);

    const retry = await runtime.run(created.mission.mission_id);
    assert.equal(retry.reused, true);
    assert.equal(retry.artifact.artifact_id, first.artifact.artifact_id);

    const decided = await runtime.decide(first.approval.approval_id, {
      decision: 'approved',
      note: 'Proceed to the source-backed research slice.',
    });
    assert.equal(decided.mission.status, 'approved');
    assert.equal(decided.approval.status, 'approved');
    assert.equal(state.researchConnector.calls, 0, 'approval alone must not run research');

    const researched = await runtime.runResearch(created.mission.mission_id);
    assert.equal(researched.mission.status, 'awaiting_research_approval');
    assert.equal(researched.artifact.kind, 'source_backed_brief');
    assert.equal(researched.research.connector_result.source_count, 1);
    assert.equal(state.researchConnector.calls, 1);
    assert.deepEqual(researched.artifact.content.source_references, [
      'source_1234567890abcdef12345678',
    ]);
    const acceptedResearch = await runtime.decide(researched.approval.approval_id, {
      decision: 'approved',
      note: 'Source-backed brief accepted.',
    });
    assert.equal(acceptedResearch.mission.status, 'research_approved');

    const restarted = await stores(rootDir, now);
    const recovered = await restarted.missionStore.get(created.mission.mission_id);
    assert.equal(recovered.status, 'research_approved');
    assert.equal((await restarted.missionStore.readEvents(created.mission.mission_id)).at(-1).type, 'approval.decided');
    assert.equal((await restarted.researchStore.listForMission(created.mission.mission_id)).length, 1);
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

test('unavailable research does not mutate an approved plan and interrupted research is retryable', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-runtime-research-failure-'));
  const now = () => new Date('2026-08-25T21:45:00.000Z');
  try {
    const state = await stores(rootDir, now);
    const created = await state.missionStore.create(input);
    const runtime = await new PrimaryAgentRuntime({ ...state, modelPort: scriptedPort() }).init();
    const plan = await runtime.run(created.mission.mission_id);
    await runtime.decide(plan.approval.approval_id, { decision: 'approved' });

    const unavailable = new PrimaryAgentRuntime({
      ...state,
      modelPort: scriptedPort(),
      researchConnector: scriptedConnector({ available: false }),
    });
    await assert.rejects(() => unavailable.runResearch(created.mission.mission_id), /unavailable/);
    assert.equal((await state.missionStore.get(created.mission.mission_id)).status, 'approved');

    await state.missionStore.transition(created.mission.mission_id, 'researching');
    await new PrimaryAgentRuntime({ ...state, modelPort: scriptedPort() }).init();
    const recovered = await state.missionStore.get(created.mission.mission_id);
    assert.equal(recovered.status, 'research_failed');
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

test('primary agent can cite only retrieved immutable knowledge chunks', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-runtime-knowledge-'));
  try {
    const state = await stores(rootDir, () => new Date('2026-08-25T23:00:00.000Z'));
    const imported = await state.knowledgeStore.ingest({
      sourceName: 'UNIFIED NARRATIVE INTELLIGENCE MODEL.txt',
      documentKind: 'narrative_model',
      content: 'Narrative intelligence analyzes Chicago events as a temporal sequence of actors and evidence.',
    });
    const created = await state.missionStore.create({
      ...input,
      objective: 'Use narrative intelligence to analyze temporal Chicago events.',
      knowledge_requirements: ['narrative_model'],
    });
    const modelPort = {
      availability: () => ({ available: true, provider: 'scripted-test', model: 'knowledge-fixture' }),
      async runPrimaryAgent({ executeTool }) {
        const inspected = await executeTool('inspect_mission_inputs', {}, 'call_knowledge_1');
        assert.equal(inspected.operator_knowledge.status, 'available');
        const reference = inspected.operator_knowledge.chunks[0].chunk_id;
        return {
          provider: 'scripted-test',
          model: 'knowledge-fixture',
          response_id: 'response_knowledge_1',
          output: {
            summary: 'The operator framework is available for review.',
            observations: [{
              statement: 'The narrative model proposes temporal actor analysis.',
              classification: 'framework_assertion',
            }],
            proposed_actions: [],
            knowledge_references: [reference],
            research_request: {
              needed: false,
              query: '',
              rationale: '',
              timespan: '48h',
              max_sources: 6,
            },
            approval_prompt: 'Approve this source-linked brief?',
          },
        };
      },
    };
    const runtime = await new PrimaryAgentRuntime({ ...state, modelPort }).init();
    const result = await runtime.run(created.mission.mission_id);
    assert.deepEqual(result.mission.knowledge_versions, [imported.manifest.source_sha256]);
    assert.deepEqual(result.artifact.content.knowledge_references, result.artifact.provenance.cited_chunk_ids);
    assert.equal(result.artifact.provenance.knowledge_sources[0].source_sha256, imported.manifest.source_sha256);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('invented knowledge citations fail before an approval artifact is created', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-runtime-forged-'));
  try {
    const state = await stores(rootDir, () => new Date('2026-08-25T23:15:00.000Z'));
    const created = await state.missionStore.create(input);
    const modelPort = {
      availability: () => ({ available: true, provider: 'scripted-test', model: 'forged-fixture' }),
      async runPrimaryAgent({ executeTool }) {
        await executeTool('inspect_mission_inputs', {}, 'call_forged_1');
        return {
          provider: 'scripted-test',
          model: 'forged-fixture',
          response_id: 'response_forged_1',
          output: {
            summary: 'Invalid citation attempt.',
            observations: [],
            proposed_actions: [],
            knowledge_references: ['chunk_0000000000000000_0001'],
            research_request: {
              needed: false,
              query: '',
              rationale: '',
              timespan: '48h',
              max_sources: 6,
            },
            approval_prompt: 'This must not be created.',
          },
        };
      },
    };
    const runtime = await new PrimaryAgentRuntime({ ...state, modelPort }).init();
    await assert.rejects(() => runtime.run(created.mission.mission_id), /was not retrieved/);
    assert.equal((await state.missionStore.get(created.mission.mission_id)).status, 'failed');
    assert.deepEqual(await state.artifactStore.listForMission(created.mission.mission_id), []);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('invented research citations fail before the second approval artifact is created', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-runtime-forged-source-'));
  try {
    const state = await stores(rootDir, () => new Date('2026-08-25T23:30:00.000Z'));
    const created = await state.missionStore.create(input);
    const base = scriptedPort();
    const modelPort = {
      ...base,
      async runSourceBackedAgent({ executeTool }) {
        await executeTool('inspect_research_inputs', {}, 'call_forged_source_1');
        return {
          provider: 'scripted-test',
          model: 'forged-source-fixture',
          response_id: 'response_forged_source_1',
          output: {
            summary: 'Invalid source citation attempt.',
            findings: [{
              statement: 'A forged source claims something.',
              classification: 'source_reported',
              source_references: ['source_000000000000000000000000'],
            }],
            proposed_actions: [],
            knowledge_references: [],
            source_references: ['source_000000000000000000000000'],
            limitations: [],
            approval_prompt: 'This must not be created.',
          },
        };
      },
    };
    const runtime = await new PrimaryAgentRuntime({ ...state, modelPort }).init();
    const plan = await runtime.run(created.mission.mission_id);
    await runtime.decide(plan.approval.approval_id, { decision: 'approved' });
    await assert.rejects(() => runtime.runResearch(created.mission.mission_id), /was not retrieved/);
    const mission = await state.missionStore.get(created.mission.mission_id);
    assert.equal(mission.status, 'research_failed');
    assert.equal((await state.artifactStore.listForMission(created.mission.mission_id)).length, 1);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
