export type ListSyncMode = 'add_only' | 'add_and_remove';

export interface ListMappingRule {
  twentyListId: string;
  notifuseListId: string;
  enabled: boolean;
  syncMode: ListSyncMode;
  skipDoubleOptIn: boolean;
}

export interface ListMappingConfig {
  version: 1;
  revision: number;
  workspaceId?: string;
  mappings: ListMappingRule[];
}

export const MAX_LIST_MAPPING_BYTES = 16_384;
export const MAX_LIST_MAPPING_RULES = 100;
export const NOTIFUSE_LIST_ID_REGEX = /^[A-Za-z0-9]{1,32}$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKSPACE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export const DEFAULT_LIST_MAPPING: ListMappingConfig = {
  version: 1,
  revision: 1,
  mappings: [],
};

export type ListMappingValidationResult =
  | { ok: true; config: ListMappingConfig }
  | { ok: false; error: string };

export const validateListMapping = (raw: unknown): ListMappingValidationResult => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'List mapping must be a JSON object' };
  }

  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    return { ok: false, error: 'Unsupported list mapping version (expected 1)' };
  }

  const revision =
    typeof obj.revision === 'number' &&
    Number.isInteger(obj.revision) &&
    obj.revision >= 1
      ? obj.revision
      : 1;

  let workspaceId: string | undefined;
  if (obj.workspaceId !== undefined && obj.workspaceId !== null && obj.workspaceId !== '') {
    if (
      typeof obj.workspaceId !== 'string' ||
      !WORKSPACE_ID_REGEX.test(obj.workspaceId.trim())
    ) {
      return { ok: false, error: 'Invalid workspaceId in list mapping' };
    }
    workspaceId = obj.workspaceId.trim();
  }

  if (!Array.isArray(obj.mappings)) {
    return { ok: false, error: 'mappings must be an array' };
  }

  if (obj.mappings.length > MAX_LIST_MAPPING_RULES) {
    return {
      ok: false,
      error: `List mappings cannot exceed ${MAX_LIST_MAPPING_RULES} entries`,
    };
  }

  const mappings: ListMappingRule[] = [];
  const seenPairs = new Set<string>();

  for (let idx = 0; idx < obj.mappings.length; idx += 1) {
    const entry = obj.mappings[idx];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `mappings[${idx}] must be an object` };
    }
    const rec = entry as Record<string, unknown>;
    const twentyListId =
      typeof rec.twentyListId === 'string' ? rec.twentyListId.trim() : '';
    const notifuseListId =
      typeof rec.notifuseListId === 'string' ? rec.notifuseListId.trim() : '';

    if (!UUID_REGEX.test(twentyListId)) {
      return {
        ok: false,
        error: `mappings[${idx}].twentyListId must be a valid Twenty list UUID`,
      };
    }

    if (!NOTIFUSE_LIST_ID_REGEX.test(notifuseListId)) {
      return {
        ok: false,
        error: `mappings[${idx}].notifuseListId must be 1 to 32 alphanumeric characters`,
      };
    }

    const pairKey = `${twentyListId.toLowerCase()}::${notifuseListId}`;
    if (seenPairs.has(pairKey)) {
      return {
        ok: false,
        error: `Duplicate list mapping for Twenty list ${twentyListId} and Notifuse list ${notifuseListId}`,
      };
    }
    seenPairs.add(pairKey);

    let syncMode: ListSyncMode = 'add_only';
    if (rec.syncMode === 'add_only' || rec.syncMode === 'add_and_remove') {
      syncMode = rec.syncMode;
    } else if (rec.syncMode !== undefined) {
      return {
        ok: false,
        error: `mappings[${idx}].syncMode must be "add_only" or "add_and_remove"`,
      };
    }

    mappings.push({
      twentyListId,
      notifuseListId,
      enabled: rec.enabled !== false,
      syncMode,
      skipDoubleOptIn: rec.skipDoubleOptIn === true,
    });
  }

  const normalized: ListMappingConfig = {
    version: 1,
    revision,
    ...(workspaceId ? { workspaceId } : {}),
    mappings,
  };

  const serializedSize = new TextEncoder().encode(JSON.stringify(normalized)).length;
  if (serializedSize > MAX_LIST_MAPPING_BYTES) {
    return {
      ok: false,
      error: `List mapping JSON exceeds maximum size of ${MAX_LIST_MAPPING_BYTES} bytes (${serializedSize} bytes)`,
    };
  }

  return { ok: true, config: normalized };
};

export const parseListMappingJson = (
  raw: string | undefined,
): ListMappingValidationResult => {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return { ok: true, config: DEFAULT_LIST_MAPPING };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'LIST_MAPPING_JSON contains invalid JSON' };
  }
  return validateListMapping(parsed);
};

export const getEnabledListRulesForWorkspace = (
  config: ListMappingConfig,
  activeWorkspaceId: string,
): ListMappingRule[] => {
  if (config.workspaceId && config.workspaceId !== activeWorkspaceId) {
    return [];
  }
  return config.mappings.filter((rule) => rule.enabled);
};

export const generateNotifuseListId = (
  name: string,
  suffix = '',
): string => {
  const cleanSuffix = suffix.replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  const ascii = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toLowerCase();

  let base = ascii;
  if (!base) {
    let hash = 2166136261;
    for (let i = 0; i < name.length; i += 1) {
      hash ^= name.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    base = `tw${(hash >>> 0).toString(36)}`;
  }

  const maxBaseLen = Math.max(1, 32 - cleanSuffix.length);
  return `${base.slice(0, maxBaseLen)}${cleanSuffix}`;
};
