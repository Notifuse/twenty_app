import { Response as LogicResponse, type RoutePayload } from 'twenty-sdk/logic-function';
import { describe, expect, it, vi } from 'vitest';

import { HttpRouteError } from 'src/auth/authorize';
import { PERSON_OBJECT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { handleContactOverviewRoute } from 'src/logic-functions/contact-overview.route';
import { handleCreateListRoute } from 'src/logic-functions/create-list.route';
import {
  handleListMembershipRoute,
  handleListMembershipWorker,
  type DelegatedPeopleQueryFn,
} from 'src/logic-functions/list-membership.handler';
import { handleListsRoute } from 'src/logic-functions/lists.route';
import { handleOverviewRoute } from 'src/logic-functions/overview.route';
import { sendTransactionalForAuthorizedPerson } from 'src/logic-functions/send-transactional';
import { handleSyncAllRoute } from 'src/logic-functions/sync-all.route';
import { handleSyncMappedListsRoute } from 'src/logic-functions/sync-mapped-lists.route';
import { handleSyncStatusRoute } from 'src/logic-functions/sync-status.route';
import { handleSyncTimelineRoute } from 'src/logic-functions/sync-timeline.route';
import { handleTestConnectionRoute } from 'src/logic-functions/test-connection.route';
import { handleTransactionalListRoute } from 'src/logic-functions/transactional-list.route';
import { handleTwentyListsRoute } from 'src/logic-functions/twenty-lists.route';
import { handleUnsubscribeRoute } from 'src/logic-functions/unsubscribe.route';
import { NotifuseApiError, type NotifuseClient } from 'src/notifuse/client';
import { type KvStoreLike } from 'src/sync/sync-lock';
import { type TwentySyncReader } from 'src/sync/twenty-reader';

const makeRouteEvent = (
  body: unknown = {},
  overrides: Partial<RoutePayload> = {},
): RoutePayload =>
  ({
    userWorkspaceId: 'uw-1',
    headers: { 'x-twenty-user-id': 'user-1', 'x-twenty-workspace-id': 'ws-1' },
    queryStringParameters: {},
    pathParameters: {},
    body,
    isBase64Encoded: false,
    requestContext: {
      http: { method: 'POST', path: '/notifuse/test' },
    },
    ...overrides,
  }) as unknown as RoutePayload;

const createMemoryKv = (): KvStoreLike => {
  const store = new Map<string, unknown>();
  return {
    get: async <T = unknown>(key: string): Promise<T | null> =>
      store.has(key) ? (store.get(key) as T) : null,
    set: async (key: string, value: unknown): Promise<void> => {
      store.set(key, value);
    },
    delete: async (key: string): Promise<boolean> => store.delete(key),
  };
};

const BASE_ENV: Record<string, string> = {
  NOTIFUSE_API_URL: 'https://acme.notifuse.cloud',
  NOTIFUSE_WORKSPACE_ID: 'acme',
  NOTIFUSE_API_KEY: 'secret-key-123',
  CONTACT_SYNC_ENABLED: 'true',
  SYNC_DELETE_ENABLED: 'false',
};

const adminMetadataClient = {
  query: vi.fn().mockResolvedValue({
    currentUser: {
      currentUserWorkspace: { permissionFlags: ['APPLICATIONS'] },
    },
  }),
};

const nonAdminMetadataClient = {
  query: vi.fn().mockResolvedValue({
    currentUser: {
      currentUserWorkspace: { permissionFlags: [] },
    },
  }),
};

const personEditorMetadataClient = {
  query: vi.fn().mockResolvedValue({
    currentUser: {
      currentUserWorkspace: {
        permissionFlags: [],
        objectRecordsPermissions: [
          {
            objectMetadataId: 'obj-person',
            canUpdateAllRecords: true,
            rowLevelRecordsPermissions: [],
          },
        ],
      },
    },
    objects: {
      edges: [
        {
          node: {
            id: 'obj-person',
            universalIdentifier: PERSON_OBJECT_UNIVERSAL_IDENTIFIER,
          },
        },
      ],
    },
  }),
};

const readOnlyViewerMetadataClient = {
  query: vi.fn().mockResolvedValue({
    currentUser: {
      currentUserWorkspace: {
        permissionFlags: [],
        objectRecordsPermissions: [
          {
            objectMetadataId: 'obj-person',
            canUpdateAllRecords: false,
            rowLevelRecordsPermissions: [],
          },
        ],
      },
    },
    objects: {
      edges: [
        {
          node: {
            id: 'obj-person',
            universalIdentifier: PERSON_OBJECT_UNIVERSAL_IDENTIFIER,
          },
        },
      ],
    },
  }),
};

describe('test-connection route', () => {
  it('rejects non-admin callers with 403', async () => {
    const res = (await handleTestConnectionRoute(makeRouteEvent({}), {
      env: BASE_ENV,
      kv: createMemoryKv(),
      metadataClient: nonAdminMetadataClient,
    })) as LogicResponse;

    expect(res.status).toBe(403);
  });

  it('refuses to send stored secret API key to a modified URL', async () => {
    const res = (await handleTestConnectionRoute(
      makeRouteEvent({
        apiUrl: 'https://attacker.example.com',
        workspaceId: 'acme',
      }),
      {
        env: BASE_ENV,
        kv: createMemoryKv(),
        metadataClient: adminMetadataClient,
      },
    )) as LogicResponse;

    expect(res.status).toBe(400);
    const body = res.body as { error: string };
    expect(body.error).toContain('API Key is required');
  });

  it('allows testing stored credentials and enforces rate limit after 10 probes', async () => {
    const kv = createMemoryKv();
    const mockClient = {
      testConnection: vi.fn().mockResolvedValue({ ok: true, listsCount: 3 }),
    } as unknown as NotifuseClient;

    for (let i = 0; i < 10; i += 1) {
      const res = await handleTestConnectionRoute(makeRouteEvent({}), {
        env: BASE_ENV,
        kv,
        metadataClient: adminMetadataClient,
        createClient: () => mockClient,
        now: () => 1_700_000_000_000 + i * 1000,
      });
      expect(res).toEqual({ ok: true, listsCount: 3 });
    }

    const limited = (await handleTestConnectionRoute(makeRouteEvent({}), {
      env: BASE_ENV,
      kv,
      metadataClient: adminMetadataClient,
      createClient: () => mockClient,
      now: () => 1_700_000_015_000,
    })) as LogicResponse;

    expect(limited.status).toBe(429);
  });
});

describe('sync-status and sync-all routes', () => {
  it('returns hasApiKey and customFieldLabels without leaking the API key', async () => {
    const kv = createMemoryKv();
    const issue = {
      kind: 'contact',
      id: 'p1',
      label: 'a@acme.com',
      code: 'rejected',
      detail: 'x',
      at: 1,
    };
    await kv.set('sync-issues', [issue]);
    const mockClient = {
      getCustomFieldLabels: vi.fn().mockResolvedValue({
        custom_string_1: 'Plan Tier',
        custom_json_1: 'Twenty CRM',
      }),
    } as unknown as NotifuseClient;

    const res = await handleSyncStatusRoute(makeRouteEvent({}), {
      env: BASE_ENV,
      kv,
      createClient: () => mockClient,
      metadataClient: adminMetadataClient,
    });

    expect(res).toMatchObject({
      configured: true,
      hasApiKey: true,
      syncEnabled: true,
      syncDeleteEnabled: false,
      companySyncEnabled: false,
      syncIssues: [issue],
      mappingValid: true,
      customFieldLabels: {
        custom_string_1: 'Plan Tier',
        custom_json_1: 'Twenty CRM',
      },
    });
    expect(JSON.stringify(res)).not.toContain('secret-key-123');
  });

  it('enqueues first page on sync-all and rejects concurrent run with 409', async () => {
    const kv = createMemoryKv();
    const enqueueJobs = vi.fn().mockResolvedValue(undefined);
    const now = 1_700_000_000_000;

    const first = (await handleSyncAllRoute(makeRouteEvent({}), {
      env: BASE_ENV,
      kv,
      enqueueJobs,
      metadataClient: adminMetadataClient,
      now: () => now,
    })) as LogicResponse;

    expect(first.status).toBe(202);
    expect(enqueueJobs).toHaveBeenCalledTimes(1);
    const jobId = enqueueJobs.mock.calls[0]?.[0]?.jobs?.[0]?.jobId as string;
    expect(jobId).not.toContain(':');
    expect(enqueueJobs.mock.calls[0]?.[0]?.jobs?.[0]?.payload).not.toHaveProperty('phase');

    const second = (await handleSyncAllRoute(makeRouteEvent({}), {
      env: BASE_ENV,
      kv,
      enqueueJobs,
      metadataClient: adminMetadataClient,
      now: () => now + 10_000,
    })) as LogicResponse;

    expect(second.status).toBe(409);
  });

  it('starts sync-all with the companies when they are synced, and drops the old refusals', async () => {
    const kv = createMemoryKv();
    await kv.set('sync-issues', [
      { kind: 'contact', id: 'p1', label: 'a', code: 'rejected', detail: '', at: 1 },
    ]);
    const enqueueJobs = vi.fn().mockResolvedValue(undefined);
    await handleSyncAllRoute(makeRouteEvent({}), {
      env: { ...BASE_ENV, COMPANY_SYNC_ENABLED: 'true' },
      kv,
      enqueueJobs,
      metadataClient: adminMetadataClient,
      now: () => 1_700_000_000_000,
    });
    expect(enqueueJobs.mock.calls[0]?.[0]?.jobs?.[0]?.payload).toMatchObject({
      mode: 'full',
      phase: 'companies',
    });
    expect(await kv.get('sync-issues')).toBeNull();
  });
});

const PERSON_UUID = '11111111-1111-4111-8111-111111111111';

describe('contact-overview and unsubscribe routes', () => {
  const personClient = {
    query: vi.fn().mockResolvedValue({
      person: {
        id: PERSON_UUID,
        name: { firstName: 'Alice', lastName: 'Martin' },
        emails: { primaryEmail: 'Alice@Example.com' },
      },
    }),
  };

  it('resolves personId server-side, builds ?contact= URL, and degrades visits/messages errors', async () => {
    const mockClient = {
      getContactByEmail: vi.fn().mockResolvedValue({
        email: 'alice@example.com',
        external_id: PERSON_UUID,
        first_name: 'Alice',
        last_name: 'Martin',
        contact_lists: [
          {
            email: 'alice@example.com',
            list_id: 'news',
            list_name: 'Newsletter',
            status: 'active',
          },
        ],
      }),
      listContactMessages: vi.fn().mockRejectedValue(
        new NotifuseApiError({
          message: 'Forbidden',
          status: 403,
          endpoint: '/api/messages.list',
        }),
      ),
      getContactVisits: vi.fn().mockRejectedValue(
        new NotifuseApiError({
          message: 'Analytics is not enabled',
          status: 400,
          endpoint: '/api/analytics.contactVisits',
        }),
      ),
    } as unknown as NotifuseClient;

    const res = await handleContactOverviewRoute(
      makeRouteEvent({ personId: PERSON_UUID }),
      {
        env: BASE_ENV,
        coreClient: personClient,
        createClient: () => mockClient,
      },
    );

    expect(res).toMatchObject({
      configured: true,
      personEmail: 'alice@example.com',
      consoleContactUrl:
        'https://acme.notifuse.cloud/console/workspace/acme/contacts?contact=alice%40example.com',
      lists: [
        {
          listId: 'news',
          listName: 'Newsletter',
          status: 'active',
        },
      ],
      messages: [],
      messagesError: 'permission_denied',
      visits: null,
      visitsError: 'disabled',
    });
  });

  it('unsubscribes only active/pending memberships and absorbs 409 conflicts', async () => {
    const updateContactListStatus = vi
      .fn()
      .mockResolvedValueOnce({ success: true, found: true })
      .mockResolvedValueOnce({ success: false, found: true, conflict: true });

    const mockClient = {
      getContactByEmail: vi.fn().mockResolvedValue({
        email: 'alice@example.com',
        contact_lists: [
          { email: 'alice@example.com', list_id: 'l1', status: 'active' },
          { email: 'alice@example.com', list_id: 'l2', status: 'pending' },
          { email: 'alice@example.com', list_id: 'l3', status: 'bounced' },
        ],
      }),
      updateContactListStatus,
    } as unknown as NotifuseClient;

    const forbiddenViewer = (await handleUnsubscribeRoute(
      makeRouteEvent({ personId: PERSON_UUID, all: true }),
      {
        env: BASE_ENV,
        coreClient: personClient,
        metadataClient: readOnlyViewerMetadataClient,
        createClient: () => mockClient,
      },
    )) as LogicResponse;
    expect(forbiddenViewer.status).toBe(403);

    const res = await handleUnsubscribeRoute(
      makeRouteEvent({ personId: PERSON_UUID, all: true }),
      {
        env: BASE_ENV,
        coreClient: personClient,
        metadataClient: personEditorMetadataClient,
        createClient: () => mockClient,
      },
    );

    expect(updateContactListStatus).toHaveBeenCalledTimes(2);
    expect(updateContactListStatus).toHaveBeenCalledWith(
      'alice@example.com',
      'l1',
      'unsubscribed',
    );
    expect(updateContactListStatus).toHaveBeenCalledWith(
      'alice@example.com',
      'l2',
      'unsubscribed',
    );
    expect(res).toMatchObject({
      email: 'alice@example.com',
      unsubscribedCount: 1,
    });
  });
});

describe('send-transactional, lists, and transactional-list routes', () => {
  it('sends transactional email using authorized person email and deterministic externalId', async () => {
    const sendTransactional = vi
      .fn()
      .mockResolvedValue({ messageId: 'msg-42', success: true, queued: true, skipped: false });
    const mockClient = { sendTransactional } as unknown as NotifuseClient;

    await expect(
      sendTransactionalForAuthorizedPerson(
        makeRouteEvent({
          personId: PERSON_UUID,
          notificationId: 'welcome',
          requestId: 'req_abc123',
        }),
        {
          env: BASE_ENV,
          metadataClient: readOnlyViewerMetadataClient,
        },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const res = await sendTransactionalForAuthorizedPerson(
      makeRouteEvent({
        personId: PERSON_UUID,
        notificationId: 'welcome',
        requestId: 'req_abc123',
        data: { first_name: 'Alice' },
      }),
      {
        env: BASE_ENV,
        metadataClient: personEditorMetadataClient,
        coreClient: {
          query: vi.fn().mockResolvedValue({
            person: {
              id: PERSON_UUID,
              emails: { primaryEmail: 'alice@example.com' },
            },
          }),
        },
        createClient: () => mockClient,
      },
    );

    await expect(
      sendTransactionalForAuthorizedPerson(
        makeRouteEvent({
          personId: PERSON_UUID,
          notificationId: 'welcome',
          requestId: 'req_abc123',
          data: { huge: 'x'.repeat(40_000) },
        }),
        {
          env: BASE_ENV,
          metadataClient: personEditorMetadataClient,
          coreClient: {
            query: vi.fn().mockResolvedValue({
              person: {
                id: PERSON_UUID,
                emails: { primaryEmail: 'alice@example.com' },
              },
            }),
          },
          createClient: () => mockClient,
        },
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(sendTransactional).toHaveBeenCalledWith({
      notificationId: 'welcome',
      externalId: `twenty-${PERSON_UUID}-welcome-req_abc123`,
      email: 'alice@example.com',
      data: { first_name: 'Alice' },
    });
    expect(res).toEqual({
      messageId: 'msg-42',
      success: true,
      queued: true,
      skipped: false,
      recipientEmail: 'alice@example.com',
    });
  });

  it('lists mailing lists and email-capable transactional notifications', async () => {
    const mockClient = {
      listLists: vi.fn().mockResolvedValue([
        {
          id: 'news',
          name: 'Newsletter',
          is_double_optin: true,
          is_public: true,
          description: 'Monthly',
        },
      ]),
      listTransactional: vi.fn().mockResolvedValue([
        { id: 'welcome', name: 'Welcome Email', description: 'Onboarding' },
      ]),
    } as unknown as NotifuseClient;

    const lists = await handleListsRoute(makeRouteEvent({}), {
      env: BASE_ENV,
      createClient: () => mockClient,
    });
    expect(lists).toEqual({
      configured: true,
      lists: [
        {
          id: 'news',
          name: 'Newsletter',
          isDoubleOptin: true,
          isPublic: true,
          description: 'Monthly',
        },
      ],
    });

    const tx = await handleTransactionalListRoute(makeRouteEvent({}), {
      env: BASE_ENV,
      createClient: () => mockClient,
    });
    expect(tx).toEqual({
      configured: true,
      notifications: [
        { id: 'welcome', name: 'Welcome Email', description: 'Onboarding' },
      ],
    });
  });
});

describe('list-membership route and worker', () => {
  const makeReader = (): TwentySyncReader => ({
    fetchPeopleByIds: vi.fn().mockResolvedValue([
      {
        id: 'p-1',
        name: { firstName: 'Alice', lastName: 'Martin' },
        emails: { primaryEmail: 'alice@example.com' },
      },
    ]),
    fetchCompaniesPage: vi.fn().mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    fetchCompaniesByIds: vi.fn().mockResolvedValue(new Map()),
    fetchOpportunitiesForPeople: vi.fn().mockResolvedValue([]),
    fetchPeoplePage: vi.fn(),
    fetchPeopleByCompanyIds: vi.fn(),
    fetchUpdatedCompanyIds: vi.fn(),
    fetchUpdatedOpportunityRefs: vi.fn(),
    hasOtherActivePersonWithEmail: vi.fn(),
  });

  it('returns preview totals and blocks double opt-in subscribe without skipDoubleOptIn', async () => {
    const mockClient = {
      getList: vi.fn().mockResolvedValue({
        id: 'doiList',
        name: 'Double Opt-In',
        is_double_optin: true,
        is_public: true,
      }),
    } as unknown as NotifuseClient;

    const querySelectedPeople: DelegatedPeopleQueryFn = vi.fn().mockResolvedValue({
      totalCount: 2,
      people: [
        { id: 'p-1', email: 'alice@example.com' },
        { id: 'p-2', email: null },
      ],
      hasNextPage: false,
      endCursor: null,
    });

    await expect(
      handleListMembershipRoute(
        makeRouteEvent({
          action: 'subscribe',
          listId: 'doiList',
          filter: { id: { in: ['p-1', 'p-2'] } },
          preview: true,
        }),
        {
          env: BASE_ENV,
          querySelectedPeople,
          reader: makeReader(),
          enqueueJobs: vi.fn(),
          metadataClient: readOnlyViewerMetadataClient,
          createClient: () => mockClient,
        },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const preview = await handleListMembershipRoute(
      makeRouteEvent({
        action: 'subscribe',
        listId: 'doiList',
        filter: { id: { in: ['p-1', 'p-2'] } },
        preview: true,
      }),
      {
        env: BASE_ENV,
        querySelectedPeople,
        reader: makeReader(),
        enqueueJobs: vi.fn(),
        metadataClient: personEditorMetadataClient,
        createClient: () => mockClient,
      },
    );

    expect(preview).toMatchObject({
      totalCount: 2,
      sampledWithEmail: 1,
      sampledWithoutEmail: 1,
      list: { id: 'doiList', isDoubleOptin: true },
    });

    await expect(
      handleListMembershipRoute(
        makeRouteEvent({
          action: 'subscribe',
          listId: 'doiList',
          filter: { id: { in: ['p-1', 'p-2'] } },
          skipDoubleOptIn: false,
          expectedTotalCount: 2,
        }),
        {
          env: BASE_ENV,
          querySelectedPeople,
          reader: makeReader(),
          enqueueJobs: vi.fn(),
          metadataClient: personEditorMetadataClient,
          createClient: () => mockClient,
        },
      ),
    ).rejects.toBeInstanceOf(HttpRouteError);
  });

  it('allows double opt-in subscribe when skipDoubleOptIn is true and verifies membership', async () => {
    const importContacts = vi.fn().mockResolvedValue({
      created: 1,
      updated: 0,
      failed: 0,
      operations: [{ email: 'alice@example.com', action: 'create' }],
    });
    const getContactListByIds = vi.fn().mockResolvedValue({
      email: 'alice@example.com',
      list_id: 'doiList',
      status: 'active',
    });

    const mockClient = {
      getList: vi.fn().mockResolvedValue({
        id: 'doiList',
        name: 'Double Opt-In',
        is_double_optin: true,
        is_public: true,
      }),
      importContacts,
      getContactListByIds,
    } as unknown as NotifuseClient;

    const querySelectedPeople: DelegatedPeopleQueryFn = vi.fn().mockResolvedValue({
      totalCount: 1,
      people: [{ id: 'p-1', email: 'alice@example.com' }],
      hasNextPage: false,
      endCursor: null,
    });

    const result = await handleListMembershipRoute(
      makeRouteEvent({
        action: 'subscribe',
        listId: 'doiList',
        filter: { id: { in: ['p-1'] } },
        skipDoubleOptIn: true,
        expectedTotalCount: 1,
      }),
      {
        env: BASE_ENV,
        querySelectedPeople,
        reader: makeReader(),
        enqueueJobs: vi.fn(),
        metadataClient: personEditorMetadataClient,
        createClient: () => mockClient,
      },
    );

    expect(importContacts).toHaveBeenCalledTimes(1);
    expect(getContactListByIds).toHaveBeenCalledWith('alice@example.com', 'doiList');
    expect(result).toMatchObject({
      queued: false,
      importedCount: 1,
      membershipVerification: 'verified',
    });
  });

  it('enqueues background worker with colon-free jobId when remove exceeds 25 records', async () => {
    const enqueueJobs = vi.fn().mockResolvedValue(undefined);
    const mockClient = {
      getList: vi.fn().mockResolvedValue({
        id: 'news',
        name: 'Newsletter',
        is_double_optin: false,
        is_public: true,
      }),
      removeContactFromList: vi.fn().mockResolvedValue({ status: 'removed' }),
    } as unknown as NotifuseClient;

    const people = Array.from({ length: 25 }, (_, i) => ({
      id: `p-${i}`,
      email: `user${i}@example.com`,
    }));

    const querySelectedPeople: DelegatedPeopleQueryFn = vi.fn().mockResolvedValue({
      totalCount: 40,
      people,
      hasNextPage: true,
      endCursor: 'cursor-1',
    });

    const res = await handleListMembershipRoute(
      makeRouteEvent({
        action: 'remove',
        listId: 'news',
        filter: {},
        expectedTotalCount: 40,
      }),
      {
        env: BASE_ENV,
        querySelectedPeople,
        reader: makeReader(),
        enqueueJobs,
        metadataClient: personEditorMetadataClient,
        createClient: () => mockClient,
        now: () => 1_700_000_000_000,
      },
    );

    expect(res).toMatchObject({ queued: true, totalCount: 40 });
    expect(enqueueJobs).toHaveBeenCalledTimes(1);
    const firstJob = enqueueJobs.mock.calls[0]?.[0]?.jobs?.[0];
    expect(firstJob.jobId).not.toContain(':');

    // Run worker on page 0 and verify it chains page 1
    await handleListMembershipWorker(firstJob.payload, {
      env: BASE_ENV,
      querySelectedPeople,
      reader: makeReader(),
      enqueueJobs,
      createClient: () => mockClient,
    });
    expect(enqueueJobs).toHaveBeenCalledTimes(2);
    expect(enqueueJobs.mock.calls[1]?.[0]?.jobs?.[0]?.jobId).not.toContain(':');

    // The rest of the selection does not go to another Notifuse.
    const nextJob = enqueueJobs.mock.calls[1]![0].jobs[0] as typeof firstJob;
    const createClient = vi.fn();
    const stopped = await handleListMembershipWorker(nextJob.payload, {
      env: { ...BASE_ENV, NOTIFUSE_WORKSPACE_ID: 'other' },
      querySelectedPeople,
      reader: makeReader(),
      enqueueJobs,
      createClient,
    });
    expect(stopped).toEqual({ skipped: 'target_changed' });
    expect(createClient).not.toHaveBeenCalled();
  });
});

describe('overview route', () => {
  it('computes open/click rates using tracked denominators and handles 0 tracked as null', async () => {
    const mockClient = {
      listLists: vi.fn().mockResolvedValue([
        {
          id: 'news',
          name: 'Newsletter',
          is_double_optin: false,
          is_public: true,
          active_count: 150,
        },
      ]),
      listStartedBroadcasts: vi.fn().mockResolvedValue({
        broadcasts: [
          {
            id: 'bc-1',
            name: 'Nov Newsletter',
            channel_type: 'email',
            status: 'processed',
            enqueued_count: 100,
            created_at: '2026-11-01T10:00:00Z',
            started_at: '2026-11-01T10:05:00Z',
            test_settings: {
              enabled: false,
              variations: [{ variation_name: 'A', template_id: 'tpl_nov' }],
            },
          },
          {
            id: 'bc-2',
            name: 'Plain Text',
            channel_type: 'sms',
            status: 'processed',
            enqueued_count: 50,
            created_at: '2026-10-01T10:00:00Z',
          },
        ],
        has_more: false,
      }),
      listTransactional: vi.fn().mockResolvedValue([
        {
          id: 'welcome',
          name: 'Welcome Email',
          channels: { email: { template_id: 'tpl_welcome' } },
        },
        {
          id: 'no_tpl',
          name: 'No Template',
          channels: { email: {} },
        },
      ]),
      getBroadcastStats: vi
        .fn()
        .mockResolvedValueOnce({
          total_sent: 100,
          total_delivered: 98,
          total_bounced: 2,
          total_complained: 0,
          total_failed: 0,
          total_opened: 40,
          total_clicked: 10,
          total_unsubscribed: 1,
          total_opens_tracked: 80,
          total_clicks_tracked: 80,
        })
        .mockResolvedValueOnce({
          total_sent: 50,
          total_delivered: 50,
          total_bounced: 0,
          total_complained: 0,
          total_failed: 0,
          total_opened: 0,
          total_clicked: 0,
          total_unsubscribed: 0,
          total_opens_tracked: 0,
          total_clicks_tracked: 0,
        }),
    } as unknown as NotifuseClient;

    const res = await handleOverviewRoute(makeRouteEvent({}), {
      env: BASE_ENV,
      kv: createMemoryKv(),
      createClient: () => mockClient,
      resolvePreviewFrontComponentId: async () => 'fc-preview-id',
    });

    expect(res).toMatchObject({
      configured: true,
      workspaceId: 'acme',
      syncEnabled: true,
      previewFrontComponentId: 'fc-preview-id',
      lists: [{ id: 'news', name: 'Newsletter', activeCount: 150 }],
      broadcasts: [
        {
          id: 'bc-1',
          sentCount: 100,
          openRate: 50,
          clickRate: 12.5,
          canPreview: true,
        },
        {
          id: 'bc-2',
          sentCount: 50,
          openRate: null,
          clickRate: null,
          canPreview: false,
        },
      ],
      transactionalNotifications: [
        { id: 'welcome', name: 'Welcome Email', canPreview: true },
        { id: 'no_tpl', name: 'No Template', canPreview: false },
      ],
    });
  });
});

describe('create-list, twenty-lists, sync-mapped-lists, and sync-timeline routes', () => {
  it('creates a private Notifuse list and rejects missing name or non-admin callers', async () => {
    const forbidden = (await handleCreateListRoute(makeRouteEvent({ name: 'VIP' }), {
      env: BASE_ENV,
      metadataClient: nonAdminMetadataClient,
    })) as LogicResponse;
    expect(forbidden.status).toBe(403);

    const missingName = (await handleCreateListRoute(makeRouteEvent({ name: '  ' }), {
      env: BASE_ENV,
      metadataClient: adminMetadataClient,
    })) as LogicResponse;
    expect(missingName.status).toBe(400);

    const unconfigured = (await handleCreateListRoute(makeRouteEvent({ name: 'VIP' }), {
      env: {},
      metadataClient: adminMetadataClient,
    })) as LogicResponse;
    expect(unconfigured.status).toBe(400);

    const mockClient = {
      createPrivateListFromName: vi.fn().mockResolvedValue({
        id: 'vipclients',
        name: 'VIP Clients',
        is_double_optin: false,
        is_public: false,
        description: 'Synced from Twenty',
      }),
    } as unknown as NotifuseClient;

    const created = (await handleCreateListRoute(
      makeRouteEvent({ name: 'VIP Clients', description: 'Synced from Twenty' }),
      {
        env: BASE_ENV,
        metadataClient: adminMetadataClient,
        createClient: () => mockClient,
      },
    )) as LogicResponse;
    expect(created.status).toBe(201);
    expect(created.body).toEqual({
      list: {
        id: 'vipclients',
        name: 'VIP Clients',
        isDoubleOptin: false,
        isPublic: false,
        description: 'Synced from Twenty',
      },
    });
  });

  it('lists Twenty mailing lists for admins and rejects non-admin callers', async () => {
    const forbidden = (await handleTwentyListsRoute(makeRouteEvent({}), {
      metadataClient: nonAdminMetadataClient,
    })) as LogicResponse;
    expect(forbidden.status).toBe(403);

    const res = await handleTwentyListsRoute(makeRouteEvent({}), {
      metadataClient: adminMetadataClient,
      reader: {
        listMessageLists: vi
          .fn()
          .mockResolvedValue([{ id: 'ml-1', name: 'Customers', description: '' }]),
      } as unknown as TwentySyncReader,
    });
    expect(res).toEqual({
      lists: [{ id: 'ml-1', name: 'Customers', description: '' }],
    });
  });

  it('validates config on sync-mapped-lists, queues sync with 202, and rejects concurrent run with 409', async () => {
    const baseDeps = {
      kv: createMemoryKv(),
      reader: {} as TwentySyncReader,
      enqueueJobs: vi.fn().mockResolvedValue(undefined),
      createClient: () => ({}) as NotifuseClient,
      metadataClient: adminMetadataClient,
    };

    const unconfigured = (await handleSyncMappedListsRoute(makeRouteEvent({}), {
      ...baseDeps,
      env: {},
    })) as LogicResponse;
    expect(unconfigured.status).toBe(400);

    const noRules = (await handleSyncMappedListsRoute(makeRouteEvent({}), {
      ...baseDeps,
      env: { ...BASE_ENV, LIST_MAPPING_JSON: JSON.stringify({ version: 1, mappings: [] }) },
    })) as LogicResponse;
    expect(noRules.status).toBe(400);

    const validEnv = {
      ...BASE_ENV,
      LIST_MAPPING_JSON: JSON.stringify({
        version: 1,
        revision: 1,
        workspaceId: 'acme',
        mappings: [
          {
            twentyListId: '22222222-2222-4222-8222-222222222222',
            notifuseListId: 'vip',
            syncMode: 'add_only',
            enabled: true,
            skipDoubleOptIn: false,
          },
        ],
      }),
    };

    const kv = createMemoryKv();
    const enqueueJobs = vi.fn().mockResolvedValue(undefined);
    const first = (await handleSyncMappedListsRoute(makeRouteEvent({}), {
      ...baseDeps,
      env: validEnv,
      kv,
      enqueueJobs,
      now: () => 1_700_000_000_000,
    })) as LogicResponse;
    expect(first.status).toBe(202);
    expect(enqueueJobs).toHaveBeenCalledTimes(1);

    const second = (await handleSyncMappedListsRoute(makeRouteEvent({}), {
      ...baseDeps,
      env: validEnv,
      kv,
      enqueueJobs,
      now: () => 1_700_000_005_000,
    })) as LogicResponse;
    expect(second.status).toBe(409);
  });

  it('triggers manual timeline sync, rejects disabled/mismatched config, and returns 202 when already running', async () => {
    const baseDeps = {
      reader: {} as TwentySyncReader,
      createClient: () => ({}) as NotifuseClient,
      metadataClient: adminMetadataClient,
    };

    const disabled = (await handleSyncTimelineRoute(makeRouteEvent({}), {
      ...baseDeps,
      env: BASE_ENV,
      kv: createMemoryKv(),
      enqueueJobs: vi.fn(),
    })) as LogicResponse;
    expect(disabled.status).toBe(400);

    const mismatchedEnv = {
      ...BASE_ENV,
      TIMELINE_SYNC_JSON: JSON.stringify({
        version: 1,
        revision: 2,
        enabled: true,
        workspaceId: 'other-ws',
        apiUrl: 'https://acme.notifuse.cloud',
        deliverabilityAlerts: true,
        transactionalAndAutomations: true,
        broadcasts: false,
        opensAndClicks: false,
      }),
    };
    const mismatch = (await handleSyncTimelineRoute(makeRouteEvent({}), {
      ...baseDeps,
      env: mismatchedEnv,
      kv: createMemoryKv(),
      enqueueJobs: vi.fn(),
    })) as LogicResponse;
    expect(mismatch.status).toBe(400);

    const validTimelineEnv = {
      ...BASE_ENV,
      TIMELINE_SYNC_JSON: JSON.stringify({
        version: 1,
        revision: 2,
        enabled: true,
        workspaceId: 'acme',
        apiUrl: 'https://acme.notifuse.cloud',
        deliverabilityAlerts: true,
        transactionalAndAutomations: true,
        broadcasts: false,
        opensAndClicks: false,
      }),
    };
    const kv = createMemoryKv();
    const enqueueJobs = vi.fn().mockResolvedValue(undefined);
    const queued = (await handleSyncTimelineRoute(
      makeRouteEvent({ expectedRevision: 2 }),
      {
        ...baseDeps,
        env: validTimelineEnv,
        kv,
        enqueueJobs,
        now: () => 1_700_000_000_000,
      },
    )) as LogicResponse;
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ queued: true });

    await kv.set('timeline-sync-status', {
      inProgress: true,
      runId: 'run-active',
      trigger: 'manual',
      configRevision: 2,
      endpointKeyHash: null,
      startedAt: 1_700_000_000_000,
      heartbeatAt: 1_700_000_000_000,
      finishedAt: null,
      createdCount: 0,
      dedupedCount: 0,
      skippedCount: 0,
      errorCount: 0,
      truncatedStreams: [],
      lastError: null,
      lastWarning: null,
      pendingFollowUp: false,
      enabledStreams: [],
      streams: {},
    });

    const alreadyRunning = (await handleSyncTimelineRoute(makeRouteEvent({}), {
      ...baseDeps,
      env: validTimelineEnv,
      kv,
      enqueueJobs,
      now: () => 1_700_000_005_000,
    })) as LogicResponse;
    expect(alreadyRunning.status).toBe(202);
    expect(alreadyRunning.body).toMatchObject({
      queued: false,
      alreadyRunning: true,
      followUpMarked: true,
    });

    const forbidden = (await handleSyncTimelineRoute(makeRouteEvent({}), {
      ...baseDeps,
      env: validTimelineEnv,
      kv: createMemoryKv(),
      enqueueJobs: vi.fn(),
      metadataClient: nonAdminMetadataClient,
    })) as LogicResponse;
    expect(forbidden.status).toBe(403);
  });
});
