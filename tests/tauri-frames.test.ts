import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('tray visibility keeps the TV active and supplies hidden or stalled native frames once', () => {
  let physicallyHidden = false;
  class Document extends EventTarget {
    get hidden() { return physicallyHidden; }
    get visibilityState() { return physicallyHidden ? 'hidden' : 'visible'; }
  }
  const document = new Document();
  const nativeFrames = new Map<number, FrameRequestCallback>();
  const timers: (() => void)[] = [];
  let nextId = 0, now = 0;
  const window = {
    requestAnimationFrame(callback: FrameRequestCallback) {
      nativeFrames.set(++nextId, callback);
      return nextId;
    },
    cancelAnimationFrame(id: number) { nativeFrames.delete(id); },
  };
  runInNewContext(readFileSync('assets/tauri-frames.js', 'utf8'), {
    document, Document, window, performance: { now: () => now },
    setTimeout: (callback: () => void) => timers.push(callback),
  });

  const deliveries: number[] = [];
  const record = (time: number) => deliveries.push(time);
  const tick = (time: number) => {
    now = time;
    assert.equal(timers.length, 1);
    timers.shift()!();
  };
  const visible = window.requestAnimationFrame(record);
  const cancelled = window.requestAnimationFrame(record);
  window.cancelAnimationFrame(cancelled);
  assert.equal(nativeFrames.has(cancelled), false);
  nativeFrames.get(visible)!(10);
  nativeFrames.delete(visible);
  assert.deepEqual(deliveries, [10]);

  now = 90;
  const pending = window.requestAnimationFrame(record);
  physicallyHidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(document.hidden, false);
  assert.equal(document.visibilityState, 'visible');
  tick(100);
  assert.deepEqual(deliveries, [10, 100]);
  assert.equal(nativeFrames.has(pending), false);

  const restored = window.requestAnimationFrame(record);
  physicallyHidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  nativeFrames.get(restored)!(116);
  nativeFrames.delete(restored);
  tick(200);
  assert.deepEqual(deliveries, [10, 100, 116]);
  assert.equal(timers.length, 0);

  // An iconified surface may remain physically visible with a native frame
  // already queued. Recover that request while leaving a recent one to WebKit.
  const stalled = window.requestAnimationFrame(record);
  const lateNative = nativeFrames.get(stalled)!;
  now = 290;
  const recent = window.requestAnimationFrame(record);
  tick(300);
  assert.equal(nativeFrames.has(stalled), false);
  assert.deepEqual(deliveries, [10, 100, 116, 300]);
  lateNative(301);
  nativeFrames.get(recent)!(304);
  nativeFrames.delete(recent);
  tick(400);
  assert.deepEqual(deliveries, [10, 100, 116, 300, 304]);
  assert.equal(timers.length, 0);
});
