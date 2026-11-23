// Local keystore for testnet wallets. Files live under internal/keys (git-ignored, mode 600).
// Each wallet is one BIP39 recovery phrase, so it can be restored in Concordium Wallet for Web.
// Never print secrets from here; callers log addresses only.
import fs from 'node:fs';
import path from 'node:path';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { ConcordiumHdWallet } from '@concordium/web-sdk/wasm';
import { KEYS_DIR, NETWORK, jsonReplacer } from './chain.js';

export type IdentityRecord = {
    ipIndex: number;
    identityIndex: number;
    status: 'requested' | 'issued';
    codeUri?: string;
    attributes?: Record<string, string>;
    idObject?: unknown; // IdentityObjectV1 value, as returned by the IdP
};

export type AccountRecord = {
    role: string;
    ipIndex: number;
    identityIndex: number;
    credNumber: number;
    address: string;
    deployTx?: string;
    finalized?: boolean;
    ccdDropRequested?: string; // ISO time
};

export type WalletFile = {
    name: string;
    purpose: string;
    mnemonic: string;
    network: typeof NETWORK;
    identities: IdentityRecord[];
    accounts: AccountRecord[];
};

const walletPath = (name: string) => path.join(KEYS_DIR, `${name}.wallet.json`);

export function walletExists(name: string) {
    return fs.existsSync(walletPath(name));
}

export function createWallet(name: string, purpose: string): WalletFile {
    if (walletExists(name)) throw new Error(`wallet ${name} already exists`);
    fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
    const w: WalletFile = {
        name,
        purpose,
        mnemonic: generateMnemonic(wordlist, 256),
        network: NETWORK,
        identities: [],
        accounts: [],
    };
    saveWallet(w);
    return w;
}

export function loadWallet(name: string): WalletFile {
    return JSON.parse(fs.readFileSync(walletPath(name), 'utf8'));
}

export function saveWallet(w: WalletFile) {
    const p = walletPath(w.name);
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(w, jsonReplacer, 2), { mode: 0o600 });
    fs.renameSync(tmp, p);
}

export function hdWallet(w: WalletFile) {
    return ConcordiumHdWallet.fromSeedPhrase(w.mnemonic, NETWORK);
}

export function listWallets(): string[] {
    if (!fs.existsSync(KEYS_DIR)) return [];
    return fs
        .readdirSync(KEYS_DIR)
        .filter((f) => f.endsWith('.wallet.json'))
        .map((f) => f.replace(/\.wallet\.json$/, ''));
}

/** Find an account by role across all wallets. */
export function findAccount(role: string): { wallet: WalletFile; account: AccountRecord } {
    for (const n of listWallets()) {
        const w = loadWallet(n);
        const a = w.accounts.find((x) => x.role === role);
        if (a) return { wallet: w, account: a };
    }
    throw new Error(`no account with role ${role}`);
}

/** Hex Ed25519 signing key for an account (key index 0 of credential). */
export function accountSigningKeyHex(w: WalletFile, a: AccountRecord): string {
    return hdWallet(w).getAccountSigningKey(a.ipIndex, a.identityIndex, a.credNumber).toString('hex');
}
