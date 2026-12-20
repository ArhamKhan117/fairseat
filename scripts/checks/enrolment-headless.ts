// Drives the attestor's whole enrolment the way the fan agent and the fan's wallet page would, with local keys:
// agent opens an enrolment, another fan's proof is refused, the owner's account proof passes, the owner approves the mandate
// (sponsored), the Fan Pass is issued, the agent collects it and proves it to Concordium's hosted verifier.
// Usage: start services/attestor, then tsx scripts/checks/enrolment-headless.ts [agentRole=fan_a_agent] [agentToken=Freja's] [fanRole=fan_a] [otherFanRole=fan_b|none] [proof=account|identity]
// proof=identity answers the way the Concordium ID App does (identity-based, no account).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ed25519 } from '@noble/curves/ed25519';
import { createAccountCommitmentInputWithHdWallet, createIdentityCommitmentInputWithHdWallet, createWeb3CommitmentInput, createWeb3IdDID, CredentialRegistrationId, StatementTypes, Transaction, TransactionHash } from '@concordium/web-sdk';
import { getVerifiablePresentation, VerifiablePresentationV1, VerificationRequestV1 } from '@concordium/web-sdk/wasm';
import { json, signedFetch } from '@fairseat/core/agentclient';
import { grpc, ipInfos, jsonReplacer, KEYS_DIR, NETWORK, taggedReviver } from '@fairseat/core/chain';
import { findAccount, hdWallet } from '@fairseat/core/keystore';
import { credIdFor, verifyWithHostedV0 } from '@fairseat/core/proofs';
import { signerFor } from '@fairseat/core/tx';
import { deployments, FANPASS_TYPE, VC_BASE_TYPE } from '@fairseat/core/web3id';

const A = process.env.ATTESTOR_URL ?? 'http://localhost:7101';
const [AGENT_ROLE = 'fan_a_agent', AGENT_TOKEN = String(deployments().agents.freja.token), FAN_ROLE = 'fan_a', OTHER_FAN = 'fan_b', PROOF = 'account'] = process.argv.slice(2);
const agent = signedFetch(AGENT_ROLE, Number(AGENT_TOKEN));
const post = async (p: string, body: unknown = {}) => json(await fetch(A + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body, jsonReplacer) }));

/** What the Concordium ID App answers: an identity-based presentation (no account). */
async function identityPresentation(role: string, requestJson: any) {
    const fan = findAccount(role);
    const request = VerificationRequestV1.fromJSON(requestJson);
    const idObject: any = fan.wallet.identities.find((i) => i.ipIndex === fan.account.ipIndex && i.identityIndex === fan.account.identityIndex)!.idObject;
    const stmts = VerifiablePresentationV1.revealRequestedStatements(request.subjectClaims[0].statements as any, idObject.attributeList.chosenAttributes);
    const ip = (await ipInfos()).find((x) => x.ipInfo.ipIdentity === fan.account.ipIndex);
    const vp = await VerifiablePresentationV1.createFromAnchor(
        grpc(),
        request,
        [VerifiablePresentationV1.createIdentityClaims(NETWORK, fan.account.ipIndex, stmts)],
        [createIdentityCommitmentInputWithHdWallet(idObject, { ipInfo: ip.ipInfo, arsInfos: ip.arsInfos } as any, fan.account.identityIndex, hdWallet(fan.wallet))],
        [],
    );
    return JSON.parse(JSON.stringify(vp, jsonReplacer));
}

async function accountPresentation(role: string, requestJson: any) {
    const fan = findAccount(role);
    const request = VerificationRequestV1.fromJSON(requestJson);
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
    return JSON.parse(JSON.stringify(vp, jsonReplacer));
}

// 1. The agent makes a holder key for its Fan Pass and opens an enrolment.
const holderSk = Buffer.from(ed25519.utils.randomPrivateKey()).toString('hex');
const holderPk = Buffer.from(ed25519.getPublicKey(Buffer.from(holderSk, 'hex'))).toString('hex');
// ENROL_ID finishes an enrolment the fan agent opened itself (request_fan_pass), so the agent's collect_fan_pass checks run;
// the agent then keeps its own holder key and this script stops after the consent.
const e = process.env.ENROL_ID
    ? await json(await fetch(`${A}/enrolments/${process.env.ENROL_ID}`))
    : await json(await agent(`${A}/enrolments`, { body: { holderKey: holderPk, maxTickets: Number(process.env.ENROL_MAX_TICKETS ?? 2), maxSpend: String(process.env.ENROL_MAX_SPEND ?? '50000000'), days: 30, events: ['*'] } }));
if (!e.url) e.url = `(enrolment ${e.id})`;
console.log(`enrolment ${e.id} for owner ${e.owner.slice(0, 8)}...; link ${e.url}`);

// 2a. Another fan tries to prove for this agent: refused.
let r: any;
if (OTHER_FAN !== 'none') try {
    r = await post(`/enrolments/${e.id}/request`);
    await post(`/enrolments/${e.id}/presentation`, { presentation: await accountPresentation(OTHER_FAN, r.request) });
    console.log('FAIL another fan was accepted');
    process.exitCode = 1;
} catch (err: any) {
    const ok = err.code === 'NOT_AGENT_OWNER';
    if (!ok) process.exitCode = 1;
    console.log(`${ok ? 'PASS' : 'FAIL'} another fan refused: ${err.message.slice(0, 90)}`);
}
// 2b. The owner proves from their account.
r = await post(`/enrolments/${e.id}/request`, { mode: PROOF === 'identity' ? 'any' : 'account' });
const presentation = PROOF === 'identity' ? await identityPresentation(FAN_ROLE, r.request) : await accountPresentation(FAN_ROLE, r.request);
const proved = await post(`/enrolments/${e.id}/presentation`, { presentation });
console.log(`proved (${proved.proofKind}): audit ${proved.audit}, fan id ${proved.fanIdPrefix}...`);

// 3. The owner approves the mandate from their own account; the sponsor pays.
const c = JSON.parse(await (await fetch(`${A}/enrolments/${e.id}/consent`, { method: 'POST' })).text(), taggedReviver);
const fan = signerFor(FAN_ROLE);
const hash = await grpc().sendTransaction(await Transaction.signAndFinalize(Transaction.signableFromJSON(c.tx), fan.signer));
const done = await post(`/enrolments/${e.id}/consent/confirm`, { txHash: TransactionHash.toHexString(hash) });
console.log(`consent ${done.consent}; Fan Pass ${done.fanPass}`);
if (process.env.ENROL_ID) process.exit(process.exitCode ?? 0);

// 4. The agent collects the pass and proves it.
const got = await json(await agent(`${A}/enrolments/${e.id}/pass`));
const dir = path.join(KEYS_DIR, 'agents', AGENT_ROLE);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(dir, 'fanpass.json'), JSON.stringify({ holderSk, ...got }, null, 2), { mode: 0o600 });
const did = createWeb3IdDID(NETWORK, holderPk, BigInt(got.pass.registry), 0n);
const statement = [
    { type: StatementTypes.RevealAttribute, attributeTag: 'fanId' },
    { type: StatementTypes.RevealAttribute, attributeTag: 'agentId' },
    { type: StatementTypes.AttributeInSet, attributeTag: 'ageOver18', set: ['yes'] },
];
const vp = getVerifiablePresentation({
    request: { challenge: crypto.randomBytes(32).toString('hex'), credentialStatements: [{ id: did, statement, type: [...VC_BASE_TYPE, FANPASS_TYPE] }] } as any,
    globalContext: await grpc().getCryptographicParameters(),
    commitmentInputs: [createWeb3CommitmentInput(holderSk, { id: did, attributes: got.pass.attributes }, got.pass.randomness, got.pass.signature)],
});
const v = await verifyWithHostedV0(vp.toString());
console.log(`Fan Pass proof: hosted verifier HTTP ${v.status}`);
if (v.status !== 200) process.exitCode = 1;
