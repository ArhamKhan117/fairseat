// Unit tests for the security-relevant pure logic in @fairseat/core. No keys and no network.
// Run: pnpm test (node's built-in test runner through tsx).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AccountAddress } from '@concordium/web-sdk';

process.env.FAIRSEAT_ORGANISER_SECRET ??= '11'.repeat(32);

const { isAlias } = await import('../src/chain.js');
const { paymentMatches, PAYMENT_TOKEN } = await import('../src/x402.js');
const { authMessage } = await import('../src/agentauth.js');
const { entriesHash, seedOf, rankAndAllocate } = await import('../src/draw.js');
const { dropKey } = await import('../src/drops.js');
const { rateLimit } = await import('../src/service.js');

// Two real testnet accounts from deployments/testnet.json (organiser and the box office wallet).
const ORGANISER = '3sFiUMxKZR9b3LugDR6K6Nt75jvYodURMkXaFvzja6barHcCJ1';
const AGENT = '4DdxPdfVqntAg344z7QbJqyAZByQZYiRawKWQcQHZ8y6HSBekA';
/** An alias of `a`: same first 29 bytes, different last 3. */
const aliasOf = (a: string, n: number) => {
    const bytes = Buffer.from(AccountAddress.fromBase58(a).decodedAddress);
    bytes.writeUIntBE(n, 29, 3);
    return AccountAddress.fromBuffer(Uint8Array.from(bytes).buffer).address;
};

describe('isAlias', () => {
    it('matches an account with its own aliases', () => assert.equal(isAlias(ORGANISER, aliasOf(ORGANISER, 7)), true));
    it('does not match two different accounts', () => assert.equal(isAlias(ORGANISER, AGENT), false));
});

describe('paymentMatches (a payment read from the node must be exactly the reserved transfer)', () => {
    const base = { txHash: 'aa'.repeat(32), finalized: true, rejected: false, transfers: [{ tokenId: PAYMENT_TOKEN, from: AGENT, to: ORGANISER, amount: 2_000_000n }] };
    const want = { payer: AGENT, payTo: ORGANISER, amount: 2_000_000n };
    it('accepts the exact transfer', () => assert.equal(paymentMatches(base, want), true));
    it('accepts aliases of payer and payee', () => assert.equal(paymentMatches(base, { ...want, payer: aliasOf(AGENT, 1), payTo: aliasOf(ORGANISER, 2) }), true));
    it('refuses a payment that is not finalized', () => assert.equal(paymentMatches({ ...base, finalized: false }, want), false));
    it('refuses a rejected transaction', () => assert.equal(paymentMatches({ ...base, rejected: true }, want), false));
    it('refuses another token', () => assert.equal(paymentMatches({ ...base, transfers: [{ ...base.transfers[0], tokenId: 'OTHER' }] }, want), false));
    it('refuses another payee', () => assert.equal(paymentMatches({ ...base, transfers: [{ ...base.transfers[0], to: AGENT }] }, want), false));
    it('refuses another payer', () => assert.equal(paymentMatches(base, { ...want, payer: ORGANISER }), false));
    it('refuses a smaller or larger amount', () => {
        assert.equal(paymentMatches({ ...base, transfers: [{ ...base.transfers[0], amount: 1_999_999n }] }, want), false);
        assert.equal(paymentMatches({ ...base, transfers: [{ ...base.transfers[0], amount: 2_000_001n }] }, want), false);
    });
    it('refuses a transaction with two transfers', () => assert.equal(paymentMatches({ ...base, transfers: [...base.transfers, ...base.transfers] }, want), false));
});

describe('agent request signatures bind every part of the request', () => {
    const m = (over: Partial<{ host: string; path: string; body: string; method: string }> = {}) =>
        authMessage(1660, 1_700_000_000_000, 'n0', over.method ?? 'post', over.host ?? 'box.example.test', over.path ?? '/drops/1/entries', over.body ?? '{}');
    it('differs per host, so a request signed for one seller is refused by another', () => assert.notEqual(m(), m({ host: 'lastcall.example.test' })));
    it('ignores host letter case', () => assert.equal(m(), m({ host: 'BOX.example.test' })));
    it('differs per path, body and method', () => {
        assert.notEqual(m(), m({ path: '/drops/2/entries' }));
        assert.notEqual(m(), m({ body: '{"quantity":2}' }));
        assert.notEqual(m(), m({ method: 'GET' }));
    });
});

describe('draw (the same arithmetic the contract and the public recompute page run)', () => {
    const entries = Array.from({ length: 12 }, (_, i) => ({ dropKey: (i + 1).toString(16).padStart(64, '0'), quantity: (i % 3) + 1 }));
    const secret = 'ab'.repeat(32);
    const block = 'cd'.repeat(32);
    it('starts the entries hash from 32 zero bytes', () => assert.equal(entriesHash([]), '00'.repeat(32)));
    it('changes the entries hash when an entry or its order changes', () => {
        const h = entriesHash(entries);
        assert.notEqual(h, entriesHash([...entries].reverse()));
        assert.notEqual(h, entriesHash(entries.map((e, i) => (i === 3 ? { ...e, quantity: e.quantity + 1 } : e))));
    });
    it('is deterministic and never allocates more than supply or than an entry asked for', () => {
        const seed = seedOf(secret, block, entriesHash(entries));
        const a = rankAndAllocate(seed, entries, 10);
        assert.deepEqual(a, rankAndAllocate(seed, entries, 10));
        assert.equal(a.reduce((s, e) => s + e.allocated, 0), 10);
        for (const e of a) assert.ok(e.allocated <= e.quantity);
        // Allocation goes strictly in rank order: once an entry gets less than it asked for, every later entry gets nothing.
        const short = a.findIndex((e) => e.allocated < e.quantity);
        assert.ok(short >= 0 && a.slice(short + 1).every((e) => e.allocated === 0));
    });
    it('gives a different order for a different block hash', () => {
        const h = entriesHash(entries);
        const keys = (b: string) => rankAndAllocate(seedOf(secret, b, h), entries, 10).map((e) => e.dropKey).join();
        assert.notEqual(keys(block), keys('ce'.repeat(32)));
    });
});

describe('drop keys (one allowance per identity document per organiser, unlinkable across drops)', () => {
    it('is stable for the same drop and fan id', () => assert.equal(dropKey(4, 'f'.repeat(30)), dropKey('4', 'f'.repeat(30))));
    it('differs across drops for the same fan id', () => assert.notEqual(dropKey(4, 'f'.repeat(30)), dropKey(5, 'f'.repeat(30))));
    it('differs across fan ids in the same drop', () => assert.notEqual(dropKey(4, 'f'.repeat(30)), dropKey(4, 'e'.repeat(30))));
});

describe('rateLimit', () => {
    const call = (mw: ReturnType<typeof rateLimit>, method = 'GET', ip = '10.0.0.1') => {
        let status = 200;
        let passed = false;
        const res: any = { setHeader: () => undefined, status: (s: number) => ((status = s), res), json: () => res };
        mw({ method, ip } as any, res, () => (passed = true));
        return passed ? 200 : status;
    };
    it('lets a client through up to its budget, then answers 429', () => {
        const mw = rateLimit(3, 3);
        assert.deepEqual([call(mw), call(mw), call(mw), call(mw)], [200, 200, 200, 429]);
    });
    it('counts writes separately', () => {
        const mw = rateLimit(10, 1);
        assert.deepEqual([call(mw, 'POST'), call(mw, 'POST'), call(mw, 'GET')], [200, 429, 200]);
    });
    it('keeps clients apart', () => {
        const mw = rateLimit(1, 1);
        assert.deepEqual([call(mw, 'GET', 'a'), call(mw, 'GET', 'b'), call(mw, 'GET', 'a')], [200, 200, 429]);
    });
});

describe('withNodeRetry (the public node answers 502 now and then)', async () => {
    const { withNodeRetry, isTransient } = await import('../src/chain.js');
    it('recognises transient node failures', () => {
        assert.equal(isTransient({ code: 'UNAVAILABLE' }), true);
        assert.equal(isTransient(new Error('Received HTTP status code 502')), true);
        assert.equal(isTransient(new Error('contract rejected')), false);
    });
    it('retries a transient failure, then succeeds', async () => {
        let calls = 0;
        const v = await withNodeRetry(async () => {
            calls += 1;
            if (calls === 1) throw Object.assign(new Error('Received HTTP status code 502'), { code: 'UNAVAILABLE' });
            return 'ok';
        }, 2);
        assert.deepEqual([v, calls], ['ok', 2]);
    });
    it('does not retry a real error', async () => {
        let calls = 0;
        await assert.rejects(
            withNodeRetry(async () => {
                calls += 1;
                throw new Error('rejected');
            }),
        );
        assert.equal(calls, 1);
    });
});

describe('returnMessage (the bytes a holder signs to return a ticket, contract version 3)', () => {
    it('matches the contract test vector byte for byte', async () => {
        const { returnMessage } = await import('../src/drops.js');
        const m = returnMessage(13300n, 'fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7', 0n, 1800532800000n);
        assert.equal(
            m.toString('hex'),
            '46414952534541543a52455455524ef4330000000000000000000000000000fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7000000000000000000321e38a3010000',
        );
        assert.equal(m.length, 79);
    });
});
