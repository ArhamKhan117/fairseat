// x402 on Concordium for Fairseat: our facilitator (sponsor pays the CCD fee), a payment gate for the box office,
// a node-side reader that never trusts the settle response alone, and the fan agent's paying fetch.
import type { Request, Response } from 'express';
import express from 'express';
import { AccountAddress, buildBasicAccountSigner, TransactionHash } from '@concordium/web-sdk';
import { x402Client } from '@x402/core/client';
import { x402Facilitator } from '@x402/core/facilitator';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { getConcordiumGrpcUrl, parseGrpcUrl, toConcordiumFacilitatorSigner } from '@x402/concordium';
import { ExactConcordiumScheme as ClientScheme } from '@x402/concordium/exact/client';
import { ExactConcordiumScheme as FacilitatorScheme } from '@x402/concordium/exact/facilitator';
import { ExactConcordiumScheme as ServerScheme } from '@x402/concordium/exact/server';
import { wrapFetchWithPayment } from '@x402/fetch';
import { CAIP2, grpc, isAlias, jsonReplacer, withNodeRetry } from './chain.js';
import { openDb } from './service.js';
import { signerFor } from './tx.js';

export const PAYMENT_TOKEN = process.env.FAIRSEAT_TOKEN ?? 'EUDemo';

/** One submitted payment as the facilitator saw it, so a payment can be found even when settle reports failure. */
export type SubmittedPayment = { txHash: string; payer: string; nonce: string; at: string };

/** Repeats a read that the public node sometimes drops; reading twice changes nothing. */
async function again<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await read();
        } catch (e) {
            if (attempt === 5) throw e;
            await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
        }
    }
}

/** Our facilitator: verifies and settles exact-scheme payments; the sponsor account pays the CCD fee. */
export function facilitatorApp(sponsorRole = 'sponsor') {
    const sponsor = signerFor(sponsorRole);
    const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(CAIP2));
    const base = toConcordiumFacilitatorSigner(sponsor.address.address, sponsor.keyHex, { host, port, useTls: true });
    // The journal is on disk, so a payment submitted just before a restart can still be found by payer and nonce.
    const db = openDb('facilitator');
    db.exec('CREATE TABLE IF NOT EXISTS submitted (tx_hash TEXT PRIMARY KEY, payer TEXT NOT NULL, nonce TEXT NOT NULL, at TEXT NOT NULL)');
    // Wrap submit so every hash is journaled before the facilitator waits for finality.
    // A read that fails for a moment must not turn a good payment away.
    const decimals = new Map<string, number>(); // fixed when a token is created
    const signer = {
        ...base,
        getAccountInfo: (address: string) => again(() => base.getAccountInfo(address)),
        getTokenBalance: (address: string, tokenId: string) => again(() => base.getTokenBalance(address, tokenId)),
        getTokenDecimals: async (tokenId: string) => {
            if (!decimals.has(tokenId)) decimals.set(tokenId, await again(() => base.getTokenDecimals(tokenId)));
            return decimals.get(tokenId)!;
        },
        submitTransaction: async (tx: any) => {
            const hash = await base.submitTransaction(tx);
            const header = tx?.header ?? {};
            db.prepare('INSERT OR IGNORE INTO submitted (tx_hash, payer, nonce, at) VALUES (?, ?, ?, ?)').run(String(hash), String(header.sender ?? ''), String(header.nonce ?? ''), new Date().toISOString());
            return hash;
        },
    } as typeof base;
    const facilitator = new x402Facilitator().register(CAIP2, new FacilitatorScheme({ signer }));
    const app = express().use(express.json({ limit: '1mb' }));
    app.get('/supported', (_q, r) => r.json(facilitator.getSupported()));
    app.post('/verify', async (q, r) => r.json(await facilitator.verify(q.body.paymentPayload, q.body.paymentRequirements)));
    app.post('/settle', async (q, r) => r.json(await facilitator.settle(q.body.paymentPayload, q.body.paymentRequirements)));
    app.get('/submitted', (q, r) => {
        const payer = String(q.query.payer ?? '');
        const rows = db.prepare('SELECT tx_hash AS txHash, payer, nonce, at FROM submitted ORDER BY at DESC').all() as SubmittedPayment[];
        r.json(rows.filter((j) => !payer || (j.payer && isAlias(j.payer, payer))));
    });
    app.get('/health', (_q, r) => r.json({ ok: true, sponsor: sponsor.address.address, network: CAIP2 }));
    return app;
}

/** `expectPayer`: when set, a payment signed by any other account is refused before it is settled, so no money moves. */
/** `onVerified`: called with the payer and the payment's nonce after verification and before settling, so the caller can record the attempt first. */
export type PaymentTerms = { payTo: string; amount: bigint; description: string; resource: string; expectPayer?: string; onVerified?: (payer: string, nonce?: string) => void };
export type GateResult = { paid: false } | { paid: true; payer: string; nonce?: string; settle: any; txHash?: string; payload: any };

/** A manual x402 gate: 402 with requirements when unpaid; otherwise verify and settle, and hand the result to the caller. */
export class PaymentGate {
    private server: x402ResourceServer;
    private ready?: Promise<void>;

    constructor(private facilitatorUrl: string) {
        this.server = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitatorUrl })).register(CAIP2, new ServerScheme());
    }

    private init() {
        this.ready ??= this.server.initialize();
        return this.ready;
    }

    private async requirements(t: PaymentTerms) {
        return this.server.buildPaymentRequirements({
            scheme: 'exact',
            network: CAIP2,
            payTo: t.payTo,
            price: { amount: t.amount.toString(), asset: PAYMENT_TOKEN },
        } as any);
    }

    async handle(req: Request, res: Response, t: PaymentTerms): Promise<GateResult> {
        await this.init();
        const reqs = await this.requirements(t);
        const header = req.header('PAYMENT-SIGNATURE') ?? req.header('X-PAYMENT');
        const resourceInfo = { url: t.resource, description: t.description, mimeType: 'application/json' };
        if (!header) {
            const required = await this.server.createPaymentRequiredResponse(reqs, resourceInfo as any);
            res.status(402).setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader(required)).json(required);
            return { paid: false };
        }
        const payload = decodePaymentSignatureHeader(header);
        const match = this.server.findMatchingRequirements(reqs, payload);
        if (!match) {
            const required = await this.server.createPaymentRequiredResponse(reqs, resourceInfo as any, 'payment does not match the requirements');
            res.status(402).setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader(required)).json(required);
            return { paid: false };
        }
        const verified: any = await this.server.verifyPayment(payload, match);
        if (!verified?.isValid) {
            const required = await this.server.createPaymentRequiredResponse(reqs, resourceInfo as any, verified?.invalidReason ?? 'payment invalid');
            res.status(402).setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader(required)).json(required);
            return { paid: false };
        }
        // The exact scheme's payload is { signedTransaction: { header: { sender, nonce, ... } } } (sender-signed, sponsor slot empty).
        const txHeader = (payload as any)?.payload?.signedTransaction?.header ?? {};
        const payer = String(verified.payer ?? txHeader.sender ?? '');
        if (t.expectPayer && !isAlias(payer, t.expectPayer)) {
            const required = await this.server.createPaymentRequiredResponse(reqs, resourceInfo as any, `payment must come from ${t.expectPayer}`);
            res.status(402).setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader(required)).json(required);
            return { paid: false };
        }
        t.onVerified?.(payer, txHeader.nonce === undefined ? undefined : String(txHeader.nonce));
        const settle: any = await this.server.settlePayment(payload, match).catch((e: any) => ({ success: false, errorReason: String(e?.message ?? e) }));
        return { paid: true, payer, nonce: txHeader.nonce === undefined ? undefined : String(txHeader.nonce), settle, txHash: settle?.transaction || undefined, payload };
    }

    /** Header for the client once the resource is delivered. */
    static responseHeader(settle: any) {
        return encodePaymentResponseHeader(settle);
    }
}

export type NodePayment = {
    txHash: string;
    finalized: boolean;
    blockHash?: string;
    sender?: string;
    sponsor?: string;
    rejected: boolean;
    transfers: { tokenId: string; from: string; to: string; amount: bigint }[];
};

/** Reads a payment from the node. Never trust a settle response without this. */
export async function readPayment(txHash: string, waitMs = 60_000): Promise<NodePayment> {
    const hash = TransactionHash.fromHexString(txHash);
    const deadline = Date.now() + waitMs;
    let st: any = await withNodeRetry(() => grpc().getBlockItemStatus(hash));
    while (st.status !== 'finalized' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
        st = await withNodeRetry(() => grpc().getBlockItemStatus(hash));
    }
    if (st.status !== 'finalized') return { txHash, finalized: false, rejected: false, transfers: [] };
    const s: any = JSON.parse(JSON.stringify(st.outcome.summary, jsonReplacer));
    const transfers = (s.events ?? [])
        .filter((e: any) => e.tag === 'TokenTransfer')
        .map((e: any) => ({ tokenId: e.tokenId, from: e.from?.address, to: e.to?.address, amount: BigInt(e.amount?.value ?? 0) }));
    return {
        txHash,
        finalized: true,
        blockHash: String(st.outcome.blockHash),
        sender: s.sender,
        sponsor: s.sponsor?.sponsor,
        rejected: !!s.rejectReason || s.transactionType === 'failed',
        transfers,
    };
}

/** True when the payment moved exactly `amount` of the payment token from `payer` to `payTo`. */
export function paymentMatches(p: NodePayment, e: { payer: string; payTo: string; amount: bigint }) {
    return (
        p.finalized &&
        !p.rejected &&
        p.transfers.length === 1 &&
        p.transfers[0].tokenId === PAYMENT_TOKEN &&
        isAlias(p.transfers[0].from, e.payer) &&
        isAlias(p.transfers[0].to, e.payTo) &&
        p.transfers[0].amount === e.amount
    );
}

/**
 * The fan agent's fetch: pays from its own account, only in the payment token, at most `maxPerPayment` atomic units each.
 * `allowedPayTo` is a recipient allowlist and `exactAmount` pins the amount: payment options that do not match are dropped
 * before anything is signed, so a seller cannot redirect or inflate a payment. These are soft limits in code, written so a
 * Protocol-Level Lock could enforce the same recipient and amount on chain later.
 */
export function payingFetch(role: string, maxPerPayment: bigint, opts: { allowedPayTo?: string[]; exactAmount?: bigint } = {}) {
    const { address, keyHex } = signerFor(role);
    const client = new x402Client()
        .setSpendControls({ allowedAssets: [{ network: CAIP2, asset: PAYMENT_TOKEN, maxAmountPerPayment: maxPerPayment.toString() }] } as any)
        .registerPolicy((_v, reqs) =>
            reqs.filter(
                (r: any) =>
                    (!opts.allowedPayTo || opts.allowedPayTo.some((a) => isAlias(String(r.payTo), a))) &&
                    (opts.exactAmount === undefined || BigInt(r.amount ?? r.maxAmountRequired ?? -1) === opts.exactAmount),
            ),
        )
        .register(CAIP2, new ClientScheme({ accountAddress: AccountAddress.fromBase58(address.address), signer: buildBasicAccountSigner(keyHex) } as any));
    return wrapFetchWithPayment(fetch, client);
}
