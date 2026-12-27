import { NotifuseClient } from 'src/notifuse/client';

interface StoredCompany {
  id: string;
  external_id: string | null;
  name: string;
  domains: string[];
  [field: string]: unknown;
}

interface StoredLink {
  company_id: string;
  role?: string;
  primary: boolean;
}

interface StoredContact {
  email: string;
  external_id?: string;
  companies: StoredLink[];
}

type Json = Record<string, unknown>;

const WEBMAIL = new Set(['gmail.com']);
const MAX_COMPANIES_PER_CONTACT = 50;

/**
 * An in-memory Notifuse that answers the company and contact routes with the rules of 46.0,
 * or as an older version, which answers 200 with an empty body to a route it does not know.
 */
export const createFakeNotifuse = (opts: { companies?: 'ok' | 'missing' | 'forbidden' } = {}) => {
  const companies: StoredCompany[] = [];
  const contacts: StoredContact[] = [];
  /** Runs before a call is handled: it can wait, or answer in place of the server. */
  const hooks: {
    before?: (route: string, body: Json) => Promise<{ status: number; body: Json } | void>;
  } = {};
  const calls: Array<{ route: string; body: Json; query: URLSearchParams }> = [];
  let nextId = 1;

  const json = (body: unknown, status = 200) =>
    new globalThis.Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const byExternalId = (id: unknown) =>
    companies.find((company) => id && company.external_id === id);
  const byDomain = (domain: unknown) =>
    companies.find((company) => company.domains.includes(String(domain)));

  const domainRefusal = (domains: string[], target?: StoredCompany) => {
    for (const [index, domain] of domains.entries()) {
      if (WEBMAIL.has(domain)) {
        return {
          status: 400,
          error: `domains[${index}]: this is a webmail domain shared by many people`,
        };
      }
      const holder = byDomain(domain);
      if (holder && holder !== target) {
        return {
          status: 409,
          error: `domain ${domain} already belongs to company ${holder.id}`,
          company_id: holder.id,
          domain,
        };
      }
    }
    return null;
  };

  const upsertCompany = (input: Json, createOnly: boolean): { status: number; body: Json } => {
    const domains = (input.domains as string[] | undefined) ?? [];
    const target =
      companies.find((company) => company.id === input.id) ??
      byExternalId(input.external_id) ??
      byDomain(domains[0]);
    if (createOnly && target) {
      return { status: 409, body: { error: 'company already exists', company_id: target.id } };
    }
    const designated = byDomain(domains[0]);
    if (target && designated && designated !== target) {
      const error = 'the identifiers given designate different companies';
      return { status: 409, body: { error } };
    }
    const refusal = domainRefusal(domains, target);
    if (refusal) {
      const { status, ...body } = refusal;
      return { status, body };
    }
    if (!target && !input.name) return { status: 400, body: { error: 'name is required' } };
    const company =
      target ?? { id: `company-${nextId++}`, external_id: null, name: '', domains: [] };
    Object.assign(company, input, { id: company.id });
    if (!target) companies.push(company);
    return { status: 200, body: { company, created: !target } };
  };

  const contactIds = new Map<StoredContact, string>();
  const idOf = (contact: StoredContact): string => {
    if (!contactIds.has(contact)) contactIds.set(contact, `contact-${contactIds.size + 1}`);
    return contactIds.get(contact)!;
  };

  const importContact = (input: Json, index: number): Json => {
    const email = String(input.email);
    const holder = contacts.find((contact) => contact.email === email);
    const owner = contacts.find(
      (contact) => input.external_id && contact.external_id === input.external_id,
    );
    const refuse = (error: string) => ({
      email,
      action: 'error',
      error: `failed to upsert contact at index ${index}: ${error}`,
    });
    if (holder && owner && holder !== owner) {
      return refuse('the identifiers given designate different contacts: email and external_id');
    }
    const links = (input.companies as Json[] | undefined) ?? [];
    if (links.some((link) => !byExternalId(link.external_id))) {
      return refuse('company not found');
    }
    const contact = owner ?? holder ?? { email, companies: [] };
    const linkedIds = new Set([
      ...contact.companies.map((link) => link.company_id),
      ...links.map((link) => byExternalId(link.external_id)!.id),
    ]);
    if (linkedIds.size > MAX_COMPANIES_PER_CONTACT) {
      return refuse('a contact can be linked to at most 50 companies');
    }
    if (!owner && !holder) contacts.push(contact);
    contact.email = email;
    if (input.external_id) contact.external_id = String(input.external_id);
    for (const link of links) {
      const companyId = byExternalId(link.external_id)!.id;
      const role = link.role ?? contact.companies.find((o) => o.company_id === companyId)?.role;
      if (link.set_primary) contact.companies.forEach((other) => (other.primary = false));
      contact.companies = [
        ...contact.companies.filter((other) => other.company_id !== companyId),
        {
          company_id: companyId,
          primary: Boolean(link.set_primary),
          ...(role ? { role: String(role) } : {}),
        },
      ];
    }
    return {
      contact_id: idOf(contact),
      email,
      action: owner || holder ? 'update' : 'create',
    };
  };

  const fetchImpl = async (rawUrl: string, init?: RequestInit) => {
    const url = new URL(rawUrl);
    const route = url.pathname.replace('/api/', '');
    const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
    calls.push({ route, body, query: url.searchParams });
    const answer = await hooks.before?.(route, body);
    if (answer) return json(answer.body, answer.status);

    if (route === 'contacts.import') {
      return json({ operations: (body.contacts as Json[]).map(importContact) });
    }
    if (opts.companies === 'missing') return new globalThis.Response('', { status: 200 });
    if (opts.companies === 'forbidden') return json({ error: 'Insufficient permissions' }, 403);

    switch (route) {
      case 'companies.list':
        return json({ companies: companies.slice(0, 1) });
      case 'companies.get': {
        const company = url.searchParams.has('id')
          ? companies.find((item) => item.id === url.searchParams.get('id'))
          : byExternalId(url.searchParams.get('external_id'));
        return company ? json({ company }) : json({ error: 'Company not found' }, 404);
      }
      case 'companies.upsert': {
        const res = upsertCompany(body.company as Json, body.create_only === true);
        return json(res.body, res.status);
      }
      case 'companies.import':
        return json({
          results: (body.companies as Json[]).map((input, index) => {
            const res = upsertCompany(input, false);
            return res.status === 200
              ? { index, action: res.body.created ? 'create' : 'update' }
              : { index, action: 'error', error: res.body.error };
          }),
        });
      case 'companies.unlink': {
        const company = byExternalId(body.external_id);
        if (!company) return json({ error: 'Company not found' }, 404);
        return json({
          results: (body.contacts as Array<{ contact_id: string }>).map(({ contact_id }) => {
            const contact = contacts.find((item) => idOf(item) === contact_id);
            const linked = contact?.companies.some((link) => link.company_id === company.id);
            if (contact) {
              contact.companies = contact.companies.filter(
                (link) => link.company_id !== company.id,
              );
            }
            return { contact_id, status: linked ? 'unlinked' : 'not_linked' };
          }),
        });
      }
      default:
        throw new Error(`Unexpected route ${route}`);
    }
  };

  const client = new NotifuseClient(
    {
      apiUrl: 'https://acme.notifuse.cloud',
      consoleUrl: 'https://acme.notifuse.cloud',
      workspaceId: 'acme',
      apiKey: 'test',
    },
    { fetch: fetchImpl as never, sleep: async () => undefined },
  );

  return {
    client,
    companies,
    contacts,
    calls,
    hooks,
    addCompany: (company: Partial<StoredCompany> & { name: string }): StoredCompany => {
      const stored = { id: `company-${nextId++}`, external_id: null, domains: [], ...company };
      companies.push(stored);
      return stored;
    },
    /** The names of the companies a contact is linked to. */
    companiesOf: (email: string): string[] =>
      (contacts.find((contact) => contact.email === email)?.companies ?? []).map(
        (link) => companies.find((company) => company.id === link.company_id)!.name,
      ),
  };
};
