import { describe, expect, it } from 'vitest';

import {
  buildCompileTemplatePayload,
  buildCompileTemplatePayloadFromTemplate,
  extractBroadcastVariations,
  extractMessageLanguage,
  isMessageErasedForPreview,
  listAvailableTemplateLanguages,
  MAX_COMPILE_TEMPLATE_REQUEST_BYTES,
  resolveDefaultBroadcastTemplateId,
  resolveEmailTemplate,
} from 'src/notifuse/template-preview';
import {
  type NotifuseBroadcast,
  type NotifuseRawMessageHistory,
  type NotifuseTemplate,
} from 'src/notifuse/types';
import { REDACTED_CONTACT_EMAIL } from 'src/sync/timeline-sync-handlers';

const makeTemplate = (): NotifuseTemplate => ({
  id: 'welcome_tpl',
  name: 'Welcome',
  version: 3,
  email: {
    editor_mode: 'code',
    mjml_source: '<mjml><mj-body><mj-section><mj-column><mj-text>Hi {{ contact.first_name }}</mj-text></mj-column></mj-section></mj-body></mjml>',
    subject: 'Welcome {{ contact.first_name }}',
    subject_preview: 'Base preheader',
    sender_id: 'base-sender',
    reply_to: 'support@example.com',
  },
  translations: {
    fr: {
      email: {
        editor_mode: 'code',
        mjml_source: '<mjml><mj-body><mj-section><mj-column><mj-text>Bonjour {{ contact.first_name }}</mj-text></mj-column></mj-section></mj-body></mjml>',
        subject: 'Bienvenue {{ contact.first_name }}',
        subject_preview: 'Pré-en-tête FR',
      },
    },
  },
});

describe('template-preview helpers', () => {
  it('detects GDPR erasure on DELETED_EMAIL or empty message_data.data', () => {
    expect(
      isMessageErasedForPreview({
        id: 'm1',
        contact_email: REDACTED_CONTACT_EMAIL,
        message_data: { data: { contact: { email: 'x' } } },
      }),
    ).toBe(true);

    expect(
      isMessageErasedForPreview({
        id: 'm2',
        contact_email: 'claire@example.com',
        message_data: { data: {} },
      }),
    ).toBe(true);

    expect(
      isMessageErasedForPreview({
        id: 'm3',
        contact_email: 'claire@example.com',
        message_data: { data: { contact: { first_name: 'Claire' } } },
      }),
    ).toBe(false);
  });

  it('honors explicit rendered_language="" without falling back to contact.language', () => {
    const msg: NotifuseRawMessageHistory = {
      id: 'm1',
      contact_email: 'claire@example.com',
      message_data: {
        data: { contact: { language: 'fr', first_name: 'Claire' } },
        metadata: { rendered_language: '' },
      },
    };
    const lang = extractMessageLanguage(msg);
    expect(lang).toEqual({ explicit: true, language: '' });

    const resolved = resolveEmailTemplate(makeTemplate(), lang, 'en');
    expect(resolved?.subject).toBe('Welcome {{ contact.first_name }}');
  });

  it('uses explicit non-empty rendered_language and inherits base sender_id and reply_to', () => {
    const msg: NotifuseRawMessageHistory = {
      id: 'm1',
      contact_email: 'claire@example.com',
      message_data: {
        data: { contact: { language: 'en', first_name: 'Claire' } },
        metadata: { rendered_language: 'fr' },
      },
    };
    const lang = extractMessageLanguage(msg);
    expect(lang).toEqual({ explicit: true, language: 'fr' });

    const resolved = resolveEmailTemplate(makeTemplate(), lang, 'fr');
    expect(resolved?.subject).toBe('Bienvenue {{ contact.first_name }}');
    expect(resolved?.sender_id).toBe('base-sender');
    expect(resolved?.reply_to).toBe('support@example.com');
  });

  it('falls back to contact.language when rendered_language metadata is absent', () => {
    const msg: NotifuseRawMessageHistory = {
      id: 'm1',
      contact_email: 'claire@example.com',
      message_data: {
        data: { contact: { language: 'fr', first_name: 'Claire' } },
      },
    };
    const lang = extractMessageLanguage(msg);
    expect(lang).toEqual({ explicit: false, language: 'fr' });

    expect(resolveEmailTemplate(makeTemplate(), lang, 'en')?.subject).toBe(
      'Bienvenue {{ contact.first_name }}',
    );
    expect(resolveEmailTemplate(makeTemplate(), lang, 'fr')?.subject).toBe(
      'Welcome {{ contact.first_name }}',
    );
  });

  it('builds code-mode compile payload with blanked open pixel, disabled tracking, and both subject_preview + subject_preview_override', () => {
    const template = makeTemplate();
    const msg: NotifuseRawMessageHistory = {
      id: 'm1',
      contact_email: 'claire@example.com',
      channel_options: {
        subject: 'Custom {{ contact.first_name }}',
        subject_preview: 'Custom preheader',
      },
      message_data: {
        data: {
          contact: { first_name: 'Claire' },
          tracking_opens_url: 'https://track.example.com/open/signed-token',
        },
      },
    };

    const result = buildCompileTemplatePayload({
      workspaceId: 'ws1',
      email: template.email ?? undefined,
      message: msg,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.payload.workspace_id).toBe('ws1');
    expect(result.payload.message_id).toBe('preview');
    expect(result.payload.subject).toBe('Custom {{ contact.first_name }}');
    expect(result.payload.subject_preview).toBe('Custom preheader');
    expect(result.payload.subject_preview_override).toBe('Custom preheader');
    expect(result.payload.test_data?.tracking_opens_url).toBe('');
    expect(result.payload.tracking_settings.enable_tracking).toBe(false);
    expect(result.payload.mjml_source).toContain('Hi {{ contact.first_name }}');
  });

  it('parses JSON-string visual_editor_tree and rejects invalid/missing trees', () => {
    const valid = buildCompileTemplatePayload({
      workspaceId: 'ws1',
      email: {
        editor_mode: 'visual',
        visual_editor_tree: JSON.stringify({ id: 'root', type: 'mjml', children: [] }),
        subject: 'Visual subject',
      },
      message: {
        id: 'm1',
        message_data: { data: { contact: { first_name: 'Claire' } } },
      },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.payload.visual_editor_tree).toEqual({
        id: 'root',
        type: 'mjml',
        children: [],
      });
    }

    const invalid = buildCompileTemplatePayload({
      workspaceId: 'ws1',
      email: {
        editor_mode: 'visual',
        visual_editor_tree: 'not-json',
      },
      message: {
        id: 'm1',
        message_data: { data: { a: 1 } },
      },
    });
    expect(invalid).toEqual({ ok: false, reason: 'invalid_tree' });
  });

  it('enforces the UTF-8 byte cap before calling Notifuse templates.compile', () => {
    const huge = buildCompileTemplatePayload({
      workspaceId: 'ws1',
      email: {
        editor_mode: 'code',
        mjml_source: `<mjml>${'é'.repeat(Math.ceil(MAX_COMPILE_TEMPLATE_REQUEST_BYTES / 2) + 10)}</mjml>`,
      },
      message: {
        id: 'm1',
        message_data: { data: { contact: { first_name: 'Claire' } } },
      },
    });
    expect(huge).toEqual({ ok: false, reason: 'too_large' });
  });

  it('extracts broadcast variations, honors winning_template, and deduplicates IDs', () => {
    const abBroadcast: NotifuseBroadcast = {
      id: 'bc-ab',
      name: 'AB Launch',
      status: 'winner_selected',
      enqueued_count: 100,
      created_at: '2026-12-01T10:00:00Z',
      winning_template: 'tpl_b',
      test_settings: {
        enabled: true,
        variations: [
          { variation_name: 'Variant A', template_id: 'tpl_a' },
          { variation_name: 'Variant B', template_id: 'tpl_b' },
          { variation_name: 'Duplicate', template_id: 'tpl_a' },
          { variation_name: 'Empty', template_id: '   ' },
        ],
      },
    };

    expect(extractBroadcastVariations(abBroadcast)).toEqual([
      { variationName: 'Variant A', templateId: 'tpl_a', isWinner: false },
      { variationName: 'Variant B', templateId: 'tpl_b', isWinner: true },
    ]);
    expect(resolveDefaultBroadcastTemplateId(abBroadcast)).toBe('tpl_b');

    const winnerNotInVariations: NotifuseBroadcast = {
      id: 'bc-win-only',
      name: 'Winner only',
      status: 'processed',
      enqueued_count: 10,
      created_at: '2026-12-01T10:00:00Z',
      winning_template: 'tpl_win',
      test_settings: { enabled: false, variations: [] },
    };
    expect(extractBroadcastVariations(winnerNotInVariations)).toEqual([
      { variationName: 'tpl_win', templateId: 'tpl_win', isWinner: true },
    ]);
    expect(resolveDefaultBroadcastTemplateId(winnerNotInVariations)).toBe('tpl_win');

    const firstVariationOnly: NotifuseBroadcast = {
      id: 'bc-single',
      name: 'Single',
      status: 'processed',
      enqueued_count: 10,
      created_at: '2026-12-01T10:00:00Z',
      test_settings: {
        enabled: false,
        variations: [{ template_id: 'tpl_only' }],
      },
    };
    expect(extractBroadcastVariations(firstVariationOnly)).toEqual([
      { variationName: 'tpl_only', templateId: 'tpl_only', isWinner: false },
    ]);
    expect(resolveDefaultBroadcastTemplateId(firstVariationOnly)).toBe('tpl_only');

    const noTemplateBroadcast: NotifuseBroadcast = {
      id: 'bc-empty',
      name: 'Empty',
      status: 'draft',
      enqueued_count: 0,
      created_at: '2026-12-01T10:00:00Z',
    };
    expect(resolveDefaultBroadcastTemplateId(noTemplateBroadcast)).toBeNull();
  });

  it('lists selectable template languages only when email translations exist', () => {
    const singleLangTemplate: NotifuseTemplate = {
      id: 'single',
      name: 'Single',
      email: { editor_mode: 'code', mjml_source: '<mjml></mjml>' },
    };
    expect(listAvailableTemplateLanguages(singleLangTemplate, 'en')).toEqual([]);

    const multiLangTemplate: NotifuseTemplate = {
      ...makeTemplate(),
      translations: {
        ...makeTemplate().translations,
        de: { email: { editor_mode: 'code', mjml_source: '<mjml></mjml>' } },
        en: { email: { editor_mode: 'code', mjml_source: '<mjml></mjml>' } },
        es: { email: null },
      },
    };
    expect(listAvailableTemplateLanguages(multiLangTemplate, 'en')).toEqual([
      { code: 'en', isDefault: true },
      { code: 'de', isDefault: false },
      { code: 'fr', isDefault: false },
    ]);
    expect(listAvailableTemplateLanguages(makeTemplate(), '')).toEqual([
      { code: '', isDefault: true },
      { code: 'fr', isDefault: false },
    ]);
  });

  it('builds a safe template preview compile payload from template test_data with tracking disabled', () => {
    const template = makeTemplate();
    const res = buildCompileTemplatePayloadFromTemplate({
      workspaceId: 'ws1',
      email: template.email ?? undefined,
      testData: {
        contact: { first_name: 'Alice' },
        tracking_opens_url: 'https://track.example.com/live-pixel',
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.payload.workspace_id).toBe('ws1');
    expect(res.payload.message_id).toBe('preview');
    expect(res.payload.subject).toBe('Welcome {{ contact.first_name }}');
    expect(res.payload.subject_preview).toBe('Base preheader');
    expect(res.payload.subject_preview_override).toBe('Base preheader');
    expect(res.payload.test_data).toEqual({
      contact: { first_name: 'Alice' },
      tracking_opens_url: '',
    });
    expect(res.payload.tracking_settings.enable_tracking).toBe(false);

    const noDataRes = buildCompileTemplatePayloadFromTemplate({
      workspaceId: 'ws1',
      email: template.email ?? undefined,
      testData: null,
    });
    expect(noDataRes.ok).toBe(true);
    if (noDataRes.ok) {
      expect(noDataRes.payload.test_data).toEqual({ tracking_opens_url: '' });
    }
  });
});
