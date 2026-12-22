// Fairseat box office: the organiser's registered seller agent (deployments/testnet.json, its own low-balance wallet).
// It never holds money: fans' agents pay the organiser account directly over x402, and the drops contract records the obligation.
// Every refusal carries a reason code; see README "Reason codes".
import { ed25519 } from '@noble/curves/ed25519';
import { AccountAddress, TransactionHash, verifyMessageSignature } from '@concordium/web-sdk';
import crypto from 'node:crypto';
import { AGENT_HEADER, agentOf, signChallenge } from '@fairseat/core/agentauth';
import { explorer, grpc, isAlias, jsonReplacer, withNodeRetry } from '@fairseat/core/chain';
import { ContractRejected } from '@fairseat/core/contract';
import { dropKey, DropsClient, DropsError, returnMessage, sha256Hex, TICKET_SCHEMA_URL, TICKET_TYPE, ticketIssuerKey } from '@fairseat/core/drops';
import { type EntryEvidence, evidenceHash, evidenceRequestMessage, sealEvidence } from '@fairseat/core/evidence';
import { checkPresentation, doorStatements, FAN_PASS_ENTRY_STATEMENTS, newChallenge, PresentationRefused } from '@fairseat/core/presentations';
import { createApp, errorHandler, openDb, persistAgentNonces, Refusal, requireAgent } from '@fairseat/core/service';
import { mandateRevoked } from '@fairseat/core/mandate';
import { signerFor } from '@fairseat/core/tx';
import { deployments, FANPASS_TYPE, fanPassRegistry, signCommitments, walletCredential } from '@fairseat/core/web3id';
import { PAYMENT_TOKEN, PaymentGate, paymentMatches, readPayment } from '@fairseat/core/x402';
import { Recent } from '@fairseat/core/recent';
import { createDoor } from './door.js';

const PORT = Number(process.env.BOX_OFFICE_PORT ?? 7102);
// The same service runs as the box office or as the last-call seller, each with its own wallet.
const OPERATOR = process.env.FAIRSEAT_OPERATOR_ROLE ?? 'box_office';
const SELLER_NAME = process.env.FAIRSEAT_SELLER_NAME ?? 'box-office';
const SELF_TOKEN = Number(process.env.FAIRSEAT_BOX_OFFICE_TOKEN ?? deployments().agents[OPERATOR === 'last_call' ? 'lastCall' : 'boxOffice'].token);
const PUBLIC_URL = process.env.FAIRSEAT_BOX_OFFICE_URL ?? `http://localhost:${PORT}`;
const FACILITATOR_URL = process.env.FAIRSEAT_FACILITATOR_URL ?? 'http://localhost:7100';
const WEB_URL = process.env.FAIRSEAT_WEB_URL ?? 'http://localhost:5173';
const PAY_TO = process.env.FAIRSEAT_ORGANISER_ADDRESS ?? signerFor('organiser').address.address;
// Entry evidence is sealed to this public key; its secret half stays on the organiser's machine (scripts/audit.ts).
const AUDIT_KEY = process.env.FAIRSEAT_AUDIT_KEY ?? deployments().auditKey;
const CHALLENGE_TTL_MS = 5 * 60_000;
const MIN_PAY_WINDOW_MS = 30_000; // refuse to take a payment that might finalize after the reservation expires
const MAX_ENTRIES_PER_DROP = 100_000; // contracts/drops MAX_ENTRIES_PER_DROP
// Test-only switches for exercising rare paths on testnet; never set in normal operation.
const TEST_IGNORE_SETTLE_HASH = process.env.FAIRSEAT_TEST_IGNORE_SETTLE_HASH === '1';
const TEST_ALLOW_LATE_PAY = process.env.FAIRSEAT_TEST_ALLOW_LATE_PAY === '1';
const ALLOWANCE_SHARED_MESSAGE =
    'this identity document already has an entry in this drop (one allowance per identity document per organiser, shared by all of its agents)';

const drops = new DropsClient();
/** What visitors see of a drop on chain; one read serves everyone who looks within a few seconds. */
const dropOnChain = new Recent(async (id: string) => {
    const [chain, stats] = await Promise.all([drops.drop(id), drops.stats(id)]);
    return { chain, stats };
});
const LIST_AGE_MS = 10_000;
const PAGE_AGE_MS = 2_000;
const PAST_AGE_MS = 5 * 60_000; // events that are over hardly change
const gate = new PaymentGate(FACILITATOR_URL);
// One database per contract instance: drop and reservation ids restart at 0 in a new instance.
const db = openDb(`${process.env.FAIRSEAT_BOX_OFFICE_DB ?? 'box-office'}-c${drops.address.index}`);
db.exec(`
CREATE TABLE IF NOT EXISTS drops (id TEXT PRIMARY KEY, terms TEXT NOT NULL, terms_hash TEXT NOT NULL, registered_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS challenges (challenge TEXT PRIMARY KEY, purpose TEXT NOT NULL, drop_id TEXT, created_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS entries (drop_id TEXT NOT NULL, drop_key TEXT NOT NULL, agent_token INTEGER NOT NULL, owner TEXT NOT NULL,
    quantity INTEGER NOT NULL, enter_tx TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (drop_id, drop_key));
CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, drop_id TEXT NOT NULL, drop_key TEXT NOT NULL, agent_token INTEGER NOT NULL,
    payer TEXT NOT NULL, quantity INTEGER NOT NULL, amount TEXT NOT NULL, expires TEXT NOT NULL, state TEXT NOT NULL,
    reserve_tx TEXT NOT NULL, payment_tx TEXT, confirm_tx TEXT);
CREATE TABLE IF NOT EXISTS evidence (proof_hash TEXT PRIMARY KEY, drop_id TEXT NOT NULL, drop_key TEXT NOT NULL, sealed TEXT NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS evidence_drop ON evidence (drop_id);
CREATE TABLE IF NOT EXISTS tickets (holder_key TEXT PRIMARY KEY, drop_id TEXT NOT NULL, ticket_no TEXT NOT NULL, reservation_id TEXT NOT NULL,
    attributes TEXT NOT NULL, issued_at TEXT NOT NULL);
`);
// Money that arrived but could not back a ticket (for example a payment the node shows differently from the reservation):
// listed in /refunds-due so the organiser refunds it by hand; the contract has no record for it.
db.exec('CREATE TABLE IF NOT EXISTS unlisted (id TEXT PRIMARY KEY, at TEXT NOT NULL)');
db.exec(`CREATE TABLE IF NOT EXISTS unmatched_payments (payment_tx TEXT PRIMARY KEY, reservation_id TEXT NOT NULL, payer TEXT, amount TEXT, reason TEXT NOT NULL, at TEXT NOT NULL)`);
persistAgentNonces(db);
for (const [table, column] of [
    ['entries', 'mandate TEXT'],
    ['entries', 'mandate_hash TEXT'],
    ['reservations', 'mandate_hash TEXT'],
    ['reservations', 'holders TEXT'],
    ['reservations', 'returned INTEGER NOT NULL DEFAULT 0'],
    ['reservations', 'paying_payer TEXT'],
    ['reservations', 'paying_nonce TEXT'],
    ['tickets', 'credential TEXT'],
]) {
    try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    } catch {
        // column already exists
    }
}

// Terms are published here and anchored on chain as terms_hash in createDrop; the stored copy must hash to the anchor.
type Terms = {
    v: 1;
    event: { id: string; name: string; venue: string; starts: string; ends: string };
    tier: string;
    price: { token: string; amount: string; decimals: number };
    supply: number;
    capPerFan: number;
    entry: { opens: string; closes: string };
    presale: { closes: string | null; rule: string };
    eligibility: { ageOver18: boolean; residence: string };
    reservationTtlSeconds: number;
    buyWindowSeconds?: number;
    payTo: string;
    sellerAgent: number;
    draw: { commitment: string; method: string };
};

const termsOf = (dropId: string): Terms => {
    const row = db.prepare('SELECT terms FROM drops WHERE id = ?').get(dropId) as { terms: string } | undefined;
    if (!row) throw new Refusal('UNKNOWN_DROP', `drop ${dropId} is not listed at this box office`, 404);
    return JSON.parse(row.terms);
};

const takeChallenge = (challenge: string, purpose: string, dropId?: string) => {
    const row = db.prepare('SELECT * FROM challenges WHERE challenge = ?').get(challenge) as any;
    if (!row || row.purpose !== purpose || (dropId && row.drop_id !== dropId)) throw new Refusal('UNKNOWN_CHALLENGE', 'challenge was not issued here for this purpose');
    if (row.used) throw new Refusal('REPLAYED_PROOF', 'challenge was already used');
    if (Date.now() - row.created_at > CHALLENGE_TTL_MS) throw new Refusal('CHALLENGE_EXPIRED', 'challenge expired');
    db.prepare('UPDATE challenges SET used = 1 WHERE challenge = ?').run(challenge);
};

const revocationUnavailable = (e: Error): never => {
    throw new Refusal('MANDATE_CHECK_UNAVAILABLE', `${e.message}; try again shortly`, 503);
};

/** Reads the consent transaction and checks it anchors exactly this mandate from the agent's registry owner. */
async function checkMandate(agent: { tokenId: number; owner: string; wallet: string }, m: any, mandateHash: string, consentTx: string) {
    if (!m || sha256Hex(JSON.stringify(m)) !== mandateHash) throw new Refusal('MANDATE_HASH_MISMATCH', 'mandate does not match its hash');
    if (!/^[0-9a-f]{64}$/.test(String(consentTx))) throw new Refusal('NO_CONSENT', 'no consent transaction');
    const st: any = await withNodeRetry(() => grpc().getBlockItemStatus(TransactionHash.fromHexString(consentTx)));
    if (st.status !== 'finalized') throw new Refusal('CONSENT_NOT_FINAL', 'consent transaction is not finalized');
    const s = JSON.parse(JSON.stringify(st.outcome.summary, jsonReplacer));
    const data = String(s.dataRegistered?.data ?? JSON.stringify(s).match(/"data":"([0-9a-f]+)"/)?.[1] ?? '');
    const expected = Buffer.from(JSON.stringify({ fairseat: 'consent/v1', mandate: mandateHash })).toString('hex');
    if (s.rejectReason || data !== expected) throw new Refusal('CONSENT_MISMATCH', 'consent transaction does not anchor this mandate');
    if (!isAlias(String(s.sender), agent.owner)) throw new Refusal('CONSENT_NOT_FROM_OWNER', "consent was not sent by the agent's owner");
    if (m.agentToken !== agent.tokenId || !isAlias(String(m.agent), agent.wallet) || !isAlias(String(m.fan), agent.owner)) {
        throw new Refusal('MANDATE_OTHER_AGENT', 'mandate is for another agent or fan');
    }
    if (Date.parse(m.expires) <= Date.now()) throw new Refusal('MANDATE_EXPIRED', 'mandate expired');
    if (await mandateRevoked(agent.owner, mandateHash).catch(revocationUnavailable)) throw new Refusal('MANDATE_REVOKED', 'the fan revoked this mandate from their own account');
    return m as { events: string[]; maxTickets: number; maxSpend: { token: string; amount: string } };
}

const door = createDoor({ db, drops, operator: OPERATOR, publicUrl: PUBLIC_URL, organiser: PAY_TO, termsOf, takeChallenge });
const app = createApp([WEB_URL, ...(process.env.FAIRSEAT_CORS ?? '').split(',').filter(Boolean)], { trusted: door.isStaff });

const MIN_OPERATOR_CCD = Number(process.env.FAIRSEAT_MIN_OPERATOR_CCD ?? 200);
const operatorBalance = new Recent(async () => {
    const info = await withNodeRetry(() => grpc().getAccountInfo(signerFor(OPERATOR).address));
    return Number(info.accountAmount.microCcdAmount) / 1e6;
});
app.get('/health', async (_q, r) => {
    const operator = signerFor(OPERATOR).address;
    const ccd = await operatorBalance.get('ccd', 30_000);
    r.json({
        ok: ccd >= MIN_OPERATOR_CCD,
        service: SELLER_NAME,
        agent: SELF_TOKEN,
        operator: operator.address,
        operatorCcd: ccd,
        ...(ccd < MIN_OPERATOR_CCD ? { warning: `operator wallet below ${MIN_OPERATOR_CCD} CCD; the organiser should top it up` } : {}),
        contract: drops.address.index.toString(),
        payTo: PAY_TO,
    });
});

// The seller proves which agent it is by signing the buyer's fresh challenge with its registered agent wallet.
app.get('/identity', async (req, res) => {
    const challenge = String(req.query.challenge ?? '');
    if (!/^[0-9a-f]{32,128}$/.test(challenge)) throw new Refusal('BAD_CHALLENGE', 'challenge must be 32 to 128 hex characters');
    res.json(await signChallenge(OPERATOR, SELF_TOKEN, challenge, PUBLIC_URL));
});

// A2A (agent-to-agent): the agent card's well-known location points at the card pinned in the Agent Registry.
app.get('/.well-known/agent-card.json', async (_req, res) => {
    const rec = await agentOf(SELF_TOKEN);
    res.redirect(302, rec.agentUri);
});

// A2A JSON-RPC 2.0 for discovery and reads: message/send with a data part { action, ... }.
// Entering and buying stay on the signed HTTP routes and the x402 endpoint, where payment belongs.
app.post('/a2a', async (req, res) => {
    const { jsonrpc, id, method, params } = req.body ?? {};
    const reply = (result: unknown) => res.json({ jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string) => res.json({ jsonrpc: '2.0', id, error: { code, message } });
    if (jsonrpc !== '2.0' || method !== 'message/send') return fail(-32601, 'supported method: message/send');
    const part = (params?.message?.parts ?? []).find((p: any) => p.kind === 'data');
    const data = part?.data ?? {};
    const answer = (payload: unknown) =>
        reply({ kind: 'message', role: 'agent', messageId: crypto.randomUUID(), contextId: params?.message?.contextId, parts: [{ kind: 'data', data: payload }] });
    try {
        switch (data.action) {
            case 'identity': {
                const challenge = String(data.challenge ?? '');
                if (!/^[0-9a-f]{32,128}$/.test(challenge)) return fail(-32602, 'challenge must be 32 to 128 hex characters');
                return answer(await signChallenge(OPERATOR, SELF_TOKEN, challenge, PUBLIC_URL));
            }
            case 'list_drops': {
                const rows = db.prepare('SELECT id, terms FROM drops ORDER BY CAST(id AS INTEGER)').all() as { id: string; terms: string }[];
                return answer(
                    await Promise.all(
                        rows.map(async (r) => {
                            const chain: any = await drops.drop(r.id).catch(() => null);
                            return { dropId: r.id, terms: JSON.parse(r.terms), status: chain ? Object.keys(chain.status ?? {})[0] : null, stats: await drops.stats(r.id).catch(() => null) };
                        }),
                    ),
                );
            }
            case 'get_drop':
                return answer({ dropId: String(data.dropId), terms: termsOf(String(data.dropId)), chain: await drops.drop(String(data.dropId)) });
            case 'draw_order':
                return answer(await drops.drawOrder(String(data.dropId), 0, 100));
            case 'how_to_buy':
                return answer({
                    seller: SELF_TOKEN,
                    steps: [
                        'Verify this seller: action identity with a fresh challenge; check the signature against agent_of(token).agent_wallet and run check_badge.',
                        `Enter: POST ${PUBLIC_URL}/drops/{dropId}/entries, signed by your agent wallet, with a Fan Pass proof for a challenge from POST ${PUBLIC_URL}/challenges and your fan's anchored mandate.`,
                        `After the draw: POST ${PUBLIC_URL}/drops/{dropId}/reservations, then pay the x402 resource it returns (EUDemo, straight to the organiser, fee sponsored).`,
                    ],
                    docs: 'https://github.com/ArhamKhan117/fairseat/blob/main/AGENTS.md',
                });
            default:
                return fail(-32602, 'data.action must be identity, list_drops, get_drop, draw_order or how_to_buy');
        }
    } catch (e: any) {
        return fail(-32000, e instanceof Refusal ? `${e.code}: ${e.message}` : String(e?.message ?? e));
    }
});

// The organiser lists a drop that already exists on chain; the terms must hash to the anchored terms_hash.
app.post('/drops', async (req, res) => {
    const dropId = String(req.body?.dropId ?? '');
    const terms = req.body?.terms as Terms;
    const onChain: any = await drops.drop(dropId);
    const hash = sha256Hex(JSON.stringify(terms));
    if (onChain.terms_hash !== hash) throw new Refusal('TERMS_HASH_MISMATCH', 'terms do not hash to the anchored terms_hash');
    if (!isAlias(onChain.operator, signerFor(OPERATOR).address.address)) throw new Refusal('NOT_OUR_DROP', 'this box office is not the operator of the drop');
    // Anyone can create a drop on chain and name this seller as operator; only the organiser this seller works for is listed.
    if (!isAlias(onChain.organiser, PAY_TO)) throw new Refusal('NOT_OUR_ORGANISER', 'the drop was not created by the organiser this seller sells for', 403);
    if (terms.payTo !== undefined && !isAlias(String(terms.payTo), PAY_TO)) throw new Refusal('TERMS_PAYEE_MISMATCH', 'the terms name another payee');
    // A drop the organiser took off the list comes back only with the organiser's own signed request.
    if (db.prepare('SELECT 1 FROM unlisted WHERE id = ?').get(dropId)) throw new Refusal('UNLISTED_BY_ORGANISER', 'the organiser unlisted this drop', 403);
    db.prepare('INSERT OR REPLACE INTO drops (id, terms, terms_hash, registered_at) VALUES (?, ?, ?, ?)').run(dropId, JSON.stringify(terms), hash, new Date().toISOString());
    res.status(201).json({ dropId, termsHash: hash });
});

// The organiser takes a drop off this seller's public list (it stays on chain): a fresh message signed by the organiser
// account, "fairseat/unlist/v1|<dropId>|<unix ms>". Used to keep test runs made against a local stack off the public site.
app.post('/drops/:id/unlist', async (req, res) => {
    const dropId = req.params.id;
    termsOf(dropId);
    const message = String(req.body?.message ?? '');
    const [prefix, msgDrop, ts] = message.split('|');
    if (prefix !== 'fairseat/unlist/v1' || msgDrop !== dropId || Math.abs(Date.now() - Number(ts)) > 5 * 60_000) {
        throw new Refusal('BAD_UNLIST_REQUEST', 'sign "fairseat/unlist/v1|<dropId>|<unix ms>" from the organiser account, within five minutes');
    }
    const info = await withNodeRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(PAY_TO)));
    if (!(await verifyMessageSignature(message, req.body?.signature, info).catch(() => false))) throw new Refusal('BAD_SIGNATURE', 'the signature is not from the organiser account', 401);
    db.prepare('DELETE FROM drops WHERE id = ?').run(dropId);
    db.prepare('INSERT OR IGNORE INTO unlisted (id, at) VALUES (?, ?)').run(dropId, new Date().toISOString());
    res.json({ unlisted: dropId });
});

app.get('/drops', async (_req, res) => {
    const rows = db.prepare('SELECT id, terms FROM drops ORDER BY CAST(id AS INTEGER)').all() as { id: string; terms: string }[];
    res.json(
        await Promise.all(
            rows.map(async (r) => {
                const terms: Terms = JSON.parse(r.terms);
                const seen = await dropOnChain.glance(r.id, Date.parse(terms.event.ends) < Date.now() ? PAST_AGE_MS : LIST_AGE_MS).catch(() => null);
                return { dropId: r.id, terms, chain: seen?.chain ?? null, stats: seen?.stats ?? null };
            }),
        ),
    );
});

app.get('/drops/:id', async (req, res) => {
    const terms = termsOf(req.params.id);
    res.json({ dropId: req.params.id, terms, ...(await dropOnChain.get(req.params.id, PAGE_AGE_MS)) });
});

app.get('/drops/:id/order', async (req, res) => {
    termsOf(req.params.id);
    const from = Number(req.query.from ?? 0);
    const limit = Number(req.query.limit ?? 100);
    if (!Number.isInteger(from) || from < 0 || !Number.isInteger(limit) || limit < 1) throw new Refusal('BAD_RANGE', 'from must be a whole number from 0 and limit from 1');
    const order = await drops.drawOrder(req.params.id, from, Math.min(100, limit)).catch((e) => {
        if (e instanceof ContractRejected && e.code === DropsError.WrongDropStatus) throw new Refusal('NOT_DRAWN', 'the draw has not happened yet', 409);
        throw e;
    });
    res.json(order);
});

// Entries in the order they were added (drop keys and quantities are public on chain), so anyone can recompute the entries hash.
// Read from the contract's own `entries` view, so it never depends on this seller's records.
app.get('/drops/:id/entries', async (req, res) => {
    termsOf(req.params.id);
    const chainDrop: any = await drops.drop(req.params.id);
    const out: { index: number; drop_key: string; quantity: number }[] = [];
    for (let from = 0; from < Number(chainDrop.entry_count); from += 1_000) {
        for (const e of (await drops.entries(req.params.id, from, 1_000)) as any[]) out.push({ index: Number(e.index), drop_key: String(e.drop_key), quantity: Number(e.quantity) });
    }
    res.json(out);
});

// Terms by their anchored hash (the drop's terms_url points here).
app.get('/terms/:hash', (req, res) => {
    const row = db.prepare('SELECT terms FROM drops WHERE terms_hash = ?').get(req.params.hash) as { terms: string } | undefined;
    if (!row) throw new Refusal('UNKNOWN_TERMS', 'no drop with these terms is listed here', 404);
    res.type('application/json').send(row.terms);
});

// Challenges live five minutes; older rows are pruned so the table cannot grow without bound.
setInterval(() => void db.prepare('DELETE FROM challenges WHERE created_at < ?').run(Date.now() - 24 * 3_600_000), 3_600_000).unref();

app.post('/challenges', (req, res) => {
    const purpose = String(req.body?.purpose ?? '');
    if (!['entry', 'door'].includes(purpose)) throw new Refusal('BAD_PURPOSE', 'purpose must be entry or door');
    const dropId = req.body?.dropId === undefined ? null : String(req.body.dropId);
    // Only a staffed door asks fans for ticket proofs, and only for its own event.
    const staff = purpose === 'door' ? door.requireStaff(req) : undefined;
    if (staff && (!dropId || termsOf(dropId).event.id !== staff.event_id)) throw new Refusal('WRONG_EVENT', 'this staff link is for another event', 403);
    const challenge = newChallenge();
    db.prepare('INSERT INTO challenges (challenge, purpose, drop_id, created_at, staff_id) VALUES (?, ?, ?, ?, ?)').run(challenge, purpose, dropId, Date.now(), staff?.id ?? null);
    const statements =
        purpose === 'entry' ? FAN_PASS_ENTRY_STATEMENTS : dropId ? doorStatements(termsOf(dropId).event.id) : null;
    res.json({ challenge, statements, registry: purpose === 'entry' ? String(fanPassRegistry().cfg.index) : drops.address.index.toString() });
});

// Entry: a registered agent with a valid badge, a Fan Pass proof for our challenge, and the fan's anchored mandate.
app.post('/drops/:id/entries', async (req, res) => {
    const dropId = req.params.id;
    const agent = await requireAgent(req, PUBLIC_URL);
    const terms = termsOf(dropId);
    const quantity = Number(req.body?.quantity);
    const { challenge, fanPass, mandate, mandateHash, consentTx } = req.body ?? {};
    if (!Number.isInteger(quantity) || quantity < 1) throw new Refusal('BAD_QUANTITY', 'quantity must be a positive integer');
    if (quantity > terms.capPerFan) throw new Refusal('OVER_CAP', `at most ${terms.capPerFan} per identity document for this drop`);
    const now = Date.now();
    if (now < Date.parse(terms.entry.opens)) throw new Refusal('ENTRY_NOT_OPEN', 'entry has not opened');
    if (now >= Date.parse(terms.entry.closes)) throw new Refusal('ENTRY_CLOSED', 'entry has closed');

    takeChallenge(String(challenge), 'entry', dropId);
    let pass;
    try {
        pass = await checkPresentation(String(fanPass), String(challenge), fanPassRegistry().cfg.index, FANPASS_TYPE, FAN_PASS_ENTRY_STATEMENTS);
    } catch (e) {
        if (e instanceof PresentationRefused) throw new Refusal(e.code === 'CREDENTIAL_NOT_ACTIVE' ? 'FAN_PASS_REVOKED' : `FAN_PASS_${e.code}`, e.message);
        throw e;
    }
    if (pass.revealed.agentId !== String(agent.tokenId)) throw new Refusal('FAN_PASS_OTHER_AGENT', 'this Fan Pass is delegated to another agent', 403);

    const m = await checkMandate(agent, mandate, String(mandateHash), String(consentTx));
    if (!m.events.includes('*') && !m.events.includes(terms.event.id)) throw new Refusal('MANDATE_EVENT', 'the mandate does not cover this event');
    if (quantity > m.maxTickets) throw new Refusal('MANDATE_TICKETS', `the mandate allows at most ${m.maxTickets} tickets`);
    if (m.maxSpend.token !== terms.price.token || BigInt(m.maxSpend.amount) < BigInt(terms.price.amount) * BigInt(quantity)) {
        throw new Refusal('MANDATE_SPEND', 'the mandate does not allow this spend');
    }

    const key = dropKey(dropId, pass.revealed.fanId);
    // The same identity document already entered (through any of the fan's agents): refuse without spending a transaction.
    const existing = await drops.entry(dropId, key).catch((e) => (e instanceof ContractRejected && e.code === DropsError.EntryNotFound ? undefined : Promise.reject(e)));
    if (existing) throw new Refusal('ALLOWANCE_SHARED', ALLOWANCE_SHARED_MESSAGE, 409);
    // The contract holds at most MAX_ENTRIES_PER_DROP entries per drop; refuse without spending a transaction.
    const chainDrop: any = await drops.drop(dropId);
    if (Number(chainDrop.entry_count) >= MAX_ENTRIES_PER_DROP) throw new Refusal('DROP_FULL', `this drop already has the maximum of ${MAX_ENTRIES_PER_DROP} entries`, 409);
    // The entry's proof hash commits to the whole signed request. The record is stored before the transaction is sent, sealed to
    // the organiser's audit key, so every entry on chain can be opened to an auditor and this server cannot read it back.
    const evidence: EntryEvidence = {
        v: 2,
        seller: SELF_TOKEN,
        dropId,
        dropKey: key,
        receivedAt: new Date(now).toISOString(),
        agent: { tokenId: agent.tokenId, owner: agent.owner, wallet: agent.wallet },
        request: { method: req.method, host: new URL(PUBLIC_URL).host, path: req.originalUrl, signature: String(req.header(AGENT_HEADER)), body: String((req as any).rawBody) },
    };
    const evidenceText = JSON.stringify(evidence);
    const proofHash = evidenceHash(evidenceText);
    db.prepare('INSERT OR REPLACE INTO evidence (proof_hash, drop_id, drop_key, sealed, at) VALUES (?, ?, ?, ?, ?)').run(proofHash, dropId, key, JSON.stringify(sealEvidence(AUDIT_KEY, evidenceText)), evidence.receivedAt);
    let tx;
    try {
        tx = await drops.enter(OPERATOR, { drop_id: dropId, drop_key: key, quantity, proof_hash: proofHash });
    } catch (e) {
        if (e instanceof ContractRejected && e.code === DropsError.EntryAlreadyExists) throw new Refusal('ALLOWANCE_SHARED', ALLOWANCE_SHARED_MESSAGE, 409);
        if (e instanceof ContractRejected && e.code === DropsError.OutsideEntryWindow) throw new Refusal('ENTRY_CLOSED', 'entry is not open on chain', 409);
        if (e instanceof ContractRejected && e.code === DropsError.TooManyEntries) throw new Refusal('DROP_FULL', `this drop already has the maximum of ${MAX_ENTRIES_PER_DROP} entries`, 409);
        throw e;
    }
    db.prepare('INSERT INTO entries (drop_id, drop_key, agent_token, owner, quantity, enter_tx, created_at, mandate, mandate_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        dropId,
        key,
        agent.tokenId,
        agent.owner,
        quantity,
        tx.hash,
        new Date().toISOString(),
        JSON.stringify(mandate),
        String(mandateHash),
    );
    res.status(201).json({ entered: true, dropId, dropKey: key, quantity, tx: tx.url });
});

// The asking agent's own entry in a drop, so an agent that lost the answer to its entry can still buy.
app.get('/drops/:id/my-entry', async (req, res) => {
    const agent = await requireAgent(req, PUBLIC_URL);
    const row = db.prepare('SELECT drop_key, quantity, enter_tx FROM entries WHERE drop_id = ? AND agent_token = ?').get(req.params.id, agent.tokenId) as any;
    if (!row) throw new Refusal('NO_ENTRY', 'this agent has no entry in this drop', 404);
    res.json({ dropId: req.params.id, dropKey: row.drop_key, quantity: row.quantity, tx: explorer.tx(row.enter_tx) });
});

// The organiser fetches a drop's sealed evidence to open it on their own machine: a fresh message signed by the organiser account.
app.post('/drops/:id/evidence', async (req, res) => {
    const dropId = req.params.id;
    const ts = Number(req.body?.ts);
    if (!Number.isInteger(ts) || Math.abs(Date.now() - ts) > 5 * 60_000) throw new Refusal('EXPIRED_SIGNATURE', 'sign the request again', 401);
    const info = await withNodeRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(PAY_TO)));
    if (!(await verifyMessageSignature(evidenceRequestMessage(new URL(PUBLIC_URL).host, dropId, ts), req.body?.signature, info).catch(() => false))) {
        throw new Refusal('NOT_THE_ORGANISER', 'the signature is not from the organiser account', 401);
    }
    const from = Math.max(0, Math.trunc(Number(req.body?.from ?? 0)) || 0);
    const rows = db.prepare('SELECT proof_hash, drop_key, sealed FROM evidence WHERE drop_id = ? ORDER BY proof_hash LIMIT 200 OFFSET ?').all(dropId, from) as any[];
    const total = Number((db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE drop_id = ?').get(dropId) as any).n);
    res.json({ dropId, seller: SELF_TOKEN, total, records: rows.map((r) => ({ proofHash: r.proof_hash, dropKey: r.drop_key, sealed: JSON.parse(r.sealed) })) });
});

app.get('/drops/:id/entries/:key', async (req, res) => {
    termsOf(req.params.id);
    res.json(await drops.entry(req.params.id, req.params.key));
});

// Reservation: only the agent that entered, only up to its allocation; the price is fixed by the terms.
app.post('/drops/:id/reservations', async (req, res) => {
    const dropId = req.params.id;
    const agent = await requireAgent(req, PUBLIC_URL);
    const terms = termsOf(dropId);
    const key = String(req.body?.dropKey ?? '');
    const quantity = Number(req.body?.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1_000) throw new Refusal('BAD_QUANTITY', 'quantity must be a whole number from 1');
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Refusal('BAD_DROP_KEY', 'dropKey must be 64 hex characters');
    const row = db.prepare('SELECT * FROM entries WHERE drop_id = ? AND drop_key = ?').get(dropId, key) as any;
    if (!row) throw new Refusal('NO_ENTRY', 'no entry for this key in this drop', 404);
    if (row.agent_token !== agent.tokenId) throw new Refusal('NOT_YOUR_ENTRY', 'this entry belongs to another agent', 403);
    // A reservation this agent already holds is handed back instead of a new one: an unpaid one the agent can still pay,
    // or a paid one whose confirm failed (its retry confirms with the recorded payment and never charges again).
    const held = db.prepare("SELECT * FROM reservations WHERE drop_id = ? AND drop_key = ? AND state = 'open' ORDER BY rowid DESC LIMIT 1").get(dropId, key) as any;
    if (held && (held.payment_tx || held.paying_payer || Date.parse(held.expires) - Date.now() > MIN_PAY_WINDOW_MS)) {
        return res.status(200).json({
            reservationId: held.id,
            quantity: held.quantity,
            amount: held.amount,
            token: PAYMENT_TOKEN,
            payTo: PAY_TO,
            expires: held.expires,
            pay: `${PUBLIC_URL}/reservations/${held.id}/pay`,
            tx: explorer.tx(held.reserve_tx),
            paid: !!held.payment_tx,
        });
    }
    // The mandate is checked again at purchase: still valid, and this purchase fits what is left of its spend limit.
    if (row.mandate) {
        const m = JSON.parse(row.mandate);
        if (Date.parse(m.expires) <= Date.now()) throw new Refusal('MANDATE_EXPIRED', 'the mandate expired');
        if (await mandateRevoked(String(m.fan), String(row.mandate_hash)).catch(revocationUnavailable)) throw new Refusal('MANDATE_REVOKED', 'the fan revoked this mandate from their own account');
        // What counts against the mandate: purchases (minus tickets whose refund is recorded on chain, so the money is back)
        // and holds that can still be paid or are being paid. An unpaid hold that has expired counts for nothing.
        const rows = db.prepare("SELECT * FROM reservations WHERE mandate_hash = ? AND state IN ('open', 'confirmed')").all(row.mandate_hash) as any[];
        const live = rows.filter((x) => x.state === 'confirmed' || x.payment_tx || x.paying_payer || Date.parse(x.expires) > Date.now());
        const refunded = new Map<string, number>();
        for (const x of live.filter((y) => Number(y.returned ?? 0) > 0)) {
            const holders = (db.prepare('SELECT holder_key FROM tickets WHERE reservation_id = ?').all(x.id) as any[]).map((t) => t.holder_key);
            const states = await Promise.all(holders.map((h) => drops.ticket(h).catch(() => undefined)));
            refunded.set(x.id, states.filter((v: any) => Object.keys(v?.refund ?? {})[0] === 'Recorded').length);
        }
        const used = {
            q: live.reduce((a, x) => a + Number(x.quantity) - (refunded.get(x.id) ?? 0), 0),
            s: live.reduce((a, x) => a + BigInt(x.amount) - BigInt(refunded.get(x.id) ?? 0) * (BigInt(x.amount) / BigInt(x.quantity)), 0n),
        };
        if (Number(used.q) + quantity > m.maxTickets) throw new Refusal('MANDATE_TICKETS', `the mandate allows at most ${m.maxTickets} tickets in all; ${used.q} already bought or held`);
        const spent = used.s;
        if (BigInt(spent) + BigInt(terms.price.amount) * BigInt(quantity) > BigInt(m.maxSpend.amount)) throw new Refusal('MANDATE_SPEND', 'this purchase would exceed the mandate\'s spend limit');
    }
    // Check the allocation on chain first, so a fan who has nothing to buy costs no failed transaction.
    if (!Number.isInteger(quantity) || quantity < 1) throw new Refusal('BAD_QUANTITY', 'quantity must be a positive integer');
    const chainDrop: any = await drops.drop(dropId);
    if (Object.keys(chainDrop.status ?? {})[0] !== 'Drawn') throw new Refusal('NOT_DRAWN', 'the draw has not happened yet, or the drop was cancelled', 409);
    const ce: any = await drops.entry(dropId, key);
    const free = Number(ce.allocated) - Number(ce.bought);
    if (free < quantity) throw new Refusal('NOT_ALLOCATED', free > 0 ? `only ${free} seat(s) are allocated to this entry` : 'no seat is allocated to this entry (yet: seats move down the draw order when others return or do not buy in time)', 409);
    const buyBy = ce.buy_by?.Some?.[0];
    if (buyBy && Date.now() >= Date.parse(buyBy)) throw new Refusal('BUY_WINDOW_CLOSED', 'the buy window for this allocation has passed; the seats go to the next fans in draw order', 409);
    const tx = await drops.reserve(OPERATOR, { drop_id: dropId, drop_key: key, quantity });
    const r: any = await drops.entry(dropId, key);
    const id = String(r.open_reservation?.Some?.[0] ?? r.open_reservation ?? '');
    const reservation: any = await drops.reservation(id);
    const amount = (BigInt(terms.price.amount) * BigInt(quantity)).toString();
    db.prepare(
        'INSERT INTO reservations (id, drop_id, drop_key, agent_token, payer, quantity, amount, expires, state, reserve_tx, mandate_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, dropId, key, agent.tokenId, agent.wallet, quantity, amount, String(reservation.expires), 'open', tx.hash, row.mandate_hash ?? null);
    res.status(201).json({ reservationId: id, quantity, amount, token: PAYMENT_TOKEN, payTo: PAY_TO, expires: reservation.expires, pay: `${PUBLIC_URL}/reservations/${id}/pay`, tx: tx.url });
});

/** Ticket credentials as the buyer needs them (attributes, the issuer's signature and the commitment randomness). */
const ticketsOf = (reservationId: string) =>
    (db.prepare('SELECT holder_key, ticket_no, drop_id, attributes, credential FROM tickets WHERE reservation_id = ? ORDER BY CAST(ticket_no AS INTEGER)').all(reservationId) as any[]).map(
        (t) => ({ holderKey: t.holder_key, ticketNo: `${t.drop_id}-${t.ticket_no}`, attributes: JSON.parse(t.attributes), ...(t.credential ? JSON.parse(t.credential) : {}) }),
    );

/** Issues the ticket credentials of a confirmed reservation; safe to run again (it only signs tickets not yet stored). */
async function issueTickets(r: any, holders: string[]) {
    const terms = termsOf(r.drop_id);
    const issuer = ticketIssuerKey();
    for (const h of holders) {
        if (db.prepare('SELECT 1 FROM tickets WHERE holder_key = ?').get(h)) continue;
        const t: any = await drops.ticket(h);
        const attributes = {
            eventId: terms.event.id,
            dropId: String(r.drop_id),
            tier: terms.tier,
            ticketNo: `${r.drop_id}-${t.ticket_no}`,
            faceValueCents: BigInt(terms.price.amount) / 10n ** BigInt(Math.max(0, terms.price.decimals - 2)),
        };
        const signed = await signCommitments(drops.address.index, h, attributes, issuer.sk);
        const credential = {
            randomness: signed.randomness,
            signature: signed.signature,
            proof: signed.proof,
            walletCredential: JSON.parse(JSON.stringify(walletCredential(drops.address.index, TICKET_TYPE, TICKET_SCHEMA_URL, attributes), jsonReplacer)),
        };
        db.prepare('INSERT OR IGNORE INTO tickets (holder_key, drop_id, ticket_no, reservation_id, attributes, issued_at, credential) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            h,
            r.drop_id,
            String(t.ticket_no),
            r.id,
            JSON.stringify(attributes, jsonReplacer),
            new Date().toISOString(),
            JSON.stringify(credential, jsonReplacer),
        );
    }
}

/** The payment of an earlier attempt that was verified but whose answer never reached us, from the facilitator's journal. */
async function earlierPayment(r: any): Promise<string | undefined> {
    if (!r.paying_payer || r.paying_nonce === null || r.paying_nonce === undefined) return undefined;
    const journal = (await (await fetch(`${FACILITATOR_URL}/submitted?payer=${r.paying_payer}`)).json()) as { txHash: string; nonce: string }[];
    return journal.find((j) => j.nonce === String(r.paying_nonce))?.txHash;
}

// One payment attempt at a time per reservation in this process.
const payingNow = new Set<string>();

// Payment over x402, straight to the organiser. Tickets are issued only after the transfer is read back from the node.
// - The paid call binds the ticket holder keys to the payment; a retry after a failed confirm must be signed by the agent
//   that reserved, and confirms to the same keys, so nobody else can claim a paid reservation.
// - The payer and nonce are recorded before settling, so an attempt whose answer was lost is found in the facilitator's
//   journal on the next call instead of being paid twice.
// - A confirm that landed on chain but was not recorded here is read back from the chain, and ticket issue can resume.
app.post('/reservations/:id/pay', async (req, res) => {
    const id = req.params.id;
    if (payingNow.has(id)) throw new Refusal('PAYMENT_IN_PROGRESS', 'a payment for this reservation is being processed; try again in a minute', 409);
    payingNow.add(id);
    try {
        await pay(req, res, id);
    } finally {
        payingNow.delete(id);
    }
});

async function pay(req: any, res: any, id: string) {
    let r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(id) as any;
    if (!r) throw new Refusal('UNKNOWN_RESERVATION', 'no such reservation', 404);
    if (r.state !== 'open') throw new Refusal('RESERVATION_NOT_OPEN', `reservation is ${r.state}`, 409);
    const holders: string[] = Array.isArray(req.body?.holders) ? req.body.holders.map(String) : [];
    if (holders.length !== r.quantity || new Set(holders).size !== holders.length || !holders.every((h: string) => /^[0-9a-f]{64}$/.test(h))) {
        throw new Refusal('BAD_HOLDERS', `send ${r.quantity} distinct ticket holder keys`);
    }
    const terms = termsOf(r.drop_id);
    // An earlier attempt was verified and settled, but its answer was lost: use that payment, never ask for another.
    if (!r.payment_tx) {
        const found = await earlierPayment(r);
        if (found) {
            const p = await readPayment(found);
            // Submitted but not final yet: wait for it rather than ask for a second payment.
            if (!p.finalized) throw new Refusal('PAYMENT_PENDING', `an earlier payment for this reservation is still finalizing (${explorer.tx(found)}); call again in a minute`, 409);
            if (paymentMatches(p, { payer: r.payer, payTo: PAY_TO, amount: BigInt(r.amount) })) {
                db.prepare('UPDATE reservations SET payment_tx = ? WHERE id = ?').run(found, r.id);
                r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(id) as any;
            }
        } else if (r.paying_payer) {
            db.prepare('UPDATE reservations SET paying_payer = NULL, paying_nonce = NULL WHERE id = ?').run(r.id); // that attempt never reached the chain
        }
    }
    let hash: string | undefined = r.payment_tx ?? undefined;
    let hashSource = 'recorded payment (confirm retried)';
    let settle: unknown;
    if (hash) {
        // Paid already. The holder keys were stored with the verified payment (only the payer could set them), so a retry
        // must name exactly those keys; with none stored, only the agent that reserved may name them.
        if (r.holders) {
            if (JSON.stringify(holders) !== r.holders) throw new Refusal('HOLDERS_CHANGED', 'a paid reservation confirms to the holder keys sent with its payment', 409);
        } else {
            const agent = await requireAgent(req, PUBLIC_URL);
            if (agent.tokenId !== r.agent_token) throw new Refusal('NOT_YOUR_RESERVATION', 'this reservation was made by another agent', 403);
            db.prepare('UPDATE reservations SET holders = ? WHERE id = ?').run(JSON.stringify(holders), r.id);
        }
    } else {
        const left = Date.parse(r.expires) - Date.now();
        if (left < MIN_PAY_WINDOW_MS && !TEST_ALLOW_LATE_PAY) {
            throw new Refusal('RESERVATION_EXPIRED', left <= 0 ? 'the reservation expired; reserve again' : 'the reservation expires too soon to pay safely; reserve again after it expires', 409);
        }
        const g = await gate.handle(req, res, {
            payTo: PAY_TO,
            amount: BigInt(r.amount),
            description: `Fairseat: ${r.quantity} x ${terms.event.name}, reservation ${r.id}`,
            resource: `${PUBLIC_URL}/reservations/${r.id}/pay`,
            expectPayer: r.payer,
            // Recorded before settling, with the holder keys, so a lost answer is recovered on the next call.
            onVerified: (payer, nonce) =>
                db.prepare('UPDATE reservations SET paying_payer = ?, paying_nonce = ?, holders = ? WHERE id = ?').run(payer, nonce ?? null, JSON.stringify(holders), r.id),
        });
        if (!g.paid) return;
        settle = g.settle;
        // Never trust settle alone: find the hash (settle, else the facilitator's journal) and read the node.
        hashSource = 'settle';
        hash = TEST_IGNORE_SETTLE_HASH ? undefined : g.txHash;
        if (!hash && g.nonce !== undefined) {
            hashSource = 'facilitator journal (payer and nonce)';
            const journal = (await (await fetch(`${FACILITATOR_URL}/submitted?payer=${g.payer}`)).json()) as { txHash: string; nonce: string }[];
            hash = journal.find((j) => j.nonce === g.nonce)?.txHash;
        }
        if (!hash) throw new Refusal('PAYMENT_NOT_FOUND', 'payment could not be found yet; call again with the same request: it is looked up, never charged twice', 502);
        const p = await readPayment(hash);
        if (!paymentMatches(p, { payer: r.payer, payTo: PAY_TO, amount: BigInt(r.amount) })) {
            // The gate already refused a wrong payer, payee or amount before settling, so this means the node disagrees with
            // the signed payment. If money did reach the organiser, record it so it is refunded by hand.
            const toOrganiser = p.transfers.filter((t) => isAlias(t.to, PAY_TO));
            if (p.finalized && !p.rejected && toOrganiser.length) {
                db.prepare('INSERT OR IGNORE INTO unmatched_payments (payment_tx, reservation_id, payer, amount, reason, at) VALUES (?, ?, ?, ?, ?, ?)').run(
                    hash,
                    r.id,
                    toOrganiser[0].from,
                    toOrganiser.reduce((a, t) => a + t.amount, 0n).toString(),
                    'payment does not match the reservation',
                    new Date().toISOString(),
                );
            }
            throw new Refusal('PAYMENT_MISMATCH', `payment ${explorer.tx(hash)} does not match the reservation; any amount received is listed as a refund due`, 422);
        }
        // Recorded with the holder keys before confirm: if confirm fails, the reserving agent's signed retry confirms with
        // this payment and these keys instead of paying again.
        db.prepare('UPDATE reservations SET payment_tx = ?, holders = ? WHERE id = ?').run(hash, JSON.stringify(holders), r.id);
    }
    // A confirm that already landed on chain (its answer lost) is not sent again.
    const onChain: any = await drops.reservation(r.id);
    let confirmUrl: string | null = null;
    let confirmHash: string | null = null;
    if (Object.keys(onChain.state ?? {})[0] !== 'Confirmed') {
        try {
            const c = await drops.confirm(OPERATOR, { reservation_id: r.id, payment_hash: hash, holders });
            confirmUrl = c.url;
            confirmHash = c.hash;
        } catch (e) {
            if (e instanceof ContractRejected && (e.code === DropsError.ReservationExpired || e.code === DropsError.EventEnded)) {
                await drops.expire(OPERATOR, r.id).catch(() => undefined);
                await drops.registerLatePayment(OPERATOR, { reservation_id: r.id, payment_hash: hash });
                db.prepare("UPDATE reservations SET state = 'late' WHERE id = ?").run(r.id);
                throw new Refusal('LATE_PAYMENT_REFUND_DUE', `the reservation expired before the payment finalized; a refund of the full amount is recorded as due (${explorer.tx(hash)})`, 409);
            }
            throw e;
        }
    }
    db.prepare("UPDATE reservations SET state = 'confirmed', confirm_tx = COALESCE(?, confirm_tx) WHERE id = ?").run(confirmHash, r.id);
    await issueTickets(r, holders);
    if (settle) res.setHeader('PAYMENT-RESPONSE', PaymentGate.responseHeader(settle as Parameters<typeof PaymentGate.responseHeader>[0]));
    res.json({
        reservationId: r.id,
        payment: explorer.tx(hash),
        paymentFoundBy: hashSource,
        confirm: confirmUrl ?? 'already confirmed on chain',
        registry: drops.address.index.toString(),
        tickets: ticketsOf(r.id),
    });
}

// The reserving agent can fetch its ticket credentials again (for example when the pay response was lost after confirm);
// tickets that were confirmed on chain but not yet issued here are issued now.
app.get('/reservations/:id/tickets', async (req, res) => {
    const agent = await requireAgent(req, PUBLIC_URL);
    const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(req.params.id) as any;
    if (!r) throw new Refusal('UNKNOWN_RESERVATION', 'no such reservation', 404);
    if (agent.tokenId !== r.agent_token) throw new Refusal('NOT_YOUR_RESERVATION', 'this reservation was made by another agent', 403);
    const onChain: any = await drops.reservation(r.id);
    const confirmed = Object.keys(onChain.state ?? {})[0] === 'Confirmed';
    if (confirmed && r.holders) {
        db.prepare("UPDATE reservations SET state = 'confirmed' WHERE id = ?").run(r.id);
        await issueTickets(r, JSON.parse(r.holders));
    }
    res.json({ reservationId: r.id, state: confirmed ? 'confirmed' : r.state, quantity: r.quantity, amount: r.amount, payment: r.payment_tx ? explorer.tx(r.payment_tx) : null, registry: drops.address.index.toString(), tickets: ticketsOf(r.id) });
});

// A holder returns a ticket with a signature over the contract's return message; the next fan in draw order gets the seat.
app.post('/tickets/:holder/return', async (req, res) => {
    const holder = req.params.holder;
    const signature = String(req.body?.signature ?? '');
    if (!/^[0-9a-f]{128}$/.test(signature) || !/^[0-9a-f]{64}$/.test(holder)) throw new Refusal('BAD_SIGNATURE', 'holder must be 64 hex and signature 128 hex characters');
    // Check the holder's signature here first, so a bad request costs no transaction (the contract checks it again).
    const entry: any = await drops.view('credentialEntry', holder).catch(() => undefined);
    if (!entry) throw new Refusal('UNKNOWN_TICKET', 'no ticket with this holder key', 404);
    // The signature carries its own expiry, so a signed return cannot be held back and replayed later.
    const validUntil = String(req.body?.validUntil ?? '');
    const validMs = Date.parse(validUntil);
    if (!Number.isFinite(validMs)) throw new Refusal('BAD_SIGNATURE', 'validUntil must be an RFC 3339 time');
    if (validMs < Date.now()) throw new Refusal('EXPIRED_SIGNATURE', 'the signed return has expired; sign it again', 401);
    const message = returnMessage(drops.address.index, holder, BigInt(entry.revocation_nonce), BigInt(validMs));
    if (!ed25519.verify(Buffer.from(signature, 'hex'), message, Buffer.from(holder, 'hex'))) throw new Refusal('BAD_SIGNATURE', 'the signature is not from this ticket\'s holder key', 401);
    // A ticket goes back or gets in, never both: the door checks `returning`, and a used ticket cannot be returned.
    if (door.isAdmitted(holder)) throw new Refusal('ALREADY_ADMITTED', 'this ticket was already used', 409);
    if (door.returning.has(holder)) throw new Refusal('RETURN_IN_PROGRESS', 'this ticket is already being returned', 409);
    door.returning.add(holder);
    const tx = await drops.returnTicket(OPERATOR, { holder_id: holder, valid_until: new Date(validMs).toISOString(), signature }).finally(() => door.returning.delete(holder));
    db.prepare('UPDATE reservations SET returned = returned + 1 WHERE id = (SELECT reservation_id FROM tickets WHERE holder_key = ?)').run(holder);
    res.json({ returned: true, tx: tx.url, ticket: await drops.ticket(holder) });
});

// A fan's own view: entries and tickets of every agent the fan owns. It links an account to its drops, so it needs a fresh
// message signed by that account in the fan's wallet: "fairseat/fan-view/v1|<account>|<unix ms>".
app.post('/fans/view', async (req, res) => {
    const account = String(req.body?.account ?? '');
    const message = String(req.body?.message ?? '');
    const [prefix, msgAccount, ts] = message.split('|');
    if (prefix !== 'fairseat/fan-view/v1' || msgAccount !== account || Math.abs(Date.now() - Number(ts)) > 5 * 60_000) {
        throw new Refusal('BAD_VIEW_REQUEST', 'sign "fairseat/fan-view/v1|<account>|<unix ms>" from the account, within five minutes');
    }
    const info = await withNodeRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(account)));
    if (!(await verifyMessageSignature(message, req.body?.signature, info).catch(() => false))) throw new Refusal('BAD_SIGNATURE', 'the signature is not from this account', 401);
    const entries = (db.prepare('SELECT drop_id, drop_key, agent_token, owner, quantity, enter_tx, mandate_hash FROM entries').all() as any[]).filter((e) => isAlias(e.owner, account));
    const out = [];
    for (const e of entries) {
        const chainEntry: any = await drops.entry(e.drop_id, e.drop_key).catch(() => null);
        const tickets = db
            .prepare('SELECT t.holder_key, t.ticket_no, t.attributes FROM tickets t JOIN reservations r ON r.id = t.reservation_id WHERE r.drop_id = ? AND r.drop_key = ?')
            .all(e.drop_id, e.drop_key) as any[];
        out.push({
            dropId: e.drop_id,
            event: termsOf(e.drop_id).event,
            agentToken: e.agent_token,
            quantity: e.quantity,
            enterTx: explorer.tx(e.enter_tx),
            mandateHash: e.mandate_hash ?? null,
            mandateRevoked: e.mandate_hash ? await mandateRevoked(account, e.mandate_hash).catch(() => null) : false,
            entry: chainEntry,
            tickets: await Promise.all(
                tickets.map(async (t) => {
                    const v: any = await drops.ticket(t.holder_key).catch(() => null);
                    return { holderKey: t.holder_key, ticketNo: `${e.drop_id}-${t.ticket_no}`, attributes: JSON.parse(t.attributes), state: v && Object.keys(v.state)[0], refund: v && Object.keys(v.refund)[0] };
                }),
            ),
        });
    }
    res.json({ account, entries: out });
});

// Refunds the organiser owes, from the contract's ticket and payment state; the payer is read from the payment on chain.
app.get('/refunds-due', async (_req, res) => {
    const due = [];
    const tickets = db.prepare('SELECT t.holder_key, t.drop_id, t.ticket_no, r.payment_tx FROM tickets t JOIN reservations r ON r.id = t.reservation_id').all() as any[];
    for (const t of tickets) {
        const v: any = await drops.ticket(t.holder_key);
        if (Object.keys(v.refund ?? {})[0] !== 'Due') continue;
        const terms = termsOf(t.drop_id);
        const p = await readPayment(t.payment_tx, 5_000);
        due.push({ target: { Ticket: [t.holder_key] }, dropId: t.drop_id, ticketNo: `${t.drop_id}-${v.ticket_no}`, reason: Object.keys(v.state)[0], payTo: p.transfers[0]?.from, amount: terms.price.amount, token: terms.price.token, paymentTx: t.payment_tx });
    }
    const late = db.prepare("SELECT * FROM reservations WHERE state = 'late'").all() as any[];
    for (const r of late) {
        const v: any = await drops.payment(r.drop_id, r.payment_tx);
        if (Object.keys(v.state ?? {})[0] !== 'LateRefundDue') continue;
        const p = await readPayment(r.payment_tx, 5_000);
        due.push({ target: { LatePayment: [{ drop_id: Number(r.drop_id), payment_hash: r.payment_tx }] }, dropId: r.drop_id, reason: 'LatePayment', payTo: p.transfers[0]?.from, amount: String(v.amount), token: PAYMENT_TOKEN, paymentTx: r.payment_tx });
    }
    // No contract record exists for these (they never backed a reservation), so they are refunded and recorded by hand.
    for (const u of db.prepare('SELECT * FROM unmatched_payments').all() as any[]) {
        due.push({ target: null, reason: 'UnmatchedPayment', note: u.reason, reservationId: u.reservation_id, payTo: u.payer, amount: u.amount, token: PAYMENT_TOKEN, paymentTx: u.payment_tx });
    }
    res.json(due);
});

door.mount(app);

app.use(errorHandler(SELLER_NAME));
app.listen(PORT, () => console.log(`box office (agent ${SELF_TOKEN}) on ${PUBLIC_URL}; contract <${drops.address.index},0>; payTo ${PAY_TO}`));
