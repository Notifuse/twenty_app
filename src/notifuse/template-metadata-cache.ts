import { createHash } from 'node:crypto';

import { NotifuseApiError, type NotifuseClient } from 'src/notifuse/client';
import { type NotifuseRuntimeConfig } from 'src/notifuse/config';
import {
  extractMessageLanguage,
  resolveEmailTemplate,
} from 'src/notifuse/template-preview';
import {
  type NotifuseMessageTitleSource,
  type NotifuseRawMessageHistory,
  type NotifuseTemplate,
} from 'src/notifuse/types';

const TEMPLATE_CACHE_TTL_MS = 5 * 60_000;
const MAX_TEMPLATE_CACHE_ENTRIES = 128;
const MAX_CRED_CACHE_ENTRIES = 32;
const DEFAULT_LOOKUP_BUDGET_MS = 1_500;
const DEFAULT_LOOKUP_CONCURRENCY = 5;

interface CachedTemplateEntry {
  template: NotifuseTemplate | null;
  expiresAt: number;
}

interface CachedScalarEntry<T> {
  value: T;
  expiresAt: number;
}

const templateCache = new Map<string, CachedTemplateEntry>();
const forbiddenCache = new Map<string, CachedScalarEntry<boolean>>();
const defaultLanguageCache = new Map<string, CachedScalarEntry<string>>();
const inFlightTemplates = new Map<string, Promise<NotifuseTemplate | null>>();
const inFlightDefaultLanguage = new Map<string, Promise<string>>();

export const computeCredentialScopeKey = (
  config: Pick<NotifuseRuntimeConfig, 'apiUrl' | 'workspaceId' | 'apiKey'>,
): string => {
  const apiKeyHash = createHash('sha256')
    .update(config.apiKey)
    .digest('hex')
    .slice(0, 24);
  return createHash('sha256')
    .update(`${config.apiUrl.trim().replace(/\/+$/, '')}|${config.workspaceId.trim()}|${apiKeyHash}`)
    .digest('hex')
    .slice(0, 24);
};

export const clearTemplateMetadataCache = (): void => {
  templateCache.clear();
  forbiddenCache.clear();
  defaultLanguageCache.clear();
  inFlightTemplates.clear();
  inFlightDefaultLanguage.clear();
};

const templateKey = (
  credKey: string,
  templateId: string,
  version: number,
): string => `${credKey}|${templateId}|${version}`;

const isForbiddenCached = (credKey: string, nowMs: number): boolean => {
  const entry = forbiddenCache.get(credKey);
  if (!entry) return false;
  if (entry.expiresAt <= nowMs) {
    forbiddenCache.delete(credKey);
    return false;
  }
  return entry.value;
};

const setForbiddenCached = (credKey: string, nowMs: number): void => {
  if (forbiddenCache.size >= MAX_CRED_CACHE_ENTRIES) {
    forbiddenCache.clear();
  }
  forbiddenCache.set(credKey, {
    value: true,
    expiresAt: nowMs + TEMPLATE_CACHE_TTL_MS,
  });
};

const setTemplateCached = (
  key: string,
  template: NotifuseTemplate | null,
  nowMs: number,
): void => {
  if (templateCache.size >= MAX_TEMPLATE_CACHE_ENTRIES) {
    templateCache.clear();
  }
  templateCache.set(key, {
    template,
    expiresAt: nowMs + TEMPLATE_CACHE_TTL_MS,
  });
};

const getCachedDefaultLanguage = async (
  client: Pick<NotifuseClient, 'getWorkspaceDefaultLanguage'>,
  credKey: string,
  now: () => number,
): Promise<string> => {
  const nowMs = now();
  const existing = defaultLanguageCache.get(credKey);
  if (existing && existing.expiresAt > nowMs) {
    return existing.value;
  }
  defaultLanguageCache.delete(credKey);

  const pending = inFlightDefaultLanguage.get(credKey);
  if (pending) return pending;

  const task = client
    .getWorkspaceDefaultLanguage()
    .then((lang) => {
      if (defaultLanguageCache.size >= MAX_CRED_CACHE_ENTRIES) {
        defaultLanguageCache.clear();
      }
      defaultLanguageCache.set(credKey, {
        value: lang,
        expiresAt: now() + TEMPLATE_CACHE_TTL_MS,
      });
      return lang;
    })
    .catch(() => '')
    .finally(() => {
      inFlightDefaultLanguage.delete(credKey);
    });

  inFlightDefaultLanguage.set(credKey, task);
  return task;
};

const getCachedTemplateVersion = async (
  client: Pick<NotifuseClient, 'getTemplateVersion'>,
  credKey: string,
  templateId: string,
  version: number,
  now: () => number,
): Promise<NotifuseTemplate | null> => {
  const nowMs = now();
  if (isForbiddenCached(credKey, nowMs)) return null;

  const key = templateKey(credKey, templateId, version);
  const cached = templateCache.get(key);
  if (cached && cached.expiresAt > nowMs) {
    return cached.template;
  }
  templateCache.delete(key);

  const pending = inFlightTemplates.get(key);
  if (pending) return pending;

  const task = client
    .getTemplateVersion(templateId, version > 0 ? version : undefined)
    .then((tpl) => {
      setTemplateCached(key, tpl, now());
      return tpl;
    })
    .catch((err) => {
      if (err instanceof NotifuseApiError && err.status === 403) {
        setForbiddenCached(credKey, now());
      }
      return null;
    })
    .finally(() => {
      inFlightTemplates.delete(key);
    });

  inFlightTemplates.set(key, task);
  return task;
};

export interface TemplateLookupBatchResult {
  templatesByKey: Map<string, NotifuseTemplate | null>;
  defaultLanguage: string;
}

export const buildMessageTemplateLookupKey = (
  msg: Pick<NotifuseRawMessageHistory, 'template_id' | 'template_version'>,
): string | null => {
  const id = msg.template_id?.trim() ?? '';
  if (!id) return null;
  const version =
    typeof msg.template_version === 'number' &&
    Number.isInteger(msg.template_version) &&
    msg.template_version > 0
      ? msg.template_version
      : 0;
  return `${id}|${version}`;
};

export const resolveTemplatesForMessages = async (
  client: Pick<NotifuseClient, 'getTemplateVersion' | 'getWorkspaceDefaultLanguage'>,
  config: Pick<NotifuseRuntimeConfig, 'apiUrl' | 'workspaceId' | 'apiKey'>,
  messages: NotifuseRawMessageHistory[],
  opts: {
    budgetMs?: number;
    concurrency?: number;
    now?: () => number;
  } = {},
): Promise<TemplateLookupBatchResult> => {
  const templatesByKey = new Map<string, NotifuseTemplate | null>();
  const nowFn = opts.now ?? Date.now;
  const nowMs = nowFn();
  const credKey = computeCredentialScopeKey(config);

  if (messages.length === 0 || isForbiddenCached(credKey, nowMs)) {
    return { templatesByKey, defaultLanguage: '' };
  }

  // Deduplicate unique (templateId, version) pairs.
  const uniquePairs: Array<{ lookupKey: string; templateId: string; version: number }> =
    [];
  const seen = new Set<string>();
  for (const msg of messages) {
    const id = msg.template_id?.trim() ?? '';
    if (!id) continue;
    const version =
      typeof msg.template_version === 'number' &&
      Number.isInteger(msg.template_version) &&
      msg.template_version > 0
        ? msg.template_version
        : 0;
    const lookupKey = `${id}|${version}`;
    if (seen.has(lookupKey)) continue;
    seen.add(lookupKey);
    uniquePairs.push({ lookupKey, templateId: id, version });
  }

  if (uniquePairs.length === 0) {
    return { templatesByKey, defaultLanguage: '' };
  }

  const budgetMs = opts.budgetMs ?? DEFAULT_LOOKUP_BUDGET_MS;
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_LOOKUP_CONCURRENCY);
  let defaultLanguage = '';
  let timedOut = false;

  const work = (async () => {
    const langPromise = getCachedDefaultLanguage(client, credKey, nowFn).then(
      (lang) => {
        defaultLanguage = lang;
      },
    );

    let cursor = 0;
    const worker = async () => {
      while (!timedOut && cursor < uniquePairs.length) {
        const idx = cursor;
        cursor += 1;
        const item = uniquePairs[idx];
        if (!item) break;
        const tpl = await getCachedTemplateVersion(
          client,
          credKey,
          item.templateId,
          item.version,
          nowFn,
        );
        templatesByKey.set(item.lookupKey, tpl);
      }
    };

    const workers = Array.from(
      { length: Math.min(concurrency, uniquePairs.length) },
      () => worker(),
    );
    await Promise.all([langPromise, ...workers]);
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, budgetMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  return { templatesByKey, defaultLanguage };
};

const containsLiquid = (value: string): boolean =>
  value.includes('{{') || value.includes('{%');

export interface ResolvedMessageTitle {
  displaySubject: string | null;
  templateName: string | null;
  titleSource: NotifuseMessageTitleSource;
}

export const resolveMessageDisplayTitle = (
  msg: NotifuseRawMessageHistory,
  template: NotifuseTemplate | null | undefined,
  defaultLanguage: string,
): ResolvedMessageTitle => {
  const templateName = template?.name?.trim() || null;
  const forcedSubject = msg.channel_options?.subject?.trim() || '';
  if (forcedSubject) {
    return {
      displaySubject: forcedSubject,
      templateName,
      titleSource: 'message_subject',
    };
  }

  const hasPinnedVersion =
    typeof msg.template_version === 'number' &&
    Number.isInteger(msg.template_version) &&
    msg.template_version > 0;

  if (template && hasPinnedVersion) {
    const lang = extractMessageLanguage(msg);
    const emailVariant = resolveEmailTemplate(template, lang, defaultLanguage);
    const rawTemplateSubject = emailVariant?.subject?.trim() || '';
    if (rawTemplateSubject && !containsLiquid(rawTemplateSubject)) {
      return {
        displaySubject: rawTemplateSubject,
        templateName,
        titleSource: 'template_subject',
      };
    }
  }

  if (templateName) {
    return {
      displaySubject: templateName,
      templateName,
      titleSource: 'template_name',
    };
  }

  const templateId = msg.template_id?.trim() || null;
  return {
    displaySubject: templateId,
    templateName: null,
    titleSource: 'template_id',
  };
};
