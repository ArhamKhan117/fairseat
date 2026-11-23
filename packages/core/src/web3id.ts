// Web3 ID (CIS-4) credentials for the main build: issuer keys, commitment signing with the issuer CLI,
// and the Fan Pass registry (an instance of Concordium's credential-registry example).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ed25519 } from '@noble/curves/ed25519';
import { grpc, jsonReplacer, KEYS_DIR, NETWORK, REPO_ROOT, SITE } from './chain.js';
import { ContractClient } from './contract.js';

export const ISSUER_CLI = process.env.FAIRSEAT_ISSUER_CLI ?? path.join(REPO_ROOT, 'tools', 'web3id-issuer', 'target', 'release', 'web3id-issuer');
export const VC_BASE_TYPE = ['VerifiableCredential', 'ConcordiumVerifiableCredential'];
export type Attributes = Record<string, string | bigint>;

/** An Ed25519 issuer key from `envVar` (hex secret) or from a key file under internal/keys (created on first use). */
export function issuerKey(envVar: string, file: string): { sk: string; pk: string } {
    const fromEnv = process.env[envVar];
    const sk = fromEnv ?? (() => {
        const p = path.join(KEYS_DIR, file);
        if (!fs.existsSync(p)) {
            const fresh = Buffer.from(ed25519.utils.randomPrivateKey()).toString('hex');
            fs.writeFileSync(p, JSON.stringify({ sk: fresh, pk: Buffer.from(ed25519.getPublicKey(Buffer.from(fresh, 'hex'))).toString('hex') }), { mode: 0o600 });
        }
        return JSON.parse(fs.readFileSync(p, 'utf8')).sk as string;
    })();
    if (!/^[0-9a-f]{64}$/.test(sk)) throw new Error(`${envVar}: issuer key must be 64 hex characters`);
    return { sk, pk: Buffer.from(ed25519.getPublicKey(Buffer.from(sk, 'hex'))).toString('hex') };
}

/** Signs attribute commitments for `holderPk` in registry `registryIndex` (Concordium's SignedCommitments, via our Rust CLI). */
export async function signCommitments(registryIndex: bigint, holderPk: string, attrs: Attributes, issuerSk: string) {
    if (!/^[0-9a-f]{64}$/.test(holderPk)) throw new Error('holder key must be 64 lowercase hex characters');
    const input = {
        globalContext: await grpc().getCryptographicParameters(),
        issuerContract: { index: Number(registryIndex), subindex: 0 },
        holderPublicKey: holderPk,
        issuerSecretKey: issuerSk,
        attributes: Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])),
        network: NETWORK.toLowerCase(),
    };
    const out = JSON.parse(execFileSync(ISSUER_CLI, [], { input: JSON.stringify(input, jsonReplacer) }).toString());
    return { randomness: out.randomness as Record<string, string>, signature: out.signature as string, proof: out.proof };
}

/** The credential object a dApp passes to Wallet for Web's addWeb3IdCredential (the wallet fills in the holder id). */
export function walletCredential(registryIndex: bigint, credType: string, schemaUrl: string, attrs: Attributes) {
    return {
        $schema: './JsonSchema2023-fairseat.json',
        type: [...VC_BASE_TYPE, credType],
        issuer: `did:ccd:${NETWORK.toLowerCase()}:sci:${registryIndex}:0/issuer`,
        issuanceDate: new Date().toISOString(),
        credentialSubject: { attributes: attrs },
        credentialSchema: { id: schemaUrl, type: 'JsonSchema2023' },
    };
}

export type RegistryConfig = {
    index: bigint;
    issuerRole: string;
    credType: string;
    schemaUrl: string;
    metadataUrl: string;
    issuerKeyEnv: string;
    issuerKeyFile: string;
};

/** A CIS-4 registry from Concordium's credential-registry example, where an issuer account registers credentials. */
export class Cis4Registry {
    readonly client: ContractClient;
    constructor(readonly cfg: RegistryConfig) {
        this.client = new ContractClient('credential_registry', cfg.index);
    }

    issuerKey() {
        return issuerKey(this.cfg.issuerKeyEnv, this.cfg.issuerKeyFile);
    }

    /** Registers a credential for `holderPk`, then signs its commitments. */
    async issue(holderPk: string, attrs: Attributes, validDays: number) {
        const now = new Date();
        const tx = await this.client.update(this.cfg.issuerRole, 'registerCredential', {
            credential_info: {
                holder_id: holderPk,
                holder_revocable: true,
                valid_from: now.toISOString(),
                valid_until: { Some: [new Date(now.getTime() + validDays * 86_400_000).toISOString()] },
                metadata_url: { url: this.cfg.metadataUrl, hash: { None: [] } },
            },
            auxiliary_data: [],
        });
        const signed = await signCommitments(this.cfg.index, holderPk, attrs, this.issuerKey().sk);
        return { registerTx: tx.hash, ...signed };
    }

    revoke(holderPk: string, reason: string) {
        return this.client.update(this.cfg.issuerRole, 'revokeCredentialIssuer', { credential_id: holderPk, reason: { Some: [{ reason }] }, auxiliary_data: [] });
    }

    status(holderPk: string) {
        return this.client.view('credentialStatus', holderPk);
    }
}

const FANPASS_STATE = path.join(REPO_ROOT, 'internal', 'state', 'fanpass.json');
export const FANPASS_TYPE = 'FairseatFanPass';

/** The Fan Pass registry: `FAIRSEAT_FANPASS_REGISTRY` (index) or internal/state/fanpass.json. */
/** The tracked testnet deployment (contract addresses and agents), used when nothing local overrides it. */
export function deployments(): any {
    return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'testnet.json'), 'utf8'));
}

export function fanPassRegistry(): Cis4Registry {
    const index =
        process.env.FAIRSEAT_FANPASS_REGISTRY ??
        (fs.existsSync(FANPASS_STATE) ? JSON.parse(fs.readFileSync(FANPASS_STATE, 'utf8')).index : deployments().fanPassRegistry.index);
    return new Cis4Registry({
        index: BigInt(index),
        issuerRole: 'attestor',
        credType: FANPASS_TYPE,
        schemaUrl: `${SITE}/credentials/fanpass-schema.json`,
        metadataUrl: `${SITE}/credentials/fanpass-metadata.json`,
        issuerKeyEnv: 'FAIRSEAT_FANPASS_ISSUER_SK',
        issuerKeyFile: 'fanpass-issuer.key.json',
    });
}
export const fanPassStatePath = FANPASS_STATE;
