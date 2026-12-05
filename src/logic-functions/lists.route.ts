import { defineLogicFunction } from 'twenty-sdk/define';
import type { RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertAuthenticatedUser,
  toErrorResponse,
} from 'src/auth/authorize';
import { LISTS_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseClient } from 'src/notifuse/client';
import {
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';

export interface ListsRouteDeps {
  env: Record<string, string | undefined>;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
}

export const handleListsRoute = async (
  event: RoutePayload,
  deps: ListsRouteDeps = { env: process.env },
) => {
  try {
    assertAuthenticatedUser(event);

    const configResult = readNotifuseConfig(deps.env);
    if (!configResult.configured) {
      return { configured: false, lists: [] };
    }

    const client = deps.createClient
      ? deps.createClient(configResult.config)
      : new NotifuseClient(configResult.config);
    const lists = await client.listLists(false);

    return {
      configured: true,
      lists: lists.map((list) => ({
        id: list.id,
        name: list.name,
        isDoubleOptin: list.is_double_optin,
        isPublic: list.is_public,
        description: list.description ?? '',
      })),
    };
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: LISTS_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-lists-route',
  description: 'Lists available Notifuse mailing lists for the workspace',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleListsRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/lists',
    httpMethod: 'GET',
    isAuthRequired: true,
  },
});
