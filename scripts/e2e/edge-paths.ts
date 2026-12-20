// Rare paths on testnet: a payment found through the facilitator's journal when settle gives no hash, a payment that
// finalizes after its reservation expired (late payment, refund due), cancellation of a drawn drop (every ticket owes a
// refund), the organiser paying and recording those refunds, the reconcile check, and the protections added after review:
// a payment from the wrong wallet refused before any money moves, a reservation's tickets only for its own agent, a drop
// created by someone else refused by the seller, and a winner who does not buy in time losing the seat to the next fan.
// Needs the box office started with FAIRSEAT_TEST_IGNORE_SETTLE_HASH=1 and FAIRSEAT_TEST_ALLOW_LATE_PAY=1 (test-only).
// Usage: tsx scripts/e2e/edge-paths.ts
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ed25519 } from '@noble/curves/ed25519';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { signedFetch } from '@fairseat/core/agentclient';
import { KEYS_DIR, sleep } from '@fairseat/core/chain';
import crypto from 'node:crypto';
import { DropsClient, sha256Hex, TICKET_METADATA_URL } from '@fairseat/core/drops';
import { deployments } from '@fairseat/core/web3id';
import { signerFor } from '@fairseat/core/tx';
import { payingFetch } from '@fairseat/core/x402';

const dep = deployments().agents;
const BOX = process.env.FAIRSEAT_BOX_OFFICE_URL ?? 'http://localhost:7102';
const results: { step: string; ok: boolean; detail: string }[] = [];
const record = (step: string, ok: boolean, detail: string) => {
    results.push({ step, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${step}: ${detail.split('\n')[0].slice(0, 240)}`);
};
const tsx = (...args: string[]) => execFileSync('npx', ['tsx', ...args]).toString().trim();

async function agent(role: string, token: number) {
    const client = new Client({ name: 'fairseat-edge', version: '0.1.0' });
    await client.connect(
        new StdioClientTransport({
            command: 'npx',
            args: ['tsx', 'agents/fan-agent/src/server.ts'],
            env: { ...(process.env as Record<string, string>), FAIRSEAT_AGENT_ROLE: role, FAIRSEAT_AGENT_TOKEN: String(token) },
            stderr: 'ignore',
        }),
    );
    return async (name: string, args: Record<string, unknown> = {}) => {
        const r: any = await client.callTool({ name, arguments: args });
        return { text: String(r.content?.[0]?.text ?? ''), error: !!r.isError };
    };
}
const stateFile = (role: string) => path.join(KEYS_DIR, 'agents', role, `state-c${new DropsClient().address.index}.json`);
const dropKeyOf = (role: string, dropId: string) => JSON.parse(fs.readFileSync(stateFile(role), 'utf8')).entries[dropId].dropKey;
const newKey = () => Buffer.from(ed25519.getPublicKey(ed25519.utils.randomPrivateKey())).toString('hex');

/** Reserve and pay directly (not through the agent), so the box office's full answer is visible. */
async function reserveAndPay(role: string, token: number, dropId: string, waitForExpiry: boolean) {
    const res: any = await (await signedFetch(role, token)(`${BOX}/drops/${dropId}/reservations`, { body: { dropKey: dropKeyOf(role, dropId), quantity: 1 } })).json();
    if (!res.pay) throw new Error(`reserve failed: ${JSON.stringify(res)}`);
    if (waitForExpiry) while (Date.now() < Date.parse(res.expires) + 3000) await sleep(2000);
    const r = await payingFetch(role, 50_000_000n)(res.pay, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ holders: [newKey()] }) });
    return { status: r.status, body: (await r.json()) as any };
}

// 1. A small drop: 2 seats, reservations last 1 minute.
const out = tsx('scripts/organiser.ts', 'create-drop', '1', '2', '2', '2', '1', '1');
const dropId = out.match(/drop (\d+) created/)![1];
record('organiser creates drop', true, out.split('\n').join(' | '));
const fanA = await agent('fan_a_agent', dep.freja.token);
const fanB = await agent('fan_b_agent', dep.mads.token);
const terms = (await (await fetch(`${BOX}/drops/${dropId}`)).json()).terms;
while (Date.now() < Date.parse(terms.entry.opens) + 2000) await sleep(2000);
record('Freja enters (1)', !(await fanA('enter_drop', { dropId, quantity: 1 })).error, 'entered');
record('Mads enters (1)', !(await fanB('enter_drop', { dropId, quantity: 1 })).error, 'entered');
const drops = new DropsClient();
while (Object.keys((await drops.drop(dropId).catch(() => ({ status: { Waiting: [] } })) as any).status)[0] !== 'Drawn') await sleep(5000);
record('draw revealed', true, `drop ${dropId}`);

// 2a. Mads's wallet tries to pay Freja's reservation: refused before settling, so no money moves.
{
    const res: any = await (await signedFetch('fan_a_agent', dep.freja.token)(`${BOX}/drops/${dropId}/reservations`, { body: { dropKey: dropKeyOf('fan_a_agent', dropId), quantity: 1 } })).json();
    const before = (await drops.reservation(res.reservationId)) as any;
    const wrong = await payingFetch('fan_b_agent', 50_000_000n)(res.pay, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ holders: [newKey()] }) });
    const after = (await drops.reservation(res.reservationId)) as any;
    record('payment from another wallet refused before settling', wrong.status === 402 && Object.keys(after.state)[0] === Object.keys(before.state)[0], `HTTP ${wrong.status}; reservation still ${Object.keys(after.state)[0]}`);
    const unsigned = await fetch(`${BOX}/reservations/${res.reservationId}/tickets`);
    const other = await signedFetch('fan_b_agent', dep.mads.token)(`${BOX}/reservations/${res.reservationId}/tickets`);
    record('reservation tickets only for its own agent', unsigned.status === 401 && other.status === 403, `unsigned ${unsigned.status}, other agent ${other.status} ${(await other.json() as any).error}`);
}

// 2b. Settle's hash is ignored (test switch): the box office must find the payment by payer and nonce in the journal.
const a = await reserveAndPay('fan_a_agent', dep.freja.token, dropId, false);
record('payment found without settle hash', a.status === 200 && /journal/.test(a.body.paymentFoundBy ?? ''), `${a.status} found by ${a.body.paymentFoundBy}; ${a.body.payment}`);

// 3. Mads pays after his reservation expired: no ticket, the full amount is recorded as owed back.
const b = await reserveAndPay('fan_b_agent', dep.mads.token, dropId, true);
record('late payment becomes a refund due', b.status === 409 && b.body.error === 'LATE_PAYMENT_REFUND_DUE', `${b.status} ${b.body.error}: ${b.body.message}`);
const r1 = tsx('scripts/organiser.ts', 'pay-refunds');
record('organiser refunds the late payment', /late payment/.test(r1), r1);

// 4. The organiser cancels the drop: Freja's ticket reads Cancelled and owes a refund, paid and recorded once.
const c = tsx('scripts/organiser.ts', 'cancel-drop', dropId, 'Edge-path test: venue unavailable');
record('organiser cancels the drop', /cancelled/.test(c), c);
const holder = a.body.tickets[0].holderKey;
const t1: any = await drops.ticket(holder);
record('ticket reads Cancelled with a refund due', Object.keys(t1.state)[0] === 'Cancelled' && Object.keys(t1.refund)[0] === 'Due', JSON.stringify(t1));
record('credential status is Revoked', Object.keys((await drops.credentialStatus(holder)) as any)[0] === 'Revoked', 'cancelled drop');
const cancelled: any = await drops.drop(dropId);
const cx = cancelled.cancellation?.Some?.[0];
record('the cancellation records it came after the draw', Object.keys(cx?.phase ?? {})[0] === 'Drawn' && Object.keys(cx?.kind ?? {})[0] === 'Organiser', JSON.stringify(cx));
const r2 = tsx('scripts/organiser.ts', 'pay-refunds');
record('organiser refunds the cancelled ticket', /refunded/.test(r2), r2);
const r3 = tsx('scripts/organiser.ts', 'pay-refunds');
record('nothing is refunded twice', /no refunds due/.test(r3), r3);

// 5. Reconcile from chain data.
try {
    record('reconcile', true, tsx('scripts/reconcile.ts', dropId).split('\n').at(-1) ?? '');
} catch (e: any) {
    record('reconcile', false, String(e.stdout ?? e.message));
}

// 6. Someone else creates a drop naming the box office as operator: the box office refuses to list it.
{
    const now = Date.now();
    const terms = { v: 1, event: { id: 'FOREIGN', name: 'Not our organiser', venue: 'Elsewhere', starts: new Date(now + 9e8).toISOString(), ends: new Date(now + 1e9).toISOString() } };
    const termsHash = sha256Hex(JSON.stringify(terms));
    await drops.createDrop('fan_b', {
        operator: signerFor('box_office').address.address,
        terms_hash: termsHash,
        terms_url: 'https://example.invalid/terms',
        token_id: 'EUDemo',
        token_decimals: 6,
        price: 1_000_000,
        supply: 1,
        cap_per_fan: 1,
        entry_opens: new Date(now + 120_000).toISOString(),
        entry_closes: new Date(now + 300_000).toISOString(),
        presale_closes: { None: [] },
        event_ends: terms.event.ends,
        reservation_ttl: '5m',
        buy_window: '10m',
        draw_commitment: crypto.randomBytes(32).toString('hex'),
        ticket_metadata: { url: TICKET_METADATA_URL, hash: { None: [] } },
    });
    let foreign = -1;
    for (let id = Number(dropId) + 1; id < Number(dropId) + 20; id++) {
        const d: any = await drops.drop(id).catch(() => undefined);
        if (!d) break;
        if (d.terms_hash === termsHash) foreign = id;
    }
    const r = await fetch(`${BOX}/drops`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dropId: String(foreign), terms }) });
    const body: any = await r.json();
    record("a drop created by someone else is not listed", r.status === 403 && body.error === 'NOT_OUR_ORGANISER', `drop ${foreign}: ${r.status} ${body.error}`);
}

// 7. One seat, two fans, a 1-minute buy window: the winner does not buy, the draw service lapses the seat, the other fan buys it.
{
    const o = tsx('scripts/organiser.ts', 'create-drop', '1', '2', '1', '1', '1', '1', '1');
    const lid = o.match(/drop (\d+) created/)![1];
    record('organiser creates a 1-seat drop with a 1-minute buy window', true, o.split('\n')[0]);
    const lt = (await (await fetch(`${BOX}/drops/${lid}`)).json()).terms;
    while (Date.now() < Date.parse(lt.entry.opens) + 2000) await sleep(2000);
    await fanA('enter_drop', { dropId: lid, quantity: 1 });
    await fanB('enter_drop', { dropId: lid, quantity: 1 });
    while (Object.keys((await drops.drop(lid).catch(() => ({ status: { Waiting: [] } })) as any).status)[0] !== 'Drawn') await sleep(5000);
    const order: any[] = (await drops.drawOrder(lid, 0, 10)) as any;
    const keyA = dropKeyOf('fan_a_agent', lid);
    const winnerIsA = order[0].drop_key === keyA;
    const [winner, loser, loserName] = winnerIsA ? [fanA, fanB, 'Mads'] : [fanB, fanA, 'Freja'];
    void winner;
    record('draw gives the seat to one fan', Number(order[0].allocated) === 1 && Number(order[1].allocated) === 0, `${winnerIsA ? 'Freja' : 'Mads'} won; ${loserName} waits`);
    const early = await loser('buy_tickets', { dropId: lid, quantity: 1 });
    record('the waiting fan cannot buy yet, and no transaction is spent', early.error && /NOT_ALLOCATED/.test(early.text), early.text.slice(0, 160));
    const deadline = Date.now() + 5 * 60_000;
    let moved = false;
    while (Date.now() < deadline && !moved) {
        await sleep(10_000);
        const o2: any[] = (await drops.drawOrder(lid, 0, 10)) as any;
        moved = Number(o2[1].allocated) === 1 && Number(o2[0].allocated) === 0;
    }
    record("the winner's unbought seat lapses to the next fan", moved, moved ? 'rank 1 now holds the seat' : 'not lapsed within 5 minutes');
    const late = await loser('buy_tickets', { dropId: lid, quantity: 1 });
    record(`${loserName} buys the lapsed seat`, !late.error, late.text.split('\n')[0]);
    try {
        record('reconcile (lapse drop)', true, tsx('scripts/reconcile.ts', lid).split('\n').at(-1) ?? '');
    } catch (e: any) {
        record('reconcile (lapse drop)', false, String(e.stdout ?? e.message));
    }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} steps passed for drop ${dropId}`);
process.exit(failed.length ? 1 : 0);
