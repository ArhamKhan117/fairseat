// Lossless JSON for values that must come back as BigInt (transaction JSON from the attestor).
// Mirrors `taggedReplacer` / `taggedReviver` in packages/core/src/chain.ts.

export function taggedReviver(_key: string, value: unknown): unknown {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const o = value as Record<string, unknown>;
        const keys = Object.keys(o);
        if (keys.length === 1 && keys[0] === '$bigint' && typeof o.$bigint === 'string') return BigInt(o.$bigint);
    }
    return value;
}

/** BigInt to decimal string, for sending wallet output to a service as plain JSON. */
export function bigintToString(_key: string, value: unknown): unknown {
    return typeof value === 'bigint' ? value.toString() : value;
}

export const plainJson = <T>(value: T): unknown => JSON.parse(JSON.stringify(value, bigintToString));
