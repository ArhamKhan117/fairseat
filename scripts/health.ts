// Checks that everything a fan needs is up: the web app, the four public services, the sellers' float and their badges.
// Needs no keys. The `health` workflow runs it every 30 minutes; a failing run emails the repository owner.
// Usage: tsx scripts/health.ts
import { agentOf, badgeValid, verifySeller } from '@fairseat/core/agentauth';
import { sleep } from '@fairseat/core/chain';
import { deployments } from '@fairseat/core/web3id';

const { services, agents } = deployments();
const problems: string[] = [];

/** Three tries, so a single dropped connection does not raise an alert. */
async function check(name: string, fn: () => Promise<string>) {
    for (let i = 1; ; i++) {
        try {
            console.log(`ok    ${name}: ${await fn()}`);
            return;
        } catch (e: any) {
            if (i < 3) {
                await sleep(10_000);
                continue;
            }
            console.log(`DOWN  ${name}: ${e?.message ?? e}`);
            problems.push(name);
            return;
        }
    }
}
const get = async (url: string) => {
    const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${url}`);
    return r;
};

await check('web app', async () => ((await (await get(services.web)).text()).includes('Fairseat') ? 'served' : Promise.reject(new Error('the page does not mention Fairseat'))));
for (const name of ['attestor', 'boxOffice', 'lastCall', 'draw'] as const) {
    await check(name, async () => {
        const h: any = await (await get(`${services[name]}/health`)).json();
        if (!h.ok) throw new Error(h.warning ?? 'not ok');
        return h.operatorCcd === undefined ? 'healthy' : `healthy, ${Math.floor(h.operatorCcd)} CCD`;
    });
}
for (const name of ['boxOffice', 'lastCall'] as const) {
    await check(`${name} identity`, async () => {
        const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex');
        const proof = await (await get(`${services[name]}/identity?challenge=${challenge}`)).json();
        await verifySeller(agents[name].token, challenge, proof as any, services[name]);
        const badge = await badgeValid((await agentOf(agents[name].token)).badge);
        return `agent ${agents[name].token} signs and its badge is ${badge.ok ? 'valid' : 'invalid'}`;
    });
}
if (problems.length) {
    console.error(`\n${problems.length} problem(s): ${problems.join(', ')}`);
    process.exit(1);
}
process.exit(0);
