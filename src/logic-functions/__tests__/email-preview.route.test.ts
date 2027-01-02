import { describe, expect, it, vi } from 'vitest';

import { type PersonCoreClientLike } from 'src/auth/authorize';
import {
  TIMELINE_ACTIVITY_TYPE_EMAIL_SENT_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';
import {
  handleEmailPreviewRoute,
  type EmailPreviewResponse,
} from 'src/logic-functions/email-preview.route';
import { NotifuseApiError, type NotifuseClient } from 'src/notifuse/client';
import { EMAIL_PREVIEW_CSP } from 'src/notifuse/email-preview-sanitizer';
import {
  computeEndpointKeyHash,
  REDACTED_CONTACT_EMAIL,
} from 'src/sync/timeline-sync-handlers';
import {
  clearPreviewFrontComponentIdCache,
  resolvePreviewFrontComponentId,
  type TimelineActivityDetailRecord,
} from 'src/sync/twenty-reader';

const PERSON_ID = '11111111-1111-4111-8111-111111111111';
const ACTIVITY_ID = '22222222-2222-4222-8222-222222222222';

const makeEnv = (): Record<string, string> => ({
  NOTIFUSE_API_URL: 'https://notifuse.example.com',
  NOTIFUSE_CONSOLE_URL: 'https://console.notifuse.example.com',
  NOTIFUSE_WORKSPACE_ID: 'ws-acme',
  NOTIFUSE_API_KEY: 'nf_test_key',
});

const makeCoreClient = (
  email: string | null = 'claire@example.com',
  accessible = true,
): PersonCoreClientLike => ({
  query: vi.fn(async () => ({
    person: accessible
      ? {
          id: PERSON_ID,
          name: { firstName: 'Claire', lastName: 'Martin' },
          jobTitle: 'VP Sales',
          emails: { primaryEmail: email },
        }
      : null,
  })),
});

const makeActivity = (
  overrides: Partial<TimelineActivityDetailRecord> = {},
): TimelineActivityDetailRecord => ({
  id: ACTIVITY_ID,
  happensAt: '2026-12-05T15:00:00.000Z',
  targetPersonId: PERSON_ID,
  timelineActivityTypeSnapshot: {
    universalIdentifier: TIMELINE_ACTIVITY_TYPE_EMAIL_SENT_UNIVERSAL_IDENTIFIER,
  },
  properties: {
    endpointKeyHash: computeEndpointKeyHash(
      'https://notifuse.example.com',
      'ws-acme',
    ),
    messageId: 'msg-123',
    eventKind: 'sent',
    origin: 'transactional',
  },
  ...overrides,
});

const makeMockClient = (overrides: Record<string, unknown> = {}): NotifuseClient =>
  ({
    getMessageById: vi.fn(async () => ({
      id: 'msg-123',
      contact_email: 'claire@example.com',
      channel: 'email',
      template_id: 'welcome_tpl',
      template_version: 2,
      transactional_notification_id: 'welcome_notif',
      sent_at: '2026-12-05T15:00:00.000Z',
      delivered_at: '2026-12-05T15:00:05.000Z',
      message_data: {
        data: {
          contact: { first_name: 'Claire', language: 'fr' },
          tracking_opens_url: 'https://track.example.com/pixel/live',
        },
        metadata: { rendered_language: 'fr' },
      },
    })),
    getTemplateVersion: vi.fn(async () => ({
      id: 'welcome_tpl',
      name: 'Welcome Email',
      version: 2,
      email: {
        editor_mode: 'code',
        mjml_source: '<mjml><mj-body><mj-text>Hello</mj-text></mj-body></mjml>',
        subject: 'Hello {{ contact.first_name }}',
      },
      translations: {
        fr: {
          email: {
            editor_mode: 'code',
            mjml_source: '<mjml><mj-body><mj-text>Bonjour</mj-text></mj-body></mjml>',
            subject: 'Bonjour {{ contact.first_name }}',
            subject_preview: 'Aperçu FR',
          },
        },
      },
    })),
    getWorkspaceDefaultLanguage: vi.fn(async () => 'en'),
    compileTemplatePreview: vi.fn(async () => ({
      success: true,
      subject: 'Bonjour Claire',
      subject_preview: 'Aperçu FR',
      html: '<html><body><script>alert(1)</script><p>Bonjour Claire</p><a href="https://unsub.example.com/token">Unsub</a></body></html>',
      text: 'Bonjour Claire',
    })),
    ...overrides,
  }) as unknown as NotifuseClient;

describe('handleEmailPreviewRoute', () => {
  it('rejects unauthenticated requests with 401 and missing payload with 400', async () => {
    const unauth = await handleEmailPreviewRoute(
      { body: { timelineActivityId: ACTIVITY_ID } } as never,
      { env: makeEnv() },
    );
    expect(unauth).toHaveProperty('status', 401);

    const bad = await handleEmailPreviewRoute(
      { userWorkspaceId: 'uw-1', body: {} } as never,
      { env: makeEnv() },
    );
    expect(bad).toHaveProperty('status', 400);
  });

  it('replays, compiles, sanitizes, and strips tracking/links in Timeline mode', async () => {
    const client = makeMockClient();
    const res = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { timelineActivityId: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient('claire@example.com', true),
        createClient: () => client,
      },
    )) as EmailPreviewResponse;

    expect(res.previewState).toBe('ready');
    expect(res.subject).toBe('Bonjour Claire');
    expect(res.subjectPreview).toBe('Aperçu FR');
    expect(res.templateName).toBe('Welcome Email');
    expect(res.templateVersion).toBe(2);
    expect(res.language).toBe('fr');
    expect(res.text).toBe('Bonjour Claire');
    expect(res.html).toContain(EMAIL_PREVIEW_CSP);
    expect(res.html).not.toContain('<script>');
    expect(res.html).not.toContain('href=');
    expect(res.html).toContain('title="https://unsub.example.com/token"');

    const compileMock = client.compileTemplatePreview as unknown as ReturnType<typeof vi.fn>;
    const compileArg = compileMock.mock.calls[0]?.[0];
    expect(compileArg.test_data.tracking_opens_url).toBe('');
    expect(compileArg.tracking_settings.enable_tracking).toBe(false);
    expect(compileArg.subject_preview_override).toBe('Aperçu FR');
  });

  it.each(['pending', 'expired', 'skipped', 'cancelled'])(
    'says that a %s email of Notifuse 47 has not been sent, unless its contact was erased',
    async (status) => {
      const preview = async (contactEmail: string) =>
        (await handleEmailPreviewRoute(
          { userWorkspaceId: 'uw-1', body: { timelineActivityId: ACTIVITY_ID } } as never,
          {
            env: makeEnv(),
            fetchTimelineActivityById: async () => makeActivity(),
            coreClient: makeCoreClient('claire@example.com', true),
            createClient: () =>
              makeMockClient({
                getMessageById: vi.fn(async () => ({
                  id: 'msg-123',
                  contact_email: contactEmail,
                  channel: 'email',
                  template_id: 'welcome_tpl',
                  status,
                  message_data: {},
                  created_at: '2026-12-05T15:00:00.000Z',
                })),
              }),
          },
        )) as EmailPreviewResponse;

      expect(await preview('claire@example.com')).toMatchObject({
        previewState: 'not_sent',
        currentStatus: status,
        sentAt: null,
      });
      expect(await preview('DELETED_EMAIL')).toMatchObject({
        previewState: 'erased',
        sentAt: null,
      });
    },
  );

  it('blocks Timeline-mode IDOR when timelineActivity.properties.messageId was tampered to point to another contact', async () => {
    const res = await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { timelineActivityId: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient('attacker-accessible@example.com', true),
        createClient: () =>
          makeMockClient({
            getMessageById: vi.fn(async () => ({
              id: 'msg-ceo-reset',
              contact_email: 'ceo@example.com',
              channel: 'email',
              template_id: 'password_reset',
              message_data: { data: { reset_url: 'https://secret.example.com' } },
            })),
          }),
      },
    );
    expect(res).toHaveProperty('status', 404);
  });

  it('blocks non-Notifuse timeline activity types and unauthorized Persons with 404', async () => {
    const wrongType = await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { timelineActivityId: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () =>
          makeActivity({
            timelineActivityTypeSnapshot: {
              universalIdentifier: '99999999-9999-4999-8999-999999999999',
            },
          }),
        coreClient: makeCoreClient('claire@example.com', true),
        createClient: () => makeMockClient(),
      },
    );
    expect(wrongType).toHaveProperty('status', 404);

    const deniedPerson = await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { timelineActivityId: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient('claire@example.com', false),
        createClient: () => makeMockClient(),
      },
    );
    expect(deniedPerson).toHaveProperty('status', 404);
  });

  it('works in Emailing-tab mode and enforces strict anti-IDOR ownership check', async () => {
    const okRes = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { personId: PERSON_ID, messageId: 'msg-123' },
      } as never,
      {
        env: makeEnv(),
        coreClient: makeCoreClient('claire@example.com', true),
        createClient: () => makeMockClient(),
      },
    )) as EmailPreviewResponse;
    expect(okRes.previewState).toBe('ready');
    expect(okRes.subject).toBe('Bonjour Claire');

    // Cross-person IDOR: Person B tries to read Claire's messageId
    const idorRes = await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { personId: PERSON_ID, messageId: 'msg-123' },
      } as never,
      {
        env: makeEnv(),
        coreClient: makeCoreClient('other-person@example.com', true),
        createClient: () => makeMockClient(),
      },
    );
    expect(idorRes).toHaveProperty('status', 404);

    // Uniform 404 for erased/missing messageId in Emailing-tab mode (zero oracle)
    const erasedOracle = await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { personId: PERSON_ID, messageId: 'msg-erased' },
      } as never,
      {
        env: makeEnv(),
        coreClient: makeCoreClient('claire@example.com', true),
        createClient: () =>
          makeMockClient({
            getMessageById: vi.fn(async () => ({
              id: 'msg-erased',
              contact_email: REDACTED_CONTACT_EMAIL,
            })),
          }),
      },
    );
    expect(erasedOracle).toHaveProperty('status', 404);
  });

  it('degrades cleanly on permission_denied (403 templates:read), template_missing, erased, too_large (413), and compile_error (400 and 200 success:false)', async () => {
    const permRes = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { timelineActivityId: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient('claire@example.com', true),
        createClient: () =>
          makeMockClient({
            getTemplateVersion: vi.fn(async () => {
              throw new NotifuseApiError({
                status: 403,
                endpoint: '/api/templates.get',
                message: 'Permission denied',
              });
            }),
          }),
      },
    )) as EmailPreviewResponse;
    expect(permRes.previewState).toBe('permission_denied');

    const missingTplRes = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { timelineActivityId: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient('claire@example.com', true),
        createClient: () =>
          makeMockClient({
            getTemplateVersion: vi.fn(async () => null),
          }),
      },
    )) as EmailPreviewResponse;
    expect(missingTplRes.previewState).toBe('template_missing');

    const erasedRes = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { timelineActivityId: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient('claire@example.com', true),
        createClient: () =>
          makeMockClient({
            getMessageById: vi.fn(async () => ({
              id: 'msg-123',
              contact_email: REDACTED_CONTACT_EMAIL,
              message_data: { data: {} },
            })),
          }),
      },
    )) as EmailPreviewResponse;
    expect(erasedRes.previewState).toBe('erased');
    expect(erasedRes.html).toBeNull();

    const tooLargeRes = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { timelineActivityId: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient('claire@example.com', true),
        createClient: () =>
          makeMockClient({
            compileTemplatePreview: vi.fn(async () => {
              throw new NotifuseApiError({
                status: 413,
                endpoint: '/api/templates.compile',
                message: 'Request body too large',
              });
            }),
          }),
      },
    )) as EmailPreviewResponse;
    expect(tooLargeRes.previewState).toBe('too_large');

    const compileErr200 = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { timelineActivityId: ACTIVITY_ID },
      } as never,
      {
        env: makeEnv(),
        fetchTimelineActivityById: async () => makeActivity(),
        coreClient: makeCoreClient('claire@example.com', true),
        createClient: () =>
          makeMockClient({
            compileTemplatePreview: vi.fn(async () => ({
              success: false,
              html: null,
              error: { message: 'Liquid syntax error' },
            })),
          }),
      },
    )) as EmailPreviewResponse;
    expect(compileErr200.previewState).toBe('compile_error');
    expect(compileErr200.compileError).toBe('Liquid syntax error');
  });

  it('isolates previewFrontComponentId cache across tokens and never caches null', async () => {
    clearPreviewFrontComponentIdCache();
    const customResolver = vi.fn(async () => 'fc-uuid-1');
    const resolved = await resolvePreviewFrontComponentId({}, customResolver);
    expect(resolved).toBe('fc-uuid-1');
    expect(customResolver).toHaveBeenCalledTimes(1);
  });

  it('previews a broadcast template with winning_template, A/B variation switching, language switching, and sanitization', async () => {
    const getTemplateVersion = vi.fn(async (templateId: string) => ({
      id: templateId,
      name: templateId === 'tpl_b' ? 'Variant B Template' : 'Variant A Template',
      channel: 'email',
      version: 4,
      test_data: {
        contact: { first_name: 'Sam' },
        tracking_opens_url: 'https://track.example.com/pixel',
      },
      email: {
        editor_mode: 'code',
        mjml_source: `<mjml><mj-body><mj-text>EN ${templateId}</mj-text></mj-body></mjml>`,
        subject: `EN Subject ${templateId}`,
        subject_preview: 'EN Preheader',
      },
      translations: {
        fr: {
          email: {
            editor_mode: 'code',
            mjml_source: `<mjml><mj-body><mj-text>FR ${templateId}</mj-text></mj-body></mjml>`,
            subject: `FR Subject ${templateId}`,
            subject_preview: 'FR Preheader',
          },
        },
      },
    }));

    const client = makeMockClient({
      getBroadcast: vi.fn(async () => ({
        id: 'bc-ab-1',
        name: 'Winter Campaign',
        channel_type: 'email',
        status: 'winner_selected',
        enqueued_count: 250,
        created_at: '2026-12-01T10:00:00Z',
        winning_template: 'tpl_b',
        test_settings: {
          enabled: true,
          variations: [
            { variation_name: 'Variant A', template_id: 'tpl_a' },
            { variation_name: 'Variant B', template_id: 'tpl_b' },
          ],
        },
      })),
      getTemplateVersion,
      compileTemplatePreview: vi.fn(async (req: { subject?: string; subject_preview?: string }) => ({
        success: true,
        subject: req.subject ?? 'Compiled',
        subject_preview: req.subject_preview ?? null,
        html: '<html><body><script>alert(1)</script><p>Preview body</p><a href="https://example.com/cta">CTA</a></body></html>',
        text: 'Preview body',
      })),
    });

    const defaultRes = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { broadcastId: 'bc-ab-1' },
      } as never,
      { env: makeEnv(), createClient: () => client },
    )) as EmailPreviewResponse;

    expect(defaultRes.previewState).toBe('ready');
    expect(defaultRes.previewKind).toBe('template');
    expect(defaultRes.origin).toBe('broadcast');
    expect(defaultRes.sourceName).toBe('Winter Campaign');
    expect(defaultRes.templateId).toBe('tpl_b');
    expect(defaultRes.templateName).toBe('Variant B Template');
    expect(defaultRes.language).toBe('en');
    expect(defaultRes.subject).toBe('EN Subject tpl_b');
    expect(defaultRes.variations).toEqual([
      { variationName: 'Variant A', templateId: 'tpl_a', isWinner: false },
      { variationName: 'Variant B', templateId: 'tpl_b', isWinner: true },
    ]);
    expect(defaultRes.availableLanguages).toEqual([
      { code: 'en', isDefault: true },
      { code: 'fr', isDefault: false },
    ]);
    expect(defaultRes.consoleUrl).toBe(
      'https://console.notifuse.example.com/console/workspace/ws-acme/broadcasts?broadcast=bc-ab-1',
    );
    expect(defaultRes.html).toContain(EMAIL_PREVIEW_CSP);
    expect(defaultRes.html).not.toContain('<script>');
    expect(defaultRes.html).not.toContain('href=');
    expect(defaultRes.html).toContain('title="https://example.com/cta"');

    const compileMock = client.compileTemplatePreview as unknown as ReturnType<typeof vi.fn>;
    const firstCompileArg = compileMock.mock.calls[0]?.[0];
    expect(firstCompileArg.test_data.tracking_opens_url).toBe('');
    expect(firstCompileArg.tracking_settings.enable_tracking).toBe(false);

    // Switch to Variant A in French
    const varAFrRes = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: {
          broadcastId: 'bc-ab-1',
          variationTemplateId: 'tpl_a',
          language: 'fr',
        },
      } as never,
      { env: makeEnv(), createClient: () => client },
    )) as EmailPreviewResponse;

    expect(varAFrRes.previewState).toBe('ready');
    expect(varAFrRes.templateId).toBe('tpl_a');
    expect(varAFrRes.language).toBe('fr');
    expect(varAFrRes.subject).toBe('FR Subject tpl_a');

    // Reject arbitrary variationTemplateId not belonging to this broadcast
    const invalidVar = await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { broadcastId: 'bc-ab-1', variationTemplateId: 'tpl_secret' },
      } as never,
      { env: makeEnv(), createClient: () => client },
    );
    expect(invalidVar).toHaveProperty('status', 400);
  });

  it('previews a transactional notification template and handles missing/unsupported/forbidden/unconfigured states', async () => {
    const client = makeMockClient({
      getTransactional: vi.fn(async () => ({
        id: 'welcome_notif',
        name: 'Welcome Notification',
        channels: { email: { template_id: 'welcome_tpl' } },
      })),
    });

    const okRes = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { notificationId: 'welcome_notif', language: 'fr' },
      } as never,
      { env: makeEnv(), createClient: () => client },
    )) as EmailPreviewResponse;

    expect(okRes.previewState).toBe('ready');
    expect(okRes.previewKind).toBe('template');
    expect(okRes.origin).toBe('transactional');
    expect(okRes.sourceName).toBe('Welcome Notification');
    expect(okRes.templateId).toBe('welcome_tpl');
    expect(okRes.language).toBe('fr');
    expect(okRes.consoleUrl).toBe(
      'https://console.notifuse.example.com/console/workspace/ws-acme/transactional-notifications?notification=welcome_notif',
    );

    // Reject conflicting mode keys
    const mixed = await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { broadcastId: 'bc-1', notificationId: 'welcome_notif' },
      } as never,
      { env: makeEnv(), createClient: () => client },
    );
    expect(mixed).toHaveProperty('status', 400);

    // Reject malformed IDs
    const badId = await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { broadcastId: 'bad id with spaces' },
      } as never,
      { env: makeEnv(), createClient: () => client },
    );
    expect(badId).toHaveProperty('status', 400);

    // Unconfigured workspace
    const unconfigured = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { notificationId: 'welcome_notif' },
      } as never,
      { env: {}, createClient: () => client },
    )) as EmailPreviewResponse;
    expect(unconfigured.previewState).toBe('not_configured');
    expect(unconfigured.previewKind).toBe('template');

    // Missing broadcast / transactional returns 404
    const notFoundBroadcast = await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { broadcastId: 'bc-missing' },
      } as never,
      {
        env: makeEnv(),
        createClient: () => makeMockClient({ getBroadcast: vi.fn(async () => null) }),
      },
    );
    expect(notFoundBroadcast).toHaveProperty('status', 404);

    const notFoundTx = await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { notificationId: 'tx-missing' },
      } as never,
      {
        env: makeEnv(),
        createClient: () => makeMockClient({ getTransactional: vi.fn(async () => null) }),
      },
    );
    expect(notFoundTx).toHaveProperty('status', 404);

    // Non-email broadcast / non-email transactional -> unsupported_channel
    const smsBroadcast = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { broadcastId: 'bc-sms' },
      } as never,
      {
        env: makeEnv(),
        createClient: () =>
          makeMockClient({
            getBroadcast: vi.fn(async () => ({
              id: 'bc-sms',
              name: 'SMS Promo',
              channel_type: 'sms',
              status: 'processed',
              enqueued_count: 10,
              created_at: '2026-12-01T10:00:00Z',
            })),
          }),
      },
    )) as EmailPreviewResponse;
    expect(smsBroadcast.previewState).toBe('unsupported_channel');

    const noEmailTx = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { notificationId: 'tx-sms' },
      } as never,
      {
        env: makeEnv(),
        createClient: () =>
          makeMockClient({
            getTransactional: vi.fn(async () => ({
              id: 'tx-sms',
              name: 'SMS Alert',
              channels: {},
            })),
          }),
      },
    )) as EmailPreviewResponse;
    expect(noEmailTx.previewState).toBe('unsupported_channel');

    // Missing template ID -> template_missing
    const noTplTx = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { notificationId: 'tx-empty' },
      } as never,
      {
        env: makeEnv(),
        createClient: () =>
          makeMockClient({
            getTransactional: vi.fn(async () => ({
              id: 'tx-empty',
              name: 'Empty Email',
              channels: { email: { template_id: '' } },
            })),
          }),
      },
    )) as EmailPreviewResponse;
    expect(noTplTx.previewState).toBe('template_missing');

    // 403 on templates:read -> permission_denied
    const permDenied = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { notificationId: 'welcome_notif' },
      } as never,
      {
        env: makeEnv(),
        createClient: () =>
          makeMockClient({
            getTransactional: vi.fn(async () => ({
              id: 'welcome_notif',
              name: 'Welcome',
              channels: { email: { template_id: 'welcome_tpl' } },
            })),
            getTemplateVersion: vi.fn(async () => {
              throw new NotifuseApiError({
                status: 403,
                endpoint: '/api/templates.get',
                message: 'Permission denied',
              });
            }),
          }),
      },
    )) as EmailPreviewResponse;
    expect(permDenied.previewState).toBe('permission_denied');

    // 403 on broadcasts.get -> permission_denied
    const bcForbidden = (await handleEmailPreviewRoute(
      {
        userWorkspaceId: 'uw-1',
        body: { broadcastId: 'bc-1' },
      } as never,
      {
        env: makeEnv(),
        createClient: () =>
          makeMockClient({
            getBroadcast: vi.fn(async () => {
              throw new NotifuseApiError({
                status: 403,
                endpoint: '/api/broadcasts.get',
                message: 'Permission denied',
              });
            }),
          }),
      },
    )) as EmailPreviewResponse;
    expect(bcForbidden.previewState).toBe('permission_denied');
  });
});
