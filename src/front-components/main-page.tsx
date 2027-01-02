import 'twenty-ui/style.css';

import { useCallback, useEffect, useRef, useState } from 'react';
import { RestApiClient } from 'twenty-client-sdk/rest';
import { defineFrontComponent } from 'twenty-sdk/define';
import {
  copyToClipboard,
  enqueueSnackbar,
  useTranslate,
} from 'twenty-sdk/front-component';
import { LightButton } from 'twenty-ui/components/input';
import { Tag } from 'twenty-ui/primitives/data-display';
import { useTheme } from 'twenty-ui/theme';

import {
  APP_DISPLAY_NAME,
  MAIN_PAGE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';
import { type NotifuseBroadcastStatus } from 'src/notifuse/types';
import {
  formatLocalizedDate,
  formatLocalizedDateTime,
  formatLocalizedNumber,
  formatRate,
  parseRouteError,
} from 'src/ui/api';
import { openEmailPreviewInSidePanel } from 'src/ui/email-preview-handoff';

type TagColor = 'green' | 'red' | 'gray' | 'blue' | 'orange' | 'purple';

interface OverviewResponse {
  configured: boolean;
  workspaceId?: string;
  consoleUrl?: string;
  consoleBroadcastsUrl?: string;
  syncEnabled: boolean;
  workflowActionsEnabled?: boolean;
  activeListMappingsCount?: number;
  timelineSyncEnabled?: boolean;
  timelineSyncInProgress?: boolean;
  syncInProgress?: boolean;
  lastSyncedAt?: string | number | null;
  listsPermissionDenied?: boolean;
  broadcastsPermissionDenied?: boolean;
  transactionalPermissionDenied?: boolean;
  previewFrontComponentId?: string | null;
  broadcasts: Array<{
    id: string;
    name: string;
    status: NotifuseBroadcastStatus;
    sentAt: string | null;
    sentCount: number;
    openRate: number | null;
    clickRate: number | null;
    canPreview?: boolean;
  }>;
  lists: Array<{
    id: string;
    name: string;
    activeCount: number;
    isPublic: boolean;
    isDoubleOptin: boolean;
  }>;
  transactionalNotifications?: Array<{
    id: string;
    name: string;
    canPreview?: boolean;
  }>;
}

const BROADCAST_STATUS_COLOR: Record<NotifuseBroadcastStatus, TagColor> = {
  draft: 'gray',
  scheduled: 'blue',
  processing: 'blue',
  paused: 'orange',
  processed: 'green',
  cancelled: 'gray',
  failed: 'red',
  testing: 'purple',
  test_completed: 'purple',
  winner_selected: 'blue',
};

const MainPage = () => {
  const theme = useTheme();
  const { t, locale } = useTranslate();

  const [data, setData] = useState<OverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [previewingKey, setPreviewingKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const handleCopyId = async (id: string) => {
    try {
      await copyToClipboard(id);
      setCopiedId(id);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current));
      }, 1500);
      await enqueueSnackbar({
        message: t('Copied "{id}" to clipboard.', { id }),
        variant: 'success',
      });
    } catch {
      await enqueueSnackbar({
        message: t('Could not copy to clipboard.'),
        variant: 'error',
      });
    }
  };

  const handlePreviewBroadcast = async (broadcast: {
    id: string;
    name: string;
  }) => {
    if (!data?.previewFrontComponentId) return;
    const key = `broadcast:${broadcast.id}`;
    setPreviewingKey(key);
    try {
      await openEmailPreviewInSidePanel({
        frontComponentId: data.previewFrontComponentId,
        target: {
          mode: 'broadcast',
          broadcastId: broadcast.id,
          fallbackSubject: broadcast.name,
        },
        defaultTitle: t('Template preview'),
      });
    } catch {
      await enqueueSnackbar({
        message: t('Could not open the email preview panel.'),
        variant: 'error',
      });
    } finally {
      setPreviewingKey(null);
    }
  };

  const handlePreviewTransactional = async (notification: {
    id: string;
    name: string;
  }) => {
    if (!data?.previewFrontComponentId) return;
    const key = `transactional:${notification.id}`;
    setPreviewingKey(key);
    try {
      await openEmailPreviewInSidePanel({
        frontComponentId: data.previewFrontComponentId,
        target: {
          mode: 'transactional',
          notificationId: notification.id,
          fallbackSubject: notification.name,
        },
        defaultTitle: t('Template preview'),
      });
    } catch {
      await enqueueSnackbar({
        message: t('Could not open the email preview panel.'),
        variant: 'error',
      });
    } finally {
      setPreviewingKey(null);
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await new RestApiClient().get<OverviewResponse>('/s/notifuse/overview');
      setData(res);
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to load Notifuse overview.'));
      setError(parsed.message);
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const broadcastStatusLabel = (status: NotifuseBroadcastStatus): string => {
    switch (status) {
      case 'processed':
        return t('Sent');
      case 'processing':
        return t('Sending');
      case 'paused':
        return t('Paused');
      case 'testing':
        return t('A/B testing');
      case 'test_completed':
        return t('Test complete');
      case 'winner_selected':
        return t('Winner selected');
      case 'scheduled':
        return t('Scheduled');
      case 'cancelled':
        return t('Cancelled');
      case 'failed':
        return t('Failed');
      default:
        return t('Draft');
    }
  };

  const cell = {
    padding: `${theme.spacing[2]} ${theme.spacing[3]}`,
    borderBottom: `1px solid ${theme.border.color.light}`,
    textAlign: 'left' as const,
    whiteSpace: 'nowrap' as const,
  };
  const head = {
    ...cell,
    color: theme.font.color.tertiary,
    fontWeight: theme.font.weight.medium,
  };
  const card = {
    border: `1px solid ${theme.border.color.medium}`,
    borderRadius: theme.border.radius.md,
    overflowX: 'auto' as const,
  };
  const title = {
    margin: `0 0 ${theme.spacing[2]}`,
    fontSize: theme.font.size.lg,
    fontWeight: theme.font.weight.semiBold,
  };
  const muted = {
    color: theme.font.color.tertiary,
    fontSize: theme.font.size.sm,
    lineHeight: 1.5,
  };
  const codePill = {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: theme.font.size.xs,
    background: theme.background.secondary,
    border: `1px solid ${theme.border.color.light}`,
    borderRadius: theme.border.radius.sm,
    padding: `2px ${theme.spacing[1.5]}`,
    color: theme.font.color.secondary,
  };

  if (loading) {
    return (
      <div style={{ padding: theme.spacing[6], fontFamily: theme.font.family, ...muted }}>
        {t('Loading Notifuse overview…')}
      </div>
    );
  }

  if (error) {
    return (
      <div
        style={{
          padding: theme.spacing[6],
          fontFamily: theme.font.family,
          display: 'flex',
          flexDirection: 'column',
          gap: theme.spacing[3],
        }}
      >
        <div style={{ color: theme.font.color.danger }}>{error}</div>
        <div>
          <LightButton onClick={load}>{t('Retry')}</LightButton>
        </div>
      </div>
    );
  }

  if (!data?.configured) {
    return (
      <div
        style={{
          padding: theme.spacing[6],
          fontFamily: theme.font.family,
          color: theme.font.color.primary,
          display: 'flex',
          flexDirection: 'column',
          gap: theme.spacing[2],
        }}
      >
        <h2 style={{ margin: 0, fontSize: theme.font.size.xl }}>
          {APP_DISPLAY_NAME}
        </h2>
        <div style={muted}>
          {t(
            'Notifuse is not set up yet. Ask a workspace admin to connect it in Settings › Notifuse.',
          )}
        </div>
      </div>
    );
  }

  const showBroadcastPreviewCol = Boolean(
    data.previewFrontComponentId &&
      data.broadcasts.some((broadcast) => broadcast.canPreview),
  );
  const showTransactionalPreviewCol = Boolean(
    data.previewFrontComponentId &&
      (data.transactionalNotifications ?? []).some(
        (notification) => notification.canPreview,
      ),
  );

  return (
    <div
      style={{
        padding: theme.spacing[6],
        display: 'flex',
        flexDirection: 'column',
        gap: theme.spacing[6],
        color: theme.font.color.primary,
        fontFamily: theme.font.family,
        fontSize: theme.font.size.md,
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: theme.spacing[3],
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h2
            style={{
              margin: 0,
              fontSize: theme.font.size.xl,
              fontWeight: theme.font.weight.semiBold,
            }}
          >
            {APP_DISPLAY_NAME}
          </h2>
          <div
            style={{
              ...muted,
              marginTop: theme.spacing[1],
              display: 'flex',
              alignItems: 'center',
              gap: theme.spacing[2],
              flexWrap: 'wrap',
            }}
          >
            <span>
              {t('Workspace: {workspace}', { workspace: data.workspaceId ?? '' })}
            </span>
            {data.syncInProgress ? (
              <Tag color="blue">{t('Sync in progress')}</Tag>
            ) : data.syncEnabled ? (
              <Tag color="green">{t('Sync active')}</Tag>
            ) : (data.activeListMappingsCount ?? 0) > 0 ? (
              <Tag color="green">
                {t('Mapped lists only ({count})', {
                  count: formatLocalizedNumber(
                    data.activeListMappingsCount ?? 0,
                    locale,
                  ),
                })}
              </Tag>
            ) : (
              <Tag color="gray">{t('Sync paused')}</Tag>
            )}
            {data.timelineSyncEnabled && (
              <Tag color="green">{t('Timeline active')}</Tag>
            )}
            {data.workflowActionsEnabled && (
              <Tag color="blue">{t('Workflow actions active')}</Tag>
            )}
            {data.lastSyncedAt && (
              <span>
                {t('Last sync: {date}', {
                  date: formatLocalizedDateTime(data.lastSyncedAt, locale),
                })}
              </span>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: theme.spacing[2] }}>
          <LightButton onClick={load}>{t('Refresh')}</LightButton>
          {data.consoleUrl && (
            <a
              href={data.consoleUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                color: theme.font.color.secondary,
                fontSize: theme.font.size.sm,
                textDecoration: 'underline',
              }}
            >
              {t('Open Notifuse')}
            </a>
          )}
        </div>
      </div>

      <div>
        <h3 style={title}>{t('Recent broadcasts')}</h3>
        {data.broadcastsPermissionDenied ? (
          <div style={muted}>
            {t('Your API key does not have permission to read broadcasts.')}
          </div>
        ) : data.broadcasts.length === 0 ? (
          <div style={muted}>{t('No broadcast activity yet.')}</div>
        ) : (
          <div style={card}>
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={head}>{t('Broadcast')}</th>
                  <th style={head}>{t('Status')}</th>
                  <th style={head}>{t('Sent on')}</th>
                  <th style={head}>{t('Recipients')}</th>
                  <th style={head}>{t('Opens')}</th>
                  <th style={head}>{t('Clicks')}</th>
                  {showBroadcastPreviewCol && (
                    <th style={{ ...head, textAlign: 'right' }} />
                  )}
                </tr>
              </thead>
              <tbody>
                {data.broadcasts.map((broadcast) => (
                  <tr key={broadcast.id}>
                    <td style={cell}>{broadcast.name}</td>
                    <td style={cell}>
                      <Tag color={BROADCAST_STATUS_COLOR[broadcast.status]}>
                        {broadcastStatusLabel(broadcast.status)}
                      </Tag>
                    </td>
                    <td style={cell}>
                      {formatLocalizedDate(broadcast.sentAt, locale)}
                    </td>
                    <td style={cell}>
                      {formatLocalizedNumber(broadcast.sentCount, locale)}
                    </td>
                    <td style={cell}>{formatRate(broadcast.openRate, locale)}</td>
                    <td style={cell}>{formatRate(broadcast.clickRate, locale)}</td>
                    {showBroadcastPreviewCol && (
                      <td style={{ ...cell, textAlign: 'right' }}>
                        {broadcast.canPreview && (
                          <LightButton
                            loading={previewingKey === `broadcast:${broadcast.id}`}
                            disabled={previewingKey !== null}
                            onClick={() => void handlePreviewBroadcast(broadcast)}
                          >
                            {t('Preview')}
                          </LightButton>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div>
        <h3 style={title}>{t('Lists')}</h3>
        {data.listsPermissionDenied ? (
          <div style={muted}>
            {t('Your API key does not have permission to read lists.')}
          </div>
        ) : data.lists.length === 0 ? (
          <div style={muted}>{t('No lists in this workspace yet.')}</div>
        ) : (
          <div style={card}>
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={head}>{t('List')}</th>
                  <th style={head}>{t('ID')}</th>
                  <th style={head}>{t('Active subscribers')}</th>
                  <th style={head}>{t('Visibility')}</th>
                  <th style={head}>{t('Opt-in')}</th>
                </tr>
              </thead>
              <tbody>
                {data.lists.map((list) => (
                  <tr key={list.id}>
                    <td style={cell}>{list.name}</td>
                    <td style={cell}>
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: theme.spacing[1.5],
                        }}
                      >
                        <code style={codePill}>{list.id}</code>
                        <LightButton onClick={() => void handleCopyId(list.id)}>
                          {copiedId === list.id ? t('Copied') : t('Copy')}
                        </LightButton>
                      </div>
                    </td>
                    <td style={cell}>
                      {formatLocalizedNumber(list.activeCount, locale)}
                    </td>
                    <td style={cell}>
                      <Tag color={list.isPublic ? 'blue' : 'gray'}>
                        {list.isPublic ? t('Public') : t('Private')}
                      </Tag>
                    </td>
                    <td style={cell}>
                      <Tag color={list.isDoubleOptin ? 'orange' : 'gray'}>
                        {list.isDoubleOptin ? t('Double opt-in') : t('Single opt-in')}
                      </Tag>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div>
        <h3 style={title}>{t('Transactional notifications')}</h3>
        <p style={{ ...muted, margin: `0 0 ${theme.spacing[2]}` }}>
          {t(
            'Copy a list or transactional notification ID to use it in Twenty Workflow actions.',
          )}
        </p>
        {data.transactionalPermissionDenied ? (
          <div style={muted}>
            {t(
              'Your API key does not have permission to read transactional notifications.',
            )}
          </div>
        ) : (data.transactionalNotifications ?? []).length === 0 ? (
          <div style={muted}>
            {t('No transactional notifications in this workspace yet.')}
          </div>
        ) : (
          <div style={card}>
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={head}>{t('Notification')}</th>
                  <th style={head}>{t('ID')}</th>
                  {showTransactionalPreviewCol && (
                    <th style={{ ...head, textAlign: 'right' }} />
                  )}
                </tr>
              </thead>
              <tbody>
                {(data.transactionalNotifications ?? []).map((notification) => (
                  <tr key={notification.id}>
                    <td style={cell}>{notification.name}</td>
                    <td style={cell}>
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: theme.spacing[1.5],
                        }}
                      >
                        <code style={codePill}>{notification.id}</code>
                        <LightButton
                          onClick={() => void handleCopyId(notification.id)}
                        >
                          {copiedId === notification.id ? t('Copied') : t('Copy')}
                        </LightButton>
                      </div>
                    </td>
                    {showTransactionalPreviewCol && (
                      <td style={{ ...cell, textAlign: 'right' }}>
                        {notification.canPreview && (
                          <LightButton
                            loading={
                              previewingKey === `transactional:${notification.id}`
                            }
                            disabled={previewingKey !== null}
                            onClick={() =>
                              void handlePreviewTransactional(notification)
                            }
                          >
                            {t('Preview')}
                          </LightButton>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default defineFrontComponent({
  universalIdentifier: MAIN_PAGE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  name: APP_DISPLAY_NAME,
  description: 'Notifuse overview: recent broadcasts and mailing lists',
  component: MainPage,
});
