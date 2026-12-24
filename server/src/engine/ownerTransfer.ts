/**
 * Cross-organization document Owner matching (by display name / email) + fallback owner
 * + concurrent batch `drive permission.members transfer_owner`.
 */

import type {
  ContactUser,
  MigrationJob,
  NodeMigrationRecord,
  OwnerPersonPlan,
  OwnerTransferPlan,
} from '../../../shared/types';
import { LarkCliAdapter, LarkCliError } from '../lark/cliAdapter';
import { JobStore } from '../store/jobStore';

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let idx = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const current = idx;
        idx += 1;
        if (current >= items.length) break;
        await worker(items[current]);
      }
    }),
  );
}

/**
 * Step 1: Analyze all completed origin nodes of a job, look up source owner names in Org A,
 * and auto-match internal users by name in Org B (with optional fallback user).
 */
export interface OwnerProgressState {
  phase: 'idle' | 'scanning_owners' | 'matching_users' | 'transferring' | 'done' | 'error';
  processed: number;
  total: number;
  succeeded: number;
  failed: number;
  message: string;
  updatedAt: string;
}

export async function buildOwnerTransferPlan(opts: {
  job: MigrationJob;
  jobStore: JobStore;
  srcAdapter: LarkCliAdapter;
  dstAdapter: LarkCliAdapter;
  fallbackUser?: ContactUser;
  concurrency?: number;
  onProgress?: (state: OwnerProgressState) => void;
}): Promise<OwnerTransferPlan> {
  const { job, jobStore, srcAdapter, dstAdapter, fallbackUser, onProgress } = opts;
  const concurrency = Math.max(1, Math.min(16, opts.concurrency ?? 8));

  const emitProgress = (partial: Omit<OwnerProgressState, 'updatedAt'>) => {
    onProgress?.({ ...partial, updatedAt: new Date().toISOString() });
  };

  const eligibleNodes = job.nodes.filter(
    (n) => n.status === 'completed' && n.nodeType !== 'shortcut' && Boolean(n.targetObjToken),
  );

  // Backfill sourceOwnerOpenId for older jobs whose scan didn't capture owner yet
  const missingOwnerNodes = eligibleNodes.filter((n) => !n.sourceOwnerOpenId && !n.sourceCreatorOpenId);
  if (missingOwnerNodes.length > 0) {
    let dirty = false;
    let scanned = 0;
    emitProgress({
      phase: 'scanning_owners',
      processed: 0,
      total: missingOwnerNodes.length,
      succeeded: 0,
      failed: 0,
      message: `正在查询源文档作者元数据：0 / ${missingOwnerNodes.length}`,
    });
    await runPool(missingOwnerNodes, concurrency, async (node) => {
      try {
        const meta = await srcAdapter.getNode(node.nodeToken);
        if (meta.owner) {
          node.sourceOwnerOpenId = meta.owner;
          dirty = true;
        }
        if (meta.creator) {
          node.sourceCreatorOpenId = meta.creator;
          dirty = true;
        }
      } catch {
        // Non-fatal
      } finally {
        scanned += 1;
        if (scanned % 5 === 0 || scanned === missingOwnerNodes.length) {
          emitProgress({
            phase: 'scanning_owners',
            processed: scanned,
            total: missingOwnerNodes.length,
            succeeded: scanned,
            failed: 0,
            message: `正在查询源文档作者元数据：${scanned} / ${missingOwnerNodes.length}`,
          });
        }
        if (dirty && scanned % 40 === 0) {
          await jobStore.saveJob(job).catch(() => undefined);
        }
      }
    });
    if (dirty) {
      await jobStore.saveJob(job);
    }
  }

  // Group eligible nodes by source owner open_id
  const countsByOpenId = new Map<string, number>();
  for (const node of eligibleNodes) {
    const ownerId = node.sourceOwnerOpenId || node.sourceCreatorOpenId || '__UNKNOWN__';
    countsByOpenId.set(ownerId, (countsByOpenId.get(ownerId) ?? 0) + 1);
  }

  const realOpenIds = Array.from(countsByOpenId.keys()).filter((id) => id !== '__UNKNOWN__');
  const sourceUserMap = new Map<string, ContactUser>();

  // Batch look up source users (100 per call via contact +search-user --user-ids)
  for (let i = 0; i < realOpenIds.length; i += 100) {
    const chunk = realOpenIds.slice(i, i + 100);
    try {
      const users = await srcAdapter.searchUsers({ userIds: chunk, pageSize: 30 });
      for (const u of users) {
        sourceUserMap.set(u.openId, u);
      }
    } catch {
      // Fallback to individual getUserByOpenId (works in bot mode too)
      await runPool(chunk, Math.min(6, concurrency), async (openId) => {
        try {
          const u = await srcAdapter.getUserByOpenId(openId);
          if (u) sourceUserMap.set(openId, u);
        } catch {
          // Ignore unresolvable (e.g. departed user)
        }
      });
    }
  }

  // Match each unique source name in Org B (internal users only!)
  const people: OwnerPersonPlan[] = [];
  const entries = Array.from(countsByOpenId.entries());
  let matchedDone = 0;
  emitProgress({
    phase: 'matching_users',
    processed: 0,
    total: entries.length,
    succeeded: 0,
    failed: 0,
    message: `正在目标组织通讯录中按姓名匹配 ${entries.length} 位作者...`,
  });

  await runPool(entries, Math.min(8, concurrency), async ([sourceOpenId, nodeCount]) => {
    const srcUser = sourceUserMap.get(sourceOpenId);
    const sourceName =
      srcUser?.name || (sourceOpenId === '__UNKNOWN__' ? '未知作者' : `未知用户 (${sourceOpenId.slice(0, 10)})`);

    let candidates: ContactUser[] = [];
    if (srcUser?.name) {
      try {
        const found = await dstAdapter.searchUsers({
          query: srcUser.name,
          excludeExternal: true,
          pageSize: 20,
        });
        candidates = found.filter((u) => !u.isCrossTenant);
      } catch {
        candidates = [];
      }
    }

    // Exact full-name matches first
    const exactMatches = srcUser?.name
      ? candidates.filter((c) => c.name.trim().toLowerCase() === srcUser.name.trim().toLowerCase())
      : [];

    let matchStatus: OwnerPersonPlan['matchStatus'] = 'unmatched';
    let matchedUser: ContactUser | undefined;

    if (exactMatches.length === 1) {
      matchStatus = 'matched';
      matchedUser = exactMatches[0];
    } else if (exactMatches.length > 1) {
      matchStatus = 'ambiguous';
    } else if (candidates.length === 1) {
      matchStatus = 'matched';
      matchedUser = candidates[0];
    } else if (candidates.length > 1) {
      matchStatus = 'ambiguous';
    }

    const selectedUser = matchedUser ?? fallbackUser;
    people.push({
      sourceOpenId,
      sourceName,
      sourceEmail: srcUser?.email,
      nodeCount,
      matchStatus,
      matchedUser,
      candidates: exactMatches.length > 0 ? exactMatches : candidates,
      selectedTargetOpenId: selectedUser?.openId,
      selectedTargetName: selectedUser?.name,
    });
    matchedDone += 1;
    emitProgress({
      phase: 'matching_users',
      processed: matchedDone,
      total: entries.length,
      succeeded: matchedDone,
      failed: 0,
      message: `正在匹配目标组织成员：${matchedDone} / ${entries.length}`,
    });
  });

  people.sort((a, b) => b.nodeCount - a.nodeCount);
  emitProgress({
    phase: 'done',
    processed: entries.length,
    total: entries.length,
    succeeded: entries.length,
    failed: 0,
    message: `作者匹配分析完成：共 ${people.length} 位作者，${eligibleNodes.length} 篇已迁入文档`,
  });

  return {
    jobId: job.jobId,
    totalEligibleNodes: eligibleNodes.length,
    people,
    fallbackUser,
  };
}

/**
 * Step 2: Concurrently execute `drive permission.members transfer_owner` across all completed nodes
 * according to the reviewed person mapping + fallback owner.
 */
export async function executeOwnerTransfer(opts: {
  job: MigrationJob;
  jobStore: JobStore;
  dstAdapter: LarkCliAdapter;
  personMapping: Record<string, { targetOpenId: string; targetName?: string }>;
  fallbackOpenId?: string;
  fallbackName?: string;
  concurrency?: number;
  sleep?: (ms: number) => Promise<void>;
  onProgress?: (state: OwnerProgressState) => void;
}): Promise<{
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  errors: Array<{ nodeToken: string; title: string; error: string; consoleUrl?: string }>;
}> {
  const { job, jobStore, dstAdapter, personMapping, fallbackOpenId, fallbackName, onProgress } = opts;
  const concurrency = Math.max(1, Math.min(20, opts.concurrency ?? 4));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const eligibleNodes = job.nodes.filter(
    (n) => n.status === 'completed' && n.nodeType !== 'shortcut' && Boolean(n.targetObjToken),
  );

  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  const errors: Array<{ nodeToken: string; title: string; error: string; consoleUrl?: string }> = [];

  const emitTransferProgress = (phase: OwnerProgressState['phase'], msg: string) => {
    onProgress?.({
      phase,
      processed,
      total: eligibleNodes.length,
      succeeded,
      failed,
      message: msg,
      updatedAt: new Date().toISOString(),
    });
  };

  emitTransferProgress('transferring', `开始批量转移所有者：0 / ${eligibleNodes.length}`);

  await runPool(eligibleNodes, concurrency, async (node: NodeMigrationRecord) => {
    const sourceKey = node.sourceOwnerOpenId || node.sourceCreatorOpenId || '__UNKNOWN__';
    const mapped = personMapping[sourceKey];
    const targetOpenId = mapped?.targetOpenId || fallbackOpenId;
    const targetName = mapped?.targetName || fallbackName || targetOpenId;

    if (!targetOpenId) {
      skipped += 1;
      processed += 1;
      emitTransferProgress(
        'transferring',
        `正在批量转移所有者：${processed} / ${eligibleNodes.length}（成功 ${succeeded}，失败 ${failed}）`,
      );
      return;
    }

    // Idempotency guard: if already transferred to the exact same target user, skip cleanly
    if (node.ownerTransferredTo === targetOpenId) {
      skipped += 1;
      processed += 1;
      emitTransferProgress(
        'transferring',
        `正在批量转移所有者：${processed} / ${eligibleNodes.length}（成功 ${succeeded}，跳过 ${skipped}，失败 ${failed}）`,
      );
      return;
    }

    const driveType = node.objType === 'doc' ? 'docx' : node.objType;
    let attempt = 0;
    while (true) {
      try {
        await dstAdapter.transferOwner({
          token: node.targetObjToken!,
          type: driveType,
          memberId: targetOpenId,
          memberType: 'openid',
          needNotification: false,
          removeOldOwner: false,
        });
        node.ownerTransferredTo = targetOpenId;
        node.ownerTransferredName = targetName;
        node.ownerTransferError = undefined;
        succeeded += 1;
        break;
      } catch (err) {
        attempt += 1;
        if (err instanceof LarkCliError && err.isRateLimit && attempt <= 4) {
          await sleep(1000 * Math.pow(2, attempt - 1));
          continue;
        }
        let msg = err instanceof LarkCliError ? err.message : err instanceof Error ? err.message : String(err);
        if (
          node.ownerTransferredTo &&
          node.ownerTransferredTo !== targetOpenId &&
          /lacks permission|permission denied|131006|1069902/i.test(msg)
        ) {
          msg = `${msg}（该文档所有者此前已转移给「${node.ownerTransferredName || node.ownerTransferredTo}」，当前账号已非所有者无法二次转移）`;
        }
        const consoleUrl = err instanceof LarkCliError ? err.consoleUrl : undefined;
        node.ownerTransferError = msg;
        failed += 1;
        errors.push({ nodeToken: node.nodeToken, title: node.title, error: msg, consoleUrl });
        break;
      }
    }
    processed += 1;
    emitTransferProgress(
      'transferring',
      `正在批量转移所有者：${processed} / ${eligibleNodes.length}（成功 ${succeeded}，失败 ${failed}）`,
    );
  });

  await jobStore.saveJob(job);
  await jobStore.appendLog(job.jobId, {
    level: failed > 0 ? 'warn' : 'info',
    message: `批量转移所有者完成：成功 ${succeeded}，失败 ${failed}，跳过 ${skipped}`,
  });

  emitTransferProgress(
    'done',
    `批量转移完成：成功 ${succeeded} / ${eligibleNodes.length}，失败 ${failed}，跳过 ${skipped}`,
  );

  return {
    total: eligibleNodes.length,
    succeeded,
    failed,
    skipped,
    errors,
  };
}
