// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// The CIS-4 part of this file (credential types, events, revocation,
// views and their serialization) is copied from Concordium's
// `examples/credential-registry/src/lib.rs`
// (github.com/Concordium/concordium-rust-smart-contracts, commit a760ba0d,
// MPL-2.0) and adapted. The Fairseat drop logic is new.

//! Fairseat drops contract (`fairseat_drops`).
//!
//! One contract holds the drop rules, the entries, the on-chain draw, the
//! reservations, the payment records, the tickets and the refund
//! obligations. It is also the CIS-4 credential registry for the tickets
//! (credential type `FairseatTicket`), byte compatible with Concordium's
//! credential-registry example. `SPEC.md` is the specification and
//! `NOTES.md` documents the interface.
//!
//! Money never touches the contract: fans pay the organiser account to
//! account and the contract records the obligation and the payment hash.
#![no_std]

use concordium_cis2::*;
use concordium_std::*;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// The standard identifier for the CIS-4: Credential Registry Standard.
pub const CIS4_STANDARD_IDENTIFIER: StandardIdentifier<'static> =
    StandardIdentifier::new_unchecked("CIS-4");

/// List of supported standards by this contract address.
pub const SUPPORTS_STANDARDS: [StandardIdentifier<'static>; 2] =
    [CIS0_STANDARD_IDENTIFIER, CIS4_STANDARD_IDENTIFIER];

/// The only credential type this registry accepts.
pub const TICKET_CREDENTIAL_TYPE: &str = "FairseatTicket";

/// Maximum number of entries in one drop. The draw is ranked in pages
/// (`drawPage`), and every call that touches the draw order costs in
/// proportion to its own work, so this only bounds the number of pages.
pub const MAX_ENTRIES_PER_DROP: u32 = 100_000;

/// Maximum number of drop keys in one `drawPage`, so a full page stays well
/// under 500,000 energy. See `NOTES.md` for the measured energy.
pub const MAX_DRAW_PAGE: u32 = 400;

/// Maximum supply of one drop.
pub const MAX_SUPPLY: u32 = 20_000;

/// Maximum `cap_per_fan`. `lapse` hands every released seat to the waitlist
/// in one call, so the seats one entry can hold bound its energy. See
/// `NOTES.md` for the measured energy.
pub const MAX_CAP_PER_FAN: u32 = 1_000;

/// Maximum number of CIS-4 `Revoke` events that `cancelDrop`,
/// `voidUnrevealed` and `emitCancelRevokes` log in one call; the rest follow
/// in later `emitCancelRevokes` calls.
pub const MAX_REVOKES_PER_CALL: u32 = 500;

/// How long after `entry_closes` the draw may still be revealed. From then
/// on `draw` refuses and anyone may void the drop with `voidUnrevealed`.
pub const REVEAL_WINDOW: Duration = Duration::from_hours(1);

/// Maximum number of tickets in one reservation, so that a paid reservation
/// can always be confirmed: its parameter, energy and logs stay small (a
/// 32-ticket `confirm` uses about 35,000 energy). A fan with a larger
/// allowance reserves in several rounds.
pub const MAX_TICKETS_PER_RESERVATION: u32 = 32;

/// Maximum length in bytes of URLs and reasons.
pub const MAX_STRING: usize = 256;

/// Maximum length in bytes of a token id.
pub const MAX_TOKEN_ID: usize = 32;

/// Maximum size in bytes of one logged event.
pub const MAX_LOG_SIZE: usize = constants::MAX_LOG_SIZE;

/// Domain separation prefix of the holder's ticket return signature.
pub const RETURN_DOMAIN: &[u8] = b"FAIRSEAT:RETURN";

/// A message prefix for revocation requests by holders and revocation
/// authorities (CIS-4 example).
pub const SIGNATURE_DOMAIN: &str = "WEB3ID:REVOKE";

/// Revocation reason logged when a holder returns a ticket.
pub const REASON_RETURNED: &str = "returned";

/// Revocation reason logged when a ticket is admitted at the door.
pub const REASON_ADMITTED: &str = "admitted";

/// Revocation reason logged for every valid ticket when a drop is cancelled.
pub const REASON_CANCELLED: &str = "cancelled";

/// Cancellation reason recorded by `voidUnrevealed`.
pub const REASON_NOT_REVEALED: &str = "draw not revealed";

// ---------------------------------------------------------------------------
// CIS-4 types (from the credential-registry example)
// ---------------------------------------------------------------------------

/// Credential type is a string that corresponds to the value of the "name"
/// attribute of the JSON credential schema.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct CredentialType {
    #[concordium(size_length = 1)]
    pub credential_type: String,
}

/// A schema reference is a schema URL pointing to the JSON
/// schema for a verifiable credential.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct SchemaRef {
    pub schema_ref: MetadataUrl,
}

impl From<MetadataUrl> for SchemaRef {
    fn from(schema_ref: MetadataUrl) -> Self {
        SchemaRef { schema_ref }
    }
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub enum CredentialStatus {
    Active,
    Revoked,
    Expired,
    NotActivated,
}

/// Credentials are identified by a holder's public key.
/// Each ticket has its own fresh key pair.
pub type CredentialHolderId = PublicKeyEd25519;

/// Public data of a verifiable credential.
#[derive(Serial, DeserialWithState, Debug)]
#[concordium(state_parameter = "S")]
pub struct CredentialEntry<S: HasStateApi> {
    /// If this flag is set to `true` the holder can send a signed message to
    /// revoke their credential.
    pub holder_revocable: bool,
    /// The date from which the credential is considered valid.
    pub valid_from: Timestamp,
    /// After this date, the credential becomes expired. `None` corresponds to a
    /// credential that cannot expire.
    pub valid_until: Option<Timestamp>,
    /// The nonce is used to avoid replay attacks when checking the holder's
    /// signature on a revocation or return message.
    pub revocation_nonce: u64,
    /// Revocation flag.
    pub revoked: bool,
    /// Metadata URL of the credential (not to be confused with the metadata URL
    /// of the **issuer**).
    pub metadata_url: StateBox<MetadataUrl, S>,
}

impl<S: HasStateApi> CredentialEntry<S> {
    /// Compute the credential status based on validity dates and the revocation
    /// flag. If a VC is revoked the status will be `Revoked` regardless the
    /// validity dates. This does not look at the drop; see
    /// `State::effective_status`.
    fn get_status(&self, now: Timestamp) -> CredentialStatus {
        if self.revoked {
            return CredentialStatus::Revoked;
        }
        if self
            .valid_until
            .is_some_and(|valid_until| valid_until < now)
        {
            return CredentialStatus::Expired;
        }
        if now < self.valid_from {
            return CredentialStatus::NotActivated;
        }
        CredentialStatus::Active
    }

    fn info(&self, holder_id: CredentialHolderId) -> CredentialInfo {
        CredentialInfo {
            holder_id,
            holder_revocable: self.holder_revocable,
            valid_from: self.valid_from,
            valid_until: self.valid_until,
            metadata_url: self.metadata_url.clone(),
        }
    }
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct CredentialInfo {
    /// The holder's identifier is a public key.
    pub holder_id: CredentialHolderId,
    /// If this flag is set to `true` the holder can send a signed message to
    /// revoke their credential.
    pub holder_revocable: bool,
    /// The date from which the credential is considered valid.
    pub valid_from: Timestamp,
    /// After this date, the credential becomes expired. `None` corresponds to a
    /// credential that cannot expire.
    pub valid_until: Option<Timestamp>,
    /// Link to the metadata of this credential.
    pub metadata_url: MetadataUrl,
}

/// Parameters for registering a credential. `registerCredential` always
/// rejects in this contract; the type is kept so the CIS-4 schema is complete.
#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct RegisterCredentialParam {
    /// Public credential data.
    pub credential_info: CredentialInfo,
    /// Any additional data required by the issuer in the registration process.
    #[concordium(size_length = 2)]
    pub auxiliary_data: Vec<u8>,
}

/// Response to a credential data query.
#[derive(Serialize, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct CredentialQueryResponse {
    pub credential_info: CredentialInfo,
    /// A schema URL pointing to the JSON schema for a verifiable
    /// credential.
    pub schema_ref: SchemaRef,
    /// The nonce is used to avoid replay attacks when checking the holder's
    /// signature on a revocation or return message.
    pub revocation_nonce: u64,
}

/// Data for events of registering and updating a credential.
/// Used by the tagged event `Event`.
#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct CredentialEventData {
    /// A public key of the credential's holder.
    pub holder_id: PublicKeyEd25519,
    /// A reference to the credential JSON schema.
    pub schema_ref: SchemaRef,
    /// Type of the credential.
    pub credential_type: CredentialType,
    /// The original credential's metadata.
    pub metadata_url: MetadataUrl,
}

/// A type for specifying who is revoking a credential, when registering a
/// revocation event.
#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub enum Revoker {
    Issuer,
    Holder,
    /// `Other` is used for the cases when the revoker is not the issuer or
    /// holder. In this contract it is a revocation authority, which is
    /// identified using a public key.
    Other(PublicKeyEd25519),
}

/// A short comment on a reason of revoking a credential.
/// The string is of a limited size of 255 bytes in order to fit into a single
/// log entry along with other data.
#[derive(PartialEq, Eq, Debug, Serialize, SchemaType, Clone)]
pub struct Reason {
    #[concordium(size_length = 1)]
    pub reason: String,
}

impl From<String> for Reason {
    fn from(reason: String) -> Self {
        Reason { reason }
    }
}

/// An untagged revocation event.
/// For a tagged version use `Event`.
#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct RevokeCredentialEvent {
    /// A public key of the credential's holder.
    pub holder_id: CredentialHolderId,
    /// Who revokes the credential.
    pub revoker: Revoker,
    /// An optional text clarifying the revocation reasons.
    pub reason: Option<Reason>,
}

/// An untagged credential metadata event. Emitted when updating the credential
/// metadata. For a tagged version use `Event`.
#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct CredentialMetadataEvent {
    pub credential_id: CredentialHolderId,
    pub metadata_url: MetadataUrl,
}

/// The schema reference has been updated for the credential type.
#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct CredentialSchemaRefEvent {
    pub credential_type: CredentialType,
    pub schema_ref: SchemaRef,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub enum RevocationKeyAction {
    Register,
    Remove,
}

/// An untagged revocation key event.
/// Emitted when keys are registered and removed.
/// For a tagged version use `Event`.
#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct RevocationKeyEvent {
    /// The public key that is registered/removed
    pub key: PublicKeyEd25519,
    /// A register/remove action.
    pub action: RevocationKeyAction,
}

/// Init parameters, with the same fields and serialization as the
/// credential-registry example.
#[derive(Serialize, SchemaType)]
pub struct InitParams {
    /// The issuer's metadata.
    pub issuer_metadata: MetadataUrl,
    /// The type of credentials for this registry; must be `FairseatTicket`.
    pub credential_type: CredentialType,
    /// The credential schema for this registry.
    pub schema: SchemaRef,
    /// Ignored: the account that initialises the contract is the admin.
    pub issuer_account: Option<AccountAddress>,
    /// The issuer's public key.
    pub issuer_key: PublicKeyEd25519,
    /// Revocation keys available right after initialization.
    #[concordium(size_length = 1)]
    pub revocation_keys: Vec<PublicKeyEd25519>,
}

/// Metadata of the signature.
#[derive(Serialize, SchemaType, Clone)]
pub struct SigningData {
    /// The contract_address that the signature is intended for.
    pub contract_address: ContractAddress,
    /// The entry_point that the signature is intended for.
    pub entry_point: OwnedEntrypointName,
    /// A nonce to prevent replay attacks.
    pub nonce: u64,
    /// A timestamp to make signatures expire.
    pub timestamp: Timestamp,
}

/// A parameter type for revoking a credential by the holder.
#[derive(Serialize, SchemaType)]
pub struct RevokeCredentialHolderParam {
    pub signature: SignatureEd25519,
    pub data: RevocationDataHolder,
}

impl RevokeCredentialHolderParam {
    /// Prepare the message bytes for the holder.
    fn message_bytes(&self, bytes: &mut Vec<u8>) -> ContractResult<()> {
        self.data
            .serial(bytes)
            .map_err(|_| ContractError::SerializationError)
    }
}

/// The parameter type for the contract function
/// `serializationHelperHolderRevoke`.
#[derive(Serialize, SchemaType)]
pub struct RevocationDataHolder {
    /// Id of the credential to revoke.
    pub credential_id: CredentialHolderId,
    /// Info about the signature.
    pub signing_data: SigningData,
    /// (Optional) reason for revoking the credential.
    pub reason: Option<Reason>,
}

/// A parameter type for revoking a credential by the issuer.
#[derive(Serialize, SchemaType)]
pub struct RevokeCredentialIssuerParam {
    /// Id of the credential to revoke.
    pub credential_id: CredentialHolderId,
    /// (Optional) reason for revoking the credential.
    pub reason: Option<Reason>,
    /// Any additional data; not used by this contract.
    #[concordium(size_length = 2)]
    pub auxiliary_data: Vec<u8>,
}

/// A parameter type for revoking a credential by a revocation authority.
#[derive(Serialize, SchemaType)]
pub struct RevokeCredentialOtherParam {
    pub signature: SignatureEd25519,
    pub data: RevocationDataOther,
}

impl RevokeCredentialOtherParam {
    /// Prepare the message bytes for a revocation authority.
    fn message_bytes(&self, bytes: &mut Vec<u8>) -> ContractResult<()> {
        self.data
            .serial(bytes)
            .map_err(|_| ContractError::SerializationError)
    }
}

#[derive(Serialize, SchemaType)]
pub struct RevocationDataOther {
    /// Id of the credential to revoke.
    pub credential_id: CredentialHolderId,
    /// Info about the signature.
    pub signing_data: SigningData,
    /// The key with which the revocation payload is signed.
    pub revocation_key: PublicKeyEd25519,
    /// (Optional) reason for revoking the credential.
    pub reason: Option<Reason>,
}

#[derive(Serialize, SchemaType)]
pub struct RegisterPublicKeyParameters {
    #[concordium(size_length = 2)]
    pub keys: Vec<PublicKeyEd25519>,
    /// Any additional data; not used by this contract.
    #[concordium(size_length = 2)]
    pub auxiliary_data: Vec<u8>,
}

#[derive(Serialize, SchemaType)]
pub struct RemovePublicKeyParameters {
    #[concordium(size_length = 2)]
    pub keys: Vec<PublicKeyEd25519>,
    /// Any additional data; not used by this contract.
    #[concordium(size_length = 2)]
    pub auxiliary_data: Vec<u8>,
}

/// A response type for the registry metadata request.
#[derive(Serialize, SchemaType, Debug, PartialEq, Eq)]
pub struct MetadataResponse {
    /// A reference to the issuer's metadata.
    pub issuer_metadata: MetadataUrl,
    /// The type of credentials used.
    pub credential_type: CredentialType,
    /// A reference to the JSON schema corresponding to this type.
    pub credential_schema: SchemaRef,
}

#[derive(Serialize, SchemaType)]
pub struct CredentialMetadataParam {
    /// The id of the credential to update.
    pub credential_id: CredentialHolderId,
    /// The new metadata URL.
    pub metadata_url: MetadataUrl,
}

// ---------------------------------------------------------------------------
// Fairseat types
// ---------------------------------------------------------------------------

/// Drop identifier, sequential from 0.
pub type DropId = u64;

/// `HMAC(organiser secret, "fairseat/drop-key/v1|" + dropId + "|" + fanId)`,
/// computed off chain.
pub type DropKey = HashSha2256;

/// Reservation identifier, sequential from 0, global.
pub type ReservationId = u64;

/// The hash of the finalized x402 transfer.
pub type PaymentHash = HashSha2256;

/// The namespace of payment and refund hashes: the first 29 bytes of the
/// organiser's account address, which all 2^24 aliases of the account share.
/// Payment and refund hashes are unique per organiser, not per contract, so
/// another organiser's drop can never claim or block this organiser's hashes.
pub type HashScope = [u8; 29];

/// The hash scope of an organiser account.
pub fn hash_scope(organiser: &AccountAddress) -> HashScope {
    let mut scope = [0u8; 29];
    scope.copy_from_slice(&organiser.0[..29]);
    scope
}

/// The 32-byte draw secret whose sha256 is the drop's `draw_commitment`.
/// Serialized as 32 raw bytes (like `[u8; 32]`); its schema type is a byte
/// array, so its JSON form is 64 hex characters.
#[derive(Serialize, PartialEq, Eq, Clone, Copy, Debug)]
pub struct DrawSecret(pub [u8; 32]);

impl schema::SchemaType for DrawSecret {
    fn get_type() -> schema::Type {
        schema::Type::ByteArray(32)
    }
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub enum DropStatus {
    /// Entries are accepted inside the window.
    Open,
    /// Allocations are fixed; reservations and confirmations are allowed.
    Drawn,
    /// Terminal.
    Cancelled,
    /// The draw is revealed and the entries are being ranked in pages
    /// (`drawPage`); nothing can be reserved yet. Appended in 3.0.0, so the
    /// earlier variants keep their tags.
    Drawing,
}

/// The phase a drop was in when it was cancelled.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub enum CancelPhase {
    /// Before the draw: no allocations and no tickets existed.
    Open,
    /// After the draw: allocations, reservations and tickets may exist.
    Drawn,
    /// While the draw was being ranked: some allocations, no reservations and
    /// no tickets existed.
    Drawing,
}

/// Why a drop was cancelled.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub enum CancelKind {
    /// The organiser called `cancelDrop`.
    Organiser,
    /// Anyone called `voidUnrevealed` after the reveal deadline passed.
    Unrevealed,
}

/// The record of a cancellation, stored on the drop.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct Cancellation {
    pub kind: CancelKind,
    pub phase: CancelPhase,
    /// The sender of the cancelling transaction.
    pub by: Address,
    pub at: Timestamp,
    pub reason: String,
}

/// Parameter of `createDrop`.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct CreateDropParams {
    /// The box-office agent's account.
    pub operator: AccountAddress,
    /// sha256 of the terms JSON published at `terms_url`.
    pub terms_hash: HashSha2256,
    pub terms_url: String,
    /// Payment token, for example `EUDemo`.
    pub token_id: String,
    pub token_decimals: u8,
    /// Atomic token units per ticket.
    pub price: u64,
    pub supply: u32,
    pub cap_per_fan: u32,
    pub entry_opens: Timestamp,
    pub entry_closes: Timestamp,
    /// Presale eligibility is checked off chain; the contract records the rule.
    pub presale_closes: Option<Timestamp>,
    /// Tickets are valid until then.
    pub event_ends: Timestamp,
    pub reservation_ttl: Duration,
    /// How long an entry has to buy its allocation after it last grew; then
    /// anyone may `lapse` the unbought seats to the waitlist.
    pub buy_window: Duration,
    /// sha256 of the 32-byte draw secret.
    pub draw_commitment: HashSha2256,
    /// CIS-4 credential metadata for this drop's tickets.
    pub ticket_metadata: MetadataUrl,
}

/// The revealed draw inputs and the resulting seed.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct DrawRecord {
    pub secret: DrawSecret,
    pub block_hash: HashSha2256,
    pub seed: HashSha2256,
}

/// The score and entry index of the last entry ranked by `drawPage`. The
/// next ranked entry must be strictly greater in `(score, index)` order.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct LastRanked {
    /// `sha256(seed || drop_key)`.
    pub score: HashSha2256,
    pub index: u32,
}

/// A drop, as stored and as returned by the `drop` view.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct DropRecord {
    /// The account that sent `createDrop`; the payee.
    pub organiser: AccountAddress,
    pub operator: AccountAddress,
    pub terms_hash: HashSha2256,
    pub terms_url: String,
    pub token_id: String,
    pub token_decimals: u8,
    pub price: u64,
    pub supply: u32,
    pub cap_per_fan: u32,
    pub entry_opens: Timestamp,
    pub entry_closes: Timestamp,
    pub presale_closes: Option<Timestamp>,
    pub event_ends: Timestamp,
    pub reservation_ttl: Duration,
    pub buy_window: Duration,
    pub draw_commitment: HashSha2256,
    pub ticket_metadata: MetadataUrl,
    pub status: DropStatus,
    /// Set when the drop is cancelled: by whom, how, when and in which phase.
    pub cancellation: Option<Cancellation>,
    pub entry_count: u32,
    /// `sha256(entries_hash || drop_key || quantity as u32 LE)` over all
    /// entries, starting from 32 zero bytes.
    pub entries_hash: HashSha2256,
    /// Set by `draw`.
    pub draw: Option<DrawRecord>,
    /// Entries ranked so far by `drawPage`; equals `entry_count` once the
    /// drop is `Drawn`. The next page starts at this rank.
    pub ranked: u32,
    /// The last ranked entry; `None` until the first page.
    pub last_ranked: Option<LastRanked>,
    /// Ranks `0..draw_winners` got seats from the draw.
    pub draw_winners: u32,
    /// The buy deadline of every allocation made by the draw: the time the
    /// last page was ranked (or the reveal, with no entries) plus
    /// `buy_window`. Set when the drop becomes `Drawn`.
    pub draw_buy_by: Option<Timestamp>,
    /// Sum of the entries' current allocations.
    pub allocated: u32,
    /// Lower bound of the first rank that can still receive a returned seat.
    pub next_waitlist_rank: u32,
    /// Quantity held by open reservations.
    pub reserved: u32,
    /// Tickets currently held (confirmed and not returned).
    pub sold: u32,
    /// Seats nobody is allocated: `supply - allocated`.
    pub unsold: u32,
    /// Seats released by `lapse` (each went to the waitlist or became unsold).
    pub seats_lapsed: u32,
    /// Tickets ever issued; ticket numbers run from 1 to this value.
    pub tickets_issued: u32,
    /// Tickets currently `Valid` (at most `sold`, so at most `supply`).
    pub valid_tickets: u32,
    pub tickets_returned: u32,
    /// `Valid` tickets revoked by the issuer side (the operator or a
    /// revocation key); each owes a refund.
    pub tickets_revoked: u32,
    pub ticket_refunds_recorded: u32,
    pub late_payments: u32,
    pub late_refunds_recorded: u32,
    /// Cancel `Revoke` events logged so far: the cursor into the tickets
    /// that were `Valid` at cancellation.
    pub cancel_revokes_logged: u32,
    /// Cancel `Revoke` events still to log with `emitCancelRevokes`.
    pub cancel_revokes_remaining: u32,
}

/// An entry, as stored.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct EntryRecord {
    pub drop_key: DropKey,
    /// Requested quantity, `1..=cap_per_fan`.
    pub quantity: u32,
    /// Hash of the anchored audit record and Fan Pass presentation.
    pub proof_hash: HashSha2256,
    /// Set when `drawPage` ranks the entry.
    pub rank: Option<u32>,
    pub allocated: u32,
    pub bought: u32,
    /// Tickets this entry returned; an entry that returned a ticket leaves the
    /// waitlist.
    pub returned: u32,
    /// Seats this entry lost to `lapse`; an entry that lapsed leaves the
    /// waitlist.
    pub lapsed: u32,
    /// Deadline to buy the allocation, set to `now + buy_window` whenever a
    /// returned or lapsed seat is handed to the entry. An entry that got
    /// seats from the draw and none since reads `None` here; its deadline is
    /// the drop's `draw_buy_by` (see `effective_buy_by`).
    pub buy_by: Option<Timestamp>,
    pub open_reservation: Option<ReservationId>,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub enum ReservationState {
    Open,
    Confirmed,
    Expired,
}

/// A reservation, as stored and as returned by the `reservation` view.
/// The payer account is deliberately not stored.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct Reservation {
    pub drop_id: DropId,
    pub drop_key: DropKey,
    pub entry_index: u32,
    pub quantity: u32,
    /// `quantity * price` in atomic token units.
    pub amount: u64,
    pub expires: Timestamp,
    pub state: ReservationState,
    /// The payment that confirmed the reservation.
    pub payment_hash: Option<PaymentHash>,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub enum PaymentState {
    /// The payment confirmed its reservation.
    Confirmed,
    /// The payment arrived after its reservation expired and is owed back.
    LateRefundDue,
    /// The late payment was refunded.
    LateRefunded { refund_hash: HashSha2256 },
}

/// A payment record, as stored and as returned by the `payment` view.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct Payment {
    pub reservation_id: ReservationId,
    pub amount: u64,
    pub state: PaymentState,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub enum TicketState {
    Valid,
    Admitted,
    Returned,
    Revoked,
    /// Only reported by the `ticket` view, for a `Valid` ticket of a cancelled
    /// drop; never stored.
    Cancelled,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub enum RefundState {
    None,
    Due,
    Refunded { refund_hash: HashSha2256 },
}

/// A ticket, as stored and as returned by the `ticket` view (which reports
/// the effective state and refund state of cancelled drops).
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct Ticket {
    pub drop_id: DropId,
    /// Sequential per drop from 1.
    pub ticket_no: u32,
    pub reservation_id: ReservationId,
    pub entry_index: u32,
    pub state: TicketState,
    pub refund: RefundState,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct EnterParams {
    pub drop_id: DropId,
    pub drop_key: DropKey,
    pub quantity: u32,
    pub proof_hash: HashSha2256,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct DrawParams {
    pub drop_id: DropId,
    pub secret: DrawSecret,
    /// Hash of the first finalized block after `entry_closes`; recorded, not
    /// checked on chain.
    pub block_hash: HashSha2256,
}

/// Parameter of `drawPage`: the next drop keys in draw order.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct DrawPageParams {
    pub drop_id: DropId,
    /// 1 to `MAX_DRAW_PAGE` drop keys, in ascending `(score, entry index)`
    /// order, continuing from the drop's last ranked entry.
    pub drop_keys: Vec<DropKey>,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct ReserveParams {
    pub drop_id: DropId,
    pub drop_key: DropKey,
    pub quantity: u32,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct ConfirmParams {
    pub reservation_id: ReservationId,
    pub payment_hash: PaymentHash,
    /// One fresh holder key per ticket.
    pub holders: Vec<CredentialHolderId>,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct LatePaymentParams {
    pub reservation_id: ReservationId,
    pub payment_hash: PaymentHash,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct ReturnTicketParams {
    pub holder_id: CredentialHolderId,
    /// The signature expires after this time: `returnTicket` rejects with
    /// `ExpiredSignature` once `now > valid_until`.
    pub valid_until: Timestamp,
    /// Signature over
    /// `return_message(contract, holder_id, revocation_nonce, valid_until)`.
    pub signature: SignatureEd25519,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct AdmitParams {
    pub holder_id: CredentialHolderId,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct CancelParams {
    pub drop_id: DropId,
    pub reason: String,
}

/// Parameter of `lapse`.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct LapseParams {
    pub drop_id: DropId,
    pub drop_key: DropKey,
}

/// A payment hash named with its drop. Payment hashes are unique per
/// organiser, and the drop names the organiser; a payment resolves only
/// through the drop of its own reservation.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct PaymentRef {
    pub drop_id: DropId,
    pub payment_hash: PaymentHash,
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub enum RefundTarget {
    Ticket(CredentialHolderId),
    LatePayment(PaymentRef),
}

#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct RecordRefundParams {
    pub target: RefundTarget,
    /// The hash of the organiser's refund transfer.
    pub refund_hash: HashSha2256,
}

/// Parameter of the `entry` view.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct EntryParams {
    pub drop_id: DropId,
    pub drop_key: DropKey,
}

/// Return value of the `entry` view.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Debug)]
pub struct EntryView {
    pub index: u32,
    pub drop_key: DropKey,
    pub quantity: u32,
    pub proof_hash: HashSha2256,
    /// `None` before the draw.
    pub rank: Option<u32>,
    pub allocated: u32,
    pub bought: u32,
    pub returned: u32,
    pub lapsed: u32,
    /// `None` while nothing was ever allocated.
    pub buy_by: Option<Timestamp>,
    pub open_reservation: Option<ReservationId>,
}

/// Parameter of the `drawOrder` view.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct DrawOrderParams {
    pub drop_id: DropId,
    pub from_rank: u32,
    pub limit: u32,
}

/// One item of the `drawOrder` view: `(rank, drop_key, quantity, allocated,
/// bought, buy_by)`.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct DrawOrderItem {
    pub rank: u32,
    pub drop_key: DropKey,
    pub quantity: u32,
    pub allocated: u32,
    pub bought: u32,
    pub buy_by: Option<Timestamp>,
}

/// Parameter of the `entries` view: entries of a drop by the index they were
/// added at.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct EntriesParams {
    pub drop_id: DropId,
    pub from_index: u32,
    pub limit: u32,
}

/// One item of the `entries` view: `(index, drop_key, quantity)`, the inputs
/// of the entries hash and of the draw.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct EntriesItem {
    pub index: u32,
    pub drop_key: DropKey,
    pub quantity: u32,
}

/// Return value of the `stats` view.
#[derive(Serialize, SchemaType, PartialEq, Eq, Clone, Copy, Debug)]
pub struct DropStats {
    pub entries: u32,
    pub allocated: u32,
    pub reserved: u32,
    pub sold: u32,
    pub unsold: u32,
    /// Refunds owed and not yet recorded (tickets and late payments).
    pub refunds_due: u32,
    /// Refunds recorded (tickets and late payments).
    pub refunds_recorded: u32,
}

// ---------------------------------------------------------------------------
// Fairseat events
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct DropCreatedEvent {
    pub drop_id: DropId,
    pub organiser: AccountAddress,
    pub operator: AccountAddress,
    pub terms_hash: HashSha2256,
    pub terms_url: String,
    pub token_id: String,
    pub token_decimals: u8,
    pub price: u64,
    pub supply: u32,
    pub cap_per_fan: u32,
    pub entry_opens: Timestamp,
    pub entry_closes: Timestamp,
    pub presale_closes: Option<Timestamp>,
    pub event_ends: Timestamp,
    pub reservation_ttl: Duration,
    pub buy_window: Duration,
    pub draw_commitment: HashSha2256,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct EntryAddedEvent {
    pub drop_id: DropId,
    pub index: u32,
    pub drop_key: DropKey,
    pub quantity: u32,
    pub proof_hash: HashSha2256,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct DrawRevealedEvent {
    pub drop_id: DropId,
    pub secret: DrawSecret,
    pub block_hash: HashSha2256,
    pub entries_hash: HashSha2256,
    pub seed: HashSha2256,
    /// The number of entries `drawPage` must rank.
    pub entry_count: u32,
}

/// One `drawPage`: ranks `from_rank..from_rank + count` were assigned.
#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct DrawPageRankedEvent {
    pub drop_id: DropId,
    pub from_rank: u32,
    pub count: u32,
}

/// Every entry is ranked; the drop is `Drawn`.
#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct DrawCompletedEvent {
    pub drop_id: DropId,
    pub entry_count: u32,
    pub allocated_total: u32,
    pub unsold: u32,
    /// The buy deadline of every allocation made by the draw.
    pub buy_by: Timestamp,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct ReservedEvent {
    pub reservation_id: ReservationId,
    pub drop_id: DropId,
    pub drop_key: DropKey,
    pub quantity: u32,
    pub amount: u64,
    pub expires: Timestamp,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct ReservationExpiredEvent {
    pub reservation_id: ReservationId,
    pub drop_id: DropId,
    pub drop_key: DropKey,
    pub quantity: u32,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct ConfirmedEvent {
    pub reservation_id: ReservationId,
    pub payment_hash: PaymentHash,
    pub amount: u64,
    pub first_ticket_no: u32,
    pub quantity: u32,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct LatePaymentRegisteredEvent {
    pub reservation_id: ReservationId,
    pub payment_hash: PaymentHash,
    pub amount: u64,
}

/// Body of `TicketAdmitted` and `TicketReturned`.
#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct TicketEvent {
    pub drop_id: DropId,
    pub holder_id: CredentialHolderId,
    pub ticket_no: u32,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct ReallocatedEvent {
    pub drop_id: DropId,
    pub drop_key: DropKey,
    pub rank: u32,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct DropCancelledEvent {
    pub drop_id: DropId,
    pub kind: CancelKind,
    /// The phase the drop was in when it was cancelled.
    pub phase: CancelPhase,
    /// The sender of the cancelling transaction.
    pub by: Address,
    pub reason: String,
    /// Tickets `Valid` at cancellation; each gets exactly one CIS-4 `Revoke`,
    /// up to `MAX_REVOKES_PER_CALL` before this event and the rest through
    /// `emitCancelRevokes`.
    pub valid_tickets: u32,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct AllocationLapsedEvent {
    pub drop_id: DropId,
    pub drop_key: DropKey,
    /// Seats released to the waitlist (or to unsold).
    pub released: u32,
}

#[derive(Debug, PartialEq, Eq, Serialize, SchemaType)]
pub struct RefundRecordedEvent {
    pub target: RefundTarget,
    pub refund_hash: HashSha2256,
    pub amount: u64,
}

/// Tagged contract event: the CIS-4 events with the example's tags (249 to
/// 244) and the Fairseat events with tags 1 to 15. Tag 0 (the example's
/// `Restore`) is never logged, because this contract cannot restore.
#[derive(Debug, PartialEq, Eq)]
pub enum Event {
    /// CIS-4 credential registration (tag 249).
    Register(CredentialEventData),
    /// CIS-4 credential revocation (tag 248).
    Revoke(RevokeCredentialEvent),
    /// CIS-4 issuer metadata change (tag 247).
    IssuerMetadata(MetadataUrl),
    /// CIS-4 credential metadata change (tag 246).
    CredentialMetadata(CredentialMetadataEvent),
    /// CIS-4 schema change (tag 245).
    Schema(CredentialSchemaRefEvent),
    /// CIS-4 revocation key change (tag 244).
    RevocationKey(RevocationKeyEvent),
    DropCreated(DropCreatedEvent),
    EntryAdded(EntryAddedEvent),
    DrawRevealed(DrawRevealedEvent),
    Reserved(ReservedEvent),
    ReservationExpired(ReservationExpiredEvent),
    Confirmed(ConfirmedEvent),
    LatePaymentRegistered(LatePaymentRegisteredEvent),
    TicketAdmitted(TicketEvent),
    TicketReturned(TicketEvent),
    Reallocated(ReallocatedEvent),
    DropCancelled(DropCancelledEvent),
    RefundRecorded(RefundRecordedEvent),
    AllocationLapsed(AllocationLapsedEvent),
    DrawPageRanked(DrawPageRankedEvent),
    DrawCompleted(DrawCompletedEvent),
}

pub const TAG_REGISTER: u8 = 249;
pub const TAG_REVOKE: u8 = 248;
pub const TAG_ISSUER_METADATA: u8 = 247;
pub const TAG_CREDENTIAL_METADATA: u8 = 246;
pub const TAG_SCHEMA: u8 = 245;
pub const TAG_REVOCATION_KEY: u8 = 244;
pub const TAG_DROP_CREATED: u8 = 1;
pub const TAG_ENTRY_ADDED: u8 = 2;
pub const TAG_DRAW_REVEALED: u8 = 3;
pub const TAG_RESERVED: u8 = 4;
pub const TAG_RESERVATION_EXPIRED: u8 = 5;
pub const TAG_CONFIRMED: u8 = 6;
pub const TAG_LATE_PAYMENT_REGISTERED: u8 = 7;
pub const TAG_TICKET_ADMITTED: u8 = 8;
pub const TAG_TICKET_RETURNED: u8 = 9;
pub const TAG_REALLOCATED: u8 = 10;
pub const TAG_DROP_CANCELLED: u8 = 11;
pub const TAG_REFUND_RECORDED: u8 = 12;
pub const TAG_ALLOCATION_LAPSED: u8 = 13;
pub const TAG_DRAW_PAGE_RANKED: u8 = 14;
pub const TAG_DRAW_COMPLETED: u8 = 15;

/// The named fields of a struct type, for building the tagged event schema.
fn struct_fields<T: schema::SchemaType>() -> schema::Fields {
    match T::get_type() {
        schema::Type::Struct(fields) => fields,
        _ => schema::Fields::None,
    }
}

// A custom schema type, so the CIS-4 tags and field layout are exactly the
// credential-registry example's.
impl schema::SchemaType for Event {
    fn get_type() -> schema::Type {
        schema::Type::TaggedEnum(collections::BTreeMap::from([
            (
                TAG_REGISTER,
                (
                    "Register".to_string(),
                    schema::Fields::Named(Vec::from([
                        ("holder_id".to_string(), PublicKeyEd25519::get_type()),
                        ("schema_ref".to_string(), SchemaRef::get_type()),
                        ("credential_type".to_string(), CredentialType::get_type()),
                        ("metadata_url".to_string(), MetadataUrl::get_type()),
                    ])),
                ),
            ),
            (
                TAG_REVOKE,
                (
                    "Revoke".to_string(),
                    schema::Fields::Named(Vec::from([
                        ("holder_id".to_string(), CredentialHolderId::get_type()),
                        ("revoker".to_string(), Revoker::get_type()),
                        ("reason".to_string(), Option::<Reason>::get_type()),
                    ])),
                ),
            ),
            (
                TAG_ISSUER_METADATA,
                (
                    "IssuerMetadata".to_string(),
                    schema::Fields::Named(Vec::from([
                        (
                            "url".to_string(),
                            schema::Type::String(schema::SizeLength::U16),
                        ),
                        ("hash".to_string(), Option::<HashSha2256>::get_type()),
                    ])),
                ),
            ),
            (
                TAG_CREDENTIAL_METADATA,
                (
                    "CredentialMetadata".to_string(),
                    schema::Fields::Named(Vec::from([
                        ("credential_id".to_string(), CredentialHolderId::get_type()),
                        ("metadata_url".to_string(), MetadataUrl::get_type()),
                    ])),
                ),
            ),
            (
                TAG_SCHEMA,
                (
                    "Schema".to_string(),
                    schema::Fields::Named(Vec::from([
                        ("credential_type".to_string(), CredentialType::get_type()),
                        ("schema_ref".to_string(), SchemaRef::get_type()),
                    ])),
                ),
            ),
            (
                TAG_REVOCATION_KEY,
                (
                    "RevocationKey".to_string(),
                    schema::Fields::Named(Vec::from([
                        ("key".to_string(), PublicKeyEd25519::get_type()),
                        ("action".to_string(), RevocationKeyAction::get_type()),
                    ])),
                ),
            ),
            (
                TAG_DROP_CREATED,
                (
                    "DropCreated".to_string(),
                    struct_fields::<DropCreatedEvent>(),
                ),
            ),
            (
                TAG_ENTRY_ADDED,
                ("EntryAdded".to_string(), struct_fields::<EntryAddedEvent>()),
            ),
            (
                TAG_DRAW_REVEALED,
                (
                    "DrawRevealed".to_string(),
                    struct_fields::<DrawRevealedEvent>(),
                ),
            ),
            (
                TAG_RESERVED,
                ("Reserved".to_string(), struct_fields::<ReservedEvent>()),
            ),
            (
                TAG_RESERVATION_EXPIRED,
                (
                    "ReservationExpired".to_string(),
                    struct_fields::<ReservationExpiredEvent>(),
                ),
            ),
            (
                TAG_CONFIRMED,
                ("Confirmed".to_string(), struct_fields::<ConfirmedEvent>()),
            ),
            (
                TAG_LATE_PAYMENT_REGISTERED,
                (
                    "LatePaymentRegistered".to_string(),
                    struct_fields::<LatePaymentRegisteredEvent>(),
                ),
            ),
            (
                TAG_TICKET_ADMITTED,
                ("TicketAdmitted".to_string(), struct_fields::<TicketEvent>()),
            ),
            (
                TAG_TICKET_RETURNED,
                ("TicketReturned".to_string(), struct_fields::<TicketEvent>()),
            ),
            (
                TAG_REALLOCATED,
                (
                    "Reallocated".to_string(),
                    struct_fields::<ReallocatedEvent>(),
                ),
            ),
            (
                TAG_DROP_CANCELLED,
                (
                    "DropCancelled".to_string(),
                    struct_fields::<DropCancelledEvent>(),
                ),
            ),
            (
                TAG_REFUND_RECORDED,
                (
                    "RefundRecorded".to_string(),
                    struct_fields::<RefundRecordedEvent>(),
                ),
            ),
            (
                TAG_ALLOCATION_LAPSED,
                (
                    "AllocationLapsed".to_string(),
                    struct_fields::<AllocationLapsedEvent>(),
                ),
            ),
            (
                TAG_DRAW_PAGE_RANKED,
                (
                    "DrawPageRanked".to_string(),
                    struct_fields::<DrawPageRankedEvent>(),
                ),
            ),
            (
                TAG_DRAW_COMPLETED,
                (
                    "DrawCompleted".to_string(),
                    struct_fields::<DrawCompletedEvent>(),
                ),
            ),
        ]))
    }
}

impl Serial for Event {
    fn serial<W: Write>(&self, out: &mut W) -> Result<(), W::Err> {
        match self {
            Event::Register(data) => {
                TAG_REGISTER.serial(out)?;
                data.serial(out)
            }
            Event::Revoke(data) => {
                TAG_REVOKE.serial(out)?;
                data.serial(out)
            }
            Event::IssuerMetadata(data) => {
                TAG_ISSUER_METADATA.serial(out)?;
                data.serial(out)
            }
            Event::CredentialMetadata(data) => {
                TAG_CREDENTIAL_METADATA.serial(out)?;
                data.serial(out)
            }
            Event::Schema(data) => {
                TAG_SCHEMA.serial(out)?;
                data.serial(out)
            }
            Event::RevocationKey(data) => {
                TAG_REVOCATION_KEY.serial(out)?;
                data.serial(out)
            }
            Event::DropCreated(data) => {
                TAG_DROP_CREATED.serial(out)?;
                data.serial(out)
            }
            Event::EntryAdded(data) => {
                TAG_ENTRY_ADDED.serial(out)?;
                data.serial(out)
            }
            Event::DrawRevealed(data) => {
                TAG_DRAW_REVEALED.serial(out)?;
                data.serial(out)
            }
            Event::Reserved(data) => {
                TAG_RESERVED.serial(out)?;
                data.serial(out)
            }
            Event::ReservationExpired(data) => {
                TAG_RESERVATION_EXPIRED.serial(out)?;
                data.serial(out)
            }
            Event::Confirmed(data) => {
                TAG_CONFIRMED.serial(out)?;
                data.serial(out)
            }
            Event::LatePaymentRegistered(data) => {
                TAG_LATE_PAYMENT_REGISTERED.serial(out)?;
                data.serial(out)
            }
            Event::TicketAdmitted(data) => {
                TAG_TICKET_ADMITTED.serial(out)?;
                data.serial(out)
            }
            Event::TicketReturned(data) => {
                TAG_TICKET_RETURNED.serial(out)?;
                data.serial(out)
            }
            Event::Reallocated(data) => {
                TAG_REALLOCATED.serial(out)?;
                data.serial(out)
            }
            Event::DropCancelled(data) => {
                TAG_DROP_CANCELLED.serial(out)?;
                data.serial(out)
            }
            Event::RefundRecorded(data) => {
                TAG_REFUND_RECORDED.serial(out)?;
                data.serial(out)
            }
            Event::AllocationLapsed(data) => {
                TAG_ALLOCATION_LAPSED.serial(out)?;
                data.serial(out)
            }
            Event::DrawPageRanked(data) => {
                TAG_DRAW_PAGE_RANKED.serial(out)?;
                data.serial(out)
            }
            Event::DrawCompleted(data) => {
                TAG_DRAW_COMPLETED.serial(out)?;
                data.serial(out)
            }
        }
    }
}

impl Deserial for Event {
    fn deserial<R: Read>(source: &mut R) -> ParseResult<Self> {
        match source.get()? {
            TAG_REGISTER => Ok(Self::Register(source.get()?)),
            TAG_REVOKE => Ok(Self::Revoke(source.get()?)),
            TAG_ISSUER_METADATA => Ok(Self::IssuerMetadata(source.get()?)),
            TAG_CREDENTIAL_METADATA => Ok(Self::CredentialMetadata(source.get()?)),
            TAG_SCHEMA => Ok(Self::Schema(source.get()?)),
            TAG_REVOCATION_KEY => Ok(Self::RevocationKey(source.get()?)),
            TAG_DROP_CREATED => Ok(Self::DropCreated(source.get()?)),
            TAG_ENTRY_ADDED => Ok(Self::EntryAdded(source.get()?)),
            TAG_DRAW_REVEALED => Ok(Self::DrawRevealed(source.get()?)),
            TAG_RESERVED => Ok(Self::Reserved(source.get()?)),
            TAG_RESERVATION_EXPIRED => Ok(Self::ReservationExpired(source.get()?)),
            TAG_CONFIRMED => Ok(Self::Confirmed(source.get()?)),
            TAG_LATE_PAYMENT_REGISTERED => Ok(Self::LatePaymentRegistered(source.get()?)),
            TAG_TICKET_ADMITTED => Ok(Self::TicketAdmitted(source.get()?)),
            TAG_TICKET_RETURNED => Ok(Self::TicketReturned(source.get()?)),
            TAG_REALLOCATED => Ok(Self::Reallocated(source.get()?)),
            TAG_DROP_CANCELLED => Ok(Self::DropCancelled(source.get()?)),
            TAG_REFUND_RECORDED => Ok(Self::RefundRecorded(source.get()?)),
            TAG_ALLOCATION_LAPSED => Ok(Self::AllocationLapsed(source.get()?)),
            TAG_DRAW_PAGE_RANKED => Ok(Self::DrawPageRanked(source.get()?)),
            TAG_DRAW_COMPLETED => Ok(Self::DrawCompleted(source.get()?)),
            _ => Err(ParseError {}),
        }
    }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// Contract errors. The first twenty variants are the credential-registry
/// example's, in the same order, so shared reject codes keep their values
/// (`ParseParamsError` is -1). Some of them are never returned here.
#[derive(Debug, PartialEq, Eq, Reject, Serial, Deserial, SchemaType)]
pub enum ContractError {
    #[from(ParseError)]
    ParseParamsError,
    CredentialNotFound,
    CredentialAlreadyExists,
    IncorrectStatusBeforeRevocation,
    /// Unused: this contract has no `restoreCredential`.
    IncorrectStatusBeforeRestoring,
    KeyAlreadyExists,
    KeyDoesNotExist,
    NotAuthorized,
    NonceMismatch,
    WrongContract,
    WrongEntrypoint,
    ExpiredSignature,
    WrongSignature,
    SerializationError,
    LogFull,
    LogMalformed,
    /// Unused: this contract makes no calls.
    ContractInvocationError,
    /// Unused: this contract has no `upgrade`.
    FailedUpgradeMissingModule,
    /// Unused: this contract has no `upgrade`.
    FailedUpgradeMissingContract,
    /// Unused: this contract has no `upgrade`.
    FailedUpgradeUnsupportedModuleVersion,
    /// `registerCredential` is disabled: tickets exist only through `confirm`.
    UseConfirm,
    /// The init credential type is not `FairseatTicket`.
    InvalidCredentialType,
    /// A URL, terms URL or reason is empty where required or too long.
    InvalidString,
    /// The token id is empty or longer than 32 bytes.
    InvalidTokenId,
    InvalidSupply,
    InvalidCap,
    /// The drop timestamps are not ordered as required.
    InvalidTimes,
    InvalidReservationTtl,
    /// A CIS-4 `Register` event for this drop would exceed the log size limit.
    EventTooLarge,
    DropNotFound,
    WrongDropStatus,
    OutsideEntryWindow,
    EntryAlreadyExists,
    TooManyEntries,
    InvalidQuantity,
    EntriesStillOpen,
    WrongSecret,
    EntryNotFound,
    ReservationAlreadyOpen,
    AllowanceExceeded,
    Overflow,
    EventEnded,
    ReservationNotFound,
    WrongReservationState,
    ReservationExpired,
    ReservationNotExpired,
    PaymentAlreadyRecorded,
    HolderCountMismatch,
    TicketNotFound,
    WrongTicketState,
    CredentialNotActive,
    PaymentNotFound,
    NoRefundDue,
    RefundAlreadyRecorded,
    RefundHashAlreadyUsed,
    // New in 2.0.0, appended so every earlier reject code keeps its value.
    /// `buy_window` is 0.
    InvalidBuyWindow,
    /// `reserve` at or after the entry's `buy_by`.
    BuyWindowClosed,
    /// `lapse` before the entry's `buy_by`.
    BuyWindowOpen,
    /// `lapse` of an entry that holds no unbought allocation.
    NothingToLapse,
    /// `voidUnrevealed` before `entry_closes + REVEAL_WINDOW`.
    RevealWindowOpen,
    /// `draw` at or after `entry_closes + REVEAL_WINDOW`.
    RevealDeadlinePassed,
    // New in 3.0.0, appended so every earlier reject code keeps its value.
    /// A `drawPage` with no drop keys or more than `MAX_DRAW_PAGE`.
    InvalidDrawPage,
    /// A `drawPage` key whose `(score, entry index)` is not strictly greater
    /// than the last ranked entry's: out of order, repeated or already ranked.
    DrawOrderViolated,
    /// `emitCancelRevokes` for a drop with no cancel `Revoke` events left.
    NoRevokesPending,
}

/// Mapping errors related to logging to ContractError.
impl From<LogError> for ContractError {
    fn from(le: LogError) -> Self {
        match le {
            LogError::Full => Self::LogFull,
            LogError::Malformed => Self::LogMalformed,
        }
    }
}

pub type ContractResult<A> = Result<A, ContractError>;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/// The contract state.
#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S: HasStateApi> {
    /// The account that initialised the contract. It manages the registry
    /// metadata, schema, credential metadata and revocation keys.
    admin: AccountAddress,
    /// The issuer's public key, served by the `issuer` view.
    issuer_key: PublicKeyEd25519,
    /// A reference to the issuer metadata.
    issuer_metadata: MetadataUrl,
    /// The currently active set of revocation keys.
    revocation_keys: StateMap<PublicKeyEd25519, u64, S>,
    /// All revocation keys that have been used at any point in the past.
    all_revocation_keys: StateSet<PublicKeyEd25519, S>,
    /// Mapping of credential holders to entries.
    credentials: StateMap<PublicKeyEd25519, CredentialEntry<S>, S>,
    /// Always `FairseatTicket`.
    credential_type: CredentialType,
    /// A reference to a JSON document containing the credential schema.
    credential_schema: SchemaRef,
    next_drop_id: DropId,
    next_reservation_id: ReservationId,
    /// The largest serialized ticket metadata URL of any drop, so a schema
    /// update can never make a `Register` event too large.
    max_ticket_metadata_size: u32,
    drops: StateMap<DropId, DropRecord, S>,
    /// `(drop, drop key)` to entry index.
    entry_index: StateMap<(DropId, DropKey), u32, S>,
    /// `(drop, entry index)` to entry.
    entries: StateMap<(DropId, u32), EntryRecord, S>,
    /// `(drop, rank)` to entry index, set by `drawPage`. The entry's own
    /// record holds its rank.
    draw_order: StateMap<(DropId, u32), u32, S>,
    reservations: StateMap<ReservationId, Reservation, S>,
    /// Payment hashes, confirmed and late, per organiser.
    payments: StateMap<(HashScope, PaymentHash), Payment, S>,
    /// Refund transfer hashes, per organiser.
    refund_hashes: StateSet<(HashScope, HashSha2256), S>,
    /// Ticket data per credential holder id.
    tickets: StateMap<CredentialHolderId, Ticket, S>,
    /// The currently `Valid` tickets of each drop, densely packed in slots
    /// `0..valid_tickets`, so a cancellation can log a `Revoke` for each, in
    /// batches (frozen from the cancellation on).
    valid_tickets: StateMap<(DropId, u32), CredentialHolderId, S>,
    /// The slot of every `Valid` ticket in `valid_tickets`.
    valid_slots: StateMap<CredentialHolderId, u32, S>,
}

/// The serialized size of a `MetadataUrl`.
fn metadata_url_size(metadata: &MetadataUrl) -> usize {
    2 + metadata.url.len() + if metadata.hash.is_some() { 33 } else { 1 }
}

/// The serialized size of a tagged CIS-4 `Register` event.
fn register_event_size(
    schema: &SchemaRef,
    credential_type: &CredentialType,
    ticket_metadata_size: usize,
) -> usize {
    1 + 32
        + metadata_url_size(&schema.schema_ref)
        + 1
        + credential_type.credential_type.len()
        + ticket_metadata_size
}

fn check_url(metadata: &MetadataUrl) -> ContractResult<()> {
    ensure!(
        metadata.url.len() <= MAX_STRING,
        ContractError::InvalidString
    );
    Ok(())
}

/// `entry_closes + REVEAL_WINDOW`: the draw must be revealed before it.
fn reveal_deadline(drop_rec: &DropRecord) -> ContractResult<Timestamp> {
    drop_rec
        .entry_closes
        .checked_add(REVEAL_WINDOW)
        .ok_or(ContractError::Overflow)
}

/// Whether the sender is an alias of `account`.
fn sender_is(ctx: &impl HasReceiveContext, account: &AccountAddress) -> bool {
    matches!(ctx.sender(), Address::Account(sender) if sender.is_alias(account))
}

/// The message a holder signs to return a ticket (79 bytes):
/// `"FAIRSEAT:RETURN" || index u64 LE || subindex u64 LE || holder_id ||
/// revocation_nonce u64 LE || valid_until u64 LE` (milliseconds since the
/// Unix epoch).
pub fn return_message(
    contract: ContractAddress,
    holder_id: &CredentialHolderId,
    revocation_nonce: u64,
    valid_until: Timestamp,
) -> Vec<u8> {
    let mut message = Vec::with_capacity(RETURN_DOMAIN.len() + 8 + 8 + 32 + 8 + 8);
    message.extend_from_slice(RETURN_DOMAIN);
    message.extend_from_slice(&contract.index.to_le_bytes());
    message.extend_from_slice(&contract.subindex.to_le_bytes());
    message.extend_from_slice(&holder_id.0);
    message.extend_from_slice(&revocation_nonce.to_le_bytes());
    message.extend_from_slice(&valid_until.timestamp_millis().to_le_bytes());
    message
}

/// The buy deadline of an entry: its own `buy_by` once it received a
/// returned or lapsed seat, otherwise the drop's `draw_buy_by` if the draw
/// gave it seats, otherwise `None`. Every allocation made by the draw shares
/// one deadline that starts when the drop becomes `Drawn`, however long the
/// ranking took, because nothing can be reserved before then.
pub fn effective_buy_by(entry: &EntryRecord, drop_rec: &DropRecord) -> Option<Timestamp> {
    if entry.buy_by.is_some() {
        return entry.buy_by;
    }
    match entry.rank {
        Some(rank) if rank < drop_rec.draw_winners => drop_rec.draw_buy_by,
        _ => None,
    }
}

/// The refund state of a ticket, taking a cancelled drop into account: every
/// ticket of a cancelled drop that has no refund yet owes one.
fn effective_refund(ticket: &Ticket, drop_cancelled: bool) -> RefundState {
    if drop_cancelled && ticket.refund == RefundState::None {
        RefundState::Due
    } else {
        ticket.refund
    }
}

impl<S: HasStateApi> State<S> {
    fn drop_cancelled(&self, drop_id: DropId) -> bool {
        self.drops
            .get(&drop_id)
            .is_some_and(|d| d.status == DropStatus::Cancelled)
    }

    /// The CIS-4 status of a credential: `Revoked` if the credential is
    /// revoked or its drop is cancelled, otherwise from the validity dates.
    fn effective_status(
        &self,
        now: Timestamp,
        holder_id: &CredentialHolderId,
    ) -> ContractResult<CredentialStatus> {
        let status = self
            .credentials
            .get(holder_id)
            .ok_or(ContractError::CredentialNotFound)?
            .get_status(now);
        if status != CredentialStatus::Revoked
            && self
                .tickets
                .get(holder_id)
                .is_some_and(|ticket| self.drop_cancelled(ticket.drop_id))
        {
            return Ok(CredentialStatus::Revoked);
        }
        Ok(status)
    }

    fn view_credential_info(
        &self,
        credential_id: CredentialHolderId,
    ) -> ContractResult<CredentialQueryResponse> {
        let entry = self
            .credentials
            .get(&credential_id)
            .ok_or(ContractError::CredentialNotFound)?;
        Ok(CredentialQueryResponse {
            credential_info: entry.info(credential_id),
            revocation_nonce: entry.revocation_nonce,
            schema_ref: self.credential_schema.clone(),
        })
    }

    /// CIS-4 revocation of a ticket credential (by the issuer, the holder or a
    /// revocation authority): the ticket becomes `Revoked`, with no
    /// reallocation. A revocation by the issuer side (`refund_due`) leaves a
    /// refund `Due`; the holder giving the ticket up does not.
    fn revoke_ticket(
        &mut self,
        now: Timestamp,
        holder_id: CredentialHolderId,
        refund_due: bool,
    ) -> ContractResult<()> {
        let status = self.effective_status(now, &holder_id)?;
        ensure!(
            status == CredentialStatus::Active || status == CredentialStatus::NotActivated,
            ContractError::IncorrectStatusBeforeRevocation
        );
        let mut ticket = self
            .tickets
            .get_mut(&holder_id)
            .ok_or(ContractError::TicketNotFound)?;
        ensure!(
            ticket.state == TicketState::Valid,
            ContractError::WrongTicketState
        );
        ticket.state = TicketState::Revoked;
        let drop_id = ticket.drop_id;
        let mut drop_rec = self
            .drops
            .get_mut(&drop_id)
            .ok_or(ContractError::DropNotFound)?;
        if refund_due {
            ticket.refund = RefundState::Due;
            drop_rec.tickets_revoked += 1;
        }
        drop(ticket);
        remove_valid(
            &mut self.valid_tickets,
            &mut self.valid_slots,
            &mut drop_rec,
            drop_id,
            &holder_id,
        )?;
        drop(drop_rec);
        let mut credential = self
            .credentials
            .get_mut(&holder_id)
            .ok_or(ContractError::CredentialNotFound)?;
        credential.revoked = true;
        Ok(())
    }

    fn update_credential_metadata(
        &mut self,
        credential_id: &CredentialHolderId,
        metadata: MetadataUrl,
    ) -> ContractResult<()> {
        if let Some(mut entry) = self.credentials.get_mut(credential_id) {
            *entry.metadata_url = metadata;
            Ok(())
        } else {
            Err(ContractError::CredentialNotFound)
        }
    }

    fn register_revocation_key(&mut self, pk: PublicKeyEd25519) -> ContractResult<()> {
        let res = self.all_revocation_keys.insert(pk);
        ensure!(res, ContractError::KeyAlreadyExists);
        let res = self.revocation_keys.insert(pk, 0);
        ensure!(res.is_none(), ContractError::KeyAlreadyExists);
        Ok(())
    }

    fn view_revocation_keys(&self) -> Vec<(PublicKeyEd25519, u64)> {
        self.revocation_keys
            .iter()
            .map(|(pk, nonce)| (*pk, *nonce))
            .collect()
    }

    fn remove_revocation_key(&mut self, pk: PublicKeyEd25519) -> ContractResult<()> {
        if self.revocation_keys.get(&pk).is_none() {
            Err(ContractError::KeyDoesNotExist)
        } else {
            self.revocation_keys.remove(&pk);
            Ok(())
        }
    }
}

/// Whether a payment or refund hash was ever recorded for this organiser.
fn hash_used<S: HasStateApi>(
    payments: &StateMap<(HashScope, PaymentHash), Payment, S>,
    refund_hashes: &StateSet<(HashScope, HashSha2256), S>,
    scope: HashScope,
    hash: &HashSha2256,
) -> bool {
    payments.get(&(scope, *hash)).is_some() || refund_hashes.contains(&(scope, *hash))
}

/// Add a ticket to its drop's set of `Valid` tickets.
fn add_valid<S: HasStateApi>(
    valid_tickets: &mut StateMap<(DropId, u32), CredentialHolderId, S>,
    valid_slots: &mut StateMap<CredentialHolderId, u32, S>,
    drop_rec: &mut DropRecord,
    drop_id: DropId,
    holder_id: CredentialHolderId,
) -> ContractResult<()> {
    let slot = drop_rec.valid_tickets;
    let _ = valid_tickets.insert((drop_id, slot), holder_id);
    let _ = valid_slots.insert(holder_id, slot);
    drop_rec.valid_tickets = slot.checked_add(1).ok_or(ContractError::Overflow)?;
    Ok(())
}

/// Remove a ticket from its drop's set of `Valid` tickets: the last slot
/// moves into the freed one, so the set stays packed in `0..valid_tickets`.
fn remove_valid<S: HasStateApi>(
    valid_tickets: &mut StateMap<(DropId, u32), CredentialHolderId, S>,
    valid_slots: &mut StateMap<CredentialHolderId, u32, S>,
    drop_rec: &mut DropRecord,
    drop_id: DropId,
    holder_id: &CredentialHolderId,
) -> ContractResult<()> {
    let slot = valid_slots
        .remove_and_get(holder_id)
        .ok_or(ContractError::TicketNotFound)?;
    let last = drop_rec
        .valid_tickets
        .checked_sub(1)
        .ok_or(ContractError::TicketNotFound)?;
    if slot != last {
        let moved = *valid_tickets
            .get(&(drop_id, last))
            .ok_or(ContractError::TicketNotFound)?;
        let _ = valid_tickets.insert((drop_id, slot), moved);
        let _ = valid_slots.insert(moved, slot);
    }
    valid_tickets.remove(&(drop_id, last));
    drop_rec.valid_tickets = last;
    Ok(())
}

/// Expire the entry's open reservation if its time is up; reject with
/// `ReservationAlreadyOpen` if it is still running. Logs
/// `ReservationExpired` when it expires one.
fn expire_stale_reservation<S: HasStateApi>(
    reservations: &mut StateMap<ReservationId, Reservation, S>,
    entry: &mut EntryRecord,
    drop_rec: &mut DropRecord,
    drop_id: DropId,
    now: Timestamp,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let Some(open_id) = entry.open_reservation else {
        return Ok(());
    };
    let mut open = reservations
        .get_mut(&open_id)
        .ok_or(ContractError::ReservationNotFound)?;
    ensure!(now >= open.expires, ContractError::ReservationAlreadyOpen);
    open.state = ReservationState::Expired;
    drop_rec.reserved -= open.quantity;
    entry.open_reservation = None;
    logger.log(&Event::ReservationExpired(ReservationExpiredEvent {
        reservation_id: open_id,
        drop_id,
        drop_key: entry.drop_key,
        quantity: open.quantity,
    }))?;
    Ok(())
}

/// Hand one free seat to the waitlist: the first entry from
/// `next_waitlist_rank` onwards that never returned a ticket, never lapsed and
/// has `allocated < quantity` gets it, with a fresh `buy_by`, and
/// `Reallocated` is logged; if nobody is waiting, the seat becomes unsold.
/// Used by `returnTicket` (one seat) and `lapse` (every released seat).
///
/// Every rank above `next_waitlist_rank` is an untouched waitlist entry (it
/// can only change by receiving a seat here, which moves
/// `next_waitlist_rank` to it), so the scan reads at most two entries.
fn hand_seat_to_waitlist<S: HasStateApi>(
    entries: &mut StateMap<(DropId, u32), EntryRecord, S>,
    draw_order: &StateMap<(DropId, u32), u32, S>,
    drop_rec: &mut DropRecord,
    drop_id: DropId,
    now: Timestamp,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let mut rank = drop_rec.next_waitlist_rank;
    while rank < drop_rec.ranked {
        let index = *draw_order
            .get(&(drop_id, rank))
            .ok_or(ContractError::EntryNotFound)?;
        let eligible = {
            let entry = entries
                .get(&(drop_id, index))
                .ok_or(ContractError::EntryNotFound)?;
            entry.returned == 0 && entry.lapsed == 0 && entry.allocated < entry.quantity
        };
        if eligible {
            let buy_by = now
                .checked_add(drop_rec.buy_window)
                .ok_or(ContractError::Overflow)?;
            let mut entry = entries
                .get_mut(&(drop_id, index))
                .ok_or(ContractError::EntryNotFound)?;
            entry.allocated += 1;
            entry.buy_by = Some(buy_by);
            drop_rec.allocated += 1;
            drop_rec.next_waitlist_rank = if entry.allocated < entry.quantity {
                rank
            } else {
                rank + 1
            };
            logger.log(&Event::Reallocated(ReallocatedEvent {
                drop_id,
                drop_key: entry.drop_key,
                rank,
            }))?;
            return Ok(());
        }
        rank += 1;
    }
    drop_rec.next_waitlist_rank = drop_rec.ranked;
    drop_rec.unsold += 1;
    Ok(())
}

/// Check whether the transaction `sender` is (an alias of) the admin.
fn sender_is_admin<S: HasStateApi>(ctx: &impl HasReceiveContext, state: &State<S>) -> bool {
    sender_is(ctx, &state.admin)
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

/// Init function that creates a fresh registry state.
///
/// Logs `IssuerMetadata`, `RevocationKey` (with the `Register` action) for
/// each key in the input, and `Schema`, exactly as the credential-registry
/// example does. The sender (`init_origin`) becomes the admin;
/// `issuer_account` is ignored.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - The credential type is not `FairseatTicket`.
/// - A URL is longer than `MAX_STRING`.
/// - It fails to register any of the initial revocation keys.
/// - It fails to log the events.
#[init(
    contract = "fairseat_drops",
    parameter = "InitParams",
    event = "Event",
    enable_logger
)]
fn init<S: HasStateApi>(
    ctx: &impl HasInitContext,
    state_builder: &mut StateBuilder<S>,
    logger: &mut impl HasLogger,
) -> InitResult<State<S>> {
    let parameter: InitParams = ctx.parameter_cursor().get()?;
    ensure!(
        parameter.credential_type.credential_type == TICKET_CREDENTIAL_TYPE,
        ContractError::InvalidCredentialType.into()
    );
    check_url(&parameter.issuer_metadata)?;
    check_url(&parameter.schema.schema_ref)?;
    logger.log(&Event::IssuerMetadata(parameter.issuer_metadata.clone()))?;

    let mut state = State {
        admin: ctx.init_origin(),
        issuer_key: parameter.issuer_key,
        issuer_metadata: parameter.issuer_metadata,
        revocation_keys: state_builder.new_map(),
        all_revocation_keys: state_builder.new_set(),
        credentials: state_builder.new_map(),
        credential_type: parameter.credential_type.clone(),
        credential_schema: parameter.schema.clone(),
        next_drop_id: 0,
        next_reservation_id: 0,
        max_ticket_metadata_size: 0,
        drops: state_builder.new_map(),
        entry_index: state_builder.new_map(),
        entries: state_builder.new_map(),
        draw_order: state_builder.new_map(),
        reservations: state_builder.new_map(),
        payments: state_builder.new_map(),
        refund_hashes: state_builder.new_set(),
        tickets: state_builder.new_map(),
        valid_tickets: state_builder.new_map(),
        valid_slots: state_builder.new_map(),
    };

    for pk in parameter.revocation_keys {
        state.register_revocation_key(pk)?;
        logger.log(&Event::RevocationKey(RevocationKeyEvent {
            key: pk,
            action: RevocationKeyAction::Register,
        }))?;
    }

    logger.log(&Event::Schema(CredentialSchemaRefEvent {
        credential_type: parameter.credential_type,
        schema_ref: parameter.schema,
    }))?;
    Ok(state)
}

// ---------------------------------------------------------------------------
// Drops
// ---------------------------------------------------------------------------

/// Create a drop. The sender becomes the organiser (payee).
///
/// Logs `DropCreated` and returns the new `DropId`.
///
/// It rejects if:
/// - It fails to parse the parameter, or the sender is a contract.
/// - `terms_url` or `ticket_metadata.url` is empty or longer than `MAX_STRING`.
/// - `token_id` is empty or longer than `MAX_TOKEN_ID`.
/// - `supply` is 0 or above `MAX_SUPPLY`, or `cap_per_fan` is not in
///   `1..=min(supply, MAX_CAP_PER_FAN)`.
/// - Not `now <= entry_opens < entry_closes < event_ends`, or `presale_closes`
///   is not in `(entry_opens, entry_closes]`.
/// - `reservation_ttl` is 0, or `buy_window` is 0.
/// - A CIS-4 `Register` event for this drop's tickets would not fit in a log.
#[receive(
    contract = "fairseat_drops",
    name = "createDrop",
    parameter = "CreateDropParams",
    return_value = "DropId",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_create_drop<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<DropId> {
    let params: CreateDropParams = ctx.parameter_cursor().get()?;
    let organiser = match ctx.sender() {
        Address::Account(account) => account,
        Address::Contract(_) => bail!(ContractError::NotAuthorized),
    };
    let now = ctx.metadata().slot_time();
    ensure!(
        !params.terms_url.is_empty() && params.terms_url.len() <= MAX_STRING,
        ContractError::InvalidString
    );
    ensure!(
        !params.ticket_metadata.url.is_empty() && params.ticket_metadata.url.len() <= MAX_STRING,
        ContractError::InvalidString
    );
    ensure!(
        !params.token_id.is_empty() && params.token_id.len() <= MAX_TOKEN_ID,
        ContractError::InvalidTokenId
    );
    ensure!(
        params.supply > 0 && params.supply <= MAX_SUPPLY,
        ContractError::InvalidSupply
    );
    ensure!(
        params.cap_per_fan >= 1
            && params.cap_per_fan <= params.supply
            && params.cap_per_fan <= MAX_CAP_PER_FAN,
        ContractError::InvalidCap
    );
    ensure!(
        now <= params.entry_opens
            && params.entry_opens < params.entry_closes
            && params.entry_closes < params.event_ends,
        ContractError::InvalidTimes
    );
    if let Some(presale_closes) = params.presale_closes {
        ensure!(
            params.entry_opens < presale_closes && presale_closes <= params.entry_closes,
            ContractError::InvalidTimes
        );
    }
    ensure!(
        params.reservation_ttl.millis() > 0,
        ContractError::InvalidReservationTtl
    );
    ensure!(
        params.buy_window.millis() > 0,
        ContractError::InvalidBuyWindow
    );

    let state = host.state_mut();
    let ticket_metadata_size = metadata_url_size(&params.ticket_metadata);
    ensure!(
        register_event_size(
            &state.credential_schema,
            &state.credential_type,
            ticket_metadata_size
        ) <= MAX_LOG_SIZE,
        ContractError::EventTooLarge
    );
    state.max_ticket_metadata_size = state
        .max_ticket_metadata_size
        .max(ticket_metadata_size as u32);

    let drop_id = state.next_drop_id;
    state.next_drop_id = drop_id.checked_add(1).ok_or(ContractError::Overflow)?;

    logger.log(&Event::DropCreated(DropCreatedEvent {
        drop_id,
        organiser,
        operator: params.operator,
        terms_hash: params.terms_hash,
        terms_url: params.terms_url.clone(),
        token_id: params.token_id.clone(),
        token_decimals: params.token_decimals,
        price: params.price,
        supply: params.supply,
        cap_per_fan: params.cap_per_fan,
        entry_opens: params.entry_opens,
        entry_closes: params.entry_closes,
        presale_closes: params.presale_closes,
        event_ends: params.event_ends,
        reservation_ttl: params.reservation_ttl,
        buy_window: params.buy_window,
        draw_commitment: params.draw_commitment,
    }))?;

    let record = DropRecord {
        organiser,
        operator: params.operator,
        terms_hash: params.terms_hash,
        terms_url: params.terms_url,
        token_id: params.token_id,
        token_decimals: params.token_decimals,
        price: params.price,
        supply: params.supply,
        cap_per_fan: params.cap_per_fan,
        entry_opens: params.entry_opens,
        entry_closes: params.entry_closes,
        presale_closes: params.presale_closes,
        event_ends: params.event_ends,
        reservation_ttl: params.reservation_ttl,
        buy_window: params.buy_window,
        draw_commitment: params.draw_commitment,
        ticket_metadata: params.ticket_metadata,
        status: DropStatus::Open,
        cancellation: None,
        entry_count: 0,
        entries_hash: HashSha2256([0u8; 32]),
        draw: None,
        ranked: 0,
        last_ranked: None,
        draw_winners: 0,
        draw_buy_by: None,
        allocated: 0,
        next_waitlist_rank: 0,
        reserved: 0,
        sold: 0,
        unsold: 0,
        seats_lapsed: 0,
        tickets_issued: 0,
        valid_tickets: 0,
        tickets_returned: 0,
        tickets_revoked: 0,
        ticket_refunds_recorded: 0,
        late_payments: 0,
        late_refunds_recorded: 0,
        cancel_revokes_logged: 0,
        cancel_revokes_remaining: 0,
    };
    let _ = state.drops.insert(drop_id, record);
    Ok(drop_id)
}

/// Record an entry (operator only).
///
/// Logs `EntryAdded`.
///
/// It rejects if:
/// - The sender is not the drop's operator.
/// - The drop is not `Open`, or not `entry_opens <= now < entry_closes`.
/// - `quantity` is not in `1..=cap_per_fan`.
/// - The drop key already entered this drop.
/// - The drop already has `MAX_ENTRIES_PER_DROP` entries.
#[receive(
    contract = "fairseat_drops",
    name = "enter",
    parameter = "EnterParams",
    error = "ContractError",
    enable_logger,
    crypto_primitives,
    mutable
)]
fn contract_enter<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
    crypto_primitives: &impl HasCryptoPrimitives,
) -> ContractResult<()> {
    let params: EnterParams = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let state = host.state_mut();
    let mut drop_rec = state
        .drops
        .get_mut(&params.drop_id)
        .ok_or(ContractError::DropNotFound)?;
    ensure!(
        sender_is(ctx, &drop_rec.operator),
        ContractError::NotAuthorized
    );
    ensure!(
        drop_rec.status == DropStatus::Open,
        ContractError::WrongDropStatus
    );
    ensure!(
        drop_rec.entry_opens <= now && now < drop_rec.entry_closes,
        ContractError::OutsideEntryWindow
    );
    ensure!(
        params.quantity >= 1 && params.quantity <= drop_rec.cap_per_fan,
        ContractError::InvalidQuantity
    );
    ensure!(
        drop_rec.entry_count < MAX_ENTRIES_PER_DROP,
        ContractError::TooManyEntries
    );
    let index = drop_rec.entry_count;
    let previous = state
        .entry_index
        .insert((params.drop_id, params.drop_key), index);
    ensure!(previous.is_none(), ContractError::EntryAlreadyExists);

    let mut hash_input = [0u8; 68];
    hash_input[..32].copy_from_slice(&drop_rec.entries_hash.0);
    hash_input[32..64].copy_from_slice(&params.drop_key.0);
    hash_input[64..].copy_from_slice(&params.quantity.to_le_bytes());
    drop_rec.entries_hash = crypto_primitives.hash_sha2_256(&hash_input);
    drop_rec.entry_count = index + 1;

    let _ = state.entries.insert(
        (params.drop_id, index),
        EntryRecord {
            drop_key: params.drop_key,
            quantity: params.quantity,
            proof_hash: params.proof_hash,
            rank: None,
            allocated: 0,
            bought: 0,
            returned: 0,
            lapsed: 0,
            buy_by: None,
            open_reservation: None,
        },
    );
    logger.log(&Event::EntryAdded(EntryAddedEvent {
        drop_id: params.drop_id,
        index,
        drop_key: params.drop_key,
        quantity: params.quantity,
        proof_hash: params.proof_hash,
    }))?;
    Ok(())
}

/// Reveal the draw secret (operator or organiser).
///
/// `seed = sha256(secret || block_hash || entries_hash)` is stored on the
/// drop. With no entries the drop becomes `Drawn` at once (every seat
/// unsold); otherwise it becomes `Drawing`, and `drawPage` ranks the entries.
///
/// Logs `DrawRevealed`, and `DrawCompleted` when there are no entries.
///
/// It rejects if:
/// - The sender is neither the drop's operator nor its organiser.
/// - The drop is not `Open`, or `now < entry_closes`.
/// - `now >= entry_closes + REVEAL_WINDOW` (`RevealDeadlinePassed`); the drop
///   can then only be voided.
/// - `sha256(secret) != draw_commitment`.
#[receive(
    contract = "fairseat_drops",
    name = "draw",
    parameter = "DrawParams",
    error = "ContractError",
    enable_logger,
    crypto_primitives,
    mutable
)]
fn contract_draw<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
    crypto_primitives: &impl HasCryptoPrimitives,
) -> ContractResult<()> {
    let params: DrawParams = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let drop_id = params.drop_id;
    let state = host.state_mut();
    let mut drop_rec = state
        .drops
        .get_mut(&drop_id)
        .ok_or(ContractError::DropNotFound)?;
    ensure!(
        sender_is(ctx, &drop_rec.operator) || sender_is(ctx, &drop_rec.organiser),
        ContractError::NotAuthorized
    );
    ensure!(
        drop_rec.status == DropStatus::Open,
        ContractError::WrongDropStatus
    );
    ensure!(
        now >= drop_rec.entry_closes,
        ContractError::EntriesStillOpen
    );
    ensure!(
        now < reveal_deadline(&drop_rec)?,
        ContractError::RevealDeadlinePassed
    );
    ensure!(
        crypto_primitives.hash_sha2_256(&params.secret.0) == drop_rec.draw_commitment,
        ContractError::WrongSecret
    );

    let mut seed_input = [0u8; 96];
    seed_input[..32].copy_from_slice(&params.secret.0);
    seed_input[32..64].copy_from_slice(&params.block_hash.0);
    seed_input[64..].copy_from_slice(&drop_rec.entries_hash.0);
    let seed = crypto_primitives.hash_sha2_256(&seed_input);

    drop_rec.draw = Some(DrawRecord {
        secret: params.secret,
        block_hash: params.block_hash,
        seed,
    });
    // Nothing is allocated yet: every seat counts as unsold until a page
    // allocates it, so `allocated + unsold == supply` holds from now on.
    drop_rec.allocated = 0;
    drop_rec.unsold = drop_rec.supply;
    // `entry_count` means "no entry is waiting" until a page meets the first
    // entry that does not get its full quantity.
    drop_rec.next_waitlist_rank = drop_rec.entry_count;
    drop_rec.status = DropStatus::Drawing;
    logger.log(&Event::DrawRevealed(DrawRevealedEvent {
        drop_id,
        secret: params.secret,
        block_hash: params.block_hash,
        entries_hash: drop_rec.entries_hash,
        seed,
        entry_count: drop_rec.entry_count,
    }))?;
    if drop_rec.entry_count == 0 {
        complete_draw(&mut drop_rec, drop_id, now, logger)?;
    }
    Ok(())
}

/// Mark a drop whose entries are all ranked as `Drawn`, fix the buy deadline
/// of the draw's allocations, and log `DrawCompleted`.
fn complete_draw(
    drop_rec: &mut DropRecord,
    drop_id: DropId,
    now: Timestamp,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let buy_by = now
        .checked_add(drop_rec.buy_window)
        .ok_or(ContractError::Overflow)?;
    drop_rec.status = DropStatus::Drawn;
    drop_rec.draw_buy_by = Some(buy_by);
    logger.log(&Event::DrawCompleted(DrawCompletedEvent {
        drop_id,
        entry_count: drop_rec.entry_count,
        allocated_total: drop_rec.allocated,
        unsold: drop_rec.unsold,
        buy_by,
    }))?;
    Ok(())
}

/// Rank the next page of entries (operator or organiser; every key is
/// checked, not trusted).
///
/// Each key must be an entry of the drop whose `(score, entry index)`, with
/// `score = sha256(seed || drop_key)` compared as 32 bytes, is strictly
/// greater than that of the last ranked entry. So the pages together rank
/// every entry exactly once in ascending order, which is the order the draw
/// defines, whoever sends them. Each ranked entry gets the next rank and,
/// in rank order, `allocated = min(quantity, remaining supply)`; the first
/// entry that gets less than its quantity starts the waitlist. When the
/// last entry is ranked the drop becomes `Drawn`, and every allocation made
/// by the draw must be bought by `now + buy_window` (`draw_buy_by`).
///
/// Only the operator and the organiser may send pages. The checks make a
/// completed draw correct whoever sends the pages, but not that the draw can
/// complete: a page that skips an entry is accepted, and the skipped entry
/// can never be ranked afterwards (its score is below the last ranked one).
/// Open to anyone, one page holding only the highest-scoring key would strand
/// any drop in `Drawing`. A stranded drop can only be cancelled.
///
/// Logs `DrawPageRanked`, then `DrawCompleted` after the last page.
///
/// It rejects if:
/// - The sender is neither the drop's operator nor its organiser.
/// - The drop is not `Drawing` (`WrongDropStatus`), including after the last
///   page.
/// - The page is empty or longer than `MAX_DRAW_PAGE` (`InvalidDrawPage`).
/// - A key is not an entry of this drop (`EntryNotFound`).
/// - A key is out of order, repeated or already ranked (`DrawOrderViolated`).
#[receive(
    contract = "fairseat_drops",
    name = "drawPage",
    parameter = "DrawPageParams",
    error = "ContractError",
    enable_logger,
    crypto_primitives,
    mutable
)]
fn contract_draw_page<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
    crypto_primitives: &impl HasCryptoPrimitives,
) -> ContractResult<()> {
    let params: DrawPageParams = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let drop_id = params.drop_id;
    let state = host.state_mut();
    let mut drop_rec = state
        .drops
        .get_mut(&drop_id)
        .ok_or(ContractError::DropNotFound)?;
    ensure!(
        sender_is(ctx, &drop_rec.operator) || sender_is(ctx, &drop_rec.organiser),
        ContractError::NotAuthorized
    );
    ensure!(
        drop_rec.status == DropStatus::Drawing,
        ContractError::WrongDropStatus
    );
    ensure!(
        !params.drop_keys.is_empty() && params.drop_keys.len() <= MAX_DRAW_PAGE as usize,
        ContractError::InvalidDrawPage
    );
    let seed = drop_rec.draw.ok_or(ContractError::WrongDropStatus)?.seed;
    let from_rank = drop_rec.ranked;
    let mut last = drop_rec.last_ranked;
    let mut rank = from_rank;
    let mut remaining = drop_rec.supply - drop_rec.allocated;
    let mut score_input = [0u8; 64];
    score_input[..32].copy_from_slice(&seed.0);
    for drop_key in &params.drop_keys {
        let index = *state
            .entry_index
            .get(&(drop_id, *drop_key))
            .ok_or(ContractError::EntryNotFound)?;
        score_input[32..].copy_from_slice(&drop_key.0);
        let score = crypto_primitives.hash_sha2_256(&score_input);
        // Strictly ascending in `(score, index)`: no key twice, none ranked
        // before (every ranked entry is at most `last`), none skipped ahead
        // of a lower one that a later page could no longer place.
        if let Some(previous) = last {
            ensure!(
                (score.0, index) > (previous.score.0, previous.index),
                ContractError::DrawOrderViolated
            );
        }
        let mut entry = state
            .entries
            .get_mut(&(drop_id, index))
            .ok_or(ContractError::EntryNotFound)?;
        ensure!(entry.rank.is_none(), ContractError::DrawOrderViolated);
        let allocated = entry.quantity.min(remaining);
        remaining -= allocated;
        if allocated < entry.quantity && drop_rec.next_waitlist_rank == drop_rec.entry_count {
            drop_rec.next_waitlist_rank = rank;
        }
        if allocated > 0 {
            entry.allocated = allocated;
            drop_rec.draw_winners = rank + 1;
        }
        entry.rank = Some(rank);
        drop(entry);
        let _ = state.draw_order.insert((drop_id, rank), index);
        last = Some(LastRanked { score, index });
        rank += 1;
    }
    let count = rank - from_rank;
    drop_rec.ranked = rank;
    drop_rec.last_ranked = last;
    drop_rec.allocated = drop_rec.supply - remaining;
    drop_rec.unsold = remaining;
    logger.log(&Event::DrawPageRanked(DrawPageRankedEvent {
        drop_id,
        from_rank,
        count,
    }))?;
    if rank == drop_rec.entry_count {
        complete_draw(&mut drop_rec, drop_id, now, logger)?;
    }
    Ok(())
}

/// Reserve tickets for an entry (operator only). Returns the reservation id.
///
/// An open reservation of this entry that has expired is expired first (and
/// logs `ReservationExpired`). Logs `Reserved`.
///
/// It rejects if:
/// - The sender is not the drop's operator.
/// - The drop is not `Drawn`, or `now >= event_ends`.
/// - `quantity` is 0 or above `MAX_TICKETS_PER_RESERVATION`.
/// - The entry does not exist, or has another open reservation.
/// - `now >= buy_by` of the entry (`BuyWindowClosed`): the unbought seats can
///   then only lapse to the waitlist.
/// - `bought + quantity > allocated`.
#[receive(
    contract = "fairseat_drops",
    name = "reserve",
    parameter = "ReserveParams",
    return_value = "ReservationId",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_reserve<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<ReservationId> {
    let params: ReserveParams = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let drop_id = params.drop_id;
    let state = host.state_mut();
    let mut drop_rec = state
        .drops
        .get_mut(&drop_id)
        .ok_or(ContractError::DropNotFound)?;
    ensure!(
        sender_is(ctx, &drop_rec.operator),
        ContractError::NotAuthorized
    );
    ensure!(
        drop_rec.status == DropStatus::Drawn,
        ContractError::WrongDropStatus
    );
    ensure!(now < drop_rec.event_ends, ContractError::EventEnded);
    ensure!(
        params.quantity >= 1 && params.quantity <= MAX_TICKETS_PER_RESERVATION,
        ContractError::InvalidQuantity
    );
    let index = *state
        .entry_index
        .get(&(drop_id, params.drop_key))
        .ok_or(ContractError::EntryNotFound)?;
    let mut entry = state
        .entries
        .get_mut(&(drop_id, index))
        .ok_or(ContractError::EntryNotFound)?;

    if let Some(buy_by) = effective_buy_by(&entry, &drop_rec) {
        ensure!(now < buy_by, ContractError::BuyWindowClosed);
    }
    expire_stale_reservation(
        &mut state.reservations,
        &mut entry,
        &mut drop_rec,
        drop_id,
        now,
        logger,
    )?;

    let wanted = entry
        .bought
        .checked_add(params.quantity)
        .ok_or(ContractError::Overflow)?;
    ensure!(wanted <= entry.allocated, ContractError::AllowanceExceeded);
    let amount = u64::from(params.quantity)
        .checked_mul(drop_rec.price)
        .ok_or(ContractError::Overflow)?;
    let expires = now
        .checked_add(drop_rec.reservation_ttl)
        .ok_or(ContractError::Overflow)?;

    let reservation_id = state.next_reservation_id;
    state.next_reservation_id = reservation_id
        .checked_add(1)
        .ok_or(ContractError::Overflow)?;
    let _ = state.reservations.insert(
        reservation_id,
        Reservation {
            drop_id,
            drop_key: params.drop_key,
            entry_index: index,
            quantity: params.quantity,
            amount,
            expires,
            state: ReservationState::Open,
            payment_hash: None,
        },
    );
    entry.open_reservation = Some(reservation_id);
    drop_rec.reserved += params.quantity;

    logger.log(&Event::Reserved(ReservedEvent {
        reservation_id,
        drop_id,
        drop_key: params.drop_key,
        quantity: params.quantity,
        amount,
        expires,
    }))?;
    Ok(reservation_id)
}

/// Confirm a paid reservation and issue its tickets (operator only).
///
/// Registers one CIS-4 credential per holder (holder revocable, valid from now
/// until `event_ends`, the drop's ticket metadata, revocation nonce 0).
/// Logs one CIS-4 `Register` per ticket, then `Confirmed`.
///
/// It rejects if:
/// - The sender is not the drop's operator.
/// - The drop is not `Drawn`, or `now >= event_ends`.
/// - The reservation is not `Open`, or `now >= expires`.
/// - The payment hash was recorded before for this drop's organiser (as a
///   payment or a refund).
/// - The number of holders differs from the quantity, or a holder id repeats
///   or is already registered.
#[receive(
    contract = "fairseat_drops",
    name = "confirm",
    parameter = "ConfirmParams",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_confirm<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let params: ConfirmParams = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let (state, state_builder) = host.state_and_builder();
    let mut reservation = state
        .reservations
        .get_mut(&params.reservation_id)
        .ok_or(ContractError::ReservationNotFound)?;
    let drop_id = reservation.drop_id;
    let mut drop_rec = state
        .drops
        .get_mut(&drop_id)
        .ok_or(ContractError::DropNotFound)?;
    ensure!(
        sender_is(ctx, &drop_rec.operator),
        ContractError::NotAuthorized
    );
    ensure!(
        drop_rec.status == DropStatus::Drawn,
        ContractError::WrongDropStatus
    );
    ensure!(now < drop_rec.event_ends, ContractError::EventEnded);
    ensure!(
        reservation.state == ReservationState::Open,
        ContractError::WrongReservationState
    );
    ensure!(now < reservation.expires, ContractError::ReservationExpired);
    let scope = hash_scope(&drop_rec.organiser);
    ensure!(
        !hash_used(
            &state.payments,
            &state.refund_hashes,
            scope,
            &params.payment_hash
        ),
        ContractError::PaymentAlreadyRecorded
    );
    let quantity = reservation.quantity;
    ensure!(
        params.holders.len() == quantity as usize,
        ContractError::HolderCountMismatch
    );

    let first_ticket_no = drop_rec
        .tickets_issued
        .checked_add(1)
        .ok_or(ContractError::Overflow)?;
    drop_rec.tickets_issued = drop_rec
        .tickets_issued
        .checked_add(quantity)
        .ok_or(ContractError::Overflow)?;
    for (offset, holder_id) in params.holders.iter().enumerate() {
        ensure!(
            state.credentials.get(holder_id).is_none(),
            ContractError::CredentialAlreadyExists
        );
        let _ = state.credentials.insert(
            *holder_id,
            CredentialEntry {
                holder_revocable: true,
                valid_from: now,
                valid_until: Some(drop_rec.event_ends),
                revocation_nonce: 0,
                revoked: false,
                metadata_url: state_builder.new_box(drop_rec.ticket_metadata.clone()),
            },
        );
        let _ = state.tickets.insert(
            *holder_id,
            Ticket {
                drop_id,
                ticket_no: first_ticket_no + offset as u32,
                reservation_id: params.reservation_id,
                entry_index: reservation.entry_index,
                state: TicketState::Valid,
                refund: RefundState::None,
            },
        );
        add_valid(
            &mut state.valid_tickets,
            &mut state.valid_slots,
            &mut drop_rec,
            drop_id,
            *holder_id,
        )?;
        logger.log(&Event::Register(CredentialEventData {
            holder_id: *holder_id,
            schema_ref: state.credential_schema.clone(),
            credential_type: state.credential_type.clone(),
            metadata_url: drop_rec.ticket_metadata.clone(),
        }))?;
    }

    let mut entry = state
        .entries
        .get_mut(&(drop_id, reservation.entry_index))
        .ok_or(ContractError::EntryNotFound)?;
    entry.bought += quantity;
    entry.open_reservation = None;
    drop_rec.reserved -= quantity;
    drop_rec.sold += quantity;
    reservation.state = ReservationState::Confirmed;
    reservation.payment_hash = Some(params.payment_hash);
    let amount = reservation.amount;
    let _ = state.payments.insert(
        (scope, params.payment_hash),
        Payment {
            reservation_id: params.reservation_id,
            amount,
            state: PaymentState::Confirmed,
        },
    );

    logger.log(&Event::Confirmed(ConfirmedEvent {
        reservation_id: params.reservation_id,
        payment_hash: params.payment_hash,
        amount,
        first_ticket_no,
        quantity,
    }))?;
    Ok(())
}

/// Expire an open reservation whose time is up (anyone).
///
/// Logs `ReservationExpired`.
///
/// It rejects if the reservation is not `Open` or `now < expires`.
#[receive(
    contract = "fairseat_drops",
    name = "expire",
    parameter = "ReservationId",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_expire<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let reservation_id: ReservationId = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let state = host.state_mut();
    let mut reservation = state
        .reservations
        .get_mut(&reservation_id)
        .ok_or(ContractError::ReservationNotFound)?;
    ensure!(
        reservation.state == ReservationState::Open,
        ContractError::WrongReservationState
    );
    ensure!(
        now >= reservation.expires,
        ContractError::ReservationNotExpired
    );
    reservation.state = ReservationState::Expired;
    let drop_id = reservation.drop_id;
    let mut drop_rec = state
        .drops
        .get_mut(&drop_id)
        .ok_or(ContractError::DropNotFound)?;
    drop_rec.reserved -= reservation.quantity;
    let mut entry = state
        .entries
        .get_mut(&(drop_id, reservation.entry_index))
        .ok_or(ContractError::EntryNotFound)?;
    if entry.open_reservation == Some(reservation_id) {
        entry.open_reservation = None;
    }
    logger.log(&Event::ReservationExpired(ReservationExpiredEvent {
        reservation_id,
        drop_id,
        drop_key: reservation.drop_key,
        quantity: reservation.quantity,
    }))?;
    Ok(())
}

/// Record a payment that arrived for an expired reservation, so it is owed
/// back (operator only).
///
/// Logs `LatePaymentRegistered`.
///
/// It rejects if:
/// - The sender is not the drop's operator.
/// - The reservation is not `Expired`.
/// - The payment hash was recorded before for this drop's organiser (as a
///   payment or a refund).
#[receive(
    contract = "fairseat_drops",
    name = "registerLatePayment",
    parameter = "LatePaymentParams",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_register_late_payment<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let params: LatePaymentParams = ctx.parameter_cursor().get()?;
    let state = host.state_mut();
    let reservation = state
        .reservations
        .get(&params.reservation_id)
        .ok_or(ContractError::ReservationNotFound)?
        .clone();
    let mut drop_rec = state
        .drops
        .get_mut(&reservation.drop_id)
        .ok_or(ContractError::DropNotFound)?;
    ensure!(
        sender_is(ctx, &drop_rec.operator),
        ContractError::NotAuthorized
    );
    ensure!(
        reservation.state == ReservationState::Expired,
        ContractError::WrongReservationState
    );
    let scope = hash_scope(&drop_rec.organiser);
    ensure!(
        !hash_used(
            &state.payments,
            &state.refund_hashes,
            scope,
            &params.payment_hash
        ),
        ContractError::PaymentAlreadyRecorded
    );
    let _ = state.payments.insert(
        (scope, params.payment_hash),
        Payment {
            reservation_id: params.reservation_id,
            amount: reservation.amount,
            state: PaymentState::LateRefundDue,
        },
    );
    drop_rec.late_payments += 1;
    logger.log(&Event::LatePaymentRegistered(LatePaymentRegisteredEvent {
        reservation_id: params.reservation_id,
        payment_hash: params.payment_hash,
        amount: reservation.amount,
    }))?;
    Ok(())
}

/// Return a ticket, authorised by the holder's signature (anyone can send).
///
/// The holder signs
/// `return_message(contract, holder_id, revocation_nonce, valid_until)`.
/// The ticket becomes `Returned` with a refund `Due`; the CIS-4 credential is
/// revoked (revoker `Holder`, reason `returned`) and its nonce increments.
/// The seat goes to the first entry from `next_waitlist_rank` onwards that
/// has `allocated < quantity` and never returned a ticket or lapsed
/// (`Reallocated`, with a fresh `buy_by`), or else becomes unsold.
///
/// Logs `Revoke`, then `Reallocated` if a seat moves, then `TicketReturned`.
///
/// It rejects if:
/// - The ticket is not `Valid`, its credential is not `Active`, or the drop is
///   not `Drawn`.
/// - `now > valid_until` (`ExpiredSignature`).
/// - The signature is not valid.
#[receive(
    contract = "fairseat_drops",
    name = "returnTicket",
    parameter = "ReturnTicketParams",
    error = "ContractError",
    enable_logger,
    crypto_primitives,
    mutable
)]
fn contract_return_ticket<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
    crypto_primitives: &impl HasCryptoPrimitives,
) -> ContractResult<()> {
    let params: ReturnTicketParams = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let holder_id = params.holder_id;
    let state = host.state_mut();
    let mut ticket = state
        .tickets
        .get_mut(&holder_id)
        .ok_or(ContractError::TicketNotFound)?;
    ensure!(
        ticket.state == TicketState::Valid,
        ContractError::WrongTicketState
    );
    let drop_id = ticket.drop_id;
    let mut drop_rec = state
        .drops
        .get_mut(&drop_id)
        .ok_or(ContractError::DropNotFound)?;
    ensure!(
        drop_rec.status == DropStatus::Drawn,
        ContractError::WrongDropStatus
    );
    {
        let mut credential = state
            .credentials
            .get_mut(&holder_id)
            .ok_or(ContractError::CredentialNotFound)?;
        ensure!(
            credential.get_status(now) == CredentialStatus::Active,
            ContractError::CredentialNotActive
        );
        ensure!(now <= params.valid_until, ContractError::ExpiredSignature);
        let message = return_message(
            ctx.self_address(),
            &holder_id,
            credential.revocation_nonce,
            params.valid_until,
        );
        ensure!(
            crypto_primitives.verify_ed25519_signature(holder_id, params.signature, &message),
            ContractError::WrongSignature
        );
        credential.revocation_nonce += 1;
        credential.revoked = true;
    }
    ticket.state = TicketState::Returned;
    ticket.refund = RefundState::Due;
    let ticket_no = ticket.ticket_no;
    let entry_index = ticket.entry_index;
    drop(ticket);
    remove_valid(
        &mut state.valid_tickets,
        &mut state.valid_slots,
        &mut drop_rec,
        drop_id,
        &holder_id,
    )?;
    logger.log(&Event::Revoke(RevokeCredentialEvent {
        holder_id,
        revoker: Revoker::Holder,
        reason: Some(Reason {
            reason: REASON_RETURNED.to_string(),
        }),
    }))?;

    {
        let mut entry = state
            .entries
            .get_mut(&(drop_id, entry_index))
            .ok_or(ContractError::EntryNotFound)?;
        entry.allocated -= 1;
        entry.bought -= 1;
        entry.returned += 1;
    }
    drop_rec.allocated -= 1;
    drop_rec.sold -= 1;
    drop_rec.tickets_returned += 1;

    // The seat goes to the next eligible entry in draw order. An entry that
    // returned a ticket (including this one) is not eligible, so the returning
    // fan never gets the seat back.
    hand_seat_to_waitlist(
        &mut state.entries,
        &state.draw_order,
        &mut drop_rec,
        drop_id,
        now,
        logger,
    )?;

    logger.log(&Event::TicketReturned(TicketEvent {
        drop_id,
        holder_id,
        ticket_no,
    }))?;
    Ok(())
}

/// Admit a ticket at the door (operator only).
///
/// The ticket becomes `Admitted` and its CIS-4 credential is revoked (revoker
/// `Issuer`, reason `admitted`), so a second admission or any later proof of
/// this ticket fails.
///
/// Logs `Revoke`, then `TicketAdmitted`.
///
/// It rejects if:
/// - The sender is not the drop's operator.
/// - The ticket is not `Valid`.
/// - `now >= event_ends` (`EventEnded`).
/// - Its credential is not `Active` (this includes a cancelled drop).
#[receive(
    contract = "fairseat_drops",
    name = "admit",
    parameter = "AdmitParams",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_admit<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let params: AdmitParams = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let holder_id = params.holder_id;
    let state = host.state_mut();
    let ticket = *state
        .tickets
        .get(&holder_id)
        .ok_or(ContractError::TicketNotFound)?;
    let event_ends = {
        let drop_rec = state
            .drops
            .get(&ticket.drop_id)
            .ok_or(ContractError::DropNotFound)?;
        ensure!(
            sender_is(ctx, &drop_rec.operator),
            ContractError::NotAuthorized
        );
        drop_rec.event_ends
    };
    ensure!(
        ticket.state == TicketState::Valid,
        ContractError::WrongTicketState
    );
    // Consistent with `reserve` and `confirm`: nothing is admitted at or
    // after `event_ends` (the credential itself reads `Active` until it
    // passes, as in the CIS-4 example).
    ensure!(now < event_ends, ContractError::EventEnded);
    ensure!(
        state.effective_status(now, &holder_id)? == CredentialStatus::Active,
        ContractError::CredentialNotActive
    );
    {
        let mut drop_rec = state
            .drops
            .get_mut(&ticket.drop_id)
            .ok_or(ContractError::DropNotFound)?;
        remove_valid(
            &mut state.valid_tickets,
            &mut state.valid_slots,
            &mut drop_rec,
            ticket.drop_id,
            &holder_id,
        )?;
    }
    state
        .credentials
        .get_mut(&holder_id)
        .ok_or(ContractError::CredentialNotFound)?
        .revoked = true;
    state
        .tickets
        .get_mut(&holder_id)
        .ok_or(ContractError::TicketNotFound)?
        .state = TicketState::Admitted;
    logger.log(&Event::Revoke(RevokeCredentialEvent {
        holder_id,
        revoker: Revoker::Issuer,
        reason: Some(Reason {
            reason: REASON_ADMITTED.to_string(),
        }),
    }))?;
    logger.log(&Event::TicketAdmitted(TicketEvent {
        drop_id: ticket.drop_id,
        holder_id,
        ticket_no: ticket.ticket_no,
    }))?;
    Ok(())
}

/// Cancel a drop: status `Cancelled`, the cancellation recorded on the drop,
/// one CIS-4 `Revoke` (revoker `Issuer`, reason `cancelled`) for each of the
/// first `MAX_REVOKES_PER_CALL` tickets that are still `Valid`, then
/// `DropCancelled`. Shared by `cancelDrop` and `voidUnrevealed`.
fn cancel<S: HasStateApi>(
    state: &mut State<S>,
    drop_id: DropId,
    kind: CancelKind,
    by: Address,
    now: Timestamp,
    reason: String,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let mut drop_rec = state
        .drops
        .get_mut(&drop_id)
        .ok_or(ContractError::DropNotFound)?;
    let phase = match drop_rec.status {
        DropStatus::Open => CancelPhase::Open,
        DropStatus::Drawing => CancelPhase::Drawing,
        DropStatus::Drawn => CancelPhase::Drawn,
        DropStatus::Cancelled => bail!(ContractError::WrongDropStatus),
    };
    drop_rec.status = DropStatus::Cancelled;
    drop_rec.cancellation = Some(Cancellation {
        kind,
        phase,
        by,
        at: now,
        reason: reason.clone(),
    });
    // The tickets read as revoked through `credentialStatus` from now on
    // (computed from the drop status); the events tell indexers so. The list
    // of `Valid` tickets is frozen from here: every call that could remove a
    // ticket from it rejects for a cancelled drop.
    let valid_tickets = drop_rec.valid_tickets;
    drop_rec.cancel_revokes_logged = 0;
    drop_rec.cancel_revokes_remaining = valid_tickets;
    log_cancel_revokes(&state.valid_tickets, &mut drop_rec, drop_id, logger)?;
    drop(drop_rec);
    logger.log(&Event::DropCancelled(DropCancelledEvent {
        drop_id,
        kind,
        phase,
        by,
        reason,
        valid_tickets,
    }))?;
    Ok(())
}

/// Log the next batch of at most `MAX_REVOKES_PER_CALL` cancel `Revoke`
/// events of a cancelled drop and advance its cursor.
fn log_cancel_revokes<S: HasStateApi>(
    valid_tickets: &StateMap<(DropId, u32), CredentialHolderId, S>,
    drop_rec: &mut DropRecord,
    drop_id: DropId,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let from = drop_rec.cancel_revokes_logged;
    let count = drop_rec.cancel_revokes_remaining.min(MAX_REVOKES_PER_CALL);
    for slot in from..from + count {
        let holder_id = *valid_tickets
            .get(&(drop_id, slot))
            .ok_or(ContractError::TicketNotFound)?;
        logger.log(&Event::Revoke(RevokeCredentialEvent {
            holder_id,
            revoker: Revoker::Issuer,
            reason: Some(Reason {
                reason: REASON_CANCELLED.to_string(),
            }),
        }))?;
    }
    drop_rec.cancel_revokes_logged = from + count;
    drop_rec.cancel_revokes_remaining -= count;
    Ok(())
}

/// Log the next batch of cancel `Revoke` events of a cancelled drop
/// (anyone).
///
/// `cancelDrop` and `voidUnrevealed` log at most `MAX_REVOKES_PER_CALL`
/// `Revoke` events; this logs the next batch of at most
/// `MAX_REVOKES_PER_CALL`, until every ticket that was `Valid` at
/// cancellation has exactly one. The `drop` view shows the cursor
/// (`cancel_revokes_logged`) and what is left (`cancel_revokes_remaining`).
/// The tickets read `Revoked` through `credentialStatus` from the
/// cancellation on, whether their event was logged yet or not.
///
/// Logs one CIS-4 `Revoke` (revoker `Issuer`, reason `cancelled`) per ticket
/// in the batch.
///
/// It rejects if:
/// - The drop is not `Cancelled` (`WrongDropStatus`).
/// - No cancel `Revoke` event is left to log (`NoRevokesPending`).
#[receive(
    contract = "fairseat_drops",
    name = "emitCancelRevokes",
    parameter = "DropId",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_emit_cancel_revokes<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let drop_id: DropId = ctx.parameter_cursor().get()?;
    let state = host.state_mut();
    let mut drop_rec = state
        .drops
        .get_mut(&drop_id)
        .ok_or(ContractError::DropNotFound)?;
    ensure!(
        drop_rec.status == DropStatus::Cancelled,
        ContractError::WrongDropStatus
    );
    ensure!(
        drop_rec.cancel_revokes_remaining > 0,
        ContractError::NoRevokesPending
    );
    log_cancel_revokes(&state.valid_tickets, &mut drop_rec, drop_id, logger)
}

/// Cancel a drop (organiser only), from `Open`, `Drawing` or `Drawn`.
/// Terminal.
///
/// Every ticket of the drop then reads as `Revoked` through
/// `credentialStatus`, every ticket that is not `Returned` and not yet
/// refunded owes a refund, and open reservations can no longer confirm. The
/// drop records the phase it was cancelled in and the sender.
///
/// Logs one CIS-4 `Revoke` (revoker `Issuer`, reason `cancelled`) for each of
/// the first `MAX_REVOKES_PER_CALL` tickets that are still `Valid`, then
/// `DropCancelled`; `emitCancelRevokes` logs the rest.
///
/// It rejects if:
/// - The sender is not the drop's organiser.
/// - The drop is already `Cancelled`.
/// - The reason is longer than `MAX_STRING`.
#[receive(
    contract = "fairseat_drops",
    name = "cancelDrop",
    parameter = "CancelParams",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_cancel_drop<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let params: CancelParams = ctx.parameter_cursor().get()?;
    let state = host.state_mut();
    {
        let drop_rec = state
            .drops
            .get(&params.drop_id)
            .ok_or(ContractError::DropNotFound)?;
        ensure!(
            sender_is(ctx, &drop_rec.organiser),
            ContractError::NotAuthorized
        );
    }
    ensure!(
        params.reason.len() <= MAX_STRING,
        ContractError::InvalidString
    );
    cancel(
        state,
        params.drop_id,
        CancelKind::Organiser,
        ctx.sender(),
        ctx.metadata().slot_time(),
        params.reason,
        logger,
    )
}

/// Void a drop whose draw was never revealed (anyone): once
/// `now >= entry_closes + REVEAL_WINDOW` and the drop is still `Open`, it is
/// cancelled with reason `draw not revealed`, exactly as `cancelDrop` would.
///
/// Logs `DropCancelled` (kind `Unrevealed`, phase `Open`).
///
/// It rejects if:
/// - The drop is not `Open`.
/// - `now < entry_closes + REVEAL_WINDOW` (`RevealWindowOpen`).
#[receive(
    contract = "fairseat_drops",
    name = "voidUnrevealed",
    parameter = "DropId",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_void_unrevealed<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let drop_id: DropId = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let state = host.state_mut();
    {
        let drop_rec = state
            .drops
            .get(&drop_id)
            .ok_or(ContractError::DropNotFound)?;
        ensure!(
            drop_rec.status == DropStatus::Open,
            ContractError::WrongDropStatus
        );
        ensure!(
            now >= reveal_deadline(&drop_rec)?,
            ContractError::RevealWindowOpen
        );
    }
    cancel(
        state,
        drop_id,
        CancelKind::Unrevealed,
        ctx.sender(),
        now,
        REASON_NOT_REVEALED.to_string(),
        logger,
    )
}

/// Release the unbought allocation of an entry whose buy window has passed
/// (anyone).
///
/// An open reservation of the entry that has expired is expired first (and
/// logs `ReservationExpired`). The entry keeps what it bought
/// (`allocated = bought`), leaves the waitlist for good, and each released
/// seat goes to the waitlist exactly as a returned seat does (`Reallocated`,
/// with a fresh `buy_by` for the receiver) or else becomes unsold.
///
/// Logs `AllocationLapsed`, then one `Reallocated` per seat that moves.
///
/// It rejects if:
/// - The drop is not `Drawn`, or the entry does not exist.
/// - The entry holds no unbought allocation (`NothingToLapse`).
/// - `now < buy_by` (`BuyWindowOpen`).
/// - The entry has an open reservation that has not expired.
#[receive(
    contract = "fairseat_drops",
    name = "lapse",
    parameter = "LapseParams",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_lapse<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let params: LapseParams = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    let drop_id = params.drop_id;
    let state = host.state_mut();
    let mut drop_rec = state
        .drops
        .get_mut(&drop_id)
        .ok_or(ContractError::DropNotFound)?;
    ensure!(
        drop_rec.status == DropStatus::Drawn,
        ContractError::WrongDropStatus
    );
    let index = *state
        .entry_index
        .get(&(drop_id, params.drop_key))
        .ok_or(ContractError::EntryNotFound)?;
    let released = {
        let mut entry = state
            .entries
            .get_mut(&(drop_id, index))
            .ok_or(ContractError::EntryNotFound)?;
        ensure!(
            entry.allocated > entry.bought,
            ContractError::NothingToLapse
        );
        let buy_by = effective_buy_by(&entry, &drop_rec).ok_or(ContractError::NothingToLapse)?;
        ensure!(now >= buy_by, ContractError::BuyWindowOpen);
        expire_stale_reservation(
            &mut state.reservations,
            &mut entry,
            &mut drop_rec,
            drop_id,
            now,
            logger,
        )?;
        let released = entry.allocated - entry.bought;
        entry.allocated = entry.bought;
        entry.lapsed += released;
        released
    };
    drop_rec.allocated -= released;
    drop_rec.seats_lapsed += released;
    logger.log(&Event::AllocationLapsed(AllocationLapsedEvent {
        drop_id,
        drop_key: params.drop_key,
        released,
    }))?;
    for _ in 0..released {
        hand_seat_to_waitlist(
            &mut state.entries,
            &state.draw_order,
            &mut drop_rec,
            drop_id,
            now,
            logger,
        )?;
    }
    Ok(())
}

/// Record the organiser's refund transfer for a ticket or a late payment
/// (organiser or operator).
///
/// The amount is the ticket's face value (`price`) or the late payment's
/// amount. A late payment is named with its drop (`PaymentRef`), and resolves
/// only through the drop of its own reservation. Logs `RefundRecorded`.
///
/// It rejects if:
/// - The sender is neither the drop's organiser nor its operator.
/// - The target owes no refund (`NoRefundDue`) or is already refunded
///   (`RefundAlreadyRecorded`).
/// - The refund hash was recorded before for this drop's organiser (as a
///   refund or a payment).
#[receive(
    contract = "fairseat_drops",
    name = "recordRefund",
    parameter = "RecordRefundParams",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_record_refund<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> ContractResult<()> {
    let params: RecordRefundParams = ctx.parameter_cursor().get()?;
    let refund_hash = params.refund_hash;
    let state = host.state_mut();
    let (scope, amount) = match params.target {
        RefundTarget::Ticket(holder_id) => {
            let mut ticket = state
                .tickets
                .get_mut(&holder_id)
                .ok_or(ContractError::TicketNotFound)?;
            let mut drop_rec = state
                .drops
                .get_mut(&ticket.drop_id)
                .ok_or(ContractError::DropNotFound)?;
            ensure!(
                sender_is(ctx, &drop_rec.organiser) || sender_is(ctx, &drop_rec.operator),
                ContractError::NotAuthorized
            );
            match effective_refund(&ticket, drop_rec.status == DropStatus::Cancelled) {
                RefundState::Due => {}
                RefundState::None => bail!(ContractError::NoRefundDue),
                RefundState::Refunded { .. } => bail!(ContractError::RefundAlreadyRecorded),
            }
            ticket.refund = RefundState::Refunded { refund_hash };
            drop_rec.ticket_refunds_recorded += 1;
            (hash_scope(&drop_rec.organiser), drop_rec.price)
        }
        RefundTarget::LatePayment(payment_ref) => {
            let mut drop_rec = state
                .drops
                .get_mut(&payment_ref.drop_id)
                .ok_or(ContractError::DropNotFound)?;
            ensure!(
                sender_is(ctx, &drop_rec.organiser) || sender_is(ctx, &drop_rec.operator),
                ContractError::NotAuthorized
            );
            let scope = hash_scope(&drop_rec.organiser);
            let mut payment = state
                .payments
                .get_mut(&(scope, payment_ref.payment_hash))
                .ok_or(ContractError::PaymentNotFound)?;
            let payment_drop = state
                .reservations
                .get(&payment.reservation_id)
                .ok_or(ContractError::ReservationNotFound)?
                .drop_id;
            ensure!(
                payment_drop == payment_ref.drop_id,
                ContractError::PaymentNotFound
            );
            match payment.state {
                PaymentState::LateRefundDue => {}
                PaymentState::Confirmed => bail!(ContractError::NoRefundDue),
                PaymentState::LateRefunded { .. } => {
                    bail!(ContractError::RefundAlreadyRecorded)
                }
            }
            payment.state = PaymentState::LateRefunded { refund_hash };
            drop_rec.late_refunds_recorded += 1;
            (scope, payment.amount)
        }
    };
    // A refund hash must differ from every payment and refund hash recorded
    // so far for this organiser, and from the target's own payment hash.
    ensure!(
        !hash_used(&state.payments, &state.refund_hashes, scope, &refund_hash),
        ContractError::RefundHashAlreadyUsed
    );
    let _ = state.refund_hashes.insert((scope, refund_hash));
    logger.log(&Event::RefundRecorded(RefundRecordedEvent {
        target: params.target,
        refund_hash,
        amount,
    }))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Fairseat views
// ---------------------------------------------------------------------------

/// View a drop. Rejects with `DropNotFound` for an unknown id.
#[receive(
    contract = "fairseat_drops",
    name = "drop",
    parameter = "DropId",
    return_value = "DropRecord",
    error = "ContractError"
)]
fn contract_view_drop<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<DropRecord> {
    let drop_id: DropId = ctx.parameter_cursor().get()?;
    host.state()
        .drops
        .get(&drop_id)
        .map(|d| d.clone())
        .ok_or(ContractError::DropNotFound)
}

/// View an entry by drop key. The rank is `None` until `drawPage` ranks the
/// entry; `buy_by` is the effective deadline (see `effective_buy_by`).
#[receive(
    contract = "fairseat_drops",
    name = "entry",
    parameter = "EntryParams",
    return_value = "EntryView",
    error = "ContractError"
)]
fn contract_view_entry<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<EntryView> {
    let params: EntryParams = ctx.parameter_cursor().get()?;
    let state = host.state();
    let index = *state
        .entry_index
        .get(&(params.drop_id, params.drop_key))
        .ok_or(ContractError::EntryNotFound)?;
    let entry = state
        .entries
        .get(&(params.drop_id, index))
        .ok_or(ContractError::EntryNotFound)?;
    let drop_rec = state
        .drops
        .get(&params.drop_id)
        .ok_or(ContractError::DropNotFound)?;
    Ok(EntryView {
        index,
        drop_key: entry.drop_key,
        quantity: entry.quantity,
        proof_hash: entry.proof_hash,
        rank: entry.rank,
        allocated: entry.allocated,
        bought: entry.bought,
        returned: entry.returned,
        lapsed: entry.lapsed,
        buy_by: effective_buy_by(&entry, &drop_rec),
        open_reservation: entry.open_reservation,
    })
}

/// View a reservation.
#[receive(
    contract = "fairseat_drops",
    name = "reservation",
    parameter = "ReservationId",
    return_value = "Reservation",
    error = "ContractError"
)]
fn contract_view_reservation<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<Reservation> {
    let reservation_id: ReservationId = ctx.parameter_cursor().get()?;
    host.state()
        .reservations
        .get(&reservation_id)
        .map(|r| r.clone())
        .ok_or(ContractError::ReservationNotFound)
}

/// View a ticket by holder id, with the effective state (`Cancelled` for a
/// `Valid` ticket of a cancelled drop) and the effective refund state.
#[receive(
    contract = "fairseat_drops",
    name = "ticket",
    parameter = "CredentialHolderId",
    return_value = "Ticket",
    error = "ContractError"
)]
fn contract_view_ticket<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<Ticket> {
    let holder_id: CredentialHolderId = ctx.parameter_cursor().get()?;
    let state = host.state();
    let mut ticket = *state
        .tickets
        .get(&holder_id)
        .ok_or(ContractError::TicketNotFound)?;
    let cancelled = state.drop_cancelled(ticket.drop_id);
    ticket.refund = effective_refund(&ticket, cancelled);
    if cancelled && ticket.state == TicketState::Valid {
        ticket.state = TicketState::Cancelled;
    }
    Ok(ticket)
}

/// View a payment record by drop and payment hash. Rejects with
/// `PaymentNotFound` unless the payment belongs to a reservation of that drop.
#[receive(
    contract = "fairseat_drops",
    name = "payment",
    parameter = "PaymentRef",
    return_value = "Payment",
    error = "ContractError"
)]
fn contract_view_payment<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<Payment> {
    let payment_ref: PaymentRef = ctx.parameter_cursor().get()?;
    let state = host.state();
    let scope = hash_scope(
        &state
            .drops
            .get(&payment_ref.drop_id)
            .ok_or(ContractError::DropNotFound)?
            .organiser,
    );
    let payment = *state
        .payments
        .get(&(scope, payment_ref.payment_hash))
        .ok_or(ContractError::PaymentNotFound)?;
    let payment_drop = state
        .reservations
        .get(&payment.reservation_id)
        .ok_or(ContractError::ReservationNotFound)?
        .drop_id;
    ensure!(
        payment_drop == payment_ref.drop_id,
        ContractError::PaymentNotFound
    );
    Ok(payment)
}

/// View the draw order: up to `limit` items from `from_rank`, among the
/// ranks assigned so far (all of them once the drop is `Drawn`; while it is
/// `Drawing`, the ranked prefix). Rejects with `WrongDropStatus` if the draw
/// was never revealed.
#[receive(
    contract = "fairseat_drops",
    name = "drawOrder",
    parameter = "DrawOrderParams",
    return_value = "Vec<DrawOrderItem>",
    error = "ContractError"
)]
fn contract_view_draw_order<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<Vec<DrawOrderItem>> {
    let params: DrawOrderParams = ctx.parameter_cursor().get()?;
    let state = host.state();
    let drop_rec = state
        .drops
        .get(&params.drop_id)
        .ok_or(ContractError::DropNotFound)?;
    ensure!(drop_rec.draw.is_some(), ContractError::WrongDropStatus);
    let from = params.from_rank.min(drop_rec.ranked);
    let end = from.saturating_add(params.limit).min(drop_rec.ranked);
    let mut items = Vec::with_capacity((end - from) as usize);
    for rank in from..end {
        let index = *state
            .draw_order
            .get(&(params.drop_id, rank))
            .ok_or(ContractError::EntryNotFound)?;
        let entry = state
            .entries
            .get(&(params.drop_id, index))
            .ok_or(ContractError::EntryNotFound)?;
        items.push(DrawOrderItem {
            rank,
            drop_key: entry.drop_key,
            quantity: entry.quantity,
            allocated: entry.allocated,
            bought: entry.bought,
            buy_by: effective_buy_by(&entry, &drop_rec),
        });
    }
    Ok(items)
}

/// View the entries of a drop in the order they were added, at most `limit`
/// (capped at 1,000) from `from_index`. Anyone can recompute the entries hash
/// and the draw from this view alone, and the operator builds `drawPage`
/// pages from it.
#[receive(
    contract = "fairseat_drops",
    name = "entries",
    parameter = "EntriesParams",
    return_value = "Vec<EntriesItem>",
    error = "ContractError"
)]
fn contract_view_entries<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<Vec<EntriesItem>> {
    let params: EntriesParams = ctx.parameter_cursor().get()?;
    let state = host.state();
    let drop_rec = state
        .drops
        .get(&params.drop_id)
        .ok_or(ContractError::DropNotFound)?;
    let from = params.from_index.min(drop_rec.entry_count);
    let end = from
        .saturating_add(params.limit.min(1_000))
        .min(drop_rec.entry_count);
    let mut items = Vec::with_capacity((end - from) as usize);
    for index in from..end {
        let entry = state
            .entries
            .get(&(params.drop_id, index))
            .ok_or(ContractError::EntryNotFound)?;
        items.push(EntriesItem {
            index,
            drop_key: entry.drop_key,
            quantity: entry.quantity,
        });
    }
    Ok(items)
}

/// View the counters of a drop.
#[receive(
    contract = "fairseat_drops",
    name = "stats",
    parameter = "DropId",
    return_value = "DropStats",
    error = "ContractError"
)]
fn contract_view_stats<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<DropStats> {
    let drop_id: DropId = ctx.parameter_cursor().get()?;
    let d = host
        .state()
        .drops
        .get(&drop_id)
        .ok_or(ContractError::DropNotFound)?;
    // In a cancelled drop every ticket owes exactly one refund; otherwise
    // returned tickets and tickets revoked by the issuer side do.
    let ticket_refunds_owed = if d.status == DropStatus::Cancelled {
        d.tickets_issued
    } else {
        d.tickets_returned + d.tickets_revoked
    };
    Ok(DropStats {
        entries: d.entry_count,
        allocated: d.allocated,
        reserved: d.reserved,
        sold: d.sold,
        unsold: d.unsold,
        refunds_due: (ticket_refunds_owed - d.ticket_refunds_recorded)
            + (d.late_payments - d.late_refunds_recorded),
        refunds_recorded: d.ticket_refunds_recorded + d.late_refunds_recorded,
    })
}

// ---------------------------------------------------------------------------
// CIS-4 entrypoints and views (from the credential-registry example)
// ---------------------------------------------------------------------------

/// A view entrypoint for looking up an entry in the registry by id.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - The credential with the given id does not exist.
#[receive(
    contract = "fairseat_drops",
    name = "credentialEntry",
    parameter = "CredentialHolderId",
    error = "ContractError",
    return_value = "CredentialQueryResponse"
)]
fn contract_credential_entry<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> Result<CredentialQueryResponse, ContractError> {
    let credential_id = ctx.parameter_cursor().get()?;
    host.state().view_credential_info(credential_id)
}

/// A view entrypoint querying the credential's status: `Revoked` if the
/// credential is revoked or its drop is cancelled, otherwise `NotActivated`,
/// `Active` or `Expired` from the validity dates and the block time.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - The credential with the given id does not exist.
#[receive(
    contract = "fairseat_drops",
    name = "credentialStatus",
    parameter = "CredentialHolderId",
    error = "ContractError",
    return_value = "CredentialStatus"
)]
fn contract_credential_status<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> Result<CredentialStatus, ContractError> {
    let credential_id = ctx.parameter_cursor().get()?;
    let now = ctx.metadata().slot_time();
    host.state().effective_status(now, &credential_id)
}

/// Always rejects with `UseConfirm`: tickets exist only through `confirm`.
/// The parameter type is the CIS-4 one, so the schema stays complete.
#[receive(
    contract = "fairseat_drops",
    name = "registerCredential",
    parameter = "RegisterCredentialParam",
    error = "ContractError",
    mutable
)]
fn contract_register_credential<S: HasStateApi>(
    _ctx: &impl HasReceiveContext,
    _host: &mut impl HasHost<State<S>, StateApiType = S>,
) -> Result<(), ContractError> {
    Err(ContractError::UseConfirm)
}

/// Helper function that can be invoked at the front end to serialize
/// the `RevocationDataHolder` to be signed by the wallet. Only its parameter
/// schema matters; it does nothing.
#[receive(
    contract = "fairseat_drops",
    name = "serializationHelperHolderRevoke",
    parameter = "RevocationDataHolder"
)]
fn contract_serialization_helper_holder_revoke<S: HasStateApi>(
    _ctx: &impl HasReceiveContext,
    _host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<()> {
    Ok(())
}

/// Helper function that can be invoked at the front end to serialize
/// the `RevocationDataOther` to be signed by the wallet. Only its parameter
/// schema matters; it does nothing.
#[receive(
    contract = "fairseat_drops",
    name = "serializationHelperOtherRevoke",
    parameter = "RevocationDataOther"
)]
fn contract_serialization_helper_other_revoke<S: HasStateApi>(
    _ctx: &impl HasReceiveContext,
    _host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<()> {
    Ok(())
}

/// Performs authorization based on the signature and the public key.
fn authorize_with_signature(
    crypto_primitives: &impl HasCryptoPrimitives,
    ctx: &impl HasReceiveContext,
    nonce: u64,
    public_key: PublicKeyEd25519,
    signing_data: SigningData,
    message: &[u8],
    signature: SignatureEd25519,
) -> Result<(), ContractError> {
    // Check the nonce to prevent replay attacks.
    ensure_eq!(signing_data.nonce, nonce, ContractError::NonceMismatch);

    // Check that the signature was intended for this contract.
    ensure_eq!(
        signing_data.contract_address,
        ctx.self_address(),
        ContractError::WrongContract
    );

    // Check that the signature was intended for entrypoint.
    ensure_eq!(
        signing_data.entry_point,
        ctx.named_entrypoint(),
        ContractError::WrongEntrypoint
    );

    // Check signature is not expired.
    ensure!(
        signing_data.timestamp > ctx.metadata().slot_time(),
        ContractError::ExpiredSignature
    );

    // Check the signature.
    ensure!(
        crypto_primitives.verify_ed25519_signature(public_key, signature, message),
        ContractError::WrongSignature
    );
    Ok(())
}

/// Revoke a credential as a holder, as in the credential-registry example.
/// The ticket becomes `Revoked` without a refund or reallocation (the holder
/// gives the ticket up).
///
/// Logs `Revoke` with `Holder` as the revoker.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - An entry with the given credential id does not exist.
/// - The credential is not holder-revocable.
/// - Signature validation fails (nonce, contract, entrypoint, expiry or
///   signature).
/// - The credential status is not one of `Active` or `NotActivated`.
#[receive(
    contract = "fairseat_drops",
    name = "revokeCredentialHolder",
    parameter = "RevokeCredentialHolderParam",
    error = "ContractError",
    crypto_primitives,
    enable_logger,
    mutable
)]
fn contract_revoke_credential_holder<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
    crypto_primitives: &impl HasCryptoPrimitives,
) -> Result<(), ContractError> {
    let parameter: RevokeCredentialHolderParam = ctx.parameter_cursor().get()?;

    let state = host.state_mut();
    let mut registry_entry = state
        .credentials
        .entry(parameter.data.credential_id)
        .occupied_or(ContractError::CredentialNotFound)?;

    let revoker = Revoker::Holder;

    let signature = parameter.signature;

    // Only holder-revocable entries can be revoked by the holder.
    ensure!(
        registry_entry.holder_revocable,
        ContractError::NotAuthorized
    );

    // Get the public key and the current nonce.
    let public_key = parameter.data.credential_id;
    let nonce = registry_entry.revocation_nonce;

    // Update the nonce.
    registry_entry.revocation_nonce += 1;

    // Prepare message bytes as it is signed by the wallet.
    // Note that the message is prepended by a domain separation string.
    let mut message: Vec<u8> = SIGNATURE_DOMAIN.as_bytes().to_vec();
    parameter.message_bytes(&mut message)?;
    authorize_with_signature(
        crypto_primitives,
        ctx,
        nonce,
        public_key,
        parameter.data.signing_data,
        &message,
        signature,
    )?;
    let credential_id = parameter.data.credential_id;
    let now = ctx.metadata().slot_time();
    drop(registry_entry);

    state.revoke_ticket(now, credential_id, false)?;

    logger.log(&Event::Revoke(RevokeCredentialEvent {
        holder_id: public_key,
        reason: parameter.data.reason,
        revoker,
    }))?;
    Ok(())
}

/// Revoke a credential as the issuer. Only the operator of the ticket's drop
/// may call it; the ticket becomes `Revoked` with the given reason, and a
/// refund is `Due` (the fan paid and did not give the ticket up).
///
/// Logs `Revoke` with `Issuer` as the revoker.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - An entry with the given credential id does not exist.
/// - The caller is not the operator of the ticket's drop.
/// - The credential status is not one of `Active` or `NotActivated`.
#[receive(
    contract = "fairseat_drops",
    name = "revokeCredentialIssuer",
    parameter = "RevokeCredentialIssuerParam",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_revoke_credential_issuer<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    let parameter: RevokeCredentialIssuerParam = ctx.parameter_cursor().get()?;
    let holder_id = parameter.credential_id;
    let state = host.state_mut();
    ensure!(
        state.credentials.get(&holder_id).is_some(),
        ContractError::CredentialNotFound
    );
    {
        let drop_id = state
            .tickets
            .get(&holder_id)
            .ok_or(ContractError::TicketNotFound)?
            .drop_id;
        let drop_rec = state
            .drops
            .get(&drop_id)
            .ok_or(ContractError::DropNotFound)?;
        ensure!(
            sender_is(ctx, &drop_rec.operator),
            ContractError::NotAuthorized
        );
    }
    let now = ctx.metadata().slot_time();
    state.revoke_ticket(now, holder_id, true)?;

    logger.log(&Event::Revoke(RevokeCredentialEvent {
        holder_id,
        reason: parameter.reason,
        revoker: Revoker::Issuer,
    }))?;
    Ok(())
}

/// Revoke a credential as a revocation authority, as in the
/// credential-registry example. The ticket becomes `Revoked` and a refund is
/// `Due`.
///
/// Logs `Revoke` with `Other` as the revoker.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - An entry with the given credential id does not exist.
/// - The revocation key could not be found.
/// - Signature validation fails (nonce, contract, entrypoint, expiry or
///   signature).
/// - The credential status is not one of `Active` or `NotActivated`.
#[receive(
    contract = "fairseat_drops",
    name = "revokeCredentialOther",
    parameter = "RevokeCredentialOtherParam",
    error = "ContractError",
    crypto_primitives,
    enable_logger,
    mutable
)]
fn contract_revoke_credential_other<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
    crypto_primitives: &impl HasCryptoPrimitives,
) -> Result<(), ContractError> {
    let parameter: RevokeCredentialOtherParam = ctx.parameter_cursor().get()?;

    let state = host.state_mut();
    ensure!(
        state
            .credentials
            .get(&parameter.data.credential_id)
            .is_some(),
        ContractError::CredentialNotFound
    );
    let holder_id = parameter.data.credential_id;

    let public_key = parameter.data.revocation_key;
    let mut entry = state
        .revocation_keys
        .entry(public_key)
        .occupied_or(ContractError::KeyDoesNotExist)?;

    // Get the current nonce value.
    let nonce = *entry;

    // Update the nonce in the state.
    *entry += 1;

    // Set the revoker to be the revocation authority.
    let revoker = Revoker::Other(public_key);

    let signature = parameter.signature;

    // Prepare message bytes as it is signed by the wallet.
    // Note that the message is prepended by a domain separation string.
    let mut message: Vec<u8> = SIGNATURE_DOMAIN.as_bytes().to_vec();
    parameter.message_bytes(&mut message)?;

    authorize_with_signature(
        crypto_primitives,
        ctx,
        nonce,
        public_key,
        parameter.data.signing_data,
        &message,
        signature,
    )?;
    let now = ctx.metadata().slot_time();
    drop(entry);

    state.revoke_ticket(now, holder_id, true)?;
    logger.log(&Event::Revoke(RevokeCredentialEvent {
        holder_id,
        reason: parameter.data.reason,
        revoker,
    }))?;
    Ok(())
}

/// Register revocation authorities' public keys (admin only).
///
/// Some keys can be removed from the available keys, but registering them
/// again is not possible. This prevents resetting the key's nonce.
///
/// Logs `RevocationKey` with the `Register` action.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - Some of the keys were previously used with this contract.
/// - The caller is not the admin.
#[receive(
    contract = "fairseat_drops",
    name = "registerRevocationKeys",
    parameter = "RegisterPublicKeyParameters",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_register_revocation_keys<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    ensure!(
        sender_is_admin(ctx, host.state()),
        ContractError::NotAuthorized
    );
    let RegisterPublicKeyParameters { keys, .. } = ctx.parameter_cursor().get()?;
    for key in keys {
        host.state_mut().register_revocation_key(key)?;
        logger.log(&Event::RevocationKey(RevocationKeyEvent {
            key,
            action: RevocationKeyAction::Register,
        }))?;
    }
    Ok(())
}

/// Remove revocation authorities' public keys (admin only).
///
/// Logs `RevocationKey` with the `Remove` action.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - Some of the keys do not exist.
/// - The caller is not the admin.
#[receive(
    contract = "fairseat_drops",
    name = "removeRevocationKeys",
    parameter = "RemovePublicKeyParameters",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_remove_revocation_keys<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    ensure!(
        sender_is_admin(ctx, host.state()),
        ContractError::NotAuthorized
    );
    let RemovePublicKeyParameters { keys, .. } = ctx.parameter_cursor().get()?;
    for key in keys {
        host.state_mut().remove_revocation_key(key)?;
        logger.log(&Event::RevocationKey(RevocationKeyEvent {
            key,
            action: RevocationKeyAction::Remove,
        }))?;
    }
    Ok(())
}

/// A view entrypoint returning currently available revocation keys.
/// Returns a public key and the nonce.
#[receive(
    contract = "fairseat_drops",
    name = "revocationKeys",
    error = "ContractError",
    return_value = "Vec<(PublicKeyEd25519, u64)>"
)]
fn contract_revocation_keys<S: HasStateApi>(
    _ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> Result<Vec<(PublicKeyEd25519, u64)>, ContractError> {
    Ok(host.state().view_revocation_keys())
}

/// A view entrypoint to get the registry metadata.
#[receive(
    contract = "fairseat_drops",
    name = "registryMetadata",
    error = "ContractError",
    return_value = "MetadataResponse"
)]
fn contract_registry_metadata<S: HasStateApi>(
    _ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> Result<MetadataResponse, ContractError> {
    let state = host.state();
    Ok(MetadataResponse {
        issuer_metadata: state.issuer_metadata.clone(),
        credential_type: state.credential_type.clone(),
        credential_schema: state.credential_schema.clone(),
    })
}

/// Update the issuer's metadata (admin only).
///
/// Logs `IssuerMetadata`.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - The caller is not the admin.
/// - The URL is longer than `MAX_STRING`.
#[receive(
    contract = "fairseat_drops",
    name = "updateIssuerMetadata",
    parameter = "MetadataUrl",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_update_issuer_metadata<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    ensure!(
        sender_is_admin(ctx, host.state()),
        ContractError::NotAuthorized
    );
    let data: MetadataUrl = ctx.parameter_cursor().get()?;
    check_url(&data)?;
    host.state_mut().issuer_metadata = data.clone();
    logger.log(&Event::IssuerMetadata(data))?;
    Ok(())
}

/// A view entrypoint for querying the issuer's public key.
#[receive(
    contract = "fairseat_drops",
    name = "issuer",
    error = "ContractError",
    return_value = "PublicKeyEd25519"
)]
fn contract_issuer<S: HasStateApi>(
    _ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> Result<PublicKeyEd25519, ContractError> {
    Ok(host.state().issuer_key)
}

/// Update the credential schema reference (admin only).
///
/// Logs `Schema`.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - The caller is not the admin.
/// - The URL is longer than `MAX_STRING`, or a `Register` event of an
///   existing drop would no longer fit in a log.
#[receive(
    contract = "fairseat_drops",
    name = "updateCredentialSchema",
    parameter = "SchemaRef",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_update_credential_schema<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    ensure!(
        sender_is_admin(ctx, host.state()),
        ContractError::NotAuthorized
    );
    let schema_ref: SchemaRef = ctx.parameter_cursor().get()?;
    check_url(&schema_ref.schema_ref)?;
    let state = host.state_mut();
    ensure!(
        register_event_size(
            &schema_ref,
            &state.credential_type,
            state.max_ticket_metadata_size as usize
        ) <= MAX_LOG_SIZE,
        ContractError::EventTooLarge
    );
    state.credential_schema = schema_ref.clone();
    logger.log(&Event::Schema(CredentialSchemaRefEvent {
        credential_type: state.credential_type.clone(),
        schema_ref,
    }))?;
    Ok(())
}

/// Update existing credentials' metadata URLs (admin only).
///
/// Logs `CredentialMetadata` per credential.
///
/// It rejects if:
/// - It fails to parse the parameter.
/// - The caller is not the admin.
/// - Some of the credentials are not present, or a URL is longer than
///   `MAX_STRING`.
#[receive(
    contract = "fairseat_drops",
    name = "updateCredentialMetadata",
    parameter = "Vec<CredentialMetadataParam>",
    error = "ContractError",
    enable_logger,
    mutable
)]
fn contract_update_credential_metadata<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    ensure!(
        sender_is_admin(ctx, host.state()),
        ContractError::NotAuthorized
    );
    let data: Vec<CredentialMetadataParam> = ctx.parameter_cursor().get()?;
    for CredentialMetadataParam {
        credential_id,
        metadata_url,
    } in data
    {
        check_url(&metadata_url)?;
        host.state_mut()
            .update_credential_metadata(&credential_id, metadata_url.clone())?;
        logger.log(&Event::CredentialMetadata(CredentialMetadataEvent {
            credential_id,
            metadata_url,
        }))?;
    }
    Ok(())
}

/// Get the supported standards: CIS-0 and CIS-4 are supported, everything
/// else is not.
///
/// It rejects if:
/// - It fails to parse the parameter.
#[receive(
    contract = "fairseat_drops",
    name = "supports",
    parameter = "SupportsQueryParams",
    return_value = "SupportsQueryResponse",
    error = "ContractError"
)]
fn contract_supports<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    _host: &impl HasHost<State<S>, StateApiType = S>,
) -> ContractResult<SupportsQueryResponse> {
    let params: SupportsQueryParams = ctx.parameter_cursor().get()?;
    let mut response = Vec::with_capacity(params.queries.len());
    for std_id in params.queries {
        if SUPPORTS_STANDARDS.contains(&std_id.as_standard_identifier()) {
            response.push(SupportResult::Support);
        } else {
            response.push(SupportResult::NoSupport);
        }
    }
    Ok(SupportsQueryResponse::from(response))
}
