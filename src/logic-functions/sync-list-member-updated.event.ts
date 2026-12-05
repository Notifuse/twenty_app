import {
  defineLogicFunction,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';
import type { DatabaseEventBatchPayload } from 'twenty-sdk/logic-function';

import { SYNC_LIST_MEMBER_UPDATED_EVENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { type GenericRecordEventItem } from 'src/sync/handlers';
import { handleListMemberUpdatedEvents } from 'src/sync/list-sync-handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (batch: DatabaseEventBatchPayload) =>
  handleListMemberUpdatedEvents(
    (batch?.events ?? []) as GenericRecordEventItem[],
    createSyncRuntimeDeps(),
  );

export default defineLogicFunction({
  universalIdentifier: SYNC_LIST_MEMBER_UPDATED_EVENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-list-member-updated',
  description:
    'Reconciles mapped Notifuse lists when a Twenty list membership changes personId or listId (e.g. Person merge)',
  timeoutSeconds: 120,
  handler,
  eventTriggerSettings: {
    on: 'recordEvent',
    objectUniversalIdentifier:
      STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.messageListMember.universalIdentifier,
    action: 'updated',
    batchMode: true,
  },
});
