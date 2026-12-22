// The door: staff access for one event, tickets shown on phones, and admissions.
// - The organiser signs once with their account to open a short session, then invites staff by name; each invitation is an
//   access code for one event, kept here only as a hash, that expires with the event and can be withdrawn at any time.
// - A fan's agent signs with the ticket's holder key to name the phone that may show the ticket; the latest phone counts.
// - A scan is decided here at once and recorded on chain right after, so a queue never waits for a block. One row per ticket
//   makes a second scan fail even while the first admission is still on its way to the chain.
import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Express, Request } from 'express';
import { AccountAddress, verifyMessageSignature } from '@concordium/web-sdk';
import { explorer, grpc, sleep, withNodeRetry } from '@fairseat/core/chain';
import { ContractRejected } from '@fairseat/core/contract';
import { checkPass, organiserSessionMessage, parsePass, phoneTicketMessage, verifyText } from '@fairseat/core/doorpass';
import type { DropsClient } from '@fairseat/core/drops';
import { checkPresentation, doorStatements, PresentationRefused } from '@fairseat/core/presentations';
import { Recent } from '@fairseat/core/recent';
import { Refusal } from '@fairseat/core/service';
import { TICKET_TYPE } from '@fairseat/core/drops';

type Terms = { event: { id: string; name: string; venue: string; starts: string; ends: string }; tier: string };
type Deps = {
    db: DatabaseSync;
    drops: DropsClient;
    operator: string;
    publicUrl: string;
    organiser: string;
    termsOf: (dropId: string) => Terms;
    takeChallenge: (challenge: string, purpose: string, dropId?: string) => void;
};
export type Staff = { id: string; event_id: string; label: string; expires_at: number };

const SESSION_MS = 30 * 60_000;
const SIGNED_WITHIN_MS = 5 * 60_000;
const RECORDING_AT_ONCE = 8;
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const bearer = (req: Request) => req.header('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{20,100})$/)?.[1];
const key = (o: any) => Object.keys(o ?? {})[0];

export function createDoor({ db, drops, operator, publicUrl, organiser, termsOf, takeChallenge }: Deps) {
    const host = new URL(publicUrl).host.toLowerCase();
    const registry = drops.address.index.toString();
    db.exec(`
CREATE TABLE IF NOT EXISTS staff (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, label TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS phone_tickets (device TEXT PRIMARY KEY, holder TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS phone_tickets_holder ON phone_tickets (holder, ts);
CREATE TABLE IF NOT EXISTS admissions (holder TEXT PRIMARY KEY, drop_id TEXT NOT NULL, ticket_no TEXT NOT NULL, event_id TEXT NOT NULL,
    staff_id TEXT, gate TEXT NOT NULL, at INTEGER NOT NULL, tx TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS admissions_event ON admissions (event_id);
CREATE TABLE IF NOT EXISTS door_results (challenge TEXT PRIMARY KEY, result TEXT NOT NULL, at TEXT NOT NULL);
`);
    try {
        db.exec('ALTER TABLE challenges ADD COLUMN staff_id TEXT');
    } catch {
        // column already exists
    }

    /* ---------- Who may do what ---------- */

    const sessions = new Map<string, number>(); // hash of the session code -> expiry; memory only, so a restart signs everyone out
    const requireOrganiser = (req: Request) => {
        const code = bearer(req);
        const until = code ? sessions.get(hash(code)) : undefined;
        if (!until || until < Date.now()) throw new Refusal('ORGANISER_SIGN_IN', 'sign in with the organiser account first', 401);
    };
    const staffOf = (req: Request): Staff | undefined => {
        const code = bearer(req);
        const row = code ? (db.prepare('SELECT * FROM staff WHERE code_hash = ?').get(hash(code)) as any) : undefined;
        return row && !row.revoked_at && row.expires_at > Date.now() ? (row as Staff) : undefined;
    };
    const requireStaff = (req: Request): Staff => {
        const staff = staffOf(req);
        if (!staff) throw new Refusal('STAFF_ONLY', 'this needs a staff link from the organiser; the link may have expired or been withdrawn', 401);
        return staff;
    };
    const dropsOfEvent = (eventId: string) =>
        (db.prepare('SELECT id, terms FROM drops').all() as { id: string; terms: string }[]).map((r) => ({ id: r.id, terms: JSON.parse(r.terms) as Terms })).filter((d) => d.terms.event.id === eventId);

    /* ---------- Admission ---------- */

    const returning = new Set<string>(); // tickets whose return is on its way to the chain
    const admissionOf = (holder: string) => db.prepare('SELECT * FROM admissions WHERE holder = ?').get(holder) as any;
    const alreadyIn = (a: any): never => {
        throw new Refusal('ALREADY_ADMITTED', 'this ticket was already used', 409, { at: new Date(a.at).toISOString(), gate: a.gate });
    };

    /** Decides one ticket: valid on chain, for this event, not used before. Returns once it is safe to let the fan in. */
    async function admit(holder: string, staff: Staff) {
        const earlier = admissionOf(holder);
        if (earlier) alreadyIn(earlier);
        const ticket: any = await drops.ticket(holder).catch((e) => {
            if (e instanceof ContractRejected) throw new Refusal('UNKNOWN_TICKET', 'no such ticket in the drops contract', 404);
            throw e;
        });
        const dropId = String(ticket.drop_id);
        const terms = termsOf(dropId);
        if (terms.event.id !== staff.event_id) throw new Refusal('WRONG_EVENT', `this ticket is for ${terms.event.name}`, 409, { event: terms.event.name });
        const state = key(ticket.state);
        if (state === 'Admitted') throw new Refusal('ALREADY_ADMITTED', 'this ticket was already used', 409);
        if (state !== 'Valid' || returning.has(holder)) throw new Refusal('TICKET_NOT_VALID', 'this ticket was returned or cancelled', 409);
        if (Date.parse(terms.event.ends) <= Date.now()) throw new Refusal('EVENT_ENDED', 'this event is over', 409);
        const ticketNo = `${dropId}-${ticket.ticket_no}`;
        // The row is written in one step: of two scans at two gates, exactly one gets it.
        const added = db
            .prepare('INSERT OR IGNORE INTO admissions (holder, drop_id, ticket_no, event_id, staff_id, gate, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(holder, dropId, ticketNo, terms.event.id, staff.id, staff.label, Date.now());
        if (Number(added.changes) !== 1) alreadyIn(admissionOf(holder));
        return { event: terms.event.name, tier: terms.tier, ticketNo };
    }

    const recording = new Map<string, Promise<string | undefined>>();
    /** Records one admission on chain and keeps trying through node trouble; returns the transaction, or undefined when the chain refused. */
    function record(holder: string): Promise<string | undefined> {
        const running = recording.get(holder);
        if (running) return running;
        const job = (async () => {
            for (let attempt = 1; ; attempt++) {
                try {
                    const tx = await drops.admit(operator, holder);
                    db.prepare('UPDATE admissions SET tx = ?, error = NULL WHERE holder = ?').run(tx.hash, holder);
                    return tx.hash;
                } catch (e: any) {
                    if (e instanceof ContractRejected) {
                        // Landed earlier with its answer lost, or the ticket changed on chain after the scan.
                        const state = key(((await drops.ticket(holder).catch(() => undefined)) as any)?.state);
                        const note = state === 'Admitted' ? null : `not recorded: the ticket is ${state ?? 'unknown'} on chain`;
                        db.prepare('UPDATE admissions SET error = ?, tx = COALESCE(tx, ?) WHERE holder = ?').run(note, state === 'Admitted' ? 'recorded' : null, holder);
                        if (note) console.error(`[door] ${holder.slice(0, 12)}: ${note}`);
                        return undefined;
                    }
                    console.error(`[door] recording ${holder.slice(0, 12)} failed (attempt ${attempt}): ${e?.message ?? e}`);
                    await sleep(Math.min(60_000, 3_000 * attempt));
                }
            }
        })().finally(() => recording.delete(holder));
        recording.set(holder, job);
        return job;
    }
    /** Admissions not on chain yet, oldest first, a few at a time; also picks up what a restart left behind. */
    function drain() {
        const free = RECORDING_AT_ONCE - recording.size;
        if (free <= 0) return;
        const rows = db.prepare('SELECT holder FROM admissions WHERE tx IS NULL AND error IS NULL ORDER BY at LIMIT ?').all(RECORDING_AT_ONCE * 2) as { holder: string }[];
        for (const r of rows.filter((x) => !recording.has(x.holder)).slice(0, free)) void record(r.holder).then(drain);
    }

    const soldFor = new Recent(async (eventId) => {
        const chain: any[] = await Promise.all(dropsOfEvent(eventId).map((d) => drops.drop(d.id)));
        return chain.filter((d) => key(d.status) !== 'Cancelled').reduce((n, d) => n + Number(d.sold), 0);
    });
    async function stats(eventId: string) {
        const sold = await soldFor.glance(eventId, 15_000);
        const a = db.prepare('SELECT COUNT(*) AS n, SUM(tx IS NULL AND error IS NULL) AS waiting FROM admissions WHERE event_id = ?').get(eventId) as any;
        return { sold: Math.max(sold, Number(a.n)), admitted: Number(a.n), waiting: Number(a.waiting ?? 0) };
    }

    /* ---------- Routes ---------- */

    function mount(app: Express) {
        app.post('/organiser/session', async (req, res) => {
            const message = String(req.body?.message ?? '');
            const [, hosts = '', ts = ''] = message.split('|');
            const named = hosts.split(',');
            if (message !== organiserSessionMessage(named, Number(ts)) || !named.includes(host) || Math.abs(Date.now() - Number(ts)) > SIGNED_WITHIN_MS) {
                throw new Refusal('BAD_SIGN_IN', `sign "fairseat/organiser/v1|<seller hosts>|<unix ms>" naming ${host}, within five minutes`);
            }
            const info = await withNodeRetry(() => grpc().getAccountInfo(AccountAddress.fromBase58(organiser)));
            if (!(await verifyMessageSignature(message, req.body?.signature, info).catch(() => false))) throw new Refusal('NOT_THE_ORGANISER', 'the signature is not from the organiser account', 401);
            const code = crypto.randomBytes(32).toString('base64url');
            for (const [k, until] of sessions) if (until < Date.now()) sessions.delete(k);
            sessions.set(hash(code), Date.now() + SESSION_MS);
            res.status(201).json({ code, expires: new Date(Date.now() + SESSION_MS).toISOString() });
        });

        app.post('/staff', (req, res) => {
            requireOrganiser(req);
            const eventId = String(req.body?.eventId ?? '');
            const label = String(req.body?.label ?? '').trim();
            if (!/^[\p{L}\p{N}][\p{L}\p{N} .,'&/()-]{0,39}$/u.test(label)) throw new Refusal('BAD_LABEL', 'name the gate or person with 1 to 40 letters, digits or simple punctuation');
            const own = dropsOfEvent(eventId);
            if (!own.length) throw new Refusal('UNKNOWN_EVENT', 'no drop for this event is listed here', 404);
            if (db.prepare('SELECT 1 FROM staff WHERE event_id = ? AND label = ? AND revoked_at IS NULL').get(eventId, label)) throw new Refusal('LABEL_TAKEN', 'there is already a staff link with this name for this event', 409);
            const expires = Math.max(...own.map((d) => Date.parse(d.terms.event.ends)));
            if (expires <= Date.now()) throw new Refusal('EVENT_ENDED', 'this event is over', 409);
            const code = crypto.randomBytes(24).toString('base64url');
            const id = crypto.randomUUID();
            db.prepare('INSERT INTO staff (id, event_id, label, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, eventId, label, hash(code), Date.now(), expires);
            res.status(201).json({ id, eventId, label, code, expires: new Date(expires).toISOString() });
        });
        app.get('/staff', (req, res) => {
            requireOrganiser(req);
            const rows = db
                .prepare('SELECT s.*, (SELECT COUNT(*) FROM admissions a WHERE a.staff_id = s.id) AS admitted FROM staff s WHERE s.revoked_at IS NULL AND s.expires_at > ? ORDER BY s.created_at DESC')
                .all(Date.now()) as any[];
            res.json(rows.map((r) => ({ id: r.id, eventId: r.event_id, label: r.label, created: new Date(r.created_at).toISOString(), expires: new Date(r.expires_at).toISOString(), admitted: Number(r.admitted) })));
        });
        app.post('/staff/:id/revoke', (req, res) => {
            requireOrganiser(req);
            const done = db.prepare('UPDATE staff SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), req.params.id);
            if (Number(done.changes) !== 1) throw new Refusal('UNKNOWN_STAFF', 'no such staff link, or it was already withdrawn', 404);
            res.json({ revoked: req.params.id });
        });

        // The agent names the phone that may show a ticket, signed with the ticket's holder key.
        app.post('/tickets/:holder/phone', async (req, res) => {
            const holder = req.params.holder;
            const device = String(req.body?.device ?? '');
            const ts = Number(req.body?.ts);
            if (!/^[0-9a-f]{64}$/.test(holder) || !/^[0-9a-f]{64}$/.test(device)) throw new Refusal('BAD_PHONE_KEY', 'holder and device must be 64 hex characters');
            if (!Number.isInteger(ts) || Math.abs(Date.now() - ts) > SIGNED_WITHIN_MS) throw new Refusal('EXPIRED_SIGNATURE', 'sign the request again', 401);
            if (!verifyText(holder, phoneTicketMessage(registry, host, holder, device, ts), String(req.body?.signature ?? ''))) throw new Refusal('BAD_SIGNATURE', "the signature is not from this ticket's holder key", 401);
            const own = db.prepare('SELECT drop_id, ticket_no FROM tickets WHERE holder_key = ?').get(holder) as any;
            if (!own) throw new Refusal('UNKNOWN_TICKET', 'this seller did not issue that ticket', 404);
            if (admissionOf(holder)) throw new Refusal('ALREADY_ADMITTED', 'this ticket was already used', 409);
            const state = key(((await drops.ticket(holder)) as any).state);
            if (state !== 'Valid') throw new Refusal('TICKET_NOT_VALID', `this ticket is ${String(state).toLowerCase()}`, 409);
            const last = db.prepare('SELECT MAX(ts) AS ts FROM phone_tickets WHERE holder = ?').get(holder) as any;
            if (Number(last?.ts ?? 0) >= ts) throw new Refusal('STALE_PHONE_REQUEST', 'a newer phone was already named for this ticket', 409);
            db.prepare('INSERT INTO phone_tickets (device, holder, ts) VALUES (?, ?, ?)').run(device, holder, ts);
            res.status(201).json({ ticketNo: `${own.drop_id}-${own.ticket_no}` });
        });

        const phoneTicket = (device: string) => {
            const row = db.prepare('SELECT device, holder FROM phone_tickets WHERE device = ?').get(device) as any;
            if (!row) throw new Refusal('UNKNOWN_PHONE_TICKET', 'this phone ticket is not known here; ask your agent for a new code', 404);
            const newest = db.prepare('SELECT device FROM phone_tickets WHERE holder = ? ORDER BY ts DESC LIMIT 1').get(row.holder) as any;
            if (newest.device !== device) throw new Refusal('PHONE_REPLACED', 'this ticket was moved to another phone', 410);
            return row.holder as string;
        };

        // Every open ticket asks for its state every few seconds, so a queue of fans must not become a queue at the node.
        // An admission shows at once (it is in our own records); a return or a cancelled drop shows within a minute.
        const ticketState = new Recent(async (holder) => key(((await drops.ticket(holder)) as any).state));
        // What a phone shows about its own ticket. The phone's public key is only in the pass it shows at the door.
        app.get('/phone/:device', async (req, res) => {
            const holder = phoneTicket(req.params.device);
            const t = db.prepare('SELECT drop_id, ticket_no FROM tickets WHERE holder_key = ?').get(holder) as any;
            const terms = termsOf(t.drop_id);
            const a = admissionOf(holder);
            const state = a ? 'Admitted' : await ticketState.glance(holder, 60_000);
            res.json({ registry, dropId: t.drop_id, ticketNo: `${t.drop_id}-${t.ticket_no}`, tier: terms.tier, event: terms.event, state, admittedAt: a ? new Date(a.at).toISOString() : null });
        });

        app.get('/door/event', async (req, res) => {
            const staff = requireStaff(req);
            const own = dropsOfEvent(staff.event_id);
            res.json({ event: own[0]?.terms.event ?? null, drops: own.map((d) => d.id), gate: staff.label, expires: new Date(staff.expires_at).toISOString(), ...(await stats(staff.event_id)) });
        });

        app.post('/door/scan', async (req, res) => {
            const staff = requireStaff(req);
            const pass = parsePass(String(req.body?.pass ?? ''));
            if (!pass) throw new Refusal('NOT_A_TICKET', 'this code is not a Fairseat ticket');
            const checked = checkPass(pass, registry);
            if (checked === 'invalid') throw new Refusal('PASS_INVALID', 'the signature on this pass is wrong', 403);
            if (checked === 'expired') throw new Refusal('PASS_EXPIRED', 'this code is out of date; it must come live from the fan\'s phone', 403);
            const holder = phoneTicket(pass.device);
            const t = await admit(holder, staff);
            drain();
            res.json({ admitted: true, ...t });
        });

        // The other way in: the fan's agent or wallet proves the ticket credential itself, for a challenge a staffed door shows.
        const saveDoorResult = (challenge: string, result: unknown) =>
            db.prepare('INSERT OR REPLACE INTO door_results (challenge, result, at) VALUES (?, ?, ?)').run(challenge, JSON.stringify(result), new Date().toISOString());
        app.post('/door/verify', async (req, res) => {
            const { challenge, presentation, dropId } = req.body ?? {};
            const terms = termsOf(String(dropId));
            takeChallenge(String(challenge), 'door', String(dropId));
            try {
                const row = db.prepare('SELECT s.* FROM challenges c JOIN staff s ON s.id = c.staff_id WHERE c.challenge = ?').get(String(challenge)) as any;
                if (!row || row.revoked_at) throw new Refusal('STAFF_ONLY', 'this challenge does not come from a staffed door', 401);
                let checked;
                try {
                    checked = await checkPresentation(String(presentation), String(challenge), drops.address.index, TICKET_TYPE, doorStatements(terms.event.id));
                } catch (e) {
                    if (e instanceof PresentationRefused) {
                        const code = e.code === 'CREDENTIAL_NOT_ACTIVE' ? 'TICKET_NOT_VALID' : `TICKET_${e.code}`;
                        throw new Refusal(code, code === 'TICKET_NOT_VALID' ? 'this ticket was already used, returned or cancelled' : e.message, 403);
                    }
                    throw e;
                }
                const t = await admit(checked.holderKey, row as Staff);
                const tx = await record(checked.holderKey);
                const result = { admitted: true, ...t, tx: tx ? explorer.tx(tx) : null };
                saveDoorResult(String(challenge), result);
                res.json(result);
            } catch (e: any) {
                saveDoorResult(String(challenge), { admitted: false, error: e?.code ?? 'INTERNAL', message: e?.message ?? String(e) });
                throw e;
            }
        });
        // The door screen polls this, so it learns the result even when the fan's agent submits its proof directly.
        app.get('/door/results/:challenge', (req, res) => {
            const row = db.prepare('SELECT result FROM door_results WHERE challenge = ?').get(req.params.challenge) as { result: string } | undefined;
            if (!row) return res.status(202).json({ pending: true });
            res.json(JSON.parse(row.result));
        });

        drain();
        setInterval(drain, 30_000).unref();
    }

    return {
        mount,
        requireStaff,
        /** Valid staff requests get their own budget, so a whole venue behind one address is not taken for a flood. */
        isStaff: (req: Request) => !!staffOf(req),
        isAdmitted: (holder: string) => !!admissionOf(holder),
        returning,
    };
}
