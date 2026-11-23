// PLT balance helpers (read straight from the node).
import { AccountAddress } from '@concordium/web-sdk';
import { grpc, jsonReplacer } from './chain.js';

export async function tokenBalance(address: string, tokenId = 'EUDemo') {
    const info = await grpc().getAccountInfo(AccountAddress.fromBase58(address));
    const t = (info as any).accountTokens?.find((x: any) => x.id.toString() === tokenId);
    if (!t) return { balance: '0', state: null as string | null };
    return { balance: t.state.balance.toString(), state: JSON.stringify(t.state, jsonReplacer) as string | null };
}
