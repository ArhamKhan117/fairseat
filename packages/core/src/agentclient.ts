// Client side of agent identity: every request an agent sends carries a signature by its registered agentWallet.
import { AGENT_HEADER, agentAuthHeader } from './agentauth.js';

export type SignedFetch = (url: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<Response>;

/** A fetch that signs method, host, path (with query) and the exact JSON body as agent `tokenId`, using `role`'s account key. */
export function signedFetch(role: string, tokenId: number, base?: typeof fetch): SignedFetch {
    const f = base ?? fetch;
    return async (url, init = {}) => {
        const method = (init.method ?? (init.body === undefined ? 'GET' : 'POST')).toUpperCase();
        const body = init.body === undefined ? '' : JSON.stringify(init.body);
        const u = new URL(url);
        const header = await agentAuthHeader(role, tokenId, method, u.host, u.pathname + u.search, body);
        return f(url, {
            method,
            body: body || undefined,
            headers: { ...(body ? { 'content-type': 'application/json' } : {}), [AGENT_HEADER]: header, ...(init.headers ?? {}) },
        });
    };
}

/** Reads a JSON response and throws its reason code on failure. */
export async function json<T = any>(r: Response): Promise<T> {
    const text = await r.text();
    const body = text ? JSON.parse(text) : {};
    if (!r.ok && r.status !== 202) {
        const err: any = new Error(`${body.error ?? r.status}: ${body.message ?? text}`);
        err.code = body.error;
        err.status = r.status;
        throw err;
    }
    return body as T;
}
