import { NotifuseApiError, type NotifuseClient } from 'src/notifuse/client';
import {
  type NotifuseBatchImportSummary,
  type NotifuseContactInput,
  type NotifuseImportOperation,
} from 'src/notifuse/types';
import { mapCompanyRole } from 'src/sync/company-mapper';
import {
  checkCompanySupport,
  companiesFailedIssue,
  syncCompanyRecords,
} from 'src/sync/company-sync';
import {
  mapPersonToNotifuseContact,
  type TwentyOpportunityRecord,
  type TwentyRecordMap,
} from 'src/sync/contact-mapper';
import {
  getMappedFieldsByObject,
  type FieldMappingConfig,
} from 'src/sync/mapping-schema';
import {
  recordSyncOutcome,
  type SyncIssue,
  type SyncRecordRef,
} from 'src/sync/sync-issues';
import { type KvStoreLike } from 'src/sync/sync-lock';
import { type TwentySyncReader } from 'src/sync/twenty-reader';

export interface PersonContact {
  personId: string;
  companyId: string;
  role?: string;
  contact: NotifuseContactInput;
}

/** Builds the Notifuse contact of each Person, with its mapped company and deal fields. */
export const buildPersonContacts = async (
  people: TwentyRecordMap[],
  mapping: FieldMappingConfig,
  reader: TwentySyncReader,
): Promise<{ entries: PersonContact[]; skipped: number }> => {
  if (people.length === 0) return { entries: [], skipped: 0 };

  const { usesCompany, usesOpportunities } = getMappedFieldsByObject(mapping);
  const idOf = (value: unknown): string => (typeof value === 'string' ? value : '');
  const personIds = people.map((person) => idOf(person.id)).filter(Boolean);
  const companyIds = people.map((person) => idOf(person.companyId)).filter(Boolean);

  const companiesById = usesCompany
    ? await reader.fetchCompaniesByIds(companyIds, mapping)
    : new Map<string, TwentyRecordMap>();
  const opportunities = usesOpportunities
    ? await reader.fetchOpportunitiesForPeople(personIds, companyIds)
    : [];

  const oppByPerson = new Map<string, TwentyOpportunityRecord[]>();
  const oppByCompany = new Map<string, TwentyOpportunityRecord[]>();
  const push = (
    map: Map<string, TwentyOpportunityRecord[]>,
    key: string | null | undefined,
    opp: TwentyOpportunityRecord,
  ) => {
    if (!key) return;
    const list = map.get(key) ?? [];
    list.push(opp);
    map.set(key, list);
  };
  for (const opp of opportunities) {
    push(oppByPerson, opp.pointOfContactId, opp);
    push(oppByCompany, opp.companyId, opp);
  }

  const entries: PersonContact[] = [];
  let skipped = 0;
  for (const person of people) {
    const personId = idOf(person.id);
    const companyId = idOf(person.companyId);
    const contact = mapPersonToNotifuseContact(
      person,
      companiesById.get(companyId),
      [...(oppByPerson.get(personId) ?? []), ...(oppByCompany.get(companyId) ?? [])],
      mapping,
    );
    if (!contact) {
      skipped += 1;
      continue;
    }
    entries.push({ personId, companyId, role: mapCompanyRole(person), contact });
  }
  return { entries, skipped };
};

export interface ImportPersonContactsOptions {
  client: NotifuseClient;
  reader: TwentySyncReader;
  mapping: FieldMappingConfig;
  /** Link each contact to the Notifuse company of its Twenty Company. */
  companySync: boolean;
  listIds?: string[];
  kv?: KvStoreLike;
  now?: number;
}

const COMPANY_NOT_FOUND = /company not found/i;
const IDENTITY_CONFLICT = /identifiers given designate different contacts/i;

/** The reason of a refused row, without the position that Notifuse puts before it. */
export const cleanRowError = (error: string | undefined): string =>
  (error ?? '')
    .replace(/^(failed to upsert contact|invalid contact) at index \d+: /i, '')
    .trim();

/** What happened to the contact of each email. */
type RowOutcomes = Map<string, NotifuseImportOperation>;

export interface ImportPersonContactsResult extends NotifuseBatchImportSummary {
  /** A company call failed: contacts were sent without a link they should have. */
  companiesFailed: boolean;
  /**
   * The Notifuse contact of each Person it stored. Empty when companies could not be synced:
   * nothing is known then of the links.
   */
  linkedContactIds: Map<string, string>;
  /** People left out because another one, kept, has the same email. */
  duplicatePersonIds: string[];
}

/** The contacts do not wait for a company call that fails: they go without their link. */
const asCompaniesFailed = (err: unknown): SyncIssue => {
  if (!(err instanceof NotifuseApiError) || err.isRetryable) throw err;
  return companiesFailedIssue(err);
};

/** Creates the companies of refused contacts, and returns the ones they can be linked to. */
const syncMissingCompanies = async (
  entries: PersonContact[],
  opts: ImportPersonContactsOptions,
): Promise<{
  accepted: Set<string>;
  issues: SyncIssue[];
  resolved: SyncRecordRef[];
  unavailable?: boolean;
}> => {
  const companies = await opts.reader.fetchCompaniesByIds(
    entries.map((entry) => entry.companyId),
    opts.mapping,
    { always: true },
  );
  try {
    return await syncCompanyRecords(Array.from(companies.values()), opts.client);
  } catch (err) {
    return { accepted: new Set(), issues: [asCompaniesFailed(err)], resolved: [], unavailable: true };
  }
};

/**
 * Imports the contacts. Every path that sends People to Notifuse goes through here, so the
 * company links and the refused rows do not depend on which one ran. A problem with a company
 * never keeps a contact from being sent.
 */
export const importPersonContacts = async (
  allEntries: PersonContact[],
  opts: ImportPersonContactsOptions,
): Promise<ImportPersonContactsResult> => {
  // Notifuse has one contact per email: of two People who share one, the last is kept.
  const entries = Array.from(
    new Map(allEntries.map((entry) => [entry.contact.email, entry])).values(),
  );
  const kept = new Set(entries);
  const duplicatePersonIds = allEntries
    .filter((entry) => !kept.has(entry))
    .map((entry) => entry.personId);
  const issues: SyncIssue[] = [];
  const resolved: SyncRecordRef[] = [];
  const outcomes: RowOutcomes = new Map();

  const send = async (rows: PersonContact[], isLinked: (row: PersonContact) => boolean) => {
    if (rows.length === 0) return;
    const { operations } = await opts.client.importContacts(
      rows.map((row) =>
        row.companyId && isLinked(row)
          ? {
              ...row.contact,
              companies: [
                {
                  external_id: row.companyId,
                  set_primary: true,
                  ...(row.role ? { role: row.role } : {}),
                },
              ],
            }
          : row.contact,
      ),
      opts.listIds,
    );
    for (const op of operations) outcomes.set(op.email, op);
  };
  const errorOf = (entry: PersonContact): string | null => {
    const op = outcomes.get(entry.contact.email);
    return op?.action === 'error' ? cleanRowError(op.error) : null;
  };

  let companiesActive = false;
  let companiesFailed = false;
  if (opts.companySync && entries.length > 0) {
    try {
      const support = await checkCompanySupport(opts.client);
      companiesActive = support.supported;
      issues.push(...support.issues);
      resolved.push(...support.resolved);
    } catch (err) {
      issues.push(asCompaniesFailed(err));
      companiesFailed = true;
    }
  }

  await send(entries, () => companiesActive);

  if (companiesActive) {
    // Most companies are already in Notifuse, so links are sent without checking. Notifuse
    // refuses the rows whose company it does not know: create those companies, then retry.
    const missing = entries.filter(
      (entry) => entry.companyId && COMPANY_NOT_FOUND.test(errorOf(entry) ?? ''),
    );
    if (missing.length > 0) {
      const synced = await syncMissingCompanies(missing, opts);
      issues.push(...synced.issues);
      resolved.push(...synced.resolved);
      companiesFailed = synced.unavailable === true;
      await send(missing, (entry) => synced.accepted.has(entry.companyId));
    }

    // Still refused, for its link or for itself: only the contact alone can tell.
    const refused = entries.filter((entry) => {
      const reason = errorOf(entry);
      return entry.companyId && reason !== null && !IDENTITY_CONFLICT.test(reason);
    });
    const linkReasons = new Map(refused.map((entry) => [entry, errorOf(entry) ?? '']));
    await send(refused, () => false);
    for (const [entry, reason] of linkReasons) {
      if (errorOf(entry) !== null) continue;
      issues.push({
        kind: 'contact',
        id: entry.personId,
        label: entry.contact.email,
        code: 'contact_link_skipped',
        detail: reason,
      });
    }
  }

  const linkedContactIds = new Map<string, string>();
  const flagged = new Set(issues.map((issue) => `${issue.kind}:${issue.id}`));
  for (const entry of entries) {
    if (!entry.personId) continue;
    const reason = errorOf(entry);
    const contactId = outcomes.get(entry.contact.email)?.contact_id;
    if (reason === null && contactId && companiesActive && !companiesFailed) {
      linkedContactIds.set(entry.personId, contactId);
    }
    if (reason !== null) {
      issues.push({
        kind: 'contact',
        id: entry.personId,
        label: entry.contact.email,
        code: IDENTITY_CONFLICT.test(reason) ? 'contact_identity_conflict' : 'rejected',
        detail: reason,
      });
    } else if (
      outcomes.has(entry.contact.email) &&
      !flagged.has(`contact:${entry.personId}`)
    ) {
      resolved.push({ kind: 'contact', id: entry.personId });
    }
  }
  await recordSyncOutcome(opts.kv, { issues, resolved, now: opts.now });

  const operations = Array.from(outcomes.values());
  const count = (action: string) => operations.filter((op) => op.action === action).length;
  return {
    created: count('create'),
    updated: count('update'),
    failed: count('error'),
    operations,
    companiesFailed,
    linkedContactIds,
    duplicatePersonIds,
  };
};
