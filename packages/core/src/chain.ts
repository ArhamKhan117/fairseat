// Shared testnet constants and clients for Fairseat scripts.
// Everything here is testnet only. Mainnet endpoints are deliberately absent.
import { AccountAddress } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { credentials } from '@grpc/grpc-js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const NETWORK = 'Testnet' as const;
export const GRPC_HOST = 'grpc.testnet.concordium.com';
export const GRPC_PORT = 20000;
export const WALLET_PROXY = 'https://wallet-proxy.testnet.concordium.com';
export const GENESIS_HASH = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
export const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
export const EXPLORER = 'https://ccdexplorer.io/testnet';
export const SITE = 'https://fairseat-indol.vercel.app';

// packages/core/src -> repository root; FAIRSEAT_ROOT overrides it in deployed services.
export const REPO_ROOT = process.env.FAIRSEAT_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const KEYS_DIR = path.join(REPO_ROOT, 'internal', 'keys');

let client: ConcordiumGRPCNodeClient | undefined;
export function grpc(): ConcordiumGRPCNodeClient {
    // Keepalive stops idle connections from being reset under long-running services; the retry policy re-sends calls
    // that fail with UNAVAILABLE (a reset connection). Re-sending a signed transaction is safe: same bytes, same hash.
    client ??= new ConcordiumGRPCNodeClient(GRPC_HOST, GRPC_PORT, credentials.createSsl(), {
        timeout: 30_000,
        clientOptions: {
            'grpc.keepalive_time_ms': 30_000,
            'grpc.keepalive_timeout_ms': 10_000,
            'grpc.keepalive_permit_without_calls': 1,
            'grpc.enable_retries': 1,
            'grpc.service_config': JSON.stringify({
                methodConfig: [
                    {
                        name: [{}],
                        // UNAVAILABLE also covers the public node's rate limit (HTTP 429), so back off generously.
                        retryPolicy: { maxAttempts: 5, initialBackoff: '1s', maxBackoff: '10s', backoffMultiplier: 2, retryableStatusCodes: ['UNAVAILABLE'] },
                    },
                ],
            }),
        },
    });
    return client;
}

export const explorer = {
    tx: (hash: string) => `${EXPLORER}/transaction/${hash}`,
    account: (addr: string) => `${EXPLORER}/account/${addr}`,
    instance: (index: bigint | number, sub: bigint | number = 0) => `${EXPLORER}/instance/${index}/${sub}`,
    module: (ref: string) => `${EXPLORER}/module/${ref}`,
};

export async function ipInfos(): Promise<any[]> {
    const r = await fetch(`${WALLET_PROXY}/v2/ip_info`);
    if (!r.ok) throw new Error(`ip_info ${r.status}`);
    return r.json();
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True for the public node's transient failures (a reset connection, HTTP 502 or 429), which gRPC reports as UNAVAILABLE. */
export const isTransient = (e: any) => e?.code === 'UNAVAILABLE' || /HTTP status code (502|503|504|429)|ECONNRESET/.test(String(e?.message ?? ''));

/**
 * Runs a read against the node again when it fails transiently, beyond gRPC's own five quick retries: the public testnet
 * node sometimes answers 502 for a minute or more. Never use it to re-send a transaction with a new nonce.
 */
export async function withNodeRetry<T>(fn: () => Promise<T>, attempts = 6): Promise<T> {
    for (let i = 1; ; i++) {
        try {
            return await fn();
        } catch (e) {
            if (i >= attempts || !isTransient(e)) throw e;
            await sleep(Math.min(30_000, 2_000 * 2 ** (i - 1)));
        }
    }
}

export function jsonReplacer(_k: string, v: unknown) {
    return typeof v === 'bigint' ? v.toString() : v;
}

/** Lossless JSON for values that must come back as BigInt (for example transaction JSON); pair with `taggedReviver`. */
export function taggedReplacer(_k: string, v: unknown) {
    return typeof v === 'bigint' ? { $bigint: v.toString() } : v;
}
export function taggedReviver(_k: string, v: any) {
    return v && typeof v === 'object' && typeof v.$bigint === 'string' && Object.keys(v).length === 1 ? BigInt(v.$bigint) : v;
}

/** Two addresses are aliases of one account when their first 29 bytes match (each account has 2^24 aliases). */
export function isAlias(a: string, b: string): boolean {
    const x = AccountAddress.fromBase58(a).decodedAddress;
    const y = AccountAddress.fromBase58(b).decodedAddress;
    return Buffer.from(x.subarray(0, 29)).equals(Buffer.from(y.subarray(0, 29)));
}
