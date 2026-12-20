// A stand-in for Concordium Wallet for Web, for testing the web app's wallet pages without the extension's popups.
// The page loads /provider.js, which defines window.concordium with the same calls as Wallet for Web and forwards each one
// here; this bridge signs with the test keys of one account (internal/keys) and submits real testnet transactions.
// Testnet test keys only; listens on localhost only. It never shows a key.
// Usage: tsx scripts/checks/wallet-standin/bridge.ts   then load http://localhost:5199/provider.js?role=fan_a into the page
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import * as esbuild from 'esbuild';
import { ContractName, createAccountCommitmentInputWithHdWallet, CredentialRegistrationId, EntrypointName, Parameter, serializeUpdateContractParameters, signMessage, Transaction, TransactionHash } from '@concordium/web-sdk';
import { VerifiablePresentationV1, VerificationRequestV1 } from '@concordium/web-sdk/wasm';
import { GENESIS_HASH, grpc, isAlias, jsonReplacer, NETWORK, taggedReviver } from '@fairseat/core/chain';
import { DropsClient } from '@fairseat/core/drops';
import { findAccount, hdWallet } from '@fairseat/core/keystore';
import { credIdFor } from '@fairseat/core/proofs';
import { REGISTRY } from '@fairseat/core/registry';
import { signerFor, updateContract } from '@fairseat/core/tx';

const PORT = 5199;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const log: { at: string; role: string; call: string; result: string }[] = [];
const note = (role: string, call: string, result: string) => {
    log.push({ at: new Date().toISOString(), role, call, result });
    console.log(`[${role}] ${call}: ${result}`);
};

const app = express();
app.use(express.text({ type: '*/*', limit: '4mb' }));
app.use((req, res, next) => {
    const origin = req.header('origin') ?? '';
    if (/^http:\/\/localhost:\d+$/.test(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'content-type');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
});
const body = (req: express.Request) => JSON.parse(String(req.body || '{}'), taggedReviver);
const roleOf = (req: express.Request) => String(req.query.role ?? 'fan_a');

const sdkBundle = esbuild.build({ entryPoints: [path.join(HERE, 'sdk-entry.ts')], bundle: true, format: 'iife', platform: 'browser', target: 'es2020', minify: true, write: false, logLevel: 'warning' });
app.get('/provider.js', async (req, res) => {
    const role = roleOf(req);
    const provider = `(() => {
  const B = 'http://localhost:${PORT}', ROLE = ${JSON.stringify(role)};
  const enc = (k, v) => (typeof v === 'bigint' ? { $bigint: v.toString() } : v);
  const post = async (p, b) => {
    const r = await fetch(B + p + '?role=' + ROLE, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(b ?? {}, enc) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('bridge ' + r.status));
    return j;
  };
  const listeners = {};
  window.concordium = {
    __standIn: true,
    connect: async () => (await post('/account')).account,
    requestAccounts: async () => [(await post('/account')).account],
    getMostRecentlySelectedAccount: async () => (await post('/account')).account,
    getSelectedChain: async () => (await post('/chain')).genesisHash,
    on: (e, f) => { (listeners[e] = listeners[e] || []).push(f); },
    removeListener: () => {}, removeAllListeners: () => {},
    signMessage: async (account, message) => (await post('/sign-message', { account, message })).signature,
    requestVerifiablePresentationV1: async (request) => {
      const json = request && typeof request.toJSON === 'function' ? request.toJSON() : request;
      const vp = (await post('/prove-v1', { request: json })).presentation;
      return Object.assign({}, vp, { toJSON: () => vp });
    },
    sendSponsoredTransaction: async (account, tx) => (await post('/send-sponsored', { account, tx: window.fairseatStandInSdk.toJSON(tx) })).txHash,
    sendTransaction: async (account, type, payload, parameters, schema) => (await post('/send-transaction', { account, type, payload, parameters, schema })).txHash,
  };
})();`;
    res.type('application/javascript').send((await sdkBundle).outputFiles[0].text + '\n' + provider);
});

app.post('/account', (req, res) => {
    const role = roleOf(req);
    const account = signerFor(role).address.address;
    note(role, 'connect', account);
    res.json({ account });
});
app.post('/chain', (_req, res) => res.json({ genesisHash: GENESIS_HASH }));

const sameAccount = (role: string, account: unknown) => {
    if (!isAlias(String(account), signerFor(role).address.address)) throw new Error(`the stand-in wallet holds ${role}, not ${account}`);
};

app.post('/sign-message', async (req, res, next) => {
    try {
        const role = roleOf(req);
        const { account, message } = body(req);
        sameAccount(role, account);
        const s = signerFor(role);
        const signature = await signMessage(s.address, typeof message === 'string' ? message : JSON.stringify(message), s.signer);
        note(role, 'signMessage', String(message).slice(0, 60));
        res.json({ signature });
    } catch (e) {
        next(e);
    }
});

// An account-based V1 proof from the connected account, as Wallet for Web makes it.
app.post('/prove-v1', async (req, res, next) => {
    try {
        const role = roleOf(req);
        const fan = findAccount(role);
        const request = VerificationRequestV1.fromJSON(body(req).request);
        const idObject: any = fan.wallet.identities.find((i) => i.ipIndex === fan.account.ipIndex && i.identityIndex === fan.account.identityIndex)!.idObject;
        const stmts = VerifiablePresentationV1.revealRequestedStatements(request.subjectClaims[0].statements as any, idObject.attributeList.chosenAttributes);
        const credId = credIdFor(fan.wallet, fan.account, (await grpc().getCryptographicParameters()).onChainCommitmentKey);
        const vp = await VerifiablePresentationV1.createFromAnchor(
            grpc(),
            request,
            [VerifiablePresentationV1.createAccountClaims(NETWORK, CredentialRegistrationId.fromHexString(credId), fan.account.ipIndex, stmts)],
            [createAccountCommitmentInputWithHdWallet(stmts as any, fan.account.ipIndex, idObject.attributeList, hdWallet(fan.wallet), fan.account.identityIndex, fan.account.credNumber)],
            [],
        );
        note(role, 'requestVerifiablePresentationV1', 'account proof made');
        res.json({ presentation: JSON.parse(JSON.stringify(vp, jsonReplacer)) });
    } catch (e) {
        next(e);
    }
});

// Adds the sender's signature to a transaction the sponsor already signed, and submits it.
app.post('/send-sponsored', async (req, res, next) => {
    try {
        const role = roleOf(req);
        const { account, tx } = body(req);
        sameAccount(role, account);
        const s = signerFor(role);
        const hash = await grpc().sendTransaction(await Transaction.signAndFinalize(Transaction.signableFromJSON(tx), s.signer));
        const hex = TransactionHash.toHexString(hash);
        note(role, 'sendSponsoredTransaction', hex);
        res.json({ txHash: hex });
    } catch (e) {
        next(e);
    }
});

// Contract updates; the stand-in supports the drops contract's createDrop from the organiser account, and the three
// Agent Registry updates of the agent setup page, serialized from the schema the page passed, as the real wallet does.
const REGISTRY_UPDATES = ['CIS-8004.register', 'CIS-8004.setAgentWallet', 'CIS-8004.setAgentURI'];
app.post('/send-transaction', async (req, res, next) => {
    try {
        const role = roleOf(req);
        const { account, payload, parameters, schema } = body(req);
        sameAccount(role, account);
        const receive = String(payload?.receiveName?.value ?? payload?.receiveName ?? '');
        if (REGISTRY_UPDATES.includes(receive)) {
            const [contract, entrypoint] = [receive.slice(0, receive.indexOf('.')), receive.slice(receive.indexOf('.') + 1)];
            const parameter = serializeUpdateContractParameters(ContractName.fromString(contract!), EntrypointName.fromString(entrypoint!), parameters, Uint8Array.from(Buffer.from(String(schema?.value), 'base64')).buffer);
            const tx = await updateContract(role, { ...REGISTRY.cis8004, receiveName: receive, parameterHex: Parameter.toHexString(parameter), energy: BigInt(payload?.maxContractExecutionEnergy?.value ?? payload?.maxContractExecutionEnergy ?? 30000) });
            note(role, `sendTransaction ${entrypoint}`, tx.hash);
            return res.json({ txHash: tx.hash });
        }
        if (receive !== 'fairseat_drops.createDrop') throw new Error(`stand-in supports only fairseat_drops.createDrop, got ${receive}`);
        const tx = await new DropsClient().createDrop(role, parameters);
        note(role, 'sendTransaction createDrop', tx.hash);
        res.json({ txHash: tx.hash });
    } catch (e) {
        next(e);
    }
});

app.get('/log', (_req, res) => res.json(log));
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[bridge]', err?.message ?? err);
    res.status(500).json({ error: String(err?.message ?? err) });
});
app.listen(PORT, '127.0.0.1', () => console.log(`stand-in wallet bridge on http://localhost:${PORT}`));
