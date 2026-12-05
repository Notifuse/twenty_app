import { defineLogicFunction } from 'twenty-sdk/define';
import { type LogicFunctionExecutionContext } from 'twenty-sdk/logic-function';

import { WORKFLOW_SEND_TRANSACTIONAL_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseClient } from 'src/notifuse/client';
import { type NotifuseRuntimeConfig } from 'src/notifuse/config';
import { triggerCoalescedTimelineRefresh } from 'src/workflow-actions/timeline-refresh';
import {
  assertWorkflowActionsEnabled,
  buildNamespacedTransactionalExternalId,
  parseOptionalJsonObject,
  requireBoundedString,
  requireIdempotencyKey,
  requireNormalizedEmail,
  WORKFLOW_CLIENT_IMPORT_TIMEOUT_MS,
  WORKFLOW_CLIENT_TIMEOUT_MS,
} from 'src/workflow-actions/validation';

export interface WorkflowSendTransactionalInput {
  email?: unknown;
  notificationId?: unknown;
  externalId?: unknown;
  dataJson?: unknown;
}

export interface WorkflowSendTransactionalOutput {
  status: 'accepted';
  messageId?: string;
  recipientEmail: string;
  externalId: string;
}

export interface WorkflowSendTransactionalDeps {
  env: Record<string, string | undefined>;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
  triggerTimelineRefresh?: () => Promise<void>;
  timelineRefreshTimeoutMs?: number;
}

export const handleWorkflowSendTransactional = async (
  payload: WorkflowSendTransactionalInput,
  _context?: LogicFunctionExecutionContext,
  deps: WorkflowSendTransactionalDeps = { env: process.env },
): Promise<WorkflowSendTransactionalOutput> => {
  const config = assertWorkflowActionsEnabled(deps.env);

  const email = requireNormalizedEmail(payload?.email, 'email');
  const notificationId = requireBoundedString(
    payload?.notificationId,
    'notificationId',
    128,
  );
  const authorExternalId = requireIdempotencyKey(
    payload?.externalId,
    'externalId',
  );
  const parsedData = parseOptionalJsonObject(payload?.dataJson, 'dataJson');

  const namespacedExternalId = buildNamespacedTransactionalExternalId({
    notificationId,
    recipientEmail: email,
    authorExternalId,
  });

  const client = deps.createClient
    ? deps.createClient(config)
    : new NotifuseClient(config, {
        defaultTimeoutMs: WORKFLOW_CLIENT_TIMEOUT_MS,
        importTimeoutMs: WORKFLOW_CLIENT_IMPORT_TIMEOUT_MS,
      });

  const result = await client.sendTransactional({
    notificationId,
    externalId: namespacedExternalId,
    email,
    data: parsedData.present ? parsedData.value : {},
  });

  await triggerCoalescedTimelineRefresh(deps.env, {
    triggerTimelineRefresh: deps.triggerTimelineRefresh,
    timeoutMs: deps.timelineRefreshTimeoutMs,
  });

  return {
    status: 'accepted',
    ...(result.messageId ? { messageId: result.messageId } : {}),
    recipientEmail: email,
    externalId: namespacedExternalId,
  };
};

export default defineLogicFunction({
  universalIdentifier: WORKFLOW_SEND_TRANSACTIONAL_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-workflow-send-transactional',
  description:
    'Send a Notifuse transactional email template from a Twenty Workflow',
  timeoutSeconds: 30,
  handler: (
    payload: WorkflowSendTransactionalInput,
    context: LogicFunctionExecutionContext,
  ) => handleWorkflowSendTransactional(payload, context),
  workflowActionTriggerSettings: {
    label: 'Send Notifuse transactional email',
    icon: 'IconSend',
    inputSchema: [
      {
        type: 'object',
        properties: {
          email: {
            type: 'string',
            label: 'Recipient email (select email field from workflow picker)',
          },
          notificationId: {
            type: 'string',
            label:
              'Transactional notification ID (copy from Notifuse overview page)',
          },
          externalId: {
            type: 'string',
            label:
              'Idempotency key (required: bind a stable unique key per send, e.g. record ID + event)',
          },
          dataJson: {
            type: 'string',
            multiline: true,
            label: 'Template variables JSON (optional JSON object, max 32 KB)',
          },
        },
      },
    ],
    outputSchema: [
      {
        type: 'object',
        properties: {
          status: { type: 'string', label: 'Status (accepted)' },
          messageId: { type: 'string', label: 'Message ID' },
          recipientEmail: { type: 'string', label: 'Recipient email' },
          externalId: { type: 'string', label: 'Namespaced external ID' },
        },
      },
    ],
  },
});
