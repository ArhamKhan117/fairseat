// Checks the agent identity layer against the live testnet registry: a real agent request passes,
// a copied badge signed with the wrong key fails, a replay fails, a request signed for another seller fails, and a seller proof only verifies from the real seller wallet.
// Usage: tsx scripts/checks/agent-auth.ts
import crypto from 'node:crypto';
import { agentAuthHeader, signChallenge, verifyAgentRequest, verifySeller } from '@fairseat/core/agentauth';
import { deployments } from '@fairseat/core/web3id';

const FAN_AGENT: number = deployments().agents.freja.token;
const BOX_OFFICE: number = deployments().agents.boxOffice.token;
let failures = 0;
const expect = async (label: string, fn: () => Promise<unknown>, wantCode?: string) => {
    try {
        await fn();
        if (wantCode) { failures++; console.log(`FAIL ${label}: accepted, wanted ${wantCode}`); } else console.log(`PASS ${label}`);
    } catch (e: any) {
        if (wantCode && e.code === wantCode) console.log(`PASS ${label}: refused ${e.code}`);
        else { failures++; console.log(`FAIL ${label}: ${e.code ?? ''} ${e.message}`); }
    }
};

const body = JSON.stringify({ hello: 'box office' });
const BOX = 'box.example.test';
const LAST = 'lastcall.example.test';
const P = '/drops/0/entries';
const h = await agentAuthHeader('fan_a_agent', FAN_AGENT, 'POST', BOX, P, body);
await expect('real fan agent request', () => verifyAgentRequest(h, 'POST', BOX, P, body));
await expect('replayed request', () => verifyAgentRequest(h, 'POST', BOX, P, body), 'REPLAYED_AGENT_SIGNATURE');
const otherHost = await agentAuthHeader('fan_a_agent', FAN_AGENT, 'POST', BOX, P, body);
await expect('signed for the box office, sent to the last-call seller', () => verifyAgentRequest(otherHost, 'POST', LAST, P, body), 'WRONG_AGENT_KEY');
const tampered = await agentAuthHeader('fan_a_agent', FAN_AGENT, 'POST', BOX, P, body);
await expect('body changed after signing', () => verifyAgentRequest(tampered, 'POST', BOX, P, body + ' '), 'WRONG_AGENT_KEY');
const impostor = await agentAuthHeader('impostor_agent', FAN_AGENT, 'POST', BOX, P, body);
await expect('copied badge, impostor key', () => verifyAgentRequest(impostor, 'POST', BOX, P, body), 'WRONG_AGENT_KEY');
await expect('no signature (bot without a badge)', () => verifyAgentRequest(undefined, 'POST', BOX, P, body), 'NO_AGENT_SIGNATURE');

const challenge = crypto.randomBytes(16).toString('hex');
const REAL_BOX = 'https://box.34-88-206-175.sslip.io';
await expect('real box office proof', async () => verifySeller(BOX_OFFICE, challenge, await signChallenge('box_office', BOX_OFFICE, challenge, REAL_BOX), REAL_BOX));
await expect('impostor seller proof', async () => verifySeller(BOX_OFFICE, challenge, await signChallenge('impostor_agent', BOX_OFFICE, challenge, REAL_BOX), REAL_BOX), 'IMPOSTOR_SELLER');
await expect('real proof relayed by another server', async () => verifySeller(BOX_OFFICE, challenge, await signChallenge('box_office', BOX_OFFICE, challenge, REAL_BOX), 'https://evil.example.test'), 'RELAYED_SELLER_PROOF');
await expect('real key on a host the card does not list', async () => verifySeller(BOX_OFFICE, challenge, await signChallenge('box_office', BOX_OFFICE, challenge, 'https://evil.example.test'), 'https://evil.example.test'), 'SELLER_NOT_IN_CARD');
process.exit(failures ? 1 : 0);
