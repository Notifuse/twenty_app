import { lookup as defaultDnsLookup } from 'node:dns/promises';

import {
  isAllowedLocalDevHost,
  isBlockedIpAddress,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import {
  type NotifuseBatchImportSummary,
  type NotifuseBroadcast,
  type NotifuseBroadcastStats,
  type NotifuseBroadcastStatus,
  type NotifuseBroadcastStatusV47,
  type NotifuseCompaniesSupport,
  type NotifuseCompany,
  type NotifuseCompanyInput,
  type NotifuseCompileTemplateRequest,
  type NotifuseCompileTemplateResponse,
  type NotifuseContact,
  type NotifuseContactInput,
  type NotifuseContactListMembership,
  type NotifuseContactListStatus,
  type NotifuseContactVisitsResponse,
  type NotifuseCustomEventRecord,
  type NotifuseCustomEventUpsertParams,
  type NotifuseImportOperation,
  type NotifuseList,
  type NotifuseMessageDisplayStatus,
  type NotifuseMessageOrigin,
  type NotifuseMessagesListPage,
  type NotifuseMessagesListQuery,
  type NotifuseMessageSummary,
  type NotifuseRawMessageHistory,
  type NotifuseSendTransactionalParams,
  type NotifuseSendTransactionalResult,
  type NotifuseTemplate,
  type NotifuseTransactionalNotification,
  type NotifuseUnsentStatus,
} from 'src/notifuse/types';
import { generateNotifuseListId } from 'src/sync/list-mapping-schema';

export const BULK_IMPORT_CHUNK_SIZE = 500;
const BULK_IMPORT_SUBCHUNK_SIZE = 25;
const BULK_IMPORT_MAX_BYTES = 900_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const IMPORT_TIMEOUT_MS = 25_000;
const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 5_000;
const COMPANY_IMPORT_CHUNK_SIZE = 200;
const COMPANY_UNLINK_CHUNK_SIZE = 500;

const STARTED_BROADCAST_STATUSES: readonly NotifuseBroadcastStatusV47[] = [
  'sending',
  'paused',
  'completed',
];

const STARTED_BROADCAST_STATUSES_BEFORE_47: readonly NotifuseBroadcastStatus[] = [
  'processed',
  'processing',
  'paused',
  'testing',
  'test_completed',
  'winner_selected',
];

/** Notifuse 46.0 handles each row on its own: sending refused rows again changes nothing. */
const isRefusedRowByRow = (
  contacts: NotifuseContactInput[],
  operations: NotifuseImportOperation[],
): boolean =>
  contacts.some((contact) => contact.companies) ||
  operations.every((op) =>
    /identifiers given designate different contacts|invalid contact at index/i.test(
      op.error ?? '',
    ),
  );

export interface NotifuseApiErrorDetails {
  status: number;
  message: string;
  endpoint: string;
  code?: string;
  resource?: string;
  permission?: string;
  feature?: string;
  requiredTier?: string;
  companyId?: string;
  domain?: string;
  retryAfterMs?: number;
}

export class NotifuseApiError extends Error {
  readonly status: number;
  readonly endpoint: string;
  readonly code?: string;
  readonly resource?: string;
  readonly permission?: string;
  readonly feature?: string;
  readonly requiredTier?: string;
  /** The company that already holds the external_id or the domain. */
  readonly companyId?: string;
  /** The domain that already belongs to `companyId`. */
  readonly domain?: string;
  readonly retryAfterMs?: number;

  constructor(details: NotifuseApiErrorDetails) {
    super(details.message);
    this.name = 'NotifuseApiError';
    this.status = details.status;
    this.endpoint = details.endpoint;
    this.code = details.code;
    this.resource = details.resource;
    this.permission = details.permission;
    this.feature = details.feature;
    this.requiredTier = details.requiredTier;
    this.companyId = details.companyId;
    this.domain = details.domain;
    this.retryAfterMs = details.retryAfterMs;
  }

  get isRetryable(): boolean {
    return (
      this.status === 429 ||
      this.status === 502 ||
      this.status === 503 ||
      this.status === 504
    );
  }
}

export interface DnsLookupEntry {
  address: string;
  family?: number;
}

export type DnsLookupAllFn = (hostname: string) => Promise<DnsLookupEntry[]>;

export interface NotifuseClientOptions {
  fetch?: typeof globalThis.fetch;
  lookup?: DnsLookupAllFn;
  sleep?: (ms: number) => Promise<void>;
  defaultTimeoutMs?: number;
  importTimeoutMs?: number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const parseRetryAfterMs = (header: string | null): number | undefined => {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_WAIT_MS);
  }
  const timestamp = Date.parse(header);
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - Date.now();
    return delta > 0 ? Math.min(delta, MAX_RETRY_WAIT_MS) : 0;
  }
  return undefined;
};

const isRetryableHttpStatus = (status: number): boolean =>
  status === 429 || status === 502 || status === 503 || status === 504;

const UNSENT_STATUSES: ReadonlySet<string | undefined> = new Set<NotifuseUnsentStatus>([
  'pending',
  'expired',
  'skipped',
  'cancelled',
]);

const isUnsentStatus = (status: string | undefined): status is NotifuseUnsentStatus =>
  UNSENT_STATUSES.has(status);

/** True when the email went to its copies only, without the contact it was written for. */
export const isContactLeftOut = (message: NotifuseRawMessageHistory): boolean => {
  const contact = message.contact_email?.trim().toLowerCase();
  return (
    !!contact &&
    (message.channel_options?.removed_recipients ?? []).some(
      ({ address }) => address?.trim().toLowerCase() === contact,
    )
  );
};

/** When the email left for the contact, or null when Notifuse 47 says it did not. */
export const messageSentAt = (message: NotifuseRawMessageHistory): string | null =>
  isContactLeftOut(message)
    ? null
    : message.sent_at || (message.status ? null : message.created_at) || null;

export const deriveMessageStatus = (
  message: NotifuseRawMessageHistory,
): NotifuseMessageDisplayStatus => {
  if (isContactLeftOut(message)) return 'skipped';
  if (message.complained_at) return 'complained';
  if (message.bounced_at) return 'bounced';
  if (message.failed_at) return 'failed';
  if (message.unsubscribed_at) return 'unsubscribed';
  if (message.clicked_at) return 'clicked';
  if (message.opened_at) return 'opened';
  if (message.delivered_at) return 'delivered';
  if (isUnsentStatus(message.status)) return message.status;
  return 'sent';
};

/** The status to show for a broadcast, in the terms of the versions before Notifuse 47. */
export const deriveBroadcastStatus = (
  broadcast: Pick<NotifuseBroadcast, 'status' | 'ab_phase'>,
): NotifuseBroadcastStatus => {
  if (broadcast.status === 'completed') return 'processed';
  if (broadcast.status !== 'sending') return broadcast.status;
  switch (broadcast.ab_phase) {
    case 'testing':
      return 'testing';
    case 'waiting_winner':
      return 'test_completed';
    case 'sending_winner':
      return 'winner_selected';
    default:
      return 'processing';
  }
};

export const deriveMessageOrigin = (
  message: NotifuseRawMessageHistory,
): NotifuseMessageOrigin => {
  if (message.broadcast_id) return 'broadcast';
  if (message.automation_id) return 'automation';
  if (message.transactional_notification_id) return 'transactional';
  return 'other';
};

export const projectMessageSummary = (
  raw: NotifuseRawMessageHistory,
): NotifuseMessageSummary => ({
  id: raw.id,
  subject: raw.channel_options?.subject?.trim() || raw.template_id || '(No subject)',
  templateId: raw.template_id?.trim() || null,
  titleSource: raw.channel_options?.subject?.trim()
    ? 'message_subject'
    : 'template_id',
  origin: deriveMessageOrigin(raw),
  status: deriveMessageStatus(raw),
  sentAt: raw.sent_at || raw.created_at || '',
});

const chunkContacts = (
  contacts: NotifuseContactInput[],
  maxCount: number,
  maxBytes: number,
): NotifuseContactInput[][] => {
  const chunks: NotifuseContactInput[][] = [];
  let current: NotifuseContactInput[] = [];
  let currentBytes = 2; // "[]"

  for (const contact of contacts) {
    const encodedLength = Buffer.byteLength(JSON.stringify(contact), 'utf8') + 1;
    if (
      current.length > 0 &&
      (current.length >= maxCount || currentBytes + encodedLength > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 2;
    }
    current.push(contact);
    currentBytes += encodedLength;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
};

export class NotifuseClient {
  private readonly config: NotifuseRuntimeConfig;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly lookupImpl: DnsLookupAllFn | null;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly defaultTimeoutMs: number;
  private readonly importTimeoutMs: number;
  private readonly verifiedHosts = new Set<string>();

  constructor(config: NotifuseRuntimeConfig, options: NotifuseClientOptions = {}) {
    this.config = config;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.lookupImpl =
      options.lookup ??
      (options.fetch
        ? null
        : (hostname: string) =>
            defaultDnsLookup(hostname, { all: true, verbatim: true }));
    this.sleepImpl = options.sleep ?? defaultSleep;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.importTimeoutMs = options.importTimeoutMs ?? IMPORT_TIMEOUT_MS;
  }

  private async ensureSafeResolvedHost(
    rawHostname: string,
    endpoint: string,
  ): Promise<void> {
    if (!this.lookupImpl) return;
    const hostname = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!hostname || this.verifiedHosts.has(hostname)) return;
    if (isAllowedLocalDevHost(rawHostname)) {
      this.verifiedHosts.add(hostname);
      return;
    }
    if (isBlockedIpAddress(hostname, { allowLoopback: false })) {
      throw new NotifuseApiError({
        status: 400,
        endpoint,
        message: 'Notifuse URL points to a private or reserved IP address',
      });
    }
    // Skip DNS lookup for valid public IP literals.
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) {
      this.verifiedHosts.add(hostname);
      return;
    }

    let entries: DnsLookupEntry[];
    try {
      entries = await this.lookupImpl(hostname);
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'DNS lookup failed';
      throw new NotifuseApiError({
        status: 0,
        endpoint,
        message: `Notifuse request failed: ${detail}`,
      });
    }

    if (!Array.isArray(entries) || entries.length === 0) {
      throw new NotifuseApiError({
        status: 0,
        endpoint,
        message: 'Notifuse request failed: DNS lookup returned no addresses',
      });
    }

    for (const entry of entries) {
      if (isBlockedIpAddress(entry.address, { allowLoopback: false })) {
        throw new NotifuseApiError({
          status: 400,
          endpoint,
          message:
            'Notifuse hostname resolved to a private, loopback, or reserved IP address',
        });
      }
    }

    this.verifiedHosts.add(hostname);
  }

  private async requestWithMeta<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    opts: {
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      idempotent?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<{
    data: T;
    rawValidJson: boolean;
    serverDate: string | null;
  }> {
    const url = new URL(`${this.config.apiUrl}${endpoint}`);
    await this.ensureSafeResolvedHost(url.hostname, endpoint);
    if (opts.query) {
      for (const [key, value] of Object.entries(opts.query)) {
        if (value !== undefined && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const canRetry = opts.idempotent ?? method === 'GET';
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const maxAttempts = canRetry ? MAX_RETRIES + 1 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let response: globalThis.Response;
      try {
        response = await this.fetchImpl(url.toString(), {
          method,
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${this.config.apiKey}`,
            ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
            Accept: 'application/json',
          },
          body: method === 'POST' ? JSON.stringify(opts.body ?? {}) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const isLast = attempt >= maxAttempts;
        if (!isLast && canRetry) {
          await this.sleepImpl(Math.min(400 * 2 ** (attempt - 1), MAX_RETRY_WAIT_MS));
          continue;
        }
        const message =
          err instanceof Error ? err.message : 'Network error calling Notifuse';
        throw new NotifuseApiError({
          status: 0,
          message: `Notifuse request failed: ${message}`,
          endpoint,
        });
      }

      const rawText = await response.text();
      let parsed: Record<string, unknown> | null = null;
      let rawValidJson = false;
      if (rawText) {
        try {
          const decoded = JSON.parse(rawText) as unknown;
          if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
            parsed = decoded as Record<string, unknown>;
            rawValidJson = true;
          }
        } catch {
          parsed = null;
        }
      }

      if (response.ok) {
        const rawDateHeader = response.headers.get('date');
        let serverDate: string | null = null;
        if (rawDateHeader) {
          const parsedDateMs = Date.parse(rawDateHeader);
          if (Number.isFinite(parsedDateMs)) {
            serverDate = new Date(parsedDateMs).toISOString();
          }
        }
        return {
          data: (parsed ?? {}) as T,
          rawValidJson,
          serverDate,
        };
      }

      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      const errorDetails: NotifuseApiErrorDetails = {
        status: response.status,
        endpoint,
        message:
          (typeof parsed?.error === 'string' && parsed.error) ||
          (typeof parsed?.message === 'string' && parsed.message) ||
          `Notifuse HTTP ${response.status}`,
        code: typeof parsed?.code === 'string' ? parsed.code : undefined,
        resource: typeof parsed?.resource === 'string' ? parsed.resource : undefined,
        permission:
          typeof parsed?.permission === 'string' ? parsed.permission : undefined,
        feature: typeof parsed?.feature === 'string' ? parsed.feature : undefined,
        requiredTier:
          typeof parsed?.required_tier === 'string'
            ? parsed.required_tier
            : undefined,
        companyId:
          typeof parsed?.company_id === 'string' ? parsed.company_id : undefined,
        domain: typeof parsed?.domain === 'string' ? parsed.domain : undefined,
        retryAfterMs,
      };

      if (canRetry && attempt < maxAttempts && isRetryableHttpStatus(response.status)) {
        const waitMs =
          retryAfterMs ?? Math.min(500 * 2 ** (attempt - 1), MAX_RETRY_WAIT_MS);
        await this.sleepImpl(waitMs);
        continue;
      }

      throw new NotifuseApiError(errorDetails);
    }

    throw new NotifuseApiError({
      status: 0,
      message: 'Notifuse request exhausted retries',
      endpoint,
    });
  }

  private async request<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    opts: {
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      idempotent?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const result = await this.requestWithMeta<T>(method, endpoint, opts);
    return result.data;
  }

  async testConnection(): Promise<{ listsCount: number }> {
    const lists = await this.listLists(false);
    return { listsCount: lists.length };
  }

  async getCustomFieldLabels(): Promise<Record<string, string>> {
    try {
      const res = await this.request<{
        workspace?: {
          settings?: {
            custom_field_labels?: Record<string, unknown> | null;
          } | null;
        } | null;
      }>('GET', '/api/workspaces.get', {
        query: {
          id: this.config.workspaceId,
        },
      });
      const raw = res.workspace?.settings?.custom_field_labels;
      if (!raw || typeof raw !== 'object') return {};
      const labels: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (typeof value === 'string' && value.trim()) {
          labels[key] = value.trim();
        }
      }
      return labels;
    } catch (err) {
      if (
        err instanceof NotifuseApiError &&
        (err.status === 403 || err.status === 404)
      ) {
        return {};
      }
      throw err;
    }
  }

  async getWorkspaceDefaultLanguage(): Promise<string> {
    try {
      const res = await this.request<{
        workspace?: {
          settings?: {
            default_language?: string | null;
          } | null;
        } | null;
      }>('GET', '/api/workspaces.get', {
        query: {
          id: this.config.workspaceId,
        },
      });
      const lang = res.workspace?.settings?.default_language;
      return typeof lang === 'string' ? lang.trim() : '';
    } catch (err) {
      if (
        err instanceof NotifuseApiError &&
        (err.status === 403 || err.status === 404)
      ) {
        return '';
      }
      throw err;
    }
  }

  async getTemplateVersion(
    templateId: string,
    version?: number,
  ): Promise<NotifuseTemplate | null> {
    const trimmed = templateId.trim();
    if (!trimmed) return null;
    try {
      const res = await this.request<{ template?: NotifuseTemplate | null }>(
        'GET',
        '/api/templates.get',
        {
          query: {
            workspace_id: this.config.workspaceId,
            id: trimmed,
            ...(typeof version === 'number' && Number.isInteger(version) && version > 0
              ? { version }
              : {}),
          },
        },
      );
      return res.template ?? null;
    } catch (err) {
      if (err instanceof NotifuseApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async compileTemplatePreview(
    payload: NotifuseCompileTemplateRequest,
  ): Promise<NotifuseCompileTemplateResponse> {
    return this.request<NotifuseCompileTemplateResponse>(
      'POST',
      '/api/templates.compile',
      {
        body: payload,
        idempotent: true,
      },
    );
  }

  async listLists(withCounts = false): Promise<NotifuseList[]> {
    const res = await this.request<{ lists?: NotifuseList[] | null }>(
      'GET',
      '/api/lists.list',
      {
        query: {
          workspace_id: this.config.workspaceId,
          ...(withCounts ? { with_counts: true } : {}),
        },
      },
    );
    return Array.isArray(res.lists) ? res.lists : [];
  }

  async getList(listId: string): Promise<NotifuseList> {
    const res = await this.request<{ list: NotifuseList }>(
      'GET',
      '/api/lists.get',
      {
        query: {
          workspace_id: this.config.workspaceId,
          id: listId,
        },
      },
    );
    return res.list;
  }

  async createList(params: {
    id: string;
    name: string;
    description?: string;
    isPublic?: boolean;
    isDoubleOptIn?: boolean;
  }): Promise<NotifuseList> {
    const res = await this.request<{ list: NotifuseList }>(
      'POST',
      '/api/lists.create',
      {
        body: {
          workspace_id: this.config.workspaceId,
          id: params.id,
          name: params.name.trim().slice(0, 255),
          ...(params.description?.trim()
            ? { description: params.description.trim().slice(0, 500) }
            : {}),
          is_public: params.isPublic === true,
          is_double_optin: params.isDoubleOptIn === true,
        },
        idempotent: false,
      },
    );
    return res.list;
  }

  async createPrivateListFromName(params: {
    name: string;
    description?: string;
    randomSuffix?: () => string;
  }): Promise<NotifuseList> {
    const cleanName = params.name.trim().slice(0, 255);
    const makeSuffix =
      params.randomSuffix ??
      (() => Math.random().toString(36).replace(/[^a-z0-9]/g, '').slice(0, 4) || '1a2b');

    const maxAttempts = 4;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const candidateId =
        attempt === 0
          ? generateNotifuseListId(cleanName)
          : generateNotifuseListId(cleanName, makeSuffix());

      try {
        return await this.createList({
          id: candidateId,
          name: cleanName,
          description: params.description,
          isPublic: false,
          isDoubleOptIn: false,
        });
      } catch (err) {
        const isCollision =
          err instanceof NotifuseApiError &&
          err.status === 400 &&
          (err.code === 'list_id_exists' || err.code === 'list_id_deleted');
        if (isCollision && attempt < maxAttempts - 1) {
          lastError = err;
          continue;
        }
        throw err;
      }
    }

    throw lastError;
  }

  async getContactListByIds(
    email: string,
    listId: string,
  ): Promise<NotifuseContactListMembership | null> {
    try {
      const res = await this.request<{
        contact_list?: NotifuseContactListMembership | null;
      }>('GET', '/api/contactLists.getByIDs', {
        query: {
          workspace_id: this.config.workspaceId,
          email: email.trim().toLowerCase(),
          list_id: listId,
        },
      });
      return res.contact_list ?? null;
    } catch (err) {
      if (err instanceof NotifuseApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  private async importChunkRaw(
    contacts: NotifuseContactInput[],
    subscribeToLists?: string[],
  ): Promise<NotifuseImportOperation[]> {
    const body: Record<string, unknown> = {
      workspace_id: this.config.workspaceId,
      contacts,
    };
    if (subscribeToLists && subscribeToLists.length > 0) {
      body.subscribe_to_lists = subscribeToLists;
    }

    const res = await this.request<{ operations?: NotifuseImportOperation[] | null }>(
      'POST',
      '/api/contacts.import',
      {
        body,
        idempotent: true,
        timeoutMs: this.importTimeoutMs,
      },
    );
    return Array.isArray(res.operations) ? res.operations : [];
  }

  async importContacts(
    contacts: NotifuseContactInput[],
    subscribeToLists?: string[],
  ): Promise<NotifuseBatchImportSummary> {
    if (contacts.length === 0) {
      return { created: 0, updated: 0, failed: 0, operations: [] };
    }

    const chunks = chunkContacts(
      contacts,
      BULK_IMPORT_CHUNK_SIZE,
      BULK_IMPORT_MAX_BYTES,
    );
    const allOperations: NotifuseImportOperation[] = [];

    for (const chunk of chunks) {
      const ops = await this.importChunkRaw(chunk, subscribeToLists);
      const allFailed =
        chunk.length > 1 &&
        ops.length > 0 &&
        ops.every((op) => op.action === 'error') &&
        !isRefusedRowByRow(chunk, ops);

      if (!allFailed) {
        allOperations.push(...ops);
        continue;
      }

      // Isolate bad contacts when a multi-row SQL insert rejected the entire chunk.
      const subChunks = chunkContacts(
        chunk,
        BULK_IMPORT_SUBCHUNK_SIZE,
        BULK_IMPORT_MAX_BYTES,
      );
      for (const subChunk of subChunks) {
        const subOps = await this.importChunkRaw(subChunk, subscribeToLists);
        const subAllFailed =
          subChunk.length > 1 &&
          subOps.length > 0 &&
          subOps.every((op) => op.action === 'error');
        if (!subAllFailed) {
          allOperations.push(...subOps);
          continue;
        }
        for (const single of subChunk) {
          const singleOps = await this.importChunkRaw([single], subscribeToLists);
          allOperations.push(...singleOps);
        }
      }
    }

    let created = 0;
    let updated = 0;
    let failed = 0;
    for (const op of allOperations) {
      if (op.action === 'create') created += 1;
      else if (op.action === 'update') updated += 1;
      else failed += 1;
    }

    return { created, updated, failed, operations: allOperations };
  }

  /**
   * Whether this Notifuse has companies and the key may use them. Before 46.0 an unknown
   * route answers 200 with an empty body, so only a real company list counts as a yes.
   */
  async getCompaniesSupport(): Promise<NotifuseCompaniesSupport> {
    try {
      const { data, rawValidJson } = await this.requestWithMeta<{ companies?: unknown }>(
        'GET',
        '/api/companies.list',
        { query: { workspace_id: this.config.workspaceId, limit: 1 } },
      );
      return rawValidJson && 'companies' in data ? 'ok' : 'unsupported';
    } catch (err) {
      if (err instanceof NotifuseApiError) {
        if (err.status === 403) return 'forbidden';
        if (err.status === 404) return 'unsupported';
      }
      throw err;
    }
  }

  async getCompany(
    lookup: { id: string } | { external_id: string },
  ): Promise<NotifuseCompany | null> {
    try {
      const res = await this.request<{ company?: NotifuseCompany | null }>(
        'GET',
        '/api/companies.get',
        { query: { workspace_id: this.config.workspaceId, ...lookup } },
      );
      return res.company ?? null;
    } catch (err) {
      if (
        err instanceof NotifuseApiError &&
        err.status === 404 &&
        /company not found/i.test(err.message)
      ) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Creates a company, and answers 409 with the `companyId` of the one that already holds the
   * external_id or the first domain. Sent again after a lost answer, it gets that 409 too.
   */
  async createCompany(company: NotifuseCompanyInput): Promise<void> {
    await this.request('POST', '/api/companies.upsert', {
      body: { workspace_id: this.config.workspaceId, company, create_only: true },
      idempotent: true,
    });
  }

  async updateCompany(company: NotifuseCompanyInput & { id: string }): Promise<void> {
    await this.request('POST', '/api/companies.upsert', {
      body: { workspace_id: this.config.workspaceId, company },
      idempotent: true,
    });
  }

  /** Imports companies, and returns for each one the reason of its refusal, or null. */
  async importCompanies(
    companies: NotifuseCompanyInput[],
  ): Promise<Array<string | null>> {
    const reasons: Array<string | null> = [];
    for (let i = 0; i < companies.length; i += COMPANY_IMPORT_CHUNK_SIZE) {
      const chunk = companies.slice(i, i + COMPANY_IMPORT_CHUNK_SIZE);
      const res = await this.request<{
        results?: Array<{ index: number; action: string; error?: string }> | null;
      }>('POST', '/api/companies.import', {
        body: { workspace_id: this.config.workspaceId, companies: chunk },
        idempotent: true,
        timeoutMs: this.importTimeoutMs,
      });
      const byIndex = new Map((res.results ?? []).map((row) => [row.index, row]));
      chunk.forEach((_, index) => {
        const row = byIndex.get(index);
        reasons.push(
          row && row.action !== 'error' ? null : (row?.error ?? 'No result returned'),
        );
      });
    }
    return reasons;
  }

  /** Removes the links of contacts to one company. Links already gone are not an error. */
  async unlinkCompanyContacts(companyExternalId: string, contactIds: string[]): Promise<void> {
    const endpoint = '/api/companies.unlink';
    for (let i = 0; i < contactIds.length; i += COMPANY_UNLINK_CHUNK_SIZE) {
      let results: Array<{ status?: string; error?: string }>;
      try {
        const res = await this.request<{ results?: typeof results | null }>('POST', endpoint, {
          body: {
            workspace_id: this.config.workspaceId,
            external_id: companyExternalId,
            contacts: contactIds
              .slice(i, i + COMPANY_UNLINK_CHUNK_SIZE)
              .map((id) => ({ contact_id: id })),
          },
          idempotent: true,
        });
        results = res.results ?? [];
      } catch (err) {
        if (
          err instanceof NotifuseApiError &&
          err.status === 404 &&
          /company not found/i.test(err.message)
        ) {
          return;
        }
        throw err;
      }
      // A write that failed on the server: worth another try, like a 503.
      const failed = results.find((row) => row.status === 'error');
      if (failed) {
        throw new NotifuseApiError({
          message: failed.error ?? 'Unlink failed',
          status: 503,
          endpoint,
        });
      }
    }
  }

  async deleteContact(
    email: string,
  ): Promise<{ deleted: boolean; notFound: boolean }> {
    try {
      await this.request<{ success: boolean }>('POST', '/api/contacts.delete', {
        body: {
          workspace_id: this.config.workspaceId,
          email: email.trim().toLowerCase(),
        },
        idempotent: true,
      });
      return { deleted: true, notFound: false };
    } catch (err) {
      if (
        err instanceof NotifuseApiError &&
        err.status === 404 &&
        /contact not found/i.test(err.message)
      ) {
        return { deleted: false, notFound: true };
      }
      throw err;
    }
  }

  async removeContactFromList(
    email: string,
    listId: string,
  ): Promise<{ status: 'removed' | 'skipped' }> {
    try {
      await this.request<{ success: boolean }>(
        'POST',
        '/api/contactLists.removeContact',
        {
          body: {
            workspace_id: this.config.workspaceId,
            email: email.trim().toLowerCase(),
            list_id: listId,
          },
          idempotent: true,
        },
      );
      return { status: 'removed' };
    } catch (err) {
      if (
        err instanceof NotifuseApiError &&
        err.status === 404 &&
        /contact list not found/i.test(err.message)
      ) {
        return { status: 'skipped' };
      }
      throw err;
    }
  }

  async updateContactListStatus(
    email: string,
    listId: string,
    status: NotifuseContactListStatus,
  ): Promise<{ success: boolean; found: boolean; conflict?: boolean }> {
    try {
      const res = await this.request<{
        success?: boolean;
        found?: boolean;
      }>('POST', '/api/contactLists.updateStatus', {
        body: {
          workspace_id: this.config.workspaceId,
          email: email.trim().toLowerCase(),
          list_id: listId,
          status,
        },
        idempotent: true,
      });
      return {
        success: res.success ?? true,
        found: res.found ?? true,
      };
    } catch (err) {
      if (err instanceof NotifuseApiError && err.status === 404) {
        return { success: true, found: false };
      }
      if (err instanceof NotifuseApiError && err.status === 409) {
        return { success: true, found: true, conflict: true };
      }
      throw err;
    }
  }

  async getContactByEmail(email: string): Promise<NotifuseContact | null> {
    try {
      const res = await this.request<{ contact?: NotifuseContact | null }>(
        'GET',
        '/api/contacts.getByEmail',
        {
          query: {
            workspace_id: this.config.workspaceId,
            email: email.trim().toLowerCase(),
          },
        },
      );
      return res.contact ?? null;
    } catch (err) {
      if (
        err instanceof NotifuseApiError &&
        err.status === 404 &&
        /contact not found/i.test(err.message)
      ) {
        return null;
      }
      throw err;
    }
  }

  async listContactMessagesRaw(
    email: string,
    limit = 10,
  ): Promise<NotifuseRawMessageHistory[]> {
    const res = await this.request<{
      messages?: NotifuseRawMessageHistory[] | null;
    }>('GET', '/api/messages.list', {
      query: {
        workspace_id: this.config.workspaceId,
        contact_email: email.trim().toLowerCase(),
        channel: 'email',
        order_by: 'created_at',
        order: 'desc',
        limit: Math.min(Math.max(1, limit), 100),
      },
    });
    return Array.isArray(res.messages) ? res.messages : [];
  }

  async listContactMessages(
    email: string,
    limit = 10,
  ): Promise<NotifuseMessageSummary[]> {
    const rawList = await this.listContactMessagesRaw(email, limit);
    return rawList.map(projectMessageSummary);
  }

  async listMessagesPage(
    params: NotifuseMessagesListQuery = {},
  ): Promise<NotifuseMessagesListPage> {
    const { data, rawValidJson, serverDate } = await this.requestWithMeta<{
      messages?: NotifuseRawMessageHistory[] | null;
      next_cursor?: string;
      has_more?: boolean;
    }>('GET', '/api/messages.list', {
      query: {
        workspace_id: this.config.workspaceId,
        id: params.id,
        channel: params.channel,
        origin: params.origin,
        cursor: params.cursor,
        limit:
          params.limit !== undefined
            ? Math.min(Math.max(1, params.limit), 100)
            : 100,
        is_sent: params.isSent,
        is_delivered: params.isDelivered,
        is_failed: params.isFailed,
        is_opened: params.isOpened,
        is_clicked: params.isClicked,
        is_bounced: params.isBounced,
        is_complained: params.isComplained,
        is_unsubscribed: params.isUnsubscribed,
        updated_after: params.updatedAfter,
        updated_before: params.updatedBefore,
        created_after: params.createdAfter,
        created_before: params.createdBefore,
      },
      idempotent: true,
    });

    if (
      !rawValidJson ||
      !('messages' in data) ||
      (data.messages !== null && !Array.isArray(data.messages))
    ) {
      throw new NotifuseApiError({
        status: 502,
        endpoint: '/api/messages.list',
        message: 'Notifuse returned an invalid messages.list payload',
      });
    }

    const messages = Array.isArray(data.messages) ? data.messages : [];
    const nextCursor =
      typeof data.next_cursor === 'string' && data.next_cursor.trim()
        ? data.next_cursor.trim()
        : null;
    const hasMore = Boolean(data.has_more && nextCursor);

    return {
      messages,
      nextCursor,
      hasMore,
      serverDate,
    };
  }

  async getMessageById(id: string): Promise<NotifuseRawMessageHistory | null> {
    const trimmed = id.trim();
    if (!trimmed) return null;
    const page = await this.listMessagesPage({ id: trimmed, limit: 1 });
    return page.messages[0] ?? null;
  }

  async getContactVisits(
    email: string,
    limit = 10,
  ): Promise<NotifuseContactVisitsResponse> {
    const res = await this.request<NotifuseContactVisitsResponse>(
      'GET',
      '/api/webAnalytics.contactVisits',
      {
        query: {
          workspace_id: this.config.workspaceId,
          email: email.trim().toLowerCase(),
          limit: Math.min(Math.max(1, limit), 50),
        },
      },
    );
    return {
      summary: res.summary,
      sessions: Array.isArray(res.sessions) ? res.sessions : [],
      next_cursor: res.next_cursor,
    };
  }

  async listTransactional(): Promise<NotifuseTransactionalNotification[]> {
    const all: NotifuseTransactionalNotification[] = [];
    const limit = 100;
    let offset = 0;
    const maxPages = 10;

    for (let page = 0; page < maxPages; page += 1) {
      const res = await this.request<{
        notifications?: NotifuseTransactionalNotification[] | null;
        total?: number;
      }>('GET', '/api/transactional.list', {
        query: {
          workspace_id: this.config.workspaceId,
          limit,
          offset,
        },
      });
      const items = Array.isArray(res.notifications) ? res.notifications : [];
      all.push(...items);
      const total = typeof res.total === 'number' ? res.total : all.length;
      if (items.length < limit || all.length >= total) {
        break;
      }
      offset += limit;
    }

    return all.filter((item) => Boolean(item.channels?.email));
  }

  async getTransactional(
    notificationId: string,
  ): Promise<NotifuseTransactionalNotification | null> {
    const trimmed = notificationId.trim();
    if (!trimmed) return null;
    try {
      const res = await this.request<{
        notification?: NotifuseTransactionalNotification | null;
      }>('GET', '/api/transactional.get', {
        query: {
          workspace_id: this.config.workspaceId,
          id: trimmed,
        },
      });
      return res.notification ?? null;
    } catch (err) {
      if (err instanceof NotifuseApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async sendTransactional(
    params: NotifuseSendTransactionalParams,
  ): Promise<NotifuseSendTransactionalResult> {
    const res = await this.request<{
      message_id?: string;
      success?: boolean;
      status?: string;
    }>('POST', '/api/transactional.send', {
      body: {
        workspace_id: this.config.workspaceId,
        notification: {
          id: params.notificationId,
          external_id: params.externalId,
          channels: ['email'],
          contact: {
            email: params.email.trim().toLowerCase(),
          },
          ...(params.data && Object.keys(params.data).length > 0
            ? { data: params.data }
            : {}),
        },
      },
      idempotent: true,
    });
    return {
      messageId: res.message_id ?? '',
      success: res.success ?? true,
      queued: res.status === 'pending',
      skipped: res.status === 'skipped',
    };
  }

  async upsertCustomEvent(
    params: NotifuseCustomEventUpsertParams,
  ): Promise<NotifuseCustomEventRecord | null> {
    const body: Record<string, unknown> = {
      workspace_id: this.config.workspaceId,
      email: params.email.trim().toLowerCase(),
      event_name: params.eventName.trim(),
      external_id: params.externalId.trim(),
      occurred_at: params.occurredAt,
    };
    // Omit `properties` when absent so Notifuse preserves existing properties
    // on conflict; pass explicit `{}` only when caller wants to clear them.
    if (params.properties !== undefined) {
      body.properties = params.properties;
    }
    if (params.goalName !== undefined) {
      body.goal_name = params.goalName;
    }
    if (params.goalType !== undefined) {
      body.goal_type = params.goalType;
    }
    if (params.goalValue !== undefined) {
      body.goal_value = params.goalValue;
    }

    const res = await this.request<{
      event?: NotifuseCustomEventRecord | null;
    }>('POST', '/api/customEvents.upsert', {
      body,
      idempotent: true,
    });
    return res.event ?? null;
  }

  async listBroadcasts(
    limit = 10,
    statuses?: ReadonlyArray<NotifuseBroadcastStatus | NotifuseBroadcastStatusV47>,
  ): Promise<{ broadcasts: NotifuseBroadcast[]; totalCount: number }> {
    const res = await this.request<{
      broadcasts?: NotifuseBroadcast[] | null;
      total_count?: number;
    }>('GET', '/api/broadcasts.list', {
      query: {
        workspace_id: this.config.workspaceId,
        limit,
        ...(statuses && statuses.length > 0
          ? { status: statuses.join(',') }
          : {}),
      },
    });
    const broadcasts = Array.isArray(res.broadcasts) ? res.broadcasts : [];
    return {
      broadcasts,
      totalCount:
        typeof res.total_count === 'number' ? res.total_count : broadcasts.length,
    };
  }

  /**
   * The broadcasts that started. Notifuse refuses a status it does not know, so the statuses
   * of the versions before 47 are asked for when those of 47 are refused.
   */
  async listStartedBroadcasts(
    limit = 10,
  ): Promise<{ broadcasts: NotifuseBroadcast[]; totalCount: number }> {
    try {
      return await this.listBroadcasts(limit, STARTED_BROADCAST_STATUSES);
    } catch (err) {
      if (
        err instanceof NotifuseApiError &&
        err.status === 400 &&
        /invalid status/i.test(err.message)
      ) {
        return this.listBroadcasts(limit, STARTED_BROADCAST_STATUSES_BEFORE_47);
      }
      throw err;
    }
  }

  async getBroadcast(broadcastId: string): Promise<NotifuseBroadcast | null> {
    const trimmed = broadcastId.trim();
    if (!trimmed) return null;
    try {
      const res = await this.request<{
        broadcast?: NotifuseBroadcast | null;
      }>('GET', '/api/broadcasts.get', {
        query: {
          workspace_id: this.config.workspaceId,
          id: trimmed,
        },
      });
      return res.broadcast ?? null;
    } catch (err) {
      if (err instanceof NotifuseApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async getBroadcastStats(
    broadcastId: string,
  ): Promise<NotifuseBroadcastStats | null> {
    const res = await this.request<{
      stats?: NotifuseBroadcastStats | null;
    }>('GET', '/api/messages.broadcastStats', {
      query: {
        workspace_id: this.config.workspaceId,
        broadcast_id: broadcastId,
      },
    });
    return res.stats ?? null;
  }
}
