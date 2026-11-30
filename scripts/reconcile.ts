// Public reconcile: every confirmed purchase in the drops contract must match a finalized transfer on chain of exactly the
// reserved amount, in the drop's token, to the drop's organiser, and no payment hash may back two purchases.
// Every refund the contract records must match a finalized transfer of exactly the recorded amount, in the drop's token,
// from the organiser back to the account that paid, and their number must equal the contract's refunds-recorded count.
// Reads chain data only (contract views and transaction outcomes), so anyone can run it.
// Usage: tsx scripts/reconcile.ts [dropId]
import { DropsClient } from '@fairseat/core/drops';
import { TransactionHash } from '@concordium/web-sdk';
import { explorer, grpc, isAlias, jsonReplacer, WALLET_PROXY, withNodeRetry } from '@fairseat/core/chain';
import { readPayment } from '@fairseat/core/x402';

const only = process.argv[2];
const drops = new DropsClient();
if (only !== undefined && !(await drops.drop(only).catch(() => undefined))) {
    console.log(`FAIL drop ${only} does not exist on <${drops.address.index},0>`);
    process.exit(1);
}
const dropCache = new Map<string, any>();
const seen = new Map<string, number>();
let problems = 0;
const totals = new Map<string, { confirmed: number; tickets: number; amount: bigint }>();

for (let id = 0; ; id++) {
    // Reservation ids are sequential; the first unknown id (reject code -43, ReservationNotFound) ends the walk.
    const r: any = await drops.reservation(id).catch((e: any) => (/"rejectReason":-43\b/.test(JSON.stringify(e?.reason ?? '')) ? undefined : Promise.reject(e)));
    if (!r) break;
    const dropId = String(r.drop_id);
    if (only !== undefined && dropId !== only) continue;
    const state = Object.keys(r.state)[0];
    if (state !== 'Confirmed') continue;
    const hash: string = r.payment_hash?.Some?.[0];
    if (!dropCache.has(dropId)) dropCache.set(dropId, await drops.drop(dropId));
    const d = dropCache.get(dropId);
    const t = totals.get(dropId) ?? { confirmed: 0, tickets: 0, amount: 0n };
    totals.set(dropId, t);
    if (seen.has(hash)) {
        problems++;
        console.log(`FAIL reservation ${id}: payment ${hash} also backs reservation ${seen.get(hash)}`);
        continue;
    }
    seen.set(hash, id);
    const p = await readPayment(hash, 5_000);
    const tr = p.transfers[0];
    const ok =
        p.finalized &&
        !p.rejected &&
        p.transfers.length === 1 &&
        tr.tokenId === d.token_id &&
        isAlias(tr.to, d.organiser) &&
        tr.amount === BigInt(r.amount);
    if (!ok) {
        problems++;
        console.log(`FAIL reservation ${id} (drop ${dropId}): payment ${explorer.tx(hash)} does not match ${r.amount} ${d.token_id} to ${d.organiser}`);
        continue;
    }
    t.confirmed++;
    t.tickets += Number(r.quantity);
    t.amount += BigInt(r.amount);
    console.log(`PASS reservation ${id} (drop ${dropId}): ${r.quantity} ticket(s), ${Number(r.amount) / 10 ** Number(d.token_decimals)} ${d.token_id} from ${tr.from.slice(0, 8)}... ${explorer.tx(hash)}`);
}

for (const [dropId, t] of totals) {
    const d = dropCache.get(dropId);
    const stats: any = await drops.stats(dropId);
    console.log(
        `drop ${dropId}: ${t.confirmed} confirmed purchases, ${t.tickets} tickets, ${Number(t.amount) / 10 ** Number(d.token_decimals)} ${d.token_id} received by the organiser; contract: ${d.tickets_issued} issued, ${d.tickets_returned} returned, ${stats.refunds_due} refunds due, ${stats.refunds_recorded} recorded`,
    );
    if (t.tickets !== Number(d.tickets_issued)) {
        problems++;
        console.log(`FAIL drop ${dropId}: ${d.tickets_issued} tickets issued but ${t.tickets} backed by matching payments`);
    }
}
// Refunds: the organiser's recordRefund transactions (listed by the public wallet proxy), their RefundRecorded events
// (tag 12: target, refund hash, amount), and each refund transfer read from the node.
const refundsChecked = new Map<string, number>();
const u64le = (b: Buffer, o: number) => b.readBigUInt64LE(o);
for (const organiser of new Set([...dropCache.values()].map((d: any) => String(d.organiser)))) {
    let from: number | undefined;
    for (;;) {
        const page: any = await (await fetch(`${WALLET_PROXY}/v1/accTransactions/${organiser}?limit=1000&order=ascending${from !== undefined ? `&from=${from}` : ''}`)).json();
        const txs: any[] = page.transactions ?? [];
        for (const t of txs) {
            const ev = JSON.stringify(t.details?.events ?? []);
            if (!ev.includes('function= recordRefund') || !ev.includes(`<${drops.address.index}, 0>`)) continue;
            const st: any = await withNodeRetry(() => grpc().getBlockItemStatus(TransactionHash.fromHexString(t.transactionHash)));
            const summary = JSON.parse(JSON.stringify(st.outcome?.summary ?? {}, jsonReplacer));
            const logs: string[] = (summary.events ?? []).filter((e: any) => e.receiveName === 'fairseat_drops.recordRefund').flatMap((e: any) => e.events ?? []);
            for (const hex of logs) {
                const b = Buffer.from(hex, 'hex');
                if (b[0] !== 12) continue;
                let o = 2;
                let dropId: string;
                let paymentHash: string;
                if (b[1] === 0) {
                    const holder = b.subarray(o, o + 32).toString('hex');
                    o += 32;
                    const tk: any = await drops.ticket(holder);
                    dropId = String(tk.drop_id);
                    paymentHash = ((await drops.reservation(tk.reservation_id)) as any).payment_hash?.Some?.[0];
                } else {
                    dropId = String(u64le(b, o));
                    paymentHash = b.subarray(o + 8, o + 40).toString('hex');
                    o += 40;
                }
                const refundHash = b.subarray(o, o + 32).toString('hex');
                const amount = u64le(b, o + 32);
                if (only !== undefined && dropId !== only) continue;
                if (!dropCache.has(dropId)) dropCache.set(dropId, await drops.drop(dropId));
                const d = dropCache.get(dropId);
                const payer = (await readPayment(paymentHash, 5_000)).transfers[0]?.from;
                const rp = await readPayment(refundHash, 5_000);
                const rt = rp.transfers[0];
                const ok = rp.finalized && !rp.rejected && rp.transfers.length === 1 && rt.tokenId === d.token_id && isAlias(rt.from, d.organiser) && !!payer && isAlias(rt.to, payer) && rt.amount === amount;
                refundsChecked.set(dropId, (refundsChecked.get(dropId) ?? 0) + 1);
                if (!ok) {
                    problems++;
                    console.log(`FAIL refund in drop ${dropId}: ${explorer.tx(refundHash)} is not ${amount} ${d.token_id} from the organiser to the payer ${payer ?? '?'}`);
                } else console.log(`PASS refund (drop ${dropId}): ${Number(amount) / 10 ** Number(d.token_decimals)} ${d.token_id} back to ${String(payer).slice(0, 8)}... ${explorer.tx(refundHash)}`);
            }
        }
        if (txs.length < 1000) break;
        from = txs[txs.length - 1].id;
    }
}
for (const [dropId, d] of dropCache) {
    if (only !== undefined && dropId !== only) continue;
    const recorded = Number(((await drops.stats(dropId)) as any).refunds_recorded ?? 0);
    const seenRefunds = refundsChecked.get(dropId) ?? 0;
    if (recorded !== seenRefunds) {
        problems++;
        console.log(`FAIL drop ${dropId}: the contract records ${recorded} refund(s), ${seenRefunds} found as transfers from the organiser`);
    }
    void d;
}
console.log(problems ? `${problems} problem(s)` : 'reconciled: every issued ticket is backed by exactly one matching payment, and every recorded refund by its transfer');
process.exit(problems ? 1 : 0);
