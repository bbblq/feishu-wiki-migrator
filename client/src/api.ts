import type {
  AppConfig,
  AuthState,
  Brand,
  ContactUser,
  IdentityMode,
  MigrationJob,
  MigrationLogEntry,
  MigrationOptions,
  OwnerTransferPlan,
  WikiSpace,
} from '../../shared/types';

export type OrgSide = 'source' | 'target';

export interface AuthSessionSnapshot {
  side: OrgSide;
  status: 'idle' | 'pending' | 'authorized' | 'failed';
  deviceCode?: string;
  verificationUrl?: string;
  qrDataUrl?: string;
  authState?: AuthState;
  error?: string;
  startedAt?: string;
  updatedAt: string;
}

export interface OrgAuthStatusResponse {
  ok: boolean;
  side: OrgSide;
  configured: boolean;
  identityMode: IdentityMode;
  verified: boolean;
  botSpaceCount?: number;
  batchApplyUrl?: string;
  authState?: AuthState;
  error?: string;
  errorDetails?: {
    message: string;
    code?: string;
    hint?: string;
    missingScopes?: string[];
    consoleUrl?: string;
    batchApplyUrl?: string;
    scopeQrDataUrl?: string;
  };
  session: AuthSessionSnapshot;
}

export interface ScanStats {
  total: number;
  originCount: number;
  shortcutCount: number;
  byObjType: Record<string, number>;
}

export interface OwnerProgressState {
  phase: 'idle' | 'scanning_owners' | 'matching_users' | 'transferring' | 'done' | 'error';
  processed: number;
  total: number;
  succeeded: number;
  failed: number;
  message: string;
  updatedAt: string;
}

export interface ExtendedMigrationReport {
  jobId: string;
  status: string;
  totalNodes: number;
  completedNodes: number;
  failedNodes: number;
  skippedNodes: number;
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

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || data.ok === false) {
    const details = data.details as Record<string, unknown> | undefined;
    const parts = [String(data.error ?? `HTTP ${res.status}`)];
    if (details?.hint) parts.push(String(details.hint));
    if (details?.consoleUrl) parts.push(`权限后台: ${String(details.consoleUrl)}`);
    throw new Error(parts.join(' — '));
  }
  return data as T;
}

export const api = {
  getConfig: () =>
    apiFetch<{ ok: true; config: AppConfig; sessions: Record<OrgSide, AuthSessionSnapshot> }>('/api/config'),

  configureOrg: (
    side: OrgSide,
    payload: { brand: Brand; appId: string; appSecret?: string; identityMode: IdentityMode },
  ) =>
    apiFetch<{ ok: true; config: AppConfig }>(`/api/org/${side}/configure`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getAuthStatus: (side: OrgSide) => apiFetch<OrgAuthStatusResponse>(`/api/org/${side}/auth/status`),

  startAuth: (side: OrgSide) =>
    apiFetch<{ ok: true; session: AuthSessionSnapshot }>(`/api/org/${side}/auth/start`, {
      method: 'POST',
    }),

  logoutAuth: (side: OrgSide) =>
    apiFetch<{ ok: true }>(`/api/org/${side}/auth/logout`, {
      method: 'POST',
    }),

  listSpaces: (side: OrgSide) =>
    apiFetch<{ ok: true; spaces: WikiSpace[] }>(`/api/org/${side}/spaces`),

  scanWiki: (payload: {
    sourceInput: string;
    targetInput: string;
    scanEntireSpace?: boolean;
    options?: Partial<MigrationOptions>;
  }) =>
    apiFetch<{
      ok: true;
      job: MigrationJob;
      stats: ScanStats;
      targetLocation: { targetSpaceId: string; targetParentNodeToken?: string; label: string };
    }>('/api/wiki/scan', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listJobs: () =>
    apiFetch<{ ok: true; jobs: Array<MigrationJob & { running: boolean }> }>('/api/jobs'),

  getJob: (jobId: string) =>
    apiFetch<{
      ok: true;
      job: MigrationJob;
      logs: MigrationLogEntry[];
      running: boolean;
      report: ExtendedMigrationReport;
    }>(`/api/jobs/${jobId}`),

  updateSelection: (
    jobId: string,
    payload: { selectedTokens?: string[]; options?: Partial<MigrationOptions> },
  ) =>
    apiFetch<{ ok: true; job: MigrationJob }>(`/api/jobs/${jobId}/selection`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  startJob: (jobId: string) =>
    apiFetch<{ ok: true; started: boolean }>(`/api/jobs/${jobId}/start`, { method: 'POST' }),

  pauseJob: (jobId: string) =>
    apiFetch<{ ok: true; paused: boolean }>(`/api/jobs/${jobId}/pause`, { method: 'POST' }),

  cancelJob: (jobId: string) =>
    apiFetch<{ ok: true; cancelled: boolean }>(`/api/jobs/${jobId}/cancel`, { method: 'POST' }),

  retryFailed: (jobId: string) =>
    apiFetch<{ ok: true; retrying: boolean }>(`/api/jobs/${jobId}/retry-failed`, { method: 'POST' }),

  runPostFixup: (jobId: string) =>
    apiFetch<{
      ok: true;
      job: MigrationJob;
      fixedCount: number;
      subPageListCount: number;
      linksCount: number;
      failedCount?: number;
      errors?: string[];
    }>(`/api/jobs/${jobId}/post-fixup`, { method: 'POST' }),

  repairDegraded: (jobId: string, timeoutMinutes?: number) =>
    apiFetch<{ ok: true; jobId: string; repairing: boolean; timeoutMinutes: number }>(
      `/api/jobs/${jobId}/repair-degraded`,
      {
        method: 'POST',
        body: JSON.stringify(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
      },
    ),

  searchUsers: (side: OrgSide, query: string) =>
    apiFetch<{ ok: true; users: ContactUser[] }>(`/api/org/${side}/users/search`, {
      method: 'POST',
      body: JSON.stringify({ query }),
    }),

  buildOwnerPlan: (jobId: string, fallbackUser?: ContactUser) =>
    apiFetch<{ ok: true; plan: OwnerTransferPlan }>(`/api/jobs/${jobId}/owner-plan`, {
      method: 'POST',
      body: JSON.stringify({ fallbackUser }),
    }),

  getOwnerProgress: (jobId: string) =>
    apiFetch<{ ok: true; progress: OwnerProgressState }>(`/api/jobs/${jobId}/owner-progress`),

  transferOwners: (
    jobId: string,
    payload: {
      personMapping: Record<string, { targetOpenId: string; targetName?: string }>;
      fallbackOpenId?: string;
      fallbackName?: string;
      concurrency?: number;
    },
  ) =>
    apiFetch<{
      ok: true;
      result: {
        total: number;
        succeeded: number;
        failed: number;
        skipped: number;
        errors: Array<{ nodeToken: string; title: string; error: string; consoleUrl?: string }>;
      };
      job: MigrationJob;
    }>(`/api/jobs/${jobId}/transfer-owners`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
