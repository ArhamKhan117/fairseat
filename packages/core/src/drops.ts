// Client for the Fairseat drops contract (contracts/drops/SPEC.md). Parameters use the schema JSON form.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, SITE } from './chain.js';
import { ContractClient } from './contract.js';
import { organiserSecret } from './v1.js';
import { deployments, issuerKey } from './web3id.js';

export const DROPS_CONTRACT = 'fairseat_drops';
export const TICKET_TYPE = 'FairseatTicket';
export const TICKET_SCHEMA_URL = `${SITE}/credentials/ticket-schema.json`;
export const TICKET_METADATA_URL = `${SITE}/credentials/ticket-metadata.json`;
const STATE = path.join(REPO_ROOT, 'internal', 'state', 'drops.json');

export type DropsState = { index: string; moduleRef: string; deployTx?: string; initTx?: string };
export const dropsStatePath = STATE;
/** Environment first, then this machine's deploy state, then the tracked deployments/testnet.json (so a fresh clone works). */
export function dropsState(): DropsState {
    if (process.env.FAIRSEAT_DROPS_CONTRACT) return { index: process.env.FAIRSEAT_DROPS_CONTRACT, moduleRef: process.env.FAIRSEAT_DROPS_MODULE ?? '' };
    if (fs.existsSync(STATE)) return JSON.parse(fs.readFileSync(STATE, 'utf8'));
    return deployments().drops;
}

/** The key that signs ticket attribute commitments; its public half is the contract's CIS-4 issuer key. */
export const ticketIssuerKey = () => issuerKey('FAIRSEAT_TICKET_ISSUER_SK', 'ticket-issuer.key.json');

/** Per-drop key: the contract never sees a fan id, so a fan cannot be linked across drops from chain data. */
export function dropKey(dropId: bigint | number | string, fanId: string) {
    return crypto.createHmac('sha256', organiserSecret()).update(`fairseat/drop-key/v1|${dropId}|${fanId}`).digest('hex');
}

export const sha256Hex = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');

/**
 * The bytes a ticket holder signs to return a ticket (contract version 3): "FAIRSEAT:RETURN" || index u64 LE ||
 * subindex u64 LE || holder id || revocation nonce u64 LE || valid_until in milliseconds u64 LE.
 */
export function returnMessage(contractIndex: bigint, holderId: string, revocationNonce: bigint, validUntilMs: bigint) {
    const u64 = (x: bigint) => {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(x);
        return b;
    };
    return Buffer.concat([Buffer.from('FAIRSEAT:RETURN'), u64(contractIndex), u64(0n), Buffer.from(holderId, 'hex'), u64(revocationNonce), u64(validUntilMs)]);
}

/** Reject codes of the drops contract: `-(index + 1)` of `ContractError` in contracts/drops/src/lib.rs. */
export const DropsError = {
    NotAuthorized: -8,
    WrongDropStatus: -31,
    OutsideEntryWindow: -32,
    EntryAlreadyExists: -33,
    TooManyEntries: -34,
    InvalidQuantity: -35,
    EntriesStillOpen: -36,
    EntryNotFound: -38,
    ReservationAlreadyOpen: -39,
    AllowanceExceeded: -40,
    EventEnded: -42,
    ReservationNotFound: -43,
    ReservationExpired: -45,
    PaymentAlreadyRecorded: -47,
    TicketNotFound: -49,
    WrongTicketState: -50,
    CredentialNotActive: -51,
    InvalidBuyWindow: -56,
    BuyWindowClosed: -57,
    BuyWindowOpen: -58,
    NothingToLapse: -59,
    RevealWindowOpen: -60,
    RevealDeadlinePassed: -61,
    InvalidDrawPage: -62,
    DrawOrderViolated: -63,
    NoRevokesPending: -64,
    ExpiredSignature: -12,
} as const;

/** Most keys one `drawPage` may rank (contract MAX_DRAW_PAGE). */
export const MAX_DRAW_PAGE = 400;

/** The draw must be revealed within this long after entries close; after it, anyone can void the drop (contract REVEAL_WINDOW). */
export const REVEAL_WINDOW_MS = 60 * 60_000;
/** A late payment, named with its drop: payment and refund hashes are scoped per organiser in the contract. */
export type PaymentRef = { drop_id: number; payment_hash: string };
export type RefundTarget = { Ticket: [string] } | { LatePayment: [PaymentRef] };

export type Timestamp = string; // RFC 3339
type Id = bigint | number | string;
const n = (x: Id) => Number(x); // u64 ids and amounts are JSON numbers in the schema form (all well below 2^53 here)

export type CreateDropParams = {
    operator: string;
    terms_hash: string;
    terms_url: string;
    token_id: string;
    token_decimals: number;
    price: Id;
    supply: number;
    cap_per_fan: number;
    entry_opens: Timestamp;
    entry_closes: Timestamp;
    presale_closes: { None: [] } | { Some: [Timestamp] };
    event_ends: Timestamp;
    reservation_ttl: string; // schema Duration, for example "10m"
    buy_window: string; // schema Duration: how long a winner (or a fan a seat moves to) has to buy before anyone can lapse it
    draw_commitment: string;
    ticket_metadata: { url: string; hash: { None: [] } };
};

export class DropsClient extends ContractClient {
    constructor(index?: bigint | number) {
        super(DROPS_CONTRACT, index ?? BigInt(dropsState().index));
    }

    createDrop(organiserRole: string, p: CreateDropParams) {
        return this.update(organiserRole, 'createDrop', { ...p, price: n(p.price) });
    }
    enter(operatorRole: string, p: { drop_id: Id; drop_key: string; quantity: number; proof_hash: string }) {
        return this.update(operatorRole, 'enter', { ...p, drop_id: n(p.drop_id) });
    }
    /** The reveal: stores the seed; the ranking follows in `drawPage` pages (version 3). */
    draw(role: string, p: { drop_id: Id; secret: string; block_hash: string }) {
        return this.update(role, 'draw', { ...p, drop_id: n(p.drop_id) });
    }
    /** Ranks the next keys of a revealed drop, in ascending score order (operator or organiser). */
    drawPage(role: string, p: { drop_id: Id; drop_keys: string[] }) {
        return this.update(role, 'drawPage', { ...p, drop_id: n(p.drop_id) });
    }
    /** Anyone: logs the next batch of CIS-4 Revoke events of a cancelled drop. */
    emitCancelRevokes(role: string, dropId: Id) {
        return this.update(role, 'emitCancelRevokes', n(dropId));
    }
    reserve(operatorRole: string, p: { drop_id: Id; drop_key: string; quantity: number }) {
        return this.update(operatorRole, 'reserve', { ...p, drop_id: n(p.drop_id) });
    }
    /**
     * Energy scales with the tickets. The tests measured about 3,000 + 1,000 per ticket (35,007 for 32), and testnet has run
     * above the test figures (a 1-ticket confirm ran out at 4,587 on version 1), so the limit keeps a wide margin.
     */
    confirm(operatorRole: string, p: { reservation_id: Id; payment_hash: string; holders: string[] }) {
        return this.update(operatorRole, 'confirm', { ...p, reservation_id: n(p.reservation_id) }, BigInt(8_000 + 1_200 * p.holders.length));
    }
    expire(role: string, reservationId: Id) {
        return this.update(role, 'expire', n(reservationId));
    }
    registerLatePayment(operatorRole: string, p: { reservation_id: Id; payment_hash: string }) {
        return this.update(operatorRole, 'registerLatePayment', { ...p, reservation_id: n(p.reservation_id) });
    }
    /** `valid_until` (RFC 3339) is signed with the return; see `returnMessage`. */
    returnTicket(role: string, p: { holder_id: string; valid_until: string; signature: string }) {
        return this.update(role, 'returnTicket', p);
    }
    admit(operatorRole: string, holderId: string) {
        return this.update(operatorRole, 'admit', { holder_id: holderId });
    }
    /** Logs one CIS-4 Revoke per valid ticket (about 2,400 + 61 per ticket measured), so energy scales with them. */
    cancelDrop(organiserRole: string, p: { drop_id: Id; reason: string }, validTickets: number) {
        return this.update(organiserRole, 'cancelDrop', { ...p, drop_id: n(p.drop_id) }, BigInt(6_000 + 100 * validTickets));
    }
    /** Anyone, once the draw is an hour overdue: cancels the drop and owes every refund. */
    voidUnrevealed(role: string, dropId: Id, validTickets = 0) {
        return this.update(role, 'voidUnrevealed', n(dropId), BigInt(6_000 + 100 * validTickets));
    }
    /** Anyone, once an entry's buy window has passed: its unbought seats go to the next fans in draw order (about 2,600 + 90 per seat). */
    lapse(role: string, p: { drop_id: Id; drop_key: string }, seats: number) {
        return this.update(role, 'lapse', { ...p, drop_id: n(p.drop_id) }, BigInt(6_000 + 150 * Math.max(1, seats)));
    }
    recordRefund(role: string, p: { target: RefundTarget; refund_hash: string }) {
        return this.update(role, 'recordRefund', p);
    }

    drop(dropId: Id) {
        return this.view('drop', n(dropId));
    }
    entry(dropId: Id, key: string) {
        return this.view('entry', { drop_id: n(dropId), drop_key: key });
    }
    reservation(id: Id) {
        return this.view('reservation', n(id));
    }
    ticket(holderId: string) {
        return this.view('ticket', holderId);
    }
    payment(dropId: Id, hash: string) {
        return this.view('payment', { drop_id: n(dropId), payment_hash: hash });
    }
    /** Entries in the order they were added: `(index, drop_key, quantity)`, at most 1,000 per call. */
    entries(dropId: Id, from = 0, limit = 1_000) {
        return this.view('entries', { drop_id: n(dropId), from_index: from, limit });
    }
    drawOrder(dropId: Id, from = 0, limit = 50) {
        return this.view('drawOrder', { drop_id: n(dropId), from_rank: from, limit });
    }
    stats(dropId: Id) {
        return this.view('stats', n(dropId));
    }
    credentialStatus(holderId: string) {
        return this.view('credentialStatus', holderId);
    }
}
