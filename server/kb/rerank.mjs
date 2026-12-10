import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';

const DEFAULTS = {
  enabled: true,
  model: 'onnx-community/bge-reranker-v2-m3-ONNX',
  topN: 8,
  maxLength: 128,
  batchSize: 4,
  threads: 8,
  cacheSize: 1000,
  endpoint: 'https://huggingface.co/',
  cacheDir: 'data/models',
};

function boolValue(value, fallback) {
  if (value == null || value === '') return fallback;
  return !['0', 'false', 'off', 'no'].includes(String(value).toLowerCase());
}

export function getRerankConfig(env = process.env) {
  const number = (name, fallback) => {
    const parsed = Number(env[name]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    ...DEFAULTS,
    enabled: boolValue(env.RERANK_ENABLED, DEFAULTS.enabled),
    model: env.RERANK_MODEL || DEFAULTS.model,
    topN: number('RERANK_TOP_N', DEFAULTS.topN),
    maxLength: number('RERANK_MAX_TOKENS', DEFAULTS.maxLength),
    batchSize: number('RERANK_BATCH_SIZE', DEFAULTS.batchSize),
    threads: number('RERANK_THREADS', DEFAULTS.threads),
    cacheSize: number('RERANK_CACHE_SIZE', DEFAULTS.cacheSize),
    endpoint: (env.HF_ENDPOINT || DEFAULTS.endpoint).replace(/\/?$/u, '/'),
    cacheDir: resolve(env.RERANK_CACHE || DEFAULTS.cacheDir),
  };
}

function sigmoid(value) {
  return 1 / (1 + Math.exp(-value));
}

function cacheKey(query, hit) {
  return `${query}\u0000${hit.chunk_id}`;
}

export function createReranker(config = getRerankConfig()) {
  if (!config.enabled) return null;
  let loadPromise = null;
  let runtime = null;
  let loaded = false;
  const scoreCache = new Map();

  async function load() {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      const tf = await import('@huggingface/transformers');
      tf.env.remoteHost = config.endpoint;
      tf.env.cacheDir = config.cacheDir;
      const tokenizer = await tf.AutoTokenizer.from_pretrained(config.model);
      const model = await tf.AutoModelForSequenceClassification.from_pretrained(config.model, {
        dtype: 'q8',
        device: 'cpu',
        session_options: {
          intraOpNumThreads: config.threads,
          interOpNumThreads: 1,
          executionMode: 'sequential',
          graphOptimizationLevel: 'all',
        },
      });
      runtime = { tokenizer, model };
      loaded = true;
      return runtime;
    })().catch((error) => {
      loadPromise = null;
      throw error;
    });
    return loadPromise;
  }

  function remember(key, score) {
    scoreCache.set(key, score);
    if (scoreCache.size > config.cacheSize) {
      const oldest = scoreCache.keys().next().value;
      if (oldest) scoreCache.delete(oldest);
    }
  }

  async function rerank(query, hits) {
    const started = performance.now();
    const candidates = hits.slice(0, config.topN);
    const scores = new Map();
    const missing = [];
    for (const hit of candidates) {
      const key = cacheKey(query, hit);
      if (scoreCache.has(key)) scores.set(hit.chunk_id, scoreCache.get(key));
      else missing.push({ hit, key });
    }

    let cached = candidates.length - missing.length;
    if (missing.length > 0) {
      const { tokenizer, model } = await load();
      for (let offset = 0; offset < missing.length; offset += config.batchSize) {
        const batch = missing.slice(offset, offset + config.batchSize);
        const inputs = tokenizer(
          batch.map(() => query),
          {
            text_pair: batch.map(({ hit }) => `${hit.heading_path ?? ''}\n${hit.text ?? ''}`),
            padding: true,
            truncation: true,
            max_length: config.maxLength,
          },
        );
        const output = await model(inputs);
        const logits = Array.from(output.logits.data).slice(0, batch.length);
        logits.forEach((logit, index) => {
          const score = sigmoid(logit);
          scores.set(batch[index].hit.chunk_id, score);
          remember(batch[index].key, score);
        });
      }
    }

    const reranked = candidates
      .map((hit) => ({
        ...hit,
        rerank_score: scores.get(hit.chunk_id) ?? 0,
        score: scores.get(hit.chunk_id) ?? hit.score,
      }))
      .sort(
        (a, b) =>
          b.rerank_score - a.rerank_score ||
          (b.dense_score ?? -1) - (a.dense_score ?? -1) ||
          a.chunk_id.localeCompare(b.chunk_id),
      );

    return {
      hits: reranked,
      meta: {
        enabled: true,
        model: config.model,
        top_n: config.topN,
        candidates_in: candidates.length,
        candidates_out: reranked.length,
        cached,
        latency_ms: Math.round(performance.now() - started),
        top_score: reranked[0]?.rerank_score ?? null,
      },
    };
  }

  return {
    kind: 'onnx',
    model: config.model,
    topN: config.topN,
    warmup: load,
    rerank,
    status() {
      return {
        enabled: true,
        model: config.model,
        top_n: config.topN,
        max_tokens: config.maxLength,
        loaded,
      };
    },
  };
}
