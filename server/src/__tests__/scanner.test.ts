import { describe, expect, it, vi } from 'vitest';
import { LarkCliError } from '../lark/cliAdapter';
import { parseWikiInput, resolveTargetLocation, scanWikiTree } from '../engine/scanner';

describe('parseWikiInput', () => {
  it('parses my_library, numeric space_id, space URLs, node URLs, and raw tokens', () => {
    expect(parseWikiInput('my_library')).toMatchObject({ kind: 'my_library', spaceId: 'my_library' });
    expect(parseWikiInput('7160145948494381236')).toMatchObject({ kind: 'space_id', spaceId: '7160145948494381236' });
    expect(parseWikiInput('https://org-a.feishu.cn/wiki/space/7160145948494381236')).toMatchObject({
      kind: 'space_url',
      spaceId: '7160145948494381236',
    });
    expect(parseWikiInput('https://org-a.feishu.cn/wiki/wikcnABC123?from=copy#top')).toMatchObject({
      kind: 'node_url',
      nodeToken: 'wikcnABC123',
    });
    expect(parseWikiInput('wikcnRAW999')).toMatchObject({ kind: 'node_token', nodeToken: 'wikcnRAW999' });
  });
});

describe('scanWikiTree', () => {
  it('walks paginated tree in exact pre-order DFS preserving sibling order and retries rate limits', async () => {
    let firstListCalls = 0;
    const adapter = {
      getNode: vi.fn().mockResolvedValue({
        nodeToken: 'wk_root',
        spaceId: 'sp_1',
        title: '产品知识库',
        nodeType: 'origin' as const,
        objType: 'docx' as const,
        objToken: 'dox_root',
        hasChild: true,
      }),
      listSpaces: vi.fn().mockResolvedValue([]),
      listNodes: vi.fn().mockImplementation(async ({ parentNodeToken, pageToken }: { parentNodeToken?: string; pageToken?: string }) => {
        if (parentNodeToken === 'wk_root' && !pageToken) {
          firstListCalls += 1;
          if (firstListCalls === 1) {
            throw new LarkCliError({ message: 'rate limit', code: 99991400, type: 'rate_limit' });
          }
          return {
            items: [
              { nodeToken: 'wk_a', spaceId: 'sp_1', title: '一、概述', nodeType: 'origin', objType: 'docx', objToken: 'dox_a', hasChild: true },
            ],
            hasMore: true,
            pageToken: 'p2',
          };
        }
        if (parentNodeToken === 'wk_root' && pageToken === 'p2') {
          return {
            items: [
              { nodeToken: 'wk_b', spaceId: 'sp_1', title: '二、附件包.zip', nodeType: 'origin', objType: 'file', objToken: 'fil_b', hasChild: false },
              { nodeToken: 'wk_sc', spaceId: 'sp_1', title: '快捷入口', nodeType: 'shortcut', objType: 'docx', originNodeToken: 'wk_a', hasChild: false },
            ],
            hasMore: false,
          };
        }
        if (parentNodeToken === 'wk_a') {
          return {
            items: [
              { nodeToken: 'wk_a1', spaceId: 'sp_1', title: '1.1 详细规范', nodeType: 'origin', objType: 'bitable', objToken: 'bas_a1', hasChild: false },
            ],
            hasMore: false,
          };
        }
        return { items: [], hasMore: false };
      }),
    };

    const result = await scanWikiTree(adapter, 'https://org-a.feishu.cn/wiki/wk_root', {
      baseRetryDelayMs: 1,
      sleep: async () => undefined,
    });

    expect(result.sourceSpaceId).toBe('sp_1');
    expect(result.nodes.map((n) => n.nodeToken)).toEqual(['wk_root', 'wk_a', 'wk_a1', 'wk_b', 'wk_sc']);
    expect(result.nodes.map((n) => n.order)).toEqual([0, 0, 0, 1, 2]);
    expect(result.nodes[2].parentSourceToken).toBe('wk_a');
    expect(result.nodes[4].originSourceToken).toBe('wk_a');
    expect(result.stats).toEqual({
      total: 5,
      originCount: 4,
      shortcutCount: 1,
      byObjType: { docx: 3, bitable: 1, file: 1 },
    });
  });

  it('resolves target location from space ID or node URL', async () => {
    const adapter = {
      listSpaces: vi.fn().mockResolvedValue([{ spaceId: '7160145948494381236', name: '新研发中心' }]),
      getNode: vi.fn().mockResolvedValue({
        nodeToken: 'wk_target_parent',
        spaceId: '7160145948494381236',
        title: '迁入目录',
        nodeType: 'origin' as const,
        objType: 'docx' as const,
        hasChild: false,
      }),
    };

    const spaceTarget = await resolveTargetLocation(adapter, '7160145948494381236');
    expect(spaceTarget).toEqual({
      targetSpaceId: '7160145948494381236',
      targetParentNodeToken: undefined,
      label: '新研发中心 (7160145948494381236)',
    });

    const nodeTarget = await resolveTargetLocation(adapter, 'https://org-b.feishu.cn/wiki/wk_target_parent');
    expect(nodeTarget).toEqual({
      targetSpaceId: '7160145948494381236',
      targetParentNodeToken: 'wk_target_parent',
      label: '迁入目录 (节点)',
    });
  });
});
