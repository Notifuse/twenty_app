import { defineLogicFunction } from 'twenty-sdk/define';
import type { RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertWorkspaceAdmin,
  toErrorResponse,
  type AdminMetadataClientLike,
} from 'src/auth/authorize';
import { TWENTY_LISTS_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  DefaultTwentySyncReader,
  type TwentySyncReader,
} from 'src/sync/twenty-reader';

export interface TwentyListsRouteDeps {
  reader?: TwentySyncReader;
  metadataClient?: AdminMetadataClientLike;
}

export const handleTwentyListsRoute = async (
  event: RoutePayload,
  deps: TwentyListsRouteDeps = {},
) => {
  try {
    await assertWorkspaceAdmin(event, deps.metadataClient);
    const reader = deps.reader ?? new DefaultTwentySyncReader();
    const lists = reader.listMessageLists ? await reader.listMessageLists() : [];
    return { lists };
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: TWENTY_LISTS_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-twenty-lists-route',
  description: 'Admin route listing Twenty mailing lists (messageList) for mapping',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleTwentyListsRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/twenty-lists',
    httpMethod: 'GET',
    isAuthRequired: true,
  },
});
