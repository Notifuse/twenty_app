import { RetryableLogicFunctionError } from 'twenty-sdk/logic-function';
import { describe, expect, it, vi } from 'vitest';

import {
  TIMELINE_ACTIVITY_TYPE_EMAIL_BOUNCED_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_CLICKED_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_COMPLAINED_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_FAILED_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_OPENED_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_SENT_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_UNSUBSCRIBED_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';
import { handleTimelineActivityDetailRoute } from 'src/logic-functions/timeline-activity-detail.route';
import { NotifuseClient } from 'src/notifuse/client';
import {
  type NotifuseMessagesListPage,
  type NotifuseMessagesListQuery,
  type NotifuseRawMessageHistory,
} from 'src/notifuse/types';
import { type SyncRuntimeDeps } from 'src/sync/handlers';
import { type KvStoreLike } from 'src/sync/sync-lock';
import {
  serializeTimelineSyncConfig,
  type TimelineSyncConfig,
} from 'src/sync/timeline-config-schema';
import {
  computeEndpointKeyHash,
  computeTimelineActivityId,
  handleSyncTimelineWorker,
  MAX_PAGES_PER_JOB,
  REDACTED_CONTACT_EMAIL,
  triggerTimelineSync,
  type SyncTimelineWorkerPayload,
} from 'src/sync/timeline-sync-handlers';
import {
  readTimelineSyncStatus,
  startTimelineSyncLease,
  TIMELINE_SYNC_STATUS_KV_KEY,
} from 'src/sync/timeline-sync-lock';
import {
  type TimelineActivityCreateInput,
  type TimelineActivityDetailRecord,
  type TwentySyncReader,
} from 'src/sync/twenty-reader';

const BASE_API_URL = 'https://acme.notifuse.cloud';
const BASE_WS = 'acme';
const NOW_MS = Date.parse('2026-12-05T15:00:00.000Z');
const SERVER_DATE_ISO = '2026-12-05T15:00:02.000Z';

const ALL_ACTIVE_TYPE_IDS = new Map<string, string>([
  [TIMELINE_ACTIVITY_TYPE_EMAIL_SENT_UNIVERSAL_IDENTIFIER, 'type-sent'],
  [TIMELINE_ACTIVITY_TYPE_EMAIL_BOUNCED_UNIVERSAL_IDENTIFIER, 'type-bounced'],
  [TIMELINE_ACTIVITY_TYPE_EMAIL_COMPLAINED_UNIVERSAL_IDENTIFIER, 'type-complained'],
  [TIMELINE_ACTIVITY_TYPE_EMAIL_UNSUBSCRIBED_UNIVERSAL_IDENTIFIER, 'type-unsub'],
  [TIMELINE_ACTIVITY_TYPE_EMAIL_FAILED_UNIVERSAL_IDENTIFIER, 'type-failed'],
  [TIMELINE_ACTIVITY_TYPE_EMAIL_OPENED_UNIVERSAL_IDENTIFIER, 'type-opened'],
  [TIMELINE_ACTIVITY_TYPE_EMAIL_CLICKED_UNIVERSAL_IDENTIFIER, 'type-clicked'],
]);

const makeMemoryKv = (): KvStoreLike => {
  const data = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return (data.get(key) as T | undefined) ?? null;
    },
    async set<T>(key: string, value: T) {
      data.set(key, structuredClone(value));
    },
    async delete(key: string) {
      return data.delete(key);
    },
  };
};

const makeEnv = (
  timelineOverrides: Partial<TimelineSyncConfig> = {},
): Record<string, string | undefined> => ({
  NOTIFUSE_API_URL: BASE_API_URL,
  NOTIFUSE_WORKSPACE_ID: BASE_WS,
  NOTIFUSE_API_KEY: 'secret-key',
  TIMELINE_SYNC_JSON: serializeTimelineSyncConfig({
    version: 1,
    revision: 2,
    enabled: true,
    deliverabilityAlerts: true,
    transactionalAndAutomations: true,
    broadcasts: false,
    opensAndClicks: false,
    workspaceId: BASE_WS,
    apiUrl: BASE_API_URL,
    ...timelineOverrides,
  }),
});

const makeReader = (options: {
  peopleByEmail?: Record<string, string[]>;
  activeTypes?: Map<string, string>;
  existingIds?: Set<string>;
  createdSink?: TimelineActivityCreateInput[];
}): TwentySyncReader => {
  const existing = options.existingIds ?? new Set<string>();
  const createdSink = options.createdSink ?? [];
  return {
    fetchPeopleByIds: vi.fn(async () => []),
    fetchPeoplePage: vi.fn(async () => ({
      records: [],
      endCursor: null,
      hasNextPage: false,
    })),
    fetchPeopleByCompanyIds: vi.fn(async () => ({
      records: [],
      endCursor: null,
      hasNextPage: false,
    })),
    fetchCompaniesPage: vi.fn().mockResolvedValue({ records: [], endCursor: null, hasNextPage: false }),
    fetchCompaniesByIds: vi.fn(async () => new Map()),
    fetchOpportunitiesForPeople: vi.fn(async () => []),
    fetchUpdatedCompanyIds: vi.fn(async () => ({
      records: [],
      endCursor: null,
      hasNextPage: false,
    })),
    fetchUpdatedOpportunityRefs: vi.fn(async () => ({
      records: [],
      endCursor: null,
      hasNextPage: false,
    })),
    hasOtherActivePersonWithEmail: vi.fn(async () => false),
    findActivePeopleIdsByEmails: vi.fn(async (emails: string[]) => {
      const map = new Map<string, string[]>();
      for (const email of emails) {
        const ids = options.peopleByEmail?.[email.toLowerCase()];
        if (ids && ids.length > 0) {
          map.set(email.toLowerCase(), ids);
        }
      }
      return map;
    }),
    resolveActiveTimelineActivityTypeIds: vi.fn(
      async () => options.activeTypes ?? ALL_ACTIVE_TYPE_IDS,
    ),
    findExistingTimelineActivityIds: vi.fn(async (ids: string[]) => {
      const found = new Set<string>();
      for (const id of ids) {
        if (existing.has(id)) found.add(id);
      }
      return found;
    }),
    createTimelineActivitiesBatch: vi.fn(async (records) => {
      const createdIds: string[] = [];
      const alreadyExistingIds: string[] = [];
      for (const rec of records) {
        if (existing.has(rec.id)) {
          alreadyExistingIds.push(rec.id);
        } else {
          existing.add(rec.id);
          createdSink.push(rec);
          createdIds.push(rec.id);
        }
      }
      return { createdIds, alreadyExistingIds, failedIds: [] };
    }),
  };
};

describe('timeline-sync-handlers', () => {
  it('generates stable RFC 4122 UUIDv5 IDs distinct by endpoint, message, kind, and person', () => {
    const hashA = computeEndpointKeyHash('https://acme.notifuse.cloud', 'acme');
    const hashB = computeEndpointKeyHash('https://staging.notifuse.cloud', 'acme');

    const id1 = computeTimelineActivityId({
      endpointKeyHash: hashA,
      messageId: 'msg-1',
      eventKind: 'sent',
      targetPersonId: 'person-1',
    });
    const id1Again = computeTimelineActivityId({
      endpointKeyHash: hashA,
      messageId: 'msg-1',
      eventKind: 'sent',
      targetPersonId: 'person-1',
    });
    const idBounce = computeTimelineActivityId({
      endpointKeyHash: hashA,
      messageId: 'msg-1',
      eventKind: 'bounced',
      targetPersonId: 'person-1',
    });
    const idOtherPerson = computeTimelineActivityId({
      endpointKeyHash: hashA,
      messageId: 'msg-1',
      eventKind: 'sent',
      targetPersonId: 'person-2',
    });
    const idOtherHost = computeTimelineActivityId({
      endpointKeyHash: hashB,
      messageId: 'msg-1',
      eventKind: 'sent',
      targetPersonId: 'person-1',
    });

    expect(id1).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(id1).toBe(id1Again);
    expect(new Set([id1, idBounce, idOtherPerson, idOtherHost]).size).toBe(4);
  });

  it('creates zero-PII timeline activities, skips failed-on-sent, DELETED_EMAIL, origin=other, and deduplicates repeat runs', async () => {
    const kv = makeMemoryKv();
    const created: TimelineActivityCreateInput[] = [];
    const existingIds = new Set<string>();
    const reader = makeReader({
      peopleByEmail: {
        'alice@example.com': ['person-alice-1', 'person-alice-2'],
        'bob@example.com': ['person-bob'],
      },
      existingIds,
      createdSink: created,
    });

    const pagesByStream = (
      query: NotifuseMessagesListQuery,
    ): NotifuseMessagesListPage => {
      if (query.isBounced) {
        return {
          messages: [
            {
              id: 'msg-bounce-1',
              contact_email: 'bob@example.com',
              broadcast_id: 'bc-1',
              bounced_at: '2026-12-05T14:40:00.000Z',
              status_info: '550 5.1.1 User unknown',
              channel_options: { subject: 'Secret Subject' },
            },
            {
              id: 'msg-bounce-other',
              contact_email: 'bob@example.com',
              bounced_at: '2026-12-05T14:41:00.000Z',
              // origin=other (template test) -> excluded
            },
            {
              id: 'msg-erased',
              contact_email: REDACTED_CONTACT_EMAIL,
              broadcast_id: 'bc-1',
              bounced_at: '2026-12-05T14:42:00.000Z',
            },
          ],
          nextCursor: null,
          hasMore: false,
          serverDate: SERVER_DATE_ISO,
        };
      }
      if (query.isFailed) {
        return {
          messages: [
            {
              id: 'msg-failed-1',
              contact_email: 'bob@example.com',
              transactional_notification_id: 'tx-1',
              sent_at: '2026-12-05T14:45:00.000Z',
              failed_at: '2026-12-05T14:45:05.000Z',
            },
          ],
          nextCursor: null,
          hasMore: false,
          serverDate: SERVER_DATE_ISO,
        };
      }
      if (query.origin === 'transactional') {
        return {
          messages: [
            {
              id: 'msg-sent-ok',
              contact_email: 'ALICE@example.com',
              transactional_notification_id: 'tx-1',
              sent_at: '2026-12-05T14:50:00.000Z',
              channel_options: { subject: 'Sensitive Invoice #1234' },
            },
            {
              // Already failed -> skipped on sent stream
              id: 'msg-failed-1',
              contact_email: 'bob@example.com',
              transactional_notification_id: 'tx-1',
              sent_at: '2026-12-05T14:45:00.000Z',
              failed_at: '2026-12-05T14:45:05.000Z',
            },
            {
              // Sent 3 days ago (before activatedAt = NOW - 1h), updated today -> gated out!
              id: 'msg-old-sent',
              contact_email: 'alice@example.com',
              transactional_notification_id: 'tx-1',
              sent_at: '2026-12-02T10:00:00.000Z',
            },
          ],
          nextCursor: null,
          hasMore: false,
          serverDate: SERVER_DATE_ISO,
        };
      }
      return {
        messages: [],
        nextCursor: null,
        hasMore: false,
        serverDate: SERVER_DATE_ISO,
      };
    };

    const enqueued: unknown[] = [];
    const deps: SyncRuntimeDeps = {
      env: makeEnv(),
      reader,
      kv,
      enqueueJobs: vi.fn(async (arg) => {
        enqueued.push(arg);
        return {
          enqueued: true,
          logicFunctionUniversalIdentifier: arg.logicFunctionUniversalIdentifier,
          enqueuedJobsCount: arg.jobs.length,
          jobIds: arg.jobs.map((j: { jobId?: string }) => j.jobId ?? 'job'),
          jobs: [],
        };
      }),
      createNotifuseClient: () =>
        ({
          listMessagesPage: vi.fn(async (q: NotifuseMessagesListQuery) =>
            pagesByStream(q),
          ),
        }) as unknown as NotifuseClient,
      now: () => NOW_MS,
    };

    const triggerRes = await triggerTimelineSync(deps, { trigger: 'cron' });
    expect(triggerRes.queued).toBe(true);
    expect(enqueued).toHaveLength(1);

    // Execute worker + any continuation jobs cleanly (6 enabled streams / 4 pages per job = 2 jobs)
    let jobIdx = 0;
    while (jobIdx < enqueued.length) {
      const batch = enqueued[jobIdx] as {
        jobs: Array<{ payload: SyncTimelineWorkerPayload }>;
      };
      jobIdx += 1;
      for (const job of batch.jobs) {
        await handleSyncTimelineWorker(job.payload, deps);
      }
    }

    // Expected:
    // - msg-bounce-1 -> person-bob (1)
    // - msg-failed-1 -> person-bob (1, failed only, NOT sent)
    // - msg-sent-ok -> person-alice-1 & person-alice-2 (2)
    expect(created).toHaveLength(4);
    for (const row of created) {
      // Zero PII in native properties!
      expect(Object.keys(row.properties).sort()).toEqual([
        'endpointKeyHash',
        'eventKind',
        'messageId',
        'origin',
      ]);
      expect(row.properties).not.toHaveProperty('contactEmail');
      expect(row.properties).not.toHaveProperty('subject');
      expect(row.properties).not.toHaveProperty('statusInfo');
    }

    // Second run with the same messages produces 0 new rows (PK dedup)
    const beforeCount = created.length;
    const triggerRes2 = await triggerTimelineSync(deps, { trigger: 'manual' });
    expect(triggerRes2.queued).toBe(true);
    while (jobIdx < enqueued.length) {
      const batch = enqueued[jobIdx] as {
        jobs: Array<{ payload: SyncTimelineWorkerPayload }>;
      };
      jobIdx += 1;
      for (const job of batch.jobs) {
        await handleSyncTimelineWorker(job.payload, deps);
      }
    }
    expect(created).toHaveLength(beforeCount);
  });

  it('logs an email of Notifuse 47 as sent once, when a provider took it', async () => {
    const MINUTE = 60_000;
    const at = (minutes: number) => new Date(NOW_MS + minutes * MINUTE).toISOString();
    const created: TimelineActivityCreateInput[] = [];
    let nowMs = NOW_MS;
    const message = (
      id: string,
      overrides: Partial<NotifuseRawMessageHistory>,
    ): NotifuseRawMessageHistory => ({
      id,
      contact_email: 'alice@example.com',
      transactional_notification_id: 'tx-1',
      created_at: at(-10),
      updated_at: at(-10),
      ...overrides,
    });
    let stored = [
      message('msg-waiting', { status: 'pending' }),
      message('msg-expired', { status: 'expired' }),
      message('msg-skipped', { status: 'skipped' }),
      message('msg-cancelled', { status: 'cancelled' }),
      message('msg-copies-only', {
        status: 'sent',
        sent_at: at(-1),
        channel_options: { removed_recipients: [{ address: 'Alice@example.com' }] },
      }),
    ];
    // Filters as Notifuse does, so an email the sync would never read again is missed here too.
    const listMessagesPage = vi.fn(async (q: NotifuseMessagesListQuery) => ({
      messages: stored.filter(
        (m) =>
          (q.origin === 'transactional' || (!!q.isOpened && !!m.opened_at)) &&
          (!q.isSent || !!m.sent_at) &&
          (!q.updatedAfter || m.updated_at! >= new Date(q.updatedAfter).toISOString()) &&
          (!q.updatedBefore || m.updated_at! <= new Date(q.updatedBefore).toISOString()) &&
          (!q.createdAfter || m.created_at! >= new Date(q.createdAfter).toISOString()),
      ),
      nextCursor: null,
      hasMore: false,
      serverDate: new Date(nowMs).toISOString(),
    }));
    const deps: SyncRuntimeDeps = {
      env: makeEnv({ deliverabilityAlerts: false, opensAndClicks: true }),
      reader: makeReader({
        peopleByEmail: { 'alice@example.com': ['person-alice'] },
        createdSink: created,
      }),
      kv: makeMemoryKv(),
      enqueueJobs: vi.fn(),
      createNotifuseClient: () => ({ listMessagesPage }) as unknown as NotifuseClient,
      now: () => nowMs,
    };
    const runAt = async (minutes: number) => {
      nowMs = NOW_MS + minutes * MINUTE;
      await handleSyncTimelineWorker(
        {
          runId: `run-${minutes}`,
          trigger: 'cron',
          expectedRevision: 2,
          expectedEndpointKeyHash: computeEndpointKeyHash(BASE_API_URL, BASE_WS),
        },
        deps,
      );
    };

    await runAt(0);
    expect(listMessagesPage).toHaveBeenCalledWith(
      expect.objectContaining({ origin: 'transactional', isSent: true }),
    );
    expect(created).toEqual([]);

    stored = stored.map((m) =>
      m.id === 'msg-waiting'
        ? { ...m, status: 'sent' as const, sent_at: at(15), updated_at: at(15) }
        : m.id === 'msg-copies-only'
          ? { ...m, opened_at: at(15), updated_at: at(15) }
          : m,
    );
    await runAt(20);
    await runAt(23);
    expect(created).toMatchObject([
      {
        happensAt: at(15),
        properties: { messageId: 'msg-waiting', eventKind: 'sent' },
      },
    ]);
  });

  it('persists pendingDrain across MAX_PAGES_PER_JOB continuations without re-scanning head', async () => {
    const kv = makeMemoryKv();
    const created: TimelineActivityCreateInput[] = [];
    const reader = makeReader({
      peopleByEmail: { 'bob@example.com': ['person-bob'] },
      createdSink: created,
    });

    const seenCursors: Array<string | undefined> = [];
    const totalPages = MAX_PAGES_PER_JOB + 2; // 6 pages -> spans 2 worker invocations

    const enqueued: Array<{
      jobs: Array<{ payload: SyncTimelineWorkerPayload }>;
    }> = [];
    const deps: SyncRuntimeDeps = {
      env: makeEnv({
        deliverabilityAlerts: false,
        transactionalAndAutomations: false,
        broadcasts: true,
        opensAndClicks: false,
      }),
      reader,
      kv,
      enqueueJobs: vi.fn(async (arg) => {
        enqueued.push(
          arg as unknown as {
            jobs: Array<{ payload: SyncTimelineWorkerPayload }>;
          },
        );
        return {
          enqueued: true,
          logicFunctionUniversalIdentifier: arg.logicFunctionUniversalIdentifier,
          enqueuedJobsCount: arg.jobs.length,
          jobIds: ['job'],
          jobs: [],
        };
      }),
      createNotifuseClient: () =>
        ({
          listMessagesPage: vi.fn(async (q: NotifuseMessagesListQuery) => {
            seenCursors.push(q.cursor);
            const pageNum = q.cursor ? Number(q.cursor.replace('cur-', '')) : 1;
            const hasMore = pageNum < totalPages;
            const msg: NotifuseRawMessageHistory = {
              id: `bc-msg-${pageNum}`,
              contact_email: 'bob@example.com',
              broadcast_id: 'bc-1',
              sent_at: '2026-12-05T15:00:01.000Z',
            };
            return {
              messages: [msg],
              nextCursor: hasMore ? `cur-${pageNum + 1}` : null,
              hasMore,
              serverDate: SERVER_DATE_ISO,
            };
          }),
        }) as unknown as NotifuseClient,
      now: () => NOW_MS,
    };

    await triggerTimelineSync(deps, { trigger: 'cron' });
    let idx = 0;
    while (idx < enqueued.length) {
      const batch = enqueued[idx];
      idx += 1;
      for (const job of batch.jobs) {
        await handleSyncTimelineWorker(job.payload, deps);
      }
    }

    expect(seenCursors).toEqual([
      undefined,
      'cur-2',
      'cur-3',
      'cur-4',
      'cur-5',
      'cur-6',
    ]);
    expect(created).toHaveLength(totalPages);
    const finalStatus = await readTimelineSyncStatus(kv);
    expect(finalStatus.inProgress).toBe(false);
    expect(finalStatus.streams.broadcast?.pendingDrain).toBeNull();
    expect(finalStatus.streams.broadcast?.cursor).toBe(SERVER_DATE_ISO);
  });

  it('throws RetryableLogicFunctionError when worker sees stale TIMELINE_SYNC_JSON revision', async () => {
    const kv = makeMemoryKv();
    const deps: SyncRuntimeDeps = {
      env: makeEnv({ revision: 2 }),
      reader: makeReader({}),
      kv,
      enqueueJobs: vi.fn(),
      now: () => NOW_MS,
    };

    await expect(
      handleSyncTimelineWorker(
        {
          runId: 'run-stale',
          trigger: 'manual',
          expectedRevision: 3,
          expectedEndpointKeyHash: computeEndpointKeyHash(BASE_API_URL, BASE_WS),
        },
        deps,
      ),
    ).rejects.toBeInstanceOf(RetryableLogicFunctionError);
  });

  it('coalesces send_transactional triggers via pendingFollowUp while a run is active', async () => {
    const kv = makeMemoryKv();
    const endpointKeyHash = computeEndpointKeyHash(BASE_API_URL, BASE_WS);
    await startTimelineSyncLease(kv, {
      runId: 'active-run',
      trigger: 'cron',
      configRevision: 2,
      endpointKeyHash,
      now: NOW_MS,
    });

    const deps: SyncRuntimeDeps = {
      env: makeEnv(),
      reader: makeReader({}),
      kv,
      enqueueJobs: vi.fn(),
      now: () => NOW_MS + 1000,
    };

    const res = await triggerTimelineSync(deps, {
      trigger: 'send_transactional',
      markFollowUpIfBusy: true,
    });
    expect(res).toEqual({
      queued: false,
      reason: 'already_running',
      followUpMarked: true,
    });

    const stored = await readTimelineSyncStatus(kv);
    expect(stored.pendingFollowUp).toBe(true);
  });

  it('holds watermark when Date header is missing or skewed beyond 15 minutes', async () => {
    const kv = makeMemoryKv();
    const reader = makeReader({});
    const deps: SyncRuntimeDeps = {
      env: makeEnv({
        deliverabilityAlerts: false,
        transactionalAndAutomations: false,
        broadcasts: true,
      }),
      reader,
      kv,
      enqueueJobs: vi.fn(),
      createNotifuseClient: () =>
        ({
          listMessagesPage: vi.fn(async () => ({
            messages: [],
            nextCursor: null,
            hasMore: false,
            serverDate: '2026-12-05T16:30:00.000Z', // 90 min skew!
          })),
        }) as unknown as NotifuseClient,
      now: () => NOW_MS,
    };

    await handleSyncTimelineWorker(
      {
        runId: 'run-skew',
        trigger: 'cron',
        expectedRevision: 2,
        expectedEndpointKeyHash: computeEndpointKeyHash(BASE_API_URL, BASE_WS),
      },
      deps,
    );

    const status = await readTimelineSyncStatus(kv);
    expect(status.streams.broadcast?.cursor).toBe(new Date(NOW_MS).toISOString());
    expect(status.lastWarning).toMatch(/Clock skew/i);
  });

  it('rejects malformed HTTP 200 HTML bodies in NotifuseClient.listMessagesPage', async () => {
    const client = new NotifuseClient(
      {
        apiUrl: BASE_API_URL,
        consoleUrl: BASE_API_URL,
        workspaceId: BASE_WS,
        apiKey: 'secret',
      },
      {
        fetch: vi.fn(
          async () =>
            new Response('<html>502 Bad Gateway</html>', {
              status: 200,
              headers: { 'content-type': 'text/html' },
            }),
        ) as unknown as typeof globalThis.fetch,
      },
    );

    await expect(client.listMessagesPage({ limit: 10 })).rejects.toThrow(
      /invalid messages\.list payload/i,
    );
  });

  it('resets a stream cursor when re-enabled after a pause instead of backfilling weeks of history', async () => {
    const kv = makeMemoryKv();
    const endpointKeyHash = computeEndpointKeyHash(BASE_API_URL, BASE_WS);
    // Simulate broadcast previously enabled 3 weeks ago, then disabled on previous run
    await kv.set(TIMELINE_SYNC_STATUS_KV_KEY, {
      inProgress: false,
      runId: 'old-run',
      trigger: 'cron',
      configRevision: 1,
      endpointKeyHash,
      startedAt: NOW_MS - 10_000,
      heartbeatAt: NOW_MS - 5_000,
      finishedAt: NOW_MS - 5_000,
      createdCount: 0,
      dedupedCount: 0,
      skippedCount: 0,
      errorCount: 0,
      truncatedStreams: [],
      lastError: null,
      lastWarning: null,
      pendingFollowUp: false,
      enabledStreams: [],
      streams: {
        broadcast: {
          cursor: '2026-11-10T00:00:00.000Z',
          activatedAt: '2026-11-10T00:00:00.000Z',
          pendingDrain: null,
          truncatedAt: null,
        },
      },
    });

    const seenUpdatedAfter: string[] = [];
    const deps: SyncRuntimeDeps = {
      env: makeEnv({
        deliverabilityAlerts: false,
        transactionalAndAutomations: false,
        broadcasts: true,
      }),
      reader: makeReader({}),
      kv,
      enqueueJobs: vi.fn(),
      createNotifuseClient: () =>
        ({
          listMessagesPage: vi.fn(async (q: NotifuseMessagesListQuery) => {
            if (q.updatedAfter) seenUpdatedAfter.push(q.updatedAfter);
            return {
              messages: [],
              nextCursor: null,
              hasMore: false,
              serverDate: SERVER_DATE_ISO,
            };
          }),
        }) as unknown as NotifuseClient,
      now: () => NOW_MS,
    };

    await handleSyncTimelineWorker(
      {
        runId: 'run-reenable',
        trigger: 'cron',
        expectedRevision: 2,
        expectedEndpointKeyHash: endpointKeyHash,
      },
      deps,
    );

    // Must start from NOW - 5m overlap (not Nov 10!)
    expect(seenUpdatedAfter).toEqual(['2026-12-05T14:55:00.000Z']);
  });

  it('honors recent config.savedAt for zero-lookback streams so events before first cron tick are captured', async () => {
    const kv = makeMemoryKv();
    const created: TimelineActivityCreateInput[] = [];
    const savedAt = '2026-12-05T14:57:00.000Z'; // 3 min before NOW_MS
    const deps: SyncRuntimeDeps = {
      env: makeEnv({
        deliverabilityAlerts: false,
        transactionalAndAutomations: false,
        broadcasts: false,
        opensAndClicks: true,
        savedAt,
      }),
      reader: makeReader({
        peopleByEmail: { 'alice@example.com': ['person-alice'] },
        createdSink: created,
      }),
      kv,
      enqueueJobs: vi.fn(),
      createNotifuseClient: () =>
        ({
          listMessagesPage: vi.fn(async (q: NotifuseMessagesListQuery) => {
            if (q.isOpened) {
              return {
                messages: [
                  {
                    // Opened 1 min BEFORE Save -> must be skipped
                    id: 'msg-before-save',
                    contact_email: 'alice@example.com',
                    transactional_notification_id: 'tx-1',
                    opened_at: '2026-12-05T14:56:00.000Z',
                  },
                  {
                    // Opened 1 min AFTER Save, 2 min BEFORE first cron -> must be captured!
                    id: 'msg-after-save',
                    contact_email: 'alice@example.com',
                    transactional_notification_id: 'tx-1',
                    opened_at: '2026-12-05T14:58:00.000Z',
                  },
                ],
                nextCursor: null,
                hasMore: false,
                serverDate: SERVER_DATE_ISO,
              };
            }
            return {
              messages: [],
              nextCursor: null,
              hasMore: false,
              serverDate: SERVER_DATE_ISO,
            };
          }),
        }) as unknown as NotifuseClient,
      now: () => NOW_MS,
    };

    await handleSyncTimelineWorker(
      {
        runId: 'run-savedat',
        trigger: 'cron',
        expectedRevision: 2,
        expectedEndpointKeyHash: computeEndpointKeyHash(BASE_API_URL, BASE_WS),
      },
      deps,
    );

    expect(created).toHaveLength(1);
    expect(created[0].properties.messageId).toBe('msg-after-save');
  });
});

describe('timeline-activity-detail.route', () => {
  const ACTIVITY_ID = '11111111-1111-4111-8111-111111111111';
  const PERSON_ID = '22222222-2222-4222-8222-222222222222';
  const ENDPOINT_HASH = computeEndpointKeyHash(BASE_API_URL, BASE_WS);

  const makeActivity = (
    overrides: Partial<TimelineActivityDetailRecord> = {},
  ): TimelineActivityDetailRecord => ({
    id: ACTIVITY_ID,
    happensAt: '2026-12-05T14:40:00.000Z',
    targetPersonId: PERSON_ID,
    timelineActivityTypeId: 'type-bounced',
    timelineActivityTypeSnapshot: {
      universalIdentifier:
        TIMELINE_ACTIVITY_TYPE_EMAIL_BOUNCED_UNIVERSAL_IDENTIFIER,
      name: 'notifuseEmailBounced',
      label: 'recorded a Notifuse email bounce for',
      icon: 'IconMailOff',
    },
    properties: {
      endpointKeyHash: ENDPOINT_HASH,
      messageId: 'msg-bounce-1',
      eventKind: 'bounced',
      origin: 'transactional',
    },
    ...overrides,
  });

  const makeCoreClient = (allowed: boolean) => ({
    query: vi.fn(async () => ({
      person: allowed
        ? {
            id: PERSON_ID,
            name: { firstName: 'Sophie', lastName: 'Martin' },
            jobTitle: 'CEO',
            emails: { primaryEmail: 'sophie@example.com' },
          }
        : null,
    })),
  });

  it('shows why an email of Notifuse 47 failed before its content was written', async () => {
    const res = (await handleTimelineActivityDetailRoute(
      { userWorkspaceId: 'uw-1', queryStringParameters: { id: ACTIVITY_ID } } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () =>
          makeActivity({
            timelineActivityTypeSnapshot: {
              universalIdentifier: TIMELINE_ACTIVITY_TYPE_EMAIL_FAILED_UNIVERSAL_IDENTIFIER,
            },
            properties: {
              endpointKeyHash: ENDPOINT_HASH,
              messageId: 'msg-1',
              eventKind: 'failed',
              origin: 'transactional',
            },
          }),
        coreClient: makeCoreClient(true),
        createClient: () =>
          ({
            getMessageById: vi.fn(async () => ({
              id: 'msg-1',
              contact_email: 'sophie@example.com',
              status: 'failed',
              status_info: 'template error',
              message_data: {},
              created_at: '2026-12-05T14:39:00.000Z',
              failed_at: '2026-12-05T14:40:00.000Z',
            })),
          }) as unknown as NotifuseClient,
      } as never,
    )) as unknown as Record<string, unknown>;

    expect(res).toMatchObject({
      detailsState: 'live',
      currentStatus: 'failed',
      statusInfo: 'template error',
      sentAt: null,
    });
  });

  it('rejects IDOR against non-Notifuse timeline activities and enforces delegated Person RBAC', async () => {
    const idorRes = await handleTimelineActivityDetailRoute(
      {
        userWorkspaceId: 'uw-1',
        queryStringParameters: { id: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () =>
          makeActivity({
            timelineActivityTypeSnapshot: {
              universalIdentifier: '99999999-9999-4999-8999-999999999999',
            },
          }),
        coreClient: makeCoreClient(true),
      },
    );
    expect(idorRes).toHaveProperty('status', 404);

    const deniedRes = await handleTimelineActivityDetailRoute(
      {
        userWorkspaceId: 'uw-1',
        queryStringParameters: { id: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient(false),
      },
    );
    expect(deniedRes).toHaveProperty('status', 404);
  });

  it('returns live details when authorized and degrades cleanly on GDPR erasure or workspace mismatch', async () => {
    const liveRes = await handleTimelineActivityDetailRoute(
      {
        userWorkspaceId: 'uw-1',
        queryStringParameters: { id: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient(true),
        resolvePreviewFrontComponentId: async () => 'fc-preview-1',
        createClient: () =>
          ({
            getMessageById: async () => ({
              id: 'msg-bounce-1',
              contact_email: 'sophie@example.com',
              template_id: 'welcome-v1',
              bounced_at: '2026-12-05T14:40:00.000Z',
              status_info: '550 Mailbox unavailable',
              channel_options: { subject: 'Welcome aboard' },
            }),
          }) as unknown as NotifuseClient,
      },
    );
    expect(liveRes).toMatchObject({
      personId: PERSON_ID,
      detailsState: 'live',
      subject: 'Welcome aboard',
      statusInfo: '550 Mailbox unavailable',
      currentStatus: 'bounced',
      previewFrontComponentId: 'fc-preview-1',
    });

    const tamperedRes = await handleTimelineActivityDetailRoute(
      {
        userWorkspaceId: 'uw-1',
        queryStringParameters: { id: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient(true),
        resolvePreviewFrontComponentId: async () => 'fc-preview-1',
        createClient: () =>
          ({
            getMessageById: async () => ({
              id: 'msg-other-person',
              contact_email: 'ceo@example.com',
              template_id: 'secret-v1',
              channel_options: { subject: 'Secret Reset' },
            }),
          }) as unknown as NotifuseClient,
      },
    );
    expect(tamperedRes).toHaveProperty('status', 404);

    const erasedRes = await handleTimelineActivityDetailRoute(
      {
        userWorkspaceId: 'uw-1',
        queryStringParameters: { id: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient(true),
        createClient: () =>
          ({
            getMessageById: async () => ({
              id: 'msg-bounce-1',
              contact_email: REDACTED_CONTACT_EMAIL,
              status_info: 'old info',
              channel_options: { subject: 'Old PII Subject' },
            }),
          }) as unknown as NotifuseClient,
      },
    );
    expect(erasedRes).toMatchObject({
      detailsState: 'erased',
      subject: null,
      statusInfo: null,
      consoleUrl: null,
    });

    const otherWsRes = await handleTimelineActivityDetailRoute(
      {
        userWorkspaceId: 'uw-1',
        queryStringParameters: { id: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () =>
          makeActivity({
            properties: {
              endpointKeyHash: '0000000000000000',
              messageId: 'msg-bounce-1',
              eventKind: 'bounced',
              origin: 'transactional',
            },
          }),
        coreClient: makeCoreClient(true),
      },
    );
    expect(otherWsRes).toMatchObject({
      detailsState: 'different_workspace',
      consoleUrl: null,
    });
  });
});
