// Headless legacy (V0) Web3 ID presentations from an account credential held in our keystore.
// This is what Concordium Wallet for Web does when a dApp calls requestVerifiablePresentation.
import crypto from 'node:crypto';
import {
    createAccountCommitmentInputWithHdWallet,
    createAccountDID,
    type AtomicStatementV2,
} from '@concordium/web-sdk';
import { getVerifiablePresentation } from '@concordium/web-sdk/wasm';
import { grpc, NETWORK } from './chain.js';
import { hdWallet, type AccountRecord, type WalletFile } from './keystore.js';

export const EU_COUNTRIES = [
    'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU',
    'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
];

export const HOSTED_V0_VERIFIER = 'https://web3id-verifier.testnet.concordium.com/v0/verify';

export function credIdFor(w: WalletFile, a: AccountRecord, onChainCommitmentKey: string) {
    return hdWallet(w).getCredentialId(a.ipIndex, a.identityIndex, a.credNumber, { onChainCommitmentKey }).toString('hex');
}

export async function accountPresentationV0(
    w: WalletFile,
    a: AccountRecord,
    statement: AtomicStatementV2[],
    challenge = crypto.randomBytes(32).toString('hex'),
) {
    const globalContext = await grpc().getCryptographicParameters();
    const id = w.identities.find((i) => i.ipIndex === a.ipIndex && i.identityIndex === a.identityIndex);
    if (!id?.idObject) throw new Error('identity object missing');
    const attributes = (id.idObject as any).attributeList;
    const credId = credIdFor(w, a, globalContext.onChainCommitmentKey);
    const request = {
        challenge,
        credentialStatements: [{ id: createAccountDID(NETWORK, credId), statement }],
    };
    const commitmentInputs = [
        createAccountCommitmentInputWithHdWallet(statement, a.ipIndex, attributes, hdWallet(w), a.identityIndex, a.credNumber),
    ];
    const vp = getVerifiablePresentation({ request, globalContext, commitmentInputs });
    return { vp, challenge, credId };
}

export async function verifyWithHostedV0(vpJson: string) {
    const r = await fetch(HOSTED_V0_VERIFIER, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: vpJson });
    const body = await r.text();
    return { ok: r.ok, status: r.status, body };
}
