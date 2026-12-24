/**
 * Persists non-secret dual-org connection metadata in `data/config.json`.
 *
 * IMPORTANT: this store never writes `appSecret` (or any secret) to disk.
 * `OrgConfig` does not have an `appSecret` field, and `save` recursively
 * refuses to persist any object containing secret-bearing keys.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { AppConfig, OrgConfig } from '../../../shared/types';

export type OrgSide = 'source' | 'target';

export function defaultAppConfig(): AppConfig {
  return {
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
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Recursive defensive guard: refuse to persist anything that smells like a secret. */
function assertNoSecret(value: unknown): void {
  if (!isRecord(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    if (/secret|password|token/i.test(key)) {
      throw new Error(`refusing to persist secret-bearing key: ${key}`);
    }
    assertNoSecret(nested);
  }
}

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    await fs.writeFile(tmpPath, content, 'utf8');
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await fs.rename(tmpPath, filePath);
        return;
      } catch (err) {
        const code = isErrno(err) ? err.code : '';
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw err;
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
      }
    }
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    await fs.writeFile(filePath, content, 'utf8');
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return !!err && typeof err === 'object' && 'code' in (err as object);
}

export class ConfigStore {
  private readonly filePath: string;

  constructor(options?: { baseDir?: string }) {
    const baseDir = options?.baseDir ?? path.resolve(process.cwd(), 'data');
    this.filePath = path.join(baseDir, 'config.json');
  }

  get configPath(): string {
    return this.filePath;
  }

  async load(): Promise<AppConfig> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      assertNoSecret(parsed);
      const defaults = defaultAppConfig();
      const rec = isRecord(parsed) ? parsed : {};
      return {
        source: { ...defaults.source, ...(isRecord(rec.source) ? (rec.source as Partial<OrgConfig>) : {}) },
        target: { ...defaults.target, ...(isRecord(rec.target) ? (rec.target as Partial<OrgConfig>) : {}) },
        lastSourceUrl: typeof rec.lastSourceUrl === 'string' ? rec.lastSourceUrl : undefined,
        lastTargetUrl: typeof rec.lastTargetUrl === 'string' ? rec.lastTargetUrl : undefined,
      };
    } catch (err) {
      if (isErrno(err) && err.code === 'ENOENT') return defaultAppConfig();
      throw err;
    }
  }

  async save(config: AppConfig): Promise<void> {
    assertNoSecret(config);
    await atomicWriteJson(this.filePath, config);
  }

  async patchOrg(side: OrgSide, patch: Partial<OrgConfig>): Promise<AppConfig> {
    assertNoSecret(patch);
    const current = await this.load();
    const next: AppConfig = {
      ...current,
      [side]: { ...current[side], ...patch },
    };
    await this.save(next);
    return next;
  }

  async patchUrls(urls: { lastSourceUrl?: string; lastTargetUrl?: string }): Promise<AppConfig> {
    const current = await this.load();
    const next: AppConfig = {
      ...current,
      ...(urls.lastSourceUrl !== undefined ? { lastSourceUrl: urls.lastSourceUrl } : {}),
      ...(urls.lastTargetUrl !== undefined ? { lastTargetUrl: urls.lastTargetUrl } : {}),
    };
    await this.save(next);
    return next;
  }

  async clear(): Promise<void> {
    try {
      await fs.unlink(this.filePath);
    } catch (err) {
      if (!(isErrno(err) && err.code === 'ENOENT')) throw err;
    }
  }
}
