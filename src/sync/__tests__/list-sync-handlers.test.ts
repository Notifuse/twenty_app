import { describe, expect, it, vi } from 'vitest';

import { NotifuseApiError, NotifuseClient } from 'src/notifuse/client';
import { type SyncRuntimeDeps } from 'src/sync/handlers';
import { type ListMappingConfig } from 'src/sync/list-mapping-schema';
import {
  handleListMemberAddedEvents,
  handleListMemberRemovedEvents,
  handleListMemberUpdatedEvents,
  handleNightlyMappedListsCron,
  handlePeopleDeletedForMappedLists,
  handlePeopleDestroyedForMappedLists,
  handlePeopleUpdatedForMappedLists,
  handleSyncMappedListsWorker,
  LIST_REMOVE_DIRECT_THRESHOLD,
} from 'src/sync/list-sync-handlers';
import {
  LIST_SYNC_STATUS_KV_KEY,
  type ListSyncStatusState,
} from 'src/sync/list-sync-lock';
import { DEFAULT_FIELD_MAPPING } from 'src/sync/mapping-schema';
import { SYNC_STATUS_KV_KEY, type KvStoreLike } from 'src/sync/sync-lock';
import { type TwentySyncReader } from 'src/sync/twenty-reader';

const LIST_TW_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LIST_TW_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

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

const createMockListDeps = (listMapping: ListMappingConfig) => {
  const kv = createMemoryKv();
  const enqueueJobs = vi.fn().mockResolvedValue({ enqueued: true });
  const notifuseClient = {
    getList: vi.fn().mockResolvedValue({
      id: 'news',
      name: 'Newsletter',
      is_public: false,
      is_double_optin: false,
    }),
    importContacts: vi.fn().mockResolvedValue({
      created: 1,
      updated: 0,
      failed: 0,
      operations: [{ email: 'alice@acme.com', action: 'create' }],
    }),
    getContactListByIds: vi.fn().mockResolvedValue({
      email: 'alice@acme.com',
      list_id: 'news',
      status: 'active',
    }),
    removeContactFromList: vi.fn().mockResolvedValue({ status: 'removed' }),
    deleteContact: vi.fn().mockResolvedValue({ deleted: true, notFound: false }),
  } as unknown as NotifuseClient;

  const reader: TwentySyncReader = {
    fetchPeopleByIds: vi.fn().mockResolvedValue([
      {
        id: 'p1',
        name: { firstName: 'Alice', lastName: 'Martin' },
        emails: { primaryEmail: 'alice@acme.com' },
      },
    ]),
    fetchPeoplePage: vi
      .fn()
      .mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    fetchPeopleByCompanyIds: vi
      .fn()
      .mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    fetchCompaniesPage: vi.fn().mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    fetchCompaniesByIds: vi.fn().mockResolvedValue(new Map()),
    fetchOpportunitiesForPeople: vi.fn().mockResolvedValue([]),
    fetchUpdatedCompanyIds: vi
      .fn()
      .mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    fetchUpdatedOpportunityRefs: vi
      .fn()
      .mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    hasOtherActivePersonWithEmail: vi.fn().mockResolvedValue(false),
    listMessageLists: vi.fn().mockResolvedValue([]),
    listMessageListMembersPage: vi
      .fn()
      .mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    listMappedListIdsForPeople: vi
      .fn()
      .mockResolvedValue(new Map([['p1', [LIST_TW_A]]])),
    findActivePeopleIdsByEmail: vi.fn().mockResolvedValue([]),
    hasActiveMemberForEmailInLists: vi.fn().mockResolvedValue(false),
    fetchPersonEmailIncludingDeleted: vi.fn().mockResolvedValue('alice@acme.com'),
  };

  const deps: SyncRuntimeDeps = {
    env: {
      NOTIFUSE_API_URL: 'https://acme.notifuse.cloud',
      NOTIFUSE_WORKSPACE_ID: 'acme',
      NOTIFUSE_API_KEY: 'secret',
      CONTACT_SYNC_ENABLED: 'false',
      SYNC_DELETE_ENABLED: 'false',
      FIELD_MAPPING_JSON: JSON.stringify(DEFAULT_FIELD_MAPPING),
      LIST_MAPPING_JSON: JSON.stringify(listMapping),
    },
    reader,
    kv,
    enqueueJobs,
    createNotifuseClient: () => notifuseClient,
    now: () => 1_700_000_000_000,
  };

  return { deps, kv, enqueueJobs, reader, notifuseClient };
};

describe('list-sync-handlers', () => {
  it('syncs added list members even when CONTACT_SYNC_ENABLED is false', async () => {
    const { deps, notifuseClient } = createMockListDeps({
      version: 1,
      revision: 1,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: LIST_TW_A,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_only',
          skipDoubleOptIn: false,
        },
      ],
    });

    const res = await handleListMemberAddedEvents(
      [{ properties: { after: { personId: 'p1', listId: LIST_TW_A } } }],
      deps,
    );

    expect(res).toMatchObject({ synced: 1, failed: 0, blocked: 0, unverified: 0 });
    expect(notifuseClient.importContacts).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ email: 'alice@acme.com' })]),
      ['news'],
    );
  });

  it('skips stale add event when live Twenty check shows member was already removed', async () => {
    const { deps, reader, notifuseClient } = createMockListDeps({
      version: 1,
      revision: 1,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: LIST_TW_A,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_and_remove',
          skipDoubleOptIn: false,
        },
      ],
    });
    (reader.listMappedListIdsForPeople as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Map(),
    );

    const res = await handleListMemberAddedEvents(
      [{ properties: { after: { personId: 'p1', listId: LIST_TW_A } } }],
      deps,
    );

    expect(res).toMatchObject({ synced: 0, skipped: 1 });
    expect(notifuseClient.importContacts).not.toHaveBeenCalled();
  });

  it('blocks double opt-in target when skipDoubleOptIn is false and skips deleted 404 targets', async () => {
    const { deps, notifuseClient } = createMockListDeps({
      version: 1,
      revision: 1,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: LIST_TW_A,
          notifuseListId: 'vipdoi',
          enabled: true,
          syncMode: 'add_only',
          skipDoubleOptIn: false,
        },
      ],
    });

    (notifuseClient.getList as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'vipdoi',
      name: 'VIP DOI',
      is_public: false,
      is_double_optin: true,
    });
    const blockedRes = await handleListMemberAddedEvents(
      [{ properties: { after: { personId: 'p1', listId: LIST_TW_A } } }],
      deps,
    );
    expect(blockedRes).toMatchObject({ synced: 0, blocked: 1 });
    expect(notifuseClient.importContacts).not.toHaveBeenCalled();

    (notifuseClient.getList as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new NotifuseApiError({ status: 404, message: 'List not found', endpoint: '/api/lists.get' }),
    );
    const missingRes = await handleListMemberAddedEvents(
      [{ properties: { after: { personId: 'p1', listId: LIST_TW_A } } }],
      deps,
    );
    expect(missingRes).toMatchObject({ synced: 0, blocked: 1 });
    expect(notifuseClient.importContacts).not.toHaveBeenCalled();
  });

  it('never removes on add_only mode, and preserves unsubscribed/bounced/complained on add_and_remove mode', async () => {
    const addOnly = createMockListDeps({
      version: 1,
      revision: 1,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: LIST_TW_A,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_only',
          skipDoubleOptIn: false,
        },
      ],
    });
    expect(
      await handleListMemberRemovedEvents(
        [{ properties: { before: { personId: 'p1', listId: LIST_TW_A } } }],
        addOnly.deps,
      ),
    ).toEqual({ skipped: 'no_remove_rules' });

    const managed = createMockListDeps({
      version: 1,
      revision: 1,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: LIST_TW_A,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_and_remove',
          skipDoubleOptIn: false,
        },
      ],
    });

    for (const status of ['unsubscribed', 'bounced', 'complained'] as const) {
      (managed.notifuseClient.getContactListByIds as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
        { email: 'alice@acme.com', list_id: 'news', status },
      );
      const res = await handleListMemberRemovedEvents(
        [{ properties: { before: { personId: 'p1', listId: LIST_TW_A } } }],
        managed.deps,
      );
      expect(res).toMatchObject({ removed: 0, skippedOptOut: 1 });
    }
    expect(managed.notifuseClient.removeContactFromList).not.toHaveBeenCalled();

    // Active status IS removed cleanly
    (managed.notifuseClient.getContactListByIds as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      email: 'alice@acme.com',
      list_id: 'news',
      status: 'active',
    });
    const activeRes = await handleListMemberRemovedEvents(
      [{ properties: { before: { personId: 'p1', listId: LIST_TW_A } } }],
      managed.deps,
    );
    expect(activeRes).toMatchObject({ removed: 1 });
    expect(managed.notifuseClient.removeContactFromList).toHaveBeenCalledWith(
      'alice@acme.com',
      'news',
    );
  });

  it('skips removal when email still has an active Twenty contribution (many-to-one or duplicate email)', async () => {
    const { deps, reader, notifuseClient } = createMockListDeps({
      version: 1,
      revision: 1,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: LIST_TW_A,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_and_remove',
          skipDoubleOptIn: false,
        },
        {
          twentyListId: LIST_TW_B,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_and_remove',
          skipDoubleOptIn: false,
        },
      ],
    });
    (reader.hasActiveMemberForEmailInLists as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);

    const res = await handleListMemberRemovedEvents(
      [{ properties: { before: { personId: 'p1', listId: LIST_TW_A } } }],
      deps,
    );

    expect(res).toMatchObject({ removed: 0, skippedStillActive: 1 });
    expect(reader.hasActiveMemberForEmailInLists).toHaveBeenCalledWith('alice@acme.com', [
      LIST_TW_A,
      LIST_TW_B,
    ]);
    expect(notifuseClient.removeContactFromList).not.toHaveBeenCalled();
  });

  it('handles Person merge via messageListMember.updated and ignores 404 losing Person', async () => {
    const { deps, reader, notifuseClient } = createMockListDeps({
      version: 1,
      revision: 1,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: LIST_TW_A,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_and_remove',
          skipDoubleOptIn: false,
        },
      ],
    });
    (reader.fetchPersonEmailIncludingDeleted as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      null,
    );

    const res = await handleListMemberUpdatedEvents(
      [
        {
          properties: {
            before: { personId: 'p-loser-404', listId: LIST_TW_A },
            after: { personId: 'p1', listId: LIST_TW_A },
          },
        },
      ],
      deps,
    );

    expect(res.addResult).toMatchObject({ synced: 1 });
    expect(res.removeResult).toMatchObject({ removed: 0, skippedMissingPerson: 1 });
    expect(notifuseClient.importContacts).toHaveBeenCalledTimes(1);
    expect(notifuseClient.removeContactFromList).not.toHaveBeenCalled();
  });

  it('removes oldEmail and subscribes newEmail on Person.updated, and cleans up on Person.deleted / destroyed without deleteContact', async () => {
    const { deps, notifuseClient } = createMockListDeps({
      version: 1,
      revision: 1,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: LIST_TW_A,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_and_remove',
          skipDoubleOptIn: false,
        },
      ],
    });

    const upd = await handlePeopleUpdatedForMappedLists(
      [
        {
          recordId: 'p1',
          properties: {
            before: { id: 'p1', emails: { primaryEmail: 'old@acme.com' } },
            after: { id: 'p1', emails: { primaryEmail: 'alice@acme.com' } },
            updatedFields: ['emails', 'updatedAt'],
          },
        },
      ],
      deps,
      { filterByUpdatedFields: true },
    );
    expect(upd).toMatchObject({ synced: 1, removedOldEmails: 1 });
    expect(notifuseClient.removeContactFromList).toHaveBeenCalledWith('old@acme.com', 'news');

    const del = await handlePeopleDeletedForMappedLists(
      [{ recordId: 'p1', properties: { before: { id: 'p1', emails: { primaryEmail: 'alice@acme.com' } } } }],
      deps,
    );
    expect(del).toMatchObject({ removed: 1 });

    const dest = await handlePeopleDestroyedForMappedLists(
      [{ recordId: 'p1', properties: { before: { id: 'p1', emails: { primaryEmail: 'alice@acme.com' } } } }],
      deps,
    );
    expect(dest).toMatchObject({ removed: 1 });
    expect(notifuseClient.deleteContact).not.toHaveBeenCalled();
  });

  it('enqueues background remove_batch worker above direct threshold', async () => {
    const { deps, reader, enqueueJobs } = createMockListDeps({
      version: 1,
      revision: 1,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: LIST_TW_A,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_and_remove',
          skipDoubleOptIn: false,
        },
      ],
    });

    const count = LIST_REMOVE_DIRECT_THRESHOLD + 5;
    (reader.fetchPersonEmailIncludingDeleted as ReturnType<typeof vi.fn>).mockImplementation(
      async (pid: string) => `${pid}@acme.com`,
    );
    const events = Array.from({ length: count }, (_, i) => ({
      properties: { before: { personId: `p${i}`, listId: LIST_TW_A } },
    }));

    const res = await handleListMemberRemovedEvents(events, deps);
    expect(res).toMatchObject({ queued: true, enqueued: 2 });
    expect(enqueueJobs).toHaveBeenCalledOnce();
  });

  it('uses an isolated KV lock (list-sync-status) and advances lastListSyncAt only on final page', async () => {
    const { deps, kv, reader, enqueueJobs } = createMockListDeps({
      version: 1,
      revision: 1,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: LIST_TW_A,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_only',
          skipDoubleOptIn: false,
        },
      ],
    });

    const started = await handleNightlyMappedListsCron(deps);
    expect(started).toMatchObject({ started: true });
    expect(await kv.get(SYNC_STATUS_KV_KEY)).toBeNull();

    const firstPayload = enqueueJobs.mock.calls[0][0].jobs[0].payload;
    (reader.listMessageListMembersPage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      records: [{ id: 'm1', listId: LIST_TW_A, personId: 'p1' }],
      endCursor: 'c1',
      hasNextPage: true,
    });
    await handleSyncMappedListsWorker(firstPayload, deps);

    const mid = await kv.get<ListSyncStatusState>(LIST_SYNC_STATUS_KV_KEY);
    expect(mid?.inProgress).toBe(true);
    expect(mid?.lastListSyncAt).toBeNull();

    const secondPayload = enqueueJobs.mock.calls[1][0].jobs[0].payload;
    (reader.listMessageListMembersPage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      records: [],
      endCursor: null,
      hasNextPage: false,
    });
    await handleSyncMappedListsWorker(secondPayload, deps);

    const done = await kv.get<ListSyncStatusState>(LIST_SYNC_STATUS_KV_KEY);
    expect(done?.inProgress).toBe(false);
    expect(done?.lastListSyncAt).toBe(firstPayload.advanceCursorTo);

    // Worker seeing a stale older revision throws retryable error instead of aborting
    await expect(
      handleSyncMappedListsWorker(
        { ...firstPayload, mappingRevision: 99 },
        deps,
      ),
    ).rejects.toThrow(/Waiting for list mapping revision/);

    // Worker seeing a newer saved revision aborts cleanly
    const aborted = await handleSyncMappedListsWorker(
      { ...firstPayload, mappingRevision: 0 },
      deps,
    );
    expect(aborted).toEqual({ skipped: 'mapping_revision_changed' });
  });

  it('createPrivateListFromName retries on list_id_exists and list_id_deleted with alphanumeric IDs', async () => {
    const responses = [
      new Response(JSON.stringify({ code: 'list_id_exists', error: 'exists' }), {
        status: 400,
      }),
      new Response(JSON.stringify({ code: 'list_id_deleted', error: 'deleted' }), {
        status: 400,
      }),
      new Response(
        JSON.stringify({
          list: {
            id: 'vipleads9z2k',
            name: 'VIP Leads',
            is_public: false,
            is_double_optin: false,
          },
        }),
        { status: 201 },
      ),
    ];
    let callIdx = 0;
    const fetchMock = vi.fn().mockImplementation(async () => responses[callIdx++]);

    const client = new NotifuseClient(
      {
        apiUrl: 'https://acme.notifuse.cloud',
        consoleUrl: 'https://acme.notifuse.cloud',
        workspaceId: 'acme',
        apiKey: 'secret',
      },
      { fetch: fetchMock as unknown as typeof globalThis.fetch },
    );

    const created = await client.createPrivateListFromName({
      name: 'VIP Leads',
      randomSuffix: () => '9z2k',
    });
    expect(created.id).toBe('vipleads9z2k');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(firstBody).toMatchObject({
      workspace_id: 'acme',
      id: 'vipleads',
      is_public: false,
      is_double_optin: false,
    });
  });
});
