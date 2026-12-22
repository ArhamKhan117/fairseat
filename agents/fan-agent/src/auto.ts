// Auto mode: the agent watches the sellers by itself, enters the draws its fan named, and buys what it wins in time.
// The fan switches it on and sets the rules; the mandate still caps everything. Each action goes through the same functions as
// the assistant's tools, one at a time, and what happened is kept so the fan can ask about it later.
import fs from 'node:fs';
import path from 'node:path';
import { sleep } from '@fairseat/core/chain';
import { DropsClient } from '@fairseat/core/drops';
import { signerFor } from '@fairseat/core/tx';
import { tokenBalance } from '@fairseat/core/tokens';
import { a2a, alone, attempt, buyTickets, checkSeller, DIR, enterDrop, fanPass, load, log, refuse, type Result, ROLE, SELLERS, text, writePrivate } from './fan.js';

export type AutoRules = { on: boolean; events: string[]; quantity: number; maxPrice: number; since: string };
type Note = { at: string; text: string };

const RULES = path.join(DIR, 'auto.json');
const NOTES = path.join(DIR, 'auto-log.json');
const TICK = path.join(DIR, 'auto-tick');
const EVERY_MS = Number(process.env.FAIRSEAT_AUTO_SECONDS ?? 60) * 1000;
const read = <T>(file: string): T | undefined => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined);
/** "98.5" with 6 decimals is 98500000 of the token's smallest unit. */
const toUnits = (amount: string, decimals: number) => {
    const [whole = '0', part = ''] = String(amount).split('.');
    return BigInt(whole + part.slice(0, decimals).padEnd(decimals, '0'));
};

export const autoRules = () => read<AutoRules>(RULES);
export const autoNotes = (n = 8) => (read<Note[]>(NOTES) ?? []).slice(-n);

let onNote: (line: string) => void = (line) => log(line);
export const setNoteListener = (fn: (line: string) => void) => void (onNote = fn);
function note(line: string) {
    writePrivate(NOTES, [...(read<Note[]>(NOTES) ?? []), { at: new Date().toISOString(), text: line }].slice(-200));
    onNote(line);
}

const describe = (r: AutoRules) =>
    `enters ${r.events.includes('*') ? 'any event' : r.events.join(', ')} for up to ${r.quantity} ticket(s) at up to ${r.maxPrice} EUR each, and buys what it wins`;

export async function setAuto(p: { on: boolean; events?: string[]; quantity?: number; maxPriceEur?: number }): Promise<Result> {
    const before = autoRules();
    if (!p.on) {
        if (before) writePrivate(RULES, { ...before, on: false });
        return text('Auto mode is off. Entries already made stay in their draws; the fan can still buy by asking.');
    }
    const pass = fanPass();
    if (pass?.status !== 'issued') return refuse('NO_FAN_PASS', 'the fan must approve a Fan Pass and its limits first; call request_fan_pass');
    const events = p.events ?? before?.events;
    const quantity = p.quantity ?? before?.quantity;
    const maxPrice = p.maxPriceEur ?? before?.maxPrice;
    if (!events?.length || !quantity || !maxPrice) return refuse('AUTO_RULES_MISSING', 'ask the fan which events, how many tickets per event and the highest price per ticket');
    const allowed: string[] = pass.mandate.events;
    const outside = allowed.includes('*') ? [] : events.filter((e) => !allowed.includes(e));
    if (outside.length) return refuse('MANDATE_EVENT', `the fan's mandate does not cover ${outside.join(', ')}`);
    if (quantity > pass.mandate.maxTickets) return refuse('MANDATE_TICKETS', `the fan allowed at most ${pass.mandate.maxTickets} tickets`);
    const rules: AutoRules = { on: true, events, quantity, maxPrice, since: new Date().toISOString() };
    writePrivate(RULES, rules);
    return text(
        [
            `Auto mode is on: it ${describe(rules)}, within the fan's mandate (${pass.mandate.maxTickets} tickets and ${Number(pass.mandate.maxSpend.amount) / 1e6} ${pass.mandate.maxSpend.token} in all, until ${pass.mandate.expires}).`,
            'To keep it going when this assistant is closed, run "fairseat-fan auto" in a terminal.',
        ].join('\n'),
    );
}

export function autoStatus(): string[] {
    const r = autoRules();
    if (!r?.on) return ['Auto mode: off.'];
    return [`Auto mode: on; it ${describe(r)}.`, ...autoNotes(5).map((n) => `  ${n.at.slice(0, 16).replace('T', ' ')} ${n.text}`)];
}

/** What went wrong is said once, then tried again later: soon for passing trouble, rarely for a refusal that will not change by itself. */
const holdUntil = new Map<string, number>();
const held = (key: string) => (holdUntil.get(key) ?? 0) > Date.now();
/** Codes in small letters come from the payment check, for example when the node does not answer for a moment. */
const PASSING = /^([a-z]|ERROR|BUSY|INTERNAL|CONTRACT_REJECTED|RATE_LIMITED|MANDATE_CHECK_UNAVAILABLE|PAYMENT_|CHALLENGE_EXPIRED|A2A_ERROR|RESERVATION_EXPIRED|50\d)/;
const failures = new Map<string, number>();
function hold(key: string, r: Result, what: string) {
    const reason = r.content[0]!.text.replace(/^REFUSED /, '').split('\n')[0]!;
    const passing = PASSING.test(reason);
    const n = (failures.get(key) ?? 0) + 1;
    failures.set(key, n);
    holdUntil.set(key, Date.now() + (passing ? Math.min(10 * 60_000, EVERY_MS * n) : 6 * 60 * 60_000));
    if (n === 1 || !passing) note(`${what} did not work: ${reason}${passing ? '. It will try again.' : ''}`);
    else log(`${what}: ${reason} (attempt ${n})`);
}
const sayOnce = (key: string, line: string) => {
    if (held(key)) return;
    holdUntil.set(key, Date.now() + 24 * 60 * 60_000);
    note(line);
};

/** Another assistant on this computer already did it, or there is nothing to do. */
const NOTHING = text('');

/** One round: buy what was won, then enter what is open. */
export async function autoRound() {
    const rules = autoRules();
    if (!rules?.on) return;
    // Two processes on this computer (say, two assistants) share one round instead of doubling the work.
    const last = fs.existsSync(TICK) ? fs.statSync(TICK).mtimeMs : 0;
    if (Date.now() - last < EVERY_MS * 0.75) return;
    fs.writeFileSync(TICK, '', { mode: 0o600 });

    const pass = fanPass();
    if (pass?.status !== 'issued') return sayOnce('pass', 'Waiting for a Fan Pass.');
    const m = pass.mandate;
    if (Date.parse(m.expires) <= Date.now()) return sayOnce(`expired:${pass.mandateHash}`, "The fan's mandate has expired; ask the fan to approve a new one.");
    const wanted = (event: string) => (rules.events.includes('*') || rules.events.includes(event)) && (m.events.includes('*') || m.events.includes(event));

    const listed: { dropId: string; terms: any; status: string | null }[] = [];
    for (const s of SELLERS) {
        try {
            await checkSeller(s);
            listed.push(...(await a2a(s, { action: 'list_drops' })));
        } catch (e: any) {
            log(`${s.name}: ${e?.code ?? ''} ${e?.message ?? e}`);
            if (e?.code) sayOnce(`seller:${s.url}`, `Skipping the ${s.name}: ${e.code}.`);
        }
    }

    /** What the mandate still allows, counting what this agent already bought under it. */
    const left = () => {
        const mine = (load().purchases ?? []).filter((x) => x.mandateHash === pass.mandateHash);
        return { tickets: m.maxTickets - mine.reduce((a, x) => a + x.quantity, 0), spend: BigInt(m.maxSpend.amount) - mine.reduce((a, x) => a + BigInt(x.amount), 0n) };
    };
    const affordable = (price: bigint, want: number) => {
        const l = left();
        return Math.max(0, Math.min(want, l.tickets, price > 0n ? Number(l.spend / price) : want));
    };
    let waitingTickets = 0; // tickets asked for in draws still to come: they may all be won
    let waitingSpend = 0n;

    for (const d of listed) {
        if (stopping) return;
        const entry = load().entries[d.dropId];
        if (!entry || Date.parse(d.terms.event.ends) <= Date.now()) continue;
        const price = BigInt(d.terms.price.amount);
        if (d.status === 'Open' || d.status === 'Drawing') {
            waitingTickets += entry.quantity;
            waitingSpend += price * BigInt(entry.quantity);
            continue;
        }
        if (d.status !== 'Drawn' || !wanted(d.terms.event.id) || held(`buy:${d.dropId}`)) continue;
        // Looked up and bought in one turn, so another assistant on this computer cannot have bought the same seats in between.
        const r = await alone(async () => {
            const place: any = await new DropsClient().entry(d.dropId, entry.dropKey).catch(() => undefined);
            if (!place) return NOTHING;
            const free = Number(place.allocated) - Number(place.bought);
            if (free <= 0) {
                if (Number(place.bought) === 0) sayOnce(`lost:${d.dropId}`, `Drop ${d.dropId} (${d.terms.event.name}) is drawn: no seat so far. It buys if a seat comes free.`);
                return NOTHING;
            }
            const count = load().pending?.[d.dropId] ? free : affordable(price, free);
            if (!count) {
                sayOnce(`limit:${d.dropId}`, `Won ${free} ticket(s) in drop ${d.dropId}, but the fan's limits are used up.`);
                return NOTHING;
            }
            return buyTickets({ dropId: d.dropId, quantity: count });
        });
        if (r === NOTHING) continue;
        if (r.isError) hold(`buy:${d.dropId}`, r, `Buying in drop ${d.dropId}`);
        else {
            failures.delete(`buy:${d.dropId}`);
            note(`${d.terms.event.name}: ${r.content[0]!.text.split('\n')[0]}`);
        }
    }

    for (const d of listed) {
        if (stopping) return;
        const now = Date.now();
        const t = d.terms;
        if (load().entries[d.dropId] || held(`enter:${d.dropId}`) || d.status !== 'Open' || !wanted(t.event.id)) continue;
        // A few seconds inside the window on both sides, so clocks that differ a little do not cost an entry.
        if (now < Date.parse(t.entry.opens) + 2_000 || now > Date.parse(t.entry.closes) - 10_000) continue;
        const price = BigInt(t.price.amount);
        if (t.price.token !== m.maxSpend.token || Number(price) / 10 ** t.price.decimals > rules.maxPrice) {
            sayOnce(`price:${d.dropId}`, `Skipping drop ${d.dropId} (${t.event.name}): ${Number(price) / 10 ** t.price.decimals} ${t.price.token} is over the fan's price limit.`);
            continue;
        }
        const l = left();
        const spendLeft = l.spend - waitingSpend;
        const quantity = Math.min(rules.quantity, t.capPerFan, l.tickets - waitingTickets, price > 0n ? Number(spendLeft / price) : rules.quantity);
        if (quantity < 1) {
            sayOnce(`room:${d.dropId}`, `Skipping drop ${d.dropId} (${t.event.name}): the fan's limits are already spoken for.`);
            continue;
        }
        const { balance } = await tokenBalance(signerFor(ROLE).address.address, t.price.token); // in whole tokens, for example "98.000000"
        if (toUnits(balance, t.price.decimals) < waitingSpend + price * BigInt(quantity)) {
            sayOnce(`money:${d.dropId}`, `Not entering drop ${d.dropId} (${t.event.name}) yet: the agent's account needs more ${t.price.token} to pay if it wins.`);
            continue;
        }
        const r = await alone(async () => (load().entries[d.dropId] ? NOTHING : enterDrop({ dropId: d.dropId, quantity })));
        if (r === NOTHING) continue;
        if (r.isError) hold(`enter:${d.dropId}`, r, `Entering drop ${d.dropId}`);
        else {
            waitingTickets += quantity;
            waitingSpend += price * BigInt(quantity);
            note(`${t.event.name}: entered drop ${d.dropId} for ${quantity} ticket(s); the draw is after ${t.entry.closes.slice(0, 16).replace('T', ' ')} UTC.`);
        }
    }
}

let stopping = false;
/** Ends auto mode in this process, after whatever is on its way (a payment, say) has finished. */
export async function stopAuto() {
    stopping = true;
    await alone(async () => NOTHING);
}

/** Keeps going until the process ends; a round that fails is noted for the fan once, and the next one starts on time. */
export async function autoLoop() {
    while (!stopping) {
        const r = await attempt(async () => (await autoRound(), text('')));
        if (r.isError) hold('round', r, 'Checking for tickets');
        else failures.delete('round');
        await sleep(EVERY_MS);
    }
}
