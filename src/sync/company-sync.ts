import { NotifuseApiError, type NotifuseClient } from 'src/notifuse/client';
import { type NotifuseCompany } from 'src/notifuse/types';
import {
  mapTwentyCompany,
  MAX_DOMAINS_PER_COMPANY,
  type MappedCompany,
} from 'src/sync/company-mapper';
import { runWithConcurrency } from 'src/sync/concurrency';
import { type TwentyRecordMap } from 'src/sync/contact-mapper';
import { type SyncIssue, type SyncRecordRef } from 'src/sync/sync-issues';

const COMPANY_CONCURRENCY = 5;
const COMPANY_CHUNK_SIZE = 200;

const SUPPORT_REF = { kind: 'setup', id: 'companies' } as const;

export interface CompanySyncResult {
  /** Twenty IDs of the companies Notifuse now holds: contacts can be linked to them. */
  accepted: Set<string>;
  failed: number;
  issues: SyncIssue[];
  resolved: SyncRecordRef[];
}

/** Shown after a company call that failed, until companies are synced again. */
export const COMPANIES_FAILED_REF: SyncRecordRef = { kind: 'setup', id: 'companies-run' };

export const companiesFailedIssue = (err: NotifuseApiError): SyncIssue => ({
  ...COMPANIES_FAILED_REF,
  label: 'Notifuse',
  code: 'companies_failed',
  detail: err.message,
});

/** Whether companies can be synced to this Notifuse, with the issue to show or to clear. */
export const checkCompanySupport = async (
  client: NotifuseClient,
): Promise<{ supported: boolean; issues: SyncIssue[]; resolved: SyncRecordRef[] }> => {
  const support = await client.getCompaniesSupport();
  if (support === 'ok') {
    return { supported: true, issues: [], resolved: [SUPPORT_REF] };
  }
  return {
    supported: false,
    issues: [
      {
        ...SUPPORT_REF,
        label: 'Notifuse',
        code: support === 'forbidden' ? 'companies_forbidden' : 'companies_unsupported',
        detail: '',
      },
    ],
    resolved: [],
  };
};

/** An error that says nothing about the company itself: the whole sync must stop on it. */
export const isSyncWideError = (err: unknown): boolean =>
  !(err instanceof NotifuseApiError) ||
  err.isRetryable ||
  err.status === 0 ||
  err.status === 401 ||
  err.status === 403;

const DOMAIN_INDEX = /domains\[(\d+)\]/;

/**
 * Creates the company, or updates `known`, and returns the domains Notifuse refused: webmail,
 * or already used by another company. A refused domain is left out alone, and never keeps the
 * company from being stored. `takenOver` holds the companies created by hand that a record of
 * this sync already took: two records can each hold one of their domains.
 */
const writeCompany = async (
  mapped: MappedCompany,
  known: NotifuseCompany | null,
  client: NotifuseClient,
  takenOver: Set<string>,
): Promise<string[]> => {
  const { company, domains, label } = mapped;
  const leftOut = new Set<string>();
  let existing = known;

  // Each failed attempt leaves out a domain or finds the company that is already there.
  for (let attempt = 0; ; attempt += 1) {
    const current = existing?.domains ?? [];
    const added = domains.filter(
      (domain) => !leftOut.has(domain) && !current.includes(domain),
    );
    // The list sent replaces the stored one: domains entered in Notifuse are sent back.
    const sent = [...current, ...added];
    if (sent.length > MAX_DOMAINS_PER_COMPANY) {
      added.forEach((domain) => leftOut.add(domain));
      continue;
    }
    const payload = { ...company, ...(added.length > 0 ? { domains: sent } : {}) };

    try {
      if (existing) await client.updateCompany({ ...payload, id: existing.id });
      else await client.createCompany({ ...payload, name: company.name ?? label });
      return Array.from(leftOut);
    } catch (err) {
      if (isSyncWideError(err)) throw err;
      const { status, companyId, domain, message } = err as NotifuseApiError;
      // A server error says nothing about the domains.
      if (status >= 500 || attempt > domains.length + 2) throw err;

      if (!existing && status === 409 && companyId && !domain) {
        // create_only refused: the external_id or the first domain already has a company.
        const holder = await client.getCompany({ id: companyId });
        const createdByHand =
          holder &&
          !holder.external_id &&
          !takenOver.has(holder.id) &&
          added[0] !== undefined &&
          added[0] === domains[0];
        if (createdByHand) takenOver.add(holder.id);
        if (holder?.external_id === mapped.id || createdByHand) existing = holder;
        else if (holder && added[0]) leftOut.add(added[0]);
        else if (holder) throw err;
        continue;
      }

      if (added.length === 0) throw err;
      const refused =
        domain ??
        sent[Number(DOMAIN_INDEX.exec(message)?.[1] ?? -1)] ??
        // The first domain also designates a company: here, another one.
        (status === 409 ? added[0] : undefined);
      if (refused && added.includes(refused)) leftOut.add(refused);
      else added.forEach((item) => leftOut.add(item));
    }
  }
};

const syncChunk = async (
  chunk: MappedCompany[],
  client: NotifuseClient,
  result: CompanySyncResult,
): Promise<void> => {
  const accept = (mapped: MappedCompany, leftOut: string[]) => {
    const ref = { kind: 'company', id: mapped.id } as const;
    result.accepted.add(mapped.id);
    if (leftOut.length === 0) {
      result.resolved.push(ref);
      return;
    }
    result.issues.push({
      ...ref,
      label: mapped.label,
      code: 'company_domain_skipped',
      detail: leftOut.join(', '),
    });
  };
  const refuse = (mapped: MappedCompany, reason: string) => {
    result.failed += 1;
    result.issues.push({
      kind: 'company',
      id: mapped.id,
      label: mapped.label,
      code: 'rejected',
      detail: reason,
    });
  };

  const rows = await runWithConcurrency(chunk, COMPANY_CONCURRENCY, async (mapped) => ({
    mapped,
    existing: await client.getCompany({ external_id: mapped.id }),
  }));

  // Most companies are known, with all their domains: one call updates them together.
  const plain: MappedCompany[] = [];
  const others: MappedCompany[] = [];
  for (const { mapped, existing } of rows) {
    const isPlain =
      existing && mapped.domains.every((domain) => existing.domains?.includes(domain));
    (isPlain ? plain : others).push(mapped);
  }

  const takenOver = new Set<string>();
  await runWithConcurrency(others, COMPANY_CONCURRENCY, async (mapped) => {
    try {
      // Read again just before the write, whose domains replace the stored ones.
      const existing = await client.getCompany({ external_id: mapped.id });
      accept(mapped, await writeCompany(mapped, existing, client, takenOver));
    } catch (err) {
      if (isSyncWideError(err)) throw err;
      refuse(mapped, (err as NotifuseApiError).message);
    }
  });

  if (plain.length === 0) return;
  const reasons = await client.importCompanies(plain.map((mapped) => mapped.company));
  plain.forEach((mapped, index) => {
    const reason = reasons[index];
    if (reason) refuse(mapped, reason);
    else accept(mapped, []);
  });
};

/**
 * Creates or updates the companies in Notifuse, matched on their Twenty ID. A company of
 * Notifuse without an external_id that owns the domain is taken over; one that belongs to
 * another record keeps its domain, and the Twenty company is stored without it.
 */
export const syncCompanyRecords = async (
  records: TwentyRecordMap[],
  client: NotifuseClient,
): Promise<CompanySyncResult> => {
  const result: CompanySyncResult = {
    accepted: new Set(),
    failed: 0,
    issues: [],
    resolved: [],
  };
  // A company with neither name nor domain cannot be created: it waits for one.
  const mapped = records
    .map(mapTwentyCompany)
    .filter((company): company is MappedCompany => company !== null);

  for (let i = 0; i < mapped.length; i += COMPANY_CHUNK_SIZE) {
    await syncChunk(mapped.slice(i, i + COMPANY_CHUNK_SIZE), client, result);
  }
  return result;
};
