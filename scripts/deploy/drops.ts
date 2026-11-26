// Deploys the drops contract module (if not on chain yet) and creates the instance.
// The CIS-4 issuer key is the ticket issuer key (FAIRSEAT_TICKET_ISSUER_SK or internal/keys/ticket-issuer.key.json).
// Usage: tsx scripts/deploy/drops.ts <path to .wasm.v1> [adminRole=organiser]
import crypto from 'node:crypto';
import fs from 'node:fs';
import { CcdAmount, ContractName, Energy, ModuleReference, serializeInitContractParameters, Transaction, TransactionExpiry, TransactionHash } from '@concordium/web-sdk';
import { explorer, grpc, jsonReplacer, SITE } from '@fairseat/core/chain';
import { DROPS_CONTRACT, dropsStatePath, TICKET_SCHEMA_URL, TICKET_TYPE, ticketIssuerKey } from '@fairseat/core/drops';
import { signerFor } from '@fairseat/core/tx';

const [wasmPath, adminRole = 'organiser'] = process.argv.slice(2);
if (!wasmPath) throw new Error('usage: tsx scripts/deploy/drops.ts <module.wasm.v1> [adminRole]');
const src = fs.readFileSync(wasmPath);
const admin = signerFor(adminRole);

async function send(builder: any) {
    const { nonce } = await grpc().getNextAccountNonce(admin.address);
    const tx = builder.addMetadata({ sender: admin.address, nonce, expiry: TransactionExpiry.futureMinutes(10) }).build();
    const hash = await grpc().sendTransaction(await Transaction.signAndFinalize(tx, admin.signer));
    const out: any = await grpc().waitForTransactionFinalization(hash);
    const s = JSON.parse(JSON.stringify(out.summary, jsonReplacer));
    if (s.rejectReason || s.transactionType === 'failed') throw new Error(`rejected ${explorer.tx(TransactionHash.toHexString(hash))}: ${JSON.stringify(s.rejectReason ?? s).slice(0, 300)}`);
    return { hex: TransactionHash.toHexString(hash), s };
}

// The module reference is sha256 of the whole .wasm.v1 file (checked against the credential-registry module on chain).
const moduleRef = crypto.createHash('sha256').update(src).digest('hex');
let deployTx: string | undefined;
const known = await grpc().getModuleSource(ModuleReference.fromHexString(moduleRef)).then(() => true, () => false);
if (!known) {
    const d = await send(Transaction.deployModule({ source: new Uint8Array(src) }));
    deployTx = d.hex;
    console.log(`module ${moduleRef} deployed (${src.length} bytes) ${explorer.tx(d.hex)}; cost ${Number(d.s.cost) / 1e6} CCD`);
} else console.log(`module ${moduleRef} already on chain`);

const schema: any = await grpc().getEmbeddedSchema(ModuleReference.fromHexString(moduleRef));
const params = {
    issuer_metadata: { url: `${SITE}/credentials/issuer.json`, hash: { None: [] } },
    credential_type: { credential_type: TICKET_TYPE },
    schema: { schema_ref: { url: TICKET_SCHEMA_URL, hash: { None: [] } } },
    issuer_account: { None: [] },
    issuer_key: ticketIssuerKey().pk,
    revocation_keys: [],
};
const param = serializeInitContractParameters(ContractName.fromString(DROPS_CONTRACT), params, schema.buffer);
const init = await send(
    Transaction.initContract({ amount: CcdAmount.zero(), moduleRef: ModuleReference.fromHexString(moduleRef), initName: ContractName.fromString(DROPS_CONTRACT), param } as any, Energy.create(50_000n)),
);
const index = String(init.s.contractInitialized?.address?.index);
fs.writeFileSync(dropsStatePath, JSON.stringify({ index, moduleRef, deployTx, initTx: init.hex }, null, 2));
console.log(`drops contract <${index},0> ${explorer.instance(BigInt(index))} init ${explorer.tx(init.hex)}`);
