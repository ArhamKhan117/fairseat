// Writes an agent wallet's own signing key to internal/keys/agents/<role>/account-key.json (mode 600), so the fan agent
// process signs with that key alone and never reads the owner's recovery phrase. Run once per agent on the owner's machine.
// Usage: tsx scripts/export-agent-key.ts <agentRole>
import fs from 'node:fs';
import path from 'node:path';
import { agentKeyPath, signerFor } from '@fairseat/core/tx';

const role = process.argv[2];
if (!role) throw new Error('usage: tsx scripts/export-agent-key.ts <agentRole>');
const { address, keyHex } = signerFor(role);
fs.mkdirSync(path.dirname(agentKeyPath(role)), { recursive: true, mode: 0o700 });
fs.writeFileSync(agentKeyPath(role), JSON.stringify({ address: address.address, keyHex }), { mode: 0o600 });
console.log(`wrote ${agentKeyPath(role)} for ${address.address} (key not shown)`);
