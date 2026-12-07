// Wallets, through @concordium/wallet-connectors:
// - Concordium Wallet for Web (browser extension). The calls proven with the real wallet
//   (scripts/spikes/wallet-leg/page.html) go to the wallet API itself, exactly as there: requestVerifiablePresentationV1
//   with the request JSON as is, sendSponsoredTransaction with a transaction rebuilt by Transaction.signableFromJSON,
//   and sendTransaction for contract updates with the module schema.
// - The Concordium mobile wallet (or CryptoX) over WalletConnect, for signing messages and transactions. Proofs from
//   phones (the Concordium ID App) go through @concordium/verification-web-ui instead; see idapp.ts.
import type { SmartContractParameters, WalletApi } from '@concordium/browser-wallet-api-helpers';
import type { SmartContractParameters as ConnectorParameters, WalletConnectConnection, WalletConnectConnector } from '@concordium/wallet-connectors';
import { config } from './config';
import { plainJson } from './json';

export class WalletError extends Error {
    constructor(
        readonly code: 'WALLET_NOT_FOUND' | 'WALLET_REJECTED' | 'WALLET_WRONG_NETWORK' | 'WALLET_ERROR' | 'WALLET_UNSUPPORTED',
        message: string,
    ) {
        super(message);
    }
}

/** Wallet errors arrive as Error objects, strings, WalletConnect error objects or undefined: give them a code. */
export function walletError(e: unknown): WalletError {
    if (e instanceof WalletError) return e;
    const message = typeof e === 'string' ? e : e instanceof Error ? e.message : e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : '';
    if (/not detected|no provider/i.test(message)) return new WalletError('WALLET_NOT_FOUND', message);
    if (/reject|denied|declin|cancel|closed|user disconnected/i.test(message)) return new WalletError('WALLET_REJECTED', message || 'Declined in the wallet.');
    if (/unsupported|not supported|unknown method|method not found|missing or invalid/i.test(message)) return new WalletError('WALLET_UNSUPPORTED', message);
    return new WalletError('WALLET_ERROR', message || 'The wallet did not complete the request.');
}

export type WalletKind = 'web' | 'mobile';

/** A connected wallet: Wallet for Web (`api`) or a mobile wallet over WalletConnect (`connection`). */
export type WalletSession =
    | { kind: 'web'; api: WalletApi; account: string; chain: string | undefined; onTestnet: boolean; label: string }
    | { kind: 'mobile'; connection: WalletConnectConnection; account: string; chain: string; onTestnet: true; label: string; methods: string[] };

type Listener = (s: WalletSession | undefined) => void;

let session: WalletSession | undefined;
const listeners = new Set<Listener>();
const emit = () => listeners.forEach((l) => l(session));

export const currentSession = () => session;
export function subscribe(listener: Listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

const isTestnet = (chain: string | undefined) => String(chain ?? '').toLowerCase() === config.genesisHash;

/** Remembers that this browser connected Wallet for Web, so a reload can restore the session without a popup. */
const REMEMBER_KEY = 'fairseat.wallet';
const remember = (kind: WalletKind | undefined) => {
    try {
        if (kind) localStorage.setItem(REMEMBER_KEY, kind);
        else localStorage.removeItem(REMEMBER_KEY);
    } catch {
        // storage blocked (private window): the session simply is not remembered
    }
};

async function webConnector() {
    try {
        const { BrowserWalletConnector } = await import('@concordium/wallet-connectors');
        return await BrowserWalletConnector.create({
            onAccountChanged: (_c, address) => {
                if (session?.kind !== 'web') return;
                session = address ? { ...session, account: address } : undefined;
                emit();
            },
            onChainChanged: (_c, genesisHash) => {
                if (session?.kind !== 'web') return;
                session = { ...session, chain: genesisHash, onTestnet: isTestnet(genesisHash) };
                emit();
            },
            onConnected: () => undefined,
            onDisconnected: () => {
                if (session?.kind !== 'web') return;
                session = undefined;
                remember(undefined);
                emit();
            },
        });
    } catch {
        throw new WalletError('WALLET_NOT_FOUND', 'Concordium Wallet for Web was not found in this browser.');
    }
}

/** Connects Wallet for Web and checks that it is on Concordium testnet. */
export async function connectWalletForWeb(): Promise<WalletSession> {
    const connector = await webConnector();
    try {
        await connector.connect();
        const api = connector.client as unknown as WalletApi;
        const account = (await api.getMostRecentlySelectedAccount()) ?? (await connector.getConnectedAccount());
        if (!account) throw new WalletError('WALLET_REJECTED', 'No account was connected.');
        const chain = await api.getSelectedChain();
        session = { kind: 'web', api, account, chain, onTestnet: isTestnet(chain), label: 'Wallet for Web' };
        remember('web');
        emit();
        return session;
    } catch (e) {
        throw walletError(e);
    }
}

/**
 * Restores a Wallet for Web session after a reload, without any popup: only when this browser connected before and
 * the wallet still allows this site (it then reports the selected account). Resolves undefined otherwise.
 */
export async function restoreWalletForWeb(): Promise<WalletSession | undefined> {
    if (session) return session;
    try {
        if (localStorage.getItem(REMEMBER_KEY) !== 'web') return undefined;
    } catch {
        return undefined;
    }
    // The extension injects window.concordium itself; give it a moment after load before deciding it is absent.
    for (let i = 0; i < 20 && !(window as { concordium?: unknown }).concordium; i++) await new Promise((r) => setTimeout(r, 150));
    if (!(window as { concordium?: unknown }).concordium) return undefined;
    try {
        const connector = await webConnector();
        const api = connector.client as unknown as WalletApi;
        const account = await api.getMostRecentlySelectedAccount();
        if (!account) return undefined;
        const chain = await api.getSelectedChain();
        session = { kind: 'web', api, account, chain, onTestnet: isTestnet(chain), label: 'Wallet for Web' };
        emit();
        return session;
    } catch {
        return undefined;
    }
}

/* ---------- Mobile wallet over WalletConnect ---------- */

let mobileConnector: Promise<WalletConnectConnector> | undefined;

/** The WalletConnect project id: VITE_WALLETCONNECT_PROJECT_ID, else Concordium's own project id from wallet-connectors. */
export async function walletConnectProjectId(): Promise<string> {
    if (config.walletConnectProjectId) return config.walletConnectProjectId;
    const { CONCORDIUM_WALLET_CONNECT_PROJECT_ID } = await import('@concordium/wallet-connectors');
    return CONCORDIUM_WALLET_CONNECT_PROJECT_ID;
}

export const appMetadata = () => ({
    name: 'Fairseat',
    description: 'Fair ticket drops for fans and their AI agents, on Concordium testnet',
    url: config.webOrigin,
    icons: [`${config.site}/credentials/ticket-logo.png`],
});

async function getMobileConnector(): Promise<WalletConnectConnector> {
    mobileConnector ??= (async () => {
        const wc = await import('@concordium/wallet-connectors');
        const network = config.walletConnectChainFormat === 'name' ? wc.TESTNET : wc.withGenesisChainId(wc.TESTNET);
        const projectId = await walletConnectProjectId();
        return wc.WalletConnectConnector.create(
            // A storage prefix of its own, so this client never touches the sessions of the ID App modal's client.
            { projectId, metadata: appMetadata(), customStoragePrefix: 'fairseat-mobile-wallet' },
            {
                onAccountChanged: (_c, address) => {
                    if (session?.kind !== 'mobile') return;
                    session = address ? { ...session, account: address } : undefined;
                    emit();
                },
                onChainChanged: () => undefined,
                onConnected: () => undefined,
                onDisconnected: () => {
                    if (session?.kind !== 'mobile') return;
                    session = undefined;
                    emit();
                },
            },
            network,
            undefined,
            { ...wc.createWalletConnectModalConfig(network), projectId },
        );
    })();
    mobileConnector.catch(() => (mobileConnector = undefined));
    return mobileConnector;
}

/**
 * Opens WalletConnect's QR modal (deep links on phones) for the Concordium mobile wallet or CryptoX.
 * Resolves undefined when the fan closes the modal.
 */
export async function connectMobileWallet(): Promise<WalletSession | undefined> {
    let connector;
    try {
        connector = await getMobileConnector();
    } catch (e) {
        throw new WalletError('WALLET_ERROR', `WalletConnect could not start: ${walletError(e).message}`);
    }
    try {
        const connection = await connector.connect();
        if (!connection) return undefined;
        const ns = connection.session.namespaces.ccd as { methods?: string[]; chains?: string[]; accounts?: string[] } | undefined;
        const peer = (connection.session as { peer?: { metadata?: { name?: string } } }).peer?.metadata?.name;
        session = {
            kind: 'mobile',
            connection,
            account: connection.getConnectedAccount(),
            chain: connection.chainId,
            onTestnet: true,
            label: peer ? `${peer} (WalletConnect)` : 'Mobile wallet (WalletConnect)',
            methods: ns?.methods ?? [],
        };
        emit();
        return session;
    } catch (e) {
        throw walletError(e);
    }
}

export async function disconnectWallet() {
    const s = session;
    session = undefined;
    remember(undefined);
    emit();
    if (s?.kind === 'mobile') await s.connection.disconnect().catch(() => undefined);
}

/* ---------- Operations, for either kind of wallet ---------- */

/** True when two addresses are aliases of one account (their first 29 bytes match). */
export async function sameAccount(a: string, b: string): Promise<boolean> {
    if (a === b) return true;
    try {
        const { AccountAddress } = await import('@concordium/web-sdk');
        const x = AccountAddress.fromBase58(a).decodedAddress;
        const y = AccountAddress.fromBase58(b).decodedAddress;
        for (let i = 0; i < 29; i++) if (x[i] !== y[i]) return false;
        return true;
    } catch {
        return false;
    }
}

/** V1 proof from Wallet for Web for an anchored request; the request JSON is passed as is. Returns plain JSON. */
export async function requestPresentationV1(s: WalletSession, request: unknown): Promise<unknown> {
    if (s.kind !== 'web') throw new WalletError('WALLET_UNSUPPORTED', 'Use the ID App option for proofs from a phone.');
    try {
        const vp = await s.api.requestVerifiablePresentationV1(request as Parameters<WalletApi['requestVerifiablePresentationV1']>[0]);
        return plainJson(vp);
    } catch (e) {
        throw walletError(e);
    }
}

/** Whether the wallet can sign a transaction the Fairseat sponsor already signed (the sponsor pays the fee). */
export const canSendSponsored = (s: WalletSession) => s.kind === 'web' || s.methods.includes('sign_and_send_sponsored_transaction');

/** Signs and submits a transaction the sponsor already signed (fee paid by the sponsor). Returns the hash. */
export async function sendSponsored(s: WalletSession, txJson: unknown): Promise<string> {
    const { AccountAddress, Transaction } = await import('@concordium/web-sdk');
    const tx = Transaction.signableFromJSON(txJson as Parameters<typeof Transaction.signableFromJSON>[0]);
    try {
        if (s.kind === 'web') return await s.api.sendSponsoredTransaction(s.account, tx);
        return await s.connection.signAndSendSponsoredTransaction(AccountAddress.fromBase58(s.account), tx);
    } catch (e) {
        throw walletError(e);
    }
}

/** An ordinary register-data transaction from the connected account (the account pays the fee). Returns the hash. */
export async function sendRegisterData(s: WalletSession, data: Uint8Array): Promise<string> {
    const { AccountTransactionType, DataBlob } = await import('@concordium/web-sdk');
    const blob = new DataBlob(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
    try {
        if (s.kind === 'web') return await s.api.sendTransaction(s.account, AccountTransactionType.RegisterData, { data: blob });
        return await s.connection.signAndSendTransaction(s.account, AccountTransactionType.RegisterData, { data: blob });
    } catch (e) {
        throw walletError(e);
    }
}

/** A contract update from the connected account, with the parameter serialized from the module schema. */
export async function sendContractUpdate(
    s: WalletSession,
    p: { index: bigint; subindex: bigint; contractName: string; entrypoint: string; params: unknown; schemaBase64: string; energy: bigint },
): Promise<string> {
    const { AccountTransactionType, CcdAmount, ContractAddress, Energy, ReceiveName } = await import('@concordium/web-sdk');
    const payload = {
        amount: CcdAmount.zero(),
        address: ContractAddress.create(p.index, p.subindex),
        receiveName: ReceiveName.fromString(`${p.contractName}.${p.entrypoint}`),
        maxContractExecutionEnergy: Energy.create(p.energy),
    };
    try {
        if (s.kind === 'web') {
            return await s.api.sendTransaction(s.account, AccountTransactionType.Update, payload, p.params as SmartContractParameters, { type: 'module', value: p.schemaBase64 });
        }
        const { moduleSchemaFromBase64 } = await import('@concordium/wallet-connectors');
        return await s.connection.signAndSendTransaction(s.account, AccountTransactionType.Update, payload, {
            parameters: p.params as ConnectorParameters,
            schema: moduleSchemaFromBase64(p.schemaBase64),
        });
    } catch (e) {
        throw walletError(e);
    }
}

/** Signs a text message with the connected account (no transaction, no fee). Returns the signature as plain JSON. */
export async function signText(s: WalletSession, message: string): Promise<unknown> {
    try {
        if (s.kind === 'web') return plainJson(await s.api.signMessage(s.account, message));
        const { stringMessage } = await import('@concordium/wallet-connectors');
        return plainJson(await s.connection.signMessage(s.account, stringMessage(message)));
    } catch (e) {
        throw walletError(e);
    }
}
