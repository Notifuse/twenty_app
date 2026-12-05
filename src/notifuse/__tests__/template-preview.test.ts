import { describe, expect, it } from 'vitest';

import {
  buildCompileTemplatePayload,
  extractMessageLanguage,
  isMessageErasedForPreview,
  MAX_COMPILE_TEMPLATE_REQUEST_BYTES,
  resolveEmailTemplate,
} from 'src/notifuse/template-preview';
import {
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
});
