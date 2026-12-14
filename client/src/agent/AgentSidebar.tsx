import { useCallback, useEffect, useRef, useState } from 'react';
import {
  IDLE_PROACTIVE_MS,
  IDLE_SLEEPY_MS,
  pickProactiveHint,
  shouldTriggerProactive,
} from './proactive.mjs';

type PlanItem = {
  id: string;
  date: string;
  activity: string;
  target_minutes: number;
  status: string;
  node_id?: string;
  source?: string;
  confirmed?: boolean;
};

type PlanChange = {
  action?: string;
  id?: string;
  date?: string;
  activity?: string;
  target_minutes?: number;
  node_id?: string;
};

type PlanRequest = {
  id: string;
  unit_id: string;
  status: string;
  change: PlanChange;
};

type SessionMode = 'explain' | 'quiz' | 'interview' | 'review';

type PlanDraft = {
  date: string;
  activity: string;
  target_minutes: number;
  status: string;
};

type Material = {
  id: string;
  title: string;
  filename: string;
  format: string;
  size_bytes: number;
  status: string;
  role?: string;
  text_chars?: number | null;
  created_at?: string;
  duplicate?: boolean;
  collection_id?: string | null;
  collection_title?: string | null;
  collection_source_folder?: string | null;
  ingest_run_id?: string | null;
  ingest_status?: string | null;
  ingest_stage?: string | null;
  ingest_progress?: { stage?: string; processed?: number; total?: number } | null;
  error_code?: string | null;
  error_message?: string | null;
};

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatScore(value: number | null | undefined) {
  return typeof value === 'number' ? value.toFixed(3) : '—';
}

type Citation = {
  kind?: string;
  material_title?: string;
  chapter?: string;
  section?: string;
  page?: number;
  title?: string;
  url?: string;
};

type TraceStep = {
  step: number;
  tool: string;
  status: string;
  latency_ms: number;
  args: unknown;
  error?: string;
};

type RetrievalInfo = {
  coverage: string;
  calibrated: boolean;
  warnings?: string[];
  meta?: {
    elapsed_ms?: number;
    top_dense_score?: number | null;
    term_coverage?: number;
    thresholds?: { full?: number; partial?: number };
    returned_hits?: number;
    requested_top_k?: number;
    candidates?: {
      dense?: number;
      lexical?: number;
      reranked?: number;
      fused?: number;
      deduped?: number;
    };
    rerank?: {
      enabled?: boolean;
      model?: string | null;
      top_n?: number;
      candidates_in?: number;
      candidates_out?: number;
      cached?: number;
      latency_ms?: number;
      top_score?: number | null;
      degraded?: boolean;
      error?: string;
    } | null;
  } | null;
} | null;

type TurnPlan = {
  version?: number;
  affect?: string;
  expression?: Record<string, number>;
  motion?: { name?: string; intensity?: number; duration_ms?: number } | null;
};

type GoalSnapshot = {
  goal_id: string | null;
  text: string | null;
  daily_minutes: number;
  captured_at?: string | null;
};

type QuizTopic = {
  id: string;
  title: string;
  summary: string;
};

type PendingQuizTopics = {
  goal_id?: string | null;
  topics: QuizTopic[];
};

type TurnResult = {
  turn_id: string;
  phase: string;
  scope?: string | null;
  mode?: string;
  preface: string;
  answer: string;
  speech: string;
  affect: string;
  turn_plan?: TurnPlan;
  citations: Citation[];
  retrieval?: RetrievalInfo;
  harness?: {
    engine: string;
    step_kind?: string;
    stop_reason: string;
    rounds: number;
    tool_calls: number;
    finalization_calls?: number;
    retrieval_sufficiency?: string | null;
    fallback?: boolean;
  } | null;
  budget: { max_steps: number; steps: number; elapsed_ms: number };
  trace: { steps: TraceStep[] };
  agent?: {
    action: string;
    score: number | null;
    passed: boolean | null;
    band?: string | null;
    raw_score?: number | null;
    max_score?: number | null;
    question_type?: string | null;
    source_label?: {
      material_title?: string;
      chapter?: string;
      section?: string;
      page?: number | null;
    } | null;
  };
  active_question?: { question: string; index?: number; mode?: string } | null;
  pending_quiz_topics?: PendingQuizTopics | null;
  pending_plan_change?: { id: string; change: PlanChange } | null;
  goal?: GoalSnapshot | null;
  memory: {
    unit?: { summary?: string; weak_points?: string[] };
    conversation?: { summary?: string; weak_points?: string[] };
    profile?: { summary?: string; weak_points?: string[] };
  };
  llm?: {
    mode: string;
    model?: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    latency_ms?: number;
    reason?: string;
  };
  plan: PlanItem[];
};

type ChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  meta?: string;
  citations?: Citation[];
  proactive?: boolean;
  dismissed?: boolean;
};

type StoredSession = {
  conversationId: string;
  unitId: string;
};

type StateMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  intent?: string | null;
  citations?: Citation[];
};

type ConversationState = {
  conversation: { id: string; title: string };
  goal?: GoalSnapshot | null;
  units: {
    id: string;
    node_id: string;
    target_minutes: number;
    teaching_mode?: string;
    active_question?: { question: string; index?: number; mode?: string } | null;
    pending_quiz_topics?: PendingQuizTopics | null;
  }[];
  messages: StateMessage[];
  memory: {
    scope: string;
    scope_id: string;
    summary: string;
    weak_points?: string[];
    weak_points_json?: string | null;
  }[];
  plan: PlanItem[];
  plan_requests?: PlanRequest[];
};

type ConversationSummary = {
  id: string;
  message_count: number;
};

type DockMode = 'normal' | 'minimized' | 'hidden' | 'maximized';

const SESSION_KEY = 'alice:session';

const INITIAL_MESSAGE: ChatMessage = {
  id: 'initial',
  role: 'assistant',
  text: '我在。这是 walking skeleton：回合、工具、trace、记忆、计划是真的；md / html / pptx / pdf 会走真实 BGE-M3 入库，检索已接 SQLite，引用来自真实 chunk。',
  meta: '爱丽丝 · idle',
};

const PHASE_LABELS: Record<string, string> = {
  explain: '教学/答疑',
  check: '检查理解',
  quiz: '测验',
  interview: '模拟面试',
  review: '复习',
  plan: '计划',
  goal: '目标',
  chat: '闲聊',
  command: '命令',
};

const SESSION_MODES: { id: SessionMode; label: string; start: string }[] = [
  { id: 'explain', label: '教学', start: '开始教学' },
  { id: 'quiz', label: '测验', start: '开始测验' },
  { id: 'interview', label: '模拟面试', start: '开始模拟面试' },
  { id: 'review', label: '复习', start: '开始复习' },
];

type Tone = 'familiar' | 'normal' | 'serious';

type AliceSettings = {
  tone: Tone;
  strict_material: boolean;
  proactive_enabled: boolean;
};

const TONE_OPTIONS: { id: Tone; label: string }[] = [
  { id: 'familiar', label: '非常熟悉' },
  { id: 'normal', label: '正常' },
  { id: 'serious', label: '严肃' },
];

const COVERAGE_LABELS: Record<string, string> = {
  full: '完整覆盖',
  partial: '部分覆盖',
  zero: '未覆盖',
};

function phaseLabel(phase: string | undefined) {
  return phase ? PHASE_LABELS[phase] ?? phase : 'idle';
}

function normalizeMode(mode: string | undefined): SessionMode {
  return mode === 'quiz' || mode === 'interview' || mode === 'review' ? mode : 'explain';
}

function modeLabel(mode: SessionMode) {
  return SESSION_MODES.find((item) => item.id === mode)?.label ?? '教学';
}

function truncateText(text: string, max = 24) {
  const value = String(text ?? '').trim().replace(/\s+/g, ' ');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function bandLabel(band?: string | null) {
  if (band === 'full') return '全对';
  if (band === 'half') return '对一半';
  if (band === 'off_topic') return '跑题';
  if (band === 'skipped') return '跳过';
  return band ?? '';
}

function buildRoundSummary(trace: TurnResult | null, question: string) {
  if (!trace) return '完成一轮对话后会显示摘要。';
  const quote = question ? `「${truncateText(question)}」` : '你的问题';
  if (trace.agent?.band) {
    const score =
      trace.agent.raw_score !== null && trace.agent.raw_score !== undefined
        ? `${trace.agent.raw_score}/${trace.agent.max_score ?? 5}`
        : '';
    const next = trace.active_question ? '下一题已准备好。' : '本轮测验结束。';
    return `本轮完成 1 道题${score ? `：得分 ${score}` : ''}（${bandLabel(trace.agent.band)}）。${next}`;
  }
  if (trace.phase === 'plan') return '本轮处理了学习计划。';
  if (trace.phase === 'goal') return '本轮切换了学习目标。';
  if (trace.phase === 'review') return '本轮进行了复习回忆。';
  if (trace.phase === 'quiz' || trace.phase === 'interview') {
    if (trace.agent?.action === 'quiz_topics') return '本轮整理了考点清单，等你确认或换一批。';
    if (trace.agent?.action === 'quiz_topics_cancelled') return '本轮取消了深度出题。';
    return trace.agent?.action === 'ask' ? '本轮出了一道题，等你作答。' : '本轮进行了测验。';
  }
  if (trace.phase === 'command') return '本轮执行了一个控制命令。';
  if (trace.scope === 'general') return `本轮用通用知识回答了${quote}。`;
  if (trace.phase === 'explain' || trace.phase === 'chat') {
    const cites = trace.citations?.length ? `，引用了 ${trace.citations.length} 条材料` : '';
    return `本轮${trace.phase === 'explain' ? '讲解了' : '回应了'}${quote}${cites}。`;
  }
  return '本轮已完成。';
}

function createIdempotencyKey() {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

function describePlanChange(change: PlanChange) {
  const action = change.action ?? 'add';
  if (action === 'add') {
    return `${change.date ?? ''} ${change.activity ?? '复习'}（${change.target_minutes ?? 10} 分钟）`;
  }
  if (action === 'update') return `修改计划项 ${change.id ?? ''}`;
  if (action === 'remove') return `删除计划项 ${change.id ?? ''}`;
  return '计划变更';
}

function citationLabel(citation: Citation) {
  if (citation.kind === 'web') return `联网 · ${citation.title ?? ''}`;
  const parts = [citation.material_title];
  if (citation.chapter && citation.chapter !== citation.material_title) parts.push(citation.chapter);
  if (citation.section) parts.push(citation.section);
  const page = citation.page ? `（p.${citation.page}）` : '';
  return `${parts.filter(Boolean).join(' · ')}${page}`;
}

function readSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (typeof parsed.conversationId !== 'string' || typeof parsed.unitId !== 'string') return null;
    return { conversationId: parsed.conversationId, unitId: parsed.unitId };
  } catch {
    return null;
  }
}

function writeSession(session: StoredSession) {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    // localStorage 不可用时只保留当前内存会话
  }
}

function memorySummary(rows: ConversationState['memory'], conversationId: string) {
  const conversationMemory = rows.find(
    (row) => row.scope === 'conversation' && row.scope_id === conversationId,
  );
  const profileMemory = rows.find((row) => row.scope === 'profile');
  return conversationMemory?.summary || profileMemory?.summary || '还没有记忆';
}

function collectWeakPoints(
  memory:
    | {
        unit?: { weak_points?: string[] };
        conversation?: { weak_points?: string[] };
        profile?: { weak_points?: string[] };
      }
    | null
    | undefined,
) {
  const points: string[] = [];
  for (const scope of ['unit', 'conversation', 'profile'] as const) {
    for (const point of memory?.[scope]?.weak_points ?? []) {
      const value = String(point ?? '').trim();
      if (value) points.push(value);
    }
  }
  return [...new Set(points)].slice(0, 8);
}

function weakPointsFromState(rows: ConversationState['memory']) {
  const points: string[] = [];
  for (const row of rows ?? []) {
    if (Array.isArray(row.weak_points)) {
      for (const point of row.weak_points) {
        const value = String(point ?? '').trim();
        if (value) points.push(value);
      }
    }
  }
  return [...new Set(points)].slice(0, 8);
}

function toChatMessage(message: StateMessage): ChatMessage {
  const phase = message.intent ? ` · ${phaseLabel(message.intent)}` : '';
  return {
    id: message.id,
    role: message.role,
    text: message.text,
    meta: message.role === 'user' ? '你' : `爱丽丝${phase}`,
    citations: message.citations ?? [],
  };
}

async function latestConversationId(): Promise<string | null> {
  const res = await fetch('/api/conversations');
  if (!res.ok) return null;
  const data = (await res.json()) as { conversations?: ConversationSummary[] };
  return data.conversations?.find((item) => item.message_count > 0)?.id ?? null;
}

const INGEST_STAGE_LABELS: Record<string, string> = {
  queued: '排队',
  extract: '解析中',
  structure: '结构识别',
  chunk: '切分中',
  embed: '向量化',
  index: '入库中',
  done: '完成',
  failed: '失败',
};

function materialStatusLabel(material: Material) {
  if (material.duplicate) return '已存在';
  if (material.status === 'ready') return '已入库';
  if (material.status === 'failed') return '失败';
  const stage = material.ingest_stage ?? material.ingest_progress?.stage;
  if (material.ingest_status === 'running' || material.ingest_status === 'queued') {
    const progress = material.ingest_progress;
    if (stage === 'embed' && progress?.total) {
      return `向量化 ${progress.processed ?? 0}/${progress.total}`;
    }
    return INGEST_STAGE_LABELS[stage ?? 'queued'] ?? '处理中';
  }
  if (material.status === 'pending') return '待解析';
  return material.status;
}

const ROLE_LABELS: Record<string, string> = {
  course: '课程',
  reference: '参考',
  artifact: '工件',
};

function MaterialList({
  items,
  manage = false,
  pendingId = null,
  onReingest,
  onRemove,
}: {
  items: Material[];
  manage?: boolean;
  pendingId?: string | null;
  onReingest?: (id: string) => void;
  onRemove?: (id: string) => void;
}) {
  return (
    <ul className={`agent-material-list ${manage ? 'managing' : ''}`}>
      {items.map((material) => (
        <li key={material.id}>
          <span className="agent-material-name" title={material.filename}>
            {material.title || material.filename}
          </span>
          <span
            className={`agent-status ${material.status}`}
            title={material.error_message ?? undefined}
          >
            {materialStatusLabel(material)}
          </span>
          <span className="agent-muted">
            {material.format.toUpperCase()} · {formatSize(material.size_bytes)}
            {material.role && material.role !== 'course'
              ? ` · ${ROLE_LABELS[material.role] ?? material.role}`
              : ''}
          </span>
          {manage && (
            <span className="agent-material-actions">
              <button
                type="button"
                disabled={pendingId === material.id || material.status === 'pending'}
                onClick={() => onReingest?.(material.id)}
              >
                重试
              </button>
              <button
                type="button"
                disabled={pendingId === material.id}
                onClick={() => onRemove?.(material.id)}
              >
                删除
              </button>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export default function AgentSidebar() {
  const booted = useRef(false);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [unitId, setUnitId] = useState<string | null>(null);
  const [info, setInfo] = useState('正在创建会话…');
  const [messages, setMessages] = useState<ChatMessage[]>([INITIAL_MESSAGE]);
  const [plan, setPlan] = useState<PlanItem[]>([]);
  const [goal, setGoal] = useState<GoalSnapshot | null>(null);
  const [editingGoal, setEditingGoal] = useState(false);
  const [goalDraftText, setGoalDraftText] = useState('');
  const [goalDraftMinutes, setGoalDraftMinutes] = useState(20);
  const [goalError, setGoalError] = useState('');
  const [goalSaving, setGoalSaving] = useState(false);
  const [memory, setMemory] = useState('还没有记忆');
  const [trace, setTrace] = useState<TurnResult | null>(null);
  const [citations, setCitations] = useState<Citation[]>([]);
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const [materials, setMaterials] = useState<Material[]>([]);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [dockMode, setDockMode] = useState<DockMode>('normal');
  const [mode, setMode] = useState<SessionMode>('explain');
  const [modeError, setModeError] = useState('');
  const [switchingMode, setSwitchingMode] = useState(false);
  const [tone, setTone] = useState<Tone>('normal');
  const [strictMaterial, setStrictMaterial] = useState(false);
  const [proactiveEnabled, setProactiveEnabled] = useState(true);
  const [weakPoints, setWeakPoints] = useState<string[]>([]);
  const [speaking, setSpeaking] = useState(false);
  const [listening, setListening] = useState(false);
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState === 'visible',
  );
  const [idleEpoch, setIdleEpoch] = useState(0);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [progressLabel, setProgressLabel] = useState('');
  const [activeQuestion, setActiveQuestion] = useState<{
    question: string;
    index?: number;
    mode?: string;
  } | null>(null);
  const [pendingQuizTopics, setPendingQuizTopics] = useState<PendingQuizTopics | null>(null);
  const [planRequests, setPlanRequests] = useState<PlanRequest[]>([]);
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [addingPlan, setAddingPlan] = useState(false);
  const [planDraft, setPlanDraft] = useState<PlanDraft>({
    date: todayLocal(),
    activity: '',
    target_minutes: 20,
    status: 'planned',
  });
  const [planError, setPlanError] = useState('');
  const [collectionName, setCollectionName] = useState('');
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryQuery, setLibraryQuery] = useState('');
  const [openCollections, setOpenCollections] = useState<Set<string>>(() => new Set());
  const [manageMode, setManageMode] = useState(false);
  const [pendingMaterialId, setPendingMaterialId] = useState<string | null>(null);
  const [materialActionError, setMaterialActionError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const revealRef = useRef<
    Map<string, { preface: string; full: string; shown: string; cursor: number }>
  >(new Map());
  const activeAssistantIdRef = useRef<string | null>(null);
  const lastActivityRef = useRef(Date.now());
  const lastProactiveAtRef = useRef(0);
  const promptedThisIdleRef = useRef(false);
  const sleepyRef = useRef(false);
  const wasActiveRef = useRef(false);

  const markUserActivity = useCallback(() => {
    lastActivityRef.current = Date.now();
    promptedThisIdleRef.current = false;
    if (sleepyRef.current) {
      sleepyRef.current = false;
      window.dispatchEvent(new CustomEvent('alice:presence', { detail: { state: 'idle' } }));
    }
    setIdleEpoch((current) => current + 1);
  }, []);

  const dismissProactive = useCallback(
    (id: string) => {
      markUserActivity();
      window.dispatchEvent(new CustomEvent('alice:speak-reset'));
      setMessages((current) =>
        current.map((message) =>
          message.id === id ? { ...message, dismissed: true } : message,
        ),
      );
    },
    [markUserActivity],
  );

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;

    const restoreConversation = async (conversationId: string, preferredUnitId?: string) => {
      const res = await fetch(`/api/conversations/${conversationId}/state`);
      if (!res.ok) return false;
      const state = (await res.json()) as ConversationState;
      const unit = state.units.find((item) => item.id === preferredUnitId) ?? state.units[0];
      if (!unit) return false;
      setConversationId(state.conversation.id);
      setUnitId(unit.id);
      setInfo(
        `${state.conversation.title} · 当前节点 ${unit.node_id} · 目标 ${unit.target_minutes} 分钟`,
      );
      const restoredMessages = state.messages?.length
        ? state.messages.map(toChatMessage)
        : [INITIAL_MESSAGE];
      const lastAssistant = [...restoredMessages]
        .reverse()
        .find((message) => message.role === 'assistant');
      setMode(normalizeMode(unit.teaching_mode));
      setActiveQuestion(unit.active_question ?? null);
      setPendingQuizTopics(unit.pending_quiz_topics ?? null);
      setMessages(restoredMessages);
      setCitations(lastAssistant?.citations ?? []);
      setGoal(state.goal ?? null);
      setPlan(state.plan ?? []);
      setPlanRequests(state.plan_requests ?? []);
      setWeakPoints(weakPointsFromState(state.memory ?? []));
      setMemory(memorySummary(state.memory ?? [], state.conversation.id));
      writeSession({ conversationId: state.conversation.id, unitId: unit.id });
      return true;
    };

    const createSession = async () => {
      const convRes = await fetch('/api/conversations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'AI/Agent 学习', topic: 'RAG 与 Agent 循环' }),
      });
      if (!convRes.ok) throw new Error(`创建会话失败 (${convRes.status})`);
      const conv = (await convRes.json()) as { id: string; title: string };
      setConversationId(conv.id);

      const unitRes = await fetch(`/api/conversations/${conv.id}/units`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ node_id: 'context-and-rag' }),
      });
      if (!unitRes.ok) throw new Error(`创建学习单元失败 (${unitRes.status})`);
      const unit = (await unitRes.json()) as {
        id: string;
        node_id: string;
        target_minutes: number;
        teaching_mode?: string;
        goal?: GoalSnapshot | null;
        plan?: PlanItem[];
        memory?: string | null;
      };
      setUnitId(unit.id);
      setInfo(`${conv.title} · 当前节点 ${unit.node_id} · 目标 ${unit.target_minutes} 分钟`);
      setMode(normalizeMode(unit.teaching_mode));
      setActiveQuestion(null);
      setPendingQuizTopics(null);
      setGoal(unit.goal ?? null);
      setPlan(unit.plan ?? []);
      setPlanRequests([]);
      setWeakPoints([]);
      setCitations([]);
      setMemory(unit.memory || '还没有记忆');
      writeSession({ conversationId: conv.id, unitId: unit.id });
    };

    (async () => {
      const saved = readSession();
      if (saved) {
        try {
          if (await restoreConversation(saved.conversationId, saved.unitId)) return;
        } catch {
          // 旧会话恢复失败时，继续尝试最近一条对话
        }
      }
      try {
        const latestId = await latestConversationId();
        if (latestId && (await restoreConversation(latestId))) return;
      } catch {
        // 没有可恢复的对话时，新建会话
      }
      await createSession();
    })().catch((error: unknown) => {
      setInfo(error instanceof Error ? error.message : String(error));
    });
  }, []);

  useEffect(() => {
    const node = transcriptRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, dockMode]);

  async function loadMaterials() {
    try {
      const res = await fetch('/api/materials');
      if (!res.ok) throw new Error(`materials ${res.status}`);
      const data = (await res.json()) as { materials?: Material[] };
      setMaterials(data.materials ?? []);
    } catch {
      setUploadError('知识库列表加载失败');
    }
  }

  useEffect(() => {
    void loadMaterials();
  }, []);

  useEffect(() => {
    fetch('/api/settings')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { settings?: Partial<AliceSettings> } | null) => {
        if (!data?.settings) return;
        if (data.settings.tone) setTone(data.settings.tone);
        setStrictMaterial(Boolean(data.settings.strict_material));
        setProactiveEnabled(data.settings.proactive_enabled !== false);
      })
      .catch(() => {
        // 设置读取失败时保持默认值
      });
  }, []);

  useEffect(() => {
    const onActivity = () => markUserActivity();
    window.addEventListener('pointerdown', onActivity, true);
    window.addEventListener('keydown', onActivity, true);
    window.addEventListener('input', onActivity, true);
    const onVisibility = () => {
      const visible = document.visibilityState === 'visible';
      setPageVisible(visible);
      if (visible) markUserActivity();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pointerdown', onActivity, true);
      window.removeEventListener('keydown', onActivity, true);
      window.removeEventListener('input', onActivity, true);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [markUserActivity]);

  useEffect(() => {
    const onSpeak = () => setSpeaking(true);
    const onSpeechEnd = () => setSpeaking(false);
    const onMic = (event: Event) => {
      const detail = (event as CustomEvent<{ listening?: boolean }>).detail;
      setListening(Boolean(detail?.listening));
    };
    window.addEventListener('alice:speak', onSpeak);
    window.addEventListener('alice:speak-sentence', onSpeak);
    window.addEventListener('alice:speech-end', onSpeechEnd);
    window.addEventListener('alice:speak-reset', onSpeechEnd);
    window.addEventListener('alice:mic-state', onMic);
    return () => {
      window.removeEventListener('alice:speak', onSpeak);
      window.removeEventListener('alice:speak-sentence', onSpeak);
      window.removeEventListener('alice:speech-end', onSpeechEnd);
      window.removeEventListener('alice:speak-reset', onSpeechEnd);
      window.removeEventListener('alice:mic-state', onMic);
    };
  }, []);

  useEffect(() => {
    const active = busy || speaking || listening;
    if (active) {
      wasActiveRef.current = true;
      return;
    }
    if (wasActiveRef.current) {
      wasActiveRef.current = false;
      lastActivityRef.current = Date.now();
      setIdleEpoch((current) => current + 1);
    }
  }, [busy, speaking, listening]);

  useEffect(() => {
    if (busy || speaking || listening || !pageVisible) return;
    const now = Date.now();
    const elapsed = now - lastActivityRef.current;
    const sleepTimer = window.setTimeout(() => {
      if (sleepyRef.current) return;
      sleepyRef.current = true;
      window.dispatchEvent(new CustomEvent('alice:presence', { detail: { state: 'sleepy' } }));
    }, Math.max(0, IDLE_SLEEPY_MS - elapsed));
    let promptTimer: number | null = null;
    const hint = pickProactiveHint({
      plan,
      planRequests,
      weakPoints,
      today: todayLocal(),
    });
    if (proactiveEnabled && hint && !promptedThisIdleRef.current) {
      promptTimer = window.setTimeout(() => {
        if (
          !shouldTriggerProactive({
            enabled: proactiveEnabled,
            visible: document.visibilityState === 'visible',
            busy,
            listening,
            speaking,
            prompted: promptedThisIdleRef.current,
            now: Date.now(),
            lastActivityAt: lastActivityRef.current,
            lastProactiveAt: lastProactiveAtRef.current,
          })
        ) {
          return;
        }
        promptedThisIdleRef.current = true;
        const timestamp = Date.now();
        lastProactiveAtRef.current = timestamp;
        const id = `proactive-${timestamp}`;
        setMessages((current) => [
          ...current,
          {
            id,
            role: 'assistant',
            text: hint.text,
            meta: '爱丽丝 · 主动',
            citations: [],
            proactive: true,
          },
        ]);
        window.dispatchEvent(
          new CustomEvent('alice:speak', {
            detail: { text: hint.speech, affect: 'happy', assistantId: id, kind: 'proactive' },
          }),
        );
      }, Math.max(0, IDLE_PROACTIVE_MS - elapsed));
    }
    return () => {
      window.clearTimeout(sleepTimer);
      if (promptTimer !== null) window.clearTimeout(promptTimer);
    };
  }, [
    idleEpoch,
    busy,
    speaking,
    listening,
    pageVisible,
    proactiveEnabled,
    plan,
    planRequests,
    weakPoints,
  ]);

  useEffect(() => {
    const finalize = (assistantId: string) => {
      const state = revealRef.current.get(assistantId);
      if (!state || !state.full) return;
      state.shown = state.full;
      state.cursor = state.full.length;
      setMessages((current) =>
        current.map((message) =>
          message.id === assistantId
            ? { ...message, text: [state.preface, state.full].filter(Boolean).join('\n\n') }
            : message,
        ),
      );
    };

    const onSentenceStart = (event: Event) => {
      const detail = (event as CustomEvent<{
        assistantId?: string;
        sentence?: string;
        kind?: string;
      }>).detail;
      if (!detail?.assistantId || !detail.sentence || detail.kind === 'preface') return;
      const state = revealRef.current.get(detail.assistantId);
      if (!state) return;
      if (state.full && state.cursor >= state.full.length) return;
      if (state.full) {
        const index = state.full.indexOf(detail.sentence, state.cursor);
        if (index >= 0) {
          state.cursor = index + detail.sentence.length;
          state.shown = state.full.slice(0, state.cursor);
        } else {
          state.shown = `${state.shown}${detail.sentence}`;
          state.cursor = state.shown.length;
        }
      } else {
        state.shown = `${state.shown}${detail.sentence}`;
      }
      setMessages((current) =>
        current.map((message) =>
          message.id === detail.assistantId
            ? { ...message, text: [state.preface, state.shown].filter(Boolean).join('\n\n') }
            : message,
        ),
      );
    };

    const onSpeechEnd = () => {
      const id = activeAssistantIdRef.current;
      if (id) finalize(id);
    };

    const onSpeakReset = () => {
      const id = activeAssistantIdRef.current;
      if (id) finalize(id);
    };

    window.addEventListener('alice:sentence-start', onSentenceStart);
    window.addEventListener('alice:speech-end', onSpeechEnd);
    window.addEventListener('alice:speak-reset', onSpeakReset);
    return () => {
      window.removeEventListener('alice:sentence-start', onSentenceStart);
      window.removeEventListener('alice:speech-end', onSpeechEnd);
      window.removeEventListener('alice:speak-reset', onSpeakReset);
    };
  }, []);

  useEffect(() => {
    const onVoice = (event: Event) => {
      const text = (event as CustomEvent<{ text?: string }>).detail?.text?.trim();
      if (text) void send(text, { fromVoice: true });
    };
    window.addEventListener('alice:voice-text', onVoice);
    return () => window.removeEventListener('alice:voice-text', onVoice);
  }, [busy, unitId]);

  useEffect(() => {
    const active = materials.some(
      (material) =>
        material.ingest_status === 'running' ||
        material.ingest_status === 'queued' ||
        (material.status === 'pending' && Boolean(material.ingest_run_id)),
    );
    if (!active) return;
    const timer = setInterval(() => void loadMaterials(), 1000);
    return () => clearInterval(timer);
  }, [materials]);

  async function uploadFiles(files: File[]) {
    if (files.length === 0 || uploading) return;
    setUploading(true);
    setUploadError('');
    try {
      const form = new FormData();
      for (const file of files) form.append('files', file);
      const collection = collectionName.trim();
      const query = collection
        ? `?collection=${encodeURIComponent(collection)}&source_folder=${encodeURIComponent(collection)}`
        : '';
      const res = await fetch(`/api/materials${query}`, { method: 'POST', body: form });
      const data = (await res.json().catch(() => ({}))) as {
        materials?: Material[];
        errors?: { filename: string; error: string }[];
        message?: string;
      };
      const incoming = data.materials ?? [];
      if (incoming.length > 0) {
        setMaterials((current) => {
          const map = new Map(current.map((item) => [item.id, item]));
          for (const item of incoming) map.set(item.id, item);
          return [...map.values()].sort((a, b) =>
            String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')),
          );
        });
      }
      if (data.errors?.length) {
        setUploadError(data.errors.map((item) => `${item.filename}: ${item.error}`).join('；'));
      }
      if (!res.ok && incoming.length === 0) {
        throw new Error(data.message || `上传失败 (${res.status})`);
      }
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : String(error));
    } finally {
      setUploading(false);
    }
  }

  async function reingestMaterialAction(materialId: string) {
    setMaterialActionError('');
    setPendingMaterialId(materialId);
    try {
      const res = await fetch(`/api/materials/${materialId}/reingest`, { method: 'POST' });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(data.message || `重入库失败 (${res.status})`);
      await loadMaterials();
    } catch (error) {
      setMaterialActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setPendingMaterialId(null);
    }
  }

  async function removeMaterialAction(materialId: string) {
    if (!window.confirm('从知识库移除这个文档？之后可以通过后台恢复。')) return;
    setMaterialActionError('');
    setPendingMaterialId(materialId);
    try {
      const res = await fetch(`/api/materials/${materialId}`, { method: 'DELETE' });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(data.message || `删除失败 (${res.status})`);
      setMaterials((current) => current.filter((material) => material.id !== materialId));
    } catch (error) {
      setMaterialActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setPendingMaterialId(null);
    }
  }

  async function saveSettings(patch: Partial<AliceSettings>) {
    if (settingsSaving) return;
    setSettingsSaving(true);
    setSettingsError('');
    try {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = (await res.json().catch(() => ({}))) as {
        settings?: Partial<AliceSettings>;
        message?: string;
      };
      if (!res.ok) throw new Error(data.message || `保存失败 (${res.status})`);
      if (data.settings?.tone) setTone(data.settings.tone);
      if (typeof data.settings?.strict_material === 'boolean') {
        setStrictMaterial(data.settings.strict_material);
      }
      if (typeof data.settings?.proactive_enabled === 'boolean') {
        setProactiveEnabled(data.settings.proactive_enabled);
      }
    } catch (error) {
      setSettingsError(error instanceof Error ? error.message : String(error));
    } finally {
      setSettingsSaving(false);
    }
  }

  async function send(text: string, options: { fromVoice?: boolean } = {}) {
    if (busy || !unitId || !text.trim()) return;
    markUserActivity();
    const idempotencyKey = createIdempotencyKey();
    setBusy(true);
    setProgressLabel('思考中');
    const userId = `u-${Date.now()}`;
    const assistantId = `a-${Date.now()}`;
    setMessages((current) => [
      ...current,
      { id: userId, role: 'user', text, meta: '你' },
      { id: assistantId, role: 'assistant', text: '', meta: '爱丽丝 · 思考中…' },
    ]);
    window.dispatchEvent(new CustomEvent('alice:speak-reset'));
    revealRef.current.set(assistantId, { preface: '', full: '', shown: '', cursor: 0 });
    activeAssistantIdRef.current = assistantId;
    window.dispatchEvent(new CustomEvent('alice:presence', { detail: { state: 'thinking' } }));

    let preface = '';
    let answer = '';
    let currentPhase = '';
    let sentenceBuffer = '';
    let sentenceCount = 0;

    const updateAssistant = (nextText: string, meta: string) => {
      setMessages((current) =>
        current.map((message) =>
          message.id === assistantId ? { ...message, text: nextText, meta } : message,
        ),
      );
    };

    const assistantText = () => {
      const state = revealRef.current.get(assistantId);
      return [preface, state?.shown ?? ''].filter(Boolean).join('\n\n');
    };

    const flushSentences = (flushAll = false) => {
      for (;;) {
        const hardIndex = sentenceBuffer.search(/[。！？!?；;\n]/);
        if (hardIndex >= 0) {
          const sentence = sentenceBuffer.slice(0, hardIndex + 1).trim();
          sentenceBuffer = sentenceBuffer.slice(hardIndex + 1);
          if (sentence) {
            sentenceCount += 1;
            window.dispatchEvent(
              new CustomEvent('alice:speak-sentence', {
                detail: { text: sentence, assistantId, kind: 'answer' },
              }),
            );
          }
          continue;
        }
        if (sentenceBuffer.length >= 24) {
          const softIndex = Math.max(
            sentenceBuffer.lastIndexOf('，'),
            sentenceBuffer.lastIndexOf(','),
            sentenceBuffer.lastIndexOf('：'),
            sentenceBuffer.lastIndexOf(':'),
            sentenceBuffer.lastIndexOf('—'),
          );
          if (softIndex >= 12) {
            const sentence = sentenceBuffer.slice(0, softIndex + 1).trim();
            sentenceBuffer = sentenceBuffer.slice(softIndex + 1);
            if (sentence) {
              sentenceCount += 1;
              window.dispatchEvent(
                new CustomEvent('alice:speak-sentence', {
                  detail: { text: sentence, assistantId, kind: 'answer' },
                }),
              );
            }
            continue;
          }
        }
        break;
      }
      if (flushAll) {
        const rest = sentenceBuffer.trim();
        sentenceBuffer = '';
        if (rest) {
          sentenceCount += 1;
          window.dispatchEvent(
            new CustomEvent('alice:speak-sentence', {
              detail: { text: rest, assistantId, kind: 'answer' },
            }),
          );
        }
      }
    };

    const applyResult = (result: TurnResult, options: { resetReveal?: boolean } = {}) => {
      const state = revealRef.current.get(assistantId) ?? {
        preface: '',
        full: '',
        shown: '',
        cursor: 0,
      };
      preface = result.preface ?? '';
      state.preface = preface;
      state.full = result.answer ?? '';
      if (options.resetReveal) {
        state.shown = '';
        state.cursor = 0;
      }
      const showFullImmediately =
        result.phase === 'plan' ||
        result.phase === 'goal' ||
        result.agent?.action === 'quiz_topics' ||
        result.agent?.action === 'quiz_topics_cancelled';
      if (!result.speech?.trim() || showFullImmediately) {
        state.shown = state.full;
        state.cursor = state.full.length;
      }
      revealRef.current.set(assistantId, state);
      const displayText = [state.preface, state.shown].filter(Boolean).join('\n\n');
      const scoreText =
        result.agent?.raw_score !== null && result.agent?.raw_score !== undefined
          ? ` · 得分 ${result.agent.raw_score}/${result.agent.max_score ?? 5}`
          : result.agent?.score !== null && result.agent?.score !== undefined
            ? ` · 得分 ${Math.round(result.agent.score * 100)}%`
            : '';
      setMessages((current) =>
        current.map((message) =>
          message.id === assistantId
            ? {
                ...message,
                text: displayText,
                meta: `爱丽丝 · ${phaseLabel(result.phase)}${scoreText} · ${result.affect}`,
                citations: result.citations ?? [],
              }
            : message,
        ),
      );
      if (result.mode) setMode(normalizeMode(result.mode));
      setActiveQuestion(result.active_question ?? null);
      if (result.pending_quiz_topics !== undefined) {
        setPendingQuizTopics(result.pending_quiz_topics ?? null);
      }
      if (result.goal) setGoal(result.goal);
      if (result.pending_plan_change) {
        const pending = result.pending_plan_change;
        setPlanRequests((current) => [
          { id: pending.id, unit_id: unitId ?? '', status: 'pending', change: pending.change },
          ...current.filter((request) => request.id !== pending.id),
        ]);
      }
      setPlan(result.plan ?? []);
      setWeakPoints(collectWeakPoints(result.memory));
      setMemory(
        result.memory?.unit?.summary ||
          result.memory?.conversation?.summary ||
          result.memory?.profile?.summary ||
          '还没有记忆',
      );
      setTrace(result);
      setCitations(result.citations ?? []);
      if (result.turn_plan) {
        window.dispatchEvent(
          new CustomEvent('alice:turn-plan', { detail: { plan: result.turn_plan } }),
        );
      } else if (result.agent?.band === 'full') {
        window.dispatchEvent(
          new CustomEvent('alice:turn-plan', {
            detail: {
              plan: {
                affect: 'happy',
                expression: { happy: 0.65, relaxed: 0.2 },
                motion: { name: 'nod', intensity: 1, duration_ms: 900 },
              },
            },
          }),
        );
      } else if (['half', 'off_topic', 'skipped'].includes(result.agent?.band ?? '')) {
        window.dispatchEvent(
          new CustomEvent('alice:turn-plan', {
            detail: {
              plan: {
                affect: 'thinking',
                expression: { surprised: 0.55, sad: 0.12, relaxed: 0.1 },
                motion: { name: 'tilt_head', intensity: 1, duration_ms: 900 },
              },
            },
          }),
        );
      } else {
        window.dispatchEvent(
          new CustomEvent('alice:presence', { detail: { state: 'idle' } }),
        );
      }
      setProgressLabel('');
    };

    const fallbackFullTurn = async (key: string) => {
      const res = await fetch(`/api/units/${unitId}/turns`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify({ text }),
      });
      const result = (await res.json()) as TurnResult & { message?: string };
      if (!res.ok) throw new Error(result.message || `turn failed (${res.status})`);
      applyResult(result, { resetReveal: true });
      const spoken = result.speech?.trim();
      if (spoken) {
        window.dispatchEvent(
          new CustomEvent(options.fromVoice ? 'alice:speak-sentence' : 'alice:speak', {
            detail: { text: spoken, affect: result.affect, assistantId, kind: 'answer' },
          }),
        );
      }
    };

    try {
      const res = await fetch(`/api/units/${unitId}/turns/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
        body: JSON.stringify({ text }),
      });
      if (!res.ok || !res.body) throw new Error(`stream failed (${res.status})`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let doneResult: TurnResult | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          let event = 'message';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (!data) continue;
          const payload = JSON.parse(data) as Record<string, unknown>;
          if (event === 'start') {
            preface = typeof payload.preface === 'string' ? payload.preface : '';
            currentPhase = typeof payload.phase === 'string' ? payload.phase : '';
            const state = revealRef.current.get(assistantId);
            if (state) state.preface = preface;
            updateAssistant(
              preface,
              `爱丽丝 · ${phaseLabel(currentPhase)} · 正在输入…`,
            );
            if (preface.trim()) {
              sentenceCount += 1;
              window.dispatchEvent(
                new CustomEvent('alice:speak-sentence', {
                  detail: { text: preface, assistantId, kind: 'preface' },
                }),
              );
            }
          } else if (event === 'delta') {
            const delta = typeof payload.text === 'string' ? payload.text : '';
            answer += delta;
            sentenceBuffer += delta;
            flushSentences();
            updateAssistant(
              assistantText(),
              `爱丽丝 · ${phaseLabel(currentPhase)} · 正在输入…`,
            );
          } else if (event === 'progress') {
            const label =
              typeof payload.label === 'string' && payload.label.trim()
                ? payload.label.trim()
                : '处理中';
            setProgressLabel(label);
            updateAssistant(assistantText(), `爱丽丝 · ${label}…`);
          } else if (event === 'done') {
            doneResult = payload as unknown as TurnResult;
          } else if (event === 'error') {
            throw new Error(String(payload.message ?? 'stream error'));
          }
        }
      }

      if (!doneResult) throw new Error('stream ended without done');
      flushSentences(true);
      applyResult(doneResult);
      if (answer.trim().length === 0 && doneResult.speech?.trim()) {
        window.dispatchEvent(
          new CustomEvent('alice:speak', {
            detail: {
              text: doneResult.speech,
              affect: doneResult.affect,
              assistantId,
              kind: 'answer',
            },
          }),
        );
      }
    } catch (error: unknown) {
      window.dispatchEvent(new CustomEvent('alice:speak-reset'));
      answer = '';
      sentenceBuffer = '';
      sentenceCount = 0;
      setProgressLabel('重试中');
      updateAssistant('正在重新获取完整回答…', '爱丽丝 · 重试中');
      try {
        await fallbackFullTurn(idempotencyKey);
      } catch (fallbackError: unknown) {
        window.dispatchEvent(
          new CustomEvent('alice:presence', { detail: { state: 'idle' } }),
        );
        updateAssistant(
          `出错了：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
          'agent · error',
        );
      }
    } finally {
      setBusy(false);
      setProgressLabel('');
    }
  }

  async function switchMode(next: SessionMode) {
    if (busy || switchingMode || !unitId || next === mode) return;
    const previous = mode;
    setMode(next);
    setActiveQuestion(null);
    setPendingQuizTopics(null);
    setModeError('');
    setSwitchingMode(true);
    window.dispatchEvent(new CustomEvent('alice:speak-reset'));
    try {
      const res = await fetch(`/api/units/${unitId}/mode`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: next }),
      });
      const data = (await res.json().catch(() => ({}))) as { mode?: string; message?: string };
      if (!res.ok) throw new Error(data.message || `切换模式失败 (${res.status})`);
      setMode(normalizeMode(data.mode ?? next));
    } catch (error) {
      setMode(previous);
      setModeError(error instanceof Error ? error.message : String(error));
    } finally {
      setSwitchingMode(false);
    }
  }

  function startMode() {
    const prompt = SESSION_MODES.find((item) => item.id === mode)?.start;
    if (prompt) void send(prompt);
  }

  function startEditPlan(item: PlanItem) {
    setEditingPlanId(item.id);
    setAddingPlan(false);
    setPlanDraft({
      date: item.date,
      activity: item.activity,
      target_minutes: item.target_minutes,
      status: item.status,
    });
    setPlanError('');
  }

  function startAddPlan() {
    setAddingPlan(true);
    setEditingPlanId(null);
    setPlanDraft({
      date: todayLocal(),
      activity: '',
      target_minutes: 20,
      status: 'planned',
    });
    setPlanError('');
  }

  function startEditGoal() {
    setEditingGoal(true);
    setGoalDraftText(goal?.text ?? '');
    setGoalDraftMinutes(goal?.daily_minutes ?? 20);
    setGoalError('');
  }

  async function saveGoal() {
    const text = goalDraftText.trim();
    if (!text) {
      setGoalError('请填写学习目标');
      return;
    }
    const minutes = Number(goalDraftMinutes);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 120) {
      setGoalError('每天分钟数需在 5–120 之间');
      return;
    }
    if (!conversationId) return;
    setGoalSaving(true);
    setGoalError('');
    try {
      const res = await fetch('/api/goals/switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text,
          daily_minutes: minutes,
          conversation_id: conversationId,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        conversation_goal?: GoalSnapshot;
        message?: string;
      };
      if (!res.ok) throw new Error(data.message || `保存目标失败 (${res.status})`);
      if (data.conversation_goal) setGoal(data.conversation_goal);
      setPendingQuizTopics(null);
      const stateRes = await fetch(`/api/conversations/${conversationId}/state`);
      if (stateRes.ok) {
        const state = (await stateRes.json()) as ConversationState;
        setGoal(state.goal ?? data.conversation_goal ?? null);
        setPlan(state.plan ?? []);
        setPlanRequests(state.plan_requests ?? []);
      }
      setEditingGoal(false);
    } catch (error) {
      setGoalError(error instanceof Error ? error.message : String(error));
    } finally {
      setGoalSaving(false);
    }
  }

  async function savePlanEdit() {
    if (!editingPlanId) return;
    setPlanError('');
    try {
      const res = await fetch(`/api/plan-items/${editingPlanId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          date: planDraft.date,
          activity: planDraft.activity,
          target_minutes: planDraft.target_minutes,
          status: planDraft.status,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { plan?: PlanItem[]; message?: string };
      if (!res.ok) throw new Error(data.message || `保存失败 (${res.status})`);
      setPlan(data.plan ?? []);
      setEditingPlanId(null);
    } catch (error) {
      setPlanError(error instanceof Error ? error.message : String(error));
    }
  }

  async function saveNewPlan() {
    setPlanError('');
    try {
      const res = await fetch('/api/plan-items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          date: planDraft.date,
          activity: planDraft.activity,
          target_minutes: planDraft.target_minutes,
          unit_id: unitId ?? undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { plan?: PlanItem[]; message?: string };
      if (!res.ok) throw new Error(data.message || `添加失败 (${res.status})`);
      setPlan(data.plan ?? []);
      setAddingPlan(false);
    } catch (error) {
      setPlanError(error instanceof Error ? error.message : String(error));
    }
  }

  async function deletePlan(id: string) {
    if (!window.confirm('删除这条学习计划？')) return;
    setPlanError('');
    try {
      const res = await fetch(`/api/plan-items/${id}`, { method: 'DELETE' });
      const data = (await res.json().catch(() => ({}))) as { plan?: PlanItem[]; message?: string };
      if (!res.ok) throw new Error(data.message || `删除失败 (${res.status})`);
      setPlan(data.plan ?? []);
    } catch (error) {
      setPlanError(error instanceof Error ? error.message : String(error));
    }
  }

  async function resolvePlanRequest(id: string, apply: boolean) {
    setPlanError('');
    try {
      const res = await fetch(`/api/plan-change-requests/${id}/${apply ? 'confirm' : 'reject'}`, {
        method: 'POST',
      });
      const data = (await res.json().catch(() => ({}))) as { plan?: PlanItem[]; message?: string };
      if (!res.ok) throw new Error(data.message || `处理失败 (${res.status})`);
      setPlanRequests((current) => current.filter((request) => request.id !== id));
      if (apply && data.plan) setPlan(data.plan);
    } catch (error) {
      setPlanError(error instanceof Error ? error.message : String(error));
    }
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const text = input;
    setInput('');
    void send(text);
  }

  const latestAssistant = [...messages].reverse().find((message) => message.role === 'assistant');
  const minimizedPreview =
    latestAssistant?.text.trim() || (busy ? '爱丽丝正在思考…' : '点这里展开对话');
  const quickPrompts =
    mode === 'explain'
      ? ['什么是 RAG？', '考考我', '看看今天的计划', '我上次卡在哪？']
      : ['换一题', '看看今天的计划', '跳过'];

  const visibleMaterials = materials.filter((material) => material.role !== 'artifact');
  const materialGroups: { id: string; title: string; items: Material[] }[] = [];
  const groupIndex = new Map<string, number>();
  for (const material of visibleMaterials) {
    const key = material.collection_id || '__unfiled__';
    if (!groupIndex.has(key)) {
      groupIndex.set(key, materialGroups.length);
      materialGroups.push({
        id: key,
        title: material.collection_title || '未分章',
        items: [],
      });
    }
    materialGroups[groupIndex.get(key)!].items.push(material);
  }

  const usedTitles = new Set(
    citations.map((citation) => citation.material_title).filter(Boolean),
  );
  const usedMaterials: Material[] = [];
  const seenUsed = new Set<string>();
  for (const material of materials) {
    if (!usedTitles.has(material.title) || seenUsed.has(material.title)) continue;
    seenUsed.add(material.title);
    usedMaterials.push(material);
  }

  const normalizedQuery = libraryQuery.trim().toLowerCase();
  const filteredGroups = materialGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((material) => {
        if (!normalizedQuery) return true;
        return `${material.title} ${material.filename} ${material.collection_title ?? ''}`
          .toLowerCase()
          .includes(normalizedQuery);
      }),
    }))
    .filter((group) => group.items.length > 0);
  const allCollectionsOpen =
    filteredGroups.length > 0 && filteredGroups.every((group) => openCollections.has(group.id));

  function toggleCollection(id: string) {
    setOpenCollections((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllCollections() {
    setOpenCollections(allCollectionsOpen ? new Set() : new Set(filteredGroups.map((group) => group.id)));
  }

  const planDone = plan.filter((item) => item.status === 'done').length;
  const planMinutes = plan
    .filter((item) => item.status === 'done')
    .reduce((sum, item) => sum + (item.target_minutes ?? 0), 0);
  const lastUserQuestion =
    [...messages].reverse().find((message) => message.role === 'user')?.text?.trim() ?? '';
  const roundSummaryText = buildRoundSummary(trace, lastUserQuestion);
  const roundStatus = busy ? progressLabel || '进行中' : trace ? '已完成' : '等待开始';
  const roundCitations = trace?.citations?.length ?? citations.length;
  const toneLabel = TONE_OPTIONS.find((item) => item.id === tone)?.label ?? '正常';

  return (
    <>
      {dockMode === 'hidden' ? (
        <button
          type="button"
          className="agent-dock-toggle"
          onClick={() => setDockMode('normal')}
          aria-label="打开和爱丽丝的对话"
        >
          和爱丽丝对话
        </button>
      ) : (
        <section className={`agent-dock ${dockMode}`} aria-label="和爱丽丝的对话">
          <div className="agent-dock-inner">
            <div className="agent-dock-bar">
              <button
                type="button"
                className="agent-dock-title"
                onClick={() => setDockMode(dockMode === 'minimized' ? 'normal' : dockMode)}
              >
                和爱丽丝对话
                <span className="agent-dock-status">
                  {busy
                    ? '思考中…'
                    : `${modeLabel(mode)}${dockMode === 'minimized' ? ' · 已收起' : ''}`}
                </span>
              </button>
              <div className="agent-dock-actions">
                <button
                  type="button"
                  aria-label={dockMode === 'minimized' ? '展开对话' : '收起对话'}
                  title={dockMode === 'minimized' ? '展开对话' : '收起对话'}
                  onClick={() =>
                    setDockMode(dockMode === 'minimized' ? 'normal' : 'minimized')
                  }
                >
                  {dockMode === 'minimized' ? '▢' : '—'}
                </button>
                <button
                  type="button"
                  aria-label={dockMode === 'maximized' ? '还原对话' : '放大对话'}
                  title={dockMode === 'maximized' ? '还原对话' : '放大对话'}
                  onClick={() => setDockMode(dockMode === 'maximized' ? 'normal' : 'maximized')}
                >
                  {dockMode === 'maximized' ? '⤡' : '⤢'}
                </button>
                <button
                  type="button"
                  aria-label="隐藏对话"
                  title="隐藏对话"
                  onClick={() => setDockMode('hidden')}
                >
                  ×
                </button>
              </div>
            </div>

            {dockMode === 'minimized' ? (
              <button
                type="button"
                className="agent-dock-preview"
                title={latestAssistant?.text}
                onClick={() => setDockMode('normal')}
              >
                {minimizedPreview}
              </button>
            ) : (
              <>
                <div className="agent-transcript" ref={transcriptRef}>
                  {messages.map((message) => (
                    <div key={message.id} className={`agent-bubble ${message.role}`}>
                      {message.meta && <span className="agent-meta">{message.meta}</span>}
                      {message.text}
                      {message.proactive && !message.dismissed && (
                        <div className="agent-plan-actions">
                          <button type="button" onClick={() => dismissProactive(message.id)}>
                            知道了
                          </button>
                        </div>
                      )}
                      {message.role === 'assistant' &&
                        message.citations &&
                        message.citations.length > 0 && (
                          <details className="agent-bubble-sources">
                            <summary>来源 {message.citations.length}</summary>
                            <ul>
                              {message.citations.map((citation, index) => (
                                <li key={`${citation.material_title ?? citation.title}-${index}`}>
                                  {citationLabel(citation)}
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                    </div>
                  ))}
                </div>

                <div className="agent-quick">
                  {quickPrompts.map((prompt) => (
                    <button key={prompt} type="button" disabled={busy} onClick={() => void send(prompt)}>
                      {prompt}
                    </button>
                  ))}
                </div>

                <form className="agent-composer" onSubmit={submit}>
                  <input
                    value={input}
                    onChange={(event) => setInput(event.target.value)}
                    placeholder="跟爱丽丝说一句话…"
                    disabled={busy}
                  />
                  <button type="submit" disabled={busy || !unitId}>
                    {busy ? '处理中…' : '发送'}
                  </button>
                </form>
              </>
            )}
          </div>
        </section>
      )}

      <aside className="agent-sidebar">
        <header className="agent-sidebar-head">
          <p className="eyebrow">Agent runtime</p>
          <h2>爱丽丝的侧边栏</h2>
          <p className="agent-info">
            {info} ·{' '}
            <a className="agent-link" href="/library">
              知识库管理
            </a>
          </p>
        </header>

        <section className="agent-card agent-round-card">
          <div className="agent-round-head">
            <h3>本轮摘要</h3>
            <span className={`agent-round-status ${busy ? 'busy' : ''}`}>{roundStatus}</span>
          </div>
          <p className="agent-round-summary">{roundSummaryText}</p>
          <p className="agent-muted">
            {roundCitations > 0 ? `引用材料 ${roundCitations} 条` : '本轮还没有引用'}
          </p>
        </section>

        <section className="agent-card">
          <h3>学习模式</h3>
          <div className="agent-mode-grid">
            {SESSION_MODES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={mode === item.id ? 'active' : ''}
                disabled={busy || switchingMode}
                onClick={() => void switchMode(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          {activeQuestion ? (
            <div className="agent-active-question">
              <p className="agent-muted">答题中：{activeQuestion.question}</p>
              <button type="button" onClick={() => void send('跳过')} disabled={busy}>
                跳过当前题
              </button>
            </div>
          ) : pendingQuizTopics?.topics?.length ? (
            <div className="agent-active-question">
              <p className="agent-muted">
                待确认考点：{pendingQuizTopics.topics.map((topic) => topic.title).join('、')}
              </p>
              <div className="agent-plan-actions">
                <button type="button" onClick={() => void send('确认出题')} disabled={busy}>
                  确认出题
                </button>
                <button type="button" onClick={() => void send('换一批')} disabled={busy}>
                  换一批
                </button>
                <button type="button" onClick={() => void send('取消')} disabled={busy}>
                  取消
                </button>
              </div>
            </div>
          ) : mode === 'explain' ? (
            <p className="agent-muted">直接提问即可；也可以切到测验、模拟面试或复习。</p>
          ) : mode === 'quiz' ? (
            <>
              <button
                type="button"
                className="agent-mode-start"
                disabled={busy || switchingMode || !unitId}
                onClick={() => void send('开始快速陪练')}
              >
                快速陪练（3 题）
              </button>
              <button
                type="button"
                className="agent-mode-start"
                disabled={busy || switchingMode || !unitId}
                onClick={startMode}
              >
                深度测验（5 题）
              </button>
              <p className="agent-muted">
                快速陪练 3 题混合题型，材料优先、可通识；深度测验保留 5 题 5 题型。
              </p>
            </>
          ) : (
            <>
              <button
                type="button"
                className="agent-mode-start"
                disabled={busy || switchingMode || !unitId}
                onClick={startMode}
              >
                {SESSION_MODES.find((item) => item.id === mode)?.start ?? '开始'}
              </button>
              <p className="agent-muted">爱丽丝会先出题；答题外的问题请先切回教学。</p>
            </>
          )}
          {modeError && <p className="agent-error">{modeError}</p>}
        </section>

        <details className="agent-card agent-collapsible">
          <summary>
            <span>爱丽丝设置</span>
            <span className="agent-muted">{toneLabel}</span>
          </summary>
          <div className="agent-tone-grid">
            {TONE_OPTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={tone === item.id ? 'active' : ''}
                disabled={settingsSaving}
                onClick={() => void saveSettings({ tone: item.id })}
              >
                {item.label}
              </button>
            ))}
          </div>
          <label className="agent-setting-toggle">
            <input
              type="checkbox"
              checked={strictMaterial}
              disabled={settingsSaving}
              onChange={(event) => void saveSettings({ strict_material: event.target.checked })}
            />
            <span>严格材料模式</span>
          </label>
          <label className="agent-setting-toggle">
            <input
              type="checkbox"
              checked={proactiveEnabled}
              disabled={settingsSaving}
              onChange={(event) =>
                void saveSettings({ proactive_enabled: event.target.checked })
              }
            />
            <span>空闲主动提醒</span>
          </label>
          <p className="agent-muted">
            严格模式下只按你的材料回答；平时材料没覆盖会用通用知识兜底并标注。空闲一段时间后，爱丽丝会根据今日计划或薄弱点提醒一次。
          </p>
          {settingsError && <p className="agent-error">{settingsError}</p>}
        </details>

        <details className="agent-card agent-dropzone-card agent-collapsible">
        <summary>
          <span>知识库</span>
          <span className="agent-muted">{visibleMaterials.length} 个文档</span>
        </summary>
        <div className="agent-kb-head">
          <span className="agent-muted">上传 / 管理</span>
          <button
            type="button"
            className="agent-kb-toggle"
            onClick={() => setLibraryOpen((current) => !current)}
          >
            {libraryOpen ? '收起' : `查看全部 ${visibleMaterials.length}`}
          </button>
        </div>
        <input
          className="agent-collection-input"
          value={collectionName}
          onChange={(event) => setCollectionName(event.target.value)}
          placeholder="章 / 文件夹名称（可选，留空按文件分章）"
        />
        <div
          className={`agent-dropzone ${dragging ? 'dragging' : ''} ${uploading ? 'uploading' : ''}`}
          role="button"
          tabIndex={0}
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') fileInputRef.current?.click();
          }}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            void uploadFiles(Array.from(event.dataTransfer.files));
          }}
        >
          <strong>{uploading ? '上传中…' : '把材料拖到这里'}</strong>
          <span>md / html / pptx / pdf 可入库（PDF 需文本层）</span>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".md,.txt,.html,.htm,.pptx,.pdf"
            hidden
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              void uploadFiles(files);
            }}
          />
        </div>
        {uploadError && <p className="agent-error">{uploadError}</p>}

        <div className="agent-used">
          <p className="agent-collection-title">
            本次使用
            <span className="agent-muted">{usedMaterials.length} 个文档</span>
          </p>
          {usedMaterials.length > 0 ? (
            <MaterialList items={usedMaterials} />
          ) : (
            <p className="agent-muted">本轮还没有用到材料</p>
          )}
        </div>

        {libraryOpen && (
          <div className="agent-library">
            <div className="agent-kb-toolbar">
              <input
                className="agent-kb-search"
                value={libraryQuery}
                onChange={(event) => setLibraryQuery(event.target.value)}
                placeholder="筛选文档…"
              />
              <button type="button" onClick={toggleAllCollections}>
                {allCollectionsOpen ? '全部收起' : '全部展开'}
              </button>
              <button type="button" onClick={() => setManageMode((current) => !current)}>
                {manageMode ? '完成' : '管理'}
              </button>
            </div>
            {materialActionError && <p className="agent-error">{materialActionError}</p>}
            {filteredGroups.length === 0 ? (
              <p className="agent-muted">没有匹配的文档</p>
            ) : (
              <div className="agent-collection-list">
                {filteredGroups.map((group) => {
                  const expanded = Boolean(normalizedQuery) || openCollections.has(group.id);
                  return (
                    <div key={group.id} className="agent-collection">
                      <button
                        type="button"
                        className="agent-collection-toggle"
                        onClick={() => toggleCollection(group.id)}
                        aria-expanded={expanded}
                      >
                        <span className="agent-collection-name">{group.title}</span>
                        <span className="agent-muted">{group.items.length} 个文档</span>
                        <span className="agent-collection-action">
                          {expanded ? '收起' : '展开'}
                        </span>
                      </button>
                      {expanded && (
                        <MaterialList
                          items={group.items}
                          manage={manageMode}
                          pendingId={pendingMaterialId}
                          onReingest={(id) => void reingestMaterialAction(id)}
                          onRemove={(id) => void removeMaterialAction(id)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </details>

      <section className="agent-card">
        <div className="agent-card-head">
          <h3>学习计划</h3>
          {plan.length > 0 && (
            <span className="agent-muted agent-plan-progress">
              {planDone}/{plan.length} 已完成 · {planMinutes} 分钟
            </span>
          )}
          <button
            type="button"
            className="agent-link"
            onClick={startAddPlan}
            disabled={addingPlan || busy}
          >
            + 添加
          </button>
        </div>

        <p className="agent-muted">
          目标：{goal?.text || '未设目标'} · 每天 {goal?.daily_minutes ?? 20} 分钟{' '}
          <button
            type="button"
            className="agent-link"
            onClick={startEditGoal}
            disabled={busy || goalSaving}
          >
            {goal?.text ? '换目标' : '设置目标'}
          </button>
        </p>

        {editingGoal && (
          <div className="agent-plan-edit">
            <input
              value={goalDraftText}
              placeholder="例如：两周搞懂 RAG 与 Agent 基础"
              onChange={(event) => setGoalDraftText(event.target.value)}
            />
            <div className="agent-plan-edit-row">
              <input
                type="number"
                min={5}
                max={120}
                value={goalDraftMinutes}
                onChange={(event) => setGoalDraftMinutes(Number(event.target.value))}
              />
              <button type="button" onClick={() => void saveGoal()} disabled={goalSaving}>
                {goalSaving ? '保存中…' : '保存目标'}
              </button>
              <button type="button" onClick={() => setEditingGoal(false)} disabled={goalSaving}>
                取消
              </button>
            </div>
            {goalError && <p className="agent-error">{goalError}</p>}
          </div>
        )}

        <button
          type="button"
          className="agent-mode-start"
          onClick={() => void send('帮我制定学习计划')}
          disabled={busy || !unitId}
        >
          按目标生成计划
        </button>

        {planRequests.length > 0 && (
          <div className="agent-plan-requests">
            {planRequests.map((request) => (
              <div key={request.id} className="agent-plan-request">
                <p>爱丽丝建议：{describePlanChange(request.change)}</p>
                <div className="agent-plan-actions">
                  <button type="button" onClick={() => void resolvePlanRequest(request.id, true)}>
                    应用
                  </button>
                  <button type="button" onClick={() => void resolvePlanRequest(request.id, false)}>
                    忽略
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {plan.length === 0 ? (
          <p className="agent-muted">今天没有计划</p>
        ) : (
          <ul className="agent-plan-list">
            {plan.slice(0, 8).map((item) => (
              <li key={item.id}>
                {editingPlanId === item.id ? (
                  <div className="agent-plan-edit">
                    <input
                      type="date"
                      value={planDraft.date}
                      onChange={(event) => setPlanDraft({ ...planDraft, date: event.target.value })}
                    />
                    <input
                      value={planDraft.activity}
                      placeholder="学什么"
                      onChange={(event) =>
                        setPlanDraft({ ...planDraft, activity: event.target.value })
                      }
                    />
                    <div className="agent-plan-edit-row">
                      <input
                        type="number"
                        min={5}
                        max={120}
                        value={planDraft.target_minutes}
                        onChange={(event) =>
                          setPlanDraft({
                            ...planDraft,
                            target_minutes: Number(event.target.value),
                          })
                        }
                      />
                      <select
                        value={planDraft.status}
                        onChange={(event) =>
                          setPlanDraft({ ...planDraft, status: event.target.value })
                        }
                      >
                        <option value="planned">planned</option>
                        <option value="done">done</option>
                        <option value="skipped">skipped</option>
                      </select>
                      <button type="button" onClick={() => void savePlanEdit()}>
                        保存
                      </button>
                      <button type="button" onClick={() => setEditingPlanId(null)}>
                        取消
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="agent-plan-item">
                    <span>
                      {item.date} · {item.activity}（{item.target_minutes} 分钟，{item.status}）
                    </span>
                    <div className="agent-plan-actions">
                      <button type="button" onClick={() => startEditPlan(item)}>
                        编辑
                      </button>
                      <button type="button" onClick={() => void deletePlan(item.id)}>
                        删除
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        {addingPlan && (
          <div className="agent-plan-edit">
            <input
              type="date"
              value={planDraft.date}
              onChange={(event) => setPlanDraft({ ...planDraft, date: event.target.value })}
            />
            <input
              value={planDraft.activity}
              placeholder="学什么"
              onChange={(event) => setPlanDraft({ ...planDraft, activity: event.target.value })}
            />
            <div className="agent-plan-edit-row">
              <input
                type="number"
                min={5}
                max={120}
                value={planDraft.target_minutes}
                onChange={(event) =>
                  setPlanDraft({ ...planDraft, target_minutes: Number(event.target.value) })
                }
              />
              <button type="button" onClick={() => void saveNewPlan()}>
                添加
              </button>
              <button type="button" onClick={() => setAddingPlan(false)}>
                取消
              </button>
            </div>
          </div>
        )}

        {planError && <p className="agent-error">{planError}</p>}
      </section>

      <details className="agent-card agent-collapsible">
        <summary>详情 / 调试</summary>
        <div className="agent-detail-body">
      <section className="agent-detail-section">
        <h3>记忆</h3>
        <p>{memory}</p>
      </section>

      <section className="agent-detail-section">
        <h3>Agent Trace</h3>
        {!trace ? (
          <p className="agent-muted">还没有回合</p>
        ) : (
          <>
            <p className="agent-trace-head">
              <strong>{phaseLabel(trace.phase)}</strong> · {modeLabel(normalizeMode(trace.mode))} ·{' '}
              {trace.affect} · {trace.budget.elapsed_ms}ms · {trace.budget.steps}/
              {trace.budget.max_steps} 步
            </p>
            <p className="agent-muted">
              LLM: {trace.llm?.model ?? trace.llm?.mode ?? 'mock'}
              {trace.llm?.usage?.total_tokens ? ` · ${trace.llm.usage.total_tokens} tokens` : ''}
              {trace.llm?.latency_ms ? ` · ${trace.llm.latency_ms}ms` : ''}
              {trace.llm?.mode === 'mock' && trace.llm?.reason ? ' · fallback' : ''}
            </p>
            {trace.agent && (
              <p className="agent-muted">
                Agent: {trace.agent.action}
                {trace.agent.raw_score !== null && trace.agent.raw_score !== undefined
                  ? ` · ${trace.agent.raw_score}/${trace.agent.max_score ?? 5}`
                  : trace.agent.score !== null
                    ? ` · ${Math.round((trace.agent.score ?? 0) * 100)}%`
                    : ''}
                {trace.agent.band ? ` · ${trace.agent.band}` : ''}
              </p>
            )}
            {trace.harness && (
              <p className="agent-muted">
                Harness: {trace.harness.engine} · {trace.harness.stop_reason} ·{' '}
                {trace.harness.rounds} 轮 · {trace.harness.tool_calls} 工具
                {trace.harness.finalization_calls
                  ? ` · 收尾 ${trace.harness.finalization_calls}`
                  : ''}
              </p>
            )}
            {trace.trace.steps.length === 0 ? (
              <p className="agent-muted">快路径：没有调用工具</p>
            ) : (
              trace.trace.steps.map((step) => (
                <div key={`${step.step}-${step.tool}`} className="agent-trace-step">
                  <span className={`agent-tag ${step.status === 'ok' ? '' : 'error'}`}>{step.tool}</span>
                  <span className="agent-muted">
                    {step.latency_ms}ms · step {step.step}
                  </span>
                  <div className="agent-muted">{JSON.stringify(step.args)}</div>
                </div>
              ))
            )}
          </>
        )}
      </section>

      <section className="agent-detail-section">
        <h3>检索</h3>
        {!trace?.retrieval ? (
          <p className="agent-muted">本轮没有触发知识检索</p>
        ) : (
          <>
            <p className="agent-trace-head">
              <strong>{COVERAGE_LABELS[trace.retrieval.coverage] ?? trace.retrieval.coverage}</strong>
              {' · '}返回 {trace.retrieval.meta?.returned_hits ?? 0} 条
              {trace.retrieval.meta?.requested_top_k
                ? ` / 请求 ${trace.retrieval.meta.requested_top_k}`
                : ''}
            </p>
            <p className="agent-muted">
              候选 dense {trace.retrieval.meta?.candidates?.dense ?? 0}
              {' · '}关键词 {trace.retrieval.meta?.candidates?.lexical ?? 0}
              {' · '}融合 {trace.retrieval.meta?.candidates?.fused ?? 0}
              {' · '}去重 {trace.retrieval.meta?.candidates?.deduped ?? 0}
            </p>
            <p className="agent-muted">
              top {formatScore(trace.retrieval.meta?.top_dense_score)}
              {' · '}term {formatScore(trace.retrieval.meta?.term_coverage)}
              {' · '}
              {trace.retrieval.calibrated ? '已校准' : '未校准'}
              {trace.retrieval.meta?.elapsed_ms ? ` · ${trace.retrieval.meta.elapsed_ms}ms` : ''}
            </p>
            <p className="agent-muted">
              重排{' '}
              {trace.retrieval.meta?.rerank?.enabled
                ? trace.retrieval.meta.rerank.degraded
                  ? '降级'
                  : '开启'
                : '关闭'}
              {trace.retrieval.meta?.rerank?.model
                ? ` · ${trace.retrieval.meta.rerank.model}`
                : ''}
              {trace.retrieval.meta?.rerank?.candidates_in != null
                ? ` · ${trace.retrieval.meta.rerank.candidates_in}→${
                    trace.retrieval.meta.rerank.candidates_out ?? 0
                  }`
                : ''}
              {trace.retrieval.meta?.rerank?.latency_ms != null
                ? ` · ${trace.retrieval.meta.rerank.latency_ms}ms`
                : ''}
            </p>
            {trace.retrieval.warnings?.length ? (
              <p className="agent-muted">warning: {trace.retrieval.warnings.join(' · ')}</p>
            ) : null}
          </>
        )}
      </section>

      <section className="agent-detail-section">
        <h3>最近引用 / 来源</h3>
        {citations.length === 0 ? (
          <p className="agent-muted">本轮没有可引用来源</p>
        ) : (
          <ul>
            {citations.map((citation, index) => (
              <li key={`${citation.material_title ?? citation.title}-${index}`}>
                {citation.kind === 'web'
                  ? `联网 · ${citation.title} · ${citation.url}`
                  : citationLabel(citation)}
              </li>
            ))}
          </ul>
        )}
      </section>
        </div>
      </details>
      </aside>
    </>
  );
}
