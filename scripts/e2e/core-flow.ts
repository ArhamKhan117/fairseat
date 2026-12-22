// End-to-end core flow on testnet, driven through the real fan-agent MCP servers (as Claude would call them).
// Needs the four services running (facilitator 7100, attestor 7101, box office 7102, draw 7103), the drops contract
// deployed, and Fan Passes for the three demo fan agents (scripts/checks/enrolment-headless.ts).
// How the agents run is set in scripts/e2e/agents.ts.
// Usage: tsx scripts/e2e/core-flow.ts
import { spawn, execFileSync } from 'node:child_process';
import { sleep } from '@fairseat/core/chain';
import { entriesHash, rankAndAllocate, seedOf } from '@fairseat/core/draw';
import { DropsClient } from '@fairseat/core/drops';
import { agent, BOX, box, FANS, finish, FREJA, FREJA2, MADS, record, staffedDoor } from './agents.js';

const IMPOSTOR_PORT = 7199;

const get = async (path: string) => (await fetch(BOX + path)).json() as Promise<any>;
const status = (d: any) => Object.keys(d?.status ?? {})[0] ?? String(d?.status);

// 1. The organiser creates a drop: 3 seats, up to 2 per identity document, 1 EUDemo each, entry opens in about half a minute for a bit over a minute.
const out = execFileSync('npx', ['tsx', 'scripts/organiser.ts', 'create-drop', '0.6', '1.2', '3', '2', '1', '10']).toString();
const dropId = out.match(/drop (\d+) created/)![1];
record('organiser creates drop', true, out.trim().split('\n').join(' | '));

const fanA = await agent(FANS[0]!);
const fanA2 = await agent(FANS[1]!);
const fanB = await agent(FANS[2]!);

// 2. An impostor seller is refused before anything is sent to it.
const imp = spawn('npx', ['tsx', 'scripts/e2e/impostor-box-office.ts', String(IMPOSTOR_PORT)], { stdio: 'ignore' });
await sleep(4000);
const fooled = await agent(FANS[0]!, { FAIRSEAT_BOX_OFFICE_URL: `http://localhost:${IMPOSTOR_PORT}` });
const ir = await fooled('find_drops');
record('impostor seller refused', ir.error && ir.text.includes('IMPOSTOR_SELLER'), ir.text);
imp.kill();
// 2b. A relaying impostor forwards our challenge to the real box office and returns its genuine signature: refused,
// because the real box office signs its own host.
const relay = spawn('npx', ['tsx', 'scripts/e2e/impostor-box-office.ts', String(IMPOSTOR_PORT - 1), 'relay'], { stdio: 'ignore', env: { ...process.env, FAIRSEAT_BOX_OFFICE_URL: BOX } });
await sleep(4000);
const relayed = await agent(FANS[0]!, { FAIRSEAT_BOX_OFFICE_URL: `http://localhost:${IMPOSTOR_PORT - 1}` });
const rr = await relayed('find_drops');
record('relaying impostor refused', rr.error && rr.text.includes('RELAYED_SELLER_PROOF'), rr.text);
relay.kill();

// 3. Wait for entry to open.
const terms = (await get(`/drops/${dropId}`)).terms;
while (Date.now() < Date.parse(terms.entry.opens) + 2000) await sleep(2000);

// 4. A bot without a badge is refused.
const bot = await fetch(`${BOX}/drops/${dropId}/entries`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ quantity: 2 }) });
const botBody: any = await bot.json();
record('bot without a badge refused', bot.status === 401 && botBody.error === 'NO_AGENT_SIGNATURE', `${bot.status} ${botBody.error}`);

// 5. Two fans enter; Freja's second agent shares her allowance and is refused.
const ea = await fanA('enter_drop', { dropId, quantity: 2 });
record(`Freja agent ${FREJA} enters (2)`, !ea.error, ea.text);
const ea2 = await fanA2('enter_drop', { dropId, quantity: 1 });
record(`Freja agent ${FREJA2} refused, allowance shared`, ea2.error && ea2.text.includes('ALLOWANCE_SHARED'), ea2.text);
const eb = await fanB('enter_drop', { dropId, quantity: 2 });
record(`Mads agent ${MADS} enters (2)`, !eb.error, eb.text);

// 6. Entries close; the draw service reveals with the first finalized block after the close.
const drops = new DropsClient();
let d: any;
for (;;) {
    d = await drops.drop(dropId).catch(() => undefined); // the public node answers 502 now and then; keep waiting
    if (d && status(d) === 'Drawn') break;
    await sleep(5000);
}
record('draw revealed on chain', true, `block ${d.draw?.Some?.[0]?.block_hash ?? JSON.stringify(d.draw ?? {}).slice(0, 80)}`);

// 7. Anyone can recompute the draw from public data.
const order: any[] = await get(`/drops/${dropId}/order`);
const withIndex = await Promise.all(order.map(async (o: any) => ({ ...o, index: Number((await drops.entry(dropId, o.drop_key)).index) })));
const byEntry = [...withIndex].sort((a, b) => a.index - b.index).map((o) => ({ dropKey: o.drop_key, quantity: Number(o.quantity) }));
const reveal = d.draw?.Some?.[0] ?? d.draw;
const eh = entriesHash(byEntry);
const seed = seedOf(reveal.secret, reveal.block_hash, eh);
const mine = rankAndAllocate(seed, byEntry, Number(d.supply));
const same = mine.every((m, i) => m.dropKey === order[i].drop_key && m.allocated === Number(order[i].allocated));
record('draw recomputed independently', same && eh === d.entries_hash && seed === reveal.seed, `seed ${seed.slice(0, 16)}...; order ${mine.map((m) => `${m.dropKey.slice(0, 6)}:${m.allocated}`).join(' ')}`);

// 8. Winners buy what they were allocated, over x402, straight to the organiser.
for (const [name, call] of [['Freja', fanA], ['Mads', fanB]] as const) {
    const c = await call('check_draw', { dropId });
    const allocated = Number(c.text.match(/"allocated":"?(\d+)/)?.[1] ?? 0);
    if (!allocated) {
        record(`${name} not allocated`, true, c.text);
        continue;
    }
    const b = await call('buy_tickets', { dropId, quantity: allocated });
    record(`${name} buys ${allocated}`, !b.error, b.text);
}

// 9. Door: the first proof admits, the same ticket again is refused.
let ticketNo: string | undefined;
let holder = fanA;
for (const call of [fanA, fanB]) {
    if (ticketNo) break;
    ticketNo = (await call('show_tickets')).text.split('\n').find((l) => l.includes(`(drop ${dropId},`) && l.includes('Active'))?.split(' ')[0];
    holder = call;
}
if (!ticketNo) record('a fan holds a ticket for the door', false);
if (ticketNo) {
    const open = await box('/challenges', { purpose: 'door', dropId });
    record('door refuses to open without a staff link', open.status === 401 && open.body.error === 'STAFF_ONLY', open.body.message);
    const code = staffedDoor(terms.event.id, `Core flow ${dropId}`).codes.b!;
    const ch1 = (await box('/challenges', { purpose: 'door', dropId }, code)).body;
    const door = await holder('door_proof', { dropId, ticketNo, challenge: ch1.challenge, submit: true });
    record('door admits a valid ticket', !door.error, door.text);
    const ch2 = (await box('/challenges', { purpose: 'door', dropId }, code)).body;
    const again = await holder('door_proof', { dropId, ticketNo, challenge: ch2.challenge, submit: true });
    record('same ticket refused at the door', again.error && /ALREADY_ADMITTED|TICKET_NOT_VALID/.test(again.text), again.text);
}

// 10. A return goes to the next fan in the draw order (whoever still holds an unused ticket returns one).
let returned = false;
for (const [name, call] of [['Freja', fanA], ['Mads', fanB]] as const) {
    if (returned) break;
    const active = (await call('show_tickets')).text.split('\n').filter((l) => l.includes(`(drop ${dropId},`) && l.includes('Active'));
    const no = active[0]?.split(' ')[0];
    if (!no) continue;
    const r = await call('return_ticket', { ticketNo: no });
    record(`${name} returns ${no}; the seat goes back to the draw order`, !r.error, r.text);
    returned = true;
}

// 11. Anyone whose allocation grew buys the seat; the organiser pays and records the refund it owes.
for (const [name, call] of [['Freja', fanA], ['Mads', fanB]] as const) {
    const c = await call('check_draw', { dropId });
    const allocated = Number(c.text.match(/"allocated":"?(\d+)/)?.[1] ?? 0);
    const bought = Number(c.text.match(/"bought":"?(\d+)/)?.[1] ?? 0);
    if (allocated > bought) {
        const b = await call('buy_tickets', { dropId, quantity: allocated - bought });
        record(`${name} buys the reallocated seat`, !b.error, b.text);
    }
}
const refunds = execFileSync('npx', ['tsx', 'scripts/organiser.ts', 'pay-refunds']).toString().trim();
record('organiser pays and records the refund owed', /refunded|no refunds due/.test(refunds), refunds);

// 12. Public checks from chain data only.
for (const [label, script] of [['draw recompute from chain data', 'scripts/recompute-draw.ts'], ['reconcile payments against the contract', 'scripts/reconcile.ts']] as const) {
    try {
        const o = execFileSync('npx', ['tsx', script, dropId]).toString().trim().split('\n');
        record(label, true, o.at(-1) ?? '');
    } catch (e: any) {
        record(label, false, String(e.stdout ?? e.message).trim().split('\n').filter((l: string) => l.startsWith('FAIL')).join(' | '));
    }
}

finish(dropId);
