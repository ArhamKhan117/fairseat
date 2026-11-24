// Creates the Fan Pass registry: a new instance of Concordium's credential-registry module (already on chain),
// credential type FairseatFanPass, issuer account = attestor, issuer key from internal/keys (or FAIRSEAT_FANPASS_ISSUER_SK).
// Usage: tsx scripts/deploy/fanpass-registry.ts [moduleRef]
import fs from 'node:fs';
import path from 'node:path';
import { CcdAmount, ContractName, Energy, ModuleReference, serializeInitContractParameters, Transaction, TransactionExpiry, TransactionHash } from '@concordium/web-sdk';
import { explorer, grpc, jsonReplacer, REPO_ROOT, SITE } from '@fairseat/core/chain';
import { signerFor } from '@fairseat/core/tx';
import { FANPASS_TYPE, fanPassStatePath, issuerKey } from '@fairseat/core/web3id';

const moduleRef = process.argv[2] ?? JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'internal', 'state', 'cis4.json'), 'utf8')).moduleRef;
const ref = ModuleReference.fromHexString(moduleRef);
const raw: any = await grpc().getEmbeddedSchema(ref);
const att = signerFor('attestor');
const params = {
    issuer_metadata: { url: `${SITE}/credentials/fanpass-issuer.json`, hash: { None: [] } },
    issuer_account: { Some: [att.address.address] },
    issuer_key: issuerKey('FAIRSEAT_FANPASS_ISSUER_SK', 'fanpass-issuer.key.json').pk,
    revocation_keys: [],
    credential_type: { credential_type: FANPASS_TYPE },
    schema: { schema_ref: { url: `${SITE}/credentials/fanpass-schema.json`, hash: { None: [] } } },
};
const param = serializeInitContractParameters(ContractName.fromString('credential_registry'), params, raw.buffer);
const { nonce } = await grpc().getNextAccountNonce(att.address);
const tx = Transaction.initContract({ amount: CcdAmount.zero(), moduleRef: ref, initName: ContractName.fromString('credential_registry'), param } as any, Energy.create(30_000n))
    .addMetadata({ sender: att.address, nonce, expiry: TransactionExpiry.futureMinutes(10) })
    .build();
const hash = await grpc().sendTransaction(await Transaction.signAndFinalize(tx, att.signer));
const out: any = await grpc().waitForTransactionFinalization(hash);
const s = JSON.parse(JSON.stringify(out.summary, jsonReplacer));
const index = s.contractInitialized?.address?.index;
if (!index) throw new Error(`init failed: ${JSON.stringify(s.rejectReason ?? s).slice(0, 300)}`);
const hex = TransactionHash.toHexString(hash);
fs.writeFileSync(fanPassStatePath, JSON.stringify({ index: String(index), moduleRef, initTx: hex }, null, 2));
console.log(`Fan Pass registry <${index},0> ${explorer.instance(BigInt(index))} init ${explorer.tx(hex)}`);
