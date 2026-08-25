import {
  MissionValidationError,
  boundedText,
  isPlainObject,
} from './missionSchema.js';
import { createMissionInputsTool } from './tools/missionInputsTool.js';
import { createResearchInputsTool } from './tools/researchInputsTool.js';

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
  if (!isPlainObject(value.research_request) || typeof value.research_request.needed !== 'boolean') {
    throw new MissionValidationError('primary agent research request is invalid', 502);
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
    research_request: {
      needed: value.research_request.needed,
      query: boundedText(
        value.research_request.query,
        'research query',
        240,
        { required: value.research_request.needed },
      ),
      rationale: boundedText(
        value.research_request.rationale,
        'research rationale',
        2_000,
        { required: value.research_request.needed },
      ),
      timespan: ['24h', '48h', '7d'].includes(value.research_request.timespan)
        ? value.research_request.timespan
        : '48h',
      max_sources: Math.max(1, Math.min(8, Number.parseInt(value.research_request.max_sources, 10) || 6)),
    },
    approval_prompt: boundedText(value.approval_prompt, 'approval prompt', 1_000, { required: true }),
  };
}

function boundedStringArray(value, label, { maxItems = 24, maxChars = 2_000 } = {}) {
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new MissionValidationError(`${label} are invalid`, 502);
  }
  return [...new Set(value.map((entry) => boundedText(entry, label, maxChars, { required: true })))];
}

function boundedSourceBackedOutput(value, {
  allowedKnowledgeChunkIds = [],
  allowedSourceIds = [],
} = {}) {
  if (!isPlainObject(value)) throw new MissionValidationError('source-backed output must be an object', 502);
  if (!Array.isArray(value.findings) || value.findings.length > 24) {
    throw new MissionValidationError('source-backed findings are invalid', 502);
  }
  if (!Array.isArray(value.proposed_actions) || value.proposed_actions.length > 12) {
    throw new MissionValidationError('source-backed proposed actions are invalid', 502);
  }
  const allowedSources = new Set(allowedSourceIds);
  const allowedKnowledge = new Set(allowedKnowledgeChunkIds);
  const findings = value.findings.map((item) => {
    if (!isPlainObject(item) || !['source_reported', 'inference', 'framework_assertion'].includes(item.classification)) {
      throw new MissionValidationError('source-backed finding is invalid', 502);
    }
    const references = boundedStringArray(item.source_references, 'finding source references', {
      maxItems: 8,
      maxChars: 160,
    });
    if (references.some((reference) => !allowedSources.has(reference))) {
      throw new MissionValidationError('source-backed brief cited a source that was not retrieved', 502);
    }
    if (item.classification === 'source_reported' && !references.length) {
      throw new MissionValidationError('source-reported findings require a retrieved source', 502);
    }
    return {
      statement: boundedText(item.statement, 'finding statement', 2_000, { required: true }),
      classification: item.classification,
      source_references: references,
    };
  });
  const sourceReferences = boundedStringArray(value.source_references, 'source references', {
    maxItems: 24,
    maxChars: 160,
  });
  if (sourceReferences.some((reference) => !allowedSources.has(reference))) {
    throw new MissionValidationError('source-backed brief cited a source that was not retrieved', 502);
  }
  const findingReferences = [...new Set(findings.flatMap((finding) => finding.source_references))].sort();
  if (JSON.stringify([...sourceReferences].sort()) !== JSON.stringify(findingReferences)) {
    throw new MissionValidationError('source reference ledger does not match finding citations', 502);
  }
  const knowledgeReferences = boundedStringArray(value.knowledge_references, 'knowledge references', {
    maxItems: 24,
    maxChars: 160,
  });
  if (knowledgeReferences.some((reference) => !allowedKnowledge.has(reference))) {
    throw new MissionValidationError('source-backed brief cited knowledge that was not retrieved', 502);
  }
  return {
    summary: boundedText(value.summary, 'source-backed summary', 4_000, { required: true }),
    findings,
    proposed_actions: value.proposed_actions.map((item) => {
      if (!isPlainObject(item) || typeof item.requires_external_approval !== 'boolean') {
        throw new MissionValidationError('source-backed proposed action is invalid', 502);
      }
      return {
        title: boundedText(item.title, 'proposed action title', 240, { required: true }),
        rationale: boundedText(item.rationale, 'proposed action rationale', 2_000, { required: true }),
        requires_external_approval: item.requires_external_approval,
      };
    }),
    knowledge_references: knowledgeReferences,
    source_references: sourceReferences,
    limitations: boundedStringArray(value.limitations, 'source-backed limitations', {
      maxItems: 12,
      maxChars: 1_000,
    }),
    approval_prompt: boundedText(value.approval_prompt, 'approval prompt', 1_000, { required: true }),
  };
}

/** One-primary-agent runtime with a bounded tool surface and durable approval stop. */
export class PrimaryAgentRuntime {
  constructor({
    missionStore,
    artifactStore,
    approvalStore,
    knowledgeStore,
    researchStore,
    researchConnector,
    modelPort,
    maxConcurrent = 1,
  } = {}) {
    if (!missionStore || !artifactStore || !approvalStore || !knowledgeStore
      || !researchStore || !researchConnector || !modelPort) {
      throw new Error('PrimaryAgentRuntime stores, research connector, and modelPort are required');
    }
    this.missionStore = missionStore;
    this.artifactStore = artifactStore;
    this.approvalStore = approvalStore;
    this.knowledgeStore = knowledgeStore;
    this.researchStore = researchStore;
    this.researchConnector = researchConnector;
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
    for (const mission of missions.filter((candidate) => candidate.status === 'researching')) {
      await this.missionStore.transition(mission.mission_id, 'research_failed', {
        patch: { error_state: 'Research run was interrupted by a service restart.' },
        eventType: 'research.run.interrupted',
      });
    }
    return this;
  }

  availability() {
    return this.modelPort.availability?.() || { available: true, provider: 'unknown', model: 'unknown' };
  }

  researchAvailability() {
    return this.researchConnector.availability?.() || { available: true, providers: ['unknown'] };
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
    if ([
      'awaiting_approval',
      'approved',
      'rejected',
      'researching',
      'research_failed',
      'awaiting_research_approval',
      'research_approved',
      'research_rejected',
    ].includes(mission.status)) {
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

  async runResearch(missionId) {
    const modelAvailability = this.availability();
    if (!modelAvailability.available) throw runtimeError(modelAvailability.reason || 'Primary agent is unavailable', 503);
    const researchAvailability = this.researchAvailability();
    if (!researchAvailability.available) throw runtimeError(researchAvailability.reason || 'Research connector is unavailable', 503);
    const key = `research:${missionId}`;
    if (this.runs.has(key)) return this.runs.get(key);
    if (this.activeRuns >= this.maxConcurrent) {
      throw runtimeError('Primary agent is already running another mission', 429);
    }
    this.activeRuns += 1;
    const pending = this.runResearchUnlocked(missionId);
    this.runs.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.runs.get(key) === pending) this.runs.delete(key);
      this.activeRuns -= 1;
    }
  }

  async runResearchUnlocked(missionId) {
    let mission = await this.missionStore.get(missionId);
    if (!mission) throw runtimeError('mission not found', 404);
    if (['awaiting_research_approval', 'research_approved', 'research_rejected'].includes(mission.status)) {
      const research = mission.research_run_id ? await this.researchStore.get(mission.research_run_id) : null;
      return { ...(await this.bundleForMission(mission)), research, reused: true };
    }
    if (!['approved', 'research_failed'].includes(mission.status)) {
      throw runtimeError(`mission is ${mission.status}; approve its research plan first`, 409);
    }
    const planArtifact = await this.artifactStore.get(mission.research_plan_artifact_id || mission.latest_artifact_id);
    if (!planArtifact || planArtifact.kind !== 'primary_agent_brief') {
      throw runtimeError('approved research plan artifact is unavailable', 409);
    }
    const planApproval = await this.approvalStore.get(mission.research_plan_approval_id || mission.pending_approval_id);
    if (!planApproval || planApproval.status !== 'approved'
      || planApproval.artifact_id !== planArtifact.artifact_id
      || planApproval.artifact_sha256 !== planArtifact.sha256) {
      throw runtimeError('research plan is not bound to an approved artifact', 409);
    }
    const researchRequest = planArtifact.content?.research_request;
    if (!researchRequest?.needed) throw runtimeError('the approved brief does not request external research', 409);

    mission = await this.missionStore.transition(missionId, 'researching', {
      patch: { error_state: null },
      eventType: 'research.run.started',
      eventData: {
        plan_artifact_id: planArtifact.artifact_id,
        plan_artifact_sha256: planArtifact.sha256,
        query: researchRequest.query,
        providers: this.researchAvailability().providers || [],
      },
    });
    let research = await this.researchStore.findByPlanArtifactSha(planArtifact.sha256);
    let inspectedInputs = null;
    try {
      if (!research) {
        const connectorResult = await this.researchConnector.search(researchRequest);
        ({ research } = await this.researchStore.createOrGet({
          missionId,
          planArtifactId: planArtifact.artifact_id,
          planArtifactSha256: planArtifact.sha256,
          connectorResult,
        }));
      }
      await this.missionStore.appendEvent(missionId, 'research.sources.collected', {
        research_run_id: research.research_run_id,
        research_sha256: research.sha256,
        provider: research.connector_result.provider,
        source_ids: research.connector_result.sources.map((source) => source.source_id),
      });
      const inputsTool = createResearchInputsTool(mission, research, this.knowledgeStore);
      const result = await this.modelPort.runSourceBackedAgent({
        mission,
        research,
        tools: [inputsTool.definition],
        executeTool: async (name, args, callId) => {
          const output = await inputsTool.execute(name, args);
          inspectedInputs = output;
          await this.missionStore.appendEvent(missionId, 'agent.tool.called', {
            stage: 'source_backed_synthesis',
            tool: name,
            call_id: callId || null,
            context_sha256: output.context_sha256,
            research_run_id: research.research_run_id,
            research_sha256: research.sha256,
            source_ids: output.approved_research.sources.map((source) => source.source_id),
            retrieved_chunk_ids: output.operator_knowledge.chunks.map((chunk) => chunk.chunk_id),
          });
          return output;
        },
      });
      if (!inspectedInputs) throw new MissionValidationError('primary agent did not inspect research inputs', 502);
      const sources = inspectedInputs.approved_research.sources;
      const knowledgeChunks = inspectedInputs.operator_knowledge.chunks;
      const content = boundedSourceBackedOutput(result.output, {
        allowedSourceIds: sources.map((source) => source.source_id),
        allowedKnowledgeChunkIds: knowledgeChunks.map((chunk) => chunk.chunk_id),
      });
      const artifact = await this.artifactStore.create({
        missionId,
        kind: 'source_backed_brief',
        content,
        provenance: {
          provider: result.provider,
          model: result.model,
          response_id: result.response_id,
          context_sha256: inspectedInputs.context_sha256,
          research_run_id: research.research_run_id,
          research_sha256: research.sha256,
          research_provider: research.connector_result.provider,
          research_retrieved_at: research.connector_result.retrieved_at,
          research_request: research.connector_result.request,
          research_sources: sources,
          cited_source_ids: content.source_references,
          knowledge_sources: inspectedInputs.operator_knowledge.sources.map((source) => ({
            source_name: source.source_name,
            document_kind: source.document_kind,
            source_sha256: source.source_sha256,
          })),
          retrieved_chunk_ids: knowledgeChunks.map((chunk) => chunk.chunk_id),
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
      mission = await this.missionStore.transition(missionId, 'awaiting_research_approval', {
        patch: {
          latest_artifact_id: artifact.artifact_id,
          pending_approval_id: approval.approval_id,
          research_run_id: research.research_run_id,
          error_state: null,
        },
        eventType: 'approval.requested',
        eventData: {
          stage: 'source_backed_brief',
          artifact_id: artifact.artifact_id,
          artifact_sha256: artifact.sha256,
          approval_id: approval.approval_id,
          research_run_id: research.research_run_id,
        },
      });
      return { mission, artifact, approval, research, reused: false };
    } catch (error) {
      const current = await this.missionStore.get(missionId);
      if (current?.status === 'researching') {
        await this.missionStore.transition(missionId, 'research_failed', {
          patch: {
            error_state: clippedError(error?.message),
            ...(research ? { research_run_id: research.research_run_id } : {}),
          },
          eventType: 'research.run.failed',
          eventData: {
            error: clippedError(error?.message),
            research_run_id: research?.research_run_id || null,
          },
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
    const initialStage = mission.status === 'awaiting_approval';
    const researchStage = mission.status === 'awaiting_research_approval';
    if ((!initialStage && !researchStage) || mission.pending_approval_id !== approvalId) {
      throw runtimeError('mission is not awaiting this approval', 409);
    }
    const decidedApproval = await this.approvalStore.decide(approvalId, {
      decision,
      note,
      artifactSha256: artifact.sha256,
    });
    const nextStatus = initialStage
      ? decidedApproval.decision
      : decidedApproval.decision === 'approved' ? 'research_approved' : 'research_rejected';
    const decidedMission = await this.missionStore.transition(
      mission.mission_id,
      nextStatus,
      {
        patch: {
          ...(initialStage ? {
            approval_decision: decidedApproval.decision,
            approval_decided_at: decidedApproval.decided_at,
            research_plan_artifact_id: artifact.artifact_id,
            research_plan_approval_id: approvalId,
          } : {
            research_approval_decision: decidedApproval.decision,
            research_approval_decided_at: decidedApproval.decided_at,
          }),
        },
        eventType: 'approval.decided',
        eventData: {
          approval_id: approvalId,
          artifact_id: artifact.artifact_id,
          artifact_sha256: artifact.sha256,
          decision: decidedApproval.decision,
          stage: initialStage ? 'research_plan' : 'source_backed_brief',
        },
      },
    );
    return { mission: decidedMission, artifact, approval: decidedApproval };
  }
}

export { boundedAgentOutput, boundedSourceBackedOutput };
