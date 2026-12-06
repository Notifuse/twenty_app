import 'twenty-ui/style.css';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { RestApiClient } from 'twenty-client-sdk/rest';
import { defineFrontComponent } from 'twenty-sdk/define';
import {
  enqueueSnackbar,
  useSelectedRecordsFilter,
  useTranslate,
} from 'twenty-sdk/front-component';
import { LightButton, MainButton } from 'twenty-ui/components/input';
import { Tag } from 'twenty-ui/primitives/data-display';
import { Checkbox, Select } from 'twenty-ui/primitives/input';
import { useTheme } from 'twenty-ui/theme';

import { SUBSCRIBE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { formatLocalizedNumber, parseRouteError } from 'src/ui/api';

interface ListOption {
  id: string;
  name: string;
  isDoubleOptin: boolean;
  isPublic: boolean;
  description: string;
}

interface ListsRouteResponse {
  configured: boolean;
  lists: ListOption[];
}

interface PreviewResponse {
  totalCount: number;
  sampledCount: number;
  sampledWithEmail: number;
  sampledWithoutEmail: number;
  hasMore: boolean;
}

interface SubscribeActionResponse {
  queued: boolean;
  totalCount: number;
  importedCount?: number;
  skippedWithoutEmail?: number;
  failedCount?: number;
  membershipVerification?: 'verified' | 'unverified' | 'none';
}

const SubscribeToList = () => {
  const theme = useTheme();
  const { t, locale } = useTranslate();
  const selectedFilter = useSelectedRecordsFilter();

  const [lists, setLists] = useState<ListOption[]>([]);
  const [configured, setConfigured] = useState(true);
  const [loadingLists, setLoadingLists] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [listId, setListId] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [skipDoubleOptIn, setSkipDoubleOptIn] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<SubscribeActionResponse | null>(null);

  const serializedFilter = useMemo(
    () => (selectedFilter ? JSON.stringify(selectedFilter) : ''),
    [selectedFilter],
  );

  const loadLists = useCallback(async () => {
    setLoadingLists(true);
    setLoadError(null);
    try {
      const res = await new RestApiClient().get<ListsRouteResponse>('/s/notifuse/lists');
      setConfigured(res.configured);
      setLists(res.lists ?? []);
      setListId((current) => {
        if (current && (res.lists ?? []).some((l) => l.id === current)) {
          return current;
        }
        return res.lists?.[0]?.id ?? null;
      });
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to load Notifuse lists.'));
      setLoadError(parsed.message);
    } finally {
      setLoadingLists(false);
    }
  }, [t]);

  useEffect(() => {
    void loadLists();
  }, [loadLists]);

  const loadPreview = useCallback(
    async (targetListId: string, filterObj: Record<string, unknown>) => {
      setLoadingPreview(true);
      setPreviewError(null);
      setResult(null);
      try {
        const res = await new RestApiClient().post<PreviewResponse>(
          '/s/notifuse/list-membership',
          {
            action: 'subscribe',
            listId: targetListId,
            filter: filterObj,
            preview: true,
          },
        );
        setPreview(res);
      } catch (err) {
        const parsed = parseRouteError(err, t('Failed to preview selected people.'));
        setPreviewError(parsed.message);
        setPreview(null);
      } finally {
        setLoadingPreview(false);
      }
    },
    [t],
  );

  useEffect(() => {
    setSkipDoubleOptIn(false);
    if (!listId || !selectedFilter) {
      setPreview(null);
      return;
    }
    void loadPreview(listId, selectedFilter as Record<string, unknown>);
  }, [listId, serializedFilter, selectedFilter, loadPreview]);

  const selectedList = useMemo(
    () => lists.find((item) => item.id === listId) ?? null,
    [lists, listId],
  );

  const listItems = useMemo(
    () =>
      lists.map((item) => ({
        value: item.id,
        label: item.isDoubleOptin
          ? `${item.name} (${t('Double opt-in')})`
          : item.name,
      })),
    [lists, t],
  );

  const needsDoubleOptInConfirmation = Boolean(selectedList?.isDoubleOptin);

  const canSubmit =
    Boolean(listId) &&
    Boolean(selectedFilter) &&
    Boolean(preview) &&
    (preview?.totalCount ?? 0) > 0 &&
    !loadingPreview &&
    !submitting &&
    (!needsDoubleOptInConfirmation || skipDoubleOptIn);

  const handleSubmit = async () => {
    if (!canSubmit || !listId || !selectedFilter || !preview) {
      return;
    }
    setSubmitting(true);
    try {
      const res = await new RestApiClient().post<SubscribeActionResponse>(
        '/s/notifuse/list-membership',
        {
          action: 'subscribe',
          listId,
          filter: selectedFilter,
          skipDoubleOptIn: needsDoubleOptInConfirmation ? skipDoubleOptIn : false,
          expectedTotalCount: preview.totalCount,
        },
      );
      setResult(res);

      if (res.queued) {
        await enqueueSnackbar({
          message: t('Subscription to {list} queued ({count} selected).', {
            count: formatLocalizedNumber(res.totalCount, locale),
            list: selectedList?.name ?? listId,
          }),
          variant: 'success',
        });
      } else {
        await enqueueSnackbar({
          message: t('Contacts synced: {count} (list: {list}).', {
            count: formatLocalizedNumber(res.importedCount ?? 0, locale),
            list: selectedList?.name ?? listId,
          }),
          variant: res.membershipVerification === 'unverified' ? 'warning' : 'success',
        });
      }
    } catch (err) {
      const parsed = parseRouteError(err, t('Failed to subscribe contacts.'));
      if (parsed.status === 409) {
        await enqueueSnackbar({
          message: t('Selection changed. Refreshing preview…'),
          variant: 'warning',
        });
        await loadPreview(listId, selectedFilter as Record<string, unknown>);
      } else {
        await enqueueSnackbar({ message: parsed.message, variant: 'error' });
      }
    } finally {
      setSubmitting(false);
    }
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

  if (!selectedFilter) {
    return (
      <div style={containerStyle}>
        <div style={muted}>
          {t('Select one or more People in a view before running this command.')}
        </div>
      </div>
    );
  }

  if (loadingLists) {
    return (
      <div style={containerStyle}>
        <div style={muted}>{t('Loading Notifuse lists…')}</div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div style={containerStyle}>
        <div style={{ color: theme.font.color.danger }}>{loadError}</div>
        <div>
          <LightButton onClick={loadLists}>{t('Retry')}</LightButton>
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

  if (lists.length === 0) {
    return (
      <div style={containerStyle}>
        <div style={muted}>{t('No lists in this workspace yet.')}</div>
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
          {t('Notifuse list')}
        </span>
        <Select.Root
          name="notifuse-subscribe-list"
          value={listId}
          onValueChange={(val) => setListId(val ?? null)}
          items={listItems}
        >
          <Select.Trigger aria-label={t('Notifuse list')} style={{ width: '100%' }}>
            <Select.Value placeholder={t('Choose a list')} />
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
              {listItems.map(({ value, label }) => (
                <Select.Item key={value} value={value}>
                  <Select.ItemText>{label}</Select.ItemText>
                  <Select.ItemIndicator />
                </Select.Item>
              ))}
            </Select.Popup>
          </Select.Positioner>
        </Select.Root>
      </div>

      {loadingPreview && <div style={muted}>{t('Counting selected people…')}</div>}

      {previewError && (
        <div style={{ color: theme.font.color.danger, fontSize: theme.font.size.sm }}>
          {previewError}
        </div>
      )}

      {preview && !loadingPreview && (
        <div
          style={{
            border: `1px solid ${theme.border.color.medium}`,
            borderRadius: theme.border.radius.md,
            padding: theme.spacing[3],
            display: 'flex',
            flexDirection: 'column',
            gap: theme.spacing[2],
            background: theme.background.secondary,
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: theme.spacing[2],
            }}
          >
            <span style={{ fontWeight: theme.font.weight.medium }}>
              {t('Selected people: {count}', {
                count: formatLocalizedNumber(preview.totalCount, locale),
              })}
            </span>
            {selectedList?.isDoubleOptin && (
              <Tag color="orange">{t('Double opt-in')}</Tag>
            )}
          </div>

          {!preview.hasMore ? (
            <div style={muted}>
              {t('{withEmail} with email · {withoutEmail} without email (skipped)', {
                withEmail: formatLocalizedNumber(preview.sampledWithEmail, locale),
                withoutEmail: formatLocalizedNumber(preview.sampledWithoutEmail, locale),
              })}
            </div>
          ) : (
            <div style={muted}>
              {t(
                'Large selection ({sampled} sampled, {withEmail} with email). This will run in the background.',
                {
                  sampled: formatLocalizedNumber(preview.sampledCount, locale),
                  withEmail: formatLocalizedNumber(preview.sampledWithEmail, locale),
                },
              )}
            </div>
          )}
        </div>
      )}

      {needsDoubleOptInConfirmation && (
        <div
          style={{
            border: `1px solid ${theme.border.color.medium}`,
            borderRadius: theme.border.radius.md,
            padding: theme.spacing[3],
            display: 'flex',
            flexDirection: 'column',
            gap: theme.spacing[2],
          }}
        >
          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: theme.spacing[2],
              fontWeight: theme.font.weight.medium,
            }}
          >
            <Checkbox
              checked={skipDoubleOptIn}
              onCheckedChange={(checked) => setSkipDoubleOptIn(checked === true)}
            />
            <span>{t('Skip double opt-in')}</span>
          </label>
          <div style={muted}>
            {t(
              'This list uses double opt-in. Check this box to activate the selected contacts right away through the API without sending a confirmation email (including contacts waiting to confirm).',
            )}
          </div>
        </div>
      )}

      <div style={muted}>
        {t(
          'People without a valid primary email are skipped. Contacts who unsubscribed in Notifuse are never re-subscribed.',
        )}
      </div>

      {result && (
        <div
          style={{
            border: `1px solid ${theme.border.color.medium}`,
            borderRadius: theme.border.radius.md,
            padding: theme.spacing[3],
            display: 'flex',
            flexDirection: 'column',
            gap: theme.spacing[1],
          }}
        >
          {result.queued ? (
            <span>
              {t('Queued for background processing ({count} selected).', {
                count: formatLocalizedNumber(result.totalCount, locale),
              })}
            </span>
          ) : (
            <>
              <span>
                {t('Contacts synced: {count}', {
                  count: formatLocalizedNumber(result.importedCount ?? 0, locale),
                })}
              </span>
              {(result.skippedWithoutEmail ?? 0) > 0 && (
                <span style={muted}>
                  {t('Skipped (no email): {count}', {
                    count: formatLocalizedNumber(result.skippedWithoutEmail ?? 0, locale),
                  })}
                </span>
              )}
              {(result.failedCount ?? 0) > 0 && (
                <span style={{ color: theme.font.color.danger, fontSize: theme.font.size.sm }}>
                  {t('Failed: {count}', {
                    count: formatLocalizedNumber(result.failedCount ?? 0, locale),
                  })}
                </span>
              )}
              {result.membershipVerification === 'verified' && (
                <div>
                  <Tag color="green">{t('Sampled contacts found in list')}</Tag>
                </div>
              )}
              {result.membershipVerification === 'unverified' && (
                <div style={{ color: theme.font.color.danger, fontSize: theme.font.size.sm }}>
                  {t(
                    'Contacts synced, but list membership could not be confirmed for the sample. Check your API key list permissions in Notifuse.',
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <div>
        <MainButton onClick={handleSubmit} disabled={!canSubmit} loading={submitting}>
          {t('Subscribe to list ({count})', {
            count: formatLocalizedNumber(preview?.totalCount ?? 0, locale),
          })}
        </MainButton>
      </div>
    </div>
  );
};

export default defineFrontComponent({
  universalIdentifier: SUBSCRIBE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-subscribe-to-list',
  description: 'Subscribes selected People to a Notifuse mailing list',
  component: SubscribeToList,
});
