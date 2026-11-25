//! CIS-4 registry: init, admin entrypoints, views and their byte layout,
//! and the three revocation paths.

use crate::common::*;
use concordium_cis2::{
    StandardIdentifierOwned, SupportResult, SupportsQueryParams, SupportsQueryResponse,
};
use concordium_smart_contract_testing::*;
use concordium_std::{MetadataUrl, OwnedEntrypointName, PublicKeyEd25519, to_bytes};
use fairseat_drops::*;

/// Serialized `MetadataUrl` without a hash: u16 LE length, bytes, `None`.
fn metadata_bytes(url: &str) -> Vec<u8> {
    let mut out = (url.len() as u16).to_le_bytes().to_vec();
    out.extend_from_slice(url.as_bytes());
    out.push(0);
    out
}

/// Serialized `CredentialType`: u8 length, bytes.
fn credential_type_bytes() -> Vec<u8> {
    let mut out = vec![TICKET_CREDENTIAL_TYPE.len() as u8];
    out.extend_from_slice(TICKET_CREDENTIAL_TYPE.as_bytes());
    out
}

/// A drawn drop where fan 0 bought one ticket.
fn sold_ticket(env: &mut Env) -> (DropId, Holder) {
    let drop_id = env.drawn_drop(4, 2, &[1, 1]);
    let holders = env.buy(drop_id, drop_key(0), 1, payment_hash(0));
    let holder = holders.into_iter().next().unwrap();
    (drop_id, holder)
}

pub(crate) fn holder_revoke_param(
    holder: &Holder,
    nonce: u64,
    contract: ContractAddress,
    entry_point: &str,
    expiry: u64,
) -> RevokeCredentialHolderParam {
    let data = RevocationDataHolder {
        credential_id: holder.id,
        signing_data: SigningData {
            contract_address: contract,
            entry_point: OwnedEntrypointName::new_unchecked(entry_point.to_string()),
            nonce,
            timestamp: ts(expiry),
        },
        reason: Some(Reason {
            reason: "lost my phone".to_string(),
        }),
    };
    let mut message = b"WEB3ID:REVOKE".to_vec();
    message.extend(to_bytes(&data));
    RevokeCredentialHolderParam {
        signature: sign(&holder.key, &message),
        data,
    }
}

pub(crate) fn other_revoke_param(
    env: &Env,
    holder: &PublicKeyEd25519,
    key_no: u8,
    nonce: u64,
) -> RevokeCredentialOtherParam {
    let (key, public) = revocation_key(key_no);
    let data = RevocationDataOther {
        credential_id: *holder,
        signing_data: SigningData {
            contract_address: env.contract,
            entry_point: OwnedEntrypointName::new_unchecked("revokeCredentialOther".to_string()),
            nonce,
            timestamp: ts(env.now() + HOUR),
        },
        revocation_key: public,
        reason: Some(Reason {
            reason: "fraud".to_string(),
        }),
    };
    let mut message = b"WEB3ID:REVOKE".to_vec();
    message.extend(to_bytes(&data));
    RevokeCredentialOtherParam {
        signature: sign(&key, &message),
        data,
    }
}

#[test]
fn init_logs_cis4_events_and_the_sender_is_admin() {
    let mut params = init_params();
    // `issuer_account` is ignored: the init sender is the admin.
    params.issuer_account = Some(STRANGER);
    params.revocation_keys = vec![revocation_key(1).1, revocation_key(2).1];
    let mut env = Env::with_init(&params).unwrap();

    let schema = SchemaRef {
        schema_ref: metadata(SCHEMA_URL),
    };
    assert_eq!(
        env.init_events,
        vec![
            Event::IssuerMetadata(metadata(ISSUER_METADATA_URL)),
            Event::RevocationKey(RevocationKeyEvent {
                key: revocation_key(1).1,
                action: RevocationKeyAction::Register,
            }),
            Event::RevocationKey(RevocationKeyEvent {
                key: revocation_key(2).1,
                action: RevocationKeyAction::Register,
            }),
            Event::Schema(CredentialSchemaRefEvent {
                credential_type: CredentialType {
                    credential_type: TICKET_CREDENTIAL_TYPE.to_string(),
                },
                schema_ref: schema,
            }),
        ]
    );
    // Byte layout of the CIS-4 events, as in the credential-registry example.
    let mut issuer = vec![247u8];
    issuer.extend(metadata_bytes(ISSUER_METADATA_URL));
    let mut key = vec![244u8];
    key.extend_from_slice(&revocation_key(1).1.0);
    key.push(0); // Register
    let mut schema = vec![245u8];
    schema.extend(credential_type_bytes());
    schema.extend(metadata_bytes(SCHEMA_URL));
    assert_eq!(env.init_raw_events[0], issuer);
    assert_eq!(env.init_raw_events[1], key);
    assert_eq!(env.init_raw_events[3], schema);

    let url = metadata("https://fairseat-indol.vercel.app/credentials/issuer-v2.json");
    assert_eq!(
        env.call(STRANGER, "updateIssuerMetadata", &url)
            .unwrap_err(),
        ContractError::NotAuthorized
    );
    // Reject codes of the example's errors are unchanged (NotAuthorized is
    // -8 there too), and the error is also the return value.
    let error = env
        .call_raw(
            STRANGER,
            "updateIssuerMetadata",
            OwnedParameter::from_serial(&url).unwrap(),
        )
        .unwrap_err();
    assert_eq!(error.reject_code(), Some(-8));
    assert_eq!(error.return_value(), Some(&[7u8][..]));
    let error = env
        .call_raw(STRANGER, "credentialStatus", OwnedParameter::empty())
        .unwrap_err();
    assert_eq!(error.reject_code(), Some(-1));
    env.call(alias(ADMIN, 9), "updateIssuerMetadata", &url)
        .expect("an alias of the admin is the admin");
}

#[test]
fn init_rejects_a_wrong_credential_type_and_long_urls() {
    let mut params = init_params();
    params.credential_type.credential_type = "FairseatTicketCredential".to_string();
    assert_eq!(
        Env::with_init(&params).err(),
        Some(ContractError::InvalidCredentialType)
    );

    let mut params = init_params();
    params.issuer_metadata = metadata(&"x".repeat(MAX_STRING + 1));
    assert_eq!(
        Env::with_init(&params).err(),
        Some(ContractError::InvalidString)
    );

    let mut params = init_params();
    params.schema.schema_ref = metadata(&"x".repeat(MAX_STRING + 1));
    assert_eq!(
        Env::with_init(&params).err(),
        Some(ContractError::InvalidString)
    );

    let mut params = init_params();
    params.revocation_keys = vec![revocation_key(1).1, revocation_key(1).1];
    assert_eq!(
        Env::with_init(&params).err(),
        Some(ContractError::KeyAlreadyExists)
    );
}

#[test]
fn registry_views_and_supports() {
    let env = Env::new();
    let metadata_response: MetadataResponse = env.view("registryMetadata", &()).unwrap();
    assert_eq!(
        metadata_response,
        MetadataResponse {
            issuer_metadata: metadata(ISSUER_METADATA_URL),
            credential_type: CredentialType {
                credential_type: TICKET_CREDENTIAL_TYPE.to_string(),
            },
            credential_schema: SchemaRef {
                schema_ref: metadata(SCHEMA_URL),
            },
        }
    );
    let mut expected = metadata_bytes(ISSUER_METADATA_URL);
    expected.extend(credential_type_bytes());
    expected.extend(metadata_bytes(SCHEMA_URL));
    assert_eq!(env.view_raw("registryMetadata", &()).unwrap(), expected);

    let issuer: PublicKeyEd25519 = env.view("issuer", &()).unwrap();
    assert_eq!(issuer, PublicKeyEd25519([0x11; 32]));
    let keys: Vec<(PublicKeyEd25519, u64)> = env.view("revocationKeys", &()).unwrap();
    assert_eq!(keys, vec![(revocation_key(1).1, 0)]);

    let query = SupportsQueryParams {
        queries: vec![
            StandardIdentifierOwned::new_unchecked("CIS-0".to_string()),
            StandardIdentifierOwned::new_unchecked("CIS-4".to_string()),
            StandardIdentifierOwned::new_unchecked("CIS-2".to_string()),
        ],
    };
    let response: SupportsQueryResponse = env.view("supports", &query).unwrap();
    assert!(matches!(
        response.results.as_slice(),
        [
            SupportResult::Support,
            SupportResult::Support,
            SupportResult::NoSupport
        ]
    ));
}

#[test]
fn register_credential_always_rejects() {
    let mut env = Env::new();
    let holder = env.fresh_holder();
    let param = RegisterCredentialParam {
        credential_info: CredentialInfo {
            holder_id: holder.id,
            holder_revocable: true,
            valid_from: ts(0),
            valid_until: None,
            metadata_url: metadata(TICKET_METADATA_URL),
        },
        auxiliary_data: vec![],
    };
    for sender in [ADMIN, ORGANISER, OPERATOR, STRANGER] {
        assert_eq!(
            env.call(sender, "registerCredential", &param).unwrap_err(),
            ContractError::UseConfirm
        );
    }
    assert_eq!(
        env.view::<CredentialStatus>("credentialStatus", &holder.id)
            .unwrap_err(),
        ContractError::CredentialNotFound
    );
}

#[test]
fn admin_entrypoints_require_the_admin_and_accept_an_alias() {
    let mut env = Env::new();
    let (_drop_id, holder) = sold_ticket(&mut env);
    let new_key = revocation_key(5).1;
    let register = RegisterPublicKeyParameters {
        keys: vec![new_key],
        auxiliary_data: vec![],
    };
    let remove = RemovePublicKeyParameters {
        keys: vec![new_key],
        auxiliary_data: vec![],
    };
    let issuer_metadata = metadata("https://fairseat-indol.vercel.app/credentials/issuer-v3.json");
    let schema = SchemaRef {
        schema_ref: metadata("https://fairseat-indol.vercel.app/credentials/ticket-schema-v2.json"),
    };
    let credential_metadata = vec![CredentialMetadataParam {
        credential_id: holder.id,
        metadata_url: metadata("https://fairseat-indol.vercel.app/credentials/t-v2.json"),
    }];

    for sender in [ORGANISER, OPERATOR, STRANGER] {
        for (entrypoint, param) in [
            ("registerRevocationKeys", to_bytes(&register)),
            ("removeRevocationKeys", to_bytes(&remove)),
            ("updateIssuerMetadata", to_bytes(&issuer_metadata)),
            ("updateCredentialSchema", to_bytes(&schema)),
            ("updateCredentialMetadata", to_bytes(&credential_metadata)),
        ] {
            let error = env
                .call_raw(sender, entrypoint, OwnedParameter::new_unchecked(param))
                .map_err(contract_error)
                .unwrap_err();
            assert_eq!(error, ContractError::NotAuthorized, "{entrypoint}");
        }
    }

    let admin = alias(ADMIN, 1);
    let update = env
        .call(admin, "registerRevocationKeys", &register)
        .unwrap();
    assert_eq!(
        events(&update),
        vec![Event::RevocationKey(RevocationKeyEvent {
            key: new_key,
            action: RevocationKeyAction::Register,
        })]
    );
    let update = env.call(admin, "removeRevocationKeys", &remove).unwrap();
    assert_eq!(
        events(&update),
        vec![Event::RevocationKey(RevocationKeyEvent {
            key: new_key,
            action: RevocationKeyAction::Remove,
        })]
    );
    let update = env
        .call(admin, "updateIssuerMetadata", &issuer_metadata)
        .unwrap();
    assert_eq!(
        events(&update),
        vec![Event::IssuerMetadata(issuer_metadata.clone())]
    );
    let update = env.call(admin, "updateCredentialSchema", &schema).unwrap();
    assert_eq!(
        events(&update),
        vec![Event::Schema(CredentialSchemaRefEvent {
            credential_type: CredentialType {
                credential_type: TICKET_CREDENTIAL_TYPE.to_string(),
            },
            schema_ref: schema.clone(),
        })]
    );
    let update = env
        .call(admin, "updateCredentialMetadata", &credential_metadata)
        .unwrap();
    assert_eq!(
        events(&update),
        vec![Event::CredentialMetadata(CredentialMetadataEvent {
            credential_id: holder.id,
            metadata_url: credential_metadata[0].metadata_url.clone(),
        })]
    );

    let response: MetadataResponse = env.view("registryMetadata", &()).unwrap();
    assert_eq!(response.issuer_metadata, issuer_metadata);
    assert_eq!(response.credential_schema, schema);
    let entry: CredentialQueryResponse = env.view("credentialEntry", &holder.id).unwrap();
    assert_eq!(
        entry.credential_info.metadata_url,
        credential_metadata[0].metadata_url
    );
    assert_eq!(entry.schema_ref, schema);
}

#[test]
fn revocation_key_rules() {
    let mut env = Env::new();
    let key = revocation_key(1).1;
    let params = RegisterPublicKeyParameters {
        keys: vec![key],
        auxiliary_data: vec![],
    };
    assert_eq!(
        env.call(ADMIN, "registerRevocationKeys", &params)
            .unwrap_err(),
        ContractError::KeyAlreadyExists
    );
    let remove = RemovePublicKeyParameters {
        keys: vec![key],
        auxiliary_data: vec![],
    };
    env.call(ADMIN, "removeRevocationKeys", &remove).unwrap();
    assert_eq!(
        env.call(ADMIN, "removeRevocationKeys", &remove)
            .unwrap_err(),
        ContractError::KeyDoesNotExist
    );
    // A removed key can never be registered again (its nonce would reset).
    assert_eq!(
        env.call(ADMIN, "registerRevocationKeys", &params)
            .unwrap_err(),
        ContractError::KeyAlreadyExists
    );
    let keys: Vec<(PublicKeyEd25519, u64)> = env.view("revocationKeys", &()).unwrap();
    assert!(keys.is_empty());
}

#[test]
fn metadata_updates_keep_urls_and_events_within_limits() {
    let mut env = Env::new();
    let long = metadata(&"x".repeat(MAX_STRING + 1));
    assert_eq!(
        env.call(ADMIN, "updateIssuerMetadata", &long).unwrap_err(),
        ContractError::InvalidString
    );
    assert_eq!(
        env.call(
            ADMIN,
            "updateCredentialSchema",
            &SchemaRef {
                schema_ref: long.clone()
            }
        )
        .unwrap_err(),
        ContractError::InvalidString
    );

    // A drop with a long hashed ticket metadata URL limits the schema URL, so
    // its `Register` events always fit in one log entry (512 bytes).
    let mut params = env.drop_params();
    params.ticket_metadata = MetadataUrl {
        url: "t".repeat(MAX_STRING),
        hash: Some(sha256(b"ticket metadata")),
    };
    env.create_drop(&params);
    let ticket_size = 2 + MAX_STRING + 33;
    let fixed = 1 + 32 + 1 + TICKET_CREDENTIAL_TYPE.len() + ticket_size;
    let max_schema_url = 512 - fixed - 2 - 33;
    let fits = SchemaRef {
        schema_ref: MetadataUrl {
            url: "s".repeat(max_schema_url),
            hash: Some(sha256(b"schema")),
        },
    };
    let too_long = SchemaRef {
        schema_ref: MetadataUrl {
            url: "s".repeat(max_schema_url + 1),
            hash: Some(sha256(b"schema")),
        },
    };
    assert_eq!(
        env.call(ADMIN, "updateCredentialSchema", &too_long)
            .unwrap_err(),
        ContractError::EventTooLarge
    );
    env.call(ADMIN, "updateCredentialSchema", &fits).unwrap();

    let holder = env.fresh_holder();
    assert_eq!(
        env.call(
            ADMIN,
            "updateCredentialMetadata",
            &vec![CredentialMetadataParam {
                credential_id: holder.id,
                metadata_url: metadata("https://fairseat-indol.vercel.app/t.json"),
            }]
        )
        .unwrap_err(),
        ContractError::CredentialNotFound
    );
}

#[test]
fn credential_entry_status_and_register_event_match_the_cis4_layout() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(4, 2, &[1]);
    let event_ends = env.drop_record(drop_id).event_ends.timestamp_millis();
    let reservation_id = env.reserve(drop_id, drop_key(0), 1).unwrap();
    let holder = env.fresh_holder();
    let confirmed_at = env.now() + MINUTE;
    env.set_time(confirmed_at);
    let update = env
        .confirm(reservation_id, payment_hash(1), &[&holder])
        .unwrap();

    // Register event bytes: tag 249, holder, schema ref, type, metadata.
    let mut register = vec![249u8];
    register.extend_from_slice(&holder.id.0);
    register.extend(metadata_bytes(SCHEMA_URL));
    register.extend(credential_type_bytes());
    register.extend(metadata_bytes(TICKET_METADATA_URL));
    assert_eq!(raw_events(&update)[0], register);

    // credentialEntry bytes: credential info, schema ref, revocation nonce.
    let mut entry = holder.id.0.to_vec();
    entry.push(1); // holder_revocable
    entry.extend(confirmed_at.to_le_bytes()); // valid_from
    entry.push(1); // valid_until: Some
    entry.extend(event_ends.to_le_bytes());
    entry.extend(metadata_bytes(TICKET_METADATA_URL));
    entry.extend(metadata_bytes(SCHEMA_URL));
    entry.extend(0u64.to_le_bytes());
    assert_eq!(env.view_raw("credentialEntry", &holder.id).unwrap(), entry);
    let parsed: CredentialQueryResponse = env.view("credentialEntry", &holder.id).unwrap();
    assert_eq!(
        parsed.credential_info,
        CredentialInfo {
            holder_id: holder.id,
            holder_revocable: true,
            valid_from: ts(confirmed_at),
            valid_until: Some(ts(event_ends)),
            metadata_url: metadata(TICKET_METADATA_URL),
        }
    );

    // Status bytes: Active 0, Revoked 1, Expired 2, NotActivated 3.
    assert_eq!(
        env.view_raw("credentialStatus", &holder.id).unwrap(),
        vec![0]
    );
    env.set_time(event_ends);
    assert_eq!(env.status(&holder.id), CredentialStatus::Active);
    // The credential is still `Active` at exactly `event_ends` (as in the
    // CIS-4 example), but nothing is admitted from then on.
    assert_eq!(
        env.admit(&holder.id).unwrap_err(),
        ContractError::EventEnded
    );
    env.set_time(event_ends + 1);
    assert_eq!(
        env.view_raw("credentialStatus", &holder.id).unwrap(),
        vec![2]
    );
    assert_eq!(env.status(&holder.id), CredentialStatus::Expired);
    // An expired ticket can neither be admitted nor returned nor revoked.
    assert_eq!(
        env.admit(&holder.id).unwrap_err(),
        ContractError::EventEnded
    );
    assert_eq!(
        env.return_ticket(&holder).unwrap_err(),
        ContractError::CredentialNotActive
    );
    assert_eq!(
        env.call(
            OPERATOR,
            "revokeCredentialIssuer",
            &RevokeCredentialIssuerParam {
                credential_id: holder.id,
                reason: None,
                auxiliary_data: vec![],
            }
        )
        .unwrap_err(),
        ContractError::IncorrectStatusBeforeRevocation
    );

    let unknown = env.fresh_holder();
    assert_eq!(
        env.view::<CredentialQueryResponse>("credentialEntry", &unknown.id)
            .unwrap_err(),
        ContractError::CredentialNotFound
    );
}

#[test]
fn holder_revocation_gives_the_ticket_up_without_refund() {
    let mut env = Env::new();
    let (drop_id, holder) = sold_ticket(&mut env);
    let contract = env.contract;
    let expiry = env.now() + HOUR;
    let stats_before = env.stats(drop_id);
    let call = |env: &mut Env, param: &RevokeCredentialHolderParam| {
        env.call(STRANGER, "revokeCredentialHolder", param)
    };

    let param = holder_revoke_param(&holder, 1, contract, "revokeCredentialHolder", expiry);
    assert_eq!(
        call(&mut env, &param).unwrap_err(),
        ContractError::NonceMismatch
    );
    let param = holder_revoke_param(
        &holder,
        0,
        ContractAddress::new(contract.index + 1, 0),
        "revokeCredentialHolder",
        expiry,
    );
    assert_eq!(
        call(&mut env, &param).unwrap_err(),
        ContractError::WrongContract
    );
    let param = holder_revoke_param(&holder, 0, contract, "returnTicket", expiry);
    assert_eq!(
        call(&mut env, &param).unwrap_err(),
        ContractError::WrongEntrypoint
    );
    let param = holder_revoke_param(&holder, 0, contract, "revokeCredentialHolder", env.now());
    assert_eq!(
        call(&mut env, &param).unwrap_err(),
        ContractError::ExpiredSignature
    );
    let mut param = holder_revoke_param(&holder, 0, contract, "revokeCredentialHolder", expiry);
    let impostor = env.fresh_holder();
    param.signature =
        holder_revoke_param(&impostor, 0, contract, "revokeCredentialHolder", expiry).signature;
    assert_eq!(
        call(&mut env, &param).unwrap_err(),
        ContractError::WrongSignature
    );
    let param = holder_revoke_param(&impostor, 0, contract, "revokeCredentialHolder", expiry);
    assert_eq!(
        call(&mut env, &param).unwrap_err(),
        ContractError::CredentialNotFound
    );

    let param = holder_revoke_param(&holder, 0, contract, "revokeCredentialHolder", expiry);
    let update = call(&mut env, &param).unwrap();
    assert_eq!(
        events(&update),
        vec![Event::Revoke(RevokeCredentialEvent {
            holder_id: holder.id,
            revoker: Revoker::Holder,
            reason: Some(Reason {
                reason: "lost my phone".to_string(),
            }),
        })]
    );
    assert_eq!(env.status(&holder.id), CredentialStatus::Revoked);
    let ticket = env.ticket(&holder.id);
    assert_eq!(ticket.state, TicketState::Revoked);
    assert_eq!(ticket.refund, RefundState::None);
    assert_eq!(env.revocation_nonce(&holder.id), 1);
    // No refund and no reallocation: the counters do not move.
    assert_eq!(env.stats(drop_id), stats_before);
    env.check_invariants(drop_id);

    // Revoked is final.
    let param = holder_revoke_param(&holder, 1, contract, "revokeCredentialHolder", expiry);
    assert_eq!(
        call(&mut env, &param).unwrap_err(),
        ContractError::IncorrectStatusBeforeRevocation
    );
    assert_eq!(
        env.admit(&holder.id).unwrap_err(),
        ContractError::WrongTicketState
    );
    assert_eq!(
        env.return_ticket(&holder).unwrap_err(),
        ContractError::WrongTicketState
    );
    assert_eq!(
        env.record_refund(ORGANISER, RefundTarget::Ticket(holder.id), refund_hash(1))
            .unwrap_err(),
        ContractError::NoRefundDue
    );

    // If the drop is cancelled afterwards, the holder-revoked ticket owes a
    // refund like every other ticket, but gets no second `Revoke` event.
    let update = env.cancel(drop_id).unwrap();
    assert!(
        !events(&update)
            .iter()
            .any(|e| matches!(e, Event::Revoke(r) if r.holder_id == holder.id))
    );
    let ticket = env.ticket(&holder.id);
    assert_eq!(
        (ticket.state, ticket.refund),
        (TicketState::Revoked, RefundState::Due)
    );
    assert_eq!(env.stats(drop_id).refunds_due, 1);
    env.record_refund(ORGANISER, RefundTarget::Ticket(holder.id), refund_hash(1))
        .unwrap();
    let stats = env.stats(drop_id);
    assert_eq!((stats.refunds_due, stats.refunds_recorded), (0, 1));
}

#[test]
fn revocation_authority_revocation() {
    let mut env = Env::new();
    let (drop_id, holder) = sold_ticket(&mut env);

    // Unknown key.
    let param = other_revoke_param(&env, &holder.id, 7, 0);
    assert_eq!(
        env.call(STRANGER, "revokeCredentialOther", &param)
            .unwrap_err(),
        ContractError::KeyDoesNotExist
    );
    // Wrong nonce.
    let param = other_revoke_param(&env, &holder.id, 1, 3);
    assert_eq!(
        env.call(STRANGER, "revokeCredentialOther", &param)
            .unwrap_err(),
        ContractError::NonceMismatch
    );

    let param = other_revoke_param(&env, &holder.id, 1, 0);
    let update = env.call(STRANGER, "revokeCredentialOther", &param).unwrap();
    assert_eq!(
        events(&update),
        vec![Event::Revoke(RevokeCredentialEvent {
            holder_id: holder.id,
            revoker: Revoker::Other(revocation_key(1).1),
            reason: Some(Reason {
                reason: "fraud".to_string(),
            }),
        })]
    );
    assert_eq!(env.status(&holder.id), CredentialStatus::Revoked);
    // A revocation key revoking a paid, unused ticket leaves a refund due.
    let ticket = env.ticket(&holder.id);
    assert_eq!(
        (ticket.state, ticket.refund),
        (TicketState::Revoked, RefundState::Due)
    );
    assert_eq!(env.stats(drop_id).refunds_due, 1);
    assert_eq!(env.drop_record(drop_id).valid_tickets, 0);
    let keys: Vec<(PublicKeyEd25519, u64)> = env.view("revocationKeys", &()).unwrap();
    assert_eq!(keys, vec![(revocation_key(1).1, 1)]);

    // Replay with the old nonce fails, and a fresh signature finds the
    // credential already revoked.
    assert_eq!(
        env.call(STRANGER, "revokeCredentialOther", &param)
            .unwrap_err(),
        ContractError::NonceMismatch
    );
    let param = other_revoke_param(&env, &holder.id, 1, 1);
    assert_eq!(
        env.call(STRANGER, "revokeCredentialOther", &param)
            .unwrap_err(),
        ContractError::IncorrectStatusBeforeRevocation
    );
    env.check_invariants(drop_id);
}

#[test]
fn issuer_revocation_is_for_the_drop_operator_only() {
    let mut env = Env::new();
    let (drop_id, holder) = sold_ticket(&mut env);
    let param = RevokeCredentialIssuerParam {
        credential_id: holder.id,
        reason: Some(Reason {
            reason: "duplicate order".to_string(),
        }),
        auxiliary_data: vec![],
    };
    for sender in [ADMIN, ORGANISER, OTHER_OPERATOR, STRANGER] {
        assert_eq!(
            env.call(sender, "revokeCredentialIssuer", &param)
                .unwrap_err(),
            ContractError::NotAuthorized
        );
    }
    let unknown = env.fresh_holder();
    assert_eq!(
        env.call(
            OPERATOR,
            "revokeCredentialIssuer",
            &RevokeCredentialIssuerParam {
                credential_id: unknown.id,
                reason: None,
                auxiliary_data: vec![],
            }
        )
        .unwrap_err(),
        ContractError::CredentialNotFound
    );

    let update = env
        .call(alias(OPERATOR, 77), "revokeCredentialIssuer", &param)
        .unwrap();
    assert_eq!(
        events(&update),
        vec![Event::Revoke(RevokeCredentialEvent {
            holder_id: holder.id,
            revoker: Revoker::Issuer,
            reason: param.reason.clone(),
        })]
    );
    assert_eq!(env.status(&holder.id), CredentialStatus::Revoked);
    // The issuer revoking a paid, unused ticket leaves a refund due.
    let ticket = env.ticket(&holder.id);
    assert_eq!(
        (ticket.state, ticket.refund),
        (TicketState::Revoked, RefundState::Due)
    );
    assert_eq!(env.stats(drop_id).refunds_due, 1);
    assert_eq!(
        env.call(OPERATOR, "revokeCredentialIssuer", &param)
            .unwrap_err(),
        ContractError::IncorrectStatusBeforeRevocation
    );
    env.check_invariants(drop_id);
}

#[test]
fn serialization_helpers_accept_their_parameters() {
    let mut env = Env::new();
    let holder = env.fresh_holder();
    let param = holder_revoke_param(
        &holder,
        0,
        env.contract,
        "revokeCredentialHolder",
        env.now(),
    );
    env.view_raw("serializationHelperHolderRevoke", &param.data)
        .unwrap();
    let param = other_revoke_param(&env, &holder.id, 1, 0);
    env.view_raw("serializationHelperOtherRevoke", &param.data)
        .unwrap();
}
