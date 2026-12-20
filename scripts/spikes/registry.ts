// Spike 6: register agents in the CIS-8004 Agent Registry on testnet with hosted, hash-pinned cards,
// a separate agent wallet (setAgentWallet), and a passing badge check.
// Two-pass flow: pre-mint card -> host -> register -> setAgentWallet -> card with badge -> host -> setAgentURI -> check-badge.
// Usage:
//   tsx scripts/spikes/registry.ts card <agent> <version>     write card file (token id included if registered)
//   tsx scripts/spikes/registry.ts register <agent>           register with the hosted v1 card (must be deployed first)
//   tsx scripts/spikes/registry.ts wallet <agent>             set the agent's own account as agentWallet
//   tsx scripts/spikes/registry.ts pin <agent> <version>      setAgentURI to the hosted card version (hash of served bytes)
//   tsx scripts/spikes/registry.ts check <agent>
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ed25519 } from '@noble/curves/ed25519';
import { REPO_ROOT, SITE, sleep } from '@fairseat/core/chain';
import { findAccount } from '@fairseat/core/keystore';
import { checkBadge, mcp, REGISTRY } from '@fairseat/core/registry';
import { signerFor, updateContract } from '@fairseat/core/tx';

// Cards under agents/box-office, last-call and fan-* stay published: the registry pins their hashes for the first agents.
const STATE = path.join(REPO_ROOT, 'internal', 'state', 'agents.json');

type AgentDef = {
    slug: string;
    name: string;
    description: string;
    ownerRole: string;
    walletRole: string;
    provider: string;
    skills: { id: string; name: string; description: string; tags?: string[] }[];
    services?: Record<string, string>;
};

export const AGENTS: Record<string, AgentDef> = {
    'box-office': {
        slug: 'box-office-2',
        name: 'Fairseat Box Office (demo organiser)',
        description:
            'Seller agent for a demo event organiser on Concordium testnet. It sells tickets for Fairseat drops: it checks the buyer agent badge, the fan\'s Fan Pass proof and purchase mandate, allocates seats by a verifiable draw, and takes x402 payments in a stablecoin straight to the organiser\'s account.',
        ownerRole: 'organiser',
        walletRole: 'box_office',
        provider: 'Fairseat demo organiser (testnet)',
        services: {
            a2a: 'https://box.34-88-206-175.sslip.io/a2a',
            http: 'https://box.34-88-206-175.sslip.io',
            x402: 'https://box.34-88-206-175.sslip.io/reservations/{reservationId}/pay',
            web: 'https://fairseat-app.vercel.app',
            docs: 'https://github.com/ArhamKhan117/fairseat/blob/main/AGENTS.md',
        },
        skills: [
            { id: 'drop-terms', name: 'Drop terms', description: 'Returns the anchored terms of a ticket drop: price, allowance per fan, age and residence rules, draw time.', tags: ['tickets'] },
            { id: 'enter-drop', name: 'Enter drop', description: 'Accepts one draw entry per verified fan from a badged buyer agent acting within a mandate.', tags: ['tickets', 'draw'] },
            { id: 'pay-tickets', name: 'Pay for tickets', description: 'Takes an x402 payment for a reserved allocation and records the ticket.', tags: ['tickets', 'x402'] },
        ],
    },
    'fan-a': {
        slug: 'freja',
        name: 'Fairseat fan agent (Freja, demo fan)',
        description:
            'Buyer agent acting for one verified fan on Concordium testnet. It enters Fairseat ticket drops and pays for tickets only within the purchase mandate its fan approved, and only after checking the seller agent\'s badge and owner.',
        ownerRole: 'fan_a',
        walletRole: 'fan_a_agent',
        provider: 'Fairseat demo fan (testnet)',
        services: { mcp: 'local stdio MCP server: agents/fan-agent in https://github.com/ArhamKhan117/fairseat', web: 'https://fairseat-app.vercel.app' },
        skills: [
            { id: 'find-drops', name: 'Find drops', description: 'Finds open drops whose rules the fan meets.', tags: ['tickets'] },
            { id: 'buy-tickets', name: 'Buy tickets', description: 'Enters draws and pays for won tickets within the fan\'s mandate.', tags: ['tickets', 'x402'] },
        ],
    },
    'last-call': {
        slug: 'last-call-2',
        name: 'Fairseat Last Call (demo organiser)',
        description:
            'Last-minute seller agent for a demo event organiser on Concordium testnet. It sells only the seats a Fairseat drop left unsold, through a short follow-on draw open only to Fan Pass holders, and takes x402 payments straight to the organiser\'s account.',
        ownerRole: 'organiser',
        walletRole: 'last_call',
        provider: 'Fairseat demo organiser (testnet)',
        services: {
            a2a: 'https://lastcall.34-88-206-175.sslip.io/a2a',
            http: 'https://lastcall.34-88-206-175.sslip.io',
            x402: 'https://lastcall.34-88-206-175.sslip.io/reservations/{reservationId}/pay',
            web: 'https://fairseat-app.vercel.app',
            docs: 'https://github.com/ArhamKhan117/fairseat/blob/main/AGENTS.md',
        },
        skills: [{ id: 'last-call', name: 'Last call', description: 'Sells leftover seats to Fan Pass holders through a short draw.', tags: ['tickets', 'x402'] }],
    },
    'fan-b': {
        slug: 'mads',
        name: 'Fairseat fan agent (Mads, demo fan)',
        description:
            'Buyer agent acting for one verified fan on Concordium testnet. It enters Fairseat ticket drops and pays for tickets only within the purchase mandate its fan approved, and only after checking the seller agent\'s badge and owner.',
        ownerRole: 'fan_b',
        walletRole: 'fan_b_agent',
        provider: 'Fairseat demo fan (testnet)',
        skills: [
            { id: 'find-drops', name: 'Find drops', description: 'Finds open drops whose rules the fan meets.', tags: ['tickets'] },
            { id: 'buy-tickets', name: 'Buy tickets', description: 'Enters draws and pays for won tickets within the fan\'s mandate.', tags: ['tickets', 'x402'] },
        ],
    },
    'fan-a-2': {
        slug: 'freja-2',
        name: 'Fairseat fan agent 2 (Freja, demo fan)',
        description:
            'A second buyer agent for the same demo fan as agent fan-a, on Concordium testnet. It exists to show that a fan\'s agents share one allowance per identity document per organiser.',
        ownerRole: 'fan_a',
        walletRole: 'fan_a_agent2',
        provider: 'Fairseat demo fan (testnet)',
        skills: [{ id: 'buy-tickets', name: 'Buy tickets', description: 'Enters draws within the fan\'s mandate.', tags: ['tickets'] }],
    },
};

type AgentState = { tokenId?: string; badge?: string; registerTx?: string; walletTx?: string; pins: { version: number; uri: string; hash: string; tx: string }[] };
function loadState(): Record<string, AgentState> {
    return fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
}
function saveState(s: Record<string, AgentState>) {
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
}

const cardUri = (slug: string, v: number) => `${SITE}/agents/${slug}/card-v${v}.json`;
const cardFile = (slug: string, v: number) => path.join(REPO_ROOT, 'apps', 'site', 'public', 'agents', slug, `card-v${v}.json`);

async function writeCard(agent: string, v: number) {
    const def = AGENTS[agent];
    const st = loadState()[agent];
    const owner = findAccount(def.ownerRole).account.address;
    const wallet = findAccount(def.walletRole).account.address;
    const r: any = await mcp('build_agent_card', {
        name: def.name,
        description: def.description,
        agent_uri: cardUri(def.slug, v),
        owner_account: owner,
        agent_wallet: wallet,
        token_id: st?.tokenId ?? null,
        version: `1.0.${v}`,
        skills: def.skills.map((s) => ({ tags: [], ...s })),
        provider: { organization: def.provider, url: SITE },
        documentation_url: SITE,
        ...(def.services ? { services: def.services } : {}),
    });
    let card = JSON.parse(r.agent_card_json);
    if (st?.tokenId) {
        // Add the ERC-8004 registration entry next to the A2A card fields, as the badge reference describes.
        const b: any = await mcp('get_badge_json', { token_address: st.badge });
        if (b.registrations_entry ?? b.registration) card.registrations = [b.registrations_entry ?? b.registration];
    }
    // House style: no em dashes anywhere we publish.
    const text = JSON.stringify(card, null, 2).replaceAll('\u2014', '-') + '\n';
    fs.mkdirSync(path.dirname(cardFile(def.slug, v)), { recursive: true });
    fs.writeFileSync(cardFile(def.slug, v), text);
    console.log(`${agent}: wrote ${path.relative(REPO_ROOT, cardFile(def.slug, v))} (sha256 ${sha256(Buffer.from(text))})`);
}

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

async function servedHash(uri: string) {
    const r = await fetch(uri, { cache: 'no-store' });
    if (!r.ok) throw new Error(`card not served: ${uri} -> ${r.status}`);
    return sha256(Buffer.from(await r.arrayBuffer()));
}

async function register(agent: string) {
    const def = AGENTS[agent];
    const all = loadState();
    if (all[agent]?.tokenId) throw new Error(`${agent} already registered as token ${all[agent].tokenId}`);
    const owner = findAccount(def.ownerRole).account.address;
    const uri = cardUri(def.slug, 1);
    const hash = await servedHash(uri);
    const local = sha256(fs.readFileSync(cardFile(def.slug, 1)));
    if (hash !== local) throw new Error(`served bytes differ from local file (${hash} vs ${local})`);
    const findByUri = async () => {
        const list: any = await mcp('agents_by_owner', { owner_account: owner });
        const agents: any[] = list.agents ?? list.items ?? (Array.isArray(list) ? list : []);
        return agents.find((a: any) => a.agent_uri === uri)?.token_id?.toString() as string | undefined;
    };
    let tokenId = await findByUri();
    let txHash = '';
    if (tokenId) {
        console.log(`${agent}: already registered as token ${tokenId} (adopting, not minting again)`);
    } else {
        const p: any = await mcp('build_register', { sender: owner, agent_uri: uri, metadata_hash_hex: hash });
        const tx = await updateContract(def.ownerRole, {
            index: p.contract_address.index,
            subindex: p.contract_address.subindex,
            receiveName: p.receive_name,
            parameterHex: p.parameter_hex,
            energy: p.suggested_energy,
        });
        txHash = tx.hash;
        console.log(`${agent}: registered ${tx.url}`);
        for (let i = 0; i < 10 && !tokenId; i++) {
            tokenId = await findByUri();
            if (!tokenId) await sleep(3000);
        }
    }
    if (!tokenId) throw new Error('could not resolve token id');
    const ta: any = await mcp('token_address', { token_id: tokenId, contract_index: 12802, contract_subindex: 0 });
    const badge = ta.token_address ?? ta.short ?? ta;
    all[agent] = { tokenId, badge, registerTx: txHash || undefined, pins: [{ version: 1, uri, hash, tx: txHash }] };
    saveState(all);
    console.log(`${agent}: token ${tokenId}, badge ${badge}`);
}

async function setWallet(agent: string) {
    const def = AGENTS[agent];
    const all = loadState();
    const st = all[agent];
    const owner = findAccount(def.ownerRole).account.address;
    const walletAcc = signerFor(def.walletRole);
    const deadline = Date.now() + 10 * 60_000;
    const cb: any = await mcp('set_agent_wallet_canonical_bytes', { token_id: st.tokenId, new_wallet: walletAcc.address.address, deadline_unix_ms: deadline });
    const bytesHex: string = cb.canonical_bytes_hex ?? cb.bytes_hex ?? cb.message_hex;
    if (!bytesHex || bytesHex.length !== 324) throw new Error(`unexpected canonical bytes: ${JSON.stringify(cb).slice(0, 300)}`);
    const sig = Buffer.from(ed25519.sign(Buffer.from(bytesHex, 'hex'), Buffer.from(walletAcc.keyHex, 'hex'))).toString('hex');
    const p: any = await mcp('build_set_agent_wallet', { token_id: st.tokenId, new_wallet: walletAcc.address.address, deadline_unix_ms: deadline, signature_hex: sig, sender: owner });
    const tx = await updateContract(def.ownerRole, {
        index: p.contract_address.index,
        subindex: p.contract_address.subindex,
        receiveName: p.receive_name,
        parameterHex: p.parameter_hex,
        energy: p.suggested_energy,
    });
    st.walletTx = tx.hash;
    saveState(all);
    const w: any = await mcp('get_agent_wallet', { token_id: st.tokenId });
    console.log(`${agent}: agentWallet set ${tx.url}; registry now says ${JSON.stringify(w).slice(0, 200)}`);
}

async function pin(agent: string, v: number) {
    const def = AGENTS[agent];
    const all = loadState();
    const st = all[agent];
    const owner = findAccount(def.ownerRole).account.address;
    const uri = cardUri(def.slug, v);
    const hash = await servedHash(uri);
    const local = sha256(fs.readFileSync(cardFile(def.slug, v)));
    if (hash !== local) throw new Error(`served bytes differ from local file (${hash} vs ${local})`);
    const p: any = await mcp('build_set_agent_uri', { token_id: st.tokenId, agent_uri: uri, metadata_hash_hex: hash, sender: owner });
    const tx = await updateContract(def.ownerRole, {
        index: p.contract_address.index,
        subindex: p.contract_address.subindex,
        receiveName: p.receive_name,
        parameterHex: p.parameter_hex,
        energy: p.suggested_energy,
    });
    st.pins.push({ version: v, uri, hash, tx: tx.hash });
    saveState(all);
    console.log(`${agent}: pinned v${v} ${tx.url}`);
}

async function check(agent: string) {
    const st = loadState()[agent];
    const r: any = await checkBadge(st.badge!);
    const failed = Object.entries(r.checks ?? {}).filter(([, v]) => v === false).map(([k]) => k);
    console.log(`${agent}: badge ${st.badge} valid=${r.badge_valid} failed=[${failed.join(', ')}]`);
    if (!r.badge_valid) console.log(JSON.stringify(r, null, 1).slice(0, 2500));
}

const [cmd, agent, v] = process.argv.slice(2);
const run = async () => {
    if (!AGENTS[agent]) throw new Error(`unknown agent ${agent}`);
    if (cmd === 'card') return writeCard(agent, Number(v));
    if (cmd === 'register') return register(agent);
    if (cmd === 'wallet') return setWallet(agent);
    if (cmd === 'pin') return pin(agent, Number(v));
    if (cmd === 'check') return check(agent);
    throw new Error(`unknown command ${cmd}`);
};
run().then(
    () => process.exit(0),
    (e) => {
        console.error('ERROR:', e?.message ?? e);
        process.exit(1);
    },
);
void REGISTRY;
