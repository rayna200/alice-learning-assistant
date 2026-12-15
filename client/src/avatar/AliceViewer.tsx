import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import { createVad } from './vad.mjs';

type ExpressionName = 'neutral' | 'question' | 'happy';

type PresenceState = 'idle' | 'thinking' | 'happy' | 'wrong' | 'sleepy';

type TurnPlanLike = {
  affect?: string;
  expression?: Record<string, number>;
  motion?: { name?: string; intensity?: number; duration_ms?: number } | null;
};

const PRESENCE_WEIGHTS: Record<PresenceState, Record<string, number>> = {
  idle: { neutral: 1 },
  thinking: { surprised: 0.55, sad: 0.12, relaxed: 0.1 },
  happy: { happy: 0.65, relaxed: 0.2 },
  wrong: { surprised: 0.45, sad: 0.25, relaxed: 0.05 },
  sleepy: { relaxed: 0.35, sad: 0.1 },
};

type SpeechItem = {
  sentence: string;
  assistantId?: string;
  kind?: string;
  controller: AbortController;
  chunks: Float32Array[];
  done: boolean;
  error: Error | null;
  fetchStarted: boolean;
  wake: (() => void) | null;
};

const EXPRESSIONS: { id: ExpressionName; label: string }[] = [
  { id: 'neutral', label: '标准' },
  { id: 'question', label: '疑问' },
  { id: 'happy', label: '开心' },
];

const EXPRESSION_WEIGHTS: Record<ExpressionName, Record<string, number>> = {
  neutral: { neutral: 1 },
  question: { surprised: 0.7, sad: 0.2, relaxed: 0.05 },
  happy: { happy: 0.45, relaxed: 0.15 },
};

function mergeAudioChunks(chunks: Float32Array[]): Float32Array {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const result = new Float32Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function downsampleBuffer(buffer: Float32Array, inputRate: number, outputRate = 16000): Float32Array {
  if (outputRate >= inputRate) return buffer;
  const ratio = inputRate / outputRate;
  const length = Math.max(1, Math.round(buffer.length / ratio));
  const result = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const start = Math.round(index * ratio);
    const end = Math.min(buffer.length, Math.round((index + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let cursor = start; cursor < end; cursor += 1) {
      sum += buffer[cursor];
      count += 1;
    }
    result[index] = count > 0 ? sum / count : 0;
  }
  return result;
}

function createPlaybackContext(): AudioContext {
  try {
    return new AudioContext({ sampleRate: 24000 });
  } catch {
    return new AudioContext();
  }
}

function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return samples;
  const ratio = toRate / fromRate;
  const length = Math.max(1, Math.round(samples.length * ratio));
  const result = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const position = index / ratio;
    const base = Math.floor(position);
    const fraction = position - base;
    const left = samples[Math.min(base, samples.length - 1)] ?? 0;
    const right = samples[Math.min(base + 1, samples.length - 1)] ?? left;
    result[index] = left + (right - left) * fraction;
  }
  return result;
}

function encodeWav(samples: Float32Array, sampleRate = 16000): Blob {  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (const sample of samples) {
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return new Blob([view], { type: 'audio/wav' });
}

type RecorderState = {
  stream: MediaStream;
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  gain: GainNode;
  chunks: Float32Array[];
  sampleRate: number;
  timer: number;
};

type ContinuousRecorderState = {
  stream: MediaStream;
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  gain: GainNode;
  sampleRate: number;
  vad: ReturnType<typeof createVad>;
  preRoll: Float32Array[];
  utterance: Float32Array[] | null;
  wasGated: boolean;
};

export default function AliceViewer() {
  const mountRef = useRef<HTMLDivElement>(null);
  const vrmRef = useRef<VRM | null>(null);
  const expressionRef = useRef<ExpressionName>('neutral');
  const presenceRef = useRef<PresenceState>('idle');
  const motionRef = useRef<{
    name: string;
    intensity: number;
    durationMs: number;
    startedAt: number;
  } | null>(null);
  const presenceTimerRef = useRef<number | null>(null);
  const speakingRef = useRef(false);
  const mouthRef = useRef(0);
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const speechQueueRef = useRef<SpeechItem[]>([]);
  const speechPlayingRef = useRef(false);
  const speechGenerationRef = useRef(0);
  const activeFetchesRef = useRef(0);
  const playbackCursorRef = useRef(0);
  const [status, setStatus] = useState('正在加载爱丽丝…');
  const [expression, setExpression] = useState<ExpressionName>('neutral');
  const [micNote, setMicNote] = useState('');
  const [micError, setMicError] = useState('');
  const [recording, setRecording] = useState(false);
  const [asrBusy, setAsrBusy] = useState(false);
  const [continuousActive, setContinuousActive] = useState(false);
  const recorderRef = useRef<RecorderState | null>(null);
  const continuousRef = useRef<ContinuousRecorderState | null>(null);
  const asrBusyRef = useRef(false);
  const agentBusyRef = useRef(false);

  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('alice:mic-state', {
        detail: { listening: Boolean(recording || asrBusy || continuousActive) },
      }),
    );
  }, [recording, asrBusy, continuousActive]);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let disposed = false;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xf5f1ea);

    const camera = new THREE.PerspectiveCamera(
      30,
      container.clientWidth / Math.max(container.clientHeight, 1),
      0.1,
      20,
    );
    camera.position.set(0, 1.5, 2.35);
    camera.lookAt(0, 1.25, 0);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(renderer.domElement);

    const hemi = new THREE.HemisphereLight(0xffffff, 0xbbb3a8, 1.6);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 1.4);
    key.position.set(1.5, 2.5, 3);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0xffe8d6, 0.7);
    fill.position.set(-2, 1.5, 1);
    scene.add(fill);

    const lookTarget = new THREE.Object3D();
    lookTarget.position.set(0, 1.35, 3);
    scene.add(lookTarget);

    const clock = new THREE.Clock();
    let blinkCountdown = 2 + Math.random() * 2;
    let blinkRemaining = 0;

    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    loader.load(
      '/assets/avatar.vrm',
      (gltf) => {
        if (disposed) return;
        const vrm = gltf.userData.vrm as VRM;
        vrmRef.current = vrm;

        VRMUtils.removeUnnecessaryVertices(gltf.scene);
        VRMUtils.combineSkeletons(gltf.scene);
        vrm.scene.traverse((obj) => {
          obj.frustumCulled = false;
        });
        scene.add(vrm.scene);

        const h = vrm.humanoid;
        h?.getNormalizedBoneNode('hips')?.rotation.set(0, 0.04, 0.02);
        h?.getNormalizedBoneNode('spine')?.rotation.set(0, -0.02, -0.015);
        h?.getNormalizedBoneNode('chest')?.rotation.set(0, 0, 0.01);
        h?.getNormalizedBoneNode('neck')?.rotation.set(0, -0.03, 0.01);
        h?.getNormalizedBoneNode('head')?.rotation.set(0, 0.02, 0.02);
        h?.getNormalizedBoneNode('leftUpperArm')?.rotation.set(0.12, 0.03, -1.18);
        h?.getNormalizedBoneNode('rightUpperArm')?.rotation.set(0.18, -0.03, 1.2);
        h?.getNormalizedBoneNode('leftLowerArm')?.rotation.set(0, 0, -0.3);
        h?.getNormalizedBoneNode('rightLowerArm')?.rotation.set(0, 0, 0.55);
        h?.getNormalizedBoneNode('leftUpperLeg')?.rotation.set(0.02, 0, 0.01);
        h?.getNormalizedBoneNode('rightUpperLeg')?.rotation.set(0.02, 0, -0.01);
        h?.getNormalizedBoneNode('leftLowerLeg')?.rotation.set(-0.02, 0, 0);
        h?.getNormalizedBoneNode('rightLowerLeg')?.rotation.set(-0.02, 0, 0);

        if (vrm.lookAt) vrm.lookAt.target = lookTarget;
        vrm.expressionManager?.setValue('neutral', 1);
        setStatus('爱丽丝在这儿');
      },
      undefined,
      (error) => {
        console.error(error);
        setStatus('VRM 加载失败，检查 public/assets/avatar.vrm');
      },
    );

    const onPointerMove = (event: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      const y = -(((event.clientY - rect.top) / rect.height) * 2 - 1);
      lookTarget.position.set(x * 0.9, 1.35 + y * 0.35, 2.4);
    };
    window.addEventListener('pointermove', onPointerMove);

    renderer.setAnimationLoop(() => {
      const delta = Math.min(clock.getDelta(), 0.05);
      const t = clock.elapsedTime;
      const vrm = vrmRef.current;

      if (vrm) {
        const chest = vrm.humanoid?.getNormalizedBoneNode('chest');
        if (chest) chest.rotation.x = Math.sin(t * 1.2) * 0.03;

        const hips = vrm.humanoid?.getNormalizedBoneNode('hips');
        const head = vrm.humanoid?.getNormalizedBoneNode('head');
        const leftUpperArm = vrm.humanoid?.getNormalizedBoneNode('leftUpperArm');
        const rightUpperArm = vrm.humanoid?.getNormalizedBoneNode('rightUpperArm');

        vrm.scene.position.x = Math.sin(t * 0.55) * 0.008;
        vrm.scene.position.y = Math.sin(t * 1.2) * 0.004;
        if (hips) hips.rotation.z = 0.02 + Math.sin(t * 0.55) * 0.012;
        if (leftUpperArm) leftUpperArm.rotation.x = 0.12 + Math.sin(t * 0.9) * 0.02;
        if (rightUpperArm) rightUpperArm.rotation.x = 0.18 + Math.sin(t * 0.9 + 0.3) * 0.02;
        const presence = presenceRef.current;
        const heldTilt = presence === 'thinking' ? 0.16 : presence === 'wrong' ? 0.2 : 0;
        let headX = speakingRef.current ? Math.sin(t * 7) * 0.012 : 0;
        let headZ = 0.02 + heldTilt + Math.sin(t * 0.4) * 0.02;
        const activeMotion = motionRef.current;
        if (activeMotion) {
          const elapsed = (performance.now() - activeMotion.startedAt) / 1000;
          const duration = Math.max(0.1, activeMotion.durationMs / 1000);
          const progress = Math.min(1, elapsed / duration);
          const ease = Math.sin(progress * Math.PI);
          if (activeMotion.name === 'nod') headX += ease * 0.18 * activeMotion.intensity;
          else if (activeMotion.name === 'tilt_head') headZ += ease * 0.16 * activeMotion.intensity;
          if (progress >= 1) motionRef.current = null;
        }
        if (head) {
          head.rotation.x = headX;
          head.rotation.z = headZ;
        }
        const neck = vrm.humanoid?.getNormalizedBoneNode('neck');
        if (neck) neck.rotation.z = 0.01 + heldTilt * 0.35;

        blinkCountdown -= delta;
        if (blinkCountdown <= 0 && blinkRemaining <= 0) {
          blinkRemaining = 0.14;
          blinkCountdown = 3 + Math.random() * 3;
        }

        let blink = 0;
        if (blinkRemaining > 0) {
          const progress = 1 - blinkRemaining / 0.14;
          blink = Math.sin(progress * Math.PI);
          blinkRemaining -= delta;
        }
        vrm.expressionManager?.setValue('blink', blink);
        vrm.expressionManager?.setValue('aa', speakingRef.current ? mouthRef.current : 0);
        vrm.update(delta);
      }

      renderer.render(scene, camera);
    });

    const onResize = () => {
      const w = container.clientWidth;
      const h = Math.max(container.clientHeight, 1);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    window.addEventListener('resize', onResize);

    return () => {
      disposed = true;
      renderer.setAnimationLoop(null);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('resize', onResize);
      vrmRef.current?.scene.removeFromParent();
      vrmRef.current = null;
      renderer.dispose();
      renderer.domElement.remove();
      scene.clear();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    const warmup = () => {
      if (!audioContextRef.current) audioContextRef.current = createPlaybackContext();
      if (audioContextRef.current.state === 'suspended') void audioContextRef.current.resume();
    };
    window.addEventListener('pointerdown', warmup, { once: true });
    window.addEventListener('keydown', warmup, { once: true });

    const stopAllSources = () => {
      for (const source of audioSourcesRef.current) {
        try {
          source.stop();
        } catch {
          // already stopped
        }
      }
      audioSourcesRef.current.clear();
    };

    const splitSentences = (text: string) => {
      const parts: string[] = [];
      let rest = text.trim();
      while (rest) {
        const index = rest.search(/[。！？!?；;\n]/);
        if (index < 0) break;
        const sentence = rest.slice(0, index + 1).trim();
        if (sentence) parts.push(sentence);
        rest = rest.slice(index + 1);
      }
      if (rest.trim()) parts.push(rest.trim());
      return parts;
    };

    const createSpeechItem = (
      sentence: string,
      meta: { assistantId?: string; kind?: string } = {},
    ): SpeechItem => ({
      sentence,
      assistantId: meta.assistantId,
      kind: meta.kind,
      controller: new AbortController(),
      chunks: [],
      done: false,
      error: null,
      fetchStarted: false,
      wake: null,
    });

    const wakeItem = (item: SpeechItem) => {
      const wake = item.wake;
      item.wake = null;
      wake?.();
    };

    const waitForItem = (item: SpeechItem) =>
      new Promise<void>((resolve) => {
        const finish = () => {
          item.controller.signal.removeEventListener('abort', finish);
          item.wake = null;
          resolve();
        };
        item.wake = finish;
        if (item.controller.signal.aborted) finish();
        else item.controller.signal.addEventListener('abort', finish, { once: true });
      });

    const bufferedSamples = (item: SpeechItem) =>
      item.chunks.reduce((total, chunk) => total + chunk.length, 0);

    const startFetch = (item: SpeechItem, generation: number) => {
      if (item.fetchStarted || item.controller.signal.aborted) return;
      item.fetchStarted = true;
      activeFetchesRef.current += 1;
      void (async () => {
        try {
          const res = await fetch('/api/tts/stream', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: item.sentence }),
            signal: item.controller.signal,
          });
          if (!res.ok || !res.body) throw new Error(`TTS stream HTTP ${res.status}`);

          const reader = res.body.getReader();
          let carry = new Uint8Array(0);
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (generation !== speechGenerationRef.current || item.controller.signal.aborted) {
              await reader.cancel().catch(() => {});
              return;
            }
            if (!value?.length) continue;

            const merged = new Uint8Array(carry.length + value.length);
            merged.set(carry);
            merged.set(value, carry.length);
            const usable = merged.length - (merged.length % 2);
            carry = merged.slice(usable);
            if (usable === 0) continue;

            const samples = new Float32Array(usable / 2);
            const view = new DataView(merged.buffer, merged.byteOffset, usable);
            for (let index = 0; index < samples.length; index += 1) {
              samples[index] = view.getInt16(index * 2, true) / 32768;
            }
            item.chunks.push(samples);
            wakeItem(item);
          }
        } catch (error) {
          if (item.controller.signal.aborted || generation !== speechGenerationRef.current) return;
          item.error = error instanceof Error ? error : new Error(String(error));
        } finally {
          item.done = true;
          wakeItem(item);
          activeFetchesRef.current = Math.max(0, activeFetchesRef.current - 1);
          if (generation === speechGenerationRef.current && !disposed) pumpPrefetch();
        }
      })();
    };

    const pumpPrefetch = () => {
      if (disposed) return;
      for (const item of speechQueueRef.current) {
        // Breezeblue 当前套餐只允许 1 个并发生成；一次只预取一句，
        // 当前句生成完成后立刻预取下一句，用播放时间掩盖下一句的合成延迟。
        if (activeFetchesRef.current >= 1) break;
        if (!item.fetchStarted) startFetch(item, speechGenerationRef.current);
      }
    };

    const playStreamingSentence = async (item: SpeechItem, generation: number) => {
      if (!item.fetchStarted) startFetch(item, generation);
      pumpPrefetch();

      const ctx = audioContextRef.current ?? createPlaybackContext();
      audioContextRef.current = ctx;
      if (ctx.state === 'suspended') await ctx.resume();

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.connect(ctx.destination);

      let scheduled = false;
      let lastSource: AudioBufferSourceNode | null = null;
      const data = new Uint8Array(analyser.fftSize);

      const tick = () => {
        if (!speakingRef.current || generation !== speechGenerationRef.current) return;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const value of data) {
          const x = (value - 128) / 128;
          sum += x * x;
        }
        mouthRef.current = Math.min(0.8, Math.sqrt(sum / data.length) * 5);
        requestAnimationFrame(tick);
      };

      while (true) {
        if (generation !== speechGenerationRef.current || item.controller.signal.aborted) return;

        if (item.chunks.length === 0) {
          if (item.done) {
            if (item.error && !scheduled) throw item.error;
            break;
          }
          await waitForItem(item);
          continue;
        }

        // 第一块音频先攒 ~350ms，避免网络抖动时一开口就断。
        // 预取完成的句子通常已超过这个量，不会额外等待。
        if (!scheduled && !item.done) {
          while (bufferedSamples(item) < 24000 * 0.35) {
            if (
              item.done ||
              item.error ||
              generation !== speechGenerationRef.current ||
              item.controller.signal.aborted
            ) {
              break;
            }
            await waitForItem(item);
          }
          if (generation !== speechGenerationRef.current || item.controller.signal.aborted) return;
          if (item.chunks.length === 0) {
            if (item.error) throw item.error;
            if (item.done) break;
            continue;
          }
        }

        let samples = item.chunks.shift()!;
        // 网络 chunk 可能很小；合并到 ~200ms 再调度，减少 source 切换和间隙。
        while (samples.length < 24000 * 0.2 && item.chunks.length > 0) {
          const next = item.chunks.shift()!;
          const merged = new Float32Array(samples.length + next.length);
          merged.set(samples);
          merged.set(next, samples.length);
          samples = merged;
        }
        const bufferSamples = resampleLinear(samples, 24000, ctx.sampleRate);
        const buffer = ctx.createBuffer(1, bufferSamples.length, ctx.sampleRate);
        buffer.copyToChannel(bufferSamples, 0);
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(analyser);
        const now = ctx.currentTime;
        const cursor = playbackCursorRef.current;
        const startAt = Math.max(now + 0.08, cursor > now ? cursor : now + 0.08);
        source.start(startAt);
        playbackCursorRef.current = startAt + buffer.duration;
        lastSource = source;
        audioSourcesRef.current.add(source);
        source.onended = () => {
          audioSourcesRef.current.delete(source);
        };

        if (!scheduled) {
          scheduled = true;
          speakingRef.current = true;
          setStatus('爱丽丝正在说…');
          window.dispatchEvent(
            new CustomEvent('alice:sentence-start', {
              detail: {
                assistantId: item.assistantId,
                sentence: item.sentence,
                kind: item.kind,
              },
            }),
          );
          tick();
        }
      }

      if (!scheduled) throw new Error('TTS stream returned no audio');

      await new Promise<void>((resolve) => {
        const endAt = playbackCursorRef.current;
        if (!lastSource || ctx.currentTime >= endAt) {
          resolve();
          return;
        }
        const last = lastSource;
        const previous = last.onended;
        last.onended = (event) => {
          if (typeof previous === 'function') previous.call(last, event);
          resolve();
        };
      });

      if (generation === speechGenerationRef.current) {
        speakingRef.current = false;
        mouthRef.current = 0;
      }
    };

    const dispatchSentenceStart = (item: SpeechItem) => {
      window.dispatchEvent(
        new CustomEvent('alice:sentence-start', {
          detail: {
            assistantId: item.assistantId,
            sentence: item.sentence,
            kind: item.kind,
          },
        }),
      );
    };

    const dispatchSpeechEnd = () => {
      if (!disposed) window.dispatchEvent(new CustomEvent('alice:speech-end'));
    };

    const playBrowserSpeech = (item: SpeechItem, generation: number) =>
      new Promise<void>((resolve) => {
        const utterance = new SpeechSynthesisUtterance(item.sentence);
        utterance.lang = 'zh-CN';
        utterance.rate = 1;
        const started = performance.now();
        const fakeMouth = () => {
          if (!speakingRef.current || disposed || generation !== speechGenerationRef.current) return;
          const t = (performance.now() - started) / 1000;
          mouthRef.current = 0.25 + Math.abs(Math.sin(t * 9)) * 0.35;
          requestAnimationFrame(fakeMouth);
        };
        utterance.onend = () => {
          speakingRef.current = false;
          mouthRef.current = 0;
          resolve();
        };
        utterance.onerror = utterance.onend;
        speakingRef.current = true;
        setStatus('爱丽丝正在说…');
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utterance);
        dispatchSentenceStart(item);
        fakeMouth();
      });

    const playItem = async (item: SpeechItem, generation: number) => {
      setStatus('爱丽丝正在准备声音…');
      try {
        await playStreamingSentence(item, generation);
      } catch (error) {
        if (disposed || generation !== speechGenerationRef.current || item.controller.signal.aborted) return;
        console.error('TTS stream failed; falling back to browser speech', error);
        await playBrowserSpeech(item, generation);
      }
    };

    const playNext = async () => {
      if (speechPlayingRef.current || disposed) return;
      const generation = speechGenerationRef.current;
      const item = speechQueueRef.current.shift();
      if (!item) {
        speakingRef.current = false;
        mouthRef.current = 0;
        if (!disposed) setStatus('爱丽丝在这儿');
        dispatchSpeechEnd();
        return;
      }
      speechPlayingRef.current = true;
      if (!item.fetchStarted) startFetch(item, generation);
      pumpPrefetch();
      setStatus('爱丽丝正在准备声音…');
      await playItem(item, generation);
      speechPlayingRef.current = false;
      if (disposed || generation !== speechGenerationRef.current) return;
      if (speechQueueRef.current.length > 0) void playNext();
      else {
        speakingRef.current = false;
        mouthRef.current = 0;
        setStatus('爱丽丝在这儿');
        dispatchSpeechEnd();
      }
    };

    const enqueueSpeech = (
      text: string,
      meta: { assistantId?: string; kind?: string } = {},
    ) => {
      if (!text.trim() || disposed) return;
      for (const sentence of splitSentences(text)) {
        speechQueueRef.current.push(createSpeechItem(sentence, meta));
      }
      pumpPrefetch();
      if (!speechPlayingRef.current) void playNext();
    };

    const resetSpeech = () => {
      speechGenerationRef.current += 1;
      for (const item of speechQueueRef.current) item.controller.abort();
      speechQueueRef.current = [];
      speechPlayingRef.current = false;
      speakingRef.current = false;
      mouthRef.current = 0;
      playbackCursorRef.current = 0;
      stopAllSources();
      window.speechSynthesis?.cancel();
      if (!disposed) setStatus('爱丽丝在这儿');
    };

    const onReset = () => resetSpeech();
    const onSentence = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: string; assistantId?: string; kind?: string }>).detail;
      if (detail?.text) {
        enqueueSpeech(detail.text, { assistantId: detail.assistantId, kind: detail.kind });
      }
    };
    const onSpeak = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: string; assistantId?: string; kind?: string }>).detail;
      if (detail?.text) {
        resetSpeech();
        enqueueSpeech(detail.text, { assistantId: detail.assistantId, kind: detail.kind });
      }
    };
    window.addEventListener('alice:speak-reset', onReset);
    window.addEventListener('alice:speak-sentence', onSentence);
    window.addEventListener('alice:speak', onSpeak);

    return () => {
      disposed = true;
      speechGenerationRef.current += 1;
      for (const item of speechQueueRef.current) item.controller.abort();
      speechQueueRef.current = [];
      window.removeEventListener('alice:speak-reset', onReset);
      window.removeEventListener('alice:speak-sentence', onSentence);
      window.removeEventListener('alice:speak', onSpeak);
      window.removeEventListener('pointerdown', warmup);
      window.removeEventListener('keydown', warmup);
      stopAllSources();
      window.speechSynthesis?.cancel();
      void audioContextRef.current?.close().catch(() => {});
      audioContextRef.current = null;
    };
  }, []);

  useEffect(() => {
    return () => {
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (recorder) {
        window.clearTimeout(recorder.timer);
        try {
          recorder.processor.disconnect();
          recorder.source.disconnect();
          recorder.gain.disconnect();
        } catch {
          // already disconnected
        }
        for (const track of recorder.stream.getTracks()) track.stop();
        void recorder.context.close().catch(() => {});
      }
      const continuous = continuousRef.current;
      continuousRef.current = null;
      if (continuous) {
        try {
          continuous.processor.onaudioprocess = null;
          continuous.processor.disconnect();
          continuous.source.disconnect();
          continuous.gain.disconnect();
        } catch {
          // already disconnected
        }
        for (const track of continuous.stream.getTracks()) track.stop();
        void continuous.context.close().catch(() => {});
      }
    };
  }, []);

  const transcribeSamples = async (
    samples: Float32Array,
    inputRate: number,
    options: { continuous?: boolean } = {},
  ) => {
    if (samples.length === 0) return;
    setAsrBusy(true);
    asrBusyRef.current = true;
    setMicError('');
    setStatus('爱丽丝正在识别…');
    setMicNote('正在识别…');
    try {
      const wav = encodeWav(downsampleBuffer(samples, inputRate, 16000), 16000);
      const form = new FormData();
      form.append('audio', wav, 'speech.wav');
      const response = await fetch('/api/asr', { method: 'POST', body: form });
      const data = (await response.json().catch(() => ({}))) as {
        text?: string;
        message?: string;
      };
      if (!response.ok) throw new Error(data.message || `语音识别失败 (${response.status})`);
      const text = String(data.text ?? '').trim();
      if (!text) throw new Error('没有识别到文字');
      if (/^[嗯啊哦呃唉诶。，！？、\s]+$/u.test(text)) {
        setMicNote(options.continuous ? '没听清，继续听…' : '没听清，再说一次。');
        if (!options.continuous && !continuousRef.current) setStatus('爱丽丝在这儿');
        return;
      }
      setMicNote(`你说：${text}`);
      if (!options.continuous && !continuousRef.current) setStatus('爱丽丝在这儿');
      window.dispatchEvent(new CustomEvent('alice:voice-text', { detail: { text } }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setMicError(message);
      setMicNote(
        options.continuous && continuousRef.current
          ? `识别失败，继续听…（${message}）`
          : `识别失败：${message}`,
      );
      if (!options.continuous && !continuousRef.current) setStatus('爱丽丝在这儿');
    } finally {
      asrBusyRef.current = false;
      setAsrBusy(false);
      if (continuousRef.current) {
        if (agentBusyRef.current) {
          setStatus('爱丽丝正在准备回答…');
        } else if (!speakingRef.current) {
          setStatus('爱丽丝正在连续听…');
        }
      }
    }
  };

  const stopListening = async () => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    recorderRef.current = null;
    window.clearTimeout(recorder.timer);
    setRecording(false);
    try {
      recorder.processor.disconnect();
      recorder.source.disconnect();
      recorder.gain.disconnect();
    } catch {
      // already disconnected
    }
    for (const track of recorder.stream.getTracks()) track.stop();
    const samples = mergeAudioChunks(recorder.chunks);
    const inputRate = recorder.sampleRate;
    await recorder.context.close().catch(() => {});
    if (!continuousRef.current) setStatus('爱丽丝在这儿');

    if (samples.length < inputRate * 0.2) {
      setMicNote('太短了，再说一次。');
      return;
    }
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    if (peak < 0.008) {
      setMicNote('没听到声音，再说一次。');
      return;
    }
    await transcribeSamples(samples, inputRate, { continuous: false });
  };

  const startListening = async () => {
    if (recording || asrBusy || continuousRef.current) return;
    setMicError('');
    setMicNote('正在听…再点一次结束');
    window.dispatchEvent(new CustomEvent('alice:speak-reset'));
    setStatus('爱丽丝正在听…');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: true,
        },
      });
      const context = new AudioContext();
      await context.resume();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      const gain = context.createGain();
      gain.gain.value = 0;
      const chunks: Float32Array[] = [];
      processor.onaudioprocess = (event) => {
        chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
      };
      source.connect(processor);
      processor.connect(gain);
      gain.connect(context.destination);
      const timer = window.setTimeout(() => {
        void stopListening();
      }, 60000);
      recorderRef.current = {
        stream,
        context,
        source,
        processor,
        gain,
        chunks,
        sampleRate: context.sampleRate,
        timer,
      };
      setRecording(true);
    } catch (error) {
      setRecording(false);
      setStatus('爱丽丝在这儿');
      const message = error instanceof Error ? error.message : String(error);
      setMicError(`无法打开麦克风：${message}`);
      setMicNote('麦克风不可用，请检查浏览器权限。');
    }
  };

  const stopContinuousListening = () => {
    const session = continuousRef.current;
    continuousRef.current = null;
    if (session) {
      try {
        session.processor.onaudioprocess = null;
        session.processor.disconnect();
        session.source.disconnect();
        session.gain.disconnect();
      } catch {
        // already disconnected
      }
      for (const track of session.stream.getTracks()) track.stop();
      void session.context.close().catch(() => {});
    }
    setContinuousActive(false);
    setMicError('');
    setMicNote('');
    if (!speakingRef.current) setStatus('爱丽丝在这儿');
  };

  const handleContinuousFrame = (session: ContinuousRecorderState, input: Float32Array) => {
    if (continuousRef.current !== session) return;
    const gated =
      speakingRef.current ||
      speechPlayingRef.current ||
      speechQueueRef.current.length > 0 ||
      agentBusyRef.current ||
      asrBusyRef.current;
    if (gated) {
      if (!session.wasGated) {
        session.wasGated = true;
        session.vad.reset();
        session.utterance = null;
        session.preRoll = [];
        if (!speakingRef.current) setMicNote('爱丽丝正在处理，稍后继续听…');
      }
      return;
    }
    if (session.wasGated) {
      session.wasGated = false;
      session.vad.reset();
      session.preRoll = [];
      session.utterance = null;
      setStatus('爱丽丝正在连续听…');
      setMicNote('继续听…');
    }

    const frame = new Float32Array(input);
    const frameMs = (frame.length / session.sampleRate) * 1000;
    let sum = 0;
    for (let index = 0; index < frame.length; index += 1) sum += frame[index] * frame[index];
    const rms = Math.sqrt(sum / Math.max(1, frame.length));

    session.preRoll.push(frame);
    const maxPreRollFrames = Math.max(
      1,
      Math.ceil((session.sampleRate * 0.3) / Math.max(1, frame.length)),
    );
    while (session.preRoll.length > maxPreRollFrames) session.preRoll.shift();

    const wasCapturing = session.vad.isCapturing();
    const result = session.vad.push(rms, frameMs);
    if (result.event === 'start') {
      session.utterance = session.preRoll.map((chunk) => new Float32Array(chunk));
      setStatus('爱丽丝正在听你说…');
      setMicNote('听到你在说…');
      return;
    }
    if (result.event === 'end' || result.event === 'discard') {
      if (wasCapturing && session.utterance) session.utterance.push(frame);
      const chunks = session.utterance ?? [];
      session.utterance = null;
      session.preRoll = [];
      if (result.event === 'discard') {
        setMicNote('太短了，继续听…');
        if (!speakingRef.current && !agentBusyRef.current) setStatus('爱丽丝正在连续听…');
        return;
      }
      const samples = mergeAudioChunks(chunks);
      if (samples.length / session.sampleRate < 0.2) {
        setMicNote('太短了，继续听…');
        if (!speakingRef.current && !agentBusyRef.current) setStatus('爱丽丝正在连续听…');
        return;
      }
      let peak = 0;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      if (peak < 0.008) {
        setMicNote('没听到声音，继续听…');
        if (!speakingRef.current && !agentBusyRef.current) setStatus('爱丽丝正在连续听…');
        return;
      }
      void transcribeSamples(samples, session.sampleRate, { continuous: true });
      return;
    }
    if (wasCapturing && session.utterance) {
      session.utterance.push(frame);
    }
  };

  const startContinuousListening = async () => {
    if (continuousActive || recording || asrBusy || continuousRef.current) return;
    setMicError('');
    setMicNote('正在准备连续听…');
    window.dispatchEvent(new CustomEvent('alice:speak-reset'));
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: true,
        },
      });
      const context = new AudioContext();
      await context.resume();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(2048, 1, 1);
      const gain = context.createGain();
      gain.gain.value = 0;
      const session: ContinuousRecorderState = {
        stream,
        context,
        source,
        processor,
        gain,
        sampleRate: context.sampleRate,
        vad: createVad(),
        preRoll: [],
        utterance: null,
        wasGated: false,
      };
      processor.onaudioprocess = (event) => {
        handleContinuousFrame(session, event.inputBuffer.getChannelData(0));
      };
      source.connect(processor);
      processor.connect(gain);
      gain.connect(context.destination);
      continuousRef.current = session;
      setContinuousActive(true);
      setStatus('爱丽丝正在连续听…');
      setMicNote('连续听已开启，直接说话；再点一次结束');
    } catch (error) {
      if (stream) for (const track of stream.getTracks()) track.stop();
      continuousRef.current = null;
      setContinuousActive(false);
      setStatus('爱丽丝在这儿');
      const message = error instanceof Error ? error.message : String(error);
      setMicError(`无法打开麦克风：${message}`);
      setMicNote('麦克风不可用，请检查浏览器权限。');
    }
  };

  const clearPresenceTimer = () => {
    if (presenceTimerRef.current !== null) {
      window.clearTimeout(presenceTimerRef.current);
      presenceTimerRef.current = null;
    }
  };

  const applyExpressionWeights = (weights: Record<string, number>) => {
    const vrm = vrmRef.current;
    if (!vrm?.expressionManager) return;
    for (const key of ['neutral', 'happy', 'angry', 'sad', 'relaxed', 'surprised']) {
      vrm.expressionManager.setValue(key, 0);
    }
    for (const [key, value] of Object.entries(weights)) {
      vrm.expressionManager.setValue(key, value);
    }
  };

  const applyPresenceState = (
    state: PresenceState,
    options: {
      weights?: Record<string, number>;
      motion?: { name?: string; intensity?: number; duration_ms?: number } | null;
      holdMs?: number;
    } = {},
  ) => {
    clearPresenceTimer();
    presenceRef.current = state;
    if (state === 'sleepy') setStatus('爱丽丝在打盹…');
    else setStatus((previous) => (previous === '爱丽丝在打盹…' ? '爱丽丝在这儿' : previous));
    applyExpressionWeights(options.weights ?? PRESENCE_WEIGHTS[state]);
    if (state === 'happy') {
      const motion = options.motion ?? { name: 'nod', intensity: 1, duration_ms: 900 };
      if (motion?.name) {
        motionRef.current = {
          name: motion.name,
          intensity: Number(motion.intensity ?? 1),
          durationMs: Number(motion.duration_ms ?? 900),
          startedAt: performance.now(),
        };
      }
      setExpression('happy');
      presenceTimerRef.current = window.setTimeout(() => {
        if (presenceRef.current === 'happy') applyPresenceState('idle');
      }, options.holdMs ?? 2600);
    } else if (state === 'wrong') {
      const motion = options.motion ?? { name: 'tilt_head', intensity: 0.6, duration_ms: 900 };
      if (motion?.name) {
        motionRef.current = {
          name: motion.name,
          intensity: Number(motion.intensity ?? 0.6),
          durationMs: Number(motion.duration_ms ?? 900),
          startedAt: performance.now(),
        };
      }
      setExpression('question');
      presenceTimerRef.current = window.setTimeout(() => {
        if (presenceRef.current === 'wrong') applyPresenceState('idle');
      }, options.holdMs ?? 2600);
    } else if (state === 'thinking') {
      motionRef.current = null;
      setExpression('question');
    } else {
      motionRef.current = null;
      setExpression('neutral');
    }
  };

  const applyTurnPlan = (plan?: TurnPlanLike | null) => {
    if (!plan) {
      applyPresenceState('idle');
      return;
    }
    const motionName = plan.motion?.name;
    const state: PresenceState =
      motionName === 'nod' || plan.affect === 'happy'
        ? 'happy'
        : motionName === 'tilt_head'
          ? 'wrong'
          : 'idle';
    if (state === 'idle') {
      applyPresenceState('idle');
      return;
    }
    applyPresenceState(state, {
      weights:
        plan.expression && Object.keys(plan.expression).length > 0
          ? plan.expression
          : undefined,
      motion: plan.motion ?? undefined,
    });
  };

  const applyExpression = (name: ExpressionName) => {
    clearPresenceTimer();
    presenceRef.current =
      name === 'happy' ? 'happy' : name === 'question' ? 'thinking' : 'idle';
    motionRef.current = null;
    applyExpressionWeights(EXPRESSION_WEIGHTS[name]);
    expressionRef.current = name;
    setExpression(name);
  };

  useEffect(() => {
    const onPresence = (event: Event) => {
      const state = (event as CustomEvent<{ state?: string }>).detail?.state;
      if (state === 'thinking') agentBusyRef.current = true;
      else if (state === 'idle' || state === 'sleepy') agentBusyRef.current = false;
      if (
        state === 'idle' ||
        state === 'thinking' ||
        state === 'happy' ||
        state === 'wrong' ||
        state === 'sleepy'
      ) {
        applyPresenceState(state);
      }
    };
    const onTurnPlan = (event: Event) => {
      agentBusyRef.current = false;
      const plan = (event as CustomEvent<{ plan?: TurnPlanLike }>).detail?.plan;
      applyTurnPlan(plan);
    };
    window.addEventListener('alice:presence', onPresence);
    window.addEventListener('alice:turn-plan', onTurnPlan);
    return () => {
      window.removeEventListener('alice:presence', onPresence);
      window.removeEventListener('alice:turn-plan', onTurnPlan);
      clearPresenceTimer();
    };
  }, []);

  return (
    <div className="stage" ref={mountRef}>
      <header className="brand">
        <p className="eyebrow">AI 学习搭子</p>
        <h1>爱丽丝</h1>
        <p className="status">{status}</p>
      </header>

      <div className="controls">
        {EXPRESSIONS.map((item) => (
          <button
            key={item.id}
            className={expression === item.id ? 'active' : ''}
            onClick={() => applyExpression(item.id)}
          >
            {item.label}
          </button>
        ))}
        <button
          className={`mic ${recording ? 'recording' : ''}`}
          disabled={asrBusy || continuousActive}
          aria-pressed={recording}
          onClick={() => {
            if (asrBusy || continuousActive) return;
            if (recording) void stopListening();
            else void startListening();
          }}
        >
          {asrBusy && !continuousActive ? '识别中…' : recording ? '正在听…' : '点击说话'}
        </button>
        <button
          className={`mic continuous ${continuousActive ? 'recording' : ''}`}
          disabled={recording || (!continuousActive && asrBusy)}
          aria-pressed={continuousActive}
          onClick={() => {
            if (continuousActive) stopContinuousListening();
            else void startContinuousListening();
          }}
        >
          {continuousActive ? '结束连续听' : '连续听'}
        </button>
      </div>

      {micNote && <p className={`mic-note ${micError ? 'error' : ''}`}>{micNote}</p>}

      <footer className="credit">Avatar: 爱丽丝 by rayna · VRM 1.0</footer>
    </div>
  );
}
