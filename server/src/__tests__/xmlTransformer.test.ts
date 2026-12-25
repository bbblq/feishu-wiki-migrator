import { describe, expect, it, vi } from 'vitest';
import { transformDocxXml } from '../engine/xmlTransformer';

describe('transformDocxXml', () => {
  it('downloads and rewrites inline images, inline attachments inside figure, and reference_map tokens', async () => {
    const downloaded: Array<{ token: string; preferredName?: string }> = [];
    const xml = [
      '<title>项目资料</title>',
      '<p>流程图如下：</p>',
      '<img token="img_tok_1" width="600" height="400" caption="架构图"/>',
      '<img ref="r_img2"/>',
      '<figure view-type="Card"><source token="att_tok_1" name="需求规格说明书.pdf"/></figure>',
      '<p>行内附件：<source ref="r_att2"/></p>',
    ].join('\n');

    const result = await transformDocxXml({
      xml,
      title: '项目资料',
      referenceMap: {
        img: { r_img2: { token: 'img_tok_2', width: 320 } },
        source: { r_att2: { token: 'att_tok_2', name: '预算表.xlsx' } },
      },
      tokenMapping: {},
      urlMapping: {},
      rewriteLinks: true,
      downloadMedia: async (token, preferredName) => {
        downloaded.push({ token, preferredName });
        if (token.startsWith('img_')) return `./media/${token}.png`;
        return `./media/${token}_${preferredName ?? 'file.bin'}`;
      },
      downloadWhiteboard: async () => null,
    });

    expect(result.downloadedMediaCount).toBe(2);
    expect(result.downloadedAttachmentCount).toBe(2);
    expect(result.warnings).toEqual([]);
    expect(downloaded).toEqual([
      { token: 'img_tok_1', preferredName: undefined },
      { token: 'img_tok_2', preferredName: undefined },
      { token: 'att_tok_1', preferredName: '需求规格说明书.pdf' },
      { token: 'att_tok_2', preferredName: '预算表.xlsx' },
    ]);

    expect(result.xml).toContain('<img path="@./media/img_tok_1.png" width="600" height="400" caption="架构图"/>');
    expect(result.xml).toContain('<img path="@./media/img_tok_2.png" width="320"/>');
    expect(result.xml).toContain(
      '<figure view-type="Card"><source path="@./media/att_tok_1_需求规格说明书.pdf" name="需求规格说明书.pdf"/></figure>',
    );
    expect(result.xml).toContain('<source path="@./media/att_tok_2_预算表.xlsx" name="预算表.xlsx"/>');
  });

  it('converts embedded whiteboards to snapshot images and falls back to callout on failure', async () => {
    const xml = '<title>设计</title><whiteboard token="wb_ok"/><whiteboard token="wb_fail"/>';
    const result = await transformDocxXml({
      xml,
      title: '设计',
      tokenMapping: {},
      urlMapping: {},
      rewriteLinks: true,
      downloadMedia: async () => null,
      downloadWhiteboard: async (token) => (token === 'wb_ok' ? './media/wb_ok.png' : null),
    });

    expect(result.whiteboardCount).toBe(2);
    expect(result.xml).toContain('<img path="@./media/wb_ok.png" caption="原画板快照（跨组织迁移）"/>');
    expect(result.xml).toContain('<callout emoji="⚠️"');
    expect(result.xml).toContain('wb_fail');
    expect(result.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('migrates embedded whiteboards natively via raw nodes or svg before falling back to png', async () => {
    const xml = '<title>架构</title><whiteboard token="wb_raw"/><whiteboard token="wb_svg"/>';
    const result = await transformDocxXml({
      xml,
      title: '架构',
      tokenMapping: {},
      urlMapping: {},
      rewriteLinks: true,
      downloadMedia: async () => null,
      exportWhiteboardNative: async (token) => {
        if (token === 'wb_raw') return { format: 'raw', relPath: './media/wb_raw.json' };
        if (token === 'wb_svg') return { format: 'svg', relPath: './media/wb_svg.svg' };
        return null;
      },
      downloadWhiteboard: async () => {
        throw new Error('should not fall back to png');
      },
    });

    expect(result.whiteboardCount).toBe(2);
    expect(result.rawWhiteboardPayloads).toEqual([
      { sourceToken: 'wb_raw', relPath: './media/wb_raw.json' },
    ]);
    expect(result.xml).toContain('<whiteboard type="blank"/>');
    expect(result.xml).toContain('<whiteboard type="svg" path="@./media/wb_svg.svg"/>');
    expect(result.warnings).toEqual([]);
  });

  it('sanitizes cross-org @user mentions and rewrites mapped internal wiki/doc links', async () => {
    const xml = [
      '<p>负责人：<cite type="user" user-id="ou_old123"/> 和 <cite type="user" user-id="ou_old456">张三</cite></p>',
      '<p>参考 <cite type="doc" doc-id="old_doc_1"/> 以及 <a href="https://org-a.feishu.cn/wiki/old_wk_1#sec1">Wiki 首页</a></p>',
      '<p>未迁移链接：<a href="https://org-a.feishu.cn/wiki/unmapped_wk">外部页面</a></p>',
    ].join('\n');

    const result = await transformDocxXml({
      xml,
      title: '测试标题',
      tokenMapping: { old_doc_1: 'new_doc_1', old_wk_1: 'new_wk_1' },
      urlMapping: { old_wk_1: 'https://org-b.feishu.cn/wiki/new_wk_1' },
      rewriteLinks: true,
      downloadMedia: vi.fn().mockResolvedValue(null),
      downloadWhiteboard: vi.fn().mockResolvedValue(null),
    });

    expect(result.xml).toContain('<title>测试标题</title>');
    expect(result.xml).not.toContain('ou_old123');
    expect(result.xml).toContain('@原组织成员');
    expect(result.xml).toContain('张三');
    expect(result.xml).toContain('<cite type="doc" doc-id="new_doc_1"/>');
    expect(result.xml).toContain('href="https://org-b.feishu.cn/wiki/new_wk_1#sec1"');
    expect(result.rewrittenLinkCount).toBe(2);
    expect(result.unresolvedInternalLinks).toEqual(['unmapped_wk']);
  });

  it('replaces embedded <sheet> tags with <sheet type="blank"/> in order and falls back to callout on failure', async () => {
    const xml = [
      '<title>周报</title>',
      '<sheet id="blk1" sheet-id="s1" token="sht_ok"></sheet>',
      '<sheet id="blk2" sheet-id="s2" token="sht_fail"/>',
      '<sheet type="blank"/>',
    ].join('\n');

    const fakeSnapshot = {
      sourceSpreadsheetToken: 'sht_ok',
      sourceSheetId: 's1',
      startCol: 1,
      startRow: 1,
      endCol: 2,
      endRow: 1,
      rows: [[{ value: '负责人' }, { value: '金额' }]],
      mergedCells: [],
      columnWidths: [],
      rowHeights: [],
    };

    const result = await transformDocxXml({
      xml,
      title: '周报',
      tokenMapping: {},
      urlMapping: {},
      rewriteLinks: true,
      downloadMedia: async () => null,
      downloadWhiteboard: async () => null,
      exportEmbeddedSheet: async (tok, sid) => {
        if (tok === 'sht_ok' && sid === 's1') return fakeSnapshot;
        throw new Error('read denied');
      },
    });

    expect(result.embeddedSheetCount).toBe(2);
    expect(result.embeddedSheetPayloads).toEqual([
      { sourceToken: 'sht_ok', sourceSheetId: 's1', snapshot: fakeSnapshot },
    ]);
    expect(result.xml).toContain('<sheet type="blank"/>');
    expect(result.xml).not.toContain('sht_ok');
    expect(result.xml).toContain('<callout emoji="⚠️"');
    expect(result.xml).toContain('sht_fail');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('sht_fail');
  });

  it('unwraps <synced-source> and <synced_source> wrapper tags while preserving inner content and attachments with zero warnings', async () => {
    const xml = [
      '<title>周报W04</title>',
      '<synced-source id="sync_1"><p>核心内容</p><figure view-type="Card"><source token="att_sync_1" name="汇报.pdf"/></figure></synced-source>',
      '<synced_source id="sync_2"><p>嵌套内容</p></synced_source>',
    ].join('\n');

    const result = await transformDocxXml({
      xml,
      title: '周报W04',
      tokenMapping: {},
      urlMapping: {},
      rewriteLinks: true,
      downloadMedia: async (token, preferredName) => `./media/${token}_${preferredName ?? 'file.bin'}`,
      downloadWhiteboard: async () => null,
    });

    expect(result.warnings).toEqual([]);
    expect(result.downloadedAttachmentCount).toBe(1);
    expect(result.xml).not.toMatch(/<\/?synced[-_]source\b/i);
    expect(result.xml).toContain('<p>核心内容</p>');
    expect(result.xml).toContain('<figure view-type="Card"><source path="@./media/att_sync_1_汇报.pdf" name="汇报.pdf"/></figure>');
    expect(result.xml).toContain('<p>嵌套内容</p>');
  });

  it('rewrites paired <cite type="doc"></cite> links, strips stale table-id/view-id, and records unmapped cites', async () => {
    const xml = [
      '<title>周报</title>',
      '<p>需求池：<cite doc-id="old_wk_1" file-type="wiki" table-id="tblOld" title="需求池" type="doc" view-id="vewOld"></cite></p>',
      '<p>外部表：<cite doc-id="ext_wk_2" file-type="wiki" table-id="tblExt" title="外部表" type="doc"></cite></p>',
      '<p>普通文本引用：<cite doc-id="old_doc_3" type="doc">说明</cite></p>',
    ].join('\n');

    const result = await transformDocxXml({
      xml,
      title: '周报',
      tokenMapping: { old_wk_1: 'new_wk_1', old_doc_3: 'new_doc_3' },
      urlMapping: {},
      rewriteLinks: true,
      downloadMedia: async () => null,
      downloadWhiteboard: async () => null,
    });

    expect(result.rewrittenLinkCount).toBe(2);
    expect(result.unresolvedInternalLinks).toEqual(['ext_wk_2']);
    expect(result.xml).toContain('doc-id="new_wk_1"');
    expect(result.xml).toContain('file-type="wiki"');
    expect(result.xml).toContain('title="需求池"');
    expect(result.xml).not.toContain('tblOld');
    expect(result.xml).not.toContain('vewOld');
    expect(result.xml).toContain('<cite doc-id="new_doc_3" type="doc">说明</cite>');
    expect(result.xml).toContain('doc-id="ext_wk_2"');
  });
});
