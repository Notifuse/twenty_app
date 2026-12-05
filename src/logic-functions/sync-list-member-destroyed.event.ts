import {
  defineLogicFunction,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';
import type { DatabaseEventBatchPayload } from 'twenty-sdk/logic-function';

import { SYNC_LIST_MEMBER_DESTROYED_EVENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { type GenericRecordEventItem } from 'src/sync/handlers';
import { handleListMemberRemovedEvents } from 'src/sync/list-sync-handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (batch: DatabaseEventBatchPayload) =>
  handleListMemberRemovedEvents(
    (batch?.events ?? []) as GenericRecordEventItem[],
    createSyncRuntimeDeps(),
  );

export default defineLogicFunction({
  universalIdentifier: SYNC_LIST_MEMBER_DESTROYED_EVENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-list-member-destroyed',
  description:
    'Safely removes contacts from Twenty-managed Notifuse lists when a membership row is permanently deleted',
  timeoutSeconds: 120,
  handler,
  eventTriggerSettings: {
    on: 'recordEvent',
    objectUniversalIdentifier:
      STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.messageListMember.universalIdentifier,
    action: 'destroyed',
    batchMode: true,
  },
});
