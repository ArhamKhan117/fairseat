// The Fairseat draw, recomputed in the browser with WebCrypto.
// A line-for-line port of packages/core/src/draw.ts (contracts/drops/SPEC.md, `draw`):
//   entries_hash = fold sha256(h || drop_key || quantity u32 LE), from 32 zero bytes
//   seed         = sha256(secret || block_hash || entries_hash)
//   score        = sha256(seed || drop_key), ranked ascending; allocate min(quantity, remaining) in rank order.
import { bytesToHex, hexToBytes, sha256, u32le } from './bytes';

export type DrawEntry = { dropKey: string; quantity: number };
export type RankedEntry = { rank: number; dropKey: string; quantity: number; allocated: number; score: string };

export async function entriesHash(entries: DrawEntry[]): Promise<string> {
    let h: Uint8Array = new Uint8Array(32);
    for (const e of entries) h = await sha256(h, hexToBytes(e.dropKey), u32le(e.quantity));
    return bytesToHex(h);
}

export async function seedOf(secret: string, blockHash: string, entriesHashHex: string): Promise<string> {
    return bytesToHex(await sha256(hexToBytes(secret), hexToBytes(blockHash), hexToBytes(entriesHashHex)));
}

export async function commitmentOf(secret: string): Promise<string> {
    return bytesToHex(await sha256(hexToBytes(secret)));
}

export async function rankAndAllocate(seed: string, entries: DrawEntry[], supply: number): Promise<RankedEntry[]> {
    const seedBytes = hexToBytes(seed);
    const scored = await Promise.all(entries.map(async (e) => ({ ...e, score: bytesToHex(await sha256(seedBytes, hexToBytes(e.dropKey))) })));
    scored.sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : 0));
    let remaining = supply;
    return scored.map((e, rank) => {
        const allocated = Math.min(e.quantity, remaining);
        remaining -= allocated;
        return { rank, dropKey: e.dropKey, quantity: e.quantity, allocated, score: e.score };
    });
}
