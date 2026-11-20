// Create testnet accounts from issued identities and request the one-time CCD drop.
// Usage:
//   tsx scripts/spikes/accounts.ts create <wallet> <role> <credNumber> [ipIndex=0] [identityIndex=0]
//   tsx scripts/spikes/accounts.ts drop <role>          -> request the 20,000 CCD drop (only before any incoming transfer)
//   tsx scripts/spikes/accounts.ts recover-check <wallet> [ipIndex=0] [identityIndex=0]
//   tsx scripts/spikes/accounts.ts list
import {
    createCredentialPayload,
    createIdentityRecoveryRequest,
    getAccountAddress,
    serializeCredentialDeploymentPayload,
    signCredentialTransaction,
} from '@concordium/web-sdk/wasm';
import { AccountAddress, CcdAmount, TransactionExpiry, TransactionHash } from '@concordium/web-sdk';
import { mnemonicToSeedSync } from '@scure/bip39';
import { explorer, grpc, ipInfos, NETWORK, sleep, WALLET_PROXY } from '@fairseat/core/chain';
import { findAccount, hdWallet, listWallets, loadWallet, saveWallet, type WalletFile } from '@fairseat/core/keystore';

const seedHex = (w: WalletFile) => Buffer.from(mnemonicToSeedSync(w.mnemonic)).toString('hex');

async function create(walletName: string, role: string, credNumber: number, ipIndex: number, identityIndex: number) {
    const w = loadWallet(walletName);
    if (w.accounts.some((a) => a.role === role)) throw new Error(`role ${role} already exists in ${walletName}`);
    const id = w.identities.find((i) => i.ipIndex === ipIndex && i.identityIndex === identityIndex && i.status === 'issued');
    if (!id) throw new Error('identity not issued');
    const ip = (await ipInfos()).find((x) => x.ipInfo.ipIdentity === ipIndex);
    const globalContext = await grpc().getCryptographicParameters();
    const expiry = TransactionExpiry.futureMinutes(30);
    const payload = createCredentialPayload(
        {
            ipInfo: ip.ipInfo,
            globalContext,
            arsInfos: ip.arsInfos,
            idObject: id.idObject as any,
            revealedAttributes: [],
            credNumber,
            seedAsHex: seedHex(w),
            net: NETWORK,
            identityIndex,
        },
        expiry,
    );
    const key = hdWallet(w).getAccountSigningKey(ipIndex, identityIndex, credNumber).toString('hex');
    const sig = await signCredentialTransaction(payload, key);
    const raw = serializeCredentialDeploymentPayload([sig], payload);
    const address = getAccountAddress(payload.unsignedCdi.credId).address;
    const hash = await grpc().sendCredentialDeploymentTransaction(raw, expiry);
    const txHash = TransactionHash.toHexString(hash);
    w.accounts.push({ role, ipIndex, identityIndex, credNumber, address, deployTx: txHash, finalized: false });
    saveWallet(w);
    console.log(`${role}: submitted account ${address} tx ${explorer.tx(txHash)}`);
    const outcome = await grpc().waitForTransactionFinalization(hash);
    const ok = outcome.summary?.type === 'accountCreation';
    const w2 = loadWallet(walletName);
    const rec = w2.accounts.find((a) => a.role === role)!;
    rec.finalized = ok;
    saveWallet(w2);
    console.log(`${role}: finalized=${ok} in block ${outcome.blockHash.toString()}`);
    if (ok) await drop(role);
}

async function drop(role: string) {
    const { wallet, account } = findAccount(role);
    // The drop only works while the account has never received anything; check first.
    for (let i = 0; i < 10; i++) {
        const r = await fetch(`${WALLET_PROXY}/v0/testnetGTUDrop/${account.address}`, { method: 'PUT' });
        const body = await r.text();
        if (r.ok) {
            const w = loadWallet(wallet.name);
            w.accounts.find((a) => a.role === role)!.ccdDropRequested = new Date().toISOString();
            saveWallet(w);
            console.log(`${role}: CCD drop requested (${body.slice(0, 120)})`);
            return;
        }
        if (r.status === 404) {
            await sleep(4000); // account not yet visible to the wallet proxy
            continue;
        }
        throw new Error(`drop failed ${r.status}: ${body.slice(0, 200)}`);
    }
    throw new Error('drop: account never became visible to the wallet proxy');
}

async function recoverCheck(walletName: string, ipIndex: number, identityIndex: number) {
    const w = loadWallet(walletName);
    const ip = (await ipInfos()).find((x) => x.ipInfo.ipIdentity === ipIndex);
    const globalContext = await grpc().getCryptographicParameters();
    const req = createIdentityRecoveryRequest({
        ipInfo: ip.ipInfo,
        globalContext,
        seedAsHex: seedHex(w),
        net: NETWORK,
        identityIndex,
        timestamp: Math.floor(Date.now() / 1000),
    });
    const url = `${ip.metadata.recoveryStart}?state=${encodeURIComponent(JSON.stringify({ idRecoveryRequest: req }))}`;
    const r = await fetch(url, { redirect: 'follow' });
    const body: any = await r.json().catch(async () => ({ raw: (await r.text()).slice(0, 200) }));
    const got = body?.value?.attributeList?.chosenAttributes ?? body?.identityObject?.value?.attributeList?.chosenAttributes;
    const stored = (w.identities.find((i) => i.ipIndex === ipIndex && i.identityIndex === identityIndex)?.idObject as any)
        ?.attributeList?.chosenAttributes;
    const same = got && stored && JSON.stringify(got) === JSON.stringify(stored);
    console.log(`recovery from phrase: HTTP ${r.status}; identity found=${!!got}; matches stored=${same}`);
}

async function list() {
    for (const n of listWallets()) {
        const w = loadWallet(n);
        for (const a of w.accounts) {
            let bal = '?';
            try {
                const info = await grpc().getAccountInfo(AccountAddress.fromBase58(a.address));
                bal = CcdAmount.toCcd(info.accountAmount).toString();
            } catch {
                bal = 'not found';
            }
            console.log(`${a.role.padEnd(16)} ${n.padEnd(12)} cred ${a.credNumber}  ${a.address}  ${bal} CCD`);
        }
    }
}

const [cmd, ...args] = process.argv.slice(2);
const run = async () => {
    if (cmd === 'create') return create(args[0], args[1], Number(args[2]), Number(args[3] ?? 0), Number(args[4] ?? 0));
    if (cmd === 'drop') return drop(args[0]);
    if (cmd === 'recover-check') return recoverCheck(args[0], Number(args[1] ?? 0), Number(args[2] ?? 0));
    if (cmd === 'list') return list();
    throw new Error(`unknown command ${cmd}`);
};
run().then(
    () => process.exit(0),
    (e) => {
        console.error('ERROR:', e?.message ?? e);
        process.exit(1);
    },
);
