import { defineLogicFunction } from 'twenty-sdk/define';
import { type RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertAuthenticatedUser,
  HttpRouteError,
  resolveAuthorizedPerson,
  toErrorResponse,
  type PersonCoreClientLike,
} from 'src/auth/authorize';
import { EMAIL_PREVIEW_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  deriveMessageOrigin,
  deriveMessageStatus,
  NotifuseApiError,
  NotifuseClient,
} from 'src/notifuse/client';
import {
  buildConsoleContactUrl,
  buildConsoleWorkspaceUrl,
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import {
  EmailPreviewHtmlTooLargeError,
  sanitizeEmailPreviewHtml,
} from 'src/notifuse/email-preview-sanitizer';
import {
  buildCompileTemplatePayload,
  extractMessageLanguage,
  isMessageErasedForPreview,
  resolveEmailTemplate,
} from 'src/notifuse/template-preview';
import {
  type NotifuseMessageDisplayStatus,
  type NotifuseMessageOrigin,
  type NotifuseRawMessageHistory,
} from 'src/notifuse/types';
import { EVENT_KIND_BY_TIMELINE_ACTIVITY_TYPE_UID } from 'src/sync/timeline-config-schema';
import {
  computeEndpointKeyHash,
  REDACTED_CONTACT_EMAIL,
} from 'src/sync/timeline-sync-handlers';
import {
  DefaultTwentySyncReader,
  type TimelineActivityDetailRecord,
} from 'src/sync/twenty-reader';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MESSAGE_ID_REGEX = /^[\x21-\x7e]{1,128}$/;

export type EmailPreviewState =
  | 'ready'
  | 'erased'
  | 'purged'
  | 'permission_denied'
  | 'template_missing'
  | 'different_workspace'
  | 'not_configured'
  | 'unsupported_channel'
  | 'too_large'
  | 'compile_error'
  | 'unavailable';

export interface EmailPreviewResponse {
  previewState: EmailPreviewState;
  messageId: string | null;
  origin: NotifuseMessageOrigin | null;
  currentStatus: NotifuseMessageDisplayStatus | null;
  recipientEmail: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  openedAt: string | null;
  clickedAt: string | null;
  bouncedAt: string | null;
  complainedAt: string | null;
  unsubscribedAt: string | null;
  failedAt: string | null;
  statusInfo: string | null;
  templateId: string | null;
  templateName: string | null;
  templateVersion: number | null;
  templateVersionUnpinned: boolean;
  templateDeleted: boolean;
  language: string | null;
  subject: string | null;
  subjectPreview: string | null;
  html: string | null;
  text: string | null;
  compileError: string | null;
  consoleUrl: string | null;
}

export interface EmailPreviewRouteDeps {
  env: Record<string, string | undefined>;
  fetchTimelineActivityById?: (
    id: string,
  ) => Promise<TimelineActivityDetailRecord | null>;
  coreClient?: PersonCoreClientLike;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
}

const VALID_ORIGINS = new Set<NotifuseMessageOrigin>([
  'transactional',
  'automation',
  'broadcast',
  'other',
]);

const normalizeEmail = (value: string | null | undefined): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

const emptyPreviewResponse = (
  overrides: Partial<EmailPreviewResponse> = {},
): EmailPreviewResponse => ({
  previewState: 'unavailable',
  messageId: null,
  origin: null,
  currentStatus: null,
  recipientEmail: null,
  sentAt: null,
  deliveredAt: null,
  openedAt: null,
  clickedAt: null,
  bouncedAt: null,
  complainedAt: null,
  unsubscribedAt: null,
  failedAt: null,
  statusInfo: null,
  templateId: null,
  templateName: null,
  templateVersion: null,
  templateVersionUnpinned: false,
  templateDeleted: false,
  language: null,
  subject: null,
  subjectPreview: null,
  html: null,
  text: null,
  compileError: null,
  consoleUrl: null,
  ...overrides,
});

const buildMetadataFromMessage = (
  msg: NotifuseRawMessageHistory,
  consoleUrl: string | null,
): Partial<EmailPreviewResponse> => {
  const status = deriveMessageStatus(msg);
  const showStatusInfo =
    status === 'failed' || status === 'bounced' || status === 'complained';
  const isRedacted =
    msg.contact_email?.trim().toUpperCase() === REDACTED_CONTACT_EMAIL;

  return {
    messageId: msg.id,
    origin: deriveMessageOrigin(msg),
    currentStatus: status,
    recipientEmail: isRedacted ? null : msg.contact_email?.trim() || null,
    sentAt: msg.sent_at || msg.created_at || null,
    deliveredAt: msg.delivered_at ?? null,
    openedAt: msg.opened_at ?? null,
    clickedAt: msg.clicked_at ?? null,
    bouncedAt: msg.bounced_at ?? null,
    complainedAt: msg.complained_at ?? null,
    unsubscribedAt: msg.unsubscribed_at ?? null,
    failedAt: msg.failed_at ?? null,
    statusInfo: showStatusInfo ? msg.status_info?.trim() || null : null,
    templateId: msg.template_id?.trim() || null,
    templateVersion:
      typeof msg.template_version === 'number' && msg.template_version > 0
        ? msg.template_version
        : null,
    subject: msg.channel_options?.subject?.trim() || null,
    subjectPreview: msg.channel_options?.subject_preview?.trim() || null,
    consoleUrl,
  };
};

export const handleEmailPreviewRoute = async (
  event: RoutePayload,
  deps: EmailPreviewRouteDeps = { env: process.env },
): Promise<EmailPreviewResponse | ReturnType<typeof toErrorResponse>> => {
  try {
    assertAuthenticatedUser(event);

    const body = (event.body ?? {}) as {
      timelineActivityId?: unknown;
      personId?: unknown;
      messageId?: unknown;
    };

    const hasTimelineId =
      typeof body.timelineActivityId === 'string' &&
      body.timelineActivityId.trim().length > 0;
    const hasMessagePair =
      typeof body.personId === 'string' || typeof body.messageId === 'string';

    if (!hasTimelineId && !hasMessagePair) {
      throw new HttpRouteError(
        400,
        'Either timelineActivityId or (personId and messageId) is required',
      );
    }

    const configResult = readNotifuseConfig(deps.env);
    let mode: 'timeline' | 'message';
    let authorizedEmail: string | null = null;
    let targetMessageId: string | null = null;
    let fallbackOrigin: NotifuseMessageOrigin | null = null;

    if (hasTimelineId) {
      mode = 'timeline';
      const timelineActivityId = (body.timelineActivityId as string).trim();
      if (!UUID_REGEX.test(timelineActivityId)) {
        throw new HttpRouteError(400, 'A valid timelineActivityId is required');
      }

      const fetchActivity =
        deps.fetchTimelineActivityById ??
        ((activityId: string) =>
          new DefaultTwentySyncReader().fetchTimelineActivityById(activityId));

      const activity = await fetchActivity(timelineActivityId);
      if (!activity || !activity.targetPersonId) {
        throw new HttpRouteError(404, 'Timeline activity not found');
      }

      const typeUid =
        activity.timelineActivityTypeSnapshot?.universalIdentifier ?? '';
      if (!EVENT_KIND_BY_TIMELINE_ACTIVITY_TYPE_UID[typeUid]) {
        throw new HttpRouteError(404, 'Timeline activity not found');
      }

      const person = await resolveAuthorizedPerson(
        event,
        activity.targetPersonId,
        deps.coreClient,
      );
      authorizedEmail = person.email;

      const props =
        activity.properties && typeof activity.properties === 'object'
          ? activity.properties
          : {};
      targetMessageId =
        typeof props.messageId === 'string' && props.messageId.trim()
          ? props.messageId.trim()
          : null;
      const rawOrigin = typeof props.origin === 'string' ? props.origin : 'other';
      fallbackOrigin = VALID_ORIGINS.has(rawOrigin as NotifuseMessageOrigin)
        ? (rawOrigin as NotifuseMessageOrigin)
        : 'other';

      if (!configResult.configured) {
        return emptyPreviewResponse({
          previewState: 'not_configured',
          messageId: targetMessageId,
          origin: fallbackOrigin,
        });
      }

      const propEndpointHash =
        typeof props.endpointKeyHash === 'string' && props.endpointKeyHash.trim()
          ? props.endpointKeyHash.trim()
          : null;
      const currentEndpointHash = computeEndpointKeyHash(
        configResult.config.apiUrl,
        configResult.config.workspaceId,
      );
      if (propEndpointHash && propEndpointHash !== currentEndpointHash) {
        return emptyPreviewResponse({
          previewState: 'different_workspace',
          messageId: targetMessageId,
          origin: fallbackOrigin,
        });
      }

      if (!targetMessageId || !SAFE_MESSAGE_ID_REGEX.test(targetMessageId)) {
        return emptyPreviewResponse({
          previewState: 'unavailable',
          origin: fallbackOrigin,
        });
      }
    } else {
      mode = 'message';
      const person = await resolveAuthorizedPerson(
        event,
        body.personId,
        deps.coreClient,
      );
      authorizedEmail = person.email;

      const rawMessageId =
        typeof body.messageId === 'string' ? body.messageId.trim() : '';
      if (!rawMessageId || !SAFE_MESSAGE_ID_REGEX.test(rawMessageId)) {
        throw new HttpRouteError(400, 'A valid messageId is required');
      }
      targetMessageId = rawMessageId;

      if (!configResult.configured) {
        return emptyPreviewResponse({
          previewState: 'not_configured',
          messageId: targetMessageId,
        });
      }

      if (!authorizedEmail) {
        throw new HttpRouteError(404, 'Email message not found');
      }
    }

    const client = deps.createClient
      ? deps.createClient(configResult.config)
      : new NotifuseClient(configResult.config);

    let msg: NotifuseRawMessageHistory | null;
    try {
      msg = await client.getMessageById(targetMessageId);
    } catch (err) {
      if (err instanceof NotifuseApiError && err.status === 403) {
        return emptyPreviewResponse({
          previewState: 'permission_denied',
          messageId: targetMessageId,
          origin: fallbackOrigin,
        });
      }
      return emptyPreviewResponse({
        previewState: 'unavailable',
        messageId: targetMessageId,
        origin: fallbackOrigin,
      });
    }

    if (!msg) {
      if (mode === 'message') {
        throw new HttpRouteError(404, 'Email message not found');
      }
      return emptyPreviewResponse({
        previewState: 'purged',
        messageId: targetMessageId,
        origin: fallbackOrigin,
      });
    }

    const isRedactedEmail =
      msg.contact_email?.trim().toUpperCase() === REDACTED_CONTACT_EMAIL;

    // Anti-IDOR ownership verification for BOTH Timeline and Emailing-tab modes.
    // Because Twenty does not block API edits to timelineActivity.properties,
    // a non-redacted Notifuse message must match the authorized Person's email.
    if (isRedactedEmail) {
      if (mode === 'message') {
        throw new HttpRouteError(404, 'Email message not found');
      }
      return emptyPreviewResponse({
        previewState: 'erased',
        messageId: msg.id,
        origin: deriveMessageOrigin(msg),
        currentStatus: deriveMessageStatus(msg),
        sentAt: msg.sent_at || msg.created_at || null,
      });
    }

    const msgEmail = normalizeEmail(msg.contact_email);
    const personEmail = normalizeEmail(authorizedEmail);
    if (!personEmail || !msgEmail || msgEmail !== personEmail) {
      throw new HttpRouteError(404, 'Email message not found');
    }

    const consoleUrl = personEmail
      ? buildConsoleContactUrl(
          configResult.config.consoleUrl,
          configResult.config.workspaceId,
          personEmail,
        )
      : buildConsoleWorkspaceUrl(
          configResult.config.consoleUrl,
          configResult.config.workspaceId,
          'messages',
        );

    const metadata = buildMetadataFromMessage(msg, consoleUrl);

    if (isMessageErasedForPreview(msg)) {
      return emptyPreviewResponse({
        ...metadata,
        previewState: 'erased',
      });
    }

    if (msg.channel && msg.channel.trim().toLowerCase() !== 'email') {
      return emptyPreviewResponse({
        ...metadata,
        previewState: 'unsupported_channel',
      });
    }

    const templateId = msg.template_id?.trim() || '';
    if (!templateId) {
      return emptyPreviewResponse({
        ...metadata,
        previewState: 'template_missing',
      });
    }

    const pinnedVersion =
      typeof msg.template_version === 'number' &&
      Number.isInteger(msg.template_version) &&
      msg.template_version > 0
        ? msg.template_version
        : undefined;

    let template;
    let defaultLanguage = '';
    try {
      const [fetchedTemplate, fetchedDefaultLang] = await Promise.all([
        client.getTemplateVersion(templateId, pinnedVersion),
        client.getWorkspaceDefaultLanguage().catch(() => ''),
      ]);
      template = fetchedTemplate;
      defaultLanguage = fetchedDefaultLang;
    } catch (err) {
      if (err instanceof NotifuseApiError && err.status === 403) {
        return emptyPreviewResponse({
          ...metadata,
          previewState: 'permission_denied',
        });
      }
      return emptyPreviewResponse({
        ...metadata,
        previewState: 'unavailable',
      });
    }

    if (!template) {
      return emptyPreviewResponse({
        ...metadata,
        previewState: 'template_missing',
      });
    }

    const templateMeta: Partial<EmailPreviewResponse> = {
      ...metadata,
      templateName: template.name?.trim() || template.id,
      templateVersion:
        pinnedVersion ??
        (typeof template.version === 'number' && template.version > 0
          ? template.version
          : null),
      templateVersionUnpinned: pinnedVersion === undefined,
      templateDeleted: Boolean(template.deleted_at),
    };

    const languageResolution = extractMessageLanguage(msg);
    const displayLanguage = languageResolution.language || null;
    const emailTemplate = resolveEmailTemplate(
      template,
      languageResolution,
      defaultLanguage,
    );

    const compilePayloadResult = buildCompileTemplatePayload({
      workspaceId: configResult.config.workspaceId,
      email: emailTemplate,
      message: msg,
    });

    if (!compilePayloadResult.ok) {
      return emptyPreviewResponse({
        ...templateMeta,
        language: displayLanguage,
        previewState:
          compilePayloadResult.reason === 'too_large'
            ? 'too_large'
            : 'compile_error',
      });
    }

    let compiled;
    try {
      compiled = await client.compileTemplatePreview(compilePayloadResult.payload);
    } catch (err) {
      if (err instanceof NotifuseApiError) {
        if (err.status === 403) {
          return emptyPreviewResponse({
            ...templateMeta,
            language: displayLanguage,
            previewState: 'permission_denied',
          });
        }
        if (err.status === 413) {
          return emptyPreviewResponse({
            ...templateMeta,
            language: displayLanguage,
            previewState: 'too_large',
          });
        }
        if (err.status === 400) {
          return emptyPreviewResponse({
            ...templateMeta,
            language: displayLanguage,
            previewState: 'compile_error',
            compileError: err.message,
          });
        }
      }
      return emptyPreviewResponse({
        ...templateMeta,
        language: displayLanguage,
        previewState: 'unavailable',
      });
    }

    if (compiled.success === false || compiled.error || !compiled.html) {
      return emptyPreviewResponse({
        ...templateMeta,
        language: displayLanguage,
        previewState: 'compile_error',
        compileError: compiled.error?.message?.trim() || null,
      });
    }

    let safeHtml: string;
    try {
      safeHtml = sanitizeEmailPreviewHtml(compiled.html);
    } catch (err) {
      if (err instanceof EmailPreviewHtmlTooLargeError) {
        return emptyPreviewResponse({
          ...templateMeta,
          language: displayLanguage,
          previewState: 'too_large',
        });
      }
      throw err;
    }

    return emptyPreviewResponse({
      ...templateMeta,
      language: displayLanguage,
      previewState: 'ready',
      subject:
        compiled.subject?.trim() ||
        msg.channel_options?.subject?.trim() ||
        emailTemplate?.subject?.trim() ||
        null,
      subjectPreview:
        compiled.subject_preview?.trim() ||
        msg.channel_options?.subject_preview?.trim() ||
        emailTemplate?.subject_preview?.trim() ||
        null,
      html: safeHtml,
      text: compiled.text?.trim() ? compiled.text : null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: EMAIL_PREVIEW_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-email-preview-route',
  description:
    'Replays and sanitizes a sent Notifuse email for authorized Side Panel preview',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleEmailPreviewRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/email-preview',
    httpMethod: 'POST',
    isAuthRequired: true,
  },
});
