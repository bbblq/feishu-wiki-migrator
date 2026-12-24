import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { LarkCliAdapter } from '../lark/cliAdapter';
import { JobStore } from '../store/jobStore';
import { buildOwnerTransferPlan, executeOwnerTransfer } from '../engine/ownerTransfer';

describe('ownerTransfer', () => {
  let baseDir: string;
  let jobStore: JobStore;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(os.tmpdir(), 'owner-transfer-'));
    jobStore = new JobStore({ baseDir });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it('auto-matches internal users by name, excludes cross-tenant hits, falls back on unmatched, and transfers owners concurrently', async () => {
    const job = await jobStore.createJob(
      {},
      {
        jobId: 'job-owner-1',
        nodes: [
          {
            nodeToken: 'wk_1',
            title: '文档A',
            nodeType: 'origin',
            objType: 'docx',
            sourceOwnerOpenId: 'ou_src_alice',
            targetObjToken: 'dox_dst_1',
            status: 'completed',
            attempts: 1,
          },
          {
            nodeToken: 'wk_2',
            title: '文档B',
            nodeType: 'origin',
            objType: 'sheet',
            sourceOwnerOpenId: 'ou_src_departed',
            targetObjToken: 'sht_dst_2',
            status: 'completed',
            attempts: 1,
          },
        ],
      },
    );

    const srcAdapter = {
      searchUsers: vi.fn().mockResolvedValue([
        { openId: 'ou_src_alice', name: '张小明', isCrossTenant: false },
        { openId: 'ou_src_departed', name: '已离职同事', isCrossTenant: false },
      ]),
      getNode: vi.fn(),
    } as unknown as LarkCliAdapter;

    const dstAdapter = {
      searchUsers: vi.fn().mockImplementation(async ({ query }: { query: string }) => {
        if (query === '张小明') {
          return [
            { openId: 'ou_ext_fake', name: '张小明', isCrossTenant: true },
            { openId: 'ou_dst_alice', name: '张小明', department: '研发部', isCrossTenant: false },
          ];
        }
        return [];
      }),
      transferOwner: vi.fn().mockResolvedValue({}),
    } as unknown as LarkCliAdapter;

    const fallbackUser = { openId: 'ou_dst_admin', name: '兜底管理员' };
    const plan = await buildOwnerTransferPlan({
      job,
      jobStore,
      srcAdapter,
      dstAdapter,
      fallbackUser,
    });

    expect(plan.totalEligibleNodes).toBe(2);
    const alicePlan = plan.people.find((p) => p.sourceOpenId === 'ou_src_alice')!;
    const departedPlan = plan.people.find((p) => p.sourceOpenId === 'ou_src_departed')!;

    expect(alicePlan.matchStatus).toBe('matched');
    expect(alicePlan.selectedTargetOpenId).toBe('ou_dst_alice');
    expect(departedPlan.matchStatus).toBe('unmatched');
    expect(departedPlan.selectedTargetOpenId).toBe('ou_dst_admin');

    const res = await executeOwnerTransfer({
      job,
      jobStore,
      dstAdapter,
      personMapping: {
        ou_src_alice: { targetOpenId: 'ou_dst_alice', targetName: '张小明' },
      },
      fallbackOpenId: 'ou_dst_admin',
      fallbackName: '兜底管理员',
      concurrency: 4,
    });

    expect(res).toMatchObject({ total: 2, succeeded: 2, failed: 0, skipped: 0 });
    expect(dstAdapter.transferOwner).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'dox_dst_1', type: 'docx', memberId: 'ou_dst_alice' }),
    );
    expect(dstAdapter.transferOwner).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'sht_dst_2', type: 'sheet', memberId: 'ou_dst_admin' }),
    );

    // Re-running with the same targetOpenId must skip idempotently without calling transferOwner again!
    (dstAdapter.transferOwner as ReturnType<typeof vi.fn>).mockClear();
    const resAgain = await executeOwnerTransfer({
      job,
      jobStore,
      dstAdapter,
      personMapping: {
        ou_src_alice: { targetOpenId: 'ou_dst_alice', targetName: '张小明' },
      },
      fallbackOpenId: 'ou_dst_admin',
      fallbackName: '兜底管理员',
      concurrency: 4,
    });
    expect(resAgain).toMatchObject({ total: 2, succeeded: 0, failed: 0, skipped: 2 });
    expect(dstAdapter.transferOwner).not.toHaveBeenCalled();
  });
});
