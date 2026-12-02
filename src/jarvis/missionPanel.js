import './missionPanel.css';
import { captureJarvisContext } from './contextBridge.js';

const DEFAULT_OBJECTIVE = 'Investigate the current view and preserve its source-backed context.';

function missionRow(mission, onSelect) {
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'jarvis-mission-select';
  const title = document.createElement('strong');
  title.textContent = mission.title || mission.objective || mission.mission_id;
  const meta = document.createElement('span');
  meta.textContent = `${mission.status} · ${mission.mission_id}`;
  button.append(title, meta);
  button.addEventListener('click', () => onSelect(mission));
  item.append(button);
  return item;
}

function setStatus(element, message, tone = 'idle') {
  element.textContent = message;
  element.dataset.tone = tone;
}

/** Install the minimal durable-mission surface inside God's Eye View. */
export function initJarvisMissionPanel({ readViewState, fetchImpl = globalThis.fetch } = {}) {
  if (typeof document === 'undefined') return null;
  document.getElementById('jarvis-launcher')?.remove();
  document.getElementById('jarvis-mission-panel')?.remove();

  const launcher = document.createElement('button');
  launcher.id = 'jarvis-launcher';
  launcher.type = 'button';
  launcher.textContent = 'JARVIS';
  launcher.setAttribute('aria-expanded', 'false');
  launcher.setAttribute('aria-controls', 'jarvis-mission-panel');

  const panel = document.createElement('aside');
  panel.id = 'jarvis-mission-panel';
  panel.hidden = true;
  panel.setAttribute('aria-label', 'Jarvis mission control');
  panel.innerHTML = `
    <header>
      <div>
        <span class="jarvis-kicker">LOCAL MISSION CORE</span>
        <h2>JARVIS</h2>
      </div>
      <button class="jarvis-close" type="button" aria-label="Close Jarvis mission control">×</button>
    </header>
    <label for="jarvis-objective">MISSION OBJECTIVE</label>
    <textarea id="jarvis-objective" maxlength="2000" rows="4"></textarea>
    <p class="jarvis-boundary">Captures the current globe state. No publishing or external action.</p>
    <p class="jarvis-knowledge-status" role="status">Checking locked operator knowledge…</p>
    <button class="jarvis-create" type="button">CREATE MISSION</button>
    <p class="jarvis-status" role="status" aria-live="polite"></p>
    <section class="jarvis-agent">
      <h3>PRIMARY AGENT</h3>
      <p class="jarvis-selected">Select or create a mission.</p>
      <button class="jarvis-run" type="button" disabled>RUN PRIMARY AGENT</button>
      <button class="jarvis-research" type="button" disabled>RUN APPROVED RESEARCH</button>
    </section>
    <article class="jarvis-review" hidden>
      <header>
        <h3 class="jarvis-review-title">REVIEW BRIEF</h3>
        <span class="jarvis-review-state"></span>
      </header>
      <p class="jarvis-summary"></p>
      <p class="jarvis-research-request" hidden></p>
      <h4>OBSERVATIONS</h4>
      <ul class="jarvis-observations"></ul>
      <h4>PROPOSED ACTIONS</h4>
      <ul class="jarvis-actions"></ul>
      <h4>SOURCE REFERENCES</h4>
      <ul class="jarvis-source-refs"></ul>
      <div class="jarvis-limitations-wrap" hidden>
        <h4>LIMITATIONS</h4>
        <ul class="jarvis-limitations"></ul>
      </div>
      <p class="jarvis-approval-prompt"></p>
      <div class="jarvis-decision-row">
        <button class="jarvis-approve" type="button">APPROVE BRIEF</button>
        <button class="jarvis-reject" type="button">REJECT BRIEF</button>
      </div>
      <p class="jarvis-boundary jarvis-review-boundary">Records the decision only. Nothing is executed or published.</p>
    </article>
    <section>
      <h3>RECENT MISSIONS</h3>
      <ol class="jarvis-missions"></ol>
    </section>
  `;

  const close = panel.querySelector('.jarvis-close');
  const objective = panel.querySelector('#jarvis-objective');
  const create = panel.querySelector('.jarvis-create');
  const status = panel.querySelector('.jarvis-status');
  const knowledgeStatus = panel.querySelector('.jarvis-knowledge-status');
  const missionList = panel.querySelector('.jarvis-missions');
  const selectedMission = panel.querySelector('.jarvis-selected');
  const run = panel.querySelector('.jarvis-run');
  const research = panel.querySelector('.jarvis-research');
  const review = panel.querySelector('.jarvis-review');
  const reviewTitle = panel.querySelector('.jarvis-review-title');
  const reviewState = panel.querySelector('.jarvis-review-state');
  const summary = panel.querySelector('.jarvis-summary');
  const researchRequest = panel.querySelector('.jarvis-research-request');
  const observations = panel.querySelector('.jarvis-observations');
  const actions = panel.querySelector('.jarvis-actions');
  const sourceReferences = panel.querySelector('.jarvis-source-refs');
  const limitationsWrap = panel.querySelector('.jarvis-limitations-wrap');
  const limitations = panel.querySelector('.jarvis-limitations');
  const approvalPrompt = panel.querySelector('.jarvis-approval-prompt');
  const approve = panel.querySelector('.jarvis-approve');
  const reject = panel.querySelector('.jarvis-reject');
  const reviewBoundary = panel.querySelector('.jarvis-review-boundary');
  let currentMission = null;
  let currentArtifact = null;
  let currentApproval = null;
  objective.value = DEFAULT_OBJECTIVE;
  setStatus(status, 'Ready.');

  const fetchJson = async (url, options) => {
    const response = await fetchImpl(url, options);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error || `Jarvis request failed (${response.status})`);
    return payload;
  };

  const renderReview = () => {
    review.hidden = !currentArtifact;
    if (!currentArtifact) return;
    const content = currentArtifact.content || {};
    const sourceBacked = currentArtifact.kind === 'source_backed_brief';
    reviewTitle.textContent = sourceBacked ? 'REVIEW SOURCE-BACKED BRIEF' : 'REVIEW RESEARCH PLAN';
    summary.textContent = content.summary || 'No summary supplied.';
    const reviewEntries = sourceBacked ? (content.findings || []) : (content.observations || []);
    observations.replaceChildren(...reviewEntries.map((entry) => {
      const item = document.createElement('li');
      const badge = document.createElement('span');
      badge.className = 'jarvis-classification';
      badge.textContent = entry.classification || 'unknown';
      const statement = document.createElement('span');
      statement.textContent = entry.statement || '';
      item.append(badge, statement);
      return item;
    }));
    if (!observations.children.length) {
      const empty = document.createElement('li');
      empty.textContent = 'No observations.';
      observations.append(empty);
    }
    actions.replaceChildren(...(content.proposed_actions || []).map((entry) => {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = entry.title || 'Untitled action';
      const rationale = document.createElement('span');
      rationale.textContent = entry.rationale || '';
      item.append(title, rationale);
      return item;
    }));
    if (!actions.children.length) {
      const empty = document.createElement('li');
      empty.textContent = 'No actions proposed.';
      actions.append(empty);
    }
    const request = content.research_request;
    researchRequest.hidden = sourceBacked || !request;
    researchRequest.textContent = !request
      ? ''
      : request.needed
        ? `APPROVED QUERY · ${request.query} · ${request.timespan} · max ${request.max_sources} sources · ${request.rationale}`
        : 'NO EXTERNAL RESEARCH REQUESTED';
    const sourceById = new Map((currentArtifact.provenance?.research_sources || [])
      .map((source) => [source.source_id, source]));
    const references = [
      ...(content.source_references || []),
      ...(content.knowledge_references || []),
    ];
    sourceReferences.replaceChildren(...references.map((reference) => {
      const item = document.createElement('li');
      const source = sourceById.get(reference);
      if (source?.url) {
        const link = document.createElement('a');
        link.href = source.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = `${reference} · ${source.source_domain} · ${source.title}`;
        item.append(link);
      } else {
        item.textContent = reference;
      }
      return item;
    }));
    if (!sourceReferences.children.length) {
      const empty = document.createElement('li');
      empty.textContent = sourceBacked ? 'No sources or operator-knowledge chunks cited.' : 'No operator-knowledge chunks cited.';
      sourceReferences.append(empty);
    }
    const limitationItems = content.limitations || [];
    limitationsWrap.hidden = !sourceBacked;
    limitations.replaceChildren(...limitationItems.map((entry) => {
      const item = document.createElement('li');
      item.textContent = entry;
      return item;
    }));
    approvalPrompt.textContent = currentApproval?.prompt || content.approval_prompt || '';
    const approvalStatus = currentApproval?.status || 'pending';
    reviewState.textContent = approvalStatus;
    approve.disabled = approvalStatus !== 'pending';
    reject.disabled = approvalStatus !== 'pending';
    reviewBoundary.textContent = sourceBacked
      ? 'This decision records review of the exact source-backed brief. Nothing is published or executed.'
      : 'This decision authorizes only the exact research request. Research still requires the separate RUN APPROVED RESEARCH action.';
  };

  const renderMission = () => {
    if (!currentMission) {
      selectedMission.textContent = 'Select or create a mission.';
      run.disabled = true;
      research.disabled = true;
      currentArtifact = null;
      currentApproval = null;
      renderReview();
      return;
    }
    selectedMission.textContent = `${currentMission.title || currentMission.objective} · ${currentMission.status}`;
    run.disabled = !['active', 'failed'].includes(currentMission.status);
    run.textContent = currentMission.status === 'failed' ? 'RETRY PRIMARY AGENT' : 'RUN PRIMARY AGENT';
    const researchNeeded = currentArtifact?.kind === 'primary_agent_brief'
      && currentArtifact.content?.research_request?.needed;
    research.disabled = !researchNeeded || !['approved', 'research_failed'].includes(currentMission.status);
    research.textContent = currentMission.status === 'research_failed'
      ? 'RETRY APPROVED RESEARCH'
      : 'RUN APPROVED RESEARCH';
    renderReview();
  };

  const loadMissionRecords = async (mission) => {
    currentMission = mission;
    currentArtifact = null;
    currentApproval = null;
    const [artifactPayload, approvalPayload] = await Promise.all([
      mission.latest_artifact_id
        ? fetchJson(`/api/jarvis/artifacts/${mission.latest_artifact_id}`).catch(() => null)
        : null,
      mission.pending_approval_id
        ? fetchJson(`/api/jarvis/approvals/${mission.pending_approval_id}`).catch(() => null)
        : null,
    ]);
    currentArtifact = artifactPayload?.artifact || null;
    currentApproval = approvalPayload?.approval || null;
    renderMission();
  };

  const renderMissions = (missions) => {
    missionList.replaceChildren(...missions.slice(0, 8).map((mission) => (
      missionRow(mission, (selected) => void loadMissionRecords(selected))
    )));
    if (!missions.length) {
      const empty = document.createElement('li');
      empty.className = 'jarvis-empty';
      empty.textContent = 'No missions yet.';
      missionList.append(empty);
    }
  };

  const loadMissions = async () => {
    try {
      const response = await fetchImpl('/api/jarvis/missions?limit=8', { cache: 'no-store' });
      if (!response.ok) throw new Error('Mission history unavailable');
      const payload = await response.json();
      const missions = payload.missions || [];
      renderMissions(missions);
      const selected = missions.find((mission) => mission.mission_id === currentMission?.mission_id)
        || missions[0]
        || null;
      if (selected) await loadMissionRecords(selected);
      else renderMission();
    } catch {
      renderMissions([]);
      renderMission();
    }
  };

  const loadKnowledgeStatus = async () => {
    try {
      const payload = await fetchJson('/api/jarvis/knowledge', { cache: 'no-store' });
      const sources = payload.sources || [];
      knowledgeStatus.textContent = sources.length
        ? `${sources.length} content-locked operator sources ready · unverified · no authority`
        : 'No operator knowledge imported · context-only mode';
      knowledgeStatus.dataset.ready = sources.length ? 'true' : 'false';
    } catch {
      knowledgeStatus.textContent = 'Operator knowledge status unavailable · context-only mode';
      knowledgeStatus.dataset.ready = 'false';
    }
  };

  const setOpen = (open) => {
    panel.hidden = !open;
    launcher.setAttribute('aria-expanded', String(open));
    if (open) {
      void Promise.all([loadMissions(), loadKnowledgeStatus()]);
      objective.focus();
    }
  };

  launcher.addEventListener('click', () => setOpen(panel.hidden));
  close.addEventListener('click', () => {
    setOpen(false);
    launcher.focus();
  });
  create.addEventListener('click', async () => {
    const requestedObjective = objective.value.trim();
    if (!requestedObjective) {
      setStatus(status, 'Enter a mission objective.', 'error');
      objective.focus();
      return;
    }
    create.disabled = true;
    setStatus(status, 'Capturing current context…', 'busy');
    const idempotencyKey = globalThis.crypto?.randomUUID?.()
      || `jarvis-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      const context = captureJarvisContext(readViewState);
      const response = await fetchImpl('/api/jarvis/missions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          objective: requestedObjective,
          operator_directive: 'Preserve source-backed context. Do not publish or perform external actions.',
          context,
          requested_outputs: ['context_snapshot'],
          forbidden_actions: ['publish', 'external_action'],
          approval_points: ['approve_analysis', 'approve_final_assets'],
          knowledge_requirements: ['iia_framework', 'narrative_model', 'repository_links'],
        }),
      });
      const payload = await response.json();
      if (!response.ok || !payload?.mission) {
        throw new Error(payload?.error || 'Mission creation failed');
      }
      currentMission = payload.mission;
      currentArtifact = null;
      currentApproval = null;
      renderMission();
      setStatus(status, `Mission saved: ${payload.mission.mission_id}`, 'success');
      await loadMissions();
    } catch (error) {
      setStatus(status, error?.message || 'Mission creation failed', 'error');
    } finally {
      create.disabled = false;
    }
  });

  run.addEventListener('click', async () => {
    if (!currentMission || run.disabled) return;
    run.disabled = true;
    setStatus(status, 'Primary agent is inspecting durable context and locked sources…', 'busy');
    try {
      const payload = await fetchJson(`/api/jarvis/missions/${currentMission.mission_id}/run`, {
        method: 'POST',
      });
      currentMission = payload.mission;
      currentArtifact = payload.artifact;
      currentApproval = payload.approval;
      renderMission();
      setStatus(status, 'Brief ready for operator review.', 'success');
      await loadMissions();
    } catch (error) {
      const message = error?.message || 'Primary agent run failed';
      await loadMissions();
      setStatus(status, message, 'error');
    }
  });

  research.addEventListener('click', async () => {
    if (!currentMission || research.disabled) return;
    research.disabled = true;
    setStatus(status, 'Collecting bounded source metadata and preparing a cited brief…', 'busy');
    try {
      const payload = await fetchJson(`/api/jarvis/missions/${currentMission.mission_id}/research`, {
        method: 'POST',
      });
      currentMission = payload.mission;
      currentArtifact = payload.artifact;
      currentApproval = payload.approval;
      renderMission();
      setStatus(status, 'Source-backed brief ready for separate operator review.', 'success');
      await loadMissions();
    } catch (error) {
      const message = error?.message || 'Approved research failed';
      await loadMissions();
      setStatus(status, message, 'error');
    }
  });

  const decide = async (decision) => {
    if (!currentApproval || currentApproval.status !== 'pending') return;
    approve.disabled = true;
    reject.disabled = true;
    setStatus(status, `Recording ${decision} decision…`, 'busy');
    try {
      const payload = await fetchJson(`/api/jarvis/approvals/${currentApproval.approval_id}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      });
      currentMission = payload.mission;
      currentArtifact = payload.artifact;
      currentApproval = payload.approval;
      renderMission();
      const stage = currentArtifact?.kind === 'source_backed_brief' ? 'Source-backed brief' : 'Research plan';
      setStatus(status, `${stage} ${decision}. Nothing was published or executed.`, 'success');
      await loadMissions();
    } catch (error) {
      setStatus(status, error?.message || 'Approval decision failed', 'error');
      renderReview();
    }
  };

  approve.addEventListener('click', () => void decide('approved'));
  reject.addEventListener('click', () => void decide('rejected'));

  document.body.append(launcher, panel);
  void Promise.all([loadMissions(), loadKnowledgeStatus()]);

  return {
    open: () => setOpen(true),
    close: () => setOpen(false),
    destroy() {
      launcher.remove();
      panel.remove();
    },
  };
}
