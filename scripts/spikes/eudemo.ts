// Spike 2: get an account onto the EUDemo allow list through Concordium's public testnet faucet,
// doing exactly what the faucet page does: an EU-nationality proof (issuer 0) checked by the hosted verifier,
// then the distribute call. We refuse to call distribute unless the proof verified.
// Usage: tsx scripts/spikes/eudemo.ts claim <role> | balance <role>
import { StatementTypes } from '@concordium/web-sdk';
import { explorer, sleep } from '@fairseat/core/chain';
import { findAccount } from '@fairseat/core/keystore';
import { accountPresentationV0, EU_COUNTRIES, verifyWithHostedV0 } from '@fairseat/core/proofs';
import { tokenBalance } from '@fairseat/core/tokens';

const FAUCET_API = 'https://allowlistapi.testnet.concordium.com';
const TOKEN = 'EUDemo';

async function claim(role: string) {
    const { wallet, account } = findAccount(role);
    const statement = [{ type: StatementTypes.AttributeInSet, attributeTag: 'nationality', set: EU_COUNTRIES }] as any;
    const { vp } = await accountPresentationV0(wallet, account, statement);
    const v = await verifyWithHostedV0(vp.toString());
    console.log(`${role}: hosted verifier HTTP ${v.status}`);
    if (!v.ok) throw new Error(`proof rejected: ${v.body.slice(0, 300)}`);
    const r = await fetch(`${FAUCET_API}/token-distribution/distribute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userAccount: account.address, tokenId: TOKEN }),
    });
    const st: any = await r.json();
    console.log(`${role}: distribute HTTP ${r.status} process ${st.processId ?? JSON.stringify(st).slice(0, 200)}`);
    if (!st.processId) return;
    for (let i = 0; i < 60; i++) {
        await sleep(3000);
        const s: any = await (await fetch(`${FAUCET_API}/token-distribution/status/${st.processId}`)).json();
        if (['completed', 'failed', 'error'].includes(String(s.status).toLowerCase())) {
            console.log(`${role}: faucet status ${s.status} tx ${s.transactionHash ? explorer.tx(s.transactionHash) : '-'} ${s.error ?? s.message ?? ''}`);
            break;
        }
    }
    console.log(`${role}: on-chain EUDemo`, await tokenBalance(account.address));
}

const [cmd, role] = process.argv.slice(2);
(cmd === 'claim' ? claim(role) : cmd === 'balance' ? tokenBalance(findAccount(role).account.address).then((b) => console.log(role, b)) : Promise.reject(new Error('usage')))
    .then(() => process.exit(0))
    .catch((e) => {
        console.error('ERROR:', e?.message ?? e);
        process.exit(1);
    });
