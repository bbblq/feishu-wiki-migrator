import { useCallback, useEffect, useState } from 'react';
import type {
  AppConfig,
  MigrationJob,
  MigrationLogEntry,
  MigrationOptions,
} from '../../shared/types';
import { api, type ExtendedMigrationReport } from './api';
import { MigrationConsole } from './components/MigrationConsole';
import { OrgCard } from './components/OrgCard';

function formatLocalDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19).replace('T', ' ');
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const DEFAULT_CONFIG: AppConfig = {
  source: {
    brand: 'feishu',
    appId: '',
    profileName: 'wiki-migrator-src',
    identityMode: 'user',
    configured: false,
  },
  target: {
    brand: 'feishu',
    appId: '',
    profileName: 'wiki-migrator-dst',
    identityMode: 'user',
    configured: false,
  },
};

export function App() {
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [sourceInput, setSourceInput] = useState('');
  const [targetInput, setTargetInput] = useState('');
  const [sourceReady, setSourceReady] = useState(false);
  const [targetReady, setTargetReady] = useState(false);

  const [options, setOptions] = useState<MigrationOptions>({
    docxMode: 'xml-first',
    copyCovers: true,
    rewriteLinks: true,
    retryLimit: 3,
    concurrency: 4,
    timeoutMinutes: 10,
  });
  const [scanEntireSpace, setScanEntireSpace] = useState(true);

  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  const [activeJob, setActiveJob] = useState<MigrationJob | null>(null);
  const [logs, setLogs] = useState<MigrationLogEntry[]>([]);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<ExtendedMigrationReport | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [jobsList, setJobsList] = useState<Array<MigrationJob & { running: boolean }>>([]);

  const loadConfig = useCallback(async () => {
    try {
      const res = await api.getConfig();
      setConfig(res.config);
      setSourceInput((prev) => prev || res.config.lastSourceUrl || '');
      setTargetInput((prev) => prev || res.config.lastTargetUrl || '');
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadJobsList = useCallback(async () => {
    try {
      const res = await api.listJobs();
      setJobsList(res.jobs);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadConfig();
    void loadJobsList();
  }, [loadConfig, loadJobsList]);

  // Subscribe to SSE live events for activeJob
  useEffect(() => {
    if (!activeJob?.jobId) return;
    const jobId = activeJob.jobId;
    const es = new EventSource(`/api/jobs/${jobId}/events`);

    es.addEventListener('snapshot', (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as {
        job: MigrationJob;
        logs: MigrationLogEntry[];
        running: boolean;
        report: ExtendedMigrationReport;
      };
      setActiveJob(payload.job);
      setLogs(payload.logs);
      setRunning(payload.running);
      setReport(payload.report);
    });

    es.addEventListener('job:updated', (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as { job: MigrationJob };
      setActiveJob(payload.job);
      setRunning(payload.job.status === 'running');
    });

    es.addEventListener('node:updated', (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as { node?: MigrationJob['nodes'][number] };
      if (!payload.node) return;
      const updatedNode = payload.node;
      setActiveJob((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          nodes: prev.nodes.map((n) => (n.nodeToken === updatedNode.nodeToken ? updatedNode : n)),
        };
      });
    });

    es.addEventListener('log:appended', (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as { entry: MigrationLogEntry };
      setLogs((prev) => [...prev, payload.entry]);
    });

    es.addEventListener('job:finished', (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as {
        job: MigrationJob;
        report: ExtendedMigrationReport;
      };
      setActiveJob(payload.job);
      setReport(payload.report);
      setRunning(false);
      void loadJobsList();
    });

    return () => {
      es.close();
    };
  }, [activeJob?.jobId, loadJobsList]);

  const handleScan = async () => {
    setScanError(null);
    if (!sourceInput.trim() || !targetInput.trim()) {
      setScanError('请同时填写「源组织 Wiki 链接/空间」与「目标组织位置链接/空间」');
      return;
    }
    setScanning(true);
    try {
      const res = await api.scanWiki({
        sourceInput: sourceInput.trim(),
        targetInput: targetInput.trim(),
        scanEntireSpace,
        options,
      });
      setActiveJob(res.job);
      setLogs([]);
      setReport(null);
      setRunning(false);
      await loadJobsList();
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const handleToggleNode = async (nodeToken: string) => {
    if (!activeJob) return;
    const childrenByParent = new Map<string, string[]>();
    const parentByToken = new Map<string, string>();
    for (const n of activeJob.nodes) {
      if (!n.parentSourceToken) continue;
      parentByToken.set(n.nodeToken, n.parentSourceToken);
      const list = childrenByParent.get(n.parentSourceToken);
      if (list) list.push(n.nodeToken);
      else childrenByParent.set(n.parentSourceToken, [n.nodeToken]);
    }
    const affectedSubtree = new Set<string>([nodeToken]);
    const queue = [nodeToken];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const children = childrenByParent.get(current);
      if (!children) continue;
      for (const child of children) {
        if (!affectedSubtree.has(child)) {
          affectedSubtree.add(child);
          queue.push(child);
        }
      }
    }
    const nextSelected = activeJob.nodes.some(
      (n) => affectedSubtree.has(n.nodeToken) && n.selected === false,
    );
    const tokensToUpdate = new Set<string>(affectedSubtree);
    // When checking a node/subtree, automatically include all ancestor folders so full hierarchy is preserved!
    if (nextSelected) {
      let cur = parentByToken.get(nodeToken);
      const visited = new Set<string>();
      while (cur && !visited.has(cur)) {
        visited.add(cur);
        tokensToUpdate.add(cur);
        cur = parentByToken.get(cur);
      }
    }
    const nextNodes = activeJob.nodes.map((n) =>
      tokensToUpdate.has(n.nodeToken) ? { ...n, selected: nextSelected } : n,
    );
    setActiveJob({ ...activeJob, nodes: nextNodes });
    const selectedTokens = nextNodes.filter((n) => n.selected !== false).map((n) => n.nodeToken);
    await api.updateSelection(activeJob.jobId, { selectedTokens });
  };

  const handleSelectAll = async (selected: boolean) => {
    if (!activeJob) return;
    const nextNodes = activeJob.nodes.map((n) => ({ ...n, selected }));
    setActiveJob({ ...activeJob, nodes: nextNodes });
    const selectedTokens = selected ? nextNodes.map((n) => n.nodeToken) : [];
    await api.updateSelection(activeJob.jobId, { selectedTokens });
  };

  const handleStartJob = async () => {
    if (!activeJob) return;
    setScanError(null);
    try {
      await api.updateSelection(activeJob.jobId, { options });
      await api.startJob(activeJob.jobId);
      setRunning(true);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePauseJob = async () => {
    if (!activeJob) return;
    await api.pauseJob(activeJob.jobId);
  };

  const handleCancelJob = async () => {
    if (!activeJob) return;
    await api.cancelJob(activeJob.jobId);
  };

  const handleRetryFailed = async () => {
    if (!activeJob) return;
    setScanError(null);
    try {
      await api.retryFailed(activeJob.jobId);
      setRunning(true);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRepairDegraded = async () => {
    if (!activeJob) return;
    setScanError(null);
    try {
      await api.repairDegraded(activeJob.jobId, Math.max(30, options.timeoutMinutes ?? 10));
      setRunning(true);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenHistoryJob = async (jobId: string) => {
    try {
      const res = await api.getJob(jobId);
      setActiveJob(res.job);
      setLogs(res.logs);
      setRunning(res.running);
      setReport(res.report);
      setHistoryOpen(false);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="page">
      {/* Topbar */}
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            W<span>→</span>W
          </div>
          <div>
            <div className="brand-title">FEISHU WIKI MIGRATOR</div>
            <div className="brand-sub">CROSS-TENANT HIGH-FIDELITY TRANSFER</div>
          </div>
        </div>

        <div className="meta-row">
          <span className="meta-item">
            <span className={`status-sq ${sourceReady ? 'ok' : ''}`} />
            ORG A {sourceReady ? 'READY' : 'WAIT'}
          </span>
          <span className="meta-item">
            <span className={`status-sq ${targetReady ? 'ok' : ''}`} />
            ORG B {targetReady ? 'READY' : 'WAIT'}
          </span>
          <button
            type="button"
            className="mini-btn"
            onClick={() => {
              void loadJobsList();
              setHistoryOpen((v) => !v);
            }}
          >
            历史任务 ({jobsList.length})
          </button>
        </div>
      </header>

      {/* History Drawer */}
      {historyOpen && (
        <section className="history-drawer">
          <div className="panel-subhead">
            <span className="micro-title">HISTORY / RESUMABLE JOBS（支持断点续传）</span>
            <button type="button" className="mini-btn" onClick={() => setHistoryOpen(false)}>
              关闭
            </button>
          </div>
          {jobsList.length === 0 ? (
            <div className="hint-line">暂无历史迁移任务。</div>
          ) : (
            <div className="history-list">
              {jobsList.map((j) => {
                const okCount = j.nodes.filter((n) => n.status === 'completed').length;
                return (
                  <button
                    key={j.jobId}
                    type="button"
                    className={`history-card ${activeJob?.jobId === j.jobId ? 'active' : ''}`}
                    onClick={() => handleOpenHistoryJob(j.jobId)}
                  >
                    <div style={{ fontFamily: 'var(--mono)', fontSize: 11, fontWeight: 700 }}>
                      {j.jobId} · {j.status.toUpperCase()}
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 700 }}>
                      {j.sourceSpaceName || j.sourceSpaceId} → {j.targetSpaceName || j.targetSpaceId}
                    </div>
                    <div style={{ fontFamily: 'var(--mono)', fontSize: 11, opacity: 0.78 }}>
                      进度 {okCount}/{j.nodes.length} · {formatLocalDateTime(j.updatedAt)}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Hero */}
      <section className="hero">
        <div className="eyebrow">LOCAL BRIDGE / NO PUBLIC SHARING / EXACT STRUCTURE</div>
        <h1>
          <span className="hero-num">3</span>步完成 跨组织 Wiki 无损迁移
        </h1>
        <p className="hero-lead">
          无需公网公开访问，无需第三方中间人。本机隔离管理双组织凭证，按原目录顺序完整搬运文档、内嵌图片、文件附件、多维表格快照（.base）、表格、幻灯片与快捷方式。
        </p>
      </section>

      {/* Step 01 (Dark) -> Step 02 (Light) */}
      <main className="steps-grid">
        <OrgCard
          side="source"
          stepNum="01"
          kicker="SOURCE / ORG A"
          title="连接源组织与原 Wiki"
          description="配置旧组织自建应用凭证，推荐使用 User 扫码授权直接读取你有权限的知识库。"
          variant="dark"
          org={config.source}
          wikiInput={sourceInput}
          wikiInputLabel="原 Wiki 链接 / 空间 ID / my_library"
          wikiInputPlaceholder="https://org-a.feishu.cn/wiki/wikcn... 或 空间ID"
          onWikiInputChange={setSourceInput}
          onConfigSaved={loadConfig}
          onAuthChanged={setSourceReady}
        />

        <div className="step-arrow" aria-hidden="true">
          →
        </div>

        <OrgCard
          side="target"
          stepNum="02"
          kicker="TARGET / ORG B"
          title="连接目标组织与迁入位置"
          description="配置新组织自建应用凭证，指定要迁入的知识空间或某个目标父节点。"
          variant="light"
          org={config.target}
          wikiInput={targetInput}
          wikiInputLabel="目标位置链接 / 空间 ID / my_library"
          wikiInputPlaceholder="https://org-b.feishu.cn/wiki/wikcn... 或 目标空间ID"
          onWikiInputChange={setTargetInput}
          onConfigSaved={loadConfig}
          onAuthChanged={setTargetReady}
        />
      </main>

      {/* Step 03: Scan Preview & Live Console */}
      <section className="section-band">
        <div className="section-head">
          <div className="card-header">
            <div className="step-num">03</div>
            <div>
              <div className="step-kicker">SCAN / PREVIEW / MIGRATE</div>
              <h2 className="card-title">扫描目录树并启动高保真迁移</h2>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-primary"
            onClick={handleScan}
            disabled={scanning || running}
          >
            {scanning ? '正在递归扫描源 Wiki...' : '扫描源 Wiki 目录树（只读预览）'}
          </button>
        </div>

        <div className="options-bar">
          <label className="check-label">
            <input
              type="checkbox"
              checked={scanEntireSpace}
              onChange={(e) => setScanEntireSpace(e.target.checked)}
            />
            <span>扫描整个知识空间（取消则仅迁所填单个节点及其子页面）</span>
          </label>

          <label className="check-label">
            <input
              type="checkbox"
              checked={options.docxMode === 'xml-first'}
              onChange={(e) =>
                setOptions((o) => ({
                  ...o,
                  docxMode: e.target.checked ? 'xml-first' : 'word-export',
                }))
              }
            />
            <span>新版文档优先 XML 高保真（含图片/附件）</span>
          </label>

          <label className="check-label">
            <input
              type="checkbox"
              checked={options.copyCovers}
              onChange={(e) => setOptions((o) => ({ ...o, copyCovers: e.target.checked }))}
            />
            <span>同步复制文档封面图</span>
          </label>

          <label className="check-label">
            <input
              type="checkbox"
              checked={options.rewriteLinks}
              onChange={(e) => setOptions((o) => ({ ...o, rewriteLinks: e.target.checked }))}
            />
            <span>自动重写站内 Wiki 互链（跨空间/外部引用保留原链接并提示）</span>
          </label>

          <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginLeft: 'auto', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="micro-title">并发线程</span>
              <input
                type="number"
                className="input"
                min={1}
                max={32}
                step={1}
                style={{ height: 32, width: 68, padding: '0 8px', fontFamily: 'var(--mono)', fontSize: 12 }}
                value={options.concurrency}
                disabled={running}
                onChange={(e) => {
                  const raw = parseInt(e.target.value, 10);
                  const clamped = Number.isNaN(raw) ? 4 : Math.max(1, Math.min(32, raw));
                  setOptions((o) => ({ ...o, concurrency: clamped }));
                }}
              />
              <span className="hint-line" style={{ fontSize: 11.5 }}>
                默认 4（过高易触发限流）
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="micro-title">超时时长</span>
              <input
                type="number"
                className="input"
                min={1}
                max={120}
                step={1}
                style={{ height: 32, width: 68, padding: '0 8px', fontFamily: 'var(--mono)', fontSize: 12 }}
                value={options.timeoutMinutes ?? 10}
                disabled={running}
                onChange={(e) => {
                  const raw = parseInt(e.target.value, 10);
                  const clamped = Number.isNaN(raw) ? 10 : Math.max(1, Math.min(120, raw));
                  setOptions((o) => ({ ...o, timeoutMinutes: clamped }));
                }}
              />
              <span className="hint-line" style={{ fontSize: 11.5 }}>
                分钟（大安装包附件可调大）
              </span>
            </div>
          </div>
        </div>

        {scanError && (
          <div className="error-line" style={{ marginTop: 12 }}>
            {scanError}
          </div>
        )}

        {activeJob ? (
          <MigrationConsole
            job={activeJob}
            logs={logs}
            running={running}
            report={report}
            onToggleNode={handleToggleNode}
            onSelectAll={handleSelectAll}
            onStart={handleStartJob}
            onPause={handlePauseJob}
            onCancel={handleCancelJob}
            onRetryFailed={handleRetryFailed}
            onRepairDegraded={handleRepairDegraded}
            onJobRefresh={(nextJob) => setActiveJob(nextJob)}
          />
        ) : (
          <div className="hint-line" style={{ marginTop: 18 }}>
            完成上方 <strong>01 源组织</strong> 与 <strong>02 目标组织</strong> 配置并填入链接后，点击右上角「扫描源 Wiki 目录树」查看完整节点结构，再确认启动迁移。
          </div>
        )}
      </section>

      {/* Footer */}
      <footer className="footer">
        <span>FEISHU WIKI MIGRATOR / LOCAL ENGINE</span>
        <span>
          运行地址 <code>http://127.0.0.1:3456</code>
        </span>
        <span>数据仅存本机 · 密钥不落盘</span>
      </footer>
    </div>
  );
}
