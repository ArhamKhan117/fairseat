// Writes one env file per service into <outDir> (mode 600): each service gets only the keys it needs.
// The organiser's own key is never written; the organiser signs drops and refunds from its own machine.
// Usage: tsx scripts/deploy/secrets.ts <outDir> <host> <webUrl>
import fs from 'node:fs';
import path from 'node:path';
import { organiserSecret } from '@fairseat/core/v1';
import { signerFor } from '@fairseat/core/tx';
import { ticketIssuerKey } from '@fairseat/core/drops';
import { issuerKey } from '@fairseat/core/web3id';

const [outDir, host, webUrl] = process.argv.slice(2);
if (!outDir || !host || !webUrl) throw new Error('usage: tsx scripts/deploy/secrets.ts <outDir> <host> <webUrl>');
const key = (role: string) => {
    const s = signerFor(role);
    return `FAIRSEAT_KEY_${role.toUpperCase()}=${s.address.address}:${s.keyHex}`;
};
const files: Record<string, string[]> = {
    'common.env': [`FAIRSEAT_WEB_URL=${webUrl}`, 'FAIRSEAT_CORS=http://localhost:5173,http://localhost:5176', `FAIRSEAT_ORGANISER_ADDRESS=${signerFor('organiser').address.address}`],
    'facilitator.env': [key('sponsor')],
    'attestor.env': [key('attestor'), key('sponsor'), `FAIRSEAT_ORGANISER_SECRET=${organiserSecret().toString('hex')}`, `FAIRSEAT_FANPASS_ISSUER_SK=${issuerKey('FAIRSEAT_FANPASS_ISSUER_SK', 'fanpass-issuer.key.json').sk}`, `FAIRSEAT_ATTESTOR_URL=https://attestor.${host}`],
    'box-office.env': [
        key('box_office'),
        `FAIRSEAT_ORGANISER_SECRET=${organiserSecret().toString('hex')}`,
        `FAIRSEAT_TICKET_ISSUER_SK=${ticketIssuerKey().sk}`,
        `FAIRSEAT_BOX_OFFICE_URL=https://box.${host}`,
    ],
    'last-call.env': [
        key('last_call'),
        `FAIRSEAT_ORGANISER_SECRET=${organiserSecret().toString('hex')}`,
        `FAIRSEAT_TICKET_ISSUER_SK=${ticketIssuerKey().sk}`,
        `FAIRSEAT_BOX_OFFICE_URL=https://lastcall.${host}`,
    ],
    'draw.env': [key('box_office'), key('last_call'), 'FAIRSEAT_DRAW_ROLES=box_office,last_call'],
};
fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
for (const [name, lines] of Object.entries(files)) fs.writeFileSync(path.join(outDir, name), lines.join('\n') + '\n', { mode: 0o600 });
console.log(`wrote ${Object.keys(files).length} env files to ${outDir} (values not shown)`);
