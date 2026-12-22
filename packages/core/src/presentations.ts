// Checking V0 Web3 ID presentations (Fan Pass at entry, ticket at the door) issued by our own registries.
// Concordium's hosted verifier checks the cryptography and that the credential is active on chain;
// we check the challenge is ours and fresh, the issuer registry and type, and read the revealed values.
import crypto from 'node:crypto';
import { createWeb3CommitmentInput, createWeb3IdDID, StatementTypes, VerifiablePresentation } from '@concordium/web-sdk';
import { getVerifiablePresentation, verifyPresentation } from '@concordium/web-sdk/wasm';
import { grpc, NETWORK } from './chain.js';
import { ContractClient } from './contract.js';
import { verifyWithHostedV0 } from './proofs.js';
import { VC_BASE_TYPE } from './web3id.js';

export type Statement =
    | { type: 'RevealAttribute'; attributeTag: string }
    | { type: 'AttributeInSet'; attributeTag: string; set: string[] };

export type CheckedPresentation = {
    holderKey: string;
    revealed: Record<string, string>;
    verifier: { status: number; body: string };
};

export class PresentationRefused extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
    }
}

/** Reads a presentation and checks everything except its cryptography: the challenge, issuer, type and the exact statements. */
export function readPresentation(presentation: string, challenge: string, registryIndex: bigint, credType: string, required: Statement[]): Omit<CheckedPresentation, 'verifier'> {
    let vp: any;
    try {
        vp = JSON.parse(presentation);
    } catch {
        throw new PresentationRefused('BAD_PRESENTATION', 'presentation is not JSON');
    }
    if (vp.presentationContext !== challenge) throw new PresentationRefused('WRONG_CHALLENGE', 'presentation is for another challenge');
    const creds = vp.verifiableCredential ?? [];
    if (creds.length !== 1) throw new PresentationRefused('BAD_PRESENTATION', 'exactly one credential expected');
    const c = creds[0];
    if (c.issuer !== `did:ccd:${NETWORK.toLowerCase()}:sci:${registryIndex}:0/issuer`) throw new PresentationRefused('WRONG_ISSUER', `credential is from ${c.issuer}`);
    if (!Array.isArray(c.type) || !c.type.includes(credType)) throw new PresentationRefused('WRONG_CREDENTIAL_TYPE', `credential is not a ${credType}`);
    const holderKey = String(c.credentialSubject?.id ?? '').split(':').pop() ?? '';
    const stmts: any[] = c.credentialSubject?.statement ?? [];
    const proofs: any[] = c.credentialSubject?.proof?.proofValue ?? [];
    // The statements proven must be exactly the ones we asked for, in order.
    if (JSON.stringify(stmts.map(normalise)) !== JSON.stringify(required.map(normalise))) {
        throw new PresentationRefused('WRONG_STATEMENTS', 'presentation does not prove the requested statements');
    }
    const revealed: Record<string, string> = {};
    stmts.forEach((s, i) => {
        if (s.type === 'RevealAttribute') revealed[s.attributeTag] = String(proofs[i]?.attribute ?? '');
    });
    return { holderKey, revealed };
}

/** Verifies `presentation` (the JSON string) for `challenge` against registry `registryIndex` and credential type `credType`. */
export async function checkPresentation(presentation: string, challenge: string, registryIndex: bigint, credType: string, required: Statement[]): Promise<CheckedPresentation> {
    const read = readPresentation(presentation, challenge, registryIndex, credType, required);
    const verifier = await verifyWithHostedV0(presentation);
    if (verifier.status !== 200) {
        const inactive = /not active/i.test(verifier.body);
        throw new PresentationRefused(inactive ? 'CREDENTIAL_NOT_ACTIVE' : 'PROOF_INVALID', `verifier: ${verifier.body.slice(0, 200)}`);
    }
    return { ...read, verifier };
}

/**
 * Verifies a presentation's cryptography on this machine against the issuer key of its registry contract. Unlike the hosted
 * verifier it does not ask whether the credential is still active, so a proof made in time can be checked long afterwards.
 */
export async function proofHolds(presentation: string, registryIndex: bigint): Promise<boolean> {
    const issuerPk = String(await new ContractClient('credential_registry', registryIndex).view('issuer'));
    try {
        verifyPresentation(VerifiablePresentation.fromString(presentation), await grpc().getCryptographicParameters(), [{ type: 'web3', issuerPk }]);
        return true;
    } catch {
        return false;
    }
}

const normalise = (s: any) => ({ type: s.type, attributeTag: s.attributeTag, ...(s.set ? { set: [...s.set].map(String).sort() } : {}) });

export const newChallenge = () => crypto.randomBytes(32).toString('hex');

/** Holder side: build a V0 presentation from a credential's secrets (what the fan agent does). */
export async function buildPresentation(p: {
    registryIndex: bigint;
    credType: string;
    holderSk: string;
    holderPk: string;
    attributes: Record<string, string | bigint>;
    randomness: Record<string, string>;
    signature: string;
    statements: Statement[];
    challenge: string;
}) {
    const did = createWeb3IdDID(NETWORK, p.holderPk, p.registryIndex, 0n);
    const statement = p.statements.map((s) =>
        s.type === 'RevealAttribute'
            ? { type: StatementTypes.RevealAttribute, attributeTag: s.attributeTag }
            : { type: StatementTypes.AttributeInSet, attributeTag: s.attributeTag, set: s.set },
    );
    const vp = getVerifiablePresentation({
        request: { challenge: p.challenge, credentialStatements: [{ id: did, statement, type: [...VC_BASE_TYPE, p.credType] }] } as any,
        globalContext: await grpc().getCryptographicParameters(),
        commitmentInputs: [createWeb3CommitmentInput(p.holderSk, { id: did, attributes: p.attributes as any }, p.randomness, p.signature)],
    });
    return vp.toString();
}

/** What the box office asks of a Fan Pass at entry. */
export const FAN_PASS_ENTRY_STATEMENTS: Statement[] = [
    { type: 'RevealAttribute', attributeTag: 'fanId' },
    { type: 'RevealAttribute', attributeTag: 'agentId' },
    { type: 'AttributeInSet', attributeTag: 'ageOver18', set: ['yes'] },
    { type: 'AttributeInSet', attributeTag: 'residence', set: ['NORDIC'] },
];

/** What the door asks of a ticket: the event, and the tier revealed; never the fan. */
export const doorStatements = (eventId: string): Statement[] => [
    { type: 'AttributeInSet', attributeTag: 'eventId', set: [eventId] },
    { type: 'RevealAttribute', attributeTag: 'tier' },
    { type: 'RevealAttribute', attributeTag: 'ticketNo' },
];
