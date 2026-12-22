// Agent identity between Fairseat parties, built on the Concordium Agent Registry.
// A registered agent signs with the account registered as its agentWallet; the other side checks the signature against
// the registry entry (`agent_of`) and runs the hosted badge check. A copied badge without the wallet key fails.
import crypto from 'node:crypto';
import { AccountAddress, signMessage, verifyMessageSignature } from '@concordium/web-sdk';
import { grpc, isAlias, withNodeRetry } from './chain.js';
import { checkBadge, mcp } from './registry.js';
import { signerFor } from './tx.js';

export const AGENT_HEADER = 'x-fairseat-agent';
const MAX_SKEW_MS = 120_000;

export type AgentRecord = {
    tokenId: number;
    badge: string;
    owner: string;
    wallet: string;
    status: string;
    agentUri: string;
};

const agentCache = new Map<number, { at: number; rec: AgentRecord }>();
/** The registry entry of agent `tokenId` (cached for 30 s). */
export async function agentOf(tokenId: number): Promise<AgentRecord> {
    const hit = agentCache.get(tokenId);
    if (hit && Date.now() - hit.at < 30_000) return hit.rec;
    const a: any = await mcp('agent_of', { token_id: tokenId });
    if (!a || !a.token_address) throw new AgentAuthError('AGENT_NOT_REGISTERED', `agent ${tokenId} is not in the testnet registry`);
    const rec = { tokenId, badge: a.token_address, owner: a.owner_account, wallet: a.agent_wallet, status: a.status, agentUri: a.agent_uri };
    agentCache.set(tokenId, { at: Date.now(), rec });
    return rec;
}

const badgeCache = new Map<string, { at: number; ok: boolean; failed: string[] }>();
/** The hosted badge check with every check required (cached for 60 s). */
export async function badgeValid(badge: string) {
    const hit = badgeCache.get(badge);
    if (hit && Date.now() - hit.at < 60_000) return hit;
    const r: any = await checkBadge(badge);
    const failed = Object.entries(r?.checks ?? {})
        .filter(([, v]) => v === false)
        .map(([k]) => k);
    const res = { at: Date.now(), ok: r?.badge_valid === true && failed.length === 0, failed };
    badgeCache.set(badge, res);
    return res;
}

export class AgentAuthError extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
    }
}

const bodyHash = (body: string) => crypto.createHash('sha256').update(body).digest('hex');
/** The signed message binds the host too, so a request signed for one seller cannot be replayed at another on the same path. */
export const authMessage = (tokenId: number, ts: number, nonce: string, method: string, host: string, path: string, body: string) =>
    `fairseat/agent-auth/v2|${tokenId}|${ts}|${nonce}|${method.toUpperCase()}|${host.toLowerCase()}|${path}|${bodyHash(body)}`;

/** Header value proving the request comes from agent `tokenId`, signed with `role`'s account (its registered agentWallet). */
export async function agentAuthHeader(role: string, tokenId: number, method: string, host: string, path: string, body = '') {
    const { address, signer } = signerFor(role);
    const ts = Date.now();
    const nonce = crypto.randomBytes(12).toString('hex');
    const sig = await signMessage(address, authMessage(tokenId, ts, nonce, method, host, path, body), signer);
    return Buffer.from(JSON.stringify({ tokenId, ts, nonce, sig })).toString('base64url');
}

/** Where used nonces are kept. The default is memory; services pass a SQLite store so a restart does not reopen a replay window. */
export type NonceStore = { seen(key: string): boolean; add(key: string, at: number): void; prune(before: number): void };
const memoryNonces = new Map<string, number>();
let nonceStore: NonceStore = {
    seen: (k) => memoryNonces.has(k),
    add: (k, at) => void memoryNonces.set(k, at),
    prune: (before) => {
        for (const [k, at] of memoryNonces) if (at < before) memoryNonces.delete(k);
    },
};
export function setNonceStore(store: NonceStore) {
    nonceStore = store;
}

/**
 * Verifies an agent request: fresh timestamp, unused nonce, registry entry Active, valid badge, and a signature by the
 * agent's registered wallet over the method, host, path and body. Returns the registry record.
 */
export async function verifyAgentRequest(header: string | undefined, method: string, host: string, path: string, body = ''): Promise<AgentRecord> {
    if (!header) throw new AgentAuthError('NO_AGENT_SIGNATURE', 'request is not signed by a registered agent');
    let parsed: any;
    try {
        parsed = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    } catch {
        throw new AgentAuthError('BAD_AGENT_SIGNATURE', 'agent header is malformed');
    }
    const { tokenId, ts, nonce, sig } = parsed;
    if (!Number.isInteger(tokenId) || typeof nonce !== 'string' || !Number.isFinite(Number(ts)) || Math.abs(Date.now() - Number(ts)) > MAX_SKEW_MS) {
        throw new AgentAuthError('STALE_AGENT_SIGNATURE', 'agent signature is stale or malformed');
    }
    const key = `${tokenId}|${nonce}`;
    if (nonceStore.seen(key)) throw new AgentAuthError('REPLAYED_AGENT_SIGNATURE', 'agent signature was already used');
    const rec = await agentOf(tokenId);
    if (rec.status !== 'Active') throw new AgentAuthError('AGENT_NOT_ACTIVE', `agent ${tokenId} is ${rec.status}`);
    const badge = await badgeValid(rec.badge);
    if (!badge.ok) throw new AgentAuthError('BADGE_INVALID', `badge ${rec.badge} failed: ${badge.failed.join(', ') || 'badge_valid false'}`);
    const info = await withNodeRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(rec.wallet)));
    const ok = await verifyMessageSignature(authMessage(tokenId, Number(ts), nonce, method, host, path, body), sig, info).catch(() => false);
    if (!ok) throw new AgentAuthError('WRONG_AGENT_KEY', `signature is not from agent ${tokenId}'s registered wallet for ${host}`);
    if (nonceStore.seen(key)) throw new AgentAuthError('REPLAYED_AGENT_SIGNATURE', 'agent signature was already used');
    nonceStore.add(key, Date.now());
    nonceStore.prune(Date.now() - 2 * MAX_SKEW_MS);
    return rec;
}

/** The seller proof names the seller's own public host, so a relaying server at another address cannot reuse it. */
export const sellerProofMessage = (tokenId: number, host: string, challenge: string) => `fairseat/seller-proof/v2|${tokenId}|${host.toLowerCase()}|${challenge}`;

/** Seller side: sign a buyer's challenge with the seller agent's wallet, naming the seller's configured public host. */
export async function signChallenge(role: string, tokenId: number, challenge: string, publicUrl: string) {
    const { address, signer } = signerFor(role);
    const host = new URL(publicUrl).host.toLowerCase();
    return { tokenId, host, challenge, signature: await signMessage(address, sellerProofMessage(tokenId, host, challenge), signer) };
}

const isLocal = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);

/** The service endpoints a seller's card lists (the card's bytes are pinned in the registry and checked by the badge). */
export async function cardEndpoints(agentUri: string): Promise<string[]> {
    const card: any = await (await fetch(agentUri)).json();
    const ext = (card?.capabilities?.extensions ?? []).find((e: any) => /concordium-badge/.test(String(e?.uri ?? '')));
    const services = ext?.params?.services ?? {};
    return Object.values(services).filter((v): v is string => typeof v === 'string');
}

/**
 * Buyer side: the seller must be registered, Active and badge-valid; it must sign our fresh challenge with its agent wallet,
 * naming the host we dialled; and that host must be one its registry-pinned card lists (localhost is allowed for development).
 * A server that relays our challenge to the real seller fails, because the real seller signs its own host.
 */
export async function verifySeller(expectedTokenId: number, challenge: string, proof: { tokenId: number; host?: string; challenge: string; signature: any }, dialledUrl: string) {
    const dialled = new URL(dialledUrl).host.toLowerCase();
    if (proof.tokenId !== expectedTokenId) throw new AgentAuthError('WRONG_SELLER', `seller claims agent ${proof.tokenId}, expected ${expectedTokenId}`);
    if (proof.challenge !== challenge) throw new AgentAuthError('STALE_SELLER_PROOF', 'seller signed a different challenge');
    const rec = await agentOf(expectedTokenId);
    if (rec.status !== 'Active') throw new AgentAuthError('SELLER_NOT_ACTIVE', `seller agent is ${rec.status}`);
    const badge = await badgeValid(rec.badge);
    if (!badge.ok) throw new AgentAuthError('SELLER_BADGE_INVALID', `seller badge failed: ${badge.failed.join(', ')}`);
    const info = await withNodeRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(rec.wallet)));
    const ok = await verifyMessageSignature(sellerProofMessage(expectedTokenId, String(proof.host ?? ''), challenge), proof.signature, info).catch(() => false);
    if (!ok) throw new AgentAuthError('IMPOSTOR_SELLER', 'seller could not sign with the registered agent wallet');
    if (String(proof.host ?? '').toLowerCase() !== dialled) throw new AgentAuthError('RELAYED_SELLER_PROOF', `the proof names ${proof.host}, but we are talking to ${dialled}`);
    if (!isLocal(dialled)) {
        const listed = (await cardEndpoints(rec.agentUri)).map((u) => {
            try {
                return new URL(u.replace(/\{[^}]*\}/g, 'x')).host.toLowerCase();
            } catch {
                return '';
            }
        });
        if (!listed.includes(dialled)) throw new AgentAuthError('SELLER_NOT_IN_CARD', `${dialled} is not a service endpoint in agent ${expectedTokenId}'s pinned card`);
    }
    return rec;
}

/** True when `account` owns agent `tokenId` in the registry. */
export async function ownsAgent(account: string, tokenId: number) {
    return isAlias((await agentOf(tokenId)).owner, account);
}
