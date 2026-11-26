// The draw, as the contract computes it (contracts/drops/SPEC.md), so anyone can recompute it from public data.
import crypto from 'node:crypto';
import { BlockHash } from '@concordium/web-sdk';
import { grpc, withNodeRetry } from './chain.js';

const sha = (...parts: Buffer[]) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const u32le = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
};

/** entries_hash after appending entries in order, starting from 32 zero bytes. */
export function entriesHash(entries: { dropKey: string; quantity: number }[]) {
    let h: Buffer = Buffer.alloc(32);
    for (const e of entries) h = sha(h, Buffer.from(e.dropKey, 'hex'), u32le(e.quantity));
    return h.toString('hex');
}

export function seedOf(secret: string, blockHash: string, entriesHashHex: string) {
    return sha(Buffer.from(secret, 'hex'), Buffer.from(blockHash, 'hex'), Buffer.from(entriesHashHex, 'hex')).toString('hex');
}

/** Ranks entries by sha256(seed || dropKey) ascending and allocates up to `supply` in rank order. */
export function rankAndAllocate(seed: string, entries: { dropKey: string; quantity: number }[], supply: number) {
    const ranked = entries
        .map((e) => ({ ...e, score: sha(Buffer.from(seed, 'hex'), Buffer.from(e.dropKey, 'hex')).toString('hex') }))
        .sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : 0));
    let remaining = supply;
    return ranked.map((e, rank) => {
        const allocated = Math.min(e.quantity, remaining);
        remaining -= allocated;
        return { rank, dropKey: e.dropKey, quantity: e.quantity, allocated, score: e.score };
    });
}

/** The first finalized block whose slot time is strictly after `afterMs`, or undefined if none is finalized yet. */
export async function firstFinalizedBlockAfter(afterMs: number): Promise<{ hash: string; height: bigint; time: Date } | undefined> {
    const status = await withNodeRetry(() => grpc().getConsensusStatus());
    let hi = BigInt(status.lastFinalizedBlockHeight);
    const timeAt = async (h: bigint) => {
        const [hash] = await withNodeRetry(() => grpc().getBlocksAtHeight(h));
        const info = await withNodeRetry(() => grpc().getBlockInfo(hash));
        return { hash: BlockHash.toHexString(hash), height: h, time: info.blockSlotTime };
    };
    const last = await timeAt(hi);
    if (last.time.getTime() <= afterMs) return undefined;
    // Blocks come every few seconds; search back at most a day of blocks.
    let lo = hi > 50_000n ? hi - 50_000n : 0n;
    if ((await timeAt(lo)).time.getTime() > afterMs) return timeAt(lo);
    while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n;
        if ((await timeAt(mid)).time.getTime() > afterMs) hi = mid;
        else lo = mid;
    }
    return timeAt(hi);
}
