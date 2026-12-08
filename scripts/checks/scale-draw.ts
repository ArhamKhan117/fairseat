// Scale test of the paged draw on testnet: one drop with N synthetic entries (random drop keys, not real fans), so the
// ranking needs several drawPage transactions. The draw service reveals and ranks it; the script then recomputes the draw
// from chain data. Entries are submitted back to back with consecutive nonces and awaited at the end.
// Needs the box office, the draw service and the organiser key (run with the local services, not while e2e flows run).
// Usage: tsx scripts/checks/scale-draw.ts [entries=450] [entryMinutes=12]
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { CcdAmount, Energy, ReceiveName, SequenceNumber, Transaction, TransactionExpiry } from '@concordium/web-sdk';
import { grpc, sleep, withNodeRetry } from '@fairseat/core/chain';
import { DropsClient } from '@fairseat/core/drops';
import { signerFor } from '@fairseat/core/tx';

const N = Number(process.argv[2] ?? 450);
const ENTRY_MIN = Number(process.argv[3] ?? 12);
const drops = new DropsClient();
const tsx = (...a: string[]) => execFileSync('npx', ['tsx', ...a], { env: { ...process.env, FAIRSEAT_EVENT_ID: 'SCALE-TEST', FAIRSEAT_EVENT_NAME: 'Scale test: synthetic entries, paged draw' } }).toString().trim();

// 1. A drop with room for the entries: 50 seats, up to 2 per entry; terms name it a scale test.
const out = tsx('scripts/organiser.ts', 'create-drop', '1', String(ENTRY_MIN), '50', '2', '1', '10', '60');
const dropId = out.match(/drop (\d+) created/)![1];
console.log(out.split('\n')[0]);
const d0: any = await drops.drop(dropId);
while (Date.now() < Date.parse(d0.entry_opens) + 2_000) await sleep(2_000);

// 2. N entries from the operator, submitted with consecutive nonces, then awaited.
const op = signerFor('box_office');
let next = (await withNodeRetry(() => grpc().getNextAccountNonce(op.address))).nonce.value;
const receive = ReceiveName.fromString('fairseat_drops.enter');
const hashes = [];
const started = Date.now();
for (let i = 0; i < N; i++) {
    const params = { drop_id: Number(dropId), drop_key: crypto.randomBytes(32).toString('hex'), quantity: 1 + (i % 2), proof_hash: crypto.randomBytes(32).toString('hex') };
    const message = await (drops as any).parameter('enter', params);
    const tx = Transaction.updateContract({ amount: CcdAmount.zero(), address: drops.address, receiveName: receive, message } as any, Energy.create(5_000n))
        .addMetadata({ sender: op.address, nonce: SequenceNumber.create(next), expiry: TransactionExpiry.futureMinutes(30) })
        .build();
    const signed = await Transaction.signAndFinalize(tx, op.signer);
    hashes.push(await withNodeRetry(() => grpc().sendTransaction(signed)));
    next += 1n;
    if ((i + 1) % 50 === 0) console.log(`submitted ${i + 1}/${N} entries in ${Math.round((Date.now() - started) / 1000)} s`);
}
let failed = 0;
for (const h of hashes) {
    const o: any = await withNodeRetry(() => grpc().waitForTransactionFinalization(h), 10);
    if (o.summary?.rejectReason || o.summary?.transactionType === 'failed') failed++;
}
const d1: any = await drops.drop(dropId);
console.log(`entries on chain: ${d1.entry_count} (${failed} rejected) in ${Math.round((Date.now() - started) / 1000)} s`);

// 3. The draw service reveals after the close and ranks in pages; wait until Drawn.
for (;;) {
    const d: any = await drops.drop(dropId).catch(() => undefined);
    const st = d && Object.keys(d.status)[0];
    if (st === 'Drawn') break;
    if (d && st === 'Drawing') console.log(`ranking: ${d.ranked}/${d.entry_count}`);
    await sleep(15_000);
}
console.log(tsx('scripts/recompute-draw.ts', dropId));
process.exit(0);
