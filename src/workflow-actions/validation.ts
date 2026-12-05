import { createHash } from 'node:crypto';

import {
  readBooleanVar,
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import { type NotifuseGoalType } from 'src/notifuse/types';
import { normalizeAndValidateEmail } from 'src/sync/contact-mapper';

export const WORKFLOW_JSON_MAX_BYTES = 32_768;
export const WORKFLOW_CLIENT_TIMEOUT_MS = 10_000;
export const WORKFLOW_CLIENT_IMPORT_TIMEOUT_MS = 12_000;
export const MAX_GOAL_VALUE_ABS = 1e12;

export const VALID_GOAL_TYPES: ReadonlySet<NotifuseGoalType> = new Set([
  'purchase',
  'subscription',
  'lead',
  'signup',
  'booking',
  'trial',
  'other',
]);

export const GOAL_TYPES_REQUIRING_VALUE: ReadonlySet<NotifuseGoalType> =
  new Set(['purchase', 'subscription']);

const UNRESOLVED_TOKEN_REGEX =
  /\{\{|\}\}|\[object\s[^\]]+\]|(?:^|[\s:_-])(?:undefined|null|nan)(?:$|[\s:_-])/i;

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

const STRICT_RFC3339_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|[+-](\d{2}):(\d{2}))$/;

export const assertWorkflowActionsEnabled = (
  env: Record<string, string | undefined>,
): NotifuseRuntimeConfig => {
  if (!readBooleanVar(env.WORKFLOW_ACTIONS_ENABLED)) {
    throw new Error(
      'Notifuse workflow actions are disabled. Ask a workspace admin to enable them in Settings > Notifuse.',
    );
  }
  const configResult = readNotifuseConfig(env);
  if (!configResult.configured) {
    throw new Error(
      'Notifuse is not configured. Ask a workspace admin to connect it in Settings > Notifuse.',
    );
  }
  return configResult.config;
};

export const assertResolvedString = (
  raw: unknown,
  fieldName: string,
): string => {
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName} is required and must be a non-empty string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} is required and cannot be empty.`);
  }
  if (CONTROL_CHAR_REGEX.test(trimmed)) {
    throw new Error(`${fieldName} contains invalid control characters.`);
  }
  if (UNRESOLVED_TOKEN_REGEX.test(trimmed)) {
    throw new Error(
      `${fieldName} appears to contain an unresolved or empty workflow variable.`,
    );
  }
  return trimmed;
};

export const requireNormalizedEmail = (
  raw: unknown,
  fieldName = 'email',
): string => {
  const value = assertResolvedString(raw, fieldName);
  const normalized = normalizeAndValidateEmail(value);
  if (!normalized) {
    throw new Error(`${fieldName} must be a valid email address.`);
  }
  return normalized;
};

export const requireBoundedString = (
  raw: unknown,
  fieldName: string,
  maxBytes: number,
): string => {
  const value = assertResolvedString(raw, fieldName);
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > maxBytes) {
    throw new Error(`${fieldName} must be at most ${maxBytes} bytes.`);
  }
  return value;
};

export const requireIdempotencyKey = (
  raw: unknown,
  fieldName = 'externalId',
): string => {
  const value = requireBoundedString(raw, fieldName, 255);
  // Catch collapsed templates such as "{{trigger.record.id}}-welcome" -> "-welcome".
  if (/^[-_.:/|]|[-_.:/|]$/.test(value)) {
    throw new Error(
      `${fieldName} starts or ends with a separator, which suggests an empty bound variable.`,
    );
  }
  const meaningfulChars = value.replace(/[-_.:/|\s]/g, '');
  if (meaningfulChars.length < 4) {
    throw new Error(
      `${fieldName} must contain at least 4 non-separator characters to avoid collisions.`,
    );
  }
  return value;
};

export const buildNamespacedTransactionalExternalId = (params: {
  notificationId: string;
  recipientEmail: string;
  authorExternalId: string;
}): string => {
  const digest = createHash('sha256')
    .update(
      `${params.notificationId}\u0000${params.recipientEmail}\u0000${params.authorExternalId}`,
    )
    .digest('hex')
    .slice(0, 48);
  return `wf-tx-${digest}`;
};

export type OptionalJsonObjectResult =
  | { present: false }
  | { present: true; value: Record<string, unknown> };

export const parseOptionalJsonObject = (
  raw: unknown,
  fieldName: string,
  maxBytes = WORKFLOW_JSON_MAX_BYTES,
): OptionalJsonObjectResult => {
  if (raw === undefined || raw === null) {
    return { present: false };
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { present: false };
    }
    const bytes = Buffer.byteLength(trimmed, 'utf8');
    if (bytes > maxBytes) {
      throw new Error(`${fieldName} exceeds the ${maxBytes}-byte JSON size limit.`);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(trimmed);
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Invalid JSON syntax';
      throw new Error(`${fieldName} must be valid JSON: ${detail}`);
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error(`${fieldName} must be a JSON object (e.g. {"key":"value"}).`);
    }
    return { present: true, value: decoded as Record<string, unknown> };
  }

  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const serialized = JSON.stringify(raw);
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
      throw new Error(`${fieldName} exceeds the ${maxBytes}-byte JSON size limit.`);
    }
    return { present: true, value: raw as Record<string, unknown> };
  }

  throw new Error(`${fieldName} must be a JSON object.`);
};

const daysInMonth = (year: number, month: number): number => {
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
};

export const requireStrictRfc3339 = (
  raw: unknown,
  fieldName = 'occurredAt',
): string => {
  const value = assertResolvedString(raw, fieldName);
  const match = STRICT_RFC3339_REGEX.exec(value);
  if (!match) {
    throw new Error(
      `${fieldName} must be a valid RFC3339 timestamp (e.g. 2026-12-05T15:00:00Z).`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzHour = match[9] !== undefined ? Number(match[9]) : 0;
  const tzMinute = match[10] !== undefined ? Number(match[10]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    throw new Error(`${fieldName} contains an invalid calendar date or time.`);
  }

  // Normalize separator/timezone indicator case while preserving full fractional precision.
  return value.replace('t', 'T').replace('z', 'Z');
};

export const parseOptionalGoalType = (
  raw: unknown,
): NotifuseGoalType | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new Error('goalType must be a string.');
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (!VALID_GOAL_TYPES.has(trimmed as NotifuseGoalType)) {
    throw new Error(
      `goalType must be one of: ${Array.from(VALID_GOAL_TYPES).join(', ')}.`,
    );
  }
  return trimmed as NotifuseGoalType;
};

export const parseOptionalFiniteNumber = (
  raw: unknown,
  fieldName: string,
): number | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (UNRESOLVED_TOKEN_REGEX.test(trimmed)) {
      throw new Error(
        `${fieldName} appears to contain an unresolved workflow variable.`,
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || Math.abs(parsed) > MAX_GOAL_VALUE_ABS) {
      throw new Error(`${fieldName} must be a finite number within valid bounds.`);
    }
    return parsed;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || Math.abs(raw) > MAX_GOAL_VALUE_ABS) {
      throw new Error(`${fieldName} must be a finite number within valid bounds.`);
    }
    return raw;
  }
  throw new Error(`${fieldName} must be a number.`);
};
