// Agent setup shared by the attestor (services/attestor) and the fan agent's `setup` command.
// The agent proves it holds its wallet key, the fan registers the agent from their own wallet, and the agent signs the
// registry's setAgentWallet message. The message is always built here, from the registry's own state, so the agent never
// signs bytes a server handed to it.
import { AccountAddress } from '@concordium/web-sdk';
import { ed25519 } from '@noble/curves/ed25519';
import { GENESIS_HASH } from './chain.js';
import { mcp, REGISTRY } from './registry.js';

/** What the agent's wallet signs to open a setup; it names the service's host, so it cannot be replayed at another one. */
export const setupMessage = (host: string, wallet: string, name: string, ts: number) => `fairseat/agent-setup/v1|${host.toLowerCase()}|${wallet}|${name}|${ts}`;

/** Agent names go into a public card: letters, digits, spaces and simple punctuation, 2 to 40 characters. */
export const validAgentName = (name: string) => /^[\p{L}\p{N}][\p{L}\p{N} .,'()-]{1,39}$/u.test(name);

const u64 = (x: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(x);
    return b;
};

export type WalletBinding = { tokenId: bigint | number | string; owner: string; wallet: string; nonce: bigint | number | string; deadlineMs: number };

/** The 162 canonical bytes a new agent wallet signs for CIS-8004 `setAgentWallet`. */
export function setAgentWalletBytes(b: WalletBinding): Buffer {
    const bytes = Buffer.concat([
        Buffer.from('CIS-8004/v1/setAgentWallet'),
        u64(BigInt(b.tokenId)),
        Buffer.from(AccountAddress.fromBase58(b.owner).decodedAddress),
        Buffer.from(AccountAddress.fromBase58(b.wallet).decodedAddress),
        u64(BigInt(b.nonce)),
        u64(BigInt(b.deadlineMs)),
        u64(REGISTRY.cis8004.index),
        u64(REGISTRY.cis8004.subindex),
        Buffer.from(GENESIS_HASH, 'hex'),
    ]);
    if (bytes.length !== 162) throw new Error(`setAgentWallet message must be 162 bytes, got ${bytes.length}`);
    return bytes;
}

/** The registry's live nonce for an agent's wallet; the signed message must carry it, so a signature works once. */
export async function walletNonce(tokenId: string | number): Promise<string> {
    const r: any = await mcp('get_agent_wallet_nonce', { token_id: tokenId });
    const nonce = String(r?.wallet_set_nonce ?? '');
    if (!/^\d+$/.test(nonce)) throw new Error(`the registry returned no wallet nonce for agent ${tokenId}`);
    return nonce;
}

export const signWalletBinding = (b: WalletBinding, keyHex: string) => Buffer.from(ed25519.sign(setAgentWalletBytes(b), Buffer.from(keyHex, 'hex'))).toString('hex');

export function walletBindingSigned(b: WalletBinding, signatureHex: string, publicKeyHex: string): boolean {
    if (!/^[0-9a-f]{128}$/.test(signatureHex)) return false;
    try {
        return ed25519.verify(Buffer.from(signatureHex, 'hex'), setAgentWalletBytes(b), Buffer.from(publicKeyHex, 'hex'));
    } catch {
        return false;
    }
}

/** The address and signing key in an account file exported from Concordium Wallet for Web (testnet accounts with one key). */
export function parseAccountExport(text: string): { address: string; keyHex: string } {
    let file: any;
    try {
        file = JSON.parse(text);
    } catch {
        throw new Error('this is not an account file: it is not JSON');
    }
    const environment = String(file?.environment ?? '').toLowerCase();
    if (environment && environment !== 'testnet') throw new Error(`this account is from ${environment}; Fairseat runs on testnet only`);
    const value = file?.value ?? file;
    const creds = value?.accountKeys?.keys ?? {};
    const keys = creds['0']?.keys ?? {};
    if (Object.keys(creds).length !== 1 || Object.keys(keys).length !== 1) throw new Error('use an account with a single signing key');
    const keyHex = String(keys['0']?.signKey ?? '').toLowerCase();
    const address = String(value?.address ?? '');
    if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error('the account file has no signing key');
    AccountAddress.fromBase58(address); // throws when malformed
    const pk = Buffer.from(ed25519.getPublicKey(Buffer.from(keyHex, 'hex'))).toString('hex');
    const stated = keys['0']?.verifyKey;
    if (stated && String(stated).toLowerCase() !== pk) throw new Error('the signing key does not match the account file');
    return { address, keyHex };
}
