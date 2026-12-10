const DEFAULT_OLLAMA = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const DEFAULT_MODEL = process.env.EMBEDDING_MODEL || 'bge-m3';

async function postJson(url, body, timeoutMs) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Ollama ${res.status}: ${detail.slice(0, 200)}`);
  }
  return res.json();
}

export async function embedTexts(texts, {
  model = DEFAULT_MODEL,
  baseUrl = DEFAULT_OLLAMA,
  timeoutMs = 30000,
} = {}) {
  const input = texts.map((text) => String(text ?? '').slice(0, 8000));
  if (input.length === 0) return [];
  try {
    const data = await postJson(`${baseUrl}/api/embed`, { model, input }, timeoutMs);
    if (Array.isArray(data.embeddings) && data.embeddings.length === input.length) {
      return data.embeddings;
    }
  } catch {
    // Fall through to the legacy single-prompt endpoint.
  }
  const vectors = [];
  for (const prompt of input) {
    const data = await postJson(`${baseUrl}/api/embeddings`, { model, prompt }, timeoutMs);
    if (!Array.isArray(data.embedding)) throw new Error('Ollama returned no embedding');
    vectors.push(data.embedding);
  }
  return vectors;
}

export async function embedQuery(text, options = {}) {
  const [vector] = await embedTexts([text], options);
  return vector;
}

export function cosineSimilarity(left, right) {
  if (!left || !right || left.length !== right.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

export { DEFAULT_MODEL, DEFAULT_OLLAMA };
