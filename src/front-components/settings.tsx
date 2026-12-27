import 'twenty-ui/style.css';

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { MetadataApiClient } from 'twenty-client-sdk/metadata';
import { RestApiClient } from 'twenty-client-sdk/rest';
import { defineFrontComponent } from 'twenty-sdk/define';
import { enqueueSnackbar, useTranslate } from 'twenty-sdk/front-component';
import { LightButton, MainButton } from 'twenty-ui/components/input';
import { Tag } from 'twenty-ui/primitives/data-display';
import {
  Checkbox,
  Field,
  Input,
  Select,
  Switch,
} from 'twenty-ui/primitives/input';
import { useTheme } from 'twenty-ui/theme';

import {
  APPLICATION_UNIVERSAL_IDENTIFIER,
  SETTINGS_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';
import {
  validateNotifuseBaseUrl,
  validateWorkspaceId,
} from 'src/notifuse/config';
import {
  DEFAULT_LIST_MAPPING,
  MAX_LIST_MAPPING_RULES,
  parseListMappingJson,
  validateListMapping,
  type ListMappingConfig,
  type ListSyncMode,
} from 'src/sync/list-mapping-schema';
import {
  DEFAULT_FIELD_MAPPING,
  MAX_FIELD_MAPPING_BYTES,
  MAX_JSON_ATTRIBUTES,
  NOTIFUSE_JSON_SLOTS,
  NOTIFUSE_NATIVE_FIELDS,
  NOTIFUSE_SCALAR_CUSTOM_FIELDS,
  parseFieldMappingJson,
  validateFieldMapping,
  type FieldMappingConfig,
  type NotifuseJsonSlot,
  type NotifuseNativeField,
  type NotifuseScalarCustomField,
} from 'src/sync/mapping-schema';
import { type StoredSyncIssue } from 'src/sync/sync-issues';
import {
  DEFAULT_TIMELINE_SYNC_CONFIG,
  hasAnyEnabledTimelineCategory,
  parseTimelineSyncJson,
  validateTimelineSyncConfig,
  type TimelineSyncConfig,
} from 'src/sync/timeline-config-schema';
import {
  formatLocalizedDateTime,
  formatLocalizedNumber,
  parseRouteError,
} from 'src/ui/api';
import {
  buildSourceFieldOptions,
  decodeSourceRef,
  encodeSourceRef,
  extractOpportunityStageOptions,
  UNMAPPED_VALUE,
  type MetadataFieldNode,
} from 'src/ui/field-options';

interface ConnectionFormValues {
  NOTIFUSE_API_URL: string;
  NOTIFUSE_CONSOLE_URL: string;
  NOTIFUSE_WORKSPACE_ID: string;
  CONTACT_SYNC_ENABLED: string;
  COMPANY_SYNC_ENABLED: string;
  SYNC_DELETE_ENABLED: string;
  WORKFLOW_ACTIONS_ENABLED: string;
}

const EMPTY_FORM: ConnectionFormValues = {
  NOTIFUSE_API_URL: '',
  NOTIFUSE_CONSOLE_URL: '',
  NOTIFUSE_WORKSPACE_ID: '',
  CONTACT_SYNC_ENABLED: 'false',
  COMPANY_SYNC_ENABLED: 'false',
  SYNC_DELETE_ENABLED: 'false',
  WORKFLOW_ACTIONS_ENABLED: 'false',
};

interface SyncStatusApiResponse {
  configured: boolean;
  hasApiKey: boolean;
  missing: string[];
  invalid: string | null;
  syncEnabled: boolean;
  syncDeleteEnabled: boolean;
  workflowActionsEnabled?: boolean;
  mappingValid: boolean;
  mappingError: string | null;
  mapping: FieldMappingConfig | null;
  listMappingValid?: boolean;
  listMappingError?: string | null;
  listMapping?: ListMappingConfig | null;
  activeListMappingsCount?: number;
  timelineSyncValid?: boolean;
  timelineSyncError?: string | null;
  timelineSyncConfig?: TimelineSyncConfig | null;
  customFieldLabels?: Record<string, string>;
  syncIssues?: StoredSyncIssue[];
  syncStatus: {
    inProgress: boolean;
    mode: 'full' | 'incremental' | 'company' | null;
    runId: string | null;
    startedAt: number | null;
    finishedAt: number | null;
    syncedCount: number;
    errorCount: number;
    companySyncedCount?: number;
    companyErrorCount?: number;
    lastError: string | null;
  };
  listSyncStatus?: {
    inProgress: boolean;
    mode: 'full' | 'incremental' | null;
    runId: string | null;
    startedAt: number | null;
    finishedAt: number | null;
    syncedCount: number;
    skippedCount: number;
    errorCount: number;
    unverifiedCount: number;
    lastError: string | null;
  };
  timelineSyncStatus?: {
    inProgress: boolean;
    runId: string | null;
    startedAt: number | null;
    finishedAt: number | null;
    createdCount: number;
    dedupedCount: number;
    skippedCount: number;
    errorCount: number;
    truncatedStreams: string[];
    lastError: string | null;
    lastWarning: string | null;
  };
}

interface TwentyListOption {
  id: string;
  name: string;
  description: string;
}

interface NotifuseListOption {
  id: string;
  name: string;
  isDoubleOptin: boolean;
  isPublic: boolean;
  description: string;
}

interface DraftListRule {
  rowId: string;
  twentyListId: string;
  notifuseListId: string;
  enabled: boolean;
  syncMode: ListSyncMode;
  skipDoubleOptIn: boolean;
}

const UNSELECTED_LIST_VALUE = '__unselected__';

interface TestConnectionResponse {
  ok: boolean;
  listsCount: number;
}

const DISABLED_JSON_SLOT = '__disabled__';

const Section = ({
  title,
  status,
  children,
}: {
  title: string;
  status?: ReactNode;
  children: ReactNode;
}) => {
  const theme = useTheme();
  return (
    <section
      style={{
        border: `1px solid ${theme.border.color.medium}`,
        borderRadius: theme.border.radius.md,
        padding: theme.spacing[4],
        display: 'flex',
        flexDirection: 'column',
        gap: theme.spacing[3],
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: theme.spacing[2] }}>
        <h3
          style={{
            margin: 0,
            fontSize: theme.font.size.lg,
            fontWeight: theme.font.weight.semiBold,
          }}
        >
          {title}
        </h3>
        {status}
      </div>
      {children}
    </section>
  );
};

const Settings = () => {
  const theme = useTheme();
  const { t, locale } = useTranslate();

  const [values, setValues] = useState<ConnectionFormValues>(EMPTY_FORM);
  const [savedApiUrl, setSavedApiUrl] = useState('');
  const [savedWorkspaceId, setSavedWorkspaceId] = useState('');
  const [savedSyncEnabled, setSavedSyncEnabled] = useState(false);
  const [savedWorkflowActionsEnabled, setSavedWorkflowActionsEnabled] = useState(false);
  const [savedMappingJson, setSavedMappingJson] = useState('');
  const [savedListMappingJson, setSavedListMappingJson] = useState('');
  const [savedTimelineConfigJson, setSavedTimelineConfigJson] = useState('');
  const [savedTimelineEnabled, setSavedTimelineEnabled] = useState(false);

  const [hasApiKey, setHasApiKey] = useState(false);
  const [newApiKey, setNewApiKey] = useState('');
  const [mapping, setMapping] = useState<FieldMappingConfig>(DEFAULT_FIELD_MAPPING);
  const [listMappingRevision, setListMappingRevision] = useState(1);
  const [listRules, setListRules] = useState<DraftListRule[]>([]);
  const [timelineConfig, setTimelineConfig] = useState<TimelineSyncConfig>(
    DEFAULT_TIMELINE_SYNC_CONFIG,
  );
  const [twentyLists, setTwentyLists] = useState<TwentyListOption[]>([]);
  const [notifuseLists, setNotifuseLists] = useState<NotifuseListOption[]>([]);
  const [customFieldLabels, setCustomFieldLabels] = useState<Record<string, string>>({});
  const [syncStatus, setSyncStatus] = useState<SyncStatusApiResponse['syncStatus'] | null>(
    null,
  );
  const [syncIssues, setSyncIssues] = useState<StoredSyncIssue[]>([]);
  const [listSyncStatus, setListSyncStatus] = useState<
    SyncStatusApiResponse['listSyncStatus'] | null
  >(null);
  const [timelineSyncStatus, setTimelineSyncStatus] = useState<
    SyncStatusApiResponse['timelineSyncStatus'] | null
  >(null);

  const [personFields, setPersonFields] = useState<MetadataFieldNode[]>([]);
  const [companyFields, setCompanyFields] = useState<MetadataFieldNode[]>([]);
  const [opportunityFields, setOpportunityFields] = useState<MetadataFieldNode[]>([]);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncingMappedLists, setSyncingMappedLists] = useState(false);
  const [syncingTimeline, setSyncingTimeline] = useState(false);
  const [creatingListRowId, setCreatingListRowId] = useState<string | null>(null);
  const [showScalarFields, setShowScalarFields] = useState(false);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const metadataClient = new MetadataApiClient();
      const restClient = new RestApiClient();

      const [appRes, statusRes, objectsRes, twentyListsRes, notifuseListsRes] =
        await Promise.all([
          metadataClient.query({
            findOneApplication: {
              __args: { universalIdentifier: APPLICATION_UNIVERSAL_IDENTIFIER },
              applicationVariables: { key: true, value: true, isSecret: true },
            },
          }),
          restClient.get<SyncStatusApiResponse>('/s/notifuse/sync-status'),
          metadataClient
            .query({
              objects: {
                __args: { filter: {}, paging: { first: 100 } },
                edges: {
                  node: {
                    nameSingular: true,
                    fieldsList: {
                      name: true,
                      label: true,
                      type: true,
                      options: true,
                      isActive: true,
                      isSystem: true,
                    },
                  },
                },
              },
            })
            .catch(() => null),
          restClient
            .get<{ lists?: TwentyListOption[] }>('/s/notifuse/twenty-lists')
            .catch(() => ({ lists: [] })),
          restClient
            .get<{ lists?: NotifuseListOption[] }>('/s/notifuse/lists')
            .catch(() => ({ lists: [] })),
        ]);

      const next: ConnectionFormValues = { ...EMPTY_FORM };
      let rawMappingJson = '';
      let rawListMappingJson = '';
      let rawTimelineSyncJson = '';

      for (const variable of appRes.findOneApplication?.applicationVariables ?? []) {
        if (variable.key in next) {
          next[variable.key as keyof ConnectionFormValues] = String(variable.value ?? '');
        }
        if (variable.key === 'FIELD_MAPPING_JSON') {
          rawMappingJson = String(variable.value ?? '');
        }
        if (variable.key === 'LIST_MAPPING_JSON') {
          rawListMappingJson = String(variable.value ?? '');
        }
        if (variable.key === 'TIMELINE_SYNC_JSON') {
          rawTimelineSyncJson = String(variable.value ?? '');
        }
      }

      setValues(next);
      const normalizedSavedUrl = validateNotifuseBaseUrl(next.NOTIFUSE_API_URL);
      setSavedApiUrl(normalizedSavedUrl.ok ? normalizedSavedUrl.url : '');
      setSavedWorkspaceId(next.NOTIFUSE_WORKSPACE_ID.trim());
      setSavedSyncEnabled(next.CONTACT_SYNC_ENABLED === 'true');
      setSavedWorkflowActionsEnabled(next.WORKFLOW_ACTIONS_ENABLED === 'true');
      setHasApiKey(Boolean(statusRes.hasApiKey));
      setSyncStatus(statusRes.syncStatus);
      setSyncIssues(statusRes.syncIssues ?? []);
      setListSyncStatus(statusRes.listSyncStatus ?? null);
      setTimelineSyncStatus(statusRes.timelineSyncStatus ?? null);
      setTwentyLists(Array.isArray(twentyListsRes?.lists) ? twentyListsRes.lists : []);
      setNotifuseLists(
        Array.isArray(notifuseListsRes?.lists) ? notifuseListsRes.lists : [],
      );
      setCustomFieldLabels(statusRes.customFieldLabels ?? {});

      const parsedMap = parseFieldMappingJson(rawMappingJson);
      const loadedMapping = parsedMap.ok
        ? parsedMap.config
        : (statusRes.mapping ?? DEFAULT_FIELD_MAPPING);
      setMapping(loadedMapping);
      setSavedMappingJson(JSON.stringify(loadedMapping));

      const parsedListMap = parseListMappingJson(rawListMappingJson);
      const loadedListMapping = parsedListMap.ok
        ? parsedListMap.config
        : (statusRes.listMapping ?? DEFAULT_LIST_MAPPING);
      setListMappingRevision(loadedListMapping.revision);

      const parsedTimeline = parseTimelineSyncJson(rawTimelineSyncJson);
      const loadedTimelineConfig = parsedTimeline.ok
        ? parsedTimeline.config
        : (statusRes.timelineSyncConfig ?? DEFAULT_TIMELINE_SYNC_CONFIG);
      setTimelineConfig(loadedTimelineConfig);
      setSavedTimelineConfigJson(JSON.stringify(loadedTimelineConfig));
      setSavedTimelineEnabled(loadedTimelineConfig.enabled);
      setListRules(
        loadedListMapping.mappings.map((rule, index) => ({
          rowId: `rule_${index}_${rule.twentyListId}_${rule.notifuseListId}`,
          twentyListId: rule.twentyListId,
          notifuseListId: rule.notifuseListId,
          enabled: rule.enabled,
          syncMode: rule.syncMode,
          skipDoubleOptIn: rule.skipDoubleOptIn,
        })),
      );
      setSavedListMappingJson(
        JSON.stringify({
          version: 1,
          revision: loadedListMapping.revision,
          ...(loadedListMapping.workspaceId
            ? { workspaceId: loadedListMapping.workspaceId }
            : {}),
          mappings: loadedListMapping.mappings,
        }),
      );

      if (Object.keys(loadedMapping.scalarCustom).length > 0) {
        setShowScalarFields(true);
      }

      const nodes = (objectsRes?.objects?.edges ?? []).map((e) => e.node);
      const findFields = (singular: string): MetadataFieldNode[] =>
        (nodes.find((n) => n.nameSingular === singular)?.fieldsList ?? []).map((f) => ({
          name: f.name,
          label: f.label,
          type: String(f.type),
          options: f.options,
          isActive: f.isActive ?? true,
          isSystem: f.isSystem ?? false,
        }));

      setPersonFields(findFields('person'));
      setCompanyFields(findFields('company'));
      setOpportunityFields(findFields('opportunity'));
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to load Notifuse settings.'));
      setLoadError(parsed.message);
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const setField = (key: keyof ConnectionFormValues, value: string) =>
    setValues((current) => ({ ...current, [key]: value }));

  const sourceFieldItems = useMemo(() => {
    const dynamic = buildSourceFieldOptions(
      personFields,
      companyFields,
      mapping,
      t('Person'),
      t('Company'),
    );
    return [{ value: UNMAPPED_VALUE, label: t('Not mapped') }, ...dynamic];
  }, [personFields, companyFields, mapping, t]);

  const stageOptions = useMemo(
    () =>
      extractOpportunityStageOptions(opportunityFields, [
        ...mapping.opportunities.wonStages,
        ...mapping.opportunities.closedStages,
      ]),
    [opportunityFields, mapping.opportunities.wonStages, mapping.opportunities.closedStages],
  );

  const formatCustomFieldLabel = useCallback(
    (slot: string): string => {
      const custom = customFieldLabels[slot]?.trim();
      return custom ? `${custom} (${slot})` : slot;
    },
    [customFieldLabels],
  );

  const jsonSlotItems = useMemo(
    () => [
      { value: DISABLED_JSON_SLOT, label: t('Disabled (no JSON attributes)') },
      ...NOTIFUSE_JSON_SLOTS.map((slot) => ({
        value: slot,
        label: formatCustomFieldLabel(slot),
      })),
    ],
    [t, formatCustomFieldLabel],
  );

  const mappingBytes = useMemo(
    () => new TextEncoder().encode(JSON.stringify(mapping)).length,
    [mapping],
  );

  const mappingValidation = useMemo(() => validateFieldMapping(mapping), [mapping]);

  const normalizedCandidateUrl = useMemo(
    () => validateNotifuseBaseUrl(values.NOTIFUSE_API_URL),
    [values.NOTIFUSE_API_URL],
  );

  const apiUrlChanged =
    Boolean(savedApiUrl) &&
    normalizedCandidateUrl.ok &&
    normalizedCandidateUrl.url !== savedApiUrl;

  const workspaceChanged =
    Boolean(savedWorkspaceId) &&
    values.NOTIFUSE_WORKSPACE_ID.trim() !== savedWorkspaceId;

  const twentyListById = useMemo(
    () => new Map(twentyLists.map((list) => [list.id, list])),
    [twentyLists],
  );

  const notifuseListById = useMemo(
    () => new Map(notifuseLists.map((list) => [list.id, list])),
    [notifuseLists],
  );

  const listSyncModeItems = useMemo(
    () => [
      {
        value: 'add_only',
        label: t('Add only (shared list)'),
      },
      {
        value: 'add_and_remove',
        label: t('Managed by Twenty (add and remove)'),
      },
    ],
    [t],
  );

  const candidateListMapping = useMemo<ListMappingConfig>(() => {
    const ws = values.NOTIFUSE_WORKSPACE_ID.trim();
    return {
      version: 1,
      revision: listMappingRevision,
      ...(ws ? { workspaceId: ws } : {}),
      mappings: listRules.map((rule) => ({
        twentyListId: rule.twentyListId,
        notifuseListId: rule.notifuseListId,
        enabled: rule.enabled,
        syncMode: rule.syncMode,
        skipDoubleOptIn: rule.skipDoubleOptIn,
      })),
    };
  }, [listRules, listMappingRevision, values.NOTIFUSE_WORKSPACE_ID]);

  const listMappingValidation = useMemo(() => {
    for (const rule of listRules) {
      if (!rule.twentyListId || !rule.notifuseListId) {
        return {
          ok: false as const,
          error: t(
            'Select both a Twenty list and a Notifuse list for every mapping row.',
          ),
        };
      }
      const target = notifuseListById.get(rule.notifuseListId);
      if (rule.enabled && target?.isDoubleOptin && !rule.skipDoubleOptIn) {
        return {
          ok: false as const,
          error: t(
            'Check "Skip double opt-in" or pause the rule for double opt-in list "{name}".',
            { name: target.name },
          ),
        };
      }
    }
    return validateListMapping(candidateListMapping);
  }, [listRules, notifuseListById, candidateListMapping, t]);

  const listSettingsDirty = useMemo(() => {
    if (apiUrlChanged || workspaceChanged || Boolean(newApiKey.trim())) return true;
    if (JSON.stringify(mapping) !== savedMappingJson) return true;
    return JSON.stringify(candidateListMapping) !== savedListMappingJson;
  }, [
    apiUrlChanged,
    workspaceChanged,
    newApiKey,
    mapping,
    savedMappingJson,
    candidateListMapping,
    savedListMappingJson,
  ]);

  const enabledListRulesCount = useMemo(
    () => listRules.filter((rule) => rule.enabled && rule.twentyListId && rule.notifuseListId).length,
    [listRules],
  );

  const candidateTimelineConfig = useMemo<TimelineSyncConfig>(() => {
    const normalizedUrl = validateNotifuseBaseUrl(values.NOTIFUSE_API_URL);
    return {
      ...timelineConfig,
      workspaceId: values.NOTIFUSE_WORKSPACE_ID.trim() || undefined,
      apiUrl: normalizedUrl.ok ? normalizedUrl.url : undefined,
    };
  }, [timelineConfig, values.NOTIFUSE_API_URL, values.NOTIFUSE_WORKSPACE_ID]);

  const timelineConfigValidation = useMemo(
    () => validateTimelineSyncConfig(candidateTimelineConfig),
    [candidateTimelineConfig],
  );

  const timelineSettingsDirty = useMemo(() => {
    if (apiUrlChanged || workspaceChanged || Boolean(newApiKey.trim())) return true;
    return JSON.stringify(candidateTimelineConfig) !== savedTimelineConfigJson;
  }, [
    apiUrlChanged,
    workspaceChanged,
    newApiKey,
    candidateTimelineConfig,
    savedTimelineConfigJson,
  ]);

  const handleSyncTimeline = async () => {
    setSyncingTimeline(true);
    try {
      const res = await new RestApiClient().post<{
        queued?: boolean;
        alreadyRunning?: boolean;
        followUpMarked?: boolean;
      }>('/s/notifuse/sync-timeline', {
        expectedRevision: timelineConfig.revision,
      });
      await enqueueSnackbar({
        message: res.alreadyRunning
          ? t('A timeline sync is already running; a follow-up check has been scheduled.')
          : t('Timeline synchronization started in the background.'),
        variant: 'success',
      });
      await loadSettings();
    } catch (err) {
      const parsed = parseRouteError(
        err,
        t('Failed to start timeline synchronization.'),
      );
      await enqueueSnackbar({ message: parsed.message, variant: 'error' });
    } finally {
      setSyncingTimeline(false);
    }
  };

  const handleAddListRule = () => {
    if (listRules.length >= MAX_LIST_MAPPING_RULES) return;
    setListRules((current) => [
      ...current,
      {
        rowId: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        twentyListId: '',
        notifuseListId: '',
        enabled: true,
        syncMode: 'add_only',
        skipDoubleOptIn: false,
      },
    ]);
  };

  const handleUpdateListRule = (
    rowId: string,
    patch: Partial<Omit<DraftListRule, 'rowId'>>,
  ) => {
    setListRules((current) =>
      current.map((rule) => (rule.rowId === rowId ? { ...rule, ...patch } : rule)),
    );
  };

  const handleRemoveListRule = (rowId: string) => {
    setListRules((current) => current.filter((rule) => rule.rowId !== rowId));
  };

  const handleCreateNotifuseListForRow = async (rule: DraftListRule) => {
    const sourceList = twentyListById.get(rule.twentyListId);
    if (!sourceList) return;
    setCreatingListRowId(rule.rowId);
    try {
      const res = await new RestApiClient().post<{ list: NotifuseListOption }>(
        '/s/notifuse/create-list',
        {
          name: sourceList.name,
          description: sourceList.description,
        },
      );
      const created = res.list;
      setNotifuseLists((current) => {
        if (current.some((item) => item.id === created.id)) return current;
        return [...current, created];
      });
      handleUpdateListRule(rule.rowId, {
        notifuseListId: created.id,
        syncMode: 'add_and_remove',
        skipDoubleOptIn: false,
      });
      await enqueueSnackbar({
        message: t(
          'Created private list "{name}" ({id}) in Notifuse. Click Save settings to activate sync.',
          { name: created.name, id: created.id },
        ),
        variant: 'success',
      });
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to create Notifuse list.'));
      await enqueueSnackbar({ message: parsed.message, variant: 'error' });
    } finally {
      setCreatingListRowId(null);
    }
  };

  const handleSyncMappedLists = async () => {
    setSyncingMappedLists(true);
    try {
      await new RestApiClient().post('/s/notifuse/sync-mapped-lists', {});
      await enqueueSnackbar({
        message: t('Mapped list synchronization started in the background.'),
        variant: 'success',
      });
      await loadSettings();
    } catch (err) {
      const parsed = parseRouteError(
        err,
        t('Failed to start mapped list synchronization.'),
      );
      await enqueueSnackbar({ message: parsed.message, variant: 'error' });
    } finally {
      setSyncingMappedLists(false);
    }
  };

  const nativeFieldLabel = (field: NotifuseNativeField): string => {
    switch (field) {
      case 'first_name':
        return t('First name (first_name)');
      case 'last_name':
        return t('Last name (last_name)');
      case 'full_name':
        return t('Full name (full_name)');
      case 'job_title':
        return t('Job title (job_title)');
      case 'phone':
        return t('Phone (phone)');
      case 'language':
        return t('Language (ISO 639-1, language)');
      case 'timezone':
        return t('Timezone (timezone)');
      case 'address_line_1':
        return t('Address line 1 (address_line_1)');
      case 'address_line_2':
        return t('Address line 2 (address_line_2)');
      case 'postcode':
        return t('Postcode (postcode)');
      case 'state':
        return t('State / Region (state)');
      case 'country':
        return t('Country (country)');
      case 'tracking_opens_consent':
        return t('Email open tracking consent (tracking_opens_consent)');
      case 'tracking_clicks_consent':
        return t('Click tracking consent (tracking_clicks_consent)');
    }
  };

  const updateNativeMapping = (field: NotifuseNativeField, encoded: string | null) => {
    const ref = decodeSourceRef(encoded);
    setMapping((current) => {
      const nextNative = { ...current.native };
      if (ref) nextNative[field] = ref;
      else delete nextNative[field];
      return { ...current, native: nextNative };
    });
  };

  const updateScalarMapping = (
    field: NotifuseScalarCustomField,
    encoded: string | null,
  ) => {
    const ref = decodeSourceRef(encoded);
    setMapping((current) => {
      const nextScalar = { ...current.scalarCustom };
      if (ref) nextScalar[field] = ref;
      else delete nextScalar[field];
      return { ...current, scalarCustom: nextScalar };
    });
  };

  const handleAddJsonAttribute = () => {
    if (mapping.jsonAttributes.length >= MAX_JSON_ATTRIBUTES) return;
    setMapping((current) => ({
      ...current,
      jsonAttributes: [
        ...current.jsonAttributes,
        {
          key: `attr_${current.jsonAttributes.length + 1}`,
          source: { object: 'company', path: 'name' },
        },
      ],
    }));
  };

  const handleUpdateJsonAttrKey = (index: number, key: string) => {
    setMapping((current) => {
      const next = [...current.jsonAttributes];
      const existing = next[index];
      if (!existing) return current;
      next[index] = { ...existing, key };
      return { ...current, jsonAttributes: next };
    });
  };

  const handleUpdateJsonAttrSource = (index: number, encoded: string | null) => {
    const ref = decodeSourceRef(encoded);
    if (!ref) return;
    setMapping((current) => {
      const next = [...current.jsonAttributes];
      const existing = next[index];
      if (!existing) return current;
      next[index] = { ...existing, source: ref };
      return { ...current, jsonAttributes: next };
    });
  };

  const handleRemoveJsonAttribute = (index: number) => {
    setMapping((current) => ({
      ...current,
      jsonAttributes: current.jsonAttributes.filter((_, i) => i !== index),
    }));
  };

  const toggleStage = (
    target: 'wonStages' | 'closedStages',
    stageValue: string,
    checked: boolean,
  ) => {
    setMapping((current) => {
      const list = current.opportunities[target];
      const nextList = checked
        ? Array.from(new Set([...list, stageValue]))
        : list.filter((s) => s !== stageValue);
      return {
        ...current,
        opportunities: { ...current.opportunities, [target]: nextList },
      };
    });
  };

  const handleTestConnection = async () => {
    const urlCheck = validateNotifuseBaseUrl(values.NOTIFUSE_API_URL);
    if (!urlCheck.ok) {
      await enqueueSnackbar({ message: urlCheck.error, variant: 'error' });
      return;
    }
    const wsCheck = validateWorkspaceId(values.NOTIFUSE_WORKSPACE_ID);
    if (!wsCheck.ok) {
      await enqueueSnackbar({ message: wsCheck.error, variant: 'error' });
      return;
    }
    if (apiUrlChanged && !newApiKey.trim()) {
      await enqueueSnackbar({
        message: t('Enter the API key for the new Notifuse API URL before testing.'),
        variant: 'error',
      });
      return;
    }

    setTesting(true);
    try {
      const res = await new RestApiClient().post<TestConnectionResponse>(
        '/s/notifuse/test-connection',
        {
          apiUrl: values.NOTIFUSE_API_URL.trim(),
          workspaceId: values.NOTIFUSE_WORKSPACE_ID.trim(),
          ...(newApiKey.trim() ? { apiKey: newApiKey.trim() } : {}),
        },
      );
      await enqueueSnackbar({
        message: t('Connected to Notifuse (lists found: {count}).', {
          count: formatLocalizedNumber(res.listsCount ?? 0, locale),
        }),
        variant: 'success',
      });
    } catch (err) {
      const parsed = parseRouteError(err, t('Connection test failed.'));
      await enqueueSnackbar({ message: parsed.message, variant: 'error' });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    const urlCheck = validateNotifuseBaseUrl(values.NOTIFUSE_API_URL);
    if (!urlCheck.ok) {
      await enqueueSnackbar({ message: urlCheck.error, variant: 'error' });
      return;
    }
    const wsCheck = validateWorkspaceId(values.NOTIFUSE_WORKSPACE_ID);
    if (!wsCheck.ok) {
      await enqueueSnackbar({ message: wsCheck.error, variant: 'error' });
      return;
    }
    if (values.NOTIFUSE_CONSOLE_URL.trim()) {
      const consoleCheck = validateNotifuseBaseUrl(values.NOTIFUSE_CONSOLE_URL);
      if (!consoleCheck.ok) {
        await enqueueSnackbar({
          message: `Console URL: ${consoleCheck.error}`,
          variant: 'error',
        });
        return;
      }
    }
    if (apiUrlChanged && !newApiKey.trim()) {
      await enqueueSnackbar({
        message: t('Enter a new API key when changing the Notifuse API URL.'),
        variant: 'error',
      });
      return;
    }
    if (!mappingValidation.ok) {
      await enqueueSnackbar({ message: mappingValidation.error, variant: 'error' });
      return;
    }
    if (!listMappingValidation.ok) {
      await enqueueSnackbar({
        message: listMappingValidation.error,
        variant: 'error',
      });
      return;
    }
    if (!timelineConfigValidation.ok) {
      await enqueueSnackbar({
        message: timelineConfigValidation.error,
        variant: 'error',
      });
      return;
    }

    setSaving(true);
    try {
      const client = new MetadataApiClient();
      const setVar = async (key: string, value: string) => {
        await client.mutation({
          updateOneApplicationVariable: { __args: { key, value } },
        });
      };

      const nextMappingSerialized = JSON.stringify(mappingValidation.config);
      const mappingChanged = nextMappingSerialized !== savedMappingJson;
      const finalMapping: FieldMappingConfig = mappingChanged
        ? { ...mappingValidation.config, revision: mappingValidation.config.revision + 1 }
        : mappingValidation.config;
      const finalMappingJson = JSON.stringify(finalMapping);

      const listMappingToCheck: ListMappingConfig = {
        ...listMappingValidation.config,
        workspaceId: wsCheck.workspaceId,
      };
      const nextListMappingSerialized = JSON.stringify(listMappingToCheck);
      const listMappingChanged = nextListMappingSerialized !== savedListMappingJson;
      const finalListMapping: ListMappingConfig = listMappingChanged
        ? { ...listMappingToCheck, revision: listMappingToCheck.revision + 1 }
        : listMappingToCheck;
      const finalListMappingJson = JSON.stringify(finalListMapping);

      const timelineToCheck: TimelineSyncConfig = {
        ...timelineConfigValidation.config,
        workspaceId: wsCheck.workspaceId,
        apiUrl: urlCheck.url,
      };
      const nextTimelineSerialized = JSON.stringify(timelineToCheck);
      const timelineChanged = nextTimelineSerialized !== savedTimelineConfigJson;
      const finalTimelineConfig: TimelineSyncConfig = timelineChanged
        ? {
            ...timelineToCheck,
            revision: timelineToCheck.revision + 1,
            savedAt: new Date().toISOString(),
          }
        : timelineToCheck;
      const finalTimelineJson = JSON.stringify(finalTimelineConfig);

      // Pause contact sync, workflow actions, list sync, and timeline sync BEFORE
      // rotating API URL or workspace ID so in-flight jobs never mix credentials and sources.
      if ((apiUrlChanged || workspaceChanged) && savedSyncEnabled) {
        await setVar('CONTACT_SYNC_ENABLED', 'false');
      }
      if ((apiUrlChanged || workspaceChanged) && savedWorkflowActionsEnabled) {
        await setVar('WORKFLOW_ACTIONS_ENABLED', 'false');
      }
      if ((apiUrlChanged || workspaceChanged) && listRules.length > 0) {
        await setVar(
          'LIST_MAPPING_JSON',
          JSON.stringify({
            ...finalListMapping,
            mappings: finalListMapping.mappings.map((rule) => ({
              ...rule,
              enabled: false,
            })),
          }),
        );
      }
      if ((apiUrlChanged || workspaceChanged) && savedTimelineEnabled) {
        await setVar(
          'TIMELINE_SYNC_JSON',
          JSON.stringify({
            ...finalTimelineConfig,
            enabled: false,
          }),
        );
      }

      if (apiUrlChanged) {
        // Clear the stored API key BEFORE rotating NOTIFUSE_API_URL so concurrent
        // requests never send the new key to the old host or the old key to the new host.
        await setVar('NOTIFUSE_API_KEY', '');
      }
      await setVar('NOTIFUSE_API_URL', urlCheck.url);
      await setVar('NOTIFUSE_CONSOLE_URL', values.NOTIFUSE_CONSOLE_URL.trim());
      await setVar('NOTIFUSE_WORKSPACE_ID', wsCheck.workspaceId);
      if (newApiKey.trim()) {
        await setVar('NOTIFUSE_API_KEY', newApiKey.trim());
      }
      await setVar('SYNC_DELETE_ENABLED', values.SYNC_DELETE_ENABLED);
      await setVar('FIELD_MAPPING_JSON', finalMappingJson);
      await setVar('COMPANY_SYNC_ENABLED', values.COMPANY_SYNC_ENABLED);
      await setVar('CONTACT_SYNC_ENABLED', values.CONTACT_SYNC_ENABLED);
      await setVar('WORKFLOW_ACTIONS_ENABLED', values.WORKFLOW_ACTIONS_ENABLED);
      // Write LIST_MAPPING_JSON and TIMELINE_SYNC_JSON last so workers observe committed credentials.
      await setVar('LIST_MAPPING_JSON', finalListMappingJson);
      await setVar('TIMELINE_SYNC_JSON', finalTimelineJson);

      setMapping(finalMapping);
      setSavedMappingJson(finalMappingJson);
      setListMappingRevision(finalListMapping.revision);
      setSavedListMappingJson(finalListMappingJson);
      setTimelineConfig(finalTimelineConfig);
      setSavedTimelineConfigJson(finalTimelineJson);
      setSavedTimelineEnabled(finalTimelineConfig.enabled);
      setSavedApiUrl(urlCheck.url);
      setSavedWorkspaceId(wsCheck.workspaceId);
      setSavedSyncEnabled(values.CONTACT_SYNC_ENABLED === 'true');
      setSavedWorkflowActionsEnabled(values.WORKFLOW_ACTIONS_ENABLED === 'true');
      if (newApiKey.trim()) {
        setHasApiKey(true);
        setNewApiKey('');
      }

      await enqueueSnackbar({ message: t('Settings saved.'), variant: 'success' });
      await loadSettings();
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to save settings.'));
      await enqueueSnackbar({ message: parsed.message, variant: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const handleSyncAll = async () => {
    setSyncingAll(true);
    try {
      await new RestApiClient().post('/s/notifuse/sync-all', {});
      await enqueueSnackbar({
        message: t('Full contact synchronization started in the background.'),
        variant: 'success',
      });
      await loadSettings();
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to start synchronization.'));
      await enqueueSnackbar({ message: parsed.message, variant: 'error' });
    } finally {
      setSyncingAll(false);
    }
  };

  const describeIssue = (issue: StoredSyncIssue): string => {
    switch (issue.code) {
      case 'contact_identity_conflict':
        return t(
          'Two Notifuse contacts match this Person: one by email, one by external ID.',
        );
      case 'company_domain_skipped':
        return t(
          'Domain left out: {domain} (refused or already used).',
          { domain: issue.detail },
        );
      case 'companies_unsupported':
        return t('Companies need Notifuse 46.0 or later.');
      case 'companies_forbidden':
        return t('Companies need an API key with Contacts read and write.');
      case 'companies_failed':
        return t('Companies not synced: {reason}', { reason: issue.detail });
      case 'contact_link_skipped':
        return t('Company left out: {reason}', { reason: issue.detail });
      case 'rejected':
        return t('Notifuse refused this record: {reason}', { reason: issue.detail });
    }
  };

  const muted = {
    color: theme.font.color.tertiary,
    fontSize: theme.font.size.sm,
    margin: 0,
    lineHeight: 1.5,
  };

  if (loading) {
    return (
      <div style={{ fontFamily: theme.font.family, ...muted }}>
        {t('Loading Notifuse settings…')}
      </div>
    );
  }

  if (loadError) {
    return (
      <div
        style={{
          fontFamily: theme.font.family,
          display: 'flex',
          flexDirection: 'column',
          gap: theme.spacing[3],
        }}
      >
        <div style={{ color: theme.font.color.danger }}>{loadError}</div>
        <div>
          <LightButton onClick={loadSettings}>{t('Retry')}</LightButton>
        </div>
      </div>
    );
  }

  const connected = Boolean(
    values.NOTIFUSE_API_URL.trim() && values.NOTIFUSE_WORKSPACE_ID.trim() && hasApiKey,
  );

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: theme.spacing[4],
        color: theme.font.color.primary,
        fontFamily: theme.font.family,
        maxWidth: 780,
        paddingBottom: theme.spacing[6],
      }}
    >
      <Section
        title={t('Connection')}
        status={
          <Tag color={connected ? 'green' : 'gray'}>
            {connected ? t('Configured') : t('Not configured')}
          </Tag>
        }
      >
        <Field.Root>
          <Field.Label>{t('Notifuse API URL')}</Field.Label>
          <Input
            value={values.NOTIFUSE_API_URL}
            placeholder="https://acme.notifuse.cloud"
            onChange={(event) => setField('NOTIFUSE_API_URL', event.currentTarget.value)}
          />
        </Field.Root>

        <Field.Root>
          <Field.Label>{t('Notifuse Console URL (optional)')}</Field.Label>
          <Input
            value={values.NOTIFUSE_CONSOLE_URL}
            placeholder={t('Leave blank if same as API URL')}
            onChange={(event) =>
              setField('NOTIFUSE_CONSOLE_URL', event.currentTarget.value)
            }
          />
        </Field.Root>

        <div style={{ display: 'flex', gap: theme.spacing[3], flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 220 }}>
            <Field.Root>
              <Field.Label>{t('Workspace ID')}</Field.Label>
              <Input
                value={values.NOTIFUSE_WORKSPACE_ID}
                placeholder="acme"
                onChange={(event) =>
                  setField('NOTIFUSE_WORKSPACE_ID', event.currentTarget.value)
                }
              />
            </Field.Root>
          </div>
          <div style={{ flex: 1, minWidth: 220 }}>
            <Field.Root>
              <Field.Label>{t('API key')}</Field.Label>
              <Input
                type="password"
                value={newApiKey}
                placeholder={
                  hasApiKey ? t('•••••••••••• (saved)') : t('Paste your API key')
                }
                onChange={(event) => setNewApiKey(event.currentTarget.value)}
              />
            </Field.Root>
          </div>
        </div>

        <p style={muted}>
          {t('Create a key in Notifuse under Settings › Team & API keys.')}
        </p>

        {apiUrlChanged && !newApiKey.trim() && (
          <p style={{ ...muted, color: theme.font.color.danger }}>
            {t('New API URL: enter the API key of that server.')}
          </p>
        )}

        <div style={{ display: 'flex', gap: theme.spacing[2] }}>
          <LightButton
            onClick={handleTestConnection}
            loading={testing}
            disabled={testing || saving}
          >
            {t('Test connection')}
          </LightButton>
        </div>
      </Section>

      <Section
        title={t('Contact synchronization')}
        status={
          <Tag color={values.CONTACT_SYNC_ENABLED === 'true' ? 'green' : 'gray'}>
            {values.CONTACT_SYNC_ENABLED === 'true' ? t('Active') : t('Paused')}
          </Tag>
        }
      >
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: theme.spacing[2] }}>
          <Switch
            checked={values.CONTACT_SYNC_ENABLED === 'true'}
            onCheckedChange={(checked) =>
              setField('CONTACT_SYNC_ENABLED', checked ? 'true' : 'false')
            }
          />
          <span>{t('Sync every Person with an email to Notifuse')}</span>
        </label>
        <p style={muted}>
          {t('Does not change list subscriptions.')}
        </p>

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: theme.spacing[2] }}>
          <Switch
            checked={values.COMPANY_SYNC_ENABLED === 'true'}
            onCheckedChange={(checked) =>
              setField('COMPANY_SYNC_ENABLED', checked ? 'true' : 'false')
            }
          />
          <span>{t('Sync Companies')}</span>
        </label>
        <p style={muted}>
          {t('Links each contact to its company. Needs contact sync and Notifuse 46.0 or later.')}
        </p>

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: theme.spacing[2] }}>
          <Switch
            checked={values.SYNC_DELETE_ENABLED === 'true'}
            onCheckedChange={(checked) =>
              setField('SYNC_DELETE_ENABLED', checked ? 'true' : 'false')
            }
          />
          <span>{t('Delete the Notifuse contact when a Person is permanently deleted')}</span>
        </label>
        <p style={muted}>
          {t('A Person in the trash keeps their contact.')}
        </p>

        {syncStatus && (
          <div
            style={{
              border: `1px solid ${theme.border.color.light}`,
              borderRadius: theme.border.radius.md,
              padding: theme.spacing[3],
              background: theme.background.secondary,
              display: 'flex',
              flexDirection: 'column',
              gap: theme.spacing[1],
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: theme.spacing[2] }}>
              <span style={{ fontWeight: theme.font.weight.medium }}>
                {t('Sync status')}
              </span>
              {syncStatus.inProgress ? (
                <Tag color="blue">{t('Running')}</Tag>
              ) : (
                <Tag color="gray">{t('Idle')}</Tag>
              )}
            </div>
            {syncStatus.finishedAt && (
              <p style={muted}>
                {t('Last run ended: {date} · Synced: {synced} · Failed: {failed}', {
                  date: formatLocalizedDateTime(syncStatus.finishedAt, locale),
                  synced: formatLocalizedNumber(syncStatus.syncedCount, locale),
                  failed: formatLocalizedNumber(syncStatus.errorCount, locale),
                })}
              </p>
            )}
            {Boolean(syncStatus.companySyncedCount || syncStatus.companyErrorCount) && (
              <p style={muted}>
                {t('Companies synced: {synced} · Failed: {failed}', {
                  synced: formatLocalizedNumber(syncStatus.companySyncedCount ?? 0, locale),
                  failed: formatLocalizedNumber(syncStatus.companyErrorCount ?? 0, locale),
                })}
              </p>
            )}
            {syncStatus.lastError && (
              <p style={{ ...muted, color: theme.font.color.danger }}>
                {syncStatus.lastError}
              </p>
            )}
          </div>
        )}

        {syncIssues.length > 0 && (
          <div
            style={{
              border: `1px solid ${theme.border.color.light}`,
              borderRadius: theme.border.radius.md,
              padding: theme.spacing[3],
              background: theme.background.secondary,
              display: 'flex',
              flexDirection: 'column',
              gap: theme.spacing[2],
              maxHeight: 280,
              overflowY: 'auto',
            }}
          >
            <span style={{ fontWeight: theme.font.weight.medium }}>
              {t('Records to check')}
            </span>
            {syncIssues.map((issue) => (
              <div key={`${issue.kind}:${issue.id}`}>
                <div style={{ overflowWrap: 'anywhere' }}>{issue.label}</div>
                <p style={{ ...muted, overflowWrap: 'anywhere' }}>{describeIssue(issue)}</p>
              </div>
            ))}
          </div>
        )}

        <div style={{ display: 'flex', gap: theme.spacing[2], alignItems: 'center' }}>
          <LightButton
            onClick={handleSyncAll}
            loading={syncingAll}
            disabled={syncingAll || !connected || Boolean(syncStatus?.inProgress)}
          >
            {t('Sync all contacts now')}
          </LightButton>
        </div>
        <p style={muted}>
          {t('Imports all existing records.')}
        </p>
      </Section>

      <Section
        title={t('Twenty lists to Notifuse lists')}
        status={
          <Tag color={enabledListRulesCount > 0 ? 'green' : 'gray'}>
            {enabledListRulesCount > 0
              ? t('{count} active', {
                  count: formatLocalizedNumber(enabledListRulesCount, locale),
                })
              : t('No mappings')}
          </Tag>
        }
      >
        <p style={muted}>
          {t('One-way, from Twenty to Notifuse. Unsubscribes in Notifuse are kept.')}
        </p>

        {twentyLists.length === 0 && (
          <p style={muted}>
            {t('No lists in Twenty yet. Create one, then reload.')}
          </p>
        )}

        {listRules.map((rule, index) => {
          const twentyMissing =
            Boolean(rule.twentyListId) && !twentyListById.has(rule.twentyListId);
          const notifuseTarget = rule.notifuseListId
            ? notifuseListById.get(rule.notifuseListId)
            : undefined;
          const notifuseMissing =
            Boolean(rule.notifuseListId) && !notifuseTarget;

          const twentyItems = [
            { value: UNSELECTED_LIST_VALUE, label: t('Choose a Twenty list') },
            ...twentyLists.map((list) => ({ value: list.id, label: list.name })),
            ...(twentyMissing
              ? [
                  {
                    value: rule.twentyListId,
                    label: t('Deleted Twenty list ({id})', {
                      id: rule.twentyListId.slice(0, 8),
                    }),
                  },
                ]
              : []),
          ];

          const notifuseItems = [
            { value: UNSELECTED_LIST_VALUE, label: t('Choose a Notifuse list') },
            ...notifuseLists.map((list) => ({
              value: list.id,
              label: list.isDoubleOptin
                ? t('{name} (Double opt-in)', { name: list.name })
                : list.name,
            })),
            ...(notifuseMissing
              ? [
                  {
                    value: rule.notifuseListId,
                    label: t('Missing Notifuse list ({id})', {
                      id: rule.notifuseListId,
                    }),
                  },
                ]
              : []),
          ];

          const canCreateInNotifuse =
            connected &&
            !apiUrlChanged &&
            !workspaceChanged &&
            Boolean(rule.twentyListId) &&
            !twentyMissing &&
            !rule.notifuseListId;

          return (
            <div
              key={rule.rowId}
              style={{
                border: `1px solid ${theme.border.color.light}`,
                borderRadius: theme.border.radius.md,
                padding: theme.spacing[3],
                background: theme.background.secondary,
                display: 'flex',
                flexDirection: 'column',
                gap: theme.spacing[2],
              }}
            >
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: theme.spacing[2],
                  alignItems: 'end',
                }}
              >
                <Field.Root style={{ position: 'relative' }}>
                  <Field.Label>{t('Twenty list')}</Field.Label>
                  <Select.Root
                    name={`twenty-list-${index}`}
                    value={rule.twentyListId || UNSELECTED_LIST_VALUE}
                    onValueChange={(val) =>
                      handleUpdateListRule(rule.rowId, {
                        twentyListId:
                          !val || val === UNSELECTED_LIST_VALUE ? '' : val,
                      })
                    }
                    items={twentyItems}
                  >
                    <Select.Trigger
                      aria-label={`twenty-list-${index}`}
                      style={{ width: '100%' }}
                    >
                      <Select.Value placeholder={t('Choose a Twenty list')} />
                      <Select.Icon />
                    </Select.Trigger>
                    <Select.Positioner
                      side="bottom"
                      align="start"
                      sideOffset={4}
                      alignItemWithTrigger={false}
                      collisionAvoidance={{
                        side: 'flip',
                        align: 'shift',
                        fallbackAxisSide: 'none',
                      }}
                    >
                      <Select.Popup style={{ maxWidth: '100%', maxHeight: 280 }}>
                        {twentyItems.map((item) => (
                          <Select.Item key={item.value} value={item.value}>
                            <Select.ItemText>{item.label}</Select.ItemText>
                            <Select.ItemIndicator />
                          </Select.Item>
                        ))}
                      </Select.Popup>
                    </Select.Positioner>
                  </Select.Root>
                </Field.Root>

                <Field.Root style={{ position: 'relative' }}>
                  <Field.Label>{t('Notifuse list')}</Field.Label>
                  <Select.Root
                    name={`notifuse-list-${index}`}
                    value={rule.notifuseListId || UNSELECTED_LIST_VALUE}
                    onValueChange={(val) => {
                      const nextId =
                        !val || val === UNSELECTED_LIST_VALUE ? '' : val;
                      handleUpdateListRule(rule.rowId, {
                        notifuseListId: nextId,
                        skipDoubleOptIn: false,
                      });
                    }}
                    items={notifuseItems}
                  >
                    <Select.Trigger
                      aria-label={`notifuse-list-${index}`}
                      style={{ width: '100%' }}
                    >
                      <Select.Value placeholder={t('Choose a Notifuse list')} />
                      <Select.Icon />
                    </Select.Trigger>
                    <Select.Positioner
                      side="bottom"
                      align="start"
                      sideOffset={4}
                      alignItemWithTrigger={false}
                      collisionAvoidance={{
                        side: 'flip',
                        align: 'shift',
                        fallbackAxisSide: 'none',
                      }}
                    >
                      <Select.Popup style={{ maxWidth: '100%', maxHeight: 280 }}>
                        {notifuseItems.map((item) => (
                          <Select.Item key={item.value} value={item.value}>
                            <Select.ItemText>{item.label}</Select.ItemText>
                            <Select.ItemIndicator />
                          </Select.Item>
                        ))}
                      </Select.Popup>
                    </Select.Positioner>
                  </Select.Root>
                </Field.Root>
              </div>

              {canCreateInNotifuse && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: theme.spacing[2],
                    flexWrap: 'wrap',
                  }}
                >
                  <LightButton
                    onClick={() => void handleCreateNotifuseListForRow(rule)}
                    loading={creatingListRowId === rule.rowId}
                    disabled={creatingListRowId !== null || saving}
                  >
                    {t('Create in Notifuse')}
                  </LightButton>
                  <span style={muted}>
                    {t('Private, single opt-in. For double opt-in, create the list in Notifuse.')}
                  </span>
                </div>
              )}

              <div
                style={{
                  display: 'flex',
                  gap: theme.spacing[3],
                  alignItems: 'end',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ flex: 1, minWidth: 240 }}>
                  <Field.Root style={{ position: 'relative' }}>
                    <Field.Label>{t('Sync mode')}</Field.Label>
                    <Select.Root
                      name={`list-sync-mode-${index}`}
                      value={rule.syncMode}
                      onValueChange={(val) => {
                        if (val === 'add_only' || val === 'add_and_remove') {
                          handleUpdateListRule(rule.rowId, { syncMode: val });
                        }
                      }}
                      items={listSyncModeItems}
                    >
                      <Select.Trigger
                        aria-label={`list-sync-mode-${index}`}
                        style={{ width: '100%' }}
                      >
                        <Select.Value />
                        <Select.Icon />
                      </Select.Trigger>
                      <Select.Positioner
                        side="bottom"
                        align="start"
                        sideOffset={4}
                        alignItemWithTrigger={false}
                        collisionAvoidance={{
                          side: 'flip',
                          align: 'shift',
                          fallbackAxisSide: 'none',
                        }}
                      >
                        <Select.Popup style={{ maxWidth: '100%', maxHeight: 280 }}>
                          {listSyncModeItems.map((item) => (
                            <Select.Item key={item.value} value={item.value}>
                              <Select.ItemText>{item.label}</Select.ItemText>
                              <Select.ItemIndicator />
                            </Select.Item>
                          ))}
                        </Select.Popup>
                      </Select.Positioner>
                    </Select.Root>
                  </Field.Root>
                </div>

                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: theme.spacing[2],
                    paddingBottom: theme.spacing[1],
                  }}
                >
                  <Switch
                    checked={rule.enabled}
                    onCheckedChange={(checked) =>
                      handleUpdateListRule(rule.rowId, { enabled: checked })
                    }
                  />
                  <span>{rule.enabled ? t('Active') : t('Paused')}</span>
                </label>

                <LightButton onClick={() => handleRemoveListRule(rule.rowId)}>
                  {t('Remove')}
                </LightButton>
              </div>

              {rule.syncMode === 'add_and_remove' && (
                <p style={muted}>
                  {t(
                    'People removed here also leave the Notifuse list, even if they signed up through a form.',
                  )}
                </p>
              )}

              {notifuseTarget?.isDoubleOptin && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: theme.spacing[1],
                    padding: theme.spacing[2],
                    borderRadius: theme.border.radius.sm,
                    border: `1px solid ${theme.border.color.medium}`,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: theme.spacing[2], flexWrap: 'wrap' }}>
                    <span style={{ flexShrink: 0 }}>
                      <Tag color="orange">{t('Double opt-in')}</Tag>
                    </span>
                    <span style={muted}>
                      {t('Sync sends no confirmation email.')}
                    </span>
                  </div>
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: theme.spacing[2],
                    }}
                  >
                    <Checkbox
                      checked={rule.skipDoubleOptIn}
                      onCheckedChange={(checked) =>
                        handleUpdateListRule(rule.rowId, {
                          skipDoubleOptIn: checked === true,
                        })
                      }
                    />
                    <span>
                      {t('Skip double opt-in (also activates pending subscribers)')}
                    </span>
                  </label>
                </div>
              )}

              {(twentyMissing || notifuseMissing) && (
                <p style={{ ...muted, color: theme.font.color.danger }}>
                  {twentyMissing
                    ? t('This Twenty list no longer exists. Remove or update this mapping.')
                    : t('This Notifuse list no longer exists. Sync for this rule is paused until updated.')}
                </p>
              )}
            </div>
          );
        })}

        <div style={{ display: 'flex', gap: theme.spacing[2], flexWrap: 'wrap', alignItems: 'center' }}>
          <LightButton
            onClick={handleAddListRule}
            disabled={listRules.length >= MAX_LIST_MAPPING_RULES}
          >
            {t('Add list mapping')}
          </LightButton>
          <LightButton
            onClick={handleSyncMappedLists}
            loading={syncingMappedLists}
            disabled={
              syncingMappedLists ||
              !connected ||
              listSettingsDirty ||
              !listMappingValidation.ok ||
              enabledListRulesCount === 0 ||
              Boolean(listSyncStatus?.inProgress)
            }
          >
            {t('Sync mapped lists now')}
          </LightButton>
        </div>

        {listSettingsDirty && enabledListRulesCount > 0 && (
          <p style={muted}>
            {t('Save settings before running a mapped list sync.')}
          </p>
        )}

        <p style={muted}>
          {t("New subscribers can trigger the list's automations.")}
        </p>

        {listSyncStatus &&
          (listSyncStatus.inProgress ||
            listSyncStatus.finishedAt ||
            listSyncStatus.lastError) && (
            <div
              style={{
                border: `1px solid ${theme.border.color.light}`,
                borderRadius: theme.border.radius.md,
                padding: theme.spacing[3],
                background: theme.background.secondary,
                display: 'flex',
                flexDirection: 'column',
                gap: theme.spacing[1],
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: theme.spacing[2] }}>
                <span style={{ fontWeight: theme.font.weight.medium }}>
                  {t('Mapped list sync status')}
                </span>
                {listSyncStatus.inProgress ? (
                  <Tag color="blue">{t('Running')}</Tag>
                ) : (
                  <Tag color="gray">{t('Idle')}</Tag>
                )}
              </div>
              {listSyncStatus.finishedAt && (
                <p style={muted}>
                  {t('Last run ended: {date} · Synced: {synced} · Failed: {failed}', {
                    date: formatLocalizedDateTime(listSyncStatus.finishedAt, locale),
                    synced: formatLocalizedNumber(listSyncStatus.syncedCount, locale),
                    failed: formatLocalizedNumber(listSyncStatus.errorCount, locale),
                  })}
                </p>
              )}
              {listSyncStatus.lastError && (
                <p style={{ ...muted, color: theme.font.color.danger }}>
                  {listSyncStatus.lastError}
                </p>
              )}
            </div>
          )}
      </Section>

      <Section
        title={t('Contact timeline')}
        status={
          timelineSyncStatus?.inProgress ? (
            <Tag color="blue">{t('Running')}</Tag>
          ) : timelineConfig.enabled && hasAnyEnabledTimelineCategory(timelineConfig) ? (
            <Tag color="green">{t('Active')}</Tag>
          ) : (
            <Tag color="gray">{t('Paused')}</Tag>
          )
        }
      >
        <p style={muted}>
          {t("Adds Notifuse email events to each Person's timeline, every 10 minutes.")}
        </p>

        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: theme.spacing[2],
            cursor: 'pointer',
          }}
        >
          <Switch
            checked={timelineConfig.enabled}
            onCheckedChange={(checked) =>
              setTimelineConfig((current) => ({ ...current, enabled: checked }))
            }
          />
          <span style={{ fontWeight: theme.font.weight.medium }}>
            {t('Sync Notifuse email events to contact timelines')}
          </span>
        </label>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: theme.spacing[2],
            paddingLeft: theme.spacing[1],
            opacity: timelineConfig.enabled ? 1 : 0.6,
          }}
        >
          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: theme.spacing[2],
              cursor: 'pointer',
            }}
          >
            <Checkbox
              checked={timelineConfig.deliverabilityAlerts}
              onCheckedChange={(checked) =>
                setTimelineConfig((current) => ({
                  ...current,
                  deliverabilityAlerts: checked === true,
                }))
              }
            />
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontWeight: theme.font.weight.medium }}>
                {t('Deliverability alerts (bounce, spam complaint, unsubscribe, failure)')}
              </span>
              <span style={muted}>
                {t('Recommended.')}
              </span>
            </span>
          </label>

          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: theme.spacing[2],
              cursor: 'pointer',
            }}
          >
            <Checkbox
              checked={timelineConfig.transactionalAndAutomations}
              onCheckedChange={(checked) =>
                setTimelineConfig((current) => ({
                  ...current,
                  transactionalAndAutomations: checked === true,
                }))
              }
            />
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontWeight: theme.font.weight.medium }}>
                {t('Transactional and automation sends')}
              </span>
              <span style={muted}>
                {t('One-to-one emails, also those sent from Twenty.')}
              </span>
            </span>
          </label>

          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: theme.spacing[2],
              cursor: 'pointer',
            }}
          >
            <Checkbox
              checked={timelineConfig.broadcasts}
              onCheckedChange={(checked) =>
                setTimelineConfig((current) => ({
                  ...current,
                  broadcasts: checked === true,
                }))
              }
            />
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontWeight: theme.font.weight.medium }}>
                {t('Broadcast campaigns')}
              </span>
              <span style={muted}>
                {t('Adds many entries if you send often.')}
              </span>
            </span>
          </label>

          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: theme.spacing[2],
              cursor: 'pointer',
            }}
          >
            <Checkbox
              checked={timelineConfig.opensAndClicks}
              onCheckedChange={(checked) =>
                setTimelineConfig((current) => ({
                  ...current,
                  opensAndClicks: checked === true,
                }))
              }
            />
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontWeight: theme.font.weight.medium }}>
                {t('Opens and clicks')}
              </span>
              <span style={muted}>
                {t('For all types of email.')}
              </span>
            </span>
          </label>
        </div>

        <p style={muted}>
          {t('Events older than one hour are not imported.')}
        </p>

        <div style={{ display: 'flex', gap: theme.spacing[2], flexWrap: 'wrap', alignItems: 'center' }}>
          <LightButton
            onClick={handleSyncTimeline}
            loading={syncingTimeline}
            disabled={
              syncingTimeline ||
              !connected ||
              timelineSettingsDirty ||
              !timelineConfigValidation.ok ||
              !timelineConfig.enabled ||
              !hasAnyEnabledTimelineCategory(timelineConfig) ||
              Boolean(timelineSyncStatus?.inProgress)
            }
          >
            {t('Sync timeline now')}
          </LightButton>
        </div>

        {timelineSettingsDirty && timelineConfig.enabled && (
          <p style={muted}>
            {t('Save settings before running a timeline sync.')}
          </p>
        )}

        {timelineSyncStatus &&
          (timelineSyncStatus.inProgress ||
            timelineSyncStatus.finishedAt ||
            timelineSyncStatus.lastError ||
            timelineSyncStatus.lastWarning) && (
            <div
              style={{
                border: `1px solid ${theme.border.color.light}`,
                borderRadius: theme.border.radius.md,
                padding: theme.spacing[3],
                background: theme.background.secondary,
                display: 'flex',
                flexDirection: 'column',
                gap: theme.spacing[1],
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: theme.spacing[2] }}>
                <span style={{ fontWeight: theme.font.weight.medium }}>
                  {t('Timeline sync status')}
                </span>
                {timelineSyncStatus.inProgress ? (
                  <Tag color="blue">{t('Running')}</Tag>
                ) : (
                  <Tag color="gray">{t('Idle')}</Tag>
                )}
              </div>
              {timelineSyncStatus.finishedAt && (
                <p style={muted}>
                  {t(
                    'Last run ended: {date} · Created: {created} · Already synced: {deduped} · Failed: {failed}',
                    {
                      date: formatLocalizedDateTime(timelineSyncStatus.finishedAt, locale),
                      created: formatLocalizedNumber(timelineSyncStatus.createdCount, locale),
                      deduped: formatLocalizedNumber(timelineSyncStatus.dedupedCount, locale),
                      failed: formatLocalizedNumber(timelineSyncStatus.errorCount, locale),
                    },
                  )}
                </p>
              )}
              {timelineSyncStatus.lastWarning && (
                <p style={{ ...muted, color: theme.font.color.secondary }}>
                  {timelineSyncStatus.lastWarning}
                </p>
              )}
              {timelineSyncStatus.lastError && (
                <p style={{ ...muted, color: theme.font.color.danger }}>
                  {timelineSyncStatus.lastError}
                </p>
              )}
            </div>
          )}
      </Section>

      <Section
        title={t('Workflow actions')}
        status={
          <Tag color={values.WORKFLOW_ACTIONS_ENABLED === 'true' ? 'green' : 'gray'}>
            {values.WORKFLOW_ACTIONS_ENABLED === 'true' ? t('Active') : t('Paused')}
          </Tag>
        }
      >
        <label
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: theme.spacing[2],
            cursor: 'pointer',
          }}
        >
          <Switch
            checked={values.WORKFLOW_ACTIONS_ENABLED === 'true'}
            onCheckedChange={(checked) =>
              setField('WORKFLOW_ACTIONS_ENABLED', checked ? 'true' : 'false')
            }
          />
          <span style={{ fontWeight: theme.font.weight.medium }}>
            {t('Allow Twenty Workflows to trigger Notifuse actions')}
          </span>
        </label>
        <p style={muted}>
          {t('Adds three actions: send an email, track an event, subscribe to a list.')}
        </p>
        <p style={{ ...muted, color: theme.font.color.secondary }}>
          {t('Anyone who can edit Workflows can use them on any email address.')}
        </p>
        <p style={muted}>
          {t('Copy the IDs from the Notifuse page in the sidebar.')}
        </p>
      </Section>

      <Section title={t('Native Notifuse fields')}>
        <p style={muted}>
          {t(
            'Empty Twenty fields are skipped. Language: ISO code (en, fr). Consent: true or false.',
          )}
        </p>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
            gap: theme.spacing[3],
          }}
        >
          {NOTIFUSE_NATIVE_FIELDS.map((field) => {
            const currentVal = encodeSourceRef(mapping.native[field]);
            return (
              <Field.Root key={field} style={{ position: 'relative' }}>
                <Field.Label>{nativeFieldLabel(field)}</Field.Label>
                <Select.Root
                  name={`native-${field}`}
                  value={currentVal}
                  onValueChange={(val) => updateNativeMapping(field, val)}
                  items={sourceFieldItems}
                >
                  <Select.Trigger aria-label={field} style={{ width: '100%' }}>
                    <Select.Value placeholder={t('Not mapped')} />
                    <Select.Icon />
                  </Select.Trigger>
                  <Select.Positioner
                    side="bottom"
                    align="start"
                    sideOffset={4}
                    alignItemWithTrigger={false}
                    collisionAvoidance={{
                      side: 'flip',
                      align: 'shift',
                      fallbackAxisSide: 'none',
                    }}
                  >
                    <Select.Popup style={{ maxWidth: '100%', maxHeight: 280 }}>
                      {sourceFieldItems.map((item) => (
                        <Select.Item key={item.value} value={item.value}>
                          <Select.ItemText>{item.label}</Select.ItemText>
                          <Select.ItemIndicator />
                        </Select.Item>
                      ))}
                    </Select.Popup>
                  </Select.Positioner>
                </Select.Root>
              </Field.Root>
            );
          })}
        </div>
      </Section>

      <Section title={t('Company, Custom JSON & Opportunity attributes')}>
        <Field.Root style={{ position: 'relative' }}>
          <Field.Label>{t('Dedicated Notifuse JSON slot')}</Field.Label>
          <Select.Root
            name="json-slot"
            value={mapping.jsonSlot ?? DISABLED_JSON_SLOT}
            onValueChange={(val) =>
              setMapping((current) => ({
                ...current,
                jsonSlot:
                  !val || val === DISABLED_JSON_SLOT
                    ? null
                    : (val as NotifuseJsonSlot),
              }))
            }
            items={jsonSlotItems}
          >
            <Select.Trigger
              aria-label={t('Dedicated Notifuse JSON slot')}
              style={{ width: '100%' }}
            >
              <Select.Value />
              <Select.Icon />
            </Select.Trigger>
            <Select.Positioner
              side="bottom"
              align="start"
              sideOffset={4}
              alignItemWithTrigger={false}
              collisionAvoidance={{
                side: 'flip',
                align: 'shift',
                fallbackAxisSide: 'none',
              }}
            >
              <Select.Popup style={{ maxWidth: '100%', maxHeight: 280 }}>
                {jsonSlotItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    <Select.ItemText>{item.label}</Select.ItemText>
                    <Select.ItemIndicator />
                  </Select.Item>
                ))}
              </Select.Popup>
            </Select.Positioner>
          </Select.Root>
        </Field.Root>

        <p style={muted}>
          {t('Overwritten on every sync. Do not use this slot for anything else.')}
        </p>

        {mapping.jsonSlot !== null && (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: theme.spacing[2] }}>
              <span style={{ fontWeight: theme.font.weight.medium }}>
                {t('JSON attributes ({count}/{max})', {
                  count: mapping.jsonAttributes.length,
                  max: MAX_JSON_ATTRIBUTES,
                })}
              </span>
              {mapping.jsonAttributes.map((attr, idx) => (
                <div
                  key={idx}
                  style={{
                    display: 'flex',
                    gap: theme.spacing[2],
                    alignItems: 'center',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ flex: 1, minWidth: 160 }}>
                    <Input
                      value={attr.key}
                      placeholder={t('JSON key (e.g. city)')}
                      onChange={(event) =>
                        handleUpdateJsonAttrKey(idx, event.currentTarget.value)
                      }
                    />
                  </div>
                  <div style={{ flex: 2, minWidth: 220, position: 'relative' }}>
                    <Select.Root
                      name={`json-attr-${idx}`}
                      value={encodeSourceRef(attr.source)}
                      onValueChange={(val) => handleUpdateJsonAttrSource(idx, val)}
                      items={sourceFieldItems.filter((i) => i.value !== UNMAPPED_VALUE)}
                    >
                      <Select.Trigger
                        aria-label={attr.key || `attribute-${idx}`}
                        style={{ width: '100%' }}
                      >
                        <Select.Value placeholder={t('Choose a field')} />
                        <Select.Icon />
                      </Select.Trigger>
                      <Select.Positioner
                        side="bottom"
                        align="start"
                        sideOffset={4}
                        alignItemWithTrigger={false}
                        collisionAvoidance={{
                          side: 'flip',
                          align: 'shift',
                          fallbackAxisSide: 'none',
                        }}
                      >
                        <Select.Popup style={{ maxWidth: '100%', maxHeight: 280 }}>
                          {sourceFieldItems
                            .filter((i) => i.value !== UNMAPPED_VALUE)
                            .map((item) => (
                              <Select.Item key={item.value} value={item.value}>
                                <Select.ItemText>{item.label}</Select.ItemText>
                                <Select.ItemIndicator />
                              </Select.Item>
                            ))}
                        </Select.Popup>
                      </Select.Positioner>
                    </Select.Root>
                  </div>
                  <LightButton onClick={() => handleRemoveJsonAttribute(idx)}>
                    {t('Remove')}
                  </LightButton>
                </div>
              ))}
              <div>
                <LightButton
                  onClick={handleAddJsonAttribute}
                  disabled={mapping.jsonAttributes.length >= MAX_JSON_ATTRIBUTES}
                >
                  {t('Add JSON attribute')}
                </LightButton>
              </div>
            </div>

            <div
              style={{
                borderTop: `1px solid ${theme.border.color.light}`,
                paddingTop: theme.spacing[3],
                display: 'flex',
                flexDirection: 'column',
                gap: theme.spacing[2],
              }}
            >
              <label
                style={{ display: 'inline-flex', alignItems: 'center', gap: theme.spacing[2] }}
              >
                <Switch
                  checked={mapping.opportunities.enabled}
                  onCheckedChange={(checked) =>
                    setMapping((current) => ({
                      ...current,
                      opportunities: { ...current.opportunities, enabled: checked },
                    }))
                  }
                />
                <span>{t('Include Opportunity summaries in the JSON slot')}</span>
              </label>

              {mapping.opportunities.enabled && (
                <>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                      gap: theme.spacing[2],
                    }}
                  >
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: theme.spacing[2],
                      }}
                    >
                      <Checkbox
                        checked={mapping.opportunities.includeActiveCustomer}
                        onCheckedChange={(checked) =>
                          setMapping((current) => ({
                            ...current,
                            opportunities: {
                              ...current.opportunities,
                              includeActiveCustomer: checked === true,
                            },
                          }))
                        }
                      />
                      <span>{t('Active customer (active_customer)')}</span>
                    </label>
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: theme.spacing[2],
                      }}
                    >
                      <Checkbox
                        checked={mapping.opportunities.includeLastWonDealAt}
                        onCheckedChange={(checked) =>
                          setMapping((current) => ({
                            ...current,
                            opportunities: {
                              ...current.opportunities,
                              includeLastWonDealAt: checked === true,
                            },
                          }))
                        }
                      />
                      <span>{t('Last won opportunity date (last_won_deal_at)')}</span>
                    </label>
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: theme.spacing[2],
                      }}
                    >
                      <Checkbox
                        checked={mapping.opportunities.includeWonDealsCount}
                        onCheckedChange={(checked) =>
                          setMapping((current) => ({
                            ...current,
                            opportunities: {
                              ...current.opportunities,
                              includeWonDealsCount: checked === true,
                            },
                          }))
                        }
                      />
                      <span>{t('Won opportunities count (won_deals_count)')}</span>
                    </label>
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: theme.spacing[2],
                      }}
                    >
                      <Checkbox
                        checked={mapping.opportunities.includeWonDealsTotalAmount}
                        onCheckedChange={(checked) =>
                          setMapping((current) => ({
                            ...current,
                            opportunities: {
                              ...current.opportunities,
                              includeWonDealsTotalAmount: checked === true,
                            },
                          }))
                        }
                      />
                      <span>{t('Won opportunities total amount (won_deals_total_amount)')}</span>
                    </label>
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: theme.spacing[2],
                      }}
                    >
                      <Checkbox
                        checked={mapping.opportunities.includeOpenDealStage}
                        onCheckedChange={(checked) =>
                          setMapping((current) => ({
                            ...current,
                            opportunities: {
                              ...current.opportunities,
                              includeOpenDealStage: checked === true,
                            },
                          }))
                        }
                      />
                      <span>{t('Latest open opportunity stage (open_deal_stage)')}</span>
                    </label>
                  </div>

                  <p style={muted}>
                    {t('Adds up opportunity amounts without converting currencies.')}
                  </p>

                  <div>
                    <div
                      style={{
                        fontSize: theme.font.size.sm,
                        fontWeight: theme.font.weight.medium,
                        marginBottom: theme.spacing[1],
                      }}
                    >
                      {t('Won stages')}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: theme.spacing[2] }}>
                      {stageOptions.map((stage) => (
                        <label
                          key={`won-${stage.value}`}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: theme.spacing[1],
                          }}
                        >
                          <Checkbox
                            checked={mapping.opportunities.wonStages.includes(stage.value)}
                            onCheckedChange={(checked) =>
                              toggleStage('wonStages', stage.value, checked === true)
                            }
                          />
                          <span>{stage.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div>
                    <div
                      style={{
                        fontSize: theme.font.size.sm,
                        fontWeight: theme.font.weight.medium,
                        marginBottom: theme.spacing[1],
                      }}
                    >
                      {t('Closed stages (won or lost)')}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: theme.spacing[2] }}>
                      {stageOptions.map((stage) => (
                        <label
                          key={`closed-${stage.value}`}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: theme.spacing[1],
                          }}
                        >
                          <Checkbox
                            checked={mapping.opportunities.closedStages.includes(stage.value)}
                            onCheckedChange={(checked) =>
                              toggleStage('closedStages', stage.value, checked === true)
                            }
                          />
                          <span>{stage.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
          </>
        )}
      </Section>

      <Section title={t('Optional custom fields')}>
        <div>
          <LightButton onClick={() => setShowScalarFields((prev) => !prev)}>
            {showScalarFields
              ? t('Hide custom_string / number / datetime fields')
              : t('Configure custom_string / number / datetime fields')}
          </LightButton>
        </div>
        {showScalarFields && (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
              gap: theme.spacing[3],
            }}
          >
            {NOTIFUSE_SCALAR_CUSTOM_FIELDS.map((field) => (
              <Field.Root key={field} style={{ position: 'relative' }}>
                <Field.Label>{formatCustomFieldLabel(field)}</Field.Label>
                <Select.Root
                  name={`scalar-${field}`}
                  value={encodeSourceRef(mapping.scalarCustom[field])}
                  onValueChange={(val) => updateScalarMapping(field, val)}
                  items={sourceFieldItems}
                >
                  <Select.Trigger aria-label={field} style={{ width: '100%' }}>
                    <Select.Value placeholder={t('Not mapped')} />
                    <Select.Icon />
                  </Select.Trigger>
                  <Select.Positioner
                    side="bottom"
                    align="start"
                    sideOffset={4}
                    alignItemWithTrigger={false}
                    collisionAvoidance={{
                      side: 'flip',
                      align: 'shift',
                      fallbackAxisSide: 'none',
                    }}
                  >
                    <Select.Popup style={{ maxWidth: '100%', maxHeight: 280 }}>
                      {sourceFieldItems.map((item) => (
                        <Select.Item key={item.value} value={item.value}>
                          <Select.ItemText>{item.label}</Select.ItemText>
                          <Select.ItemIndicator />
                        </Select.Item>
                      ))}
                    </Select.Popup>
                  </Select.Positioner>
                </Select.Root>
              </Field.Root>
            ))}
          </div>
        )}
      </Section>

      {(!mappingValidation.ok || !listMappingValidation.ok) && (
        <div style={{ color: theme.font.color.danger, fontSize: theme.font.size.sm }}>
          {!mappingValidation.ok
            ? mappingValidation.error
            : !listMappingValidation.ok
              ? listMappingValidation.error
              : null}
        </div>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: theme.spacing[3],
        }}
      >
        <MainButton
          onClick={handleSave}
          loading={saving}
          disabled={saving || !mappingValidation.ok || !listMappingValidation.ok}
        >
          {t('Save settings')}
        </MainButton>
        <span style={muted}>
          {t('Mapping size: {bytes} / {max} bytes', {
            bytes: formatLocalizedNumber(mappingBytes, locale),
            max: formatLocalizedNumber(MAX_FIELD_MAPPING_BYTES, locale),
          })}
        </span>
      </div>
    </div>
  );
};

export default defineFrontComponent({
  universalIdentifier: SETTINGS_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-settings',
  description: 'Notifuse application settings and field mapping',
  component: Settings,
});
