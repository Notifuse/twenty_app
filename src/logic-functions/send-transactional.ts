import {
  HttpRouteError,
  resolveAuthorizedPerson,
  type PersonCoreClientLike,
} from 'src/auth/authorize';
import { NotifuseClient } from 'src/notifuse/client';
import {
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import { triggerCoalescedTimelineRefresh } from 'src/workflow-actions/timeline-refresh';
import type { RoutePayload } from 'twenty-sdk/logic-function';

export interface SendEmailRequestBody {
  personId?: unknown;
  notificationId?: unknown;
  requestId?: unknown;
  data?: unknown;
}

export interface SendEmailDeps {
  env: Record<string, string | undefined>;
  coreClient?: PersonCoreClientLike;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
  triggerTimelineRefresh?: () => Promise<void>;
}

const SAFE_ID_REGEX = /^[A-Za-z0-9_.-]{1,128}$/;

export const sendTransactionalForAuthorizedPerson = async (
  event: RoutePayload,
  deps: SendEmailDeps = { env: process.env },
) => {
  const body = (event.body ?? {}) as SendEmailRequestBody;
  const person = await resolveAuthorizedPerson(
    event,
    body.personId,
    deps.coreClient,
  );

  if (!person.email) {
    throw new HttpRouteError(400, 'This person has no primary email address');
  }

  if (
    typeof body.notificationId !== 'string' ||
    !body.notificationId.trim() ||
    body.notificationId.trim().length > 128
  ) {
    throw new HttpRouteError(400, 'A valid notificationId is required');
  }
  const notificationId = body.notificationId.trim();

  if (typeof body.requestId !== 'string' || !SAFE_ID_REGEX.test(body.requestId.trim())) {
    throw new HttpRouteError(400, 'A valid requestId is required');
  }
  const requestId = body.requestId.trim();

  let data: Record<string, unknown> = {};
  if (body.data !== undefined && body.data !== null) {
    if (typeof body.data !== 'object' || Array.isArray(body.data)) {
      throw new HttpRouteError(400, 'data must be a JSON object');
    }
    data = body.data as Record<string, unknown>;
  }

  const configResult = readNotifuseConfig(deps.env);
  if (!configResult.configured) {
    throw new HttpRouteError(400, 'Notifuse is not configured');
  }

  const client = deps.createClient
    ? deps.createClient(configResult.config)
    : new NotifuseClient(configResult.config);

  const externalId = `twenty-${person.id}-${notificationId}-${requestId}`.slice(0, 255);

  const result = await client.sendTransactional({
    notificationId,
    externalId,
    email: person.email,
    data,
  });

  await triggerCoalescedTimelineRefresh(deps.env, {
    triggerTimelineRefresh: deps.triggerTimelineRefresh,
  });

  return {
    messageId: result.messageId,
    success: result.success,
    recipientEmail: person.email,
  };
};
