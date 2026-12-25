/**
 * `lark-cli` v1.0.100 adapter.
 *
 * Responsibilities:
 *  - Resolve the correct local `lark-cli` executable for Windows (native .exe,
 *    then the `run.js` shim) and for non-Windows.
 *  - Spawn every command with `shell: false`, clean env hygiene, and explicit
 *    `--profile` / `--as` flags.
 *  - Parse the `{ ok: true|false, ... }` JSON envelope (never trusting exit code
 *    alone) and surface a typed `LarkCliError`.
 *  - Guard local file paths (`assertRelativePath`) and redact secrets from any
 *    error text.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

import type {
  AuthState,
  Brand,
  ContactUser,
  WikiNode,
  WikiObjType,
  WikiSpace,
} from '../../../shared/types';
import type {
  CommandRunner,
  CommandRunnerResult,
  LarkEnvelope,
  LarkCliAdapterOptions,
  ResolvedCommand,
  RunnerOptions,
} from './types';

export const DEFAULT_TIMEOUT_MS = 120_000;
export const LARGE_IO_TIMEOUT_MS = 600_000;

export const DEFAULT_AUTH_DOMAINS = [
  'wiki',
  'docs',
  'drive',
  'sheets',
  'base',
  'slides',
  'mindnotes',
] as const;

/**
 * Feishu error code sets for structured retry/error handling.
 */
const RATE_LIMIT_CODES = new Set(['99991400', '9499']);
const CONCURRENCY_CONFLICT_CODES = new Set(['232140101', '232140100', '233523001', '10020', '1061045']);
const PERMISSION_DENIED_CODES = new Set(['131006', '1069902']);
const MISSING_SCOPE_CODES = new Set(['99991679', '99991672']);

/**
 * Resolve the `lark-cli` command + prefix args, in the documented priority order.
 * Uses `existsSync` at runtime only; `env`/`platform`/`execPath` are injectable
 * so unit tests can override them without touching the real filesystem.
 */
export function resolveLarkCliCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  execPath: string = process.execPath,
): ResolvedCommand {
  // 1. Explicit override.
  const larkCliBin = env.LARK_CLI_BIN;
  if (larkCliBin) {
    return { command: larkCliBin, prefixArgs: [] };
  }

  const appData = env.APPDATA;
  if (appData) {
    // 2. Native Go binary (supports shell: false with zero escaping issues).
    const exePath = path.join(
      appData,
      'npm',
      'node_modules',
      '@larksuite',
      'cli',
      'bin',
      'lark-cli.exe',
    );
    if (existsSync(exePath)) {
      return { command: exePath, prefixArgs: [] };
    }

    // 3. JS shim, invoked via the current Node executable.
    const runJsPath = path.join(
      appData,
      'npm',
      'node_modules',
      '@larksuite',
      'cli',
      'scripts',
      'run.js',
    );
    if (existsSync(runJsPath)) {
      return { command: execPath, prefixArgs: [runJsPath] };
    }
  }

  // 4. Fallbacks.
  if (platform === 'win32') {
    return { command: 'cmd.exe', prefixArgs: ['/c', 'lark-cli'] };
  }
  return { command: 'lark-cli', prefixArgs: [] };
}

/** Default `spawn`-based `CommandRunner`. */
export class NodeCommandRunner implements CommandRunner {
  constructor(private readonly resolved: ResolvedCommand) {}

  async run(args: string[], options: RunnerOptions = {}): Promise<CommandRunnerResult> {
    const fullArgs = [...this.resolved.prefixArgs, ...args];
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    return await new Promise<CommandRunnerResult>((resolve, reject) => {
      const child = spawn(this.resolved.command, fullArgs, {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer: NodeJS.Timeout | undefined;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ exitCode: code, stdout, stderr });
      });

      if (options.stdin !== undefined && child.stdin) {
        child.stdin.write(options.stdin);
      }
      child.stdin?.end();

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        child.kill('SIGKILL');
        reject(new Error(`lark-cli command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
  }
}

/** Redact secret-looking key/value pairs from arbitrary text. */
export function sanitizeSecrets(text: string): string {
  return text.replace(
    /((?:app[\s_-]?secret|client[\s_-]?secret|secret|token|password|authorization)\s*[:=]\s*)(?:["'])?[^\s,"'`]*/gi,
    '$1[REDACTED]',
  );
}

/**
 * Guard: only relative paths are allowed for `--file`, `--output`,
 * `--output-dir`, and `@file`. Absolute paths, drive letters, and `..` escapes
 * are rejected (lark-cli itself rejects absolute paths with "unsafe file path").
 */
export function assertRelativePath(p: string): void {
  if (typeof p !== 'string' || p.length === 0) {
    throw new Error('path must be a non-empty relative path');
  }
  if (path.isAbsolute(p)) {
    throw new Error(`absolute paths are not allowed (unsafe file path): ${p}`);
  }
  const normalized = p.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalized)) {
    throw new Error(`absolute paths are not allowed (unsafe file path): ${p}`);
  }
  if (normalized.split('/').some((segment) => segment === '..')) {
    throw new Error(`path must not escape the working directory (unsafe file path): ${p}`);
  }
}

/** Normalize a relative path to a `./`-prefixed, forward-slash path. */
function ensureDotSlash(p: string): string {
  const normalized = p.replace(/\\/g, '/');
  return normalized.startsWith('./') ? normalized : `./${normalized}`;
}

export interface LarkCliErrorInit {
  message: string;
  code?: string | number;
  type?: string;
  subtype?: string;
  hint?: string;
  missingScopes?: string[];
  consoleUrl?: string;
  exitCode?: number | null;
  rawStderr?: string;
}

export class LarkCliError extends Error {
  readonly code?: string;
  readonly type?: string;
  readonly subtype?: string;
  readonly hint?: string;
  readonly missingScopes: string[];
  readonly consoleUrl?: string;
  readonly exitCode: number | null;
  readonly rawStderr: string;

  constructor(init: LarkCliErrorInit) {
    super(init.message);
    this.name = 'LarkCliError';
    this.code = init.code == null ? undefined : String(init.code);
    this.type = init.type;
    this.subtype = init.subtype;
    this.hint = init.hint;
    this.missingScopes = init.missingScopes ?? [];
    this.consoleUrl = init.consoleUrl;
    this.exitCode = init.exitCode ?? null;
    this.rawStderr = init.rawStderr ?? '';
  }

  private hasCode(codes: Set<string>): boolean {
    return this.code != null && codes.has(this.code);
  }

  get isRateLimit(): boolean {
    if (this.type === 'rate_limit' || this.subtype === 'rate_limit') return true;
    if (this.hasCode(RATE_LIMIT_CODES)) return true;
    return /rate[_\s-]?limit|too many request/i.test(this.message);
  }

  get isConcurrencyConflict(): boolean {
    if (this.hasCode(CONCURRENCY_CONFLICT_CODES)) return true;
    return /(?:232140101|232140100|233523001|10020|Another operation is in progress)/i.test(this.message);
  }

  get isPermissionDenied(): boolean {
    return this.hasCode(PERMISSION_DENIED_CODES);
  }

  get isMissingScope(): boolean {
    return this.hasCode(MISSING_SCOPE_CODES);
  }
}

// --- Normalization helpers ----------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function normalizeObjType(value: unknown): WikiObjType {
  const s = String(value ?? '').toLowerCase();
  const allowed: WikiObjType[] = ['doc', 'docx', 'sheet', 'bitable', 'slides', 'mindnote', 'file'];
  return (allowed as string[]).includes(s) ? (s as WikiObjType) : 'file';
}

function normalizeNode(record: Record<string, unknown>): WikiNode {
  return {
    nodeToken: String(record.node_token ?? record.nodeToken ?? record.token ?? ''),
    spaceId: typeof record.space_id === 'string' ? record.space_id : undefined,
    parentNodeToken: typeof record.parent_node_token === 'string' && record.parent_node_token.length > 0
      ? record.parent_node_token
      : undefined,
    originNodeToken: typeof record.origin_node_token === 'string' && record.origin_node_token.length > 0
      ? record.origin_node_token
      : undefined,
    owner: typeof record.owner === 'string' && record.owner.length > 0 ? record.owner : undefined,
    creator: typeof record.creator === 'string' && record.creator.length > 0 ? record.creator : undefined,
    title: String(record.title ?? ''),
    nodeType: record.node_type === 'shortcut' ? 'shortcut' : 'origin',
    objType: normalizeObjType(record.obj_type ?? record.objType),
    objToken: typeof record.obj_token === 'string'
      ? record.obj_token
      : typeof record.objToken === 'string'
        ? record.objToken
        : undefined,
    url: typeof record.url === 'string' ? record.url : undefined,
    hasChild: Boolean(record.has_child ?? record.hasChild ?? false),
  };
}

function normalizeSpaces(data: unknown): WikiSpace[] {
  const record = asRecord(data);
  const rawItems: unknown[] = Array.isArray(data)
    ? data
    : Array.isArray(record.items)
      ? record.items
      : Array.isArray(record.spaces)
        ? record.spaces
        : Array.isArray(record.data)
          ? record.data
          : [];
  return rawItems.map((item) => {
    const r = asRecord(item);
    return {
      spaceId: String(r.space_id ?? r.spaceId ?? r.id ?? ''),
      name: String(r.name ?? r.space_name ?? ''),
      description: typeof r.description === 'string' ? r.description : undefined,
      nodeToken: typeof r.node_token === 'string'
        ? r.node_token
        : typeof r.root_node_token === 'string'
          ? r.root_node_token
          : undefined,
    };
  });
}

function normalizeNodeList(data: unknown): { items: WikiNode[]; hasMore: boolean; pageToken?: string } {
  const record = asRecord(data);
  const rawItems: unknown[] = Array.isArray(record.nodes)
    ? record.nodes
    : Array.isArray(record.items)
      ? record.items
      : Array.isArray(data)
        ? data
        : [];
  return {
    items: rawItems.map((item, idx) => ({ ...normalizeNode(asRecord(item)), order: idx })),
    hasMore: Boolean(record.has_more ?? record.hasMore ?? false),
    pageToken: typeof record.page_token === 'string' && record.page_token.length > 0
      ? record.page_token
      : typeof record.pageToken === 'string' && record.pageToken.length > 0
        ? record.pageToken
        : undefined,
  };
}

function normalizeAuthState(data: unknown, profileName: string, brand: Brand): AuthState {
  const r = asRecord(data);
  const identities = asRecord(r.identities);
  const userInfo = asRecord(identities.user);
  const identityRaw = r.identity ?? r.identity_type;
  const identity = identityRaw === 'bot' ? 'bot' : identityRaw === 'user' ? 'user' : null;
  const rawScopes = r.scopes ?? userInfo.scope;
  const scopes = Array.isArray(rawScopes)
    ? rawScopes.map(String)
    : typeof rawScopes === 'string' && rawScopes.trim().length > 0
      ? rawScopes.trim().split(/[\s,]+/)
      : [];
  const userReady =
    userInfo.status === 'ready' ||
    userInfo.status === 'authenticated' ||
    userInfo.available === true ||
    userInfo.tokenStatus === 'valid';
  const verified = Boolean(
    r.verified === true ||
      r.authenticated === true ||
      (r.verified !== false && userReady),
  );
  const refreshTokenIssued =
    typeof r.refresh_token_issued === 'boolean'
      ? r.refresh_token_issued
      : typeof userInfo.refreshExpiresAt === 'string' && userInfo.refreshExpiresAt.length > 0
        ? true
        : undefined;
  return {
    profileName,
    brand,
    identity,
    verified,
    userName: typeof userInfo.userName === 'string'
      ? userInfo.userName
      : typeof r.user_name === 'string'
        ? r.user_name
        : undefined,
    openId: typeof userInfo.openId === 'string'
      ? userInfo.openId
      : typeof r.open_id === 'string'
        ? r.open_id
        : undefined,
    tokenStatus: typeof userInfo.tokenStatus === 'string' ? userInfo.tokenStatus : undefined,
    refreshTokenIssued,
    scopes,
    deviceCode: typeof r.device_code === 'string'
      ? r.device_code
      : typeof r.deviceCode === 'string'
        ? r.deviceCode
        : undefined,
    verificationUrl: typeof r.verification_uri_complete === 'string'
      ? r.verification_uri_complete
      : typeof r.verification_url === 'string'
        ? r.verification_url
        : typeof r.verificationUrl === 'string'
          ? r.verificationUrl
          : undefined,
    expiresAt: typeof userInfo.expiresAt === 'string'
      ? userInfo.expiresAt
      : typeof r.expires_at === 'string'
        ? r.expires_at
        : typeof r.expiresAt === 'string'
          ? r.expiresAt
          : undefined,
  };
}

// --- The adapter -------------------------------------------------------------

export class LarkCliAdapter {
  private readonly profileName: string;
  private readonly brand: Brand;
  private readonly identityMode: 'user' | 'bot';
  private readonly runner: CommandRunner;
  private readonly resolved: ResolvedCommand;

  constructor(options: LarkCliAdapterOptions) {
    this.profileName = options.profileName;
    this.brand = options.brand;
    this.identityMode = options.identityMode;
    this.resolved = options.larkCliBin
      ? { command: options.larkCliBin, prefixArgs: [] }
      : resolveLarkCliCommand(
          options.env ?? process.env,
          options.platform ?? process.platform,
          options.execPath ?? process.execPath,
        );
    this.runner = options.commandRunner ?? new NodeCommandRunner(this.resolved);
  }

  private profile(): string[] {
    return ['--profile', this.profileName];
  }

  private buildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = '1';
    env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = '1';
    delete env.OPENCLAW_HOME;
    delete env.HERMES_HOME;
    return env;
  }

  private async execute(
    args: string[],
    options: { cwd?: string; stdin?: string; timeoutMs?: number } = {},
  ): Promise<LarkEnvelope> {
    const result = await this.runner.run(args, {
      cwd: options.cwd,
      env: this.buildEnv(),
      stdin: options.stdin,
      timeoutMs: options.timeoutMs,
    });
    return this.parseEnvelope(result);
  }

  private parseEnvelope(result: CommandRunnerResult): LarkEnvelope {
    for (const text of [result.stdout, result.stderr]) {
      const envelope = this.tryParseEnvelope(text);
      if (envelope) return envelope;
    }
    const detail = sanitizeSecrets((result.stderr.trim() || result.stdout.trim() || '(empty output)').slice(0, 500));
    throw new LarkCliError({
      message: `lark-cli produced no JSON envelope (exit code ${result.exitCode}): ${detail}`,
      exitCode: result.exitCode,
      rawStderr: result.stderr,
    });
  }

  private tryParseEnvelope(text: string): LarkEnvelope | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && 'ok' in (parsed as object)) {
        return parsed as LarkEnvelope;
      }
    } catch {
      // Not JSON; try the next stream.
    }
    return null;
  }

  private async executeData<T = unknown>(
    args: string[],
    options: { cwd?: string; stdin?: string; timeoutMs?: number } = {},
  ): Promise<T> {
    const envelope = await this.execute(args, options);
    if (envelope.ok === true) {
      return envelope.data as T;
    }
    const rawErr = envelope.error as unknown;
    const err = asRecord(rawErr);
    const rawMsg =
      typeof rawErr === 'string'
        ? rawErr
        : typeof err.message === 'string' && err.message.length > 0
          ? err.message
          : typeof err.msg === 'string' && err.msg.length > 0
            ? err.msg
            : 'lark-cli command failed';
    throw new LarkCliError({
      message: sanitizeSecrets(rawMsg),
      code: err.code as string | number | undefined,
      type: typeof err.type === 'string' ? err.type : undefined,
      subtype: typeof err.subtype === 'string' ? err.subtype : undefined,
      hint: typeof err.hint === 'string' ? err.hint : undefined,
      missingScopes: Array.isArray(err.missing_scopes) ? err.missing_scopes.map(String) : undefined,
      consoleUrl: typeof err.console_url === 'string' ? err.console_url : undefined,
    });
  }

  /**
   * Execute a `lark-cli auth ... --json` command.
   * Unlike domain `+shortcut` commands (which return `{ ok: true, data: ... }`),
   * `auth` commands with `--json` may return a raw JSON object directly on stdout.
   */
  private async executeAuthJson<T = Record<string, unknown>>(
    args: string[],
    options: { cwd?: string; stdin?: string; timeoutMs?: number } = {},
  ): Promise<T> {
    const result = await this.runner.run(args, {
      cwd: options.cwd,
      env: this.buildEnv(),
      stdin: options.stdin,
      timeoutMs: options.timeoutMs,
    });

    // Try standard { ok: true|false } envelope first
    for (const text of [result.stdout, result.stderr]) {
      const envelope = this.tryParseEnvelope(text);
      if (envelope) {
        if (envelope.ok === true) return envelope.data as T;
        const err = envelope.error;
        throw new LarkCliError({
          message: sanitizeSecrets(err.message ?? 'lark-cli auth command failed'),
          code: err.code,
          type: err.type,
          subtype: err.subtype,
          hint: err.hint,
          missingScopes: err.missing_scopes,
          consoleUrl: err.console_url,
          exitCode: result.exitCode,
          rawStderr: result.stderr,
        });
      }
    }

    // Try raw JSON object (actual format of `lark-cli auth status/login/logout --json`)
    for (const text of [result.stdout, result.stderr]) {
      const trimmed = text.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          if (result.exitCode === 0 && !parsed.error) {
            return parsed as T;
          }
          const errObj = asRecord(parsed.error);
          throw new LarkCliError({
            message: sanitizeSecrets(
              String(errObj.message ?? parsed.error ?? parsed.message ?? `lark-cli exited with code ${result.exitCode}`),
            ),
            code: (errObj.code ?? parsed.code) as string | number | undefined,
            type: typeof errObj.type === 'string' ? errObj.type : undefined,
            hint: typeof errObj.hint === 'string' ? errObj.hint : typeof parsed.hint === 'string' ? parsed.hint : undefined,
            missingScopes: Array.isArray(errObj.missing_scopes) ? errObj.missing_scopes.map(String) : undefined,
            consoleUrl: typeof errObj.console_url === 'string' ? errObj.console_url : undefined,
            exitCode: result.exitCode,
            rawStderr: result.stderr,
          });
        }
      } catch (e) {
        if (e instanceof LarkCliError) throw e;
      }
    }

    if (result.exitCode === 0) {
      return {} as T;
    }

    const detail = sanitizeSecrets((result.stderr.trim() || result.stdout.trim() || '(empty output)').slice(0, 500));
    throw new LarkCliError({
      message: `lark-cli auth command failed (exit code ${result.exitCode}): ${detail}`,
      exitCode: result.exitCode,
      rawStderr: result.stderr,
    });
  }

  /**
   * Execute a plain-text `lark-cli` management command such as `config init`
   * which prints `OK: Configuration saved to ...` with exit code 0 (no JSON envelope).
   */
  private async executePlainText(
    args: string[],
    options: { cwd?: string; stdin?: string; timeoutMs?: number } = {},
  ): Promise<string> {
    const result = await this.runner.run(args, {
      cwd: options.cwd,
      env: this.buildEnv(),
      stdin: options.stdin,
      timeoutMs: options.timeoutMs,
    });

    if (result.exitCode === 0) {
      return result.stdout.trim();
    }

    for (const text of [result.stderr, result.stdout]) {
      const envelope = this.tryParseEnvelope(text);
      if (envelope && envelope.ok === false) {
        const err = envelope.error;
        throw new LarkCliError({
          message: sanitizeSecrets(err.message ?? 'lark-cli command failed'),
          code: err.code,
          type: err.type,
          subtype: err.subtype,
          hint: err.hint,
          missingScopes: err.missing_scopes,
          consoleUrl: err.console_url,
          exitCode: result.exitCode,
          rawStderr: result.stderr,
        });
      }
    }

    const detail = sanitizeSecrets((result.stderr.trim() || result.stdout.trim() || '(empty output)').slice(0, 500));
    throw new LarkCliError({
      message: `lark-cli command failed (exit code ${result.exitCode}): ${detail}`,
      exitCode: result.exitCode,
      rawStderr: result.stderr,
    });
  }

  // --- Config / auth ---------------------------------------------------------

  async configInit(opts: { profileName: string; appId: string; appSecret: string; brand: Brand }): Promise<void> {
    await this.executePlainText([
      'config', 'init',
      '--name', opts.profileName,
      '--app-id', opts.appId,
      '--app-secret-stdin',
      '--brand', opts.brand,
    ], { stdin: `${opts.appSecret}\n` });
  }

  async authStatus(): Promise<AuthState> {
    const data = await this.executeAuthJson<unknown>([
      ...this.profile(), 'auth', 'status', '--json', '--verify',
    ]);
    return normalizeAuthState(data, this.profileName, this.brand);
  }

  async authStart(domains: readonly string[] = DEFAULT_AUTH_DOMAINS): Promise<{ deviceCode: string; verificationUrl: string; data: unknown }> {
    const data = await this.executeAuthJson<Record<string, unknown>>([
      ...this.profile(), 'auth', 'login',
      '--domain', domains.join(','),
      '--no-wait', '--json',
    ]);
    const record = asRecord(data);
    return {
      deviceCode: String(record.device_code ?? record.deviceCode ?? ''),
      verificationUrl: String(
        record.verification_uri_complete ?? record.verification_url ?? record.verificationUrl ?? '',
      ),
      data,
    };
  }

  async authComplete(deviceCode: string): Promise<AuthState> {
    const data = await this.executeAuthJson<unknown>([
      ...this.profile(), 'auth', 'login', '--device-code', deviceCode, '--json',
    ]);
    return normalizeAuthState(data, this.profileName, this.brand);
  }

  async authLogout(): Promise<void> {
    await this.executeAuthJson([...this.profile(), 'auth', 'logout', '--json']);
  }

  // --- Wiki ------------------------------------------------------------------

  async listSpaces(): Promise<WikiSpace[]> {
    const data = await this.executeData<unknown>([
      ...this.profile(), 'wiki', '+space-list', '--as', this.identityMode, '--format', 'json',
    ]);
    return normalizeSpaces(data);
  }

  async getNode(nodeToken: string): Promise<WikiNode> {
    const data = await this.executeData<Record<string, unknown>>([
      ...this.profile(), 'wiki', '+node-get', '--node-token', nodeToken, '--as', this.identityMode, '--format', 'json',
    ]);
    return normalizeNode(asRecord(data.node ?? data));
  }

  async listNodes(opts: {
    spaceId: string;
    parentNodeToken?: string;
    pageSize?: number;
    pageToken?: string;
  }): Promise<{ items: WikiNode[]; hasMore: boolean; pageToken?: string }> {
    const args = [...this.profile(), 'wiki', '+node-list', '--space-id', opts.spaceId];
    if (opts.parentNodeToken) args.push('--parent-node-token', opts.parentNodeToken);
    args.push('--page-size', String(opts.pageSize ?? 50));
    if (opts.pageToken) args.push('--page-token', opts.pageToken);
    args.push('--as', this.identityMode, '--format', 'json');
    const data = await this.executeData<unknown>(args);
    return normalizeNodeList(data);
  }

  async createNode(opts: {
    spaceId?: string;
    parentNodeToken?: string;
    title: string;
    nodeType?: 'origin' | 'shortcut';
    objType?: WikiObjType;
    originNodeToken?: string;
  }): Promise<WikiNode> {
    const args = [...this.profile(), 'wiki', '+node-create'];
    if (opts.spaceId) args.push('--space-id', opts.spaceId);
    if (opts.parentNodeToken) args.push('--parent-node-token', opts.parentNodeToken);
    args.push('--title', opts.title);
    if (opts.nodeType) args.push('--node-type', opts.nodeType);
    if (opts.objType) args.push('--obj-type', opts.objType);
    if (opts.originNodeToken) args.push('--origin-node-token', opts.originNodeToken);
    args.push('--as', this.identityMode, '--format', 'json');
    const data = await this.executeData<Record<string, unknown>>(args);
    return normalizeNode(asRecord(data.node ?? data));
  }

  async moveToWiki(opts: {
    objType: string;
    objToken: string;
    targetSpaceId: string;
    targetParentToken?: string;
  }): Promise<{ wikiToken?: string; nodeToken?: string; taskId?: string; ready: boolean; raw: unknown }> {
    const args = [
      ...this.profile(), 'wiki', '+move',
      '--obj-type', opts.objType,
      '--obj-token', opts.objToken,
      '--target-space-id', opts.targetSpaceId,
    ];
    if (opts.targetParentToken) args.push('--target-parent-token', opts.targetParentToken);
    args.push('--as', this.identityMode, '--format', 'json');
    const data = await this.executeData<Record<string, unknown>>(args);
    const wikiToken = typeof data.wiki_token === 'string'
      ? data.wiki_token
      : typeof data.node_token === 'string'
        ? data.node_token
        : undefined;
    const taskId = typeof data.task_id === 'string' ? data.task_id : undefined;
    const ready = data.ready === false ? false : Boolean(wikiToken || data.ready === true);
    return { wikiToken, nodeToken: wikiToken, taskId, ready, raw: data };
  }

  // --- Drive -----------------------------------------------------------------

  async updateTitle(opts: { url?: string; fileToken?: string; type?: string; title: string }): Promise<unknown> {
    const args = [...this.profile(), 'drive', '+update-title'];
    if (opts.url) {
      args.push('--url', opts.url);
    } else if (opts.fileToken) {
      args.push('--file-token', opts.fileToken);
      if (opts.type) args.push('--type', opts.type);
    }
    args.push('--title', opts.title, '--as', this.identityMode, '--format', 'json');
    return this.executeData(args);
  }

  async driveExport(opts: {
    token: string;
    docType: string;
    fileExtension: string;
    outputDir: string;
    fileName: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<{ ticket?: string; fileToken?: string; filePath?: string; ready: boolean; timedOut: boolean; raw: unknown }> {
    assertRelativePath(opts.outputDir);
    const data = await this.executeData<Record<string, unknown>>([
      ...this.profile(), 'drive', '+export',
      '--token', opts.token,
      '--doc-type', opts.docType,
      '--file-extension', opts.fileExtension,
      '--output-dir', ensureDotSlash(opts.outputDir),
      '--file-name', opts.fileName,
      '--overwrite',
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
    const fileToken = typeof data.file_token === 'string'
      ? data.file_token
      : typeof data.fileToken === 'string'
        ? data.fileToken
        : undefined;
    const filePath = typeof data.output_path === 'string'
      ? data.output_path
      : typeof data.file_path === 'string'
        ? data.file_path
        : typeof data.path === 'string'
          ? data.path
          : undefined;
    const timedOut = Boolean(data.timed_out ?? false);
    const ready = data.ready === false ? false : !timedOut;
    return {
      ticket: typeof data.ticket === 'string' ? data.ticket : undefined,
      fileToken,
      filePath,
      ready,
      timedOut,
      raw: data,
    };
  }

  async driveImport(opts: {
    filePath: string;
    type: 'docx' | 'sheet' | 'bitable' | 'slides';
    name: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<{ token?: string; objToken?: string; ticket?: string; url?: string; ready: boolean; timedOut: boolean; raw: unknown }> {
    assertRelativePath(opts.filePath);
    const data = await this.executeData<Record<string, unknown>>([
      ...this.profile(), 'drive', '+import',
      '--file', ensureDotSlash(opts.filePath),
      '--type', opts.type,
      '--name', opts.name,
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
    const resultObj = asRecord(data.result);
    const token = typeof data.token === 'string'
      ? data.token
      : typeof resultObj.token === 'string'
        ? resultObj.token
        : undefined;
    const objToken = typeof data.obj_token === 'string' ? data.obj_token : token;
    const url = typeof data.url === 'string'
      ? data.url
      : typeof resultObj.url === 'string'
        ? resultObj.url
        : undefined;
    const timedOut = Boolean(data.timed_out ?? false);
    const ready = data.ready === false ? false : !timedOut;
    return {
      token,
      objToken,
      ticket: typeof data.ticket === 'string' ? data.ticket : undefined,
      url,
      ready,
      timedOut,
      raw: data,
    };
  }

  async taskResult(opts: {
    scenario: 'export' | 'import' | 'wiki_move';
    ticket?: string;
    fileToken?: string;
    taskId?: string;
  }): Promise<{ status?: string; ready: boolean; fileToken?: string; token?: string; wikiToken?: string; raw: unknown }> {
    const args = [...this.profile(), 'drive', '+task_result', '--scenario', opts.scenario];
    if (opts.ticket) args.push('--ticket', opts.ticket);
    if (opts.fileToken) args.push('--file-token', opts.fileToken);
    if (opts.taskId) args.push('--task-id', opts.taskId);
    args.push('--as', this.identityMode, '--format', 'json');
    const data = await this.executeData<Record<string, unknown>>(args);
    const resultObj = asRecord(data.result);
    return {
      status: typeof data.status === 'string' ? data.status : undefined,
      ready: Boolean(data.ready ?? false),
      fileToken: typeof data.file_token === 'string'
        ? data.file_token
        : typeof resultObj.file_token === 'string'
          ? resultObj.file_token
          : undefined,
      token: typeof data.token === 'string'
        ? data.token
        : typeof resultObj.token === 'string'
          ? resultObj.token
          : undefined,
      wikiToken: typeof data.wiki_token === 'string'
        ? data.wiki_token
        : typeof data.node_token === 'string'
          ? data.node_token
          : undefined,
      raw: data,
    };
  }

  async exportDownload(opts: {
    fileToken: string;
    fileName: string;
    outputDir: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<unknown> {
    assertRelativePath(opts.outputDir);
    return this.executeData([
      ...this.profile(), 'drive', '+export-download',
      '--file-token', opts.fileToken,
      '--file-name', opts.fileName,
      '--output-dir', ensureDotSlash(opts.outputDir),
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
  }

  async downloadFile(opts: {
    wikiToken: string;
    outputPath: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<{ outputPath: string; raw: unknown }> {
    assertRelativePath(opts.outputPath);
    const data = await this.executeData<unknown>([
      ...this.profile(), 'drive', '+download',
      '--wiki-token', opts.wikiToken,
      '--output', ensureDotSlash(opts.outputPath),
      '--overwrite',
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
    return { outputPath: opts.outputPath, raw: data };
  }

  async uploadFile(opts: {
    filePath: string;
    name: string;
    wikiToken?: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<{ token?: string; fileToken?: string; nodeToken?: string; raw: unknown }> {
    assertRelativePath(opts.filePath);
    const args = [
      ...this.profile(), 'drive', '+upload',
      '--file', ensureDotSlash(opts.filePath),
      '--name', opts.name,
    ];
    if (opts.wikiToken) args.push('--wiki-token', opts.wikiToken);
    args.push('--as', this.identityMode, '--format', 'json');
    const data = await this.executeData<Record<string, unknown>>(args, {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS,
    });
    const fileToken = typeof data.file_token === 'string'
      ? data.file_token
      : typeof data.token === 'string'
        ? data.token
        : undefined;
    const nodeToken = typeof data.node_token === 'string'
      ? data.node_token
      : typeof data.wiki_token === 'string'
        ? data.wiki_token
        : undefined;
    return { token: fileToken, fileToken, nodeToken, raw: data };
  }

  // --- Docs ------------------------------------------------------------------

  async fetchDocxXml(doc: string): Promise<{
    xml: string;
    documentId?: string;
    referenceMap?: Record<string, Record<string, Record<string, unknown>>>;
    tips?: string;
    raw: unknown;
  }> {
    const data = await this.executeData<Record<string, unknown>>([
      ...this.profile(), 'docs', '+fetch',
      '--doc', doc,
      '--doc-format', 'xml',
      '--detail', 'full',
      '--as', this.identityMode, '--format', 'json',
    ]);
    const docObj = asRecord(data.document ?? data);
    const refMap = docObj.reference_map && typeof docObj.reference_map === 'object'
      ? (docObj.reference_map as Record<string, Record<string, Record<string, unknown>>>)
      : undefined;
    return {
      xml: extractXml(data),
      documentId: typeof docObj.document_id === 'string' ? docObj.document_id : undefined,
      referenceMap: refMap,
      tips: typeof docObj.tips === 'string' ? docObj.tips : undefined,
      raw: data,
    };
  }

  async createDocxFromXml(opts: {
    xmlPath: string;
    title?: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<{
    objToken: string;
    url?: string;
    warnings?: string[];
    newBlocks?: Array<{ blockId: string; blockType: string; blockToken?: string }>;
    raw: unknown;
  }> {
    assertRelativePath(opts.xmlPath);
    const args = [
      ...this.profile(), 'docs', '+create',
      '--doc-format', 'xml',
      '--content', `@${ensureDotSlash(opts.xmlPath)}`,
    ];
    if (opts.title) args.push('--title', opts.title);
    args.push('--as', this.identityMode, '--format', 'json');
    const data = await this.executeData<Record<string, unknown>>(args, {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS,
    });
    const docObj = asRecord(data.document ?? data);
    const rawNewBlocks = Array.isArray(docObj.new_blocks) ? docObj.new_blocks : [];
    const newBlocks = rawNewBlocks.map((b) => {
      const r = asRecord(b);
      return {
        blockId: String(r.block_id ?? ''),
        blockType: String(r.block_type ?? ''),
        blockToken: typeof r.block_token === 'string' ? r.block_token : undefined,
      };
    });
    return {
      objToken: String(docObj.document_id ?? data.obj_token ?? data.objToken ?? data.token ?? ''),
      url: typeof docObj.url === 'string'
        ? docObj.url
        : typeof data.url === 'string'
          ? data.url
          : undefined,
      warnings: Array.isArray(data.warnings) ? data.warnings.map(String) : undefined,
      newBlocks: newBlocks.length > 0 ? newBlocks : undefined,
      raw: data,
    };
  }

  async whiteboardExport(opts: {
    whiteboardToken: string;
    outputType: 'raw' | 'svg' | 'preview';
    outputPath: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<{ outputPath: string; savedPath?: string; raw: unknown }> {
    assertRelativePath(opts.outputPath);
    const data = await this.executeData<Record<string, unknown>>([
      ...this.profile(), 'whiteboard', '+export',
      '--whiteboard-token', opts.whiteboardToken,
      '--output-type', opts.outputType,
      '--output', ensureDotSlash(opts.outputPath),
      '--overwrite',
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
    const savedPath = typeof data.output_path === 'string'
      ? data.output_path
      : typeof data.file_path === 'string'
        ? data.file_path
        : typeof data.path === 'string'
          ? data.path
          : undefined;
    return { outputPath: opts.outputPath, savedPath, raw: data };
  }

  async whiteboardUpdate(opts: {
    whiteboardToken: string;
    inputFormat: 'raw' | 'svg' | 'mermaid' | 'plantuml';
    sourcePath: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<unknown> {
    assertRelativePath(opts.sourcePath);
    return this.executeData([
      ...this.profile(), 'whiteboard', '+update',
      '--whiteboard-token', opts.whiteboardToken,
      '--input_format', opts.inputFormat,
      '--source', `@${ensureDotSlash(opts.sourcePath)}`,
      '--overwrite',
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
  }

  async updateDocxOverwriteXml(opts: {
    doc: string;
    xmlPath: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<unknown> {
    assertRelativePath(opts.xmlPath);
    return this.executeData([
      ...this.profile(), 'docs', '+update',
      '--doc', opts.doc,
      '--command', 'overwrite',
      '--doc-format', 'xml',
      '--content', `@${ensureDotSlash(opts.xmlPath)}`,
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
  }

  async mediaDownload(opts: {
    token: string;
    type: 'media' | 'whiteboard';
    outputPath: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<{ outputPath: string; savedPath?: string; raw: unknown }> {
    assertRelativePath(opts.outputPath);
    const data = await this.executeData<Record<string, unknown>>([
      ...this.profile(), 'docs', '+media-download',
      '--token', opts.token,
      '--type', opts.type,
      '--output', ensureDotSlash(opts.outputPath),
      '--overwrite',
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
    const savedPath = typeof data.output_path === 'string'
      ? data.output_path
      : typeof data.file_path === 'string'
        ? data.file_path
        : typeof data.path === 'string'
          ? data.path
          : undefined;
    return { outputPath: opts.outputPath, savedPath, raw: data };
  }

  async mediaUpload(opts: {
    filePath: string;
    parentType: 'docx_image' | 'docx_file' | 'whiteboard' | 'mindnote_image';
    parentNode: string;
    docId?: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<{ fileToken: string; raw: unknown }> {
    assertRelativePath(opts.filePath);
    const args = [
      ...this.profile(), 'docs', '+media-upload',
      '--file', ensureDotSlash(opts.filePath),
      '--parent-type', opts.parentType,
      '--parent-node', opts.parentNode,
    ];
    if (opts.docId) args.push('--doc-id', opts.docId);
    args.push('--as', this.identityMode, '--format', 'json');
    const data = await this.executeData<Record<string, unknown>>(args, {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS,
    });
    const fileToken = String(data.file_token ?? data.token ?? data.media_token ?? '');
    if (!fileToken) {
      throw new LarkCliError({ message: 'docs +media-upload 未返回 file_token' });
    }
    return { fileToken, raw: data };
  }

  async resourceDownload(opts: {
    doc: string;
    outputPath: string;
    cwd: string;
  }): Promise<{ outputPath: string; savedPath?: string; raw: unknown }> {
    assertRelativePath(opts.outputPath);
    const data = await this.executeData<Record<string, unknown>>([
      ...this.profile(), 'docs', '+resource-download',
      '--doc', opts.doc,
      '--output', ensureDotSlash(opts.outputPath),
      '--overwrite',
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd });
    const savedPath = typeof data.output_path === 'string'
      ? data.output_path
      : typeof data.file_path === 'string'
        ? data.file_path
        : typeof data.path === 'string'
          ? data.path
          : undefined;
    return { outputPath: opts.outputPath, savedPath, raw: data };
  }

  async resourceUpdate(opts: {
    doc: string;
    filePath: string;
    cwd: string;
  }): Promise<unknown> {
    assertRelativePath(opts.filePath);
    return this.executeData([
      ...this.profile(), 'docs', '+resource-update',
      '--doc', opts.doc,
      '--file', ensureDotSlash(opts.filePath),
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd });
  }

  // --- Contact & Owner Transfer ---------------------------------------------

  async searchUsers(opts: {
    query?: string;
    queries?: string[];
    userIds?: string[];
    excludeExternal?: boolean;
    pageSize?: number;
  }): Promise<ContactUser[]> {
    const args = [...this.profile(), 'contact', '+search-user'];
    if (opts.query) args.push('--query', opts.query);
    if (opts.queries && opts.queries.length > 0) args.push('--queries', opts.queries.join(','));
    if (opts.userIds && opts.userIds.length > 0) args.push('--user-ids', opts.userIds.join(','));
    if (opts.excludeExternal) args.push('--exclude-external-users');
    args.push('--page-size', String(opts.pageSize ?? 30));
    args.push('--as', 'user', '--format', 'json');
    const data = await this.executeData<Record<string, unknown>>(args);
    const rawUsers = Array.isArray(data.users) ? data.users : [];
    return rawUsers.map((u) => {
      const r = asRecord(u);
      return {
        openId: String(r.open_id ?? r.openId ?? ''),
        name: String(r.localized_name ?? r.name ?? r.en_name ?? ''),
        email: typeof r.enterprise_email === 'string' && r.enterprise_email
          ? r.enterprise_email
          : typeof r.email === 'string' && r.email
            ? r.email
            : undefined,
        department: typeof r.department === 'string' && r.department ? r.department : undefined,
        isCrossTenant: Boolean(r.is_cross_tenant ?? false),
      };
    }).filter((u) => u.openId.length > 0);
  }

  async getUserByOpenId(openId: string): Promise<ContactUser | null> {
    const data = await this.executeData<Record<string, unknown>>([
      ...this.profile(), 'api', 'GET',
      `/open-apis/contact/v3/users/${openId}`,
      '--params', JSON.stringify({ user_id_type: 'open_id' }),
      '--as', this.identityMode, '--format', 'json',
    ]);
    const user = asRecord(data.user ?? data);
    const id = String(user.open_id ?? openId);
    const name = String(user.name ?? user.en_name ?? '');
    if (!name) return null;
    return {
      openId: id,
      name,
      email: typeof user.enterprise_email === 'string' && user.enterprise_email
        ? user.enterprise_email
        : typeof user.email === 'string' && user.email
          ? user.email
          : undefined,
    };
  }

  async transferOwner(opts: {
    token: string;
    type: string;
    memberId: string;
    memberType?: 'openid' | 'email' | 'userid' | 'appid';
    needNotification?: boolean;
    removeOldOwner?: boolean;
  }): Promise<unknown> {
    return this.executeData([
      ...this.profile(), 'drive', 'permission.members', 'transfer_owner',
      '--params', JSON.stringify({
        token: opts.token,
        type: opts.type,
        need_notification: opts.needNotification ?? false,
        remove_old_owner: opts.removeOldOwner ?? false,
      }),
      '--data', JSON.stringify({
        member_type: opts.memberType ?? 'openid',
        member_id: opts.memberId,
      }),
      '--yes',
      '--as', this.identityMode, '--format', 'json',
    ]);
  }

  // --- Embedded Sheets -------------------------------------------------------

  async sheetInfo(opts: {
    spreadsheetToken: string;
    sheetId: string;
    timeoutMs?: number;
  }): Promise<{
    range?: string;
    sheetId: string;
    sheetName?: string;
    mergedCells: string[];
    columnWidths: Array<{ cols: string; type?: string; width?: number }>;
    rowHeights: Array<{ rows: string; type?: string; height?: number }>;
    raw: unknown;
  }> {
    const data = await this.executeData<Record<string, unknown>>([
      ...this.profile(), 'sheets', '+sheet-info',
      '--spreadsheet-token', opts.spreadsheetToken,
      '--sheet-id', opts.sheetId,
      '--include', 'merges,row_heights,col_widths,hidden_rows,hidden_cols',
      '--as', this.identityMode, '--format', 'json',
    ], { timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });

    const rawMerges = Array.isArray(data.merged_cells) ? data.merged_cells : [];
    const mergedCells = rawMerges
      .map((item) => {
        if (typeof item === 'string') return item;
        const r = asRecord(item);
        return typeof r.range === 'string' ? r.range : '';
      })
      .filter((s) => s.length > 0);

    const rawColWidths = Array.isArray(data.column_widths) ? data.column_widths : [];
    const columnWidths = rawColWidths
      .map((item) => {
        const r = asRecord(item);
        return {
          cols: typeof r.cols === 'string' ? r.cols : '',
          type: typeof r.type === 'string' ? r.type : undefined,
          width: typeof r.width === 'number' ? r.width : undefined,
        };
      })
      .filter((w) => w.cols.length > 0);

    const rawRowHeights = Array.isArray(data.row_heights) ? data.row_heights : [];
    const rowHeights = rawRowHeights
      .map((item) => {
        const r = asRecord(item);
        return {
          rows: typeof r.rows === 'string' ? r.rows : '',
          type: typeof r.type === 'string' ? r.type : undefined,
          height: typeof r.height === 'number' ? r.height : undefined,
        };
      })
      .filter((h) => h.rows.length > 0);

    return {
      range: typeof data.range === 'string' ? data.range : undefined,
      sheetId: typeof data.sheet_id === 'string' ? data.sheet_id : opts.sheetId,
      sheetName: typeof data.sheet_name === 'string' ? data.sheet_name : undefined,
      mergedCells,
      columnWidths,
      rowHeights,
      raw: data,
    };
  }

  async sheetCellsGet(opts: {
    spreadsheetToken: string;
    sheetId: string;
    range: string;
    include?: string[];
    timeoutMs?: number;
  }): Promise<{
    range?: string;
    actualRange?: string;
    cells: Array<Array<Record<string, unknown>>>;
    rowIndices: number[];
    colIndices: string[];
    hasMore: boolean;
    raw: unknown;
  }> {
    const include = opts.include && opts.include.length > 0 ? opts.include : ['value', 'formula', 'style'];
    const data = await this.executeData<Record<string, unknown>>([
      ...this.profile(), 'sheets', '+cells-get',
      '--spreadsheet-token', opts.spreadsheetToken,
      '--sheet-id', opts.sheetId,
      '--range', opts.range,
      '--include', include.join(','),
      '--as', this.identityMode, '--format', 'json',
    ], { timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });

    const ranges = Array.isArray(data.ranges) ? data.ranges : [];
    const first = asRecord(ranges[0]);
    const rawCells = Array.isArray(first.cells) ? first.cells : [];
    const cells = rawCells.map((row) =>
      Array.isArray(row) ? row.map((c) => asRecord(c)) : [],
    );
    const rowIndices = Array.isArray(first.row_indices)
      ? first.row_indices.map((n) => Number(n)).filter((n) => Number.isFinite(n))
      : [];
    const colIndices = Array.isArray(first.col_indices)
      ? first.col_indices.map((c) => String(c))
      : [];

    return {
      range: typeof first.range === 'string' ? first.range : undefined,
      actualRange: typeof first.actual_range === 'string' ? first.actual_range : undefined,
      cells,
      rowIndices,
      colIndices,
      hasMore: Boolean(data.has_more ?? first.truncated ?? false),
      raw: data,
    };
  }

  async sheetCellsSet(opts: {
    spreadsheetToken: string;
    sheetId: string;
    range: string;
    cellsPath: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<unknown> {
    assertRelativePath(opts.cellsPath);
    return this.executeData([
      ...this.profile(), 'sheets', '+cells-set',
      '--spreadsheet-token', opts.spreadsheetToken,
      '--sheet-id', opts.sheetId,
      '--range', opts.range,
      '--cells', `@${ensureDotSlash(opts.cellsPath)}`,
      '--allow-overwrite=true',
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
  }

  async sheetCellsMerge(opts: {
    spreadsheetToken: string;
    sheetId: string;
    range: string;
    mergeType?: 'all' | 'rows' | 'columns';
    timeoutMs?: number;
  }): Promise<unknown> {
    return this.executeData([
      ...this.profile(), 'sheets', '+cells-merge',
      '--spreadsheet-token', opts.spreadsheetToken,
      '--sheet-id', opts.sheetId,
      '--range', opts.range,
      '--merge-type', opts.mergeType ?? 'all',
      '--as', this.identityMode, '--format', 'json',
    ], { timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
  }

  async sheetColsResize(opts: {
    spreadsheetToken: string;
    sheetId: string;
    widthsPath: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<unknown> {
    assertRelativePath(opts.widthsPath);
    return this.executeData([
      ...this.profile(), 'sheets', '+cols-resize',
      '--spreadsheet-token', opts.spreadsheetToken,
      '--sheet-id', opts.sheetId,
      '--widths', `@${ensureDotSlash(opts.widthsPath)}`,
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
  }

  async sheetRowsResize(opts: {
    spreadsheetToken: string;
    sheetId: string;
    heightsPath: string;
    cwd: string;
    timeoutMs?: number;
  }): Promise<unknown> {
    assertRelativePath(opts.heightsPath);
    return this.executeData([
      ...this.profile(), 'sheets', '+rows-resize',
      '--spreadsheet-token', opts.spreadsheetToken,
      '--sheet-id', opts.sheetId,
      '--heights', `@${ensureDotSlash(opts.heightsPath)}`,
      '--as', this.identityMode, '--format', 'json',
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
  }

  async sheetDimInsert(opts: {
    spreadsheetToken: string;
    sheetId: string;
    position: string;
    count: number;
    timeoutMs?: number;
  }): Promise<unknown> {
    return this.executeData([
      ...this.profile(), 'sheets', '+dim-insert',
      '--spreadsheet-token', opts.spreadsheetToken,
      '--sheet-id', opts.sheetId,
      '--position', opts.position,
      '--count', String(opts.count),
      '--as', this.identityMode, '--format', 'json',
    ], { timeoutMs: opts.timeoutMs ?? LARGE_IO_TIMEOUT_MS });
  }
}

function extractXml(data: unknown): string {
  if (typeof data === 'string' && data.trim().length > 0) return data;
  const record = asRecord(data);
  const docObj = asRecord(record.document);
  if (typeof docObj.content === 'string' && docObj.content.trim().length > 0) {
    return docObj.content;
  }
  for (const key of ['xml', 'content', 'body', 'doc']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return JSON.stringify(data);
}
