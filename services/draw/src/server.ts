// Fairseat draw service. Before a drop opens it creates a 32-byte secret and gives out only sha256(secret), which the
// organiser anchors in createDrop. After entries close it reveals the secret together with the hash of the first finalized
// block after the close, and the contract ranks every entry by sha256(seed || drop key). Anyone can recompute the result.
// It never seeds from the leadership election nonce, which is known in advance.
// It also keeps drawn drops moving: once a winner's buy window has passed, it lapses the unbought seats (anyone may), so they
// go to the next fans in draw order; and if a reveal ever failed for an hour, it voids the drop so every refund is owed.
import crypto from 'node:crypto';
import { explorer, grpc, isAlias, withNodeRetry } from '@fairseat/core/chain';
import { signerFor } from '@fairseat/core/tx';
import { firstFinalizedBlockAfter } from '@fairseat/core/draw';

import { DropsClient, MAX_DRAW_PAGE, REVEAL_WINDOW_MS } from '@fairseat/core/drops';
import { createApp, errorHandler, openDb, Refusal } from '@fairseat/core/service';

const PORT = Number(process.env.DRAW_PORT ?? 7103);
// Operator keys this service may reveal with; each drop is revealed with the key of its own operator.
const ROLES = (process.env.FAIRSEAT_DRAW_ROLES ?? process.env.FAIRSEAT_DRAW_ROLE ?? 'box_office').split(',').map((r) => r.trim()).filter(Boolean);
const TICK_MS = Number(process.env.DRAW_TICK_MS ?? 15_000);
const ORGANISER = process.env.FAIRSEAT_ORGANISER_ADDRESS ?? (() => {
    try {
        return signerFor('organiser').address.address;
    } catch {
        return '';
    }
})();
const drops = new DropsClient();
// One database per contract instance: drop ids restart at 0 in a new instance.
const db = openDb(`draw-c${drops.address.index}`);
db.exec(`CREATE TABLE IF NOT EXISTS commitments (commitment TEXT PRIMARY KEY, secret TEXT NOT NULL, drop_id TEXT,
    created_at TEXT NOT NULL, block_hash TEXT, block_height TEXT, reveal_tx TEXT, error TEXT)`);

const WEB_URL = process.env.FAIRSEAT_WEB_URL ?? 'http://localhost:5173';
const app = createApp([WEB_URL, ...(process.env.FAIRSEAT_CORS ?? '').split(',').filter(Boolean)]);
app.get('/health', (_q, r) => r.json({ ok: true, service: 'draw' }));

// A commitment that no drop anchored within a day is never revealed; prune it so open requests cannot grow the table.
setInterval(() => void db.prepare('DELETE FROM commitments WHERE drop_id IS NULL AND created_at < ?').run(new Date(Date.now() - 24 * 3_600_000).toISOString()), 3_600_000).unref();

app.post('/commitments', (_req, res) => {
    const secret = crypto.randomBytes(32).toString('hex');
    const commitment = crypto.createHash('sha256').update(Buffer.from(secret, 'hex')).digest('hex');
    db.prepare('INSERT INTO commitments (commitment, secret, created_at) VALUES (?, ?, ?)').run(commitment, secret, new Date().toISOString());
    res.status(201).json({ commitment });
});

// Bind a commitment to the drop that anchored it; checked against the chain.
app.post('/commitments/:commitment/drop', async (req, res) => {
    const row = db.prepare('SELECT * FROM commitments WHERE commitment = ?').get(req.params.commitment) as any;
    if (!row) throw new Refusal('UNKNOWN_COMMITMENT', 'no such commitment', 404);
    const dropId = String(req.body?.dropId ?? '');
    const d: any = await drops.drop(dropId);
    if (d.draw_commitment !== row.commitment) throw new Refusal('COMMITMENT_MISMATCH', 'the drop anchored a different commitment');
    // Only drops of the organiser this service works for: it pays for their reveals with the sellers' wallets.
    if (ORGANISER && !isAlias(String(d.organiser), ORGANISER)) throw new Refusal('NOT_OUR_ORGANISER', 'the drop was not created by the organiser this draw service works for', 403);
    db.prepare('UPDATE commitments SET drop_id = ? WHERE commitment = ?').run(dropId, row.commitment);
    res.json({ dropId, commitment: row.commitment });
});

app.get('/drops/:id', (req, res) => {
    const row = db.prepare('SELECT commitment, drop_id, block_hash, block_height, reveal_tx, error FROM commitments WHERE drop_id = ?').get(req.params.id) as any;
    if (!row) throw new Refusal('UNKNOWN_DROP', 'no commitment for this drop', 404);
    res.json({ ...row, revealTx: /^[0-9a-f]{64}$/.test(row.reveal_tx ?? '') ? explorer.tx(row.reveal_tx) : null });
});

const statusOf = (d: any) => Object.keys(d.status ?? {})[0] ?? String(d.status);
const operatorRole = (d: any) => {
    const role = ROLES.find((r) => isAlias(signerFor(r).address.address, d.operator));
    if (!role) throw new Error(`no key for operator ${d.operator}`);
    return role;
};

/** Lapses every entry of a drawn drop whose buy window has passed with seats unbought and no live reservation. */
// Lapses cost the operator a transaction each, so they are budgeted: at most LAPSES_PER_HOUR per drop, and none while the
// operator wallet is below LAPSE_FLOOR_CCD (the seller needs that for entries, purchases and the door). Anyone may lapse,
// so a fan whose seat is held by a winner who will not buy can still send it themselves.
const LAPSES_PER_HOUR = Number(process.env.FAIRSEAT_LAPSES_PER_HOUR ?? 20);
const LAPSE_FLOOR_CCD = Number(process.env.FAIRSEAT_LAPSE_FLOOR_CCD ?? 500);
const lapseLog = new Map<string, number[]>();
async function operatorCcd(d: any) {
    return Number((await withNodeRetry(() => grpc().getAccountInfo(signerFor(operatorRole(d)).address))).accountAmount.microCcdAmount) / 1e6;
}

async function lapseDue(dropId: string, d: any) {
    if (Date.now() >= Date.parse(d.event_ends)) return;
    const recent = (lapseLog.get(dropId) ?? []).filter((t) => Date.now() - t < 3_600_000);
    lapseLog.set(dropId, recent);
    for (let from = 0; from < Number(d.entry_count); from += 100) {
        const order: any[] = await drops.drawOrder(dropId, from, 100);
        for (const o of order) {
            const buyBy = o.buy_by?.Some?.[0] ?? (typeof o.buy_by === 'string' ? o.buy_by : undefined);
            if (!buyBy || Date.now() < Date.parse(buyBy) || Number(o.allocated) <= Number(o.bought)) continue;
            const entry: any = await drops.entry(dropId, o.drop_key);
            const openId = entry.open_reservation?.Some?.[0];
            if (openId !== undefined) {
                const r: any = await drops.reservation(openId);
                if (Date.now() < Date.parse(r.expires)) continue; // the fan is paying right now
            }
            const seats = Number(o.allocated) - Number(o.bought);
            if (recent.length >= LAPSES_PER_HOUR) return console.warn(`drop ${dropId}: lapse budget of ${LAPSES_PER_HOUR} an hour used; the rest waits`);
            const ccd = await operatorCcd(d);
            if (ccd < LAPSE_FLOOR_CCD) return console.warn(`drop ${dropId}: operator wallet at ${ccd} CCD, below the ${LAPSE_FLOOR_CCD} CCD lapse floor; not lapsing`);
            recent.push(Date.now());
            const tx = await drops.lapse(operatorRole(d), { drop_id: dropId, drop_key: o.drop_key }, seats);
            console.log(`drop ${dropId}: rank ${o.rank} did not buy in time; ${seats} seat(s) lapsed to the next fans ${tx.url}`);
        }
    }
}

/**
 * Ranks a revealed drop in pages (contract version 3). The entries come from the contract's own `entries` view, are sorted by
 * (sha256(seed || drop key), index) exactly as the contract orders them, and are sent from the drop's `ranked` count on, so
 * an interrupted run resumes where the chain says it stopped. A page that skipped an entry would strand the draw, so the
 * full sorted list is always rebuilt from the chain, never from this service's memory.
 */
async function rankInPages(dropId: string, d: any) {
    const seed = String((d.draw?.Some?.[0] ?? d.draw)?.seed ?? '');
    const total = Number(d.entry_count);
    const all: { index: number; key: string }[] = [];
    for (let from = 0; from < total; from += 1_000) {
        for (const e of (await drops.entries(dropId, from, 1_000)) as any[]) all.push({ index: Number(e.index), key: String(e.drop_key) });
    }
    if (all.length !== total) throw new Error(`read ${all.length} entries, the drop has ${total}`);
    const score = (k: string) => crypto.createHash('sha256').update(Buffer.concat([Buffer.from(seed, 'hex'), Buffer.from(k, 'hex')])).digest('hex');
    const sorted = all.map((e) => ({ ...e, score: score(e.key) })).sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : a.index - b.index));
    let ranked = Number(d.ranked ?? 0);
    while (ranked < total) {
        const page = sorted.slice(ranked, ranked + MAX_DRAW_PAGE).map((e) => e.key);
        const tx = await drops.drawPage(operatorRole(d), { drop_id: dropId, drop_keys: page });
        ranked += page.length;
        console.log(`drop ${dropId}: ranked ${ranked}/${total} ${tx.url}`);
    }
}

// When a drop next needs a look. The public node limits how fast we may read, so finished drops are left alone, open ones wait
// for their close, and drawn ones are checked for lapses twice a minute.
const nextLook = new Map<string, number>();
const LAPSE_CHECK_MS = 30_000;
const RECHECK_OPEN_MS = 10 * 60_000; // an open drop's times never change; this only notices a cancellation
const isDue = (r: { drop_id: string }) => Date.now() >= (nextLook.get(r.drop_id) ?? 0);

async function tick() {
    // Revealed drops: finish the ranking; drawn drops: lapse unbought allocations whose buy window has passed.
    const drawn = db.prepare('SELECT drop_id FROM commitments WHERE drop_id IS NOT NULL AND reveal_tx IS NOT NULL').all() as any[];
    for (const row of drawn.filter(isDue)) {
        try {
            const d: any = await drops.drop(row.drop_id);
            if (statusOf(d) === 'Drawing') await rankInPages(row.drop_id, d);
            else {
                if (statusOf(d) === 'Drawn') await lapseDue(row.drop_id, d);
                const over = statusOf(d) === 'Cancelled' || Date.now() >= Date.parse(d.event_ends);
                nextLook.set(row.drop_id, over ? Infinity : Date.now() + LAPSE_CHECK_MS);
            }
        } catch (e: any) {
            console.error(`drop ${row.drop_id}: lapse failed: ${e?.message ?? e}`);
        }
    }
    const pending = db.prepare('SELECT * FROM commitments WHERE drop_id IS NOT NULL AND reveal_tx IS NULL').all() as any[];
    for (const row of pending.filter(isDue)) {
        try {
            const d: any = await drops.drop(row.drop_id);
            // Revealed on chain but not recorded here (the service stopped between the transaction and the write): carry on
            // with the ranking from the chain's own state, and mark the drop revealed.
            if (statusOf(d) === 'Drawing') {
                db.prepare("UPDATE commitments SET reveal_tx = COALESCE(reveal_tx, 'recovered') WHERE commitment = ?").run(row.commitment);
                await rankInPages(row.drop_id, d);
                continue;
            }
            if (statusOf(d) !== 'Open') {
                if (statusOf(d) === 'Cancelled') nextLook.set(row.drop_id, Infinity);
                continue;
            }
            const closes = Date.parse(d.entry_closes);
            if (Date.now() < closes) {
                nextLook.set(row.drop_id, Math.min(closes, Date.now() + RECHECK_OPEN_MS));
                continue;
            }
            if (Date.now() >= closes + REVEAL_WINDOW_MS) {
                // Too late to reveal: void it on chain (anyone may), which cancels the drop and owes every refund.
                const tx = await drops.voidUnrevealed(operatorRole(d), row.drop_id, Number(d.valid_tickets ?? 0));
                db.prepare('UPDATE commitments SET error = ? WHERE commitment = ?').run(`voided: not revealed within an hour ${tx.url}`, row.commitment);
                db.prepare('UPDATE commitments SET reveal_tx = ? WHERE commitment = ?').run('void', row.commitment);
                console.log(`drop ${row.drop_id}: not revealed in time, voided ${tx.url}`);
                continue;
            }
            const block = await firstFinalizedBlockAfter(closes);
            if (!block) continue; // not finalized yet; try next tick
            const tx = await drops.draw(operatorRole(d), { drop_id: row.drop_id, secret: row.secret, block_hash: block.hash });
            db.prepare('UPDATE commitments SET block_hash = ?, block_height = ?, reveal_tx = ?, error = NULL WHERE commitment = ?').run(
                block.hash,
                block.height.toString(),
                tx.hash,
                row.commitment,
            );
            console.log(`drop ${row.drop_id}: revealed with block ${block.height} (${block.hash.slice(0, 12)}...) ${tx.url}`);
            const revealed: any = await drops.drop(row.drop_id);
            if (statusOf(revealed) === 'Drawing') await rankInPages(row.drop_id, revealed);
        } catch (e: any) {
            db.prepare('UPDATE commitments SET error = ? WHERE commitment = ?').run(String(e?.message ?? e).slice(0, 500), row.commitment);
            console.error(`drop ${row.drop_id}: draw failed: ${e?.message ?? e}`);
        }
    }
}

app.use(errorHandler('draw'));
app.listen(PORT, () => console.log(`draw service on http://localhost:${PORT} (reveals as ${ROLES.join(', ')})`));
// One round at a time: a reveal waits for finalization, and an overlapping round would try the same drop again.
let running = false;
setInterval(() => {
    if (running) return;
    running = true;
    void tick().finally(() => {
        running = false;
    });
}, TICK_MS);
