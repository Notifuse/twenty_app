import { defineLogicFunction } from 'twenty-sdk/define';
import type { RoutePayload } from 'twenty-sdk/logic-function';

import { toErrorResponse } from 'src/auth/authorize';
import { SEND_EMAIL_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { sendTransactionalForAuthorizedPerson } from 'src/logic-functions/send-transactional';

const handler = async (event: RoutePayload) => {
  try {
    return await sendTransactionalForAuthorizedPerson(event);
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: SEND_EMAIL_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-send-email-route',
  description: 'Sends a Notifuse transactional email to an authorized Person',
  timeoutSeconds: 30,
  handler,
  httpRouteTriggerSettings: {
    path: '/notifuse/send-email',
    httpMethod: 'POST',
    isAuthRequired: true,
  },
});
