import { describe, expect, it } from 'vitest';

import {
  DEFAULT_LIST_MAPPING,
  generateNotifuseListId,
  getEnabledListRulesForWorkspace,
  MAX_LIST_MAPPING_RULES,
  NOTIFUSE_LIST_ID_REGEX,
  parseListMappingJson,
  validateListMapping,
} from 'src/sync/list-mapping-schema';

const VALID_UUID_1 = '11111111-1111-4111-8111-111111111111';
const VALID_UUID_2 = '22222222-2222-4222-8222-222222222222';

describe('list-mapping-schema', () => {
  it('returns DEFAULT_LIST_MAPPING when input is empty or undefined', () => {
    expect(parseListMappingJson(undefined)).toEqual({
      ok: true,
      config: DEFAULT_LIST_MAPPING,
    });
    expect(parseListMappingJson('   ')).toEqual({
      ok: true,
      config: DEFAULT_LIST_MAPPING,
    });
  });

  it('rejects unsupported versions instead of treating them as empty', () => {
    const res = parseListMappingJson(
      JSON.stringify({ version: 2, revision: 1, mappings: [] }),
    );
    expect(res.ok).toBe(false);
  });

  it('validates add_only and add_and_remove rules and workspaceId', () => {
    const res = validateListMapping({
      version: 1,
      revision: 3,
      workspaceId: 'acme',
      mappings: [
        {
          twentyListId: VALID_UUID_1,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_only',
          skipDoubleOptIn: false,
        },
        {
          twentyListId: VALID_UUID_2,
          notifuseListId: 'vipList2',
          enabled: true,
          syncMode: 'add_and_remove',
          skipDoubleOptIn: true,
        },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.config.workspaceId).toBe('acme');
    expect(res.config.revision).toBe(3);
    expect(res.config.mappings).toHaveLength(2);
  });

  it('rejects non-alphanumeric Notifuse list IDs, invalid UUIDs, and duplicate pairs', () => {
    expect(
      validateListMapping({
        version: 1,
        revision: 1,
        mappings: [
          {
            twentyListId: VALID_UUID_1,
            notifuseListId: 'bad-slug',
            enabled: true,
            syncMode: 'add_only',
            skipDoubleOptIn: false,
          },
        ],
      }).ok,
    ).toBe(false);

    expect(
      validateListMapping({
        version: 1,
        revision: 1,
        mappings: [
          {
            twentyListId: 'not-a-uuid',
            notifuseListId: 'valid1',
            enabled: true,
            syncMode: 'add_only',
            skipDoubleOptIn: false,
          },
        ],
      }).ok,
    ).toBe(false);

    expect(
      validateListMapping({
        version: 1,
        revision: 1,
        mappings: [
          {
            twentyListId: VALID_UUID_1,
            notifuseListId: 'news',
            enabled: true,
            syncMode: 'add_only',
            skipDoubleOptIn: false,
          },
          {
            twentyListId: VALID_UUID_1,
            notifuseListId: 'news',
            enabled: false,
            syncMode: 'add_and_remove',
            skipDoubleOptIn: false,
          },
        ],
      }).ok,
    ).toBe(false);
  });

  it('enforces MAX_LIST_MAPPING_RULES', () => {
    const mappings = Array.from({ length: MAX_LIST_MAPPING_RULES + 1 }, (_, i) => ({
      twentyListId: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
      notifuseListId: `list${i}`,
      enabled: true,
      syncMode: 'add_only',
      skipDoubleOptIn: false,
    }));
    expect(validateListMapping({ version: 1, revision: 1, mappings }).ok).toBe(false);
  });

  it('filters rules by active workspaceId and enabled flag', () => {
    const res = validateListMapping({
      version: 1,
      revision: 1,
      workspaceId: 'ws1',
      mappings: [
        {
          twentyListId: VALID_UUID_1,
          notifuseListId: 'news',
          enabled: true,
          syncMode: 'add_only',
          skipDoubleOptIn: false,
        },
        {
          twentyListId: VALID_UUID_2,
          notifuseListId: 'vip',
          enabled: false,
          syncMode: 'add_and_remove',
          skipDoubleOptIn: false,
        },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(getEnabledListRulesForWorkspace(res.config, 'ws1')).toHaveLength(1);
    expect(getEnabledListRulesForWorkspace(res.config, 'otherws')).toHaveLength(0);
  });

  it('generates strict 1..32 char alphanumeric Notifuse list IDs', () => {
    const id1 = generateNotifuseListId('Équipe VIP — Q4 2026!');
    expect(id1).toBe('equipevipq42026');
    expect(NOTIFUSE_LIST_ID_REGEX.test(id1)).toBe(true);

    const id2 = generateNotifuseListId('🚀🔥🎉');
    expect(id2.startsWith('tw')).toBe(true);
    expect(NOTIFUSE_LIST_ID_REGEX.test(id2)).toBe(true);

    const longId = generateNotifuseListId('a'.repeat(60), '9x2k');
    expect(longId.length).toBe(32);
    expect(longId.endsWith('9x2k')).toBe(true);
    expect(NOTIFUSE_LIST_ID_REGEX.test(longId)).toBe(true);
  });
});
