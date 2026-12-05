import { createSyncRuntimeDeps } from 'src/sync/runtime';
import { parseTimelineSyncJson } from 'src/sync/timeline-config-schema';
import { triggerTimelineSync } from 'src/sync/timeline-sync-handlers';

export const TIMELINE_REFRESH_TIMEOUT_MS = 3_000;

export const triggerCoalescedTimelineRefresh = async (
  env: Record<string, string | undefined>,
  opts: {
    triggerTimelineRefresh?: () => Promise<void>;
    timeoutMs?: number;
  } = {},
): Promise<void> => {
  const timelineConfigRes = parseTimelineSyncJson(env.TIMELINE_SYNC_JSON);
  if (
    !timelineConfigRes.ok ||
    !timelineConfigRes.config.enabled ||
    !timelineConfigRes.config.transactionalAndAutomations
  ) {
    return;
  }

  const run = async (): Promise<void> => {
    if (opts.triggerTimelineRefresh) {
      await opts.triggerTimelineRefresh();
      return;
    }
    await triggerTimelineSync(
      { ...createSyncRuntimeDeps(), env },
      {
        trigger: 'send_transactional',
        expectedRevision: timelineConfigRes.config.revision,
        markFollowUpIfBusy: true,
      },
    );
  };

  const timeoutMs = opts.timeoutMs ?? TIMELINE_REFRESH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      run(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    // Best-effort refresh: never fail an already-sent email; scheduled cron catches up.
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};
