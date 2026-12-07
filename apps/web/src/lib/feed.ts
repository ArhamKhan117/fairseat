// The public feed both sellers serve: every listed drop with its terms, chain state and stats, and the health of
// each service. The landing page and the dashboard overview read only this, so every figure they show comes from
// the box office, the last-call seller or the chain through them.
import { attestor, boxOffice, drawService, lastCall, type DropListing } from './api';
import { normaliseDrop, normaliseStats, type ChainDrop, type DropStats } from './normalise';
import type { Terms } from './terms';

export type Seller = 'box office' | 'last call';

export type FeedDrop = { id: number; seller: Seller; terms: Terms; chain: ChainDrop; stats: DropStats; listing: DropListing };

export type Feed = { drops: FeedDrop[]; failed: { seller: Seller; error: unknown }[] };

export async function loadDrops(): Promise<Feed> {
    const sources: [Seller, () => Promise<DropListing[]>][] = [
        ['box office', boxOffice.drops],
        ['last call', lastCall.drops],
    ];
    const settled = await Promise.allSettled(sources.map(([, fn]) => fn()));
    const drops: FeedDrop[] = [];
    const failed: Feed['failed'] = [];
    settled.forEach((r, i) => {
        const seller = sources[i]![0];
        if (r.status === 'rejected') return failed.push({ seller, error: r.reason });
        for (const listing of r.value) {
            drops.push({ id: Number(listing.dropId), seller, terms: listing.terms, chain: normaliseDrop(listing.chain), stats: normaliseStats(listing.stats), listing });
        }
    });
    drops.sort((a, b) => a.id - b.id);
    return { drops, failed };
}

export type ServiceHealth = { name: string; ok: boolean };

export async function loadHealth(): Promise<ServiceHealth[]> {
    const checks: [string, () => Promise<unknown>][] = [
        ['Box office', boxOffice.health],
        ['Last-call seller', lastCall.health],
        ['Attestor', attestor.health],
        ['Draw service', drawService.health],
    ];
    const settled = await Promise.allSettled(checks.map(([, fn]) => fn()));
    return settled.map((r, i) => ({ name: checks[i]![0], ok: r.status === 'fulfilled' }));
}

export type Totals = { drops: number; seats: number; sold: number; entries: number; refundsRecorded: number; refundsDue: number; drawn: number };

/** A scale-test drop (event id SCALE-TEST): its entries are random keys from scripts/checks/scale-draw.ts, not fans. */
export const isSynthetic = (d: FeedDrop) => d.terms.event.id === 'SCALE-TEST';

export function totals(drops: FeedDrop[]): Totals {
    const t: Totals = { drops: 0, seats: 0, sold: 0, entries: 0, refundsRecorded: 0, refundsDue: 0, drawn: 0 };
    for (const d of drops) {
        // Scale-test drops hold synthetic entries (random keys, not fans), so they stay out of the totals.
        if (isSynthetic(d)) continue;
        t.drops += 1;
        t.seats += d.terms.supply ?? 0;
        t.sold += d.stats.sold ?? 0;
        t.entries += d.stats.entries ?? 0;
        t.refundsRecorded += d.stats.refundsRecorded ?? 0;
        t.refundsDue += d.stats.refundsDue ?? 0;
        if (d.chain.status === 'Drawn') t.drawn += 1;
    }
    return t;
}

/** The most recent drop whose draw has been revealed, for showing its seed. */
export const latestDrawn = (drops: FeedDrop[]) => [...drops].reverse().find((d) => d.chain.seed);
