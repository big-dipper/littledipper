/**
 * The public profile as sections the owner adds, orders and configures: details (profile fields),
 * an about paragraph, entries from publicable domains (work history, education…) and a résumé document.
 * One function builds what visitors see, so the owner's preview is the real thing.
 */
import { ctx } from './ctx.js';
import { bad } from './auth.js';
import { profileLines, publicName } from './profile.js';
import type { PublicProfileDoc } from './federation.js';
import type { DocumentDoc } from './documents.js';
import type { FileDoc } from './files.js';
import { displayPhone } from './methods.js';
import { FACT_LABELS, profileMatch } from './verification.js';
import { canonicalUrl, getNode } from './node.js';
import { config } from './config.js';
import { countryName } from './countries.js';
import { displayValue, getDomain, isCurrent, partSens, plainData, recordsOf, renderTitle, sortRecords, type DomainDef, type PartDef } from './domains/records.js';

export type PublicSection =
  | { type: 'details' }
  | { type: 'about'; text: string }
  | { type: 'domain'; domain: string; title?: string; parts: string[]; scope: 'all' | 'current'; hidden: string[] }
  | { type: 'resume'; documentId: string; title?: string }
  /** Facts from Big Dipper's signed identity statement, the ones the owner picks. Never the profile's own values. */
  | { type: 'identity'; facts: string[] };

const MAX_SECTIONS = 12;

const TITLES: Record<string, string> = { contact_methods: 'Contact', employment: 'Work history', education: 'Education', credentials: 'Licenses & certifications' };
/** What a new section shows until the owner changes it: the parts a résumé would. */
const DEFAULT_PARTS: Record<string, string[]> = {
  contact_methods: ['kind', 'value', 'address', 'service', 'label'],
  employment: ['title', 'employer', 'type', 'city', 'country', 'remote', 'description'],
  education: ['institution', 'degree', 'field', 'honors'],
  credentials: ['name', 'issuer', 'kind', 'region', 'issued', 'expires', 'url'],
};

/** Never public: secret parts, links to the owner's contacts, and lists. */
export const publicParts = (d: DomainDef) => d.parts.filter((p) => partSens(d, p) !== 'secret' && !['record', 'list'].includes(p.type)); // a person or organisation shows by name
export const defaultParts = (d: DomainDef) => (DEFAULT_PARTS[d.id] ?? publicParts(d).map((p) => p.key)).filter((k) => publicParts(d).some((p) => p.key === k));
export const sectionsOf = (pp: PublicProfileDoc): PublicSection[] => pp.sections ?? [{ type: 'details' }];

export async function checkSections(input: unknown): Promise<PublicSection[]> {
  if (!Array.isArray(input)) throw bad('invalid_value', 'sections must be a list');
  if (input.length > MAX_SECTIONS) throw bad('invalid_value', `Up to ${MAX_SECTIONS} sections`);
  const out: PublicSection[] = [];
  for (const raw of input as Record<string, unknown>[]) {
    switch (raw?.type) {
      case 'details':
        if (out.some((s) => s.type === 'details')) throw bad('invalid_value', 'Only one details section');
        out.push({ type: 'details' });
        break;
      case 'about':
        out.push({ type: 'about', text: String(raw.text ?? '').slice(0, 3000) });
        break;
      case 'domain': {
        const d = await getDomain(String(raw.domain ?? ''));
        if (!d || !d.publicable) throw bad('not_publicable', `${d?.label ?? String(raw.domain)} can’t be on your public profile`);
        if (out.some((s) => s.type === 'domain' && s.domain === d.id)) throw bad('invalid_value', `${d.label} is already a section`);
        const allowed = new Set(publicParts(d).map((p) => p.key));
        const parts = raw.parts === undefined ? defaultParts(d) : (raw.parts as unknown[]).map(String);
        const bad1 = parts.find((k) => !allowed.has(k));
        if (bad1) throw bad('secret_never_public', `${d.label}: ${d.parts.find((p) => p.key === bad1)?.label ?? bad1} can’t be public`);
        out.push({
          type: 'domain', domain: d.id, title: raw.title ? String(raw.title).slice(0, 80) : undefined, parts: [...new Set(parts)],
          scope: raw.scope === 'current' ? 'current' : 'all', hidden: Array.isArray(raw.hidden) ? (raw.hidden as unknown[]).map(String).slice(0, 500) : [],
        });
        break;
      }
      case 'resume': {
        const doc = await ctx.store.get<DocumentDoc>('documents', String(raw.documentId ?? ''));
        if (!doc) throw bad('invalid_value', 'Résumé: no such document');
        out.push({ type: 'resume', documentId: doc._id, title: raw.title ? String(raw.title).slice(0, 80) : undefined });
        break;
      }
      case 'identity': {
        if (out.some((x) => x.type === 'identity')) throw bad('invalid_value', 'Only one verified identity section');
        const facts = (Array.isArray(raw.facts) ? (raw.facts as unknown[]).map(String) : ['person']);
        const unknown = facts.find((f) => !(f in FACT_LABELS));
        if (unknown) throw bad('invalid_value', `Not a verified fact: ${unknown}`);
        out.push({ type: 'identity', facts: Object.keys(FACT_LABELS).filter((f) => facts.includes(f)) });
        break;
      }
      default:
        throw bad('invalid_value', `Unknown section type ${String(raw?.type)}`);
    }
  }
  return out;
}

export const publicFileUrl = (id: string) => `/public/profile/files/${id}`;

/** Profile lines the owner switched on for the public page, with values. Secret lines are never public. */
export async function publicFields(pp: PublicProfileDoc) {
  const lines = await profileLines();
  return pp.fieldKeys
    .map((k) => lines.find((l) => l.key === k))
    .filter((l) => l && l.sensitivity !== 'secret')
    .map((l) => ({ key: l!.key, label: l!.label, value: l!.value }));
}

const CONTACT_ORDER = ['email', 'phone', 'website', 'social', 'messaging', 'postal'];

/** A contact method as a row a visitor can tap: what it is, how it reads, and where it goes. */
function contactOf(values: Record<string, unknown>, d: DomainDef) {
  const kind = String(values.kind ?? '');
  const raw = String(values.value ?? '');
  const part = (k: string) => d.parts.find((p) => p.key === k)!;
  const value = kind === 'phone' ? displayPhone(raw) : kind === 'postal' ? displayValue(part('address'), values.address) : kind === 'website' ? raw.replace(/^https?:\/\//i, '').replace(/\/$/, '') : raw;
  if (!kind || !value) return undefined;
  const web = /^https?:\/\//i.test(raw) ? raw : '';
  const href = kind === 'email' ? `mailto:${raw}` : kind === 'phone' ? `tel:${raw}` : kind === 'website' ? (web || `https://${raw}`) : web || undefined;
  const label = String(values.service ?? '') || String(values.label ?? '') || displayValue(part('kind'), kind);
  return { kind, value, label, href };
}

async function domainItems(s: Extract<PublicSection, { type: 'domain' }>) {
  const d = await getDomain(s.domain);
  if (!d || !d.publicable) return null;
  const shown = publicParts(d).filter((p) => s.parts.includes(p.key));
  const titleKeys = new Set([...d.title.matchAll(/\{([\w|]+)\}/g)].flatMap((m) => m[1].split('|')));
  const recs = sortRecords(d, await recordsOf(d.id)).filter((r) => !s.hidden.includes(r._id) && (s.scope === 'all' || isCurrent(d, r)));
  // Ways to reach you read best in a steady order: email, phone, web, social, messaging, post; the main one first.
  if (d.id === 'contact_methods') {
    const rank = (r: (typeof recs)[number]) => { const v = plainData(r); return CONTACT_ORDER.indexOf(String(v.kind)) * 2 + (v.primary === true ? 0 : 1); };
    recs.sort((a, b) => rank(a) - rank(b));
  }
  return {
    type: 'domain' as const, domain: d.id, title: s.title || TITLES[d.id] || d.label, dated: d.dated, group: d.group, noun: d.noun,
    items: recs.map((r) => {
      const plain = plainData(r);
      const values = Object.fromEntries(shown.filter((p) => plain[p.key] !== undefined).map((p) => [p.key, plain[p.key]]));
      const fields = shown.filter((p: PartDef) => !titleKeys.has(p.key) && values[p.key] !== undefined)
        .map((p) => ({ key: p.key, label: p.label, type: p.type, value: displayValue(p, values[p.key]) }))
        .filter((f) => f.value);
      const contact = d.id === 'contact_methods' ? contactOf(values, d) : undefined;
      return { id: r._id, title: renderTitle(d, values), fields, validFrom: r.validFrom, validTo: r.validTo, current: isCurrent(d, r), ...(contact && { contact }) };
    }),
  };
}

async function liveFile(id: string | null) {
  return id && (await ctx.store.get<FileDoc>('files', id)) ? id : null;
}

/**
 * The facts the owner chose from their identity statement, the values Big Dipper signed, and where anyone can check
 * them. Nothing shows if there's no statement (never verified, or removed), or while the profile doesn't match the
 * ID: a checkmark never vouches for a profile that says something else. The proof itself is /public/identity.
 */
export async function identityShown(s: Extract<PublicSection, { type: 'identity' }>) {
  const n = await getNode();
  const v = n.verification;
  if (!v?.statement || !v.signature || !v.disclosures) return null;
  if (!(await profileMatch())?.ok) return null;
  const facts = s.facts.filter((f) => v.disclosures![f] && v.statement!.facts[f]);
  if (!facts.length) return null;
  return { n, statement: v.statement, signature: v.signature, facts, disclosures: Object.fromEntries(facts.map((f) => [f, v.disclosures![f]])) };
}

/**
 * Where "Check it yourself" goes: Big Dipper's own checker on thebigdipper.org, which has Big Dipper's keys built in,
 * for statements from Big Dipper itself; otherwise the issuer's own check page. LD_VERIFY_CHECK_URL overrides it.
 */
const BD_DEFAULT = 'https://big-dipper-service.onrender.com';
export const checkPage = (issuer: string) => process.env.LD_VERIFY_CHECK_URL?.replace(/\/+$/, '') || (issuer === BD_DEFAULT && config.bigDipperUrl === BD_DEFAULT ? 'https://thebigdipper.org/check' : `${issuer}/verify/check`);

async function identityView(s: Extract<PublicSection, { type: 'identity' }>) {
  const x = await identityShown(s);
  if (!x) return null;
  return {
    type: 'identity' as const,
    // Shown as people read it ("Brazil", not "BRA"). The proof at /public/identity keeps the signed value.
    facts: x.facts.map((f) => ({ key: f, label: FACT_LABELS[f], value: (f === 'documentCountry' ? countryName(x.disclosures[f].value) : x.disclosures[f].value) as string | boolean })),
    issuedAt: x.statement.issuedAt, renewalDue: x.statement.renewalDue, checkedBy: x.statement.checked.by,
    // The node's address goes after #, so Big Dipper's server never learns which profile someone is checking.
    checkUrl: `${checkPage(x.statement.issuerAddress)}#node=${encodeURIComponent(canonicalUrl(x.n))}`,
  };
}

/** Exactly what visitors get. */
export async function publicView(pp: PublicProfileDoc) {
  const sections = [];
  for (const s of sectionsOf(pp)) {
    if (s.type === 'details') sections.push({ type: 'details' as const, fields: await publicFields(pp) });
    else if (s.type === 'about') { if (s.text.trim()) sections.push({ type: 'about' as const, text: s.text }); }
    else if (s.type === 'domain') { const v = await domainItems(s); if (v && v.items.length) sections.push(v); }
    else if (s.type === 'identity') { const v = await identityView(s); if (v) sections.push(v); }
    else if (s.type === 'resume') {
      const doc = await ctx.store.get<DocumentDoc>('documents', s.documentId);
      if (doc) sections.push({ type: 'resume' as const, title: s.title || 'Résumé', document: { title: doc.title, updatedAt: doc.updatedAt, pages: doc.pages.map((p) => ({ ...p, url: publicFileUrl(p.id) })) } });
    }
  }
  const avatar = await liveFile(pp.avatarFileId);
  return { displayName: await publicName(pp), headline: pp.headline, avatarUrl: avatar ? publicFileUrl(avatar) : null, sections };
}

/** Files a visitor may open: the photo and the pages of résumé sections. */
export async function publicFileIds(pp: PublicProfileDoc) {
  const ids = new Set<string>();
  if (pp.avatarFileId) ids.add(pp.avatarFileId);
  for (const s of sectionsOf(pp)) {
    if (s.type !== 'resume') continue;
    const doc = await ctx.store.get<DocumentDoc>('documents', s.documentId);
    doc?.pages.forEach((p) => ids.add(p.id));
  }
  return ids;
}
