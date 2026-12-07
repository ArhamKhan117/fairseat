// Byte helpers on WebCrypto, so hashes are computed in the browser without any server.

export const utf8 = (s: string) => new TextEncoder().encode(s);

export function hexToBytes(hex: string): Uint8Array {
    const clean = hex.trim().toLowerCase();
    if (!/^([0-9a-f]{2})*$/.test(clean)) throw new Error(`not a hex string: ${hex.slice(0, 20)}`);
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
}

export const bytesToHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export function concat(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
}

export function subtle(): SubtleCrypto {
    const s = globalThis.crypto?.subtle;
    if (!s) throw new Error('WebCrypto is not available here; open this page over https or on localhost.');
    return s;
}

export async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
    const data = concat(parts);
    return new Uint8Array(await subtle().digest('SHA-256', data.buffer as ArrayBuffer));
}

export const sha256Hex = async (...parts: Uint8Array[]) => bytesToHex(await sha256(...parts));

export function u32le(n: number): Uint8Array {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, true);
    return b;
}
