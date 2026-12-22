// End-to-end match day on testnet: agents left on auto mode enter and buy by themselves, tickets go onto phones, two gates
// scan them, and an auditor checks the entries. Needs the services, Fan Passes for the demo agents and the audit key.
// How the agents run is set in scripts/e2e/agents.ts.
// Usage: tsx scripts/e2e/match-day.ts
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sleep } from '@fairseat/core/chain';
import { type DeviceKey, makePass, newDeviceKey, parsePhoneLink } from '@fairseat/core/doorpass';
import { DropsClient } from '@fairseat/core/drops';
import { agent, box, FANS, finish, folderOf, linkOnPage, organiser, record, staffedDoor } from './agents.js';

const drops = new DropsClient();
const contract = drops.address.index.toString();
const eventId = process.env.FAIRSEAT_EVENT_ID ?? `MATCH-DAY-${Date.now().toString(36).toUpperCase()}`;
process.env.FAIRSEAT_EVENT_ID = eventId;
process.env.FAIRSEAT_EVENT_NAME ??= 'Match day test';
const key = (o: any) => Object.keys(o ?? {})[0];

/* 1. The organiser opens a drop and staffs two gates. */
const dropId = organiser('create-drop', '0.6', '1.4', '3', '2', '1', '10').match(/drop (\d+) created/)![1]!;
record('organiser creates a drop', true, `drop ${dropId}, event ${eventId}`);
const gateA = staffedDoor(eventId, 'Gate A').codes.b!;
const gateB = staffedDoor(eventId, 'Gate B').codes.b!;
let second = '';
try {
    staffedDoor(eventId, 'Gate A');
} catch (e: any) {
    second = String(e.stderr ?? e.message);
}
record('a second link with the same name is refused', second.includes('LABEL_TAKEN'));
const stranger = await box('/staff', { eventId, label: 'Mine' });
record('nobody else can make staff links', stranger.status === 401 && stranger.body.error === 'ORGANISER_SIGN_IN');

/* 2. The fans switch auto mode on and leave the rest to their agents. */
const auto = { FAIRSEAT_AUTO_SECONDS: '5' };
const [freja, freja2, mads] = [await agent(FANS[0]!, auto), await agent(FANS[1]!, auto), await agent(FANS[2]!, auto)];
for (const f of FANS) fs.rmSync(path.join(folderOf(f), 'auto-log.json'), { force: true });
const tooMany = await freja('auto_mode', { on: true, events: [eventId], quantity: 10, maxPriceEur: 5 });
record('auto mode cannot go beyond the mandate', tooMany.error && tooMany.text.includes('MANDATE_TICKETS'), tooMany.text);
for (const [name, call, maxPriceEur] of [['Freja', freja, 5], ['Mads', mads, 0.5]] as const) {
    const r = await call('auto_mode', { on: true, events: [eventId], quantity: 2, maxPriceEur });
    record(`${name} switches auto mode on`, !r.error, r.text);
}
const saw = async (call: typeof freja, what: RegExp, seconds: number) => {
    for (const until = Date.now() + seconds * 1000; Date.now() < until; await sleep(2500)) {
        const s = await call('fairseat_status');
        const line = s.text.split('\n').find((l) => what.test(l));
        if (line) return line.trim();
    }
    return undefined;
};
const priced = await saw(mads, new RegExp(`Skipping drop ${dropId} .*price limit`), 150);
record("a price over the fan's limit is not entered", !!priced, priced ?? 'no note');
await mads('auto_mode', { on: true, quantity: 2, maxPriceEur: 2 });
const entered = new RegExp(`entered drop ${dropId} `);
const [f1, m1] = await Promise.all([saw(freja, entered, 90), saw(mads, entered, 90)]);
record('both agents enter by themselves', !!f1 && !!m1, `${f1} / ${m1}`);
const notes = (f: (typeof FANS)[number]) => (JSON.parse(fs.readFileSync(path.join(folderOf(f), 'auto-log.json'), 'utf8')) as { text: string }[]).map((n) => n.text);
const shared = await freja2('enter_drop', { dropId, quantity: 1 });
record("Freja's second agent shares her allowance", shared.error && shared.text.includes('ALLOWANCE_SHARED'), shared.text);

/* 3. The draw happens and the winners' agents buy, with nobody asking. */
const F = { call: freja, fan: FANS[0]! };
const M = { call: mads, fan: FANS[2]! };
const own = async (who: typeof F) => (await who.call('show_tickets')).text.split('\n').filter((l) => l.includes(`(drop ${dropId},`) && l.includes('Active')).map((l) => l.split(' ')[0]!);
let held: [string[], string[]] = [[], []];
for (const until = Date.now() + 6 * 60_000; Date.now() < until; await sleep(4000)) {
    const d: any = await drops.drop(dropId).catch(() => undefined);
    if (Number(d?.sold ?? 0) < 3) continue;
    held = [await own(F), await own(M)];
    if (held[0].length + held[1].length === 3) break;
}
record('auto mode entered, won and bought all 3 seats', held[0].length + held[1].length === 3, `Freja ${held[0].join(', ') || '-'}; Mads ${held[1].join(', ') || '-'}`);
if (held[0].length + held[1].length !== 3) finish(dropId);
const said = [FANS[0]!, FANS[2]!].map(notes);
record('each agent entered once and nothing failed', said.every((n) => n.filter((l) => l.includes(`entered drop ${dropId} `)).length === 1 && !n.some((l) => l.includes('did not work'))), said.flat().find((l) => l.includes('did not work')) ?? '');
const [two, one] = held[0].length === 2 ? [F, M] : [M, F];
const [first, other] = held[0].length === 2 ? held[0] : held[1];
const last = held[0].length === 2 ? held[1][0]! : held[0][0]!;
for (const c of [freja, mads]) await c('auto_mode', { on: false });

/* 4. Tickets go onto phones. */
const phoneOf = async (who: typeof F, ticketNo: string): Promise<DeviceKey> => {
    const r = await who.call('ticket_to_phone', { ticketNo });
    const { link, page } = linkOnPage(folderOf(who.fan));
    const phone = parsePhoneLink(new URL(link).hash)!;
    record(`ticket ${ticketNo} goes onto a phone`, !r.error && !r.text.includes(link) && !r.text.includes(phone.device.sk) && (fs.statSync(page).mode & 0o077) === 0, r.text);
    return phone.device;
};
const lostPhone = await phoneOf(two, first!);
const phone1 = await phoneOf(two, first!);
const phone2 = await phoneOf(two, other!);
const phone3 = await phoneOf(one, last);
const shown = await box(`/phone/${phone1.pk}`);
record('the phone shows its ticket', shown.ok && shown.body.ticketNo === first && shown.body.state === 'Valid', `${shown.body.event?.name}, ${shown.body.ticketNo}, ${shown.body.state}`);

/* 5. The door. */
const scan = (device: DeviceKey, code: string | undefined, at = Date.now()) => box('/door/scan', { pass: makePass('b', contract, device, at) }, code);
const refused = async (step: string, r: Promise<{ ok: boolean; body: any }>, code: string) => {
    const x = await r;
    record(step, !x.ok && x.body.error === code, `${x.body.error ?? 'admitted'}: ${x.body.message ?? ''}`);
};
await refused('a scan without a staff link is refused', scan(phone1, undefined), 'STAFF_ONLY');
await refused('a picture of the code from two minutes ago is refused', scan(phone1, gateA, Date.now() - 120_000), 'PASS_EXPIRED');
await refused('a phone that lost the ticket to another phone is refused', scan(lostPhone, gateA), 'PHONE_REPLACED');
await refused('a made-up phone is refused', scan(newDeviceKey(), gateA), 'UNKNOWN_PHONE_TICKET');
const elsewhere = (await box('/drops')).body.map((d: any) => d.terms.event).find((e: any) => e.id !== eventId && Date.parse(e.ends) > Date.now());
if (elsewhere) await refused(`staff of another event (${elsewhere.id}) cannot admit it`, scan(phone1, staffedDoor(elsewhere.id, `Test ${dropId}`).codes.b), 'WRONG_EVENT');
const started = Date.now();
const both = await Promise.all([scan(phone1, gateA), scan(phone1, gateB)]);
record('two gates scan one ticket at the same moment: one lets it in', both.filter((r) => r.ok).length === 1 && both.some((r) => r.body.error === 'ALREADY_ADMITTED'), `answered in ${Date.now() - started} ms`);
await refused('the same ticket again is refused', scan(phone1, gateB), 'ALREADY_ADMITTED');
const ok2 = await scan(phone2, gateB);
record('the second ticket gets in', ok2.ok && ok2.body.ticketNo === other, JSON.stringify(ok2.body));
const seen = await box(`/phone/${phone1.pk}`);
record('the phone learns that its ticket was used', seen.body.state === 'Admitted' && !!seen.body.admittedAt);
const back = await two.call('return_ticket', { ticketNo: other! });
record('a used ticket cannot be returned', back.error, back.text);
const ret = await one.call('return_ticket', { ticketNo: last });
record('an unused ticket can still be returned', !ret.error, ret.text);
await refused('a returned ticket is refused at the door', scan(phone3, gateA), 'TICKET_NOT_VALID');
const event = await box('/door/event', undefined, gateA);
record('the gate sees the count', event.body.admitted === 2 && event.body.gate === 'Gate A', `${event.body.admitted} of ${event.body.sold} in`);
organiser('staff-revoke', organiser('staff-list').split('\n').find((l) => l.includes(eventId) && l.includes('"Gate B"'))!.split(/\s+/)[2]!);
await refused('a withdrawn staff link stops working', box('/door/event', undefined, gateB), 'STAFF_ONLY');
let waiting = 2;
for (const until = Date.now() + 120_000; waiting && Date.now() < until; await sleep(4000)) waiting = (await box('/door/event', undefined, gateA)).body.waiting;
const d: any = await drops.drop(dropId);
record('both admissions are on chain', waiting === 0 && key(d.status) === 'Drawn' && (await own(two)).length === 0, `${waiting} waiting`);

for (const l of organiser('staff-list').split('\n').filter((l) => l.includes(eventId) || l.includes(`"Test ${dropId}"`))) organiser('staff-revoke', l.match(/[0-9a-f-]{36}/)![0]);
record('the test staff links are withdrawn', !organiser('staff-list').includes(eventId));

/* 6. The auditor checks the entries, and notices when the file was changed. */
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fairseat-audit-')), 'audit.json');
const audit = (...args: string[]) => {
    try {
        return { ok: true, out: execFileSync('npx', ['tsx', 'scripts/audit.ts', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim() };
    } catch (e: any) {
        return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() };
    }
};
const opened = audit('open', dropId, file);
record('the organiser opens the entry evidence', opened.ok, opened.out);
const checked = audit('check', file);
record('the auditor confirms every entry', checked.ok, checked.out.split('\n').at(-1));
const changed = JSON.parse(fs.readFileSync(file, 'utf8'));
changed.records[0].evidence = changed.records[0].evidence.replace(/"quantity\\?":2/, (m: string) => m.replace('2', '1'));
fs.writeFileSync(file, JSON.stringify(changed));
const forged = audit('check', file);
record('a changed record is caught', !forged.ok, forged.out.split('\n').find((l) => /FAIL|not/i.test(l)));
changed.records.shift();
fs.writeFileSync(file, JSON.stringify(changed));
const missing = audit('check', file);
record('a missing record is caught', !missing.ok, missing.out.split('\n').at(-1));
fs.rmSync(path.dirname(file), { recursive: true });
finish(dropId);
