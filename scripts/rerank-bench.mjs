import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { AutoTokenizer, AutoModelForSequenceClassification, env } from '@huggingface/transformers';

const modelId = process.env.RERANK_MODEL || 'onnx-community/bge-reranker-v2-m3-ONNX';
env.remoteHost = process.env.HF_ENDPOINT || 'https://huggingface.co/';
env.cacheDir = resolve(process.env.RERANK_CACHE || 'data/models');

const query = process.env.RERANK_QUERY || '什么是 RAG？';
const docs = [
  'RAG (Retrieval-Augmented Generation/检索增强生成) 翻译过来就是检索、增强、生成，通过检索外部数据，增强大模型的生成效果。',
  '向量数据库选型需要先分清洗数据规模、延迟、运维成本和过滤需求。',
  '红烧肉的做法是先焯水，再炒糖色，最后小火慢炖。',
  'RAG 系统的工作流程包括文档解析、切块、向量化、检索和生成。',
];

function logProgress(item) {
  if (!item) return;
  if (item.status === 'progress' && item.progress != null) {
    process.stdout.write(`\r${item.file ?? 'model'} ${Math.round(item.progress)}%   `);
  } else if (item.status === 'done') {
    console.log(`\n${item.file ?? 'file'} done`);
  }
}

const loadStart = performance.now();
console.log('loading', modelId, 'from', env.remoteHost, 'cache', env.cacheDir);
const tokenizer = await AutoTokenizer.from_pretrained(modelId, { progress_callback: logProgress });
const model = await AutoModelForSequenceClassification.from_pretrained(modelId, {
  dtype: 'q8',
  device: 'cpu',
  progress_callback: logProgress,
});
console.log('\nloaded in', Math.round(performance.now() - loadStart), 'ms');

const inputs = tokenizer(
  docs.map(() => query),
  { text_pair: docs, padding: true, truncation: true, max_length: Number(process.env.RERANK_MAX_TOKENS || 128) },
);
const start = performance.now();
const output = await model(inputs);
const elapsed = Math.round(performance.now() - start);
const logits = Array.from(output.logits.data);
const scores = logits.map((value) => 1 / (1 + Math.exp(-value)));
const ranked = docs
  .map((doc, index) => ({ doc: doc.slice(0, 40), score: scores[index], logit: logits[index] }))
  .sort((a, b) => b.score - a.score);
console.log({ elapsed_ms: elapsed, dims: output.logits.dims, scores: ranked });
