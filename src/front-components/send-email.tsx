import 'twenty-ui/style.css';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { CoreApiClient } from 'twenty-client-sdk/core';
import { RestApiClient } from 'twenty-client-sdk/rest';
import { defineFrontComponent } from 'twenty-sdk/define';
import {
  enqueueSnackbar,
  useSelectedRecordIds,
  useTranslate,
} from 'twenty-sdk/front-component';
import { LightButton, MainButton } from 'twenty-ui/components/input';
import { Field, Select, Textarea } from 'twenty-ui/primitives/input';
import { useTheme } from 'twenty-ui/theme';

import { SEND_EMAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { generateRequestId, parseRouteError } from 'src/ui/api';

interface Recipient {
  id: string;
  firstName: string;
  lastName: string;
  jobTitle: string;
  email: string | null;
}

interface NotificationItem {
  id: string;
  name: string;
  description: string;
}

interface TransactionalListResponse {
  configured: boolean;
  notifications: NotificationItem[];
}

interface SendEmailResponse {
  messageId: string;
  success: boolean;
  queued: boolean;
  skipped: boolean;
  recipientEmail: string;
}

const SendEmail = () => {
  const theme = useTheme();
  const { t } = useTranslate();
  const selectedIds = useSelectedRecordIds();
  const recordId = selectedIds.length === 1 ? selectedIds[0] : null;

  const [recipient, setRecipient] = useState<Recipient | null>(null);
  const [configured, setConfigured] = useState(true);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [notificationId, setNotificationId] = useState<string | null>(null);
  const [rawData, setRawData] = useState('{\n}\n');
  const [requestId, setRequestId] = useState<string>(() => generateRequestId());
  const [sending, setSending] = useState(false);
  const [sentMessageId, setSentMessageId] = useState<string | null>(null);
  const [queued, setQueued] = useState(false);
  const [ambiguousWarning, setAmbiguousWarning] = useState(false);

  const load = useCallback(async () => {
    if (!recordId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const [{ person }, txRes] = await Promise.all([
        new CoreApiClient().query({
          person: {
            __args: { filter: { id: { eq: recordId } } },
            id: true,
            name: { firstName: true, lastName: true },
            jobTitle: true,
            emails: { primaryEmail: true },
          },
        }),
        new RestApiClient().get<TransactionalListResponse>('/s/notifuse/transactional'),
      ]);

      if (person) {
        const nextRecipient: Recipient = {
          id: person.id,
          firstName: person.name?.firstName ?? '',
          lastName: person.name?.lastName ?? '',
          jobTitle: person.jobTitle ?? '',
          email: person.emails?.primaryEmail ?? null,
        };
        setRecipient(nextRecipient);
        const prefill: Record<string, string> = {};
        if (nextRecipient.firstName) prefill.first_name = nextRecipient.firstName;
        if (nextRecipient.lastName) prefill.last_name = nextRecipient.lastName;
        if (nextRecipient.jobTitle) prefill.job_title = nextRecipient.jobTitle;
        setRawData(JSON.stringify(prefill, null, 2));
      } else {
        setRecipient(null);
      }

      setConfigured(txRes.configured);
      setNotifications(txRes.notifications ?? []);
      setNotificationId((current) => {
        if (current && (txRes.notifications ?? []).some((n) => n.id === current)) {
          return current;
        }
        return txRes.notifications?.[0]?.id ?? null;
      });
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to load transactional emails.'));
      setLoadError(parsed.message);
    } finally {
      setLoading(false);
    }
  }, [recordId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const parsedPayload = useMemo(() => {
    const trimmed = rawData.trim();
    if (!trimmed) {
      return { ok: true as const, value: {} as Record<string, unknown> };
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false as const, error: t('Template variables must be a JSON object.') };
      }
      return { ok: true as const, value: parsed as Record<string, unknown> };
    } catch {
      return { ok: false as const, error: t('Invalid JSON syntax.') };
    }
  }, [rawData, t]);

  const notificationItems = useMemo(
    () => notifications.map((item) => ({ value: item.id, label: item.name })),
    [notifications],
  );

  const selectedNotification = useMemo(
    () => notifications.find((item) => item.id === notificationId) ?? null,
    [notifications, notificationId],
  );

  const handleSelectNotification = (nextId: string | null) => {
    setNotificationId(nextId);
    setSentMessageId(null);
    setAmbiguousWarning(false);
    setRequestId(generateRequestId());
  };

  const handleSend = async () => {
    if (!recipient?.email || !notificationId || !parsedPayload.ok || sending) {
      return;
    }
    setSending(true);
    setAmbiguousWarning(false);
    try {
      const res = await new RestApiClient().post<SendEmailResponse>(
        '/s/notifuse/send-email',
        {
          personId: recipient.id,
          notificationId,
          requestId,
          data: parsedPayload.value,
        },
      );
      if (res?.skipped) {
        // This request had already been taken: sending again needs a new one.
        setRequestId(generateRequestId());
        await enqueueSnackbar({
          message: t(
            "Notifuse did not send this email to {email}. Check this person's Emailing tab.",
            { email: res.recipientEmail },
          ),
          variant: 'error',
        });
        return;
      }
      const isQueued = res?.queued === true;
      setSentMessageId(res?.messageId ?? 'sent');
      setQueued(isQueued);
      const names = {
        name: selectedNotification?.name ?? notificationId,
        email: res?.recipientEmail ?? recipient.email,
      };
      await enqueueSnackbar({
        message: isQueued
          ? t('Email "{name}" queued for {email}.', names)
          : t('Email "{name}" sent to {email}.', names),
        variant: 'success',
      });
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to send transactional email.'));
      if (parsed.isAmbiguousNetwork) {
        // Network/timeout failure: delivery outcome is unknown; warn user before retry.
        setAmbiguousWarning(true);
      }
      // Regenerate requestId on any terminal error (4xx/500) so retry gets a fresh external_id.
      if (!parsed.isAmbiguousNetwork) {
        setRequestId(generateRequestId());
      }
      await enqueueSnackbar({ message: parsed.message, variant: 'error' });
    } finally {
      setSending(false);
    }
  };

  const handleSendAnother = () => {
    setSentMessageId(null);
    setAmbiguousWarning(false);
    setRequestId(generateRequestId());
  };

  const muted = {
    color: theme.font.color.tertiary,
    fontSize: theme.font.size.sm,
    lineHeight: 1.5,
  };

  const containerStyle = {
    display: 'flex',
    flexDirection: 'column' as const,
    gap: theme.spacing[4],
    padding: theme.spacing[4],
    color: theme.font.color.primary,
    fontFamily: theme.font.family,
    fontSize: theme.font.size.md,
  };

  if (selectedIds.length > 1) {
    return (
      <div style={containerStyle}>
        <div style={muted}>
          {t('Select one person to send a transactional email.')}
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div style={containerStyle}>
        <div style={muted}>{t('Loading transactional emails…')}</div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div style={containerStyle}>
        <div style={{ color: theme.font.color.danger }}>{loadError}</div>
        <div>
          <LightButton onClick={load}>{t('Retry')}</LightButton>
        </div>
      </div>
    );
  }

  if (!configured) {
    return (
      <div style={containerStyle}>
        <div style={muted}>
          {t('Notifuse is not set up yet. Connect it in Settings › Notifuse.')}
        </div>
      </div>
    );
  }

  if (notifications.length === 0) {
    return (
      <div style={containerStyle}>
        <div style={muted}>
          {t('No transactional email templates found in this workspace.')}
        </div>
      </div>
    );
  }

  return (
    <div style={containerStyle}>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: theme.spacing[1],
          position: 'relative',
        }}
      >
        <span style={{ ...muted, fontWeight: theme.font.weight.medium }}>
          {t('Transactional email')}
        </span>
        <Select.Root
          name="notification"
          value={notificationId}
          onValueChange={(val) => handleSelectNotification(val ?? null)}
          items={notificationItems}
          disabled={sending}
        >
          <Select.Trigger
            aria-label={t('Transactional email')}
            style={{ width: '100%' }}
          >
            <Select.Value placeholder={t('Choose a transactional email')} />
            <Select.Icon />
          </Select.Trigger>
          <Select.Positioner
            side="bottom"
            align="start"
            sideOffset={4}
            alignItemWithTrigger={false}
            collisionAvoidance={{ side: 'flip', align: 'shift', fallbackAxisSide: 'none' }}
          >
            <Select.Popup style={{ maxWidth: '100%', maxHeight: 280 }}>
              {notificationItems.map(({ value, label }) => (
                <Select.Item key={value} value={value}>
                  <Select.ItemText>{label}</Select.ItemText>
                  <Select.ItemIndicator />
                </Select.Item>
              ))}
            </Select.Popup>
          </Select.Positioner>
        </Select.Root>
        {selectedNotification?.description && (
          <span style={muted}>{selectedNotification.description}</span>
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: theme.spacing[1] }}>
        <span style={{ ...muted, fontWeight: theme.font.weight.medium }}>
          {t('Recipient')}
        </span>
        <span>
          {recipient?.email ?? t('This person has no primary email address.')}
        </span>
      </div>

      <Field.Root>
        <Field.Label>{t('Template variables (JSON)')}</Field.Label>
        <Textarea
          rows={6}
          value={rawData}
          disabled={sending || sentMessageId !== null}
          onChange={(event) => setRawData(event.currentTarget.value)}
        />
      </Field.Root>

      {!parsedPayload.ok && (
        <div style={{ color: theme.font.color.danger, fontSize: theme.font.size.sm }}>
          {parsedPayload.error}
        </div>
      )}

      {ambiguousWarning && (
        <div
          style={{
            border: `1px solid ${theme.border.color.medium}`,
            borderRadius: theme.border.radius.md,
            padding: theme.spacing[3],
            color: theme.font.color.danger,
            fontSize: theme.font.size.sm,
            lineHeight: 1.5,
          }}
        >
          {t(
            "The request timed out or the connection dropped. Check this person's Emailing tab before trying again so you do not send a duplicate.",
          )}
        </div>
      )}

      <div style={muted}>
        {t(
          'Sent via the email provider configured in Notifuse and recorded in message history.',
        )}
      </div>

      <div style={{ display: 'flex', gap: theme.spacing[2], alignItems: 'center' }}>
        <MainButton
          onClick={handleSend}
          disabled={
            sending ||
            sentMessageId !== null ||
            !recipient?.email ||
            !notificationId ||
            !parsedPayload.ok
          }
          loading={sending}
        >
          {!sentMessageId
            ? t('Send email')
            : queued
              ? t('Email queued')
              : t('Email sent')}
        </MainButton>
        {sentMessageId && (
          <LightButton onClick={handleSendAnother}>
            {t('Send another')}
          </LightButton>
        )}
      </div>
    </div>
  );
};

export default defineFrontComponent({
  universalIdentifier: SEND_EMAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-send-email',
  description: 'Sends a Notifuse transactional email to a Person',
  component: SendEmail,
});
