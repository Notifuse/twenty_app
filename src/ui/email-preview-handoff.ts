import { openSidePanelPage, SidePanelPages } from 'twenty-sdk/front-component';

export const EMAIL_PREVIEW_TARGET_TTL_MS = 60 * 60 * 1000;

export type EmailPreviewTargetInput =
  | {
      mode: 'timeline';
      personId: string;
      timelineActivityId: string;
      messageId?: string | null;
      fallbackSubject?: string | null;
    }
  | {
      mode: 'message';
      personId: string;
      messageId: string;
      fallbackSubject?: string | null;
    };

export type EmailPreviewTarget = EmailPreviewTargetInput & {
  requestedAt: number;
};

export const buildEmailPreviewStorageKey = (personId: string): string =>
  `notifuse:email-preview:${personId}`;

const persistTargetToSessionStorage = async (
  key: string,
  target: EmailPreviewTarget,
): Promise<void> => {
  const serialized = JSON.stringify(target);
  try {
    sessionStorage.setItem(key, serialized);
  } catch {
    // Ignore local worker storage errors and still attempt host bridge sync.
  }

  const hostApi = (
    globalThis as {
      frontComponentHostCommunicationApi?: {
        storageSet?: (params: {
          storageType: 'localStorage' | 'sessionStorage';
          key: string;
          serializedValue: string;
        }) => Promise<void>;
      };
    }
  ).frontComponentHostCommunicationApi;

  if (typeof hostApi?.storageSet === 'function') {
    try {
      await hostApi.storageSet({
        storageType: 'sessionStorage',
        key,
        serializedValue: serialized,
      });
    } catch {
      // Fall back to the local sessionStorage write queued above.
    }
  }
};

export const openEmailPreviewInSidePanel = async (params: {
  frontComponentId: string;
  target: EmailPreviewTargetInput;
  defaultTitle: string;
}): Promise<void> => {
  const fullTarget: EmailPreviewTarget = {
    ...params.target,
    requestedAt: Date.now(),
  };

  const key = buildEmailPreviewStorageKey(fullTarget.personId);
  await persistTargetToSessionStorage(key, fullTarget);

  await openSidePanelPage({
    page: SidePanelPages.ViewFrontComponent,
    frontComponentId: params.frontComponentId,
    recordId: fullTarget.personId,
    objectNameSingular: 'person',
    pageTitle: params.defaultTitle,
    pageIcon: 'IconMail',
    resetNavigationStack: true,
  });
};

export const readEmailPreviewTarget = (
  personId: string | undefined,
  nowMs = Date.now(),
): EmailPreviewTarget | null => {
  if (!personId) return null;

  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(buildEmailPreviewStorageKey(personId));
  } catch {
    return null;
  }
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (record.personId !== personId) return null;

  const requestedAt =
    typeof record.requestedAt === 'number' && Number.isFinite(record.requestedAt)
      ? record.requestedAt
      : 0;
  if (requestedAt <= 0 || nowMs - requestedAt > EMAIL_PREVIEW_TARGET_TTL_MS) {
    return null;
  }

  const fallbackSubject =
    typeof record.fallbackSubject === 'string' && record.fallbackSubject.trim()
      ? record.fallbackSubject.trim()
      : null;

  if (record.mode === 'timeline') {
    const timelineActivityId =
      typeof record.timelineActivityId === 'string'
        ? record.timelineActivityId.trim()
        : '';
    if (!timelineActivityId) return null;
    const messageId =
      typeof record.messageId === 'string' && record.messageId.trim()
        ? record.messageId.trim()
        : null;
    return {
      mode: 'timeline',
      personId,
      timelineActivityId,
      messageId,
      fallbackSubject,
      requestedAt,
    };
  }

  if (record.mode === 'message') {
    const messageId =
      typeof record.messageId === 'string' ? record.messageId.trim() : '';
    if (!messageId) return null;
    return {
      mode: 'message',
      personId,
      messageId,
      fallbackSubject,
      requestedAt,
    };
  }

  return null;
};
