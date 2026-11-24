// Negative check for our V1 wrapper: a presentation made for request A must be refused when checked against request B.
// web-sdk 12.1.0 createChecked does not await its context comparison, so this guards our own checkContexts.
// Usage: tsx scripts/checks/v1-replay.ts [fanRole=fan_a]
import crypto from 'node:crypto';
import { createAccountCommitmentInputWithHdWallet, CredentialRegistrationId } from '@concordium/web-sdk';
import { VerifiablePresentationV1 } from '@concordium/web-sdk/wasm';
import { grpc, jsonReplacer, NETWORK } from '@fairseat/core/chain';
import { findAccount, hdWallet } from '@fairseat/core/keystore';
import { credIdFor } from '@fairseat/core/proofs';
import { anchorEnrolmentRequest, checkContexts } from '@fairseat/core/v1';

async function main() {
    const fan = findAccount(process.argv[2] ?? 'fan_a');
    const a = await anchorEnrolmentRequest(`check-${crypto.randomUUID()}`, 'https://fairseat.example/enrol');
    const b = await anchorEnrolmentRequest(`check-${crypto.randomUUID()}`, 'https://fairseat.example/enrol');
    const idObject: any = fan.wallet.identities.find((i) => i.ipIndex === fan.account.ipIndex && i.identityIndex === fan.account.identityIndex)!.idObject;
    const stmts = VerifiablePresentationV1.revealRequestedStatements(a.claims[0].statements as any, idObject.attributeList.chosenAttributes);
    const gc = await grpc().getCryptographicParameters();
    const credId = credIdFor(fan.wallet, fan.account, gc.onChainCommitmentKey);
    const vp = await VerifiablePresentationV1.createFromAnchor(
        grpc(),
        a.request,
        [VerifiablePresentationV1.createAccountClaims(NETWORK, CredentialRegistrationId.fromHexString(credId), fan.account.ipIndex, stmts)],
        [createAccountCommitmentInputWithHdWallet(stmts as any, fan.account.ipIndex, idObject.attributeList, hdWallet(fan.wallet), fan.account.identityIndex, fan.account.credNumber)],
        [],
    );
    const vpJson = JSON.parse(JSON.stringify(vp.toJSON(), jsonReplacer));
    await checkContexts(a.request, VerifiablePresentationV1.fromJSON(vpJson));
    console.log('PASS own request accepted');
    try {
        await checkContexts(b.request, VerifiablePresentationV1.fromJSON(vpJson));
        console.log('FAIL replay against another request was accepted');
        process.exitCode = 1;
    } catch (e: any) {
        console.log(`PASS replay refused: ${e.message}`);
    }
}
main().catch((e) => {
    console.error('ERROR:', e?.stack ?? e);
    process.exit(1);
});
