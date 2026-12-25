import { afterAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  LarkCliAdapter,
  LarkCliError,
  assertRelativePath,
  resolveLarkCliCommand,
  sanitizeSecrets,
} from '../lark/cliAdapter';
import type { CommandRunner, CommandRunnerResult, RunnerOptions } from '../lark/types';

class MockRunner implements CommandRunner {
  calls: { args: string[]; options: RunnerOptions }[] = [];
  response: CommandRunnerResult = { exitCode: 0, stdout: '', stderr: '' };

  async run(args: string[], options: RunnerOptions = {}): Promise<CommandRunnerResult> {
    this.calls.push({ args, options });
    return this.response;
  }
}

function makeAdapter(runner: MockRunner, overrides: Record<string, unknown> = {}): LarkCliAdapter {
  return new LarkCliAdapter({
    profileName: 'wiki-migrator-src',
    brand: 'feishu',
    identityMode: 'user',
    commandRunner: runner,
    larkCliBin: 'fake-lark-cli',
    ...overrides,
  });
}

describe('resolveLarkCliCommand', () => {
  const tmpRoots: string[] = [];

  async function tmpDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lark-resolve-'));
    tmpRoots.push(dir);
    return dir;
  }

  afterAll(async () => {
    await Promise.all(tmpRoots.map((d) => rm(d, { recursive: true, force: true })));
  });

  it('prefers LARK_CLI_BIN when set', () => {
    const result = resolveLarkCliCommand({ LARK_CLI_BIN: 'C:\\bin\\lark.exe' }, 'win32', 'node');
    expect(result).toEqual({ command: 'C:\\bin\\lark.exe', prefixArgs: [] });
  });

  it('uses the native exe when present under APPDATA', async () => {
    const root = await tmpDir();
    const exe = path.join(root, 'npm', 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli.exe');
    await mkdir(path.dirname(exe), { recursive: true });
    await writeFile(exe, 'binary');

    const result = resolveLarkCliCommand({ APPDATA: root }, 'win32', 'C:\\node.exe');
    expect(result.command).toBe(exe);
    expect(result.prefixArgs).toEqual([]);
  });

  it('uses the run.js shim with process.execPath when no exe exists', async () => {
    const root = await tmpDir();
    const runJs = path.join(root, 'npm', 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js');
    await mkdir(path.dirname(runJs), { recursive: true });
    await writeFile(runJs, '// shim');

    const result = resolveLarkCliCommand({ APPDATA: root }, 'win32', 'C:\\node.exe');
    expect(result).toEqual({ command: 'C:\\node.exe', prefixArgs: [runJs] });
  });

  it('falls back to cmd.exe on Windows when no file exists', async () => {
    const root = await tmpDir();
    const result = resolveLarkCliCommand({ APPDATA: root }, 'win32', 'C:\\node.exe');
    expect(result).toEqual({ command: 'cmd.exe', prefixArgs: ['/c', 'lark-cli'] });
  });

  it('falls back to bare lark-cli on non-Windows', () => {
    const result = resolveLarkCliCommand({}, 'linux', '/usr/bin/node');
    expect(result).toEqual({ command: 'lark-cli', prefixArgs: [] });
  });
});

describe('LarkCliAdapter arg construction', () => {
  it('enforces --profile, explicit --as, and --format json on domain commands', async () => {
    const runner = new MockRunner();
    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, data: { items: [] } }),
      stderr: '',
    };
    const adapter = makeAdapter(runner);
    await adapter.listSpaces();

    const { args } = runner.calls[0];
    expect(args).toEqual([
      '--profile', 'wiki-migrator-src',
      'wiki', '+space-list',
      '--as', 'user',
      '--format', 'json',
    ]);
  });

  it('sets env hygiene flags and removes OPENCLAW_HOME / HERMES_HOME', async () => {
    const runner = new MockRunner();
    runner.response = { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' };
    const adapter = makeAdapter(runner);
    await adapter.listSpaces();

    const env = runner.calls[0].options.env!;
    expect(env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER).toBe('1');
    expect(env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER).toBe('1');
    expect('OPENCLAW_HOME' in env).toBe(false);
    expect('HERMES_HOME' in env).toBe(false);
  });

  it('pipes appSecret via stdin, never places it in args, and accepts plain-text OK output from config init', async () => {
    const runner = new MockRunner();
    runner.response = {
      exitCode: 0,
      stdout: 'OK: Configuration saved to C:\\Users\\test\\.lark-cli\\config.json\n',
      stderr: '',
    };
    const adapter = makeAdapter(runner);

    await adapter.configInit({
      profileName: 'wiki-migrator-src',
      appId: 'cli_abc',
      appSecret: 'super-secret-value',
      brand: 'feishu',
    });

    const { args, options } = runner.calls[0];
    expect(args).toContain('--app-secret-stdin');
    expect(args.join(' ')).not.toContain('super-secret-value');
    expect(options.stdin).toBe('super-secret-value\n');
  });

  it('parses flat raw JSON from auth status --json --verify', async () => {
    const runner = new MockRunner();
    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({
        appId: 'cli_abc',
        brand: 'feishu',
        identity: 'user',
        identities: {
          user: {
            status: 'ready',
            available: true,
            openId: 'ou_123',
            userName: '测试员',
            tokenStatus: 'valid',
            scope: 'wiki:space:read docs:document.content:read',
            refreshExpiresAt: '2026-12-31T00:00:00+08:00',
          },
        },
      }),
      stderr: '',
    };
    const adapter = makeAdapter(runner);
    const status = await adapter.authStatus();
    expect(status.verified).toBe(true);
    expect(status.userName).toBe('测试员');
    expect(status.openId).toBe('ou_123');
    expect(status.refreshTokenIssued).toBe(true);
    expect(status.scopes).toEqual(['wiki:space:read', 'docs:document.content:read']);
  });

  it('passes relative @content path with ./ prefix for docs create', async () => {
    const runner = new MockRunner();
    runner.response = { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { obj_token: 'docx_1' } }), stderr: '' };
    const adapter = makeAdapter(runner);

    await adapter.createDocxFromXml({ xmlPath: 'doc.xml', title: 'Hello', cwd: 'C:\\jobs\\j1\\staging' });

    const { args, options } = runner.calls[0];
    expect(args).toContain('@./doc.xml');
    expect(options.cwd).toBe('C:\\jobs\\j1\\staging');
  });
});

describe('LarkCliAdapter envelope parsing', () => {
  it('returns data on ok:true', async () => {
    const runner = new MockRunner();
    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, identity: 'user', data: { items: [{ space_id: 's1', name: 'Space 1' }] } }),
      stderr: '',
    };
    const adapter = makeAdapter(runner);
    const spaces = await adapter.listSpaces();
    expect(spaces).toEqual([{ spaceId: 's1', name: 'Space 1', nodeToken: undefined }]);
  });

  it('throws LarkCliError on ok:false and separates rate-limit vs concurrency codes', async () => {
    const runner = new MockRunner();
    runner.response = {
      exitCode: 1,
      stdout: JSON.stringify({ ok: false, error: { code: 232140101, message: 'import conflict', hint: 'run serially' } }),
      stderr: '',
    };
    const adapter = makeAdapter(runner);

    let caught: unknown;
    try {
      await adapter.listSpaces();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LarkCliError);
    const err = caught as LarkCliError;
    expect(err.isConcurrencyConflict).toBe(true);
    expect(err.isRateLimit).toBe(false);
    expect(err.code).toBe('232140101');

    const rl = new LarkCliError({ message: 'rate limited', code: 99991400, type: 'rate_limit' });
    expect(rl.isRateLimit).toBe(true);
    expect(rl.isConcurrencyConflict).toBe(false);
  });

  it('parses wiki +node-list nodes array, doc objType, and nested docs +fetch/+create envelopes', async () => {
    const runner = new MockRunner();
    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        data: {
          nodes: [
            { node_token: 'wk1', obj_token: 'doc1', obj_type: 'doc', title: 'Legacy', has_child: false },
            { node_token: 'wk2', obj_token: 'dox2', obj_type: 'docx', node_type: 'shortcut', origin_node_token: 'wk1', title: 'Link', has_child: false },
          ],
          has_more: false,
        },
      }),
      stderr: '',
    };
    const adapter = makeAdapter(runner);
    const list = await adapter.listNodes({ spaceId: 'sp1' });
    expect(list.items).toHaveLength(2);
    expect(list.items[0].objType).toBe('doc');
    expect(list.items[0].order).toBe(0);
    expect(list.items[1].nodeType).toBe('shortcut');
    expect(list.items[1].originNodeToken).toBe('wk1');

    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        data: {
          document: {
            document_id: 'dox_src',
            content: '<title>T</title><p>Body</p>',
            reference_map: { img: { r1: { token: 'box1' } } },
          },
        },
      }),
      stderr: '',
    };
    const fetched = await adapter.fetchDocxXml('wk2');
    expect(fetched.xml).toBe('<title>T</title><p>Body</p>');
    expect(fetched.documentId).toBe('dox_src');
    expect(fetched.referenceMap).toEqual({ img: { r1: { token: 'box1' } } });

    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        data: { document: { document_id: 'dox_new', url: 'https://b.feishu.cn/docx/dox_new' } },
      }),
      stderr: '',
    };
    const created = await adapter.createDocxFromXml({ xmlPath: 'doc.xml', cwd: 'C:\\tmp' });
    expect(created.objToken).toBe('dox_new');
    expect(created.url).toBe('https://b.feishu.cn/docx/dox_new');
  });

  it('maps permission denied, missing scope, and 10020 concurrency conflict codes', () => {
    const denied = new LarkCliError({ message: 'denied', code: 131006 });
    expect(denied.isPermissionDenied).toBe(true);

    const scope = new LarkCliError({ message: 'scope', code: 99991679, missingScopes: ['wiki:wiki'] });
    expect(scope.isMissingScope).toBe(true);
    expect(scope.missingScopes).toEqual(['wiki:wiki']);

    const busy = new LarkCliError({ message: 'Another operation is in progress.', code: 10020 });
    expect(busy.isConcurrencyConflict).toBe(true);
    expect(busy.isRateLimit).toBe(false);

    const busyByMsg = new LarkCliError({ message: 'Another operation is in progress. Retry later with backoff.' });
    expect(busyByMsg.isConcurrencyConflict).toBe(true);
  });

  it('handles ok:false envelope with missing error field without throwing TypeError', async () => {
    const runner = new MockRunner();
    runner.response = {
      exitCode: 1,
      stdout: JSON.stringify({ ok: false }),
      stderr: '',
    };
    const adapter = makeAdapter(runner);
    await expect(adapter.listSpaces()).rejects.toMatchObject({
      name: 'LarkCliError',
      message: 'lark-cli command failed',
    });
  });

  it('parses new_blocks from docs +create and builds whiteboard export/update commands', async () => {
    const runner = new MockRunner();
    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        data: {
          document: {
            document_id: 'dox_wb',
            new_blocks: [{ block_id: 'blk_1', block_type: 'whiteboard', block_token: 'wb_new_1' }],
          },
        },
      }),
      stderr: '',
    };
    const adapter = makeAdapter(runner);
    const created = await adapter.createDocxFromXml({ xmlPath: 'doc.xml', cwd: 'C:\\tmp' });
    expect(created.newBlocks).toEqual([
      { blockId: 'blk_1', blockType: 'whiteboard', blockToken: 'wb_new_1' },
    ]);

    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, data: { output_path: './media/wb.json' } }),
      stderr: '',
    };
    const exp = await adapter.whiteboardExport({
      whiteboardToken: 'wb_src',
      outputType: 'raw',
      outputPath: 'media/wb.json',
      cwd: 'C:\\tmp',
    });
    expect(exp.savedPath).toBe('./media/wb.json');
    expect(runner.calls[1].args).toContain('whiteboard');
    expect(runner.calls[1].args).toContain('+export');

    runner.response = { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' };
    await adapter.whiteboardUpdate({
      whiteboardToken: 'wb_new_1',
      inputFormat: 'raw',
      sourcePath: 'media/wb.json',
      cwd: 'C:\\tmp',
    });
    expect(runner.calls[2].args).toContain('+update');
    expect(runner.calls[2].args).toContain('@./media/wb.json');
  });

  it('supports embedded sheet info, cells get/set, merge, resize, and dim-insert with relative @paths', async () => {
    const runner = new MockRunner();
    const adapter = makeAdapter(runner);

    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        data: {
          range: 'A1:H4',
          sheet_id: 's1',
          sheet_name: 'Sheet1',
          merged_cells: ['A1:B1', { range: 'C2:C3' }],
          column_widths: [{ cols: 'B:B', type: 'custom', width: 142 }],
          row_heights: [{ rows: '1:1', type: 'custom', height: 36 }],
        },
      }),
      stderr: '',
    };
    const info = await adapter.sheetInfo({ spreadsheetToken: 'sht_1', sheetId: 's1' });
    expect(info.range).toBe('A1:H4');
    expect(info.mergedCells).toEqual(['A1:B1', 'C2:C3']);
    expect(info.columnWidths).toEqual([{ cols: 'B:B', type: 'custom', width: 142 }]);
    expect(info.rowHeights).toEqual([{ rows: '1:1', type: 'custom', height: 36 }]);
    expect(runner.calls[0].args).toContain('+sheet-info');
    expect(runner.calls[0].args).toContain('merges,row_heights,col_widths,hidden_rows,hidden_cols');

    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        data: {
          has_more: false,
          ranges: [
            {
              range: 'A1:B2',
              actual_range: 'A1:B2',
              row_indices: [1, 2],
              col_indices: ['A', 'B'],
              cells: [[{ value: 'a' }, { value: 1 }], [{ value: 'b' }, { formula: '=B1+1' }]],
            },
          ],
        },
      }),
      stderr: '',
    };
    const cells = await adapter.sheetCellsGet({ spreadsheetToken: 'sht_1', sheetId: 's1', range: 'A1:B2' });
    expect(cells.rowIndices).toEqual([1, 2]);
    expect(cells.colIndices).toEqual(['A', 'B']);
    expect(cells.cells[1][1]).toEqual({ formula: '=B1+1' });
    expect(runner.calls[1].args).toContain('+cells-get');

    runner.response = { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' };
    await adapter.sheetCellsSet({
      spreadsheetToken: 'sht_dst',
      sheetId: 's_dst',
      range: 'A1:B2',
      cellsPath: 'media/sh_chunk_1.json',
      cwd: 'C:\\tmp',
    });
    expect(runner.calls[2].args).toContain('+cells-set');
    expect(runner.calls[2].args).toContain('@./media/sh_chunk_1.json');
    expect(runner.calls[2].args).toContain('--allow-overwrite=true');

    await adapter.sheetCellsMerge({ spreadsheetToken: 'sht_dst', sheetId: 's_dst', range: 'A1:B1' });
    expect(runner.calls[3].args).toContain('+cells-merge');
    expect(runner.calls[3].args).toContain('--merge-type');

    await adapter.sheetColsResize({
      spreadsheetToken: 'sht_dst',
      sheetId: 's_dst',
      widthsPath: './media/cols.json',
      cwd: 'C:\\tmp',
    });
    expect(runner.calls[4].args).toContain('+cols-resize');
    expect(runner.calls[4].args).toContain('@./media/cols.json');

    await adapter.sheetRowsResize({
      spreadsheetToken: 'sht_dst',
      sheetId: 's_dst',
      heightsPath: './media/rows.json',
      cwd: 'C:\\tmp',
    });
    expect(runner.calls[5].args).toContain('+rows-resize');
    expect(runner.calls[5].args).toContain('@./media/rows.json');

    await adapter.sheetDimInsert({
      spreadsheetToken: 'sht_dst',
      sheetId: 's_dst',
      position: '2',
      count: 3,
    });
    expect(runner.calls[6].args).toContain('+dim-insert');
    expect(runner.calls[6].args).toContain('3');
  });

  it('calls docs +media-upload with relative path (no @ prefix) and returns fileToken', async () => {
    const runner = new MockRunner();
    runner.response = {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, data: { file_token: 'wb_img_dst_123' } }),
      stderr: '',
    };
    const adapter = makeAdapter(runner);
    const res = await adapter.mediaUpload({
      filePath: 'media/wb_inner_1.png',
      parentType: 'whiteboard',
      parentNode: 'wb_dst_tok',
      cwd: 'C:\\tmp',
    });
    expect(res.fileToken).toBe('wb_img_dst_123');
    expect(runner.calls[0].args).toContain('+media-upload');
    expect(runner.calls[0].args).toContain('./media/wb_inner_1.png');
    expect(runner.calls[0].args).not.toContain('@./media/wb_inner_1.png');
    expect(runner.calls[0].args).toContain('whiteboard');
    expect(runner.calls[0].args).toContain('wb_dst_tok');
  });

  it('does not trust exit code 0 when no JSON envelope is produced', async () => {
    const runner = new MockRunner();
    runner.response = { exitCode: 0, stdout: 'garbage output', stderr: '' };
    const adapter = makeAdapter(runner);

    await expect(adapter.listSpaces()).rejects.toBeInstanceOf(LarkCliError);
  });

  it('redacts secrets from generic error text', async () => {
    const runner = new MockRunner();
    runner.response = { exitCode: 0, stdout: '', stderr: 'appSecret=leakme123 something' };
    const adapter = makeAdapter(runner);

    await expect(adapter.listSpaces()).rejects.toThrow(/\[REDACTED\]/);
  });
});

describe('assertRelativePath', () => {
  it('accepts relative paths', () => {
    expect(() => assertRelativePath('./exports')).not.toThrow();
    expect(() => assertRelativePath('exports/file.docx')).not.toThrow();
  });

  it('rejects absolute paths', () => {
    expect(() => assertRelativePath('C:\\exports\\file.docx')).toThrow(/unsafe file path/);
    expect(() => assertRelativePath('/etc/passwd')).toThrow(/unsafe file path/);
  });

  it('rejects path escapes', () => {
    expect(() => assertRelativePath('../secret')).toThrow(/unsafe file path/);
    expect(() => assertRelativePath('./a/../../b')).toThrow(/unsafe file path/);
  });
});

describe('sanitizeSecrets', () => {
  it('redacts secret-ish key/value pairs', () => {
    expect(sanitizeSecrets('token=abc123')).not.toContain('abc123');
    expect(sanitizeSecrets('app_secret: "hello"')).toContain('[REDACTED]');
  });
});
