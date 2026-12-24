/**
 * Wiki input parser, recursive pre-order DFS tree scanner, and target location resolver.
 *
 * Preserves exact sibling display order (`order: 0, 1, 2, ...`) across all paginated pages.
 */

import type { NodeMigrationRecord, WikiNode } from '../../../shared/types';
import { LarkCliAdapter, LarkCliError } from '../lark/cliAdapter';

export interface ParsedWikiInput {
  kind: 'node_url' | 'space_url' | 'my_library' | 'space_id' | 'node_token';
  spaceId?: string;
  nodeToken?: string;
  raw: string;
}

export interface ScanStats {
  total: number;
  originCount: number;
  shortcutCount: number;
  byObjType: Record<string, number>;
}

export interface ScanResult {
  sourceSpaceId: string;
  sourceSpaceName?: string;
  sourceRootNodeToken?: string;
  rootTitle?: string;
  nodes: NodeMigrationRecord[];
  stats: ScanStats;
}

export interface TargetLocation {
  targetSpaceId: string;
  targetParentNodeToken?: string;
  label: string;
}

export interface ScanOptions {
  /** If true (or if URL contains `fromScene=spaceOverview`), scan the entire Wiki space that contains the node. */
  scanEntireSpace?: boolean;
  maxDepth?: number;
  scanConcurrency?: number;
  onProgress?: (scannedCount: number, currentTitle: string) => void;
  retryLimit?: number;
  baseRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Parse a user-provided Wiki URL, space URL, `my_library`, numeric `space_id`,
 * or bare `node_token`.
 */
export function parseWikiInput(input: string): ParsedWikiInput {
  const raw = input.trim();
  if (!raw) {
    throw new Error('Wiki 链接或 ID 不能为空');
  }

  if (raw === 'my_library') {
    return { kind: 'my_library', spaceId: 'my_library', raw };
  }

  if (/^\d{6,}$/.test(raw)) {
    return { kind: 'space_id', spaceId: raw, raw };
  }

  if (/^https?:\/\//i.test(raw)) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`无效的 Wiki URL: ${raw}`);
    }
    const pathname = parsed.pathname.replace(/\/+$/, '');

    // e.g. /wiki/space/7160145948494381236 or /wiki/settings/7160145948494381236
    const spaceMatch = /^\/wiki\/(?:space|settings)\/(\d+)$/i.exec(pathname);
    if (spaceMatch) {
      return { kind: 'space_url', spaceId: spaceMatch[1], raw };
    }

    // e.g. /wiki/wikcnXXX
    const wikiNodeMatch = /^\/wiki\/([A-Za-z0-9_-]+)$/i.exec(pathname);
    if (wikiNodeMatch) {
      return { kind: 'node_url', nodeToken: wikiNodeMatch[1], raw };
    }

    // e.g. /docx/doxcnXXX, /sheets/shtcnXXX, /base/bascnXXX
    const docMatch = /^\/(?:docx|doc|sheets|base|bitable|slides|file)\/([A-Za-z0-9_-]+)$/i.exec(pathname);
    if (docMatch) {
      return { kind: 'node_url', nodeToken: docMatch[1], raw };
    }

    throw new Error(`无法从链接中识别 Wiki 空间或节点 Token: ${raw}`);
  }

  return { kind: 'node_token', nodeToken: raw, raw };
}

async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  retryLimit: number,
  baseDelayMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      const isRetryable = err instanceof LarkCliError && err.isRateLimit;
      if (!isRetryable || attempt > retryLimit) {
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, attempt - 1);
      await sleep(delay);
    }
  }
}

export async function resolveTargetLocation(
  adapter: Pick<LarkCliAdapter, 'getNode' | 'listSpaces'>,
  input: string,
): Promise<TargetLocation> {
  const parsed = parseWikiInput(input);

  if (parsed.kind === 'my_library') {
    return {
      targetSpaceId: 'my_library',
      targetParentNodeToken: undefined,
      label: '个人知识库 (my_library)',
    };
  }

  if (parsed.kind === 'space_id' || parsed.kind === 'space_url') {
    const spaceId = parsed.spaceId!;
    let label = `知识空间 ${spaceId}`;
    try {
      const spaces = await adapter.listSpaces();
      const hit = spaces.find((s) => s.spaceId === spaceId);
      if (hit?.name) label = `${hit.name} (${spaceId})`;
    } catch {
      // Optional enrichment; spaceId itself is enough
    }
    return { targetSpaceId: spaceId, targetParentNodeToken: undefined, label };
  }

  const node = await adapter.getNode(parsed.kind === 'node_url' ? parsed.raw : parsed.nodeToken!);
  if (!node.spaceId) {
    throw new Error(`目标节点 ${node.nodeToken} 未返回所属 space_id`);
  }
  return {
    targetSpaceId: node.spaceId,
    targetParentNodeToken: node.nodeToken,
    label: `${node.title || node.nodeToken} (节点)`,
  };
}

function toMigrationRecord(
  node: WikiNode,
  parentSourceToken: string | undefined,
  order: number,
): NodeMigrationRecord {
  return {
    nodeToken: node.nodeToken,
    title: node.title || '未命名文档',
    nodeType: node.nodeType,
    objType: node.objType,
    parentSourceToken,
    originSourceToken: node.originNodeToken,
    sourceObjToken: node.objToken,
    sourceOwnerOpenId: node.owner,
    sourceCreatorOpenId: node.creator,
    sourceUrl: node.url,
    order,
    selected: true,
    status: 'pending',
    attempts: 0,
  };
}

export async function scanWikiTree(
  adapter: Pick<LarkCliAdapter, 'getNode' | 'listNodes' | 'listSpaces'>,
  sourceInput: string,
  options: ScanOptions = {},
): Promise<ScanResult> {
  const parsed = parseWikiInput(sourceInput);
  const maxDepth = options.maxDepth ?? 32;
  const scanConcurrency = Math.max(1, Math.min(16, options.scanConcurrency ?? 8));
  const retryLimit = options.retryLimit ?? 3;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? 1500;
  const sleep = options.sleep ?? defaultSleep;

  const listAllChildren = async (spaceId: string, parentNodeToken?: string): Promise<WikiNode[]> => {
    const all: WikiNode[] = [];
    let pageToken: string | undefined = undefined;
    let hasMore = true;

    while (hasMore) {
      const page = await withRateLimitRetry(
        () => adapter.listNodes({ spaceId, parentNodeToken, pageSize: 50, pageToken }),
        retryLimit,
        baseRetryDelayMs,
        sleep,
      );
      all.push(...page.items);
      hasMore = page.hasMore && Boolean(page.pageToken);
      pageToken = page.pageToken;
    }
    return all;
  };

  // Bounded concurrency semaphore for fast parallel recursive tree scanning
  let active = 0;
  const waiters: Array<() => void> = [];
  const runLimited = async <T>(fn: () => Promise<T>): Promise<T> => {
    while (active >= scanConcurrency) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };

  interface SubtreeNode {
    record: NodeMigrationRecord;
    children: SubtreeNode[];
  }

  let discoveredCount = 0;
  const visited = new Set<string>();

  const walkSubtree = async (
    spaceId: string,
    parentNodeToken: string | undefined,
    depth: number,
  ): Promise<SubtreeNode[]> => {
    if (depth > maxDepth) return [];
    const children = await runLimited(() => listAllChildren(spaceId, parentNodeToken));
    const fresh: Array<{ child: WikiNode; order: number }> = [];
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (!child.nodeToken || visited.has(child.nodeToken)) continue;
      visited.add(child.nodeToken);
      fresh.push({ child, order: i });
      discoveredCount += 1;
      options.onProgress?.(discoveredCount, child.title || child.nodeToken);
    }

    // Fetch all child subtrees in parallel, preserving exact sibling index!
    return Promise.all(
      fresh.map(async ({ child, order }) => {
        const record = toMigrationRecord(child, parentNodeToken, order);
        const sub = child.hasChild ? await walkSubtree(spaceId, child.nodeToken, depth + 1) : [];
        return { record, children: sub };
      }),
    );
  };

  const flattenPreOrder = (tree: SubtreeNode[], out: NodeMigrationRecord[]): void => {
    for (const item of tree) {
      out.push(item.record);
      flattenPreOrder(item.children, out);
    }
  };

  const nodes: NodeMigrationRecord[] = [];
  let sourceSpaceId: string;
  let sourceSpaceName: string | undefined;
  let sourceRootNodeToken: string | undefined;
  let rootTitle: string | undefined;

  if (parsed.kind === 'node_url' || parsed.kind === 'node_token') {
    const rootNode = await withRateLimitRetry(
      () => adapter.getNode(parsed.kind === 'node_url' ? parsed.raw : parsed.nodeToken!),
      retryLimit,
      baseRetryDelayMs,
      sleep,
    );
    if (!rootNode.spaceId) {
      throw new Error(`源节点 ${rootNode.nodeToken} 未返回所属 space_id`);
    }
    sourceSpaceId = rootNode.spaceId;

    const isSpaceOverviewUrl = /fromScene=spaceOverview/i.test(parsed.raw);
    const shouldScanWholeSpace = options.scanEntireSpace ?? isSpaceOverviewUrl;

    if (shouldScanWholeSpace) {
      try {
        const spaces = await adapter.listSpaces();
        const hit = spaces.find((s) => s.spaceId === sourceSpaceId);
        if (hit?.name) sourceSpaceName = hit.name;
      } catch {
        // Non-fatal
      }
      sourceSpaceName = sourceSpaceName || rootNode.title || sourceSpaceId;
      const tree = await walkSubtree(sourceSpaceId, undefined, 0);
      flattenPreOrder(tree, nodes);
    } else {
      sourceRootNodeToken = rootNode.nodeToken;
      rootTitle = rootNode.title || rootNode.nodeToken;

      visited.add(rootNode.nodeToken);
      const rootRecord = toMigrationRecord(rootNode, undefined, 0);
      nodes.push(rootRecord);
      options.onProgress?.(1, rootRecord.title);

      if (rootNode.hasChild) {
        const tree = await walkSubtree(sourceSpaceId, rootNode.nodeToken, 1);
        flattenPreOrder(tree, nodes);
      }
    }
  } else {
    sourceSpaceId = parsed.spaceId!;
    try {
      const spaces = await adapter.listSpaces();
      const hit = spaces.find((s) => s.spaceId === sourceSpaceId);
      if (hit?.name) sourceSpaceName = hit.name;
    } catch {
      // Non-fatal
    }
    const tree = await walkSubtree(sourceSpaceId, undefined, 0);
    flattenPreOrder(tree, nodes);
  }

  const byObjType: Record<string, number> = {};
  let originCount = 0;
  let shortcutCount = 0;
  for (const n of nodes) {
    byObjType[n.objType] = (byObjType[n.objType] ?? 0) + 1;
    if (n.nodeType === 'shortcut') shortcutCount += 1;
    else originCount += 1;
  }

  return {
    sourceSpaceId,
    sourceSpaceName,
    sourceRootNodeToken,
    rootTitle,
    nodes,
    stats: {
      total: nodes.length,
      originCount,
      shortcutCount,
      byObjType,
    },
  };
}
