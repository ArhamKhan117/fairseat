// Mandate revocation. A fan withdraws consent the same way they gave it: a register-data transaction from their own account,
// here carrying {"fairseat":"revoke/v1","mandate":<mandate hash>}. Sellers look it up in the account's public transaction
// list (wallet proxy) before every entry and reservation, so a revoked mandate stops working at once, whatever it says.
import { WALLET_PROXY } from './chain.js';

export const revokeData = (mandateHash: string) => JSON.stringify({ fairseat: 'revoke/v1', mandate: mandateHash });

const cache = new Map<string, { at: number; revoked: Set<string> }>();

/** True when `account` itself has registered the revocation of `mandateHash` (cached for 20 s). */
export async function mandateRevoked(account: string, mandateHash: string): Promise<boolean> {
    const hit = cache.get(account);
    if (hit && Date.now() - hit.at < 20_000) return hit.revoked.has(mandateHash);
    const revoked = new Set<string>();
    let from: number | undefined;
    for (;;) {
        // Fails closed: if the account's transactions cannot be read, the caller refuses rather than assume no revocation.
        const r = await fetch(`${WALLET_PROXY}/v1/accTransactions/${account}?limit=1000&order=ascending${from !== undefined ? `&from=${from}` : ''}`);
        if (!r.ok) throw Object.assign(new Error(`could not read ${account}'s transactions to check for a revoked mandate (HTTP ${r.status})`), { code: 'MANDATE_CHECK_UNAVAILABLE' });
        const page: any = await r.json();
        const txs: any[] = page.transactions ?? [];
        for (const t of txs) {
            if (t.details?.type !== 'registerData' || t.details?.outcome !== 'success' || t.origin?.type !== 'self') continue;
            try {
                const d = JSON.parse(Buffer.from(String(t.details.registeredData), 'hex').toString('utf8'));
                if (d?.fairseat === 'revoke/v1' && typeof d.mandate === 'string') revoked.add(d.mandate);
            } catch {
                // not a Fairseat record
            }
        }
        if (txs.length < 1000) break;
        from = txs[txs.length - 1].id;
    }
    cache.set(account, { at: Date.now(), revoked });
    return revoked.has(mandateHash);
}
