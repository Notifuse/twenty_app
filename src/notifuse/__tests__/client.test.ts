import { describe, expect, it, vi } from 'vitest';

import {
  BULK_IMPORT_CHUNK_SIZE,
  NotifuseApiError,
  NotifuseClient,
  projectMessageSummary,
} from 'src/notifuse/client';

const CONFIG = {
  apiUrl: 'https://acme.notifuse.cloud',
  consoleUrl: 'https://acme.notifuse.cloud',
  workspaceId: 'acme',
  apiKey: 'nf_secret_test_key',
};

const jsonResponse = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new globalThis.Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

describe('NotifuseClient', () => {
  it('enforces redirect: error and sends bearer token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ lists: null }));
    const client = new NotifuseClient(CONFIG, { fetch: fetchMock });

    const lists = await client.listLists(true);
    expect(lists).toEqual([]);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://acme.notifuse.cloud/api/lists.list?workspace_id=acme&with_counts=true');
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer nf_secret_test_key',
    );
  });

  it('short-circuits empty importContacts and chunks by 500 with subchunk isolation on full-chunk failure', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      const payload = JSON.parse(String(init.body)) as {
        contacts: Array<{ email: string }>;
      };
      const hasBad = payload.contacts.some((c) => c.email === 'bad@acme.com');
      if (hasBad) {
        return jsonResponse({
          operations: payload.contacts.map((c) => ({
            email: c.email,
            action: 'error',
            error: 'value too long',
          })),
        });
      }
      return jsonResponse({
        operations: payload.contacts.map((c) => ({
          email: c.email,
          action: 'create',
        })),
      });
    });

    const client = new NotifuseClient(CONFIG, { fetch: fetchMock });

    expect(await client.importContacts([])).toEqual({
      created: 0,
      updated: 0,
      failed: 0,
      operations: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const contacts = Array.from({ length: BULK_IMPORT_CHUNK_SIZE + 2 }, (_, idx) => ({
      email: idx === 10 ? 'bad@acme.com' : `user${idx}@acme.com`,
    }));

    const summary = await client.importContacts(contacts);
    expect(summary.created).toBe(BULK_IMPORT_CHUNK_SIZE + 1);
    expect(summary.failed).toBe(1);
    expect(summary.operations.find((o) => o.email === 'bad@acme.com')?.action).toBe('error');
  });

  it('does not send a chunk again when every refusal concerns its own row', async () => {
    const refuse = (error: string) =>
      vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const { contacts } = JSON.parse(String(init.body)) as {
          contacts: Array<{ email: string }>;
        };
        return jsonResponse({
          operations: contacts.map(({ email }) => ({ email, action: 'error', error })),
        });
      });
    const emails = ['a@acme.com', 'b@acme.com'];

    for (const { error, contacts } of [
      {
        error: 'failed to upsert contact at index 0: a contact can be linked to at most 50 companies',
        contacts: emails.map((email) => ({ email, companies: [{ external_id: 'c1' }] })),
      },
      {
        error:
          'failed to upsert contact at index 0: the identifiers given designate different contacts: x',
        contacts: emails.map((email) => ({ email })),
      },
    ]) {
      const fetchMock = refuse(error);
      const summary = await new NotifuseClient(CONFIG, { fetch: fetchMock }).importContacts(contacts);
      expect(summary.failed).toBe(2);
      expect(fetchMock).toHaveBeenCalledOnce();
    }

    const fetchMock = refuse('value too long');
    await new NotifuseClient(CONFIG, { fetch: fetchMock }).importContacts(
      emails.map((email) => ({ email })),
    );
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
  });

  it('distinguishes contact 404 from workspace 404 on getContactByEmail and deleteContact', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'Contact not found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ error: 'Workspace not found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ error: 'Contact not found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ error: 'Workspace not found' }, 404));

    const client = new NotifuseClient(CONFIG, { fetch: fetchMock });

    expect(await client.getContactByEmail('missing@acme.com')).toBeNull();
    await expect(client.getContactByEmail('x@acme.com')).rejects.toMatchObject({
      status: 404,
      message: 'Workspace not found',
    });

    expect(await client.deleteContact('missing@acme.com')).toEqual({
      deleted: false,
      notFound: true,
    });
    await expect(client.deleteContact('x@acme.com')).rejects.toMatchObject({
      status: 404,
      message: 'Workspace not found',
    });
  });

  it('maps removeContact canonical 404 to skipped and updateStatus 404/409 properly', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'contact list not found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ error: 'Contact list not found' }, 404))
      .mockResolvedValueOnce(
        jsonResponse({ error: 'Cannot transition bounced contact', status: 'bounced' }, 409),
      );

    const client = new NotifuseClient(CONFIG, { fetch: fetchMock });

    expect(await client.removeContactFromList('a@acme.com', 'news')).toEqual({
      status: 'skipped',
    });
    expect(await client.updateContactListStatus('a@acme.com', 'news', 'unsubscribed')).toEqual({
      success: true,
      found: false,
    });
    expect(await client.updateContactListStatus('a@acme.com', 'news', 'unsubscribed')).toEqual({
      success: true,
      found: true,
      conflict: true,
    });
  });

  it('parses structured 402/403 errors and retries 429 honoring Retry-After without leaking API key', async () => {
    const sleepMock = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ error: 'Rate limit exceeded' }, 429, { 'retry-after': '2' }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { error: 'Forbidden', resource: 'message_history', permission: 'read' },
          403,
        ),
      );

    const client = new NotifuseClient(CONFIG, {
      fetch: fetchMock,
      sleep: sleepMock,
    });

    let caught: unknown;
    try {
      await client.listContactMessages('a@acme.com');
    } catch (err) {
      caught = err;
    }

    expect(sleepMock).toHaveBeenCalledWith(2000);
    expect(caught).toBeInstanceOf(NotifuseApiError);
    const apiErr = caught as NotifuseApiError;
    expect(apiErr.status).toBe(403);
    expect(apiErr.resource).toBe('message_history');
    expect(apiErr.permission).toBe('read');
    expect(apiErr.message).not.toContain('nf_secret_test_key');
  });

  it('projects messages stripping message_data and prioritizing statuses', () => {
    const projected = projectMessageSummary({
      id: 'm1',
      template_id: 'tpl_1',
      broadcast_id: 'bc_1',
      channel_options: { subject: 'Welcome!' },
      sent_at: '2026-12-01T10:00:00Z',
      delivered_at: '2026-12-01T10:00:02Z',
      opened_at: '2026-12-01T10:05:00Z',
      unsubscribed_at: '2026-12-01T10:06:00Z',
    });
    expect(projected).toEqual({
      id: 'm1',
      subject: 'Welcome!',
      templateId: 'tpl_1',
      titleSource: 'message_subject',
      origin: 'broadcast',
      status: 'unsubscribed',
      sentAt: '2026-12-01T10:00:00Z',
    });
  });

  it('reads custom_field_labels from workspaces.get and returns empty map on 403', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          workspace: {
            id: 'acme',
            settings: {
              custom_field_labels: {
                custom_string_1: '  Plan Tier  ',
                custom_json_1: 'Twenty CRM',
                custom_number_1: '   ',
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ error: 'Forbidden' }, 403),
      );

    const client = new NotifuseClient(CONFIG, { fetch: fetchMock });
    const labels = await client.getCustomFieldLabels();
    expect(labels).toEqual({
      custom_string_1: 'Plan Tier',
      custom_json_1: 'Twenty CRM',
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/workspaces.get?id=acme');

    const denied = await client.getCustomFieldLabels();
    expect(denied).toEqual({});
  });

  it('tests connection, reads default language, template versions, and compiles previews', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ lists: [{ id: 'l1' }, { id: 'l2' }] }))
      .mockResolvedValueOnce(
        jsonResponse({ workspace: { settings: { default_language: ' fr ' } } }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: 'Forbidden' }, 403))
      .mockResolvedValueOnce(jsonResponse({ template: { id: 'tpl1', version: 2 } }))
      .mockResolvedValueOnce(jsonResponse({ error: 'Not found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ html: '<p>Hi</p>', text: 'Hi' }));

    const client = new NotifuseClient(CONFIG, { fetch: fetchMock });

    expect(await client.testConnection()).toEqual({ listsCount: 2 });
    expect(await client.getWorkspaceDefaultLanguage()).toBe('fr');
    expect(await client.getWorkspaceDefaultLanguage()).toBe('');

    expect(await client.getTemplateVersion('   ')).toBeNull();
    expect(await client.getTemplateVersion('tpl1', 2)).toEqual({
      id: 'tpl1',
      version: 2,
    });
    expect(String(fetchMock.mock.calls[3]?.[0])).toContain('id=tpl1&version=2');
    expect(await client.getTemplateVersion('missing')).toBeNull();

    const compiled = await client.compileTemplatePreview({
      workspace_id: 'acme',
      message_id: 'msg-1',
      subject: 'Hello',
      tracking_settings: {
        enable_tracking: false,
        workspace_id: 'acme',
        message_id: 'msg-1',
      },
    });
    expect(compiled).toEqual({ html: '<p>Hi</p>', text: 'Hi' });
  });

  it('gets lists, retries private list creation on ID collisions, and fetches contact list membership', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ list: { id: 'news', name: 'News', is_double_optin: false } }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ error: 'Already exists', code: 'list_id_exists' }, 400),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          list: {
            id: 'vipclientsabcd',
            name: 'VIP Clients',
            is_public: false,
            is_double_optin: false,
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          contact_list: { email: 'a@acme.com', list_id: 'news', status: 'active' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: 'Not found' }, 404));

    const client = new NotifuseClient(CONFIG, { fetch: fetchMock });

    expect(await client.getList('news')).toMatchObject({ id: 'news' });

    const created = await client.createPrivateListFromName({
      name: 'VIP Clients',
      description: 'Private segment',
      randomSuffix: () => 'abcd',
    });
    expect(created.id).toBe('vipclientsabcd');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    expect(await client.getContactListByIds('A@acme.com', 'news')).toMatchObject({
      status: 'active',
    });
    expect(await client.getContactListByIds('missing@acme.com', 'news')).toBeNull();
  });

  it('handles messages paging, visits, transactional sends, custom events, and broadcasts', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            messages: [{ id: 'msg-1', contact_email: 'a@acme.com' }],
            next_cursor: 'cur-2',
            has_more: true,
          },
          200,
          { date: 'Sat, 05 Dec 2026 12:00:00 GMT' },
        ),
      )
      .mockResolvedValueOnce(new globalThis.Response('not-json', { status: 200 }))
      .mockResolvedValueOnce(
        jsonResponse({ messages: [{ id: 'msg-9', contact_email: 'a@acme.com' }] }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ summary: { total_sessions: 3 }, sessions: [{ id: 's1' }] }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          notifications: [
            { id: 'welcome', name: 'Welcome', channels: { email: true } },
            { id: 'sms_only', name: 'SMS', channels: {} },
          ],
          total: 2,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ message_id: 'tx-1', success: true }))
      .mockResolvedValueOnce(jsonResponse({ event: { id: 'ev-1', event_name: 'deal_won' } }))
      .mockResolvedValueOnce(
        jsonResponse({ broadcasts: [{ id: 'bc-1', name: 'Dec' }], total_count: 1 }),
      )
      .mockResolvedValueOnce(jsonResponse({ stats: { total_sent: 42 } }));

    const client = new NotifuseClient(CONFIG, { fetch: fetchMock });

    const page = await client.listMessagesPage({ isSent: true, limit: 50 });
    expect(page).toEqual({
      messages: [{ id: 'msg-1', contact_email: 'a@acme.com' }],
      nextCursor: 'cur-2',
      hasMore: true,
      serverDate: '2026-12-05T12:00:00.000Z',
    });

    await expect(client.listMessagesPage()).rejects.toMatchObject({ status: 502 });
    expect(await client.getMessageById('  ')).toBeNull();
    expect(await client.getMessageById('msg-9')).toMatchObject({ id: 'msg-9' });

    expect(await client.getContactVisits('a@acme.com', 5)).toMatchObject({
      sessions: [{ id: 's1' }],
    });

    expect(await client.listTransactional()).toEqual([
      { id: 'welcome', name: 'Welcome', channels: { email: true } },
    ]);

    expect(
      await client.sendTransactional({
        notificationId: 'welcome',
        externalId: 'ext-1',
        email: 'A@Acme.com',
        data: { plan: 'pro' },
      }),
    ).toEqual({ messageId: 'tx-1', success: true, queued: false, skipped: false });

    expect(
      await client.upsertCustomEvent({
        email: 'A@Acme.com',
        eventName: 'deal_won',
        externalId: 'ev-ext-1',
        occurredAt: '2026-12-05T12:00:00Z',
        properties: { amount: 500 },
        goalName: 'Closed Won',
        goalType: 'purchase',
        goalValue: 500,
      }),
    ).toEqual({ id: 'ev-1', event_name: 'deal_won' });

    expect(await client.listBroadcasts(10, ['processed'])).toEqual({
      broadcasts: [{ id: 'bc-1', name: 'Dec' }],
      totalCount: 1,
    });
    expect(await client.getBroadcastStats('bc-1')).toEqual({ total_sent: 42 });
  });

  it('fetches single broadcasts and transactional notifications and handles empty/404/error responses', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          broadcast: {
            id: 'bc-1',
            name: 'Launch',
            status: 'processed',
            enqueued_count: 50,
            created_at: '2026-12-01T10:00:00Z',
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: 'Not found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ error: 'Forbidden' }, 403))
      .mockResolvedValueOnce(
        jsonResponse({
          notification: {
            id: 'welcome',
            name: 'Welcome Email',
            channels: { email: { template_id: 'tpl_welcome' } },
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: 'Not found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ error: 'Forbidden' }, 403));

    const client = new NotifuseClient(CONFIG, { fetch: fetchMock });

    expect(await client.getBroadcast('   ')).toBeNull();
    expect(await client.getBroadcast('bc-1')).toMatchObject({
      id: 'bc-1',
      name: 'Launch',
    });
    expect(await client.getBroadcast('bc-missing')).toBeNull();
    await expect(client.getBroadcast('bc-forbidden')).rejects.toMatchObject({
      status: 403,
    });

    expect(await client.getTransactional('   ')).toBeNull();
    expect(await client.getTransactional('welcome')).toMatchObject({
      id: 'welcome',
      channels: { email: { template_id: 'tpl_welcome' } },
    });
    expect(await client.getTransactional('tx-missing')).toBeNull();
    await expect(client.getTransactional('tx-forbidden')).rejects.toMatchObject({
      status: 403,
    });
  });

  it('blocks DNS rebinding to private/metadata/loopback IPs and caches verified public DNS lookups', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => jsonResponse({ lists: [] }));

    const rebindingLookup = vi
      .fn()
      .mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    const blockedClient = new NotifuseClient(CONFIG, {
      fetch: fetchMock,
      lookup: rebindingLookup,
    });

    await expect(blockedClient.testConnection()).rejects.toMatchObject({
      status: 400,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const mappedLoopbackClient = new NotifuseClient(CONFIG, {
      fetch: fetchMock,
      lookup: vi.fn().mockResolvedValue([{ address: '::ffff:127.0.0.1', family: 6 }]),
    });
    await expect(mappedLoopbackClient.testConnection()).rejects.toMatchObject({
      status: 400,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const publicLookup = vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const safeClient = new NotifuseClient(CONFIG, {
      fetch: fetchMock,
      lookup: publicLookup,
    });
    expect(await safeClient.testConnection()).toEqual({ listsCount: 0 });
    expect(await safeClient.testConnection()).toEqual({ listsCount: 0 });
    expect(publicLookup).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
