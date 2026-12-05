import { defineLogicFunction } from 'twenty-sdk/define';
import { Response, type RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertWorkspaceAdmin,
  HttpRouteError,
  toErrorResponse,
  type AdminMetadataClientLike,
} from 'src/auth/authorize';
import { CREATE_NOTIFUSE_LIST_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseClient } from 'src/notifuse/client';
import {
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';

export interface CreateListRouteDeps {
  env: Record<string, string | undefined>;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
  metadataClient?: AdminMetadataClientLike;
}

export const handleCreateListRoute = async (
  event: RoutePayload,
  deps: CreateListRouteDeps = { env: process.env },
) => {
  try {
    await assertWorkspaceAdmin(event, deps.metadataClient);

    const configResult = readNotifuseConfig(deps.env);
    if (!configResult.configured) {
      throw new HttpRouteError(
        400,
        configResult.invalid ??
          `Notifuse is not configured (${configResult.missing.join(', ')})`,
      );
    }

    const body = (event.body ?? {}) as { name?: unknown; description?: unknown };
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      throw new HttpRouteError(400, 'List name is required');
    }
    const description =
      typeof body.description === 'string' ? body.description.trim() : undefined;

    const client = deps.createClient
      ? deps.createClient(configResult.config)
      : new NotifuseClient(configResult.config);

    const created = await client.createPrivateListFromName({ name, description });

    return new Response(
      {
        list: {
          id: created.id,
          name: created.name,
          isDoubleOptin: created.is_double_optin,
          isPublic: created.is_public,
          description: created.description ?? '',
        },
      },
      { status: 201 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: CREATE_NOTIFUSE_LIST_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-create-list-route',
  description: 'Admin route creating a private single opt-in list in Notifuse',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleCreateListRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/create-list',
    httpMethod: 'POST',
    isAuthRequired: true,
  },
});
