import { useEffect, useRef, useState } from 'react';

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
  text_chars?: number | null;
  created_at?: string;
  duplicate?: boolean;
};

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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

type TurnResult = {
  turn_id: string;
  phase: string;
  mode?: string;
  preface: string;
  answer: string;
  speech: string;
  affect: string;
  citations: Citation[];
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
  pending_plan_change?: { id: string; change: PlanChange } | null;
  memory: {
    unit?: { summary?: string };
    conversation?: { summary?: string };
    profile?: { summary?: string };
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
  units: {
    id: string;
    node_id: string;
    target_minutes: number;
    teaching_mode?: string;
    active_question?: { question: string; index?: number; mode?: string } | null;
  }[];
  messages: StateMessage[];
  memory: { scope: string; scope_id: string; summary: string }[];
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
  text: '我在。这是 walking skeleton：回合、工具、trace、记忆、计划是真的；讲解会走 MiMo（或 mock），材料暂时是 fixtures。',
  meta: '爱丽丝 · idle',
};

const PHASE_LABELS: Record<string, string> = {
  explain: '教学/答疑',
  check: '检查理解',
  quiz: '测验',
  interview: '模拟面试',
  review: '复习',
  plan: '计划',
  chat: '闲聊',
  command: '命令',
};

const SESSION_MODES: { id: SessionMode; label: string; start: string }[] = [
  { id: 'explain', label: '教学', start: '开始教学' },
  { id: 'quiz', label: '测验', start: '开始测验' },
  { id: 'interview', label: '模拟面试', start: '开始模拟面试' },
  { id: 'review', label: '复习', start: '开始复习' },
];

function phaseLabel(phase: string | undefined) {
  return phase ? PHASE_LABELS[phase] ?? phase : 'idle';
}

function normalizeMode(mode: string | undefined): SessionMode {
  return mode === 'quiz' || mode === 'interview' || mode === 'review' ? mode : 'explain';
}

function modeLabel(mode: SessionMode) {
  return SESSION_MODES.find((item) => item.id === mode)?.label ?? '教学';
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

export default function AgentSidebar() {
  const booted = useRef(false);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [unitId, setUnitId] = useState<string | null>(null);
  const [info, setInfo] = useState('正在创建会话…');
  const [messages, setMessages] = useState<ChatMessage[]>([INITIAL_MESSAGE]);
  const [plan, setPlan] = useState<PlanItem[]>([]);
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
  const [activeQuestion, setActiveQuestion] = useState<{
    question: string;
    index?: number;
    mode?: string;
  } | null>(null);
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
  const fileInputRef = useRef<HTMLInputElement>(null);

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
      setMessages(restoredMessages);
      setCitations(lastAssistant?.citations ?? []);
      setPlan(state.plan ?? []);
      setPlanRequests(state.plan_requests ?? []);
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
        plan?: PlanItem[];
        memory?: string | null;
      };
      setUnitId(unit.id);
      setInfo(`${conv.title} · 当前节点 ${unit.node_id} · 目标 ${unit.target_minutes} 分钟`);
      setMode(normalizeMode(unit.teaching_mode));
      setActiveQuestion(null);
      setPlan(unit.plan ?? []);
      setPlanRequests([]);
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

  useEffect(() => {
    fetch('/api/materials')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`materials ${res.status}`))))
      .then((data: { materials?: Material[] }) => setMaterials(data.materials ?? []))
      .catch(() => {
        setUploadError('知识库列表加载失败');
      });
  }, []);

  async function uploadFiles(files: File[]) {
    if (files.length === 0 || uploading) return;
    setUploading(true);
    setUploadError('');
    try {
      const form = new FormData();
      for (const file of files) form.append('files', file);
      const res = await fetch('/api/materials', { method: 'POST', body: form });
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

  async function send(text: string) {
    if (busy || !unitId || !text.trim()) return;
    setBusy(true);
    const userId = `u-${Date.now()}`;
    const assistantId = `a-${Date.now()}`;
    setMessages((current) => [
      ...current,
      { id: userId, role: 'user', text, meta: '你' },
      { id: assistantId, role: 'assistant', text: '', meta: '爱丽丝 · 思考中…' },
    ]);
    window.dispatchEvent(new CustomEvent('alice:speak-reset'));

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

    const assistantText = () => (preface ? `${preface}\n\n${answer}` : answer);

    const flushSentences = (flushAll = false) => {
      for (;;) {
        const hardIndex = sentenceBuffer.search(/[。！？!?；;\n]/);
        if (hardIndex >= 0) {
          const sentence = sentenceBuffer.slice(0, hardIndex + 1).trim();
          sentenceBuffer = sentenceBuffer.slice(hardIndex + 1);
          if (sentence) {
            sentenceCount += 1;
            window.dispatchEvent(new CustomEvent('alice:speak-sentence', { detail: { text: sentence } }));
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
              window.dispatchEvent(new CustomEvent('alice:speak-sentence', { detail: { text: sentence } }));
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
          window.dispatchEvent(new CustomEvent('alice:speak-sentence', { detail: { text: rest } }));
        }
      }
    };

    const applyResult = (result: TurnResult) => {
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
                text: `${result.preface ? `${result.preface}\n\n` : ''}${result.answer}`,
                meta: `爱丽丝 · ${phaseLabel(result.phase)}${scoreText} · ${result.affect}`,
                citations: result.citations ?? [],
              }
            : message,
        ),
      );
      if (result.mode) setMode(normalizeMode(result.mode));
      setActiveQuestion(result.active_question ?? null);
      if (result.pending_plan_change) {
        const pending = result.pending_plan_change;
        setPlanRequests((current) => [
          { id: pending.id, unit_id: unitId ?? '', status: 'pending', change: pending.change },
          ...current.filter((request) => request.id !== pending.id),
        ]);
      }
      setPlan(result.plan ?? []);
      setMemory(
        result.memory?.unit?.summary ||
          result.memory?.conversation?.summary ||
          result.memory?.profile?.summary ||
          '还没有记忆',
      );
      setTrace(result);
      setCitations(result.citations ?? []);
    };

    const fallbackFullTurn = async () => {
      const res = await fetch(`/api/units/${unitId}/turns`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const result = (await res.json()) as TurnResult & { message?: string };
      if (!res.ok) throw new Error(result.message || `turn failed (${res.status})`);
      applyResult(result);
      const spoken = result.speech?.trim();
      if (spoken) {
        window.dispatchEvent(
          new CustomEvent('alice:speak', { detail: { text: spoken, affect: result.affect } }),
        );
      }
    };

    try {
      const res = await fetch(`/api/units/${unitId}/turns/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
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
            updateAssistant(
              preface,
              `爱丽丝 · ${phaseLabel(currentPhase)} · 正在输入…`,
            );
            if (preface.trim()) {
              sentenceCount += 1;
              window.dispatchEvent(
                new CustomEvent('alice:speak-sentence', { detail: { text: preface } }),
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
      if (sentenceCount === 0 && doneResult.speech?.trim()) {
        window.dispatchEvent(
          new CustomEvent('alice:speak', {
            detail: { text: doneResult.speech, affect: doneResult.affect },
          }),
        );
      }
    } catch (error: unknown) {
      if (!answer) {
        try {
          await fallbackFullTurn();
        } catch (fallbackError: unknown) {
          updateAssistant(
            `出错了：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
            'agent · error',
          );
        }
      } else {
        updateAssistant(
          `${assistantText()}\n\n[流式中断：${error instanceof Error ? error.message : String(error)}]`,
          'agent · error',
        );
      }
    } finally {
      setBusy(false);
    }
  }

  async function switchMode(next: SessionMode) {
    if (busy || switchingMode || !unitId || next === mode) return;
    const previous = mode;
    setMode(next);
    setActiveQuestion(null);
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
          <p className="agent-info">{info}</p>
        </header>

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
          ) : mode === 'explain' ? (
            <p className="agent-muted">直接提问即可；也可以切到测验、模拟面试或复习。</p>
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

        <section className="agent-card agent-dropzone-card">
        <h3>知识库</h3>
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
          <span>PDF / md / txt / HTML · 支持多选</span>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".pdf,.md,.txt,.html,.htm"
            hidden
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              void uploadFiles(files);
            }}
          />
        </div>
        {uploadError && <p className="agent-error">{uploadError}</p>}
        {materials.length > 0 && (
          <ul className="agent-material-list">
            {materials.slice(0, 8).map((material) => (
              <li key={material.id}>
                <span className="agent-material-name" title={material.filename}>
                  {material.filename}
                </span>
                <span className={`agent-status ${material.status}`}>
                  {material.status === 'ready' ? '已接收' : material.status === 'pending' ? '待解析' : '失败'}
                </span>
                <span className="agent-muted">{formatSize(material.size_bytes)}</span>
              </li>
            ))}
          </ul>
        )}
        {materials.length > 8 && <p className="agent-muted">还有 {materials.length - 8} 个文件…</p>}
      </section>

      <section className="agent-card">
        <div className="agent-card-head">
          <h3>学习计划</h3>
          <button
            type="button"
            className="agent-link"
            onClick={startAddPlan}
            disabled={addingPlan || busy}
          >
            + 添加
          </button>
        </div>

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

      <section className="agent-card">
        <h3>记忆</h3>
        <p>{memory}</p>
      </section>

      <section className="agent-card">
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

      <section className="agent-card">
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
      </aside>
    </>
  );
}
