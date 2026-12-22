// Plain-language explanations for the reason codes the Fairseat services return.
// The code itself is always shown too, so a fan or organiser can quote it.

const REASONS: Record<string, string> = {
    // Transport
    UNREACHABLE: 'The service could not be reached. It may not be running, or it may not allow requests from this page.',
    TIMEOUT: 'The service took too long to answer. On-chain steps can be slow; try again in a moment.',
    BAD_RESPONSE: 'The service answered with something this page cannot read.',
    INTERNAL: 'The service hit an internal error.',
    CONTRACT_REJECTED: 'The drops contract rejected the transaction.',

    // Attestor: enrolment
    UNKNOWN_ENROLMENT: 'This enrolment link is not known to the attestor. Ask your agent for a fresh link.',
    WRONG_STEP: 'This step does not match where the enrolment is. Reload the page to see its current state.',
    NO_REQUEST: 'The proof request was used or is missing. Start the proof again.',
    NOT_ACCOUNT_PROOF:
        'The proof came from your identity rather than from an account. Prove from the account that owns your agent; an identity-only proof (for example from the Concordium ID App) cannot be tied to that account.',
    NOT_AGENT_OWNER: 'The account that made the proof does not own this agent in the Agent Registry. Switch the wallet to the owner account and prove again.',
    NO_DOCUMENT_REVEAL: 'The proof did not show the document issuer and number, which the attestor needs once to count one allowance per identity document per organiser.',
    BAD_TX_HASH: 'The wallet did not return a valid transaction hash.',
    CONSENT_MISMATCH: 'The transaction on chain is not this mandate sent from the agent owner account.',
    BAD_HOLDER_KEY: 'The agent sent an invalid key for its Fan Pass.',
    BAD_MANDATE: 'The proposed mandate limits are out of range.',
    NOT_YOUR_ENROLMENT: 'This enrolment belongs to another agent.',

    // Attestor: agent setup
    UNKNOWN_SETUP: 'This setup link is not known. Run the setup command again for a fresh link.',
    OWNER_IS_AGENT: "This is the agent's own account. Switch the wallet to your main account; the agent keeps its separate one.",
    UNKNOWN_ACCOUNT: 'This account is not on Concordium testnet.',

    // Box office
    UNKNOWN_DROP: 'This drop is not listed at the box office.',
    TERMS_HASH_MISMATCH: 'These terms do not hash to the terms hash anchored on chain for this drop.',
    NOT_OUR_DROP: 'The box office is not the operator of this drop on chain.',
    BAD_VIEW_REQUEST: 'The signed request was not in the expected form or is older than five minutes. Sign again.',
    BAD_SIGNATURE: 'The signature is not from this account. Sign again with the connected account.',
    NOT_DRAWN: 'The draw has not happened yet.',
    UNKNOWN_TERMS: 'No drop with these terms is listed at the box office.',
    BAD_PURPOSE: 'The challenge purpose must be entry or door.',
    UNKNOWN_CHALLENGE: 'This challenge was not issued by this door for this drop.',
    REPLAYED_PROOF: 'This challenge was already used. Each proof answers exactly one challenge.',
    CHALLENGE_EXPIRED: 'The challenge expired before the proof arrived.',
    TICKET_NOT_VALID: 'This ticket was already used, returned or cancelled.',
    TICKET_WRONG_CHALLENGE: 'The proof answers a different challenge from the one on this screen.',
    TICKET_WRONG_ISSUER: 'The credential was not issued by this drop contract.',
    TICKET_WRONG_CREDENTIAL_TYPE: 'The credential is not a Fairseat ticket.',
    TICKET_WRONG_STATEMENTS: 'The proof does not prove what the door asks: this event, the tier and the ticket number.',
    TICKET_PROOF_INVALID: 'The proof did not verify.',
    TICKET_BAD_PRESENTATION: 'This is not a readable ticket proof.',

    // Door staff and phone tickets
    STAFF_ONLY: 'This needs a staff link from the organiser. The link may have expired or been withdrawn.',
    ORGANISER_SIGN_IN: 'Your organiser session has ended. Sign in again.',
    NOT_THE_ORGANISER: 'This account is not the organiser of these drops. Switch the wallet to the organiser account.',
    BAD_SIGN_IN: 'The sign-in message was not in the expected form or is older than five minutes. Sign again.',
    BAD_LABEL: 'Use 1 to 40 letters, digits or simple punctuation for the name.',
    LABEL_TAKEN: 'There is already a link with this name for this event. Withdraw it first, or use another name.',
    UNKNOWN_EVENT: 'No drop for this event is listed here.',
    EVENT_ENDED: 'This event is over.',
    ALREADY_ADMITTED: 'This ticket was already used.',
    WRONG_EVENT: 'This ticket is for another event.',
    NOT_A_TICKET: 'This code is not a Fairseat ticket.',
    PASS_EXPIRED: "This code is out of date. Ask the fan to show the live ticket page on their phone, not a picture of it.",
    PASS_INVALID: 'This code was not made by a ticket phone.',
    UNKNOWN_PHONE_TICKET: 'This phone ticket is not known here. Ask the fan to move the ticket to their phone again.',
    PHONE_REPLACED: 'This ticket was moved to another phone. Only the latest phone works.',
    UNKNOWN_TICKET: 'There is no such ticket in the drops contract.',

    // Draw service
    UNKNOWN_COMMITMENT: 'The draw service does not know this commitment.',
    COMMITMENT_MISMATCH: 'The drop on chain anchored a different draw commitment.',

    // Wallet
    WALLET_NOT_FOUND: 'Concordium Wallet for Web was not found in this browser.',
    WALLET_REJECTED: 'The request was declined in the wallet.',
    WALLET_WRONG_NETWORK: 'The wallet is not on Concordium testnet. Switch it to Testnet and reconnect.',
    WALLET_ERROR: 'The wallet reported an error.',
};

export function explainReason(code: string): string | undefined {
    return REASONS[code];
}
