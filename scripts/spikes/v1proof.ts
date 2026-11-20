// Spike 3: Verify and Access (V1) enrolment proof, anchored, then fan key derivation.
// Attestor anchors the request, the fan's holder side proves it headlessly (as Wallet for Web / ID App would),
// the attestor verifies and anchors the audit record, derives fanKey = HMAC(organiserSecret, issuer|docNo), and drops the raw values.
// The wallet path of the same flow is scripts/spikes/wallet-leg/server.ts.
// Usage: tsx scripts/spikes/v1proof.ts <fanRole> [account|identity]
import crypto from 'node:crypto';
import { createAccountCommitmentInputWithHdWallet, createIdentityCommitmentInputWithHdWallet, CredentialRegistrationId } from '@concordium/web-sdk';
import { VerifiablePresentationV1 } from '@concordium/web-sdk/wasm';
import { explorer, grpc, ipInfos, jsonReplacer, NETWORK } from '@fairseat/core/chain';
import { findAccount, hdWallet } from '@fairseat/core/keystore';
import { credIdFor } from '@fairseat/core/proofs';
import { anchorEnrolmentRequest, fanKey, organiserSecret, revealedValues, verifyAndAnchor } from '@fairseat/core/v1';

async function main() {
    const [fanRole, mode = 'account'] = process.argv.slice(2);

    // 1. Verifier (attestor) builds and anchors the request.
    const t0 = Date.now();
    const { request, claims, vraTx } = await anchorEnrolmentRequest(`spike-${crypto.randomUUID()}`, 'https://fairseat.example/enrol');
    console.log(`request anchor (VRA) finalized ${explorer.tx(vraTx)} (${Date.now() - t0} ms)`);

    // 2. Holder side (fan), as a wallet would do it from the anchored request.
    const fan = findAccount(fanRole);
    const id = fan.wallet.identities.find((i) => i.ipIndex === fan.account.ipIndex && i.identityIndex === fan.account.identityIndex)!;
    const idObject: any = id.idObject;
    const stmts = VerifiablePresentationV1.revealRequestedStatements(claims[0].statements as any, idObject.attributeList.chosenAttributes);
    const hd = hdWallet(fan.wallet);
    let subjectClaims: any[];
    let inputs: any[];
    if (mode === 'account') {
        const globalContext = await grpc().getCryptographicParameters();
        const credId = credIdFor(fan.wallet, fan.account, globalContext.onChainCommitmentKey);
        subjectClaims = [VerifiablePresentationV1.createAccountClaims(NETWORK, CredentialRegistrationId.fromHexString(credId), fan.account.ipIndex, stmts)];
        inputs = [createAccountCommitmentInputWithHdWallet(stmts as any, fan.account.ipIndex, idObject.attributeList, hd, fan.account.identityIndex, fan.account.credNumber)];
    } else {
        const ip = (await ipInfos()).find((x) => x.ipInfo.ipIdentity === fan.account.ipIndex);
        subjectClaims = [VerifiablePresentationV1.createIdentityClaims(NETWORK, fan.account.ipIndex, stmts)];
        inputs = [createIdentityCommitmentInputWithHdWallet(idObject, { ipInfo: ip.ipInfo, arsInfos: ip.arsInfos } as any, fan.account.identityIndex, hd)];
    }
    const vp = await VerifiablePresentationV1.createFromAnchor(grpc(), request, subjectClaims, inputs, []);
    const vpJson = JSON.parse(JSON.stringify(vp.toJSON(), jsonReplacer));
    console.log(`presentation built (${mode}-based)`);

    // 3. Verifier checks (own awaited context check first) and anchors the audit record (VAA).
    const { vaaTx } = await verifyAndAnchor(request, vpJson);
    console.log(`audit anchor (VAA) finalized ${explorer.tx(vaaTx)}`);

    // 4. Read revealed values from the VERIFIED presentation, derive the fan key, discard raw values.
    const revealed = revealedValues(vpJson);
    if (!revealed.idDocIssuer || !revealed.idDocNo) throw new Error(`revealed values missing; keys ${Object.keys(revealed)}`);
    const key = fanKey(organiserSecret(), revealed.idDocIssuer, revealed.idDocNo);
    for (const k of Object.keys(revealed)) delete revealed[k];
    console.log(`fanKey derived: ${key.slice(0, 12)}... (raw document values discarded, never stored)`);
}

main().then(
    () => process.exit(0),
    (e) => {
        console.error('ERROR:', e?.stack ?? e);
        process.exit(1);
    },
);
