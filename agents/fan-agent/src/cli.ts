#!/usr/bin/env node
// Fairseat fan agent, as one command.
//   fairseat-fan setup     registers your own agent: you approve everything in your own Concordium wallet
//   fairseat-fan           runs the MCP server for an AI assistant (what `claude mcp add` starts)
//   fairseat-fan auto      enters draws and buys what it wins, by itself, until you stop it
//   fairseat-fan phone     puts a ticket on your phone
//   fairseat-fan whoami    shows which agent this computer runs
// The agent's key and tickets live in ~/.fairseat (FAIRSEAT_HOME overrides it), readable by you only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { AccountAddress, buildBasicAccountSigner, signMessage } from '@concordium/web-sdk';
import { agentOf } from '@fairseat/core/agentauth';
import { json } from '@fairseat/core/agentclient';
import { explorer, isAlias, sleep } from '@fairseat/core/chain';
import { parseAccountExport, setupMessage, signWalletBinding, validAgentName, walletNonce } from '@fairseat/core/setup';
import { openOnScreen } from './open.js';
import testnet from '../../../deployments/testnet.json' with { type: 'json' };

const HOME = process.env.FAIRSEAT_HOME ?? path.join(os.homedir(), '.fairseat');
const KEY_FILE = path.join(HOME, 'agent-key.json');
const CONFIG_FILE = path.join(HOME, 'agent.json');
const services = {
    attestor: process.env.FAIRSEAT_ATTESTOR_URL ?? testnet.services.attestor,
    boxOffice: process.env.FAIRSEAT_BOX_OFFICE_URL ?? testnet.services.boxOffice,
    lastCall: process.env.FAIRSEAT_LAST_CALL_URL ?? testnet.services.lastCall,
};
type Config = { tokenId: number; name: string; wallet: string; owner: string; badge: string };

const writePrivate = (file: string, value: unknown) => {
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
};
const read = <T>(file: string): T | undefined => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined);
const say = (...lines: string[]) => console.log(lines.join('\n'));

async function ask(question: string): Promise<string> {
    if (!process.stdin.isTTY) throw new Error(`this step needs an answer (${question.trim()}); run setup in a terminal`);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        return (await rl.question(question)).trim();
    } finally {
        rl.close();
    }
}

async function setup(argv: string[]) {
    const { values } = parseArgs({ args: argv, options: { 'key-file': { type: 'string' }, name: { type: 'string' }, owner: { type: 'string' }, 'no-open': { type: 'boolean' }, replace: { type: 'boolean' } } });
    const existing = read<Config>(CONFIG_FILE);
    if (existing && !values.replace) throw new Error(`this computer already runs agent ${existing.tokenId} ("${existing.name}"). Use --replace to set up another; its key and tickets are kept in a backup folder`);

    say('Fairseat agent setup (Concordium testnet, test money only)', '');
    let keyFile = values['key-file'];
    if (!keyFile) {
        say(
            'Your agent needs its own account, separate from yours, so it can only ever spend what you put in it.',
            '  1. In Concordium Wallet for Web, add a new account and name it "Fairseat agent".',
            '  2. Open that account\'s settings, choose Private key, and export the key file.',
            '',
        );
        keyFile = await ask('Path to the exported account file (you can drag it here): ');
    }
    // A path dragged into a terminal arrives quoted or with escaped spaces.
    keyFile = keyFile.replace(/^(['"])(.*)\1$/, '$2').replace(/\\(.)/g, process.platform === 'win32' ? '\\$1' : '$1').replace(/^~(?=\/)/, os.homedir());
    const { address, keyHex } = parseAccountExport(fs.readFileSync(keyFile, 'utf8'));
    const name = values.name ?? ((await ask('A name for your agent [My ticket agent]: ')) || 'My ticket agent');
    if (!validAgentName(name)) throw new Error('use 2 to 40 letters, digits, spaces or simple punctuation for the name');

    const ts = Date.now();
    const signature = await signMessage(AccountAddress.fromBase58(address), setupMessage(new URL(services.attestor).host, address, name, ts), buildBasicAccountSigner(keyHex));
    const post = async (p: string, body: unknown) => json(await fetch(services.attestor + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    const view = async (id: string) => json(await fetch(`${services.attestor}/setups/${id}`));
    let s = await post('/setups', { name, wallet: address, ts, signature });
    say('', `Agent account: ${address}`, 'Open this page and approve three steps with your own account:', '', `  ${s.url}`, '', 'Waiting for your wallet...');
    if (!values['no-open']) openOnScreen(s.url);

    const until = Date.now() + 60 * 60_000;
    let ownerConfirmed = false;
    let last = s.status;
    while (s.status !== 'done') {
        if (Date.now() > until) throw new Error(`setup was not finished within an hour; run setup again (it was at: ${s.status})`);
        if (s.status === 'registered') {
            // The registry, not the service, says who owns this agent; the fan confirms it is them before the agent signs.
            const rec = await agentOf(s.tokenId);
            if (!isAlias(rec.owner, s.owner)) throw new Error('the service and the registry disagree about the owner; nothing was signed');
            if (!ownerConfirmed) {
                if (values.owner) {
                    if (!isAlias(values.owner, rec.owner)) throw new Error(`agent ${s.tokenId} was registered by ${rec.owner}, not by ${values.owner}; nothing was signed`);
                } else {
                    const yes = await ask(`\nAgent ${s.tokenId} was registered by this account:\n  ${rec.owner}\nIs that your account? [y/N] `);
                    if (!/^y(es)?$/i.test(yes)) throw new Error('stopped: nothing was signed. Run setup again for a fresh link');
                }
                ownerConfirmed = true;
            }
            const deadlineMs = Date.now() + 30 * 60_000;
            const binding = { tokenId: s.tokenId, owner: rec.owner, wallet: address, nonce: await walletNonce(s.tokenId), deadlineMs };
            s = await post(`/setups/${s.id}/wallet-signature`, { deadlineMs, signature: signWalletBinding(binding, keyHex) });
        } else {
            await sleep(3000);
            s = await view(s.id).catch(() => s); // a dropped connection is retried on the next round
        }
        if (s.status !== last) {
            const steps: Record<string, string> = { registering: 'Account connected.', registered: `Registered as agent ${s.tokenId}.`, 'wallet-signed': 'The agent signed for its account.', 'wallet-set': 'Agent account linked.', done: 'Badge is valid.' };
            if (steps[s.status]) say(`  ${steps[s.status]}`);
            last = s.status;
        }
    }

    if (existing) {
        const backup = `${HOME}-agent-${existing.tokenId}-${Date.now()}`;
        fs.renameSync(HOME, backup);
        say(`Your previous agent was kept in ${backup}`);
    }
    writePrivate(KEY_FILE, { address, keyHex });
    writePrivate(CONFIG_FILE, { tokenId: s.tokenId, name, wallet: address, owner: s.owner, badge: s.badge } satisfies Config);
    say(
        '',
        `Done. Agent ${s.tokenId} is yours: ${explorer.account(s.owner)}`,
        '',
        'Add it to Claude Code:',
        `  claude mcp add fairseat-fan -- npx -y ${testnet.fanAgent.package}`,
        '',
        'Any other assistant that supports MCP can run this command:',
        `  npx -y ${testnet.fanAgent.package}`,
        '',
        'Then ask it: "Request my Fairseat Fan Pass".',
        `To pay for tickets, the agent account needs EUDemo test money: ${testnet.faucet}`,
        `You can now delete the exported file: ${keyFile}`,
    );
}

/** Hands this computer's agent to the code that acts for the fan; it reads its identity from the environment. */
function loadAgent() {
    const key = read<{ address: string; keyHex: string }>(KEY_FILE);
    const config = read<Config>(CONFIG_FILE);
    if (!key || !config) {
        console.error(`No agent on this computer yet. Run this first:\n  npx -y ${testnet.fanAgent.package} setup`);
        process.exit(1);
    }
    Object.assign(process.env, {
        FAIRSEAT_AGENT_ROLE: 'fan',
        FAIRSEAT_KEY_FAN: `${key.address}:${key.keyHex}`,
        FAIRSEAT_AGENT_TOKEN: String(config.tokenId),
        FAIRSEAT_AGENT_DIR: HOME,
        FAIRSEAT_WEB_URL: process.env.FAIRSEAT_WEB_URL ?? testnet.services.web,
        FAIRSEAT_ATTESTOR_URL: services.attestor,
        FAIRSEAT_BOX_OFFICE_URL: services.boxOffice,
        FAIRSEAT_LAST_CALL_URL: services.lastCall,
        FAIRSEAT_BOX_OFFICE_TOKEN: process.env.FAIRSEAT_BOX_OFFICE_TOKEN ?? String(testnet.agents.boxOffice.token),
        FAIRSEAT_LAST_CALL_TOKEN: process.env.FAIRSEAT_LAST_CALL_TOKEN ?? String(testnet.agents.lastCall.token),
        FAIRSEAT_DROPS_CONTRACT: process.env.FAIRSEAT_DROPS_CONTRACT ?? testnet.drops.index,
    });
}

async function auto(argv: string[]) {
    const { values } = parseArgs({ args: argv, options: { event: { type: 'string', multiple: true }, any: { type: 'boolean' }, tickets: { type: 'string' }, 'max-price': { type: 'string' }, off: { type: 'boolean' } } });
    loadAgent();
    const { autoLoop, autoRules, autoStatus, setAuto, setNoteListener, stopAuto } = await import('./auto.js');
    const { alone } = await import('./fan.js');
    if (values.off) return say((await alone(() => setAuto({ on: false }))).content[0]!.text), process.exit(0);
    let events = values.any ? ['*'] : values.event;
    let quantity = values.tickets ? Number(values.tickets) : undefined;
    let maxPriceEur = values['max-price'] ? Number(values['max-price']) : undefined;
    const before = autoRules();
    if (!before) {
        // First time: the fan sets the rules here, in their own terminal.
        events ??= (await ask('Which events? Paste event ids separated by commas, or type any: ')).split(',').map((x) => x.trim()).filter(Boolean).map((x) => (x.toLowerCase() === 'any' ? '*' : x));
        quantity ??= Number(await ask('How many tickets per event? '));
        maxPriceEur ??= Number(await ask('Highest price per ticket, in euros? '));
    }
    for (const [name, n] of [['tickets', quantity], ['max-price', maxPriceEur]] as const) if (n !== undefined && !(n > 0)) throw new Error(`${name} must be a number above zero`);
    if (quantity !== undefined && !Number.isInteger(quantity)) throw new Error('tickets must be a whole number');
    const r = await alone(() => setAuto({ on: true, events, quantity, maxPriceEur }));
    if (r.isError) throw new Error(r.content[0]!.text);
    say(...autoStatus(), '', 'Watching the sellers. Leave this window open; press Ctrl+C to stop.', '');
    setNoteListener((line) => say(`${new Date().toLocaleTimeString()}  ${line}`));
    const stop = () => (say('Stopping...'), void stopAuto().finally(() => process.exit(0)));
    process.once('SIGINT', stop).once('SIGTERM', stop);
    await autoLoop();
}

async function phone(argv: string[]) {
    if (!argv[0]) throw new Error('name the ticket, for example: fairseat-fan phone 25-1');
    loadAgent();
    const { alone } = await import('./fan.js');
    const { clearPages, SHOWN_FOR_MS, ticketToPhone } = await import('./phone.js');
    const r = await alone(() => ticketToPhone({ ticketNo: argv[0]! }));
    if (r.isError) throw new Error(r.content[0]!.text);
    say(r.content[0]!.text, '', 'Press Ctrl+C once the ticket is on the phone.');
    const done = () => (clearPages(), process.exit(0));
    process.on('SIGINT', done).on('SIGTERM', done);
    await sleep(SHOWN_FOR_MS);
    done();
}

const [cmd, ...rest] = process.argv.slice(2);
const run = async () => {
    if (cmd === undefined || cmd === 'serve') return loadAgent(), void (await import('./server.js'));
    if (cmd === 'auto') return auto(rest);
    if (cmd === 'phone') return phone(rest);
    if (cmd === 'setup') return setup(rest).then(() => process.exit(0));
    if (cmd === 'whoami') {
        const c = read<Config>(CONFIG_FILE);
        say(c ? `Agent ${c.tokenId} "${c.name}"\n  agent account ${c.wallet}\n  owner         ${c.owner}\n  files         ${HOME}` : 'No agent on this computer yet.');
        return process.exit(0);
    }
    say(
        'Usage: fairseat-fan [setup | serve | auto | phone <ticket> | whoami]',
        '  setup options: --key-file <file> --name <name> --owner <your account> --no-open --replace',
        '  auto options:  --event <id> (repeat for more) or --any, --tickets <n>, --max-price <euros>, --off',
    );
    process.exit(cmd === 'help' || cmd === '--help' ? 0 : 1);
};
run().catch((e) => {
    console.error(`\nStopped: ${e?.message ?? e}`);
    process.exit(1);
});
