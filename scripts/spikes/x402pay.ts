// Spike 5: x402 payment in EUDemo from the fan agent's own account to the organiser, fee sponsored by our facilitator.
// Then check finality and the transfer details on the node ourselves, whatever settle reported.
// Usage: tsx scripts/spikes/x402pay.ts [payerRole=fan_a_agent] [payeeRole=organiser] [amountAtomic=1000000]
import express from 'express';
import type { AddressInfo } from 'node:net';
import { AccountAddress, buildBasicAccountSigner, TransactionHash } from '@concordium/web-sdk';
import { x402Facilitator } from '@x402/core/facilitator';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { CONCORDIUM_TESTNET_CAIP2, getConcordiumGrpcUrl, parseGrpcUrl, toConcordiumFacilitatorSigner } from '@x402/concordium';
import { ExactConcordiumScheme as FacilitatorScheme } from '@x402/concordium/exact/facilitator';
import { ExactConcordiumScheme as ServerScheme } from '@x402/concordium/exact/server';
import { ExactConcordiumScheme as ClientScheme } from '@x402/concordium/exact/client';
import { paymentMiddleware } from '@x402/express';
import { wrapFetchWithPayment } from '@x402/fetch';
import { x402Client } from '@x402/core/client';
import { CAIP2, explorer, grpc, jsonReplacer } from '@fairseat/core/chain';
import { accountSigningKeyHex, findAccount } from '@fairseat/core/keystore';
import { tokenBalance } from '@fairseat/core/tokens';

const TOKEN = 'EUDemo';

async function listen(app: express.Express) {
    return new Promise<string>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
    });
}

async function main() {
    const [payerRole = 'fan_a_agent', payeeRole = 'organiser', amount = '1000000'] = process.argv.slice(2);
    if (CONCORDIUM_TESTNET_CAIP2 !== CAIP2) throw new Error(`CAIP2 mismatch ${CONCORDIUM_TESTNET_CAIP2}`);
    const sponsor = findAccount('sponsor');
    const payer = findAccount(payerRole);
    const payee = findAccount(payeeRole);

    // Facilitator (Fairseat's own, sponsor pays CCD fees).
    const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(CAIP2));
    const facilitator = new x402Facilitator().register(
        CAIP2,
        new FacilitatorScheme({
            signer: toConcordiumFacilitatorSigner(sponsor.account.address, accountSigningKeyHex(sponsor.wallet, sponsor.account), { host, port, useTls: true }),
        }),
    );
    let settleReport: any;
    const fapp = express().use(express.json());
    fapp.get('/supported', (_q, r) => r.json(facilitator.getSupported()));
    fapp.post('/verify', async (q, r) => r.json(await facilitator.verify(q.body.paymentPayload, q.body.paymentRequirements)));
    fapp.post('/settle', async (q, r) => {
        settleReport = await facilitator.settle(q.body.paymentPayload, q.body.paymentRequirements);
        r.json(settleReport);
    });
    const facUrl = await listen(fapp);

    // Seller endpoint (stand-in for the box office): payTo is the organiser's own account.
    const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: facUrl })).register(CAIP2, new ServerScheme());
    const sapp = express();
    sapp.use(
        paymentMiddleware(
            {
                'POST /reserve-payment': {
                    accepts: [{ scheme: 'exact', network: CAIP2, payTo: payee.account.address, price: { amount, asset: TOKEN } }],
                    description: 'Fairseat spike: ticket payment',
                    mimeType: 'application/json',
                },
            },
            server,
        ),
    );
    sapp.post('/reserve-payment', (_q, r) => r.json({ ok: true }));
    const sellerUrl = await listen(sapp);

    // Fan agent client: own account, EUDemo explicitly allowed with a per-payment cap.
    const client = new x402Client()
        .setSpendControls({ allowedAssets: [{ network: CAIP2, asset: TOKEN, maxAmountPerPayment: '30000000' }] })
        .register(
            CAIP2,
            new ClientScheme({
                accountAddress: AccountAddress.fromBase58(payer.account.address),
                signer: buildBasicAccountSigner(accountSigningKeyHex(payer.wallet, payer.account)),
            } as any),
        );
    const before = { payer: await tokenBalance(payer.account.address), payee: await tokenBalance(payee.account.address) };
    const t0 = Date.now();
    const res = await wrapFetchWithPayment(fetch, client)(`${sellerUrl}/reserve-payment`, { method: 'POST' });
    console.log(`seller responded HTTP ${res.status} after ${Date.now() - t0} ms; body ${await res.text()}`);
    console.log(`settle report: success=${settleReport?.success} tx=${settleReport?.transaction} ${settleReport?.errorReason ?? ''}`);

    // Independent check on the node.
    const tx = settleReport?.transaction;
    if (!tx) throw new Error('no transaction hash from settle');
    const out: any = await grpc().waitForTransactionFinalization(TransactionHash.fromHexString(tx));
    const s = out.summary;
    const ev = s.tokenUpdate?.events ?? s.events ?? [];
    console.log(`node: finalized in block ${out.blockHash}; type=${s.type}/${s.transactionType}; sender=${s.sender?.address ?? s.sender}; cost=${s.cost}`);
    console.log(`node: sponsor=${JSON.stringify(s.sponsorDetails ?? s.sponsor ?? null, jsonReplacer)}`);
    console.log(`node: events=${JSON.stringify(ev, jsonReplacer).slice(0, 600)}`);
    const after = { payer: await tokenBalance(payer.account.address), payee: await tokenBalance(payee.account.address) };
    console.log(`EUDemo payer ${before.payer.balance} -> ${after.payer.balance}; payee ${before.payee.balance} -> ${after.payee.balance}`);
    console.log(`explorer: ${explorer.tx(tx)}`);
}

main().then(
    () => process.exit(0),
    (e) => {
        console.error('ERROR:', e?.stack ?? e);
        process.exit(1);
    },
);
