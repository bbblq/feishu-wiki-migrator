/**
 * Persistent migration job store.
 *
 * Layout (under `data/` by default):
 *   jobs/<jobId>/job.json       — atomic write (temp file + rename)
 *   jobs/<jobId>/logs.jsonl     — append-only JSON-lines log
 *   jobs/<jobId>/staging/       — working directory for lark-cli file commands
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import type {
  MigrationJob,
  MigrationLogEntry,
  MigrationOptions,
  NodeMigrationRecord,
} from '../../../shared/types';

const DEFAULT_OPTIONS: MigrationOptions = {
  docxMode: 'xml-first',
  copyCovers: true,
  rewriteLinks: true,
  retryLimit: 3,
  concurrency: 4,
  timeoutMinutes: 10,
};

function generateJobId(): string {
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  return `${ts}-${randomUUID().slice(0, 8)}`;
}

const fileWriteQueues = new Map<string, Promise<void>>();

function enqueueFileWrite<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileWriteQueues.get(filePath) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  fileWriteQueues.set(filePath, prev.then(() => next));
  return prev.then(async () => {
    try {
      return await fn();
    } finally {
      release();
    }
  });
}

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await enqueueFileWrite(filePath, async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const content = `${JSON.stringify(value, null, 2)}\n`;
    const tmpPath = `${filePath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      await fs.writeFile(tmpPath, content, 'utf8');
      // Windows NTFS / Defender can transiently return EPERM / EBUSY / EACCES on rename
      let lastErr: unknown;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          await fs.rename(tmpPath, filePath);
          return;
        } catch (err) {
          lastErr = err;
          const code = isErrno(err) ? err.code : '';
          if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
            throw err;
          }
          await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
        }
      }
      // Fallback: write directly in place if Windows holds a rename lock
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      await fs.writeFile(filePath, content, 'utf8');
      void lastErr;
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  });
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return !!err && typeof err === 'object' && 'code' in (err as object);
}

export class JobStore {
  private readonly jobsDir: string;

  constructor(options?: { baseDir?: string }) {
    const baseDir = options?.baseDir ?? path.resolve(process.cwd(), 'data');
    this.jobsDir = path.join(baseDir, 'jobs');
  }

  private jobDir(jobId: string): string {
    return path.join(this.jobsDir, jobId);
  }

  private jobPath(jobId: string): string {
    return path.join(this.jobDir(jobId), 'job.json');
  }

  private logsPath(jobId: string): string {
    return path.join(this.jobDir(jobId), 'logs.jsonl');
  }

  /** Working directory used as `cwd` for lark-cli file commands. */
  getJobStagingDir(jobId: string): string {
    return path.join(this.jobDir(jobId), 'staging');
  }

  async createJob(
    options: Partial<MigrationOptions> = {},
    init: Partial<MigrationJob> = {},
  ): Promise<MigrationJob> {
    const jobId = init.jobId ?? generateJobId();
    const now = new Date().toISOString();
    const job: MigrationJob = {
      jobId,
      createdAt: init.createdAt ?? now,
      updatedAt: init.updatedAt ?? now,
      status: init.status ?? 'pending',
      sourceSpaceId: init.sourceSpaceId,
      targetSpaceId: init.targetSpaceId,
      rootNodeToken: init.rootNodeToken,
      options: { ...DEFAULT_OPTIONS, ...options },
      nodes: init.nodes ?? [],
      tokenMapping: init.tokenMapping ?? {},
      error: init.error,
    };
    await fs.mkdir(this.getJobStagingDir(jobId), { recursive: true });
    return this.saveJob(job);
  }

  async getJob(jobId: string): Promise<MigrationJob | null> {
    try {
      const raw = await fs.readFile(this.jobPath(jobId), 'utf8');
      return JSON.parse(raw) as MigrationJob;
    } catch (err) {
      if (isErrno(err) && err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async listJobs(): Promise<MigrationJob[]> {
    await fs.mkdir(this.jobsDir, { recursive: true });
    const entries = await fs.readdir(this.jobsDir, { withFileTypes: true });
    const jobs: MigrationJob[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const job = await this.getJob(entry.name);
      if (job) jobs.push(job);
    }
    jobs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return jobs;
  }

  async saveJob(job: MigrationJob): Promise<MigrationJob> {
    const next: MigrationJob = { ...job, updatedAt: new Date().toISOString() };
    await atomicWriteJson(this.jobPath(job.jobId), next);
    return next;
  }

  async updateNode(
    jobId: string,
    nodeToken: string,
    patch: Partial<NodeMigrationRecord>,
  ): Promise<MigrationJob> {
    const job = await this.requireJob(jobId);
    const index = job.nodes.findIndex((n) => n.nodeToken === nodeToken);
    if (index === -1) {
      const base: NodeMigrationRecord = {
        nodeToken,
        title: patch.title ?? '',
        nodeType: patch.nodeType ?? 'origin',
        objType: patch.objType ?? 'file',
        status: patch.status ?? 'pending',
        attempts: patch.attempts ?? 0,
      };
      job.nodes.push({ ...base, ...patch, nodeToken });
    } else {
      job.nodes[index] = { ...job.nodes[index], ...patch, nodeToken };
    }
    return this.saveJob(job);
  }

  async setTokenMapping(jobId: string, mapping: Record<string, string>): Promise<MigrationJob> {
    const job = await this.requireJob(jobId);
    job.tokenMapping = { ...job.tokenMapping, ...mapping };
    return this.saveJob(job);
  }

  async appendLog(
    jobId: string,
    entry: Omit<MigrationLogEntry, 'ts'> & { ts?: string },
  ): Promise<void> {
    await fs.mkdir(this.jobDir(jobId), { recursive: true });
    const line: MigrationLogEntry = {
      ts: entry.ts ?? new Date().toISOString(),
      level: entry.level,
      message: entry.message,
      ...(entry.nodeToken !== undefined ? { nodeToken: entry.nodeToken } : {}),
      ...(entry.context !== undefined ? { context: entry.context } : {}),
    };
    await fs.appendFile(this.logsPath(jobId), `${JSON.stringify(line)}\n`, 'utf8');
  }

  async getLogs(jobId: string): Promise<MigrationLogEntry[]> {
    try {
      const raw = await fs.readFile(this.logsPath(jobId), 'utf8');
      return raw
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as MigrationLogEntry);
    } catch (err) {
      if (isErrno(err) && err.code === 'ENOENT') return [];
      throw err;
    }
  }

  private async requireJob(jobId: string): Promise<MigrationJob> {
    const job = await this.getJob(jobId);
    if (!job) throw new Error(`job not found: ${jobId}`);
    return job;
  }
}
