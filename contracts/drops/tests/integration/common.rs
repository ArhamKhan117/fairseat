// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// The chain setup follows the tests of Concordium's
// `examples/credential-registry` (commit a760ba0d, MPL-2.0).

//! Shared helpers: chain setup, calls, keys and an independent plain-Rust
//! recomputation of the draw.

use concordium_smart_contract_testing::*;
use concordium_std::{
    Cursor, Deserial, HashSha2256, MetadataUrl, PublicKeyEd25519, Serial, SignatureEd25519,
};
use ed25519_dalek::{Signer as _, SigningKey};
use fairseat_drops::*;
use sha2::{Digest, Sha256};

pub const SIGNER: Signer = Signer::with_one_key();

pub const ADMIN: AccountAddress = AccountAddress([10u8; 32]);
pub const ORGANISER: AccountAddress = AccountAddress([20u8; 32]);
pub const OPERATOR: AccountAddress = AccountAddress([30u8; 32]);
pub const STRANGER: AccountAddress = AccountAddress([40u8; 32]);
pub const OTHER_ORGANISER: AccountAddress = AccountAddress([50u8; 32]);
pub const OTHER_OPERATOR: AccountAddress = AccountAddress([60u8; 32]);

pub const SECOND: u64 = 1_000;
pub const MINUTE: u64 = 60 * SECOND;
pub const HOUR: u64 = 60 * MINUTE;
pub const DAY: u64 = 24 * HOUR;

/// Initial block time: 2027-01-15T08:00:00Z.
pub const T0: u64 = 1_800_000_000_000;

pub const PRICE: u64 = 25_000_000;
pub const TTL: u64 = 10 * MINUTE;
/// Default buy window of the test drops.
pub const BUY_WINDOW: u64 = DAY;
pub const SECRET: [u8; 32] = [0x5e; 32];
pub const BLOCK_HASH: [u8; 32] = [0xb1; 32];

pub const ISSUER_METADATA_URL: &str = "https://fairseat-indol.vercel.app/credentials/issuer.json";
pub const SCHEMA_URL: &str = "https://fairseat-indol.vercel.app/credentials/ticket-schema.json";
pub const TICKET_METADATA_URL: &str =
    "https://fairseat-indol.vercel.app/credentials/ticket-metadata.json";

/// The module written by `cargo concordium test`.
pub const MODULE_PATH: &str = "./concordium-out/module.wasm.v1";

/// An energy budget large enough for any single call (the block limit).
pub const ENERGY: u64 = 3_000_000;

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

pub fn hash(data: &[u8]) -> HashSha2256 {
    HashSha2256(sha256(data))
}

pub fn ts(millis: u64) -> Timestamp {
    Timestamp::from_timestamp_millis(millis)
}

/// The `n`-th alias of an account, which must be accepted wherever the
/// account is.
pub fn alias(account: AccountAddress, n: u32) -> AccountAddress {
    let alias = account.get_alias(n).expect("valid alias counter");
    assert_ne!(alias, account);
    assert!(alias.is_alias(&account));
    alias
}

/// A deterministic drop key for fan number `n`.
pub fn drop_key(n: u32) -> DropKey {
    hash(format!("fairseat/drop-key/test|{n}").as_bytes())
}

pub fn proof_hash(n: u32) -> HashSha2256 {
    hash(format!("proof|{n}").as_bytes())
}

pub fn payment_hash(n: u32) -> PaymentHash {
    hash(format!("payment|{n}").as_bytes())
}

pub fn refund_hash(n: u32) -> HashSha2256 {
    hash(format!("refund|{n}").as_bytes())
}

pub fn metadata(url: &str) -> MetadataUrl {
    MetadataUrl {
        url: url.to_string(),
        hash: None,
    }
}

pub fn init_params() -> InitParams {
    InitParams {
        issuer_metadata: metadata(ISSUER_METADATA_URL),
        credential_type: CredentialType {
            credential_type: TICKET_CREDENTIAL_TYPE.to_string(),
        },
        schema: SchemaRef {
            schema_ref: metadata(SCHEMA_URL),
        },
        issuer_account: None,
        issuer_key: PublicKeyEd25519([0x11; 32]),
        revocation_keys: vec![revocation_key(1).1],
    }
}

/// A revocation authority key pair.
pub fn revocation_key(n: u8) -> (SigningKey, PublicKeyEd25519) {
    let key = SigningKey::from_bytes(&[0xa0 + n; 32]);
    let public = PublicKeyEd25519(key.verifying_key().to_bytes());
    (key, public)
}

pub fn sign(key: &SigningKey, message: &[u8]) -> SignatureEd25519 {
    SignatureEd25519(key.sign(message).to_bytes())
}

/// The holder's ticket return message, built independently of the contract:
/// `"FAIRSEAT:RETURN" || index u64 LE || subindex u64 LE || holder_id ||
/// nonce u64 LE || valid_until u64 LE` (milliseconds).
pub fn return_message_bytes(
    contract: ContractAddress,
    holder_id: &PublicKeyEd25519,
    nonce: u64,
    valid_until_millis: u64,
) -> Vec<u8> {
    let mut message = b"FAIRSEAT:RETURN".to_vec();
    message.extend_from_slice(&contract.index.to_le_bytes());
    message.extend_from_slice(&contract.subindex.to_le_bytes());
    message.extend_from_slice(&holder_id.0);
    message.extend_from_slice(&nonce.to_le_bytes());
    message.extend_from_slice(&valid_until_millis.to_le_bytes());
    message
}

/// A ticket holder: the Ed25519 key pair behind one ticket.
pub struct Holder {
    pub key: SigningKey,
    pub id: PublicKeyEd25519,
}

impl Holder {
    pub fn new(seed: u64) -> Self {
        let mut bytes = [0u8; 32];
        bytes[..8].copy_from_slice(&seed.to_le_bytes());
        bytes[8] = 0x70;
        let key = SigningKey::from_bytes(&bytes);
        let id = PublicKeyEd25519(key.verifying_key().to_bytes());
        Holder { key, id }
    }
}

/// Expected result of the draw, computed in plain Rust from the public
/// inputs only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedDraw {
    pub entries_hash: [u8; 32],
    pub seed: [u8; 32],
    /// `(rank, entry index, quantity, allocated)` in rank order.
    pub ranked: Vec<(u32, u32, u32, u32)>,
    pub allocated_total: u32,
    pub next_waitlist_rank: u32,
}

/// The draw score of a drop key, `sha256(seed || drop_key)`.
pub fn score(seed: [u8; 32], key: &DropKey) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(seed);
    hasher.update(key.0);
    hasher.finalize().into()
}

/// Recompute the entries hash, seed, scores, order and allocation from the
/// secret, the block hash and the entries in entry order.
pub fn recompute_draw(
    secret: [u8; 32],
    block_hash: [u8; 32],
    entries: &[(DropKey, u32)],
    supply: u32,
) -> ExpectedDraw {
    let mut entries_hash = [0u8; 32];
    for (key, quantity) in entries {
        let mut hasher = Sha256::new();
        hasher.update(entries_hash);
        hasher.update(key.0);
        hasher.update(quantity.to_le_bytes());
        entries_hash = hasher.finalize().into();
    }
    let mut hasher = Sha256::new();
    hasher.update(secret);
    hasher.update(block_hash);
    hasher.update(entries_hash);
    let seed: [u8; 32] = hasher.finalize().into();

    let mut scored: Vec<([u8; 32], u32, u32)> = entries
        .iter()
        .enumerate()
        .map(|(index, (key, quantity))| (score(seed, key), index as u32, *quantity))
        .collect();
    // Ascending score, read as a big-endian 256-bit number.
    scored.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));

    let mut remaining = supply;
    let mut next_waitlist_rank = entries.len() as u32;
    let mut ranked = Vec::new();
    for (rank, (_, index, quantity)) in scored.into_iter().enumerate() {
        let allocated = quantity.min(remaining);
        remaining -= allocated;
        if allocated < quantity && next_waitlist_rank == entries.len() as u32 {
            next_waitlist_rank = rank as u32;
        }
        ranked.push((rank as u32, index, quantity, allocated));
    }
    ExpectedDraw {
        entries_hash,
        seed,
        ranked,
        allocated_total: supply - remaining,
        next_waitlist_rank,
    }
}

/// Parse a value and require that every byte is read.
pub fn parse_all<T: Deserial>(bytes: &[u8]) -> T {
    let mut cursor = Cursor::new(bytes);
    let value = T::deserial(&mut cursor).expect("parse value");
    assert_eq!(cursor.offset, bytes.len(), "trailing bytes after the value");
    value
}

/// The parsed events of a successful update, in order.
pub fn events(update: &ContractInvokeSuccess) -> Vec<Event> {
    update
        .events()
        .flat_map(|(_contract, events)| events.iter().map(|e| e.parse().expect("parse event")))
        .collect()
}

/// The raw event bytes of a successful update, in order.
pub fn raw_events(update: &ContractInvokeSuccess) -> Vec<Vec<u8>> {
    update
        .events()
        .flat_map(|(_contract, events)| events.iter().map(|e| e.as_ref().to_vec()))
        .collect()
}

/// The numeric reject code of a failed call.
pub fn reject_code(error: &ContractInvokeError) -> i32 {
    match &error.kind {
        ContractInvokeErrorKind::ExecutionError {
            failure_kind: InvokeFailure::ContractReject { code, .. },
        } => *code,
        other => panic!("call did not reject: {other:?}"),
    }
}

/// The contract's error from a failed call.
pub fn contract_error(error: ContractInvokeError) -> ContractError {
    match error.parse_return_value::<ContractError>() {
        Ok(e) => e,
        Err(_) => panic!(
            "call did not reject with a contract error: {:?}",
            error.kind
        ),
    }
}

/// A deployed and initialised contract on a fresh chain.
pub struct Env {
    pub chain: Chain,
    pub contract: ContractAddress,
    pub init_events: Vec<Event>,
    pub init_raw_events: Vec<Vec<u8>>,
    next_holder: u64,
    /// Every entry ever added, per drop in entry order, read from the
    /// `EntryAdded` events (the public source a recompute uses).
    entries: std::collections::BTreeMap<DropId, Vec<(DropKey, u32)>>,
}

impl Env {
    pub fn new() -> Self {
        Self::with_init(&init_params()).expect("init succeeds")
    }

    /// Deploy and initialise with the given parameter, sent by `ADMIN`.
    pub fn with_init(params: &InitParams) -> Result<Self, ContractError> {
        let mut chain = Chain::builder()
            .block_time(ts(T0))
            .build()
            .expect("chain builds");
        for account in [
            ADMIN,
            ORGANISER,
            OPERATOR,
            STRANGER,
            OTHER_ORGANISER,
            OTHER_OPERATOR,
        ] {
            chain.create_account(Account::new(account, Amount::from_ccd(1_000_000)));
        }
        let deployment = chain
            .module_deploy_v1(
                SIGNER,
                ADMIN,
                module_load_v1(MODULE_PATH).expect("module exists"),
            )
            .expect("module deploys");
        let init = chain
            .contract_init(
                SIGNER,
                ADMIN,
                Energy::from(ENERGY),
                InitContractPayload {
                    amount: Amount::zero(),
                    mod_ref: deployment.module_reference,
                    init_name: OwnedContractName::new_unchecked("init_fairseat_drops".to_string()),
                    param: OwnedParameter::from_serial(params).expect("parameter size"),
                },
            )
            .map_err(|e| match e.kind {
                // Init cannot return a value, so map the reject code back:
                // variant `i` rejects with code `-(i + 1)`.
                ContractInitErrorKind::ExecutionError {
                    error: InitExecutionError::Reject { reason, .. },
                    ..
                } => from_bytes::<ContractError>(&[(-reason - 1) as u8])
                    .expect("init rejects with a contract error"),
                other => panic!("init failed: {other:?}"),
            })?;
        let init_events = init
            .events
            .iter()
            .map(|e| e.parse().expect("parse init event"))
            .collect();
        let init_raw_events = init.events.iter().map(|e| e.as_ref().to_vec()).collect();
        Ok(Env {
            chain,
            contract: init.contract_address,
            init_events,
            init_raw_events,
            next_holder: 1,
            entries: Default::default(),
        })
    }

    pub fn now(&self) -> u64 {
        self.chain.block_time().timestamp_millis()
    }

    /// Move the block time forward to `millis`.
    pub fn set_time(&mut self, millis: u64) {
        let now = self.now();
        assert!(millis >= now, "block time only moves forward");
        self.chain
            .tick_block_time(Duration::from_millis(millis - now))
            .expect("block time does not overflow");
    }

    pub fn fresh_holder(&mut self) -> Holder {
        self.next_holder += 1;
        Holder::new(self.next_holder)
    }

    pub fn fresh_holders(&mut self, n: u32) -> Vec<Holder> {
        (0..n).map(|_| self.fresh_holder()).collect()
    }

    fn payload(&self, entrypoint: &str, message: OwnedParameter) -> UpdateContractPayload {
        UpdateContractPayload {
            amount: Amount::zero(),
            address: self.contract,
            receive_name: OwnedReceiveName::new_unchecked(format!("fairseat_drops.{entrypoint}")),
            message,
        }
    }

    /// Send an update from `sender` (also the invoker).
    pub fn call_raw(
        &mut self,
        sender: AccountAddress,
        entrypoint: &str,
        message: OwnedParameter,
    ) -> Result<ContractInvokeSuccess, ContractInvokeError> {
        let payload = self.payload(entrypoint, message);
        let result = self.chain.contract_update(
            SIGNER,
            sender,
            Address::Account(sender),
            Energy::from(ENERGY),
            payload,
        );
        if let Ok(update) = &result {
            for event in events(update) {
                if let Event::EntryAdded(added) = event {
                    let list = self.entries.entry(added.drop_id).or_default();
                    assert_eq!(list.len() as u32, added.index, "entries in order");
                    list.push((added.drop_key, added.quantity));
                }
            }
        }
        result
    }

    /// The entries of a drop in entry order, as logged.
    pub fn entries_of(&self, drop_id: DropId) -> Vec<(DropKey, u32)> {
        self.entries.get(&drop_id).cloned().unwrap_or_default()
    }

    pub fn call(
        &mut self,
        sender: AccountAddress,
        entrypoint: &str,
        param: &impl Serial,
    ) -> Result<ContractInvokeSuccess, ContractError> {
        let message = OwnedParameter::from_serial(param).expect("parameter size");
        self.call_raw(sender, entrypoint, message)
            .map_err(contract_error)
    }

    /// Call a view (or any entrypoint) without changing the chain and return
    /// the raw return value.
    pub fn view_raw(
        &self,
        entrypoint: &str,
        param: &impl Serial,
    ) -> Result<Vec<u8>, ContractError> {
        let message = OwnedParameter::from_serial(param).expect("parameter size");
        let payload = self.payload(entrypoint, message);
        let result = self
            .chain
            .contract_invoke(
                STRANGER,
                Address::Account(STRANGER),
                Energy::from(ENERGY),
                payload,
            )
            .map_err(contract_error)?;
        Ok(result.return_value)
    }

    /// Call a view and parse its return value, requiring all bytes be read.
    pub fn view<T: Deserial>(
        &self,
        entrypoint: &str,
        param: &impl Serial,
    ) -> Result<T, ContractError> {
        let bytes = self.view_raw(entrypoint, param)?;
        Ok(parse_all(&bytes))
    }

    /// Default drop parameters, relative to the current block time: entries
    /// open in 1 hour and close in 2 hours, the event ends in 30 days.
    pub fn drop_params(&self) -> CreateDropParams {
        let now = self.now();
        CreateDropParams {
            operator: OPERATOR,
            terms_hash: hash(b"terms"),
            terms_url: "https://fairseat-indol.vercel.app/drops/terms-0.json".to_string(),
            token_id: "EUDemo".to_string(),
            token_decimals: 6,
            price: PRICE,
            supply: 4,
            cap_per_fan: 2,
            entry_opens: ts(now + HOUR),
            entry_closes: ts(now + 2 * HOUR),
            presale_closes: None,
            event_ends: ts(now + 30 * DAY),
            reservation_ttl: Duration::from_millis(TTL),
            buy_window: Duration::from_millis(BUY_WINDOW),
            draw_commitment: hash(&SECRET),
            ticket_metadata: metadata(TICKET_METADATA_URL),
        }
    }

    pub fn create_drop(&mut self, params: &CreateDropParams) -> DropId {
        let update = self
            .call(ORGANISER, "createDrop", params)
            .expect("createDrop succeeds");
        update.parse_return_value().expect("drop id")
    }

    pub fn drop_record(&self, drop_id: DropId) -> DropRecord {
        self.view("drop", &drop_id).expect("drop exists")
    }

    pub fn stats(&self, drop_id: DropId) -> DropStats {
        self.view("stats", &drop_id).expect("drop exists")
    }

    pub fn entry(&self, drop_id: DropId, key: DropKey) -> EntryView {
        self.view(
            "entry",
            &EntryParams {
                drop_id,
                drop_key: key,
            },
        )
        .expect("entry exists")
    }

    pub fn reservation(&self, id: ReservationId) -> Reservation {
        self.view("reservation", &id).expect("reservation exists")
    }

    pub fn ticket(&self, holder: &PublicKeyEd25519) -> Ticket {
        self.view("ticket", holder).expect("ticket exists")
    }

    pub fn payment(&self, drop_id: DropId, payment: PaymentHash) -> Result<Payment, ContractError> {
        self.view(
            "payment",
            &PaymentRef {
                drop_id,
                payment_hash: payment,
            },
        )
    }

    pub fn status(&self, holder: &PublicKeyEd25519) -> CredentialStatus {
        self.view("credentialStatus", holder)
            .expect("credential exists")
    }

    pub fn draw_order(&self, drop_id: DropId) -> Vec<DrawOrderItem> {
        self.view(
            "drawOrder",
            &DrawOrderParams {
                drop_id,
                from_rank: 0,
                limit: u32::MAX,
            },
        )
        .expect("drop drawn")
    }

    pub fn enter(
        &mut self,
        drop_id: DropId,
        key: DropKey,
        quantity: u32,
    ) -> Result<ContractInvokeSuccess, ContractError> {
        self.call(
            OPERATOR,
            "enter",
            &EnterParams {
                drop_id,
                drop_key: key,
                quantity,
                proof_hash: hash(&key.0),
            },
        )
    }

    /// Reveal the draw and rank every entry in full pages; returns the
    /// reveal's result.
    pub fn draw(&mut self, drop_id: DropId) -> Result<ContractInvokeSuccess, ContractError> {
        self.draw_by(OPERATOR, drop_id)
    }

    /// `draw` sent by `sender`, then the pages from the same sender.
    pub fn draw_by(
        &mut self,
        sender: AccountAddress,
        drop_id: DropId,
    ) -> Result<ContractInvokeSuccess, ContractError> {
        let reveal = self.reveal_by(sender, drop_id)?;
        self.rank_all_by(sender, drop_id, MAX_DRAW_PAGE);
        Ok(reveal)
    }

    /// Only reveal the draw (the `draw` entrypoint).
    pub fn reveal_by(
        &mut self,
        sender: AccountAddress,
        drop_id: DropId,
    ) -> Result<ContractInvokeSuccess, ContractError> {
        self.call(
            sender,
            "draw",
            &DrawParams {
                drop_id,
                secret: DrawSecret(SECRET),
                block_hash: HashSha2256(BLOCK_HASH),
            },
        )
    }

    /// The drop keys of a revealed drop in draw order, recomputed outside the
    /// contract from the revealed inputs and the logged entries.
    pub fn sorted_keys(&self, drop_id: DropId) -> Vec<DropKey> {
        let record = self.drop_record(drop_id);
        let draw = record.draw.expect("draw revealed");
        let entries = self.entries_of(drop_id);
        let expected = recompute_draw(draw.secret.0, draw.block_hash.0, &entries, record.supply);
        assert_eq!(HashSha2256(expected.seed), draw.seed, "seed recomputed");
        expected
            .ranked
            .iter()
            .map(|(_, index, _, _)| entries[*index as usize].0)
            .collect()
    }

    /// Send one `drawPage` from `OPERATOR`.
    pub fn draw_page(
        &mut self,
        drop_id: DropId,
        keys: &[DropKey],
    ) -> Result<ContractInvokeSuccess, ContractError> {
        self.draw_page_by(OPERATOR, drop_id, keys)
    }

    pub fn draw_page_by(
        &mut self,
        sender: AccountAddress,
        drop_id: DropId,
        keys: &[DropKey],
    ) -> Result<ContractInvokeSuccess, ContractError> {
        self.call(
            sender,
            "drawPage",
            &DrawPageParams {
                drop_id,
                drop_keys: keys.to_vec(),
            },
        )
    }

    /// Rank the remaining entries of a `Drawing` drop in pages of `page`
    /// keys from `OPERATOR`; returns every page's result.
    pub fn rank_all(&mut self, drop_id: DropId, page: u32) -> Vec<ContractInvokeSuccess> {
        self.rank_all_by(OPERATOR, drop_id, page)
    }

    pub fn rank_all_by(
        &mut self,
        sender: AccountAddress,
        drop_id: DropId,
        page: u32,
    ) -> Vec<ContractInvokeSuccess> {
        let keys = self.sorted_keys(drop_id);
        let from = self.drop_record(drop_id).ranked as usize;
        keys[from..]
            .chunks(page as usize)
            .map(|chunk| {
                self.draw_page_by(sender, drop_id, chunk)
                    .expect("drawPage succeeds")
            })
            .collect()
    }

    /// Create a drop, enter fans `0..quantities.len()` with the given
    /// quantities, close entries and draw. Leaves the block time at
    /// `entry_closes`.
    pub fn drawn_drop(&mut self, supply: u32, cap: u32, quantities: &[u32]) -> DropId {
        self.drawn_drop_of(ORGANISER, OPERATOR, supply, cap, quantities)
    }

    /// `drawn_drop` for any organiser and operator.
    pub fn drawn_drop_of(
        &mut self,
        organiser: AccountAddress,
        operator: AccountAddress,
        supply: u32,
        cap: u32,
        quantities: &[u32],
    ) -> DropId {
        let mut params = self.drop_params();
        params.operator = operator;
        params.supply = supply;
        params.cap_per_fan = cap;
        let drop_id: DropId = self
            .call(organiser, "createDrop", &params)
            .expect("createDrop succeeds")
            .parse_return_value()
            .expect("drop id");
        self.set_time(params.entry_opens.timestamp_millis());
        for (n, quantity) in quantities.iter().enumerate() {
            self.call(
                operator,
                "enter",
                &EnterParams {
                    drop_id,
                    drop_key: drop_key(n as u32),
                    quantity: *quantity,
                    proof_hash: hash(&drop_key(n as u32).0),
                },
            )
            .expect("enter succeeds");
        }
        self.set_time(params.entry_closes.timestamp_millis());
        self.draw_by(operator, drop_id).expect("draw succeeds");
        drop_id
    }

    /// Drop keys of fans `0..count` in rank order after the draw.
    pub fn ranked_keys(&self, drop_id: DropId) -> Vec<DropKey> {
        self.draw_order(drop_id)
            .into_iter()
            .map(|item| item.drop_key)
            .collect()
    }

    pub fn reserve(
        &mut self,
        drop_id: DropId,
        key: DropKey,
        quantity: u32,
    ) -> Result<ReservationId, ContractError> {
        self.reserve_by(OPERATOR, drop_id, key, quantity)
    }

    pub fn reserve_by(
        &mut self,
        operator: AccountAddress,
        drop_id: DropId,
        key: DropKey,
        quantity: u32,
    ) -> Result<ReservationId, ContractError> {
        let update = self.call(
            operator,
            "reserve",
            &ReserveParams {
                drop_id,
                drop_key: key,
                quantity,
            },
        )?;
        Ok(update.parse_return_value().expect("reservation id"))
    }

    pub fn confirm(
        &mut self,
        reservation_id: ReservationId,
        payment: PaymentHash,
        holders: &[&Holder],
    ) -> Result<ContractInvokeSuccess, ContractError> {
        self.confirm_by(OPERATOR, reservation_id, payment, holders)
    }

    pub fn confirm_by(
        &mut self,
        operator: AccountAddress,
        reservation_id: ReservationId,
        payment: PaymentHash,
        holders: &[&Holder],
    ) -> Result<ContractInvokeSuccess, ContractError> {
        self.call(
            operator,
            "confirm",
            &ConfirmParams {
                reservation_id,
                payment_hash: payment,
                holders: holders.iter().map(|h| h.id).collect(),
            },
        )
    }

    /// Reserve and confirm `quantity` tickets for `key`, returning the holders.
    pub fn buy(
        &mut self,
        drop_id: DropId,
        key: DropKey,
        quantity: u32,
        payment: PaymentHash,
    ) -> Vec<Holder> {
        self.buy_by(OPERATOR, drop_id, key, quantity, payment)
    }

    pub fn buy_by(
        &mut self,
        operator: AccountAddress,
        drop_id: DropId,
        key: DropKey,
        quantity: u32,
        payment: PaymentHash,
    ) -> Vec<Holder> {
        let reservation_id = self
            .reserve_by(operator, drop_id, key, quantity)
            .expect("reserve succeeds");
        let holders = self.fresh_holders(quantity);
        let refs: Vec<&Holder> = holders.iter().collect();
        self.confirm_by(operator, reservation_id, payment, &refs)
            .expect("confirm succeeds");
        holders
    }

    /// A drawn drop with `valid` valid tickets, bought by fans `0..` in
    /// reservations of at most `MAX_TICKETS_PER_RESERVATION`.
    pub fn drop_with_tickets(&mut self, valid: u32) -> (DropId, Vec<Holder>) {
        let cap = MAX_TICKETS_PER_RESERVATION;
        let entries = valid.div_ceil(cap);
        let quantities: Vec<u32> = (0..entries).map(|n| (valid - n * cap).min(cap)).collect();
        let drop_id = self.drawn_drop(valid, cap.min(valid), &quantities);
        let mut holders = Vec::new();
        for (n, quantity) in quantities.iter().enumerate() {
            holders.extend(self.buy(
                drop_id,
                drop_key(n as u32),
                *quantity,
                payment_hash(valid * 1_000 + n as u32),
            ));
        }
        assert_eq!(self.drop_record(drop_id).valid_tickets, valid);
        (drop_id, holders)
    }

    pub fn revocation_nonce(&self, holder: &PublicKeyEd25519) -> u64 {
        let entry: CredentialQueryResponse = self
            .view("credentialEntry", holder)
            .expect("credential exists");
        entry.revocation_nonce
    }

    /// Return a ticket with a signature valid for one more hour.
    pub fn return_ticket(
        &mut self,
        holder: &Holder,
    ) -> Result<ContractInvokeSuccess, ContractError> {
        let nonce = self.revocation_nonce(&holder.id);
        let valid_until = self.now() + HOUR;
        let message = return_message_bytes(self.contract, &holder.id, nonce, valid_until);
        let signature = sign(&holder.key, &message);
        self.call(
            STRANGER,
            "returnTicket",
            &ReturnTicketParams {
                holder_id: holder.id,
                valid_until: ts(valid_until),
                signature,
            },
        )
    }

    pub fn admit(
        &mut self,
        holder: &PublicKeyEd25519,
    ) -> Result<ContractInvokeSuccess, ContractError> {
        self.call(OPERATOR, "admit", &AdmitParams { holder_id: *holder })
    }

    pub fn lapse(
        &mut self,
        drop_id: DropId,
        key: DropKey,
    ) -> Result<ContractInvokeSuccess, ContractError> {
        self.call(
            STRANGER,
            "lapse",
            &LapseParams {
                drop_id,
                drop_key: key,
            },
        )
    }

    pub fn cancel(&mut self, drop_id: DropId) -> Result<ContractInvokeSuccess, ContractError> {
        self.call(
            ORGANISER,
            "cancelDrop",
            &CancelParams {
                drop_id,
                reason: "venue unavailable".to_string(),
            },
        )
    }

    pub fn record_refund(
        &mut self,
        sender: AccountAddress,
        target: RefundTarget,
        refund: HashSha2256,
    ) -> Result<ContractInvokeSuccess, ContractError> {
        self.call(
            sender,
            "recordRefund",
            &RecordRefundParams {
                target,
                refund_hash: refund,
            },
        )
    }

    /// Check invariants 1 and 2 and the drop's counters against the entries.
    pub fn check_invariants(&self, drop_id: DropId) {
        let drop_rec = self.drop_record(drop_id);
        let stats = self.stats(drop_id);
        assert_eq!(stats.entries, drop_rec.entry_count);
        assert!(
            stats.sold + stats.reserved <= drop_rec.supply,
            "supply invariant: {stats:?}"
        );
        assert!(
            drop_rec.valid_tickets <= stats.sold,
            "valid tickets {} above sold {}",
            drop_rec.valid_tickets,
            stats.sold
        );
        if drop_rec.draw.is_none() {
            return;
        }
        assert_eq!(stats.allocated + stats.unsold, drop_rec.supply);
        let order = self.draw_order(drop_id);
        assert_eq!(order.len() as u32, drop_rec.ranked);
        if drop_rec.status == DropStatus::Drawn
            || drop_rec.cancellation.as_ref().map(|c| c.phase) == Some(CancelPhase::Drawn)
        {
            assert_eq!(drop_rec.ranked, drop_rec.entry_count);
        }
        let (mut allocated, mut bought, mut reserved) = (0u32, 0u32, 0u32);
        for item in &order {
            let entry = self.entry(drop_id, item.drop_key);
            assert_eq!(entry.rank, Some(item.rank));
            let open = match entry.open_reservation {
                Some(id) => {
                    let reservation = self.reservation(id);
                    assert_eq!(reservation.state, ReservationState::Open);
                    reservation.quantity
                }
                None => 0,
            };
            assert!(
                entry.bought + open <= entry.allocated
                    && entry.allocated <= entry.quantity
                    && entry.quantity <= drop_rec.cap_per_fan,
                "allowance invariant: {entry:?}, open {open}"
            );
            assert_eq!(item.buy_by, entry.buy_by);
            assert_eq!(
                (item.allocated, item.bought),
                (entry.allocated, entry.bought)
            );
            // Every entry that ever held seats has a buy deadline once the
            // draw is complete.
            if drop_rec.draw_buy_by.is_some()
                && (entry.allocated > 0 || entry.bought > 0 || entry.lapsed > 0)
            {
                assert!(entry.buy_by.is_some(), "no buy_by: {entry:?}");
            }
            allocated += entry.allocated;
            bought += entry.bought;
            reserved += open;
        }
        assert_eq!(allocated, stats.allocated);
        assert_eq!(bought, stats.sold);
        assert_eq!(reserved, stats.reserved);
        assert_eq!(stats.allocated + stats.unsold, drop_rec.supply);
    }
}
