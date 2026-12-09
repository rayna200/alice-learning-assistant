# Design v2 Addendum — 二次元陪伴型数字人 v1

Date: 2026-12-05
Status: SUPERSEDED by `docs/design/current-v3.md` (2026-12-08); kept for history only
Supersedes: `docs/design/archive/v1-superseded.md` (v1, marked SUPERSEDED 2026-12-05). This addendum is the implementation contract.
Why: an independent cold read found that the frozen v1 cannot express session/turn state, transport, barge-in sequencing, scoring independence, calibration, or a beginner-safe setup path.

This addendum does not change the product goal. It adds the missing engineering contracts.

## Change record (supersedes v1)

v2.6 (user-requested): click-to-talk toggle replaces hold-to-talk; 60s auto-stop, 300ms minimum, Esc cancel. No data/API/scoring changes.
v2.6.1 patch (2026-12-07): persona name 爱丽丝 (Alice); runtime VRM `public/assets/avatar.vrm` (VRM 1.0, 54 bones, standard expressions). No contract changes.

On approval, these v1 sections are replaced by this addendum: partial-coverage decomposition (§7 → v1.1), YAML write-back for mastery/material_chunks (§8 → SQLite state), sqlite-vec as the v1 default (§7 → optional adapter), fixed 1.5s SLO (§5 → measured target with documented 2s fallback), Stage 3 desktop shell inside v1 (§10 → M2), the five-state voice machine plus scoring (§4 → five voice states + separate quiz UI state), and the fixed 0.35 threshold (§7 → calibrated, versioned threshold).

## 1. Process topology

**One Node process in production; one port.**

- Dev: `npm run dev` runs one Fastify process with Vite middleware (HMR) and the API on the same port. If Vite middleware proves fragile, fall back to Vite dev server + Fastify with `/api` proxy; the server session controller below stays the same.
- Prod: `npm run build` builds the client; `npm start` runs Fastify and serves `client/dist` plus `/api`.
- The browser never holds provider keys. All provider calls go through the BFF.
- The BFF binds `127.0.0.1` only.

**Server owns session/turn/quiz state.** The client owns mic capture, audio playback, and the visual state machine; it does not own conversation history or quiz progression.

## 2. Session, turn, quiz data model

Add to SQLite (all timestamps ISO-8601 UTC):

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE materials (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('md','html')),
  content_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','failed')),
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE chunks (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  heading_path TEXT,
  text TEXT NOT NULL,
  token_count INTEGER,
  content_hash TEXT NOT NULL,
  chunker_version TEXT NOT NULL,
  normalization_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  material_id TEXT,
  node_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('active','ended','aborted'))
);

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  text TEXT NOT NULL,
  citations_json TEXT,          -- assistant only: [{chunk_id,heading,quote}]
  query TEXT,                    -- retrieval query used for this turn
  retrieved_chunk_ids_json TEXT, -- top-k set before answering
  token_count INTEGER,
  status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('active','done','aborted')),
  created_at TEXT NOT NULL
);

CREATE TABLE quiz_sessions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  node_id TEXT NOT NULL,
  material_id TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('active','completed','aborted'))
);

CREATE TABLE quiz_attempts (
  id TEXT PRIMARY KEY,
  quiz_session_id TEXT NOT NULL REFERENCES quiz_sessions(id),
  question_index INTEGER NOT NULL,
  question_type TEXT NOT NULL CHECK (question_type IN ('recall','explain','apply')),
  question TEXT NOT NULL,
  answer_key_json TEXT NOT NULL,     -- [{point,quote,chunk_id}]
  rubric_json TEXT NOT NULL,         -- {anchors:[...], term_list:[...]}
  source_chunk_ids_json TEXT NOT NULL,
  user_answer TEXT,
  score INTEGER CHECK (score BETWEEN 0 AND 5),
  missing_points_json TEXT,
  feedback TEXT,
  scorer_model TEXT,
  prompt_version TEXT,
  temperature REAL,
  created_at TEXT NOT NULL,
  UNIQUE (quiz_session_id, question_index)
);

CREATE TABLE latency_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id TEXT,
  event TEXT NOT NULL,
  code_ts_ms REAL NOT NULL,
  perceived_ts_ms REAL,
  meta_json TEXT
);

CREATE TABLE mastery_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  mastery INTEGER NOT NULL CHECK (mastery BETWEEN 0 AND 5),
  source TEXT NOT NULL CHECK (source IN ('user','import')),
  created_at TEXT NOT NULL
);

CREATE TABLE chunk_embeddings (
  chunk_id TEXT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,          -- Float32 little-endian
  updated_at TEXT NOT NULL
);

CREATE TABLE node_state (
  node_id TEXT PRIMARY KEY,
  material_chunks_json TEXT NOT NULL,
  mastery INTEGER NOT NULL CHECK (mastery BETWEEN 0 AND 5),
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_chunks_material ON chunks(material_id);
CREATE INDEX idx_chunks_hash ON chunks(content_hash);
CREATE INDEX idx_turns_session ON turns(session_id);
CREATE INDEX idx_quiz_session ON quiz_attempts(quiz_session_id);
```

Add `schema_version(version INTEGER, applied_at TEXT)`.

**History rule:** server keeps the last 12 turns (or 4k tokens, whichever is smaller) for dialogue; the client never sends history. On reload, `GET /api/sessions/:id` returns the last session, turns, and quiz state.

**Transactions:** embed outside the transaction; then one synchronous `db.transaction` writes material + chunks + embeddings. Insert the five quiz questions atomically. Attempt insert is idempotent by `quiz_attempts.id`; a scored attempt is immutable. `better-sqlite3` is synchronous; never `await` inside `db.transaction()`.

## 3. API and transport contract

### Voice turn: WebSocket `/ws/turn`

Client → server:

```json
{"type":"start","mode":"voice","session_id":"s_...","node_id":"agent-loop","material_id":"m_...","audio":{"format":"pcm16","sample_rate":16000,"channels":1}}
```
Or text mode (no mic, no TTS):
```json
{"type":"start","mode":"text","session_id":"s_...","node_id":"agent-loop","material_id":"m_...","text":"为什么 attention 要除以根号 d？"}
```
Then binary PCM16 frames; then:
```json
{"type":"end"}
```
Abort:
```json
{"type":"abort","turn_id":"t_..."}
```

Server → client:
```json
{"type":"start_ack","turn_id":"t_..."}
{"type":"asr_partial","text":"..."}
{"type":"asr_final","turn_id":"t_...","text":"..."}
{"type":"llm_delta","text":"..."}
{"type":"tts_start","format":"pcm16","sample_rate":24000}
```
Then binary audio frames; then:
```json
{"type":"turn_done","turn_id":"t_...","display_text":"...","speech":"...","citations":[{"chunk_id":"m-...-...","heading":"...","quote":"..."}],"warnings":["MAPPING_STALE"]}
{"type":"error","code":"ASR_TIMEOUT","message":"...","retryable":true,"request_id":"..."}
```

Rules:
- The server sends `speech` and `display_text` separately. TTS reads `speech` only; chunk IDs never enter TTS input. `display_text` and citations render in the transcript panel.
- `turn_done` is sent after the last audio frame and after the TTS queue is drained.
- Abort: server cancels in-flight ASR/LLM/TTS, clears the queue, marks the turn aborted, and closes the turn stream.

### REST routes

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/sessions` | create a session; returns session id |
| POST | `/api/materials` | multipart md/html upload; size/type limits |
| GET | `/api/materials` | list with status |
| DELETE | `/api/materials/:id` | hard-delete material + cascade chunks/embeddings; node mappings stale |
| POST | `/api/materials/:id/reingest` | re-parse, re-chunk, stale mapping |
| GET | `/api/concept-map` | merged YAML + SQLite state |
| PATCH | `/api/concept-map/nodes/:id` | mastery or material_chunks; CAS on revision |
| POST | `/api/concept-map/validate` | schema + graph check |
| POST | `/api/quiz/sessions` | start a 5-question session for a node |
| POST | `/api/quiz/sessions/:id/answer` | submit one answer; returns score/feedback |
| GET | `/api/quiz/sessions/:id` | quiz state (no answer keys) |
| POST | `/api/quiz/sessions/:id/complete` | finish + summary |
| GET | `/api/sessions/:id` | resume turns + quiz state |

Rules after the table:
- `POST /api/sessions` is the only session creator. `WS /ws/turn` requires an existing `session_id`; it never invents one.
- Text mode uses the same WS: `start` with `mode:"text"` and `text`; the server streams `llm_delta`/`turn_done`; no ASR/TTS. There is no separate text-turn route.
- `POST /api/quiz/sessions/:id/answer` scores first (8s total, no retry), then persists the attempt and returns `{attempt_id, score, missing_points, feedback}`; the UI shows "评分中". If scoring fails, return `SCORE_UNAVAILABLE`, persist nothing, and allow a re-answer. A scored attempt is immutable; re-answering it returns 409.
- WS auth: the client passes the per-run token via `Sec-WebSocket-Protocol: gstack-token.<token>` or `?token=`; the server validates on upgrade and returns 401/403.

### Public vs internal questions

`QuestionPublic = {id, index, type, question}`. `QuestionInternal = QuestionPublic + {answer_key, rubric, source_chunk_ids}`. The client never receives `QuestionInternal` before the answer. After scoring, the client receives `missing_points` and `feedback`, not the full key.

### Error envelope

```json
{"code":"TTS_TIMEOUT","message":"语音合成超时，请重试","retryable":true,"request_id":"..."}
```

Codes: `ASR_TIMEOUT`, `ASR_EMPTY`, `LLM_TIMEOUT`, `TTS_TIMEOUT`, `SCORE_TIMEOUT`, `SCORE_UNAVAILABLE`, `QUIZ_GENERATION_FAILED`, `MAPPING_STALE`, `YAML_INVALID`, `MIC_DENIED`, `UPLOAD_TOO_LARGE`, `UPLOAD_TYPE`, `MATERIAL_DUPLICATE`, `PROVIDER_ERROR`.

### Security

- `Origin` allowlist (`http://127.0.0.1:<port>`, `http://localhost:<port>`); reject others.
- Per-run random bearer token written to a local file/cookie; the client sends it on every `/api` and WS connection.
- Upload limits: `.md`/`.html` only, max 5 MB; sanitize HTML before chunking (strip scripts); preview from the sanitized DOM; no remote fetch during HTML parsing.
- CORS deny by default; no `*`.

## 4. Voice state machine

States: `idle`, `listening`, `thinking`, `speaking`, `error`. The quiz panel has its own `answering → scoring → feedback` state and never blocks the voice loop.

| From | Event | To | Side effect |
|---|---|---|---|
| idle | MIC_START | listening | open mic, visual reaction |
| listening | MIC_STOP | thinking | close capture, start ASR |
| listening | MIC_CANCEL / ESC | idle | discard, close mic |
| listening | MIC_TOO_SHORT (<300ms) | idle | toast "没听清", no ASR |
| listening | MAX_DURATION (60s) | thinking | auto-stop, start ASR |
| thinking | ASR_EMPTY | idle | toast "没听清", no LLM |
| thinking | ASR_FINAL | thinking | start retrieval + LLM |
| thinking | MIC_START | listening | abort via start_ack turn_id, open mic |
| thinking | LLM_FIRST_TOKEN | speaking | start TTS stream |
| speaking | TTS_FIRST_AUDIO | speaking | start playback + lip sync |
| speaking | MIC_START (barge-in) | listening | abort, stop audio, drain 150-250ms, open mic |
| speaking | AUDIO_END | idle | close mic |
| idle/listening | MIC_DENIED | error | text-mode prompt |
| any | TIMEOUT | error | show retryable error |
| error | RETRY | idle | clear error |
| error | RESET | idle | clear error |

The server sends `start_ack` with `turn_id` before ASR; abort uses that id.

The reducer is pure: `reduce(state, event) -> {state, effects[]}`. Effects (mic, fetch, audio) live in an effect layer, so the transition table is unit-testable without a browser.

**Barge-in sequence:** abort LLM/TTS → stop audio sources → wait for `audio_stopped` plus a 150-250ms drain guard → open mic. Do not open the mic before the speaker tail is silent. Pre-warm `getUserMedia` permission; show "mic ready" when the track is available.

**Click-to-talk rule:** the mic button toggles recording: click to start, click again to stop. A red dot + timer shows recording; 60s auto-stop; `Esc` cancels without sending; <300ms is discarded as a mis-click. Space in an input/textarea types normally; `Ctrl+Space` is an optional toggle, but the mic button is the reliable path. The client sends WS `start` on MIC_START and `end` on MIC_STOP.

## 5. Latency budget and perception

| Stage | p50 budget | Notes |
|---|---:|---|
| ASR final | 350 ms | after MIC_STOP |
| Retrieval (embed + search + prompt) | 150 ms warm | cold start guard: 2 s, show "准备中" |
| LLM first token | 450 ms | grounded prompt ~3-5k tokens; measure |
| TTS first audio | 350 ms | stream at clause/sentence boundary |
| Playback/network | 100 ms | local |
| **Total** | **1.40 s** | 100 ms slack inside 1.5 s |

If p50 exceeds 1.5s after the Day 0 spike, document a 2.0s target and shorten answers; do not silently claim 1.5s.

**Failure policy:**

| Service | Timeout | Retries | Backoff | User sees |
|---|---:|---:|---:|---|
| ASR | 10s | 1 | 500ms | retry, then error banner |
| LLM | 30s | 1 | 500ms | retry, then error banner |
| TTS | 10s | 1 | 500ms | captions + error |
| Scorer | 8s total | 0 | — | `SCORE_UNAVAILABLE`; no attempt persisted; re-answer allowed |

**Metrics:**
- `first_visible_reaction = reaction_paint - mic_start` (use rAF + a paint marker).
- `barge_in_stop = audio_output_stopped - barge_in_click` (compensate device output latency; use the Web Audio `ended`/`suspend` time, not the JS call).
- `first_audio = play_start - mic_stop` (play_start = first audible frame, not TTS chunk arrival).
- Record code and perceived timestamps in `latency_events`; assert event order, not only wall-clock.
- 20-turn run; report p50/p95; separate cold vs warm.

**Scoring latency:** p50 ≤3s; the synchronous answer call has a **total** 8s budget and **no automatic retry**. While it waits, the UI shows "评分中". If scoring fails, return `SCORE_UNAVAILABLE`, persist no attempt, and allow a re-answer. The quiz panel's `scoring` state is UI-only and does not block the voice loop.

## 6. Quiz and scoring contract

Question generator output (internal only):

```json
{
  "type": "explain",
  "question": "用你自己的话解释 attention 里的 Q、K、V 各做什么。",
  "source_chunk_ids": ["m-3f2a-9c21b4d7"],
  "answer_key": [
    {"point":"Q 是查询","quote":"Query 表示当前 token 想找什么","chunk_id":"m-3f2a-9c21b4d7"}
  ],
  "rubric": {"anchors":["0 空白/错","1 ...","2 ...","3 ...","4 ...","5 ..."],"term_list":["Query","Key","Value"]}
}
```

Rules:
- Each `answer_key.quote` must be a substring of the source chunk; drop unsupported points.
- JSON-schema validate; exactly 5 questions; type mix 2 recall + 2 explain + 1 apply; `source_chunk_ids` non-empty and in the current context.
- One regeneration on validation failure; if it still fails, return `QUIZ_GENERATION_FAILED` and do not invent questions.
- Store `prompt_version`, `scorer_model`, `temperature`.
- DeepSeek Flash scores; **never fall back to MiMo for scoring**. On outage: `SCORE_UNAVAILABLE`.
- Unexplained-term cap is **dropped in v1**; the 12-year-old rule is enforced by the explanation rubric/eval, not a score cap. The per-question `term_list` is stored for v1.1.
- Eval: 10-20 cases with expected score; exact/within-1 agreement ≥80%; per-type examples. Persona eval: 5-10 cases for the 12-year-old explanation.

## 7. Retrieval, calibration, and chunking

- **Vector store interface:** `VectorStore.upsert(chunks)`, `VectorStore.search(queryEmbedding, {nodeChunkIds?, topK, threshold})`. v1 default: exact cosine over `chunk_embeddings.vector` (BLOB; 20-50 chunks; <1ms). `sqlite-vec` is an optional adapter; enable it only if Day 0 passes and the corpus grows. This does not remove sqlite-vec from the project; it isolates it so it cannot block Stage 1.
- **Retrieval filters:** only existing chunks with `materials.status='ready'`; stale/deleted IDs are excluded. A stale-only node returns a global-fallback answer with `warnings:["MAPPING_STALE"]`; the `MAPPING_STALE` error is reserved for a node-scoped request with no fallback.
- **Query:** explanation and quiz generation use `node.title + ' ' + node.summary`; top-k=6; tie-break by `chunk_id` ascending. An unmapped node uses the same query over all session materials.
- **General knowledge:** after the "没讲" offer, if the user accepts, answer with `通用知识（非材料）` and no chunk citation.
- **Calibration set:** 5 material-in, 5 material-out, 5 partial questions, each with labeled relevant chunk IDs and hard negatives. Compute positive/negative similarity distributions; choose the threshold by a stated rule (max F1 or 95th percentile of negatives); store `{model, dim, threshold, calibrated_at, labels_hash}`. Re-calibrate on model/chunker change.
- **Coverage branches (v1):** full coverage → answer with citations; partial coverage → do **not** claim a split; say "这个问题需要拆小一点，你先问其中一部分" and let the user narrow; zero coverage → say "这份资料没讲" and offer general knowledge or a different material/node. Sub-question decomposition is v1.1.
- **Follow-up:** query = previous user question + previous assistant answer + current follow-up; inherit previous chunks; top-k=6. "为什么？" must inherit, never retrieve the literal words.
- **Chunking:** `canonicalize(text)` = Unicode NFC, CRLF→LF, trim trailing spaces, collapse 3+ blank lines; content hash includes `material_id + heading path + canonical text + chunker_version + normalization_version`. Dedup materials by content hash on upload: reuse the existing material and return `409 {code:'MATERIAL_DUPLICATE', existing_id, link}`. Golden tests for CRLF/LF, entities, re-chunk.
- **Encoding/audio:** detect UTF-8 BOM/UTF-8/GBK and normalize to UTF-8. Audio: client sends PCM16 16kHz mono over WebSocket (AudioWorklet); if MediaRecorder is used, convert webm/opus to PCM before ASR. MiMo ASR adapter accepts the provider format; if it requires WAV, wrap PCM. Add an ASR hotword list for AI terms (RAG, embedding, token, agent) to reduce term mangling.
- **Keyword filter:** use character bigrams for Chinese; skip when the question has no content words; use it only for re-ranking, never as the sole no-coverage gate.

## 8. Concept map and mastery storage

**Split authored syllabus from UI state:**

- `concept-map.yaml` remains the authored syllabus: `id`, `title`, `summary`, `prerequisites`. Comments are preserved because the BFF never rewrites this file.
- SQLite stores current `node_state` (material_chunks_json, mastery, revision) and `mastery_events` (history). The API returns a merged view with the same fields the design promised. `PATCH` requires `If-Match: <revision>`; mismatch returns 409 with `{current_revision, current_state}`.
- Reload: read `concept-map.yaml` per request with an mtime cache (1 MB limit); invalid YAML keeps the last valid map and returns a visible `YAML_INVALID` warning; a live edit is picked up on the next request.
- This avoids `js-yaml.dump` wiping the beginner's comments and gives mastery history/backup.
- If the user prefers to keep `material_chunks`/`mastery` in YAML, use the `yaml` Document API (comment-preserving), add `revision` + CAS, and back up before every write. The default is the split.
- Graph validation: unique IDs, prerequisite existence, no cycles (DFS), mastery 0-5, chunk ID format/existence; return line-numbered errors. Empty-candidate behavior: "没有符合条件的下一个节点，你来选" plus prerequisite suggestions.

## 9. Beginner setup and degradation

- `.nvmrc` / `engines.node`; `npm run doctor` checks Node arch, `better-sqlite3` load, `sqlite-vec` load (if enabled), Ollama, ffmpeg, provider keys, VRM file, port availability, and the space in `F:\football agent`.
- `npm run setup` creates `data/`, copies `.env.example` to `.env`, downloads/links a placeholder VRM, and runs doctor.
- `samples/` contains a small md file for the first run.
- Capability flags: missing LLM key → app starts, chat and quiz disabled with a setup error; missing TTS key → captions only; missing ASR key → text input; missing VRM → placeholder avatar; missing embedding → app starts, grounded learning disabled with a visible "向量检索不可用" badge, chat remains general-knowledge only. The app still starts.
- Backup/reset: `npm run backup` copies `data/app.db` + `concept-map.yaml`; `npm run reset` requires confirmation.
- Windows troubleshooting: better-sqlite3 build tools, x64 Node, OneDrive lock, port conflict, mic permission.

## 10. M2 boundary

- Stage 3 "桌宠 M2" is post-v1 and outside v1 acceptance. Add the desktop shell to the "v1 明确不做" list.
- Shell-ready constraints: no Node APIs in client code; mic via WebView2 permission; transparent/always-on-top/tray/DPI/click-through are M2 spikes.
- Do not build Tauri/Electron code in v1.

## 11. Revised tasks

1. **T1 providers + Day 0** — Adapter interfaces; record model IDs, endpoints, auth, p50; fallbacks; no scorer fallback to MiMo.
2. **T2 scaffold + doctor** — One process, `npm run dev`, `npm run setup`, `npm run doctor`, `.env.example`, README, samples.
3. **T3 schema + sessions** — SQLite tables above, transactions, CHECK constraints, migrations.
4. **T4 ingest + encoding** — md/html, canonicalize, chunker_version, GBK, dedupe, embeddings, stale mapping.
5. **T5 concept map + mastery** — YAML syllabus, SQLite state, graph validation, CAS/revision, backup.
6. **T6 retrieval + calibration** — VectorStore, exact cosine v1, labeled 5/5/5, threshold config, follow-up, citations.
7. **T7 quiz + scoring** — 5 questions, extractive answer_key, JSON schema, DeepSeek Flash, eval.
8. **T8 voice loop** — click-to-talk toggle, pure reducer, barge-in sequence, mic pre-warm, WebSocket transport, latency events.
9. **T9 security + errors** — Origin/token, upload limits, error envelope, timeouts/retries, degradation.
10. **T10 tests + eval** — Vitest/RTL/Playwright; concrete cases; fixtures; boundary check; eval sets.
11. **T11 UI** — avatar, transcript, material upload, concept map list, quiz panel, latency overlay.
12. **T12 acceptance** — 20-turn run, 60s video.
13. **T13 M2** — desktop shell.

T10 includes 0.5-1 day for eval/labeling; add a 20% buffer. Estimates are finalized after Day 0.

## 12. What stays from v1

- Product goal: anime companion, AI learning buddy, desktop pet M2.
- 12-year-old explanation bar, product/solution perspective, persona (name: 爱丽丝 / Alice).
- Click-to-talk + click-to-interrupt; no always-listening, no voice barge-in in v1.
- 5 questions per session; manual mastery 0-5; DeepSeek Flash independent scoring.
- md/html only; no PDF/web scraping.
- Local-only app; no deployment; no training/fine-tuning.
