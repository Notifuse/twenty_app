import { defineLogicFunction } from 'twenty-sdk/define';

import { SYNC_TIMELINE_CRON_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';
import { handleSyncTimelineCron } from 'src/sync/timeline-sync-handlers';

const handler = async () => handleSyncTimelineCron(createSyncRuntimeDeps());

export default defineLogicFunction({
  universalIdentifier: SYNC_TIMELINE_CRON_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-timeline-cron',
  description:
    'Polls Notifuse email events every 10 minutes and writes them to matching Twenty Person timelines',
  timeoutSeconds: 30,
  cronTriggerSettings: {
    pattern: '*/10 * * * *',
    spreadMs: 120_000,
  },
  handler,
});
