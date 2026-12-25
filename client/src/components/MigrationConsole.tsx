import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ContactUser,
  MigrationJob,
  MigrationLogEntry,
  NodeMigrationRecord,
  OwnerTransferPlan,
} from '../../../shared/types';
import { api, type ExtendedMigrationReport, type OwnerProgressState } from '../api';

function extractScopeApplyUrl(errorText: string): string | null {
  const m = /(https?:\/\/open\.(?:feishu\.cn|larksuite\.com)\/page\/scope-apply[^\s|]+)/i.exec(errorText);
  return m ? m[1] : null;
}

interface MigrationConsoleProps {
  job: MigrationJob;
  logs: MigrationLogEntry[];
  running: boolean;
  report: ExtendedMigrationReport | null;
  onToggleNode: (nodeToken: string) => void;
  onSelectAll: (selected: boolean) => void;
  onStart: () => void;
  onPause: () => void;
  onCancel: () => void;
  onRetryFailed: () => void;
  onRepairDegraded?: () => void;
  onJobRefresh?: (job: MigrationJob) => void;
}

function formatLocalTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 19);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

function computeDepths(nodes: NodeMigrationRecord[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const n of nodes) {
    if (!n.parentSourceToken || !map.has(n.parentSourceToken)) {
      map.set(n.nodeToken, 0);
    } else {
      map.set(n.nodeToken, (map.get(n.parentSourceToken) ?? 0) + 1);
    }
  }
  return map;
}

function statusSquareClass(status: NodeMigrationRecord['status']): string {
  if (status === 'completed') return 'ok';
  if (status === 'in_progress') return 'running';
  if (status === 'failed') return 'failed';
  return '';
}

function statusText(status: NodeMigrationRecord['status']): string {
  switch (status) {
    case 'completed':
      return '完成';
    case 'in_progress':
      return '迁移中';
    case 'failed':
      return '失败';
    case 'skipped':
      return '跳过';
    default:
      return '待迁移';
  }
}

export function MigrationConsole({
  job,
  logs,
  running,
  report,
  onToggleNode,
  onSelectAll,
  onStart,
  onPause,
  onCancel,
  onRetryFailed,
  onRepairDegraded,
  onJobRefresh,
}: MigrationConsoleProps) {
  const termRef = useRef<HTMLPreElement | null>(null);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  const [collapsedTokens, setCollapsedTokens] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setCollapsedTokens(new Set());
  }, [job.jobId]);

  // Post-fixup state (<sub-page-list/> + forward internal links)
  const [fixupBusy, setFixupBusy] = useState(false);
  const [fixupMsg, setFixupMsg] = useState<string | null>(null);

  // Owner transfer state (auto name matching + fallback owner)
  const [ownerPanelOpen, setOwnerPanelOpen] = useState(false);
  const [fallbackQuery, setFallbackQuery] = useState('');
  const [fallbackSearchResults, setFallbackSearchResults] = useState<ContactUser[]>([]);
  const [fallbackUser, setFallbackUser] = useState<ContactUser | undefined>(undefined);
  const [ownerPlan, setOwnerPlan] = useState<OwnerTransferPlan | null>(null);
  const [personOverrides, setPersonOverrides] = useState<
    Record<string, { targetOpenId: string; targetName?: string }>
  >({});
  const [ownerPlanBusy, setOwnerPlanBusy] = useState(false);
  const [ownerTransferBusy, setOwnerTransferBusy] = useState(false);
  const [ownerProgress, setOwnerProgress] = useState<OwnerProgressState | null>(null);
  const [ownerMsg, setOwnerMsg] = useState<string | null>(null);
  const [ownerError, setOwnerError] = useState<string | null>(null);
  const [rowSearchOpen, setRowSearchOpen] = useState<string | null>(null);
  const [rowSearchQuery, setRowSearchQuery] = useState('');
  const [rowExtraCandidates, setRowExtraCandidates] = useState<Record<string, ContactUser[]>>({});

  useEffect(() => {
    if (!ownerPlanBusy && !ownerTransferBusy) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await api.getOwnerProgress(job.jobId);
        if (!cancelled) setOwnerProgress(res.progress);
      } catch {
        // Ignore transient poll errors
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [ownerPlanBusy, ownerTransferBusy, job.jobId]);

  const handleRowUserSearch = async (sourceOpenId: string) => {
    if (!rowSearchQuery.trim()) return;
    setOwnerError(null);
    try {
      const res = await api.searchUsers('target', rowSearchQuery.trim());
      setRowExtraCandidates((prev) => {
        const existing = prev[sourceOpenId] ?? [];
        const merged = [...existing];
        for (const u of res.users) {
          if (!merged.some((e) => e.openId === u.openId)) merged.push(u);
        }
        return { ...prev, [sourceOpenId]: merged };
      });
      if (res.users.length === 1) {
        const hit = res.users[0];
        setPersonOverrides((prev) => ({
          ...prev,
          [sourceOpenId]: { targetOpenId: hit.openId, targetName: hit.name },
        }));
        setRowSearchOpen(null);
        setRowSearchQuery('');
      }
    } catch (err) {
      setOwnerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunPostFixup = async () => {
    setFixupBusy(true);
    setFixupMsg(null);
    try {
      const res = await api.runPostFixup(job.jobId);
      onJobRefresh?.(res.job);
      const extSuffix =
        externalLinkSummary.docCount > 0
          ? `（另有 ${externalLinkSummary.docCount} 篇含指向本次迁移范围之外的跨空间引用，已保留原链接）`
          : '';
      if (res.failedCount && res.failedCount > 0) {
        setFixupMsg(
          `修复完成 ${res.fixedCount} 篇，失败 ${res.failedCount} 篇（示例：${res.errors?.[0] ?? '未知错误'}）${extSuffix}`,
        );
      } else {
        setFixupMsg(
          res.fixedCount > 0
            ? `修复完成：共更新 ${res.fixedCount} 篇文档（含 ${res.subPageListCount} 篇子页面列表、${res.linksCount} 处前向互链）${extSuffix}`
            : `检测完毕：没有需要额外回填的子页面列表或前向互链。${extSuffix}`,
        );
      }
    } catch (err) {
      setFixupMsg(`修复失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFixupBusy(false);
    }
  };

  const handleSearchFallback = async () => {
    if (!fallbackQuery.trim()) return;
    setOwnerError(null);
    try {
      const res = await api.searchUsers('target', fallbackQuery.trim());
      setFallbackSearchResults(res.users);
      if (res.users.length === 1) {
        setFallbackUser(res.users[0]);
      }
    } catch (err) {
      setOwnerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBuildOwnerPlan = async () => {
    setOwnerPlanBusy(true);
    setOwnerError(null);
    setOwnerMsg(null);
    setOwnerProgress({
      phase: 'scanning_owners',
      processed: 0,
      total: 0,
      succeeded: 0,
      failed: 0,
      message: '正在启动作者元数据扫描...',
      updatedAt: new Date().toISOString(),
    });
    try {
      const res = await api.buildOwnerPlan(job.jobId, fallbackUser);
      setOwnerPlan(res.plan);
      const initialMap: Record<string, { targetOpenId: string; targetName?: string }> = {};
      for (const p of res.plan.people) {
        if (p.selectedTargetOpenId) {
          initialMap[p.sourceOpenId] = {
            targetOpenId: p.selectedTargetOpenId,
            targetName: p.selectedTargetName,
          };
        }
      }
      setPersonOverrides(initialMap);
      setOwnerProgress(null);
    } catch (err) {
      setOwnerError(err instanceof Error ? err.message : String(err));
    } finally {
      setOwnerPlanBusy(false);
    }
  };

  const handleExecuteOwnerTransfer = async () => {
    if (!ownerPlan) return;
    setOwnerTransferBusy(true);
    setOwnerError(null);
    setOwnerMsg(null);
    setOwnerProgress({
      phase: 'transferring',
      processed: 0,
      total: ownerPlan.totalEligibleNodes,
      succeeded: 0,
      failed: 0,
      message: `开始批量转移所有者：0 / ${ownerPlan.totalEligibleNodes}`,
      updatedAt: new Date().toISOString(),
    });
    try {
      const res = await api.transferOwners(job.jobId, {
        personMapping: personOverrides,
        fallbackOpenId: fallbackUser?.openId,
        fallbackName: fallbackUser?.name,
        concurrency: job.options.concurrency,
      });
      if (res.job) onJobRefresh?.(res.job);
      setOwnerMsg(
        `批量转移所有者完成：成功 ${res.result.succeeded} / ${res.result.total}，失败 ${res.result.failed}，跳过 ${res.result.skipped}`,
      );
      if (res.result.errors.length > 0) {
        const first = res.result.errors[0];
        setOwnerError(
          `部分文档转移失败（示例：${first.title} - ${first.error}${first.consoleUrl ? ` | ${first.consoleUrl}` : ''}）`,
        );
      }
      setOwnerProgress(null);
    } catch (err) {
      setOwnerError(err instanceof Error ? err.message : String(err));
    } finally {
      setOwnerTransferBusy(false);
    }
  };

  const copyUrl = async (key: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopiedToken(key);
    window.setTimeout(() => setCopiedToken((p) => (p === key ? null : p)), 2000);
  };

  useEffect(() => {
    if (termRef.current) {
      termRef.current.scrollTop = termRef.current.scrollHeight;
    }
  }, [logs.length]);

  const depths = useMemo(() => computeDepths(job.nodes), [job.nodes]);

  const { parentTokenSet, parentByToken, indeterminateTokens } = useMemo(() => {
    const childrenByParent = new Map<string, string[]>();
    const nodeByToken = new Map<string, NodeMigrationRecord>();
    const parentByToken = new Map<string, string>();
    for (const n of job.nodes) {
      nodeByToken.set(n.nodeToken, n);
      if (!n.parentSourceToken) continue;
      parentByToken.set(n.nodeToken, n.parentSourceToken);
      const list = childrenByParent.get(n.parentSourceToken);
      if (list) list.push(n.nodeToken);
      else childrenByParent.set(n.parentSourceToken, [n.nodeToken]);
    }
    const parentTokenSet = new Set<string>();
    const indeterminateTokens = new Set<string>();
    for (const [parentToken, directChildren] of childrenByParent.entries()) {
      if (directChildren.length === 0) continue;
      if (nodeByToken.has(parentToken)) {
        parentTokenSet.add(parentToken);
      }
      const stack = [parentToken];
      const visited = new Set<string>();
      let hasSelected = false;
      let hasUnselected = false;
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const rec = nodeByToken.get(cur);
        if (rec) {
          if (rec.selected === false) hasUnselected = true;
          else hasSelected = true;
          if (hasSelected && hasUnselected) break;
        }
        const kids = childrenByParent.get(cur);
        if (kids) {
          for (const k of kids) stack.push(k);
        }
      }
      if (hasSelected && hasUnselected) {
        indeterminateTokens.add(parentToken);
      }
    }
    return { parentTokenSet, parentByToken, indeterminateTokens };
  }, [job.nodes]);

  const visibleNodes = useMemo(() => {
    if (collapsedTokens.size === 0) return job.nodes;
    return job.nodes.filter((n) => {
      let cur = parentByToken.get(n.nodeToken);
      const visited = new Set<string>();
      while (cur && !visited.has(cur)) {
        if (collapsedTokens.has(cur)) return false;
        visited.add(cur);
        cur = parentByToken.get(cur);
      }
      return true;
    });
  }, [job.nodes, collapsedTokens, parentByToken]);

  const toggleCollapse = (nodeToken: string) => {
    setCollapsedTokens((prev) => {
      const next = new Set(prev);
      if (next.has(nodeToken)) next.delete(nodeToken);
      else next.add(nodeToken);
      return next;
    });
  };

  const sourceUrlByToken = useMemo(() => {
    const map = new Map<string, string>();
    if (report?.mappings) {
      for (const m of report.mappings) {
        if (m.sourceUrl) map.set(m.sourceNodeToken, m.sourceUrl);
      }
    }
    return map;
  }, [report?.mappings]);

  const stats = useMemo(() => {
    const byType: Record<string, number> = {};
    let selected = 0;
    let completed = 0;
    let failed = 0;
    let skipped = 0;
    for (const n of job.nodes) {
      byType[n.objType] = (byType[n.objType] ?? 0) + 1;
      if (n.selected !== false) {
        selected += 1;
        if (n.status === 'completed') completed += 1;
        if (n.status === 'failed') failed += 1;
        if (n.status === 'skipped') skipped += 1;
      }
    }
    const done = completed + skipped + failed;
    const pct = selected > 0 ? Math.min(100, Math.round((done / selected) * 100)) : 0;
    return { byType, selected, completed, failed, skipped, pct };
  }, [job.nodes]);

  const repairableCount = useMemo(() => {
    const wbFailRe = /原生画板.*回写失败/;
    return job.nodes.filter(
      (n) =>
        n.status === 'completed' &&
        n.objType === 'docx' &&
        (n.strategyUsed === 'word-fallback' ||
          (n.strategyUsed === 'xml-high-fidelity' && (n.warnings ?? []).some((w) => wbFailRe.test(w)))),
    ).length;
  }, [job.nodes]);

  const externalLinkSummary = useMemo(() => {
    let docCount = 0;
    let refCount = 0;
    const tokMap = job.tokenMapping ?? {};
    const urlMap = job.urlMapping ?? {};
    for (const n of job.nodes) {
      if (n.status !== 'completed' || !n.unresolvedLinks?.length) continue;
      const remaining = n.unresolvedLinks.filter((tok) => !tokMap[tok] && !urlMap[tok]);
      if (remaining.length > 0) {
        docCount += 1;
        refCount += remaining.length;
      }
    }
    return { docCount, refCount };
  }, [job.nodes, job.tokenMapping, job.urlMapping]);

  const canEditSelection = !running && (job.status === 'pending' || job.status === 'paused');

  return (
    <div className="console-grid">
      {/* Left: Directory Tree & Node Checklist */}
      <div>
        <div className="panel-subhead">
          <span className="micro-title">
            WIKI DIRECTORY TREE · 共 {job.nodes.length} 项（已选 {stats.selected}）
          </span>
          {(parentTokenSet.size > 0 || canEditSelection) && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {parentTokenSet.size > 0 && (
                <>
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => setCollapsedTokens(new Set())}
                  >
                    展开全部
                  </button>
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => setCollapsedTokens(new Set(parentTokenSet))}
                  >
                    折叠全部
                  </button>
                </>
              )}
              {canEditSelection && (
                <>
                  <button type="button" className="mini-btn" onClick={() => onSelectAll(true)}>
                    全选
                  </button>
                  <button type="button" className="mini-btn" onClick={() => onSelectAll(false)}>
                    清空
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        <div className="stat-strip">
          {Object.entries(stats.byType).map(([type, count]) => (
            <span key={type} className="stat-cell">
              <span>{type.toUpperCase()}</span>
              <strong>{count}</strong>
            </span>
          ))}
        </div>

        <div className="tree-box">
          {visibleNodes.map((node) => {
            const depth = depths.get(node.nodeToken) ?? 0;
            const hasChildren = parentTokenSet.has(node.nodeToken);
            const isCollapsed = collapsedTokens.has(node.nodeToken);
            const hasIssue = node.status === 'failed' || (node.warnings?.length ?? 0) > 0;
            const sourceUrl =
              node.sourceUrl ||
              sourceUrlByToken.get(node.nodeToken) ||
              (job.sourceOrigin ? `${job.sourceOrigin}/wiki/${node.nodeToken}` : undefined);
            return (
              <div
                key={node.nodeToken}
                className="tree-row"
                style={{ paddingLeft: `${12 + Math.min(depth, 8) * 18}px` }}
                title={node.error || node.warnings?.join('\n') || node.title}
              >
                {hasChildren ? (
                  <button
                    type="button"
                    aria-label={isCollapsed ? '展开子节点' : '折叠子节点'}
                    onClick={() => toggleCollapse(node.nodeToken)}
                    style={{
                      width: 18,
                      height: 18,
                      border: 'none',
                      background: 'transparent',
                      cursor: 'pointer',
                      padding: 0,
                      color: 'var(--muted)',
                      fontSize: 11,
                      flexShrink: 0,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {isCollapsed ? '▸' : '▾'}
                  </button>
                ) : (
                  <span style={{ width: 18, flexShrink: 0 }} />
                )}
                {canEditSelection && (
                  <input
                    type="checkbox"
                    ref={(el) => {
                      if (el) el.indeterminate = indeterminateTokens.has(node.nodeToken);
                    }}
                    checked={node.selected !== false}
                    onChange={() => onToggleNode(node.nodeToken)}
                  />
                )}
                <span className={`status-sq ${statusSquareClass(node.status)}`} />
                <span className="type-tag">
                  {node.nodeType === 'shortcut' ? 'LINK' : node.objType}
                </span>
                <span className="tree-title">{node.title}</span>
                {node.warnings && node.warnings.length > 0 && (
                  <span className="type-tag" style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }}>
                    {node.warnings.length} 提示
                  </span>
                )}
                <span style={{ fontFamily: 'var(--mono)', fontSize: 10.5, color: 'var(--muted)' }}>
                  {statusText(node.status)}
                </span>
                {hasIssue && sourceUrl && (
                  <a
                    className="tree-link"
                    href={sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    title="打开原组织源文档"
                  >
                    原链
                  </a>
                )}
                {node.targetUrl && (
                  <a
                    className="tree-link"
                    href={node.targetUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    打开
                  </a>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Right: Controls + Swiss Dark Terminal + Report */}
      <div>
        <div className="panel-subhead">
          <span className="micro-title">
            EXECUTION CONSOLE · JOB {job.jobId}
          </span>
          <span style={{ fontFamily: 'var(--mono)', fontSize: 11, fontWeight: 700 }}>
            {stats.completed}/{stats.selected} 完成{stats.skipped > 0 ? ` · ${stats.skipped} 跳过` : ''} · {stats.failed} 失败 · {stats.pct}%
          </span>
        </div>

        <div className="progress-track">
          <div className="progress-fill" style={{ width: `${stats.pct}%` }} />
        </div>

        <div className="action-bar">
          {!running ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={onStart}
              disabled={stats.selected === 0}
            >
              {job.status === 'paused' ? '继续迁移（断点续传）' : '开始无损迁移'}
            </button>
          ) : (
            <>
              <button type="button" className="btn btn-secondary" onClick={onPause}>
                暂停
              </button>
              <button type="button" className="btn btn-secondary" onClick={onCancel}>
                取消任务
              </button>
            </>
          )}

          {!running && stats.failed > 0 && (
            <button type="button" className="btn btn-secondary" onClick={onRetryFailed}>
              仅重试失败项 ({stats.failed})
            </button>
          )}

          {!running && stats.completed > 0 && (
            <>
              {repairableCount > 0 && onRepairDegraded && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={onRepairDegraded}
                >
                  原位重迁降级项 ({repairableCount})
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleRunPostFixup}
                disabled={fixupBusy}
              >
                {fixupBusy ? '修复中...' : '修复子页面列表与互链'}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setOwnerPanelOpen((v) => !v)}
              >
                {ownerPanelOpen ? '收起作者匹配转移' : '按姓名匹配转移作者'}
              </button>
            </>
          )}

          <a
            className="btn btn-secondary"
            href={`/api/jobs/${job.jobId}/report.csv`}
            download={`wiki-migration-${job.jobId}.csv`}
            style={{ textDecoration: 'none' }}
          >
            导出对照表 CSV
          </a>
        </div>

        {fixupMsg && (
          <div className="report-box" style={{ marginTop: 0, marginBottom: 12 }}>
            {fixupMsg}
          </div>
        )}

        {/* Owner Matching & Batch Transfer Panel */}
        {ownerPanelOpen && (
          <div className="report-box" style={{ marginTop: 0, marginBottom: 14 }}>
            <div className="micro-title" style={{ color: 'var(--ink)', marginBottom: 8 }}>
              跨组织作者姓名匹配 &amp; 批量转移文档所有者（OWNER）
            </div>
            <div className="hint-line" style={{ marginBottom: 10 }}>
              自动读取源文档作者姓名 → 去目标组织通讯录匹配同名内部成员 → 查无此人或重名时自动归属到下方的「兜底人」。
            </div>

            <div className="input-row" style={{ marginBottom: 8 }}>
              <input
                className="input"
                style={{ height: 36 }}
                value={fallbackQuery}
                onChange={(e) => setFallbackQuery(e.target.value)}
                placeholder="搜目标组织「兜底人」姓名（匹配不到时归属给TA）"
              />
              <button
                type="button"
                className="btn btn-secondary"
                style={{ height: 36 }}
                onClick={handleSearchFallback}
              >
                搜索兜底人
              </button>
              <button
                type="button"
                className="btn btn-primary"
                style={{ height: 36 }}
                onClick={handleBuildOwnerPlan}
                disabled={ownerPlanBusy || ownerTransferBusy}
              >
                {ownerPlanBusy ? '分析中...' : '分析双组织作者匹配'}
              </button>
            </div>

            {(ownerPlanBusy || ownerTransferBusy) && ownerProgress && (
              <div style={{ marginBottom: 10 }}>
                <div className="hint-line" style={{ marginBottom: 4, color: 'var(--blue)', fontWeight: 600 }}>
                  {ownerProgress.message || '正在处理中...'}
                </div>
                <div className="progress-track" style={{ margin: 0 }}>
                  <div
                    className="progress-fill"
                    style={{
                      width: `${
                        ownerProgress.total > 0
                          ? Math.min(100, Math.round((ownerProgress.processed / ownerProgress.total) * 100))
                          : 15
                      }%`,
                    }}
                  />
                </div>
              </div>
            )}

            {fallbackSearchResults.length > 0 && (
              <div style={{ marginBottom: 8 }}>
                <select
                  className="select"
                  style={{ height: 34 }}
                  value={fallbackUser?.openId ?? ''}
                  onChange={(e) => {
                    const hit = fallbackSearchResults.find((u) => u.openId === e.target.value);
                    setFallbackUser(hit);
                  }}
                >
                  <option value="">— 选择兜底人 —</option>
                  {fallbackSearchResults.map((u) => (
                    <option key={u.openId} value={u.openId}>
                      {u.name} {u.department ? `(${u.department})` : ''} · {u.openId}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {fallbackUser && (
              <div className="hint-line" style={{ marginBottom: 8, color: 'var(--blue)' }}>
                当前兜底人：<strong>{fallbackUser.name}</strong> ({fallbackUser.openId})
              </div>
            )}

            {ownerError && <div className="error-line" style={{ marginBottom: 8 }}>{ownerError}</div>}
            {ownerMsg && (
              <div className="hint-line" style={{ marginBottom: 8, color: 'var(--ok)', fontWeight: 600 }}>
                {ownerMsg}
              </div>
            )}

            {ownerPlan && (
              <div style={{ marginTop: 10 }}>
                <div className="micro-title" style={{ marginBottom: 6 }}>
                  共检测到 {ownerPlan.people.length} 位源作者 · {ownerPlan.totalEligibleNodes} 篇已迁入文档
                </div>
                <div className="tree-box" style={{ maxHeight: 280, marginBottom: 10 }}>
                  {ownerPlan.people.map((p) => {
                    const currentTarget = personOverrides[p.sourceOpenId];
                    const extras = rowExtraCandidates[p.sourceOpenId] ?? [];
                    const allCandidates: ContactUser[] = [...p.candidates];
                    for (const ex of extras) {
                      if (!allCandidates.some((c) => c.openId === ex.openId)) allCandidates.push(ex);
                    }
                    const isSearchingRow = rowSearchOpen === p.sourceOpenId;
                    return (
                      <div key={p.sourceOpenId} style={{ borderBottom: '1px solid rgba(31, 35, 41, 0.06)' }}>
                        <div className="tree-row" style={{ gap: 8, borderBottom: 'none' }}>
                          <span style={{ fontWeight: 600, minWidth: 90 }}>
                            {p.sourceName} ({p.nodeCount}篇)
                          </span>
                          <span className="type-tag">
                            {p.matchStatus === 'matched'
                              ? '精准匹配'
                              : p.matchStatus === 'ambiguous'
                                ? '重名需选'
                                : '用兜底人'}
                          </span>
                          <select
                            className="select"
                            style={{ height: 30, fontSize: 12, flex: 1 }}
                            value={currentTarget?.targetOpenId ?? ''}
                            onChange={(e) => {
                              const nextId = e.target.value;
                              if (!nextId) {
                                const copy = { ...personOverrides };
                                delete copy[p.sourceOpenId];
                                setPersonOverrides(copy);
                                return;
                              }
                              const cand =
                                allCandidates.find((c) => c.openId === nextId) ||
                                (fallbackUser?.openId === nextId ? fallbackUser : undefined);
                              setPersonOverrides({
                                ...personOverrides,
                                [p.sourceOpenId]: {
                                  targetOpenId: nextId,
                                  targetName: cand?.name ?? nextId,
                                },
                              });
                            }}
                          >
                            <option value="">（不转移，保持当前所有者）</option>
                            {allCandidates.map((c) => (
                              <option key={c.openId} value={c.openId}>
                                {c.name} {c.department ? `[${c.department}]` : ''}
                              </option>
                            ))}
                            {fallbackUser && !allCandidates.some((c) => c.openId === fallbackUser.openId) && (
                              <option value={fallbackUser.openId}>
                                兜底人：{fallbackUser.name}
                              </option>
                            )}
                          </select>
                          <button
                            type="button"
                            className="mini-btn"
                            onClick={() => {
                              setRowSearchOpen(isSearchingRow ? null : p.sourceOpenId);
                              setRowSearchQuery('');
                            }}
                          >
                            {isSearchingRow ? '收起' : '搜其他人'}
                          </button>
                        </div>
                        {isSearchingRow && (
                          <div className="input-row" style={{ padding: '0 12px 10px' }}>
                            <input
                              className="input"
                              style={{ height: 30, fontSize: 12 }}
                              value={rowSearchQuery}
                              onChange={(e) => setRowSearchQuery(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void handleRowUserSearch(p.sourceOpenId);
                              }}
                              placeholder="输入目标组织成员姓名搜索并加入下拉列表"
                            />
                            <button
                              type="button"
                              className="mini-btn"
                              onClick={() => void handleRowUserSearch(p.sourceOpenId)}
                            >
                              搜索
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ height: 36 }}
                  onClick={handleExecuteOwnerTransfer}
                  disabled={ownerPlanBusy || ownerTransferBusy}
                >
                  {ownerTransferBusy ? '批量转移中...' : '确认批量转移文档所有者 (Owner)'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Dark Terminal */}
        <div className="terminal">
          <div className="terminal-head">
            <span>LIVE LOGS</span>
            <span>{running ? 'SSE STREAM · RUNNING' : `STATUS · ${job.status.toUpperCase()}`}</span>
          </div>
          <pre className="terminal-body" ref={termRef}>
            {logs.length === 0 ? (
              <span>
                目录树已扫描就绪。核对左侧节点与勾选范围后，点击「开始无损迁移」启动跨组织复制。
                <span className="cursor-block">▌</span>
              </span>
            ) : (
              <>
                {logs.map((entry, idx) => (
                  <span
                    key={`${entry.ts}-${idx}`}
                    className={`log-line ${
                      entry.level === 'error'
                        ? 'log-error'
                        : entry.level === 'warn'
                          ? 'log-warn'
                          : ''
                    }`}
                  >
                    <span className="log-ts">{formatLocalTime(entry.ts)}</span>
                    [{entry.level.toUpperCase()}] {entry.message}
                  </span>
                ))}
                {running && <span className="cursor-block">▌</span>}
              </>
            )}
          </pre>
        </div>

        {/* Cross-space / out-of-scope Wiki link notice */}
        {!running && externalLinkSummary.docCount > 0 && (
          <div className="report-box" style={{ marginTop: 0, marginBottom: 12 }}>
            跨空间 / 范围外引用提示：共 <strong>{externalLinkSummary.docCount}</strong> 篇文档包含{' '}
            <strong>{externalLinkSummary.refCount}</strong> 处指向本次迁移知识库之外（其他空间或个人空间）的文档链接，因无法确定目标位置，已保留原链接未作替换。
          </div>
        )}

        {/* Degradations & Failures Summary */}
        {report && (report.failures.length > 0 || report.degradations.length > 0) && (
          <div className="report-box">
            <div className="micro-title" style={{ color: 'var(--ink)' }}>
              迁移报告摘要 · {report.failures.length} 失败 / {report.warningCount} 条降级提示
            </div>
            {report.failures.length > 0 && (
              <ul className="report-list">
                {report.failures.map((f) => {
                  const scopeUrl = extractScopeApplyUrl(f.error);
                  const srcUrl = f.sourceUrl || sourceUrlByToken.get(f.nodeToken);
                  return (
                    <li key={f.nodeToken} style={{ color: 'var(--danger)', marginBottom: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong>{f.title}</strong> ({f.objType})
                        {srcUrl && (
                          <>
                            <a
                              className="tree-link"
                              href={srcUrl}
                              target="_blank"
                              rel="noreferrer"
                            >
                              原文档 ↗
                            </a>
                            <button
                              type="button"
                              className="mini-btn"
                              style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                              onClick={() => void copyUrl(`src-fail-${f.nodeToken}`, srcUrl)}
                            >
                              {copiedToken === `src-fail-${f.nodeToken}` ? '已复制 ✓' : '复制原链接'}
                            </button>
                          </>
                        )}
                      </div>
                      <div style={{ marginTop: 2 }}>{f.error}</div>
                      {scopeUrl && (
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                          <a
                            className="btn btn-primary"
                            style={{ height: 30, padding: '0 10px', fontSize: 12, textDecoration: 'none' }}
                            href={scopeUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            前往飞书后台开通缺失权限 →
                          </a>
                          <button
                            type="button"
                            className="mini-btn"
                            onClick={() => void copyUrl(f.nodeToken, scopeUrl)}
                          >
                            {copiedToken === f.nodeToken ? '已复制权限链接 ✓' : '复制权限链接（去无痕打开）'}
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {report.degradations.length > 0 && (
              <ul className="report-list">
                {report.degradations.map((d) => {
                  const srcUrl = d.sourceUrl || sourceUrlByToken.get(d.nodeToken);
                  return (
                    <li key={d.nodeToken} style={{ marginBottom: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong>{d.title}</strong> [{d.strategyUsed}]
                        {srcUrl && (
                          <>
                            <a
                              className="tree-link"
                              href={srcUrl}
                              target="_blank"
                              rel="noreferrer"
                            >
                              原文档 ↗
                            </a>
                            <button
                              type="button"
                              className="mini-btn"
                              style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                              onClick={() => void copyUrl(`src-warn-${d.nodeToken}`, srcUrl)}
                            >
                              {copiedToken === `src-warn-${d.nodeToken}` ? '已复制 ✓' : '复制原链接'}
                            </button>
                          </>
                        )}
                        {d.targetUrl && (
                          <a
                            className="tree-link"
                            href={d.targetUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            新文档 ↗
                          </a>
                        )}
                      </div>
                      <div style={{ marginTop: 2 }}>{d.warnings.join('；')}</div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
