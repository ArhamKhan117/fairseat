// Entry evidence: what a seller keeps so an auditor can check later that an entry on chain came from a real, verified agent.
// The seller seals each record to the organiser's audit key, whose secret half never reaches a server, and puts the
// record's hash on chain as the entry's proof hash. Opening a record shows exactly the bytes the hash commits to.
import crypto from 'node:crypto';
import { x25519 } from '@noble/curves/ed25519';

/** One accepted entry request, exactly as the agent signed it, with the drop key the seller derived for it. */
export type EntryEvidence = {
    v: 2;
    seller: number;
    dropId: string;
    dropKey: string;
    receivedAt: string;
    agent: { tokenId: number; owner: string; wallet: string };
    request: { method: string; host: string; path: string; signature: string; body: string };
};

/** A record sealed to the audit key: a fresh X25519 key per record, then AES-256-GCM. All fields are base64url. */
export type SealedEvidence = { v: 1; key: string; iv: string; data: string };

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const unb64 = (s: string) => Buffer.from(s, 'base64url');
const INFO = 'fairseat/entry-evidence/seal/v1';

/** The proof hash of an entry: sha256 over a domain tag and the evidence text. */
export const evidenceHash = (text: string) => crypto.createHash('sha256').update(`fairseat/entry-evidence/v2|${text}`).digest('hex');

export function newAuditKey() {
    const sk = x25519.utils.randomPrivateKey();
    return { sk: Buffer.from(sk).toString('hex'), pk: Buffer.from(x25519.getPublicKey(sk)).toString('hex') };
}
export const auditPublicKey = (skHex: string) => Buffer.from(x25519.getPublicKey(Buffer.from(skHex, 'hex'))).toString('hex');

const sealingKey = (shared: Uint8Array, ephemeral: Uint8Array, recipient: Uint8Array) =>
    Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([ephemeral, recipient]), INFO, 32));

/** Seals `text` to the audit public key, bound to its proof hash, so a record cannot be passed off as another entry's. */
export function sealEvidence(auditPkHex: string, text: string): SealedEvidence {
    if (!/^[0-9a-f]{64}$/.test(auditPkHex)) throw new Error('the audit key must be 64 hex characters');
    const recipient = Buffer.from(auditPkHex, 'hex');
    const sk = x25519.utils.randomPrivateKey();
    const pk = x25519.getPublicKey(sk);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', sealingKey(x25519.getSharedSecret(sk, recipient), pk, recipient), iv);
    cipher.setAAD(Buffer.from(evidenceHash(text), 'hex'));
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return { v: 1, key: b64(pk), iv: b64(iv), data: b64(data) };
}

/** Opens a sealed record with the audit secret key; throws when the key, the data or the proof hash is not the right one. */
export function openEvidence(auditSkHex: string, proofHash: string, sealed: SealedEvidence): string {
    const sk = Buffer.from(auditSkHex, 'hex');
    const pk = unb64(sealed.key);
    const data = unb64(sealed.data);
    const decipher = crypto.createDecipheriv('aes-256-gcm', sealingKey(x25519.getSharedSecret(sk, pk), pk, x25519.getPublicKey(sk)), unb64(sealed.iv));
    decipher.setAAD(Buffer.from(proofHash, 'hex'));
    decipher.setAuthTag(data.subarray(-16));
    const text = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString('utf8');
    if (evidenceHash(text) !== proofHash) throw new Error('the record does not hash to its proof hash');
    return text;
}

/** What the organiser signs to fetch a drop's sealed evidence from the seller at `host`. */
export const evidenceRequestMessage = (host: string, dropId: string, ts: number) => `fairseat/evidence/v1|${host.toLowerCase()}|${dropId}|${ts}`;
