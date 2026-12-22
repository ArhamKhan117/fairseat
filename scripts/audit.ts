// Entry audit: shows that every entry in a drop came from a real, verified agent acting for a fan who agreed to it.
//   tsx scripts/audit.ts keygen               organiser, once: makes the audit key (internal/keys/audit.key.json), prints its public half
//   tsx scripts/audit.ts open <dropId> [file] organiser: fetches the drop's sealed evidence, opens it and writes a file for the auditor
//   tsx scripts/audit.ts check <file>         auditor: checks that file against the chain; needs no keys
// The file names the agents that entered and their owners' accounts, so it goes to the auditor only and is never published.
import fs from 'node:fs';
import path from 'node:path';
import { AccountAddress, signMessage, TransactionHash, verifyMessageSignature } from '@concordium/web-sdk';
import { agentOf, authMessage } from '@fairseat/core/agentauth';
import { grpc, isAlias, jsonReplacer, KEYS_DIR, REPO_ROOT } from '@fairseat/core/chain';
import { DropsClient, sha256Hex } from '@fairseat/core/drops';
import { auditPublicKey, type EntryEvidence, evidenceHash, evidenceRequestMessage, newAuditKey, openEvidence, type SealedEvidence } from '@fairseat/core/evidence';
import { FAN_PASS_ENTRY_STATEMENTS, proofHolds, readPresentation } from '@fairseat/core/presentations';
import { signerFor } from '@fairseat/core/tx';
import { deployments, FANPASS_TYPE, fanPassRegistry } from '@fairseat/core/web3id';

const KEY_FILE = path.join(KEYS_DIR, 'audit.key.json');
const dep = deployments();
const sellers = [
    { url: process.env.FAIRSEAT_BOX_OFFICE_URL ?? dep.services.boxOffice, token: dep.agents.boxOffice.token },
    { url: process.env.FAIRSEAT_LAST_CALL_URL ?? dep.services.lastCall, token: dep.agents.lastCall.token },
];
type AuditFile = { v: 1; contract: string; dropId: string; seller: { url: string; token: number }; records: { proofHash: string; evidence: string }[] };
const drops = new DropsClient();

function keygen() {
    if (fs.existsSync(KEY_FILE)) return console.log(`audit key already exists; public half ${auditPublicKey(JSON.parse(fs.readFileSync(KEY_FILE, 'utf8')).sk)}`);
    const k = newAuditKey();
    fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(KEY_FILE, JSON.stringify(k), { mode: 0o600 });
    console.log(`audit key made; public half ${k.pk}\nPut it in deployments/testnet.json as "auditKey". Keep a backup of ${path.relative(REPO_ROOT, KEY_FILE)}: without it no evidence can be opened.`);
}

/** The seller that lists `dropId`. */
async function sellerOf(dropId: string) {
    for (const s of sellers) if ((await fetch(`${s.url}/drops/${dropId}`)).ok) return s;
    throw new Error(`no seller lists drop ${dropId}`);
}

async function open(dropId: string, file = `audit-drop-${dropId}.json`) {
    const { sk } = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
    const seller = await sellerOf(dropId);
    const org = signerFor('organiser');
    const records: AuditFile['records'] = [];
    for (let from = 0, total = 1; from < total; ) {
        const ts = Date.now();
        const signature = await signMessage(org.address, evidenceRequestMessage(new URL(seller.url).host, dropId, ts), org.signer);
        const r = await fetch(`${seller.url}/drops/${dropId}/evidence`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ts, signature, from }) });
        const page = (await r.json()) as { total: number; records: { proofHash: string; sealed: SealedEvidence }[]; error?: string; message?: string };
        if (!r.ok) throw new Error(`${page.error}: ${page.message}`);
        for (const x of page.records) records.push({ proofHash: x.proofHash, evidence: openEvidence(sk, x.proofHash, x.sealed) });
        total = page.total;
        if (!page.records.length) break;
        from += page.records.length;
    }
    const out: AuditFile = { v: 1, contract: drops.address.index.toString(), dropId, seller, records };
    fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
    console.log(`${records.length} record(s) opened into ${file}. Give it to the auditor only.\nThe auditor runs: npx tsx scripts/audit.ts check ${file}`);
}

/** The problems with one entry; an empty list means it holds up. */
async function examine(d: any, entry: any, text: string, seller: AuditFile['seller'], dropId: string, terms: any): Promise<{ problems: string[]; fanId?: string; agent?: number }> {
    const problems: string[] = [];
    const need = (ok: unknown, problem: string) => void (ok || problems.push(problem));
    const e = JSON.parse(text) as EntryEvidence;
    need(e.dropId === dropId && e.dropKey === entry.drop_key, 'the record is for another entry');

    // The request, signed by the agent's registered wallet for this drop at this seller, while entry was open.
    const { tokenId, ts, nonce, sig } = JSON.parse(Buffer.from(e.request.signature, 'base64url').toString('utf8'));
    const reg = await agentOf(tokenId);
    need(isAlias(reg.wallet, e.agent.wallet) && isAlias(reg.owner, e.agent.owner), `agent ${tokenId} has another wallet or owner in the registry today`);
    need(e.request.method === 'POST' && e.request.path === `/drops/${dropId}/entries` && e.request.host === new URL(seller.url).host, 'the request was not an entry for this drop at this seller');
    const info = await grpc().getAccountInfo(AccountAddress.fromBase58(e.agent.wallet));
    need(await verifyMessageSignature(authMessage(tokenId, Number(ts), nonce, e.request.method, e.request.host, e.request.path, e.request.body), sig, info).catch(() => false), "the agent's signature is wrong");
    need(Number(ts) >= Date.parse(d.entry_opens) - 120_000 && Number(ts) <= Date.parse(d.entry_closes) + 120_000, 'the agent signed outside the entry window');

    // The Fan Pass: issued by the organiser's registry, proved for a one-time challenge, delegated to this agent.
    const body = JSON.parse(e.request.body);
    need(Number(body.quantity) === Number(entry.quantity), `asked for ${body.quantity}, but the chain says ${entry.quantity}`);
    let fanId: string | undefined;
    try {
        const pass = readPresentation(body.fanPass, body.challenge, fanPassRegistry().cfg.index, FANPASS_TYPE, FAN_PASS_ENTRY_STATEMENTS);
        fanId = pass.revealed.fanId;
        need(pass.revealed.agentId === String(tokenId), 'the Fan Pass belongs to another agent');
        need(await proofHolds(body.fanPass, fanPassRegistry().cfg.index), 'the Fan Pass proof does not verify');
    } catch (x: any) {
        problems.push(`Fan Pass: ${x.message}`);
    }

    // The mandate: what the fan agreed to, anchored on chain from the fan's own account.
    const m = body.mandate;
    need(m && sha256Hex(JSON.stringify(m)) === body.mandateHash, 'the mandate does not match its hash');
    const st: any = await grpc().getBlockItemStatus(TransactionHash.fromHexString(String(body.consentTx)));
    const summary = JSON.stringify(st.outcome?.summary ?? {}, jsonReplacer);
    const anchored = Buffer.from(JSON.stringify({ fairseat: 'consent/v1', mandate: body.mandateHash })).toString('hex');
    need(st.status === 'finalized' && summary.includes(anchored) && isAlias(String(JSON.parse(summary).sender), e.agent.owner), "the fan's consent is not on chain from the agent's owner");
    need(m?.agentToken === tokenId && isAlias(String(m?.fan), e.agent.owner), 'the mandate is for another agent or fan');
    need(Date.parse(m?.expires) > Number(ts), 'the mandate had expired');
    need(Number(entry.quantity) <= Number(m?.maxTickets), 'more tickets than the fan allowed');
    need(m?.events?.includes('*') || m?.events?.includes(terms.event.id), 'the mandate does not cover this event');
    return { problems, fanId, agent: tokenId };
}

async function check(file: string) {
    const f = JSON.parse(fs.readFileSync(file, 'utf8')) as AuditFile;
    if (f.contract !== drops.address.index.toString()) throw new Error(`the file is about contract ${f.contract}, not ${drops.address.index}`);
    const d: any = await drops.drop(f.dropId);
    const terms = await (await fetch(d.terms_url)).text();
    if (sha256Hex(terms) !== d.terms_hash) throw new Error('the published terms do not hash to the terms hash on chain');
    const byHash = new Map(f.records.map((r) => [r.proofHash, r.evidence]));
    const fans = new Map<string, number>();
    let bad = 0;
    const seen = new Set<string>();
    for (let from = 0; from < Number(d.entry_count); from += 1_000) {
        for (const listed of (await drops.entries(f.dropId, from, 1_000)) as any[]) {
            const n = Number(listed.index);
            const entry: any = await drops.entry(f.dropId, listed.drop_key);
            const text = byHash.get(entry.proof_hash);
            let r: Awaited<ReturnType<typeof examine>> = { problems: ['no evidence for this entry'] };
            if (text !== undefined) {
                seen.add(entry.proof_hash);
                r = evidenceHash(text) === entry.proof_hash ? await examine(d, entry, text, f.seller, f.dropId, JSON.parse(terms)).catch((e) => ({ problems: [`could not be checked: ${e.message}`] })) : { problems: ['the evidence does not hash to the proof hash on chain'] };
            }
            if (r.fanId) {
                if (fans.has(r.fanId)) r.problems.push(`the same fan already has entry ${fans.get(r.fanId)}`);
                else fans.set(r.fanId, n);
            }
            if (r.problems.length) bad++;
            console.log(r.problems.length ? `FAIL  entry ${n}: ${r.problems.join('; ')}` : `ok    entry ${n}: agent ${r.agent}, ${entry.quantity} ticket(s), signature, Fan Pass, mandate and consent all check out`);
        }
    }
    const extra = f.records.filter((r) => !seen.has(r.proofHash)).length;
    if (extra) console.log(`note  ${extra} record(s) in the file match no entry on chain (for example an entry the contract refused)`);
    console.log(`\n${Number(d.entry_count) - bad}/${d.entry_count} entries of drop ${f.dropId} hold up, from ${fans.size} different fan(s)`);
    if (bad) process.exitCode = 1;
}

const [cmd, a, b] = process.argv.slice(2);
const run = async () => {
    if (cmd === 'keygen') return keygen();
    if (cmd === 'open' && a) return open(a, b);
    if (cmd === 'check' && a) return check(a);
    throw new Error('usage: audit.ts keygen | open <dropId> [file] | check <file>');
};
run().then(
    () => process.exit(),
    (e) => {
        console.error('ERROR:', e?.message ?? e);
        process.exit(1);
    },
);
