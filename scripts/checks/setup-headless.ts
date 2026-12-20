// Finishes an agent setup the way the website's setup page does, with the owner's local test keys instead of a wallet:
// register the agent, wait for the agent's own signature, link its account, publish the final card.
// Usage: start `fairseat-fan setup --owner <owner address> ...`, then tsx scripts/checks/setup-headless.ts <setup url or id> <ownerRole>
import { ContractName, EntrypointName, Parameter, serializeUpdateContractParameters, ContractAddress } from '@concordium/web-sdk';
import { json } from '@fairseat/core/agentclient';
import { explorer, grpc, sleep } from '@fairseat/core/chain';
import { signerFor, updateContract } from '@fairseat/core/tx';

const A = process.env.FAIRSEAT_ATTESTOR_URL ?? 'http://localhost:7101';
const [link, role] = process.argv.slice(2);
if (!link || !role) throw new Error('usage: tsx scripts/checks/setup-headless.ts <setup url or id> <ownerRole>');
const id = link.split('/').pop()!;
const step = (name: string, body: unknown = {}) => fetch(`${A}/setups/${id}/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => json(r));
const until = async (what: string, fn: () => Promise<any>, done: (v: any) => boolean) => {
    for (let i = 0; i < 60; i++) {
        const v = await fn();
        if (done(v)) return v;
        await sleep(3000);
    }
    throw new Error(`timed out waiting for ${what}`);
};
/** Serializes the readable parameters with the contract's own schema, as the fan's wallet does. */
async function send(call: any) {
    const address = ContractAddress.create(BigInt(call.index), BigInt(call.subindex));
    const schema = await grpc().getEmbeddedSchema((await grpc().getInstanceInfo(address)).sourceModule);
    const [contract, entrypoint] = String(call.receiveName).split('.');
    const parameter = serializeUpdateContractParameters(ContractName.fromString(contract!), EntrypointName.fromString(entrypoint!), call.parameters, schema!.buffer, undefined, true);
    const tx = await updateContract(role!, { index: call.index, subindex: call.subindex, receiveName: call.receiveName, parameterHex: Parameter.toHexString(parameter), energy: BigInt(call.energy) });
    console.log(`${entrypoint}: ${tx.url}`);
}

const owner = signerFor(role).address.address;
await send((await step('register', { owner })).call);
const registered = await until('the registry to show the agent', () => step('registered'), (v) => v.tokenId);
console.log(`agent ${registered.tokenId}, waiting for its own signature`);
await until("the agent's signature", () => fetch(`${A}/setups/${id}`).then((r) => json(r)), (v) => v.status === 'wallet-signed');
await send((await step('wallet')).call);
const card = await until('the registry to show the account', () => step('card'), (v) => v.call);
await send(card.call);
const done = await until('a valid badge', () => step('finish'), (v) => v.status === 'done');
console.log(`agent ${done.tokenId} is ready: badge ${done.badge} valid, owner ${explorer.account(done.owner)}`);
process.exit(0);
