import { describe, expect, it } from 'vitest';

import {
  clearSyncIssues,
  MAX_SYNC_ISSUES,
  readSyncIssues,
  recordSyncOutcome,
  type SyncIssue,
} from 'src/sync/sync-issues';
import { type KvStoreLike } from 'src/sync/sync-lock';

const createMemoryKv = (): KvStoreLike => {
  const map = new Map<string, unknown>();
  return {
    get: async <T,>(k: string) => (map.has(k) ? (map.get(k) as T) : null),
    set: async <T,>(k: string, v: T) => void map.set(k, v),
    delete: async (k: string) => map.delete(k),
  };
};

const refused = (id: string, detail = 'no'): SyncIssue => ({
  kind: 'contact',
  id,
  label: `${id}@acme.com`,
  code: 'rejected',
  detail,
});

describe('sync issues', () => {
  it('keeps the latest reason of a record and forgets it once it goes through', async () => {
    const kv = createMemoryKv();
    await recordSyncOutcome(kv, { issues: [refused('a'), refused('b')], resolved: [], now: 1 });
    await recordSyncOutcome(kv, {
      issues: [refused('a', 'still no')],
      resolved: [{ kind: 'contact', id: 'b' }, { kind: 'company', id: 'a' }],
      now: 2,
    });
    expect(await readSyncIssues(kv)).toEqual([{ ...refused('a', 'still no'), at: 2 }]);
    await clearSyncIssues(kv);
    expect(await readSyncIssues(kv)).toEqual([]);
  });

  it('bounds the list and the texts', async () => {
    const kv = createMemoryKv();
    const issues = Array.from({ length: MAX_SYNC_ISSUES + 5 }, (_, i) =>
      refused(`p${i}`, 'x'.repeat(1000)),
    );
    await recordSyncOutcome(kv, { issues, resolved: [] });
    const stored = await readSyncIssues(kv);
    expect(stored).toHaveLength(MAX_SYNC_ISSUES);
    expect(stored[0]!.detail.length).toBeLessThan(1000);
  });

  it('never fails a sync', async () => {
    const broken = { get: async () => { throw new Error('kv down'); } } as unknown as KvStoreLike;
    await expect(
      recordSyncOutcome(broken, { issues: [refused('a')], resolved: [] }),
    ).resolves.toBeUndefined();
  });
});
