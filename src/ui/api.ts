import { RestApiClientError } from 'twenty-client-sdk/rest';

export interface ParsedRouteError {
  status?: number;
  message: string;
  details?: Record<string, unknown>;
  isAmbiguousNetwork: boolean;
}

export const parseRouteError = (err: unknown, fallback: string): ParsedRouteError => {
  if (err instanceof RestApiClientError) {
    const body = err.body as Record<string, unknown> | undefined;
    const message =
      typeof body?.error === 'string' && body.error.trim()
        ? body.error
        : err.message || fallback;
    const details =
      body?.details && typeof body.details === 'object'
        ? (body.details as Record<string, unknown>)
        : undefined;
    return {
      status: err.status,
      message,
      details,
      isAmbiguousNetwork: err.status === undefined,
    };
  }

  if (err instanceof Error) {
    return {
      message: err.message || fallback,
      isAmbiguousNetwork: true,
    };
  }

  return {
    message: fallback,
    isAmbiguousNetwork: true,
  };
};

export const formatLocalizedDate = (
  value: string | number | null | undefined,
  locale: string,
): string => {
  if (value === null || value === undefined || value === '') return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
};

export const formatLocalizedDateTime = (
  value: string | number | null | undefined,
  locale: string,
): string => {
  if (value === null || value === undefined || value === '') return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().replace('T', ' ').slice(0, 16);
  }
};

export const formatLocalizedNumber = (value: number, locale: string): string => {
  try {
    return new Intl.NumberFormat(locale).format(value);
  } catch {
    return String(value);
  }
};

export const formatRate = (rate: number | null | undefined, locale: string): string => {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) {
    return '—';
  }
  try {
    return `${new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(rate)}%`;
  } catch {
    return `${rate.toFixed(1)}%`;
  }
};

export const generateRequestId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/[^A-Za-z0-9_-]/g, '');
  }
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
};
