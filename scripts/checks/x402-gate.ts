// End-to-end check of the core x402 pieces: our facilitator, the box office's payment gate, the node read-back,
// and the fan agent's paying fetch. Pays 0.1 of the payment token from fan_a_agent to the organiser.
// Usage: tsx scripts/checks/x402-gate.ts
import type { AddressInfo } from 'node:net';
import express from 'express';
import { explorer } from '@fairseat/core/chain';
import { signerFor } from '@fairseat/core/tx';
import { facilitatorApp, PaymentGate, payingFetch, paymentMatches, readPayment } from '@fairseat/core/x402';

const listen = (app: express.Express) =>
    new Promise<string>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
    });

const amount = 100_000n;
const payTo = signerFor('organiser').address.address;
const payer = signerFor('fan_a_agent').address.address;
const facUrl = await listen(facilitatorApp('sponsor'));
const gate = new PaymentGate(facUrl);
const seller = express();
let check: any;
seller.post('/pay', async (req, res) => {
    const g = await gate.handle(req, res, { payTo, amount, description: 'Fairseat x402 gate check', resource: 'http://127.0.0.1/pay' });
    if (!g.paid) return;
    const hash = g.txHash ?? (await (await fetch(`${facUrl}/submitted?payer=${g.payer}`)).json()).at(-1)?.txHash;
    const p = await readPayment(hash);
    check = { settleSuccess: g.settle?.success, hash, matches: paymentMatches(p, { payer, payTo, amount }), sponsor: p.sponsor };
    res.setHeader('PAYMENT-RESPONSE', PaymentGate.responseHeader(g.settle)).json({ ok: true, ...check });
});
const sellerUrl = await listen(seller);
const t0 = Date.now();
const r = await payingFetch('fan_a_agent', 1_000_000n)(`${sellerUrl}/pay`, { method: 'POST' });
console.log(`HTTP ${r.status} in ${Date.now() - t0} ms: ${await r.text()}`);
if (check) console.log(`payment ${explorer.tx(check.hash)} matches=${check.matches}`);

// Recipient allowlist: a seller asking to be paid to an account the agent does not allow gets no payment at all.
check = undefined;
let refused = false;
try {
    const other = signerFor('fan_b').address.address;
    const r2 = await payingFetch('fan_a_agent', 1_000_000n, { allowedPayTo: [other] })(`${sellerUrl}/pay`, { method: 'POST' });
    refused = r2.status === 402 && !check;
    console.log(`not-allowed recipient: HTTP ${r2.status}, payment made: ${!!check}`);
} catch (e: any) {
    refused = !check;
    console.log(`not-allowed recipient refused before signing: ${String(e?.message ?? e).slice(0, 120)}`);
}
process.exit(refused ? 0 : 1);
