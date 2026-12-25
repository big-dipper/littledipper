import { config, VERSION } from './config.js';
import { ctx } from './ctx.js';
import { fingerprint, nodeIdFromPublicKey, randomToken, sha256 } from './crypto.js';
import { loadKeystore, newKeystore, saveKeystore } from './keystore.js';
import type { Doc } from './store/index.js';

export type NodeDoc = Doc & {
  type: 'node';
  /** When this node was last restored from a backup: assistants connected before it need reconnecting (their sign-in moved on). */
  restoredAt?: string;
  claimed: boolean;
  claimTokenHash: string | null;
  claimTokenExpiresAt: string | null;
  claimMode?: 'claim' | 'transfer';
  ownerId: string | null;
  addresses: { host: string; domain: string | null; domainStatus: 'none' | 'pending' | 'active' };
  signingKey: { alg: 'ed25519'; publicKey: string; privateKeyRef: string };
  keyHistory: { publicKey: string; retiredAt: string; successorSignature: string }[];
  addressHistory: { address: string; from: string; to: string | null }[];
  version: string;
  hosting: { provider: string; region: string };
  publicViews?: { day: string; count: number };
  lastBackupAt?: string | null;
  /** When a backup last reached the owner's own device (downloaded, or saved to their chosen folder). */
  lastDeviceCopyAt?: string | null;
  lastDeviceCopyVia?: 'download' | 'folder' | null;
  /** Sealed copies at a second company, on nodes Big Dipper hosts (see offsite.ts). */
  offsite?: import('./offsite.js').OffsiteState;
  /** The hosting plan, on nodes Big Dipper hosts (see billing.ts). */
  billing?: import('./billing.js').BillingState;
  /** Email in, on nodes Big Dipper hosts at a short address (see emailIn.ts). */
  emailIn?: import('./emailIn.js').EmailInState;
  /** Verify my identity: Big Dipper's signed statement and the values behind it (see verification.ts). */
  verification?: import('./verification.js').VerificationState;
  /** When the owner last saved a recovery kit. Without one, no backup can be restored anywhere else. */
  recoveryKitSavedAt?: string | null;
  blockedNodeIds?: string[];
  /** Big Dipper services the owner chose (saved even before Big Dipper exists). */
  bigDipper?: { services: string[]; settings: Record<string, string>; updatedAt: string };
  /** One-time migrations already applied (see migrate.ts). */
  migrations?: string[];
  createdAt: string;
  claimedAt: string | null;
};

export const CLAIM_TTL_MS = 60 * 60 * 1000;
/** A claim token set by the installer (LD_CLAIM_TOKEN) lasts until the node is claimed; renewed at each boot. */
export const PRESET_CLAIM_TTL_MS = 365 * 24 * 3600_000;

export async function getNode(): Promise<NodeDoc> {
  const n = await ctx.store.findOne<NodeDoc>('nodes', { type: 'node' });
  if (!n) throw new Error('node not initialised');
  return n;
}

const originOf = (addr: string) => (/^https?:\/\//.test(addr) ? addr : `https://${addr}`).replace(/\/+$/, '');

/** The address people should use right now: a verified custom domain, else the host address. */
export function canonicalUrl(n: NodeDoc): string {
  return n.addresses.domain && n.addresses.domainStatus === 'active' ? originOf(n.addresses.domain) : n.addresses.host;
}

/** Display form without scheme: "maya-ld.onrender.com". */
export const displayAddr = (url: string) => url.replace(/^https?:\/\//, '');

/**
 * What this release's software can do, advertised in its descriptor. It never describes the owner's data:
 * every node on the same release lists the same names. What a contact may see is a grant, not a capability.
 * Additive only: a capability is never withdrawn (docs/COMPATIBILITY.md VII). Meanings are listed there too.
 */
export const CAPABILITIES = [
  'records', 'records.history', 'records.provenance', 'parts.datetime',
  'calendar', 'calendar.share',
  'documents', 'documents.share-links', 'copies', 'messages',
  'address-change', 'backups.device', 'recovery-kit', 'restore',
  'mcp', 'assistants', 'oauth', 'ai.chat', 'imports.contacts',
] as const;

export function descriptor(n: NodeDoc, displayName: string | null, connectRequests: string) {
  const base = canonicalUrl(n);
  return {
    kind: 'node' as const,
    nodeId: n._id,
    version: n.version,
    signingKey: n.signingKey.publicKey,
    signingKeyFingerprint: fingerprint(n.signingKey.publicKey),
    displayName,
    address: base,
    addresses: [n.addresses.host, ...(n.addresses.domain && n.addresses.domainStatus === 'active' ? [originOf(n.addresses.domain)] : [])],
    profile: `${base}/`,
    api: `${base}/api`,
    federation: `${base}/peer`,
    mcp: `${base}/api/mcp`,
    connectRequests,
    claimed: n.claimed,
    // Lets the page that made the setup code (Big Dipper) see this is the node it was made for, without revealing
    // it: a hash of the code's hash. Only while unclaimed; gone the moment the node has an owner.
    ...(!n.claimed && n.claimTokenHash && n.claimMode !== 'transfer' ? { setupCheck: sha256(`ld-setup-check:${n.claimTokenHash}`) } : {}),
    capabilities: [...CAPABILITIES],
  };
}

/** Issue a fresh claim link. Invalidates any earlier one. */
export async function issueClaimLink(mode: 'claim' | 'transfer' = 'claim', token?: string, ttlMs?: number): Promise<{ url: string; expiresAt: string }> {
  const n = await getNode();
  const t = token || 'ct_' + randomToken(18);
  const expiresAt = new Date(Date.now() + (ttlMs ?? (mode === 'transfer' ? 24 * 3600_000 : CLAIM_TTL_MS))).toISOString();
  await ctx.store.update('nodes', n._id, { claimTokenHash: sha256(t), claimTokenExpiresAt: expiresAt, claimMode: mode });
  return { url: `${canonicalUrl(n)}/claim?token=${t}`, expiresAt };
}

export async function checkClaimToken(token: string): Promise<NodeDoc | null> {
  const n = await getNode();
  if (!n.claimTokenHash || !n.claimTokenExpiresAt) return null;
  if (new Date(n.claimTokenExpiresAt).getTime() < Date.now()) return null;
  return sha256(token) === n.claimTokenHash ? n : null;
}

/** CLI: load the existing identity without touching addresses (the CLI's env may differ from the server's). */
export async function attachNode() {
  const ks = await loadKeystore(ctx.store);
  const n = await ctx.store.findOne<NodeDoc>('nodes', { type: 'node' });
  if (!ks || !n) throw new Error('No Little Dipper here yet. Start the server once first (it creates the identity), with the same LD_DATA_DIR.');
  ctx.keys = ks;
  return n;
}

/**
 * Bring the node's record in line with where it is running now: this release's version and this
 * host's address (kept in the address history). Returns the old address if it moved, so the
 * caller can tell connections. Used on every boot and after a node is restored onto a new server.
 */
export async function reconcileHost(n: NodeDoc, opts: { hosting?: boolean } = {}): Promise<string | null> {
  const now = new Date().toISOString();
  const patch: Partial<NodeDoc> = {};
  if (n.version !== VERSION) patch.version = VERSION;
  if (opts.hosting) patch.hosting = { provider: config.hosting.provider, region: config.hosting.region };
  let moved: string | null = null;
  if (n.addresses.host !== config.hostUrl) {
    moved = n.addresses.host;
    patch.addresses = { ...n.addresses, host: config.hostUrl };
    patch.addressHistory = [...n.addressHistory.map((h) => (h.to ? h : { ...h, to: now })), { address: config.hostUrl, from: now, to: null }];
  }
  if (Object.keys(patch).length) await ctx.store.update('nodes', n._id, patch);
  return moved;
}

/** First boot: create the permanent identity. Every boot: reconcile the host address. */
export async function bootNode(log: (msg: string) => void) {
  let ks = await loadKeystore(ctx.store);
  let n = await ctx.store.findOne<NodeDoc>('nodes', { type: 'node' });
  if (!ks) {
    if (n) throw new Error('Keystore missing but the database already has a node. Restore your recovery kit (little-dipper restore-kit <file>) or point LD_DATA_DIR at the original data.');
    ks = newKeystore();
    await saveKeystore(ctx.store, ks);
  }
  ctx.keys = ks;
  const nodeId = nodeIdFromPublicKey(ks.signing.publicKey);
  const now = new Date().toISOString();
  if (!n) {
    n = {
      _id: nodeId, type: 'node', claimed: false, claimTokenHash: null, claimTokenExpiresAt: null, ownerId: null,
      addresses: { host: config.hostUrl, domain: null, domainStatus: 'none' },
      signingKey: { alg: 'ed25519', publicKey: ks.signing.publicKey, privateKeyRef: 'keystore://node/signing' },
      keyHistory: [], addressHistory: [{ address: config.hostUrl, from: now, to: null }],
      version: VERSION, hosting: { provider: config.hosting.provider, region: config.hosting.region },
      createdAt: now, claimedAt: null,
    } satisfies NodeDoc;
    await ctx.store.insert('nodes', n);
    log(`Created permanent identity ${nodeId}`);
  } else if (n._id !== nodeId) {
    throw new Error(`Keystore (${nodeId}) does not match this database (${n._id}).`);
  }
  const moved = await reconcileHost(n);

  if (!n.claimed) {
    // An installer may pre-generate the token (Railway's secret(), Render's generateValue) and open /claim?token=… itself.
    // Only someone who can see the host's variables knows it, the same proof as reading the logs, so it works until
    // the node is claimed: an owner who deploys today and comes back next week isn't locked out.
    const envToken = process.env.LD_CLAIM_TOKEN?.trim();
    const valid = n.claimTokenExpiresAt && new Date(n.claimTokenExpiresAt).getTime() > Date.now();
    if (envToken && envToken.length < 16) log('LD_CLAIM_TOKEN is too short to be safe (16+ characters), so it was ignored.');
    if (envToken && envToken.length >= 16) {
      if (n.claimTokenHash !== sha256(envToken) || !valid) await issueClaimLink('claim', envToken, PRESET_CLAIM_TTL_MS);
      log(`Claim this node: ${canonicalUrl(n)}/claim?token=${envToken}  (or paste LD_CLAIM_TOKEN on the setup page)`);
    } else if (!valid) {
      const { url } = await issueClaimLink();
      log(`Claim this node: ${url}`);
    } else {
      log('Not claimed yet. A claim link is still valid; run `little-dipper claim-link` for a fresh one.');
    }
  }
  return { moved };
}
