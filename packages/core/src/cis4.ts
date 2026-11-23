// CIS-4 ticket credential helpers: our credential registry instance, the issuer key and the Web3 ID issuer CLI.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ed25519 } from '@noble/curves/ed25519';
import {
    CcdAmount,
    ContractAddress,
    ContractName,
    deserializeReceiveReturnValue,
    Energy,
    EntrypointName,
    ModuleReference,
    ReceiveName,
    serializeUpdateContractParameters,
    Transaction,
    TransactionExpiry,
    TransactionHash,
} from '@concordium/web-sdk';
import { explorer, grpc, jsonReplacer, KEYS_DIR, NETWORK, REPO_ROOT, SITE } from './chain.js';
import { signerFor } from './tx.js';

export const CONTRACT = 'credential_registry';
export const MODULE_PATH = path.join(REPO_ROOT, 'contracts', 'credential-registry', 'dist', `${CONTRACT}.wasm.v1`);
export const ISSUER_CLI = path.join(REPO_ROOT, 'tools', 'web3id-issuer', 'target', 'release', 'web3id-issuer');
export const TICKETS_DIR = path.join(KEYS_DIR, 'tickets');
export const CRED_TYPE = 'FairseatTicket';
export const VC_TYPE = ['VerifiableCredential', 'ConcordiumVerifiableCredential', CRED_TYPE];
export const SCHEMA_URL = `${SITE}/credentials/ticket-schema.json`;
export const METADATA_URL = `${SITE}/credentials/ticket-metadata.json`;
const STATE = path.join(REPO_ROOT, 'internal', 'state', 'cis4.json');

export type Cis4State = { moduleRef?: string; deployTx?: string; index?: string; initTx?: string };
export const loadState = (): Cis4State => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {});
export const saveState = (s: Cis4State) => {
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
};
export const registryIndex = () => BigInt(loadState().index!);

export function issuerKey(): { sk: string; pk: string } {
    const p = path.join(KEYS_DIR, 'cis4-issuer.key.json');
    if (!fs.existsSync(p)) {
        const sk = Buffer.from(ed25519.utils.randomPrivateKey()).toString('hex');
        fs.writeFileSync(p, JSON.stringify({ sk, pk: Buffer.from(ed25519.getPublicKey(Buffer.from(sk, 'hex'))).toString('hex') }), { mode: 0o600 });
    }
    return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export async function moduleSchema(): Promise<ArrayBuffer> {
    const raw: any = await grpc().getEmbeddedSchema(ModuleReference.fromHexString(loadState().moduleRef!));
    if (!raw || raw.type !== 'versioned') throw new Error('module has no versioned embedded schema');
    return raw.buffer;
}

export async function send(role: string, builder: any) {
    const { address, signer } = signerFor(role);
    const { nonce } = await grpc().getNextAccountNonce(address);
    const tx = builder.addMetadata({ sender: address, nonce, expiry: TransactionExpiry.futureMinutes(10) }).build();
    const hash = await grpc().sendTransaction(await Transaction.signAndFinalize(tx, signer));
    const out: any = await grpc().waitForTransactionFinalization(hash);
    const hex = TransactionHash.toHexString(hash);
    if (out.summary?.transactionType === 'failed' || out.summary?.rejectReason) {
        throw new Error(`rejected ${explorer.tx(hex)}: ${JSON.stringify(out.summary.rejectReason ?? out.summary, jsonReplacer).slice(0, 400)}`);
    }
    return { hex, out };
}

export async function update(entrypoint: string, params: unknown, role = 'attestor') {
    const message = serializeUpdateContractParameters(ContractName.fromString(CONTRACT), EntrypointName.fromString(entrypoint), params, await moduleSchema());
    return send(
        role,
        Transaction.updateContract(
            { amount: CcdAmount.zero(), address: ContractAddress.create(registryIndex(), 0n), receiveName: ReceiveName.fromString(`${CONTRACT}.${entrypoint}`), message } as any,
            Energy.create(30_000n),
        ),
    );
}

export async function view(entrypoint: string, params: unknown) {
    const schema = await moduleSchema();
    const parameter = serializeUpdateContractParameters(ContractName.fromString(CONTRACT), EntrypointName.fromString(entrypoint), params, schema);
    const r: any = await grpc().invokeContract({
        contract: ContractAddress.create(registryIndex(), 0n),
        method: ReceiveName.fromString(`${CONTRACT}.${entrypoint}`),
        parameter,
    });
    if (r.tag !== 'success') throw new Error(`view ${entrypoint} failed: ${JSON.stringify(r, jsonReplacer).slice(0, 300)}`);
    return deserializeReceiveReturnValue(r.returnValue.buffer ?? r.returnValue, schema, ContractName.fromString(CONTRACT), EntrypointName.fromString(entrypoint));
}

/** Ticket attributes. Strings must be at most 31 bytes for Web3 ID proofs; integers are u64. */
export function ticketAttributes(ticketId: string) {
    return { eventId: 'DEMO-DK-SE-2026-12', dropId: 'drop-1', tier: 'B', ticketNo: ticketId, faceValueCents: 2500n };
}

/** The credential object a dApp passes to Wallet for Web's addWeb3IdCredential (holder id omitted; the wallet makes it). */
export function walletCredential(attrs: Record<string, string | bigint>) {
    return {
        $schema: './JsonSchema2023-fairseat-ticket.json',
        type: VC_TYPE,
        issuer: `did:ccd:${NETWORK.toLowerCase()}:sci:${registryIndex()}:0/issuer`,
        issuanceDate: new Date().toISOString(),
        credentialSubject: { attributes: attrs },
        credentialSchema: { id: SCHEMA_URL, type: 'JsonSchema2023' },
    };
}

/** Registers a credential for `holderPk` in our registry, then signs the attribute commitments with the issuer CLI. */
export async function issueToHolder(holderPk: string, attrs: Record<string, string | bigint>, validDays = 30) {
    if (!/^[0-9a-f]{64}$/.test(holderPk)) throw new Error('holder key must be 64 lowercase hex characters');
    const now = new Date();
    const until = new Date(now.getTime() + validDays * 24 * 3600_000);
    const tx = await update('registerCredential', {
        credential_info: {
            holder_id: holderPk,
            holder_revocable: true,
            valid_from: now.toISOString(),
            valid_until: { Some: [until.toISOString()] },
            metadata_url: { url: METADATA_URL, hash: { None: [] } },
        },
        auxiliary_data: [],
    });
    const cliIn = {
        globalContext: await grpc().getCryptographicParameters(),
        issuerContract: { index: Number(registryIndex()), subindex: 0 },
        holderPublicKey: holderPk,
        issuerSecretKey: issuerKey().sk,
        attributes: Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])),
    };
    const signed = JSON.parse(execFileSync(ISSUER_CLI, [], { input: JSON.stringify(cliIn, jsonReplacer) }).toString());
    return { registerTx: tx.hex, randomness: signed.randomness as Record<string, string>, signature: signed.signature as string, proof: signed.proof };
}

export async function revoke(holderPk: string, reason: string) {
    return update('revokeCredentialIssuer', { credential_id: holderPk, reason: { Some: [{ reason }] }, auxiliary_data: [] });
}

export async function credentialStatus(holderPk: string) {
    return JSON.parse(JSON.stringify(await view('credentialStatus', holderPk), jsonReplacer));
}
