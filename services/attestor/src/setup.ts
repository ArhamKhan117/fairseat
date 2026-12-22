// Agent setup: lets any fan register their own agent from the website instead of running a developer script.
// 1. The agent (its `setup` command) opens a setup, signed with its own wallet, and gives the fan a link.
// 2. The fan's wallet registers the agent in Concordium's Agent Registry, with a card this service hosts.
// 3. The agent signs the registry's setAgentWallet message; the fan's wallet submits it.
// 4. The fan's wallet pins the final card, which carries the badge. The setup is done when the hosted badge check passes.
// This service never sees a private key; every transaction is signed by the fan's own wallet.
import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Express, Request, Response } from 'express';
import { AccountAddress, verifyMessageSignature } from '@concordium/web-sdk';
import { grpc, isAlias, withNodeRetry } from '@fairseat/core/chain';
import { checkBadge, mcp } from '@fairseat/core/registry';
import { Refusal } from '@fairseat/core/service';
import { setupMessage, validAgentName, walletBindingSigned, walletNonce } from '@fairseat/core/setup';

const MAX_SKEW_MS = 5 * 60_000;
const MAX_SETUPS_PER_WALLET_PER_DAY = 10;
const REPO = 'https://github.com/ArhamKhan117/fairseat';

type Status = 'awaiting-owner' | 'registering' | 'registered' | 'wallet-signed' | 'wallet-set' | 'done';
type Setup = {
    id: string;
    name: string;
    wallet: string;
    status: Status;
    owner: string | null;
    token_id: string | null;
    badge: string | null;
    card1: string | null;
    card2: string | null;
    binding: string | null;
    created_at: string;
    updated_at: string;
};

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const call = (p: any) => ({ index: String(p.contract_address.index), subindex: String(p.contract_address.subindex), receiveName: p.receive_name, parameters: p.parameter_json, energy: String(p.suggested_energy) });

export function mountSetup(app: Express, db: DatabaseSync, opts: { publicUrl: string; webUrl: string }) {
    db.exec(`CREATE TABLE IF NOT EXISTS setups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        wallet TEXT NOT NULL,
        status TEXT NOT NULL,
        owner TEXT,
        token_id TEXT,
        badge TEXT,
        card1 TEXT,
        card2 TEXT,
        binding TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )`);

    const get = (id: string) => {
        const row = db.prepare('SELECT * FROM setups WHERE id = ?').get(id) as Setup | undefined;
        if (!row) throw new Refusal('UNKNOWN_SETUP', 'no such agent setup', 404);
        return row;
    };
    const set = (id: string, fields: Partial<Setup>) => {
        const keys = Object.keys(fields);
        db.prepare(`UPDATE setups SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => (fields as any)[k]), new Date().toISOString(), id);
        return get(id);
    };
    const expect = (s: Setup, ...ok: Status[]) => {
        if (!ok.includes(s.status)) throw new Refusal('WRONG_STEP', `this setup is ${s.status}`, 409);
    };
    const cardUrl = (id: string, v: 1 | 2) => `${opts.publicUrl}/agent-cards/${id}/v${v}.json`;
    const view = (s: Setup) => ({
        id: s.id,
        url: `${opts.webUrl}/setup/${s.id}`,
        name: s.name,
        wallet: s.wallet,
        status: s.status,
        owner: s.owner,
        tokenId: s.token_id === null ? null : Number(s.token_id),
        badge: s.badge,
        card: s.card2 ? cardUrl(s.id, 2) : s.card1 ? cardUrl(s.id, 1) : null,
    });

    async function buildCard(s: Setup, v: 1 | 2) {
        const r: any = await mcp('build_agent_card', {
            name: s.name,
            description: "A fan's own ticket-buying agent on Concordium testnet. It enters Fairseat drops and pays for tickets only within the purchase mandate its fan approved, and only after checking the seller agent's badge and owner.",
            agent_uri: cardUrl(s.id, v),
            owner_account: s.owner,
            agent_wallet: s.wallet,
            token_id: s.token_id,
            version: `1.0.${v}`,
            skills: [
                { id: 'find-drops', name: 'Find drops', description: 'Finds open drops whose rules the fan meets.', tags: ['tickets'] },
                { id: 'buy-tickets', name: 'Buy tickets', description: "Enters draws and pays for won tickets within the fan's mandate.", tags: ['tickets', 'x402'] },
            ],
            provider: { organization: 'Fairseat fan (testnet)', url: opts.webUrl },
            documentation_url: `${REPO}/blob/main/AGENTS.md`,
        });
        const card = JSON.parse(r.agent_card_json);
        if (s.badge) {
            const b: any = await mcp('get_badge_json', { token_address: s.badge });
            const entry = b.registrations_entry ?? b.registration;
            if (entry) card.registrations = [entry];
        }
        return JSON.stringify(card, null, 2).replaceAll('\u2014', '-') + '\n';
    }

    const tokenByCard = async (s: Setup): Promise<string | undefined> => {
        const list: any = await mcp('agents_by_owner', { owner_account: s.owner, limit: 200 });
        const agents: any[] = list.agents ?? list.items ?? (Array.isArray(list) ? list : []);
        return agents.find((a) => a.agent_uri === cardUrl(s.id, 1))?.token_id?.toString();
    };

    // Cards must be byte-stable, because the registry pins their sha256.
    app.get('/agent-cards/:id/:file', (req: Request, res: Response) => {
        const s = get(String(req.params.id));
        const text = req.params.file === 'v1.json' ? s.card1 : req.params.file === 'v2.json' ? s.card2 : null;
        if (!text) throw new Refusal('UNKNOWN_CARD', 'no such agent card', 404);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(text);
    });

    // 1. The agent opens a setup, signed with the wallet it wants registered.
    app.post('/setups', async (req, res) => {
        const name = String(req.body?.name ?? '').trim();
        const wallet = String(req.body?.wallet ?? '');
        const ts = Number(req.body?.ts);
        if (!validAgentName(name)) throw new Refusal('BAD_AGENT_NAME', 'use 2 to 40 letters, digits, spaces or simple punctuation');
        if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > MAX_SKEW_MS) throw new Refusal('STALE_AGENT_SIGNATURE', 'the setup request is too old; check this computer\'s clock and try again', 401);
        let info;
        try {
            info = await withNodeRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(wallet)));
        } catch {
            throw new Refusal('UNKNOWN_ACCOUNT', 'that account is not on Concordium testnet', 404);
        }
        const ok = await verifyMessageSignature(setupMessage(new URL(opts.publicUrl).host, wallet, name, ts), req.body?.signature, info).catch(() => false);
        if (!ok) throw new Refusal('WRONG_AGENT_KEY', 'the request is not signed by that account', 401);
        const today = (db.prepare('SELECT COUNT(*) AS n FROM setups WHERE wallet = ? AND created_at > ?').get(wallet, new Date(Date.now() - 86_400_000).toISOString()) as any).n;
        if (today >= MAX_SETUPS_PER_WALLET_PER_DAY) throw new Refusal('TOO_MANY_REQUESTS', 'this account opened too many setups today', 429);
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        db.prepare("INSERT INTO setups (id, name, wallet, status, created_at, updated_at) VALUES (?, ?, ?, 'awaiting-owner', ?, ?)").run(id, name, wallet, now, now);
        res.status(201).json(view(get(id)));
    });

    app.get('/setups/:id', (req, res) => res.json(view(get(req.params.id))));

    // 2a. The fan's wallet account becomes the owner: host the first card and build the registration.
    app.post('/setups/:id/register', async (req, res) => {
        let s = get(req.params.id);
        expect(s, 'awaiting-owner', 'registering');
        const owner = String(req.body?.owner ?? '');
        try {
            await withNodeRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(owner)));
        } catch {
            throw new Refusal('UNKNOWN_ACCOUNT', 'that account is not on Concordium testnet', 404);
        }
        if (isAlias(owner, s.wallet)) throw new Refusal('OWNER_IS_AGENT', 'connect your own account, not the agent\'s: the agent needs a separate one', 409);
        if (s.owner && !isAlias(s.owner, owner) && (await tokenByCard(s))) throw new Refusal('WRONG_STEP', 'another account already registered this agent', 409);
        if (!s.card1 || s.owner !== owner) {
            s = set(s.id, { owner });
            s = set(s.id, { card1: await buildCard(s, 1), status: 'registering' });
        }
        const p: any = await mcp('build_register', { sender: owner, agent_uri: cardUrl(s.id, 1), metadata_hash_hex: sha256(s.card1!) });
        res.json({ ...view(s), call: call(p) });
    });

    // 2b. Finds the minted agent by its card address; the page calls this until the registry's indexer shows it.
    app.post('/setups/:id/registered', async (req, res) => {
        let s = get(req.params.id);
        if (s.status === 'registering') {
            const tokenId = await tokenByCard(s);
            if (!tokenId) return res.status(202).json(view(s));
            const ta: any = await mcp('token_address', { token_id: tokenId, contract_index: 12802, contract_subindex: 0 });
            s = set(s.id, { token_id: tokenId, badge: String(ta.token_address ?? ta.short ?? ta), status: 'registered' });
        }
        res.json(view(s));
    });

    // 3a. The agent's signature that it accepts being this agent's wallet, checked against the registry's live state.
    app.post('/setups/:id/wallet-signature', async (req, res) => {
        let s = get(req.params.id);
        expect(s, 'registered', 'wallet-signed');
        const deadlineMs = Number(req.body?.deadlineMs);
        if (!Number.isInteger(deadlineMs) || deadlineMs < Date.now() + 60_000 || deadlineMs > Date.now() + 60 * 60_000) throw new Refusal('BAD_DEADLINE', 'the deadline must be between 1 and 60 minutes ahead');
        const nonce = await walletNonce(s.token_id!);
        const info: any = await withNodeRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(s.wallet)));
        const key = info.accountCredentials?.[0]?.value?.contents?.credentialPublicKeys?.keys?.[0]?.verifyKey;
        const signature = String(req.body?.signature ?? '');
        if (!walletBindingSigned({ tokenId: s.token_id!, owner: s.owner!, wallet: s.wallet, nonce, deadlineMs }, signature, String(key ?? ''))) {
            throw new Refusal('WRONG_AGENT_KEY', 'the agent\'s wallet signature does not match this registration', 422);
        }
        s = set(s.id, { binding: JSON.stringify({ deadlineMs, signature }), status: 'wallet-signed' });
        res.json(view(s));
    });

    // 3b. The transaction that sets the agent's wallet.
    app.post('/setups/:id/wallet', async (req, res) => {
        let s = get(req.params.id);
        expect(s, 'wallet-signed');
        const b = JSON.parse(s.binding!);
        if (b.deadlineMs < Date.now() + 30_000) {
            s = set(s.id, { binding: null, status: 'registered' });
            return res.status(202).json(view(s)); // the agent signs a fresh one
        }
        const p: any = await mcp('build_set_agent_wallet', { token_id: s.token_id, new_wallet: s.wallet, deadline_unix_ms: b.deadlineMs, signature_hex: b.signature, sender: s.owner });
        res.json({ ...view(s), call: call(p) });
    });

    // 4. The final card, with the badge, and the transaction that pins it.
    app.post('/setups/:id/card', async (req, res) => {
        let s = get(req.params.id);
        expect(s, 'wallet-signed', 'wallet-set');
        if (s.status === 'wallet-signed') {
            const a: any = await mcp('agent_of', { token_id: s.token_id });
            if (!a?.agent_wallet || !isAlias(a.agent_wallet, s.wallet)) return res.status(202).json(view(s));
            s = set(s.id, { card2: await buildCard(s, 2), status: 'wallet-set' });
        }
        const p: any = await mcp('build_set_agent_uri', { token_id: s.token_id, agent_uri: cardUrl(s.id, 2), metadata_hash_hex: sha256(s.card2!), sender: s.owner });
        res.json({ ...view(s), call: call(p) });
    });

    app.post('/setups/:id/finish', async (req, res) => {
        let s = get(req.params.id);
        if (s.status === 'wallet-set') {
            const r: any = await checkBadge(s.badge!);
            const failed = Object.entries(r?.checks ?? {}).filter(([, v]) => v === false).map(([k]) => k);
            if (r?.badge_valid !== true || failed.length) return res.status(202).json({ ...view(s), failed });
            s = set(s.id, { status: 'done' });
        }
        expect(s, 'done');
        res.json(view(s));
    });
}
