// Spike 4: CIS-4 ticket credential in our own registry contract, issued to a fresh holder key held by the fan's agent,
// then presented headlessly (legacy V0 Web3 ID presentation) and verified by Concordium's hosted testnet verifier.
// The Wallet for Web path of the same flow is scripts/spikes/wallet-leg/server.ts.
// Usage:
//   tsx scripts/spikes/cis4.ts deploy                  deploy contracts/credential-registry module (attestor pays)
//   tsx scripts/spikes/cis4.ts init                    create the registry instance (attestor is the issuer account)
//   tsx scripts/spikes/cis4.ts issue <ticketId>        register a ticket credential for a new holder key, sign commitments
//   tsx scripts/spikes/cis4.ts present <ticketId>      build a presentation and verify it with the hosted verifier
//   tsx scripts/spikes/cis4.ts status <ticketId>       read credentialStatus from the contract
//   tsx scripts/spikes/cis4.ts revoke <ticketId> [reason]  issuer revokes (for example 'admitted' at the door)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ed25519 } from '@noble/curves/ed25519';
import {
    CcdAmount,
    ContractName,
    createWeb3CommitmentInput,
    createWeb3IdDID,
    Energy,
    ModuleReference,
    serializeInitContractParameters,
    StatementTypes,
    Transaction,
} from '@concordium/web-sdk';
import { getVerifiablePresentation } from '@concordium/web-sdk/wasm';
import { explorer, grpc, jsonReplacer, NETWORK, SITE } from '@fairseat/core/chain';
import {
    CONTRACT,
    CRED_TYPE,
    credentialStatus,
    issuerKey,
    issueToHolder,
    loadState,
    MODULE_PATH,
    moduleSchema,
    revoke,
    saveState,
    send,
    TICKETS_DIR,
    ticketAttributes,
    VC_TYPE,
} from '@fairseat/core/cis4';
import { signerFor } from '@fairseat/core/tx';
import { verifyWithHostedV0 } from '@fairseat/core/proofs';

const ticketFile = (id: string) => path.join(TICKETS_DIR, `${id}.json`);
const loadTicket = (id: string) => JSON.parse(fs.readFileSync(ticketFile(id), 'utf8'));

async function deploy() {
    const src = fs.readFileSync(MODULE_PATH);
    // The .wasm.v1 file already embeds version and length, so no explicit version here.
    const { hex, out } = await send('attestor', Transaction.deployModule({ source: new Uint8Array(src) }));
    const ref = out.summary.moduleDeployed?.contents ?? out.summary.moduleDeployed?.reference ?? JSON.stringify(out.summary, jsonReplacer).match(/"contents":"([0-9a-f]{64})"/)?.[1];
    const s = loadState();
    s.moduleRef = String(ref);
    s.deployTx = hex;
    saveState(s);
    console.log(`module ${s.moduleRef} deployed (${src.length} bytes) ${explorer.tx(hex)}; cost ${out.summary.cost} microCCD`);
}

async function init() {
    const s = loadState();
    const params = {
        issuer_metadata: { url: `${SITE}/credentials/issuer.json`, hash: { None: [] } },
        issuer_account: { Some: [signerFor('attestor').address.address] },
        issuer_key: issuerKey().pk,
        revocation_keys: [],
        credential_type: { credential_type: CRED_TYPE },
        schema: { schema_ref: { url: `${SITE}/credentials/ticket-schema.json`, hash: { None: [] } } },
    };
    const param = serializeInitContractParameters(ContractName.fromString(CONTRACT), params, await moduleSchema());
    const { hex, out } = await send(
        'attestor',
        Transaction.initContract(
            { amount: CcdAmount.zero(), moduleRef: ModuleReference.fromHexString(s.moduleRef!), initName: ContractName.fromString(CONTRACT), param } as any,
            Energy.create(30_000n),
        ),
    );
    const addr = out.summary.contractInitialized?.address ?? JSON.parse(JSON.stringify(out.summary, jsonReplacer)).contractInitialized?.address;
    s.index = String(addr.index);
    s.initTx = hex;
    saveState(s);
    console.log(`registry instance <${s.index},0> ${explorer.instance(BigInt(s.index))} tx ${explorer.tx(hex)}`);
}

async function issue(ticketId: string) {
    fs.mkdirSync(TICKETS_DIR, { recursive: true, mode: 0o700 });
    const holderSk = Buffer.from(ed25519.utils.randomPrivateKey()).toString('hex');
    const holderPk = Buffer.from(ed25519.getPublicKey(Buffer.from(holderSk, 'hex'))).toString('hex');
    const attrs = ticketAttributes(ticketId);
    const r = await issueToHolder(holderPk, attrs);
    fs.writeFileSync(
        ticketFile(ticketId),
        JSON.stringify({ ticketId, holderSk, holderPk, attributes: attrs, randomness: r.randomness, signature: r.signature, registerTx: r.registerTx }, jsonReplacer, 2),
        { mode: 0o600 },
    );
    console.log(`ticket ${ticketId} registered for holder ${holderPk.slice(0, 16)}... ${explorer.tx(r.registerTx)}`);
}

async function present(ticketId: string) {
    const t = loadTicket(ticketId);
    const did = createWeb3IdDID(NETWORK, t.holderPk, BigInt(loadState().index!), 0n);
    const attributes: Record<string, any> = { ...t.attributes, faceValueCents: BigInt(t.attributes.faceValueCents) };
    const statement = [
        { type: StatementTypes.AttributeInSet, attributeTag: 'eventId', set: ['DEMO-DK-SE-2026-12'] },
        { type: StatementTypes.RevealAttribute, attributeTag: 'tier' },
    ];
    const request = { challenge: crypto.randomBytes(32).toString('hex'), credentialStatements: [{ id: did, statement, type: VC_TYPE }] };
    const commitmentInputs = [createWeb3CommitmentInput(t.holderSk, { id: did, attributes }, t.randomness, t.signature)];
    const vp = getVerifiablePresentation({ request: request as any, globalContext: await grpc().getCryptographicParameters(), commitmentInputs });
    const v = await verifyWithHostedV0(vp.toString());
    console.log(`hosted verifier HTTP ${v.status}: ${v.body.slice(0, 400)}`);
}

const [cmd, arg, arg2] = process.argv.slice(2);
const run = async () => {
    if (cmd === 'deploy') return deploy();
    if (cmd === 'init') return init();
    if (cmd === 'issue') return issue(arg);
    if (cmd === 'present') return present(arg);
    if (cmd === 'status') return console.log(`credentialStatus(${arg}) =`, JSON.stringify(await credentialStatus(loadTicket(arg).holderPk)));
    if (cmd === 'revoke') {
        const tx = await revoke(loadTicket(arg).holderPk, arg2 ?? 'admitted');
        return console.log(`ticket ${arg} revoked (${arg2 ?? 'admitted'}) ${explorer.tx(tx.hex)}`);
    }
    throw new Error(`unknown command ${cmd}`);
};
run().then(
    () => process.exit(0),
    (e) => {
        console.error('ERROR:', e?.stack ?? e);
        process.exit(1);
    },
);
