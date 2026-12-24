import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createApp } from '../app';
import { LarkCliAdapter } from '../lark/cliAdapter';
import { ConfigStore } from '../store/configStore';
import { JobStore } from '../store/jobStore';
import { MigrationEngine } from '../engine/migrator';

async function requestJson(
  baseUrl: string,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown>; text: string }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // e.g. CSV
  }
  return { status: res.status, data, text };
}

describe('Express API integration', () => {
  let baseDir: string;
  let server: http.Server;
  let baseUrl: string;
  let mockAdapter: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(os.tmpdir(), 'api-test-'));
    mockAdapter = {
      configInit: vi.fn().mockResolvedValue(undefined),
      authStatus: vi.fn().mockResolvedValue({
        profileName: 'wiki-migrator-src',
        brand: 'feishu',
        identity: 'user',
        verified: true,
        userName: '测试用户',
        scopes: ['wiki:wiki'],
      }),
      authStart: vi.fn().mockResolvedValue({
        deviceCode: 'dev_123',
        verificationUrl: 'https://accounts.feishu.cn/device?code=ABC',
        data: {},
      }),
      authComplete: vi.fn().mockResolvedValue({
        profileName: 'wiki-migrator-src',
        brand: 'feishu',
        identity: 'user',
        verified: true,
        userName: '测试用户',
        scopes: ['wiki:wiki'],
      }),
      authLogout: vi.fn().mockResolvedValue(undefined),
      listSpaces: vi.fn().mockResolvedValue([{ spaceId: '7160145948494381236', name: '研发知识库' }]),
      getNode: vi.fn().mockResolvedValue({
        nodeToken: 'wk_root',
        spaceId: '7160145948494381236',
        title: '根页面',
        nodeType: 'origin',
        objType: 'docx',
        objToken: 'dox_root',
        hasChild: false,
      }),
      listNodes: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
    };

    const configStore = new ConfigStore({ baseDir });
    const jobStore = new JobStore({ baseDir });
    const engine = new MigrationEngine({ jobStore, sleep: async () => undefined });
    const { app } = createApp({
      configStore,
      jobStore,
      engine,
      adapterFactory: () => mockAdapter as unknown as LarkCliAdapter,
    });

    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(baseDir, { recursive: true, force: true });
  });

  it('configures both orgs without persisting appSecret, generates QR auth, scans wiki, and exports CSV report', async () => {
    const health = await requestJson(baseUrl, 'GET', '/api/health');
    expect(health.status).toBe(200);
    expect(health.data.ok).toBe(true);

    const cfgSrc = await requestJson(baseUrl, 'POST', '/api/org/source/configure', {
      brand: 'feishu',
      appId: 'cli_src_01',
      appSecret: 'secret_src_01',
      identityMode: 'user',
    });
    expect(cfgSrc.status).toBe(200);
    expect(JSON.stringify(cfgSrc.data)).not.toContain('secret_src_01');

    const cfgDst = await requestJson(baseUrl, 'POST', '/api/org/target/configure', {
      brand: 'feishu',
      appId: 'cli_dst_02',
      appSecret: 'secret_dst_02',
      identityMode: 'bot',
    });
    expect(cfgDst.status).toBe(200);

    // Start OAuth Device Flow on source -> QR data URL returned
    const authStart = await requestJson(baseUrl, 'POST', '/api/org/source/auth/start');
    expect(authStart.status).toBe(200);
    const session = authStart.data.session as Record<string, string>;
    expect(session.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(session.verificationUrl).toBe('https://accounts.feishu.cn/device?code=ABC');

    // List spaces on target (bot mode)
    const spaces = await requestJson(baseUrl, 'GET', '/api/org/target/spaces');
    expect(spaces.status).toBe(200);
    expect((spaces.data.spaces as unknown[]).length).toBe(1);

    // Scan wiki -> creates job
    const scan = await requestJson(baseUrl, 'POST', '/api/wiki/scan', {
      sourceInput: 'https://org-a.feishu.cn/wiki/wk_root',
      targetInput: '7160145948494381236',
    });
    expect(scan.status).toBe(200);
    const job = scan.data.job as { jobId: string; nodes: unknown[] };
    expect(job.nodes).toHaveLength(1);

    // CSV report download
    const csvRes = await requestJson(baseUrl, 'GET', `/api/jobs/${job.jobId}/report.csv`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.text).toContain('source_node_token,source_title');
    expect(csvRes.text).toContain('wk_root,根页面');
  });
});
