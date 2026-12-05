import { defineLogicFunction } from 'twenty-sdk/define';
import { type LogicFunctionExecutionContext } from 'twenty-sdk/logic-function';

import { WORKFLOW_SUBSCRIBE_LIST_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseApiError, NotifuseClient } from 'src/notifuse/client';
import { type NotifuseRuntimeConfig } from 'src/notifuse/config';
import {
  getEnabledListRulesForWorkspace,
  parseListMappingJson,
} from 'src/sync/list-mapping-schema';
import {
  assertWorkflowActionsEnabled,
  requireBoundedString,
  requireNormalizedEmail,
  WORKFLOW_CLIENT_IMPORT_TIMEOUT_MS,
  WORKFLOW_CLIENT_TIMEOUT_MS,
} from 'src/workflow-actions/validation';

export interface WorkflowSubscribeListInput {
  email?: unknown;
  listId?: unknown;
}

export type WorkflowSubscribeListStatus =
  | 'subscribed'
  | 'already_subscribed'
  | 'skipped';

export type WorkflowSubscribeListSkipReason =
  | 'double_opt_in_required'
  | 'contact_opted_out'
  | 'pending_double_opt_in';

export interface WorkflowSubscribeListOutput {
  status: WorkflowSubscribeListStatus;
  skipped: boolean;
  reason?: WorkflowSubscribeListSkipReason;
  recipientEmail: string;
  listId: string;
}

export interface WorkflowSubscribeListDeps {
  env: Record<string, string | undefined>;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
}

const PROTECTED_OPT_OUT_STATUSES = new Set([
  'unsubscribed',
  'bounced',
  'complained',
]);

export const handleWorkflowSubscribeList = async (
  payload: WorkflowSubscribeListInput,
  _context?: LogicFunctionExecutionContext,
  deps: WorkflowSubscribeListDeps = { env: process.env },
): Promise<WorkflowSubscribeListOutput> => {
  const config = assertWorkflowActionsEnabled(deps.env);

  const email = requireNormalizedEmail(payload?.email, 'email');
  const listId = requireBoundedString(payload?.listId, 'listId', 128);

  // Fail closed if LIST_MAPPING_JSON is malformed, and block any list managed
  // by Twenty list sync (add_and_remove) so Workflows never drift from Twenty.
  const listMappingRes = parseListMappingJson(deps.env.LIST_MAPPING_JSON);
  if (!listMappingRes.ok) {
    throw new Error(
      `LIST_MAPPING_JSON is invalid (${listMappingRes.error}). Fix list sync settings before subscribing via workflow.`,
    );
  }

  const enabledRules = getEnabledListRulesForWorkspace(
    listMappingRes.config,
    config.workspaceId,
  );
  const managedConflict = enabledRules.find(
    (rule) =>
      rule.notifuseListId === listId && rule.syncMode === 'add_and_remove',
  );
  if (managedConflict) {
    throw new Error(
      `Notifuse list "${listId}" is managed by Twenty list sync (add_and_remove). Add the Person to the mapped Twenty mailing list instead.`,
    );
  }

  const client = deps.createClient
    ? deps.createClient(config)
    : new NotifuseClient(config, {
        defaultTimeoutMs: WORKFLOW_CLIENT_TIMEOUT_MS,
        importTimeoutMs: WORKFLOW_CLIENT_IMPORT_TIMEOUT_MS,
      });

  let targetList;
  try {
    targetList = await client.getList(listId);
  } catch (err) {
    if (err instanceof NotifuseApiError && err.status === 404) {
      throw new Error(`Notifuse list "${listId}" was not found.`);
    }
    throw err;
  }

  if (targetList.is_double_optin) {
    return {
      status: 'skipped',
      skipped: true,
      reason: 'double_opt_in_required',
      recipientEmail: email,
      listId,
    };
  }

  const existingMembership = await client.getContactListByIds(email, listId);
  if (existingMembership) {
    if (PROTECTED_OPT_OUT_STATUSES.has(existingMembership.status)) {
      return {
        status: 'skipped',
        skipped: true,
        reason: 'contact_opted_out',
        recipientEmail: email,
        listId,
      };
    }
    if (existingMembership.status === 'pending') {
      return {
        status: 'skipped',
        skipped: true,
        reason: 'pending_double_opt_in',
        recipientEmail: email,
        listId,
      };
    }
    if (existingMembership.status === 'active') {
      return {
        status: 'already_subscribed',
        skipped: false,
        recipientEmail: email,
        listId,
      };
    }
  }

  const summary = await client.importContacts([{ email }], [listId]);
  if (summary.failed > 0) {
    const firstErr =
      summary.operations.find((op) => op.action === 'error')?.error ||
      'Contact import failed';
    throw new Error(`Failed to subscribe contact to "${listId}": ${firstErr}`);
  }

  // Post-import verification: Notifuse preserves opt-outs atomically in SQL and
  // logs membership write errors without failing the batch, so verify the live row.
  const verifiedMembership = await client.getContactListByIds(email, listId);
  if (!verifiedMembership) {
    throw new Error(
      `Notifuse did not confirm membership for "${listId}" after import.`,
    );
  }
  if (PROTECTED_OPT_OUT_STATUSES.has(verifiedMembership.status)) {
    return {
      status: 'skipped',
      skipped: true,
      reason: 'contact_opted_out',
      recipientEmail: email,
      listId,
    };
  }
  if (verifiedMembership.status === 'pending') {
    return {
      status: 'skipped',
      skipped: true,
      reason: 'pending_double_opt_in',
      recipientEmail: email,
      listId,
    };
  }

  return {
    status: 'subscribed',
    skipped: false,
    recipientEmail: email,
    listId,
  };
};

export default defineLogicFunction({
  universalIdentifier: WORKFLOW_SUBSCRIBE_LIST_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-workflow-subscribe-list',
  description:
    'Subscribe a contact to an unmapped or add-only Notifuse list from a Twenty Workflow',
  timeoutSeconds: 30,
  handler: (
    payload: WorkflowSubscribeListInput,
    context: LogicFunctionExecutionContext,
  ) => handleWorkflowSubscribeList(payload, context),
  workflowActionTriggerSettings: {
    label: 'Subscribe contact to Notifuse list',
    icon: 'IconUserPlus',
    inputSchema: [
      {
        type: 'object',
        properties: {
          email: {
            type: 'string',
            label: 'Contact email (select email field from workflow picker)',
          },
          listId: {
            type: 'string',
            label:
              'Notifuse list ID (copy from Notifuse overview page; unmapped or add-only single opt-in lists only)',
          },
        },
      },
    ],
    outputSchema: [
      {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            label: 'Status (subscribed, already_subscribed, skipped)',
          },
          skipped: { type: 'boolean', label: 'Skipped' },
          reason: {
            type: 'string',
            label:
              'Skip reason (double_opt_in_required, contact_opted_out, pending_double_opt_in)',
          },
          recipientEmail: { type: 'string', label: 'Contact email' },
          listId: { type: 'string', label: 'Notifuse list ID' },
        },
      },
    ],
  },
});
