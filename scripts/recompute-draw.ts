// Recomputes a drop's draw from chain data only, and checks every input:
// the revealed secret matches the commitment anchored before entry opened, the block is the first finalized block after
// entries closed, the entries hash covers the recorded entries, and the ranking matches the contract. Allocations are not
// compared here, because returns and lapses move seats after the draw; the web page explains such differences.
// Usage: tsx scripts/recompute-draw.ts <dropId>
import crypto from 'node:crypto';
import { BlockHash } from '@concordium/web-sdk';
import { grpc, withNodeRetry } from '@fairseat/core/chain';
import { entriesHash, rankAndAllocate, seedOf } from '@fairseat/core/draw';
import { DropsClient } from '@fairseat/core/drops';

const dropId = process.argv[2];
if (!dropId) throw new Error('usage: tsx scripts/recompute-draw.ts <dropId>');
const drops = new DropsClient();
const d: any = await drops.drop(dropId);
const reveal = d.draw?.Some?.[0] ?? d.draw;
if (reveal?.secret && Number(d.ranked ?? d.entry_count) < Number(d.entry_count)) {
    console.log(`drop ${dropId} is revealed and being ranked in pages (${d.ranked} of ${d.entry_count} entries so far); recompute once it is Drawn`);
    process.exit(2);
}
if (!reveal?.secret) {
    const status = Object.keys(d.status ?? {})[0] ?? 'unknown';
    console.log(`drop ${dropId} has not been drawn (status ${status}, entries close ${d.entry_closes}); nothing to recompute yet`);
    process.exit(2);
}
const checks: [string, boolean, string][] = [];

const commitmentOk = crypto.createHash('sha256').update(Buffer.from(reveal.secret, 'hex')).digest('hex') === d.draw_commitment;
checks.push(['secret matches the commitment anchored at creation', commitmentOk, d.draw_commitment]);

const info = await withNodeRetry(() => grpc().getBlockInfo(BlockHash.fromHexString(reveal.block_hash)));
const prev = await withNodeRetry(() => grpc().getBlockInfo(info.blockParent));
const closes = Date.parse(d.entry_closes);
const firstAfter = info.finalized && info.blockSlotTime.getTime() > closes && prev.blockSlotTime.getTime() <= closes;
checks.push([
    'block is the first finalized block after entries closed',
    firstAfter,
    `height ${info.blockHeight} at ${info.blockSlotTime.toISOString()}; previous at ${prev.blockSlotTime.toISOString()}; close ${d.entry_closes}`,
]);

const order: any[] = [];
for (let from = 0; ; from += 100) {
    const page: any[] = await drops.drawOrder(dropId, from, 100);
    order.push(...page);
    if (page.length < 100) break;
}
// The entries in the order they were added, from the contract's own view.
const listed: any[] = [];
for (let from = 0; from < Number(d.entry_count); from += 1_000) listed.push(...((await drops.entries(dropId, from, 1_000)) as any[]));
const entries = listed.map((e) => ({ dropKey: String(e.drop_key), quantity: Number(e.quantity) }));
const eh = entriesHash(entries);
checks.push(['entries hash covers the recorded entries', eh === d.entries_hash, eh]);
const seed = seedOf(reveal.secret, reveal.block_hash, eh);
checks.push(['seed = sha256(secret || block hash || entries hash)', seed === reveal.seed, seed]);
const mine = rankAndAllocate(seed, entries, Number(d.supply));
// Allocations can change after the draw only through returns (the next fan in order gets the seat), so compare ranks here.
const sameOrder = mine.every((m, i) => m.dropKey === order[i]?.drop_key);
checks.push(['ranking matches the contract', sameOrder && mine.length === order.length, mine.map((m) => `${m.rank}:${m.dropKey.slice(0, 8)}(${m.allocated})`).join(' ')]);

for (const [label, ok, detail] of checks) console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${detail}`);
process.exit(checks.every((c) => c[1]) ? 0 : 1);
