import { beforeEach, describe, expect, it, vi } from 'vitest';

const { openSidePanelPageMock } = vi.hoisted(() => ({
  openSidePanelPageMock: vi.fn(async () => undefined),
}));

vi.mock('twenty-sdk/front-component', () => ({
  openSidePanelPage: openSidePanelPageMock,
  SidePanelPages: { ViewFrontComponent: 'view-front-component' },
}));

import {
  buildEmailPreviewContextKey,
  buildEmailPreviewStorageKey,
  EMAIL_PREVIEW_TARGET_TTL_MS,
  openEmailPreviewInSidePanel,
  readEmailPreviewTarget,
} from 'src/ui/email-preview-handoff';

const createMemorySessionStorage = () => {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => (store.has(key) ? (store.get(key) ?? null) : null),
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    clear: () => store.clear(),
  };
};

describe('email-preview-handoff', () => {
  const storage = createMemorySessionStorage();

  beforeEach(() => {
    storage.clear();
    openSidePanelPageMock.mockClear();
    vi.stubGlobal('sessionStorage', storage);
  });

  it('opens and reads broadcast and transactional template preview targets without person context', async () => {
    await openEmailPreviewInSidePanel({
      frontComponentId: 'fc-preview',
      target: {
        mode: 'broadcast',
        broadcastId: 'bc-42',
        fallbackSubject: 'Winter Newsletter',
      },
      defaultTitle: 'Template preview',
    });

    expect(openSidePanelPageMock).toHaveBeenCalledWith({
      page: 'view-front-component',
      frontComponentId: 'fc-preview',
      selectedRecordIds: ['broadcast:bc-42'],
      pageTitle: 'Template preview',
      pageIcon: 'IconMail',
      resetNavigationStack: true,
    });

    const bcTarget = readEmailPreviewTarget('broadcast:bc-42');
    expect(bcTarget).toMatchObject({
      mode: 'broadcast',
      broadcastId: 'bc-42',
      fallbackSubject: 'Winter Newsletter',
    });

    await openEmailPreviewInSidePanel({
      frontComponentId: 'fc-preview',
      target: {
        mode: 'transactional',
        notificationId: 'welcome_email',
        fallbackSubject: 'Welcome',
      },
      defaultTitle: 'Template preview',
    });

    expect(openSidePanelPageMock).toHaveBeenLastCalledWith({
      page: 'view-front-component',
      frontComponentId: 'fc-preview',
      selectedRecordIds: ['transactional:welcome_email'],
      pageTitle: 'Template preview',
      pageIcon: 'IconMail',
      resetNavigationStack: true,
    });

    expect(readEmailPreviewTarget('transactional:welcome_email')).toMatchObject({
      mode: 'transactional',
      notificationId: 'welcome_email',
      fallbackSubject: 'Welcome',
    });
  });

  it('preserves person-scoped recordId handoff for timeline and message modes and rejects expired or mismatched entries', async () => {
    await openEmailPreviewInSidePanel({
      frontComponentId: 'fc-preview',
      target: {
        mode: 'message',
        personId: 'person-1',
        messageId: 'msg-9',
        fallbackSubject: 'Hello',
      },
      defaultTitle: 'Email preview',
    });

    expect(openSidePanelPageMock).toHaveBeenCalledWith({
      page: 'view-front-component',
      frontComponentId: 'fc-preview',
      recordId: 'person-1',
      objectNameSingular: 'person',
      pageTitle: 'Email preview',
      pageIcon: 'IconMail',
      resetNavigationStack: true,
    });

    const target = readEmailPreviewTarget('person-1');
    expect(target).toMatchObject({
      mode: 'message',
      personId: 'person-1',
      messageId: 'msg-9',
    });

    // Expired entry returns null
    expect(
      readEmailPreviewTarget(
        'person-1',
        (target?.requestedAt ?? 0) + EMAIL_PREVIEW_TARGET_TTL_MS + 1,
      ),
    ).toBeNull();

    // Mismatched context key returns null
    const ctxKey = buildEmailPreviewContextKey({
      mode: 'broadcast',
      broadcastId: 'bc-1',
    });
    storage.setItem(
      buildEmailPreviewStorageKey(ctxKey),
      JSON.stringify({
        mode: 'broadcast',
        broadcastId: 'bc-other',
        requestedAt: Date.now(),
      }),
    );
    expect(readEmailPreviewTarget(ctxKey)).toBeNull();
  });
});
