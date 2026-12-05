import { defineLogicFunction } from 'twenty-sdk/define';

import { SYNC_NIGHTLY_CRON_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { handleNightlyIncrementalCron } from 'src/sync/handlers';
import { handleNightlyMappedListsCron } from 'src/sync/list-sync-handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async () => {
  const deps = createSyncRuntimeDeps();
  const [contacts, mappedLists] = await Promise.all([
    handleNightlyIncrementalCron(deps),
    handleNightlyMappedListsCron(deps),
  ]);
  return { contacts, mappedLists };
};

export default defineLogicFunction({
  universalIdentifier: SYNC_NIGHTLY_CRON_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-nightly-cron',
  description:
    'Nightly incremental catch-up sync of modified People, Companies, Opportunities, and mapped lists',
  timeoutSeconds: 120,
  cronTriggerSettings: {
    pattern: '0 3 * * *',
    spreadMs: 60 * 60 * 1000,
  },
  handler,
});
