// One command that checks Fairseat's claims against testnet and runs every test suite. Needs no keys: it reads only public
// chain data, the hosted registry service and the tracked files, so it runs on a fresh clone (with Node, pnpm, Rust and
// cargo-concordium installed).
// Usage: pnpm verify            (or: npx tsx scripts/verify.ts [--skip-tests] [--skip-drops])
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountAddress, ContractAddress, ModuleReference } from '@concordium/web-sdk';
import { agentOf, badgeValid } from '@fairseat/core/agentauth';
import { grpc, REPO_ROOT } from '@fairseat/core/chain';
import { ContractClient, ContractRejected } from '@fairseat/core/contract';
import { DropsClient } from '@fairseat/core/drops';
import { deployments } from '@fairseat/core/web3id';

const args = new Set(process.argv.slice(2));
const dep = deployments();
const results: { group: string; check: string; ok: boolean; detail: string }[] = [];
const check = async (group: string, name: string, fn: () => Promise<string> | string) => {
    try {
        const detail = await fn();
        results.push({ group, check: name, ok: true, detail });
        console.log(`PASS [${group}] ${name}${detail ? `: ${detail}` : ''}`);
    } catch (e: any) {
        const detail = String(e?.stdout ?? '').trim().split('\n').slice(-3).join(' | ') || String(e?.message ?? e).split('\n')[0];
        results.push({ group, check: name, ok: false, detail });
        console.log(`FAIL [${group}] ${name}: ${detail.slice(0, 300)}`);
    }
};
/** Runs a command and returns stdout and stderr together (cargo-concordium prints its verdicts on stderr); throws on failure. */
const run = (cmd: string, argv: string[], cwd = REPO_ROOT) => {
    const r = spawnSync(cmd, argv, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    if (r.status !== 0) throw Object.assign(new Error(`${cmd} ${argv.join(' ')} exited ${r.status}`), { stdout: out });
    return out;
};

// 1. Test suites.
if (!args.has('--skip-tests')) {
    await check('tests', 'TypeScript type check', () => (run('npx', ['tsc', '-p', '.']), 'no errors'));
    await check('tests', 'TypeScript unit tests', () => {
        const out = run('pnpm', ['test']);
        const pass = out.match(/# pass (\d+)/)?.[1];
        if (!pass || /# fail [1-9]/.test(out)) throw new Error(out.slice(-600));
        return `${pass} passed`;
    });
    await check('tests', 'web app type check and build', () => (run('pnpm', ['--filter', '@fairseat/web', 'build']), 'built'));
    await check('tests', 'drops contract tests', () => {
        const out = run('cargo', ['concordium', 'test'], path.join(REPO_ROOT, 'contracts', 'drops'));
        const m = out.match(/test result: ok\. (\d+) passed; 0 failed/);
        if (!m) throw new Error('no passing test summary');
        const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
        const claimed = readme.match(/one Rust contract with (\d+) tests/)?.[1];
        if (claimed && claimed !== m[1]) throw new Error(`README claims ${claimed} tests, ${m[1]} ran`);
        return `${m[1]} passed`;
    });
    await check('tests', 'credential registry tests (Concordium example)', () => {
        const out = run('cargo', ['concordium', 'test'], path.join(REPO_ROOT, 'contracts', 'credential-registry'));
        return out.match(/test result: ok\. (\d+) passed/)?.[1] + ' passed';
    });
    await check('tests', 'Web3 ID issuer CLI tests', () => {
        const out = run('cargo', ['test', '--release', '--quiet'], path.join(REPO_ROOT, 'tools', 'web3id-issuer'));
        if (!/test result: ok/.test(out)) throw new Error('issuer tests failed');
        return 'passed';
    });
}

// 2. The deployed drops contract is the published source.
await check('contract', `drops contract <${dep.drops.index},0> runs module ${dep.drops.moduleRef.slice(0, 12)}...`, async () => {
    const info = await grpc().getInstanceInfo(ContractAddress.create(BigInt(dep.drops.index), 0n));
    if (info.sourceModule.moduleRef !== dep.drops.moduleRef) throw new Error(`instance runs ${info.sourceModule.moduleRef}`);
    return 'module matches deployments/testnet.json';
});
await check('contract', 'deployed module was built from contracts/drops/verifiable source archive', async () => {
    const src: any = await grpc().getModuleSource(ModuleReference.fromHexString(dep.drops.moduleRef));
    const body = Buffer.from(src.source);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(Number(src.version === 'v1' || src.version === 1 ? 1 : src.version), 0);
    header.writeUInt32BE(body.length, 4);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fairseat-verify-')), 'module.wasm.v1');
    fs.writeFileSync(file, Buffer.concat([header, body]));
    const archive = path.join(REPO_ROOT, 'contracts', 'drops', 'verifiable', path.basename(new URL(dep.drops.sourceLink).pathname));
    const out = run('cargo', ['concordium', 'verify-build', '--module', file, '--source', archive]);
    if (!/Source and module match/.test(out)) throw new Error(out.slice(-200));
    const info = run('cargo', ['concordium', 'print-build-info', '--module', file]);
    if (!info.includes(dep.drops.sourceLink)) throw new Error('embedded source link differs from deployments/testnet.json');
    return 'verify-build: source and module match; source link embedded';
});
await check('contract', `Fan Pass registry <${dep.fanPassRegistry.index},0> issues FairseatFanPass`, async () => {
    const m: any = await new ContractClient('credential_registry', BigInt(dep.fanPassRegistry.index)).view('registryMetadata');
    if (m.credential_type?.credential_type !== 'FairseatFanPass') throw new Error(JSON.stringify(m.credential_type));
    return 'credential type FairseatFanPass';
});

// 3. Agents: registered, active, each with its own wallet, every badge check true, bounded balances (fan agents a small
// float; the sellers' operator wallets hold about a month of contract fees, topped up by the organiser).
const floats: Record<string, number> = { boxOffice: 12000, lastCall: 6000, freja: 50, frejaSecond: 50, mads: 50 };
for (const [name, a] of Object.entries<any>(dep.agents)) {
    await check('agents', `${name} (agent ${a.token})`, async () => {
        const rec = await agentOf(a.token);
        if (rec.status !== 'Active') throw new Error(`status ${rec.status}`);
        if (rec.badge !== a.badge) throw new Error(`badge ${rec.badge}, expected ${a.badge}`);
        if (rec.wallet === rec.owner) throw new Error('agent wallet is the owner account');
        const badge = await badgeValid(rec.badge);
        if (!badge.ok) throw new Error(`badge checks failed: ${badge.failed.join(', ')}`);
        const ccd = Number((await grpc().getAccountInfo(AccountAddress.fromBase58(rec.wallet))).accountAmount.microCcdAmount) / 1e6;
        if (floats[name] !== undefined && ccd > floats[name]) throw new Error(`agent wallet holds ${ccd} CCD, above its ${floats[name]} CCD float`);
        if ((name === 'boxOffice' || name === 'lastCall') && ccd < 200) throw new Error(`seller wallet holds only ${ccd} CCD; top it up (scripts/organiser.ts top-up)`);
        return `active, own wallet ${rec.wallet.slice(0, 8)}... (${ccd.toFixed(2)} CCD), all badge checks true`;
    });
}

// 4. Every drop: the draw recomputes from chain data, and one reconcile pass checks every ticket against its payment.
if (!args.has('--skip-drops')) {
    const drops = new DropsClient();
    let count = 0;
    for (let id = 0; ; id++) {
        let d: any;
        try {
            d = await drops.drop(id);
        } catch (e) {
            if (e instanceof ContractRejected && e.code === -30) break; // DropNotFound: past the last drop
            await check('drops', `read drop ${id}`, () => Promise.reject(e));
            break;
        }
        count++;
        // Recompute every drop whose ranking is complete (Drawn, or cancelled after it was drawn).
        if (d.draw?.Some?.length > 0 && Number(d.ranked ?? d.entry_count) === Number(d.entry_count)) {
            await check('drops', `drop ${id} draw recomputes`, () => run('npx', ['tsx', 'scripts/recompute-draw.ts', String(id)]).trim().split('\n').filter((l) => l.startsWith('PASS')).at(-1) ?? '');
            await new Promise((r) => setTimeout(r, 1000)); // stay under the public node's rate limit
        }
    }
    await check('drops', `all ${count} drops reconcile`, () => run('npx', ['tsx', 'scripts/reconcile.ts']).trim().split('\n').filter((l) => /^(drop|reconciled)/.test(l)).join(' | '));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; failed: ${failed.map((f) => f.check).join('; ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
