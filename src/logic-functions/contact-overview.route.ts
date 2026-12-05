import { defineLogicFunction } from 'twenty-sdk/define';
import type { RoutePayload } from 'twenty-sdk/logic-function';

import {
  resolveAuthorizedPerson,
  toErrorResponse,
  type PersonCoreClientLike,
} from 'src/auth/authorize';
import { CONTACT_OVERVIEW_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  NotifuseApiError,
  NotifuseClient,
  projectMessageSummary,
} from 'src/notifuse/client';
import {
  buildConsoleContactUrl,
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import {
  buildMessageTemplateLookupKey,
  resolveMessageDisplayTitle,
  resolveTemplatesForMessages,
} from 'src/notifuse/template-metadata-cache';
import {
  type NotifuseContactVisitsResponse,
  type NotifuseMessageSummary,
  type NotifuseRawMessageHistory,
} from 'src/notifuse/types';

import {
  resolvePreviewFrontComponentId,
} from 'src/sync/twenty-reader';

export interface ContactOverviewDeps {
  env: Record<string, string | undefined>;
  coreClient?: PersonCoreClientLike;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
  resolvePreviewFrontComponentId?: () => Promise<string | null>;
}

export const handleContactOverviewRoute = async (
  event: RoutePayload,
  deps: ContactOverviewDeps = { env: process.env },
) => {
  try {
    const body = (event.body ?? {}) as { personId?: unknown };
    const person = await resolveAuthorizedPerson(
      event,
      body.personId,
      deps.coreClient,
    );

    const configResult = readNotifuseConfig(deps.env);
    if (!configResult.configured) {
      return {
        configured: false,
        personEmail: person.email,
      };
    }

    if (!person.email) {
      return {
        configured: true,
        personEmail: null,
        consoleContactUrl: null,
        contact: null,
        lists: [],
        messages: [],
        messagesError: null,
        visits: null,
        visitsError: null,
      };
    }

    const client = deps.createClient
      ? deps.createClient(configResult.config)
      : new NotifuseClient(configResult.config);

    const contact = await client.getContactByEmail(person.email);
    const consoleContactUrl = buildConsoleContactUrl(
      configResult.config.consoleUrl,
      configResult.config.workspaceId,
      person.email,
    );

    if (!contact) {
      return {
        configured: true,
        personEmail: person.email,
        consoleContactUrl,
        contact: null,
        lists: [],
        messages: [],
        messagesError: null,
        visits: null,
        visitsError: null,
      };
    }

    const resolvePreviewId =
      deps.resolvePreviewFrontComponentId ??
      (() => resolvePreviewFrontComponentId(deps.env));

    const useRawMessages = typeof client.listContactMessagesRaw === 'function';
    const [messagesRes, visitsRes, previewFrontComponentId] = await Promise.all([
      Promise.allSettled([
        useRawMessages
          ? client.listContactMessagesRaw(person.email, 10)
          : client.listContactMessages(person.email, 10),
      ]).then(([r]) => r),
      Promise.allSettled([client.getContactVisits(person.email, 10)]).then(
        ([r]) => r,
      ),
      resolvePreviewId().catch(() => null),
    ]);

    let messages: NotifuseMessageSummary[] = [];
    let messagesError: string | null = null;
    if (messagesRes.status === 'fulfilled') {
      if (useRawMessages) {
        const rawMessages = messagesRes.value as NotifuseRawMessageHistory[];
        if (
          rawMessages.length > 0 &&
          typeof client.getTemplateVersion === 'function' &&
          typeof client.getWorkspaceDefaultLanguage === 'function'
        ) {
          const { templatesByKey, defaultLanguage } =
            await resolveTemplatesForMessages(
              client,
              configResult.config,
              rawMessages,
            );
          messages = rawMessages.map((raw) => {
            const summary = projectMessageSummary(raw);
            const lookupKey = buildMessageTemplateLookupKey(raw);
            const template = lookupKey
              ? (templatesByKey.get(lookupKey) ?? null)
              : null;
            const resolved = resolveMessageDisplayTitle(
              raw,
              template,
              defaultLanguage,
            );
            return {
              ...summary,
              subject: resolved.displaySubject || summary.subject,
              templateName: resolved.templateName,
              titleSource: resolved.titleSource,
            };
          });
        } else {
          messages = rawMessages.map(projectMessageSummary);
        }
      } else {
        messages = messagesRes.value as NotifuseMessageSummary[];
      }
    } else {
      const err = messagesRes.reason;
      if (err instanceof NotifuseApiError && (err.status === 403 || err.status === 404)) {
        messagesError =
          err.status === 403 ? 'permission_denied' : 'endpoint_unavailable';
      } else {
        messagesError = 'unavailable';
      }
    }

    let visits: NotifuseContactVisitsResponse | null = null;
    let visitsError: string | null = null;
    if (visitsRes.status === 'fulfilled') {
      visits = visitsRes.value;
    } else {
      const err = visitsRes.reason;
      if (err instanceof NotifuseApiError) {
        if (err.status === 400 && /not enabled/i.test(err.message)) {
          visitsError = 'disabled';
        } else if (err.status === 403) {
          visitsError = 'permission_denied';
        } else if (err.status === 404) {
          visitsError = 'endpoint_unavailable';
        } else {
          visitsError = 'unavailable';
        }
      } else {
        visitsError = 'unavailable';
      }
    }

    const lists = (contact.contact_lists ?? []).map((membership) => ({
      listId: membership.list_id,
      listName: membership.list_name || membership.list_id,
      status: membership.status,
      updatedAt: membership.updated_at ?? membership.created_at ?? null,
    }));

    return {
      configured: true,
      personEmail: person.email,
      consoleContactUrl,
      contact: {
        email: contact.email,
        externalId: contact.external_id ?? null,
        firstName: contact.first_name ?? null,
        lastName: contact.last_name ?? null,
      },
      lists,
      messages,
      messagesError,
      visits,
      visitsError,
      previewFrontComponentId,
    };
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: CONTACT_OVERVIEW_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-contact-overview-route',
  description:
    'Reads live Notifuse lists, recent emails, and site visits for an authorized Person',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleContactOverviewRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/contact-overview',
    httpMethod: 'POST',
    isAuthRequired: true,
  },
});
