// Fairseat attestor: the organiser's identity desk.
// 1. A registered fan agent opens an enrolment with the public key its Fan Pass will be issued to.
// 2. The fan proves, from the account that owns that agent, age 18+, Nordic residence and (once) document issuer and number.
//    The attestor verifies through our own wrapper, anchors the audit record, keeps only the organiser-scoped fan id.
// 3. The fan approves the agent's mandate: a register-data transaction from the fan's own account, fee sponsored.
// 4. The attestor issues the Fan Pass (CIS-4) to the agent's key; the agent collects it with a signed request.
import crypto from 'node:crypto';
import { AccountAddress, CredentialRegistrationId, DataBlob, Transaction, TransactionExpiry, TransactionHash } from '@concordium/web-sdk';
import { VerificationRequestV1 } from '@concordium/web-sdk/wasm';
import { agentOf } from '@fairseat/core/agentauth';
import { explorer, grpc, isAlias, jsonReplacer, taggedReplacer, withNodeRetry } from '@fairseat/core/chain';
import { createApp, errorHandler, openDb, persistAgentNonces, Refusal, requireAgent } from '@fairseat/core/service';
import { signerFor } from '@fairseat/core/tx';
import { anchorEnrolmentRequest, fanKey, organiserSecret, revealedValues, verifyAndAnchor } from '@fairseat/core/v1';
import { deployments, fanPassRegistry, FANPASS_TYPE } from '@fairseat/core/web3id';
import { PAYMENT_TOKEN } from '@fairseat/core/x402';
import { mountSetup } from './setup.js';

const PORT = Number(process.env.ATTESTOR_PORT ?? 7101);
const WEB_URL = process.env.FAIRSEAT_WEB_URL ?? 'http://localhost:5173';
const PUBLIC_URL = process.env.FAIRSEAT_ATTESTOR_URL ?? `http://localhost:${PORT}`;
// Each anchored request costs the attestor a transaction, so an enrolment gets a few tries, and an agent a few enrolments a day.
const MAX_REQUESTS_PER_ENROLMENT = 5;
const MAX_CONSENT_BUILDS_PER_ENROLMENT = 5;
const MAX_ENROLMENTS_PER_AGENT_PER_DAY = 10;
const ORGANISER_SCOPE = process.env.FAIRSEAT_ORGANISER_SCOPE ?? 'fairseat-demo';
const FAN_PASS_DAYS = 365;

const db = openDb('attestor');
db.exec(`CREATE TABLE IF NOT EXISTS enrolments (
    id TEXT PRIMARY KEY,
    agent_token INTEGER NOT NULL,
    agent_wallet TEXT NOT NULL,
    owner TEXT NOT NULL,
    holder_key TEXT NOT NULL,
    mandate TEXT NOT NULL,
    mandate_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    request TEXT,
    vra_tx TEXT,
    vaa_tx TEXT,
    fan_id TEXT,
    proof_kind TEXT,
    consent_tx TEXT,
    pass TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)`);

for (const column of ['proof_kind TEXT', 'requests INTEGER NOT NULL DEFAULT 0', 'consent_builds INTEGER NOT NULL DEFAULT 0']) {
    try {
        db.exec(`ALTER TABLE enrolments ADD COLUMN ${column}`);
    } catch {
        // column already exists
    }
}
persistAgentNonces(db);

type Enrolment = {
    id: string;
    agent_token: number;
    agent_wallet: string;
    owner: string;
    holder_key: string;
    mandate: string;
    mandate_hash: string;
    status: 'awaiting-proof' | 'proved' | 'consented' | 'issued';
    request: string | null;
    requests: number;
    consent_builds: number;
    vra_tx: string | null;
    vaa_tx: string | null;
    fan_id: string | null;
    proof_kind: 'account' | 'identity' | null;
    consent_tx: string | null;
    pass: string | null;
};

const get = (id: string) => {
    const row = db.prepare('SELECT * FROM enrolments WHERE id = ?').get(id) as Enrolment | undefined;
    if (!row) throw new Refusal('UNKNOWN_ENROLMENT', 'no such enrolment', 404);
    return row;
};
const set = (id: string, fields: Partial<Enrolment>) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE enrolments SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(
        ...keys.map((k) => (fields as any)[k]),
        new Date().toISOString(),
        id,
    );
};
const expectStatus = (e: Enrolment, ...ok: Enrolment['status'][]) => {
    if (!ok.includes(e.status)) throw new Refusal('WRONG_STEP', `enrolment is ${e.status}`, 409);
};

/** The public view the fan's enrolment page shows. */
const publicView = (e: Enrolment) => ({
    id: e.id,
    status: e.status,
    agentToken: e.agent_token,
    agentWallet: e.agent_wallet,
    owner: e.owner,
    mandate: JSON.parse(e.mandate),
    mandateHash: e.mandate_hash,
    proofKind: e.proof_kind,
    links: {
        request: e.vra_tx && explorer.tx(e.vra_tx),
        audit: e.vaa_tx && explorer.tx(e.vaa_tx),
        consent: e.consent_tx && explorer.tx(e.consent_tx),
        fanPass: e.pass && explorer.tx(JSON.parse(e.pass).registerTx),
    },
});

const app = createApp([WEB_URL, ...(process.env.FAIRSEAT_CORS ?? '').split(',').filter(Boolean)]);
app.get('/health', (_q, r) => r.json({ ok: true, service: 'attestor', registry: String(fanPassRegistry().cfg.index) }));

// 1. Agent opens an enrolment.
app.post('/enrolments', async (req, res) => {
    const agent = await requireAgent(req, PUBLIC_URL);
    const holderKey = String(req.body?.holderKey ?? '');
    if (!/^[0-9a-f]{64}$/.test(holderKey)) throw new Refusal('BAD_HOLDER_KEY', 'holderKey must be a 64 hex Ed25519 public key');
    const maxTickets = Number(req.body?.maxTickets ?? 2);
    const maxSpend = BigInt(String(req.body?.maxSpend ?? '50000000'));
    const days = Number(req.body?.days ?? 30);
    const events: string[] = Array.isArray(req.body?.events) ? req.body.events.map(String) : ['*'];
    if (!(maxTickets >= 1 && maxTickets <= 10) || maxSpend <= 0n || !(days >= 1 && days <= 90)) throw new Refusal('BAD_MANDATE', 'limits out of range');
    if (!events.length || events.length > 20 || !events.every((ev) => ev === '*' || /^[A-Za-z0-9._-]{1,31}$/.test(ev))) {
        throw new Refusal('BAD_MANDATE', "events must be '*' or up to 20 event ids");
    }
    const today = (db.prepare('SELECT COUNT(*) AS n FROM enrolments WHERE agent_token = ? AND created_at > ?').get(agent.tokenId, new Date(Date.now() - 86_400_000).toISOString()) as any).n;
    if (today >= MAX_ENROLMENTS_PER_AGENT_PER_DAY) throw new Refusal('TOO_MANY_ENROLMENTS', 'this agent opened too many enrolments today', 429);
    // Fixed key order, so the hash is reproducible from the published mandate.
    const mandate = {
        v: 1,
        fan: agent.owner,
        agent: agent.wallet,
        agentToken: agent.tokenId,
        events,
        maxTickets,
        maxSpend: { token: PAYMENT_TOKEN, amount: maxSpend.toString() },
        expires: new Date(Date.now() + days * 86_400_000).toISOString(),
    };
    const mandateJson = JSON.stringify(mandate);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(
        `INSERT INTO enrolments (id, agent_token, agent_wallet, owner, holder_key, mandate, mandate_hash, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting-proof', ?, ?)`,
    ).run(id, agent.tokenId, agent.wallet, agent.owner, holderKey, mandateJson, crypto.createHash('sha256').update(mandateJson).digest('hex'), now, now);
    res.status(201).json({ id, url: `${WEB_URL}/enrol/${id}`, status: 'awaiting-proof', owner: agent.owner, mandate });
});

app.get('/enrolments/:id', (req, res) => res.json(publicView(get(req.params.id))));

// 2a. The fan's page asks for an anchored V1 request: account-only from a wallet (binds the proof to the agent owner's
// account), or account-or-identity for the Concordium ID App, which proves from the identity and holds no account.
app.post('/enrolments/:id/request', async (req, res) => {
    const e = get(req.params.id);
    expectStatus(e, 'awaiting-proof');
    if (e.requests >= MAX_REQUESTS_PER_ENROLMENT) throw new Refusal('TOO_MANY_REQUESTS', 'this enrolment asked for too many proof requests; ask the agent for a new link', 429);
    set(e.id, { requests: e.requests + 1 });
    const mode = req.body?.mode === 'any' ? 'any' : 'account';
    const { request, vraTx } = await anchorEnrolmentRequest(e.id, `${WEB_URL}/enrol/${e.id}`, mode);
    set(e.id, { request: JSON.stringify(request.toJSON(), jsonReplacer), vra_tx: vraTx });
    res.json({ request: JSON.parse(JSON.stringify(request.toJSON(), jsonReplacer)), vraTx, link: explorer.tx(vraTx) });
});

// 2b. The presentation: verified, bound to the agent owner's account, reduced to the fan id.
app.post('/enrolments/:id/presentation', async (req, res) => {
    const e = get(req.params.id);
    expectStatus(e, 'awaiting-proof');
    if (!e.request) throw new Refusal('NO_REQUEST', 'ask for a request first', 409);
    const request = VerificationRequestV1.fromJSON(JSON.parse(e.request));
    set(e.id, { request: null }); // one presentation per anchored request
    const vpJson = req.body?.presentation;
    const subject = String(vpJson?.verifiableCredential?.[0]?.credentialSubject?.id ?? '');
    const credId = subject.match(/:cred:([0-9a-f]{96})$/)?.[1];
    const { vaaTx } = await verifyAndAnchor(request, vpJson);
    // Account proof: the proving account must own the agent. Identity proof (ID App): it cannot name an account, so the
    // owner binding rests on the mandate consent, which must be sent from the agent owner's account (checked at 3b).
    if (credId) {
        const account = (await withNodeRetry(() => grpc().getAccountInfo(CredentialRegistrationId.fromHexString(credId)))).accountAddress.address;
        if (!isAlias(account, e.owner)) throw new Refusal('NOT_AGENT_OWNER', `the proving account does not own agent ${e.agent_token}`, 403);
    }
    const proofKind = credId ? 'account' : 'identity';
    const revealed = revealedValues(vpJson);
    if (!revealed.idDocIssuer || !revealed.idDocNo) throw new Refusal('NO_DOCUMENT_REVEAL', 'document issuer and number were not revealed');
    const fanId = fanKey(organiserSecret(), revealed.idDocIssuer, revealed.idDocNo).slice(0, 30);
    for (const k of Object.keys(revealed)) delete revealed[k]; // raw document values are never stored
    set(e.id, { status: 'proved', vaa_tx: vaaTx, fan_id: fanId, proof_kind: proofKind });
    res.json({ status: 'proved', proofKind, audit: explorer.tx(vaaTx), fanIdPrefix: fanId.slice(0, 8) });
});

// 3a. The mandate transaction for the fan's wallet: sender is the fan, the sponsor has already signed and pays the fee.
app.post('/enrolments/:id/consent', async (req, res) => {
    const e = get(req.params.id);
    expectStatus(e, 'proved');
    if (e.consent_builds >= MAX_CONSENT_BUILDS_PER_ENROLMENT) throw new Refusal('TOO_MANY_REQUESTS', 'too many consent transactions built for this enrolment', 429);
    set(e.id, { consent_builds: e.consent_builds + 1 });
    const sender = AccountAddress.fromBase58(e.owner);
    const data = JSON.stringify({ fairseat: 'consent/v1', mandate: e.mandate_hash });
    const sponsor = signerFor('sponsor');
    const { nonce } = await withNodeRetry(() => grpc().getNextAccountNonce(sender));
    const unsigned = Transaction.registerData({ data: new DataBlob(Uint8Array.from(Buffer.from(data)).buffer) })
        .addMetadata({ sender, nonce, expiry: TransactionExpiry.futureMinutes(10) })
        .addSponsor(sponsor.address)
        .build();
    const tx = Transaction.toJSON(await Transaction.sponsor(unsigned, sponsor.signer));
    res.type('application/json').send(JSON.stringify({ tx, mandate: JSON.parse(e.mandate), mandateHash: e.mandate_hash }, taggedReplacer));
});

// 3b. The fan's wallet submitted it; check it on the node, then issue the Fan Pass.
app.post('/enrolments/:id/consent/confirm', async (req, res) => {
    const e = get(req.params.id);
    expectStatus(e, 'proved');
    const txHash = String(req.body?.txHash ?? '');
    if (!/^[0-9a-f]{64}$/.test(txHash)) throw new Refusal('BAD_TX_HASH', 'txHash must be 64 hex');
    // Wait at most two minutes for the fan's transaction; an unknown hash is refused instead of holding the request open.
    let st: any;
    for (const deadline = Date.now() + 120_000; ; await new Promise((r) => setTimeout(r, 3_000))) {
        st = await withNodeRetry(() => grpc().getBlockItemStatus(TransactionHash.fromHexString(txHash))).catch(() => undefined);
        if (st?.status === 'finalized' || Date.now() > deadline) break;
    }
    if (!st) throw new Refusal('UNKNOWN_TRANSACTION', 'the node does not know this transaction', 404);
    if (st.status !== 'finalized') throw new Refusal('CONSENT_NOT_FINAL', 'the consent transaction has not finalized yet; confirm again in a minute', 409);
    const out: any = st.outcome;
    const s = JSON.parse(JSON.stringify(out.summary, jsonReplacer));
    const expected = Buffer.from(JSON.stringify({ fairseat: 'consent/v1', mandate: e.mandate_hash })).toString('hex');
    const data = String(s.dataRegistered?.data ?? JSON.stringify(s).match(/"data":"([0-9a-f]+)"/)?.[1] ?? '');
    if (s.rejectReason || !s.sender || !isAlias(String(s.sender), e.owner) || data !== expected) {
        throw new Refusal('CONSENT_MISMATCH', 'the transaction is not this mandate from the agent owner', 422);
    }
    set(e.id, { status: 'consented', consent_tx: txHash });
    const issued = await issuePass(get(e.id));
    res.json({ status: 'issued', consent: explorer.tx(txHash), fanPass: explorer.tx(issued.registerTx) });
});

/** Issues the Fan Pass to the agent's key; safe to retry from `consented` (the registry refuses a second credential for a key). */
async function issuePass(e: Enrolment) {
    const registry = fanPassRegistry();
    const attributes = { fanId: e.fan_id!, organiser: ORGANISER_SCOPE, agentId: String(e.agent_token), ageOver18: 'yes', residence: 'NORDIC' };
    const issued = await registry.issue(e.holder_key, attributes, FAN_PASS_DAYS);
    const pass = { registry: String(registry.cfg.index), type: FANPASS_TYPE, holderKey: e.holder_key, attributes, ...issued };
    set(e.id, { status: 'issued', pass: JSON.stringify(pass) });
    return issued;
}

// Retry issuing after a failure between consent and issue.
app.post('/enrolments/:id/issue', async (req, res) => {
    const e = get(req.params.id);
    expectStatus(e, 'consented');
    const issued = await issuePass(e);
    res.json({ status: 'issued', fanPass: explorer.tx(issued.registerTx) });
});

// 4. The agent collects its Fan Pass and the consented mandate.
app.get('/enrolments/:id/pass', async (req, res) => {
    const agent = await requireAgent(req, PUBLIC_URL);
    const e = get(req.params.id);
    if (agent.tokenId !== e.agent_token) throw new Refusal('NOT_YOUR_ENROLMENT', 'this enrolment belongs to another agent', 403);
    if (e.status !== 'issued') return res.status(202).json({ status: e.status, url: `${WEB_URL}/enrol/${e.id}` });
    res.json({ status: 'issued', pass: JSON.parse(e.pass!), mandate: JSON.parse(e.mandate), mandateHash: e.mandate_hash, consentTx: e.consent_tx });
});

mountSetup(app, db, { publicUrl: PUBLIC_URL, webUrl: WEB_URL });

app.use(errorHandler('attestor'));

// Fail fast on configuration, before accepting enrolments.
await agentOf(Number(process.env.FAIRSEAT_SELF_CHECK_AGENT ?? deployments().agents.boxOffice.token)).catch((err) => console.warn('registry reachable check failed:', err.message));
fanPassRegistry();
app.listen(PORT, () => console.log(`attestor on http://localhost:${PORT} (web ${WEB_URL})`));
