import {
  TIMELINE_ACTIVITY_TYPE_EMAIL_BOUNCED_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_CLICKED_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_COMPLAINED_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_FAILED_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_OPENED_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_SENT_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_UNSUBSCRIBED_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';

export type TimelineEmailEventKind =
  | 'sent'
  | 'bounced'
  | 'complained'
  | 'unsubscribed'
  | 'failed'
  | 'opened'
  | 'clicked';

export type TimelinePollStreamName =
  | 'bounced'
  | 'complained'
  | 'failed'
  | 'unsubscribed'
  | 'transactional'
  | 'automation'
  | 'broadcast'
  | 'opened'
  | 'clicked';

export const ALL_TIMELINE_POLL_STREAMS: readonly TimelinePollStreamName[] = [
  'bounced',
  'complained',
  'failed',
  'unsubscribed',
  'transactional',
  'automation',
  'broadcast',
  'opened',
  'clicked',
];

export const TIMELINE_ACTIVITY_TYPE_UID_BY_EVENT_KIND: Record<
  TimelineEmailEventKind,
  string
> = {
  sent: TIMELINE_ACTIVITY_TYPE_EMAIL_SENT_UNIVERSAL_IDENTIFIER,
  bounced: TIMELINE_ACTIVITY_TYPE_EMAIL_BOUNCED_UNIVERSAL_IDENTIFIER,
  complained: TIMELINE_ACTIVITY_TYPE_EMAIL_COMPLAINED_UNIVERSAL_IDENTIFIER,
  unsubscribed: TIMELINE_ACTIVITY_TYPE_EMAIL_UNSUBSCRIBED_UNIVERSAL_IDENTIFIER,
  failed: TIMELINE_ACTIVITY_TYPE_EMAIL_FAILED_UNIVERSAL_IDENTIFIER,
  opened: TIMELINE_ACTIVITY_TYPE_EMAIL_OPENED_UNIVERSAL_IDENTIFIER,
  clicked: TIMELINE_ACTIVITY_TYPE_EMAIL_CLICKED_UNIVERSAL_IDENTIFIER,
};

export const EVENT_KIND_BY_TIMELINE_ACTIVITY_TYPE_UID: Record<
  string,
  TimelineEmailEventKind
> = Object.fromEntries(
  Object.entries(TIMELINE_ACTIVITY_TYPE_UID_BY_EVENT_KIND).map(([kind, uid]) => [
    uid,
    kind as TimelineEmailEventKind,
  ]),
);

export interface TimelineSyncConfig {
  version: 1;
  revision: number;
  enabled: boolean;
  deliverabilityAlerts: boolean;
  transactionalAndAutomations: boolean;
  broadcasts: boolean;
  opensAndClicks: boolean;
  workspaceId?: string;
  apiUrl?: string;
  savedAt?: string;
}

export const MAX_TIMELINE_SYNC_CONFIG_BYTES = 4_096;
const WORKSPACE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export const DEFAULT_TIMELINE_SYNC_CONFIG: TimelineSyncConfig = {
  version: 1,
  revision: 1,
  enabled: false,
  deliverabilityAlerts: true,
  transactionalAndAutomations: true,
  broadcasts: false,
  opensAndClicks: false,
};

export type TimelineSyncConfigValidationResult =
  | { ok: true; config: TimelineSyncConfig }
  | { ok: false; error: string };

const readOptionalBoolean = (
  value: unknown,
  fallback: boolean,
  fieldName: string,
): { ok: true; value: boolean } | { ok: false; error: string } => {
  if (value === undefined) {
    return { ok: true, value: fallback };
  }
  if (typeof value !== 'boolean') {
    return { ok: false, error: `${fieldName} must be a boolean` };
  }
  return { ok: true, value };
};

export const normalizeTimelineConfigApiUrl = (raw: string): string =>
  raw.trim().replace(/\/+$/, '');

export const validateTimelineSyncConfig = (
  raw: unknown,
): TimelineSyncConfigValidationResult => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Timeline sync config must be a JSON object' };
  }

  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    return {
      ok: false,
      error: 'Unsupported timeline sync config version (expected 1)',
    };
  }

  const revision =
    typeof obj.revision === 'number' &&
    Number.isInteger(obj.revision) &&
    obj.revision >= 1
      ? obj.revision
      : 1;

  const enabled = readOptionalBoolean(obj.enabled, false, 'enabled');
  if (!enabled.ok) return enabled;

  const deliverabilityAlerts = readOptionalBoolean(
    obj.deliverabilityAlerts,
    true,
    'deliverabilityAlerts',
  );
  if (!deliverabilityAlerts.ok) return deliverabilityAlerts;

  const transactionalAndAutomations = readOptionalBoolean(
    obj.transactionalAndAutomations,
    true,
    'transactionalAndAutomations',
  );
  if (!transactionalAndAutomations.ok) return transactionalAndAutomations;

  const broadcasts = readOptionalBoolean(obj.broadcasts, false, 'broadcasts');
  if (!broadcasts.ok) return broadcasts;

  const opensAndClicks = readOptionalBoolean(
    obj.opensAndClicks,
    false,
    'opensAndClicks',
  );
  if (!opensAndClicks.ok) return opensAndClicks;

  let workspaceId: string | undefined;
  if (
    obj.workspaceId !== undefined &&
    obj.workspaceId !== null &&
    obj.workspaceId !== ''
  ) {
    if (
      typeof obj.workspaceId !== 'string' ||
      !WORKSPACE_ID_REGEX.test(obj.workspaceId.trim())
    ) {
      return { ok: false, error: 'Invalid workspaceId in timeline sync config' };
    }
    workspaceId = obj.workspaceId.trim();
  }

  let apiUrl: string | undefined;
  if (obj.apiUrl !== undefined && obj.apiUrl !== null && obj.apiUrl !== '') {
    if (typeof obj.apiUrl !== 'string' || obj.apiUrl.trim().length > 512) {
      return { ok: false, error: 'Invalid apiUrl in timeline sync config' };
    }
    apiUrl = normalizeTimelineConfigApiUrl(obj.apiUrl);
  }

  let savedAt: string | undefined;
  if (obj.savedAt !== undefined && obj.savedAt !== null && obj.savedAt !== '') {
    if (typeof obj.savedAt !== 'string' || !Number.isFinite(Date.parse(obj.savedAt))) {
      return { ok: false, error: 'Invalid savedAt timestamp in timeline sync config' };
    }
    savedAt = new Date(Date.parse(obj.savedAt)).toISOString();
  }

  return {
    ok: true,
    config: {
      version: 1,
      revision,
      enabled: enabled.value,
      deliverabilityAlerts: deliverabilityAlerts.value,
      transactionalAndAutomations: transactionalAndAutomations.value,
      broadcasts: broadcasts.value,
      opensAndClicks: opensAndClicks.value,
      ...(workspaceId ? { workspaceId } : {}),
      ...(apiUrl ? { apiUrl } : {}),
      ...(savedAt ? { savedAt } : {}),
    },
  };
};

export const parseTimelineSyncJson = (
  raw: string | undefined | null,
): TimelineSyncConfigValidationResult => {
  if (!raw || !raw.trim()) {
    return {
      ok: true,
      config: { ...DEFAULT_TIMELINE_SYNC_CONFIG },
    };
  }

  const trimmed = raw.trim();
  const byteLength =
    typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(trimmed).length
      : trimmed.length;
  if (byteLength > MAX_TIMELINE_SYNC_CONFIG_BYTES) {
    return {
      ok: false,
      error: `TIMELINE_SYNC_JSON exceeds ${MAX_TIMELINE_SYNC_CONFIG_BYTES} bytes`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid TIMELINE_SYNC_JSON: ${err instanceof Error ? err.message : 'parse error'}`,
    };
  }

  return validateTimelineSyncConfig(parsed);
};

export const serializeTimelineSyncConfig = (
  config: TimelineSyncConfig,
): string => {
  const result = validateTimelineSyncConfig(config);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return JSON.stringify(result.config);
};

export const isTimelineConfigBoundToEndpoint = (
  config: TimelineSyncConfig,
  endpoint: { apiUrl: string; workspaceId: string },
): boolean => {
  if (config.workspaceId && config.workspaceId !== endpoint.workspaceId) {
    return false;
  }
  if (
    config.apiUrl &&
    normalizeTimelineConfigApiUrl(config.apiUrl) !==
      normalizeTimelineConfigApiUrl(endpoint.apiUrl)
  ) {
    return false;
  }
  return true;
};

export const getEnabledTimelineStreams = (
  config: TimelineSyncConfig,
): TimelinePollStreamName[] => {
  if (!config.enabled) return [];

  const streams: TimelinePollStreamName[] = [];
  if (config.deliverabilityAlerts) {
    streams.push('bounced', 'complained', 'failed', 'unsubscribed');
  }
  if (config.transactionalAndAutomations) {
    streams.push('transactional', 'automation');
  }
  if (config.broadcasts) {
    streams.push('broadcast');
  }
  if (config.opensAndClicks) {
    streams.push('opened', 'clicked');
  }
  return streams;
};

export const hasAnyEnabledTimelineCategory = (
  config: Pick<
    TimelineSyncConfig,
    'deliverabilityAlerts' | 'transactionalAndAutomations' | 'broadcasts' | 'opensAndClicks'
  >,
): boolean =>
  config.deliverabilityAlerts ||
  config.transactionalAndAutomations ||
  config.broadcasts ||
  config.opensAndClicks;
