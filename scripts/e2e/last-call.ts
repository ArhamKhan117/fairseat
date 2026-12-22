// Leftover seats on testnet: a drop where only one fan enters leaves seats unsold; the organiser hands them to the separate
// last-call seller agent (its own registry agent and wallet) as a follow-on drop with a short entry window and draw, open only to
// Fan Pass holders; another fan's agent finds it, enters, wins and pays; both drops reconcile.
// Needs the box office (7102), the last-call seller (7104, FAIRSEAT_OPERATOR_ROLE=last_call), the draw service with both keys,
// the attestor and the facilitator running.
// How the agents run is set in scripts/e2e/agents.ts.
// Usage: tsx scripts/e2e/last-call.ts
import { execFileSync } from 'node:child_process';
import { sleep } from '@fairseat/core/chain';
import { makePass, parsePhoneLink } from '@fairseat/core/doorpass';
import { DropsClient } from '@fairseat/core/drops';
import { deployments } from '@fairseat/core/web3id';
import { agent, box, BOX, type Fan, FANS, finish, folderOf, linkOnPage, organiser, record, staffedDoor } from './agents.js';

const LAST = process.env.FAIRSEAT_LAST_CALL_URL ?? 'http://localhost:7104';
const dep = deployments().agents;
const eventId = process.env.FAIRSEAT_EVENT_ID ?? `LAST-CALL-${Date.now().toString(36).toUpperCase()}`;
process.env.FAIRSEAT_EVENT_ID = eventId;
process.env.FAIRSEAT_EVENT_NAME ??= 'Last call test';
const drops = new DropsClient();
const drawn = async (id: string) => {
    while (Object.keys((await drops.drop(id).catch(() => ({ status: { Waiting: [] } })) as any).status)[0] !== 'Drawn') await sleep(5000);
};
const opensAt = async (id: string) => Date.parse((await drops.drop(id)).entry_opens);

// 1. A drop with 3 seats where only Mads enters, for 1.
const out = organiser('create-drop', '0.4', '0.8', '3', '2', '1', '10');
const parent = out.match(/drop (\d+) created/)![1];
record('organiser creates drop', true, out.split('\n')[0]);
const fanA = await agent(FANS[0]!);
const fanB = await agent(FANS[2]!);
const t1 = await opensAt(parent);
while (Date.now() < t1 + 2000) await sleep(2000);
record('Mads enters (1)', !(await fanB('enter_drop', { dropId: parent, quantity: 1 })).error, `drop ${parent}`);
await drawn(parent);
const b = await fanB('buy_tickets', { dropId: parent, quantity: 1 });
record('Mads buys 1', !b.error, b.text);
const st: any = await drops.stats(parent);
record('2 seats left unsold', Number(st.unsold) === 2, JSON.stringify(st));

// 2. The organiser hands the unsold seats to the last-call seller.
const lc = organiser('create-last-call', parent, '0.4', '0.8');
const child = lc.match(/drop (\d+) created/)![1];
const operator = (await drops.drop(child)).operator;
record('last-call drop created for the 2 seats', /2 seats/.test(lc), `${lc.split('\n').join(' | ')}; operator ${operator.slice(0, 8)}...`);

// 3. Freja's agent finds it at the last-call seller (badge and signature checked), enters, wins and pays.
const f = await fanA('find_drops');
record('agent verifies the last-call seller and finds the drop', !f.error && f.text.includes(`last call verified (agent ${dep.lastCall.token}`) && f.text.includes(`Drop ${child}:`), f.text.split('\n').filter((l) => /last call|Drop/.test(l)).slice(0, 3).join(' | '));
const t2 = await opensAt(child);
while (Date.now() < t2 + 2000) await sleep(2000);
const e = await fanA('enter_drop', { dropId: child, quantity: 2 });
record('Freja enters the last call (2)', !e.error, e.text);
await drawn(child);
const p = await fanA('buy_tickets', { dropId: child, quantity: 2 });
record('Freja buys the 2 leftover seats', !p.error, p.text);

// 4. One staff link admits tickets from both sellers.
const door = staffedDoor(eventId, 'Gate A');
const contract = drops.address.index.toString();
for (const [name, fan, call, dropId, seller, url] of [['box office', FANS[2]!, fanB, parent, 'b', BOX], ['last-call', FANS[0]!, fanA, child, 'l', LAST]] as [string, Fan, typeof fanA, string, 'b' | 'l', string][]) {
    const ticketNo = (await call('show_tickets')).text.split('\n').find((l) => l.includes(`(drop ${dropId},`) && l.includes('Active'))!.split(' ')[0]!;
    await call('ticket_to_phone', { ticketNo });
    const phone = parsePhoneLink(new URL(linkOnPage(folderOf(fan)).link).hash)!;
    const r = await box('/door/scan', { pass: makePass(phone.seller, contract, phone.device) }, door.codes[seller], url);
    record(`the gate admits a ${name} ticket`, phone.seller === seller && r.ok && r.body.ticketNo === ticketNo, JSON.stringify(r.body));
}
for (const l of organiser('staff-list').split('\n').filter((x) => x.includes(eventId))) organiser('staff-revoke', l.match(/[0-9a-f-]{36}/)![0]);

// 5. Both drops reconcile from chain data.
for (const id of [parent, child]) {
    try {
        record(`reconcile drop ${id}`, true, execFileSync('npx', ['tsx', 'scripts/reconcile.ts', id]).toString().trim().split('\n').at(-1) ?? '');
    } catch (err: any) {
        record(`reconcile drop ${id}`, false, String(err.stdout ?? err.message));
    }
}
finish(`${parent} and ${child}`);
