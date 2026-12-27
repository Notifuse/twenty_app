import { describe, expect, it, vi } from 'vitest';

import { type NotifuseClient } from 'src/notifuse/client';
import {
  handleCompanyUpdatedEvents,
  handleNightlyIncrementalCron,
  handlePeopleDestroyedEvents,
  handlePeopleUpsertEvents,
  handleSyncPageWorker,
  type SyncRuntimeDeps,
} from 'src/sync/handlers';
import {
  DEFAULT_FIELD_MAPPING,
} from 'src/sync/mapping-schema';
import {
  makeSafeJobId,
  SYNC_STATUS_KV_KEY,
  type KvStoreLike,
  type SyncStatusState,
} from 'src/sync/sync-lock';
import { type TwentySyncReader } from 'src/sync/twenty-reader';

const createMemoryKv = (): KvStoreLike => {
  const map = new Map<string, unknown>();
  return {
    get: async <T,>(k: string) => (map.has(k) ? (map.get(k) as T) : null),
    set: async <T,>(k: string, v: T) => {
      map.set(k, v);
    },
    delete: async (k: string) => map.delete(k),
  };
};

const createMockDeps = (overrides: Partial<SyncRuntimeDeps> = {}) => {
  const kv = createMemoryKv();
  const enqueueJobs = vi.fn().mockResolvedValue({ enqueued: true });
  const notifuseClient = {
    importContacts: vi.fn().mockResolvedValue({ created: 1, updated: 0, failed: 0, operations: [] }),
    getContactByEmail: vi.fn(),
    deleteContact: vi.fn().mockResolvedValue({ deleted: true, notFound: false }),
  } as unknown as NotifuseClient;

  const reader: TwentySyncReader = {
    fetchPeopleByIds: vi.fn().mockResolvedValue([]),
    fetchPeoplePage: vi.fn().mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    fetchPeopleByCompanyIds: vi.fn().mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    fetchCompaniesPage: vi.fn().mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    fetchCompaniesByIds: vi.fn().mockResolvedValue(new Map()),
    fetchOpportunitiesForPeople: vi.fn().mockResolvedValue([]),
    fetchUpdatedCompanyIds: vi.fn().mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    fetchUpdatedOpportunityRefs: vi.fn().mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    hasOtherActivePersonWithEmail: vi.fn().mockResolvedValue(false),
  };

  const deps: SyncRuntimeDeps = {
    env: {
      NOTIFUSE_API_URL: 'https://acme.notifuse.cloud',
      NOTIFUSE_WORKSPACE_ID: 'acme',
      NOTIFUSE_API_KEY: 'secret',
      CONTACT_SYNC_ENABLED: 'true',
      SYNC_DELETE_ENABLED: 'true',
      FIELD_MAPPING_JSON: JSON.stringify(DEFAULT_FIELD_MAPPING),
    },
    reader,
    kv,
    enqueueJobs,
    createNotifuseClient: () => notifuseClient,
    now: () => 1_700_000_000_000,
    ...overrides,
  };

  return { deps, kv, enqueueJobs, reader, notifuseClient };
};

describe('sync handlers', () => {
  it('short-circuits when CONTACT_SYNC_ENABLED is false and ignores unmapped updatedFields', async () => {
    const { deps, reader } = createMockDeps();
    deps.env.CONTACT_SYNC_ENABLED = 'false';

    expect(
      await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps),
    ).toEqual({ skipped: 'sync_disabled' });
    expect(reader.fetchPeopleByIds).not.toHaveBeenCalled();

    deps.env.CONTACT_SYNC_ENABLED = 'true';
    expect(
      await handlePeopleUpsertEvents(
        [{ recordId: 'p1', properties: { updatedFields: ['avatarUrl'] } }],
        deps,
        { filterByUpdatedFields: true },
      ),
    ).toEqual({ synced: 0, skipped: 1 });
    expect(reader.fetchPeopleByIds).not.toHaveBeenCalled();
  });

  it('deletes on Person.destroyed ONLY when provenance external_id matches and no other Person holds the email', async () => {
    const { deps, reader, notifuseClient } = createMockDeps();
    (notifuseClient.getContactByEmail as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ email: 'owned@acme.com', external_id: 'p-owned' })
      .mockResolvedValueOnce({ email: 'external@acme.com', external_id: 'other-source' });

    const res = await handlePeopleDestroyedEvents(
      [
        {
          recordId: 'p-owned',
          properties: { before: { id: 'p-owned', emails: { primaryEmail: 'owned@acme.com' } } },
        },
        {
          recordId: 'p-foreign',
          properties: { before: { id: 'p-foreign', emails: { primaryEmail: 'external@acme.com' } } },
        },
      ],
      deps,
    );

    expect(res).toEqual({ deleted: 1, skipped: 1 });
    expect(reader.hasOtherActivePersonWithEmail).toHaveBeenCalledTimes(2);
    expect(notifuseClient.deleteContact).toHaveBeenCalledTimes(1);
    expect(notifuseClient.deleteContact).toHaveBeenCalledWith('owned@acme.com');
  });

  it('keeps inProgress true between pages and advances lastNightlySyncAt only on final page', async () => {
    const { deps, kv, reader, enqueueJobs } = createMockDeps();

    // Start nightly cron with no previous cursor -> uses 25h window (never full)
    const cronRes = await handleNightlyIncrementalCron(deps);
    expect(cronRes).toMatchObject({ started: true });
    expect(enqueueJobs).toHaveBeenCalledOnce();
    const firstJob = enqueueJobs.mock.calls[0][0].jobs[0];
    expect(firstJob.jobId).not.toContain(':');
    expect(makeSafeJobId('sync', 'r:1', 'p0')).toBe('sync-r_1-p0');

    const payload = firstJob.payload;
    expect(payload.mode).toBe('incremental');
    expect(payload.updatedAfter).toBeTruthy();

    // Page 0 has next page -> inProgress must stay true
    (reader.fetchPeoplePage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      records: [{ id: 'p1', emails: { primaryEmail: 'a@acme.com' } }],
      endCursor: 'cursor-1',
      hasNextPage: true,
    });
    await handleSyncPageWorker(payload, deps);
    const midStatus = await kv.get<SyncStatusState>(SYNC_STATUS_KV_KEY);
    expect(midStatus?.inProgress).toBe(true);
    // Still the start of the period: a run cut short here is covered again.
    expect(midStatus?.lastNightlySyncAt).toBe('2023-11-13T21:13:20.000Z');

    // Page 1 is final -> inProgress becomes false and cursor advances
    const secondPayload = enqueueJobs.mock.calls[1][0].jobs[0].payload;
    (reader.fetchPeoplePage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      records: [],
      endCursor: null,
      hasNextPage: false,
    });
    await handleSyncPageWorker(secondPayload, deps);
    const finalStatus = await kv.get<SyncStatusState>(SYNC_STATUS_KV_KEY);
    expect(finalStatus?.inProgress).toBe(false);
    expect(finalStatus?.lastNightlySyncAt).toBe(payload.advanceNightlyCursorTo);
  });

  it('batches company updates with colon-free jobIds', async () => {
    const { deps, enqueueJobs } = createMockDeps();
    const res = await handleCompanyUpdatedEvents(
      [{ recordId: 'c1', properties: { updatedFields: ['name'] } }],
      deps,
    );
    expect(res).toEqual({ enqueued: 1 });
    expect(enqueueJobs.mock.calls[0][0].jobs[0].jobId).not.toContain(':');
  });
});
