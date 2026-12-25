/**
 * Express REST API + SSE event stream for Feishu Wiki Migrator.
 */

import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import QRCode from 'qrcode';
import type { Brand, MigrationOptions, OrgConfig } from '../../shared/types';
import { AuthSessionManager } from './auth/authManager';
import { MigrationEngine, buildMigrationReport, formatMappingCsv } from './engine/migrator';
import { buildOwnerTransferPlan, executeOwnerTransfer, type OwnerProgressState } from './engine/ownerTransfer';
import { resolveTargetLocation, scanWikiTree } from './engine/scanner';
import { LarkCliAdapter, LarkCliError, resolveLarkCliCommand } from './lark/cliAdapter';
import { ConfigStore, type OrgSide } from './store/configStore';
import { JobStore } from './store/jobStore';

const RECOMMENDED_SOURCE_SCOPES = [
  'wiki:wiki:readonly',
  'wiki:space:read',
  'wiki:space:retrieve',
  'wiki:node:read',
  'wiki:node:retrieve',
  'docx:document:readonly',
  'docs:document.content:read',
  'docs:document.media:download',
  'docs:document:export',
  'drive:file:download',
  'drive:drive:readonly',
  'sheets:spreadsheet:read',
  'sheets:spreadsheet.meta:read',
  'contact:user.base:readonly',
  'contact:user:search',
  'board:whiteboard:node:read',
  'offline_access',
];

const RECOMMENDED_TARGET_SCOPES = [
  'wiki:wiki',
  'wiki:space:read',
  'wiki:space:retrieve',
  'wiki:node:read',
  'wiki:node:retrieve',
  'wiki:node:create',
  'wiki:node:move',
  'docx:document',
  'docx:document:create',
  'docx:document:write_only',
  'docs:document.media:upload',
  'docs:document:import',
  'docs:permission.member:transfer',
  'drive:file:upload',
  'drive:drive',
  'sheets:spreadsheet:create',
  'sheets:spreadsheet:read',
  'sheets:spreadsheet:write_only',
  'sheets:spreadsheet.meta:read',
  'sheets:spreadsheet.meta:write_only',
  'space:document:move',
  'contact:user:search',
  'board:whiteboard:node:create',
  'offline_access',
];

function buildScopeApplyUrl(brand: Brand, appId: string, scopes: string[]): string {
  const host = brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  const params = new URLSearchParams({
    clientID: appId,
    scopes: scopes.join(','),
  });
  return `${host}/page/scope-apply?${params.toString()}`;
}

export interface AppDependencies {
  configStore?: ConfigStore;
  jobStore?: JobStore;
  engine?: MigrationEngine;
  authManager?: AuthSessionManager;
  adapterFactory?: (org: OrgConfig) => LarkCliAdapter;
  clientDistDir?: string;
}

const ConfigureOrgSchema = z.object({
  brand: z.enum(['feishu', 'lark']).default('feishu'),
  appId: z.string().trim().min(1, '请填写 App ID'),
  appSecret: z.string().trim().optional(),
  identityMode: z.enum(['user', 'bot']).default('user'),
  profileName: z.string().trim().min(1).optional(),
});

const ScanWikiSchema = z.object({
  sourceInput: z.string().trim().min(1, '请填写源组织 Wiki 链接或空间 ID'),
  targetInput: z.string().trim().min(1, '请填写目标组织 Wiki 位置链接或空间 ID'),
  scanEntireSpace: z.boolean().optional(),
  options: z
    .object({
      docxMode: z.enum(['xml-first', 'word-export']).optional(),
      copyCovers: z.boolean().optional(),
      rewriteLinks: z.boolean().optional(),
      retryLimit: z.number().int().min(0).max(10).optional(),
      concurrency: z.number().int().min(1).max(32).optional(),
      timeoutMinutes: z.number().int().min(1).max(120).optional(),
    })
    .optional(),
});

const UpdateSelectionSchema = z.object({
  selectedTokens: z.array(z.string()).optional(),
  options: z
    .object({
      docxMode: z.enum(['xml-first', 'word-export']).optional(),
      copyCovers: z.boolean().optional(),
      rewriteLinks: z.boolean().optional(),
      retryLimit: z.number().int().min(0).max(10).optional(),
      concurrency: z.number().int().min(1).max(32).optional(),
      timeoutMinutes: z.number().int().min(1).max(120).optional(),
    })
    .optional(),
});

function extractOrigin(raw?: string): string | undefined {
  if (!raw || !/^https?:\/\//i.test(raw)) return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

function parseSide(raw: string): OrgSide {
  if (raw === 'source' || raw === 'target') return raw;
  throw new HttpError(400, `无效的组织标识: ${raw}（应为 source 或 target）`);
}

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

function asyncHandler(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void fn(req, res).catch(next);
  };
}

export function createApp(deps: AppDependencies = {}): {
  app: Express;
  configStore: ConfigStore;
  jobStore: JobStore;
  engine: MigrationEngine;
  authManager: AuthSessionManager;
} {
  const dataDir = path.resolve(process.cwd(), 'data');
  const configStore = deps.configStore ?? new ConfigStore({ baseDir: dataDir });
  const jobStore = deps.jobStore ?? new JobStore({ baseDir: dataDir });
  const engine = deps.engine ?? new MigrationEngine({ jobStore });
  const authManager = deps.authManager ?? new AuthSessionManager();
  const ownerProgressMap = new Map<string, OwnerProgressState>();
  const makeAdapter =
    deps.adapterFactory ??
    ((org: OrgConfig) =>
      new LarkCliAdapter({
        profileName: org.profileName,
        brand: org.brand,
        identityMode: org.identityMode,
      }));

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '2mb' }));

  const getConfiguredAdapter = async (side: OrgSide): Promise<{ org: OrgConfig; adapter: LarkCliAdapter }> => {
    const cfg = await configStore.load();
    const org = cfg[side];
    if (!org.configured || !org.appId) {
      throw new HttpError(400, `${side === 'source' ? '源组织 (A)' : '目标组织 (B)'} 尚未配置 AppID 与 AppSecret`);
    }
    return { org, adapter: makeAdapter(org) };
  };

  // --- Health & Config -------------------------------------------------------

  app.get(
    '/api/health',
    asyncHandler(async (_req, res) => {
      const resolved = resolveLarkCliCommand();
      res.json({
        ok: true,
        larkCliCommand: [resolved.command, ...resolved.prefixArgs].join(' '),
        timestamp: new Date().toISOString(),
      });
    }),
  );

  app.get(
    '/api/config',
    asyncHandler(async (_req, res) => {
      const config = await configStore.load();
      res.json({
        ok: true,
        config,
        sessions: {
          source: authManager.getSession('source'),
          target: authManager.getSession('target'),
        },
      });
    }),
  );

  // --- Org Configuration & Auth ---------------------------------------------

  app.post(
    '/api/org/:side/configure',
    asyncHandler(async (req, res) => {
      const side = parseSide(req.params.side);
      const body = ConfigureOrgSchema.parse(req.body);
      const currentCfg = await configStore.load();
      const profileName =
        body.profileName || currentCfg[side].profileName || (side === 'source' ? 'wiki-migrator-src' : 'wiki-migrator-dst');

      const nextOrg: OrgConfig = {
        brand: body.brand,
        appId: body.appId,
        profileName,
        identityMode: body.identityMode,
        configured: currentCfg[side].configured,
      };

      const adapter = makeAdapter(nextOrg);

      // Only invoke config init when appSecret is supplied (or first time setup)
      if (body.appSecret && body.appSecret.length > 0) {
        await adapter.configInit({
          profileName,
          appId: body.appId,
          appSecret: body.appSecret,
          brand: body.brand,
        });
        nextOrg.configured = true;
      } else if (!currentCfg[side].configured) {
        throw new HttpError(400, '首次配置必须填写 App Secret');
      }

      const savedConfig = await configStore.patchOrg(side, nextOrg);
      res.json({
        ok: true,
        side,
        org: savedConfig[side],
        config: savedConfig,
      });
    }),
  );

  app.get(
    '/api/org/:side/auth/status',
    asyncHandler(async (req, res) => {
      const side = parseSide(req.params.side);
      const cfg = await configStore.load();
      const org = cfg[side];
      const session = authManager.getSession(side);

      if (!org.configured || !org.appId) {
        res.json({
          ok: true,
          side,
          configured: false,
          identityMode: org.identityMode,
          verified: false,
          session,
        });
        return;
      }

      const adapter = makeAdapter(org);

      if (org.identityMode === 'bot') {
        const batchApplyUrl = buildScopeApplyUrl(
          org.brand,
          org.appId,
          side === 'source' ? RECOMMENDED_SOURCE_SCOPES : RECOMMENDED_TARGET_SCOPES,
        );
        try {
          const spaces = await adapter.listSpaces();
          res.json({
            ok: true,
            side,
            configured: true,
            identityMode: 'bot',
            verified: true,
            botSpaceCount: spaces.length,
            batchApplyUrl,
            authState: {
              profileName: org.profileName,
              brand: org.brand,
              identity: 'bot',
              verified: true,
              scopes: [],
            },
            session,
          });
        } catch (err) {
          const errorInfo = extractCliErrorInfo(err);
          const scopeUrl =
            errorInfo.consoleUrl ||
            (errorInfo.missingScopes?.length
              ? buildScopeApplyUrl(org.brand, org.appId, errorInfo.missingScopes)
              : batchApplyUrl);
          const scopeQrDataUrl = await QRCode.toDataURL(scopeUrl, {
            margin: 1,
            width: 220,
            color: { dark: '#1C1C1A', light: '#F7F6F2' },
          }).catch(() => undefined);
          res.json({
            ok: true,
            side,
            configured: true,
            identityMode: 'bot',
            verified: false,
            error: errorInfo.message,
            errorDetails: {
              ...errorInfo,
              consoleUrl: scopeUrl,
              batchApplyUrl,
              scopeQrDataUrl,
            },
            session,
          });
        }
        return;
      }

      // User OAuth mode
      const batchApplyUrl = buildScopeApplyUrl(
        org.brand,
        org.appId,
        side === 'source' ? RECOMMENDED_SOURCE_SCOPES : RECOMMENDED_TARGET_SCOPES,
      );
      try {
        const authState = await adapter.authStatus();
        res.json({
          ok: true,
          side,
          configured: true,
          identityMode: 'user',
          verified: authState.verified,
          batchApplyUrl,
          authState,
          session,
        });
      } catch (err) {
        const errorInfo = extractCliErrorInfo(err);
        res.json({
          ok: true,
          side,
          configured: true,
          identityMode: 'user',
          verified: false,
          batchApplyUrl,
          error: errorInfo.message,
          errorDetails: {
            ...errorInfo,
            batchApplyUrl,
          },
          session,
        });
      }
    }),
  );

  app.post(
    '/api/org/:side/auth/start',
    asyncHandler(async (req, res) => {
      const side = parseSide(req.params.side);
      const cfg = await configStore.load();
      let org = cfg[side];
      if (!org.configured || !org.appId) {
        throw new HttpError(400, `${side === 'source' ? '源组织 (A)' : '目标组织 (B)'} 尚未配置 AppID 与 AppSecret`);
      }
      // If user clicks "扫码授权" directly after toggling UI to User mode, sync identityMode automatically
      if (org.identityMode !== 'user') {
        const updated = await configStore.patchOrg(side, { identityMode: 'user' });
        org = updated[side];
      }
      const adapter = makeAdapter(org);
      const session = await authManager.startDeviceFlow(side, adapter);
      res.json({ ok: true, session });
    }),
  );

  app.post(
    '/api/org/:side/auth/logout',
    asyncHandler(async (req, res) => {
      const side = parseSide(req.params.side);
      const { adapter } = await getConfiguredAdapter(side);
      await adapter.authLogout();
      authManager.clearSession(side);
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/org/:side/spaces',
    asyncHandler(async (req, res) => {
      const side = parseSide(req.params.side);
      const { org, adapter } = await getConfiguredAdapter(side);
      const spaces = await adapter.listSpaces();
      res.json({
        ok: true,
        side,
        identityMode: org.identityMode,
        spaces,
      });
    }),
  );

  app.post(
    '/api/org/:side/users/search',
    asyncHandler(async (req, res) => {
      const side = parseSide(req.params.side);
      const query = String(req.body?.query ?? '').trim();
      if (!query) throw new HttpError(400, '请输入搜索关键词（姓名或邮箱）');
      const { adapter } = await getConfiguredAdapter(side);
      const users = await adapter.searchUsers({ query, excludeExternal: true, pageSize: 20 });
      res.json({
        ok: true,
        users: users.filter((u) => !u.isCrossTenant),
      });
    }),
  );

  // --- Wiki Scan & Job Creation ---------------------------------------------

  app.post(
    '/api/wiki/scan',
    asyncHandler(async (req, res) => {
      const body = ScanWikiSchema.parse(req.body);
      const { adapter: srcAdapter } = await getConfiguredAdapter('source');
      const { adapter: dstAdapter } = await getConfiguredAdapter('target');

      await configStore.patchUrls({
        lastSourceUrl: body.sourceInput,
        lastTargetUrl: body.targetInput,
      });

      const [scanResult, targetLocation] = await Promise.all([
        scanWikiTree(srcAdapter, body.sourceInput, { scanEntireSpace: body.scanEntireSpace }),
        resolveTargetLocation(dstAdapter, body.targetInput),
      ]);

      const sourceOrigin = extractOrigin(body.sourceInput);
      const targetOrigin = extractOrigin(body.targetInput);
      const enrichedNodes = scanResult.nodes.map((n) => ({
        ...n,
        sourceUrl: n.sourceUrl ?? (sourceOrigin ? `${sourceOrigin}/wiki/${n.nodeToken}` : undefined),
      }));

      const job = await jobStore.createJob(body.options as Partial<MigrationOptions>, {
        sourceSpaceId: scanResult.sourceSpaceId,
        sourceSpaceName: scanResult.sourceSpaceName ?? scanResult.rootTitle,
        sourceRootNodeToken: scanResult.sourceRootNodeToken,
        sourceOrigin,
        rootNodeToken: scanResult.sourceRootNodeToken,
        targetSpaceId: targetLocation.targetSpaceId,
        targetSpaceName: targetLocation.label,
        targetParentNodeToken: targetLocation.targetParentNodeToken,
        targetOrigin,
        nodes: enrichedNodes,
      });

      res.json({
        ok: true,
        job,
        stats: scanResult.stats,
        targetLocation,
      });
    }),
  );

  // --- Jobs CRUD & Lifecycle Control ----------------------------------------

  app.get(
    '/api/jobs',
    asyncHandler(async (_req, res) => {
      const jobs = await jobStore.listJobs();
      res.json({
        ok: true,
        jobs: jobs.map((j) => {
          const isRun = engine.isRunning(j.jobId);
          return {
            ...j,
            status: !isRun && j.status === 'running' ? 'paused' : j.status,
            running: isRun,
          };
        }),
      });
    }),
  );

  app.get(
    '/api/jobs/:jobId',
    asyncHandler(async (req, res) => {
      const job = await jobStore.getJob(req.params.jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${req.params.jobId}`);
      const isRun = engine.isRunning(job.jobId);
      if (!isRun && job.status === 'running') {
        job.status = 'paused';
      }
      const logs = await jobStore.getLogs(job.jobId);
      const fallbackSourceOrigin = extractOrigin((await configStore.load()).lastSourceUrl);
      res.json({
        ok: true,
        job,
        logs,
        running: isRun,
        report: buildMigrationReport(job, fallbackSourceOrigin),
      });
    }),
  );

  app.patch(
    '/api/jobs/:jobId/selection',
    asyncHandler(async (req, res) => {
      const job = await jobStore.getJob(req.params.jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${req.params.jobId}`);
      if (engine.isRunning(job.jobId)) {
        throw new HttpError(409, '任务正在运行中，请先暂停再修改选项');
      }
      const body = UpdateSelectionSchema.parse(req.body);
      if (body.selectedTokens) {
        const selectedSet = new Set(body.selectedTokens);
        for (const node of job.nodes) {
          node.selected = selectedSet.has(node.nodeToken);
        }
      }
      if (body.options) {
        job.options = { ...job.options, ...body.options };
      }
      const saved = await jobStore.saveJob(job);
      res.json({ ok: true, job: saved });
    }),
  );

  app.post(
    '/api/jobs/:jobId/start',
    asyncHandler(async (req, res) => {
      const job = await jobStore.getJob(req.params.jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${req.params.jobId}`);
      const { adapter: source } = await getConfiguredAdapter('source');
      const { adapter: target } = await getConfiguredAdapter('target');

      // Fire and forget in background; client tracks via SSE / polling
      void engine.run(job.jobId, { source, target }).catch(() => undefined);
      res.json({ ok: true, jobId: job.jobId, started: true });
    }),
  );

  app.post(
    '/api/jobs/:jobId/pause',
    asyncHandler(async (req, res) => {
      const paused = engine.pause(req.params.jobId);
      res.json({ ok: true, paused });
    }),
  );

  app.post(
    '/api/jobs/:jobId/cancel',
    asyncHandler(async (req, res) => {
      const cancelled = engine.cancel(req.params.jobId);
      res.json({ ok: true, cancelled });
    }),
  );

  app.post(
    '/api/jobs/:jobId/retry-failed',
    asyncHandler(async (req, res) => {
      const job = await jobStore.getJob(req.params.jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${req.params.jobId}`);
      const { adapter: source } = await getConfiguredAdapter('source');
      const { adapter: target } = await getConfiguredAdapter('target');

      void engine.retryFailed(job.jobId, { source, target }).catch(() => undefined);
      res.json({ ok: true, jobId: job.jobId, retrying: true });
    }),
  );

  // --- Phase 3 Post-Fixup (Sub-page list + Forward Links) -------------------

  app.post(
    '/api/jobs/:jobId/post-fixup',
    asyncHandler(async (req, res) => {
      const job = await jobStore.getJob(req.params.jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${req.params.jobId}`);
      const { adapter: source } = await getConfiguredAdapter('source');
      const { adapter: target } = await getConfiguredAdapter('target');
      const result = await engine.runPostFixup(job.jobId, { source, target });
      res.json({ ok: true, ...result });
    }),
  );

  // --- In-Place Repair for Degraded Docs & Whiteboards ----------------------

  app.post(
    '/api/jobs/:jobId/repair-degraded',
    asyncHandler(async (req, res) => {
      const job = await jobStore.getJob(req.params.jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${req.params.jobId}`);
      if (engine.isRunning(job.jobId)) {
        throw new HttpError(409, '任务正在运行中，请等待完成或暂停后再执行原位重迁');
      }
      const rawTimeout = Number(req.body?.timeoutMinutes);
      const timeoutMinutes = Number.isFinite(rawTimeout)
        ? Math.max(1, Math.min(120, Math.round(rawTimeout)))
        : Math.max(30, job.options.timeoutMinutes ?? 10);
      const { adapter: source } = await getConfiguredAdapter('source');
      const { adapter: target } = await getConfiguredAdapter('target');

      void engine.repairDegradedNodes(job.jobId, { source, target }, { timeoutMinutes }).catch(() => undefined);
      res.json({ ok: true, jobId: job.jobId, repairing: true, timeoutMinutes });
    }),
  );

  // --- Owner Matching & Batch Owner Transfer --------------------------------

  app.get(
    '/api/jobs/:jobId/owner-progress',
    asyncHandler(async (req, res) => {
      const progress = ownerProgressMap.get(req.params.jobId) ?? {
        phase: 'idle',
        processed: 0,
        total: 0,
        succeeded: 0,
        failed: 0,
        message: '',
        updatedAt: new Date().toISOString(),
      };
      res.json({ ok: true, progress });
    }),
  );

  app.post(
    '/api/jobs/:jobId/owner-plan',
    asyncHandler(async (req, res) => {
      const job = await jobStore.getJob(req.params.jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${req.params.jobId}`);
      const { adapter: srcAdapter } = await getConfiguredAdapter('source');
      const { adapter: dstAdapter } = await getConfiguredAdapter('target');
      const fallbackUser = req.body?.fallbackUser;
      try {
        const plan = await buildOwnerTransferPlan({
          job,
          jobStore,
          srcAdapter,
          dstAdapter,
          fallbackUser,
          concurrency: job.options.concurrency,
          onProgress: (state) => ownerProgressMap.set(job.jobId, state),
        });
        res.json({ ok: true, plan });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ownerProgressMap.set(job.jobId, {
          phase: 'error',
          processed: 0,
          total: 0,
          succeeded: 0,
          failed: 0,
          message: msg,
          updatedAt: new Date().toISOString(),
        });
        throw err;
      }
    }),
  );

  app.post(
    '/api/jobs/:jobId/transfer-owners',
    asyncHandler(async (req, res) => {
      const job = await jobStore.getJob(req.params.jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${req.params.jobId}`);
      const { adapter: dstAdapter } = await getConfiguredAdapter('target');
      const personMapping = (req.body?.personMapping ?? {}) as Record<
        string,
        { targetOpenId: string; targetName?: string }
      >;
      const fallbackOpenId =
        typeof req.body?.fallbackOpenId === 'string' ? req.body.fallbackOpenId.trim() : undefined;
      const fallbackName =
        typeof req.body?.fallbackName === 'string' ? req.body.fallbackName.trim() : undefined;
      const concurrency = Number(req.body?.concurrency ?? job.options.concurrency ?? 4);

      try {
        const result = await executeOwnerTransfer({
          job,
          jobStore,
          dstAdapter,
          personMapping,
          fallbackOpenId,
          fallbackName,
          concurrency,
          onProgress: (state) => ownerProgressMap.set(job.jobId, state),
        });
        const latestJob = await jobStore.getJob(job.jobId);
        res.json({ ok: true, result, job: latestJob });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ownerProgressMap.set(job.jobId, {
          phase: 'error',
          processed: 0,
          total: 0,
          succeeded: 0,
          failed: 0,
          message: msg,
          updatedAt: new Date().toISOString(),
        });
        throw err;
      }
    }),
  );

  // --- Reports ---------------------------------------------------------------

  app.get(
    '/api/jobs/:jobId/report',
    asyncHandler(async (req, res) => {
      const job = await jobStore.getJob(req.params.jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${req.params.jobId}`);
      const fallbackSourceOrigin = extractOrigin((await configStore.load()).lastSourceUrl);
      res.json({ ok: true, report: buildMigrationReport(job, fallbackSourceOrigin) });
    }),
  );

  app.get(
    '/api/jobs/:jobId/report.csv',
    asyncHandler(async (req, res) => {
      const job = await jobStore.getJob(req.params.jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${req.params.jobId}`);
      const fallbackSourceOrigin = extractOrigin((await configStore.load()).lastSourceUrl);
      const csv = formatMappingCsv(job, fallbackSourceOrigin);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="wiki-migration-${job.jobId}.csv"`);
      res.send(csv);
    }),
  );

  // --- SSE Live Progress Stream ---------------------------------------------

  app.get(
    '/api/jobs/:jobId/events',
    asyncHandler(async (req, res) => {
      const jobId = req.params.jobId;
      const job = await jobStore.getJob(jobId);
      if (!job) throw new HttpError(404, `未找到任务: ${jobId}`);

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const sendEvent = (event: string, data: unknown) => {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      const logs = await jobStore.getLogs(jobId);
      const isRun = engine.isRunning(jobId);
      if (!isRun && job.status === 'running') {
        job.status = 'paused';
      }
      const fallbackSourceOrigin = extractOrigin((await configStore.load()).lastSourceUrl);
      sendEvent('snapshot', {
        job,
        logs,
        running: isRun,
        report: buildMigrationReport(job, fallbackSourceOrigin),
      });

      const onJobUpdated = (payload: { jobId: string; job: unknown }) => {
        if (payload.jobId === jobId) sendEvent('job:updated', payload);
      };
      const onNodeUpdated = (payload: { jobId: string; node: unknown }) => {
        if (payload.jobId === jobId) sendEvent('node:updated', payload);
      };
      const onLogAppended = (payload: { jobId: string; entry: unknown }) => {
        if (payload.jobId === jobId) sendEvent('log:appended', payload);
      };
      const onJobFinished = (payload: { jobId: string; job: unknown; report: unknown }) => {
        if (payload.jobId === jobId) sendEvent('job:finished', payload);
      };

      engine.on('job:updated', onJobUpdated);
      engine.on('node:updated', onNodeUpdated);
      engine.on('log:appended', onLogAppended);
      engine.on('job:finished', onJobFinished);

      const keepAlive = setInterval(() => {
        res.write(': ping\n\n');
      }, 15_000);

      req.on('close', () => {
        clearInterval(keepAlive);
        engine.off('job:updated', onJobUpdated);
        engine.off('node:updated', onNodeUpdated);
        engine.off('log:appended', onLogAppended);
        engine.off('job:finished', onJobFinished);
      });
    }),
  );

  // --- Serve built client SPA in production ---------------------------------

  const clientDistDir = deps.clientDistDir ?? path.resolve(process.cwd(), '../client/dist');
  if (existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(clientDistDir, 'index.html'));
    });
  }

  // --- Unified Error Handler -------------------------------------------------

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ ok: false, error: err.message, details: err.details });
      return;
    }
    if (err instanceof z.ZodError) {
      res.status(400).json({
        ok: false,
        error: err.issues.map((i) => i.message).join('; '),
        issues: err.issues,
      });
      return;
    }
    if (err instanceof LarkCliError) {
      res.status(502).json({
        ok: false,
        error: err.message,
        details: extractCliErrorInfo(err),
      });
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: msg });
  });

  return { app, configStore, jobStore, engine, authManager };
}

function extractCliErrorInfo(err: unknown): {
  message: string;
  code?: string;
  hint?: string;
  missingScopes?: string[];
  consoleUrl?: string;
} {
  if (err instanceof LarkCliError) {
    return {
      message: err.message,
      code: err.code,
      hint: err.hint,
      missingScopes: err.missingScopes.length > 0 ? err.missingScopes : undefined,
      consoleUrl: err.consoleUrl,
    };
  }
  return { message: err instanceof Error ? err.message : String(err) };
}
