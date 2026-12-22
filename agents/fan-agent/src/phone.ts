// Puts a ticket on the fan's phone. The agent makes a key for the phone, signs for it with the ticket's own key, and shows
// the phone's key as a QR code on this computer's screen only: it never goes through a server or through the assistant.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import QRCode from 'qrcode';
import { json } from '@fairseat/core/agentclient';
import { newDeviceKey, phoneLink, phoneTicketMessage, signText } from '@fairseat/core/doorpass';
import { deployments } from '@fairseat/core/web3id';
import { DIR, load, refuse, type Result, sellerOf, SELLERS, text } from './fan.js';
import { openOnScreen } from './open.js';

const WEB = process.env.FAIRSEAT_WEB_URL ?? deployments().services.web;
export const SHOWN_FOR_MS = 10 * 60_000;
const pages = () => (fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => /^phone-.*\.html$/.test(f)) : []);

/** Names a new phone for the ticket at its seller and returns the link for that phone. */
export async function phoneTicketLink(ticketNo: string): Promise<{ link: string } | { refused: Result }> {
    const t = load().tickets.find((x) => x.ticketNo === ticketNo && !x.returned);
    if (!t) return { refused: refuse('UNKNOWN_TICKET', `no active ticket ${ticketNo}`) };
    const seller = await sellerOf(t.dropId);
    const device = newDeviceKey();
    const ts = Date.now();
    const signature = signText(t.holderSk, phoneTicketMessage(t.registry, new URL(seller.url).host, t.holderPk, device.pk, ts));
    await json(await fetch(`${seller.url}/tickets/${t.holderPk}/phone`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device: device.pk, ts, signature }) }));
    return { link: phoneLink(WEB, seller === SELLERS[0] ? 'b' : 'l', device) };
}

const page = (ticketNo: string, qr: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Fairseat ticket ${ticketNo}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#f4f5f6;color:#0b0c0e}main{max-width:360px;padding:28px;background:#fff;border:1px solid #dfe2e6;border-radius:14px;text-align:center}h1{font-size:20px;margin:0 0 6px}p{margin:0 0 16px;color:#4b5159}svg{width:100%;height:auto;display:block}small{color:#4b5159}</style>
<main><h1>Put ticket ${ticketNo} on your phone</h1><p>Scan this with your phone's camera and open the link.</p>${qr}<p style="margin:16px 0 0"><small>Scan it with your own phone only: this code opens the door. The page is deleted after 10 minutes.</small></p></main></html>`;

export async function ticketToPhone({ ticketNo }: { ticketNo: string }): Promise<Result> {
    const r = await phoneTicketLink(ticketNo);
    if ('refused' in r) return r.refused;
    clearPages();
    const file = path.join(DIR, `phone-${ticketNo.replace(/[^0-9-]/g, '')}.html`);
    fs.writeFileSync(file, page(ticketNo, await QRCode.toString(r.link, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' })), { mode: 0o600 });
    setTimeout(() => fs.rmSync(file, { force: true }), SHOWN_FOR_MS).unref();
    openOnScreen(pathToFileURL(file).href);
    return text(
        [
            `A page with a QR code for ticket ${ticketNo} is open on this computer: ${file}`,
            'Ask the fan to scan it with their own phone within 10 minutes and keep the page that opens. At the door, that page shows a code that staff scan.',
            'Moving the ticket to another phone later stops the first phone from working.',
        ].join('\n'),
    );
}

/** The page holds the phone's key, so it goes when its time is up, when the command ends, or at the next start. */
export function clearPages(olderThanMs = 0) {
    for (const f of pages()) if (Date.now() - fs.statSync(path.join(DIR, f)).mtimeMs >= olderThanMs) fs.rmSync(path.join(DIR, f), { force: true });
}
