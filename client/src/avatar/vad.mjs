export const VAD_DEFAULTS = {
  calibrationMs: 200,
  startDebounceMs: 120,
  minSpeechMs: 200,
  endpointSilenceMs: 800,
  maxSpeechMs: 60_000,
  minStartRms: 0.015,
  minStopRms: 0.008,
  noiseStartMultiplier: 3,
  noiseStopMultiplier: 2,
  maxNoiseFloor: 0.015,
};

export function createVad(overrides = {}) {
  const cfg = { ...VAD_DEFAULTS, ...overrides };
  let calibrated = false;
  let calibrationElapsed = 0;
  let calibrationWeighted = 0;
  let noiseFloor = 0;
  let capturing = false;
  let aboveMs = 0;
  let speechMs = 0;
  let voicedMs = 0;
  let silenceMs = 0;

  const thresholds = () => ({
    start: Math.max(cfg.minStartRms, noiseFloor * cfg.noiseStartMultiplier),
    stop: Math.max(cfg.minStopRms, noiseFloor * cfg.noiseStopMultiplier),
  });

  const reset = ({ recalibrate = false } = {}) => {
    capturing = false;
    aboveMs = 0;
    speechMs = 0;
    voicedMs = 0;
    silenceMs = 0;
    if (recalibrate) {
      calibrated = false;
      calibrationElapsed = 0;
      calibrationWeighted = 0;
      noiseFloor = 0;
    }
  };

  const getPhase = () => {
    if (!calibrated) return 'calibrating';
    if (!capturing) return 'idle';
    return silenceMs > 0 ? 'endpointing' : 'speech';
  };

  const push = (rms, frameMs) => {
    const duration = Number.isFinite(frameMs) && frameMs > 0 ? frameMs : 0;
    const value = Number.isFinite(rms) ? Math.max(0, rms) : 0;
    if (duration <= 0) {
      return { event: 'none', phase: getPhase(), rms: value, thresholds: thresholds() };
    }

    if (!calibrated) {
      calibrationElapsed += duration;
      calibrationWeighted += value * duration;
      noiseFloor = Math.min(
        cfg.maxNoiseFloor,
        calibrationElapsed > 0 ? calibrationWeighted / calibrationElapsed : 0,
      );
      if (calibrationElapsed >= cfg.calibrationMs) calibrated = true;
      return {
        event: 'none',
        phase: 'calibrating',
        rms: value,
        thresholds: thresholds(),
        noiseFloor,
      };
    }

    const th = thresholds();

    if (!capturing) {
      if (value < th.stop) {
        noiseFloor = Math.min(
          cfg.maxNoiseFloor,
          noiseFloor * 0.98 + value * 0.02,
        );
      }
      if (value >= th.start) {
        aboveMs += duration;
        if (aboveMs >= cfg.startDebounceMs) {
          capturing = true;
          speechMs = aboveMs;
          voicedMs = aboveMs;
          silenceMs = 0;
          aboveMs = 0;
          return {
            event: 'start',
            phase: 'speech',
            rms: value,
            thresholds: th,
            noiseFloor,
            speechMs,
            voicedMs,
          };
        }
      } else {
        aboveMs = 0;
      }
      return {
        event: 'none',
        phase: 'idle',
        rms: value,
        thresholds: th,
        noiseFloor,
      };
    }

    speechMs += duration;
    if (value >= th.stop) {
      voicedMs += duration;
      silenceMs = 0;
    } else {
      silenceMs += duration;
    }

    if (speechMs >= cfg.maxSpeechMs) {
      const summary = { speechMs, voicedMs, silenceMs };
      reset();
      return { event: 'end', reason: 'max', phase: 'idle', ...summary };
    }

    if (silenceMs >= cfg.endpointSilenceMs) {
      const summary = { speechMs, voicedMs, silenceMs };
      const enough = voicedMs >= cfg.minSpeechMs;
      reset();
      return enough
        ? { event: 'end', reason: 'endpoint', phase: 'idle', ...summary }
        : { event: 'discard', reason: 'too_short', phase: 'idle', ...summary };
    }

    return {
      event: 'none',
      phase: silenceMs > 0 ? 'endpointing' : 'speech',
      rms: value,
      thresholds: th,
      noiseFloor,
      speechMs,
      voicedMs,
      silenceMs,
    };
  };

  return {
    push,
    reset,
    isCapturing: () => capturing,
    getPhase,
    isCalibrated: () => calibrated,
  };
}
