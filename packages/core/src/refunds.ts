// Refunds owed, found from chain data only: no service database is needed, so a lost seller database never hides a refund.
// Every ticket was registered by its drop operator's `confirm` transaction (a CIS-4 Register event carries the holder key),
// and every late payment by a `registerLatePayment` transaction (a LatePaymentRegistered event). The operators' transaction
// lists come from the public wallet proxy; the contract's views then say which of those owe a refund now.
import { TransactionHash } from '@concordium/web-sdk';
import { grpc, jsonReplacer, WALLET_PROXY, withNodeRetry } from './chain.js';
import type { DropsClient, RefundTarget } from './drops.js';
import { readPayment } from './x402.js';

const TAG_REGISTER = 249;
const TAG_LATE_PAYMENT_REGISTERED = 7;

export type RefundOwed = { target: RefundTarget; dropId: string; ticketNo?: string; reason: string; payTo?: string; amount: string; token: string; paymentTx: string };

/** Every transaction of `account` that called `entrypoint` on this drops contract, oldest first. */
async function calls(account: string, index: bigint, entrypoints: string[]) {
    const out: string[] = [];
    let from: number | undefined;
    for (;;) {
        const page: any = await (await fetch(`${WALLET_PROXY}/v1/accTransactions/${account}?limit=1000&order=ascending${from !== undefined ? `&from=${from}` : ''}`)).json();
        const txs: any[] = page.transactions ?? [];
        for (const t of txs) {
            const ev = JSON.stringify(t.details?.events ?? []);
            if (ev.includes(`<${index}, 0>`) && entrypoints.some((e) => ev.includes(`function= ${e},`))) out.push(t.transactionHash);
        }
        if (txs.length < 1000) return out;
        from = txs[txs.length - 1].id;
    }
}

/** The contract logs of one transaction (hex), for this contract's entrypoints. */
async function logsOf(txHash: string): Promise<string[]> {
    const st: any = await withNodeRetry(() => grpc().getBlockItemStatus(TransactionHash.fromHexString(txHash)));
    const s = JSON.parse(JSON.stringify(st.outcome?.summary ?? {}, jsonReplacer));
    return (s.events ?? []).filter((e: any) => String(e.receiveName ?? '').startsWith('fairseat_drops.')).flatMap((e: any) => e.events ?? []);
}

/** All refunds the contract says are owed now, with the account that paid (the refund goes back there). */
export async function refundsOwedFromChain(drops: DropsClient, onlyDrop?: string): Promise<RefundOwed[]> {
    // The operators of every drop on this contract.
    const operators = new Set<string>();
    const dropCache = new Map<string, any>();
    for (let id = 0; ; id++) {
        const d: any = await drops.drop(id).catch(() => undefined);
        if (!d) break;
        dropCache.set(String(id), d);
        operators.add(String(d.operator));
    }
    const holders = new Set<string>();
    const late: { reservationId: string; paymentHash: string; amount: bigint }[] = [];
    for (const op of operators) {
        for (const tx of await calls(op, drops.address.index, ['confirm', 'registerLatePayment'])) {
            for (const hex of await logsOf(tx)) {
                const b = Buffer.from(hex, 'hex');
                if (b[0] === TAG_REGISTER) holders.add(b.subarray(1, 33).toString('hex'));
                if (b[0] === TAG_LATE_PAYMENT_REGISTERED) late.push({ reservationId: b.readBigUInt64LE(1).toString(), paymentHash: b.subarray(9, 41).toString('hex'), amount: b.readBigUInt64LE(41) });
            }
        }
    }
    const owed: RefundOwed[] = [];
    for (const h of holders) {
        const t: any = await drops.ticket(h);
        if (Object.keys(t.refund ?? {})[0] !== 'Due') continue;
        const dropId = String(t.drop_id);
        if (onlyDrop !== undefined && dropId !== onlyDrop) continue;
        const d = dropCache.get(dropId);
        const r: any = await drops.reservation(t.reservation_id);
        const paymentTx = r.payment_hash?.Some?.[0];
        const payTo = (await readPayment(paymentTx, 5_000)).transfers[0]?.from;
        owed.push({ target: { Ticket: [h] }, dropId, ticketNo: `${dropId}-${t.ticket_no}`, reason: Object.keys(t.state)[0], payTo, amount: String(d.price), token: String(d.token_id), paymentTx });
    }
    for (const l of late) {
        const r: any = await drops.reservation(l.reservationId);
        const dropId = String(r.drop_id);
        if (onlyDrop !== undefined && dropId !== onlyDrop) continue;
        const p: any = await drops.payment(dropId, l.paymentHash);
        if (Object.keys(p.state ?? {})[0] !== 'LateRefundDue') continue;
        const payTo = (await readPayment(l.paymentHash, 5_000)).transfers[0]?.from;
        owed.push({ target: { LatePayment: [{ drop_id: Number(dropId), payment_hash: l.paymentHash }] }, dropId, reason: 'LatePayment', payTo, amount: l.amount.toString(), token: String(dropCache.get(dropId)?.token_id), paymentTx: l.paymentHash });
    }
    return owed;
}
