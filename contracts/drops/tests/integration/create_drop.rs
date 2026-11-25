//! `createDrop`: validation, the stored drop and the `DropCreated` event.

use crate::common::*;
use concordium_smart_contract_testing::*;
use concordium_std::{HashSha2256, MetadataUrl};
use fairseat_drops::*;

fn create(env: &mut Env, params: &CreateDropParams) -> Result<DropId, ContractError> {
    env.call(ORGANISER, "createDrop", params)
        .map(|update| update.parse_return_value().unwrap())
}

#[test]
fn create_drop_stores_the_rules_and_logs_them() {
    let mut env = Env::new();
    let mut params = env.drop_params();
    params.presale_closes = Some(ts(params.entry_opens.timestamp_millis() + 30 * MINUTE));
    let update = env
        .call(alias(ORGANISER, 4), "createDrop", &params)
        .unwrap();
    let drop_id: DropId = update.parse_return_value().unwrap();
    assert_eq!(drop_id, 0);
    assert_eq!(
        events(&update),
        vec![Event::DropCreated(DropCreatedEvent {
            drop_id: 0,
            organiser: alias(ORGANISER, 4),
            operator: OPERATOR,
            terms_hash: params.terms_hash,
            terms_url: params.terms_url.clone(),
            token_id: params.token_id.clone(),
            token_decimals: 6,
            price: PRICE,
            supply: 4,
            cap_per_fan: 2,
            entry_opens: params.entry_opens,
            entry_closes: params.entry_closes,
            presale_closes: params.presale_closes,
            event_ends: params.event_ends,
            reservation_ttl: params.reservation_ttl,
            buy_window: params.buy_window,
            draw_commitment: params.draw_commitment,
        })]
    );

    let record = env.drop_record(0);
    assert_eq!(record.organiser, alias(ORGANISER, 4));
    assert_eq!(record.operator, OPERATOR);
    assert_eq!(record.terms_url, params.terms_url);
    assert_eq!(record.token_id, "EUDemo");
    assert_eq!(record.ticket_metadata, params.ticket_metadata);
    assert_eq!(record.status, DropStatus::Open);
    assert_eq!(record.entry_count, 0);
    assert_eq!(record.entries_hash, HashSha2256([0; 32]));
    assert_eq!(record.draw, None);
    assert_eq!(
        env.stats(0),
        DropStats {
            entries: 0,
            allocated: 0,
            reserved: 0,
            sold: 0,
            unsold: 0,
            refunds_due: 0,
            refunds_recorded: 0,
        }
    );

    // Drop ids are sequential, and any account can organise its own drop.
    let params = env.drop_params();
    let update = env.call(OTHER_ORGANISER, "createDrop", &params).unwrap();
    assert_eq!(update.parse_return_value::<DropId>().unwrap(), 1);
    assert_eq!(env.drop_record(1).organiser, OTHER_ORGANISER);
    assert_eq!(
        env.view::<DropRecord>("drop", &2u64).unwrap_err(),
        ContractError::DropNotFound
    );
    assert_eq!(
        env.view::<DropStats>("stats", &2u64).unwrap_err(),
        ContractError::DropNotFound
    );
}

#[test]
fn create_drop_validates_strings_and_numbers() {
    let mut env = Env::new();
    let base = env.drop_params();
    let cases: Vec<(CreateDropParams, ContractError)> = vec![
        (
            CreateDropParams {
                terms_url: String::new(),
                ..base.clone()
            },
            ContractError::InvalidString,
        ),
        (
            CreateDropParams {
                terms_url: "u".repeat(MAX_STRING + 1),
                ..base.clone()
            },
            ContractError::InvalidString,
        ),
        (
            CreateDropParams {
                ticket_metadata: metadata(""),
                ..base.clone()
            },
            ContractError::InvalidString,
        ),
        (
            CreateDropParams {
                ticket_metadata: metadata(&"u".repeat(MAX_STRING + 1)),
                ..base.clone()
            },
            ContractError::InvalidString,
        ),
        (
            CreateDropParams {
                token_id: String::new(),
                ..base.clone()
            },
            ContractError::InvalidTokenId,
        ),
        (
            CreateDropParams {
                token_id: "T".repeat(MAX_TOKEN_ID + 1),
                ..base.clone()
            },
            ContractError::InvalidTokenId,
        ),
        (
            CreateDropParams {
                supply: 0,
                cap_per_fan: 0,
                ..base.clone()
            },
            ContractError::InvalidSupply,
        ),
        (
            CreateDropParams {
                cap_per_fan: 0,
                ..base.clone()
            },
            ContractError::InvalidCap,
        ),
        (
            CreateDropParams {
                cap_per_fan: base.supply + 1,
                ..base.clone()
            },
            ContractError::InvalidCap,
        ),
        (
            CreateDropParams {
                reservation_ttl: Duration::from_millis(0),
                ..base.clone()
            },
            ContractError::InvalidReservationTtl,
        ),
        (
            CreateDropParams {
                buy_window: Duration::from_millis(0),
                ..base.clone()
            },
            ContractError::InvalidBuyWindow,
        ),
        (
            CreateDropParams {
                supply: MAX_SUPPLY + 1,
                ..base.clone()
            },
            ContractError::InvalidSupply,
        ),
        (
            CreateDropParams {
                supply: MAX_SUPPLY,
                cap_per_fan: MAX_CAP_PER_FAN + 1,
                ..base.clone()
            },
            ContractError::InvalidCap,
        ),
    ];
    for (params, error) in cases {
        assert_eq!(create(&mut env, &params).unwrap_err(), error, "{params:?}");
    }

    // Upper bounds are inclusive, and the largest `DropCreated` event fits
    // in one log entry.
    let params = CreateDropParams {
        terms_url: "u".repeat(MAX_STRING),
        token_id: "T".repeat(MAX_TOKEN_ID),
        supply: MAX_SUPPLY,
        cap_per_fan: MAX_CAP_PER_FAN,
        presale_closes: Some(base.entry_closes),
        ..base.clone()
    };
    let update = env.call(ORGANISER, "createDrop", &params).unwrap();
    let raw = raw_events(&update);
    assert_eq!(raw.len(), 1);
    assert!(raw[0].len() <= 512, "DropCreated is {} bytes", raw[0].len());
    assert_eq!(raw[0].len(), 499, "the longest DropCreated event");
}

#[test]
fn create_drop_validates_times() {
    let mut env = Env::new();
    let base = env.drop_params();
    let now = env.now();
    let opens = base.entry_opens.timestamp_millis();
    let closes = base.entry_closes.timestamp_millis();
    let ends = base.event_ends.timestamp_millis();
    let with = |opens: u64, closes: u64, ends: u64, presale: Option<u64>| CreateDropParams {
        entry_opens: ts(opens),
        entry_closes: ts(closes),
        event_ends: ts(ends),
        presale_closes: presale.map(ts),
        ..base.clone()
    };
    for params in [
        with(now - 1, closes, ends, None),
        with(closes, closes, ends, None),
        with(closes + 1, closes, ends, None),
        with(opens, ends, ends, None),
        with(opens, closes, closes, None),
        with(opens, closes, ends, Some(opens)),
        with(opens, closes, ends, Some(opens - 1)),
        with(opens, closes, ends, Some(closes + 1)),
    ] {
        assert_eq!(
            create(&mut env, &params).unwrap_err(),
            ContractError::InvalidTimes,
            "{params:?}"
        );
    }
    // Boundaries that are allowed: entries open now, presale closing with
    // entries, and the event ending one millisecond after entries close.
    for params in [
        with(now, closes, ends, None),
        with(opens, closes, ends, Some(closes)),
        with(opens, closes, ends, Some(opens + 1)),
        with(opens, closes, closes + 1, None),
    ] {
        create(&mut env, &params).unwrap();
    }
}

#[test]
fn create_drop_rejects_ticket_metadata_that_cannot_be_logged() {
    let mut env = Env::new();
    let mut params = env.drop_params();
    // Register = 1 + 32 + schema ref + type + ticket metadata <= 512.
    let schema_size = 2 + SCHEMA_URL.len() + 1;
    let fixed = 1 + 32 + schema_size + 1 + TICKET_CREDENTIAL_TYPE.len();
    let max_url = (512 - fixed - 2 - 33).min(MAX_STRING);
    params.ticket_metadata = MetadataUrl {
        url: "m".repeat(max_url),
        hash: Some(sha256(b"metadata")),
    };
    create(&mut env, &params).unwrap();

    // With the longest allowed schema URL, a long hashed ticket URL no
    // longer fits.
    let long_schema = SchemaRef {
        schema_ref: MetadataUrl {
            url: "s".repeat(MAX_STRING),
            hash: Some(sha256(b"schema")),
        },
    };
    let mut env = Env::new();
    env.call(ADMIN, "updateCredentialSchema", &long_schema)
        .unwrap();
    let mut params = env.drop_params();
    params.ticket_metadata = MetadataUrl {
        url: "m".repeat(MAX_STRING),
        hash: Some(sha256(b"metadata")),
    };
    assert_eq!(
        create(&mut env, &params).unwrap_err(),
        ContractError::EventTooLarge
    );
    // A short ticket URL still fits, and its tickets can be confirmed.
    params.ticket_metadata = metadata("https://fairseat-indol.vercel.app/t/1.json");
    let drop_id = create(&mut env, &params).unwrap();
    env.set_time(params.entry_opens.timestamp_millis());
    env.enter(drop_id, drop_key(0), 2).unwrap();
    env.set_time(params.entry_closes.timestamp_millis());
    env.draw(drop_id).unwrap();
    let reservation_id = env.reserve(drop_id, drop_key(0), 2).unwrap();
    let holders = env.fresh_holders(2);
    let update = env
        .confirm(reservation_id, payment_hash(0), &[&holders[0], &holders[1]])
        .unwrap();
    assert!(raw_events(&update).iter().all(|e| e.len() <= 512));
}

#[test]
fn create_drop_requires_an_account_sender() {
    let mut env = Env::new();
    let params = env.drop_params();
    let payload = UpdateContractPayload {
        amount: Amount::zero(),
        address: env.contract,
        receive_name: OwnedReceiveName::new_unchecked("fairseat_drops.createDrop".to_string()),
        message: OwnedParameter::from_serial(&params).unwrap(),
    };
    let contract = env.contract;
    let error = env
        .chain
        .contract_update(
            SIGNER,
            ORGANISER,
            Address::Contract(contract),
            Energy::from(ENERGY),
            payload,
        )
        .map_err(contract_error)
        .unwrap_err();
    assert_eq!(error, ContractError::NotAuthorized);
}

/// Reject codes are `-(variant index + 1)`. The variants added in 2.0.0 and
/// 3.0.0 are appended, so every earlier code keeps its value; the services map these
/// numbers.
#[test]
fn reject_codes_are_stable() {
    let mut env = Env::new();
    let base = env.drop_params();
    let duplicate = env.create_drop(&base);
    env.set_time(base.entry_opens.timestamp_millis());
    env.enter(duplicate, drop_key(0), 1).unwrap();
    let message = OwnedParameter::from_serial(&EnterParams {
        drop_id: duplicate,
        drop_key: drop_key(0),
        quantity: 1,
        proof_hash: proof_hash(0),
    })
    .unwrap();
    let error = env.call_raw(OPERATOR, "enter", message).unwrap_err();
    assert_eq!(reject_code(&error), -33, "EntryAlreadyExists keeps -33");

    let params = CreateDropParams {
        buy_window: Duration::from_millis(0),
        ..env.drop_params()
    };
    let message = OwnedParameter::from_serial(&params).unwrap();
    let error = env.call_raw(ORGANISER, "createDrop", message).unwrap_err();
    assert_eq!(reject_code(&error), -56, "InvalidBuyWindow");

    let codes = [
        (ContractError::NotAuthorized, -8),
        (ContractError::ExpiredSignature, -12),
        (ContractError::WrongSignature, -13),
        (ContractError::InvalidSupply, -25),
        (ContractError::InvalidCap, -26),
        (ContractError::DropNotFound, -30),
        (ContractError::WrongDropStatus, -31),
        (ContractError::TooManyEntries, -34),
        (ContractError::EntryNotFound, -38),
        (ContractError::EventEnded, -42),
        (ContractError::RefundHashAlreadyUsed, -55),
        (ContractError::InvalidBuyWindow, -56),
        (ContractError::BuyWindowClosed, -57),
        (ContractError::BuyWindowOpen, -58),
        (ContractError::NothingToLapse, -59),
        (ContractError::RevealWindowOpen, -60),
        (ContractError::RevealDeadlinePassed, -61),
        (ContractError::InvalidDrawPage, -62),
        (ContractError::DrawOrderViolated, -63),
        (ContractError::NoRevokesPending, -64),
    ];
    for (error, code) in codes {
        let index = to_bytes(&error)[0] as i32;
        assert_eq!(-(index + 1), code, "{error:?}");
    }
    // The status and phase variants added in 3.0.0 are appended too.
    let statuses = [
        (DropStatus::Open, 0u8),
        (DropStatus::Drawn, 1),
        (DropStatus::Cancelled, 2),
        (DropStatus::Drawing, 3),
    ];
    for (status, tag) in statuses {
        assert_eq!(to_bytes(&status), vec![tag], "{status:?}");
    }
    let phases = [
        (CancelPhase::Open, 0u8),
        (CancelPhase::Drawn, 1),
        (CancelPhase::Drawing, 2),
    ];
    for (phase, tag) in phases {
        assert_eq!(to_bytes(&phase), vec![tag], "{phase:?}");
    }
}
