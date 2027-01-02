import { defineLogicFunction } from 'twenty-sdk/define';
import { type RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertAuthenticatedUser,
  HttpRouteError,
  resolveAuthorizedPerson,
  toErrorResponse,
  type PersonCoreClientLike,
} from 'src/auth/authorize';
import { TIMELINE_ACTIVITY_DETAIL_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  deriveMessageStatus,
  messageSentAt,
  NotifuseClient,
} from 'src/notifuse/client';
import {
  buildConsoleContactUrl,
  buildConsoleWorkspaceUrl,
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import {
  buildMessageTemplateLookupKey,
  resolveMessageDisplayTitle,
  resolveTemplatesForMessages,
} from 'src/notifuse/template-metadata-cache';
import { isMessageErasedForPreview } from 'src/notifuse/template-preview';
import {
  type NotifuseMessageDisplayStatus,
  type NotifuseMessageOrigin,
  type NotifuseMessageTitleSource,
} from 'src/notifuse/types';
import {
  EVENT_KIND_BY_TIMELINE_ACTIVITY_TYPE_UID,
  type TimelineEmailEventKind,
} from 'src/sync/timeline-config-schema';
import {
  computeEndpointKeyHash,
  REDACTED_CONTACT_EMAIL,
} from 'src/sync/timeline-sync-handlers';
import {
  DefaultTwentySyncReader,
  resolvePreviewFrontComponentId,
  type TimelineActivityDetailRecord,
} from 'src/sync/twenty-reader';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TimelineDetailLiveState =
  | 'live'
  | 'erased'
  | 'purged'
  | 'different_workspace'
  | 'not_configured'
  | 'unavailable';

export interface TimelineActivityDetailResponse {
  id: string;
  personId: string;
  eventKind: TimelineEmailEventKind;
  origin: NotifuseMessageOrigin;
  happensAt: string | null;
  messageId: string | null;
  detailsState: TimelineDetailLiveState;
  subject: string | null;
  templateId: string | null;
  templateName: string | null;
  titleSource: NotifuseMessageTitleSource | null;
  listId: string | null;
  currentStatus: NotifuseMessageDisplayStatus | null;
  statusInfo: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  openedAt: string | null;
  clickedAt: string | null;
  bouncedAt: string | null;
  complainedAt: string | null;
  unsubscribedAt: string | null;
  failedAt: string | null;
  consoleUrl: string | null;
  previewFrontComponentId: string | null;
}

export interface TimelineActivityDetailRouteDeps {
  env: Record<string, string | undefined>;
  fetchTimelineActivityById?: (
    id: string,
  ) => Promise<TimelineActivityDetailRecord | null>;
  coreClient?: PersonCoreClientLike;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
  resolvePreviewFrontComponentId?: () => Promise<string | null>;
}

const VALID_ORIGINS = new Set<NotifuseMessageOrigin>([
  'transactional',
  'automation',
  'broadcast',
  'other',
]);

export const handleTimelineActivityDetailRoute = async (
  event: RoutePayload,
  deps: TimelineActivityDetailRouteDeps = { env: process.env },
): Promise<TimelineActivityDetailResponse | ReturnType<typeof toErrorResponse>> => {
  try {
    assertAuthenticatedUser(event);

    const rawId = event.queryStringParameters?.id;
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || !UUID_REGEX.test(id)) {
      throw new HttpRouteError(400, 'A valid timeline activity id is required');
    }

    const fetchActivity =
      deps.fetchTimelineActivityById ??
      ((activityId: string) =>
        new DefaultTwentySyncReader().fetchTimelineActivityById(activityId));

    const activity = await fetchActivity(id);
    if (!activity || !activity.targetPersonId) {
      throw new HttpRouteError(404, 'Timeline activity not found');
    }

    const typeUid = activity.timelineActivityTypeSnapshot?.universalIdentifier ?? '';
    const eventKind = EVENT_KIND_BY_TIMELINE_ACTIVITY_TYPE_UID[typeUid];
    if (!eventKind) {
      throw new HttpRouteError(404, 'Timeline activity not found');
    }

    // Delegated Person RBAC check: caller must have read permission on targetPersonId.
    const person = await resolveAuthorizedPerson(
      event,
      activity.targetPersonId,
      deps.coreClient,
    );

    const props =
      activity.properties && typeof activity.properties === 'object'
        ? activity.properties
        : {};
    const messageId =
      typeof props.messageId === 'string' && props.messageId.trim()
        ? props.messageId.trim()
        : null;
    const rawOrigin = typeof props.origin === 'string' ? props.origin : 'other';
    const origin: NotifuseMessageOrigin = VALID_ORIGINS.has(
      rawOrigin as NotifuseMessageOrigin,
    )
      ? (rawOrigin as NotifuseMessageOrigin)
      : 'other';
    const propEndpointHash =
      typeof props.endpointKeyHash === 'string' && props.endpointKeyHash.trim()
        ? props.endpointKeyHash.trim()
        : null;

    const base: TimelineActivityDetailResponse = {
      id: activity.id,
      personId: activity.targetPersonId,
      eventKind,
      origin,
      happensAt: activity.happensAt ?? null,
      messageId,
      detailsState: 'unavailable',
      subject: null,
      templateId: null,
      templateName: null,
      titleSource: null,
      listId: null,
      currentStatus: null,
      statusInfo: null,
      sentAt: null,
      deliveredAt: null,
      openedAt: null,
      clickedAt: null,
      bouncedAt: null,
      complainedAt: null,
      unsubscribedAt: null,
      failedAt: null,
      consoleUrl: null,
      previewFrontComponentId: null,
    };

    const configResult = readNotifuseConfig(deps.env);
    if (!configResult.configured) {
      return { ...base, detailsState: 'not_configured' };
    }

    const currentEndpointHash = computeEndpointKeyHash(
      configResult.config.apiUrl,
      configResult.config.workspaceId,
    );
    if (propEndpointHash && propEndpointHash !== currentEndpointHash) {
      return { ...base, detailsState: 'different_workspace' };
    }

    if (!messageId) {
      return { ...base, detailsState: 'unavailable' };
    }

    const client = deps.createClient
      ? deps.createClient(configResult.config)
      : new NotifuseClient(configResult.config);

    const resolvePreviewId =
      deps.resolvePreviewFrontComponentId ??
      (() => resolvePreviewFrontComponentId(deps.env));

    try {
      const [msg, previewFrontComponentId] = await Promise.all([
        client.getMessageById(messageId),
        resolvePreviewId().catch(() => null),
      ]);
      if (!msg) {
        return { ...base, detailsState: 'purged' };
      }

      const isRedacted =
        msg.contact_email?.trim().toUpperCase() === REDACTED_CONTACT_EMAIL;
      if (isRedacted) {
        return { ...base, detailsState: 'erased' };
      }

      // Anti-IDOR: Twenty allows API updates to timelineActivity.properties, so
      // verify live message ownership against the authorized Person's email.
      const msgEmail = msg.contact_email?.trim().toLowerCase() ?? '';
      const personEmail = person.email?.trim().toLowerCase() ?? '';
      if (!personEmail || !msgEmail || msgEmail !== personEmail) {
        throw new HttpRouteError(404, 'Timeline activity not found');
      }

      if (msg.message_data !== undefined && isMessageErasedForPreview(msg)) {
        return { ...base, detailsState: 'erased' };
      }

      const showStatusInfo =
        eventKind === 'failed' ||
        eventKind === 'bounced' ||
        eventKind === 'complained';

      const consoleUrl = person.email
        ? buildConsoleContactUrl(
            configResult.config.consoleUrl,
            configResult.config.workspaceId,
            person.email,
          )
        : buildConsoleWorkspaceUrl(
            configResult.config.consoleUrl,
            configResult.config.workspaceId,
            'messages',
          );

      const rawSubject = msg.channel_options?.subject?.trim() || null;
      const rawTemplateId = msg.template_id?.trim() || null;
      let resolvedSubject: string | null = rawSubject;
      let resolvedTemplateName: string | null = null;
      let resolvedTitleSource: NotifuseMessageTitleSource | null = rawSubject
        ? 'message_subject'
        : rawTemplateId
          ? 'template_id'
          : null;

      if (
        rawTemplateId &&
        typeof client.getTemplateVersion === 'function' &&
        typeof client.getWorkspaceDefaultLanguage === 'function'
      ) {
        const { templatesByKey, defaultLanguage } =
          await resolveTemplatesForMessages(client, configResult.config, [msg]);
        const lookupKey = buildMessageTemplateLookupKey(msg);
        const template = lookupKey
          ? (templatesByKey.get(lookupKey) ?? null)
          : null;
        const resolved = resolveMessageDisplayTitle(
          msg,
          template,
          defaultLanguage,
        );
        resolvedSubject = resolved.displaySubject;
        resolvedTemplateName = resolved.templateName;
        resolvedTitleSource = resolved.titleSource;
      }

      return {
        ...base,
        detailsState: 'live',
        subject: resolvedSubject,
        templateId: rawTemplateId,
        templateName: resolvedTemplateName,
        titleSource: resolvedTitleSource,
        listId: msg.list_id?.trim() || null,
        currentStatus: deriveMessageStatus(msg),
        statusInfo: showStatusInfo ? msg.status_info?.trim() || null : null,
        sentAt: messageSentAt(msg),
        deliveredAt: msg.delivered_at ?? null,
        openedAt: msg.opened_at ?? null,
        clickedAt: msg.clicked_at ?? null,
        bouncedAt: msg.bounced_at ?? null,
        complainedAt: msg.complained_at ?? null,
        unsubscribedAt: msg.unsubscribed_at ?? null,
        failedAt: msg.failed_at ?? null,
        consoleUrl,
        previewFrontComponentId,
      };
    } catch (err) {
      if (err instanceof HttpRouteError) {
        throw err;
      }
      return { ...base, detailsState: 'unavailable' };
    }
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: TIMELINE_ACTIVITY_DETAIL_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-timeline-activity-detail-route',
  description:
    'Returns RBAC-verified live Notifuse email details for an expanded Notifuse timeline activity',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleTimelineActivityDetailRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/timeline-activity',
    httpMethod: 'GET',
    isAuthRequired: true,
  },
});
