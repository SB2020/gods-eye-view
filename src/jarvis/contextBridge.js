/**
 * Capture a detached, JSON-safe snapshot of the current God's Eye state.
 * Later view mutations cannot rewrite the context stored with a mission.
 */
export function captureJarvisContext(readViewState, now = () => new Date()) {
  if (typeof readViewState !== 'function') throw new Error('Jarvis context reader is required');
  const viewState = readViewState();
  if (!viewState || typeof viewState !== 'object') throw new Error('God’s Eye context is unavailable');
  const capturedAt = now().toISOString();
  let detached;
  try {
    detached = JSON.parse(JSON.stringify(viewState));
  } catch {
    throw new Error('God’s Eye context is not serializable');
  }
  return {
    schema_version: 1,
    source: 'gods-eye-view',
    captured_at: capturedAt,
    view: detached,
  };
}
