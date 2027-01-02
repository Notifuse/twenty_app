import {
  type NotifuseBroadcast,
  type NotifuseCompileTemplateRequest,
  type NotifuseEmailTemplate,
  type NotifuseRawMessageHistory,
  type NotifuseTemplate,
} from 'src/notifuse/types';
import { REDACTED_CONTACT_EMAIL } from 'src/sync/timeline-sync-handlers';

// Notifuse enforces maxTemplateRequestBytes = 1 << 20 (1,048,576 bytes).
// Leave headroom for JSON envelope overhead.
export const MAX_COMPILE_TEMPLATE_REQUEST_BYTES = 1_000_000;

export interface ResolvedMessageLanguage {
  /** True when message_data.metadata.rendered_language was recorded explicitly (even as ""). */
  explicit: boolean;
  /** Language code (or "" when explicit base language, or undefined when unknown). */
  language: string | undefined;
}

/** Notifuse 47 stores the content of an email when it sends it, and nothing before. */
export const isMessageNeverRendered = (
  message: NotifuseRawMessageHistory,
): boolean =>
  !!message.status &&
  !message.sent_at &&
  Object.keys(message.message_data?.data ?? {}).length === 0;

export const isMessageErasedForPreview = (
  message: NotifuseRawMessageHistory,
): boolean => {
  if (message.contact_email?.trim().toUpperCase() === REDACTED_CONTACT_EMAIL) {
    return true;
  }
  if (isMessageNeverRendered(message)) return false;
  const data = message.message_data?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return true;
  }
  return Object.keys(data).length === 0;
};

/**
 * Resolves the language used at send time with exact Notifuse parity
 * (see web_version_service.go and console/src/components/logs/messageTemplate.ts):
 * - When `metadata.rendered_language` is present as a string (even `""`), honor it
 *   directly: `""` means the base `template.email` was rendered, never a translation.
 * - Otherwise fall back to `data.contact.language`.
 */
export const extractMessageLanguage = (
  message: NotifuseRawMessageHistory,
): ResolvedMessageLanguage => {
  const metadata = message.message_data?.metadata;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const rendered = metadata.rendered_language;
    if (typeof rendered === 'string') {
      return {
        explicit: true,
        language: rendered.trim(),
      };
    }
  }

  const data = message.message_data?.data;
  const contact =
    data && typeof data === 'object' && !Array.isArray(data)
      ? data.contact
      : undefined;
  if (contact && typeof contact === 'object' && !Array.isArray(contact)) {
    const lang = (contact as Record<string, unknown>).language;
    if (typeof lang === 'string' && lang.trim()) {
      return {
        explicit: false,
        language: lang.trim(),
      };
    }
  }

  return {
    explicit: false,
    language: undefined,
  };
};

/**
 * Picks the exact EmailTemplate variant rendered at send time, inheriting
 * sender_id and reply_to from the base template when a translation omits them.
 */
export const resolveEmailTemplate = (
  template: NotifuseTemplate,
  languageResolution: ResolvedMessageLanguage,
  defaultLanguage: string,
): NotifuseEmailTemplate | undefined => {
  const baseEmail = template.email ?? undefined;
  if (!baseEmail) return undefined;

  const lang = languageResolution.language;
  if (languageResolution.explicit) {
    if (!lang) {
      return baseEmail;
    }
    const translated = template.translations?.[lang]?.email ?? undefined;
    if (!translated) return baseEmail;
    return {
      ...translated,
      sender_id: translated.sender_id || baseEmail.sender_id,
      reply_to: translated.reply_to || baseEmail.reply_to,
    };
  }

  if (!lang || (defaultLanguage && lang === defaultLanguage)) {
    return baseEmail;
  }

  const translated = template.translations?.[lang]?.email ?? undefined;
  if (!translated) return baseEmail;

  return {
    ...translated,
    sender_id: translated.sender_id || baseEmail.sender_id,
    reply_to: translated.reply_to || baseEmail.reply_to,
  };
};

export interface BroadcastTemplateVariation {
  variationName: string;
  templateId: string;
  isWinner: boolean;
}

export interface AvailableTemplateLanguage {
  code: string;
  isDefault: boolean;
}

/**
 * Extracts deduplicated email template variations from a Notifuse broadcast,
 * including its winning_template if present.
 */
export const extractBroadcastVariations = (
  broadcast: NotifuseBroadcast,
): BroadcastTemplateVariation[] => {
  const winner = broadcast.winning_template?.trim() || '';
  const seen = new Set<string>();
  const variations: BroadcastTemplateVariation[] = [];

  for (const variation of broadcast.test_settings?.variations ?? []) {
    const templateId = variation.template_id?.trim() || '';
    if (!templateId || seen.has(templateId)) continue;
    seen.add(templateId);
    variations.push({
      variationName: variation.variation_name?.trim() || templateId,
      templateId,
      isWinner: winner !== '' && winner === templateId,
    });
  }

  if (winner && !seen.has(winner)) {
    variations.unshift({
      variationName: winner,
      templateId: winner,
      isWinner: true,
    });
  }

  return variations;
};

/**
 * Resolves the default template ID to preview for a broadcast:
 * winning_template takes precedence, otherwise the first configured variation.
 */
export const resolveDefaultBroadcastTemplateId = (
  broadcast: NotifuseBroadcast,
): string | null => {
  const winner = broadcast.winning_template?.trim();
  if (winner) return winner;
  const variations = extractBroadcastVariations(broadcast);
  return variations[0]?.templateId ?? null;
};

/**
 * Lists selectable email languages for a template preview.
 * Returns an empty list when the template has no email translations so single-language
 * templates do not display a redundant language switcher.
 */
export const listAvailableTemplateLanguages = (
  template: NotifuseTemplate,
  defaultLanguage: string,
): AvailableTemplateLanguage[] => {
  const normalizedDefault = defaultLanguage.trim();
  const translationCodes = Object.entries(template.translations ?? {})
    .filter(
      ([lang, translation]) =>
        lang.trim().length > 0 &&
        lang.trim() !== normalizedDefault &&
        Boolean(translation?.email),
    )
    .map(([lang]) => lang.trim())
    .sort((a, b) => a.localeCompare(b));

  if (translationCodes.length === 0) {
    return [];
  }

  return [
    { code: normalizedDefault, isDefault: true },
    ...translationCodes.map((code) => ({ code, isDefault: false })),
  ];
};

export type BuildCompilePayloadResult =
  | { ok: true; payload: NotifuseCompileTemplateRequest }
  | { ok: false; reason: 'missing_content' | 'invalid_tree' | 'too_large' };

const buildCompilePayloadCore = (params: {
  workspaceId: string;
  email: NotifuseEmailTemplate | undefined;
  rawData: Record<string, unknown>;
  subjectOverride?: string;
  subjectPreviewOverride?: string;
}): BuildCompilePayloadResult => {
  const { workspaceId, email, rawData, subjectOverride, subjectPreviewOverride } = params;
  if (!email) {
    return { ok: false, reason: 'missing_content' };
  }

  const isCodeMode = email.editor_mode === 'code';

  // Always blank the live open-tracking pixel URL so previewing never records an open.
  const testData: Record<string, unknown> = {
    ...rawData,
    tracking_opens_url: '',
  };

  const subject = subjectOverride || email.subject || undefined;
  const subjectPreview =
    subjectPreviewOverride || email.subject_preview?.trim() || undefined;
  const customText = email.text?.trim() ? email.text : undefined;

  const payload: NotifuseCompileTemplateRequest = {
    workspace_id: workspaceId,
    message_id: 'preview',
    ...(subject !== undefined ? { subject } : {}),
    ...(subjectPreview !== undefined
      ? {
          subject_preview: subjectPreview,
          subject_preview_override: subjectPreview,
        }
      : {}),
    ...(customText !== undefined ? { text: customText } : {}),
    test_data: testData,
    tracking_settings: {
      enable_tracking: false,
      workspace_id: workspaceId,
      message_id: 'preview',
    },
  };

  if (isCodeMode) {
    if (!email.mjml_source || !email.mjml_source.trim()) {
      return { ok: false, reason: 'missing_content' };
    }
    payload.mjml_source = email.mjml_source;
  } else {
    let tree: unknown = email.visual_editor_tree;
    if (typeof tree === 'string') {
      try {
        tree = JSON.parse(tree);
      } catch {
        return { ok: false, reason: 'invalid_tree' };
      }
    }
    if (!tree || typeof tree !== 'object' || Array.isArray(tree)) {
      return { ok: false, reason: 'invalid_tree' };
    }
    payload.visual_editor_tree = tree as Record<string, unknown>;
  }

  const serializedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (serializedBytes > MAX_COMPILE_TEMPLATE_REQUEST_BYTES) {
    return { ok: false, reason: 'too_large' };
  }

  return { ok: true, payload };
};

export const buildCompileTemplatePayload = (params: {
  workspaceId: string;
  email: NotifuseEmailTemplate | undefined;
  message: NotifuseRawMessageHistory;
}): BuildCompilePayloadResult => {
  const { workspaceId, email, message } = params;
  const rawData =
    message.message_data?.data &&
    typeof message.message_data.data === 'object' &&
    !Array.isArray(message.message_data.data)
      ? message.message_data.data
      : {};

  return buildCompilePayloadCore({
    workspaceId,
    email,
    rawData,
    subjectOverride: message.channel_options?.subject?.trim() || undefined,
    subjectPreviewOverride:
      message.channel_options?.subject_preview?.trim() || undefined,
  });
};

export const buildCompileTemplatePayloadFromTemplate = (params: {
  workspaceId: string;
  email: NotifuseEmailTemplate | undefined;
  testData?: Record<string, unknown> | null;
}): BuildCompilePayloadResult => {
  const { workspaceId, email, testData } = params;
  const rawData =
    testData && typeof testData === 'object' && !Array.isArray(testData)
      ? testData
      : {};

  return buildCompilePayloadCore({
    workspaceId,
    email,
    rawData,
  });
};
