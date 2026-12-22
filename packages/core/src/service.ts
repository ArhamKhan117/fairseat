// Shared service plumbing: SQLite files under FAIRSEAT_DATA, reason-coded HTTP errors, CORS and raw-body capture
// (agent signatures cover the exact request body).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { AgentAuthError, type AgentRecord, setNonceStore, verifyAgentRequest, AGENT_HEADER } from './agentauth.js';
import { isTransient, REPO_ROOT } from './chain.js';
import { ContractRejected } from './contract.js';

export const DATA_DIR = process.env.FAIRSEAT_DATA ?? path.join(REPO_ROOT, 'internal', 'data');

export function openDb(name: string) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const db = new DatabaseSync(path.join(DATA_DIR, `${name}.db`));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    return db;
}

/** An error with a stable reason code, returned to clients as `{ error, message }`. */
export class Refusal extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly status = 400,
        readonly details?: unknown,
    ) {
        super(message);
    }
}

/** Keeps used agent-signature nonces in this service's database, so a restart does not reopen a replay window. */
export function persistAgentNonces(db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS agent_nonces (key TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    setNonceStore({
        seen: (key) => !!db.prepare('SELECT 1 FROM agent_nonces WHERE key = ?').get(key),
        add: (key, at) => void db.prepare('INSERT OR IGNORE INTO agent_nonces (key, at) VALUES (?, ?)').run(key, at),
        prune: (before) => void db.prepare('DELETE FROM agent_nonces WHERE at < ?').run(before),
    });
}

/**
 * A per-client request budget (fixed one-minute windows, keyed by the client address Caddy forwards). Writes that cost the
 * operator a transaction are guarded again by their own route checks; this only stops floods.
 */
export function rateLimit(perMinute: number, writesPerMinute = Math.ceil(perMinute / 4), trusted?: (req: Request) => boolean) {
    const windows = new Map<string, { start: number; all: number; writes: number }>();
    return (req: Request, res: Response, next: NextFunction) => {
        if (trusted?.(req)) return next();
        const ip = req.ip ?? '?'; // with 'trust proxy' set to private ranges, this is the client address Caddy saw
        const now = Date.now();
        let w = windows.get(ip);
        if (!w || now - w.start >= 60_000) {
            w = { start: now, all: 0, writes: 0 };
            windows.set(ip, w);
            if (windows.size > 10_000) for (const [k, v] of windows) if (now - v.start >= 60_000) windows.delete(k);
        }
        const write = req.method === 'POST';
        w.all += 1;
        if (write) w.writes += 1;
        if (w.all > perMinute || (write && w.writes > writesPerMinute)) {
            res.setHeader('Retry-After', String(Math.ceil((w.start + 60_000 - now) / 1000)));
            return res.status(429).json({ error: 'RATE_LIMITED', message: 'too many requests; try again in a minute' });
        }
        next();
    };
}

export function createApp(allowedOrigins: string[] = [], opts: { perMinute?: number; writesPerMinute?: number; trusted?: (req: Request) => boolean } = {}) {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 'loopback, uniquelocal');
    app.use(rateLimit(opts.perMinute ?? Number(process.env.FAIRSEAT_RATE_PER_MINUTE ?? 600), opts.writesPerMinute ?? Number(process.env.FAIRSEAT_WRITES_PER_MINUTE ?? 120), opts.trusted));
    app.use(
        express.json({
            limit: '2mb',
            verify: (req, _res, buf) => {
                (req as any).rawBody = buf.toString('utf8');
            },
        }),
    );
    app.use((req, res, next) => {
        const origin = req.header('origin');
        if (origin && (allowedOrigins.includes('*') || allowedOrigins.includes(origin))) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
            res.setHeader('Access-Control-Allow-Headers', `content-type, authorization, ${AGENT_HEADER}, payment-signature, x-payment`);
            res.setHeader('Access-Control-Expose-Headers', 'payment-required, payment-response');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        }
        if (req.method === 'OPTIONS') return res.status(204).end();
        next();
    });
    return app;
}

/**
 * The registered agent that signed this request (see `@fairseat/core/agentauth`). `publicUrl` is this service's own public
 * address: the signature must name its host, so a request signed for another service (same path) is refused here.
 */
export async function requireAgent(req: Request, publicUrl: string): Promise<AgentRecord> {
    return verifyAgentRequest(req.header(AGENT_HEADER), req.method, new URL(publicUrl).host, req.originalUrl, (req as any).rawBody ?? '');
}

export function errorHandler(service: string) {
    return (err: any, _req: Request, res: Response, _next: NextFunction) => {
        if (err instanceof Refusal) return res.status(err.status).json({ error: err.code, message: err.message, details: err.details });
        if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'BAD_JSON', message: 'the request body is not valid JSON' });
        if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'TOO_LARGE', message: 'the request body is too large' });
        if (err instanceof AgentAuthError) return res.status(401).json({ error: err.code, message: err.message });
        if (err instanceof ContractRejected) return res.status(409).json({ error: 'CONTRACT_REJECTED', message: err.message, details: err.reason });
        // The public node was busy through every retry: nothing is wrong with the request, so say when to come back.
        if (isTransient(err)) {
            console.error(`[${service}] node busy: ${err.message}`);
            res.setHeader('Retry-After', '15');
            return res.status(503).json({ error: 'BUSY', message: 'the Concordium node is busy right now; try again in a moment' });
        }
        console.error(`[${service}]`, err?.stack ?? err);
        res.status(500).json({ error: 'INTERNAL', message: String(err?.message ?? err) });
    };
}
