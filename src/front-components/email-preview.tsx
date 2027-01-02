import 'twenty-ui/style.css';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  pending: 'gray',
  expired: 'orange',
  skipped: 'orange',
  cancelled: 'gray',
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
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [contentTab, setContentTab] = useState<PreviewContentTab>('html');
  const [viewport, setViewport] = useState<PreviewViewport>('fit');
  const [selectedVariationTemplateId, setSelectedVariationTemplateId] =
    useState<string | null>(null);
  const [selectedLanguage, setSelectedLanguage] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const load = useCallback(
    async (options?: {
      variationTemplateId?: string | null;
      language?: string | null;
      soft?: boolean;
    }) => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;

      if (!target) {
        setLoading(false);
        setReloading(false);
        setData(null);
        setError(null);
        return;
      }

      if (options?.soft) {
        setReloading(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const variationId =
          options && 'variationTemplateId' in options
            ? options.variationTemplateId
            : selectedVariationTemplateId;
        const lang =
          options && 'language' in options ? options.language : selectedLanguage;

        let payload: Record<string, unknown>;
        if (target.mode === 'timeline') {
          payload = { timelineActivityId: target.timelineActivityId };
        } else if (target.mode === 'message') {
          payload = { personId: target.personId, messageId: target.messageId };
        } else if (target.mode === 'broadcast') {
          payload = {
            broadcastId: target.broadcastId,
            ...(variationId ? { variationTemplateId: variationId } : {}),
            ...(lang !== null && lang !== undefined ? { language: lang } : {}),
          };
        } else {
          payload = {
            notificationId: target.notificationId,
            ...(lang !== null && lang !== undefined ? { language: lang } : {}),
          };
        }

        const res = await new RestApiClient().post<EmailPreviewResponse>(
          '/s/notifuse/email-preview',
          payload,
        );
        if (requestSeqRef.current !== seq) return;
        setData(res);
      } catch (err) {
        if (requestSeqRef.current !== seq) return;
        const parsed = parseRouteError(
          err,
          t('Failed to load email preview from Notifuse.'),
        );
        setError(parsed.message);
      } finally {
        if (requestSeqRef.current === seq) {
          setLoading(false);
          setReloading(false);
        }
      }
    },
    [target, selectedVariationTemplateId, selectedLanguage, t],
  );

  useEffect(() => {
    setSelectedVariationTemplateId(null);
    setSelectedLanguage(null);
    setContentTab('html');
    setViewport('fit');
    setData(null);
    void load({ variationTemplateId: null, language: null, soft: false });
    // Only reset and reload when the preview target changes; variation/language switches call load directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const handleSelectVariation = (templateId: string) => {
    setSelectedVariationTemplateId(templateId);
    setSelectedLanguage(null);
    void load({ variationTemplateId: templateId, language: null, soft: true });
  };

  const handleSelectLanguage = (code: string) => {
    setSelectedLanguage(code);
    void load({ language: code, soft: true });
  };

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

  const unavailableMessage = (
    state: EmailPreviewState,
    isTemplatePreview: boolean,
  ): string => {
    switch (state) {
      case 'erased':
        return t(
          'This contact was erased in Notifuse; the email content is no longer stored.',
        );
      case 'not_sent':
        return t('There is nothing to preview because this email has not been sent.');
      case 'purged':
        return t('This email is no longer retained in Notifuse.');
      case 'permission_denied':
        return t(
          'Your Notifuse API key does not have permission to read templates (templates:read).',
        );
      case 'template_missing':
        return isTemplatePreview
          ? t('No email template is available for this item.')
          : t('The template used to send this email is no longer available.');
      case 'different_workspace':
        return t('Recorded from another Notifuse workspace.');
      case 'not_configured':
        return t('Notifuse connection is not configured.');
      case 'unsupported_channel':
        return isTemplatePreview
          ? t('Email preview is only available for email templates.')
          : t('Email preview is only available for email messages.');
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
            'Click Preview on a broadcast, transactional notification, Person timeline activity, or the Emailing tab to display an email here.',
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
          <LightButton onClick={() => void load()}>{t('Retry')}</LightButton>
        </div>
      </div>
    );
  }

  const isTemplatePreview = data.previewKind === 'template';
  const variations = data.variations ?? [];
  const availableLanguages = data.availableLanguages ?? [];
  const activeVariationTemplateId =
    selectedVariationTemplateId ?? data.templateId;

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
        {isTemplatePreview &&
          data.sourceName &&
          data.sourceName !== displaySubject && (
            <p style={{ ...mutedStyle, wordBreak: 'break-word' }}>
              {data.sourceName}
            </p>
          )}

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
          {isTemplatePreview && (
            <Tag color="blue">{t('Template preview')}</Tag>
          )}
          {data.currentStatus && (
            <Tag color={STATUS_COLOR[data.currentStatus]}>
              {statusLabel(data.currentStatus)}
            </Tag>
          )}
          {data.origin && <Tag color="gray">{originLabel(data.origin)}</Tag>}
          {data.language && availableLanguages.length <= 1 && (
            <Tag color="gray">{data.language.toUpperCase()}</Tag>
          )}
          {data.templateDeleted && (
            <Tag color="orange">{t('Deleted template')}</Tag>
          )}
        </div>

        {(variations.length > 1 || availableLanguages.length > 1) && (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: theme.spacing[2],
            }}
          >
            {variations.length > 1 && (
              <div style={{ display: 'flex', gap: theme.spacing[1], flexWrap: 'wrap' }}>
                {variations.map((variation) => {
                  const active =
                    activeVariationTemplateId === variation.templateId;
                  return (
                    <button
                      key={variation.templateId}
                      type="button"
                      disabled={reloading}
                      onClick={() => handleSelectVariation(variation.templateId)}
                      style={segmentButtonStyle(active)}
                    >
                      {variation.isWinner
                        ? t('{name} (Winner)', { name: variation.variationName })
                        : variation.variationName}
                    </button>
                  );
                })}
              </div>
            )}
            {availableLanguages.length > 1 && (
              <div style={{ display: 'flex', gap: theme.spacing[1], flexWrap: 'wrap' }}>
                {availableLanguages.map((lang) => {
                  const active =
                    selectedLanguage === null || selectedLanguage === ''
                      ? lang.isDefault
                      : lang.code === selectedLanguage;
                  return (
                    <button
                      key={lang.isDefault ? '__default__' : lang.code}
                      type="button"
                      disabled={reloading}
                      onClick={() =>
                        handleSelectLanguage(lang.isDefault ? '' : lang.code)
                      }
                      style={segmentButtonStyle(active)}
                    >
                      {lang.code ? lang.code.toUpperCase() : t('Default')}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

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
            {reloading
              ? t('Loading email preview…')
              : isTemplatePreview
                ? t('Template preview rendered with sample test data.')
                : t(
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
              {/* Twenty's Remote DOM sanitizeIframeSandbox("") falls back to
                  "allow-scripts allow-forms allow-popups", whereas passing
                  "allow-scripts" emits strictly "allow-scripts" (no forms/popups/same-origin). */}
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
            <p style={mutedStyle}>
              {isTemplatePreview
                ? t('This template has no plain-text version.')
                : t('This email was sent as HTML only.')}
            </p>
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
            {unavailableMessage(data.previewState, isTemplatePreview)}
          </p>
          {data.compileError && (
            <p style={{ ...mutedStyle, wordBreak: 'break-word' }}>
              {data.compileError}
            </p>
          )}
          {data.previewState === 'unavailable' && (
            <div>
              <LightButton onClick={() => void load()}>{t('Retry')}</LightButton>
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
