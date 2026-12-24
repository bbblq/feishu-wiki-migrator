/**
 * Turbo-concurrent, resumable, high-fidelity Feishu Wiki migration engine.
 *
 * Speed & Order Architecture:
 *  - Stage 1 (Dual-End Parallel Worker Pool, concurrency = 1..24, default 8):
 *      Concurrently runs BOTH Org A (fetch XML, parallel media/attachment downloads, cover download,
 *      drive export, raw file download) AND Org B Drive creation (`docs +create`, cover upload,
 *      mutex-guarded `drive +import`, root `drive +upload`) across up to `concurrency` workers!
 *  - Stage 2 (Parallel-by-Parent Ordered Wiki Mount):
 *      - Different parent folders mount their children CONCURRENTLY!
 *      - Siblings under the SAME parent mount in strict `order: 0, 1, 2...` order so the sidebar
 *        hierarchy and ordering match the source Wiki 100% identically!
 *      - Skips redundant `drive +update-title` because `<title>` / `--name` already set exact titles.
 *  - Stage 3 (Concurrent Forward-Link + `<sub-page-list/>` Backfill):
 *      Once all nodes & children are mounted into Org B Wiki, concurrently overwrites only the docs
 *      that contain `<sub-page-list/>` (which only activates on a Wiki doc!) or forward internal links.
 *      Also callable standalone via `runPostFixup(jobId, adapters)` on any historical job!
 */

import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import type {
  MigrationJob,
  MigrationLogEntry,
  MigrationLogLevel,
  MigrationReport,
  NodeMigrationRecord,
} from '../../../shared/types';
import { LarkCliAdapter, LarkCliError } from '../lark/cliAdapter';
import { JobStore } from '../store/jobStore';
import {
  exportEmbeddedSheet,
  extractSheetTagsFromXml,
  parseSheetTokenPair,
  populateEmbeddedSheet,
} from './embeddedSheet';
import { rewriteXmlInternalLinks, transformDocxXml } from './xmlTransformer';

export interface MigrationEngineOptions {
  jobStore: JobStore;
  sleep?: (ms: number) => Promise<void>;
  baseRetryDelayMs?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

export interface AdapterPair {
  source: LarkCliAdapter;
  target: LarkCliAdapter;
}

export interface ExtendedMigrationReport extends MigrationReport {
  warningCount: number;
  degradations: Array<{
    nodeToken: string;
    title: string;
    objType: string;
    sourceUrl?: string;
    targetUrl?: string;
    strategyUsed?: string;
    warnings: string[];
  }>;
  failures: Array<{
    nodeToken: string;
    title: string;
    objType: string;
    sourceUrl?: string;
    error: string;
  }>;
  mappings: Array<{
    sourceNodeToken: string;
    sourceTitle: string;
    sourceUrl?: string;
    objType: string;
    nodeType: string;
    status: string;
    targetNodeToken?: string;
    targetObjToken?: string;
    targetUrl?: string;
  }>;
}

interface PreparedMountableObj {
  kind: 'mountable-obj';
  objType: string;
  targetObjToken: string;
  targetUrl?: string;
  strategyUsed: string;
  warnings: string[];
  unresolvedLinks?: string[];
  hasSubPageList?: boolean;
}

interface PreparedRawFile {
  kind: 'raw-file';
  localRelPath: string;
  warnings: string[];
}

interface PreparedMindnote {
  kind: 'mindnote';
}

interface PreparedEmptyDocx {
  kind: 'empty-docx';
  coverRelPath?: string;
  warnings: string[];
}

type PreparedPayload = PreparedMountableObj | PreparedRawFile | PreparedMindnote | PreparedEmptyDocx;

type PrepareOutcome =
  | { ok: true; payload: PreparedPayload }
  | { ok: false; error: unknown };

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sanitizeFileSegment(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

async function resolveSavedRelativeFile(
  stagingDir: string,
  expectedRelPath: string,
  reportedSavedPath?: string,
): Promise<string | null> {
  if (reportedSavedPath) {
    const absReported = path.isAbsolute(reportedSavedPath)
      ? reportedSavedPath
      : path.resolve(stagingDir, reportedSavedPath);
    try {
      const stat = await fs.stat(absReported);
      if (stat.isFile()) {
        const rel = path.relative(stagingDir, absReported).replace(/\\/g, '/');
        if (!rel.startsWith('..')) return rel.startsWith('./') ? rel : `./${rel}`;
      }
    } catch {
      // Fall through
    }
  }

  const normalized = expectedRelPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const absExpected = path.resolve(stagingDir, normalized);
  try {
    const stat = await fs.stat(absExpected);
    if (stat.isFile()) return `./${normalized}`;
  } catch {
    // Check prefix match
  }

  const dir = path.dirname(absExpected);
  const base = path.basename(absExpected);
  try {
    const entries = await fs.readdir(dir);
    const match = entries.find((e) => e === base || e.startsWith(`${base}.`));
    if (match) {
      const rel = path.relative(stagingDir, path.join(dir, match)).replace(/\\/g, '/');
      return rel.startsWith('./') ? rel : `./${rel}`;
    }
  } catch {
    // Directory may not exist
  }
  return null;
}

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.chain;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    while (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

/**
 * Adaptive pacing limiter for Feishu write endpoints (e.g. `docs +create`, ~3-4 QPS ceiling).
 * Smoothly spaces calls out, slows down on `99991400` rate-limit hits, and gently speeds back up.
 */
class AdaptivePacer {
  private minIntervalMs: number;
  private nextSlotTime = 0;
  private readonly minFloorMs: number;
  private readonly maxCeilMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(opts: { initialIntervalMs: number; minFloorMs?: number; maxCeilMs?: number; sleep: (ms: number) => Promise<void> }) {
    this.minIntervalMs = opts.initialIntervalMs;
    this.minFloorMs = opts.minFloorMs ?? 200;
    this.maxCeilMs = opts.maxCeilMs ?? 2500;
    this.sleepFn = opts.sleep;
  }

  async waitTurn(isAborted?: () => boolean): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const now = Date.now();
    const waitMs = Math.max(0, this.nextSlotTime - now);
    this.nextSlotTime = Math.max(now, this.nextSlotTime) + this.minIntervalMs;
    if (waitMs > 0 && !isAborted?.()) {
      await this.sleepFn(waitMs);
    }
  }

  onSuccess(): void {
    if (this.minIntervalMs > this.minFloorMs) {
      this.minIntervalMs = Math.max(this.minFloorMs, Math.round(this.minIntervalMs * 0.96));
    }
  }

  onRateLimit(): void {
    this.minIntervalMs = Math.min(this.maxCeilMs, Math.max(400, Math.round(this.minIntervalMs * 1.6)));
    this.nextSlotTime = Math.max(this.nextSlotTime, Date.now() + this.minIntervalMs);
  }
}

export class MigrationEngine extends EventEmitter {
  private readonly jobStore: JobStore;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseRetryDelayMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;
  private readonly activeControllers = new Map<string, { pause: boolean; cancel: boolean; abortWaiters: Array<() => void> }>();
  private readonly runningPromises = new Map<string, Promise<MigrationJob>>();

  constructor(options: MigrationEngineOptions) {
    super();
    this.jobStore = options.jobStore;
    this.sleep = options.sleep ?? defaultSleep;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? 1500;
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.maxPollAttempts = options.maxPollAttempts ?? 40;
  }

  isRunning(jobId: string): boolean {
    if (!this.runningPromises.has(jobId)) return false;
    const ctrl = this.activeControllers.get(jobId);
    if (ctrl && (ctrl.pause || ctrl.cancel)) return false;
    return true;
  }

  pause(jobId: string): boolean {
    const ctrl = this.activeControllers.get(jobId);
    if (!ctrl) return false;
    ctrl.pause = true;
    for (const wake of ctrl.abortWaiters.splice(0)) wake();
    void this.jobStore
      .getJob(jobId)
      .then(async (job) => {
        if (job && job.status === 'running') {
          job.status = 'paused';
          const saved = await this.jobStore.saveJob(job);
          this.emit('job:updated', { jobId, job: saved });
        }
      })
      .catch(() => undefined);
    return true;
  }

  cancel(jobId: string): boolean {
    const ctrl = this.activeControllers.get(jobId);
    if (!ctrl) return false;
    ctrl.cancel = true;
    for (const wake of ctrl.abortWaiters.splice(0)) wake();
    void this.jobStore
      .getJob(jobId)
      .then(async (job) => {
        if (job && job.status === 'running') {
          job.status = 'cancelled';
          const saved = await this.jobStore.saveJob(job);
          this.emit('job:updated', { jobId, job: saved });
        }
      })
      .catch(() => undefined);
    return true;
  }

  private async sleepInterruptible(
    ms: number,
    ctrl?: { pause: boolean; cancel: boolean; abortWaiters: Array<() => void> },
  ): Promise<void> {
    if (ms <= 0 || ctrl?.pause || ctrl?.cancel) return;
    if (!ctrl) {
      await this.sleep(ms);
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      ctrl.abortWaiters.push(finish);
      void this.sleep(ms).then(finish);
    });
  }

  async retryFailed(jobId: string, adapters: AdapterPair): Promise<MigrationJob> {
    const job = await this.jobStore.getJob(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    for (const node of job.nodes) {
      if (node.status === 'failed') {
        node.status = 'pending';
        node.error = undefined;
      }
    }
    job.status = 'pending';
    job.error = undefined;
    await this.jobStore.saveJob(job);
    return this.run(jobId, adapters);
  }

  /**
   * Standalone post-migration fixup (Phase 3): repairs `<sub-page-list/>` sub-page widgets
   * AND backfills forward internal links on any already-migrated job without re-migrating!
   */
  async runPostFixup(jobId: string, adapters: AdapterPair): Promise<{
    job: MigrationJob;
    fixedCount: number;
    subPageListCount: number;
    linksCount: number;
    failedCount: number;
    errors: string[];
  }> {
    if (this.isRunning(jobId)) {
      throw new Error('任务正在运行中，请等待完成或暂停后再执行修复');
    }
    let job = await this.jobStore.getJob(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);

    const stagingDir = this.jobStore.getJobStagingDir(jobId);
    const jobMutex = new AsyncMutex();
    const ctrl = { pause: false, cancel: false };
    const stats = await this.runForwardLinkAndSubPageFixupPhase(job, adapters, stagingDir, ctrl, jobMutex, true);
    job = (await this.jobStore.getJob(jobId)) ?? job;
    this.emit('job:updated', { jobId, job });
    return { job, ...stats };
  }

  run(jobId: string, adapters: AdapterPair): Promise<MigrationJob> {
    const existing = this.runningPromises.get(jobId);
    if (existing) return existing;

    const promise = this.executeJob(jobId, adapters).finally(() => {
      this.runningPromises.delete(jobId);
      this.activeControllers.delete(jobId);
    });
    this.runningPromises.set(jobId, promise);
    return promise;
  }

  private async log(
    jobId: string,
    level: MigrationLogLevel,
    message: string,
    nodeToken?: string,
    context?: Record<string, unknown>,
  ): Promise<void> {
    const entry: MigrationLogEntry = {
      ts: new Date().toISOString(),
      level,
      message,
      ...(nodeToken ? { nodeToken } : {}),
      ...(context ? { context } : {}),
    };
    await this.jobStore.appendLog(jobId, entry);
    this.emit('log:appended', { jobId, entry });
  }

  private async withRetry<T>(
    jobId: string,
    nodeToken: string,
    label: string,
    retryLimit: number,
    fn: () => Promise<T>,
    opts?: {
      ctrl?: { pause: boolean; cancel: boolean; abortWaiters: Array<() => void> };
      pacer?: AdaptivePacer;
    },
  ): Promise<T> {
    const ctrl = opts?.ctrl;
    const pacer = opts?.pacer;
    // Allow extra automatic retries specifically for rate-limit (99991400) so high concurrency stays resilient
    const effectiveMaxRetries = Math.max(retryLimit, 6);
    let attempt = 0;
    while (true) {
      if (ctrl?.pause || ctrl?.cancel) {
        throw new Error('__MIGRATION_ABORTED__');
      }
      if (pacer) {
        await pacer.waitTurn(() => Boolean(ctrl?.pause || ctrl?.cancel));
        if (ctrl?.pause || ctrl?.cancel) throw new Error('__MIGRATION_ABORTED__');
      }
      try {
        const res = await fn();
        pacer?.onSuccess();
        return res;
      } catch (err) {
        if (ctrl?.pause || ctrl?.cancel) throw new Error('__MIGRATION_ABORTED__');
        attempt += 1;
        const isRateLimit = err instanceof LarkCliError && err.isRateLimit;
        const isConflict = err instanceof LarkCliError && err.isConcurrencyConflict;
        const maxForErr = (isRateLimit || isConflict) ? effectiveMaxRetries : retryLimit;
        if ((!isRateLimit && !isConflict) || attempt > maxForErr) {
          throw err;
        }
        if (isRateLimit || isConflict) pacer?.onRateLimit();
        const jitter = this.baseRetryDelayMs > 50 ? Math.floor(Math.random() * 400) : 0;
        const delayMs = Math.min(20_000, this.baseRetryDelayMs * Math.pow(2, attempt - 1)) + jitter;
        await this.log(
          jobId,
          'warn',
          `${label} 触发限流/并发冲突（code=${err.code ?? 'unknown'}），${delayMs}ms 后第 ${attempt}/${maxForErr} 次重试`,
          nodeToken,
        );
        await this.sleepInterruptible(delayMs, ctrl);
      }
    }
  }

  private async executeJob(jobId: string, adapters: AdapterPair): Promise<MigrationJob> {
    const ctrl = { pause: false, cancel: false, abortWaiters: [] as Array<() => void> };
    this.activeControllers.set(jobId, ctrl);

    let job = await this.jobStore.getJob(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    if (!job.targetSpaceId) throw new Error(`Job ${jobId} missing targetSpaceId`);

    const stagingDir = this.jobStore.getJobStagingDir(jobId);
    await fs.mkdir(path.join(stagingDir, 'media'), { recursive: true });
    await fs.mkdir(path.join(stagingDir, 'docs'), { recursive: true });
    await fs.mkdir(path.join(stagingDir, 'exports'), { recursive: true });
    await fs.mkdir(path.join(stagingDir, 'files'), { recursive: true });
    await fs.mkdir(path.join(stagingDir, 'covers'), { recursive: true });

    const concurrency = Math.max(1, Math.min(32, job.options.concurrency ?? 4));
    const importMutex = new AsyncMutex();
    const jobMutex = new AsyncMutex();
    const createSem = new AsyncSemaphore(Math.min(2, concurrency));
    // Adaptive pacer for Feishu `docs +create` (~2.2-3.5 QPS sweet spot when real timing, 0ms in fast unit tests)
    const createPacer = new AdaptivePacer({
      initialIntervalMs: this.baseRetryDelayMs > 50 ? 450 : 0,
      minFloorMs: this.baseRetryDelayMs > 50 ? 280 : 0,
      maxCeilMs: 3000,
      sleep: (ms) => this.sleepInterruptible(ms, ctrl),
    });

    job.status = 'running';
    job.error = undefined;
    job = await this.jobStore.saveJob(job);
    this.emit('job:updated', { jobId, job });
    const selectedCount = job.nodes.filter((n) => n.selected !== false).length;
    await this.log(
      jobId,
      'info',
      `开始/继续全速并发迁移，共 ${job.nodes.length} 个节点（已选 ${selectedCount} 个，双端并发池: ${concurrency} 线程）`,
    );

    const originNodes = job.nodes.filter((n) => n.nodeType !== 'shortcut');
    const shortcutNodes = job.nodes.filter((n) => n.nodeType === 'shortcut');

    const pendingOrigins: NodeMigrationRecord[] = [];
    // Also reset any stale `in_progress` nodes from an abrupt pause/restart back to `pending`
    for (const node of originNodes) {
      if (node.selected === false) {
        if (node.status === 'pending') {
          job = await this.jobStore.updateNode(jobId, node.nodeToken, { status: 'skipped' });
          this.emit('node:updated', { jobId, node: job.nodes.find((n) => n.nodeToken === node.nodeToken) });
        }
        continue;
      }
      if (node.status === 'completed' || node.status === 'skipped') {
        continue;
      }
      if (node.status === 'in_progress') {
        job = await this.jobStore.updateNode(jobId, node.nodeToken, { status: 'pending' });
      }
      pendingOrigins.push(node);
    }

    // Shared in-memory maps kept synced under jobMutex for fast reads by concurrent workers
    const liveTokenMap: Record<string, string> = { ...job.tokenMapping };
    const liveUrlMap: Record<string, string> = { ...(job.urlMapping ?? {}) };
    let liveTargetOrigin = job.targetOrigin;
    const jobOptions = { ...job.options };
    const targetSpaceId = job.targetSpaceId!;
    const rootTargetParent = job.targetParentNodeToken;

    // Stage 1: Full dual-end parallel preparation pool (bounded by `concurrency`)
    // Runs Org A fetch/media/export/download AND Org B docs+create/cover/import concurrently!
    const prepareSem = new AsyncSemaphore(concurrency);
    const preparePromises = new Map<string, Promise<PrepareOutcome>>();

    const ensurePrepared = (node: NodeMigrationRecord): Promise<PrepareOutcome> => {
      const existing = preparePromises.get(node.nodeToken);
      if (existing) return existing;
      const p = prepareSem.run(async (): Promise<PrepareOutcome> => {
        if (ctrl.cancel || ctrl.pause) {
          return { ok: false, error: new Error('cancelled') };
        }
        try {
          const payload = await this.prepareNodeDualEnd(
            jobId,
            jobOptions,
            node,
            adapters,
            stagingDir,
            importMutex,
            liveTokenMap,
            liveUrlMap,
            concurrency,
            ctrl,
            createPacer,
            createSem,
          );
          return { ok: true, payload };
        } catch (error) {
          return { ok: false, error };
        }
      });
      preparePromises.set(node.nodeToken, p);
      return p;
    };

    // Kick off bounded window of prepares in DFS order (capped at `concurrency` + 4 so pause/cancel stops fast)
    let nextQueueIdx = 0;
    const refillPrepareWindow = () => {
      if (ctrl.cancel || ctrl.pause) return;
      const targetWindow = Math.min(pendingOrigins.length, nextQueueIdx + Math.min(concurrency, 12));
      while (nextQueueIdx < targetWindow && preparePromises.size < pendingOrigins.length) {
        ensurePrepared(pendingOrigins[nextQueueIdx]);
        nextQueueIdx += 1;
      }
    };
    refillPrepareWindow();

    // Stage 2: Parallel-by-Parent Ordered Wiki Mount DAG!
    // Siblings under the SAME parent mount strictly in order (0 -> 1 -> 2...);
    // DIFFERENT already-mounted parents mount their children CONCURRENTLY!
    const pendingSet = new Set(pendingOrigins.map((n) => n.nodeToken));
    const nodeByToken = new Map(job.nodes.map((n) => [n.nodeToken, n]));
    const childrenByParent = new Map<string, NodeMigrationRecord[]>();
    const ROOT_BUCKET = '__ROOT__';

    for (const node of pendingOrigins) {
      const parentKey =
        node.parentSourceToken && pendingSet.has(node.parentSourceToken)
          ? node.parentSourceToken
          : ROOT_BUCKET;
      const list = childrenByParent.get(parentKey);
      if (list) list.push(node);
      else childrenByParent.set(parentKey, [node]);
    }

    const markSubtreeParentFailed = async (parentToken: string, failedParentTitle: string): Promise<void> => {
      const children = childrenByParent.get(parentToken) ?? [];
      for (const child of children) {
        if (ctrl.cancel || ctrl.pause) break;
        const msg = `父节点「${failedParentTitle}」迁移失败，已阻止挂载到根目录以防目录错乱；修复后点击「仅重试失败项」将自动按原层级迁入`;
        await jobMutex.runExclusive(async () => {
          const updated = await this.jobStore.updateNode(jobId, child.nodeToken, {
            status: 'failed',
            error: msg,
          });
          this.emit('node:updated', { jobId, node: updated.nodes.find((n) => n.nodeToken === child.nodeToken) });
        });
        await this.log(jobId, 'warn', `跳过子节点 ${child.title}: ${msg}`, child.nodeToken);
        if (childrenByParent.has(child.nodeToken)) {
          await markSubtreeParentFailed(child.nodeToken, child.title);
        }
      }
    };

    const mountSem = new AsyncSemaphore(concurrency);

    const processParentBucket = async (parentKey: string): Promise<void> => {
      const siblings = childrenByParent.get(parentKey) ?? [];
      const childBucketTasks: Array<Promise<void>> = [];

      for (const node of siblings) {
        if (ctrl.cancel || ctrl.pause) break;
        refillPrepareWindow();

        // Mark in_progress
        await jobMutex.runExclusive(async () => {
          const updated = await this.jobStore.updateNode(jobId, node.nodeToken, {
            status: 'in_progress',
            attempts: (node.attempts ?? 0) + 1,
            startedAt: new Date().toISOString(),
            error: undefined,
          });
          this.emit('node:updated', { jobId, node: updated.nodes.find((n) => n.nodeToken === node.nodeToken) });
        });
        await this.log(jobId, 'info', `开始迁入 [${node.objType}] ${node.title}`, node.nodeToken);

        const outcome = await ensurePrepared(node);
        if (ctrl.cancel || ctrl.pause) break;

        const targetParentToken = node.parentSourceToken
          ? (liveTokenMap[node.parentSourceToken] ?? rootTargetParent)
          : rootTargetParent;

        const parentRec = node.parentSourceToken ? nodeByToken.get(node.parentSourceToken) : undefined;
        const ioTimeoutMs = resolveIoTimeoutMs(jobOptions);
        let succeeded = false;
        try {
          if (parentRec && parentRec.selected !== false && !liveTokenMap[node.parentSourceToken!]) {
            throw new Error(`父节点「${parentRec.title}」尚未成功迁入目标知识库，已阻止挂载到根目录以防目录错乱`);
          }
          if (!outcome.ok) throw outcome.error;

          const mounted = await mountSem.run(() =>
            this.mountPreparedNode(
              jobId,
              node,
              outcome.payload,
              adapters.target,
              stagingDir,
              targetSpaceId,
              targetParentToken,
              jobOptions.retryLimit,
              ioTimeoutMs,
              ctrl,
            ),
          );

          succeeded = true;
          await jobMutex.runExclusive(async () => {
            const tokenUpdates: Record<string, string> = {};
            if (mounted.targetNodeToken) {
              tokenUpdates[node.nodeToken] = mounted.targetNodeToken;
              liveTokenMap[node.nodeToken] = mounted.targetNodeToken;
            }
            if (node.sourceObjToken && mounted.targetObjToken) {
              tokenUpdates[node.sourceObjToken] = mounted.targetObjToken;
              liveTokenMap[node.sourceObjToken] = mounted.targetObjToken;
            }
            if (Object.keys(tokenUpdates).length > 0) {
              await this.jobStore.setTokenMapping(jobId, tokenUpdates);
            }

            if (!liveTargetOrigin && mounted.targetUrl && /^https?:\/\//i.test(mounted.targetUrl)) {
              try {
                liveTargetOrigin = new URL(mounted.targetUrl).origin;
              } catch {
                // ignore
              }
            }

            const canonicalWikiUrl =
              liveTargetOrigin && mounted.targetNodeToken
                ? `${liveTargetOrigin}/wiki/${mounted.targetNodeToken}`
                : mounted.targetUrl;

            const current = await this.jobStore.getJob(jobId);
            if (current) {
              if (liveTargetOrigin && !current.targetOrigin) {
                current.targetOrigin = liveTargetOrigin;
              }
              if (canonicalWikiUrl) {
                const nextUrlMap = { ...(current.urlMapping ?? {}) };
                nextUrlMap[node.nodeToken] = canonicalWikiUrl;
                liveUrlMap[node.nodeToken] = canonicalWikiUrl;
                if (node.sourceObjToken) {
                  nextUrlMap[node.sourceObjToken] = canonicalWikiUrl;
                  liveUrlMap[node.sourceObjToken] = canonicalWikiUrl;
                }
                current.urlMapping = nextUrlMap;
              }
              await this.jobStore.saveJob(current);
            }

            const updated = await this.jobStore.updateNode(jobId, node.nodeToken, {
              status: 'completed',
              targetNodeToken: mounted.targetNodeToken,
              targetObjToken: mounted.targetObjToken,
              targetUrl: canonicalWikiUrl ?? mounted.targetUrl,
              strategyUsed: mounted.strategyUsed,
              warnings: mounted.warnings.length > 0 ? mounted.warnings : undefined,
              unresolvedLinks:
                mounted.unresolvedLinks && mounted.unresolvedLinks.length > 0
                  ? mounted.unresolvedLinks
                  : undefined,
              hasSubPageList: mounted.hasSubPageList || undefined,
              completedAt: new Date().toISOString(),
              error: undefined,
            });
            this.emit('node:updated', { jobId, node: updated.nodes.find((n) => n.nodeToken === node.nodeToken) });
          });

          await this.log(
            jobId,
            mounted.warnings.length > 0 ? 'warn' : 'info',
            `迁移成功 [${mounted.strategyUsed}] ${node.title} -> ${mounted.targetNodeToken}${mounted.warnings.length > 0 ? `（含 ${mounted.warnings.length} 条提示）` : ''}`,
            node.nodeToken,
          );
        } catch (err) {
          if (ctrl.cancel || ctrl.pause || (err instanceof Error && err.message === '__MIGRATION_ABORTED__')) {
            await jobMutex.runExclusive(async () => {
              const updated = await this.jobStore.updateNode(jobId, node.nodeToken, { status: 'pending' });
              this.emit('node:updated', { jobId, node: updated.nodes.find((n) => n.nodeToken === node.nodeToken) });
            });
            break;
          }
          const msg = formatErrorMessage(err);
          await jobMutex.runExclusive(async () => {
            const updated = await this.jobStore.updateNode(jobId, node.nodeToken, {
              status: 'failed',
              error: msg,
            });
            this.emit('node:updated', { jobId, node: updated.nodes.find((n) => n.nodeToken === node.nodeToken) });
          });
          await this.log(jobId, 'error', `迁移失败 ${node.title}: ${msg}`, node.nodeToken);
        }

        // Only mount children once parent succeeded; otherwise mark subtree failed so nothing gets dumped at space root!
        if (childrenByParent.has(node.nodeToken) && !ctrl.cancel && !ctrl.pause) {
          if (succeeded) {
            childBucketTasks.push(processParentBucket(node.nodeToken));
          } else {
            await markSubtreeParentFailed(node.nodeToken, node.title);
          }
        }
      }

      if (childBucketTasks.length > 0) {
        await Promise.all(childBucketTasks);
      }
    };

    await processParentBucket(ROOT_BUCKET);

    // On pause/cancel, do NOT block waiting for slow in-flight network requests; exit immediately!
    if (!ctrl.cancel && !ctrl.pause && preparePromises.size > 0) {
      await Promise.allSettled(preparePromises.values());
    }

    job = (await this.jobStore.getJob(jobId)) ?? job;

    // Phase 2: Shortcut nodes (after all origin nodes have mapped tokens)
    if (!ctrl.cancel && !ctrl.pause && shortcutNodes.length > 0) {
      await this.log(jobId, 'info', `进入第二阶段：重建 ${shortcutNodes.length} 个快捷方式节点`);
      for (const node of shortcutNodes) {
        if (ctrl.cancel || ctrl.pause) break;
        if (node.selected === false) {
          if (node.status === 'pending') {
            job = await this.jobStore.updateNode(jobId, node.nodeToken, { status: 'skipped' });
            this.emit('node:updated', { jobId, node: job.nodes.find((n) => n.nodeToken === node.nodeToken) });
          }
          continue;
        }
        if (node.status === 'completed' || node.status === 'skipped') {
          continue;
        }
        job = await this.processShortcutNode(job, node, adapters);
      }
    }

    // Phase 3: Concurrent Forward-Link + `<sub-page-list/>` Backfill!
    if (!ctrl.cancel && !ctrl.pause) {
      await this.runForwardLinkAndSubPageFixupPhase(job, adapters, stagingDir, ctrl, jobMutex, false);
    }

    job = (await this.jobStore.getJob(jobId)) ?? job;
    if (ctrl.cancel) {
      job.status = 'cancelled';
      await this.log(jobId, 'warn', '迁移任务已取消');
    } else if (ctrl.pause) {
      job.status = 'paused';
      await this.log(jobId, 'info', '迁移任务已暂停，可随时继续（断点续传）');
    } else {
      const hasFailures = job.nodes.some((n) => n.selected !== false && n.status === 'failed');
      job.status = hasFailures ? 'failed' : 'completed';
      await this.log(
        jobId,
        hasFailures ? 'warn' : 'info',
        hasFailures
          ? '迁移流程执行完毕，但存在失败节点，可点击「仅重试失败项」'
          : '迁移任务全部完成！',
      );
    }

    job = await this.jobStore.saveJob(job);
    this.emit('job:updated', { jobId, job });
    this.emit('job:finished', { jobId, job, report: buildMigrationReport(job) });
    return job;
  }

  /**
   * Stage 1 (fully parallel across `concurrency` workers):
   * Fetches/exports/downloads from Org A AND creates the Drive object + uploads cover in Org B!
   */
  private async prepareNodeDualEnd(
    jobId: string,
    options: MigrationJob['options'],
    node: NodeMigrationRecord,
    adapters: AdapterPair,
    stagingDir: string,
    importMutex: AsyncMutex,
    tokenMapSnapshot: Record<string, string>,
    urlMapSnapshot: Record<string, string>,
    concurrency: number,
    ctrl: { pause: boolean; cancel: boolean; abortWaiters: Array<() => void> },
    createPacer: AdaptivePacer,
    createSem: AsyncSemaphore,
  ): Promise<PreparedPayload> {
    const retryLimit = options.retryLimit;
    const ioTimeoutMs = resolveIoTimeoutMs(options);

    switch (node.objType) {
      case 'docx':
        return this.prepareDocxDualEnd(
          jobId, options, node, adapters, stagingDir, importMutex, tokenMapSnapshot, urlMapSnapshot, concurrency, ctrl, createPacer, createSem,
        );

      case 'doc': {
        const exportedRelPath = await this.exportSourceFile(
          jobId, node, adapters.source, stagingDir, 'doc', 'docx', retryLimit, ioTimeoutMs,
        );
        return this.importInDrive(
          jobId, node, adapters.target, stagingDir, importMutex,
          exportedRelPath, 'docx', 'export-import-doc', retryLimit, [], ioTimeoutMs,
        );
      }

      case 'sheet': {
        const exportedRelPath = await this.exportSourceFile(
          jobId, node, adapters.source, stagingDir, 'sheet', 'xlsx', retryLimit, ioTimeoutMs,
        );
        return this.importInDrive(
          jobId, node, adapters.target, stagingDir, importMutex,
          exportedRelPath, 'sheet', 'export-import-sheet', retryLimit, [], ioTimeoutMs,
        );
      }

      case 'bitable': {
        try {
          const exportedRelPath = await this.exportSourceFile(
            jobId, node, adapters.source, stagingDir, 'bitable', 'base', retryLimit, ioTimeoutMs,
          );
          return await this.importInDrive(
            jobId, node, adapters.target, stagingDir, importMutex,
            exportedRelPath, 'bitable', 'bitable-base-snapshot', retryLimit, [], ioTimeoutMs,
          );
        } catch (err) {
          if (err instanceof LarkCliError && (err.isPermissionDenied || err.isMissingScope)) {
            throw err;
          }
          const msg = formatErrorMessage(err);
          const note = `多维表格 .base 快照迁移失败（${msg}，可能超过 20MB 限制），已自动降级为 .xlsx 导出/导入`;
          await this.log(jobId, 'warn', note, node.nodeToken);
          const xlsxPath = await this.exportSourceFile(
            jobId, node, adapters.source, stagingDir, 'bitable', 'xlsx', retryLimit, ioTimeoutMs,
          );
          return this.importInDrive(
            jobId, node, adapters.target, stagingDir, importMutex,
            xlsxPath, 'bitable', 'bitable-xlsx-fallback', retryLimit, [note], ioTimeoutMs,
          );
        }
      }

      case 'slides': {
        const exportedRelPath = await this.exportSourceFile(
          jobId, node, adapters.source, stagingDir, 'slides', 'pptx', retryLimit, ioTimeoutMs,
        );
        return this.importInDrive(
          jobId, node, adapters.target, stagingDir, importMutex,
          exportedRelPath, 'slides', 'export-import-slides', retryLimit, [], ioTimeoutMs,
        );
      }

      case 'file': {
        const safeName = sanitizeFileSegment(node.title, node.nodeToken);
        const relOutput = `./files/${node.nodeToken}_${safeName}`;
        await this.withRetry(jobId, node.nodeToken, 'drive +download', retryLimit, () =>
          adapters.source.downloadFile({
            wikiToken: node.nodeToken,
            outputPath: relOutput,
            cwd: stagingDir,
            timeoutMs: ioTimeoutMs,
          }),
        );
        const actualRelPath = await resolveSavedRelativeFile(stagingDir, relOutput);
        if (!actualRelPath) {
          throw new Error(`文件节点下载失败，未找到本地文件: ${relOutput}`);
        }
        return { kind: 'raw-file', localRelPath: actualRelPath, warnings: [] };
      }

      case 'mindnote':
        return { kind: 'mindnote' };

      default:
        throw new Error(`暂不支持的节点类型: ${String(node.objType)}`);
    }
  }

  private async prepareDocxDualEnd(
    jobId: string,
    options: MigrationJob['options'],
    node: NodeMigrationRecord,
    adapters: AdapterPair,
    stagingDir: string,
    importMutex: AsyncMutex,
    tokenMapSnapshot: Record<string, string>,
    urlMapSnapshot: Record<string, string>,
    concurrency: number,
    ctrl: { pause: boolean; cancel: boolean; abortWaiters: Array<() => void> },
    createPacer: AdaptivePacer,
    createSem: AsyncSemaphore,
  ): Promise<PreparedMountableObj | PreparedEmptyDocx> {
    const retryLimit = options.retryLimit;
    const ioTimeoutMs = resolveIoTimeoutMs(options);
    const warnings: string[] = [];

    const coverPromise =
      options.copyCovers && node.sourceObjToken
        ? this.tryDownloadDocxCover(node.nodeToken, node.sourceObjToken, adapters.source, stagingDir)
        : Promise.resolve(null);

    if (options.docxMode === 'xml-first') {
      try {
        const [fetched, coverRelPath] = await Promise.all([
          this.withRetry(
            jobId,
            node.nodeToken,
            'docs +fetch',
            retryLimit,
            () => adapters.source.fetchDocxXml(node.sourceUrl || node.nodeToken),
            { ctrl },
          ),
          coverPromise,
        ]);

        const finalCover =
          coverRelPath ??
          (options.copyCovers && !node.sourceObjToken && fetched.documentId
            ? await this.tryDownloadDocxCover(node.nodeToken, fetched.documentId, adapters.source, stagingDir)
            : null);

        let mediaSeq = 0;
        const transformed = await transformDocxXml({
          xml: fetched.xml,
          title: node.title,
          referenceMap: fetched.referenceMap,
          tokenMapping: tokenMapSnapshot,
          urlMapping: urlMapSnapshot,
          rewriteLinks: options.rewriteLinks,
          mediaConcurrency: Math.min(8, Math.max(2, concurrency)),
          downloadMedia: async (token, preferredName) => {
            const idx = ++mediaSeq;
            const ext = preferredName ? path.extname(preferredName) : '';
            const safeBase = preferredName
              ? sanitizeFileSegment(path.basename(preferredName, ext), `media_${idx}`)
              : `${node.nodeToken}_m${idx}`;
            const relTarget = `./media/${node.nodeToken}_${idx}_${safeBase}${ext}`;
            const dl = await this.withRetry(jobId, node.nodeToken, `media-download(${token})`, retryLimit, () =>
              adapters.source.mediaDownload({
                token,
                type: 'media',
                outputPath: relTarget,
                cwd: stagingDir,
                timeoutMs: ioTimeoutMs,
              }),
            );
            return resolveSavedRelativeFile(stagingDir, relTarget, dl.savedPath);
          },
          exportWhiteboardNative: async (token) => {
            const idx = ++mediaSeq;
            // Try 1: OpenAPI raw whiteboard nodes (editable native whiteboard!)
            try {
              const rawRel = `./media/${node.nodeToken}_wb_${idx}.json`;
              const exp = await this.withRetry(
                jobId,
                node.nodeToken,
                `whiteboard-export-raw(${token})`,
                retryLimit,
                () =>
                  adapters.source.whiteboardExport({
                    whiteboardToken: token,
                    outputType: 'raw',
                    outputPath: rawRel,
                    cwd: stagingDir,
                    timeoutMs: ioTimeoutMs,
                  }),
                { ctrl },
              );
              const saved = await resolveSavedRelativeFile(stagingDir, rawRel, exp.savedPath);
              if (saved) return { format: 'raw', relPath: saved };
            } catch {
              // Try SVG next
            }
            // Try 2: SVG vector import into native whiteboard
            try {
              const svgRel = `./media/${node.nodeToken}_wb_${idx}.svg`;
              const exp = await this.withRetry(
                jobId,
                node.nodeToken,
                `whiteboard-export-svg(${token})`,
                retryLimit,
                () =>
                  adapters.source.whiteboardExport({
                    whiteboardToken: token,
                    outputType: 'svg',
                    outputPath: svgRel,
                    cwd: stagingDir,
                    timeoutMs: ioTimeoutMs,
                  }),
                { ctrl },
              );
              const saved = await resolveSavedRelativeFile(stagingDir, svgRel, exp.savedPath);
              if (saved) return { format: 'svg', relPath: saved };
            } catch {
              // Fall back to preview PNG snapshot
            }
            return null;
          },
          downloadWhiteboard: async (token) => {
            const idx = ++mediaSeq;
            const relTarget = `./media/${node.nodeToken}_wb_${idx}`;
            const dl = await this.withRetry(jobId, node.nodeToken, `whiteboard-download(${token})`, retryLimit, () =>
              adapters.source.mediaDownload({
                token,
                type: 'whiteboard',
                outputPath: relTarget,
                cwd: stagingDir,
                timeoutMs: ioTimeoutMs,
              }),
            );
            return resolveSavedRelativeFile(stagingDir, relTarget, dl.savedPath);
          },
          exportEmbeddedSheet: async (spreadsheetToken, sheetId) =>
            exportEmbeddedSheet({
              src: adapters.source,
              spreadsheetToken,
              sheetId,
              timeoutMs: ioTimeoutMs,
              withRetry: (label, fn) => this.withRetry(jobId, node.nodeToken, label, retryLimit, fn, { ctrl }),
            }),
        });

        warnings.push(...transformed.warnings);

        // Fast-path empty docx (e.g. directory placeholder pages like "2024出版年周报"):
        // Create directly in Wiki via `wiki +node-create` to avoid `docs +create` + `wiki +move` failures.
        if (
          !transformed.hasSubPageList &&
          transformed.embeddedSheetPayloads.length === 0 &&
          transformed.rawWhiteboardPayloads.length === 0 &&
          isEmptyDocxXml(transformed.xml)
        ) {
          return {
            kind: 'empty-docx',
            coverRelPath: finalCover ?? undefined,
            warnings,
          };
        }

        // Save FULL xml (with `<sub-page-list/>` intact) for Phase 3 Wiki overwrite!
        await fs.writeFile(path.join(stagingDir, 'docs', `${node.nodeToken}.xml`), transformed.xml, 'utf8');

        // Use Drive-safe xml (`<sub-page-list/>` stripped during Drive create) for Phase 1 `docs +create`
        const createRelPath = transformed.hasSubPageList
          ? `./docs/${node.nodeToken}.create.xml`
          : `./docs/${node.nodeToken}.xml`;
        if (transformed.hasSubPageList) {
          await fs.writeFile(
            path.join(stagingDir, 'docs', `${node.nodeToken}.create.xml`),
            transformed.driveCreateXml,
            'utf8',
          );
        }

        const created = await createSem.run(() =>
          this.withRetry(
            jobId,
            node.nodeToken,
            'docs +create',
            retryLimit,
            () =>
              adapters.target.createDocxFromXml({
                xmlPath: createRelPath,
                cwd: stagingDir,
                timeoutMs: ioTimeoutMs,
              }),
            { ctrl, pacer: createPacer },
          ),
        );
        if (!created.objToken) {
          throw new Error('docs +create 未返回 document_id / obj_token');
        }
        if (created.warnings?.length) warnings.push(...created.warnings);

        // Populate newly created blank whiteboards with native raw OpenAPI node payloads!
        if (transformed.rawWhiteboardPayloads.length > 0) {
          const newWbBlocks = (created.newBlocks ?? []).filter(
            (b) => b.blockType === 'whiteboard' && b.blockToken,
          );
          for (let i = 0; i < Math.min(transformed.rawWhiteboardPayloads.length, newWbBlocks.length); i += 1) {
            const wbPayload = transformed.rawWhiteboardPayloads[i];
            const newWbToken = newWbBlocks[i].blockToken!;
            try {
              await this.withRetry(
                jobId,
                node.nodeToken,
                `whiteboard-update(${newWbToken})`,
                retryLimit,
                () =>
                  adapters.target.whiteboardUpdate({
                    whiteboardToken: newWbToken,
                    inputFormat: 'raw',
                    sourcePath: wbPayload.relPath,
                    cwd: stagingDir,
                    timeoutMs: ioTimeoutMs,
                  }),
                { ctrl },
              );
            } catch (wbErr) {
              warnings.push(
                `原生画板节点回写失败（原 token: ${wbPayload.sourceToken}）: ${formatErrorMessage(wbErr)}`,
              );
            }
          }
        }

        // Populate newly created blank embedded sheets with values, formulas, styles, borders, widths, heights & merges!
        if (transformed.embeddedSheetPayloads.length > 0) {
          let targetSheets = (created.newBlocks ?? [])
            .filter((b) => b.blockType === 'sheet' && b.blockToken)
            .map((b) => parseSheetTokenPair(b.blockToken))
            .filter((p): p is { spreadsheetToken: string; sheetId: string } => p !== null);

          if (targetSheets.length < transformed.embeddedSheetPayloads.length) {
            try {
              const refetched = await this.withRetry(
                jobId,
                node.nodeToken,
                'docs +fetch(sheet-tokens)',
                retryLimit,
                () => adapters.target.fetchDocxXml(created.objToken),
                { ctrl },
              );
              const extracted = extractSheetTagsFromXml(refetched.xml);
              if (extracted.length > targetSheets.length) {
                targetSheets = extracted;
              }
            } catch {
              // Proceed with whatever tokens we have from new_blocks
            }
          }

          if (targetSheets.length < transformed.embeddedSheetPayloads.length) {
            warnings.push(
              `内嵌电子表格目标块数量不足（预期 ${transformed.embeddedSheetPayloads.length}，实际获取到 ${targetSheets.length}）`,
            );
          }

          for (let i = 0; i < Math.min(transformed.embeddedSheetPayloads.length, targetSheets.length); i += 1) {
            const payload = transformed.embeddedSheetPayloads[i];
            const dstSheet = targetSheets[i];
            try {
              await populateEmbeddedSheet({
                dst: adapters.target,
                targetSpreadsheetToken: dstSheet.spreadsheetToken,
                targetSheetId: dstSheet.sheetId,
                snapshot: payload.snapshot,
                stagingDir,
                filePrefix: `${node.nodeToken}_sh_${i + 1}`,
                timeoutMs: ioTimeoutMs,
                withRetry: (label, fn) => this.withRetry(jobId, node.nodeToken, label, retryLimit, fn, { ctrl }),
              });
            } catch (shErr) {
              warnings.push(
                `内嵌电子表格数据回填失败（原 token: ${payload.sourceToken}）: ${formatErrorMessage(shErr)}`,
              );
            }
          }

          // Phase 3 protection: replace `<sheet type="blank"/>` placeholders in the saved XML
          // with the newly populated Org B `<sheet token="..." sheet-id="..."/>` references
          // so Phase 3 Wiki overwrite does NOT wipe out the populated sheets!
          if (transformed.hasSubPageList || transformed.unresolvedInternalLinks.length > 0) {
            let sheetIdx = 0;
            const protectedXml = transformed.xml.replace(/<sheet\s+type="blank"\s*\/>/gi, (match) => {
              const dstSheet = targetSheets[sheetIdx];
              sheetIdx += 1;
              if (!dstSheet) return match;
              return `<sheet token="${dstSheet.spreadsheetToken}" sheet-id="${dstSheet.sheetId}"/>`;
            });
            await fs.writeFile(path.join(stagingDir, 'docs', `${node.nodeToken}.xml`), protectedXml, 'utf8');
          }
        }

        if (finalCover) {
          await this.tryUploadDocxCover(jobId, node.nodeToken, created.objToken, finalCover, adapters.target, stagingDir);
        }

        return {
          kind: 'mountable-obj',
          objType: 'docx',
          targetObjToken: created.objToken,
          targetUrl: created.url,
          strategyUsed: 'xml-high-fidelity',
          warnings,
          unresolvedLinks: transformed.unresolvedInternalLinks,
          hasSubPageList: transformed.hasSubPageList,
        };
      } catch (err) {
        if (ctrl.pause || ctrl.cancel || (err instanceof Error && err.message === '__MIGRATION_ABORTED__')) {
          throw err;
        }
        if (err instanceof LarkCliError && (err.isPermissionDenied || err.isMissingScope)) {
          throw err;
        }
        const reason = formatErrorMessage(err);
        const fallbackNote = `XML 高保真写入失败（${reason}），已自动降级为 Word(.docx) 导出/导入`;
        warnings.push(fallbackNote);
        await this.log(jobId, 'warn', fallbackNote, node.nodeToken);
      }
    }

    const [exportedRelPath, coverRelPath] = await Promise.all([
      this.exportSourceFile(jobId, node, adapters.source, stagingDir, 'docx', 'docx', retryLimit, ioTimeoutMs),
      coverPromise,
    ]);
    const imported = await this.importInDrive(
      jobId,
      node,
      adapters.target,
      stagingDir,
      importMutex,
      exportedRelPath,
      'docx',
      options.docxMode === 'xml-first' ? 'word-fallback' : 'word-export',
      retryLimit,
      warnings,
      ioTimeoutMs,
    );
    if (coverRelPath && imported.targetObjToken) {
      await this.tryUploadDocxCover(jobId, node.nodeToken, imported.targetObjToken, coverRelPath, adapters.target, stagingDir);
    }
    return imported;
  }

  private async importInDrive(
    jobId: string,
    node: NodeMigrationRecord,
    dst: LarkCliAdapter,
    stagingDir: string,
    importMutex: AsyncMutex,
    exportedRelPath: string,
    importType: 'docx' | 'sheet' | 'bitable' | 'slides',
    strategyUsed: string,
    retryLimit: number,
    warnings: string[],
    ioTimeoutMs?: number,
  ): Promise<PreparedMountableObj> {
    const imp = await importMutex.runExclusive(() =>
      this.withRetry(jobId, node.nodeToken, `drive +import(${importType})`, retryLimit, () =>
        dst.driveImport({
          filePath: exportedRelPath,
          type: importType,
          name: node.title,
          cwd: stagingDir,
          timeoutMs: ioTimeoutMs,
        }),
      ),
    );

    let targetObjToken = imp.objToken || imp.token;
    if ((!imp.ready || !targetObjToken) && imp.ticket) {
      targetObjToken = await this.pollImportTask(jobId, node.nodeToken, dst, imp.ticket, retryLimit, ioTimeoutMs);
    }
    if (!targetObjToken) {
      throw new Error(`drive +import 未返回新文档 token（${node.title}）`);
    }

    return {
      kind: 'mountable-obj',
      objType: importType,
      targetObjToken,
      targetUrl: imp.url,
      strategyUsed,
      warnings,
    };
  }

  private async mountPreparedNode(
    jobId: string,
    node: NodeMigrationRecord,
    payload: PreparedPayload,
    dst: LarkCliAdapter,
    stagingDir: string,
    targetSpaceId: string,
    targetParentToken: string | undefined,
    retryLimit: number,
    ioTimeoutMs?: number,
    ctrl?: { pause: boolean; cancel: boolean; abortWaiters: Array<() => void> },
  ): Promise<{
    targetNodeToken: string;
    targetObjToken?: string;
    targetUrl?: string;
    strategyUsed: string;
    warnings: string[];
    unresolvedLinks?: string[];
    hasSubPageList?: boolean;
  }> {
    if (payload.kind === 'empty-docx') {
      const created = await this.withRetry(
        jobId,
        node.nodeToken,
        'wiki +node-create(empty-docx)',
        retryLimit,
        () =>
          dst.createNode({
            spaceId: targetSpaceId,
            parentNodeToken: targetParentToken,
            title: node.title,
            nodeType: 'origin',
            objType: 'docx',
          }),
        { ctrl },
      );
      if (payload.coverRelPath && created.objToken) {
        await this.tryUploadDocxCover(
          jobId,
          node.nodeToken,
          created.objToken,
          payload.coverRelPath,
          dst,
          stagingDir,
        );
      }
      return {
        targetNodeToken: created.nodeToken,
        targetObjToken: created.objToken,
        targetUrl: created.url,
        strategyUsed: 'wiki-empty-docx-direct',
        warnings: payload.warnings,
      };
    }

    if (payload.kind === 'mountable-obj') {
      const targetNodeToken = await this.moveObjToWikiAndPoll(
        jobId,
        node.nodeToken,
        dst,
        {
          objType: payload.objType,
          objToken: payload.targetObjToken,
          targetSpaceId,
          targetParentToken,
        },
        retryLimit,
        ioTimeoutMs,
        ctrl,
      );
      return {
        targetNodeToken,
        targetObjToken: payload.targetObjToken,
        targetUrl: payload.targetUrl,
        strategyUsed: payload.strategyUsed,
        warnings: payload.warnings,
        unresolvedLinks: payload.unresolvedLinks,
        hasSubPageList: payload.hasSubPageList,
      };
    }

    if (payload.kind === 'raw-file') {
      const uploadName = node.title || path.basename(payload.localRelPath);
      // Always upload to Drive first then `wiki +move` into targetParentToken so the returned token
      // is guaranteed to be a real Wiki `node_token` (not a Drive `file_token`), allowing child pages
      // under uploaded files to mount cleanly without code=131005.
      const uploaded = await this.withRetry(jobId, node.nodeToken, 'drive +upload', retryLimit, () =>
        dst.uploadFile({
          filePath: payload.localRelPath,
          name: uploadName,
          cwd: stagingDir,
          timeoutMs: ioTimeoutMs,
        }),
      );
      const fileToken = uploaded.fileToken || uploaded.token;
      if (!fileToken) {
        throw new Error(`文件上传到云空间后未返回 file_token（${node.title}）`);
      }
      const targetNodeToken = await this.moveObjToWikiAndPoll(
        jobId,
        node.nodeToken,
        dst,
        {
          objType: 'file',
          objToken: fileToken,
          targetSpaceId,
          targetParentToken,
        },
        retryLimit,
        ioTimeoutMs,
        ctrl,
      );
      return {
        targetNodeToken,
        targetObjToken: fileToken,
        strategyUsed: 'file-upload-and-move',
        warnings: payload.warnings,
      };
    }

    // Mindnote
    const created = await this.withRetry(jobId, node.nodeToken, 'wiki +node-create(mindnote)', retryLimit, () =>
      dst.createNode({
        spaceId: targetSpaceId,
        parentNodeToken: targetParentToken,
        title: node.title,
        nodeType: 'origin',
        objType: 'mindnote',
      }),
    );
    return {
      targetNodeToken: created.nodeToken,
      targetObjToken: created.objToken,
      strategyUsed: 'mindnote-placeholder',
      warnings: ['思维笔记受飞书开放平台限制，已创建同名节点结构，请核对并手工补充思维笔记正文'],
    };
  }

  private async runForwardLinkAndSubPageFixupPhase(
    job: MigrationJob,
    adapters: AdapterPair,
    stagingDir: string,
    ctrl: { pause: boolean; cancel: boolean },
    jobMutex: AsyncMutex,
    scanLegacyXmls: boolean,
  ): Promise<{ fixedCount: number; subPageListCount: number; linksCount: number; failedCount: number; errors: string[] }> {
    const jobId = job.jobId;
    const retryLimit = job.options.retryLimit;
    const ioTimeoutMs = resolveIoTimeoutMs(job.options);
    const concurrency = Math.max(1, Math.min(32, job.options.concurrency ?? 4));
    const tokenMap = job.tokenMapping;
    const urlMap = job.urlMapping ?? {};

    const candidates: Array<{ node: NodeMigrationRecord; rawXml: string; hasSubPage: boolean; needsLinks: boolean }> = [];

    for (const n of job.nodes) {
      if (n.status !== 'completed' || n.strategyUsed !== 'xml-high-fidelity' || !n.targetObjToken) {
        continue;
      }
      const xmlAbsPath = path.join(stagingDir, 'docs', `${n.nodeToken}.xml`);
      let rawXml: string | null = null;

      const flaggedSubPage = Boolean(n.hasSubPageList && !n.subPageListFixed);
      const flaggedLinks = Boolean(
        job.options.rewriteLinks &&
          (n.unresolvedLinks?.length ?? 0) > 0 &&
          n.unresolvedLinks!.some((tok) => Boolean(tokenMap[tok] || urlMap[tok])),
      );

      if (!flaggedSubPage && !flaggedLinks && !scanLegacyXmls) continue;

      try {
        rawXml = await fs.readFile(xmlAbsPath, 'utf8');
      } catch {
        continue;
      }

      const hasSubPageInXml = /<sub-page-list\b/i.test(rawXml);
      const hasSubPage = (flaggedSubPage || (scanLegacyXmls && hasSubPageInXml && !n.subPageListFixed));
      const linkCheck = job.options.rewriteLinks
        ? rewriteXmlInternalLinks(rawXml, tokenMap, urlMap)
        : { xml: rawXml, rewrittenLinkCount: 0, unresolvedInternalLinks: n.unresolvedLinks ?? [] };
      const needsLinks = linkCheck.rewrittenLinkCount > 0;

      if (hasSubPage || needsLinks) {
        candidates.push({ node: n, rawXml, hasSubPage, needsLinks });
      }
    }

    if (candidates.length === 0) {
      return { fixedCount: 0, subPageListCount: 0, linksCount: 0, failedCount: 0, errors: [] };
    }

    await this.log(
      jobId,
      'info',
      `进入第三阶段：并发回填 ${candidates.length} 篇文档的前向站内互链与 <sub-page-list/> 子页面列表`,
    );

    const sem = new AsyncSemaphore(concurrency);
    let fixedCount = 0;
    let subPageListCount = 0;
    let linksCount = 0;
    let failedCount = 0;
    const errors: string[] = [];

    await Promise.all(
      candidates.map((item) =>
        sem.run(async () => {
          if (ctrl.cancel || ctrl.pause) return;
          const { node, rawXml, hasSubPage } = item;
          try {
            let finalXml = rawXml.replace(/<sub-page-list\b[^>]*?(?:\/>|>[\s\S]*?<\/sub-page-list>)/gi, '<sub-page-list/>');
            const pass = job.options.rewriteLinks
              ? rewriteXmlInternalLinks(finalXml, tokenMap, urlMap)
              : { xml: finalXml, rewrittenLinkCount: 0, unresolvedInternalLinks: node.unresolvedLinks ?? [] };
            finalXml = pass.xml;

            const fixupRelPath = `./docs/${node.nodeToken}.fixup.xml`;
            await fs.writeFile(path.join(stagingDir, 'docs', `${node.nodeToken}.fixup.xml`), finalXml, 'utf8');

            await this.withRetry(jobId, node.nodeToken, 'docs +update(phase3-fixup)', retryLimit, () =>
              adapters.target.updateDocxOverwriteXml({
                doc: node.targetUrl || node.targetNodeToken || node.targetObjToken!,
                xmlPath: fixupRelPath,
                cwd: stagingDir,
                timeoutMs: ioTimeoutMs,
              }),
            );

            fixedCount += 1;
            if (hasSubPage) subPageListCount += 1;
            linksCount += pass.rewrittenLinkCount;

            await jobMutex.runExclusive(async () => {
              const updated = await this.jobStore.updateNode(jobId, node.nodeToken, {
                unresolvedLinks: pass.unresolvedInternalLinks.length > 0 ? pass.unresolvedInternalLinks : undefined,
                linksFixedCount: (node.linksFixedCount ?? 0) + pass.rewrittenLinkCount,
                ...(hasSubPage ? { hasSubPageList: true, subPageListFixed: true } : {}),
              });
              this.emit('node:updated', { jobId, node: updated.nodes.find((n) => n.nodeToken === node.nodeToken) });
            });

            const detailParts: string[] = [];
            if (hasSubPage) detailParts.push('修复子页面列表');
            if (pass.rewrittenLinkCount > 0) detailParts.push(`替换 ${pass.rewrittenLinkCount} 处前向互链`);
            await this.log(
              jobId,
              'info',
              `第三阶段回填成功: ${node.title}（${detailParts.join(' + ')}）`,
              node.nodeToken,
            );
          } catch (err) {
            const msg = formatErrorMessage(err);
            failedCount += 1;
            errors.push(`${node.title}: ${msg}`);
            await this.log(
              jobId,
              'warn',
              `第三阶段回填失败（原文档内容不受影响）${node.title}: ${msg}`,
              node.nodeToken,
            );
          }
        }),
      ),
    );

    return { fixedCount, subPageListCount, linksCount, failedCount, errors };
  }

  private async tryDownloadDocxCover(
    nodeToken: string,
    sourceDocToken: string,
    src: LarkCliAdapter,
    stagingDir: string,
  ): Promise<string | null> {
    try {
      const relOut = `./covers/${nodeToken}_cover`;
      const dl = await src.resourceDownload({
        doc: sourceDocToken,
        outputPath: relOut,
        cwd: stagingDir,
      });
      return await resolveSavedRelativeFile(stagingDir, relOut, dl.savedPath);
    } catch {
      return null;
    }
  }

  private async tryUploadDocxCover(
    jobId: string,
    nodeToken: string,
    targetDocToken: string,
    coverRelPath: string,
    dst: LarkCliAdapter,
    stagingDir: string,
  ): Promise<void> {
    try {
      await dst.resourceUpdate({
        doc: targetDocToken,
        filePath: coverRelPath,
        cwd: stagingDir,
      });
      await this.log(jobId, 'info', '已复制文档封面图', nodeToken);
    } catch {
      // Non-fatal
    }
  }

  private async exportSourceFile(
    jobId: string,
    node: NodeMigrationRecord,
    src: LarkCliAdapter,
    stagingDir: string,
    sourceDocType: string,
    fileExtension: string,
    retryLimit: number,
    ioTimeoutMs?: number,
  ): Promise<string> {
    const sourceToken = node.sourceObjToken || node.nodeToken;
    const exportDocType = node.sourceObjToken ? sourceDocType : 'wiki';
    const exportFileName = `${node.nodeToken}.${fileExtension}`;

    const exp = await this.withRetry(jobId, node.nodeToken, `drive +export(${fileExtension})`, retryLimit, () =>
      src.driveExport({
        token: sourceToken,
        docType: exportDocType,
        fileExtension,
        outputDir: './exports',
        fileName: exportFileName,
        cwd: stagingDir,
        timeoutMs: ioTimeoutMs,
      }),
    );

    let exportedRelPath: string | null = null;
    if (exp.ready) {
      exportedRelPath = await resolveSavedRelativeFile(stagingDir, `./exports/${exportFileName}`, exp.filePath);
    }

    if (!exportedRelPath && exp.ticket) {
      const fileToken = await this.pollExportTask(jobId, node.nodeToken, src, exp.ticket, sourceToken, retryLimit, ioTimeoutMs);
      await this.withRetry(jobId, node.nodeToken, 'drive +export-download', retryLimit, () =>
        src.exportDownload({
          fileToken,
          fileName: exportFileName,
          outputDir: './exports',
          cwd: stagingDir,
          timeoutMs: ioTimeoutMs,
        }),
      );
      exportedRelPath = await resolveSavedRelativeFile(stagingDir, `./exports/${exportFileName}`);
    }

    if (!exportedRelPath) {
      throw new Error(`导出文件未落盘: ./exports/${exportFileName}`);
    }
    return exportedRelPath;
  }

  private async processShortcutNode(
    job: MigrationJob,
    node: NodeMigrationRecord,
    adapters: AdapterPair,
  ): Promise<MigrationJob> {
    const jobId = job.jobId;
    const retryLimit = job.options.retryLimit;
    const mappedOrigin = node.originSourceToken ? job.tokenMapping[node.originSourceToken] : undefined;

    if (!mappedOrigin) {
      const warn = `快捷方式「${node.title}」指向的源节点（${node.originSourceToken ?? 'unknown'}）不在本次迁移范围内，已跳过`;
      await this.log(jobId, 'warn', warn, node.nodeToken);
      job = await this.jobStore.updateNode(jobId, node.nodeToken, {
        status: 'skipped',
        strategyUsed: 'shortcut-out-of-scope',
        warnings: [warn],
        completedAt: new Date().toISOString(),
      });
      this.emit('node:updated', { jobId, node: job.nodes.find((n) => n.nodeToken === node.nodeToken) });
      return job;
    }

    job = await this.jobStore.updateNode(jobId, node.nodeToken, {
      status: 'in_progress',
      attempts: (node.attempts ?? 0) + 1,
      startedAt: new Date().toISOString(),
    });
    this.emit('node:updated', { jobId, node: job.nodes.find((n) => n.nodeToken === node.nodeToken) });

    try {
      const targetParentToken = node.parentSourceToken
        ? (job.tokenMapping[node.parentSourceToken] ?? job.targetParentNodeToken)
        : job.targetParentNodeToken;
      const created = await this.withRetry(jobId, node.nodeToken, 'wiki +node-create(shortcut)', retryLimit, () =>
        adapters.target.createNode({
          spaceId: job.targetSpaceId!,
          parentNodeToken: targetParentToken,
          title: node.title,
          nodeType: 'shortcut',
          objType: node.objType === 'doc' ? 'docx' : node.objType,
          originNodeToken: mappedOrigin,
        }),
      );
      job = await this.jobStore.setTokenMapping(jobId, { [node.nodeToken]: created.nodeToken });
      job = await this.jobStore.updateNode(jobId, node.nodeToken, {
        status: 'completed',
        targetNodeToken: created.nodeToken,
        targetObjToken: created.objToken,
        strategyUsed: 'shortcut-recreated',
        completedAt: new Date().toISOString(),
      });
      this.emit('node:updated', { jobId, node: job.nodes.find((n) => n.nodeToken === node.nodeToken) });
      await this.log(jobId, 'info', `快捷方式重建成功: ${node.title} -> ${created.nodeToken}`, node.nodeToken);
      return job;
    } catch (err) {
      const msg = formatErrorMessage(err);
      job = await this.jobStore.updateNode(jobId, node.nodeToken, {
        status: 'failed',
        error: msg,
      });
      this.emit('node:updated', { jobId, node: job.nodes.find((n) => n.nodeToken === node.nodeToken) });
      await this.log(jobId, 'error', `快捷方式重建失败 ${node.title}: ${msg}`, node.nodeToken);
      return job;
    }
  }

  private async pollExportTask(
    jobId: string,
    nodeToken: string,
    src: LarkCliAdapter,
    ticket: string,
    fileToken: string,
    retryLimit: number,
    ioTimeoutMs?: number,
  ): Promise<string> {
    const maxAttempts =
      ioTimeoutMs && this.pollIntervalMs >= 100
        ? Math.max(this.maxPollAttempts, Math.ceil(ioTimeoutMs / this.pollIntervalMs))
        : this.maxPollAttempts;
    for (let i = 0; i < maxAttempts; i += 1) {
      await this.sleep(this.pollIntervalMs);
      const res = await this.withRetry(jobId, nodeToken, 'task_result(export)', retryLimit, () =>
        src.taskResult({ scenario: 'export', ticket, fileToken }),
      );
      if (res.ready && res.fileToken) return res.fileToken;
    }
    throw new Error(`导出任务轮询超时（ticket: ${ticket}）`);
  }

  private async pollImportTask(
    jobId: string,
    nodeToken: string,
    dst: LarkCliAdapter,
    ticket: string,
    retryLimit: number,
    ioTimeoutMs?: number,
  ): Promise<string> {
    const maxAttempts =
      ioTimeoutMs && this.pollIntervalMs >= 100
        ? Math.max(this.maxPollAttempts, Math.ceil(ioTimeoutMs / this.pollIntervalMs))
        : this.maxPollAttempts;
    for (let i = 0; i < maxAttempts; i += 1) {
      await this.sleep(this.pollIntervalMs);
      const res = await this.withRetry(jobId, nodeToken, 'task_result(import)', retryLimit, () =>
        dst.taskResult({ scenario: 'import', ticket }),
      );
      if (res.ready && res.token) return res.token;
    }
    throw new Error(`导入任务轮询超时（ticket: ${ticket}）`);
  }

  private async moveObjToWikiAndPoll(
    jobId: string,
    nodeToken: string,
    dst: LarkCliAdapter,
    opts: { objType: string; objToken: string; targetSpaceId: string; targetParentToken?: string },
    retryLimit: number,
    ioTimeoutMs?: number,
    ctrl?: { pause: boolean; cancel: boolean; abortWaiters: Array<() => void> },
  ): Promise<string> {
    const maxRetries = Math.max(2, retryLimit);
    let attempt = 0;
    while (true) {
      if (ctrl?.pause || ctrl?.cancel) {
        throw new Error('__MIGRATION_ABORTED__');
      }
      try {
        const moved = await this.withRetry(jobId, nodeToken, 'wiki +move', retryLimit, () =>
          dst.moveToWiki(opts),
          { ctrl },
        );
        if (moved.ready && moved.wikiToken) return moved.wikiToken;
        if (moved.taskId) {
          const maxAttempts =
            ioTimeoutMs && this.pollIntervalMs >= 100
              ? Math.max(this.maxPollAttempts, Math.ceil(ioTimeoutMs / this.pollIntervalMs))
              : this.maxPollAttempts;
          for (let i = 0; i < maxAttempts; i += 1) {
            await this.sleep(this.pollIntervalMs);
            const res = await this.withRetry(jobId, nodeToken, 'task_result(wiki_move)', retryLimit, () =>
              dst.taskResult({ scenario: 'wiki_move', taskId: moved.taskId }),
              { ctrl },
            );
            if (res.ready && res.wikiToken) return res.wikiToken;
          }
          throw new Error(`wiki +move 异步任务超时（task_id: ${moved.taskId}）`);
        }
        if (moved.wikiToken) return moved.wikiToken;
        throw new Error('wiki +move 未返回 wiki_token 或 task_id');
      } catch (err) {
        if (ctrl?.pause || ctrl?.cancel || (err instanceof Error && err.message === '__MIGRATION_ABORTED__')) {
          throw err;
        }
        if (err instanceof LarkCliError && (err.isPermissionDenied || err.isMissingScope)) {
          throw err;
        }
        attempt += 1;
        if (attempt > maxRetries) {
          throw err;
        }
        const delayMs = Math.min(10_000, this.baseRetryDelayMs * Math.pow(2, attempt - 1));
        await this.log(
          jobId,
          'warn',
          `wiki +move 遇到瞬态失败（${formatErrorMessage(err)}），${delayMs}ms 后第 ${attempt}/${maxRetries} 次重试`,
          nodeToken,
        );
        await this.sleepInterruptible(delayMs, ctrl);
      }
    }
  }
}

function isEmptyDocxXml(xml: string): boolean {
  const withoutTitle = xml.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '');
  const withoutEmptyParas = withoutTitle.replace(/<p\b[^>]*>\s*<\/p>/gi, '');
  return withoutEmptyParas.trim().length === 0;
}

function resolveIoTimeoutMs(options: MigrationJob['options']): number {
  const mins = options.timeoutMinutes ?? 10;
  return Math.max(60_000, Math.min(120, mins) * 60_000);
}

export function resolveSourceNodeUrl(
  node: NodeMigrationRecord,
  job: MigrationJob,
  fallbackSourceOrigin?: string,
): string {
  if (node.sourceUrl) return node.sourceUrl;
  const origin = (job.sourceOrigin || fallbackSourceOrigin || 'https://www.feishu.cn').replace(/\/+$/, '');
  return `${origin}/wiki/${node.nodeToken}`;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof LarkCliError) {
    const parts = [err.message];
    if (err.code) parts.push(`code=${err.code}`);
    if (err.hint) parts.push(`hint: ${err.hint}`);
    if (err.missingScopes.length > 0) parts.push(`missing_scopes: ${err.missingScopes.join(', ')}`);
    if (err.consoleUrl) parts.push(`console: ${err.consoleUrl}`);
    return parts.join(' | ');
  }
  return err instanceof Error ? err.message : String(err);
}

export function buildMigrationReport(
  job: MigrationJob,
  fallbackSourceOrigin?: string,
): ExtendedMigrationReport {
  const completedNodes = job.nodes.filter((n) => n.status === 'completed').length;
  const failedNodes = job.nodes.filter((n) => n.status === 'failed').length;
  const skippedNodes = job.nodes.filter((n) => n.status === 'skipped').length;

  const degradations = job.nodes
    .filter((n) => (n.warnings?.length ?? 0) > 0)
    .map((n) => ({
      nodeToken: n.nodeToken,
      title: n.title,
      objType: n.objType,
      sourceUrl: resolveSourceNodeUrl(n, job, fallbackSourceOrigin),
      targetUrl: n.targetUrl,
      strategyUsed: n.strategyUsed,
      warnings: n.warnings ?? [],
    }));

  const failures = job.nodes
    .filter((n) => n.status === 'failed')
    .map((n) => ({
      nodeToken: n.nodeToken,
      title: n.title,
      objType: n.objType,
      sourceUrl: resolveSourceNodeUrl(n, job, fallbackSourceOrigin),
      error: n.error ?? 'Unknown error',
    }));

  const mappings = job.nodes.map((n) => ({
    sourceNodeToken: n.nodeToken,
    sourceTitle: n.title,
    sourceUrl: resolveSourceNodeUrl(n, job, fallbackSourceOrigin),
    objType: n.objType,
    nodeType: n.nodeType,
    status: n.status,
    targetNodeToken: n.targetNodeToken,
    targetObjToken: n.targetObjToken,
    targetUrl: n.targetUrl,
  }));

  const startedAt = job.createdAt;
  const completedAt = job.updatedAt;
  const durationMs = Math.max(0, Date.parse(completedAt) - Date.parse(startedAt));

  return {
    jobId: job.jobId,
    status: job.status,
    totalNodes: job.nodes.length,
    completedNodes,
    failedNodes,
    skippedNodes,
    startedAt,
    completedAt,
    durationMs,
    errors: failures.map((f) => `${f.title}: ${f.error}`),
    warningCount: degradations.reduce((sum, d) => sum + d.warnings.length, 0),
    degradations,
    failures,
    mappings,
  };
}

function csvCell(val: string | undefined): string {
  const s = val ?? '';
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function formatMappingCsv(job: MigrationJob, fallbackSourceOrigin?: string): string {
  const header = [
    'source_node_token',
    'source_title',
    'source_url',
    'node_type',
    'obj_type',
    'status',
    'strategy_used',
    'target_node_token',
    'target_obj_token',
    'target_url',
    'owner_transferred_to',
    'warnings',
    'error',
  ].join(',');

  const rows = job.nodes.map((n) =>
    [
      csvCell(n.nodeToken),
      csvCell(n.title),
      csvCell(resolveSourceNodeUrl(n, job, fallbackSourceOrigin)),
      csvCell(n.nodeType),
      csvCell(n.objType),
      csvCell(n.status),
      csvCell(n.strategyUsed),
      csvCell(n.targetNodeToken),
      csvCell(n.targetObjToken),
      csvCell(n.targetUrl),
      csvCell(n.ownerTransferredName || n.ownerTransferredTo),
      csvCell((n.warnings ?? []).join('; ')),
      csvCell(n.error),
    ].join(','),
  );

  return `\uFEFF${[header, ...rows].join('\n')}\n`;
}
