// Cross-checks the web3id-issuer CLI against @concordium/web-sdk's own wasm.
// Read-only: fetches testnet cryptographic parameters, sends no transactions.
//
// Build first:  (cd tools/web3id-issuer && cargo build --release)
// Run from the repo root:  npx tsx tools/web3id-issuer/check.ts
//
// 1. verifyWeb3IdCredentialSignature accepts the CLI's randomness + signature.
// 2. It rejects a tampered value and a different registry address.
// 3. getVerifiablePresentation (the same wasm the wallet uses) can prove a
//    statement from createWeb3CommitmentInput(...) built from the CLI output,
//    verifyPresentation accepts it, and the commitments it carries equal the
//    CLI's commitments.
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import path from 'node:path';
import { ContractAddress } from '@concordium/web-sdk';
import { getVerifiablePresentation, verifyPresentation, verifyWeb3IdCredentialSignature } from '@concordium/web-sdk/wasm';
import { createWeb3CommitmentInput, createWeb3IdDID, type AttributeType } from '@concordium/web-sdk/web3-id';
import { grpc, REPO_ROOT } from '@fairseat/core/chain';

const BIN = path.join(REPO_ROOT, 'tools/web3id-issuer/target/release/web3id-issuer');

function ed25519Hex(): { sk: string; pk: string } {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const raw = (b64: string | undefined) => Buffer.from(b64 ?? '', 'base64url').toString('hex');
    return { sk: raw(privateKey.export({ format: 'jwk' }).d), pk: raw(publicKey.export({ format: 'jwk' }).x) };
}

let failed = false;
function check(name: string, ok: boolean) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
    if (!ok) failed = true;
}

const globalContext = await grpc().getCryptographicParameters();
const issuer = ed25519Hex();
const holder = ed25519Hex();
// Any address works offline; the signature is bound to it.
const index = 12345n;
const subindex = 0n;
const issuerContract = ContractAddress.create(index, subindex);
const attributes: Record<string, AttributeType> = {
    seatId: 'A-12',
    eventId: 42n,
    issuedAt: { type: 'date-time', timestamp: '2026-12-02T12:00:00.000Z' },
};

const input = {
    globalContext,
    issuerContract: { index: Number(index), subindex: Number(subindex) },
    holderPublicKey: holder.pk,
    issuerSecretKey: issuer.sk,
    attributes: { ...attributes, eventId: Number(attributes.eventId) },
};
const res = spawnSync(BIN, [], { input: JSON.stringify(input), encoding: 'utf8' });
if (res.status !== 0) {
    console.error(`CLI failed (exit ${res.status}): ${res.stderr || res.error}`);
    process.exit(1);
}
const out = JSON.parse(res.stdout) as {
    randomness: Record<string, string>;
    signature: string;
    commitments: Record<string, string>;
    issuerPublicKey: string;
    holderId: string;
    proof: { type: string; verificationMethod: string; proofPurpose: string; proofValue: string };
};
console.log('CLI output:', JSON.stringify(out, null, 2));

check('issuerPublicKey is the public half of issuerSecretKey', out.issuerPublicKey === issuer.pk);
check('holderId echoes holderPublicKey', out.holderId === holder.pk);
check('proof.verificationMethod is the issuer pkc DID', out.proof.verificationMethod === `did:ccd:testnet:pkc:${issuer.pk}`);

const verifyInput = {
    globalContext,
    signature: out.signature,
    values: attributes,
    randomness: out.randomness,
    holder: holder.pk,
    issuerPublicKey: issuer.pk,
    issuerContract,
};
check('verifyWeb3IdCredentialSignature accepts CLI output', verifyWeb3IdCredentialSignature(verifyInput));
check(
    'verifyWeb3IdCredentialSignature rejects a tampered value',
    !verifyWeb3IdCredentialSignature({ ...verifyInput, values: { ...attributes, eventId: 43n } })
);
check(
    'verifyWeb3IdCredentialSignature rejects another registry',
    !verifyWeb3IdCredentialSignature({ ...verifyInput, issuerContract: ContractAddress.create(index + 1n, subindex) })
);

// Full presentation round trip, as the wallet would do it.
const commitmentInput = createWeb3CommitmentInput(
    holder.sk,
    { id: `did:ccd:testnet:pkc:${holder.pk}`, attributes },
    out.randomness,
    out.signature
);
const presentation = getVerifiablePresentation({
    request: {
        challenge: randomBytes(32).toString('hex'),
        credentialStatements: [
            {
                id: createWeb3IdDID('Testnet', holder.pk, index, subindex),
                // Required for Web3 ID (non-account) credential statements.
                type: ['VerifiableCredential', 'ConcordiumVerifiableCredential', 'FairseatTicketCredential'],
                statement: [
                    { type: 'RevealAttribute', attributeTag: 'seatId' },
                    { type: 'AttributeInRange', attributeTag: 'eventId', lower: 1n, upper: 100n },
                ],
            },
        ],
    },
    globalContext,
    commitmentInputs: [commitmentInput],
});
let presentationOk = false;
try {
    verifyPresentation(presentation, globalContext, [{ type: 'web3', issuerPk: issuer.pk }]);
    presentationOk = true;
} catch (e) {
    console.error(e);
}
check('getVerifiablePresentation + verifyPresentation with CLI secrets', presentationOk);
const proven = presentation.verifiableCredential[0].credentialSubject.proof as { commitments?: { commitments: Record<string, string> } };
check(
    'presentation carries exactly the CLI commitments',
    JSON.stringify(proven.commitments?.commitments) === JSON.stringify(out.commitments)
);

console.log(failed ? 'RESULT: FAIL' : 'RESULT: all checks passed');
// The gRPC client keeps the event loop alive.
process.exit(failed ? 1 : 0);
