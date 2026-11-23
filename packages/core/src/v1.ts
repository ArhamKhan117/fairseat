// Verify and Access (V1) helpers shared by the enrolment spike and the wallet test page.
// The attestor anchors requests and audit records; the fan key is a keyed hash of the revealed document values.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BlockHash, IdentityProviderDID, TransactionHash, TransactionStatusEnum } from '@concordium/web-sdk';
import { VerifiablePresentationV1, VerificationAuditRecordV1, VerificationRequestV1 } from '@concordium/web-sdk/wasm';
import { grpc, KEYS_DIR, NETWORK } from './chain.js';
import { signerFor } from './tx.js';

export const RESIDENCE_SET = ['DK', 'SE', 'NO', 'FI', 'IS'];

/** The organiser's fan-key secret: FAIRSEAT_ORGANISER_SECRET (64 hex) in a deployed service, else internal/keys. */
export function organiserSecret(): Buffer {
    const fromEnv = process.env.FAIRSEAT_ORGANISER_SECRET;
    if (fromEnv) {
        if (!/^[0-9a-f]{64}$/.test(fromEnv)) throw new Error('FAIRSEAT_ORGANISER_SECRET must be 64 hex characters');
        return Buffer.from(fromEnv, 'hex');
    }
    const p = path.join(KEYS_DIR, 'attestor-fankey.secret');
    if (!fs.existsSync(p)) fs.writeFileSync(p, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    return Buffer.from(fs.readFileSync(p, 'utf8').trim(), 'hex');
}

export const normDoc = (s: string) => s.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');
export function fanKey(secret: Buffer, docIssuer: string, docNo: string) {
    return crypto.createHmac('sha256', secret).update(`fairseat/fan-key/v1|${normDoc(docIssuer)}|${normDoc(docNo)}`).digest('hex');
}

export function attestorSigner() {
    // Through signerFor, so a deployed attestor uses FAIRSEAT_KEY_ATTESTOR rather than a local recovery phrase.
    const att = signerFor('attestor');
    return { sender: att.address, signer: att.signer };
}

/** Person identity providers only; Global FinReg (IdP 4) issues company identities. */
export async function personIssuers(): Promise<IdentityProviderDID[]> {
    const issuers: IdentityProviderDID[] = [];
    for await (const ip of grpc().getIdentityProviders()) if (ip.ipIdentity !== 4) issuers.push(new IdentityProviderDID(NETWORK, ip.ipIdentity));
    return issuers;
}

/**
 * `account` binds the proof to one of the fan's accounts (use it when that account must also pay or own the agent);
 * `any` lets the holder choose; Wallet for Web then proves from the identity.
 */
export type ClaimMode = 'account' | 'any';

export async function enrolmentClaims(mode: ClaimMode = 'any') {
    const stmts = (b: any) =>
        b.addMinimumAge(18).addMembership('countryOfResidence', RESIDENCE_SET).revealAttribute('idDocIssuer').revealAttribute('idDocNo');
    const builder = VerificationRequestV1.claimsBuilder();
    const issuers = await personIssuers();
    return (mode === 'account' ? builder.addAccountClaims(issuers, stmts) : builder.addAccountOrIdentityClaims(issuers, stmts)).getClaims();
}

/** Builds and anchors an enrolment request, and waits for the anchor to finalize (wallets refuse unfinalized anchors). */
export async function anchorEnrolmentRequest(connectionId: string, resourceId: string, mode: ClaimMode = 'any') {
    const claims = await enrolmentClaims(mode);
    const ctx = VerificationRequestV1.createSimpleContext(
        crypto.randomBytes(32),
        connectionId,
        resourceId,
        'Fairseat Fan Pass enrolment: 18+, Nordic residence, one-time document reveal',
    );
    const request = await VerificationRequestV1.createAndAnchor(grpc(), attestorSigner(), ctx, claims, { app: 'fairseat', purpose: 'fan-pass-enrolment' });
    await grpc().waitForTransactionFinalization(request.transactionRef);
    return { request, claims, vraTx: TransactionHash.toHexString(request.transactionRef) };
}

const givenKey = (g: { label: string; context: unknown }) => `${g.label}=${JSON.stringify(g.context)}`;

/**
 * Compares the request context with the presentation context and AWAITS the anchor block check.
 * web-sdk 12.1.0 `createChecked` calls its own async comparison without awaiting it, so a mismatch is not caught there.
 */
export async function checkContexts(request: VerificationRequestV1.Type, presentation: VerifiablePresentationV1.Type) {
    const rc: any = (request.toJSON() as any).context;
    const pc: any = (presentation.toJSON() as any).presentationContext;
    if (rc.given.length !== pc.given.length) throw new Error('context mismatch: number of given items');
    if (rc.requested.length !== pc.requested.length) throw new Error('context mismatch: number of requested items');
    const pGiven = new Set(pc.given.map(givenKey));
    for (const g of rc.given) if (!pGiven.has(givenKey(g))) throw new Error(`context mismatch: given ${g.label}`);
    for (const label of rc.requested) {
        if (!pc.requested.some((p: any) => p.label === label)) throw new Error(`context mismatch: requested ${label}`);
    }
    const bh = pc.requested.find((p: any) => p.label === 'BlockHash');
    if (!bh) throw new Error('presentation has no BlockHash context');
    const status: any = await grpc().getBlockItemStatus(request.transactionRef);
    if (status.status !== TransactionStatusEnum.Finalized) throw new Error('request anchor not finalized');
    if (!BlockHash.equals(status.outcome.blockHash, BlockHash.fromHexString(String(bh.context)))) {
        throw new Error('presentation block hash does not match the request anchor block');
    }
}

/** Reads revealed attribute values from a presentation's JSON form. */
export function revealedValues(vpJson: any): Record<string, string> {
    const out: Record<string, string> = {};
    for (const cred of vpJson.verifiableCredential ?? []) {
        for (const s of cred.credentialSubject?.statement ?? []) if (s.type === 'AttributeValue') out[s.attributeTag] = String(s.attributeValue);
    }
    return out;
}

/** Our verification wrapper: awaited context check, then the SDK's checks plus the audit anchor. */
export async function verifyAndAnchor(request: VerificationRequestV1.Type, vpJson: any) {
    const presentation = VerifiablePresentationV1.fromJSON(vpJson);
    await checkContexts(request, presentation);
    const res: any = await VerificationAuditRecordV1.createAndAnchor(
        crypto.randomUUID(),
        request,
        presentation,
        grpc(),
        { metadata: attestorSigner(), info: { app: 'fairseat', purpose: 'fan-pass-enrolment' } },
        { network: NETWORK },
    );
    if (res.type !== 'success') throw new Error(`verification failed: ${res.error?.message ?? 'unknown'}`);
    await grpc().waitForTransactionFinalization(res.result.anchorTransactionRef);
    return { vaaTx: TransactionHash.toHexString(res.result.anchorTransactionRef) };
}
