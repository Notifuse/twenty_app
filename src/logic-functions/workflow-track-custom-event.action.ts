import { defineLogicFunction } from 'twenty-sdk/define';
import { type LogicFunctionExecutionContext } from 'twenty-sdk/logic-function';

import { WORKFLOW_TRACK_CUSTOM_EVENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseClient } from 'src/notifuse/client';
import { type NotifuseRuntimeConfig } from 'src/notifuse/config';
import {
  assertWorkflowActionsEnabled,
  GOAL_TYPES_REQUIRING_VALUE,
  parseOptionalFiniteNumber,
  parseOptionalGoalType,
  parseOptionalJsonObject,
  requireBoundedString,
  requireIdempotencyKey,
  requireNormalizedEmail,
  requireStrictRfc3339,
  WORKFLOW_CLIENT_IMPORT_TIMEOUT_MS,
  WORKFLOW_CLIENT_TIMEOUT_MS,
} from 'src/workflow-actions/validation';

export interface WorkflowTrackCustomEventInput {
  email?: unknown;
  eventName?: unknown;
  externalId?: unknown;
  occurredAt?: unknown;
  propertiesJson?: unknown;
  goalName?: unknown;
  goalType?: unknown;
  goalValue?: unknown;
}

export interface WorkflowTrackCustomEventOutput {
  status: 'accepted';
  eventName: string;
  recipientEmail: string;
  externalId: string;
  occurredAt: string;
}

export interface WorkflowTrackCustomEventDeps {
  env: Record<string, string | undefined>;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
}

export const handleWorkflowTrackCustomEvent = async (
  payload: WorkflowTrackCustomEventInput,
  _context?: LogicFunctionExecutionContext,
  deps: WorkflowTrackCustomEventDeps = { env: process.env },
): Promise<WorkflowTrackCustomEventOutput> => {
  const config = assertWorkflowActionsEnabled(deps.env);

  const email = requireNormalizedEmail(payload?.email, 'email');
  const eventName = requireBoundedString(payload?.eventName, 'eventName', 128);
  const externalId = requireIdempotencyKey(payload?.externalId, 'externalId');
  const occurredAt = requireStrictRfc3339(payload?.occurredAt, 'occurredAt');
  const parsedProperties = parseOptionalJsonObject(
    payload?.propertiesJson,
    'propertiesJson',
  );

  let goalName: string | undefined;
  if (
    payload?.goalName !== undefined &&
    payload?.goalName !== null &&
    !(typeof payload.goalName === 'string' && !payload.goalName.trim())
  ) {
    goalName = requireBoundedString(payload.goalName, 'goalName', 100);
  }

  const goalType = parseOptionalGoalType(payload?.goalType);
  const goalValue = parseOptionalFiniteNumber(payload?.goalValue, 'goalValue');

  if (goalType && GOAL_TYPES_REQUIRING_VALUE.has(goalType) && goalValue === undefined) {
    throw new Error(
      `goalValue is required when goalType is "${goalType}".`,
    );
  }

  const client = deps.createClient
    ? deps.createClient(config)
    : new NotifuseClient(config, {
        defaultTimeoutMs: WORKFLOW_CLIENT_TIMEOUT_MS,
        importTimeoutMs: WORKFLOW_CLIENT_IMPORT_TIMEOUT_MS,
      });

  const stored = await client.upsertCustomEvent({
    email,
    eventName,
    externalId,
    occurredAt,
    ...(parsedProperties.present ? { properties: parsedProperties.value } : {}),
    ...(goalName !== undefined ? { goalName } : {}),
    ...(goalType !== undefined ? { goalType } : {}),
    ...(goalValue !== undefined ? { goalValue } : {}),
  });

  return {
    status: 'accepted',
    eventName: stored?.event_name || eventName,
    recipientEmail: stored?.email || email,
    externalId: stored?.external_id || externalId,
    occurredAt: stored?.occurred_at || occurredAt,
  };
};

export default defineLogicFunction({
  universalIdentifier: WORKFLOW_TRACK_CUSTOM_EVENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-workflow-track-custom-event',
  description:
    'Record a Notifuse custom event to trigger automations, segments, and goal attribution',
  timeoutSeconds: 30,
  handler: (
    payload: WorkflowTrackCustomEventInput,
    context: LogicFunctionExecutionContext,
  ) => handleWorkflowTrackCustomEvent(payload, context),
  workflowActionTriggerSettings: {
    label: 'Track Notifuse custom event',
    icon: 'IconBolt',
    inputSchema: [
      {
        type: 'object',
        properties: {
          email: {
            type: 'string',
            label: 'Contact email (select email field from workflow picker)',
          },
          eventName: {
            type: 'string',
            label: 'Event name (e.g. deal_won)',
          },
          externalId: {
            type: 'string',
            label:
              'Idempotency key (required, unique per event name, max 255 bytes)',
          },
          occurredAt: {
            type: 'string',
            label:
              'Event timestamp RFC3339 (required: bind stable source timestamp such as updatedAt)',
          },
          propertiesJson: {
            type: 'string',
            multiline: true,
            label:
              'Event properties JSON (optional; leave blank to keep existing properties, pass {} to clear)',
          },
          goalName: {
            type: 'string',
            label: 'Goal name (optional, max 100 bytes)',
          },
          goalType: {
            type: 'string',
            enum: [
              'purchase',
              'subscription',
              'lead',
              'signup',
              'booking',
              'trial',
              'other',
            ],
            label: 'Goal type (optional)',
          },
          goalValue: {
            type: 'number',
            label:
              'Goal value (required for purchase/subscription; divide Twenty amountMicros by 1,000,000)',
          },
        },
      },
    ],
    outputSchema: [
      {
        type: 'object',
        properties: {
          status: { type: 'string', label: 'Status (accepted)' },
          eventName: { type: 'string', label: 'Event name' },
          recipientEmail: { type: 'string', label: 'Contact email' },
          externalId: { type: 'string', label: 'External ID' },
          occurredAt: { type: 'string', label: 'Stored occurred at' },
        },
      },
    ],
  },
});
