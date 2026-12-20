// The agent's Fan Pass proves the entry statements; the box office check reads the revealed values;
// a presentation for another challenge and one with missing statements are refused.
// Usage: tsx scripts/checks/fanpass-presentation.ts (needs internal/keys/agents/fan_a_agent/fanpass.json from enrolment-headless)
import fs from 'node:fs';
import path from 'node:path';
import { KEYS_DIR } from '@fairseat/core/chain';
import { buildPresentation, checkPresentation, FAN_PASS_ENTRY_STATEMENTS, newChallenge } from '@fairseat/core/presentations';
import { deployments, FANPASS_TYPE } from '@fairseat/core/web3id';

const f = JSON.parse(fs.readFileSync(path.join(KEYS_DIR, 'agents', 'fan_a_agent', 'fanpass.json'), 'utf8'));
const reg = BigInt(f.pass.registry);
const base = { registryIndex: reg, credType: FANPASS_TYPE, holderSk: f.holderSk, holderPk: f.pass.holderKey, attributes: f.pass.attributes, randomness: f.pass.randomness, signature: f.pass.signature };
let failures = 0;
const ch = newChallenge();
const ok = await checkPresentation(await buildPresentation({ ...base, statements: FAN_PASS_ENTRY_STATEMENTS, challenge: ch }), ch, reg, FANPASS_TYPE, FAN_PASS_ENTRY_STATEMENTS);
console.log(`PASS entry proof: fanId ${ok.revealed.fanId?.slice(0, 8)}... agentId ${ok.revealed.agentId}`);
if (ok.revealed.agentId !== String(deployments().agents.freja.token) || !ok.revealed.fanId) failures++;
for (const [label, statements, challenge, want] of [
    ['other challenge', FAN_PASS_ENTRY_STATEMENTS, newChallenge(), 'WRONG_CHALLENGE'],
    ['missing residence statement', FAN_PASS_ENTRY_STATEMENTS.slice(0, 3), ch, 'WRONG_STATEMENTS'],
] as const) {
    try {
        await checkPresentation(await buildPresentation({ ...base, statements: [...statements], challenge }), ch, reg, FANPASS_TYPE, FAN_PASS_ENTRY_STATEMENTS);
        failures++;
        console.log(`FAIL ${label} accepted`);
    } catch (e: any) {
        console.log(`${e.code === want ? 'PASS' : 'FAIL'} ${label}: ${e.code}`);
        if (e.code !== want) failures++;
    }
}
process.exit(failures ? 1 : 0);
