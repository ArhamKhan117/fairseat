// A ticket on a phone. The fan's agent keeps the ticket's holder key; the phone gets a key of its own, which the holder key
// signs for once and the seller records. The phone then shows a pass that it signs again every few seconds, so a copied
// picture of the screen stops working within a minute, and the phone key can only open the door: it cannot return the ticket.
// Used by the services, the fan agent and the web app, so it stays free of Node-only code.
import { ed25519 } from '@noble/curves/ed25519';

export type SellerCode = 'b' | 'l'; // box office, last call
/** The pass changes every 15 seconds; the door accepts a small spread on both sides for slow scans and clocks that drift. */
export const PASS_STEP_MS = 15_000;
const OLDEST_STEP = 3;
const NEWEST_STEP = 2;

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export type DeviceKey = { sk: string; pk: string };
export function newDeviceKey(): DeviceKey {
    const sk = ed25519.utils.randomPrivateKey();
    return { sk: hex(sk), pk: hex(ed25519.getPublicKey(sk)) };
}

/** The ticket's holder key names the phone that may show this ticket at the seller at `host`; the latest one counts. */
export const phoneTicketMessage = (registry: string, host: string, holder: string, device: string, ts: number) =>
    `fairseat/phone-ticket/v1|${registry}|${host.toLowerCase()}|${holder}|${device}|${ts}`;

export const signText = (sk: string, message: string) => hex(ed25519.sign(enc.encode(message), unhex(sk)));
export function verifyText(pk: string, message: string, signature: string): boolean {
    try {
        return ed25519.verify(unhex(signature), enc.encode(message), unhex(pk));
    } catch {
        return false;
    }
}

const passMessage = (registry: string, device: string, step: number) => `fairseat/door-pass/v1|${registry}|${device}|${step}`;
const PREFIX = 'FAIRSEAT1';

/** The text of the QR code on the phone: which seller, the phone's key, the time step and a signature over them. */
export function makePass(seller: SellerCode, registry: string, device: DeviceKey, now = Date.now()): string {
    const step = Math.floor(now / PASS_STEP_MS);
    const bytes = new Uint8Array(100);
    bytes.set(unhex(device.pk), 0);
    new DataView(bytes.buffer).setUint32(32, step);
    bytes.set(ed25519.sign(enc.encode(passMessage(registry, device.pk, step)), unhex(device.sk)), 36);
    return `${PREFIX}:${seller}:${b64url(bytes)}`;
}

export type ParsedPass = { seller: SellerCode; device: string; step: number; signature: string };
export function parsePass(text: string): ParsedPass | undefined {
    const m = text.trim().match(/^FAIRSEAT1:([bl]):([A-Za-z0-9_-]{134})$/);
    if (!m) return undefined;
    const bytes = unb64url(m[2]!);
    if (bytes.length !== 100) return undefined;
    return { seller: m[1] as SellerCode, device: hex(bytes.subarray(0, 32)), step: new DataView(bytes.buffer).getUint32(32), signature: hex(bytes.subarray(36)) };
}

export function checkPass(p: ParsedPass, registry: string, now = Date.now()): 'ok' | 'expired' | 'invalid' {
    if (!verifyText(p.device, passMessage(registry, p.device, p.step), p.signature)) return 'invalid';
    const step = Math.floor(now / PASS_STEP_MS);
    return p.step >= step - OLDEST_STEP && p.step <= step + NEWEST_STEP ? 'ok' : 'expired';
}

/** The link that puts a ticket on a phone. The key sits after the "#", which browsers never send to a server. */
export const phoneLink = (web: string, seller: SellerCode, device: DeviceKey) => `${web}/ticket#${seller}.${b64url(unhex(device.sk))}`;
export function parsePhoneLink(fragment: string): { seller: SellerCode; device: DeviceKey } | undefined {
    const m = fragment.replace(/^#/, '').match(/^([bl])\.([A-Za-z0-9_-]{43})$/);
    if (!m) return undefined;
    const sk = unb64url(m[2]!);
    if (sk.length !== 32) return undefined;
    return { seller: m[1] as SellerCode, device: { sk: hex(sk), pk: hex(ed25519.getPublicKey(sk)) } };
}

/** A staff link carries one access code per seller that lists the event. */
export type StaffAccess = { event: string; codes: Partial<Record<SellerCode, string>> };
export const staffLink = (web: string, a: StaffAccess) => `${web}/scan#${b64url(enc.encode(JSON.stringify(a)))}`;
export function parseStaffLink(fragment: string): StaffAccess | undefined {
    try {
        const a = JSON.parse(new TextDecoder().decode(unb64url(fragment.replace(/^#/, ''))));
        const codes = Object.fromEntries(Object.entries(a.codes ?? {}).filter(([k, v]) => /^[bl]$/.test(k) && typeof v === 'string'));
        return typeof a.event === 'string' && Object.keys(codes).length ? { event: a.event, codes } : undefined;
    } catch {
        return undefined;
    }
}

/** One wallet signature opens a short organiser session at every seller it names. */
export const organiserSessionMessage = (hosts: string[], ts: number) => `fairseat/organiser/v1|${hosts.map((h) => h.toLowerCase()).join(',')}|${ts}`;
