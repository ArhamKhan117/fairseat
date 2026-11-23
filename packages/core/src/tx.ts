// Sign and submit transactions from keystore accounts, then wait for finalization.
import {
    AccountAddress,
    buildBasicAccountSigner,
    CcdAmount,
    ContractAddress,
    DataBlob,
    Energy,
    Parameter,
    ReceiveName,
    Transaction,
    TransactionExpiry,
    TransactionHash,
} from '@concordium/web-sdk';
import fs from 'node:fs';
import path from 'node:path';
import { explorer, grpc, KEYS_DIR } from './chain.js';
import { accountSigningKeyHex, findAccount } from './keystore.js';

/** Environment variable that carries one role's account key in a deployed service: `<address>:<64 hex signing key>`. */
export const roleKeyEnv = (role: string) => `FAIRSEAT_KEY_${role.toUpperCase()}`;

/** An agent's own account key file, so the agent process never needs its owner's recovery phrase. */
export const agentKeyPath = (role: string) => path.join(KEYS_DIR, 'agents', role, 'account-key.json');

/**
 * Signer for a role. A deployed service gets only its own account key through `FAIRSEAT_KEY_<ROLE>`; an agent reads its
 * own key file (`agentKeyPath`); on a developer machine other roles derive their key from the recovery phrase in
 * internal/keys, unless FAIRSEAT_NO_PHRASE=1 (set by the fan agent), which forbids that fallback.
 */
export function signerFor(role: string) {
    const fromEnv = process.env[roleKeyEnv(role)];
    if (fromEnv) {
        const [address, keyHex] = fromEnv.split(':');
        if (!address || !/^[0-9a-f]{64}$/.test(keyHex ?? '')) throw new Error(`${roleKeyEnv(role)} must be <address>:<64 hex>`);
        return { address: AccountAddress.fromBase58(address), signer: buildBasicAccountSigner(keyHex), keyHex };
    }
    if (fs.existsSync(agentKeyPath(role))) {
        const { address, keyHex } = JSON.parse(fs.readFileSync(agentKeyPath(role), 'utf8'));
        return { address: AccountAddress.fromBase58(address), signer: buildBasicAccountSigner(keyHex), keyHex };
    }
    if (process.env.FAIRSEAT_NO_PHRASE === '1') throw new Error(`no key for ${role}: set ${roleKeyEnv(role)} or write ${agentKeyPath(role)} (this process may not read a recovery phrase)`);
    const { wallet, account } = findAccount(role);
    const keyHex = accountSigningKeyHex(wallet, account);
    return { address: AccountAddress.fromBase58(account.address), signer: buildBasicAccountSigner(keyHex), keyHex };
}

async function submit(role: string, builder: any) {
    const { address, signer } = signerFor(role);
    const { nonce } = await grpc().getNextAccountNonce(address);
    const tx = builder.addMetadata({ sender: address, nonce, expiry: TransactionExpiry.futureMinutes(10) }).build();
    const signed = await Transaction.signAndFinalize(tx, signer);
    const hash = await grpc().sendTransaction(signed);
    const outcome: any = await grpc().waitForTransactionFinalization(hash);
    const hex = TransactionHash.toHexString(hash);
    const s = outcome.summary;
    const failed = s.type === 'accountTransaction' && (s.transactionType === 'failed' || s.failedTransactionType);
    if (failed) throw new Error(`tx ${explorer.tx(hex)} rejected: ${JSON.stringify(s.rejectReason ?? s, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
    return { hash: hex, url: explorer.tx(hex), outcome };
}

export async function updateContract(
    role: string,
    p: { index: bigint | number; subindex?: bigint | number; receiveName: string; parameterHex: string; energy: bigint | number; amountMicroCcd?: bigint },
) {
    const builder = Transaction.updateContract(
        {
            amount: CcdAmount.fromMicroCcd(p.amountMicroCcd ?? 0n),
            address: ContractAddress.create(BigInt(p.index), BigInt(p.subindex ?? 0)),
            receiveName: ReceiveName.fromString(p.receiveName),
            message: Parameter.fromHexString(p.parameterHex),
        } as any,
        Energy.create(BigInt(p.energy)),
    );
    return submit(role, builder);
}

export async function registerData(role: string, bytes: Uint8Array) {
    if (bytes.length > 256) throw new Error('register data is limited to 256 bytes');
    return submit(role, Transaction.registerData({ data: new DataBlob(Uint8Array.from(bytes).buffer) } as any));
}
