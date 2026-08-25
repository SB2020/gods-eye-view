import {
  MissionValidationError,
  boundedText,
  isPlainObject,
} from './missionSchema.js';
import { createMissionInputsTool } from './tools/missionInputsTool.js';

function runtimeError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function clippedError(value) {
  return String(value || 'Primary agent run failed.').trim().slice(0, 1_000);
}

function boundedAgentOutput(value, { allowedKnowledgeChunkIds = [] } = {}) {
  if (!isPlainObject(value)) throw new MissionValidationError('primary agent output must be an object', 502);
  if (!Array.isArray(value.observations) || value.observations.length > 24) {
    throw new MissionValidationError('primary agent observations are invalid', 502);
  }
  if (!Array.isArray(value.proposed_actions) || value.proposed_actions.length > 12) {
    throw new MissionValidationError('primary agent proposed actions are invalid', 502);
  }
  if (!Array.isArray(value.knowledge_references) || value.knowledge_references.length > 24) {
    throw new MissionValidationError('primary agent knowledge references are invalid', 502);
  }
  const allowedReferences = new Set(allowedKnowledgeChunkIds);
  const knowledgeReferences = [...new Set(value.knowledge_references.map((reference) => (
    boundedText(reference, 'knowledge reference', 160, { required: true })
  )))];
  if (knowledgeReferences.some((reference) => !allowedReferences.has(reference))) {
    throw new MissionValidationError('primary agent cited knowledge that was not retrieved', 502);
  }
  return {
    summary: boundedText(value.summary, 'agent summary', 4_000, { required: true }),
    observations: value.observations.map((item) => {
      if (!isPlainObject(item) || !['observed', 'inference', 'framework_assertion'].includes(item.classification)) {
        throw new MissionValidationError('primary agent observation is invalid', 502);
      }
      return {
        statement: boundedText(item.statement, 'observation statement', 2_000, { required: true }),
        classification: item.classification,
      };
    }),
    proposed_actions: value.proposed_actions.map((item) => {
      if (!isPlainObject(item) || typeof item.requires_external_approval !== 'boolean') {
        throw new MissionValidationError('primary agent proposed action is invalid', 502);
      }
      return {
        title: boundedText(item.title, 'proposed action title', 240, { required: true }),
        rationale: boundedText(item.rationale, 'proposed action rationale', 2_000, { required: true }),
        requires_external_approval: item.requires_external_approval,
      };
    }),
    knowledge_references: knowledgeReferences,
    approval_prompt: boundedText(value.approval_prompt, 'approval prompt', 1_000, { required: true }),
  };
}

/** One-primary-agent runtime with a bounded tool surface and durable approval stop. */
export class PrimaryAgentRuntime {
  constructor({ missionStore, artifactStore, approvalStore, knowledgeStore, modelPort, maxConcurrent = 1 } = {}) {
    if (!missionStore || !artifactStore || !approvalStore || !knowledgeStore || !modelPort) {
      throw new Error('PrimaryAgentRuntime stores, knowledgeStore, and modelPort are required');
    }
    this.missionStore = missionStore;
    this.artifactStore = artifactStore;
    this.approvalStore = approvalStore;
    this.knowledgeStore = knowledgeStore;
    this.modelPort = modelPort;
    this.maxConcurrent = Math.max(1, Math.min(4, Number.parseInt(maxConcurrent, 10) || 1));
    this.activeRuns = 0;
    this.runs = new Map();
  }

  async init() {
    const missions = await this.missionStore.list({ limit: 200 });
    for (const mission of missions.filter((candidate) => candidate.status === 'running')) {
      await this.missionStore.transition(mission.mission_id, 'failed', {
        patch: { error_state: 'Primary agent run was interrupted by a service restart.' },
        eventType: 'agent.run.interrupted',
      });
    }
    return this;
  }

  availability() {
    return this.modelPort.availability?.() || { available: true, provider: 'unknown', model: 'unknown' };
  }

  async bundleForMission(mission) {
    const artifact = mission?.latest_artifact_id
      ? await this.artifactStore.get(mission.latest_artifact_id)
      : null;
    const approval = mission?.pending_approval_id
      ? await this.approvalStore.get(mission.pending_approval_id)
      : null;
    return { mission, artifact, approval };
  }

  async run(missionId) {
    const availability = this.availability();
    if (!availability.available) throw runtimeError(availability.reason || 'Primary agent is unavailable', 503);
    if (this.runs.has(missionId)) return this.runs.get(missionId);
    if (this.activeRuns >= this.maxConcurrent) {
      throw runtimeError('Primary agent is already running another mission', 429);
    }
    this.activeRuns += 1;
    const pending = this.runUnlocked(missionId);
    this.runs.set(missionId, pending);
    try {
      return await pending;
    } finally {
      if (this.runs.get(missionId) === pending) this.runs.delete(missionId);
      this.activeRuns -= 1;
    }
  }

  async runUnlocked(missionId) {
    let mission = await this.missionStore.get(missionId);
    if (!mission) throw runtimeError('mission not found', 404);
    if (['awaiting_approval', 'approved', 'rejected'].includes(mission.status)) {
      return { ...(await this.bundleForMission(mission)), reused: true };
    }
    if (!['active', 'failed'].includes(mission.status)) {
      throw runtimeError(`mission is ${mission.status}`, 409);
    }

    mission = await this.missionStore.transition(missionId, 'running', {
      patch: { error_state: null },
      eventType: 'agent.run.started',
      eventData: this.availability(),
    });
    const inputsTool = createMissionInputsTool(mission, this.knowledgeStore);
    let inspectedInputs = null;
    try {
      const result = await this.modelPort.runPrimaryAgent({
        mission,
        tools: [inputsTool.definition],
        executeTool: async (name, args, callId) => {
          const output = await inputsTool.execute(name, args);
          inspectedInputs = output;
          await this.missionStore.appendEvent(missionId, 'agent.tool.called', {
            tool: name,
            call_id: callId || null,
            context_sha256: output.context_sha256,
            knowledge_status: output.operator_knowledge.status,
            knowledge_source_sha256s: output.operator_knowledge.sources.map((source) => source.source_sha256),
            retrieved_chunk_ids: output.operator_knowledge.chunks.map((chunk) => chunk.chunk_id),
          });
          return output;
        },
      });
      if (!inspectedInputs) throw new MissionValidationError('primary agent did not inspect mission inputs', 502);
      const retrievedChunkIds = inspectedInputs.operator_knowledge.chunks.map((chunk) => chunk.chunk_id);
      const content = boundedAgentOutput(result.output, { allowedKnowledgeChunkIds: retrievedChunkIds });
      const artifact = await this.artifactStore.create({
        missionId,
        kind: 'primary_agent_brief',
        content,
        provenance: {
          provider: result.provider,
          model: result.model,
          response_id: result.response_id,
          context_sha256: inspectedInputs.context_sha256,
          knowledge_status: inspectedInputs.operator_knowledge.status,
          knowledge_sources: inspectedInputs.operator_knowledge.sources.map((source) => ({
            source_name: source.source_name,
            document_kind: source.document_kind,
            source_sha256: source.source_sha256,
          })),
          retrieved_chunk_ids: retrievedChunkIds,
          cited_chunk_ids: content.knowledge_references,
          usage: result.usage || {},
          tool_calls: result.tool_calls || [],
        },
      });
      const approval = await this.approvalStore.create({
        missionId,
        artifactId: artifact.artifact_id,
        artifactSha256: artifact.sha256,
        prompt: content.approval_prompt,
      });
      mission = await this.missionStore.transition(missionId, 'awaiting_approval', {
        patch: {
          latest_artifact_id: artifact.artifact_id,
          pending_approval_id: approval.approval_id,
          knowledge_versions: inspectedInputs.operator_knowledge.sources.map((source) => source.source_sha256),
          error_state: null,
        },
        eventType: 'approval.requested',
        eventData: {
          artifact_id: artifact.artifact_id,
          artifact_sha256: artifact.sha256,
          approval_id: approval.approval_id,
        },
      });
      return { mission, artifact, approval, reused: false };
    } catch (error) {
      const current = await this.missionStore.get(missionId);
      if (current?.status === 'running') {
        await this.missionStore.transition(missionId, 'failed', {
          patch: { error_state: clippedError(error?.message) },
          eventType: 'agent.run.failed',
          eventData: { error: clippedError(error?.message) },
        });
      }
      throw error;
    }
  }

  async decide(approvalId, { decision, note = '' } = {}) {
    const approval = await this.approvalStore.get(approvalId);
    if (!approval) throw runtimeError('approval not found', 404);
    const artifact = await this.artifactStore.get(approval.artifact_id);
    if (!artifact) throw runtimeError('approval artifact not found', 409);
    const mission = await this.missionStore.get(approval.mission_id);
    if (!mission) throw runtimeError('approval mission not found', 409);
    if (mission.status !== 'awaiting_approval' || mission.pending_approval_id !== approvalId) {
      throw runtimeError('mission is not awaiting this approval', 409);
    }
    const decidedApproval = await this.approvalStore.decide(approvalId, {
      decision,
      note,
      artifactSha256: artifact.sha256,
    });
    const decidedMission = await this.missionStore.transition(
      mission.mission_id,
      decidedApproval.decision,
      {
        patch: {
          approval_decision: decidedApproval.decision,
          approval_decided_at: decidedApproval.decided_at,
        },
        eventType: 'approval.decided',
        eventData: {
          approval_id: approvalId,
          artifact_id: artifact.artifact_id,
          artifact_sha256: artifact.sha256,
          decision: decidedApproval.decision,
        },
      },
    );
    return { mission: decidedMission, artifact, approval: decidedApproval };
  }
}

export { boundedAgentOutput };
