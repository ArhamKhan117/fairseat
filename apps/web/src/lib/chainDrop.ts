// A drop as the drops contract itself reports it, read in the browser from a testnet node: the drop, its counters, the
// entries in the order they were added and the draw order. The public drop page builds its checks from these, so a
// seller cannot feed it a self-consistent but false story; only the published terms come from the seller, and their hash
// is checked against the one anchored on chain.
import { dropsSchema, viewContract } from './chain';
import type { ContractIndex } from './config';
import { normaliseOrder, type OrderRow } from './normalise';

export type ChainDropData = { drop: unknown; stats: unknown; entries: { index: number; dropKey: string; quantity: number }[]; order: OrderRow[] };

const MAX_ENTRIES_READ = 2_000; // the page shows and recomputes up to this many entries in the browser

export async function loadChainDrop(contract: ContractIndex, dropId: string): Promise<ChainDropData> {
    const schema = await dropsSchema(contract);
    const view = async (entrypoint: string, params: unknown) => {
        const r = await viewContract(contract, schema, entrypoint, params);
        if (!r.ok) throw new Error(`${entrypoint} view rejected (${r.rejectReason ?? r.reason})`);
        return r.value;
    };
    const id = Number(dropId);
    const [drop, stats] = await Promise.all([view('drop', id), view('stats', id)]);
    const d = drop as { entry_count?: number | string; draw?: unknown; ranked?: number | string };
    const count = Math.min(Number(d.entry_count ?? 0), MAX_ENTRIES_READ);
    const entries: ChainDropData['entries'] = [];
    for (let from = 0; from < count; from += 1_000) {
        const page = (await view('entries', { drop_id: id, from_index: from, limit: 1_000 })) as { index: number | string; drop_key: string; quantity: number | string }[];
        entries.push(...page.map((e) => ({ index: Number(e.index), dropKey: String(e.drop_key).toLowerCase(), quantity: Number(e.quantity) })));
    }
    const revealed = !!(d.draw && JSON.stringify(d.draw) !== '{"None":[]}');
    const order: OrderRow[] = [];
    if (revealed) {
        const ranked = Math.min(Number(d.ranked ?? count), MAX_ENTRIES_READ);
        for (let from = 0; from < ranked; from += 100) order.push(...normaliseOrder(await view('drawOrder', { drop_id: id, from_rank: from, limit: 100 })));
    }
    return { drop, stats, entries, order: order.sort((a, b) => a.rank - b.rank) };
}
