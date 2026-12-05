import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TIMELINE_SYNC_CONFIG,
  getEnabledTimelineStreams,
  hasAnyEnabledTimelineCategory,
  isTimelineConfigBoundToEndpoint,
  parseTimelineSyncJson,
  serializeTimelineSyncConfig,
  validateTimelineSyncConfig,
} from 'src/sync/timeline-config-schema';

describe('timeline-config-schema', () => {
  it('returns disabled defaults when empty or undefined', () => {
    expect(parseTimelineSyncJson(undefined)).toEqual({
      ok: true,
      config: DEFAULT_TIMELINE_SYNC_CONFIG,
    });
    expect(parseTimelineSyncJson('   ')).toEqual({
      ok: true,
      config: DEFAULT_TIMELINE_SYNC_CONFIG,
    });
  });

  it('rejects unsupported versions and non-boolean flags', () => {
    expect(
      validateTimelineSyncConfig({ version: 2, enabled: true }),
    ).toMatchObject({ ok: false });
    expect(
      validateTimelineSyncConfig({ version: 1, enabled: 'true' }),
    ).toMatchObject({ ok: false });
    expect(
      validateTimelineSyncConfig({ version: 1, broadcasts: 1 }),
    ).toMatchObject({ ok: false });
  });

  it('validates endpoint binding (apiUrl + workspaceId) and normalizes trailing slashes', () => {
    const parsed = parseTimelineSyncJson(
      JSON.stringify({
        version: 1,
        revision: 4,
        enabled: true,
        deliverabilityAlerts: true,
        transactionalAndAutomations: false,
        broadcasts: false,
        opensAndClicks: true,
        workspaceId: 'acme_ws',
        apiUrl: 'https://acme.notifuse.cloud///',
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.config.apiUrl).toBe('https://acme.notifuse.cloud');
    expect(
      isTimelineConfigBoundToEndpoint(parsed.config, {
        apiUrl: 'https://acme.notifuse.cloud',
        workspaceId: 'acme_ws',
      }),
    ).toBe(true);
    expect(
      isTimelineConfigBoundToEndpoint(parsed.config, {
        apiUrl: 'https://other.notifuse.cloud',
        workspaceId: 'acme_ws',
      }),
    ).toBe(false);
    expect(
      isTimelineConfigBoundToEndpoint(parsed.config, {
        apiUrl: 'https://acme.notifuse.cloud',
        workspaceId: 'other_ws',
      }),
    ).toBe(false);
  });

  it('keeps stream categories completely independent', () => {
    expect(
      getEnabledTimelineStreams({
        ...DEFAULT_TIMELINE_SYNC_CONFIG,
        enabled: false,
        deliverabilityAlerts: true,
        transactionalAndAutomations: true,
        broadcasts: true,
        opensAndClicks: true,
      }),
    ).toEqual([]);

    expect(
      getEnabledTimelineStreams({
        ...DEFAULT_TIMELINE_SYNC_CONFIG,
        enabled: true,
        deliverabilityAlerts: false,
        transactionalAndAutomations: true,
        broadcasts: false,
        opensAndClicks: true,
      }),
    ).toEqual(['transactional', 'automation', 'opened', 'clicked']);

    expect(
      getEnabledTimelineStreams({
        ...DEFAULT_TIMELINE_SYNC_CONFIG,
        enabled: true,
        deliverabilityAlerts: true,
        transactionalAndAutomations: false,
        broadcasts: true,
        opensAndClicks: false,
      }),
    ).toEqual(['bounced', 'complained', 'failed', 'unsubscribed', 'broadcast']);

    expect(
      hasAnyEnabledTimelineCategory({
        deliverabilityAlerts: false,
        transactionalAndAutomations: false,
        broadcasts: false,
        opensAndClicks: false,
      }),
    ).toBe(false);
  });

  it('round-trips via serializeTimelineSyncConfig', () => {
    const serialized = serializeTimelineSyncConfig({
      version: 1,
      revision: 2,
      enabled: true,
      deliverabilityAlerts: true,
      transactionalAndAutomations: true,
      broadcasts: false,
      opensAndClicks: false,
      workspaceId: 'e2ews',
      apiUrl: 'http://localhost:18081',
    });
    const parsed = parseTimelineSyncJson(serialized);
    expect(parsed.ok).toBe(true);
  });
});
