// Creating a drop from the organiser console, as resumable steps:
// commitment (draw service) -> terms and hash -> dry run -> wallet signs createDrop -> finalization and drop id
// -> terms registered at the box office -> commitment bound at the draw service.
// The pending creation is kept in localStorage before the wallet prompt, so a drop that exists on chain is never
// left unlisted because the tab closed.
import type { Terms } from './terms';

export type CreateDropParams = {
    operator: string;
    terms_hash: string;
    terms_url: string;
    token_id: string;
    token_decimals: number;
    /** u64 in atomic units. The schema serializer only accepts a JSON number for u64 ("JSON number required"). */
    price: number;
    supply: number;
    cap_per_fan: number;
    entry_opens: string;
    entry_closes: string;
    presale_closes: { None: [] } | { Some: [string] };
    event_ends: string;
    reservation_ttl: string;
    buy_window: string;
    draw_commitment: string;
    ticket_metadata: { url: string; hash: { None: [] } };
};

export type PendingDrop = {
    v: 1;
    startedAt: string;
    contract: { index: string; subindex: string };
    organiser: string;
    terms: Terms;
    termsHash: string;
    params: CreateDropParams;
    predictedDropId?: string;
    energy?: string;
    txHash?: string;
    finalized?: boolean;
    dropId?: string;
    registered?: boolean;
    bound?: boolean;
};

const KEY = 'fairseat.organiser.pendingDrop.v1';

export function loadPending(): PendingDrop | undefined {
    try {
        const raw = localStorage.getItem(KEY);
        if (!raw) return undefined;
        const p = JSON.parse(raw) as PendingDrop;
        return p && p.v === 1 && p.terms && p.params ? p : undefined;
    } catch {
        return undefined;
    }
}

export function savePending(p: PendingDrop | undefined) {
    try {
        if (p) localStorage.setItem(KEY, JSON.stringify(p));
        else localStorage.removeItem(KEY);
    } catch {
        /* storage unavailable: the flow still works in this tab */
    }
}
