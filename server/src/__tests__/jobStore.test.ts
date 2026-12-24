import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ConfigStore } from '../store/configStore';
import { JobStore } from '../store/jobStore';
import type { MigrationJob } from '../../../shared/types';

describe('JobStore', () => {
  let baseDir: string;
  let store: JobStore;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(os.tmpdir(), 'jobstore-'));
    store = new JobStore({ baseDir });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it('creates a job and persists it to job.json', async () => {
    const job = await store.createJob({ docxMode: 'word-export', retryLimit: 5 }, { jobId: 'job-1' });

    expect(job.jobId).toBe('job-1');
    expect(job.status).toBe('pending');
    expect(job.options.docxMode).toBe('word-export');
    expect(job.options.retryLimit).toBe(5);
    expect(job.nodes).toEqual([]);
    expect(job.tokenMapping).toEqual({});

    const raw = await readFile(path.join(baseDir, 'jobs', 'job-1', 'job.json'), 'utf8');
    const persisted = JSON.parse(raw) as MigrationJob;
    expect(persisted.jobId).toBe('job-1');
    expect(persisted.options).toMatchObject({ docxMode: 'word-export', retryLimit: 5 });
  });

  it('applies default migration options when omitted', async () => {
    const job = await store.createJob({}, { jobId: 'job-default' });
    expect(job.options).toEqual({
      docxMode: 'xml-first',
      copyCovers: true,
      rewriteLinks: true,
      retryLimit: 3,
      concurrency: 4,
      timeoutMinutes: 10,
    });
  });

  it('getJob returns the job and null for unknown ids', async () => {
    await store.createJob({}, { jobId: 'job-1' });
    const found = await store.getJob('job-1');
    expect(found?.jobId).toBe('job-1');
    expect(await store.getJob('missing')).toBeNull();
  });

  it('listJobs returns jobs sorted by createdAt descending', async () => {
    await store.createJob({}, { jobId: 'older', createdAt: '2026-01-01T00:00:00.000Z' });
    await store.createJob({}, { jobId: 'newer', createdAt: '2026-02-01T00:00:00.000Z' });

    const jobs = await store.listJobs();
    expect(jobs.map((j) => j.jobId)).toEqual(['newer', 'older']);
  });

  it('saveJob persists changes and bumps updatedAt', async () => {
    const job = await store.createJob({}, { jobId: 'job-1', createdAt: '2026-01-01T00:00:00.000Z' });
    job.status = 'running';
    job.sourceSpaceId = 'space_src';
    await store.saveJob(job);

    const reloaded = await store.getJob('job-1');
    expect(reloaded?.status).toBe('running');
    expect(reloaded?.sourceSpaceId).toBe('space_src');
    expect(reloaded?.updatedAt).not.toBe(job.updatedAt);
  });

  it('updateNode creates a new record and updates an existing one', async () => {
    await store.createJob({}, { jobId: 'job-1' });

    const withNew = await store.updateNode('job-1', 'node-1', {
      title: 'Page 1',
      objType: 'docx',
      status: 'in_progress',
    });
    expect(withNew.nodes).toHaveLength(1);
    expect(withNew.nodes[0]).toMatchObject({ nodeToken: 'node-1', title: 'Page 1', status: 'in_progress' });

    const updated = await store.updateNode('job-1', 'node-1', {
      status: 'completed',
      targetObjToken: 'docx_dst_1',
      attempts: 2,
    });
    expect(updated.nodes).toHaveLength(1);
    expect(updated.nodes[0]).toMatchObject({ status: 'completed', targetObjToken: 'docx_dst_1', title: 'Page 1' });
  });

  it('setTokenMapping merges new mappings', async () => {
    await store.createJob({}, { jobId: 'job-1', tokenMapping: { a: '1' } });

    const job = await store.setTokenMapping('job-1', { b: '2', a: 'overwritten' });
    expect(job.tokenMapping).toEqual({ a: 'overwritten', b: '2' });
  });

  it('appendLog writes JSONL and getLogs reads it back', async () => {
    await store.createJob({}, { jobId: 'job-1' });

    await store.appendLog('job-1', { level: 'info', message: 'starting' });
    await store.appendLog('job-1', { level: 'error', message: 'failed', nodeToken: 'node-1' });

    const logs = await store.getLogs('job-1');
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatchObject({ level: 'info', message: 'starting' });
    expect(logs[1]).toMatchObject({ level: 'error', message: 'failed', nodeToken: 'node-1' });
    expect(logs.every((l) => typeof l.ts === 'string' && l.ts.length > 0)).toBe(true);
  });

  it('getLogs returns [] when no log file exists', async () => {
    await store.createJob({}, { jobId: 'job-1' });
    expect(await store.getLogs('job-1')).toEqual([]);
  });

  it('getJobStagingDir is a directory under the job dir and exists after create', async () => {
    await store.createJob({}, { jobId: 'job-1' });
    const staging = store.getJobStagingDir('job-1');
    expect(staging).toBe(path.join(baseDir, 'jobs', 'job-1', 'staging'));
    await expect(readdir(staging)).resolves.toEqual([]);
  });

  it('writes job.json atomically without leaving temp files', async () => {
    const job = await store.createJob({}, { jobId: 'job-1' });
    job.status = 'running';
    await store.saveJob(job);

    const entries = await readdir(path.join(baseDir, 'jobs', 'job-1'));
    expect(entries.some((e) => e.includes('.tmp'))).toBe(false);
    expect(entries).toContain('job.json');
  });
});

describe('ConfigStore', () => {
  let baseDir: string;
  let store: ConfigStore;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(os.tmpdir(), 'configstore-'));
    store = new ConfigStore({ baseDir });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it('round-trips non-secret dual-org config', async () => {
    const config = {
      source: {
        brand: 'feishu' as const,
        appId: 'cli_src',
        profileName: 'wiki-migrator-src',
        identityMode: 'user' as const,
        configured: true,
      },
      target: {
        brand: 'feishu' as const,
        appId: 'cli_dst',
        profileName: 'wiki-migrator-dst',
        identityMode: 'bot' as const,
        configured: true,
      },
      lastSourceUrl: 'https://org-a.feishu.cn/wiki/xyz',
      lastTargetUrl: 'https://org-b.feishu.cn/wiki/abc',
    };
    await store.save(config);

    const loaded = await store.load();
    expect(loaded).toEqual(config);
  });

  it('never writes appSecret to disk', async () => {
    await store.patchOrg('source', { appId: 'cli_123', configured: true });

    const raw = await readFile(store.configPath, 'utf8');
    expect(raw).not.toContain('appSecret');
    expect(raw).not.toContain('app_secret');
  });

  it('refuses to persist a config that carries a secret key (including nested)', async () => {
    const bad = {
      source: {
        brand: 'feishu',
        appId: 'cli_123',
        profileName: 'wiki-migrator-src',
        identityMode: 'user',
        configured: false,
        appSecret: 'shhh',
      },
      target: {
        brand: 'feishu',
        appId: 'cli_456',
        profileName: 'wiki-migrator-dst',
        identityMode: 'user',
        configured: false,
      },
    };
    await expect(store.save(bad as never)).rejects.toThrow(/secret/);
  });

  it('patchOrg and patchUrls merge independently per org side', async () => {
    await store.patchOrg('source', { appId: 'cli_a', configured: true });
    await store.patchOrg('target', { appId: 'cli_b', identityMode: 'bot', configured: true });
    const next = await store.patchUrls({
      lastSourceUrl: 'https://org-a.feishu.cn/wiki/1',
      lastTargetUrl: 'https://org-b.feishu.cn/wiki/2',
    });

    expect(next.source.appId).toBe('cli_a');
    expect(next.target.appId).toBe('cli_b');
    expect(next.target.identityMode).toBe('bot');
    expect(next.lastSourceUrl).toBe('https://org-a.feishu.cn/wiki/1');
    expect(next.lastTargetUrl).toBe('https://org-b.feishu.cn/wiki/2');
  });

  it('load returns default dual-org config when no file exists', async () => {
    const defaults = await store.load();
    expect(defaults.source.profileName).toBe('wiki-migrator-src');
    expect(defaults.target.profileName).toBe('wiki-migrator-dst');
    expect(defaults.source.configured).toBe(false);
    expect(defaults.target.configured).toBe(false);
  });
});
