// HTTP clients for the Fairseat services. Every refusal carries a stable reason code ({ error, message });
// a service that cannot be reached becomes the code UNREACHABLE, so pages can always show a clear state.
import { config } from './config';
import { taggedReviver } from './json';
import type { Terms } from './terms';

export type ServiceName = 'attestor' | 'box office' | 'last-call seller' | 'draw service' | 'agent registry';

export class ApiError extends Error {
    constructor(
        readonly service: ServiceName,
        readonly code: string,
        message: string,
        readonly status = 0,
        readonly details?: unknown,
    ) {
        super(message);
    }
}

/** `code` is a staff or organiser access code, sent as a bearer token. */
type RequestOptions = { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number; reviveBigInts?: boolean; code?: string };

async function request<T>(service: ServiceName, base: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000);
    let res: Response;
    try {
        res = await fetch(`${base}${path}`, {
            method: opts.method ?? 'GET',
            headers: { ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }), ...(opts.code ? { authorization: `Bearer ${opts.code}` } : {}) },
            body: opts.body === undefined ? undefined : JSON.stringify(opts.body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
            signal: controller.signal,
        });
    } catch (e) {
        const aborted = (e as Error)?.name === 'AbortError';
        throw new ApiError(
            service,
            aborted ? 'TIMEOUT' : 'UNREACHABLE',
            aborted
                ? `The ${service} did not answer in time.`
                : `Could not reach the ${service} at ${base}. It may not be running, or it may not allow requests from this page's origin.`,
        );
    } finally {
        clearTimeout(timer);
    }
    const text = await res.text();
    let parsed: unknown;
    try {
        parsed = text ? JSON.parse(text, opts.reviveBigInts ? taggedReviver : undefined) : undefined;
    } catch {
        parsed = undefined;
    }
    if (!res.ok) {
        const body = (parsed ?? {}) as { error?: unknown; message?: unknown; details?: unknown };
        const code = typeof body.error === 'string' ? body.error : `HTTP_${res.status}`;
        const message = typeof body.message === 'string' ? body.message : text.slice(0, 300) || res.statusText;
        throw new ApiError(service, code, message, res.status, body.details);
    }
    if (parsed === undefined && text) throw new ApiError(service, 'BAD_RESPONSE', `The ${service} sent a response that is not JSON.`, res.status);
    return parsed as T;
}

/* ---------- Attestor ---------- */

export type Mandate = {
    v: number;
    fan: string;
    agent: string;
    agentToken: number;
    events: string[];
    maxTickets: number;
    maxSpend: { token: string; amount: string };
    expires: string;
};

export type EnrolmentStatus = 'awaiting-proof' | 'proved' | 'consented' | 'issued';

export type Enrolment = {
    id: string;
    status: EnrolmentStatus;
    agentToken: number;
    agentWallet: string;
    owner: string;
    mandate: Mandate;
    mandateHash: string;
    links: { request: string | null; audit: string | null; consent: string | null; fanPass: string | null };
    /** How the fan proved: from an account (Wallet for Web) or from the identity (Concordium ID App). */
    proofKind?: ProofKind | null;
};

export type ProofKind = 'account' | 'identity';

export type SetupStatus = 'awaiting-owner' | 'registering' | 'registered' | 'wallet-signed' | 'wallet-set' | 'done';
/** A fan registering their own agent (services/attestor/src/setup.ts). */
export type AgentSetup = {
    id: string;
    name: string;
    wallet: string;
    status: SetupStatus;
    owner: string | null;
    tokenId: number | null;
    badge: string | null;
    card: string | null;
    failed?: string[];
};
/** An Agent Registry update for the fan's wallet; absent while the registry has not caught up yet. */
export type RegistryCall = { index: string; subindex: string; receiveName: string; parameters: unknown; energy: string };

export type AttestorHealth = { ok: boolean; service: string; registry: string };

/** The consent response carries tagged-bigint JSON; it is parsed with the reviver so nonce and expiry stay BigInt. */
export type ConsentOffer = { tx: unknown; mandate: Mandate; mandateHash: string };

export const attestor = {
    setup: (id: string) => request<AgentSetup>('attestor', config.attestorUrl, `/setups/${encodeURIComponent(id)}`),
    setupStep: (id: string, step: 'register' | 'registered' | 'wallet' | 'card' | 'finish', body: unknown = {}) =>
        request<AgentSetup & { call?: RegistryCall }>('attestor', config.attestorUrl, `/setups/${encodeURIComponent(id)}/${step}`, { method: 'POST', body, timeoutMs: 60_000 }),
    health: () => request<AttestorHealth>('attestor', config.attestorUrl, '/health', { timeoutMs: 8_000 }),
    enrolment: (id: string) => request<Enrolment>('attestor', config.attestorUrl, `/enrolments/${encodeURIComponent(id)}`),
    /** `account` (default) asks for a proof from an account; `any` also accepts a proof from the identity (Concordium ID App). */
    request: (id: string, mode: 'account' | 'any' = 'account') =>
        request<{ request: unknown; vraTx: string; link: string }>('attestor', config.attestorUrl, `/enrolments/${encodeURIComponent(id)}/request`, {
            method: 'POST',
            body: { mode },
            timeoutMs: 120_000,
        }),
    presentation: (id: string, presentation: unknown) =>
        request<{ status: 'proved'; proofKind?: ProofKind; audit: string; fanIdPrefix: string }>('attestor', config.attestorUrl, `/enrolments/${encodeURIComponent(id)}/presentation`, {
            method: 'POST',
            body: { presentation },
            timeoutMs: 180_000,
        }),
    consent: (id: string) =>
        request<ConsentOffer>('attestor', config.attestorUrl, `/enrolments/${encodeURIComponent(id)}/consent`, {
            method: 'POST',
            body: {},
            timeoutMs: 60_000,
            reviveBigInts: true,
        }),
    /** Retries Fan Pass issuance for an enrolment whose consent is on chain but whose pass was not issued. */
    issue: (id: string) =>
        request<{ status: 'issued'; fanPass: string }>('attestor', config.attestorUrl, `/enrolments/${encodeURIComponent(id)}/issue`, {
            method: 'POST',
            body: {},
            timeoutMs: 180_000,
        }),
    confirmConsent: (id: string, txHash: string) =>
        request<{ status: 'issued'; consent: string; fanPass: string }>('attestor', config.attestorUrl, `/enrolments/${encodeURIComponent(id)}/consent/confirm`, {
            method: 'POST',
            body: { txHash },
            timeoutMs: 240_000,
        }),
};

/* ---------- Box office ---------- */

export type BoxOfficeHealth = { ok: boolean; service: string; agent: number; contract: string; payTo: string; operator?: string };

export type DropListing = { dropId: string; terms: Terms; chain: unknown; stats: unknown };

export type DoorChallenge = { challenge: string; statements: unknown; registry: string };

export type Admission = { admitted: true; event: string; tier: string; ticketNo: string; tx?: string | null };

/** One staff link as the organiser sees it; the access code itself is shown only once, when the link is made. */
export type StaffLink = { id: string; eventId: string; label: string; created: string; expires: string; admitted: number };

/** What a staffed door knows about its event at one seller. `waiting` admissions are decided but not on chain yet. */
export type DoorEvent = { event: Terms['event'] | null; drops: string[]; gate: string; expires: string; sold: number; admitted: number; waiting: number };

/** What a phone shows about its own ticket. */
export type PhoneTicket = { registry: string; dropId: string; ticketNo: string; tier: string; event: Terms['event']; state: string; admittedAt: string | null };

/** What the door learns about a challenge: still waiting, or the box office's verdict (also when the fan's agent submitted directly). */
export type DoorResult = { pending: true } | Admission | { admitted: false; error: string; message: string };

/** An entry as added on chain, in entry order: what the entries hash commits to. */
export type ListedEntry = { index: number; drop_key: string; quantity: number };

/** The box office and the last-call seller run the same service; each lists only its own drops. */
function sellerClient(service: ServiceName, base: string) {
    return {
        service,
        base,
        health: () => request<BoxOfficeHealth>(service, base, '/health', { timeoutMs: 8_000 }),
        drops: () => request<DropListing[]>(service, base, '/drops', { timeoutMs: 30_000 }),
        drop: (id: string) => request<DropListing>(service, base, `/drops/${encodeURIComponent(id)}`, { timeoutMs: 30_000 }),
        order: (id: string, from: number, limit: number) => request<unknown>(service, base, `/drops/${encodeURIComponent(id)}/order?from=${from}&limit=${limit}`, { timeoutMs: 30_000 }),
        entries: (id: string) => request<ListedEntry[]>(service, base, `/drops/${encodeURIComponent(id)}/entries`, { timeoutMs: 60_000 }),
        doorResult: (challenge: string) => request<DoorResult>(service, base, `/door/results/${encodeURIComponent(challenge)}`, { timeoutMs: 8_000 }),
        registerDrop: (dropId: string, terms: Terms) =>
            request<{ dropId: string; termsHash: string }>(service, base, '/drops', { method: 'POST', body: { dropId, terms }, timeoutMs: 60_000 }),
        doorChallenge: (dropId: string, code: string) => request<DoorChallenge>(service, base, '/challenges', { method: 'POST', body: { purpose: 'door', dropId }, code }),
        doorEvent: (code: string) => request<DoorEvent>(service, base, '/door/event', { code, timeoutMs: 30_000 }),
        scan: (pass: string, code: string) => request<Admission>(service, base, '/door/scan', { method: 'POST', body: { pass }, code, timeoutMs: 20_000 }),
        phoneTicket: (device: string) => request<PhoneTicket>(service, base, `/phone/${device}`),
        organiserSession: (message: string, signature: unknown) => request<{ code: string; expires: string }>(service, base, '/organiser/session', { method: 'POST', body: { message, signature } }),
        staff: (code: string) => request<StaffLink[]>(service, base, '/staff', { code }),
        inviteStaff: (code: string, eventId: string, label: string) => request<StaffLink & { code: string }>(service, base, '/staff', { method: 'POST', body: { eventId, label }, code }),
        withdrawStaff: (code: string, id: string) => request<{ revoked: string }>(service, base, `/staff/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: {}, code }),
        doorVerify: (dropId: string, challenge: string, presentation: string) =>
            request<Admission>(service, base, '/door/verify', { method: 'POST', body: { dropId, challenge, presentation }, timeoutMs: 180_000 }),
    };
}

export type SellerClient = ReturnType<typeof sellerClient>;

export const boxOffice = sellerClient('box office', config.boxOfficeUrl);

/** The organiser's second seller, which runs follow-on drops for seats a drop left unsold. */
export const lastCall = sellerClient('last-call seller', config.lastCallUrl);

/** The sellers by the letter a ticket pass or a staff link names them with. */
export const sellerByCode = { b: boxOffice, l: lastCall } as const;

/**
 * A drop from whichever seller lists it, with that seller's client. `known` (from a feed already loaded) goes straight
 * to that seller; otherwise the box office is asked first, then the last-call seller.
 */
export async function findDrop(id: string, known?: 'box office' | 'last call'): Promise<DropListing & { seller: SellerClient }> {
    if (known) {
        const seller = known === 'last call' ? lastCall : boxOffice;
        return { ...(await seller.drop(id)), seller };
    }
    try {
        return { ...(await boxOffice.drop(id)), seller: boxOffice };
    } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'UNKNOWN_DROP') throw e;
        try {
            return { ...(await lastCall.drop(id)), seller: lastCall };
        } catch (e2) {
            // Report the box office's refusal when the last-call seller does not list it either or cannot be reached.
            throw e2 instanceof ApiError && e2.code === 'UNKNOWN_DROP' ? e2 : e;
        }
    }
}

export type FanTicket = {
    holderKey: string;
    ticketNo: string;
    attributes: Record<string, unknown>;
    /** Valid, Admitted, Returned, Revoked or Cancelled; null if the chain could not be read. */
    state: string | null;
    /** None, Due or Refunded. */
    refund: string | null;
};

export type FanEntry = {
    dropId: string;
    event: { id: string; name: string; venue: string; starts: string; ends: string };
    agentToken: number;
    quantity: number;
    enterTx: string;
    /** The mandate the entry was made under, and whether the fan has revoked it from their account. */
    mandateHash?: string | null;
    mandateRevoked?: boolean;
    /** The contract's entry view (index, rank, allocated, bought, returned, open_reservation), or null. */
    entry: unknown;
    tickets: FanTicket[];
};

export type FanView = { account: string; entries: FanEntry[] };

export const fans = {
    /** The fan's own entries and tickets, for a message the fan's account signed within the last five minutes. */
    view: (account: string, message: string, signature: unknown) =>
        request<FanView>('box office', config.boxOfficeUrl, '/fans/view', { method: 'POST', body: { account, message, signature }, timeoutMs: 120_000 }),
};

/* ---------- Draw service ---------- */

export type DrawHealth = { ok: boolean; service: string };

export type DrawRecord = {
    commitment: string;
    drop_id: string | null;
    block_hash: string | null;
    block_height: string | null;
    reveal_tx: string | null;
    error: string | null;
    revealTx: string | null;
};

export const drawService = {
    health: () => request<DrawHealth>('draw service', config.drawUrl, '/health', { timeoutMs: 8_000 }),
    commit: () => request<{ commitment: string }>('draw service', config.drawUrl, '/commitments', { method: 'POST', body: {} }),
    bind: (commitment: string, dropId: string) =>
        request<{ dropId: string; commitment: string }>('draw service', config.drawUrl, `/commitments/${commitment}/drop`, { method: 'POST', body: { dropId }, timeoutMs: 60_000 }),
    drop: (dropId: string) => request<DrawRecord>('draw service', config.drawUrl, `/drops/${encodeURIComponent(dropId)}`),
};

/* ---------- Agent Registry (Concordium) ---------- */

export type BadgeVerdict = {
    token_id: number;
    token_address: string;
    agent_uri: string;
    http_status: number;
    card_sha256: string;
    on_chain: { owner_account: string; status: string; agent_uri: string; metadata_hash_hex: string } | null;
    checks: Record<string, boolean | string>;
    badge_valid: boolean;
    issues: unknown[];
    network: string;
    expected?: { chain: string; contracts: Record<string, string> };
};

/** The yes/no checks of a badge verdict (some entries, such as badge_embedding, are descriptive strings). */
export function badgeChecks(v: BadgeVerdict): { passed: number; total: number } {
    const bools = Object.values(v.checks).filter((c): c is boolean => typeof c === 'boolean');
    return { passed: bools.filter(Boolean).length, total: bools.length };
}

export const registry = {
    checkBadge: (badge: string) =>
        request<BadgeVerdict>('agent registry', config.registryApi, `/v1/check-badge/${encodeURIComponent(badge)}?network=testnet`, { timeoutMs: 30_000 }),
};

/** Reads an agent's wallet from its hosted Agent Card (the Concordium badge extension carries `agentWallet`). */
export async function agentWalletFromCard(cardUrl: string): Promise<string | undefined> {
    const card = await request<{ capabilities?: { extensions?: { params?: { agentWallet?: string } }[] } }>('agent registry', cardUrl, '', { timeoutMs: 15_000 });
    const caip = card.capabilities?.extensions?.find((x) => x.params?.agentWallet)?.params?.agentWallet;
    return caip?.split(':').pop();
}

/**
 * Tells "running but refusing this origin" apart from "not running": an opaque no-cors request succeeds
 * whenever the server answers at all.
 */
export async function probeReachable(url: string): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    try {
        await fetch(url, { mode: 'no-cors', signal: controller.signal });
        return true;
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
}
