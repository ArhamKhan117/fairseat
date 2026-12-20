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

describe('agent setup', async () => {
    const { parseAccountExport, setAgentWalletBytes, signWalletBinding, validAgentName, walletBindingSigned } = await import('../src/setup.js');
    const { ed25519 } = await import('@noble/curves/ed25519');
    const keyHex = '07'.repeat(32);
    const publicKey = Buffer.from(ed25519.getPublicKey(Buffer.from(keyHex, 'hex'))).toString('hex');
    // Agent 1676 on testnet, with the canonical bytes Concordium's hosted Agent Registry service returns for it.
    const binding = { tokenId: 1676, owner: '4Qa8aArrUCazC4MgStzEVAdJWc6q4MBduR6D2RTY3grUXpuSxy', wallet: '4UaWjeXBgg31nkMyQxZER69RDM33nm5ksZrCX329FQLJz7kEfZ', nonce: 1, deadlineMs: 1893456000000 };
    const exported = (value: object, environment = 'testnet') => JSON.stringify({ type: 'concordium-browser-wallet-account', v: 0, environment, value });
    const keys = (signKey: string, verifyKey = publicKey) => ({ accountKeys: { threshold: 1, keys: { 0: { threshold: 1, keys: { 0: { signKey, verifyKey } } } } }, address: AGENT });

    it('builds the setAgentWallet message byte for byte as the registry service does', () =>
        assert.equal(
            setAgentWalletBytes(binding).toString('hex'),
            '4349532d383030342f76312f7365744167656e7457616c6c65748c06000000000000c09c0fcfe8a7773bcfc40d7c0dd67b63e485447faafdc3211b25c675952fe227c9b5023cb62773f8da4c8588e087f1fdb751593799caa7d8f5167143052d5f81010000000000000000b4c5dab8010000023200000000000000000000000000004221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
        ));
    it('accepts a signature only for the same agent, owner, nonce and deadline, by the same key', () => {
        const sig = signWalletBinding(binding, keyHex);
        assert.equal(walletBindingSigned(binding, sig, publicKey), true);
        assert.equal(walletBindingSigned({ ...binding, tokenId: 1677 }, sig, publicKey), false);
        assert.equal(walletBindingSigned({ ...binding, owner: ORGANISER }, sig, publicKey), false);
        assert.equal(walletBindingSigned({ ...binding, nonce: 2 }, sig, publicKey), false);
        assert.equal(walletBindingSigned({ ...binding, deadlineMs: binding.deadlineMs + 1 }, sig, publicKey), false);
        assert.equal(walletBindingSigned(binding, sig, 'ab'.repeat(32)), false);
        assert.equal(walletBindingSigned(binding, 'not hex', publicKey), false);
    });
    it('reads an exported testnet account', () => assert.deepEqual(parseAccountExport(exported(keys(keyHex))), { address: AGENT, keyHex }));
    it('refuses a mainnet account, a key that does not match, and files that are not accounts', () => {
        assert.throws(() => parseAccountExport(exported(keys(keyHex), 'mainnet')), /testnet only/);
        assert.throws(() => parseAccountExport(exported(keys('08'.repeat(32)))), /does not match/);
        assert.throws(() => parseAccountExport('hello'), /not JSON/);
        assert.throws(() => parseAccountExport('{}'), /single signing key/);
    });
    it('keeps markup and control characters out of public agent names', () => {
        for (const ok of ['My ticket agent', "Søren's agent", 'Agent 2']) assert.equal(validAgentName(ok), true, ok);
        for (const bad of ['', 'x', '<b>agent</b>', 'a\nb', ' padded', 'x'.repeat(41)]) assert.equal(validAgentName(bad), false, JSON.stringify(bad));
    });
});
