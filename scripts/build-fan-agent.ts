// Builds the installable fan agent: one npm package, so a fan can run it without cloning this repository.
// Fairseat's own code is bundled; the published libraries it uses stay ordinary dependencies, pinned to the same versions.
// Usage: tsx scripts/build-fan-agent.ts   writes dist/fairseat-fan-<version>.tgz and prints its sha256
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { REPO_ROOT } from '@fairseat/core/chain';
import { deployments } from '@fairseat/core/web3id';

const read = (p: string) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, p), 'utf8'));
const agent = read('agents/fan-agent/package.json');
const version: string = agent.version;
if (deployments().fanAgent.version !== version) throw new Error('deployments/testnet.json and agents/fan-agent/package.json name different versions');
// Fans install from a short address on the web app, which redirects to the release asset. The address carries the version,
// because npx keeps using the first download of an address: a new version needs a new one.
const { redirects } = read('apps/web/vercel.json') as { redirects: { source: string; destination: string }[] };
if (!deployments().fanAgent.package.endsWith(`/fan-${version}.tgz`) || !redirects.some((r) => r.source === `/fan-${version}.tgz` && r.destination.endsWith(`/v${version}/fairseat-fan-${version}.tgz`))) {
    throw new Error(`deployments/testnet.json and apps/web/vercel.json must both serve version ${version}`);
}
const known: Record<string, string> = { ...read('packages/core/package.json').dependencies, ...agent.dependencies };

const out = path.join(REPO_ROOT, 'dist', 'fairseat-fan');
fs.rmSync(out, { recursive: true, force: true });
const result = await esbuild.build({
    entryPoints: { cli: path.join(REPO_ROOT, 'agents/fan-agent/src/cli.ts') },
    outdir: path.join(out, 'bin'),
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    metafile: true,
    legalComments: 'none',
    plugins: [
        {
            // Bundle only @fairseat/*; every other package is installed by npm.
            name: 'external-packages',
            setup(b) {
                b.onResolve({ filter: /^[^./]/ }, (a) => (a.kind === 'entry-point' || a.path.startsWith('@fairseat/') || path.isAbsolute(a.path) ? undefined : { path: a.path, external: true }));
            },
        },
    ],
});
const used = new Set<string>();
for (const o of Object.values(result.metafile.outputs)) for (const i of o.imports) if (i.external && !i.path.startsWith('node:')) used.add(i.path.split('/').slice(0, i.path.startsWith('@') ? 2 : 1).join('/'));
const dependencies = Object.fromEntries([...used].sort().map((d) => {
    if (!known[d]) throw new Error(`${d} has no pinned version`);
    return [d, known[d]];
}));
fs.writeFileSync(
    path.join(out, 'package.json'),
    JSON.stringify(
        {
            name: 'fairseat-fan',
            version,
            description: agent.description,
            license: 'MIT',
            type: 'module',
            homepage: deployments().services.web,
            repository: { type: 'git', url: 'git+https://github.com/ArhamKhan117/fairseat.git', directory: 'agents/fan-agent' },
            bin: { 'fairseat-fan': 'bin/cli.js' },
            files: ['bin', 'SKILL.md', 'LICENSE'],
            engines: { node: '>=22' },
            dependencies,
        },
        null,
        2,
    ) + '\n',
);
fs.copyFileSync(path.join(REPO_ROOT, 'agents/fan-agent/SKILL.md'), path.join(out, 'SKILL.md'));
fs.copyFileSync(path.join(REPO_ROOT, 'LICENSE'), path.join(out, 'LICENSE'));
execFileSync('npm', ['pack', '--pack-destination', path.dirname(out), '--silent'], { cwd: out });
const tgz = path.join(path.dirname(out), `fairseat-fan-${version}.tgz`);
console.log(`${path.relative(REPO_ROOT, tgz)} (${Math.round(fs.statSync(tgz).size / 1024)} KB) sha256 ${crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex')}`);
console.log(`dependencies: ${Object.entries(dependencies).map(([k, v]) => `${k}@${v}`).join(', ')}`);
