// Tolerant readers for the drops contract's schema JSON (contracts/drops/SPEC.md), as the box office relays it.
// Options arrive as {Some:[x]} or {None:[]}, enums as {Open:[]} or "Open", and rows as tuples or objects,
// so every field is optional and pages show "not available yet" rather than guessing.

type Json = unknown;

const isObject = (v: Json): v is Record<string, Json> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Unwraps schema Option JSON: {Some:[x]} -> x, {None:[]} -> undefined. */
export function unwrap(v: Json): Json {
    if (isObject(v)) {
        const keys = Object.keys(v);
        if (keys.length === 1 && keys[0] === 'Some') return unwrap(Array.isArray(v.Some) ? v.Some[0] : v.Some);
        if (keys.length === 1 && keys[0] === 'None') return undefined;
    }
    return v;
}

/** The variant name of a schema enum: "Open" or {Open:[]} -> "Open". */
export function enumTag(v: Json): string | undefined {
    const u = unwrap(v);
    if (typeof u === 'string') return u;
    if (isObject(u)) return Object.keys(u)[0];
    return undefined;
}

/** First present value among dotted paths, unwrapping options on the way. */
export function pick(obj: Json, ...paths: string[]): Json {
    for (const path of paths) {
        let cur: Json = unwrap(obj);
        for (const part of path.split('.')) {
            cur = isObject(cur) ? unwrap(cur[part]) : undefined;
            if (cur === undefined || cur === null) break;
        }
        if (cur !== undefined && cur !== null) return cur;
    }
    return undefined;
}

const str = (v: Json): string | undefined => (v === undefined || v === null ? undefined : typeof v === 'object' ? undefined : String(v));
const num = (v: Json): number | undefined => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    return Number.isFinite(n) ? n : undefined;
};
const hex = (v: Json): string | undefined => {
    const s = str(v);
    return s && /^[0-9a-fA-F]+$/.test(s) ? s.toLowerCase() : undefined;
};
/** Account addresses may arrive as a string or as {Account:[addr]}. */
const address = (v: Json): string | undefined => {
    const u = unwrap(v);
    if (typeof u === 'string') return u;
    if (isObject(u) && Array.isArray(u.Account)) return str(u.Account[0]);
    return undefined;
};

export type ChainDrop = {
    status?: string;
    organiser?: string;
    operator?: string;
    termsHash?: string;
    termsUrl?: string;
    supply?: number;
    capPerFan?: number;
    entryOpens?: string;
    entryCloses?: string;
    eventEnds?: string;
    drawCommitment?: string;
    secret?: string;
    blockHash?: string;
    entriesHash?: string;
    seed?: string;
    entryCount?: number;
    allocatedTotal?: number;
    ticketsReturned?: number;
    /** Version 3: entries ranked so far by `drawPage` (equals the entry count once Drawn). */
    ranked?: number;
    /** Seats released by `lapse` after a winner's buy window passed (version 2 of the contract). */
    seatsLapsed?: number;
    /** Version 2: who cancelled (Organiser, or Unrevealed when anyone voided an overdue draw) and in which phase. */
    cancellation?: { kind?: string; phase?: string; at?: string; reason?: string };
};

export function normaliseDrop(raw: Json): ChainDrop {
    if (!raw) return {};
    return {
        status: enumTag(pick(raw, 'status', 'state')),
        organiser: address(pick(raw, 'organiser', 'organizer')),
        operator: address(pick(raw, 'operator')),
        termsHash: hex(pick(raw, 'terms_hash')),
        termsUrl: str(pick(raw, 'terms_url')),
        supply: num(pick(raw, 'supply')),
        capPerFan: num(pick(raw, 'cap_per_fan')),
        entryOpens: str(pick(raw, 'entry_opens')),
        entryCloses: str(pick(raw, 'entry_closes')),
        eventEnds: str(pick(raw, 'event_ends')),
        drawCommitment: hex(pick(raw, 'draw_commitment', 'commitment')),
        secret: hex(pick(raw, 'secret', 'draw.secret', 'reveal.secret', 'draw_secret', 'revealed_secret')),
        blockHash: hex(pick(raw, 'block_hash', 'draw.block_hash', 'reveal.block_hash', 'draw_block_hash')),
        entriesHash: hex(pick(raw, 'entries_hash', 'draw.entries_hash', 'reveal.entries_hash')),
        seed: hex(pick(raw, 'seed', 'draw.seed', 'reveal.seed', 'draw_seed')),
        entryCount: num(pick(raw, 'entry_count', 'entries')),
        ranked: num(pick(raw, 'ranked')),
        allocatedTotal: num(pick(raw, 'allocated_total', 'draw.allocated_total', 'allocated')),
        ticketsReturned: num(pick(raw, 'tickets_returned')),
        seatsLapsed: num(pick(raw, 'seats_lapsed')),
        cancellation: (() => {
            const c = unwrap(pick(raw, 'cancellation')) as any;
            if (!c || typeof c !== 'object' || !('phase' in c)) return undefined;
            return { kind: enumTag(c.kind), phase: enumTag(c.phase), at: str(c.at), reason: str(c.reason) };
        })(),
    };
}

export type DropStats = {
    entries?: number;
    allocated?: number;
    reserved?: number;
    sold?: number;
    unsold?: number;
    refundsDue?: number;
    refundsRecorded?: number;
};

/** `stats(drop_id)`: (entries, allocated, reserved, sold, unsold, refunds due, refunds recorded), as a struct or a tuple. */
export function normaliseStats(raw: Json): DropStats {
    const u = unwrap(raw);
    if (Array.isArray(u)) {
        const [entries, allocated, reserved, sold, unsold, refundsDue, refundsRecorded] = u.map(num);
        return { entries, allocated, reserved, sold, unsold, refundsDue, refundsRecorded };
    }
    if (!isObject(u)) return {};
    return {
        entries: num(pick(u, 'entries', 'entry_count')),
        allocated: num(pick(u, 'allocated')),
        reserved: num(pick(u, 'reserved')),
        sold: num(pick(u, 'sold')),
        unsold: num(pick(u, 'unsold')),
        refundsDue: num(pick(u, 'refunds_due')),
        refundsRecorded: num(pick(u, 'refunds_recorded')),
    };
}

export type OrderRow = { rank: number; dropKey: string; quantity: number; allocated: number; bought: number };

/** `drawOrder(drop_id, from_rank, limit)` rows: (rank, drop_key, quantity, allocated, bought). */
export function normaliseOrder(raw: Json): OrderRow[] {
    let rows = unwrap(raw);
    if (isObject(rows)) rows = pick(rows, 'entries', 'order', 'rows');
    if (!Array.isArray(rows)) return [];
    const out: OrderRow[] = [];
    for (const r of rows) {
        const row = unwrap(r);
        const [rank, dropKey, quantity, allocated, bought] = Array.isArray(row)
            ? [num(row[0]), hex(row[1]), num(row[2]), num(row[3]), num(row[4])]
            : [num(pick(row, 'rank')), hex(pick(row, 'drop_key', 'dropKey')), num(pick(row, 'quantity')), num(pick(row, 'allocated')), num(pick(row, 'bought'))];
        if (rank === undefined || !dropKey || quantity === undefined) continue;
        out.push({ rank, dropKey, quantity, allocated: allocated ?? 0, bought: bought ?? 0 });
    }
    return out;
}

/** Drop status as the fan sees it: the contract status refined by the entry window. */
export function dropPhase(chain: ChainDrop, entryOpens: string, entryCloses: string, now = Date.now()) {
    const s = chain.status?.toLowerCase();
    if (s === 'cancelled' || s === 'canceled') return { key: 'cancelled', label: 'Cancelled', tone: 'bad' } as const;
    if (s === 'drawn') return { key: 'drawn', label: 'Drawn', tone: 'ok' } as const;
    if (s === 'drawing') return { key: 'drawing', label: 'Ranking the draw', tone: 'warn' } as const;
    const opens = Date.parse(entryOpens);
    const closes = Date.parse(entryCloses);
    if (Number.isFinite(opens) && now < opens) return { key: 'upcoming', label: 'Opens soon', tone: 'info' } as const;
    if (Number.isFinite(closes) && now < closes) return { key: 'open', label: 'Entries open', tone: 'ok' } as const;
    if (s === 'open') return { key: 'closed', label: 'Entries closed, draw pending', tone: 'warn' } as const;
    return { key: 'unknown', label: chain.status ?? 'Status not available', tone: 'neutral' } as const;
}
