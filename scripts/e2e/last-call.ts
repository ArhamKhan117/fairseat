// Leftover seats on testnet: a drop where only one fan enters leaves seats unsold; the organiser hands them to the separate
// last-call seller agent (its own registry agent and wallet) as a follow-on drop with a short entry window and draw, open only to
// Fan Pass holders; another fan's agent finds it, enters, wins and pays; both drops reconcile.
// Needs the box office (7102), the last-call seller (7104, FAIRSEAT_OPERATOR_ROLE=last_call), the draw service with both keys,
// the attestor and the facilitator running.
// Usage: tsx scripts/e2e/last-call.ts
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { sleep } from '@fairseat/core/chain';
import { DropsClient } from '@fairseat/core/drops';
import { deployments } from '@fairseat/core/web3id';

const dep = deployments().agents;
const results: { step: string; ok: boolean; detail: string }[] = [];
const record = (step: string, ok: boolean, detail: string) => {
    results.push({ step, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${step}: ${detail.split('\n')[0].slice(0, 240)}`);
};
const tsx = (...args: string[]) => execFileSync('npx', ['tsx', ...args]).toString().trim();
async function agent(role: string, token: number) {
    const client = new Client({ name: 'fairseat-last-call', version: '0.1.0' });
    await client.connect(
        new StdioClientTransport({
            command: 'npx',
            args: ['tsx', 'agents/fan-agent/src/server.ts'],
            env: { ...(process.env as Record<string, string>), FAIRSEAT_AGENT_ROLE: role, FAIRSEAT_AGENT_TOKEN: String(token) },
            stderr: 'ignore',
        }),
    );
    return async (name: string, args: Record<string, unknown> = {}) => {
        const r: any = await client.callTool({ name, arguments: args });
        return { text: String(r.content?.[0]?.text ?? ''), error: !!r.isError };
    };
}
const drops = new DropsClient();
const drawn = async (id: string) => {
    while (Object.keys((await drops.drop(id).catch(() => ({ status: { Waiting: [] } })) as any).status)[0] !== 'Drawn') await sleep(5000);
};
const opensAt = async (id: string) => Date.parse((await drops.drop(id)).entry_opens);

// 1. A drop with 3 seats where only Mads enters, for 1.
const out = tsx('scripts/organiser.ts', 'create-drop', '1', '2', '3', '2', '1', '10');
const parent = out.match(/drop (\d+) created/)![1];
record('organiser creates drop', true, out.split('\n')[0]);
const fanA = await agent('fan_a_agent', dep.freja.token);
const fanB = await agent('fan_b_agent', dep.mads.token);
const t1 = await opensAt(parent);
while (Date.now() < t1 + 2000) await sleep(2000);
record('Mads enters (1)', !(await fanB('enter_drop', { dropId: parent, quantity: 1 })).error, `drop ${parent}`);
await drawn(parent);
const b = await fanB('buy_tickets', { dropId: parent, quantity: 1 });
record('Mads buys 1', !b.error, b.text);
const st: any = await drops.stats(parent);
record('2 seats left unsold', Number(st.unsold) === 2, JSON.stringify(st));

// 2. The organiser hands the unsold seats to the last-call seller.
const lc = tsx('scripts/organiser.ts', 'create-last-call', parent, '1', '2');
const child = lc.match(/drop (\d+) created/)![1];
const operator = (await drops.drop(child)).operator;
record('last-call drop created for the 2 seats', /2 seats/.test(lc), `${lc.split('\n').join(' | ')}; operator ${operator.slice(0, 8)}...`);

// 3. Freja's agent finds it at the last-call seller (badge and signature checked), enters, wins and pays.
const f = await fanA('find_drops');
record('agent verifies the last-call seller and finds the drop', !f.error && f.text.includes(`last call verified (agent ${dep.lastCall.token}`) && f.text.includes(`Drop ${child}:`), f.text.split('\n').filter((l) => /last call|Drop/.test(l)).slice(0, 3).join(' | '));
const t2 = await opensAt(child);
while (Date.now() < t2 + 2000) await sleep(2000);
const e = await fanA('enter_drop', { dropId: child, quantity: 2 });
record('Freja enters the last call (2)', !e.error, e.text);
await drawn(child);
const p = await fanA('buy_tickets', { dropId: child, quantity: 2 });
record('Freja buys the 2 leftover seats', !p.error, p.text);

// 4. Both drops reconcile from chain data.
for (const id of [parent, child]) {
    try {
        record(`reconcile drop ${id}`, true, tsx('scripts/reconcile.ts', id).split('\n').at(-1) ?? '');
    } catch (err: any) {
        record(`reconcile drop ${id}`, false, String(err.stdout ?? err.message));
    }
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} steps passed (drops ${parent} and ${child})`);
process.exit(failed.length ? 1 : 0);
