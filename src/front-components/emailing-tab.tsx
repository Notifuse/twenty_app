import 'twenty-ui/style.css';

import { useCallback, useEffect, useState } from 'react';
import { RestApiClient } from 'twenty-client-sdk/rest';
import {
  defineFrontComponent,
  PageLayoutType,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';
import {
  enqueueSnackbar,
  openCommandConfirmationModal,
  useSelectedRecordIds,
  useTranslate,
} from 'twenty-sdk/front-component';
import { LightButton } from 'twenty-ui/components/input';
import { Tag } from 'twenty-ui/primitives/data-display';
import { useTheme } from 'twenty-ui/theme';

import { EMAILING_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  type NotifuseContactListStatus,
  type NotifuseContactVisitsResponse,
  type NotifuseMessageDisplayStatus,
  type NotifuseMessageOrigin,
  type NotifuseMessageSummary,
} from 'src/notifuse/types';
import {
  formatLocalizedDate,
  formatLocalizedNumber,
  parseRouteError,
} from 'src/ui/api';
import { openEmailPreviewInSidePanel } from 'src/ui/email-preview-handoff';

type TagColor = 'green' | 'red' | 'gray' | 'blue' | 'orange' | 'purple';

interface ContactOverviewResponse {
  configured: boolean;
  personEmail: string | null;
  consoleContactUrl?: string | null;
  contact?: {
    email: string;
    externalId: string | null;
    firstName: string | null;
    lastName: string | null;
  } | null;
  lists?: Array<{
    listId: string;
    listName: string;
    status: NotifuseContactListStatus;
    updatedAt: string | null;
  }>;
  messages?: NotifuseMessageSummary[];
  messagesError?: string | null;
  visits?: NotifuseContactVisitsResponse | null;
  visitsError?: string | null;
  previewFrontComponentId?: string | null;
}

const LIST_STATUS_COLOR: Record<NotifuseContactListStatus, TagColor> = {
  active: 'green',
  pending: 'orange',
  unsubscribed: 'red',
  bounced: 'orange',
  complained: 'red',
};

const MESSAGE_STATUS_COLOR: Record<NotifuseMessageDisplayStatus, TagColor> = {
  sent: 'gray',
  delivered: 'gray',
  opened: 'blue',
  clicked: 'purple',
  bounced: 'orange',
  complained: 'red',
  unsubscribed: 'red',
  failed: 'red',
  pending: 'gray',
  expired: 'orange',
  skipped: 'orange',
  cancelled: 'gray',
};

const EmailingTab = () => {
  const theme = useTheme();
  const { t, locale } = useTranslate();
  const [recordId] = useSelectedRecordIds();

  const [data, setData] = useState<ContactOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyListId, setBusyListId] = useState<string | null>(null);
  const [unsubscribingAll, setUnsubscribingAll] = useState(false);
  const [previewingMessageId, setPreviewingMessageId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!recordId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await new RestApiClient().post<ContactOverviewResponse>(
        '/s/notifuse/contact-overview',
        { personId: recordId },
      );
      setData(res);
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to load Notifuse activity.'));
      setError(parsed.message);
    } finally {
      setLoading(false);
    }
  }, [recordId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const listStatusLabel = (status: NotifuseContactListStatus): string => {
    switch (status) {
      case 'active':
        return t('Subscribed');
      case 'pending':
        return t('Pending');
      case 'unsubscribed':
        return t('Unsubscribed');
      case 'bounced':
        return t('Bounced');
      case 'complained':
        return t('Complained');
    }
  };

  const messageStatusLabel = (status: NotifuseMessageDisplayStatus): string => {
    switch (status) {
      case 'sent':
        return t('Sent');
      case 'delivered':
        return t('Delivered');
      case 'opened':
        return t('Opened');
      case 'clicked':
        return t('Clicked');
      case 'bounced':
        return t('Bounced');
      case 'complained':
        return t('Complained');
      case 'unsubscribed':
        return t('Unsubscribed');
      case 'failed':
        return t('Failed');
      case 'pending':
        return t('Pending');
      case 'expired':
        return t('Expired');
      case 'skipped':
        return t('Skipped');
      case 'cancelled':
        return t('Cancelled');
    }
  };

  const messageOriginLabel = (origin: NotifuseMessageOrigin): string => {
    switch (origin) {
      case 'broadcast':
        return t('Broadcast');
      case 'automation':
        return t('Automation');
      case 'transactional':
        return t('Transactional');
      default:
        return t('Email');
    }
  };

  const handleUnsubscribeSingle = async (listId: string, listName: string) => {
    if (!recordId || !data?.contact) return;
    const decision = await openCommandConfirmationModal({
      title: t('Unsubscribe from {list}?', { list: listName }),
      subtitle: t(
        '{email} will be marked as unsubscribed from {list} in Notifuse and will not be re-subscribed automatically.',
        { email: data.contact.email, list: listName },
      ),
      confirmButtonText: t('Unsubscribe'),
      confirmButtonAccent: 'danger',
    });
    if (decision !== 'confirm') return;

    setBusyListId(listId);
    try {
      await new RestApiClient().post('/s/notifuse/unsubscribe', {
        personId: recordId,
        listIds: [listId],
      });
      await enqueueSnackbar({
        message: t('{email} unsubscribed from {list}.', {
          email: data.contact.email,
          list: listName,
        }),
        variant: 'success',
      });
      await load();
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to unsubscribe contact.'));
      await enqueueSnackbar({ message: parsed.message, variant: 'error' });
    } finally {
      setBusyListId(null);
    }
  };

  const handleUnsubscribeAll = async () => {
    if (!recordId || !data?.contact) return;
    const decision = await openCommandConfirmationModal({
      title: t('Unsubscribe from all lists?'),
      subtitle: t(
        '{email} will be marked as unsubscribed from every active Notifuse list and will not be re-subscribed automatically.',
        { email: data.contact.email },
      ),
      confirmButtonText: t('Unsubscribe from all'),
      confirmButtonAccent: 'danger',
    });
    if (decision !== 'confirm') return;

    setUnsubscribingAll(true);
    try {
      await new RestApiClient().post('/s/notifuse/unsubscribe', {
        personId: recordId,
        all: true,
      });
      await enqueueSnackbar({
        message: t('{email} unsubscribed from all active Notifuse lists.', {
          email: data.contact.email,
        }),
        variant: 'success',
      });
      await load();
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to unsubscribe contact.'));
      await enqueueSnackbar({ message: parsed.message, variant: 'error' });
    } finally {
      setUnsubscribingAll(false);
    }
  };

  const handlePreviewMessage = async (message: NotifuseMessageSummary) => {
    if (!recordId || !data?.previewFrontComponentId) return;
    setPreviewingMessageId(message.id);
    try {
      await openEmailPreviewInSidePanel({
        frontComponentId: data.previewFrontComponentId,
        target: {
          mode: 'message',
          personId: recordId,
          messageId: message.id,
          fallbackSubject: message.subject,
        },
        defaultTitle: t('Email preview'),
      });
    } catch {
      await enqueueSnackbar({
        message: t('Could not open the email preview panel.'),
        variant: 'error',
      });
    } finally {
      setPreviewingMessageId(null);
    }
  };

  const sectionTitle = {
    fontSize: theme.font.size.xs,
    fontWeight: theme.font.weight.medium,
    color: theme.font.color.tertiary,
    textTransform: 'uppercase' as const,
    letterSpacing: '0.04em',
    margin: `${theme.spacing[4]} 0 ${theme.spacing[2]}`,
  };

  const row = {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: theme.spacing[2],
    padding: `${theme.spacing[2]} 0`,
    borderBottom: `1px solid ${theme.border.color.light}`,
    color: theme.font.color.primary,
    fontSize: theme.font.size.md,
  };

  const muted = {
    color: theme.font.color.tertiary,
    fontSize: theme.font.size.sm,
    lineHeight: 1.5,
  };

  if (loading) {
    return (
      <div style={{ padding: theme.spacing[4], fontFamily: theme.font.family, ...muted }}>
        {t('Loading Notifuse data…')}
      </div>
    );
  }

  if (error) {
    return (
      <div
        style={{
          padding: theme.spacing[4],
          fontFamily: theme.font.family,
          display: 'flex',
          flexDirection: 'column',
          gap: theme.spacing[2],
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
      <div style={{ padding: theme.spacing[4], fontFamily: theme.font.family, ...muted }}>
        {t('Notifuse is not set up yet. Connect it in Settings › Notifuse.')}
      </div>
    );
  }

  if (!data.personEmail) {
    return (
      <div
        style={{
          padding: theme.spacing[4],
          fontFamily: theme.font.family,
          color: theme.font.color.primary,
        }}
      >
        <div style={{ fontWeight: theme.font.weight.medium }}>
          {t('No email address')}
        </div>
        <div style={{ ...muted, marginTop: theme.spacing[1] }}>
          {t('Add a primary email address to this person to sync with Notifuse.')}
        </div>
      </div>
    );
  }

  if (!data.contact) {
    return (
      <div
        style={{
          padding: theme.spacing[4],
          fontFamily: theme.font.family,
          color: theme.font.color.primary,
        }}
      >
        <div style={{ fontWeight: theme.font.weight.medium }}>
          {t('No Notifuse contact yet')}
        </div>
        <div style={{ ...muted, marginTop: theme.spacing[1] }}>
          {t(
            '{email} does not exist in Notifuse yet. Enable sync in Settings or subscribe this person to a list.',
            { email: data.personEmail },
          )}
        </div>
      </div>
    );
  }

  const lists = data.lists ?? [];
  const messages = data.messages ?? [];
  const activeOrPendingLists = lists.filter(
    (m) => m.status === 'active' || m.status === 'pending',
  );

  return (
    <div
      style={{
        padding: `${theme.spacing[3]} ${theme.spacing[4]} ${theme.spacing[4]}`,
        fontFamily: theme.font.family,
        color: theme.font.color.primary,
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: theme.spacing[2],
          flexWrap: 'wrap',
        }}
      >
        <span style={muted}>{data.contact.email}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: theme.spacing[2] }}>
          <LightButton onClick={load}>{t('Refresh')}</LightButton>
          {data.consoleContactUrl && (
            <a
              href={data.consoleContactUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                color: theme.font.color.secondary,
                fontSize: theme.font.size.sm,
                textDecoration: 'underline',
              }}
            >
              {t('Open in Notifuse')}
            </a>
          )}
        </div>
      </div>

      <div style={sectionTitle}>{t('Lists')}</div>
      {lists.length === 0 ? (
        <div style={muted}>{t('Not subscribed to any Notifuse list.')}</div>
      ) : (
        lists.map((membership) => (
          <div key={membership.listId} style={row}>
            <span>{membership.listName}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: theme.spacing[2] }}>
              <Tag color={LIST_STATUS_COLOR[membership.status]}>
                {listStatusLabel(membership.status)}
              </Tag>
              {(membership.status === 'active' || membership.status === 'pending') && (
                <LightButton
                  disabled={busyListId !== null || unsubscribingAll}
                  loading={busyListId === membership.listId}
                  onClick={() =>
                    void handleUnsubscribeSingle(membership.listId, membership.listName)
                  }
                >
                  {t('Unsubscribe')}
                </LightButton>
              )}
            </div>
          </div>
        ))
      )}

      <div style={sectionTitle}>{t('Recent emails')}</div>
      {data.messagesError === 'permission_denied' ? (
        <div style={muted}>
          {t('Your API key does not have permission to read message history.')}
        </div>
      ) : data.messagesError ? (
        <div style={muted}>{t('Recent emails are temporarily unavailable.')}</div>
      ) : messages.length === 0 ? (
        <div style={muted}>{t('No emails sent to this contact yet.')}</div>
      ) : (
        messages.map((message) => (
          <div key={message.id} style={{ ...row, alignItems: 'flex-start' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <span style={{ wordBreak: 'break-word' }}>
                {message.subject || t('(No subject)')}
              </span>
              <span style={muted}>
                {messageOriginLabel(message.origin)}
                {message.templateName && message.templateName !== message.subject
                  ? ` · ${message.templateName}`
                  : ''}{' '}
                · {formatLocalizedDate(message.sentAt, locale)}
              </span>
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: theme.spacing[2],
                flexShrink: 0,
              }}
            >
              <Tag color={MESSAGE_STATUS_COLOR[message.status]}>
                {messageStatusLabel(message.status)}
              </Tag>
              {data.previewFrontComponentId && recordId && (
                <LightButton
                  loading={previewingMessageId === message.id}
                  disabled={previewingMessageId !== null}
                  onClick={() => void handlePreviewMessage(message)}
                >
                  {t('Preview')}
                </LightButton>
              )}
            </div>
          </div>
        ))
      )}

      <div style={sectionTitle}>{t('Site visits')}</div>
      {data.visitsError === 'disabled' ? (
        <div style={muted}>
          {t('Web analytics is off in this Notifuse workspace.')}
        </div>
      ) : data.visitsError === 'permission_denied' ? (
        <div style={muted}>
          {t('Your API key does not have permission to read site visits.')}
        </div>
      ) : data.visitsError ? (
        <div style={muted}>{t('Site visits are temporarily unavailable.')}</div>
      ) : !data.visits || data.visits.sessions.length === 0 ? (
        <div style={muted}>{t('No tracked site visits for this contact.')}</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: theme.spacing[2] }}>
          {data.visits.summary && (
            <div style={muted}>
              {t('Sessions: {sessions} · From email: {emailSessions} · Goal reached: {goals}', {
                sessions: formatLocalizedNumber(data.visits.summary.sessions, locale),
                emailSessions: formatLocalizedNumber(
                  data.visits.summary.email_sessions,
                  locale,
                ),
                goals: formatLocalizedNumber(data.visits.summary.goal_sessions, locale),
              })}
            </div>
          )}
          {data.visits.sessions.slice(0, 5).map((session) => (
            <div key={session.id} style={row}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span>{session.landing_path || '/'}</span>
                <span style={muted}>
                  {session.channel || session.channel_group || t('Direct')} ·{' '}
                  {t('Page views: {pages}', {
                    pages: formatLocalizedNumber(session.pageview_count, locale),
                  })}{' '}
                  · {formatLocalizedDate(session.created_at, locale)}
                </span>
              </div>
              {session.first_goal_name && (
                <Tag color="green">{session.first_goal_name}</Tag>
              )}
            </div>
          ))}
        </div>
      )}

      {activeOrPendingLists.length > 0 && (
        <div style={{ marginTop: theme.spacing[4] }}>
          <LightButton
            onClick={handleUnsubscribeAll}
            disabled={unsubscribingAll || busyListId !== null}
            loading={unsubscribingAll}
          >
            {t('Unsubscribe from all lists')}
          </LightButton>
        </div>
      )}
    </div>
  );
};

export default defineFrontComponent({
  universalIdentifier: EMAILING_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-emailing',
  description: 'Live Notifuse lists, recent emails, and site visits for a Person',
  component: EmailingTab,
  widgetAvailability: {
    pageLayoutType: PageLayoutType.RECORD_PAGE,
    objectUniversalIdentifiers: [
      STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.person.universalIdentifier,
    ],
  },
});
