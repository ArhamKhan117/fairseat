// Public reconcile, in the browser, from chain data only (mirrors scripts/reconcile.ts):
// every confirmed purchase in the drops contract must match a finalized transfer of exactly the reserved amount, in the
// drop's token, to the drop's organiser, no payment hash may back two purchases, and per drop the tickets issued must
// equal the tickets backed by matching payments.
import { dropsSchema, isAlias, readPayment, viewContract, type NodePayment } from './chain';
import type { ContractIndex } from './config';
import { enumTag, unwrap } from './normalise';

/** The contract's reject code for an unknown reservation id (ReservationNotFound): the end of the sequential walk. */
const RESERVATION_NOT_FOUND = -43;
const MAX_RESERVATIONS = 5_000;

export type ReconRow = {
    id: number;
    dropId: string;
    quantity: number;
    amount: bigint;
    state: string;
    paymentHash?: string;
    /** pass/fail for confirmed purchases; `other` for reservations that are open or expired (not purchases). */
    result: 'pass' | 'fail' | 'other';
    reason?: string;
    payment?: NodePayment;
};

export type DropSummary = {
    dropId: string;
    tokenId: string;
    decimals: number;
    organiser: string;
    purchases: number;
    tickets: number;
    amount: bigint;
    ticketsIssued: number;
    ticketsReturned: number;
    latePayments: number;
    lateRefundsRecorded: number;
    refundsDue: number;
    refundsRecorded: number;
    ok: boolean;
    problem?: string;
};

export type ReconProgress = { rows: ReconRow[]; scanned: number; done: boolean };

type ChainDrop = {
    token_id: string;
    token_decimals: string | number;
    organiser: string;
    tickets_issued: string | number;
    tickets_returned: string | number;
    late_payments?: string | number;
    late_refunds_recorded?: string | number;
};
type ChainStats = { refunds_due: string | number; refunds_recorded: string | number };
type ChainReservation = { drop_id: string | number; quantity: string | number; amount: string | number; state: unknown; payment_hash: unknown };

export async function reconcile(contract: ContractIndex, onlyDrop: string | undefined, onProgress: (p: ReconProgress) => void) {
    const schema = await dropsSchema(contract);
    const view = async <T>(entrypoint: string, params: unknown): Promise<T> => {
        const r = await viewContract(contract, schema, entrypoint, params);
        if (!r.ok) throw new Error(`${entrypoint} view rejected (${r.rejectReason ?? r.reason})`);
        return r.value as T;
    };
    const drops = new Map<string, ChainDrop>();
    const dropOf = async (id: string) => {
        if (!drops.has(id)) drops.set(id, await view<ChainDrop>('drop', Number(id)));
        return drops.get(id)!;
    };
    const seen = new Map<string, number>();
    const rows: ReconRow[] = [];
    let scanned = 0;

    // Reservations are read in parallel batches (ids are sequential from 0; the first unknown id ends the walk), and the
    // payments of a batch are read from the node together, so a long history loads in seconds rather than one by one.
    const BATCH = 8;
    let ended = false;
    for (let start = 0; start < MAX_RESERVATIONS && !ended; start += BATCH) {
        const ids = Array.from({ length: BATCH }, (_, k) => start + k);
        const views = await Promise.all(ids.map((id) => viewContract(contract, schema, 'reservation', id)));
        const batch: { row: ReconRow; hash?: string }[] = [];
        for (let k = 0; k < views.length; k++) {
            const r = views[k]!;
            const id = ids[k]!;
            if (!r.ok) {
                if (r.rejectReason === RESERVATION_NOT_FOUND) {
                    ended = true;
                    break;
                }
                throw new Error(`reservation ${id} view rejected (${r.rejectReason ?? r.reason})`);
            }
            scanned++;
            const res = r.value as ChainReservation;
            const dropId = String(res.drop_id);
            if (onlyDrop !== undefined && dropId !== onlyDrop) continue;
            const state = enumTag(res.state) ?? 'Unknown';
            const hash = unwrap(res.payment_hash) as string | undefined;
            const row: ReconRow = { id, dropId, quantity: Number(res.quantity), amount: BigInt(String(res.amount)), state, paymentHash: hash, result: 'other' };
            rows.push(row);
            if (state === 'Confirmed') batch.push({ row, hash });
        }
        const payments = await Promise.all(batch.map((b) => (b.hash && !seen.has(b.hash) ? readPayment(b.hash) : Promise.resolve(undefined))));
        for (let k = 0; k < batch.length; k++) {
            const { row, hash } = batch[k]!;
            const d = await dropOf(row.dropId);
            if (!hash) {
                row.result = 'fail';
                row.reason = 'confirmed without a payment hash';
                continue;
            }
            if (seen.has(hash)) {
                row.result = 'fail';
                row.reason = `payment also backs reservation ${seen.get(hash)}`;
                continue;
            }
            seen.set(hash, row.id);
            const p = payments[k]!;
            row.payment = p;
            const tr = p.transfers[0];
            const problems: string[] = [];
            if (!p.found) problems.push('payment not found on the node');
            else if (!p.finalized) problems.push('payment not finalized');
            if (p.rejected) problems.push('payment rejected');
            if (p.finalized && p.transfers.length !== 1) problems.push(`${p.transfers.length} token transfers, expected exactly 1`);
            if (tr) {
                if (tr.tokenId !== d.token_id) problems.push(`token ${tr.tokenId}, expected ${d.token_id}`);
                if (!(await isAlias(tr.to, d.organiser))) problems.push('not paid to the drop organiser');
                if (tr.amount !== row.amount) problems.push(`amount ${tr.amount}, expected ${row.amount}`);
            }
            row.result = problems.length ? 'fail' : 'pass';
            row.reason = problems.join('; ') || undefined;
        }
        onProgress({ rows: [...rows], scanned, done: false });
    }

    const dropIds = new Set(rows.map((r) => r.dropId));
    if (onlyDrop !== undefined) dropIds.add(onlyDrop);
    const summaries: DropSummary[] = [];
    for (const dropId of [...dropIds].sort((a, b) => Number(a) - Number(b))) {
        const d = await dropOf(dropId);
        const st = await view<ChainStats>('stats', Number(dropId));
        const passed = rows.filter((r) => r.dropId === dropId && r.result === 'pass');
        const tickets = passed.reduce((n, r) => n + r.quantity, 0);
        const issued = Number(d.tickets_issued);
        const failed = rows.filter((r) => r.dropId === dropId && r.result === 'fail').length;
        const ok = tickets === issued && failed === 0;
        summaries.push({
            dropId,
            tokenId: d.token_id,
            decimals: Number(d.token_decimals),
            organiser: d.organiser,
            purchases: passed.length,
            tickets,
            amount: passed.reduce((n, r) => n + r.amount, 0n),
            ticketsIssued: issued,
            ticketsReturned: Number(d.tickets_returned),
            latePayments: Number(d.late_payments ?? 0),
            lateRefundsRecorded: Number(d.late_refunds_recorded ?? 0),
            refundsDue: Number(st.refunds_due),
            refundsRecorded: Number(st.refunds_recorded),
            ok,
            problem:
                tickets !== issued
                    ? `${issued} tickets issued but ${tickets} backed by matching payments`
                    : failed
                      ? `${failed} purchase${failed === 1 ? '' : 's'} failed the payment check`
                      : undefined,
        });
    }
    onProgress({ rows: [...rows], scanned, done: true });
    return { rows, summaries, scanned };
}
