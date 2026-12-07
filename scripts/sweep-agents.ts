// Keeps every agent wallet at a small float and returns the rest of its test CCD to the agent's owner account,
// so "each agent has its own low-balance wallet" is literally true. Testnet only.
// Usage: tsx scripts/sweep-agents.ts
import { AccountAddress, CcdAmount, Transaction, TransactionExpiry, TransactionHash } from '@concordium/web-sdk';
import { explorer, grpc } from '@fairseat/core/chain';
import { signerFor } from '@fairseat/core/tx';

// [agent wallet role, owner role, CCD to keep]
const PLAN: [string, string, number][] = [
    ['fan_a_agent', 'fan_a', 10],
    ['fan_a_agent2', 'fan_a', 10],
    ['fan_b_agent', 'fan_b', 10],
    ['box_office', 'organiser', 10000], // pays the drops contract calls: about a month of fees
    ['last_call', 'organiser', 4000],
];

for (const [role, ownerRole, keep] of PLAN) {
    const agent = signerFor(role);
    const owner = signerFor(ownerRole).address;
    const info = await grpc().getAccountInfo(agent.address);
    const balance = info.accountAmount.microCcdAmount;
    const fee = 5_000_000n; // generous upper bound for one transfer
    const send = balance - BigInt(keep) * 1_000_000n - fee;
    if (send <= 0n) {
        console.log(`${role}: ${Number(balance) / 1e6} CCD, already at or below its float`);
        continue;
    }
    const { nonce } = await grpc().getNextAccountNonce(agent.address);
    const tx = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(send), toAddress: AccountAddress.fromBase58(owner.address) } as any)
        .addMetadata({ sender: agent.address, nonce, expiry: TransactionExpiry.futureMinutes(10) })
        .build();
    const hash = await grpc().sendTransaction(await Transaction.signAndFinalize(tx, agent.signer));
    await grpc().waitForTransactionFinalization(hash);
    const after = (await grpc().getAccountInfo(agent.address)).accountAmount.microCcdAmount;
    console.log(`${role}: returned ${Number(send) / 1e6} CCD to ${ownerRole}, now ${Number(after) / 1e6} CCD ${explorer.tx(TransactionHash.toHexString(hash))}`);
}
