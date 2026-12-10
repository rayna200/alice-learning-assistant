import { createHash } from 'node:crypto';

export function loadEmbeddingConfig(env = process.env) {
  const model = env.EMBEDDING_MODEL || 'bge-m3';
  const dim = Number(env.EMBEDDING_DIM || 1024);
  return {
    baseUrl: (env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/+$/u, ''),
    model,
    dim,
    version: env.EMBEDDING_VERSION || `${model}-${dim}-v1`,
    timeoutMs: Number(env.EMBEDDING_TIMEOUT_MS || 60000),
  };
}

export function normalizeVector(values) {
  const vector = values instanceof Float32Array ? values : Float32Array.from(values);
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (norm === 0) return vector;
  for (let i = 0; i < vector.length; i += 1) vector[i] /= norm;
  return vector;
}

export function meanVectors(vectors) {
  if (!vectors || vectors.length === 0) return null;
  const dim = vectors[0].length;
  const sum = new Float32Array(dim);
  for (const vector of vectors) {
    if (vector.length !== dim) throw new Error('VECTOR_DIM_MISMATCH');
    for (let i = 0; i < dim; i += 1) sum[i] += vector[i];
  }
  for (let i = 0; i < dim; i += 1) sum[i] /= vectors.length;
  return normalizeVector(sum);
}

export function vectorToBuffer(vector) {
  const copy = new Float32Array(vector);
  return Buffer.from(copy.buffer, copy.byteOffset, copy.byteLength);
}

export function bufferToVector(buffer) {
  const copy = new Float32Array(buffer.byteLength / 4);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  for (let i = 0; i < copy.length; i += 1) copy[i] = view.getFloat32(i * 4, true);
  return copy;
}

export function createOllamaEmbeddingProvider(config = loadEmbeddingConfig()) {
  const { baseUrl, model, dim, version, timeoutMs } = config;

  async function embed(texts) {
    const input = Array.isArray(texts) ? texts : [texts];
    if (input.length === 0) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, input }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const message = await response.text();
        throw new Error(`EMBEDDING_HTTP_${response.status}: ${message.slice(0, 300)}`);
      }
      const body = await response.json();
      const raw = body.embeddings ?? (body.embedding ? [body.embedding] : null);
      if (!Array.isArray(raw) || raw.length !== input.length) {
        throw new Error('EMBEDDING_BAD_RESPONSE');
      }
      return raw.map((values, index) => {
        if (!Array.isArray(values) || values.length !== dim) {
          throw new Error(`EMBEDDING_DIM_MISMATCH expected=${dim} got=${values?.length}`);
        }
        return normalizeVector(Float32Array.from(values));
      });
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('EMBEDDING_TIMEOUT');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    kind: 'ollama',
    model,
    dim,
    version,
    baseUrl,
    embed,
    async embedOne(text) {
      const vectors = await embed([text]);
      return vectors[0];
    },
    async health() {
      const response = await fetch(`${baseUrl}/api/tags`);
      if (!response.ok) throw new Error(`OLLAMA_HTTP_${response.status}`);
      const body = await response.json();
      return (body.models ?? []).some((item) => item.name === model || item.model === model);
    },
  };
}

export function createFakeEmbeddingProvider({ dim = 1024, version = `fake-${dim}-v1` } = {}) {
  async function embed(texts) {
    const input = Array.isArray(texts) ? texts : [texts];
    return input.map((text) => {
      const digest = createHash('sha256').update(String(text), 'utf8').digest();
      const vector = new Float32Array(dim);
      for (let i = 0; i < dim; i += 1) {
        vector[i] = (digest[i % digest.length] / 255) * 2 - 1;
      }
      return normalizeVector(vector);
    });
  }
  return {
    kind: 'fake',
    model: 'fake',
    dim,
    version,
    embed,
    async embedOne(text) {
      const vectors = await embed([text]);
      return vectors[0];
    },
    async health() {
      return true;
    },
  };
}
