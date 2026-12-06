import { defineLogicFunction } from 'twenty-sdk/define';
import type { RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertPersonUpdatePermission,
  HttpRouteError,
  resolveAuthorizedPerson,
  toErrorResponse,
  type PersonCoreClientLike,
  type PersonUpdateMetadataClientLike,
} from 'src/auth/authorize';
import { UNSUBSCRIBE_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseClient } from 'src/notifuse/client';
import {
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';

export interface UnsubscribeDeps {
  env: Record<string, string | undefined>;
  coreClient?: PersonCoreClientLike;
  metadataClient?: PersonUpdateMetadataClientLike;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
}

export const handleUnsubscribeRoute = async (
  event: RoutePayload,
  deps: UnsubscribeDeps = { env: process.env },
) => {
  try {
    await assertPersonUpdatePermission(event, deps.metadataClient);

    const body = (event.body ?? {}) as {
      personId?: unknown;
      listIds?: unknown;
      all?: unknown;
    };
    const person = await resolveAuthorizedPerson(
      event,
      body.personId,
      deps.coreClient,
    );

    if (!person.email) {
      throw new HttpRouteError(400, 'This person has no primary email address');
    }

    const configResult = readNotifuseConfig(deps.env);
    if (!configResult.configured) {
      throw new HttpRouteError(400, 'Notifuse is not configured');
    }

    const client = deps.createClient
      ? deps.createClient(configResult.config)
      : new NotifuseClient(configResult.config);

    // Always re-read current memberships server-side to filter only eligible (active/pending) lists.
    const contact = await client.getContactByEmail(person.email);
    const eligibleListIds = new Set(
      (contact?.contact_lists ?? [])
        .filter((m) => m.status === 'active' || m.status === 'pending')
        .map((m) => m.list_id),
    );

    let targetIds: string[];
    if (body.all === true) {
      targetIds = Array.from(eligibleListIds);
    } else if (Array.isArray(body.listIds)) {
      targetIds = Array.from(
        new Set(
          body.listIds
            .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
            .map((id) => id.trim())
            .filter((id) => eligibleListIds.has(id)),
        ),
      );
    } else {
      throw new HttpRouteError(400, 'Specify listIds or all: true');
    }

    const results: Array<{
      listId: string;
      success: boolean;
      found: boolean;
      conflict?: boolean;
    }> = [];

    for (const listId of targetIds) {
      const res = await client.updateContactListStatus(
        person.email,
        listId,
        'unsubscribed',
      );
      results.push({ listId, ...res });
    }

    return {
      email: person.email,
      unsubscribedCount: results.filter((r) => r.success && r.found && !r.conflict)
        .length,
      results,
    };
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: UNSUBSCRIBE_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-unsubscribe-route',
  description: 'Unsubscribes an authorized Person from one or all active Notifuse lists',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleUnsubscribeRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/unsubscribe',
    httpMethod: 'POST',
    isAuthRequired: true,
  },
});
