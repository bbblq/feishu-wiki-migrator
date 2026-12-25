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
import {
  parseAttrs,
  resolveRefAttrs,
  rewriteXmlInternalLinks,
  transformDocxXml,
  type WhiteboardInnerImage,
} from './xmlTransformer';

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

  /**
   * In-place repair for degraded nodes on an already-migrated job without creating duplicates
   * or breaking Wiki child hierarchies:
   *  - Type A: completed `docx` nodes with `strategyUsed === 'word-fallback'`
   *    -> re-fetch XML, overwrite existing Org-B doc via `docs +update`, populate whiteboards/sheets natively.
   *  - Type B: completed `docx` nodes with `strategyUsed === 'xml-high-fidelity'` and `原生画板.*回写失败` warnings
   *    -> export raw whiteboard + inner images from Org A, upload to existing Org-B whiteboard token, update natively.
   */
  repairDegradedNodes(
    jobId: string,
    adapters: AdapterPair,
    opts?: { timeoutMinutes?: number },
  ): Promise<MigrationJob> {
    if (this.runningPromises.has(jobId)) {
      return Promise.reject(new Error('任务正在运行中，请等待完成或暂停后再执行原位重迁'));
    }

    const promise = this.executeRepairDegraded(jobId, adapters, opts).finally(() => {
      this.runningPromises.delete(jobId);
      this.activeControllers.delete(jobId);
    });
    this.runningPromises.set(jobId, promise);
    return promise;
  }

  private async executeRepairDegraded(
    jobId: string,
    adapters: AdapterPair,
    opts?: { timeoutMinutes?: number },
  ): Promise<MigrationJob> {
    const ctrl = { pause: false, cancel: false, abortWaiters: [] as Array<() => void> };
    this.activeControllers.set(jobId, ctrl);

    let job = await this.jobStore.getJob(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);

    const stagingDir = this.jobStore.getJobStagingDir(jobId);
    await fs.mkdir(path.join(stagingDir, 'media'), { recursive: true });
    await fs.mkdir(path.join(stagingDir, 'docs'), { recursive: true });

    const effectiveTimeoutMins = Math.max(
      1,
      Math.min(120, opts?.timeoutMinutes ?? Math.max(30, job.options.timeoutMinutes ?? 10)),
    );
    const ioTimeoutMs = effectiveTimeoutMins * 60_000;
    const retryLimit = job.options.retryLimit;
    const rewriteLinks = job.options.rewriteLinks;
    const concurrency = Math.max(1, Math.min(32, job.options.concurrency ?? 4));
    const jobMutex = new AsyncMutex();

    const WB_FAIL_RE = /原生画板.*回写失败/;
    const typeANodes = job.nodes.filter(
      (n) => n.status === 'completed' && n.objType === 'docx' && n.strategyUsed === 'word-fallback' && n.targetObjToken,
    );
    const typeBNodes = job.nodes.filter(
      (n) =>
        n.status === 'completed' &&
        n.objType === 'docx' &&
        n.strategyUsed === 'xml-high-fidelity' &&
        (n.targetObjToken || n.targetNodeToken || n.targetUrl) &&
        (n.warnings ?? []).some((w) => WB_FAIL_RE.test(w)),
    );

    const prevStatus = job.status;
    job.status = 'running';
    job = await this.jobStore.saveJob(job);
    this.emit('job:updated', { jobId, job });
    await this.log(
      jobId,
      'info',
      `开始原位重迁降级项：Word降级文档 ${typeANodes.length} 篇，原生画板修复 ${typeBNodes.length} 篇（超时 ${effectiveTimeoutMins} 分钟，并发 ${Math.min(concurrency, 4)}）`,
    );

    if (typeANodes.length === 0 && typeBNodes.length === 0) {
      await this.log(jobId, 'info', '未检测到需要原位重迁的 Word 降级文档或失败画板');
      job.status = prevStatus === 'running' ? 'completed' : prevStatus;
      job = await this.jobStore.saveJob(job);
      this.emit('job:updated', { jobId, job });
      this.emit('job:finished', { jobId, job, report: buildMigrationReport(job) });
      return job;
    }

    const tokenMap = { ...job.tokenMapping };
    const urlMap = { ...(job.urlMapping ?? {}) };
    const targetUserOpenId = await this.resolveTargetUserOpenId(adapters.target);
    const sem = new AsyncSemaphore(Math.max(1, Math.min(concurrency, 4)));

    let upgradedA = 0;
    let failedA = 0;
    let repairedB = 0;
    let failedB = 0;

    // Type A: In-place XML high-fidelity overwrite for word-fallback docx nodes
    await Promise.all(
      typeANodes.map((node) =>
        sem.run(async () => {
          if (ctrl.cancel || ctrl.pause) return;
          const targetDocRef = node.targetUrl || node.targetNodeToken || node.targetObjToken!;
          await this.log(jobId, 'info', `[原位重迁 A] 开始 XML 覆盖修复: ${node.title}`, node.nodeToken);
          try {
            const fetched = await this.withRetry(
              jobId,
              node.nodeToken,
              'docs +fetch(repair-A)',
              retryLimit,
              () => adapters.source.fetchDocxXml(node.sourceUrl || node.nodeToken),
              { ctrl },
            );

            let mediaSeq = 0;
            const wbDownloadWarnings: string[] = [];
            const transformed = await transformDocxXml({
              xml: fetched.xml,
              title: node.title,
              referenceMap: fetched.referenceMap,
              tokenMapping: tokenMap,
              urlMapping: urlMap,
              rewriteLinks,
              mediaConcurrency: Math.min(8, Math.max(2, concurrency)),
              downloadMedia: async (token, preferredName) => {
                const idx = ++mediaSeq;
                const ext = preferredName ? path.extname(preferredName) : '';
                const safeBase = preferredName
                  ? sanitizeFileSegment(path.basename(preferredName, ext), `media_${idx}`)
                  : `${node.nodeToken}_rep_m${idx}`;
                const relTarget = `./media/${node.nodeToken}_rep_${idx}_${safeBase}${ext}`;
                const dl = await this.withRetry(
                  jobId,
                  node.nodeToken,
                  `media-download(${token})`,
                  retryLimit,
                  () =>
                    adapters.source.mediaDownload({
                      token,
                      type: 'media',
                      outputPath: relTarget,
                      cwd: stagingDir,
                      timeoutMs: ioTimeoutMs,
                    }),
                  { ctrl },
                );
                return resolveSavedRelativeFile(stagingDir, relTarget, dl.savedPath);
              },
              exportWhiteboardNative: async (token) => {
                const idx = ++mediaSeq;
                const wbPayload = await this.exportRawWhiteboardPayload(
                  jobId,
                  node.nodeToken,
                  token,
                  idx,
                  adapters.source,
                  stagingDir,
                  retryLimit,
                  ioTimeoutMs,
                  ctrl,
                  wbDownloadWarnings,
                );
                if (wbPayload) return wbPayload;
                try {
                  const svgRel = `./media/${node.nodeToken}_rep_wb_${idx}.svg`;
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
                  // fall through
                }
                return null;
              },
              downloadWhiteboard: async (token) => {
                const idx = ++mediaSeq;
                const relTarget = `./media/${node.nodeToken}_rep_wb_${idx}`;
                const dl = await this.withRetry(
                  jobId,
                  node.nodeToken,
                  `whiteboard-download(${token})`,
                  retryLimit,
                  () =>
                    adapters.source.mediaDownload({
                      token,
                      type: 'whiteboard',
                      outputPath: relTarget,
                      cwd: stagingDir,
                      timeoutMs: ioTimeoutMs,
                    }),
                  { ctrl },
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

            const nextWarnings = [...wbDownloadWarnings, ...transformed.warnings];
            const repairRelPath = `./docs/${node.nodeToken}.repair.xml`;
            await fs.writeFile(path.join(stagingDir, 'docs', `${node.nodeToken}.repair.xml`), transformed.xml, 'utf8');

            await this.withRetry(
              jobId,
              node.nodeToken,
              'docs +update(repair-A)',
              retryLimit,
              () =>
                adapters.target.updateDocxOverwriteXml({
                  doc: targetDocRef,
                  xmlPath: repairRelPath,
                  cwd: stagingDir,
                  timeoutMs: ioTimeoutMs,
                }),
              { ctrl },
            );

            let savedXml = transformed.xml;
            if (transformed.rawWhiteboardPayloads.length > 0 || transformed.embeddedSheetPayloads.length > 0) {
              const refetched = await this.withRetry(
                jobId,
                node.nodeToken,
                'docs +fetch(repair-A-tokens)',
                retryLimit,
                () => adapters.target.fetchDocxXml(targetDocRef),
                { ctrl },
              );

              if (transformed.rawWhiteboardPayloads.length > 0) {
                const dstWbTokens = extractWhiteboardTokensFromXml(refetched.xml, refetched.referenceMap);
                const wbRes = await this.populateWhiteboardsOnTargetDoc({
                  jobId,
                  nodeToken: node.nodeToken,
                  payloads: transformed.rawWhiteboardPayloads,
                  targetWhiteboardTokens: dstWbTokens,
                  dst: adapters.target,
                  stagingDir,
                  retryLimit,
                  ioTimeoutMs,
                  ctrl,
                  filePrefix: `${node.nodeToken}_rep_wb`,
                  targetUserOpenId,
                });
                nextWarnings.push(...wbRes.warnings);

                let wbIdx = 0;
                savedXml = savedXml.replace(/<whiteboard\s+type="blank"\s*\/>/gi, (match) => {
                  const tok = dstWbTokens[wbIdx];
                  wbIdx += 1;
                  return tok ? `<whiteboard src="${tok}"/>` : match;
                });
              }

              if (transformed.embeddedSheetPayloads.length > 0) {
                const dstSheets = extractSheetTagsFromXml(refetched.xml);
                if (dstSheets.length < transformed.embeddedSheetPayloads.length) {
                  nextWarnings.push(
                    `内嵌电子表格目标块数量不足（预期 ${transformed.embeddedSheetPayloads.length}，实际获取到 ${dstSheets.length}）`,
                  );
                }
                for (let i = 0; i < Math.min(transformed.embeddedSheetPayloads.length, dstSheets.length); i += 1) {
                  const payload = transformed.embeddedSheetPayloads[i];
                  const dstSheet = dstSheets[i];
                  try {
                    await populateEmbeddedSheet({
                      dst: adapters.target,
                      targetSpreadsheetToken: dstSheet.spreadsheetToken,
                      targetSheetId: dstSheet.sheetId,
                      snapshot: payload.snapshot,
                      stagingDir,
                      filePrefix: `${node.nodeToken}_rep_sh_${i + 1}`,
                      timeoutMs: ioTimeoutMs,
                      withRetry: (label, fn) => this.withRetry(jobId, node.nodeToken, label, retryLimit, fn, { ctrl }),
                    });
                  } catch (shErr) {
                    nextWarnings.push(
                      `内嵌电子表格数据回填失败（原 token: ${payload.sourceToken}）: ${formatErrorMessage(shErr)}`,
                    );
                  }
                }
                let shIdx = 0;
                savedXml = savedXml.replace(/<sheet\s+type="blank"\s*\/>/gi, (match) => {
                  const dstSheet = dstSheets[shIdx];
                  shIdx += 1;
                  return dstSheet ? `<sheet token="${dstSheet.spreadsheetToken}" sheet-id="${dstSheet.sheetId}"/>` : match;
                });
              }
            }

            await fs.writeFile(path.join(stagingDir, 'docs', `${node.nodeToken}.xml`), savedXml, 'utf8');

            upgradedA += 1;
            await jobMutex.runExclusive(async () => {
              const updated = await this.jobStore.updateNode(jobId, node.nodeToken, {
                strategyUsed: 'xml-high-fidelity',
                warnings: nextWarnings.length > 0 ? nextWarnings : undefined,
                unresolvedLinks:
                  transformed.unresolvedInternalLinks.length > 0 ? transformed.unresolvedInternalLinks : undefined,
                hasSubPageList: transformed.hasSubPageList || undefined,
                subPageListFixed: transformed.hasSubPageList ? true : node.subPageListFixed,
              });
              this.emit('node:updated', { jobId, node: updated.nodes.find((n) => n.nodeToken === node.nodeToken) });
            });

            await this.log(
              jobId,
              nextWarnings.length > 0 ? 'warn' : 'info',
              `[原位重迁 A] 成功升级为 xml-high-fidelity: ${node.title}${nextWarnings.length > 0 ? `（含 ${nextWarnings.length} 条提示）` : ''}`,
              node.nodeToken,
            );
          } catch (err) {
            if (ctrl.cancel || ctrl.pause || (err instanceof Error && err.message === '__MIGRATION_ABORTED__')) return;
            failedA += 1;
            const msg = formatErrorMessage(err);
            await this.log(jobId, 'error', `[原位重迁 A] 失败 ${node.title}: ${msg}`, node.nodeToken);
          }
        }),
      ),
    );

    // Type B: In-place native whiteboard repair for xml-high-fidelity docs with failed whiteboard writes
    await Promise.all(
      typeBNodes.map((node) =>
        sem.run(async () => {
          if (ctrl.cancel || ctrl.pause) return;
          const targetDocRef = node.targetUrl || node.targetNodeToken || node.targetObjToken!;
          await this.log(jobId, 'info', `[原位重迁 B] 开始原生画板修复: ${node.title}`, node.nodeToken);
          try {
            const [srcFetched, dstFetched] = await Promise.all([
              this.withRetry(
                jobId,
                node.nodeToken,
                'docs +fetch(repair-B-src)',
                retryLimit,
                () => adapters.source.fetchDocxXml(node.sourceUrl || node.nodeToken),
                { ctrl },
              ),
              this.withRetry(
                jobId,
                node.nodeToken,
                'docs +fetch(repair-B-dst)',
                retryLimit,
                () => adapters.target.fetchDocxXml(targetDocRef),
                { ctrl },
              ),
            ]);

            const srcWbTokens = extractWhiteboardTokensFromXml(srcFetched.xml, srcFetched.referenceMap);
            const dstWbTokens = extractWhiteboardTokensFromXml(dstFetched.xml, dstFetched.referenceMap);

            if (srcWbTokens.length === 0 || dstWbTokens.length === 0) {
              failedB += 1;
              await this.log(
                jobId,
                'warn',
                `[原位重迁 B] 画板数量不匹配跳过: ${node.title}（源 ${srcWbTokens.length}，目标 ${dstWbTokens.length}）`,
                node.nodeToken,
              );
              return;
            }

            const pairCount = Math.min(srcWbTokens.length, dstWbTokens.length);
            const wbWarnings: string[] = [];
            const payloads: Array<{ sourceToken: string; relPath: string; innerImages?: WhiteboardInnerImage[] }> = [];
            const pairedDstTokens: string[] = [];

            for (let i = 0; i < pairCount; i += 1) {
              const exp = await this.exportRawWhiteboardPayload(
                jobId,
                node.nodeToken,
                srcWbTokens[i],
                i + 1,
                adapters.source,
                stagingDir,
                retryLimit,
                ioTimeoutMs,
                ctrl,
                wbWarnings,
              );
              if (!exp) {
                wbWarnings.push(`原生画板节点回写失败（原 token: ${srcWbTokens[i]}）: 源画板 raw 导出失败`);
                continue;
              }
              payloads.push({
                sourceToken: srcWbTokens[i],
                relPath: exp.relPath,
                innerImages: exp.innerImages,
              });
              pairedDstTokens.push(dstWbTokens[i]);
            }

            const wbRes = await this.populateWhiteboardsOnTargetDoc({
              jobId,
              nodeToken: node.nodeToken,
              payloads,
              targetWhiteboardTokens: pairedDstTokens,
              dst: adapters.target,
              stagingDir,
              retryLimit,
              ioTimeoutMs,
              ctrl,
              filePrefix: `${node.nodeToken}_rep_wb`,
              targetUserOpenId,
            });
            wbWarnings.push(...wbRes.warnings);

            const preservedWarnings = (node.warnings ?? []).filter(
              (w) => !WB_FAIL_RE.test(w) && !/画板内嵌图片.*失败/.test(w),
            );
            const finalWarnings = [...preservedWarnings, ...wbWarnings];

            if (wbRes.failedCount === 0 && wbWarnings.every((w) => !WB_FAIL_RE.test(w))) {
              repairedB += 1;
            } else {
              failedB += 1;
            }

            await jobMutex.runExclusive(async () => {
              const updated = await this.jobStore.updateNode(jobId, node.nodeToken, {
                warnings: finalWarnings.length > 0 ? finalWarnings : undefined,
              });
              this.emit('node:updated', { jobId, node: updated.nodes.find((n) => n.nodeToken === node.nodeToken) });
            });

            await this.log(
              jobId,
              wbWarnings.length > 0 ? 'warn' : 'info',
              `[原位重迁 B] 画板修复完成: ${node.title}（成功 ${wbRes.succeededCount}/${pairCount}${wbWarnings.length > 0 ? `，残留提示 ${wbWarnings.length}` : ''}）`,
              node.nodeToken,
            );
          } catch (err) {
            if (ctrl.cancel || ctrl.pause || (err instanceof Error && err.message === '__MIGRATION_ABORTED__')) return;
            failedB += 1;
            const msg = formatErrorMessage(err);
            await this.log(jobId, 'error', `[原位重迁 B] 失败 ${node.title}: ${msg}`, node.nodeToken);
          }
        }),
      ),
    );

    job = (await this.jobStore.getJob(jobId)) ?? job;
    if (ctrl.cancel) {
      job.status = 'cancelled';
      await this.log(jobId, 'warn', '原位重迁任务已取消');
    } else if (ctrl.pause) {
      job.status = 'paused';
      await this.log(jobId, 'info', '原位重迁任务已暂停');
    } else {
      job.status = prevStatus === 'running' ? 'completed' : prevStatus;
      await this.log(
        jobId,
        failedA + failedB > 0 ? 'warn' : 'info',
        `原位重迁完成：Word降级升级 ${upgradedA}/${typeANodes.length}（失败 ${failedA}），画板修复 ${repairedB}/${typeBNodes.length}（失败 ${failedB}）`,
      );
    }

    job = await this.jobStore.saveJob(job);
    this.emit('job:updated', { jobId, job });
    this.emit('job:finished', { jobId, job, report: buildMigrationReport(job) });
    return job;
  }

  private async exportRawWhiteboardPayload(
    jobId: string,
    nodeToken: string,
    whiteboardToken: string,
    idx: number,
    src: LarkCliAdapter,
    stagingDir: string,
    retryLimit: number,
    ioTimeoutMs: number,
    ctrl: { pause: boolean; cancel: boolean; abortWaiters: Array<() => void> },
    warnings: string[],
  ): Promise<{ format: 'raw'; relPath: string; innerImages: WhiteboardInnerImage[] } | null> {
    try {
      const rawRel = `./media/${nodeToken}_wb_${idx}.json`;
      const exp = await this.withRetry(
        jobId,
        nodeToken,
        `whiteboard-export-raw(${whiteboardToken})`,
        retryLimit,
        () =>
          src.whiteboardExport({
            whiteboardToken,
            outputType: 'raw',
            outputPath: rawRel,
            cwd: stagingDir,
            timeoutMs: ioTimeoutMs,
          }),
        { ctrl },
      );
      const saved = await resolveSavedRelativeFile(stagingDir, rawRel, exp.savedPath);
      if (!saved) return null;

      const absRaw = path.resolve(stagingDir, saved.replace(/^\.\//, ''));
      const rawText = await fs.readFile(absRaw, 'utf8');
      const imgTokens = extractWhiteboardImageTokens(rawText);
      const innerImages: WhiteboardInnerImage[] = [];

      for (let k = 0; k < imgTokens.length; k += 1) {
        const imgToken = imgTokens[k];
        const imgRelBase = `./media/${nodeToken}_wbi_${idx}_${k + 1}`;
        try {
          const dl = await this.withRetry(
            jobId,
            nodeToken,
            `whiteboard-inner-image-download(${imgToken})`,
            retryLimit,
            () =>
              src.mediaDownload({
                token: imgToken,
                type: 'media',
                outputPath: imgRelBase,
                cwd: stagingDir,
                timeoutMs: ioTimeoutMs,
              }),
            { ctrl },
          );
          const savedImgRel = await resolveSavedRelativeFile(stagingDir, imgRelBase, dl.savedPath);
          if (!savedImgRel) continue;
          const absImg = path.resolve(stagingDir, savedImgRel.replace(/^\.\//, ''));
          let finalImgRel = savedImgRel;
          if (!/\.(png|jpe?g|gif|webp|bmp)$/i.test(absImg)) {
            const buf = await fs.readFile(absImg);
            const ext = detectImageExtension(buf);
            const renamedAbs = `${absImg}${ext}`;
            await fs.rename(absImg, renamedAbs);
            finalImgRel = `${savedImgRel}${ext}`;
          }
          innerImages.push({ sourceImageToken: imgToken, localRelPath: finalImgRel });
        } catch (imgErr) {
          warnings.push(
            `画板内嵌图片下载失败（画板: ${whiteboardToken}, 图片: ${imgToken}）: ${formatErrorMessage(imgErr)}`,
          );
        }
      }

      return { format: 'raw', relPath: saved, innerImages };
    } catch {
      return null;
    }
  }

  private async populateWhiteboardsOnTargetDoc(opts: {
    jobId: string;
    nodeToken: string;
    payloads: Array<{ sourceToken: string; relPath: string; innerImages?: WhiteboardInnerImage[] }>;
    targetWhiteboardTokens: string[];
    dst: LarkCliAdapter;
    stagingDir: string;
    retryLimit: number;
    ioTimeoutMs: number;
    ctrl: { pause: boolean; cancel: boolean; abortWaiters: Array<() => void> };
    filePrefix: string;
    targetUserOpenId?: string;
  }): Promise<{ succeededCount: number; failedCount: number; warnings: string[] }> {
    const warnings: string[] = [];
    let succeededCount = 0;
    let failedCount = 0;
    const count = Math.min(opts.payloads.length, opts.targetWhiteboardTokens.length);
    if (opts.targetWhiteboardTokens.length < opts.payloads.length) {
      warnings.push(
        `原生画板目标块数量不足（预期 ${opts.payloads.length}，实际获取到 ${opts.targetWhiteboardTokens.length}）`,
      );
      failedCount += opts.payloads.length - opts.targetWhiteboardTokens.length;
    }

    for (let i = 0; i < count; i += 1) {
      const wbPayload = opts.payloads[i];
      const newWbToken = opts.targetWhiteboardTokens[i];
      try {
        const imageTokenMap: Record<string, string> = {};
        for (const img of wbPayload.innerImages ?? []) {
          try {
            const uploaded = await this.withRetry(
              opts.jobId,
              opts.nodeToken,
              `whiteboard-image-upload(${newWbToken})`,
              opts.retryLimit,
              () =>
                opts.dst.mediaUpload({
                  filePath: img.localRelPath,
                  parentType: 'whiteboard',
                  parentNode: newWbToken,
                  cwd: opts.stagingDir,
                  timeoutMs: opts.ioTimeoutMs,
                }),
              { ctrl: opts.ctrl },
            );
            imageTokenMap[img.sourceImageToken] = uploaded.fileToken;
          } catch (upErr) {
            warnings.push(
              `画板内嵌图片上传失败（原画板: ${wbPayload.sourceToken}, 原图片: ${img.sourceImageToken}）: ${formatErrorMessage(upErr)}`,
            );
          }
        }

        const absRaw = path.resolve(opts.stagingDir, wbPayload.relPath.replace(/^\.\//, ''));
        const rawText = await fs.readFile(absRaw, 'utf8');
        const readyJson = prepareWhiteboardRawJsonForTarget(rawText, imageTokenMap, opts.targetUserOpenId);
        const readyRelPath = `./media/${opts.filePrefix}_ready_${i + 1}.json`;
        await fs.writeFile(
          path.resolve(opts.stagingDir, readyRelPath.replace(/^\.\//, '')),
          readyJson,
          'utf8',
        );

        await this.withRetry(
          opts.jobId,
          opts.nodeToken,
          `whiteboard-update(${newWbToken})`,
          opts.retryLimit,
          () =>
            opts.dst.whiteboardUpdate({
              whiteboardToken: newWbToken,
              inputFormat: 'raw',
              sourcePath: readyRelPath,
              cwd: opts.stagingDir,
              timeoutMs: opts.ioTimeoutMs,
            }),
          { ctrl: opts.ctrl },
        );
        succeededCount += 1;
      } catch (wbErr) {
        failedCount += 1;
        warnings.push(
          `原生画板节点回写失败（原 token: ${wbPayload.sourceToken}）: ${formatErrorMessage(wbErr)}`,
        );
      }
    }

    return { succeededCount, failedCount, warnings };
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

  private async resolveTargetUserOpenId(dst: LarkCliAdapter): Promise<string | undefined> {
    if (typeof dst.authStatus !== 'function') return undefined;
    try {
      const auth = await dst.authStatus();
      const id = typeof auth?.openId === 'string' ? auth.openId.trim() : '';
      return id || undefined;
    } catch {
      return undefined;
    }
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
    const targetUserOpenId = await this.resolveTargetUserOpenId(adapters.target);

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
            targetUserOpenId,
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
    targetUserOpenId?: string,
  ): Promise<PreparedPayload> {
    const retryLimit = options.retryLimit;
    const ioTimeoutMs = resolveIoTimeoutMs(options);

    switch (node.objType) {
      case 'docx':
        return this.prepareDocxDualEnd(
          jobId, options, node, adapters, stagingDir, importMutex, tokenMapSnapshot, urlMapSnapshot, concurrency, ctrl, createPacer, createSem, targetUserOpenId,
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
    targetUserOpenId?: string,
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
            const rawPayload = await this.exportRawWhiteboardPayload(
              jobId,
              node.nodeToken,
              token,
              idx,
              adapters.source,
              stagingDir,
              retryLimit,
              ioTimeoutMs,
              ctrl,
              warnings,
            );
            if (rawPayload) return rawPayload;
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

        // Track Phase 3 protected XML so populated native whiteboards & embedded sheets are never wiped out.
        let phase3ProtectedXml = transformed.xml;
        let phase3NeedsWrite = false;

        // Populate newly created blank whiteboards with native editable raw OpenAPI node payloads!
        // Re-uploads every inner image to Org B's new whiteboard token (`parent_type=whiteboard`),
        // strips Org-A open_ids, and detaches invalid non-container parent_ids while preserving coordinates.
        if (transformed.rawWhiteboardPayloads.length > 0) {
          const newWbBlocks = (created.newBlocks ?? []).filter(
            (b) => b.blockType === 'whiteboard' && b.blockToken,
          );
          const wbRes = await this.populateWhiteboardsOnTargetDoc({
            jobId,
            nodeToken: node.nodeToken,
            payloads: transformed.rawWhiteboardPayloads,
            targetWhiteboardTokens: newWbBlocks.map((b) => b.blockToken!),
            dst: adapters.target,
            stagingDir,
            retryLimit,
            ioTimeoutMs,
            ctrl,
            filePrefix: `${node.nodeToken}_wb`,
            targetUserOpenId,
          });
          warnings.push(...wbRes.warnings);

          let wbIdx = 0;
          phase3ProtectedXml = phase3ProtectedXml.replace(/<whiteboard\s+type="blank"\s*\/>/gi, (match) => {
            const blk = newWbBlocks[wbIdx];
            wbIdx += 1;
            if (!blk?.blockToken) return match;
            phase3NeedsWrite = true;
            return `<whiteboard src="${blk.blockToken}"/>`;
          });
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
          // so any future Phase 3 / post-fixup overwrite does NOT wipe out the populated sheets!
          let sheetIdx = 0;
          phase3ProtectedXml = phase3ProtectedXml.replace(/<sheet\s+type="blank"\s*\/>/gi, (match) => {
            const dstSheet = targetSheets[sheetIdx];
            sheetIdx += 1;
            if (!dstSheet) return match;
            phase3NeedsWrite = true;
            return `<sheet token="${dstSheet.spreadsheetToken}" sheet-id="${dstSheet.sheetId}"/>`;
          });
        }

        if (phase3NeedsWrite) {
          await fs.writeFile(path.join(stagingDir, 'docs', `${node.nodeToken}.xml`), phase3ProtectedXml, 'utf8');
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

            const targetDocRef = node.targetUrl || node.targetNodeToken || node.targetObjToken!;
            const hasBlankSheet = /<sheet\s+type="blank"\s*\/>/i.test(finalXml);
            const hasBlankWb = /<whiteboard\s+type="blank"\s*\/>/i.test(finalXml);
            if (hasBlankSheet || hasBlankWb) {
              const liveTarget = await this.withRetry(
                jobId,
                node.nodeToken,
                'docs +fetch(phase3-protect)',
                retryLimit,
                () => adapters.target.fetchDocxXml(targetDocRef),
              );
              if (hasBlankSheet) {
                const liveSheets = extractSheetTagsFromXml(liveTarget.xml);
                let shIdx = 0;
                finalXml = finalXml.replace(/<sheet\s+type="blank"\s*\/>/gi, (match) => {
                  const dstSheet = liveSheets[shIdx];
                  shIdx += 1;
                  return dstSheet
                    ? `<sheet token="${dstSheet.spreadsheetToken}" sheet-id="${dstSheet.sheetId}"/>`
                    : match;
                });
              }
              if (hasBlankWb) {
                const liveWbs = extractWhiteboardTokensFromXml(liveTarget.xml, liveTarget.referenceMap);
                let wbIdx = 0;
                finalXml = finalXml.replace(/<whiteboard\s+type="blank"\s*\/>/gi, (match) => {
                  const tok = liveWbs[wbIdx];
                  wbIdx += 1;
                  return tok ? `<whiteboard src="${tok}"/>` : match;
                });
              }
            }

            const fixupRelPath = `./docs/${node.nodeToken}.fixup.xml`;
            await fs.writeFile(path.join(stagingDir, 'docs', `${node.nodeToken}.fixup.xml`), finalXml, 'utf8');

            await this.withRetry(jobId, node.nodeToken, 'docs +update(phase3-fixup)', retryLimit, () =>
              adapters.target.updateDocxOverwriteXml({
                doc: targetDocRef,
                xmlPath: fixupRelPath,
                cwd: stagingDir,
                timeoutMs: ioTimeoutMs,
              }),
            );

            // Persist rewritten XML back to canonical staging file so subsequent post-fixup runs are idempotent
            await fs.writeFile(path.join(stagingDir, 'docs', `${node.nodeToken}.xml`), finalXml, 'utf8');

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

const OPEN_ID_RE = /^ou_[a-f0-9]+$/i;
const BOARD_CONTAINER_TYPES = new Set(['group', 'table', 'section', 'life_line']);

export function detectImageExtension(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return '.png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg';
  }
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return '.gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return '.bmp';
  }
  return '.png';
}

export function extractWhiteboardTokensFromXml(
  xml: string,
  referenceMap?: Record<string, Record<string, Record<string, unknown>>>,
): string[] {
  const tokens: string[] = [];
  const re = /<whiteboard\b([^>]*?)(?:\/>|>([\s\S]*?)<\/whiteboard>)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const rawAttrs = parseAttrs(m[1] ?? '');
    const attrs = resolveRefAttrs(rawAttrs, ['whiteboard', 'board'], referenceMap);
    if (attrs.type === 'blank') continue;
    const token = (attrs.token || attrs.src || attrs['whiteboard-id'] || '').trim();
    if (token) tokens.push(token);
  }
  return tokens;
}

export function extractWhiteboardImageTokens(rawJsonText: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as Record<string, unknown>).nodes)) {
    return [];
  }
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const node of (parsed as { nodes: unknown[] }).nodes) {
    if (!node || typeof node !== 'object') continue;
    const n = node as Record<string, unknown>;
    if (n.type !== 'image') continue;
    const img = n.image && typeof n.image === 'object' ? (n.image as Record<string, unknown>) : null;
    const tok = typeof img?.token === 'string' ? img.token.trim() : '';
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  }
  return tokens;
}

function stripOrgAOpenIds(value: unknown, targetUserOpenId?: string): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const r = stripOrgAOpenIds(item, targetUserOpenId);
      if (r.changed) changed = true;
      return r.value;
    });
    return { value: next, changed };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const obj = value as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    let touchedUserId = false;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && OPEN_ID_RE.test(v.trim())) {
        changed = true;
        if (k === 'user_id') {
          touchedUserId = true;
          if (targetUserOpenId) {
            next[k] = targetUserOpenId;
          }
        }
        continue;
      }
      const r = stripOrgAOpenIds(v, targetUserOpenId);
      if (r.changed) changed = true;
      next[k] = r.value;
    }
    if (touchedUserId && 'show_author_info' in next) {
      next.show_author_info = false;
    }
    return { value: next, changed };
  }
  return { value, changed: false };
}

/**
 * Prepare exported Org-A OpenAPI raw whiteboard JSON for native creation in Org B:
 *  1. Rewrite every `type: "image"` node's `image.token` using `imageTokenMap` (dropping unmapped ones).
 *  2. Recursively strip Org-A `ou_...` open_ids; for `sticky_note.user_id`, substitute `targetUserOpenId`
 *     when provided (Feishu requires a valid `user_id` on sticky notes) while setting `show_author_info = false`.
 *  3. Detach children whose `parent_id` points to a non-container node (e.g. `mind_map`),
 *     converting relative `(x, y)` to canvas coordinates to avoid `code=2890002`.
 */
export function prepareWhiteboardRawJsonForTarget(
  rawJsonText: string,
  imageTokenMap: Record<string, string>,
  targetUserOpenId?: string,
): string {
  const normalizedTargetUser = targetUserOpenId?.trim() || undefined;
  const parsed = JSON.parse(rawJsonText) as { nodes?: Array<Record<string, unknown>> };
  if (!parsed || !Array.isArray(parsed.nodes)) {
    return rawJsonText;
  }

  const droppedIds = new Set<string>();
  const keptNodes: Array<Record<string, unknown>> = [];

  for (const rawNode of parsed.nodes) {
    if (!rawNode || typeof rawNode !== 'object') continue;
    const node = { ...rawNode };
    if (node.type === 'image') {
      const img = node.image && typeof node.image === 'object' ? { ...(node.image as Record<string, unknown>) } : null;
      const oldTok = typeof img?.token === 'string' ? img.token.trim() : '';
      const mappedTok = oldTok ? imageTokenMap[oldTok] : undefined;
      if (img && mappedTok) {
        img.token = mappedTok;
        node.image = img;
        keptNodes.push(node);
      } else {
        if (typeof node.id === 'string') droppedIds.add(node.id);
      }
      continue;
    }
    keptNodes.push(node);
  }

  // Strip Org-A open_ids (or rewrite sticky_note.user_id to Org-B open_id) & set show_author_info = false
  const sanitized = stripOrgAOpenIds({ ...parsed, nodes: keptNodes }, normalizedTargetUser).value as {
    nodes: Array<Record<string, unknown>>;
  };

  if (normalizedTargetUser) {
    for (const n of sanitized.nodes) {
      if (n.type === 'sticky_note') {
        const sn =
          n.sticky_note && typeof n.sticky_note === 'object'
            ? { ...(n.sticky_note as Record<string, unknown>) }
            : {};
        if (!sn.user_id) {
          sn.user_id = normalizedTargetUser;
        }
        if ('show_author_info' in sn) {
          sn.show_author_info = false;
        }
        n.sticky_note = sn;
      }
    }
  }

  // Fix invalid non-container parent_id references (e.g. image -> parent:mind_map -> code=2890002)
  const nodeById = new Map<string, Record<string, unknown>>();
  for (const n of sanitized.nodes) {
    if (typeof n.id === 'string') {
      nodeById.set(n.id, n);
    }
    if (droppedIds.size > 0 && Array.isArray(n.children)) {
      n.children = n.children.filter((cid) => typeof cid === 'string' && !droppedIds.has(cid));
    }
  }

  for (const n of sanitized.nodes) {
    const pid = typeof n.parent_id === 'string' ? n.parent_id : '';
    if (!pid) continue;
    const parent = nodeById.get(pid);
    if (!parent || !BOARD_CONTAINER_TYPES.has(String(parent.type ?? ''))) {
      if (parent) {
        const px = typeof parent.x === 'number' ? parent.x : 0;
        const py = typeof parent.y === 'number' ? parent.y : 0;
        const cx = typeof n.x === 'number' ? n.x : 0;
        const cy = typeof n.y === 'number' ? n.y : 0;
        n.x = cx + px;
        n.y = cy + py;
        if (Array.isArray(parent.children) && typeof n.id === 'string') {
          parent.children = parent.children.filter((cid) => cid !== n.id);
        }
      }
      delete n.parent_id;
    }
  }

  return JSON.stringify(sanitized);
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
