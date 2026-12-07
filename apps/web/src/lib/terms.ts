// Drop terms, in exactly the `Terms` shape of services/box-office/src/server.ts.
// The terms hash anchored in createDrop is sha256 of JSON.stringify(terms), so key order matters:
// `buildTerms` writes every object literally in the box office's order.
import { sha256Hex, utf8 } from './bytes';

export type Terms = {
    v: 1;
    event: { id: string; name: string; venue: string; starts: string; ends: string };
    tier: string;
    price: { token: string; amount: string; decimals: number };
    supply: number;
    capPerFan: number;
    entry: { opens: string; closes: string };
    presale: { closes: string | null; rule: string };
    eligibility: { ageOver18: boolean; residence: string };
    reservationTtlSeconds: number;
    buyWindowSeconds?: number;
    payTo: string;
    sellerAgent: number;
    draw: { commitment: string; method: string };
};

export const DRAW_METHOD = 'sha256(secret|block|entries); rank by sha256(seed|dropKey) ascending; allocate in rank order';
export const RESIDENCE = 'NORDIC';
export const RESIDENCE_COUNTRIES = ['DK', 'SE', 'NO', 'FI', 'IS'];

export function buildTerms(t: Terms): Terms {
    return {
        v: 1,
        event: { id: t.event.id, name: t.event.name, venue: t.event.venue, starts: t.event.starts, ends: t.event.ends },
        tier: t.tier,
        price: { token: t.price.token, amount: t.price.amount, decimals: t.price.decimals },
        supply: t.supply,
        capPerFan: t.capPerFan,
        entry: { opens: t.entry.opens, closes: t.entry.closes },
        presale: { closes: t.presale.closes, rule: t.presale.rule },
        eligibility: { ageOver18: t.eligibility.ageOver18, residence: t.eligibility.residence },
        reservationTtlSeconds: t.reservationTtlSeconds,
        ...(t.buyWindowSeconds === undefined ? {} : { buyWindowSeconds: t.buyWindowSeconds }),
        payTo: t.payTo,
        sellerAgent: t.sellerAgent,
        draw: { commitment: t.draw.commitment, method: t.draw.method },
    };
}

export const termsHash = (terms: Terms) => sha256Hex(utf8(JSON.stringify(terms)));

/** Web3 ID string attributes (eventId, tier) are at most 31 bytes. */
export const byteLength = (s: string) => utf8(s).length;
