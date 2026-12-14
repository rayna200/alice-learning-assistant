import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { migrateKb } from './kb/schema.mjs';

const DEFAULT_DB = resolve('data/agent-skeleton.db');

export const SESSION_MODES = ['explain', 'quiz', 'interview', 'review'];

export const DEFAULT_PREFERENCES = {
  explanation_style: '先例子后定义',
  pace: '慢一点',
  language: '中文',
  tone: 'normal',
  strict_material: false,
};

export function normalizeMode(mode) {
  return SESSION_MODES.includes(mode) ? mode : 'explain';
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS learner_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  preferences_json TEXT NOT NULL DEFAULT '{}',
  weak_points_json TEXT NOT NULL DEFAULT '[]',
  history_summary TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS learning_goals (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  daily_minutes INTEGER NOT NULL DEFAULT 20,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_learning_goals_one_active
  ON learning_goals(status) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  current_topic TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  goal_snapshot_json TEXT NOT NULL DEFAULT '{}',
  plan_state_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS learning_units (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  node_id TEXT NOT NULL,
  teaching_mode TEXT NOT NULL DEFAULT 'explain',
  target_minutes INTEGER NOT NULL DEFAULT 20,
  status TEXT NOT NULL DEFAULT 'active',
  score_summary_json TEXT NOT NULL DEFAULT '{}',
  active_question_json TEXT,
  pending_quiz_topics_json TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL REFERENCES learning_units(id),
  mode TEXT NOT NULL DEFAULT 'text',
  intent TEXT,
  status TEXT NOT NULL DEFAULT 'done',
  trace_ref TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  text TEXT NOT NULL,
  speech_text TEXT,
  citations_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  step_no INTEGER NOT NULL,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  result_ref TEXT,
  status TEXT NOT NULL,
  latency_ms INTEGER,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  type TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_summaries (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('profile','conversation','unit')),
  scope_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  weak_points_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  UNIQUE(scope, scope_id)
);

CREATE TABLE IF NOT EXISTS study_plan_items (
  id TEXT PRIMARY KEY,
  week_start TEXT NOT NULL,
  date TEXT NOT NULL,
  node_id TEXT NOT NULL,
  activity TEXT NOT NULL,
  target_minutes INTEGER NOT NULL DEFAULT 20,
  status TEXT NOT NULL DEFAULT 'planned',
  source TEXT NOT NULL DEFAULT 'user',
  confirmed INTEGER NOT NULL DEFAULT 1,
  goal_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_change_requests (
  id TEXT PRIMARY KEY,
  unit_id TEXT,
  change_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL,
  turn_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS quiz_sessions (
  id TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL REFERENCES learning_units(id),
  node_id TEXT NOT NULL,
  material_id TEXT,
  status TEXT NOT NULL DEFAULT 'ready',
  question_count INTEGER NOT NULL DEFAULT 0,
  current_index INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  kind TEXT NOT NULL DEFAULT 'deep',
  goal_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quiz_questions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES quiz_sessions(id),
  ordinal INTEGER NOT NULL,
  type TEXT NOT NULL,
  public_json TEXT NOT NULL,
  internal_json TEXT NOT NULL,
  source_chunk_ids_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quiz_attempts (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL UNIQUE REFERENCES quiz_questions(id),
  user_answer TEXT NOT NULL,
  score REAL NOT NULL,
  band TEXT NOT NULL,
  missing_points_json TEXT NOT NULL DEFAULT '[]',
  feedback TEXT NOT NULL,
  model TEXT,
  latency_ms INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_quiz_questions_session ON quiz_questions(session_id);
CREATE INDEX IF NOT EXISTS idx_quiz_sessions_unit ON quiz_sessions(unit_id);
`;

function now() {
  return new Date().toISOString();
}

function today() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function weekStartFor(date) {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((dow + 6) % 7));
}

function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function openDb(path = DEFAULT_DB) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrateKb(db);
  const turnColumns = db.prepare('PRAGMA table_info(turns)').all();
  if (!turnColumns.some((column) => column.name === 'intent')) {
    db.exec('ALTER TABLE turns ADD COLUMN intent TEXT');
  }
  const unitColumns = db.prepare('PRAGMA table_info(learning_units)').all();
  if (!unitColumns.some((column) => column.name === 'active_question_json')) {
    db.exec('ALTER TABLE learning_units ADD COLUMN active_question_json TEXT');
  }
  if (!unitColumns.some((column) => column.name === 'pending_quiz_topics_json')) {
    db.exec('ALTER TABLE learning_units ADD COLUMN pending_quiz_topics_json TEXT');
  }
  const conversationColumns = db.prepare('PRAGMA table_info(conversations)').all();
  if (!conversationColumns.some((column) => column.name === 'goal_snapshot_json')) {
    db.exec('ALTER TABLE conversations ADD COLUMN goal_snapshot_json TEXT');
  }
  if (!conversationColumns.some((column) => column.name === 'plan_state_json')) {
    db.exec('ALTER TABLE conversations ADD COLUMN plan_state_json TEXT');
  }
  const legacySnapshot = JSON.stringify({
    goal_id: null,
    text: null,
    daily_minutes: 20,
    captured_at: now(),
  });
  db.prepare(
    `UPDATE conversations SET goal_snapshot_json = ?
     WHERE goal_snapshot_json IS NULL OR goal_snapshot_json = ''`,
  ).run(legacySnapshot);
  const planColumns = db.prepare('PRAGMA table_info(study_plan_items)').all();
  if (!planColumns.some((column) => column.name === 'goal_id')) {
    db.exec('ALTER TABLE study_plan_items ADD COLUMN goal_id TEXT');
  }
  const quizSessionColumns = db.prepare('PRAGMA table_info(quiz_sessions)').all();
  if (!quizSessionColumns.some((column) => column.name === 'goal_id')) {
    db.exec('ALTER TABLE quiz_sessions ADD COLUMN goal_id TEXT');
  }
  if (!quizSessionColumns.some((column) => column.name === 'kind')) {
    db.exec("ALTER TABLE quiz_sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'deep'");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_study_plan_goal ON study_plan_items(goal_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_quiz_sessions_goal ON quiz_sessions(goal_id)');
  db.prepare(
    `UPDATE learning_units SET teaching_mode = 'explain'
     WHERE teaching_mode NOT IN ('explain', 'quiz', 'interview', 'review')`,
  ).run();
  seedProfile(db);
  seedPlan(db);
  return db;
}

export function freshDb(path = DEFAULT_DB) {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true });
  return openDb(path);
}

function seedProfile(db) {
  const history = '用户正在从产品/方案视角学习 AI 与 Agent；上次卡在 attention 的 Q/K/V 分工。';
  const weakPoints = ['Q/K/V 的分工'];
  const exists = db.prepare('SELECT id FROM learner_profile WHERE id = 1').get();
  if (!exists) {
    db.prepare(
      `INSERT INTO learner_profile (id, preferences_json, weak_points_json, history_summary, updated_at)
       VALUES (1, ?, ?, ?, ?)`,
    ).run(
      JSON.stringify(DEFAULT_PREFERENCES),
      JSON.stringify(weakPoints),
      history,
      now(),
    );
  }
  const memory = db
    .prepare('SELECT id FROM memory_summaries WHERE scope = ? AND scope_id = ?')
    .get('profile', '1');
  if (!memory) {
    db.prepare(
      `INSERT INTO memory_summaries (id, scope, scope_id, summary, weak_points_json, updated_at)
       VALUES (?, 'profile', '1', ?, ?, ?)`,
    ).run(`mem_profile_1`, history, JSON.stringify(weakPoints), now());
  }
}

function seedPlan(db) {
  const exists = db.prepare('SELECT id FROM study_plan_items LIMIT 1').get();
  if (exists) return;
  const d = today();
  const weekStart = weekStartFor(d);
  const items = [
    { date: d, node_id: 'context-and-rag', activity: '复习 RAG：检索 + 引用', minutes: 20 },
    { date: d, node_id: 'agent-loop', activity: '读 Agent 循环 3.1', minutes: 20 },
    { date: addDays(d, 1), node_id: 'memory', activity: '读记忆 3.2，做 2 道题', minutes: 20 },
    { date: addDays(d, 2), node_id: 'eval-and-guardrails', activity: '回顾评估与护栏', minutes: 20 },
  ];
  const stmt = db.prepare(
    `INSERT INTO study_plan_items
     (id, week_start, date, node_id, activity, target_minutes, status, source, confirmed, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'planned', 'user', 1, ?, ?)`,
  );
  for (const item of items) {
    stmt.run(randomUUID(), weekStart, item.date, item.node_id, item.activity, item.minutes, now(), now());
  }
}

function parseGoalSnapshot(value) {
  const raw = typeof value === 'string' ? safeJson(value, {}) : value && typeof value === 'object' ? value : {};
  return {
    goal_id: typeof raw.goal_id === 'string' ? raw.goal_id : null,
    text: typeof raw.text === 'string' ? raw.text : null,
    daily_minutes: Number.isInteger(raw.daily_minutes) ? raw.daily_minutes : 20,
    captured_at: typeof raw.captured_at === 'string' ? raw.captured_at : null,
  };
}

function buildGoalSnapshot(goal) {
  return {
    goal_id: goal?.id ?? null,
    text: goal?.text ?? null,
    daily_minutes: goal?.daily_minutes ?? 20,
    captured_at: now(),
  };
}

export function getActiveGoal(db) {
  return (
    db
      .prepare(
        `SELECT * FROM learning_goals WHERE status = 'active'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get() ?? null
  );
}

export function listLearningGoals(db) {
  return db
    .prepare('SELECT * FROM learning_goals ORDER BY created_at DESC, rowid DESC')
    .all();
}

export function switchGoal(db, { text, dailyMinutes = 20, conversationId = null } = {}) {
  const cleaned = String(text ?? '').trim();
  if (!cleaned) {
    const error = new Error('GOAL_TEXT_REQUIRED');
    error.code = 'GOAL_TEXT_REQUIRED';
    throw error;
  }
  if (!Number.isInteger(dailyMinutes) || dailyMinutes < 5 || dailyMinutes > 120) {
    const error = new Error('INVALID_DAILY_MINUTES');
    error.code = 'INVALID_DAILY_MINUTES';
    throw error;
  }
  const ts = now();
  const id = `goal_${randomUUID()}`;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (conversationId) {
      const conversation = db.prepare('SELECT id FROM conversations WHERE id = ?').get(conversationId);
      if (!conversation) {
        const error = new Error('CONVERSATION_NOT_FOUND');
        error.code = 'CONVERSATION_NOT_FOUND';
        throw error;
      }
    }
    const current =
      db
        .prepare(
          `SELECT * FROM learning_goals WHERE status = 'active'
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get() ?? null;
    if (current) {
      db.prepare("UPDATE learning_goals SET status = 'archived', archived_at = ? WHERE id = ?").run(
        ts,
        current.id,
      );
    }
    db.prepare(
      `INSERT INTO learning_goals (id, text, daily_minutes, status, created_at, archived_at)
       VALUES (?, ?, ?, 'active', ?, NULL)`,
    ).run(id, cleaned, dailyMinutes, ts);
    const goal = db.prepare('SELECT * FROM learning_goals WHERE id = ?').get(id);
    const archived = current
      ? db.prepare('SELECT * FROM learning_goals WHERE id = ?').get(current.id)
      : null;
    let snapshot = null;
    if (conversationId) {
      snapshot = {
        goal_id: goal.id,
        text: goal.text,
        daily_minutes: goal.daily_minutes,
        captured_at: ts,
      };
      db.prepare(
        "UPDATE conversations SET goal_snapshot_json = ?, plan_state_json = '{}', updated_at = ? WHERE id = ?",
      ).run(JSON.stringify(snapshot), ts, conversationId);
      db.prepare(
        `UPDATE learning_units
         SET active_question_json = NULL, pending_quiz_topics_json = NULL
         WHERE conversation_id = ?`,
      ).run(conversationId);
    }
    db.exec('COMMIT');
    return { goal, archived, snapshot };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getConversationGoal(db, conversationId) {
  const row = db.prepare('SELECT goal_snapshot_json FROM conversations WHERE id = ?').get(conversationId);
  return row ? parseGoalSnapshot(row.goal_snapshot_json) : null;
}

export function getPlanState(db, conversationId) {
  const row = db.prepare('SELECT plan_state_json FROM conversations WHERE id = ?').get(conversationId);
  const parsed = row ? safeJson(row.plan_state_json, {}) : {};
  return {
    proposal: parsed.proposal ?? null,
    pending_rejection: parsed.pending_rejection ?? null,
    pending_alternatives: parsed.pending_alternatives ?? null,
  };
}

export function setPlanState(db, conversationId, state = {}) {
  const normalized = {
    proposal: state.proposal ?? null,
    pending_rejection: state.pending_rejection ?? null,
    pending_alternatives: state.pending_alternatives ?? null,
  };
  db.prepare('UPDATE conversations SET plan_state_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(normalized),
    now(),
    conversationId,
  );
  return normalized;
}

function goalSnapshotForUnit(db, unitId) {
  const row = db
    .prepare(
      `SELECT c.goal_snapshot_json
       FROM learning_units u
       JOIN conversations c ON c.id = u.conversation_id
       WHERE u.id = ?`,
    )
    .get(unitId);
  return row ? parseGoalSnapshot(row.goal_snapshot_json) : parseGoalSnapshot({});
}

export function createConversation(db, { title, topic = null }) {
  const id = `c_${randomUUID()}`;
  const ts = now();
  const snapshot = buildGoalSnapshot(getActiveGoal(db));
  db.prepare(
    `INSERT INTO conversations
     (id, title, current_topic, status, goal_snapshot_json, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?)`,
  ).run(id, title, topic, JSON.stringify(snapshot), ts, ts);
  return id;
}

export function createUnit(db, { conversationId, nodeId, teachingMode = 'explain', targetMinutes = 20 }) {
  const id = `u_${randomUUID()}`;
  db.prepare(
    `INSERT INTO learning_units
     (id, conversation_id, node_id, teaching_mode, target_minutes, status, score_summary_json, started_at)
     VALUES (?, ?, ?, ?, ?, 'active', '{}', ?)`,
  ).run(id, conversationId, nodeId, normalizeMode(teachingMode), targetMinutes, now());
  return id;
}

export function updateUnitMode(db, unitId, mode) {
  const normalized = normalizeMode(mode);
  db.prepare(
    'UPDATE learning_units SET teaching_mode = ?, active_question_json = NULL, pending_quiz_topics_json = NULL WHERE id = ?',
  ).run(normalized, unitId);
  return normalized;
}

export function getPendingQuizTopics(db, unitId) {
  const row = db
    .prepare('SELECT pending_quiz_topics_json FROM learning_units WHERE id = ?')
    .get(unitId);
  const parsed = row ? safeJson(row.pending_quiz_topics_json, null) : null;
  if (!parsed || !Array.isArray(parsed.topics) || parsed.topics.length === 0) return null;
  return parsed;
}

export function setPendingQuizTopics(db, unitId, state) {
  db.prepare('UPDATE learning_units SET pending_quiz_topics_json = ? WHERE id = ?').run(
    state ? JSON.stringify(state) : null,
    unitId,
  );
  return state ?? null;
}

export function clearPendingQuizTopics(db, unitId) {
  db.prepare('UPDATE learning_units SET pending_quiz_topics_json = NULL WHERE id = ?').run(unitId);
}

export function getActiveQuestion(db, unitId) {
  const row = db.prepare('SELECT active_question_json FROM learning_units WHERE id = ?').get(unitId);
  return safeJson(row?.active_question_json, null);
}

export function setActiveQuestion(db, unitId, question) {
  db.prepare('UPDATE learning_units SET active_question_json = ? WHERE id = ?').run(
    JSON.stringify(question),
    unitId,
  );
}

export function clearActiveQuestion(db, unitId) {
  db.prepare('UPDATE learning_units SET active_question_json = NULL WHERE id = ?').run(unitId);
}

export function createTurn(db, { unitId, mode = 'text' }) {
  const id = `t_${randomUUID()}`;
  db.prepare(
    `INSERT INTO turns (id, unit_id, mode, status, started_at) VALUES (?, ?, ?, 'active', ?)`,
  ).run(id, unitId, mode, now());
  return id;
}

export function finishTurn(db, turnId, traceRef) {
  db.prepare(`UPDATE turns SET status = 'done', trace_ref = ?, ended_at = ? WHERE id = ?`).run(
    traceRef,
    now(),
    turnId,
  );
}

export function addMessage(db, { turnId, role, text, speechText = null, citations = [] }) {
  db.prepare(
    `INSERT INTO messages (id, turn_id, role, text, speech_text, citations_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `m_${randomUUID()}`,
    turnId,
    role,
    text,
    speechText,
    JSON.stringify(citations),
    now(),
  );
}

export function addToolCall(db, { turnId, stepNo, tool, args, result, status = 'ok', latencyMs = 0, errorCode = null }) {
  const id = `tc_${randomUUID()}`;
  db.prepare(
    `INSERT INTO tool_calls
     (id, turn_id, step_no, tool, args_json, result_ref, status, latency_ms, error_code, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    turnId,
    stepNo,
    tool,
    JSON.stringify(args),
    JSON.stringify(result),
    status,
    latencyMs,
    errorCode,
    now(),
  );
  return id;
}

export function addEvent(db, { turnId, type, payload = {} }) {
  db.prepare(
    `INSERT INTO turn_events (turn_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)`,
  ).run(turnId, type, JSON.stringify(payload), now());
}

export function getConversation(db, id) {
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
}

export function getUnit(db, id) {
  return db.prepare('SELECT * FROM learning_units WHERE id = ?').get(id);
}

export function getUnitContext(db, unitId) {
  const unit = getUnit(db, unitId);
  if (!unit) throw new Error(`unit not found: ${unitId}`);
  const conversation = getConversation(db, unit.conversation_id);
  const goal = parseGoalSnapshot(conversation.goal_snapshot_json);
  const profile = db.prepare('SELECT * FROM learner_profile WHERE id = 1').get();
  const unitMemory = getMemory(db, 'unit', unitId);
  const conversationMemory = getMemory(db, 'conversation', unit.conversation_id);
  const profileMemory = getMemory(db, 'profile', '1');
  const recentTurns = db
    .prepare(
      `SELECT t.id, t.mode, t.status, t.started_at,
              (SELECT text FROM messages WHERE turn_id = t.id AND role = 'user' ORDER BY created_at LIMIT 1) AS user_text,
              (SELECT text FROM messages WHERE turn_id = t.id AND role = 'assistant' ORDER BY created_at DESC LIMIT 1) AS assistant_text
       FROM turns t WHERE t.unit_id = ? ORDER BY t.started_at DESC LIMIT 6`,
    )
    .all(unitId)
    .reverse();
  const plan = getPlanItems(db, { range: 'all', goalId: goal.goal_id }).slice(0, 8);
  return {
    unit,
    conversation,
    goal,
    profile: {
      ...profile,
      preferences: safeJson(profile?.preferences_json, {}),
      weak_points: safeJson(profile?.weak_points_json, []),
    },
    memory: {
      unit: unitMemory,
      conversation: conversationMemory,
      profile: profileMemory,
    },
    recentTurns,
    plan,
  };
}

export function getPreferences(db) {
  const row = db.prepare('SELECT preferences_json FROM learner_profile WHERE id = 1').get();
  return { ...DEFAULT_PREFERENCES, ...safeJson(row?.preferences_json, {}) };
}

export function updatePreferences(db, patch = {}) {
  const next = { ...getPreferences(db), ...patch };
  db.prepare('UPDATE learner_profile SET preferences_json = ?, updated_at = ? WHERE id = 1').run(
    JSON.stringify(next),
    now(),
  );
  return next;
}

export function getMemory(db, scope, scopeId) {
  const row = db
    .prepare('SELECT * FROM memory_summaries WHERE scope = ? AND scope_id = ?')
    .get(scope, scopeId);
  if (!row) return null;
  return { ...row, weak_points: safeJson(row.weak_points_json, []) };
}

export function upsertMemory(db, { scope, scopeId, summary, weakPoints = [] }) {
  const existing = db
    .prepare('SELECT id FROM memory_summaries WHERE scope = ? AND scope_id = ?')
    .get(scope, scopeId);
  if (existing) {
    db.prepare(
      `UPDATE memory_summaries SET summary = ?, weak_points_json = ?, updated_at = ? WHERE id = ?`,
    ).run(summary, JSON.stringify(weakPoints), now(), existing.id);
    return existing.id;
  }
  const id = `mem_${randomUUID()}`;
  db.prepare(
    `INSERT INTO memory_summaries (id, scope, scope_id, summary, weak_points_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, scope, scopeId, summary, JSON.stringify(weakPoints), now());
  return id;
}

export function getPlanItems(db, { range = 'today', goalId } = {}) {
  const d = today();
  const clauses = [];
  const values = [];
  if (range === 'all') {
    // no date filter
  } else if (range === 'week') {
    const weekStart = weekStartFor(d);
    clauses.push('date >= ?', 'date < ?');
    values.push(weekStart, addDays(weekStart, 7));
  } else {
    clauses.push('date = ?');
    values.push(d);
  }
  if (goalId !== undefined) {
    if (goalId === null) {
      clauses.push('goal_id IS NULL');
    } else {
      clauses.push('goal_id = ?');
      values.push(goalId);
    }
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const order = range === 'today' ? 'created_at ASC' : 'date ASC, created_at ASC';
  const rows = db
    .prepare(`SELECT * FROM study_plan_items ${where} ORDER BY ${order}`)
    .all(...values);
  return rows.map((row) => ({ ...row, confirmed: Boolean(row.confirmed) }));
}

export function addPendingPlanChange(db, { unitId, change }) {
  const id = `pcr_${randomUUID()}`;
  db.prepare(
    `INSERT INTO plan_change_requests (id, unit_id, change_json, status, created_at)
     VALUES (?, ?, ?, 'pending', ?)`,
  ).run(id, unitId, JSON.stringify(change), now());
  return id;
}

function planItemById(db, id) {
  const row = db.prepare('SELECT * FROM study_plan_items WHERE id = ?').get(id);
  return row ? { ...row, confirmed: Boolean(row.confirmed) } : null;
}

export function getPlanItem(db, id) {
  return planItemById(db, id);
}

export function addPlanItem(db, {
  date,
  activity,
  targetMinutes = 20,
  nodeId = 'context-and-rag',
  source = 'user',
  goalId = null,
}) {
  const id = `plan_${randomUUID()}`;
  const ts = now();
  db.prepare(
    `INSERT INTO study_plan_items
     (id, week_start, date, node_id, activity, target_minutes, status, source, confirmed, goal_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'planned', ?, 1, ?, ?, ?)`,
  ).run(id, weekStartFor(date), date, nodeId, activity, targetMinutes, source, goalId, ts, ts);
  return planItemById(db, id);
}

export function updatePlanItem(db, id, fields) {
  const current = planItemById(db, id);
  if (!current) return null;
  const sets = [];
  const values = [];
  if (fields.date !== undefined) {
    sets.push('date = ?', 'week_start = ?');
    values.push(fields.date, weekStartFor(fields.date));
  }
  if (fields.activity !== undefined) {
    sets.push('activity = ?');
    values.push(fields.activity);
  }
  if (fields.target_minutes !== undefined) {
    sets.push('target_minutes = ?');
    values.push(fields.target_minutes);
  }
  if (fields.status !== undefined) {
    sets.push('status = ?');
    values.push(fields.status);
  }
  if (fields.node_id !== undefined) {
    sets.push('node_id = ?');
    values.push(fields.node_id);
  }
  if (sets.length === 0) return current;
  sets.push('updated_at = ?');
  values.push(now());
  db.prepare(`UPDATE study_plan_items SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  return planItemById(db, id);
}

export function deletePlanItem(db, id) {
  const result = db.prepare('DELETE FROM study_plan_items WHERE id = ?').run(id);
  return result.changes > 0;
}

export function replacePlannedPlanItems(db, { goalId = null, fromDate, items = [] }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (goalId === null) {
      db.prepare(
        "DELETE FROM study_plan_items WHERE goal_id IS NULL AND date >= ? AND status = 'planned'",
      ).run(fromDate);
    } else {
      db.prepare(
        "DELETE FROM study_plan_items WHERE goal_id = ? AND date >= ? AND status = 'planned'",
      ).run(goalId, fromDate);
    }
    const inserted = items.map((item) =>
      addPlanItem(db, {
        date: item.date,
        activity: item.activity,
        targetMinutes: item.target_minutes ?? 20,
        nodeId: item.node_id ?? 'context-and-rag',
        source: 'agent',
        goalId,
      }),
    );
    db.exec('COMMIT');
    return inserted;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getGoalWrongPoints(db, { goalId = null, limit = 8 } = {}) {
  const rows =
    goalId === null
      ? db
          .prepare(
            `SELECT qa.missing_points_json, qq.public_json
             FROM quiz_attempts qa
             JOIN quiz_questions qq ON qq.id = qa.question_id
             JOIN quiz_sessions qs ON qs.id = qq.session_id
             WHERE qs.goal_id IS NULL AND qa.band IN ('half', 'off_topic', 'skipped')
             ORDER BY qa.created_at DESC LIMIT ?`,
          )
          .all(limit)
      : db
          .prepare(
            `SELECT qa.missing_points_json, qq.public_json
             FROM quiz_attempts qa
             JOIN quiz_questions qq ON qq.id = qa.question_id
             JOIN quiz_sessions qs ON qs.id = qq.session_id
             WHERE qs.goal_id = ? AND qa.band IN ('half', 'off_topic', 'skipped')
             ORDER BY qa.created_at DESC LIMIT ?`,
          )
          .all(goalId, limit);
  const points = [];
  for (const row of rows) {
    const missing = safeJson(row.missing_points_json, []);
    if (Array.isArray(missing) && missing.length > 0) {
      points.push(...missing.map(String));
    } else {
      const question = safeJson(row.public_json, {}).question;
      if (question) points.push(String(question).slice(0, 40));
    }
  }
  return [...new Set(points.map((point) => point.trim()).filter(Boolean))].slice(0, limit);
}

function applyPlanChange(db, unit, change) {
  const action = change.action ?? (change.id ? 'update' : 'add');
  if (action === 'add') {
    return addPlanItem(db, {
      date: change.date ?? today(),
      activity: change.activity ?? '复习',
      targetMinutes: change.target_minutes ?? change.targetMinutes ?? 10,
      nodeId: change.node_id ?? unit.node_id,
      source: 'agent',
      goalId: getConversationGoal(db, unit.conversation_id)?.goal_id ?? null,
    });
  }
  if (action === 'update' && change.id) {
    return updatePlanItem(db, change.id, change);
  }
  if (action === 'remove' && change.id) {
    deletePlanItem(db, change.id);
    return null;
  }
  return null;
}

export function confirmPlanChange(db, requestId) {
  const request = db.prepare('SELECT * FROM plan_change_requests WHERE id = ?').get(requestId);
  if (!request) return null;
  const unit = getUnit(db, request.unit_id);
  if (!unit) return null;
  const change = safeJson(request.change_json, {});
  const item = applyPlanChange(db, unit, change);
  db.prepare("UPDATE plan_change_requests SET status = 'confirmed' WHERE id = ?").run(requestId);
  return { request: { ...request, status: 'confirmed' }, item, change };
}

export function rejectPlanChange(db, requestId) {
  const request = db.prepare('SELECT * FROM plan_change_requests WHERE id = ?').get(requestId);
  if (!request) return null;
  db.prepare("UPDATE plan_change_requests SET status = 'rejected' WHERE id = ?").run(requestId);
  return { ...request, status: 'rejected' };
}

export function getIdempotency(db, key) {
  return db.prepare('SELECT * FROM idempotency_keys WHERE key = ?').get(key);
}

export function beginIdempotency(db, { key, unitId }) {
  const ts = now();
  db.prepare(
    `INSERT OR IGNORE INTO idempotency_keys (key, unit_id, status, created_at, updated_at)
     VALUES (?, ?, 'pending', ?, ?)`,
  ).run(key, unitId, ts, ts);
  return getIdempotency(db, key);
}

export function completeIdempotency(db, { key, turnId, result }) {
  db.prepare(
    `UPDATE idempotency_keys
     SET status = 'done', turn_id = ?, result_json = ?, updated_at = ?
     WHERE key = ?`,
  ).run(turnId, JSON.stringify(result), now(), key);
}

export function failIdempotency(db, key) {
  db.prepare('DELETE FROM idempotency_keys WHERE key = ?').run(key);
}

export function listPlanRequests(db, conversationId) {
  return db
    .prepare(
      `SELECT p.* FROM plan_change_requests p
       JOIN learning_units u ON u.id = p.unit_id
       WHERE u.conversation_id = ? AND p.status = 'pending'
       ORDER BY p.created_at DESC`,
    )
    .all(conversationId)
    .map(({ change_json: changeJson, ...request }) => ({
      ...request,
      change: safeJson(changeJson, {}),
    }));
}

export function getChunksByIds(db, ids) {
  if (!ids || ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  return db.prepare(
    `SELECT c.id, c.id AS chunk_id, c.section_id, s.title AS section_title,
            s.heading_path, ch.id AS chapter_id, ch.title AS chapter_title,
            m.id AS material_id, m.title AS material_title,
            c.page_start AS page, c.text, c.token_count, c.char_start, c.char_end,
            dv.version_no AS document_version_no
     FROM chunks c
     JOIN sections s ON s.id = c.section_id
     JOIN chapters ch ON ch.id = s.chapter_id
     JOIN materials m ON m.id = ch.material_id
     JOIN document_versions dv ON dv.id = c.document_version_id
     WHERE c.id IN (${placeholders})`,
  ).all(...ids);
}

export function createQuizSession(db, {
  unitId,
  nodeId,
  materialId = null,
  model = null,
  questions,
  goalId,
  kind = 'deep',
}) {
  const id = `qs_${randomUUID()}`;
  const ts = now();
  const resolvedGoalId = goalId === undefined ? goalSnapshotForUnit(db, unitId).goal_id : goalId;
  const sessionKind = kind === 'quick' ? 'quick' : 'deep';
  db.prepare(
    `INSERT INTO quiz_sessions
     (id, unit_id, node_id, material_id, status, question_count, current_index, model, kind, goal_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'ready', ?, 0, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    unitId,
    nodeId,
    materialId,
    questions.length,
    model,
    sessionKind,
    resolvedGoalId,
    ts,
    ts,
  );
  const stmt = db.prepare(
    `INSERT INTO quiz_questions
     (id, session_id, ordinal, type, public_json, internal_json, source_chunk_ids_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
  );
  for (const question of questions) {
    stmt.run(
      question.id,
      id,
      question.ordinal,
      question.type,
      JSON.stringify(question.public),
      JSON.stringify(question.internal),
      JSON.stringify(question.sourceChunkIds),
      ts,
    );
  }
  return getQuizSession(db, id);
}

export function getQuizSession(db, id) {
  const session = db.prepare('SELECT * FROM quiz_sessions WHERE id = ?').get(id);
  if (!session) return null;
  const questions = listQuizQuestions(db, id);
  return { ...session, questions };
}

export function listQuizQuestions(db, sessionId) {
  return db.prepare(
    `SELECT * FROM quiz_questions WHERE session_id = ? ORDER BY ordinal ASC`,
  ).all(sessionId).map((row) => ({
    ...row,
    public: safeJson(row.public_json, {}),
    internal: safeJson(row.internal_json, {}),
    source_chunk_ids: safeJson(row.source_chunk_ids_json, []),
  }));
}

export function getActiveQuizSession(db, unitId, kind = 'deep') {
  const rows = db
    .prepare(
      `SELECT * FROM quiz_sessions
       WHERE unit_id = ? AND status IN ('ready', 'active') AND current_index < question_count
       ORDER BY created_at DESC`,
    )
    .all(unitId);
  const goalId = goalSnapshotForUnit(db, unitId).goal_id;
  const wantedKind = kind === 'quick' ? 'quick' : 'deep';
  const row = rows.find(
    (item) =>
      (item.goal_id ?? null) === (goalId ?? null) &&
      (item.kind ?? 'deep') === wantedKind,
  );
  return row ? getQuizSession(db, row.id) : null;
}

export function updateQuizSession(db, id, fields) {
  const sets = [];
  const values = [];
  for (const key of ['status', 'current_index', 'model']) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = ?`);
      values.push(fields[key]);
    }
  }
  if (sets.length === 0) return getQuizSession(db, id);
  sets.push('updated_at = ?');
  values.push(now());
  db.prepare(`UPDATE quiz_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  return getQuizSession(db, id);
}

export function getQuizQuestion(db, id) {
  const row = db.prepare('SELECT * FROM quiz_questions WHERE id = ?').get(id);
  if (!row) return null;
  const session = db.prepare('SELECT * FROM quiz_sessions WHERE id = ?').get(row.session_id);
  return {
    ...row,
    public: safeJson(row.public_json, {}),
    internal: safeJson(row.internal_json, {}),
    source_chunk_ids: safeJson(row.source_chunk_ids_json, []),
    session,
  };
}

export function getQuizAttempt(db, questionId) {
  const row = db.prepare('SELECT * FROM quiz_attempts WHERE question_id = ?').get(questionId);
  return row ? { ...row, missing_points: safeJson(row.missing_points_json, []) } : null;
}

export function insertQuizAttempt(db, {
  questionId,
  userAnswer,
  score,
  band,
  missingPoints = [],
  feedback,
  model = null,
  latencyMs = null,
}) {
  const id = `qa_${randomUUID()}`;
  db.prepare(
    `INSERT INTO quiz_attempts
     (id, question_id, user_answer, score, band, missing_points_json, feedback, model, latency_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    questionId,
    userAnswer,
    score,
    band,
    JSON.stringify(missingPoints),
    feedback,
    model,
    latencyMs,
    now(),
  );
  return getQuizAttempt(db, questionId);
}

export function listConversations(db) {
  return db
    .prepare(
      `SELECT c.id, c.title, c.current_topic, c.created_at,
              (SELECT COUNT(*) FROM messages m
               JOIN turns t ON t.id = m.turn_id
               JOIN learning_units u ON u.id = t.unit_id
               WHERE u.conversation_id = c.id) AS message_count,
              (SELECT MAX(t.started_at) FROM turns t
               JOIN learning_units u ON u.id = t.unit_id
               WHERE u.conversation_id = c.id) AS last_active_at
       FROM conversations c
       ORDER BY COALESCE(last_active_at, c.created_at) DESC
       LIMIT 50`,
    )
    .all();
}

export function getState(db, conversationId) {
  const conversation = getConversation(db, conversationId);
  if (!conversation) return null;
  const units = db
    .prepare('SELECT * FROM learning_units WHERE conversation_id = ? ORDER BY started_at DESC')
    .all(conversationId)
    .map((unit) => ({
      ...unit,
      active_question: safeJson(unit.active_question_json, null),
      pending_quiz_topics: safeJson(unit.pending_quiz_topics_json, null),
    }));
  const turns = db
    .prepare(
      `SELECT t.*, u.node_id FROM turns t
       JOIN learning_units u ON u.id = t.unit_id
       WHERE u.conversation_id = ? ORDER BY t.started_at DESC LIMIT 20`,
    )
    .all(conversationId);
  const messages = db
    .prepare(
      `SELECT m.id, m.turn_id, m.role, m.text, m.speech_text, m.citations_json, m.created_at, t.intent
       FROM messages m
       JOIN turns t ON t.id = m.turn_id
       JOIN learning_units u ON u.id = t.unit_id
       WHERE u.conversation_id = ?
       ORDER BY t.started_at ASC, m.created_at ASC,
         CASE m.role WHEN 'user' THEN 0 ELSE 1 END`,
    )
    .all(conversationId)
    .map(({ citations_json: citationsJson, ...message }) => ({
      ...message,
      citations: safeJson(citationsJson, []),
    }));
  const memory = db
    .prepare('SELECT * FROM memory_summaries WHERE (scope = ? AND scope_id = ?) OR (scope = ? AND scope_id = ?)')
    .all('conversation', conversationId, 'profile', '1');
  const goal = parseGoalSnapshot(conversation.goal_snapshot_json);
  return {
    conversation,
    goal,
    units,
    turns,
    messages,
    memory,
    plan: getPlanItems(db, { range: 'all', goalId: goal.goal_id }),
    plan_requests: listPlanRequests(db, conversationId),
  };
}

export function safeJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export { DEFAULT_DB, today, now };
