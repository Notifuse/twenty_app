import { type RoutePayload } from 'twenty-sdk/logic-function';
import { describe, expect, it, vi } from 'vitest';

import { handleOverviewRoute } from 'src/logic-functions/overview.route';
import {
  deriveBroadcastStatus,
  deriveMessageStatus,
  messageSentAt,
  NotifuseClient,
} from 'src/notifuse/client';
import {
  type NotifuseBroadcast,
  type NotifuseRawMessageHistory,
} from 'src/notifuse/types';

const CONFIG = {
  apiUrl: 'https://acme.notifuse.cloud',
  consoleUrl: 'https://acme.notifuse.cloud',
  workspaceId: 'acme',
  apiKey: 'nf_secret_test_key',
};

const json = (body: unknown, status = 200) =>
  new globalThis.Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const STATUSES_BY_VERSION = {
  46: [
    'draft',
    'scheduled',
    'processing',
    'paused',
    'processed',
    'cancelled',
    'failed',
    'testing',
    'test_completed',
    'winner_selected',
  ],
  47: ['draft', 'scheduled', 'sending', 'paused', 'completed', 'cancelled', 'failed'],
};

/** Refuses, as Notifuse does, a list of statuses that holds one it does not know. */
const fakeNotifuse = (version: 46 | 47, broadcasts: NotifuseBroadcast[]) =>
  vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    switch (url.pathname) {
      case '/api/broadcasts.list': {
        const asked = (url.searchParams.get('status') ?? '').split(',');
        const unknown = asked.find((s) => !STATUSES_BY_VERSION[version].includes(s));
        if (unknown) return json({ error: `invalid status: ${unknown}` }, 400);
        const found = broadcasts.filter((b) => asked.includes(b.status));
        return json({ broadcasts: found, total_count: found.length });
      }
      case '/api/messages.broadcastStats':
        return json({ error: 'Forbidden' }, 403);
      case '/api/lists.list':
        return json({ lists: [] });
      default:
        return json({ notifications: [], total: 0 });
    }
  });

const readOverview = async (fetchMock: ReturnType<typeof fakeNotifuse>) =>
  (await handleOverviewRoute(
    { userWorkspaceId: 'uw-1', headers: { 'x-twenty-user-id': 'user-1' } } as unknown as RoutePayload,
    {
      env: {
        NOTIFUSE_API_URL: CONFIG.apiUrl,
        NOTIFUSE_WORKSPACE_ID: CONFIG.workspaceId,
        NOTIFUSE_API_KEY: CONFIG.apiKey,
      },
      kv: { get: async () => null, set: async () => {}, delete: async () => true },
      createClient: () =>
        new NotifuseClient(CONFIG, { fetch: fetchMock as unknown as typeof fetch }),
      resolvePreviewFrontComponentId: async () => null,
    },
  )) as { broadcasts: Array<{ id: string; status: string; sentCount: number }> };

const broadcast = (
  id: string,
  overrides: Partial<NotifuseBroadcast>,
): NotifuseBroadcast => ({
  id,
  name: id,
  status: 'draft',
  created_at: '2027-01-02T10:00:00Z',
  ...overrides,
});

describe('broadcasts of Notifuse 46 and 47', () => {
  it('shows the started broadcasts of Notifuse 47', async () => {
    const fetchMock = fakeNotifuse(47, [
      broadcast('draft', {}),
      broadcast('done', { status: 'completed', ab_phase: 'none', audience_total: 120 }),
      broadcast('running', { status: 'sending', ab_phase: 'none', audience_total: 80 }),
      broadcast('held', { status: 'paused', ab_phase: 'none', audience_total: 10 }),
    ]);

    const res = await readOverview(fetchMock);

    expect(res.broadcasts).toMatchObject([
      { id: 'done', status: 'processed', sentCount: 120 },
      { id: 'running', status: 'processing', sentCount: 80 },
      { id: 'held', status: 'paused', sentCount: 10, sentAt: null },
    ]);
  });

  it('shows the started broadcasts of Notifuse 46', async () => {
    const fetchMock = fakeNotifuse(46, [
      broadcast('draft', {}),
      broadcast('done', { status: 'processed', enqueued_count: 50 }),
      broadcast('picked', { status: 'winner_selected', enqueued_count: 7 }),
    ]);

    const res = await readOverview(fetchMock);

    expect(res.broadcasts).toMatchObject([
      { id: 'done', status: 'processed', sentCount: 50 },
      { id: 'picked', status: 'winner_selected', sentCount: 7 },
    ]);
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('broadcasts.list')),
    ).toHaveLength(2);
  });

  it('asks only once when the request is refused for another reason', async () => {
    const fetchMock = vi.fn(async () => json({ error: 'invalid limit parameter' }, 400));
    const client = new NotifuseClient(CONFIG, { fetch: fetchMock });

    await expect(client.listStartedBroadcasts()).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ['sending', 'none', 'processing'],
    ['sending', undefined, 'processing'],
    ['sending', 'testing', 'testing'],
    ['sending', 'waiting_winner', 'test_completed'],
    ['sending', 'sending_winner', 'winner_selected'],
    ['completed', 'sending_winner', 'processed'],
    ['paused', 'waiting_winner', 'paused'],
    ['processed', undefined, 'processed'],
    ['testing', undefined, 'testing'],
    ['failed', 'none', 'failed'],
  ] as const)('reads %s with the A/B phase %s as %s', (status, ab_phase, expected) => {
    expect(deriveBroadcastStatus({ status, ab_phase })).toBe(expected);
  });
});

describe('emails of Notifuse 46 and 47', () => {
  const created_at = '2027-01-02T10:00:00Z';
  const sent_at = '2027-01-02T10:01:00Z';

  it.each<[string, Partial<NotifuseRawMessageHistory>, string, string | null]>([
    ['47, waiting', { status: 'pending' }, 'pending', null],
    ['47, expired', { status: 'expired' }, 'expired', null],
    ['47, skipped', { status: 'skipped' }, 'skipped', null],
    ['47, cancelled', { status: 'cancelled' }, 'cancelled', null],
    ['47, failed', { status: 'failed', failed_at: sent_at }, 'failed', null],
    ['47, sent', { status: 'sent', sent_at }, 'sent', sent_at],
    ['47, opened', { status: 'sent', sent_at, opened_at: sent_at }, 'opened', sent_at],
    ['46, sent', { sent_at }, 'sent', sent_at],
    ['46, failed', { sent_at, failed_at: sent_at }, 'failed', sent_at],
    ['without a date', {}, 'sent', created_at],
    [
      '47, sent to the copies only',
      {
        status: 'sent',
        sent_at,
        opened_at: sent_at,
        contact_email: 'alice@example.com',
        channel_options: { removed_recipients: [{ address: 'Alice@Example.com' }] },
      },
      'skipped',
      null,
    ],
    [
      '47, sent without one of the copies',
      {
        status: 'sent',
        sent_at,
        contact_email: 'alice@example.com',
        channel_options: { removed_recipients: [{ address: 'bob@example.com' }] },
      },
      'sent',
      sent_at,
    ],
  ])('%s', (_name, fields, status, sentAt) => {
    const message = { id: 'msg-1', created_at, ...fields };
    expect(deriveMessageStatus(message)).toBe(status);
    expect(messageSentAt(message)).toBe(sentAt);
  });

  it.each([
    ['pending', true, false],
    ['skipped', false, true],
    ['sent', false, false],
    [undefined, false, false],
  ])('reads the answer of a send with the status %s', async (status, queued, skipped) => {
    const client = new NotifuseClient(CONFIG, {
      fetch: vi.fn(async () => json({ message_id: 'msg-1', success: true, status })),
    });
    const result = await client.sendTransactional({
      notificationId: 'welcome',
      externalId: 'ext-1',
      email: 'alice@example.com',
    });
    expect(result).toEqual({ messageId: 'msg-1', success: true, queued, skipped });
  });
});
