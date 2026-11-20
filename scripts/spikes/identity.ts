// Headless testnet identity issuance.
// Usage:
//   tsx scripts/spikes/identity.ts wallet-new <wallet> "<purpose>"
//   tsx scripts/spikes/identity.ts start <wallet> <ipIndex> [identityIndex]   -> prints issuance URL (for browser IdPs) or the test IdP form fields
//   tsx scripts/spikes/identity.ts test-ip <wallet> <identityIndex> <attrs.json> -> fills the Concordium testnet IP form with typed test data
//   tsx scripts/spikes/identity.ts finish <wallet> <ipIndex> <identityIndex> <redirectUrlOrCodeUri>
//   tsx scripts/spikes/identity.ts poll <wallet> <ipIndex> <identityIndex>
import fs from 'node:fs';
import { createIdentityRequest } from '@concordium/web-sdk/wasm';
import { mnemonicToSeedSync } from '@scure/bip39';
import { grpc, ipInfos, NETWORK, sleep } from '@fairseat/core/chain';
import { createWallet, loadWallet, saveWallet, type WalletFile } from '@fairseat/core/keystore';

export const REDIRECT_URI = 'http://localhost:9999/confirm-identity';

async function ipById(ipIndex: number) {
    const ip = (await ipInfos()).find((x) => x.ipInfo.ipIdentity === ipIndex);
    if (!ip) throw new Error(`IdP ${ipIndex} not found`);
    return ip;
}

export async function issuanceUrl(w: WalletFile, ipIndex: number, identityIndex: number) {
    const ip = await ipById(ipIndex);
    const globalContext = await grpc().getCryptographicParameters();
    const seed = seedHex(w);
    const arsInfos = ip.arsInfos;
    const arThreshold = Math.min(2, Object.keys(arsInfos).length); // wallets use 2 of 3 on testnet
    const req = createIdentityRequest({ ipInfo: ip.ipInfo, globalContext, arsInfos, arThreshold, seed, net: NETWORK, identityIndex });
    const params = new URLSearchParams({
        scope: 'identity',
        response_type: 'code',
        redirect_uri: REDIRECT_URI,
        state: JSON.stringify({ idObjectRequest: req }),
    });
    return `${ip.metadata.issuanceStart}?${params.toString()}`;
}

/** BIP39 seed (no passphrase), the same derivation ConcordiumHdWallet.fromSeedPhrase uses. */
export function seedHex(w: WalletFile): string {
    return Buffer.from(mnemonicToSeedSync(w.mnemonic)).toString('hex');
}

function upsertIdentity(w: WalletFile, ipIndex: number, identityIndex: number) {
    let rec = w.identities.find((i) => i.ipIndex === ipIndex && i.identityIndex === identityIndex);
    if (!rec) {
        rec = { ipIndex, identityIndex, status: 'requested' };
        w.identities.push(rec);
    }
    return rec;
}

function codeUriFrom(s: string): string {
    if (s.startsWith('http') && s.includes('code_uri=')) {
        const frag = s.includes('#') ? s.split('#')[1] : s.split('?')[1];
        const v = new URLSearchParams(frag).get('code_uri');
        if (!v) throw new Error('no code_uri in redirect');
        return v;
    }
    if (s.includes('error=')) throw new Error(`IdP returned error: ${s}`);
    return s;
}

export async function pollIdentity(w: WalletFile, ipIndex: number, identityIndex: number, timeoutMs = 120_000) {
    const rec = upsertIdentity(w, ipIndex, identityIndex);
    if (!rec.codeUri) throw new Error('no codeUri recorded');
    const until = Date.now() + timeoutMs;
    for (;;) {
        const r = await fetch(rec.codeUri);
        const body: any = await r.json().catch(() => ({}));
        if (body.status === 'done') {
            rec.idObject = body.token.identityObject.value;
            rec.status = 'issued';
            saveWallet(w);
            const attrs = (rec.idObject as any).attributeList?.chosenAttributes ?? {};
            console.log(`identity issued: IdP ${ipIndex} index ${identityIndex}; attribute keys: ${Object.keys(attrs).join(', ')}`);
            return rec;
        }
        if (body.status === 'error') throw new Error(`identity error: ${body.detail ?? JSON.stringify(body)}`);
        if (Date.now() > until) {
            console.log(`still pending (${body.status ?? r.status}); run poll again later`);
            return rec;
        }
        await sleep(3000);
    }
}

async function main() {
    const [cmd, ...args] = process.argv.slice(2);
    if (cmd === 'wallet-new') {
        const w = createWallet(args[0], args[1] ?? '');
        console.log(`created wallet ${w.name} (recovery phrase stored in internal/keys, not printed)`);
        return;
    }
    if (cmd === 'start') {
        const w = loadWallet(args[0]);
        const ipIndex = Number(args[1]);
        const identityIndex = Number(args[2] ?? 0);
        const url = await issuanceUrl(w, ipIndex, identityIndex);
        upsertIdentity(w, ipIndex, identityIndex);
        saveWallet(w);
        const out = `${process.env.TMPDIR ?? '/tmp'}/fairseat-issuance-${w.name}-${ipIndex}-${identityIndex}.url`;
        fs.writeFileSync(out, url, { mode: 0o600 });
        console.log(`issuance URL (${url.length} chars) written to ${out}`);
        return;
    }
    if (cmd === 'test-ip') {
        const w = loadWallet(args[0]);
        const identityIndex = Number(args[1]);
        const attrs: Record<string, string> = JSON.parse(fs.readFileSync(args[2], 'utf8'));
        const url = await issuanceUrl(w, 0, identityIndex);
        const r = await fetch(url, { redirect: 'follow' });
        const html = await r.text();
        const hidden: Record<string, string> = {};
        for (const m of html.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
            const name = /name="([^"]+)"/.exec(m[0])?.[1];
            const value = /value="([^"]*)"/.exec(m[0])?.[1];
            if (name) hidden[name] = value ?? '';
        }
        const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1];
        if (!hidden.id_cred_pub || !action) {
            console.log(html.slice(0, 3000));
            throw new Error('could not parse test IdP form');
        }
        const submitUrl = new URL(action, r.url).toString();
        const body = new URLSearchParams({ ...hidden, ...attrs });
        const resp = await fetch(submitUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
            redirect: 'manual',
        });
        let loc = resp.headers.get('location') ?? '';
        // The IdP may bounce through its own service before landing on our redirect URI.
        for (let hops = 0; loc && !loc.startsWith(REDIRECT_URI) && hops < 5; hops++) {
            const next = await fetch(new URL(loc, submitUrl), { redirect: 'manual' });
            loc = next.headers.get('location') ?? '';
        }
        if (!loc) throw new Error(`no redirect after submit (status ${resp.status})`);
        const rec = upsertIdentity(w, 0, identityIndex);
        rec.codeUri = codeUriFrom(loc);
        rec.attributes = attrs;
        saveWallet(w);
        await pollIdentity(w, 0, identityIndex);
        return;
    }
    if (cmd === 'finish') {
        const w = loadWallet(args[0]);
        const ipIndex = Number(args[1]);
        const identityIndex = Number(args[2]);
        const rec = upsertIdentity(w, ipIndex, identityIndex);
        rec.codeUri = codeUriFrom(args[3]);
        saveWallet(w);
        await pollIdentity(w, ipIndex, identityIndex);
        return;
    }
    if (cmd === 'poll') {
        const w = loadWallet(args[0]);
        await pollIdentity(w, Number(args[1]), Number(args[2]), 30_000);
        return;
    }
    throw new Error(`unknown command ${cmd}`);
}

main().then(
    () => process.exit(0),
    (e) => {
        console.error('ERROR:', e?.message ?? e);
        process.exit(1);
    },
);
