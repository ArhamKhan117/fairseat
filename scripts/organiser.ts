// Organiser tool (the organiser account signs; testnet stand-in until a Global FinReg company identity exists).
// Usage:
//   tsx scripts/organiser.ts create-drop [opensInMin=1] [entryMin=5] [supply=3] [cap=2] [priceEur=25] [ttlMin=10] [buyWindowMin=60]
//   tsx scripts/organiser.ts create-last-call <parentDropId> [opensInMin=1] [entryMin=3]   leftover seats, sold by the last-call agent
//   tsx scripts/organiser.ts cancel-drop <dropId> <reason>
//   tsx scripts/organiser.ts top-up <role> <ccd>   funds one of the organiser's agent wallets (box_office, last_call)
//   tsx scripts/organiser.ts pay-refunds          pays every refund the contract says is owed, then records it on chain
//   tsx scripts/organiser.ts staff <eventId> <gate name>   a scanner link for door staff, for every seller that lists the event
//   tsx scripts/organiser.ts staff-list | staff-revoke <id>
import { AccountAddress, CcdAmount, signMessage, Transaction, TransactionExpiry, TransactionHash } from '@concordium/web-sdk';
import { CborMemo, Token, TokenAmount, TokenId } from '@concordium/web-sdk/plt';
import { explorer, grpc } from '@fairseat/core/chain';
import { DropsClient, sha256Hex, TICKET_METADATA_URL } from '@fairseat/core/drops';
import { organiserSessionMessage, type SellerCode, staffLink } from '@fairseat/core/doorpass';
import { deployments } from '@fairseat/core/web3id';
import { refundsOwedFromChain } from '@fairseat/core/refunds';
import { signerFor } from '@fairseat/core/tx';
import { PAYMENT_TOKEN, readPayment } from '@fairseat/core/x402';

const BOX_OFFICE = process.env.FAIRSEAT_BOX_OFFICE_URL ?? 'http://localhost:7102';
const DRAW = process.env.FAIRSEAT_DRAW_URL ?? 'http://localhost:7103';
const LAST_CALL = process.env.FAIRSEAT_LAST_CALL_URL ?? 'http://localhost:7104';
const SELLERS = { box_office: { url: BOX_OFFICE, token: Number(process.env.FAIRSEAT_BOX_OFFICE_TOKEN ?? deployments().agents.boxOffice.token) }, last_call: { url: LAST_CALL, token: Number(process.env.FAIRSEAT_LAST_CALL_TOKEN ?? deployments().agents.lastCall.token) } };
const drops = new DropsClient();

async function post(url: string, body: unknown = {}) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j: any = await r.json();
    if (!r.ok) throw new Error(`${url}: ${j.error} ${j.message}`);
    return j;
}

/** Drop ids are sequential; find the one that anchored these terms. */
async function findDrop(termsHash: string) {
    for (let id = 0; ; id++) {
        const d: any = await drops.drop(id).catch(() => undefined);
        if (!d) throw new Error('drop not found on chain');
        if (d.terms_hash === termsHash) return String(id);
    }
}

async function createDrop(
    opensInMin: number,
    entryMin: number,
    supply: number,
    cap: number,
    priceEur: number,
    ttlMin: number,
    seller: keyof typeof SELLERS = 'box_office',
    lastCall?: { parentDrop: number; seats: number },
    buyWindowMin = 60,
) {
    const sellerUrl = SELLERS[seller].url;
    const now = Date.now();
    const opens = new Date(now + opensInMin * 60_000);
    const closes = new Date(opens.getTime() + entryMin * 60_000);
    // The event starts 20 days out and ends 30 days out unless FAIRSEAT_EVENT_STARTS_DAYS / FAIRSEAT_EVENT_ENDS_DAYS say otherwise
    // (a long entry window needs a later event).
    const starts = new Date(now + Number(process.env.FAIRSEAT_EVENT_STARTS_DAYS ?? 20) * 86_400_000);
    const ends = new Date(now + Number(process.env.FAIRSEAT_EVENT_ENDS_DAYS ?? 30) * 86_400_000);
    const { commitment } = await post(`${DRAW}/commitments`);
    const organiser = signerFor('organiser').address.address;
    const terms = {
        v: 1 as const,
        event: { id: process.env.FAIRSEAT_EVENT_ID ?? 'DEMO-DK-SE-2026-12', name: process.env.FAIRSEAT_EVENT_NAME ?? 'Denmark vs Sweden (demo)', venue: 'Demo Arena, Copenhagen', starts: starts.toISOString(), ends: ends.toISOString() },
        tier: 'B',
        price: { token: PAYMENT_TOKEN, amount: String(Math.round(priceEur * 1e6)), decimals: 6 },
        supply,
        capPerFan: cap,
        entry: { opens: opens.toISOString(), closes: closes.toISOString() },
        presale: { closes: null, rule: 'Nordic residents (DK, SE, NO, FI, IS) proved privately' },
        eligibility: { ageOver18: true, residence: 'NORDIC' },
        reservationTtlSeconds: ttlMin * 60,
        buyWindowSeconds: buyWindowMin * 60,
        payTo: organiser,
        sellerAgent: SELLERS[seller].token,
        ...(lastCall ? { lastCall } : {}),
        draw: { commitment, method: 'seed = sha256(secret || hash of the first finalized block after entry close || entries hash); rank by sha256(seed || drop key) ascending' },
    };
    const termsHash = sha256Hex(JSON.stringify(terms));
    const tx = await drops.createDrop('organiser', {
        operator: signerFor(seller).address.address,
        terms_hash: termsHash,
        terms_url: `${sellerUrl}/terms/${termsHash}`, // the seller that lists the drop serves its terms
        token_id: PAYMENT_TOKEN,
        token_decimals: 6,
        price: terms.price.amount,
        supply,
        cap_per_fan: cap,
        entry_opens: terms.entry.opens,
        entry_closes: terms.entry.closes,
        presale_closes: { None: [] },
        event_ends: terms.event.ends,
        reservation_ttl: `${ttlMin}m`,
        buy_window: `${buyWindowMin}m`,
        draw_commitment: commitment,
        ticket_metadata: { url: TICKET_METADATA_URL, hash: { None: [] } },
    });
    const dropId = await findDrop(termsHash);
    await post(`${sellerUrl}/drops`, { dropId, terms });
    await post(`${DRAW}/commitments/${commitment}/drop`, { dropId });
    console.log(`drop ${dropId} created ${tx.url}`);
    console.log(`terms hash ${termsHash}; entry ${terms.entry.opens} to ${terms.entry.closes}; ${supply} seats, cap ${cap}, ${priceEur} ${PAYMENT_TOKEN}`);
}

/** The organiser sends each owed refund back to the account that paid, then records the refund hash in the contract. */
async function payRefunds() {
    // What is owed comes from chain data (the contract's views and its operators' transactions), not from a seller's
    // database. The sellers add only payments that never backed a reservation, which the contract has no record of.
    const due: any[] = await refundsOwedFromChain(drops);
    for (const url of [BOX_OFFICE, LAST_CALL]) {
        const r = await fetch(`${url}/refunds-due`).catch(() => undefined);
        if (r?.ok) due.push(...((await r.json()) as any[]).filter((x) => !x.target));
    }
    if (!due.length) return console.log('no refunds due');
    const org = signerFor('organiser');
    for (const r of due) {
        if (!r.payTo) {
            console.log(`skip ${JSON.stringify(r.target)}: payer unknown`);
            continue;
        }
        if (!r.target) {
            console.log(`check by hand: ${r.amount} ${r.token} from ${r.payTo} in ${explorer.tx(r.paymentTx)} (${r.reason}: ${r.note}); the contract has no record to settle it against`);
            continue;
        }
        const token = await Token.fromId(grpc(), TokenId.fromString(r.token));
        const hash = await Token.transfer(
            token,
            org.address,
            { recipient: AccountAddress.fromBase58(r.payTo), amount: TokenAmount.create(BigInt(r.amount), Number(token.info.state.decimals)), memo: CborMemo.fromString(`fairseat refund ${r.ticketNo ?? 'late payment'}`) } as any,
            org.signer,
        );
        const refundHash = TransactionHash.toHexString(hash);
        const p = await readPayment(refundHash);
        if (!p.finalized || p.rejected) throw new Error(`refund transfer failed: ${explorer.tx(refundHash)}`);
        const tx = await drops.recordRefund('organiser', { target: r.target, refund_hash: refundHash });
        console.log(`refunded ${Number(r.amount) / 1e6} ${r.token} to ${r.payTo.slice(0, 8)}... for ${r.ticketNo ?? 'a late payment'} (${r.reason}): transfer ${explorer.tx(refundHash)}, recorded ${tx.url}`);
    }
}

/** One signature by the organiser account opens a short session at both sellers. */
async function organiserSessions() {
    const org = signerFor('organiser');
    const urls: [SellerCode, string][] = [['b', BOX_OFFICE], ['l', LAST_CALL]];
    const message = organiserSessionMessage(urls.map(([, u]) => new URL(u).host), Date.now());
    const signature = await signMessage(org.address, message, org.signer);
    return Promise.all(
        urls.map(async ([seller, url]) => {
            const { code } = await post(`${url}/organiser/session`, { message, signature });
            const call = async (path: string, body?: unknown) => {
                const r = await fetch(url + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: `Bearer ${code}` }, body: body === undefined ? undefined : JSON.stringify(body) });
                return { ok: r.ok, body: (await r.json()) as any };
            };
            return { seller, call };
        }),
    );
}

async function inviteStaff(event: string, label: string) {
    const codes: Partial<Record<SellerCode, string>> = {};
    for (const { seller, call } of await organiserSessions()) {
        const r = await call('/staff', { eventId: event, label });
        if (r.ok) codes[seller] = r.body.code;
        else if (r.body.error !== 'UNKNOWN_EVENT') throw new Error(`${r.body.error}: ${r.body.message}`);
    }
    if (!Object.keys(codes).length) throw new Error(`no seller lists a drop for ${event}`);
    console.log(staffLink(process.env.FAIRSEAT_WEB_URL ?? deployments().services.web, { event, codes }));
}

const [cmd, ...a] = process.argv.slice(2);
const run = async () => {
    if (cmd === 'create-last-call') {
        // Leftover seats from a drawn drop go to a follow-on drop run by the separate last-call agent,
        // with its own short entry window and draw; entry still needs a Fan Pass.
        const parent = String(a[0]);
        const stats: any = await drops.stats(parent);
        const seats = Number(stats.unsold);
        if (!seats) throw new Error(`drop ${parent} has no unsold seats`);
        const t = (await (await fetch(`${BOX_OFFICE}/drops/${parent}`)).json()).terms;
        return createDrop(Number(a[1] ?? 1), Number(a[2] ?? 3), seats, Math.min(t.capPerFan, seats), Number(t.price.amount) / 1e6, t.reservationTtlSeconds / 60, 'last_call', {
            parentDrop: Number(parent),
            seats,
        }, Number(a[3] ?? 60));
    }
    // create-drop [opensInMin entryMin supply cap priceEur ttlMin buyWindowMin]
    if (cmd === 'create-drop') return createDrop(Number(a[0] ?? 1), Number(a[1] ?? 5), Number(a[2] ?? 3), Number(a[3] ?? 2), Number(a[4] ?? 25), Number(a[5] ?? 10), 'box_office', undefined, Number(a[6] ?? 60));
    if (cmd === 'pay-refunds') return payRefunds();
    if (cmd === 'staff' && a[0] && a[1]) return inviteStaff(a[0], a.slice(1).join(' '));
    if (cmd === 'staff-list') {
        for (const { seller, call } of await organiserSessions()) {
            for (const s of (await call('/staff')).body) console.log(`${seller === 'b' ? 'box office' : 'last call'}  ${s.id}  ${s.eventId}  "${s.label}"  admitted ${s.admitted}, until ${s.expires}`);
        }
        return;
    }
    if (cmd === 'staff-revoke' && a[0]) {
        for (const { call } of await organiserSessions()) if ((await call(`/staff/${a[0]}/revoke`, {})).ok) return console.log(`withdrawn: ${a[0]}`);
        throw new Error('no such staff link');
    }
    if (cmd === 'top-up') {
        if (!['box_office', 'last_call'].includes(a[0])) throw new Error('top-up is for the organiser\'s own agents: box_office or last_call');
        const org = signerFor('organiser');
        const to = signerFor(a[0]).address;
        const { nonce } = await grpc().getNextAccountNonce(org.address);
        const tx = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(BigInt(Math.round(Number(a[1]) * 1e6))), toAddress: to } as any)
            .addMetadata({ sender: org.address, nonce, expiry: TransactionExpiry.futureMinutes(10) })
            .build();
        const hash = await grpc().sendTransaction(await Transaction.signAndFinalize(tx, org.signer));
        await grpc().waitForTransactionFinalization(hash);
        const ccd = Number((await grpc().getAccountInfo(to)).accountAmount.microCcdAmount) / 1e6;
        return console.log(`topped up ${a[0]} with ${a[1]} CCD, now ${ccd} CCD ${explorer.tx(TransactionHash.toHexString(hash))}`);
    }
    if (cmd === 'unlist') {
        // unlist <dropId> [box_office|last_call]: takes a drop off a seller's public list; it stays on chain.
        const seller = (a[1] ?? 'box_office') as keyof typeof SELLERS;
        const org = signerFor('organiser');
        const message = `fairseat/unlist/v1|${a[0]}|${Date.now()}`;
        const signature = await signMessage(org.address, message, org.signer);
        const r = await fetch(`${SELLERS[seller].url}/drops/${a[0]}/unlist`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, signature }) });
        return console.log(`unlist drop ${a[0]} at ${seller}: ${r.status} ${await r.text()}`);
    }
    if (cmd === 'cancel-drop') {
        const d: any = await drops.drop(a[0]);
        const tx = await drops.cancelDrop('organiser', { drop_id: a[0], reason: a.slice(1).join(' ') || 'cancelled by organiser' }, Number(d.valid_tickets ?? 0));
        console.log(`drop ${a[0]} cancelled ${tx.url}`);
        // A cancel logs at most 500 CIS-4 Revoke events; the rest follow in batches (anyone may send them).
        for (let left = Number(((await drops.drop(a[0])) as any).cancel_revokes_remaining ?? 0); left > 0; left = Number(((await drops.drop(a[0])) as any).cancel_revokes_remaining ?? 0)) {
            console.log(`${left} revoke events to log: ${(await drops.emitCancelRevokes('organiser', a[0])).url}`);
        }
        return;
    }
    throw new Error(`unknown command ${cmd}`);
};
run().then(
    () => process.exit(0),
    (e) => {
        console.error('ERROR:', e?.message ?? e);
        process.exit(1);
    },
);

