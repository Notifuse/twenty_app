import { describe, expect, it, vi } from 'vitest';
import { type LogicFunctionExecutionContext } from 'twenty-sdk/logic-function';

import workflowSendTransactionalConfig, {
  handleWorkflowSendTransactional,
} from 'src/logic-functions/workflow-send-transactional.action';
import workflowSubscribeListConfig, {
  handleWorkflowSubscribeList,
} from 'src/logic-functions/workflow-subscribe-list.action';
import workflowTrackCustomEventConfig, {
  handleWorkflowTrackCustomEvent,
} from 'src/logic-functions/workflow-track-custom-event.action';
import { NotifuseApiError, type NotifuseClient } from 'src/notifuse/client';
import {
  buildNamespacedTransactionalExternalId,
  parseOptionalFiniteNumber,
  parseOptionalJsonObject,
  requireIdempotencyKey,
  requireStrictRfc3339,
} from 'src/workflow-actions/validation';

const ENABLED_ENV: Record<string, string | undefined> = {
  NOTIFUSE_API_URL: 'https://notifuse.example.com',
  NOTIFUSE_WORKSPACE_ID: 'acme',
  NOTIFUSE_API_KEY: 'nf_test_secret_key',
  WORKFLOW_ACTIONS_ENABLED: 'true',
};

const DISABLED_ENV: Record<string, string | undefined> = {
  ...ENABLED_ENV,
  WORKFLOW_ACTIONS_ENABLED: 'false',
};

const UNATTENDED_CONTEXT: LogicFunctionExecutionContext = {
  workspaceId: 'ws-twenty-1',
  userWorkspaceId: null,
  workspaceMemberId: null,
  retryCount: 0,
  maxRetries: 3,
};

describe('workflow-actions validation helpers', () => {
  it('rejects unresolved template bindings and collapsed idempotency keys', () => {
    expect(() => requireIdempotencyKey('', 'externalId')).toThrow(/required/i);
    expect(() =>
      requireIdempotencyKey('{{trigger.record.id}}-welcome', 'externalId'),
    ).toThrow(/unresolved/i);
    expect(() =>
      requireIdempotencyKey('undefined-welcome', 'externalId'),
    ).toThrow(/unresolved/i);
    expect(() => requireIdempotencyKey('null', 'externalId')).toThrow(
      /unresolved/i,
    );
    expect(() =>
      requireIdempotencyKey('[object Object]-event', 'externalId'),
    ).toThrow(/unresolved/i);
    expect(() => requireIdempotencyKey('-welcome', 'externalId')).toThrow(
      /separator/i,
    );
    expect(() => requireIdempotencyKey('welcome-', 'externalId')).toThrow(
      /separator/i,
    );
    expect(() => requireIdempotencyKey('abc', 'externalId')).toThrow(
      /at least 4/i,
    );
    expect(() =>
      requireIdempotencyKey('a'.repeat(256), 'externalId'),
    ).toThrow(/255 bytes/i);

    expect(requireIdempotencyKey('opp-1234-won', 'externalId')).toBe(
      'opp-1234-won',
    );
  });

  it('namespaces transactional externalId deterministically per notification + recipient + author key', () => {
    const a = buildNamespacedTransactionalExternalId({
      notificationId: 'welcome',
      recipientEmail: 'alice@example.com',
      authorExternalId: 'rec-1001',
    });
    const aReplay = buildNamespacedTransactionalExternalId({
      notificationId: 'welcome',
      recipientEmail: 'alice@example.com',
      authorExternalId: 'rec-1001',
    });
    const bDifferentNotif = buildNamespacedTransactionalExternalId({
      notificationId: 'invoice',
      recipientEmail: 'alice@example.com',
      authorExternalId: 'rec-1001',
    });
    const cDifferentRecipient = buildNamespacedTransactionalExternalId({
      notificationId: 'welcome',
      recipientEmail: 'bob@example.com',
      authorExternalId: 'rec-1001',
    });

    expect(a).toBe(aReplay);
    expect(a).toMatch(/^wf-tx-[0-9a-f]{48}$/);
    expect(a.length).toBeLessThanOrEqual(255);
    expect(a).not.toBe(bDifferentNotif);
    expect(a).not.toBe(cDifferentRecipient);
  });

  it('validates strict RFC3339 timestamps including impossible calendar dates', () => {
    expect(requireStrictRfc3339('2026-02-28T14:30:05.123456Z', 'occurredAt')).toBe(
      '2026-02-28T14:30:05.123456Z',
    );
    expect(requireStrictRfc3339('2024-02-29T12:00:00+02:00', 'occurredAt')).toBe(
      '2024-02-29T12:00:00+02:00',
    );
    expect(() =>
      requireStrictRfc3339('2026-02-31T00:00:00Z', 'occurredAt'),
    ).toThrow(/invalid calendar date/i);
    expect(() =>
      requireStrictRfc3339('2026-02-29T00:00:00Z', 'occurredAt'),
    ).toThrow(/invalid calendar date/i);
    expect(() =>
      requireStrictRfc3339('2026-05-01 10:00:00', 'occurredAt'),
    ).toThrow(/RFC3339/i);
    expect(() =>
      requireStrictRfc3339('2026-05-01T10:00:00', 'occurredAt'),
    ).toThrow(/RFC3339/i);
  });

  it('distinguishes blank JSON from explicit empty object and enforces 32 KB limit', () => {
    expect(parseOptionalJsonObject(undefined, 'propertiesJson')).toEqual({
      present: false,
    });
    expect(parseOptionalJsonObject('   ', 'propertiesJson')).toEqual({
      present: false,
    });
    expect(parseOptionalJsonObject('{}', 'propertiesJson')).toEqual({
      present: true,
      value: {},
    });
    expect(parseOptionalJsonObject('{"plan":"pro"}', 'propertiesJson')).toEqual({
      present: true,
      value: { plan: 'pro' },
    });
    expect(() => parseOptionalJsonObject('[1,2]', 'propertiesJson')).toThrow(
      /JSON object/i,
    );
    expect(() => parseOptionalJsonObject('{bad', 'propertiesJson')).toThrow(
      /valid JSON/i,
    );
    const huge = JSON.stringify({ pad: 'x'.repeat(33_000) });
    expect(() => parseOptionalJsonObject(huge, 'propertiesJson')).toThrow(
      /32768-byte/i,
    );
  });

  it('parses finite goalValue including numeric strings and negative refunds', () => {
    expect(parseOptionalFiniteNumber(undefined, 'goalValue')).toBeUndefined();
    expect(parseOptionalFiniteNumber('', 'goalValue')).toBeUndefined();
    expect(parseOptionalFiniteNumber(199.5, 'goalValue')).toBe(199.5);
    expect(parseOptionalFiniteNumber('49.95', 'goalValue')).toBe(49.95);
    expect(parseOptionalFiniteNumber('-25.5', 'goalValue')).toBe(-25.5);
    expect(() => parseOptionalFiniteNumber('abc', 'goalValue')).toThrow(
      /finite number/i,
    );
    expect(() => parseOptionalFiniteNumber(1e13, 'goalValue')).toThrow(
      /valid bounds/i,
    );
  });
});

describe('workflow action gate (WORKFLOW_ACTIONS_ENABLED)', () => {
  it('fails closed on all 3 actions when WORKFLOW_ACTIONS_ENABLED is false or unset', async () => {
    await expect(
      handleWorkflowSendTransactional(
        {
          email: 'alice@example.com',
          notificationId: 'welcome',
          externalId: 'person-1-welcome',
        },
        UNATTENDED_CONTEXT,
        { env: DISABLED_ENV },
      ),
    ).rejects.toThrow(/disabled/i);

    await expect(
      handleWorkflowTrackCustomEvent(
        {
          email: 'alice@example.com',
          eventName: 'deal_won',
          externalId: 'opp-1-won',
          occurredAt: '2026-12-05T10:00:00Z',
        },
        UNATTENDED_CONTEXT,
        { env: { ...ENABLED_ENV, WORKFLOW_ACTIONS_ENABLED: undefined } },
      ),
    ).rejects.toThrow(/disabled/i);

    await expect(
      handleWorkflowSubscribeList(
        {
          email: 'alice@example.com',
          listId: 'newsletter',
        },
        UNATTENDED_CONTEXT,
        { env: DISABLED_ENV },
      ),
    ).rejects.toThrow(/disabled/i);
  });
});

describe('Action 1: workflow-send-transactional', () => {
  it('sends transactional email with namespaced externalId and isolates timeline refresh errors/timeouts', async () => {
    const sendTransactional = vi.fn().mockResolvedValue({
      success: true,
      messageId: 'msg-001',
    });
    const fakeClient = { sendTransactional } as unknown as NotifuseClient;

    const slowTimelineRefresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 250);
        }),
    );

    const started = Date.now();
    const out = await handleWorkflowSendTransactional(
      {
        email: '  Alice@Example.COM ',
        notificationId: 'welcome_notif',
        externalId: 'person-42-welcome',
        dataJson: '{"first_name":"Alice"}',
      },
      UNATTENDED_CONTEXT,
      {
        env: {
          ...ENABLED_ENV,
          TIMELINE_SYNC_JSON: JSON.stringify({
            version: 1,
            revision: 1,
            enabled: true,
            workspaceId: 'acme',
            apiUrl: 'https://notifuse.example.com',
            deliverabilityAlerts: true,
            transactionalAndAutomations: true,
            broadcasts: false,
            opensAndClicks: false,
          }),
        },
        createClient: () => fakeClient,
        triggerTimelineRefresh: slowTimelineRefresh,
        timelineRefreshTimeoutMs: 25,
      },
    );
    const elapsed = Date.now() - started;

    expect(out.status).toBe('accepted');
    expect(out.messageId).toBe('msg-001');
    expect(out.recipientEmail).toBe('alice@example.com');
    expect(out.externalId).toBe(
      buildNamespacedTransactionalExternalId({
        notificationId: 'welcome_notif',
        recipientEmail: 'alice@example.com',
        authorExternalId: 'person-42-welcome',
      }),
    );
    expect(sendTransactional).toHaveBeenCalledWith({
      notificationId: 'welcome_notif',
      externalId: out.externalId,
      email: 'alice@example.com',
      data: { first_name: 'Alice' },
    });
    expect(slowTimelineRefresh).toHaveBeenCalledTimes(1);
    expect(elapsed).toBeLessThan(200);
  });

  it('swallows timeline refresh rejection so already-sent email succeeds', async () => {
    const sendTransactional = vi.fn().mockResolvedValue({
      success: true,
      messageId: 'msg-002',
    });
    const fakeClient = { sendTransactional } as unknown as NotifuseClient;

    const out = await handleWorkflowSendTransactional(
      {
        email: 'bob@example.com',
        notificationId: 'welcome_notif',
        externalId: 'person-43-welcome',
      },
      UNATTENDED_CONTEXT,
      {
        env: ENABLED_ENV,
        createClient: () => fakeClient,
        triggerTimelineRefresh: async () => {
          throw new Error('timeline db busy');
        },
      },
    );

    expect(out.status).toBe('accepted');
    expect(out.messageId).toBe('msg-002');
  });
});

describe('Action 2: workflow-track-custom-event', () => {
  it('omits properties when propertiesJson is blank, passes {} when explicit, and returns stored event', async () => {
    const upsertCustomEvent = vi
      .fn()
      .mockResolvedValueOnce({
        event_name: 'deal_won',
        email: 'alice@example.com',
        external_id: 'opp-99-won',
        occurred_at: '2026-12-01T08:00:00Z',
      })
      .mockResolvedValueOnce({
        event_name: 'deal_won',
        email: 'alice@example.com',
        external_id: 'opp-99-won',
        occurred_at: '2026-12-05T12:00:00Z',
      });
    const fakeClient = { upsertCustomEvent } as unknown as NotifuseClient;

    const first = await handleWorkflowTrackCustomEvent(
      {
        email: 'alice@example.com',
        eventName: 'deal_won',
        externalId: 'opp-99-won',
        occurredAt: '2026-12-05T10:00:00Z',
        propertiesJson: '   ',
        goalName: 'Annual Contract',
        goalType: 'purchase',
        goalValue: '1250.5',
      },
      UNATTENDED_CONTEXT,
      { env: ENABLED_ENV, createClient: () => fakeClient },
    );

    // Blank propertiesJson omits the properties field completely.
    const firstArg = upsertCustomEvent.mock.calls[0]?.[0];
    expect('properties' in firstArg).toBe(false);
    expect(firstArg.goalType).toBe('purchase');
    expect(firstArg.goalValue).toBe(1250.5);
    // Returns actual stored occurred_at from Notifuse response.
    expect(first.occurredAt).toBe('2026-12-01T08:00:00Z');

    const second = await handleWorkflowTrackCustomEvent(
      {
        email: 'alice@example.com',
        eventName: 'deal_won',
        externalId: 'opp-99-won',
        occurredAt: '2026-12-05T12:00:00Z',
        propertiesJson: '{}',
        goalType: 'purchase',
        goalValue: -50,
      },
      UNATTENDED_CONTEXT,
      { env: ENABLED_ENV, createClient: () => fakeClient },
    );

    const secondArg = upsertCustomEvent.mock.calls[1]?.[0];
    expect(secondArg.properties).toEqual({});
    expect(secondArg.goalValue).toBe(-50);
    expect(second.occurredAt).toBe('2026-12-05T12:00:00Z');
  });

  it('requires goalValue for purchase/subscription and enforces goalName <= 100 bytes', async () => {
    const fakeClient = {
      upsertCustomEvent: vi.fn(),
    } as unknown as NotifuseClient;

    await expect(
      handleWorkflowTrackCustomEvent(
        {
          email: 'alice@example.com',
          eventName: 'deal_won',
          externalId: 'opp-100-won',
          occurredAt: '2026-12-05T10:00:00Z',
          goalType: 'subscription',
        },
        UNATTENDED_CONTEXT,
        { env: ENABLED_ENV, createClient: () => fakeClient },
      ),
    ).rejects.toThrow(/goalValue is required/i);

    await expect(
      handleWorkflowTrackCustomEvent(
        {
          email: 'alice@example.com',
          eventName: 'deal_won',
          externalId: 'opp-101-won',
          occurredAt: '2026-12-05T10:00:00Z',
          goalName: 'g'.repeat(101),
        },
        UNATTENDED_CONTEXT,
        { env: ENABLED_ENV, createClient: () => fakeClient },
      ),
    ).rejects.toThrow(/100 bytes/i);

    expect(fakeClient.upsertCustomEvent).not.toHaveBeenCalled();
  });
});

describe('Action 3: workflow-subscribe-list', () => {
  it('fails closed on malformed LIST_MAPPING_JSON and blocks add_and_remove lists', async () => {
    const getList = vi.fn();
    const fakeClient = { getList } as unknown as NotifuseClient;

    await expect(
      handleWorkflowSubscribeList(
        { email: 'alice@example.com', listId: 'vip' },
        UNATTENDED_CONTEXT,
        {
          env: { ...ENABLED_ENV, LIST_MAPPING_JSON: '{not valid json' },
          createClient: () => fakeClient,
        },
      ),
    ).rejects.toThrow(/LIST_MAPPING_JSON is invalid/i);

    const addAndRemoveEnv = {
      ...ENABLED_ENV,
      LIST_MAPPING_JSON: JSON.stringify({
        version: 1,
        revision: 1,
        workspaceId: 'acme',
        mappings: [
          {
            twentyListId: '11111111-1111-4111-8111-111111111111',
            notifuseListId: 'vip',
            enabled: true,
            syncMode: 'add_and_remove',
            skipDoubleOptIn: false,
          },
        ],
      }),
    };

    await expect(
      handleWorkflowSubscribeList(
        { email: 'alice@example.com', listId: 'vip' },
        UNATTENDED_CONTEXT,
        { env: addAndRemoveEnv, createClient: () => fakeClient },
      ),
    ).rejects.toThrow(/add_and_remove/);

    expect(getList).not.toHaveBeenCalled();
  });

  it('allows add_only mapped list and verifies post-import membership', async () => {
    const getList = vi.fn().mockResolvedValue({
      id: 'sharedlist',
      name: 'Shared',
      is_double_optin: false,
      is_public: false,
    });
    const getContactListByIds = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: 'active' });
    const importContacts = vi.fn().mockResolvedValue({
      total: 1,
      created: 1,
      updated: 0,
      failed: 0,
      operations: [{ email: 'alice@example.com', action: 'created' }],
    });
    const fakeClient = {
      getList,
      getContactListByIds,
      importContacts,
    } as unknown as NotifuseClient;

    const addOnlyEnv = {
      ...ENABLED_ENV,
      LIST_MAPPING_JSON: JSON.stringify({
        version: 1,
        revision: 1,
        workspaceId: 'acme',
        mappings: [
          {
            twentyListId: '22222222-2222-4222-8222-222222222222',
            notifuseListId: 'sharedlist',
            enabled: true,
            syncMode: 'add_only',
            skipDoubleOptIn: false,
          },
        ],
      }),
    };

    const out = await handleWorkflowSubscribeList(
      { email: 'alice@example.com', listId: 'sharedlist' },
      UNATTENDED_CONTEXT,
      { env: addOnlyEnv, createClient: () => fakeClient },
    );

    expect(out).toEqual({
      status: 'subscribed',
      skipped: false,
      recipientEmail: 'alice@example.com',
      listId: 'sharedlist',
    });
    expect(importContacts).toHaveBeenCalledWith(
      [{ email: 'alice@example.com' }],
      ['sharedlist'],
    );
    expect(getContactListByIds).toHaveBeenCalledTimes(2);
  });

  it('returns skipped for double opt-in, pre-existing opt-out, pending, and post-import SQL-preserved opt-out', async () => {
    // 1. Double opt-in list
    const doiClient = {
      getList: vi.fn().mockResolvedValue({
        id: 'doi_list',
        name: 'DOI',
        is_double_optin: true,
        is_public: true,
      }),
      getContactListByIds: vi.fn(),
      importContacts: vi.fn(),
    } as unknown as NotifuseClient;

    expect(
      await handleWorkflowSubscribeList(
        { email: 'alice@example.com', listId: 'doi_list' },
        UNATTENDED_CONTEXT,
        { env: ENABLED_ENV, createClient: () => doiClient },
      ),
    ).toEqual({
      status: 'skipped',
      skipped: true,
      reason: 'double_opt_in_required',
      recipientEmail: 'alice@example.com',
      listId: 'doi_list',
    });
    expect(doiClient.importContacts).not.toHaveBeenCalled();

    // 2. Pre-existing unsubscribed contact
    const optedOutClient = {
      getList: vi.fn().mockResolvedValue({
        id: 'news',
        name: 'News',
        is_double_optin: false,
        is_public: false,
      }),
      getContactListByIds: vi.fn().mockResolvedValue({ status: 'unsubscribed' }),
      importContacts: vi.fn(),
    } as unknown as NotifuseClient;

    expect(
      await handleWorkflowSubscribeList(
        { email: 'alice@example.com', listId: 'news' },
        UNATTENDED_CONTEXT,
        { env: ENABLED_ENV, createClient: () => optedOutClient },
      ),
    ).toEqual({
      status: 'skipped',
      skipped: true,
      reason: 'contact_opted_out',
      recipientEmail: 'alice@example.com',
      listId: 'news',
    });
    expect(optedOutClient.importContacts).not.toHaveBeenCalled();

    // 3. Pre-existing pending contact
    const pendingClient = {
      getList: vi.fn().mockResolvedValue({
        id: 'news',
        name: 'News',
        is_double_optin: false,
        is_public: false,
      }),
      getContactListByIds: vi.fn().mockResolvedValue({ status: 'pending' }),
      importContacts: vi.fn(),
    } as unknown as NotifuseClient;

    expect(
      await handleWorkflowSubscribeList(
        { email: 'alice@example.com', listId: 'news' },
        UNATTENDED_CONTEXT,
        { env: ENABLED_ENV, createClient: () => pendingClient },
      ),
    ).toEqual({
      status: 'skipped',
      skipped: true,
      reason: 'pending_double_opt_in',
      recipientEmail: 'alice@example.com',
      listId: 'news',
    });

    // 4. Already subscribed
    const activeClient = {
      getList: vi.fn().mockResolvedValue({
        id: 'news',
        name: 'News',
        is_double_optin: false,
        is_public: false,
      }),
      getContactListByIds: vi.fn().mockResolvedValue({ status: 'active' }),
      importContacts: vi.fn(),
    } as unknown as NotifuseClient;

    expect(
      await handleWorkflowSubscribeList(
        { email: 'alice@example.com', listId: 'news' },
        UNATTENDED_CONTEXT,
        { env: ENABLED_ENV, createClient: () => activeClient },
      ),
    ).toEqual({
      status: 'already_subscribed',
      skipped: false,
      recipientEmail: 'alice@example.com',
      listId: 'news',
    });
    expect(activeClient.importContacts).not.toHaveBeenCalled();

    // 5. Post-import race: SQL preserved unsubscribed status
    const raceClient = {
      getList: vi.fn().mockResolvedValue({
        id: 'news',
        name: 'News',
        is_double_optin: false,
        is_public: false,
      }),
      getContactListByIds: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ status: 'bounced' }),
      importContacts: vi.fn().mockResolvedValue({
        total: 1,
        created: 0,
        updated: 1,
        failed: 0,
        operations: [],
      }),
    } as unknown as NotifuseClient;

    expect(
      await handleWorkflowSubscribeList(
        { email: 'alice@example.com', listId: 'news' },
        UNATTENDED_CONTEXT,
        { env: ENABLED_ENV, createClient: () => raceClient },
      ),
    ).toEqual({
      status: 'skipped',
      skipped: true,
      reason: 'contact_opted_out',
      recipientEmail: 'alice@example.com',
      listId: 'news',
    });
  });

  it('throws on 404 list and when post-import membership row is absent', async () => {
    const notFoundClient = {
      getList: vi.fn().mockRejectedValue(
        new NotifuseApiError({
          status: 404,
          endpoint: '/api/lists.get',
          message: 'Not found',
        }),
      ),
    } as unknown as NotifuseClient;

    await expect(
      handleWorkflowSubscribeList(
        { email: 'alice@example.com', listId: 'missing_list' },
        UNATTENDED_CONTEXT,
        { env: ENABLED_ENV, createClient: () => notFoundClient },
      ),
    ).rejects.toThrow(/was not found/i);

    const missingPostRowClient = {
      getList: vi.fn().mockResolvedValue({
        id: 'news',
        name: 'News',
        is_double_optin: false,
        is_public: false,
      }),
      getContactListByIds: vi.fn().mockResolvedValue(null),
      importContacts: vi.fn().mockResolvedValue({
        total: 1,
        created: 1,
        updated: 0,
        failed: 0,
        operations: [],
      }),
    } as unknown as NotifuseClient;

    await expect(
      handleWorkflowSubscribeList(
        { email: 'alice@example.com', listId: 'news' },
        UNATTENDED_CONTEXT,
        { env: ENABLED_ENV, createClient: () => missingPostRowClient },
      ),
    ).rejects.toThrow(/did not confirm membership/i);
  });
});

describe('Twenty 2.65 workflowActionTriggerSettings manifest shape', () => {
  it('exposes 1-element root object inputSchema and outputSchema on all 3 actions', () => {
    const configs = [
      workflowSendTransactionalConfig,
      workflowTrackCustomEventConfig,
      workflowSubscribeListConfig,
    ];

    for (const def of configs) {
      expect(def.success).toBe(true);
      const trigger = def.config.workflowActionTriggerSettings;
      expect(trigger).toBeDefined();
      expect(trigger?.label).toBeTruthy();
      expect(Array.isArray(trigger?.inputSchema)).toBe(true);
      expect(trigger?.inputSchema).toHaveLength(1);
      expect(trigger?.inputSchema?.[0]?.type).toBe('object');
      expect(
        Object.keys(trigger?.inputSchema?.[0]?.properties ?? {}).length,
      ).toBeGreaterThan(0);

      expect(Array.isArray(trigger?.outputSchema)).toBe(true);
      expect(trigger?.outputSchema).toHaveLength(1);
      expect(trigger?.outputSchema?.[0]?.type).toBe('object');
      expect(
        Object.keys(trigger?.outputSchema?.[0]?.properties ?? {}).length,
      ).toBeGreaterThan(0);
    }
  });
});
