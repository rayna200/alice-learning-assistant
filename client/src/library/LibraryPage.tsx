import { useEffect, useMemo, useRef, useState } from 'react';
import './library.css';

type Material = {
  id: string;
  title: string;
  filename: string;
  format: string;
  role: string;
  status: string;
  size_bytes?: number;
  text_chars?: number;
  error_message?: string | null;
  ingest_run_id?: string | null;
  ingest_status?: string | null;
  ingest_stage?: string | null;
  ingest_error_message?: string | null;
  collection_id?: string | null;
  collection_title?: string | null;
  chunk_count?: number | null;
  version_no?: number | null;
  created_at?: string;
  updated_at?: string;
};

type Health = {
  kb?: string;
  embedding?: { model?: string };
  rerank?: { enabled?: boolean; model?: string | null };
};

type PreviewHit = {
  chunk_id?: string;
  material_id?: string;
  material_title?: string;
  collection_title?: string;
  chapter?: string;
  section?: string;
  heading_path?: string;
  page?: number | null;
  text?: string;
};

type PreviewResult = {
  query?: string;
  coverage?: string;
  hits?: PreviewHit[];
  warnings?: string[];
  meta?: {
    elapsed_ms?: number;
    returned_hits?: number;
    requested_top_k?: number;
  };
};

const ROLE_LABELS: Record<string, string> = {
  course: '课程',
  reference: '参考',
  artifact: '工件',
};

const FORMAT_OPTIONS = ['pdf', 'md', 'txt', 'html', 'pptx'];

const COVERAGE_LABELS: Record<string, string> = {
  full: '完整覆盖',
  partial: '部分覆盖',
  zero: '未覆盖',
};

function materialStatus(material: Material) {
  if (
    material.ingest_status === 'running' ||
    material.ingest_status === 'queued' ||
    (material.status === 'pending' && material.ingest_run_id)
  ) {
    return { key: 'ingesting', label: '入库中' };
  }
  if (material.status === 'failed' || material.ingest_status === 'failed') {
    return { key: 'failed', label: '失败' };
  }
  if (material.status === 'ready') return { key: 'ready', label: '可检索' };
  return { key: 'pending', label: '待入库' };
}

function formatTime(value?: string) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export default function LibraryPage() {
  const [materials, setMaterials] = useState<Material[]>([]);
  const [health, setHealth] = useState<Health | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [formatFilter, setFormatFilter] = useState('all');
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [collectionName, setCollectionName] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [previewQuery, setPreviewQuery] = useState('');
  const [previewTopK, setPreviewTopK] = useState(6);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewResult, setPreviewResult] = useState<PreviewResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function loadMaterials() {
    try {
      const res = await fetch('/api/materials');
      if (!res.ok) throw new Error(`materials ${res.status}`);
      const data = (await res.json()) as { materials?: Material[] };
      setMaterials(data.materials ?? []);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadMaterials();
    fetch('/api/health')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: Health | null) => setHealth(data))
      .catch(() => {
        // 引擎状态不可用时只显示默认文案
      });
  }, []);

  useEffect(() => {
    const active = materials.some((material) => materialStatus(material).key === 'ingesting');
    if (!active) return;
    const timer = window.setInterval(() => void loadMaterials(), 1500);
    return () => window.clearInterval(timer);
  }, [materials]);

  async function uploadFiles(files: File[]) {
    if (files.length === 0 || uploading) return;
    setUploading(true);
    setUploadError('');
    try {
      const form = new FormData();
      for (const file of files) form.append('files', file);
      const collection = collectionName.trim();
      const suffix = collection
        ? `?collection=${encodeURIComponent(collection)}&source_folder=${encodeURIComponent(collection)}`
        : '';
      const res = await fetch(`/api/materials${suffix}`, { method: 'POST', body: form });
      const data = (await res.json().catch(() => ({}))) as {
        materials?: Material[];
        errors?: { filename: string; error: string }[];
        message?: string;
      };
      if (!res.ok && !(data.materials?.length)) {
        throw new Error(data.message || `上传失败 (${res.status})`);
      }
      if (data.errors?.length) {
        setUploadError(data.errors.map((item) => `${item.filename}: ${item.error}`).join('；'));
      }
      await loadMaterials();
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  }

  async function reingestAction(id: string) {
    setPendingId(id);
    setActionError('');
    try {
      const res = await fetch(`/api/materials/${id}/reingest`, { method: 'POST' });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(data.message || `重入库失败 (${res.status})`);
      await loadMaterials();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingId(null);
    }
  }

  async function removeAction(id: string) {
    if (!window.confirm('从知识库移除这个文档？')) return;
    setPendingId(id);
    setActionError('');
    try {
      const res = await fetch(`/api/materials/${id}`, { method: 'DELETE' });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(data.message || `删除失败 (${res.status})`);
      await loadMaterials();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingId(null);
    }
  }

  async function changeRoleAction(id: string, role: string) {
    setPendingId(id);
    setActionError('');
    try {
      const res = await fetch(`/api/materials/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role }),
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(data.message || `修改角色失败 (${res.status})`);
      await loadMaterials();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingId(null);
    }
  }

  async function runPreview() {
    const queryText = previewQuery.trim();
    if (!queryText || previewLoading) return;
    setPreviewLoading(true);
    setPreviewError('');
    try {
      const res = await fetch('/api/retrieval/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: queryText, top_k: previewTopK }),
      });
      const data = (await res.json().catch(() => ({}))) as PreviewResult & { message?: string };
      if (!res.ok) throw new Error(data.message || `检索失败 (${res.status})`);
      setPreviewResult(data);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoading(false);
    }
  }

  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return materials.filter((material) => {
      if (
        normalized &&
        !`${material.title} ${material.filename} ${material.collection_title ?? ''}`
          .toLowerCase()
          .includes(normalized)
      ) {
        return false;
      }
      if (formatFilter !== 'all' && material.format !== formatFilter) return false;
      if (roleFilter !== 'all' && material.role !== roleFilter) return false;
      if (statusFilter !== 'all' && materialStatus(material).key !== statusFilter) return false;
      return true;
    });
  }, [materials, query, formatFilter, roleFilter, statusFilter]);

  const embeddingModel = health?.embedding?.model ?? 'bge-m3';
  const engineLabel = `RAG ${health?.kb ?? 'v3'} · ${embeddingModel} · ${
    health?.rerank?.enabled ? 'rerank' : 'no rerank'
  } · ${materials.length} 份材料`;

  return (
    <div className="lib-page">
      <header className="lib-header">
        <div className="lib-title">
          <p className="lib-eyebrow">知识库</p>
          <h1>材料管理</h1>
          <p className="lib-engine">{engineLabel}</p>
        </div>
        <a className="lib-back" href="/">
          返回对话
        </a>
      </header>

      <main className="lib-grid">
        <div className="lib-col">
          <section className="lib-card">
            <h2>上传材料</h2>
            <p className="lib-muted">
              md / html / htm / pptx / pdf，多选后逐个入库（PDF 需文本层）。
            </p>
            <input
              className="lib-input"
              value={collectionName}
              onChange={(event) => setCollectionName(event.target.value)}
              placeholder="章 / 文件夹名称（可选，留空按文件分章）"
            />
            <div
              className={`lib-dropzone ${dragging ? 'dragging' : ''} ${uploading ? 'uploading' : ''}`}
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
              <strong>{uploading ? '上传中…' : '点击选择，或把文件拖到这里'}</strong>
              <span>md / txt / html / pptx / pdf</span>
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
            {uploadError && <p className="lib-error">{uploadError}</p>}
          </section>

          <section className="lib-card lib-table-card">
            <div className="lib-card-head">
              <div>
                <h2>材料列表</h2>
                <p className="lib-muted">
                  {filtered.length} / {materials.length} 份
                </p>
              </div>
              <div className="lib-filters">
                <input
                  className="lib-input lib-search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索标题 / 文件名 / 文件夹"
                />
                <select
                  className="lib-select"
                  value={formatFilter}
                  onChange={(event) => setFormatFilter(event.target.value)}
                >
                  <option value="all">全部格式</option>
                  {FORMAT_OPTIONS.map((format) => (
                    <option key={format} value={format}>
                      {format}
                    </option>
                  ))}
                </select>
                <select
                  className="lib-select"
                  value={roleFilter}
                  onChange={(event) => setRoleFilter(event.target.value)}
                >
                  <option value="all">全部角色</option>
                  {Object.entries(ROLE_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
                <select
                  className="lib-select"
                  value={statusFilter}
                  onChange={(event) => setStatusFilter(event.target.value)}
                >
                  <option value="all">全部状态</option>
                  <option value="ready">可检索</option>
                  <option value="ingesting">入库中</option>
                  <option value="failed">失败</option>
                  <option value="pending">待入库</option>
                </select>
              </div>
            </div>
            {actionError && <p className="lib-error">{actionError}</p>}
            {error && <p className="lib-error">{error}</p>}
            {loading ? (
              <p className="lib-muted">正在加载材料…</p>
            ) : filtered.length === 0 ? (
              <p className="lib-muted">没有匹配的材料</p>
            ) : (
              <div className="lib-table-wrap">
                <table className="lib-table">
                  <thead>
                    <tr>
                      <th>标题</th>
                      <th>格式</th>
                      <th>角色</th>
                      <th>索引状态</th>
                      <th>块数 · 版本</th>
                      <th>文件夹</th>
                      <th>更新时间</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((material) => {
                      const status = materialStatus(material);
                      const busy = pendingId === material.id;
                      const errorText = material.error_message ?? material.ingest_error_message ?? '';
                      return (
                        <tr key={material.id}>
                          <td>
                            <div className="lib-mat-title">{material.title}</div>
                            <div className="lib-sub">{material.filename}</div>
                          </td>
                          <td>
                            <span className="lib-chip">{material.format}</span>
                          </td>
                          <td>
                            <select
                              className="lib-select lib-role-select"
                              value={material.role}
                              disabled={busy}
                              onChange={(event) =>
                                void changeRoleAction(material.id, event.target.value)
                              }
                            >
                              {Object.entries(ROLE_LABELS).map(([value, label]) => (
                                <option key={value} value={value}>
                                  {label}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td>
                            <span
                              className={`lib-chip lib-status-${status.key}`}
                              title={errorText || undefined}
                            >
                              {status.label}
                            </span>
                          </td>
                          <td>
                            {material.chunk_count ?? 0} 块 ·{' '}
                            {material.version_no ? `v${material.version_no}` : '—'}
                          </td>
                          <td>{material.collection_title ?? '未分组'}</td>
                          <td>{formatTime(material.updated_at)}</td>
                          <td>
                            <div className="lib-actions">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void reingestAction(material.id)}
                              >
                                重入库
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void removeAction(material.id)}
                              >
                                删除
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>

        <div className="lib-col">
          <section className="lib-card lib-preview-card">
            <h2>检索预览</h2>
            <p className="lib-muted">
              只检索已就绪的课程/参考材料（不含工件）。命中的小块会带标题路径和原文位置。
            </p>
            <form
              className="lib-preview-form"
              onSubmit={(event) => {
                event.preventDefault();
                void runPreview();
              }}
            >
              <input
                className="lib-input"
                value={previewQuery}
                onChange={(event) => setPreviewQuery(event.target.value)}
                placeholder="问一个问题，或贴一段要找的内容…"
              />
              <div className="lib-preview-controls">
                <label className="lib-topk">
                  返回条数
                  <select
                    className="lib-select"
                    value={previewTopK}
                    onChange={(event) => setPreviewTopK(Number(event.target.value))}
                  >
                    <option value={3}>3</option>
                    <option value={6}>6</option>
                    <option value={10}>10</option>
                  </select>
                </label>
                <button
                  type="submit"
                  className="lib-primary"
                  disabled={previewLoading || !previewQuery.trim()}
                >
                  {previewLoading ? '检索中…' : '检索'}
                </button>
              </div>
            </form>
            {previewError && <p className="lib-error">{previewError}</p>}
            {previewLoading ? (
              <p className="lib-muted">正在检索…</p>
            ) : !previewResult ? (
              <div className="lib-preview-empty">
                <p>输入问题开始检索。</p>
                <p className="lib-muted">命中的小块会带标题路径和原文位置。</p>
              </div>
            ) : (
              <div className="lib-preview-result">
                <div className="lib-preview-meta">
                  <span
                    className={`lib-chip lib-coverage-${previewResult.coverage ?? 'zero'}`}
                  >
                    {COVERAGE_LABELS[previewResult.coverage ?? 'zero'] ??
                      previewResult.coverage ??
                      '未覆盖'}
                  </span>
                  <span className="lib-muted">
                    {previewResult.meta?.elapsed_ms ?? 0}ms · 返回{' '}
                    {previewResult.hits?.length ?? 0} 条
                  </span>
                </div>
                {(previewResult.hits ?? []).length === 0 ? (
                  <p className="lib-muted">没有命中可用的材料。</p>
                ) : (
                  <ul className="lib-hit-list">
                    {(previewResult.hits ?? []).map((hit, index) => {
                      const text = String(hit.text ?? '');
                      return (
                        <li key={hit.chunk_id ?? index} className="lib-hit">
                          <div className="lib-hit-path">
                            <strong>{hit.material_title ?? '材料'}</strong>
                            <span>
                              {[hit.chapter, hit.section].filter(Boolean).join(' · ')}
                            </span>
                            {hit.page ? <span>p.{hit.page}</span> : null}
                          </div>
                          <p className="lib-hit-text">
                            {text.slice(0, 320)}
                            {text.length > 320 ? '…' : ''}
                          </p>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {previewResult.warnings?.length ? (
                  <p className="lib-muted">warning: {previewResult.warnings.join(' · ')}</p>
                ) : null}
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
