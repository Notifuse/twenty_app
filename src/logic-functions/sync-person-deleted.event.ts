import {
  defineLogicFunction,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';
import type { DatabaseEventBatchPayload } from 'twenty-sdk/logic-function';

import { SYNC_PERSON_DELETED_EVENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { type GenericRecordEventItem } from 'src/sync/handlers';
import { handlePeopleDeletedForMappedLists } from 'src/sync/list-sync-handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (batch: DatabaseEventBatchPayload) =>
  handlePeopleDeletedForMappedLists(
    (batch?.events ?? []) as GenericRecordEventItem[],
    createSyncRuntimeDeps(),
  );

export default defineLogicFunction({
  universalIdentifier: SYNC_PERSON_DELETED_EVENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-person-deleted',
  description:
    'Safely removes trashed People from Twenty-managed Notifuse lists without deleting the Notifuse contact',
  timeoutSeconds: 120,
  handler,
  eventTriggerSettings: {
    on: 'recordEvent',
    objectUniversalIdentifier:
      STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.person.universalIdentifier,
    action: 'deleted',
    batchMode: true,
  },
});
