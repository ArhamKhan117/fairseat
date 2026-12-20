// Wallet legs of spikes 3 and 4: a local page that drives Concordium Wallet for Web.
//   Spike 3: V1 enrolment proof from the wallet (anchored request, our own context check, anchored audit record, fan key).
//   Spike 4: add a Fairseat ticket credential to the wallet, prove it, revoke it ("admitted"), and see the proof refused.
//   Consent: the fan's own account sends a register-data transaction with the mandate hash; our sponsor pays the fee.
// The attestor and the sponsor pay every on-chain fee.
// Usage: tsx scripts/spikes/wallet-leg/server.ts   then open http://localhost:5177
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import * as esbuild from 'esbuild';
import { AccountAddress, DataBlob, Transaction, TransactionExpiry, TransactionHash } from '@concordium/web-sdk';
import { VerificationRequestV1 } from '@concordium/web-sdk/wasm';
import { explorer, GENESIS_HASH, grpc, isAlias, jsonReplacer, REPO_ROOT, taggedReplacer } from '@fairseat/core/chain';
import { credentialStatus, issueToHolder, METADATA_URL, registryIndex, revoke, ticketAttributes, walletCredential } from '@fairseat/core/cis4';
import { findAccount } from '@fairseat/core/keystore';
import { verifyWithHostedV0 } from '@fairseat/core/proofs';
import { signerFor } from '@fairseat/core/tx';
import { anchorEnrolmentRequest, type ClaimMode, fanKey, organiserSecret, revealedValues, verifyAndAnchor } from '@fairseat/core/v1';
import { deployments } from '@fairseat/core/web3id';

const PORT = 5177;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOG = path.join(REPO_ROOT, 'internal', 'state', 'wallet-leg.json');

const requests = new Map<string, VerificationRequestV1.Type>();
const consents = new Map<string, { account: string; data: string }>();
const challenges = new Map<string, { used: boolean }>();

function record(step: string, data: Record<string, unknown>) {
    const all = fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG, 'utf8')) : [];
    all.push({ at: new Date().toISOString(), step, ...data });
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.writeFileSync(LOG, JSON.stringify(all, jsonReplacer, 2));
    console.log(`[${step}]`, JSON.stringify(data, jsonReplacer));
}

/** The fan key the attestor would derive for a known test fan, computed without exposing the raw values. */
function expectedFanKey(role: string) {
    const { wallet, account } = findAccount(role);
    const id: any = wallet.identities.find((i) => i.ipIndex === account.ipIndex && i.identityIndex === account.identityIndex)!.idObject;
    const a = id.attributeList.chosenAttributes;
    return fanKey(organiserSecret(), a.idDocIssuer, a.idDocNo);
}

const app = express();
app.use(express.json({ limit: '2mb' }));
app.get('/', (_req, res) => res.sendFile(path.join(HERE, 'page.html')));
const sdkBundle = esbuild.build({
    entryPoints: [path.join(HERE, 'sdk-entry.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    write: false,
    logLevel: 'warning',
});
app.get('/sdk.js', async (_req, res) => res.type('application/javascript').send((await sdkBundle).outputFiles[0].text));
app.get('/api/config', (_req, res) => res.json({ genesisHash: GENESIS_HASH, registry: { index: String(registryIndex()), subindex: '0' } }));

// Spike 3: V1 enrolment.
app.post('/api/v1/request', async (req, res, next) => {
    try {
        const mode: ClaimMode = req.body?.mode === 'account' ? 'account' : 'any';
        const { request, vraTx } = await anchorEnrolmentRequest(`wallet-leg-${crypto.randomUUID()}`, `http://localhost:${PORT}/enrol`, mode);
        const id = crypto.randomUUID();
        requests.set(id, request);
        record('v1-request', { vraTx, link: explorer.tx(vraTx), account: req.body?.account, mode });
        res.json({ id, request: JSON.parse(JSON.stringify(request.toJSON(), jsonReplacer)), vraTx, link: explorer.tx(vraTx) });
    } catch (e) {
        next(e);
    }
});

app.post('/api/v1/verify', async (req, res, next) => {
    try {
        const request = requests.get(req.body.id);
        if (!request) return res.status(404).json({ error: 'unknown or already used request id' });
        requests.delete(req.body.id); // one presentation per request
        const vpJson = req.body.presentation;
        const { vaaTx } = await verifyAndAnchor(request, vpJson);
        const revealed = revealedValues(vpJson);
        if (!revealed.idDocIssuer || !revealed.idDocNo) throw new Error('document issuer and number were not revealed');
        const key = fanKey(organiserSecret(), revealed.idDocIssuer, revealed.idDocNo);
        for (const k of Object.keys(revealed)) delete revealed[k];
        // The subject id's DID method says whether the wallet proved from an account or from the identity.
        const cred = vpJson.verifiableCredential?.[0] ?? {};
        const subject = String(cred.credentialSubject?.id ?? '');
        const types: string[] = Array.isArray(cred.type) ? cred.type : [];
        const kind = /:cred:/.test(subject) || types.some((t) => /Account/i.test(t)) ? 'account' : types.some((t) => /IdBased|Identity/i.test(t)) || /:(encidcred|idcred|idp):/.test(subject) ? 'identity' : `unknown (${subject.split(':').slice(0, 4).join(':')}; ${types.join(',')})`;
        const matchesFanA = key === expectedFanKey('fan_a');
        record('v1-verified', { vaaTx, link: explorer.tx(vaaTx), fanKeyPrefix: key.slice(0, 12), matchesHeadlessFanA: matchesFanA, kind });
        res.json({ vaaTx, link: explorer.tx(vaaTx), fanKeyPrefix: key.slice(0, 12), matchesHeadlessFanA: matchesFanA, kind });
    } catch (e) {
        next(e);
    }
});

// Spike 4: ticket credential in the wallet.
app.get('/api/cis4/offer', (req, res) => {
    const ticketId = String(req.query.ticketId ?? 'T-W001');
    const attrs = ticketAttributes(ticketId);
    res.json({ credential: JSON.parse(JSON.stringify(walletCredential(attrs), jsonReplacer)), integerAttributes: ['faceValueCents'], metadataUrl: { url: METADATA_URL } });
});

app.post('/api/cis4/issue', async (req, res, next) => {
    try {
        const did = String(req.body.did ?? '');
        const holderPk = did.split(':').pop()!;
        if (!did.startsWith('did:ccd:testnet:pkc:')) throw new Error(`unexpected holder DID ${did}`);
        const ticketId = String(req.body.ticketId);
        const r = await issueToHolder(holderPk, ticketAttributes(ticketId));
        record('cis4-issued', { ticketId, holderPk, registerTx: r.registerTx, link: explorer.tx(r.registerTx) });
        res.json({ randomness: r.randomness, proof: r.proof, registerTx: r.registerTx, link: explorer.tx(r.registerTx), holderPk });
    } catch (e) {
        next(e);
    }
});

app.post('/api/cis4/challenge', (_req, res) => {
    const challenge = crypto.randomBytes(32).toString('hex');
    challenges.set(challenge, { used: false });
    res.json({
        challenge,
        registry: { index: String(registryIndex()), subindex: '0' },
        statement: [
            { type: 'AttributeInSet', attributeTag: 'eventId', set: ['DEMO-DK-SE-2026-12'] },
            { type: 'RevealAttribute', attributeTag: 'tier' },
        ],
    });
});

app.post('/api/cis4/verify', async (req, res, next) => {
    try {
        const { challenge, presentation } = req.body as { challenge: string; presentation: string };
        const c = challenges.get(challenge);
        if (!c || c.used) return res.status(400).json({ error: 'unknown or reused challenge' });
        c.used = true;
        const vp = JSON.parse(presentation);
        if (vp.presentationContext !== challenge) return res.status(400).json({ error: 'presentation is for a different challenge' });
        const cred = vp.verifiableCredential?.[0];
        const issuer = String(cred?.issuer ?? '');
        if (!issuer.startsWith(`did:ccd:testnet:sci:${registryIndex()}:0`)) return res.status(400).json({ error: `credential from another registry: ${issuer}` });
        const holderPk = String(cred?.credentialSubject?.id ?? '').split(':').pop();
        const v = await verifyWithHostedV0(presentation);
        record('cis4-verified', { holderPk, hostedStatus: v.status, hostedBody: v.body.slice(0, 300) });
        res.json({ holderPk, hostedStatus: v.status, hostedBody: v.body.slice(0, 600) });
    } catch (e) {
        next(e);
    }
});

app.post('/api/cis4/revoke', async (req, res, next) => {
    try {
        const holderPk = String(req.body.holderPk);
        const tx = await revoke(holderPk, 'admitted');
        const status = await credentialStatus(holderPk);
        record('cis4-revoked', { holderPk, tx: tx.hex, link: explorer.tx(tx.hex), status });
        res.json({ tx: tx.hex, link: explorer.tx(tx.hex), status });
    } catch (e) {
        next(e);
    }
});

app.get('/api/cis4/status', async (req, res, next) => {
    try {
        res.json({ status: await credentialStatus(String(req.query.holderPk)) });
    } catch (e) {
        next(e);
    }
});

// Consent: a mandate for the fan's agent, anchored from the fan's own account with the fee sponsored.
app.post('/api/consent/prepare', async (req, res, next) => {
    try {
        const account = AccountAddress.fromBase58(String(req.body.account));
        const agent = findAccount('fan_a_agent').account.address;
        const mandate = {
            v: 1,
            fan: account.address,
            agent,
            agentToken: deployments().agents.freja.token,
            events: ['DEMO-DK-SE-2026-12'],
            maxTickets: 2,
            maxSpend: { token: 'EUDemo', amount: '50000000' },
            expires: new Date(Date.now() + 14 * 24 * 3600_000).toISOString(),
        };
        const mandateHash = crypto.createHash('sha256').update(JSON.stringify(mandate)).digest('hex');
        const data = JSON.stringify({ fairseat: 'consent/v1', mandate: mandateHash });
        const sponsor = signerFor('sponsor');
        const { nonce } = await grpc().getNextAccountNonce(account);
        const unsigned = Transaction.registerData({ data: new DataBlob(Uint8Array.from(Buffer.from(data)).buffer) })
            .addMetadata({ sender: account, nonce, expiry: TransactionExpiry.futureMinutes(10) })
            .addSponsor(sponsor.address)
            .build();
        const sponsored = await Transaction.sponsor(unsigned, sponsor.signer);
        const id = crypto.randomUUID();
        consents.set(id, { account: account.address, data });
        record('consent-prepared', { account: account.address, mandateHash, mandate });
        // BigInt fields (nonce, expiry) must survive the trip; the page revives `$bigint` before signableFromJSON.
        res.type('application/json').send(JSON.stringify({ id, mandate, mandateHash, tx: Transaction.toJSON(sponsored) }, taggedReplacer));
    } catch (e) {
        next(e);
    }
});

app.post('/api/consent/check', async (req, res, next) => {
    try {
        const c = consents.get(String(req.body.id));
        if (!c) return res.status(404).json({ error: 'unknown consent id' });
        const hash = TransactionHash.fromHexString(String(req.body.txHash));
        const out: any = await grpc().waitForTransactionFinalization(hash);
        const s: any = JSON.parse(JSON.stringify(out.summary, jsonReplacer));
        const sender = String(s.sender?.address ?? s.sender ?? '');
        const sponsorInfo = s.sponsorDetails ?? s.sponsor ?? null;
        const sentByFan = isAlias(sender, c.account);
        const dataHex = String(s.dataRegistered?.data ?? s.registeredData ?? JSON.stringify(s).match(/"data":"([0-9a-f]+)"/)?.[1] ?? '');
        const dataMatches = dataHex === Buffer.from(c.data).toString('hex');
        const result = { txHash: req.body.txHash, link: explorer.tx(String(req.body.txHash)), sender, sentByFan, sponsor: sponsorInfo, dataMatches, outcome: s.type ?? s.transactionType, rejected: !!s.rejectReason };
        record('consent-checked', result);
        res.json(result);
    } catch (e) {
        next(e);
    }
});

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('ERROR', err?.message ?? err);
    res.status(500).json({ error: String(err?.message ?? err) });
});

app.listen(PORT, '127.0.0.1', () => console.log(`wallet leg page on http://localhost:${PORT}`));
