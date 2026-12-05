import { defineLogicFunction } from 'twenty-sdk/define';
import type { RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertAuthenticatedUser,
  toErrorResponse,
} from 'src/auth/authorize';
import { TRANSACTIONAL_LIST_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseClient } from 'src/notifuse/client';
import {
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';

export interface TransactionalListDeps {
  env: Record<string, string | undefined>;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
}

export const handleTransactionalListRoute = async (
  event: RoutePayload,
  deps: TransactionalListDeps = { env: process.env },
) => {
  try {
    assertAuthenticatedUser(event);

    const configResult = readNotifuseConfig(deps.env);
    if (!configResult.configured) {
      return { configured: false, notifications: [] };
    }

    const client = deps.createClient
      ? deps.createClient(configResult.config)
      : new NotifuseClient(configResult.config);
    const notifications = await client.listTransactional();

    return {
      configured: true,
      notifications: notifications.map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description ?? '',
      })),
    };
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: TRANSACTIONAL_LIST_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-transactional-list-route',
  description: 'Lists email-capable transactional notifications from Notifuse',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleTransactionalListRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/transactional',
    httpMethod: 'GET',
    isAuthRequired: true,
  },
});
