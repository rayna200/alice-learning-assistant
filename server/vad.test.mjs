import test from 'node:test';
import assert from 'node:assert/strict';
import { createVad, VAD_DEFAULTS } from '../client/src/avatar/vad.mjs';

function calibrate(vad, frameMs = 20) {
  const count = Math.ceil(VAD_DEFAULTS.calibrationMs / frameMs);
  for (let index = 0; index < count; index += 1) vad.push(0.001, frameMs);
  assert.equal(vad.isCalibrated(), true);
}

test('VAD defaults match 200ms minimum speech and 800ms endpoint silence', () => {
  assert.equal(VAD_DEFAULTS.minSpeechMs, 200);
  assert.equal(VAD_DEFAULTS.endpointSilenceMs, 800);
  assert.equal(VAD_DEFAULTS.maxSpeechMs, 60_000);
});

test('VAD emits start after debounce, then endpoint after 800ms silence', () => {
  const vad = createVad();
  calibrate(vad);
  let started = false;
  for (let index = 0; index < 5; index += 1) {
    const result = vad.push(0.08, 20);
    if (result.event === 'start') started = true;
  }
  assert.equal(started, false, '100ms of speech should not trigger the 120ms debounce yet');
  let start = null;
  for (let index = 0; index < 5; index += 1) {
    const result = vad.push(0.08, 20);
    if (result.event === 'start') start = result;
  }
  assert.ok(start, 'speech should trigger start after 120ms');
  // 100ms of voiced frames keeps speech alive
  for (let index = 0; index < 5; index += 1) vad.push(0.08, 20);
  let ended = null;
  for (let index = 0; index < 50; index += 1) {
    const result = vad.push(0.001, 20);
    if (result.event !== 'none') {
      ended = result;
      break;
    }
  }
  assert.ok(ended, 'silence should endpoint the utterance');
  assert.equal(ended.event, 'end');
  assert.equal(ended.reason, 'endpoint');
  assert.ok(ended.voicedMs >= 200);
});

test('VAD discards utterances shorter than 200ms voiced speech', () => {
  const vad = createVad();
  calibrate(vad);
  let start = null;
  for (let index = 0; index < 7; index += 1) {
    const result = vad.push(0.08, 20);
    if (result.event === 'start') start = result;
  }
  assert.ok(start, '140ms should trigger start');
  let ended = null;
  for (let index = 0; index < 50; index += 1) {
    const result = vad.push(0.001, 20);
    if (result.event !== 'none') {
      ended = result;
      break;
    }
  }
  assert.ok(ended);
  assert.equal(ended.event, 'discard');
  assert.equal(ended.reason, 'too_short');
});

test('VAD resumes speech when voice returns before the endpoint timeout', () => {
  const vad = createVad();
  calibrate(vad);
  for (let index = 0; index < 20; index += 1) vad.push(0.08, 20); // 400ms speech -> started
  for (let index = 0; index < 20; index += 1) {
    assert.equal(vad.push(0.001, 20).event, 'none'); // 400ms silence, not yet 800ms
  }
  assert.equal(vad.getPhase(), 'endpointing');
  for (let index = 0; index < 5; index += 1) {
    assert.equal(vad.push(0.08, 20).event, 'none'); // voice returns
  }
  assert.equal(vad.getPhase(), 'speech');
  for (let index = 0; index < 39; index += 1) {
    assert.equal(vad.push(0.001, 20).event, 'none'); // 780ms silence
  }
  const ended = vad.push(0.001, 20); // 800ms silence
  assert.equal(ended.event, 'end');
  assert.equal(ended.reason, 'endpoint');
});

test('VAD ends at the 60 second maximum and ignores quiet background frames', () => {
  const fast = createVad({ maxSpeechMs: 600 });
  calibrate(fast);
  for (let index = 0; index < 7; index += 1) fast.push(0.08, 20); // start
  let ended = null;
  for (let index = 0; index < 40; index += 1) {
    const result = fast.push(0.08, 20);
    if (result.event !== 'none') {
      ended = result;
      break;
    }
  }
  assert.ok(ended);
  assert.equal(ended.event, 'end');
  assert.equal(ended.reason, 'max');

  const quiet = createVad();
  calibrate(quiet);
  for (let index = 0; index < 100; index += 1) {
    assert.equal(quiet.push(0.001, 20).event, 'none');
  }
  assert.equal(quiet.getPhase(), 'idle');
  assert.equal(quiet.isCapturing(), false);
});

test('VAD reset drops partial speech but keeps calibration', () => {
  const vad = createVad();
  calibrate(vad);
  for (let index = 0; index < 20; index += 1) vad.push(0.08, 20);
  assert.equal(vad.isCapturing(), true);
  vad.reset();
  assert.equal(vad.isCapturing(), false);
  assert.equal(vad.getPhase(), 'idle');
  assert.equal(vad.isCalibrated(), true);
});
