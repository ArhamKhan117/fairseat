// Shared by the end-to-end scripts: runs the demo fans' agents as an assistant would, over MCP, and opens a staffed door.
// - default: the three agents run from this repo with the developer's own keys;
// - FAIRSEAT_E2E_HOMES (three agent folders, comma separated: Freja, Freja's second, Mads): they run as a fan runs them;
// - with FAIRSEAT_E2E_PACKAGE (the address of the installable package) also from that package instead of this repo.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseStaffLink, type StaffAccess } from '@fairseat/core/doorpass';
import jsQR from 'jsqr';
import { KEYS_DIR } from '@fairseat/core/chain';
import { deployments } from '@fairseat/core/web3id';

export const BOX = process.env.FAIRSEAT_BOX_OFFICE_URL ?? 'http://localhost:7102';
const PACKAGE = process.env.FAIRSEAT_E2E_PACKAGE;
const HOMES = (process.env.FAIRSEAT_E2E_HOMES ?? '').split(',').filter(Boolean);
const dep = deployments().agents;
export const [FREJA, FREJA2, MADS] = (process.env.FAIRSEAT_E2E_TOKENS?.split(',').map(Number) ?? [dep.freja.token, dep.frejaSecond.token, dep.mads.token]) as [number, number, number];
export const FANS = [
    { role: 'fan_a_agent', token: FREJA, home: HOMES[0] },
    { role: 'fan_a_agent2', token: FREJA2, home: HOMES[1] },
    { role: 'fan_b_agent', token: MADS, home: HOMES[2] },
];
export type Fan = (typeof FANS)[number];
/** Where the agent keeps its Fan Pass, tickets and rules. */
export const folderOf = (f: Fan) => f.home ?? path.join(KEYS_DIR, 'agents', f.role);

export async function agent(fan: Fan, env: Record<string, string> = {}) {
    const client = new Client({ name: 'fairseat-e2e', version: '0.1.0' });
    await client.connect(
        new StdioClientTransport({
            command: 'npx',
            args: PACKAGE ? ['-y', PACKAGE] : ['tsx', fan.home ? 'agents/fan-agent/src/cli.ts' : 'agents/fan-agent/src/server.ts'],
            env: {
                ...(process.env as Record<string, string>),
                FAIRSEAT_BOX_OFFICE_URL: BOX,
                FAIRSEAT_NO_BROWSER: '1',
                ...(fan.home ? { FAIRSEAT_HOME: fan.home } : { FAIRSEAT_AGENT_ROLE: fan.role, FAIRSEAT_AGENT_TOKEN: String(fan.token) }),
                ...env,
            },
            stderr: 'ignore',
        }),
    );
    const call = async (name: string, args: Record<string, unknown> = {}) => {
        const r: any = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
        return { text: String(r.content?.[0]?.text ?? ''), error: !!r.isError };
    };
    return Object.assign(call, { close: () => client.close() });
}

export const organiser = (...args: string[]) => execFileSync('npx', ['tsx', 'scripts/organiser.ts', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
export function staffedDoor(eventId: string, gate: string): StaffAccess {
    const link = organiser('staff', eventId, gate).split('\n').at(-1)!;
    const access = parseStaffLink(new URL(link).hash);
    if (!access) throw new Error('the organiser tool printed no staff link');
    return access;
}

/** A call to the box office (or another seller), with a staff code when one is given. */
export async function box(route: string, body?: unknown, code?: string, seller = BOX) {
    const r = await fetch(seller + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...(code ? { authorization: `Bearer ${code}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, ok: r.ok, body: (await r.json()) as any };
}

/** Reads the QR code on the page the agent opens, the way a phone's camera would. */
export function linkOnPage(folder: string): { link: string; page: string } {
    const file = fs.readdirSync(folder).find((f) => /^phone-.*\.html$/.test(f))!;
    const page = path.join(folder, file);
    const svg = fs.readFileSync(page, 'utf8').match(/<svg[\s\S]*<\/svg>/)![0];
    const n = Number(svg.match(/viewBox="0 0 (\d+)/)![1]);
    const scale = 6;
    const size = (n + 8) * scale;
    const px = new Uint8ClampedArray(size * size * 4).fill(255);
    let x = 0;
    let y = 0;
    for (const [, cmd, a, , b] of svg.match(/stroke="[^"]*" d="([^"]*)"/)![1]!.matchAll(/([Mmh])(-?[\d.]+)([ ,]?(-?[\d.]+))?/g)) {
        if (cmd === 'M') [x, y] = [Number(a), Number(b)];
        else if (cmd === 'm') [x, y] = [x + Number(a), y + Number(b)];
        else {
            for (let i = 0; i < Number(a) * scale; i++)
                for (let j = 0; j < scale; j++) {
                    const at = (((Math.floor(y) + 4) * scale + j) * size + (x + 4) * scale + i) * 4;
                    px[at] = px[at + 1] = px[at + 2] = 0;
                }
            x += Number(a);
        }
    }
    const read = (jsQR as any).default ?? jsQR;
    return { link: read(px, size, size)!.data, page };
}

const results: { step: string; ok: boolean }[] = [];
export const record = (step: string, ok: boolean, detail = '') => {
    results.push({ step, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${step}${detail ? `: ${detail.split('\n')[0]!.slice(0, 220)}` : ''}`);
};
export function finish(dropId: string): never {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} steps passed for drop ${dropId}`);
    for (const f of failed) console.log(`  failed: ${f.step}`);
    process.exit(failed.length ? 1 : 0);
}
