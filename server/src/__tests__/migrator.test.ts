import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { LarkCliAdapter, LarkCliError } from '../lark/cliAdapter';
import { JobStore } from '../store/jobStore';
import {
  MigrationEngine,
  buildMigrationReport,
  detectImageExtension,
  extractWhiteboardImageTokens,
  formatMappingCsv,
  prepareWhiteboardRawJsonForTarget,
} from '../engine/migrator';

function createMockAdapters() {
  const createdOrder: string[] = [];

  const source = {
    fetchDocxXml: vi.fn().mockImplementation(async (doc: string) => ({
      xml: `<title>DOC_${doc}</title><p>正文</p><img token="img_1" width="400"/><figure view-type="Card"><source token="att_1" name="附件.pdf"/></figure>`,
      documentId: `obj_${doc}`,
      raw: {},
    })),
    mediaDownload: vi.fn().mockImplementation(async ({ outputPath, cwd }: { outputPath: string; cwd: string }) => {
      const target = path.resolve(cwd, outputPath.replace(/^\.\//, ''));
      const saved = path.extname(target) ? target : `${target}.png`;
      await writeFile(saved, 'binary-media');
      return { outputPath, savedPath: saved, raw: {} };
    }),
    resourceDownload: vi.fn().mockImplementation(async ({ outputPath, cwd }: { outputPath: string; cwd: string }) => {
      const saved = path.resolve(cwd, `${outputPath.replace(/^\.\//, '')}.jpg`);
      await writeFile(saved, 'cover-bytes');
      return { outputPath, savedPath: saved, raw: {} };
    }),
    driveExport: vi.fn().mockImplementation(async ({ fileExtension, outputDir, fileName, cwd }: { fileExtension: string; outputDir: string; fileName: string; cwd: string }) => {
      const saved = path.resolve(cwd, outputDir.replace(/^\.\//, ''), fileName);
      await writeFile(saved, `exported-${fileExtension}`);
      return { ready: true, timedOut: false, filePath: saved, raw: {} };
    }),
    taskResult: vi.fn().mockResolvedValue({ ready: true, fileToken: 'ft_exp', raw: {} }),
    exportDownload: vi.fn().mockResolvedValue({}),
    downloadFile: vi.fn().mockImplementation(async ({ outputPath, cwd }: { outputPath: string; cwd: string }) => {
      const saved = path.resolve(cwd, outputPath.replace(/^\.\//, ''));
      await writeFile(saved, 'raw-zip-bytes');
      return { outputPath, raw: {} };
    }),
  } as unknown as LarkCliAdapter;

  const target = {
    createDocxFromXml: vi.fn().mockImplementation(async ({ xmlPath }: { xmlPath: string }) => {
      const base = path.basename(xmlPath).replace(/(?:\.create|\.fixup)?\.xml$/, '');
      return { objToken: `new_docx_${base}`, url: `https://org-b.feishu.cn/docx/new_docx_${base}`, raw: {} };
    }),
    updateDocxOverwriteXml: vi.fn().mockResolvedValue({}),
    resourceUpdate: vi.fn().mockResolvedValue({}),
    driveImport: vi.fn().mockImplementation(async ({ type, name, filePath }: { type: string; name: string; filePath: string }) => {
      const base = path.basename(filePath, path.extname(filePath));
      return { ready: true, timedOut: false, objToken: `new_${type}_${base}`, token: `new_${type}_${base}`, url: `https://org-b.feishu.cn/${type}/new_${type}_${base}`, raw: { name } };
    }),
    moveToWiki: vi.fn().mockImplementation(async ({ objToken, targetParentToken }: { objToken: string; targetParentToken?: string }) => {
      const wk = `wk_dst_${objToken}`;
      createdOrder.push(`${wk}@${targetParentToken ?? 'ROOT'}`);
      return { ready: true, wikiToken: wk, nodeToken: wk, raw: {} };
    }),
    uploadFile: vi.fn().mockImplementation(async ({ name, wikiToken }: { name: string; wikiToken?: string }) => {
      const ft = `new_file_${name}`;
      const nt = wikiToken ? `wk_dst_${ft}` : undefined;
      if (nt) createdOrder.push(`${nt}@${wikiToken}`);
      return { token: ft, fileToken: ft, nodeToken: nt, raw: { name } };
    }),
    createNode: vi.fn().mockImplementation(async ({ title, nodeType, parentNodeToken, originNodeToken }: { title: string; nodeType?: string; parentNodeToken?: string; originNodeToken?: string }) => {
      const nt = `wk_dst_node_${title}`;
      createdOrder.push(`${nt}@${parentNodeToken ?? 'ROOT'}(${nodeType ?? 'origin'}:${originNodeToken ?? title})`);
      return { nodeToken: nt, objToken: `obj_node_${title}`, title, nodeType: nodeType ?? 'origin', objType: 'docx', hasChild: false };
    }),
    updateTitle: vi.fn().mockResolvedValue({}),
    taskResult: vi.fn().mockResolvedValue({ ready: true, token: 'polled_tok', wikiToken: 'polled_wk', raw: {} }),
  } as unknown as LarkCliAdapter;

  return { source, target, createdOrder };
}

describe('MigrationEngine', () => {
  let baseDir: string;
  let jobStore: JobStore;
  let engine: MigrationEngine;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(os.tmpdir(), 'migrator-'));
    jobStore = new JobStore({ baseDir });
    engine = new MigrationEngine({
      jobStore,
      sleep: async () => undefined,
      baseRetryDelayMs: 1,
      pollIntervalMs: 1,
      maxPollAttempts: 3,
    });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it('migrates full multi-type tree in exact order, handles attachments/covers, and rebuilds shortcuts in Phase 2', async () => {
    const { source, target, createdOrder } = createMockAdapters();

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: true, rewriteLinks: true, retryLimit: 2 },
      {
        jobId: 'job-multi',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          { nodeToken: 'src_doc', title: '1. 架构文档', nodeType: 'origin', objType: 'docx', sourceObjToken: 'dox_1', order: 0, selected: true, status: 'pending', attempts: 0 },
          { nodeToken: 'src_file', title: '2. 源码包.zip', nodeType: 'origin', objType: 'file', parentSourceToken: 'src_doc', sourceObjToken: 'fil_2', order: 0, selected: true, status: 'pending', attempts: 0 },
          { nodeToken: 'src_base', title: '3. 需求台账', nodeType: 'origin', objType: 'bitable', parentSourceToken: 'src_doc', sourceObjToken: 'bas_3', order: 1, selected: true, status: 'pending', attempts: 0 },
          { nodeToken: 'src_sheet', title: '4. 排期表', nodeType: 'origin', objType: 'sheet', sourceObjToken: 'sht_4', order: 1, selected: true, status: 'pending', attempts: 0 },
          { nodeToken: 'src_sc_in', title: '快捷方式-架构', nodeType: 'shortcut', objType: 'docx', originSourceToken: 'src_doc', order: 2, selected: true, status: 'pending', attempts: 0 },
          { nodeToken: 'src_sc_out', title: '快捷方式-外部', nodeType: 'shortcut', objType: 'docx', originSourceToken: 'outside_tok', order: 3, selected: true, status: 'pending', attempts: 0 },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');

    // Verify exact parent mounting and sibling order within each parent bucket!
    const rootMounts = createdOrder.filter((x) => x.endsWith('@ROOT'));
    expect(rootMounts).toEqual(['wk_dst_new_docx_src_doc@ROOT', 'wk_dst_new_sheet_src_sheet@ROOT']);
    const childMounts = createdOrder.filter((x) => x.endsWith('@wk_dst_new_docx_src_doc'));
    expect(childMounts).toEqual([
      'wk_dst_new_file_2. 源码包.zip@wk_dst_new_docx_src_doc',
      'wk_dst_new_bitable_src_base@wk_dst_new_docx_src_doc',
    ]);
    expect(createdOrder[createdOrder.length - 1]).toContain('(shortcut:wk_dst_new_docx_src_doc)');

    // Inline image + attachment downloaded and cover copied
    expect(source.mediaDownload).toHaveBeenCalledTimes(2);
    expect(source.resourceDownload).toHaveBeenCalledTimes(1);
    expect(target.resourceUpdate).toHaveBeenCalledTimes(1);

    // Out-of-scope shortcut skipped cleanly with warning
    const scOut = finished.nodes.find((n) => n.nodeToken === 'src_sc_out')!;
    expect(scOut.status).toBe('skipped');
    expect(scOut.warnings?.[0]).toContain('不在本次迁移范围内');

    // Report and CSV export
    const report = buildMigrationReport(finished);
    expect(report.completedNodes).toBe(5);
    expect(report.skippedNodes).toBe(1);
    expect(report.failedNodes).toBe(0);

    const csv = formatMappingCsv(finished);
    expect(csv).toContain('source_node_token,source_title,source_url');
    expect(csv).toContain('src_doc,1. 架构文档,https://www.feishu.cn/wiki/src_doc');
  });

  it('falls back to Word export when docx XML create fails, and falls back to xlsx when bitable .base fails', async () => {
    const { source, target } = createMockAdapters();
    (target.createDocxFromXml as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('unsupported xml block'));
    (source.driveExport as ReturnType<typeof vi.fn>).mockImplementation(async ({ fileExtension, outputDir, fileName, cwd }: { fileExtension: string; outputDir: string; fileName: string; cwd: string }) => {
      if (fileExtension === 'base') {
        throw new Error('file exceeds 20MB limit');
      }
      const saved = path.resolve(cwd, outputDir.replace(/^\.\//, ''), fileName);
      await writeFile(saved, `ok-${fileExtension}`);
      return { ready: true, timedOut: false, filePath: saved, raw: {} };
    });

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false },
      {
        jobId: 'job-fallback',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          { nodeToken: 'n_doc', title: '复杂文档', nodeType: 'origin', objType: 'docx', sourceObjToken: 'dox_c', status: 'pending', attempts: 0 },
          { nodeToken: 'n_base', title: '超大台账', nodeType: 'origin', objType: 'bitable', sourceObjToken: 'bas_big', status: 'pending', attempts: 0 },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');
    expect(finished.nodes[0].strategyUsed).toBe('word-fallback');
    expect(finished.nodes[0].warnings?.[0]).toContain('Word(.docx)');
    expect(finished.nodes[1].strategyUsed).toBe('bitable-xlsx-fallback');
    expect(finished.nodes[1].warnings?.[0]).toContain('.xlsx');
  });

  it('retries concurrency/rate-limit errors, supports pause/resume idempotency, and retryFailed', async () => {
    const { source, target } = createMockAdapters();
    let importAttempts = 0;
    (target.driveImport as ReturnType<typeof vi.fn>).mockImplementation(async ({ type }: { type: string }) => {
      importAttempts += 1;
      if (importAttempts === 1) {
        throw new LarkCliError({ message: 'conflict', code: 232140101 });
      }
      if (importAttempts === 3) {
        throw new LarkCliError({ message: 'no access', code: 131006 });
      }
      return { ready: true, timedOut: false, objToken: `new_${type}_${importAttempts}`, raw: {} };
    });

    const job = await jobStore.createJob(
      { docxMode: 'word-export', retryLimit: 2, concurrency: 1 },
      {
        jobId: 'job-retry',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          { nodeToken: 'n1', title: '表1', nodeType: 'origin', objType: 'sheet', sourceObjToken: 's1', status: 'pending', attempts: 0 },
          { nodeToken: 'n2', title: '表2', nodeType: 'origin', objType: 'sheet', sourceObjToken: 's2', status: 'pending', attempts: 0 },
        ],
      },
    );

    const firstPass = await engine.run(job.jobId, { source, target });
    expect(firstPass.status).toBe('failed');
    expect(firstPass.nodes[0].status).toBe('completed'); // retried 232140101 and succeeded!
    expect(firstPass.nodes[1].status).toBe('failed'); // 131006 permission denied not retried

    // Now retryFailed: n1 MUST NOT be re-imported, only n2 runs and succeeds
    const secondPass = await engine.retryFailed(job.jobId, { source, target });
    expect(secondPass.status).toBe('completed');
    expect(secondPass.nodes[0].targetObjToken).toBe('new_sheet_2');
    expect(secondPass.nodes[1].status).toBe('completed');
    expect(importAttempts).toBe(4);
  });

  it('prefetches multiple source nodes concurrently while mounting in exact original order', async () => {
    const { source, target, createdOrder } = createMockAdapters();
    let inFlight = 0;
    let maxInFlight = 0;

    (source.driveExport as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ token, fileExtension, outputDir, fileName, cwd }: { token: string; fileExtension: string; outputDir: string; fileName: string; cwd: string }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Intentionally make earlier node slower than later nodes to prove ordered mount!
        const delayMs = token === 's1' ? 40 : 5;
        await new Promise((r) => setTimeout(r, delayMs));
        const saved = path.resolve(cwd, outputDir.replace(/^\.\//, ''), fileName);
        await writeFile(saved, `exported-${token}-${fileExtension}`);
        inFlight -= 1;
        return { ready: true, timedOut: false, filePath: saved, raw: {} };
      },
    );

    const job = await jobStore.createJob(
      { docxMode: 'word-export', concurrency: 4, retryLimit: 1 },
      {
        jobId: 'job-concurrent',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          { nodeToken: 'n1', title: '一、慢表', nodeType: 'origin', objType: 'sheet', sourceObjToken: 's1', order: 0, status: 'pending', attempts: 0 },
          { nodeToken: 'n2', title: '二、快表A', nodeType: 'origin', objType: 'sheet', sourceObjToken: 's2', order: 1, status: 'pending', attempts: 0 },
          { nodeToken: 'n3', title: '三、快表B', nodeType: 'origin', objType: 'sheet', sourceObjToken: 's3', order: 2, status: 'pending', attempts: 0 },
          { nodeToken: 'n4', title: '四、快表C', nodeType: 'origin', objType: 'sheet', sourceObjToken: 's4', order: 3, status: 'pending', attempts: 0 },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');
    // Multiple exports actually ran in parallel
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    // Yet final mount order is strictly n1 -> n2 -> n3 -> n4!
    expect(createdOrder).toEqual([
      'wk_dst_new_sheet_n1@ROOT',
      'wk_dst_new_sheet_n2@ROOT',
      'wk_dst_new_sheet_n3@ROOT',
      'wk_dst_new_sheet_n4@ROOT',
    ]);
  });

  it('Phase 3 automatically backfills forward internal links from earlier docs to later docs and sheets', async () => {
    const { source, target } = createMockAdapters();
    const fixupXmls = new Map<string, string>();

    (source.fetchDocxXml as ReturnType<typeof vi.fn>).mockImplementation(async (doc: string) => {
      if (doc === 'wk_first') {
        return {
          xml: [
            '<title>目录总览</title>',
            '<p>详见 <a href="https://org-a.feishu.cn/wiki/wk_second#part1">第二篇</a></p>',
            '<p>排期见 <a href="https://org-a.feishu.cn/wiki/wk_sheet">总排期表</a> 和 <cite type="doc" doc-id="dox_second"/></p>',
          ].join('\n'),
          documentId: 'dox_first',
          raw: {},
        };
      }
      return {
        xml: '<title>第二篇</title><p>返回 <a href="https://org-a.feishu.cn/wiki/wk_first">目录总览</a></p>',
        documentId: 'dox_second',
        raw: {},
      };
    });

    (target.updateDocxOverwriteXml as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ doc, xmlPath, cwd }: { doc: string; xmlPath: string; cwd: string }) => {
        fixupXmls.set(doc, await readFile(path.resolve(cwd, xmlPath.replace(/^\.\//, '')), 'utf8'));
        return {};
      },
    );

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, rewriteLinks: true, concurrency: 2 },
      {
        jobId: 'job-forward-links',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        targetOrigin: 'https://org-b.feishu.cn',
        nodes: [
          { nodeToken: 'wk_first', title: '目录总览', nodeType: 'origin', objType: 'docx', sourceObjToken: 'dox_first', order: 0, status: 'pending', attempts: 0 },
          { nodeToken: 'wk_second', title: '第二篇', nodeType: 'origin', objType: 'docx', sourceObjToken: 'dox_second', order: 1, status: 'pending', attempts: 0 },
          { nodeToken: 'wk_sheet', title: '总排期表', nodeType: 'origin', objType: 'sheet', sourceObjToken: 'sht_third', order: 2, status: 'pending', attempts: 0 },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');

    const firstFixup =
      fixupXmls.get('https://org-b.feishu.cn/wiki/wk_dst_new_docx_wk_first') ??
      fixupXmls.get('new_docx_wk_first') ??
      '';
    expect(firstFixup).toContain('https://org-b.feishu.cn/wiki/wk_dst_new_docx_wk_second#part1');
    expect(firstFixup).toContain('https://org-b.feishu.cn/wiki/wk_dst_new_sheet_wk_sheet');
    expect(firstFixup).toContain('doc-id="new_docx_wk_second"');
    expect(finished.nodes[0].linksFixedCount).toBe(3);
    expect(finished.nodes[0].unresolvedLinks).toBeUndefined();
  });

  it('strips <sub-page-list/> during Drive docs +create and restores it in Phase 3 once mounted in Wiki', async () => {
    const { source, target } = createMockAdapters();
    let createXmlContent = '';
    let phase3XmlContent = '';

    (source.fetchDocxXml as ReturnType<typeof vi.fn>).mockResolvedValue({
      xml: '<title>项目目录</title><p>下级页面：</p><sub-page-list token="old_parent"/>',
      documentId: 'dox_parent',
      raw: {},
    });

    (target.createDocxFromXml as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ xmlPath, cwd }: { xmlPath: string; cwd: string }) => {
        createXmlContent = await readFile(path.resolve(cwd, xmlPath.replace(/^\.\//, '')), 'utf8');
        return { objToken: 'new_docx_parent', url: 'https://org-b.feishu.cn/docx/new_docx_parent', raw: {} };
      },
    );

    (target.updateDocxOverwriteXml as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ xmlPath, cwd }: { xmlPath: string; cwd: string }) => {
        phase3XmlContent = await readFile(path.resolve(cwd, xmlPath.replace(/^\.\//, '')), 'utf8');
        return {};
      },
    );

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, rewriteLinks: true, concurrency: 4 },
      {
        jobId: 'job-subpage',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          { nodeToken: 'wk_parent', title: '项目目录', nodeType: 'origin', objType: 'docx', sourceObjToken: 'dox_parent', order: 0, status: 'pending', attempts: 0 },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');
    expect(createXmlContent).not.toContain('<sub-page-list');
    expect(phase3XmlContent).toContain('<sub-page-list/>');
    expect(finished.nodes[0].hasSubPageList).toBe(true);
    expect(finished.nodes[0].subPageListFixed).toBe(true);
  });

  it('includes sourceUrl/targetUrl in report and CSV (with fallbackSourceOrigin) and forwards timeoutMinutes as timeoutMs', async () => {
    const { source, target } = createMockAdapters();
    (source.downloadFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('timeout uploading installer'));

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, timeoutMinutes: 25, retryLimit: 0 },
      {
        jobId: 'job-urls-timeout',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          {
            nodeToken: 'wk_ok_warn',
            title: '带警告文档',
            nodeType: 'origin',
            objType: 'mindnote',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
          {
            nodeToken: 'wk_fail_file',
            title: '超大安装包.exe',
            nodeType: 'origin',
            objType: 'file',
            order: 1,
            status: 'pending',
            attempts: 0,
          },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('failed');
    expect(source.downloadFile).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 25 * 60_000 }),
    );

    const report = buildMigrationReport(finished, 'https://org-a.feishu.cn');
    expect(report.degradations[0].sourceUrl).toBe('https://org-a.feishu.cn/wiki/wk_ok_warn');
    expect(report.failures[0].sourceUrl).toBe('https://org-a.feishu.cn/wiki/wk_fail_file');

    const csv = formatMappingCsv(finished, 'https://org-a.feishu.cn');
    expect(csv).toContain('https://org-a.feishu.cn/wiki/wk_fail_file');
    expect(csv).toContain('https://org-a.feishu.cn/wiki/wk_ok_warn');
  });

  it('migrates embedded <sheet> blocks natively with hex colors, formula exclusivity, merges, widths, and protects Phase 3 XML', async () => {
    const { source, target } = createMockAdapters();
    let writtenCells: Array<Array<Record<string, unknown>>> = [];
    let writtenWidths: Record<string, number> = {};
    let phase3Xml = '';

    (source.fetchDocxXml as ReturnType<typeof vi.fn>).mockResolvedValue({
      xml: [
        '<title>周报-含内嵌表格</title>',
        '<p>季度预算：</p>',
        '<sheet id="blk_sh1" sheet-id="nW2YrX" token="sht_src_1"></sheet>',
        '<sub-page-list/>',
      ].join('\n'),
      documentId: 'dox_src_sh',
      raw: {},
    });

    (source as unknown as Record<string, unknown>).sheetInfo = vi.fn().mockResolvedValue({
      range: 'A1:B2',
      sheetId: 'nW2YrX',
      mergedCells: ['A1:B1'],
      columnWidths: [{ cols: 'B:B', type: 'custom', width: 142 }],
      rowHeights: [{ rows: '1:1', type: 'custom', height: 32 }],
      raw: {},
    });
    (source as unknown as Record<string, unknown>).sheetCellsGet = vi.fn().mockResolvedValue({
      range: 'A1:B2',
      actualRange: 'A1:B2',
      rowIndices: [1, 2],
      colIndices: ['A', 'B'],
      hasMore: false,
      cells: [
        [
          {
            value: '负责人',
            cell_styles: {
              background_color: 'rgb(189, 215, 238)',
              font_color: 'rgb(0, 0, 0)',
              font_weight: 'bold',
              horizontal_alignment: 'center',
            },
            border_styles: {
              top: { style: 'solid', weight: 'thin', color: 'rgb(0, 0, 0)' },
            },
          },
          {},
        ],
        [
          { value: '张三' },
          { value: 130103.86, formula: '=SUM(B3:B5)' },
        ],
      ],
      raw: {},
    });

    (target.createDocxFromXml as ReturnType<typeof vi.fn>).mockResolvedValue({
      objToken: 'new_docx_sh',
      url: 'https://org-b.feishu.cn/docx/new_docx_sh',
      newBlocks: [{ blockId: 'blk_new_1', blockType: 'sheet', blockToken: 'sht_dst_1_sidDst1' }],
      raw: {},
    });

    (target as unknown as Record<string, unknown>).sheetInfo = vi.fn().mockResolvedValue({
      range: 'A1:A1',
      sheetId: 'sidDst1',
      mergedCells: [],
      columnWidths: [],
      rowHeights: [],
      raw: {},
    });
    const dstDimInsert = vi.fn().mockResolvedValue({});
    const dstCellsSet = vi.fn().mockImplementation(async ({ cellsPath, cwd }: { cellsPath: string; cwd: string }) => {
      writtenCells = JSON.parse(await readFile(path.resolve(cwd, cellsPath.replace(/^\.\//, '')), 'utf8'));
      return {};
    });
    const dstColsResize = vi.fn().mockImplementation(async ({ widthsPath, cwd }: { widthsPath: string; cwd: string }) => {
      writtenWidths = JSON.parse(await readFile(path.resolve(cwd, widthsPath.replace(/^\.\//, '')), 'utf8'));
      return {};
    });
    const dstRowsResize = vi.fn().mockResolvedValue({});
    const dstCellsMerge = vi.fn().mockResolvedValue({});

    Object.assign(target, {
      sheetDimInsert: dstDimInsert,
      sheetCellsSet: dstCellsSet,
      sheetColsResize: dstColsResize,
      sheetRowsResize: dstRowsResize,
      sheetCellsMerge: dstCellsMerge,
    });

    (target.updateDocxOverwriteXml as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ xmlPath, cwd }: { xmlPath: string; cwd: string }) => {
        phase3Xml = await readFile(path.resolve(cwd, xmlPath.replace(/^\.\//, '')), 'utf8');
        return {};
      },
    );

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, rewriteLinks: true, concurrency: 2 },
      {
        jobId: 'job-embedded-sheet',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          {
            nodeToken: 'wk_sh_doc',
            title: '周报-含内嵌表格',
            nodeType: 'origin',
            objType: 'docx',
            sourceObjToken: 'dox_src_sh',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');
    expect(finished.nodes[0].warnings).toBeUndefined();

    // Target blank sheet expanded from A1:A1 to A1:B2
    expect(dstDimInsert).toHaveBeenCalledTimes(2);
    // Cells written with hex colors and formula/value exclusivity
    expect(writtenCells[0][0].cell_styles).toMatchObject({
      background_color: '#bdd7ee',
      font_color: '#000000',
      font_weight: 'bold',
      horizontal_alignment: 'center',
    });
    expect(writtenCells[0][0].border_styles).toEqual({
      top: { style: 'solid', weight: 'thin', color: '#000000' },
    });
    expect(writtenCells[1][1]).toEqual({ formula: '=SUM(B3:B5)' });
    expect(writtenCells[1][1]).not.toHaveProperty('value');
    // Column widths, row heights, merges applied
    expect(writtenWidths).toEqual({ 'B:B': 142 });
    expect(dstRowsResize).toHaveBeenCalledTimes(1);
    expect(dstCellsMerge).toHaveBeenCalledWith(
      expect.objectContaining({
        spreadsheetToken: 'sht_dst_1',
        sheetId: 'sidDst1',
        range: 'A1:B1',
      }),
    );
    // Phase 3 overwrite XML must reference Org B sheet token instead of wiping it with type="blank"
    expect(phase3Xml).toContain('<sheet token="sht_dst_1" sheet-id="sidDst1"/>');
    expect(phase3Xml).not.toContain('<sheet type="blank"/>');
    expect(phase3Xml).toContain('<sub-page-list/>');
  });

  it('falls back to target.fetchDocxXml to discover created embedded <sheet> tokens when newBlocks omits them', async () => {
    const { source, target } = createMockAdapters();
    const dstCellsSet = vi.fn().mockResolvedValue({});

    (source.fetchDocxXml as ReturnType<typeof vi.fn>).mockResolvedValue({
      xml: '<title>表格回查</title><sheet id="b1" sheet-id="srcSid" token="sht_src_fb"></sheet>',
      documentId: 'dox_src_fb',
      raw: {},
    });
    (source as unknown as Record<string, unknown>).sheetInfo = vi.fn().mockResolvedValue({
      range: 'A1:A1',
      sheetId: 'srcSid',
      mergedCells: [],
      columnWidths: [],
      rowHeights: [],
      raw: {},
    });
    (source as unknown as Record<string, unknown>).sheetCellsGet = vi.fn().mockResolvedValue({
      range: 'A1:A1',
      actualRange: 'A1:A1',
      rowIndices: [1],
      colIndices: ['A'],
      hasMore: false,
      cells: [[{ value: 'ok' }]],
      raw: {},
    });

    // newBlocks intentionally omits `sheet` block!
    (target.createDocxFromXml as ReturnType<typeof vi.fn>).mockResolvedValue({
      objToken: 'new_docx_fb',
      url: 'https://org-b.feishu.cn/docx/new_docx_fb',
      newBlocks: [],
      raw: {},
    });
    Object.assign(target, {
      fetchDocxXml: vi.fn().mockResolvedValue({
        xml: '<title>表格回查</title><sheet id="nb1" sheet-id="dstSidFb" token="sht_dst_fb"></sheet>',
        documentId: 'new_docx_fb',
        raw: {},
      }),
      sheetInfo: vi.fn().mockResolvedValue({
        range: 'A1:A1',
        sheetId: 'dstSidFb',
        mergedCells: [],
        columnWidths: [],
        rowHeights: [],
        raw: {},
      }),
      sheetCellsSet: dstCellsSet,
      sheetColsResize: vi.fn().mockResolvedValue({}),
      sheetRowsResize: vi.fn().mockResolvedValue({}),
      sheetCellsMerge: vi.fn().mockResolvedValue({}),
      sheetDimInsert: vi.fn().mockResolvedValue({}),
    });

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, rewriteLinks: true, concurrency: 2 },
      {
        jobId: 'job-embedded-sheet-fallback',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          {
            nodeToken: 'wk_sh_fb',
            title: '表格回查',
            nodeType: 'origin',
            objType: 'docx',
            sourceObjToken: 'dox_src_fb',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');
    expect(dstCellsSet).toHaveBeenCalledWith(
      expect.objectContaining({
        spreadsheetToken: 'sht_dst_fb',
        sheetId: 'dstSidFb',
        range: 'A1:A1',
      }),
    );
  });

  it('creates empty parent docx directly via wiki +node-create without calling docs +create or wiki +move', async () => {
    const { source, target } = createMockAdapters();
    (source.fetchDocxXml as ReturnType<typeof vi.fn>).mockImplementation(async (doc: string) => {
      if (doc === 'wk_empty_parent') {
        return {
          xml: '<title>2025年度归档</title>',
          documentId: 'dox_empty_parent',
          raw: {},
        };
      }
      return {
        xml: '<title>第一周周报</title><p>正文内容</p>',
        documentId: 'dox_child_week',
        raw: {},
      };
    });

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, rewriteLinks: true, concurrency: 2 },
      {
        jobId: 'job-empty-parent',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          {
            nodeToken: 'wk_empty_parent',
            title: '2025年度归档',
            nodeType: 'origin',
            objType: 'docx',
            sourceObjToken: 'dox_empty_parent',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
          {
            nodeToken: 'wk_child_week',
            title: '第一周周报',
            nodeType: 'origin',
            objType: 'docx',
            parentSourceToken: 'wk_empty_parent',
            sourceObjToken: 'dox_child_week',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');
    const parentNode = finished.nodes.find((n) => n.nodeToken === 'wk_empty_parent')!;
    expect(parentNode.strategyUsed).toBe('wiki-empty-docx-direct');
    expect(target.createNode).toHaveBeenCalledWith(
      expect.objectContaining({
        spaceId: 'sp_dst',
        title: '2025年度归档',
        nodeType: 'origin',
        objType: 'docx',
      }),
    );
    // docs +create and wiki +move must only be called for the non-empty child!
    expect(target.createDocxFromXml).toHaveBeenCalledTimes(1);
    expect(target.moveToWiki).toHaveBeenCalledTimes(1);
    expect(target.moveToWiki).toHaveBeenCalledWith(
      expect.objectContaining({
        targetParentToken: parentNode.targetNodeToken,
      }),
    );
  });

  it('retries transient wiki +move failures before failing the node', async () => {
    const { source, target } = createMockAdapters();
    let moveAttempts = 0;
    (target.moveToWiki as ReturnType<typeof vi.fn>).mockImplementation(async ({ objToken }: { objToken: string }) => {
      moveAttempts += 1;
      if (moveAttempts === 1) {
        throw new LarkCliError({ message: 'wiki move task failed: failure' });
      }
      return { ready: true, wikiToken: `wk_dst_${objToken}`, nodeToken: `wk_dst_${objToken}`, raw: {} };
    });

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, retryLimit: 2, concurrency: 1 },
      {
        jobId: 'job-move-retry',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          {
            nodeToken: 'wk_flaky_move',
            title: '瞬态移动测试',
            nodeType: 'origin',
            objType: 'docx',
            sourceObjToken: 'dox_flaky',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');
    expect(moveAttempts).toBe(2);
    expect(finished.nodes[0].targetNodeToken).toBe('wk_dst_new_docx_wk_flaky_move');
  });

  it('blocks children from mounting at root when parent fails and recovers exact hierarchy on retryFailed', async () => {
    const { source, target } = createMockAdapters();
    let allowParentMove = false;
    const mountedParents: Record<string, string | undefined> = {};

    (target.moveToWiki as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ objToken, targetParentToken }: { objToken: string; targetParentToken?: string }) => {
        if (objToken === 'new_docx_wk_parent_fail' && !allowParentMove) {
          throw new LarkCliError({ message: 'no permission on parent', code: 131006 });
        }
        const wk = `wk_dst_${objToken}`;
        mountedParents[objToken] = targetParentToken;
        return { ready: true, wikiToken: wk, nodeToken: wk, raw: {} };
      },
    );

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, retryLimit: 1, concurrency: 2 },
      {
        jobId: 'job-tree-guard',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          {
            nodeToken: 'wk_parent_fail',
            title: '父目录文档',
            nodeType: 'origin',
            objType: 'docx',
            sourceObjToken: 'dox_p',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
          {
            nodeToken: 'wk_child_blocked',
            title: '子文档',
            nodeType: 'origin',
            objType: 'docx',
            parentSourceToken: 'wk_parent_fail',
            sourceObjToken: 'dox_c',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
          {
            nodeToken: 'wk_grandchild_blocked',
            title: '孙文档',
            nodeType: 'origin',
            objType: 'docx',
            parentSourceToken: 'wk_child_blocked',
            sourceObjToken: 'dox_g',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
        ],
      },
    );

    // First run: parent fails -> child & grandchild must be marked failed and NEVER mounted at root!
    const firstRun = await engine.run(job.jobId, { source, target });
    expect(firstRun.status).toBe('failed');
    expect(firstRun.nodes[0].status).toBe('failed');
    expect(firstRun.nodes[1].status).toBe('failed');
    expect(firstRun.nodes[1].error).toContain('父节点');
    expect(firstRun.nodes[2].status).toBe('failed');
    expect(firstRun.nodes[2].error).toContain('父节点');
    expect(target.moveToWiki).toHaveBeenCalledTimes(1); // Only parent was attempted!

    // Retry after fixing parent permission -> full exact hierarchy restored!
    allowParentMove = true;
    const secondRun = await engine.retryFailed(job.jobId, { source, target });
    expect(secondRun.status).toBe('completed');
    expect(mountedParents.new_docx_wk_parent_fail).toBeUndefined();
    expect(mountedParents.new_docx_wk_child_blocked).toBe('wk_dst_new_docx_wk_parent_fail');
    expect(mountedParents.new_docx_wk_grandchild_blocked).toBe('wk_dst_new_docx_wk_child_blocked');
  });

  it('uploads raw file nodes to Drive then moves them into Wiki so child pages receive a real Wiki node_token', async () => {
    const { source, target } = createMockAdapters();
    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, retryLimit: 1, concurrency: 2 },
      {
        jobId: 'job-file-parent',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          {
            nodeToken: 'wk_root_folder',
            title: '根目录',
            nodeType: 'origin',
            objType: 'docx',
            sourceObjToken: 'dox_root',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
          {
            nodeToken: 'wk_excel_file',
            title: '设备台账.xlsx',
            nodeType: 'origin',
            objType: 'file',
            parentSourceToken: 'wk_root_folder',
            sourceObjToken: 'fil_excel',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
          {
            nodeToken: 'wk_under_file',
            title: '项目资料附件',
            nodeType: 'origin',
            objType: 'docx',
            parentSourceToken: 'wk_excel_file',
            sourceObjToken: 'dox_photo',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');

    const fileNode = finished.nodes.find((n) => n.nodeToken === 'wk_excel_file')!;
    expect(fileNode.strategyUsed).toBe('file-upload-and-move');
    expect(fileNode.targetNodeToken).toBe('wk_dst_new_file_设备台账.xlsx');
    expect(fileNode.targetObjToken).toBe('new_file_设备台账.xlsx');

    // uploadFile must NOT receive wikiToken so we always go through wiki +move
    const uploadArgs = (target.uploadFile as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(uploadArgs.wikiToken).toBeUndefined();

    // Child docx must mount under the real Wiki node_token (NOT the Drive file_token)
    expect(target.moveToWiki).toHaveBeenCalledWith(
      expect.objectContaining({
        objType: 'file',
        objToken: 'new_file_设备台账.xlsx',
        targetParentToken: 'wk_dst_new_docx_wk_root_folder',
      }),
    );
    expect(target.moveToWiki).toHaveBeenCalledWith(
      expect.objectContaining({
        objType: 'docx',
        objToken: 'new_docx_wk_under_file',
        targetParentToken: 'wk_dst_new_file_设备台账.xlsx',
      }),
    );
  });

  it('prepares whiteboard raw JSON natively: rewrites image tokens, strips open_ids, and detaches non-container parents', () => {
    expect(detectImageExtension(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('.png');
    expect(detectImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('.jpg');

    const raw = JSON.stringify({
      nodes: [
        { id: 'grp1', type: 'group', x: 10, y: 20, children: ['img_grp'] },
        { id: 'img_grp', type: 'image', parent_id: 'grp1', x: 5, y: 6, image: { token: 'org_a_img_1' } },
        { id: 'mm1', type: 'mind_map', x: 100, y: 200, children: ['img_mm'] },
        { id: 'img_mm', type: 'image', parent_id: 'mm1', x: 15, y: 25, image: { token: 'org_a_img_2' } },
        { id: 's1', type: 'sticky_note', sticky_note: { show_author_info: true, user_id: 'ou_1234abcdef' } },
      ],
    });

    expect(extractWhiteboardImageTokens(raw)).toEqual(['org_a_img_1', 'org_a_img_2']);

    const ready = JSON.parse(
      prepareWhiteboardRawJsonForTarget(raw, {
        org_a_img_1: 'org_b_img_1',
        org_a_img_2: 'org_b_img_2',
      }),
    ) as { nodes: Array<Record<string, unknown>> };

    const byId = new Map(ready.nodes.map((n) => [n.id, n]));
    // Valid group container preserved and image token rewritten
    expect((byId.get('img_grp')!.image as Record<string, string>).token).toBe('org_b_img_1');
    expect(byId.get('img_grp')!.parent_id).toBe('grp1');
    // Non-container mind_map parent detached with canvas coordinates preserved
    expect((byId.get('img_mm')!.image as Record<string, string>).token).toBe('org_b_img_2');
    expect(byId.get('img_mm')!.parent_id).toBeUndefined();
    expect(byId.get('img_mm')!.x).toBe(115);
    expect(byId.get('img_mm')!.y).toBe(225);
    expect((byId.get('mm1')!.children as string[])).toEqual([]);
    // Sticky note open_id stripped & show_author_info disabled when no targetUserOpenId provided
    expect(byId.get('s1')!.sticky_note).toEqual({ show_author_info: false });

    // With targetUserOpenId: sticky_note.user_id rewritten to Org-B open_id while show_author_info stays false
    const rawWithMissingUser = JSON.stringify({
      nodes: [
        { id: 's1', type: 'sticky_note', sticky_note: { show_author_info: true, user_id: 'ou_1234abcdef' } },
        { id: 's2', type: 'sticky_note', sticky_note: { show_author_info: true } },
      ],
    });
    const readyWithUser = JSON.parse(
      prepareWhiteboardRawJsonForTarget(rawWithMissingUser, {}, 'ou_orgb_user_999'),
    ) as { nodes: Array<Record<string, unknown>> };
    expect(readyWithUser.nodes[0].sticky_note).toEqual({
      user_id: 'ou_orgb_user_999',
      show_author_info: false,
    });
    expect(readyWithUser.nodes[1].sticky_note).toEqual({
      user_id: 'ou_orgb_user_999',
      show_author_info: false,
    });
  });

  it('migrates whiteboard with inner images, sticky notes, and mind_map natively with zero warnings', async () => {
    const { source, target } = createMockAdapters();
    let uploadedWbJson = '';
    let phase3Xml = '';

    (source.fetchDocxXml as ReturnType<typeof vi.fn>).mockResolvedValue({
      xml: '<title>原生画板全保真</title><whiteboard token="wb_src_1"/><sub-page-list/>',
      documentId: 'dox_wb',
      raw: {},
    });

    (source.mediaDownload as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ outputPath, cwd }: { outputPath: string; cwd: string }) => {
        const abs = path.resolve(cwd, outputPath.replace(/^\.\//, ''));
        // Write real PNG magic bytes with no extension (matching lark-cli octet-stream output)
        await writeFile(abs, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
        return { outputPath, savedPath: abs, raw: {} };
      },
    );

    (source as unknown as Record<string, unknown>).whiteboardExport = vi.fn().mockImplementation(
      async ({ outputPath, cwd }: { outputPath: string; cwd: string }) => {
        const abs = path.resolve(cwd, outputPath.replace(/^\.\//, ''));
        await writeFile(
          abs,
          JSON.stringify({
            nodes: [
              { id: 'mm1', type: 'mind_map', x: 50, y: 80, children: ['i1'] },
              { id: 'i1', type: 'image', parent_id: 'mm1', x: 10, y: 20, image: { token: 'old_inner_tok' } },
              { id: 's1', type: 'sticky_note', sticky_note: { show_author_info: true, user_id: 'ou_abcd1234' } },
            ],
          }),
          'utf8',
        );
        return { outputPath, savedPath: abs, raw: {} };
      },
    );

    (target.createDocxFromXml as ReturnType<typeof vi.fn>).mockResolvedValue({
      objToken: 'new_docx_wb',
      url: 'https://org-b.feishu.cn/docx/new_docx_wb',
      newBlocks: [{ blockId: 'b_wb', blockType: 'whiteboard', blockToken: 'dst_wb_tok' }],
      raw: {},
    });

    const mediaUploadMock = vi.fn().mockResolvedValue({ fileToken: 'new_inner_tok', raw: {} });
    const wbUpdateMock = vi.fn().mockImplementation(
      async ({ sourcePath, cwd }: { sourcePath: string; cwd: string }) => {
        uploadedWbJson = await readFile(path.resolve(cwd, sourcePath.replace(/^\.\//, '')), 'utf8');
        return {};
      },
    );
    Object.assign(target, {
      authStatus: vi.fn().mockResolvedValue({ openId: 'ou_orgb_user_999' }),
      mediaUpload: mediaUploadMock,
      whiteboardUpdate: wbUpdateMock,
    });

    (target.updateDocxOverwriteXml as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ xmlPath, cwd }: { xmlPath: string; cwd: string }) => {
        phase3Xml = await readFile(path.resolve(cwd, xmlPath.replace(/^\.\//, '')), 'utf8');
        return {};
      },
    );

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, rewriteLinks: false, retryLimit: 1, concurrency: 1 },
      {
        jobId: 'job-wb-native-full',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          {
            nodeToken: 'wk_wb_native',
            title: '原生画板全保真',
            nodeType: 'origin',
            objType: 'docx',
            sourceObjToken: 'dox_wb',
            order: 0,
            status: 'pending',
            attempts: 0,
          },
        ],
      },
    );

    const finished = await engine.run(job.jobId, { source, target });
    expect(finished.status).toBe('completed');
    expect(finished.nodes[0].warnings).toBeUndefined();

    // Inner image uploaded with .png extension and parent_type=whiteboard to new whiteboard token!
    expect(mediaUploadMock).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: expect.stringMatching(/\.png$/),
        parentType: 'whiteboard',
        parentNode: 'dst_wb_tok',
      }),
    );

    // Final raw JSON written natively with new token, no open_id, detached mind_map child!
    const finalParsed = JSON.parse(uploadedWbJson) as { nodes: Array<Record<string, unknown>> };
    const imgNode = finalParsed.nodes.find((n) => n.id === 'i1')!;
    const stickyNode = finalParsed.nodes.find((n) => n.id === 's1')!;
    expect((imgNode.image as Record<string, string>).token).toBe('new_inner_tok');
    expect(imgNode.parent_id).toBeUndefined();
    expect(imgNode.x).toBe(60);
    expect(imgNode.y).toBe(100);
    expect(stickyNode.sticky_note).toEqual({ user_id: 'ou_orgb_user_999', show_author_info: false });

    // Phase 3 XML protected with Org-B whiteboard src token!
    expect(phase3Xml).toContain('<whiteboard src="dst_wb_tok"/>');
    expect(phase3Xml).not.toContain('<whiteboard type="blank"/>');
    expect(phase3Xml).toContain('<sub-page-list/>');
  });

  it('repairDegradedNodes upgrades word-fallback docs in place and repairs failed native whiteboards without duplicates', async () => {
    const { source, target } = createMockAdapters();
    let repairedXmlA = '';
    let uploadedWbJsonB = '';

    (source.fetchDocxXml as ReturnType<typeof vi.fn>).mockImplementation(async (doc: string) => {
      if (doc.includes('wk_fb_doc')) {
        return {
          xml: '<title>周报W04</title><synced-source id="ss1"><p>同步块正文</p><figure view-type="Card"><source token="att_ss1" name="周报附件.pdf"/></figure></synced-source>',
          documentId: 'dox_fb_src',
          raw: {},
        };
      }
      return {
        xml: '<title>架构图文档</title><whiteboard token="wb_src_b1"/>',
        documentId: 'dox_wb_src',
        raw: {},
      };
    });

    (source.mediaDownload as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ token, outputPath, cwd }: { token: string; outputPath: string; cwd: string }) => {
        const abs = path.resolve(cwd, outputPath.replace(/^\.\//, ''));
        if (token === 'wb_img_b1') {
          await writeFile(abs, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
        } else {
          await writeFile(abs, 'pdf-bytes');
        }
        return { outputPath, savedPath: abs, raw: {} };
      },
    );

    (source as unknown as Record<string, unknown>).whiteboardExport = vi.fn().mockImplementation(
      async ({ outputPath, cwd }: { outputPath: string; cwd: string }) => {
        const abs = path.resolve(cwd, outputPath.replace(/^\.\//, ''));
        await writeFile(
          abs,
          JSON.stringify({
            nodes: [
              { id: 'n_img', type: 'image', x: 0, y: 0, image: { token: 'wb_img_b1' } },
            ],
          }),
          'utf8',
        );
        return { outputPath, savedPath: abs, raw: {} };
      },
    );

    (target.updateDocxOverwriteXml as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ xmlPath, cwd }: { xmlPath: string; cwd: string }) => {
        repairedXmlA = await readFile(path.resolve(cwd, xmlPath.replace(/^\.\//, '')), 'utf8');
        return {};
      },
    );

    const mediaUploadMock = vi.fn().mockResolvedValue({ fileToken: 'dst_wb_img_b1', raw: {} });
    const wbUpdateMock = vi.fn().mockImplementation(
      async ({ sourcePath, cwd }: { sourcePath: string; cwd: string }) => {
        uploadedWbJsonB = await readFile(path.resolve(cwd, sourcePath.replace(/^\.\//, '')), 'utf8');
        return {};
      },
    );
    Object.assign(target, {
      fetchDocxXml: vi.fn().mockResolvedValue({
        xml: '<title>架构图文档</title><whiteboard src="wb_dst_b1"/>',
        documentId: 'dst_obj_b',
        raw: {},
      }),
      mediaUpload: mediaUploadMock,
      whiteboardUpdate: wbUpdateMock,
    });

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, rewriteLinks: true, retryLimit: 1, concurrency: 2 },
      {
        jobId: 'job-repair-degraded',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        nodes: [
          {
            nodeToken: 'wk_fb_doc',
            title: '周报W04',
            nodeType: 'origin',
            objType: 'docx',
            sourceObjToken: 'dox_fb_src',
            targetNodeToken: 'dst_wk_a',
            targetObjToken: 'dst_obj_a',
            targetUrl: 'https://org-b.feishu.cn/wiki/dst_wk_a',
            strategyUsed: 'word-fallback',
            warnings: ['XML 高保真写入失败（lark-cli command failed），已自动降级为 Word(.docx) 导出/导入'],
            status: 'completed',
            attempts: 1,
          },
          {
            nodeToken: 'wk_wb_doc',
            title: '架构图文档',
            nodeType: 'origin',
            objType: 'docx',
            sourceObjToken: 'dox_wb_src',
            targetNodeToken: 'dst_wk_b',
            targetObjToken: 'dst_obj_b',
            targetUrl: 'https://org-b.feishu.cn/wiki/dst_wk_b',
            strategyUsed: 'xml-high-fidelity',
            warnings: [
              '原生画板节点回写失败（原 token: wb_src_b1）: invalid image token | code=2891001',
              '存在未支持的内嵌多维表格（degrade_code=5002）',
            ],
            status: 'completed',
            attempts: 1,
          },
        ],
      },
    );
    job.status = 'completed';
    await jobStore.saveJob(job);

    const finished = await engine.repairDegradedNodes(job.jobId, { source, target }, { timeoutMinutes: 30 });
    expect(finished.status).toBe('completed');

    // No duplicate docs or wiki mounts created!
    expect(target.createDocxFromXml).not.toHaveBeenCalled();
    expect(target.moveToWiki).not.toHaveBeenCalled();

    // Type A upgraded in place with unwrapped <synced-source>
    const nodeA = finished.nodes.find((n) => n.nodeToken === 'wk_fb_doc')!;
    expect(nodeA.strategyUsed).toBe('xml-high-fidelity');
    expect(nodeA.warnings).toBeUndefined();
    expect(target.updateDocxOverwriteXml).toHaveBeenCalledWith(
      expect.objectContaining({
        doc: 'https://org-b.feishu.cn/wiki/dst_wk_a',
        timeoutMs: 30 * 60_000,
      }),
    );
    expect(repairedXmlA).not.toMatch(/<\/?synced[-_]source\b/i);
    expect(repairedXmlA).toContain('周报附件.pdf');

    // Type B whiteboard repaired natively in place; unrelated warning preserved!
    const nodeB = finished.nodes.find((n) => n.nodeToken === 'wk_wb_doc')!;
    expect(mediaUploadMock).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: expect.stringMatching(/\.png$/),
        parentType: 'whiteboard',
        parentNode: 'wb_dst_b1',
      }),
    );
    expect(wbUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        whiteboardToken: 'wb_dst_b1',
        inputFormat: 'raw',
      }),
    );
    expect(uploadedWbJsonB).toContain('dst_wb_img_b1');
    expect(nodeB.warnings).toEqual(['存在未支持的内嵌多维表格（degrade_code=5002）']);
  });

  it('runPostFixup rewrites paired <cite type="doc"></cite> links, protects blank <sheet/> blocks from live doc, and is idempotent', async () => {
    const { mkdir } = await import('node:fs/promises');
    const { source, target } = createMockAdapters();
    let writtenXml = '';

    (target.updateDocxOverwriteXml as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ xmlPath, cwd }: { xmlPath: string; cwd: string }) => {
        writtenXml = await readFile(path.resolve(cwd, xmlPath.replace(/^\.\//, '')), 'utf8');
        return {};
      },
    );
    Object.assign(target, {
      fetchDocxXml: vi.fn().mockResolvedValue({
        xml: '<title>方案</title><sheet id="s1" sheet-id="sid_live" token="sht_live"></sheet>',
        documentId: 'dst_doc_1',
        raw: {},
      }),
    });

    const job = await jobStore.createJob(
      { docxMode: 'xml-first', copyCovers: false, rewriteLinks: true, retryLimit: 1, concurrency: 2 },
      {
        jobId: 'job-postfixup-cite',
        sourceSpaceId: 'sp_src',
        targetSpaceId: 'sp_dst',
        tokenMapping: { old_wk_target: 'new_wk_target' },
        nodes: [
          {
            nodeToken: 'wk_src_doc',
            title: '方案',
            nodeType: 'origin',
            objType: 'docx',
            sourceObjToken: 'dox_src_1',
            targetNodeToken: 'dst_wk_1',
            targetObjToken: 'dst_doc_1',
            targetUrl: 'https://org-b.feishu.cn/wiki/dst_wk_1',
            strategyUsed: 'xml-high-fidelity',
            status: 'completed',
            attempts: 1,
          },
        ],
      },
    );
    job.status = 'completed';
    await jobStore.saveJob(job);

    const stagingDocsDir = path.join(jobStore.getJobStagingDir(job.jobId), 'docs');
    await mkdir(stagingDocsDir, { recursive: true });
    await writeFile(
      path.join(stagingDocsDir, 'wk_src_doc.xml'),
      '<title>方案</title><p><cite doc-id="old_wk_target" file-type="wiki" table-id="tblOld" title="目标表" type="doc"></cite></p><sheet type="blank"/>',
      'utf8',
    );

    const first = await engine.runPostFixup(job.jobId, { source, target });
    expect(first.fixedCount).toBe(1);
    expect(first.linksCount).toBe(1);
    expect(first.failedCount).toBe(0);
    expect(writtenXml).toContain('doc-id="new_wk_target"');
    expect(writtenXml).not.toContain('tblOld');
    expect(writtenXml).toContain('<sheet token="sht_live" sheet-id="sid_live"/>');
    expect(writtenXml).not.toContain('<sheet type="blank"/>');

    // Second run must be idempotent (0 rewritten docs)
    const second = await engine.runPostFixup(job.jobId, { source, target });
    expect(second.fixedCount).toBe(0);
  });
});
