import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleOverviewRoute } from 'src/logic-functions/overview.route';
import { NotifuseApiError, type NotifuseClient } from 'src/notifuse/client';
import {
  buildMessageTemplateLookupKey,
  clearTemplateMetadataCache,
  resolveMessageDisplayTitle,
  resolveTemplatesForMessages,
} from 'src/notifuse/template-metadata-cache';
import {
  type NotifuseRawMessageHistory,
  type NotifuseTemplate,
} from 'src/notifuse/types';

const CONFIG_A = {
  apiUrl: 'https://notifuse.example.com',
  workspaceId: 'acme',
  apiKey: 'nf_key_alpha',
};

const CONFIG_B_ROTATED_KEY = {
  apiUrl: 'https://notifuse.example.com',
  workspaceId: 'acme',
  apiKey: 'nf_key_beta',
};

const makeTemplate = (overrides: Partial<NotifuseTemplate> = {}): NotifuseTemplate => ({
  id: 'welcome_tpl',
  name: 'Welcome Template',
  version: 2,
  email: {
    editor_mode: 'code',
    subject: 'Welcome to Acme',
    mjml_source: '<mjml></mjml>',
  },
  ...overrides,
});

describe('template-metadata-cache', () => {
  beforeEach(() => {
    clearTemplateMetadataCache();
  });

  it('scopes cache and cached 403 denials by credential (apiUrl + workspaceId + apiKey hash)', async () => {
    const forbiddenClient = {
      getTemplateVersion: vi.fn().mockRejectedValue(
        new NotifuseApiError({
          status: 403,
          endpoint: '/api/templates.get',
          message: 'Forbidden',
        }),
      ),
      getWorkspaceDefaultLanguage: vi.fn().mockResolvedValue('en'),
    } as unknown as NotifuseClient;

    const msg: NotifuseRawMessageHistory = {
      id: 'm1',
      template_id: 'welcome_tpl',
      template_version: 2,
    };

    // First call with CONFIG_A hits 403 and caches denial for CONFIG_A.
    const r1 = await resolveTemplatesForMessages(forbiddenClient, CONFIG_A, [msg]);
    expect(r1.templatesByKey.get('welcome_tpl|2')).toBeNull();
    expect(forbiddenClient.getTemplateVersion).toHaveBeenCalledTimes(1);

    // Second call with CONFIG_A skips network completely because 403 is cached.
    await resolveTemplatesForMessages(forbiddenClient, CONFIG_A, [msg]);
    expect(forbiddenClient.getTemplateVersion).toHaveBeenCalledTimes(1);

    // Call with rotated API key (CONFIG_B) on same host+workspace must NOT share denial.
    const allowedClient = {
      getTemplateVersion: vi.fn().mockResolvedValue(makeTemplate()),
      getWorkspaceDefaultLanguage: vi.fn().mockResolvedValue('en'),
    } as unknown as NotifuseClient;

    const r2 = await resolveTemplatesForMessages(
      allowedClient,
      CONFIG_B_ROTATED_KEY,
      [msg],
    );
    expect(r2.templatesByKey.get('welcome_tpl|2')?.name).toBe('Welcome Template');
    expect(allowedClient.getTemplateVersion).toHaveBeenCalledTimes(1);
    expect(allowedClient.getTemplateVersion).toHaveBeenCalledWith('welcome_tpl', 2);
  });

  it('deduplicates concurrent in-flight fetches for the same template version', async () => {
    let release!: (tpl: NotifuseTemplate) => void;
    const deferred = new Promise<NotifuseTemplate>((resolve) => {
      release = resolve;
    });

    const client = {
      getTemplateVersion: vi.fn().mockReturnValue(deferred),
      getWorkspaceDefaultLanguage: vi.fn().mockResolvedValue('en'),
    } as unknown as NotifuseClient;

    const msg: NotifuseRawMessageHistory = {
      id: 'm2',
      template_id: 'product_update',
      template_version: 3,
    };

    const p1 = resolveTemplatesForMessages(client, CONFIG_A, [msg]);
    const p2 = resolveTemplatesForMessages(client, CONFIG_A, [msg]);

    release(makeTemplate({ id: 'product_update', name: 'Product Update', version: 3 }));

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(client.getTemplateVersion).toHaveBeenCalledTimes(1);
    expect(res1.templatesByKey.get('product_update|3')?.name).toBe('Product Update');
    expect(res2.templatesByKey.get('product_update|3')?.name).toBe('Product Update');
  });

  it('omits version argument when template_version is 0 or missing and respects lookup budget', async () => {
    const client = {
      getTemplateVersion: vi.fn().mockResolvedValue(makeTemplate({ id: 'legacy_tpl', name: 'Legacy' })),
      getWorkspaceDefaultLanguage: vi.fn().mockResolvedValue('en'),
    } as unknown as NotifuseClient;

    const res = await resolveTemplatesForMessages(client, CONFIG_A, [
      { id: 'm3', template_id: 'legacy_tpl', template_version: 0 },
    ]);
    expect(client.getTemplateVersion).toHaveBeenCalledWith('legacy_tpl', undefined);
    expect(res.templatesByKey.get('legacy_tpl|0')?.name).toBe('Legacy');

    // Budget timeout returns gracefully without throwing.
    const slowClient = {
      getTemplateVersion: vi.fn(
        () => new Promise<NotifuseTemplate>(() => undefined),
      ),
      getWorkspaceDefaultLanguage: vi.fn(
        () => new Promise<string>(() => undefined),
      ),
    } as unknown as NotifuseClient;

    const started = Date.now();
    const timedOut = await resolveTemplatesForMessages(
      slowClient,
      CONFIG_B_ROTATED_KEY,
      [{ id: 'm4', template_id: 'slow_tpl', template_version: 1 }],
      { budgetMs: 30 },
    );
    expect(Date.now() - started).toBeLessThan(200);
    expect(timedOut.templatesByKey.size).toBe(0);
  });

  it('follows display precedence: message_subject > Liquid-free versioned template_subject > template_name > template_id', () => {
    const msgBase: NotifuseRawMessageHistory = {
      id: 'm1',
      template_id: 'product_update_demo',
      template_version: 2,
      message_data: { data: { contact: { language: 'fr' } } },
    };

    const tplLiquid = makeTemplate({
      id: 'product_update_demo',
      name: 'Product Update',
      deleted_at: '2026-12-01T00:00:00Z',
      email: {
        editor_mode: 'code',
        subject: 'December news for {{ contact.first_name }}',
      },
      translations: {
        fr: {
          email: {
            editor_mode: 'code',
            subject: 'Nouveautés pour {{ contact.first_name }}',
          },
        },
      },
    });

    const tplStatic = makeTemplate({
      id: 'welcome_tpl',
      name: 'Welcome Template',
      email: {
        editor_mode: 'code',
        subject: 'Welcome to Acme!',
      },
      translations: {
        fr: {
          email: {
            editor_mode: 'code',
            subject: 'Bienvenue chez Acme !',
          },
        },
      },
    });

    // 1. Forced channel_options.subject wins even when template exists.
    expect(
      resolveMessageDisplayTitle(
        { ...msgBase, channel_options: { subject: 'Invoice #42' } },
        tplStatic,
        'en',
      ),
    ).toEqual({
      displaySubject: 'Invoice #42',
      templateName: 'Welcome Template',
      titleSource: 'message_subject',
    });

    // 2. Liquid-free versioned template subject wins in contact language.
    expect(resolveMessageDisplayTitle(msgBase, tplStatic, 'en')).toEqual({
      displaySubject: 'Bienvenue chez Acme !',
      templateName: 'Welcome Template',
      titleSource: 'template_subject',
    });

    // 3. Liquid-containing subject falls back to soft-deleted template human name.
    expect(resolveMessageDisplayTitle(msgBase, tplLiquid, 'en')).toEqual({
      displaySubject: 'Product Update',
      templateName: 'Product Update',
      titleSource: 'template_name',
    });

    // 4. Unversioned (version = 0) skips template_subject and uses template_name.
    expect(
      resolveMessageDisplayTitle(
        { ...msgBase, template_version: 0 },
        tplStatic,
        'en',
      ),
    ).toEqual({
      displaySubject: 'Welcome Template',
      templateName: 'Welcome Template',
      titleSource: 'template_name',
    });

    // 5. Missing template falls back to template_id.
    expect(resolveMessageDisplayTitle(msgBase, null, 'en')).toEqual({
      displaySubject: 'product_update_demo',
      templateName: null,
      titleSource: 'template_id',
    });

    expect(buildMessageTemplateLookupKey(msgBase)).toBe('product_update_demo|2');
  });

  it('overview route exposes transactional id + name only (no description) and workflowActionsEnabled', async () => {
    const fakeClient = {
      listLists: vi.fn().mockResolvedValue([
        {
          id: 'news',
          name: 'Newsletter',
          active_count: 10,
          is_public: true,
          is_double_optin: false,
        },
      ]),
      listStartedBroadcasts: vi.fn().mockResolvedValue({ broadcasts: [] }),
      listTransactional: vi.fn().mockResolvedValue([
        {
          id: 'welcome_notif',
          name: 'Welcome Email',
          description: 'Internal secret ops note',
        },
      ]),
    } as unknown as NotifuseClient;

    const fakeKv = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(true),
    };

    const res = (await handleOverviewRoute(
      {
        userWorkspaceId: 'uw-1',
        headers: { 'x-twenty-user-id': 'user-1', 'x-twenty-workspace-id': 'ws-1' },
        pathParameters: {},
        queryStringParameters: {},
        body: null,
      } as unknown as Parameters<typeof handleOverviewRoute>[0],
      {
        env: {
          NOTIFUSE_API_URL: 'https://notifuse.example.com',
          NOTIFUSE_WORKSPACE_ID: 'acme',
          NOTIFUSE_API_KEY: 'nf_key',
          WORKFLOW_ACTIONS_ENABLED: 'true',
        },
        kv: fakeKv,
        createClient: () => fakeClient,
      },
    )) as Record<string, unknown>;

    expect(res.workflowActionsEnabled).toBe(true);
    expect(res.transactionalPermissionDenied).toBe(false);
    expect(res.transactionalNotifications).toEqual([
      { id: 'welcome_notif', name: 'Welcome Email', canPreview: false },
    ]);
  });
});
