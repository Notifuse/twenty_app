import { type KvStoreLike } from 'src/sync/sync-lock';

export const SYNC_ISSUES_KV_KEY = 'sync-issues';
export const MAX_SYNC_ISSUES = 50;

export type SyncIssueCode =
  | 'contact_identity_conflict'
  | 'company_domain_skipped'
  | 'companies_unsupported'
  | 'companies_forbidden'
  | 'companies_failed'
  | 'contact_link_skipped'
  | 'rejected';

export interface SyncIssue {
  kind: 'contact' | 'company' | 'setup';
  /** Twenty record ID, or a fixed name for a setup issue. */
  id: string;
  /** What an admin recognizes: an email, a company name. */
  label: string;
  code: SyncIssueCode;
  /** The reason Notifuse gave, or the domain left out. */
  detail: string;
}

export interface StoredSyncIssue extends SyncIssue {
  at: number;
}

export type SyncRecordRef = Pick<SyncIssue, 'kind' | 'id'>;

const refKey = (ref: SyncRecordRef): string => `${ref.kind}:${ref.id}`;

export const readSyncIssues = async (
  store: KvStoreLike,
): Promise<StoredSyncIssue[]> => {
  const stored = await store.get<StoredSyncIssue[]>(SYNC_ISSUES_KV_KEY);
  return Array.isArray(stored) ? stored : [];
};

export const clearSyncIssues = async (store: KvStoreLike): Promise<void> => {
  try {
    await store.delete(SYNC_ISSUES_KV_KEY);
  } catch {
    // Diagnostics only.
  }
};

/**
 * Keeps the latest reason of each record Notifuse refused, and forgets the records that went
 * through since. The list only informs admins, so a storage error never fails a sync.
 */
export const recordSyncOutcome = async (
  store: KvStoreLike | undefined,
  outcome: { issues: SyncIssue[]; resolved: SyncRecordRef[]; now?: number },
): Promise<void> => {
  if (!store) return;
  try {
    const current = await readSyncIssues(store);
    const replaced = new Set([...outcome.issues, ...outcome.resolved].map(refKey));
    const kept = current.filter((issue) => !replaced.has(refKey(issue)));
    if (outcome.issues.length === 0 && kept.length === current.length) return;

    const at = outcome.now ?? Date.now();
    const added = outcome.issues.map((issue) => ({
      ...issue,
      label: issue.label.slice(0, 255),
      detail: issue.detail.slice(0, 300),
      at,
    }));
    await store.set(SYNC_ISSUES_KV_KEY, [...added, ...kept].slice(0, MAX_SYNC_ISSUES));
  } catch {
    // Diagnostics only.
  }
};
