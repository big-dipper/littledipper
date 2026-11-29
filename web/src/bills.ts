/**
 * Recurring bills that live in other categories: insurance premiums (Insurance) and loan and mortgage payments
 * (Financial accounts). Subscriptions & services shows them beside its own entries, read from where they live,
 * so every recurring bill is in one view and none is stored twice.
 */
import { get } from './api';
import type { Rec } from './life';

export type Periodic = { amount: number; currency: string; period?: string };
export type Bill = {
  id: string;
  /** Where it lives: insurance or financial_accounts. */
  domain: 'insurance' | 'financial_accounts';
  domainLabel: string;
  /** The insurer or lender (a party id). */
  provider: string;
  /** What it is, in a few words: "Auto insurance", "Car loan". */
  what: string;
  amount: Periodic | null;
  next: string | null;
};

const today = () => new Date().toISOString().slice(0, 10);
const running = (r: Rec) => !r.validTo || r.validTo >= today().slice(0, r.validTo.length);
const words = (k: string) => k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
/** A loan that's still being paid: not closed, paid off, settled or written off. */
const OPEN_LOAN = (r: Rec) => ['loan', 'mortgage'].includes(String(r.data.kind)) && !['closed', 'paid_in_full', 'settled', 'charged_off'].includes(String(r.data.status ?? ''));

export async function loadOtherBills(): Promise<Bill[]> {
  const [ins, accts] = await Promise.all([
    get<{ items: Rec[] }>('/api/data/insurance').catch(() => ({ items: [] as Rec[] })),
    get<{ items: Rec[] }>('/api/data/financial_accounts').catch(() => ({ items: [] as Rec[] })),
  ]);
  const policies: Bill[] = ins.items.filter(running).map((r) => ({
    id: r.id, domain: 'insurance', domainLabel: 'Insurance', provider: String(r.data.insurer ?? ''),
    what: `${words(String(r.data.kind ?? 'other'))} insurance`,
    amount: (r.data.premium as Periodic | undefined) ?? null, next: (r.data.nextPayment as string | undefined) ?? null,
  }));
  const loans: Bill[] = accts.items.filter((r) => running(r) && OPEN_LOAN(r)).map((r) => ({
    id: r.id, domain: 'financial_accounts', domainLabel: 'Financial accounts', provider: String(r.data.institution ?? ''),
    what: (r.data.nickname as string | undefined) || words(String(r.data.kind)),
    amount: (r.data.payment as Periodic | undefined) ?? null, next: (r.data.nextPayment as string | undefined) ?? null,
  }));
  return [...policies, ...loans];
}
