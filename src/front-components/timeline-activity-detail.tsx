import 'twenty-ui/style.css';

import { useCallback, useEffect, useState } from 'react';
import { RestApiClient } from 'twenty-client-sdk/rest';
import { defineFrontComponent } from 'twenty-sdk/define';
import {
  enqueueSnackbar,
  useTimelineActivityId,
  useTranslate,
} from 'twenty-sdk/front-component';
import { LightButton } from 'twenty-ui/components/input';
import { Tag } from 'twenty-ui/primitives/data-display';
import { useTheme } from 'twenty-ui/theme';

import { TIMELINE_ACTIVITY_DETAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { type TimelineActivityDetailResponse } from 'src/logic-functions/timeline-activity-detail.route';
import {
  type NotifuseMessageDisplayStatus,
  type NotifuseMessageOrigin,
} from 'src/notifuse/types';
import { formatLocalizedDateTime, parseRouteError } from 'src/ui/api';
import { openEmailPreviewInSidePanel } from 'src/ui/email-preview-handoff';

type TagColor = 'green' | 'red' | 'gray' | 'blue' | 'orange' | 'purple';

const STATUS_COLOR: Record<NotifuseMessageDisplayStatus, TagColor> = {
  sent: 'gray',
  delivered: 'green',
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

const isSafeExternalUrl = (url: string | null): url is string => {
  if (!url) return false;
  return url.startsWith('https://') || url.startsWith('http://');
};

const TimelineActivityDetail = () => {
  const theme = useTheme();
  const { t, locale } = useTranslate();
  const timelineActivityId = useTimelineActivityId();

  const [data, setData] = useState<TimelineActivityDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openingPreview, setOpeningPreview] = useState(false);

  const load = useCallback(async () => {
    if (!timelineActivityId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await new RestApiClient().get<TimelineActivityDetailResponse>(
        '/s/notifuse/timeline-activity',
        { query: { id: timelineActivityId } },
      );
      setData(res);
    } catch (err) {
      const parsed = parseRouteError(
        err,
        t('Failed to load Notifuse email details.'),
      );
      setError(parsed.message);
    } finally {
      setLoading(false);
    }
  }, [timelineActivityId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const originLabel = (origin: NotifuseMessageOrigin): string => {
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

  const statusLabel = (status: NotifuseMessageDisplayStatus): string => {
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

  const muted = {
    color: theme.font.color.tertiary,
    fontSize: theme.font.size.sm,
    margin: 0,
    lineHeight: 1.45,
  };

  if (!timelineActivityId) {
    return (
      <div style={{ fontFamily: theme.font.family, ...muted }}>
        {t('No timeline activity selected.')}
      </div>
    );
  }

  if (loading) {
    return (
      <div style={{ fontFamily: theme.font.family, ...muted }}>
        {t('Loading email details…')}
      </div>
    );
  }

  if (error || !data) {
    return (
      <div
        style={{
          fontFamily: theme.font.family,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: theme.spacing[2],
          flexWrap: 'wrap',
        }}
      >
        <span style={{ color: theme.font.color.danger, fontSize: theme.font.size.sm }}>
          {error ?? t('Failed to load Notifuse email details.')}
        </span>
        <LightButton onClick={load}>{t('Retry')}</LightButton>
      </div>
    );
  }

  const displayStatus: NotifuseMessageDisplayStatus =
    data.currentStatus ?? data.eventKind;
  const displaySubject =
    data.subject ||
    data.templateName ||
    (data.templateId
      ? t('Template: {template}', { template: data.templateId })
      : null);
  const templateLabel = data.templateName || data.templateId;

  const unavailableNotice = (): string | null => {
    switch (data.detailsState) {
      case 'erased':
        return t('This contact was erased in Notifuse; email details are no longer stored.');
      case 'purged':
        return t('Detailed email metadata is no longer retained in Notifuse.');
      case 'different_workspace':
        return t('Recorded from another Notifuse workspace.');
      case 'not_configured':
        return t('Notifuse connection is not configured.');
      case 'unavailable':
        return t('Could not fetch live details from Notifuse right now.');
      default:
        return null;
    }
  };

  const notice = unavailableNotice();
  const canOpenPreview =
    data.detailsState === 'live' && Boolean(data.previewFrontComponentId);

  const handleOpenPreview = async () => {
    if (!data.previewFrontComponentId) return;
    setOpeningPreview(true);
    try {
      await openEmailPreviewInSidePanel({
        frontComponentId: data.previewFrontComponentId,
        target: {
          mode: 'timeline',
          personId: data.personId,
          timelineActivityId: data.id,
          messageId: data.messageId,
          fallbackSubject: displaySubject,
        },
        defaultTitle: t('Email preview'),
      });
    } catch {
      await enqueueSnackbar({
        message: t('Could not open the email preview panel.'),
        variant: 'error',
      });
    } finally {
      setOpeningPreview(false);
    }
  };

  return (
    <div
      style={{
        fontFamily: theme.font.family,
        color: theme.font.color.primary,
        fontSize: theme.font.size.sm,
        display: 'flex',
        flexDirection: 'column',
        gap: theme.spacing[2],
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: theme.spacing[2],
          flexWrap: 'wrap',
        }}
      >
        <span style={{ flexShrink: 0 }}>
          <Tag color={STATUS_COLOR[displayStatus]}>
            {statusLabel(displayStatus)}
          </Tag>
        </span>
        <span style={{ flexShrink: 0 }}>
          <Tag color="gray">{originLabel(data.origin)}</Tag>
        </span>
        {displaySubject && (
          <span
            style={{
              fontWeight: theme.font.weight.medium,
              wordBreak: 'break-word',
            }}
          >
            {displaySubject}
          </span>
        )}
      </div>

      {data.statusInfo && (
        <div
          style={{
            padding: `${theme.spacing[1.5]} ${theme.spacing[2]}`,
            borderRadius: theme.border.radius.sm,
            border: `1px solid ${theme.border.color.medium}`,
            background: theme.background.secondary,
            display: 'flex',
            flexDirection: 'column',
            gap: theme.spacing[0.5],
          }}
        >
          <span style={{ ...muted, fontWeight: theme.font.weight.medium }}>
            {t('Latest provider note')}
          </span>
          <span style={{ wordBreak: 'break-word' }}>{data.statusInfo}</span>
        </div>
      )}

      {data.detailsState === 'live' && (
        <div
          style={{
            display: 'flex',
            gap: theme.spacing[3],
            flexWrap: 'wrap',
            ...muted,
          }}
        >
          {templateLabel && displaySubject && templateLabel !== displaySubject && (
            <span>{t('Template: {template}', { template: templateLabel })}</span>
          )}
          {data.listId && (
            <span>{t('List: {list}', { list: data.listId })}</span>
          )}
          {data.deliveredAt && (
            <span>
              {t('Delivered: {date}', {
                date: formatLocalizedDateTime(data.deliveredAt, locale),
              })}
            </span>
          )}
          {data.openedAt && (
            <span>
              {t('Opened: {date}', {
                date: formatLocalizedDateTime(data.openedAt, locale),
              })}
            </span>
          )}
          {data.clickedAt && (
            <span>
              {t('Clicked: {date}', {
                date: formatLocalizedDateTime(data.clickedAt, locale),
              })}
            </span>
          )}
        </div>
      )}

      {notice && <p style={muted}>{notice}</p>}

      {(canOpenPreview || isSafeExternalUrl(data.consoleUrl)) && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: theme.spacing[2],
            flexWrap: 'wrap',
          }}
        >
          {canOpenPreview && (
            <LightButton
              loading={openingPreview}
              disabled={openingPreview}
              onClick={() => void handleOpenPreview()}
            >
              {t('Preview email')}
            </LightButton>
          )}
          {isSafeExternalUrl(data.consoleUrl) && (
            <a
              href={data.consoleUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                color: theme.font.color.secondary,
                textDecoration: 'underline',
                fontSize: theme.font.size.sm,
              }}
            >
              {t('Open in Notifuse')}
            </a>
          )}
        </div>
      )}
    </div>
  );
};

export default defineFrontComponent({
  universalIdentifier: TIMELINE_ACTIVITY_DETAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-timeline-activity-detail',
  description:
    'Lazy detail card displaying live Notifuse email metadata inside a Person timeline',
  component: TimelineActivityDetail,
});
