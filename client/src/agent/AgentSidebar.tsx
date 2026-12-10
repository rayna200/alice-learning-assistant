import { useEffect, useRef, useState } from 'react';

type PlanItem = {
  id: string;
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
  preface: string;
  answer: string;
  speech: string;
  affect: string;
  citations: Citation[];
  budget: { max_steps: number; steps: number; elapsed_ms: number };
  trace: { steps: TraceStep[] };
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
  role: 'user' | 'assistant';
  text: string;
  meta?: string;
};

const INITIAL_MESSAGE: ChatMessage = {
  role: 'assistant',
  text: '我在。这是 walking skeleton：回合、工具、trace、记忆、计划是真的；md / html / pptx 会走真实 BGE-M3 入库，检索已接 SQLite，引用来自真实 chunk。',
  meta: '爱丽丝 · idle',
};

const PHASE_LABELS: Record<string, string> = {
  explain: '教学/答疑',
  check: '检查理解',
  quiz: '测验',
  review: '复习',
  plan: '计划',
  chat: '闲聊',
  command: '命令',
};

function phaseLabel(phase: string | undefined) {
  return phase ? PHASE_LABELS[phase] ?? phase : 'idle';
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
  const [collectionName, setCollectionName] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    (async () => {
      const convRes = await fetch('/api/conversations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'AI/Agent 学习', topic: 'RAG 与 Agent 循环' }),
      });
      if (!convRes.ok) throw new Error(`创建会话失败 (${convRes.status})`);
      const conv = await convRes.json();
      setConversationId(conv.id);

      const unitRes = await fetch(`/api/conversations/${conv.id}/units`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ node_id: 'context-and-rag' }),
      });
      if (!unitRes.ok) throw new Error(`创建学习单元失败 (${unitRes.status})`);
      const unit = await unitRes.json();
      setUnitId(unit.id);
      setInfo(`${conv.title} · 当前节点 ${unit.node_id} · 目标 ${unit.target_minutes} 分钟`);
      setPlan(unit.plan ?? []);
      setMemory(unit.memory || '还没有记忆');
    })().catch((error: unknown) => {
      setInfo(error instanceof Error ? error.message : String(error));
    });
  }, []);

  useEffect(() => {
    const node = transcriptRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages]);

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

  async function send(text: string) {
    if (busy || !unitId || !text.trim()) return;
    setBusy(true);
    setMessages((current) => [...current, { role: 'user', text, meta: '你' }]);
    try {
      const res = await fetch(`/api/units/${unitId}/turns`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const result = (await res.json()) as TurnResult & { message?: string };
      if (!res.ok) throw new Error(result.message || `turn failed (${res.status})`);
      setMessages((current) => [
        ...current,
        {
          role: 'assistant',
          text: `${result.preface}\n\n${result.answer}`,
          meta: `爱丽丝 · ${phaseLabel(result.phase)} · ${result.affect}`,
        },
      ]);
      setPlan(result.plan ?? []);
      setMemory(
        result.memory?.unit?.summary ||
          result.memory?.conversation?.summary ||
          result.memory?.profile?.summary ||
          '还没有记忆',
      );
      setTrace(result);
      setCitations(result.citations ?? []);
    } catch (error: unknown) {
      setMessages((current) => [
        ...current,
        { role: 'assistant', text: `出错了：${error instanceof Error ? error.message : String(error)}`, meta: 'agent · error' },
      ]);
    } finally {
      setBusy(false);
    }
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const text = input;
    setInput('');
    void send(text);
  }

  const materialGroups: { id: string; title: string; items: Material[] }[] = [];
  const groupIndex = new Map<string, number>();
  for (const material of materials) {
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

  return (
    <aside className="agent-sidebar">
      <header className="agent-sidebar-head">
        <p className="eyebrow">Agent runtime</p>
        <h2>爱丽丝的侧边栏</h2>
        <p className="agent-info">{info}</p>
      </header>

      <section className="agent-card agent-dropzone-card">
        <h3>知识库</h3>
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
          <span>md / html / pptx 可入库 · PDF 待接</span>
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
        {materialGroups.length > 0 && (
          <div className="agent-collection-list">
            {materialGroups.map((group) => (
              <div key={group.id} className="agent-collection">
                <p className="agent-collection-title">
                  {group.title}
                  <span className="agent-muted">{group.items.length} 个文档</span>
                </p>
                <ul className="agent-material-list">
                  {group.items.map((material) => (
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
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="agent-transcript" ref={transcriptRef}>
        {messages.map((message, index) => (
          <div key={`${message.role}-${index}`} className={`agent-bubble ${message.role}`}>
            {message.meta && <span className="agent-meta">{message.meta}</span>}
            {message.text}
          </div>
        ))}
      </div>

      <div className="agent-quick">
        {['什么是 RAG？', '考考我', '看看今天的计划', '我上次卡在哪？'].map((prompt) => (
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

      <section className="agent-card">
        <h3>学习计划</h3>
        {plan.length === 0 ? (
          <p className="agent-muted">今天没有计划</p>
        ) : (
          <ul>
            {plan.slice(0, 6).map((item) => (
              <li key={item.id}>
                {item.date} · {item.activity}（{item.target_minutes} 分钟，{item.status}）
              </li>
            ))}
          </ul>
        )}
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
              <strong>{phaseLabel(trace.phase)}</strong> · {trace.affect} · {trace.budget.elapsed_ms}ms ·{' '}
              {trace.budget.steps}/{trace.budget.max_steps} 步
            </p>
            <p className="agent-muted">
              LLM: {trace.llm?.model ?? trace.llm?.mode ?? 'mock'}
              {trace.llm?.usage?.total_tokens ? ` · ${trace.llm.usage.total_tokens} tokens` : ''}
              {trace.llm?.latency_ms ? ` · ${trace.llm.latency_ms}ms` : ''}
              {trace.llm?.mode === 'mock' && trace.llm?.reason ? ' · fallback' : ''}
            </p>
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
        <h3>引用 / 来源</h3>
        {citations.length === 0 ? (
          <p className="agent-muted">还没有引用</p>
        ) : (
          <ul>
            {citations.map((citation, index) => (
              <li key={`${citation.material_title ?? citation.title}-${index}`}>
                {citation.kind === 'web'
                  ? `联网 · ${citation.title} · ${citation.url}`
                  : `${citation.material_title} · ${citation.chapter} · ${citation.section}${
                      citation.page ? `（p.${citation.page}）` : ''
                    }`}
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}
