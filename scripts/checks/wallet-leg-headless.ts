// Drives the wallet-leg server the way Wallet for Web does, with keys held here instead of in the wallet.
// It round-trips the request JSON through the wallet's own parse path (fromJSON) and exercises every endpoint.
// Usage: start scripts/spikes/wallet-leg/server.ts, then tsx scripts/checks/wallet-leg-headless.ts [v1|v1-account|consent|cis4]
import { ed25519 } from '@noble/curves/ed25519';
import { createAccountCommitmentInputWithHdWallet, createWeb3CommitmentInput, CredentialRegistrationId, Transaction, TransactionHash } from '@concordium/web-sdk';
import { getVerifiablePresentation, VerifiablePresentationV1, VerificationRequestV1 } from '@concordium/web-sdk/wasm';
import { grpc, jsonReplacer, NETWORK, taggedReviver } from '@fairseat/core/chain';
import { CRED_TYPE } from '@fairseat/core/cis4';
import { findAccount, hdWallet } from '@fairseat/core/keystore';
import { signerFor } from '@fairseat/core/tx';
import { credIdFor } from '@fairseat/core/proofs';

const BASE = 'http://localhost:5177';
const post = async (p: string, body: unknown = {}) => {
    const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body, jsonReplacer) });
    const j: any = await r.json();
    if (!r.ok) throw new Error(`${p}: ${j.error}`);
    return j;
};

async function v1(mode: 'any' | 'account') {
    const fan = findAccount('fan_a');
    const r = await post('/api/v1/request', { account: fan.account.address, mode });
    const request = VerificationRequestV1.fromJSON(r.request); // what the wallet does with the page's object
    const idObject: any = fan.wallet.identities.find((i) => i.ipIndex === fan.account.ipIndex && i.identityIndex === fan.account.identityIndex)!.idObject;
    const stmts = VerifiablePresentationV1.revealRequestedStatements(request.subjectClaims[0].statements as any, idObject.attributeList.chosenAttributes);
    const gc = await grpc().getCryptographicParameters();
    const credId = credIdFor(fan.wallet, fan.account, gc.onChainCommitmentKey);
    const vp = await VerifiablePresentationV1.createFromAnchor(
        grpc(),
        request,
        [VerifiablePresentationV1.createAccountClaims(NETWORK, CredentialRegistrationId.fromHexString(credId), fan.account.ipIndex, stmts)],
        [createAccountCommitmentInputWithHdWallet(stmts as any, fan.account.ipIndex, idObject.attributeList, hdWallet(fan.wallet), fan.account.identityIndex, fan.account.credNumber)],
        [],
    );
    const v = await post('/api/v1/verify', { id: r.id, presentation: JSON.parse(JSON.stringify(vp, jsonReplacer)) });
    console.log(`v1 (${mode}): ${v.kind} proof verified, audit ${v.link}, fan key matches Freja: ${v.matchesHeadlessFanA}`);
}

async function consent() {
    const fan = signerFor('fan_a');
    const r = await fetch(BASE + '/api/consent/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: fan.address.address }) });
    const p = JSON.parse(await r.text(), taggedReviver);
    const signable = Transaction.signableFromJSON(p.tx); // what the page does before handing it to the wallet
    const hash = await grpc().sendTransaction(await Transaction.signAndFinalize(signable, fan.signer));
    const c = await post('/api/consent/check', { id: p.id, txHash: TransactionHash.toHexString(hash) });
    console.log(`consent: ${c.link} sentByFan=${c.sentByFan} dataMatches=${c.dataMatches} sponsor=${JSON.stringify(c.sponsor)}`);
    if (!c.sentByFan || !c.dataMatches || c.rejected) process.exitCode = 1;
}

async function cis4() {
    const sk = Buffer.from(ed25519.utils.randomPrivateKey()).toString('hex');
    const pk = Buffer.from(ed25519.getPublicKey(Buffer.from(sk, 'hex'))).toString('hex');
    const offer: any = await (await fetch(`${BASE}/api/cis4/offer?ticketId=T-H001`)).json();
    const issued = await post('/api/cis4/issue', { did: `did:ccd:testnet:pkc:${pk}`, ticketId: 'T-H001' });
    console.log(`cis4: issued ${issued.link}`);
    const attributes: any = { ...offer.credential.credentialSubject.attributes };
    for (const k of offer.integerAttributes) attributes[k] = BigInt(attributes[k]);
    const prove = async () => {
        const c = await post('/api/cis4/challenge');
        const did = `did:ccd:testnet:sci:${c.registry.index}:${c.registry.subindex}/credentialEntry/${pk}`;
        const vp = getVerifiablePresentation({
            request: { challenge: c.challenge, credentialStatements: [{ id: did, statement: c.statement, type: ['VerifiableCredential', 'ConcordiumVerifiableCredential', CRED_TYPE] }] } as any,
            globalContext: await grpc().getCryptographicParameters(),
            commitmentInputs: [createWeb3CommitmentInput(sk, { id: did, attributes }, issued.randomness, issued.proof.proofValue)],
        });
        return post('/api/cis4/verify', { challenge: c.challenge, presentation: vp.toString() });
    };
    const first = await prove();
    console.log(`cis4: first proof hosted HTTP ${first.hostedStatus}`);
    const rv = await post('/api/cis4/revoke', { holderPk: pk });
    console.log(`cis4: revoked ${rv.link} status ${JSON.stringify(rv.status)}`);
    const second = await prove();
    console.log(`cis4: second proof hosted HTTP ${second.hostedStatus} ${second.hostedBody.slice(0, 80)}`);
    if (first.hostedStatus !== 200 || second.hostedStatus === 200) process.exitCode = 1;
}

const only = process.argv[2];
(async () => {
    if (!only || only === 'v1') await v1('any');
    if (!only || only === 'v1-account') await v1('account');
    if (!only || only === 'consent') await consent();
    if (!only || only === 'cis4') await cis4();
})().catch((e) => {
    console.error('ERROR:', e?.stack ?? e);
    process.exit(1);
});
