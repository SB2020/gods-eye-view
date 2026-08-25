import './missionPanel.css';
import { captureJarvisContext } from './contextBridge.js';

const DEFAULT_OBJECTIVE = 'Investigate the current view and preserve its source-backed context.';

function missionRow(mission) {
  const item = document.createElement('li');
  const title = document.createElement('strong');
  title.textContent = mission.title || mission.objective || mission.mission_id;
  const meta = document.createElement('span');
  meta.textContent = `${mission.status} · ${mission.mission_id}`;
  item.append(title, meta);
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
    <button class="jarvis-create" type="button">CREATE MISSION</button>
    <p class="jarvis-status" role="status" aria-live="polite"></p>
    <section>
      <h3>RECENT MISSIONS</h3>
      <ol class="jarvis-missions"></ol>
    </section>
  `;

  const close = panel.querySelector('.jarvis-close');
  const objective = panel.querySelector('#jarvis-objective');
  const create = panel.querySelector('.jarvis-create');
  const status = panel.querySelector('.jarvis-status');
  const missionList = panel.querySelector('.jarvis-missions');
  objective.value = DEFAULT_OBJECTIVE;
  setStatus(status, 'Ready.');

  const renderMissions = (missions) => {
    missionList.replaceChildren(...missions.slice(0, 8).map(missionRow));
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
      renderMissions(payload.missions || []);
    } catch {
      renderMissions([]);
    }
  };

  const setOpen = (open) => {
    panel.hidden = !open;
    launcher.setAttribute('aria-expanded', String(open));
    if (open) {
      void loadMissions();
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
        }),
      });
      const payload = await response.json();
      if (!response.ok || !payload?.mission) {
        throw new Error(payload?.error || 'Mission creation failed');
      }
      setStatus(status, `Mission saved: ${payload.mission.mission_id}`, 'success');
      await loadMissions();
    } catch (error) {
      setStatus(status, error?.message || 'Mission creation failed', 'error');
    } finally {
      create.disabled = false;
    }
  });

  document.body.append(launcher, panel);
  void loadMissions();

  return {
    open: () => setOpen(true),
    close: () => setOpen(false),
    destroy() {
      launcher.remove();
      panel.remove();
    },
  };
}
