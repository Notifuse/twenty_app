import 'twenty-ui/style.css';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { RestApiClient } from 'twenty-client-sdk/rest';
import { defineFrontComponent } from 'twenty-sdk/define';
import {
  useSelectedRecordIds,
  useTranslate,
} from 'twenty-sdk/front-component';
import { LightButton } from 'twenty-ui/components/input';
import { Tag } from 'twenty-ui/primitives/data-display';
import { useTheme } from 'twenty-ui/theme';

import { EMAIL_PREVIEW_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  type EmailPreviewResponse,
  type EmailPreviewState,
} from 'src/logic-functions/email-preview.route';
import {
  type NotifuseMessageDisplayStatus,
  type NotifuseMessageOrigin,
} from 'src/notifuse/types';
import { formatLocalizedDateTime, parseRouteError } from 'src/ui/api';
import { readEmailPreviewTarget } from 'src/ui/email-preview-handoff';

type TagColor = 'green' | 'red' | 'gray' | 'blue' | 'orange' | 'purple';
type PreviewContentTab = 'html' | 'text';
type PreviewViewport = 'fit' | 'desktop' | 'mobile';

const STATUS_COLOR: Record<NotifuseMessageDisplayStatus, TagColor> = {
  sent: 'gray',
  delivered: 'green',
  opened: 'blue',
  clicked: 'purple',
  bounced: 'orange',
  complained: 'red',
  unsubscribed: 'red',
  failed: 'red',
};

const isSafeExternalUrl = (url: string | null): url is string => {
  if (!url) return false;
  return url.startsWith('https://') || url.startsWith('http://');
};

const EmailPreviewPanel = () => {
  const theme = useTheme();
  const { t, locale } = useTranslate();
  const [selectedRecordId] = useSelectedRecordIds();

  const target = useMemo(
    () => readEmailPreviewTarget(selectedRecordId),
    [selectedRecordId],
  );

  const [data, setData] = useState<EmailPreviewResponse | null>(null);
  const [loading, setLoading] = useState(Boolean(target));
  const [error, setError] = useState<string | null>(null);
  const [contentTab, setContentTab] = useState<PreviewContentTab>('html');
  const [viewport, setViewport] = useState<PreviewViewport>('fit');

  const load = useCallback(async () => {
    if (!target) {
      setLoading(false);
      setData(null);
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const payload =
        target.mode === 'timeline'
          ? { timelineActivityId: target.timelineActivityId }
          : { personId: target.personId, messageId: target.messageId };

      const res = await new RestApiClient().post<EmailPreviewResponse>(
        '/s/notifuse/email-preview',
        payload,
      );
      setData(res);
    } catch (err) {
      const parsed = parseRouteError(
        err,
        t('Failed to load email preview from Notifuse.'),
      );
      setError(parsed.message);
    } finally {
      setLoading(false);
    }
  }, [target, t]);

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
    }
  };

  const unavailableMessage = (state: EmailPreviewState): string => {
    switch (state) {
      case 'erased':
        return t(
          'This contact was erased in Notifuse; the email content is no longer stored.',
        );
      case 'purged':
        return t('This email is no longer retained in Notifuse.');
      case 'permission_denied':
        return t(
          'Your Notifuse API key does not have permission to read templates (templates:read).',
        );
      case 'template_missing':
        return t('The template used to send this email is no longer available.');
      case 'different_workspace':
        return t('Recorded from another Notifuse workspace.');
      case 'not_configured':
        return t('Notifuse connection is not configured.');
      case 'unsupported_channel':
        return t('Email preview is only available for email messages.');
      case 'too_large':
        return t('This email is too large to render in the preview panel.');
      case 'compile_error':
        return t('Notifuse could not render this email template.');
      case 'unavailable':
      default:
        return t('Could not load this email preview from Notifuse right now.');
    }
  };

  const mutedStyle = {
    color: theme.font.color.tertiary,
    fontSize: theme.font.size.sm,
    margin: 0,
    lineHeight: 1.45,
  };

  const segmentButtonStyle = (active: boolean) => ({
    padding: `${theme.spacing[1]} ${theme.spacing[2]}`,
    borderRadius: theme.border.radius.sm,
    border: `1px solid ${active ? theme.border.color.strong : theme.border.color.medium}`,
    background: active ? theme.background.tertiary : theme.background.primary,
    color: active ? theme.font.color.primary : theme.font.color.secondary,
    fontSize: theme.font.size.xs,
    fontWeight: active ? theme.font.weight.medium : theme.font.weight.regular,
    fontFamily: theme.font.family,
    cursor: 'pointer' as const,
    lineHeight: 1.2,
  });

  if (!target) {
    return (
      <div
        style={{
          padding: theme.spacing[4],
          fontFamily: theme.font.family,
          color: theme.font.color.primary,
          display: 'flex',
          flexDirection: 'column',
          gap: theme.spacing[1.5],
        }}
      >
        <div style={{ fontWeight: theme.font.weight.medium }}>
          {t('No email selected')}
        </div>
        <p style={mutedStyle}>
          {t(
            'Open a Person timeline activity or the Emailing tab and click Preview to display a sent email here.',
          )}
        </p>
      </div>
    );
  }

  if (loading) {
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
        {target.fallbackSubject && (
          <div
            style={{
              color: theme.font.color.primary,
              fontWeight: theme.font.weight.medium,
              fontSize: theme.font.size.md,
              wordBreak: 'break-word',
            }}
          >
            {target.fallbackSubject}
          </div>
        )}
        <p style={mutedStyle}>{t('Loading email preview…')}</p>
      </div>
    );
  }

  if (error || !data) {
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
        <div
          style={{
            color: theme.font.color.danger,
            fontSize: theme.font.size.sm,
          }}
        >
          {error ?? t('Failed to load email preview from Notifuse.')}
        </div>
        <div>
          <LightButton onClick={load}>{t('Retry')}</LightButton>
        </div>
      </div>
    );
  }

  const displaySubject =
    data.subject ||
    target.fallbackSubject ||
    data.templateName ||
    data.templateId ||
    t('(No subject)');

  const iframeWidth =
    viewport === 'mobile' ? '375px' : viewport === 'desktop' ? '600px' : '100%';

  return (
    <div
      style={{
        padding: theme.spacing[4],
        fontFamily: theme.font.family,
        color: theme.font.color.primary,
        fontSize: theme.font.size.sm,
        display: 'flex',
        flexDirection: 'column',
        gap: theme.spacing[3],
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: theme.spacing[2],
          paddingBottom: theme.spacing[3],
          borderBottom: `1px solid ${theme.border.color.light}`,
        }}
      >
        <div
          style={{
            fontSize: theme.font.size.md,
            fontWeight: theme.font.weight.semiBold,
            wordBreak: 'break-word',
            lineHeight: 1.35,
          }}
        >
          {displaySubject}
        </div>

        {data.subjectPreview && (
          <p
            style={{
              ...mutedStyle,
              color: theme.font.color.secondary,
              wordBreak: 'break-word',
            }}
          >
            {data.subjectPreview}
          </p>
        )}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: theme.spacing[1.5],
            flexWrap: 'wrap',
          }}
        >
          {data.currentStatus && (
            <Tag color={STATUS_COLOR[data.currentStatus]}>
              {statusLabel(data.currentStatus)}
            </Tag>
          )}
          {data.origin && <Tag color="gray">{originLabel(data.origin)}</Tag>}
          {data.language && (
            <Tag color="gray">{data.language.toUpperCase()}</Tag>
          )}
          {data.templateDeleted && (
            <Tag color="orange">{t('Deleted template')}</Tag>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: theme.spacing[2],
            ...mutedStyle,
          }}
        >
          {data.recipientEmail && (
            <span>
              {t('To: {email}', { email: data.recipientEmail })}
            </span>
          )}
          {data.sentAt && (
            <span>
              {t('Sent: {date}', {
                date: formatLocalizedDateTime(data.sentAt, locale),
              })}
            </span>
          )}
          {(data.templateName || data.templateId) && (
            <span>
              {data.templateVersion
                ? t('Template: {template} (v{version})', {
                    template: data.templateName || data.templateId || '',
                    version: data.templateVersion,
                  })
                : t('Template: {template}', {
                    template: data.templateName || data.templateId || '',
                  })}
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
            <span style={{ ...mutedStyle, fontWeight: theme.font.weight.medium }}>
              {t('Latest provider note')}
            </span>
            <span style={{ wordBreak: 'break-word' }}>{data.statusInfo}</span>
          </div>
        )}

        {isSafeExternalUrl(data.consoleUrl) && (
          <div>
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
          </div>
        )}
      </div>

      {data.previewState === 'ready' ? (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: theme.spacing[2],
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
            <div style={{ display: 'flex', gap: theme.spacing[1] }}>
              <button
                type="button"
                onClick={() => setContentTab('html')}
                style={segmentButtonStyle(contentTab === 'html')}
              >
                {t('HTML')}
              </button>
              <button
                type="button"
                onClick={() => setContentTab('text')}
                style={segmentButtonStyle(contentTab === 'text')}
              >
                {t('Plain text')}
              </button>
            </div>

            {contentTab === 'html' && (
              <div style={{ display: 'flex', gap: theme.spacing[1] }}>
                <button
                  type="button"
                  onClick={() => setViewport('fit')}
                  style={segmentButtonStyle(viewport === 'fit')}
                >
                  {t('Fit')}
                </button>
                <button
                  type="button"
                  onClick={() => setViewport('desktop')}
                  style={segmentButtonStyle(viewport === 'desktop')}
                >
                  {t('Desktop')}
                </button>
                <button
                  type="button"
                  onClick={() => setViewport('mobile')}
                  style={segmentButtonStyle(viewport === 'mobile')}
                >
                  {t('Mobile')}
                </button>
              </div>
            )}
          </div>

          <p style={mutedStyle}>
            {t(
              'Rendered again from the template and message data; Notifuse does not store sent HTML.',
            )}
          </p>

          {contentTab === 'html' ? (
            <div
              style={{
                width: '100%',
                overflowX: 'auto',
                borderRadius: theme.border.radius.md,
                border: `1px solid ${theme.border.color.medium}`,
                background: theme.background.secondary,
                padding: viewport === 'fit' ? 0 : theme.spacing[2],
                boxSizing: 'border-box',
              }}
            >
              <iframe
                title={t('Email preview')}
                srcDoc={data.html ?? ''}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                height={600}
                style={{
                  width: iframeWidth,
                  minWidth: iframeWidth,
                  height: '600px',
                  border: 0,
                  display: 'block',
                  background: '#ffffff',
                  margin: '0 auto',
                  borderRadius: viewport === 'fit' ? 0 : theme.border.radius.sm,
                }}
              />
            </div>
          ) : data.text ? (
            <pre
              style={{
                margin: 0,
                padding: theme.spacing[3],
                borderRadius: theme.border.radius.md,
                border: `1px solid ${theme.border.color.medium}`,
                background: theme.background.secondary,
                color: theme.font.color.primary,
                fontFamily: theme.font.family,
                fontSize: theme.font.size.sm,
                lineHeight: 1.55,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                maxHeight: '600px',
                overflowY: 'auto',
              }}
            >
              {data.text}
            </pre>
          ) : (
            <p style={mutedStyle}>{t('This email was sent as HTML only.')}</p>
          )}
        </div>
      ) : (
        <div
          style={{
            padding: theme.spacing[3],
            borderRadius: theme.border.radius.md,
            border: `1px solid ${theme.border.color.medium}`,
            background: theme.background.secondary,
            display: 'flex',
            flexDirection: 'column',
            gap: theme.spacing[2],
          }}
        >
          <p
            style={{
              margin: 0,
              color: theme.font.color.primary,
              fontSize: theme.font.size.sm,
              lineHeight: 1.45,
            }}
          >
            {unavailableMessage(data.previewState)}
          </p>
          {data.compileError && (
            <p style={{ ...mutedStyle, wordBreak: 'break-word' }}>
              {data.compileError}
            </p>
          )}
          {data.previewState === 'unavailable' && (
            <div>
              <LightButton onClick={load}>{t('Retry')}</LightButton>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default defineFrontComponent({
  universalIdentifier: EMAIL_PREVIEW_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-email-preview',
  description:
    'Renders a sanitized Notifuse email preview (HTML and plain text) inside Twenty Side Panel',
  component: EmailPreviewPanel,
});
