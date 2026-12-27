import { defineLogicFunction } from 'twenty-sdk/define';
import { enqueueJobs, kv, type RoutePayload } from 'twenty-sdk/logic-function';

import { toErrorResponse } from 'src/auth/authorize';
import { LIST_MEMBERSHIP_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  createDelegatedPeopleQuery,
  createDelegatedReader,
  handleListMembershipRoute,
} from 'src/logic-functions/list-membership.handler';

const handler = async (event: RoutePayload) => {
  try {
    return await handleListMembershipRoute(event, {
      env: process.env,
      querySelectedPeople: createDelegatedPeopleQuery(),
      reader: createDelegatedReader(),
      enqueueJobs,
      kv,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: LIST_MEMBERSHIP_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-list-membership-route',
  description:
    'Previews and updates Notifuse list membership for selected People or an entire filtered view',
  timeoutSeconds: 120,
  handler,
  httpRouteTriggerSettings: {
    path: '/notifuse/list-membership',
    httpMethod: 'POST',
    isAuthRequired: true,
  },
});
