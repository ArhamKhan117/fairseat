#!/usr/bin/env -S npx tsx
// Fairseat fan agent: an MCP server that buys tickets for one fan, within the mandate the fan approved.
// It is a registered agent (Agent Registry) with its own low-balance wallet, holds the Fan Pass the attestor delegated to it,
// checks the seller's badge and signature before every session, and pays over x402 only up to the mandate.
// Run from Claude with: claude mcp add fairseat-fan -- npx tsx agents/fan-agent/src/server.ts
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ed25519 } from '@noble/curves/ed25519';
import { z } from 'zod';
import { verifySeller } from '@fairseat/core/agentauth';
import { json, signedFetch } from '@fairseat/core/agentclient';
import { explorer, grpc, isAlias, jsonReplacer, KEYS_DIR } from '@fairseat/core/chain';
import { TransactionHash } from '@concordium/web-sdk';
import { DropsClient, returnMessage, TICKET_TYPE } from '@fairseat/core/drops';
import { mandateRevoked } from '@fairseat/core/mandate';
import { buildPresentation, doorStatements, FAN_PASS_ENTRY_STATEMENTS } from '@fairseat/core/presentations';
import { deployments, FANPASS_TYPE } from '@fairseat/core/web3id';
import { PAYMENT_TOKEN, payingFetch } from '@fairseat/core/x402';

// The agent signs only with its own account key (FAIRSEAT_KEY_<ROLE> or its key file), never with its owner's phrase.
process.env.FAIRSEAT_NO_PHRASE = '1';
const ROLE = process.env.FAIRSEAT_AGENT_ROLE ?? 'fan_a_agent';
const TOKEN = Number(process.env.FAIRSEAT_AGENT_TOKEN ?? deployments().agents.freja.token);
const BOX_OFFICE = process.env.FAIRSEAT_BOX_OFFICE_URL ?? 'http://localhost:7102';
const BOX_OFFICE_TOKEN = Number(process.env.FAIRSEAT_BOX_OFFICE_TOKEN ?? deployments().agents.boxOffice.token);
// The organiser's seller agents: the box office, and the last-call seller for leftover seats.
type Seller = { name: string; url: string; token: number };
const SELLERS: Seller[] = process.env.FAIRSEAT_SELLERS
    ? JSON.parse(process.env.FAIRSEAT_SELLERS)
    : [
          { name: 'box office', url: BOX_OFFICE, token: BOX_OFFICE_TOKEN },
          { name: 'last call', url: process.env.FAIRSEAT_LAST_CALL_URL ?? 'http://localhost:7104', token: Number(process.env.FAIRSEAT_LAST_CALL_TOKEN ?? deployments().agents.lastCall.token) },
      ];
const ATTESTOR = process.env.FAIRSEAT_ATTESTOR_URL ?? 'http://localhost:7101';
const DIR = process.env.FAIRSEAT_AGENT_DIR ?? path.join(KEYS_DIR, 'agents', ROLE);
const log = (...a: unknown[]) => console.error('[fan-agent]', ...a); // stdout belongs to MCP

type Ticket = { dropId: string; ticketNo: string; holderSk: string; holderPk: string; registry: string; attributes: any; randomness: any; signature: string; returned?: boolean; credited?: boolean };
type Key = { sk: string; pk: string };
// `pending` holds ticket keys made for a reservation before paying for it, so a crash or a lost response never loses them.
// `purchases` counts what this agent spent under each mandate, across both sellers.
type State = {
    enrolment?: { id: string; url: string; holderSk: string; requested?: { maxTickets: number; maxSpend: string; events: string[] } };
    entries: Record<string, { dropKey: string; quantity: number; tx: string }>;
    tickets: Ticket[];
    pending?: Record<string, { reservationId: string; sellerUrl: string; keys: Key[] }>;
    purchases?: { dropId: string; reservationId: string; quantity: number; amount: string; mandateHash: string }[];
};

// Entries and tickets are per drops contract instance (drop ids restart at 0 in a new instance); the Fan Pass is not.
const statePath = path.join(DIR, `state-c${new DropsClient().address.index}.json`);
const passPath = path.join(DIR, 'fanpass.json');
const load = (): State => (fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : { entries: {}, tickets: [] });
const newKey = (): Key => {
    const sk = Buffer.from(ed25519.utils.randomPrivateKey()).toString('hex');
    return { sk, pk: Buffer.from(ed25519.getPublicKey(Buffer.from(sk, 'hex'))).toString('hex') };
};
const save = (s: State) => {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(statePath, JSON.stringify(s, null, 2), { mode: 0o600 });
};
const fanPass = () => (fs.existsSync(passPath) ? JSON.parse(fs.readFileSync(passPath, 'utf8')) : undefined);
const agent = signedFetch(ROLE, TOKEN);
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const refuse = (code: string, why: string) => ({ ...text(`REFUSED ${code}: ${why}`), isError: true });

const sellerCheckedAt = new Map<string, number>();
/** The registry owner of each verified seller agent: the only account this agent will pay through that seller. */
const sellerOwner = new Map<string, string>();
/** A seller must sign our fresh challenge with the wallet registered for its agent token and pass every badge check. */
/** One A2A JSON-RPC message/send to a seller agent, with a data part; returns the data the seller answers with. */
async function a2a(s: Seller, data: Record<string, unknown>) {
    const r = await json(
        await fetch(`${s.url}/a2a`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method: 'message/send', params: { message: { role: 'user', messageId: crypto.randomUUID(), parts: [{ kind: 'data', data }] } } }),
        }),
    );
    if (r.error) throw Object.assign(new Error(r.error.message), { code: 'A2A_ERROR' });
    return r.result?.parts?.find((p: any) => p.kind === 'data')?.data;
}

async function checkSeller(s: Seller) {
    if (Date.now() - (sellerCheckedAt.get(s.url) ?? 0) < 10 * 60_000) return;
    const challenge = crypto.randomBytes(16).toString('hex');
    const proof = await a2a(s, { action: 'identity', challenge });
    const rec = await verifySeller(s.token, challenge, proof, s.url);
    sellerOwner.set(s.url, rec.owner);
    sellerCheckedAt.set(s.url, Date.now());
}

const dropSeller = new Map<string, Seller>();
/** The verified seller that lists `dropId`. */
async function sellerOf(dropId: string): Promise<Seller> {
    const hit = dropSeller.get(dropId);
    if (hit) return hit;
    for (const s of SELLERS) {
        const r = await fetch(`${s.url}/drops/${dropId}`).catch(() => undefined);
        if (r?.ok) {
            await checkSeller(s);
            dropSeller.set(dropId, s);
            return s;
        }
    }
    throw Object.assign(new Error(`no seller lists drop ${dropId}`), { code: 'UNKNOWN_DROP' });
}

/** Runs a tool body; known failures become reason-coded refusals. */
// Tool calls run one at a time: each reads and writes the state file (keys, purchases), so two calls in parallel could
// both pass the mandate check on the same snapshot or overwrite each other's keys.
let toolQueue: Promise<unknown> = Promise.resolve();
const guarded = (fn: (args: any) => Promise<ReturnType<typeof text>>) => (args: any) => {
    const run = toolQueue.then(async () => {
        try {
            return await fn(args);
        } catch (e: any) {
            log(e?.stack ?? e);
            return refuse(e.code ?? 'ERROR', e.message ?? String(e));
        }
    });
    toolQueue = run.catch(() => undefined);
    return run;
};

/** Credits returned tickets against the mandate only once their refund is recorded on chain (the money is back). */
async function creditRefunds(s: State) {
    for (const t of s.tickets.filter((x) => x.returned && !x.credited)) {
        const v: any = await new DropsClient(BigInt(t.registry)).ticket(t.holderPk).catch(() => undefined);
        if (Object.keys(v?.refund ?? {})[0] !== 'Recorded') continue;
        const bought = (s.purchases ?? []).find((x) => x.dropId === t.dropId && x.quantity > 0);
        if (bought) (s.purchases ??= []).push({ dropId: t.dropId, reservationId: `refund:${t.holderPk.slice(0, 16)}`, quantity: -1, amount: `-${BigInt(bought.amount) / BigInt(bought.quantity)}`, mandateHash: bought.mandateHash });
        t.credited = true;
    }
}

const server = new McpServer({ name: 'fairseat-fan-agent', version: '1.1.0' });

server.registerTool(
    'fairseat_status',
    { description: "Shows this agent's registry identity, its Fan Pass, the fan's mandate (limits) and its entries and tickets." },
    guarded(async () => {
        const p = fanPass();
        const s = load();
        return text(
            [
                `Agent ${TOKEN} (wallet role ${ROLE}).`,
                p?.status === 'issued'
                    ? `Fan Pass issued (registry ${p.pass.registry}); mandate: up to ${p.mandate.maxTickets} tickets, ${Number(p.mandate.maxSpend.amount) / 1e6} ${p.mandate.maxSpend.token}, events ${p.mandate.events.join(', ')}, until ${p.mandate.expires}.`
                    : s.enrolment
                      ? `Fan Pass pending: ask the fan to open ${s.enrolment.url}, then call collect_fan_pass.`
                      : 'No Fan Pass yet: call request_fan_pass.',
                `Entries: ${Object.entries(s.entries).map(([d, e]) => `drop ${d} x${e.quantity}`).join(', ') || 'none'}.`,
                `Tickets: ${s.tickets.filter((t) => !t.returned).map((t) => t.ticketNo).join(', ') || 'none'}.`,
            ].join('\n'),
        );
    }),
);

server.registerTool(
    'request_fan_pass',
    {
        description:
            "Starts enrolment: makes a fresh key for this agent's Fan Pass and returns a link the fan must open in their browser to prove age and residence once and approve the mandate in their own wallet.",
        inputSchema: {
            maxTickets: z.number().int().min(1).max(10).default(2),
            maxSpendEur: z.number().positive().default(50),
            days: z.number().int().min(1).max(90).default(30),
            events: z.array(z.string()).min(1).max(20).default(['*']).describe("Event ids the fan allows (from find_drops), or ['*'] for any event of this organiser"),
        },
    },
    guarded(async ({ maxTickets, maxSpendEur, days, events }) => {
        const holderSk = Buffer.from(ed25519.utils.randomPrivateKey()).toString('hex');
        const holderKey = Buffer.from(ed25519.getPublicKey(Buffer.from(holderSk, 'hex'))).toString('hex');
        const e = await json(await agent(`${ATTESTOR}/enrolments`, { body: { holderKey, maxTickets, maxSpend: String(Math.round(maxSpendEur * 1e6)), days, events } }));
        const s = load();
        s.enrolment = { id: e.id, url: e.url, holderSk, requested: { maxTickets, maxSpend: String(Math.round(maxSpendEur * 1e6)), events } };
        save(s);
        return text(`Ask the fan to open this link, connect Concordium Wallet for Web with the account that owns agent ${TOKEN}, prove once and approve the mandate:\n${e.url}\nThen call collect_fan_pass.`);
    }),
);

server.registerTool(
    'collect_fan_pass',
    { description: 'Collects the Fan Pass and the approved mandate once the fan has finished the enrolment page.' },
    guarded(async () => {
        const s = load();
        if (!s.enrolment) return refuse('NO_ENROLMENT', 'call request_fan_pass first');
        const r = await json(await agent(`${ATTESTOR}/enrolments/${s.enrolment.id}/pass`));
        if (r.status !== 'issued') return text(`Not ready yet (${r.status}). The fan still needs to finish ${s.enrolment.url}.`);
        // Check what the fan consented to: the mandate is the one this agent asked for, it hashes to the mandate hash, and the
        // consent transaction on chain anchors exactly that hash.
        const m = r.mandate;
        const want = s.enrolment.requested;
        if (crypto.createHash('sha256').update(JSON.stringify(m)).digest('hex') !== r.mandateHash) return refuse('MANDATE_HASH_MISMATCH', 'the mandate does not hash to its mandate hash');
        if (m.agentToken !== TOKEN || (want && (m.maxTickets !== want.maxTickets || m.maxSpend.amount !== want.maxSpend || JSON.stringify(m.events) !== JSON.stringify(want.events)))) {
            return refuse('MANDATE_CHANGED', `the mandate differs from the one requested: ${JSON.stringify(m)}`);
        }
        const st: any = await grpc().getBlockItemStatus(TransactionHash.fromHexString(r.consentTx));
        const summary = JSON.stringify(st?.outcome?.summary ?? {}, jsonReplacer);
        const expected = Buffer.from(JSON.stringify({ fairseat: 'consent/v1', mandate: r.mandateHash })).toString('hex');
        if (st?.status !== 'finalized' || !summary.includes(expected) || !isAlias(String(JSON.parse(summary).sender ?? ''), m.fan)) {
            return refuse('CONSENT_MISMATCH', `consent ${explorer.tx(r.consentTx)} does not anchor this mandate from the fan's account`);
        }
        fs.writeFileSync(passPath, JSON.stringify({ holderSk: s.enrolment.holderSk, ...r }, null, 2), { mode: 0o600 });
        delete s.enrolment;
        save(s);
        return text(`Fan Pass collected (fan id ${r.pass.attributes.fanId.slice(0, 8)}...). Mandate: up to ${r.mandate.maxTickets} tickets and ${Number(r.mandate.maxSpend.amount) / 1e6} ${r.mandate.maxSpend.token}; consent ${explorer.tx(r.consentTx)}.`);
    }),
);

server.registerTool(
    'find_drops',
    { description: "Lists ticket drops from the organiser's seller agents (box office and last call), after checking each seller's badge and signature; refuses an impostor seller." },
    guarded(async () => {
        const lines: string[] = [];
        let refused: string | undefined;
        for (const s of SELLERS) {
            try {
                await checkSeller(s);
            } catch (e: any) {
                if (e?.code) {
                    refused = `${e.code}: ${s.name} (${s.url}) ${e.message}`;
                    continue;
                }
                lines.push(`${s.name}: unreachable, skipped.`);
                continue;
            }
            const list: any[] = await a2a(s, { action: 'list_drops' });
            lines.push(`${s.name} verified (agent ${s.token}, badge valid, signed our challenge): ${list.length} drop(s).`);
            for (const d of list) {
                const t = d.terms;
                dropSeller.set(String(d.dropId), s);
                const status = d.status ?? Object.keys(d.chain?.status ?? {})[0] ?? 'unknown';
                const lc = t.lastCall ? ` Last call for drop ${t.lastCall.parentDrop}'s ${t.lastCall.seats} unsold seat(s).` : '';
                lines.push(
                    `Drop ${d.dropId}: ${t.event.name} (${t.event.id}), tier ${t.tier}, ${Number(t.price.amount) / 10 ** t.price.decimals} ${t.price.token} face value, ${t.supply} seats, up to ${t.capPerFan} per identity document; entry ${t.entry.opens} to ${t.entry.closes}; status ${status}.${lc}`,
                );
            }
        }
        if (refused) return refuse(refused.split(':')[0], refused.slice(refused.indexOf(':') + 2) + (lines.length ? `\n${lines.join('\n')}` : ''));
        return text(lines.join('\n'));
    }),
);

server.registerTool(
    'enter_drop',
    { description: "Enters the draw for a drop with the fan's Fan Pass and mandate. One entry per identity document per organiser, shared by all of the fan's agents.", inputSchema: { dropId: z.string(), quantity: z.number().int().min(1) } },
    guarded(async ({ dropId, quantity }) => {
        const seller = await sellerOf(dropId);
        const p = fanPass();
        if (p?.status !== 'issued') return refuse('NO_FAN_PASS', 'no Fan Pass yet; call request_fan_pass');
        if (quantity > p.mandate.maxTickets) return refuse('MANDATE_TICKETS', `the fan allowed at most ${p.mandate.maxTickets} tickets`);
        if (Date.parse(p.mandate.expires) <= Date.now()) return refuse('MANDATE_EXPIRED', "the fan's mandate has expired; ask the fan to approve a new one");
        if (await mandateRevoked(String(p.mandate.fan), p.mandateHash)) return refuse('MANDATE_REVOKED', 'the fan revoked this mandate; ask the fan to approve a new one');
        const listing = await json(await fetch(`${seller.url}/drops/${dropId}`));
        if (!p.mandate.events.includes('*') && !p.mandate.events.includes(listing.terms.event.id)) {
            return refuse('MANDATE_EVENT', `the fan's mandate covers ${p.mandate.events.join(', ')}, not ${listing.terms.event.id}`);
        }
        const c = await json(await fetch(`${seller.url}/challenges`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ purpose: 'entry', dropId }) }));
        const presentation = await buildPresentation({
            registryIndex: BigInt(p.pass.registry),
            credType: FANPASS_TYPE,
            holderSk: p.holderSk,
            holderPk: p.pass.holderKey,
            attributes: p.pass.attributes,
            randomness: p.pass.randomness,
            signature: p.pass.signature,
            statements: FAN_PASS_ENTRY_STATEMENTS,
            challenge: c.challenge,
        });
        const r = await json(
            await agent(`${seller.url}/drops/${dropId}/entries`, {
                body: { quantity, challenge: c.challenge, fanPass: presentation, mandate: p.mandate, mandateHash: p.mandateHash, consentTx: p.consentTx },
            }),
        );
        const s = load();
        s.entries[dropId] = { dropKey: r.dropKey, quantity, tx: r.tx };
        save(s);
        return text(`Entered drop ${dropId} for ${quantity} ticket(s). Entry recorded on chain: ${r.tx}`);
    }),
);

server.registerTool(
    'check_draw',
    { description: "Shows this fan's place in a drop's draw: rank and how many tickets were allocated.", inputSchema: { dropId: z.string() } },
    guarded(async ({ dropId }) => {
        const e = load().entries[dropId];
        if (!e) return refuse('NO_ENTRY', `no entry in drop ${dropId}`);
        const v = await json(await fetch(`${(await sellerOf(dropId)).url}/drops/${dropId}/entries/${e.dropKey}`));
        return text(`Drop ${dropId}: ${JSON.stringify(v)}`);
    }),
);

server.registerTool(
    'buy_tickets',
    { description: "Buys allocated tickets: reserves, pays over x402 from this agent's wallet straight to the organiser (fee sponsored), and receives the tickets as credentials.", inputSchema: { dropId: z.string(), quantity: z.number().int().min(1) } },
    guarded(async ({ dropId, quantity }) => {
        const seller = await sellerOf(dropId);
        const p = fanPass();
        if (p?.status !== 'issued') return refuse('NO_FAN_PASS', 'no Fan Pass yet; call request_fan_pass');
        const s = load();
        s.pending ??= {};
        s.purchases ??= [];
        const e = s.entries[dropId];
        if (!e) return refuse('NO_ENTRY', `enter drop ${dropId} first`);
        if (p.mandate.maxSpend.token !== PAYMENT_TOKEN) return refuse('MANDATE_TOKEN', 'the mandate is for another token');
        const keep = (paid: any, reservationId: string, amount: string, count: number, keys: Key[]) => {
            for (const t of paid.tickets) {
                const k = keys.find((x) => x.pk === t.holderKey);
                if (!k) continue;
                s.tickets.push({ dropId, ticketNo: t.ticketNo, holderSk: k.sk, holderPk: k.pk, registry: paid.registry, attributes: t.attributes, randomness: t.randomness, signature: t.signature });
            }
            s.purchases!.push({ dropId, reservationId, quantity: count, amount, mandateHash: p.mandateHash });
            delete s.pending![dropId];
            save(s);
        };
        // A purchase that was paid and confirmed while this agent was not listening: fetch its tickets with the saved keys.
        const pend = s.pending[dropId];
        if (pend) {
            const back: any = await agent(`${pend.sellerUrl}/reservations/${pend.reservationId}/tickets`).then((r) => json(r)).catch(() => undefined);
            if (back?.state === 'confirmed' && back.tickets?.length) {
                keep(back, pend.reservationId, String(back.amount ?? '0'), back.tickets.length, pend.keys);
                return text(`Recovered ${back.tickets.length} ticket(s) from an earlier purchase: ${back.tickets.map((t: any) => t.ticketNo).join(', ')}.`);
            }
        }
        if (Date.parse(p.mandate.expires) <= Date.now()) return refuse('MANDATE_EXPIRED', 'the fan\'s mandate has expired; ask the fan to approve a new one');
        if (await mandateRevoked(String(p.mandate.fan), p.mandateHash)) return refuse('MANDATE_REVOKED', 'the fan revoked this mandate; ask the fan to approve a new one');
        // Everything that can be checked before reserving is checked first, so a refusal never leaves a reservation holding
        // seats. Recipient allowlist: pay only the seller agent's registry owner, and only if that account is also the drop's
        // organiser on chain; pay only the on-chain price times the tickets, and only at the seller's own address.
        await checkSeller(seller);
        const owner = sellerOwner.get(seller.url);
        const chainDrop: any = await new DropsClient().drop(dropId);
        const organiser = String(chainDrop.organiser);
        if (!owner || !isAlias(organiser, owner)) return refuse('PAYEE_NOT_SELLER_OWNER', `drop ${dropId} was created by ${organiser}, not by the owner of the seller agent ${seller.token}`);
        if (!pend) {
            // The fan's limits hold across both sellers: this agent counts its own purchases under the mandate.
            await creditRefunds(s);
            const mine0 = s.purchases.filter((x) => x.mandateHash === p.mandateHash);
            const spent0 = mine0.reduce((a, x) => a + BigInt(x.amount), 0n);
            const bought0 = mine0.reduce((a, x) => a + x.quantity, 0);
            const cost = BigInt(chainDrop.price) * BigInt(quantity);
            if (spent0 + cost > BigInt(p.mandate.maxSpend.amount)) return refuse('MANDATE_SPEND', `this would bring spending to ${spent0 + cost}, over the fan's limit ${p.mandate.maxSpend.amount}`);
            if (bought0 + quantity > p.mandate.maxTickets) return refuse('MANDATE_TICKETS', `this would make ${bought0 + quantity} tickets, over the fan's limit ${p.mandate.maxTickets}`);
        }
        const res = await json(await agent(`${seller.url}/drops/${dropId}/reservations`, { body: { dropKey: e.dropKey, quantity } }));
        const count = Number(res.quantity ?? quantity);
        if (!isAlias(String(res.payTo), organiser)) return refuse('PAYEE_NOT_ORGANISER', `the seller asked for payment to ${res.payTo}, not the drop's organiser ${organiser}`);
        if (BigInt(res.amount) !== BigInt(chainDrop.price) * BigInt(count)) return refuse('PRICE_MISMATCH', `the seller asked for ${res.amount}, but the drop's price on chain is ${chainDrop.price} per ticket`);
        if (new URL(String(res.pay)).origin !== new URL(seller.url).origin) return refuse('PAY_URL_ELSEWHERE', `the payment address ${res.pay} is not at the seller ${seller.url}`);
        let keys: Key[];
        let paid: any;
        if (res.paid) {
            // Paid earlier, confirm still pending: retry with the same keys, signed, and pay nothing.
            if (!pend || pend.reservationId !== String(res.reservationId)) return refuse('LOST_KEYS', `reservation ${res.reservationId} is paid but its ticket keys are not on this machine`);
            keys = pend.keys;
            paid = await json(await agent(res.pay, { body: { holders: keys.map((k) => k.pk) } }));
        } else {
            // The fan's limits hold across both sellers: this agent counts its own purchases under the mandate.
            const mine = s.purchases.filter((x) => x.mandateHash === p.mandateHash);
            const spent = mine.reduce((a, x) => a + BigInt(x.amount), 0n);
            const bought = mine.reduce((a, x) => a + x.quantity, 0);
            if (spent + BigInt(res.amount) > BigInt(p.mandate.maxSpend.amount)) return refuse('MANDATE_SPEND', `this would bring spending to ${spent + BigInt(res.amount)}, over the fan's limit ${p.mandate.maxSpend.amount}`);
            if (bought + count > p.mandate.maxTickets) return refuse('MANDATE_TICKETS', `this would make ${bought + count} tickets, over the fan's limit ${p.mandate.maxTickets}`);
            keys = pend?.reservationId === String(res.reservationId) ? pend.keys : Array.from({ length: count }, newKey);
            s.pending[dropId] = { reservationId: String(res.reservationId), sellerUrl: seller.url, keys };
            save(s); // keys are on disk before any money moves
            // x402: the first request gets 402, the wrapper pays within the spend cap and retries.
            paid = await json(
                await payingFetch(ROLE, BigInt(p.mandate.maxSpend.amount) - spent, { allowedPayTo: [organiser], exactAmount: BigInt(res.amount) })(res.pay, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ holders: keys.map((k) => k.pk) }),
                }),
            );
        }
        keep(paid, String(res.reservationId), String(res.amount), count, keys);
        return text(`Bought ${paid.tickets.length} ticket(s): ${paid.tickets.map((t: any) => t.ticketNo).join(', ')}.\nPayment to the organiser: ${paid.payment}\nTickets recorded: ${paid.confirm}`);
    }),
);

server.registerTool(
    'show_tickets',
    { description: "Lists this agent's tickets with their on-chain status (Active, or Revoked once admitted, returned or cancelled)." },
    guarded(async () => {
        const s = load();
        if (!s.tickets.length) return text('No tickets.');
        const lines = [];
        for (const t of s.tickets) {
            const st = await new DropsClient(BigInt(t.registry)).credentialStatus(t.holderPk).catch(() => '?');
            lines.push(`${t.ticketNo} (drop ${t.dropId}, ${t.attributes.eventId}, tier ${t.attributes.tier}): ${JSON.stringify(st)}`);
        }
        return text(lines.join('\n'));
    }),
);

server.registerTool(
    'return_ticket',
    { description: 'Returns a ticket at face value: the next fan in the draw order gets the seat (the seller never chooses the buyer), and a refund is recorded as owed.', inputSchema: { ticketNo: z.string() } },
    guarded(async ({ ticketNo }) => {
        const s = load();
        const t = s.tickets.find((x) => x.ticketNo === ticketNo && !x.returned);
        if (!t) return refuse('UNKNOWN_TICKET', `no active ticket ${ticketNo}`);
        const drops = new DropsClient(BigInt(t.registry));
        const entry: any = await drops.view('credentialEntry', t.holderPk);
        const nonce = BigInt(entry.revocation_nonce);
        // The signed return is valid for ten minutes only, so nobody can hold it back and use it later.
        const validUntil = new Date(Math.floor((Date.now() + 10 * 60_000) / 1000) * 1000);
        const msg = returnMessage(BigInt(t.registry), t.holderPk, nonce, BigInt(validUntil.getTime()));
        const signature = Buffer.from(ed25519.sign(msg, Buffer.from(t.holderSk, 'hex'))).toString('hex');
        const r = await json(
            await fetch(`${(await sellerOf(t.dropId)).url}/tickets/${t.holderPk}/return`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ signature, validUntil: validUntil.toISOString() }),
            }),
        );
        t.returned = true;
        // The ticket stops counting against the mandate only once its refund is recorded (see creditRefunds).
        save(s);
        return text(`Returned ${ticketNo}; the seat goes to the next fan in the draw order. ${r.tx}`);
    }),
);

server.registerTool(
    'door_proof',
    {
        description: "Answers a door scanner's challenge with a proof that reveals the ticket's event, tier and number, never the fan. With submit=true it hands the proof to the box office door check.",
        inputSchema: { dropId: z.string(), ticketNo: z.string(), challenge: z.string(), submit: z.boolean().default(false) },
    },
    guarded(async ({ dropId, ticketNo, challenge, submit }) => {
        const t = load().tickets.find((x) => x.ticketNo === ticketNo && x.dropId === dropId && !x.returned);
        if (!t) return refuse('UNKNOWN_TICKET', `no active ticket ${ticketNo} in drop ${dropId}`);
        const presentation = await buildPresentation({
            registryIndex: BigInt(t.registry),
            credType: TICKET_TYPE,
            holderSk: t.holderSk,
            holderPk: t.holderPk,
            attributes: { ...t.attributes, faceValueCents: BigInt(t.attributes.faceValueCents) },
            randomness: t.randomness,
            signature: t.signature,
            statements: doorStatements(t.attributes.eventId),
            challenge,
        });
        if (!submit) return text(presentation);
        const r = await json(await fetch(`${(await sellerOf(dropId)).url}/door/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dropId, challenge, presentation }) }));
        return text(`Door: admitted to ${r.event}, tier ${r.tier}, ticket ${r.ticketNo}. ${r.tx}`);
    }),
);

await server.connect(new StdioServerTransport());
log(`agent ${TOKEN} ready (sellers ${SELLERS.map((x) => x.url).join(', ')}, attestor ${ATTESTOR})`);
