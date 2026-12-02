import test from 'node:test';
import assert from 'node:assert/strict';
import { captureJarvisContext } from './contextBridge.js';

test('Jarvis context capture is timestamped, source-named, and detached', () => {
  const live = { camera: { latitude: 30.2 }, layers: [{ id: 'flights', enabled: true }] };
  const captured = captureJarvisContext(
    () => live,
    () => new Date('2026-08-25T18:00:00.000Z'),
  );
  live.camera.latitude = 0;
  live.layers[0].enabled = false;

  assert.deepEqual(captured, {
    schema_version: 1,
    source: 'gods-eye-view',
    captured_at: '2026-08-25T18:00:00.000Z',
    view: { camera: { latitude: 30.2 }, layers: [{ id: 'flights', enabled: true }] },
  });
});

test('Jarvis context capture fails closed without a serializable live state', () => {
  assert.throws(() => captureJarvisContext(null), /reader is required/);
  assert.throws(() => captureJarvisContext(() => null), /context is unavailable/);
  const circular = {};
  circular.self = circular;
  assert.throws(() => captureJarvisContext(() => circular), /not serializable/);
});
