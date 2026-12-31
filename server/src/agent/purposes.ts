/**
 * What an assistant may do out in the world for the owner (agent permissions, Dec 31 decisions on LD-148).
 * A fixed list the node knows: "+ Add" picks from it, never free text, so every purpose means one thing everywhere,
 * and the purpose a site sees in a signed request is one of these ids. Looking things up is signed too, so a site
 * knows a real, accountable person is behind the assistant (owner, Dec 31: "Look things up" replaces Compare prices,
 * and Request quotes joins the starting list). Expect this list to change.
 */
export type PurposeId = 'look-things-up' | 'ask-questions' | 'request-quotes' | 'create-free-accounts' | 'book-appointments' | 'cancel-free-trials';

export type Purpose = {
  id: PurposeId;
  label: string;
  /** For the owner, in one line. */
  text: string;
  /** For the assistant: what fits this purpose and what doesn't. */
  forAssistant: string;
  methods: ('GET' | 'POST')[];
  /** Offered from the start, or only through "+ Add". */
  starter: boolean;
  /** Only on sites that check agent IDs; elsewhere it needs the owner's OK. */
  checkingSitesOnly?: boolean;
};

export const PURPOSES: Purpose[] = [
  {
    id: 'look-things-up', label: 'Look things up', starter: true, methods: ['GET'],
    text: 'Read web pages and search sites for you, signed so sites know a real person sent it.',
    forAssistant: 'Reading pages and searching a site for information: prices, details, availability. Only GET requests: nothing submitted, nothing agreed to.',
  },
  {
    id: 'ask-questions', label: 'Ask questions', starter: true, methods: ['GET', 'POST'],
    text: 'Ask businesses questions for you, like opening hours or whether something is in stock.',
    forAssistant: 'Questions to a business: availability, hours, policies, details about a product or service. Not agreeing to anything.',
  },
  {
    id: 'request-quotes', label: 'Request quotes', starter: true, methods: ['GET', 'POST'],
    text: 'Ask for quotes, like from movers or contractors. Accepting one still asks you.',
    forAssistant: 'Asking for a quote or an estimate. Accepting a quote is an obligation and asks first.',
  },
  {
    id: 'create-free-accounts', label: 'Create free accounts', starter: true, methods: ['GET', 'POST'], checkingSitesOnly: true,
    text: 'Sign you up for free accounts on sites that check agent IDs.',
    forAssistant: 'Creating a free account with no payment, trial that turns paid, or contract. Only on sites that check agent IDs; elsewhere the owner is asked first.',
  },
  {
    id: 'book-appointments', label: 'Book appointments', starter: false, methods: ['GET', 'POST'],
    text: 'Book free appointments, like a haircut or a viewing. Anything with a deposit or fee still asks you.',
    forAssistant: 'Booking an appointment that costs nothing to book and can be cancelled. Deposits, fees and cancellation charges count as money.',
  },
  {
    id: 'cancel-free-trials', label: 'Cancel free trials', starter: false, methods: ['GET', 'POST'],
    text: 'Cancel free trials before they start charging you.',
    forAssistant: 'Cancelling a free trial before it turns paid. Cancelling anything paid, or closing an account, is hard to undo and asks first.',
  },
];

export const purpose = (id: unknown) => PURPOSES.find((p) => p.id === id) ?? null;

/** What always asks the owner first, whatever the permissions say. 1–4 can only be allowed once; 5 can be added. */
export const EXCEPTIONS = [
  { n: 1, id: 'obligation', label: 'Paid plans, contracts or anything with obligations' },
  { n: 2, id: 'money', label: 'Money and financial accounts' },
  { n: 3, id: 'sensitive', label: 'Sensitive details' },
  { n: 4, id: 'irreversible', label: 'Anything hard to undo' },
  { n: 5, id: 'unclear', label: 'Anything that doesn’t clearly fit' },
] as const;
export type ExceptionId = (typeof EXCEPTIONS)[number]['id'];
export const exception = (id: ExceptionId) => EXCEPTIONS.find((e) => e.id === id)!;
