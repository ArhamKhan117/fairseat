//! `admit` and `returnTicket`, with seat reallocation in draw order.

use crate::common::*;
use concordium_smart_contract_testing::ContractAddress;
use fairseat_drops::*;

fn returned_reason() -> Option<Reason> {
    Some(Reason {
        reason: REASON_RETURNED.to_string(),
    })
}

#[test]
fn admit_revokes_the_ticket_credential() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(4, 2, &[2]);
    let holders = env.buy(drop_id, drop_key(0), 2, payment_hash(0));

    for sender in [ORGANISER, ADMIN, OTHER_OPERATOR, STRANGER] {
        assert_eq!(
            env.call(
                sender,
                "admit",
                &AdmitParams {
                    holder_id: holders[0].id
                }
            )
            .unwrap_err(),
            ContractError::NotAuthorized
        );
    }
    let unknown = env.fresh_holder();
    assert_eq!(
        env.admit(&unknown.id).unwrap_err(),
        ContractError::TicketNotFound
    );

    let update = env
        .call(
            alias(OPERATOR, 11),
            "admit",
            &AdmitParams {
                holder_id: holders[0].id,
            },
        )
        .unwrap();
    assert_eq!(
        events(&update),
        vec![
            Event::Revoke(RevokeCredentialEvent {
                holder_id: holders[0].id,
                revoker: Revoker::Issuer,
                reason: Some(Reason {
                    reason: REASON_ADMITTED.to_string(),
                }),
            }),
            Event::TicketAdmitted(TicketEvent {
                drop_id,
                holder_id: holders[0].id,
                ticket_no: 1,
            }),
        ]
    );
    assert_eq!(env.ticket(&holders[0].id).state, TicketState::Admitted);
    assert_eq!(env.status(&holders[0].id), CredentialStatus::Revoked);
    // The other ticket of the same purchase is untouched.
    assert_eq!(env.status(&holders[1].id), CredentialStatus::Active);
    let stats = env.stats(drop_id);
    assert_eq!((stats.sold, stats.refunds_due), (2, 0));
    env.check_invariants(drop_id);
}

/// Invariant 3: a ticket is never valid twice.
#[test]
fn admitted_and_returned_are_final() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(4, 2, &[2]);
    let holders = env.buy(drop_id, drop_key(0), 2, payment_hash(0));
    let (admitted, returned) = (&holders[0], &holders[1]);

    env.admit(&admitted.id).unwrap();
    assert_eq!(
        env.admit(&admitted.id).unwrap_err(),
        ContractError::WrongTicketState
    );
    assert_eq!(
        env.return_ticket(admitted).unwrap_err(),
        ContractError::WrongTicketState
    );
    assert_eq!(env.status(&admitted.id), CredentialStatus::Revoked);

    env.return_ticket(returned).unwrap();
    assert_eq!(
        env.return_ticket(returned).unwrap_err(),
        ContractError::WrongTicketState
    );
    assert_eq!(
        env.admit(&returned.id).unwrap_err(),
        ContractError::WrongTicketState
    );
    assert_eq!(env.status(&returned.id), CredentialStatus::Revoked);
    assert_eq!(
        env.call(
            OPERATOR,
            "revokeCredentialIssuer",
            &RevokeCredentialIssuerParam {
                credential_id: returned.id,
                reason: None,
                auxiliary_data: vec![],
            }
        )
        .unwrap_err(),
        ContractError::IncorrectStatusBeforeRevocation
    );

    // A used holder id can never hold another ticket.
    env.set_time(env.now() + MINUTE);
    let other = env.drawn_drop(2, 1, &[1]);
    let id = env.reserve(other, drop_key(0), 1).unwrap();
    assert_eq!(
        env.confirm(id, payment_hash(9), &[returned]).unwrap_err(),
        ContractError::CredentialAlreadyExists
    );
}

#[test]
fn return_ticket_needs_the_holder_signature() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(4, 2, &[1]);
    let holders = env.buy(drop_id, drop_key(0), 1, payment_hash(0));
    let holder = &holders[0];
    let contract = env.contract;
    let valid_until = env.now() + MINUTE;
    let call = |env: &mut Env, valid_until: u64, signature| {
        env.call(
            STRANGER,
            "returnTicket",
            &ReturnTicketParams {
                holder_id: holder.id,
                valid_until: ts(valid_until),
                signature,
            },
        )
    };

    // Signed by another key.
    let impostor = env.fresh_holder();
    let message = return_message_bytes(contract, &holder.id, 0, valid_until);
    assert_eq!(
        call(&mut env, valid_until, sign(&impostor.key, &message)).unwrap_err(),
        ContractError::WrongSignature
    );
    // Wrong nonce.
    let message = return_message_bytes(contract, &holder.id, 1, valid_until);
    assert_eq!(
        call(&mut env, valid_until, sign(&holder.key, &message)).unwrap_err(),
        ContractError::WrongSignature
    );
    // Another contract.
    let message = return_message_bytes(
        ContractAddress::new(contract.index + 1, 0),
        &holder.id,
        0,
        valid_until,
    );
    assert_eq!(
        call(&mut env, valid_until, sign(&holder.key, &message)).unwrap_err(),
        ContractError::WrongSignature
    );
    // Another domain (the CIS-4 revocation prefix).
    let mut message = b"WEB3ID:REVOKE".to_vec();
    message.extend_from_slice(&return_message_bytes(contract, &holder.id, 0, valid_until)[15..]);
    assert_eq!(
        call(&mut env, valid_until, sign(&holder.key, &message)).unwrap_err(),
        ContractError::WrongSignature
    );
    // The expiry is signed: a later `valid_until` than the signed one fails.
    let message = return_message_bytes(contract, &holder.id, 0, valid_until);
    assert_eq!(
        call(&mut env, valid_until + 1, sign(&holder.key, &message)).unwrap_err(),
        ContractError::WrongSignature
    );
    assert_eq!(
        env.call(
            STRANGER,
            "returnTicket",
            &ReturnTicketParams {
                holder_id: impostor.id,
                valid_until: ts(valid_until),
                signature: sign(&impostor.key, b"x"),
            }
        )
        .unwrap_err(),
        ContractError::TicketNotFound
    );

    // The contract builds the same message as the tests.
    assert_eq!(
        return_message(contract, &holder.id, 0, ts(valid_until)),
        return_message_bytes(contract, &holder.id, 0, valid_until)
    );
    let signature = sign(
        &holder.key,
        &return_message_bytes(contract, &holder.id, 0, valid_until),
    );
    // A signature expires after `valid_until`, and is still good at exactly
    // `valid_until`.
    env.set_time(valid_until + 1);
    assert_eq!(
        call(&mut env, valid_until, signature).unwrap_err(),
        ContractError::ExpiredSignature
    );
    let later = valid_until + 1;
    let fresh = sign(
        &holder.key,
        &return_message_bytes(contract, &holder.id, 0, later),
    );
    call(&mut env, later, fresh).unwrap();
    assert_eq!(env.revocation_nonce(&holder.id), 1);
    // A replay of the same signature fails.
    assert_eq!(
        call(&mut env, later, fresh).unwrap_err(),
        ContractError::WrongTicketState
    );
}

/// The return message as a fixed byte vector, so other signers (the
/// TypeScript client) can check theirs: contract `<13300,0>`, the holder id
/// of the `NOTES.md` examples, nonce 0, `valid_until`
/// 2027-01-21T12:00:00Z (1800532800000 ms).
#[test]
fn return_message_test_vector() {
    let holder = concordium_std::PublicKeyEd25519(hex32(
        "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
    ));
    let message = return_message(
        ContractAddress::new(13300, 0),
        &holder,
        0,
        ts(1_800_532_800_000),
    );
    assert_eq!(message.len(), 79);
    let hex: String = message.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(
        hex,
        concat!(
            "46414952534541543a52455455524e",
            "f433000000000000",
            "0000000000000000",
            "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
            "0000000000000000",
            "00321e38a3010000",
        )
    );
}

fn hex32(hex: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap();
    }
    out
}

#[test]
fn a_returned_seat_goes_to_the_next_fan_in_draw_order() {
    let mut env = Env::new();
    // Two seats, three fans wanting one each: rank 2 waits.
    let drop_id = env.drawn_drop(2, 1, &[1, 1, 1]);
    let keys = env.ranked_keys(drop_id);
    assert_eq!(env.drop_record(drop_id).next_waitlist_rank, 2);
    let holders = env.buy(drop_id, keys[0], 1, payment_hash(0));
    let holder = &holders[0];

    let update = env.return_ticket(holder).unwrap();
    assert_eq!(
        events(&update),
        vec![
            Event::Revoke(RevokeCredentialEvent {
                holder_id: holder.id,
                revoker: Revoker::Holder,
                reason: returned_reason(),
            }),
            Event::Reallocated(ReallocatedEvent {
                drop_id,
                drop_key: keys[2],
                rank: 2,
            }),
            Event::TicketReturned(TicketEvent {
                drop_id,
                holder_id: holder.id,
                ticket_no: 1,
            }),
        ]
    );
    let ticket = env.ticket(&holder.id);
    assert_eq!(
        (ticket.state, ticket.refund),
        (TicketState::Returned, RefundState::Due)
    );
    assert_eq!(env.status(&holder.id), CredentialStatus::Revoked);
    let returning = env.entry(drop_id, keys[0]);
    assert_eq!(
        (returning.allocated, returning.bought, returning.returned),
        (0, 0, 1)
    );
    assert_eq!(env.entry(drop_id, keys[2]).allocated, 1);
    assert_eq!(env.drop_record(drop_id).next_waitlist_rank, 3);
    let stats = env.stats(drop_id);
    assert_eq!(
        (stats.allocated, stats.sold, stats.unsold, stats.refunds_due),
        (2, 0, 0, 1)
    );
    env.check_invariants(drop_id);

    // The returning fan cannot buy again; the new fan can.
    assert_eq!(
        env.reserve(drop_id, keys[0], 1).unwrap_err(),
        ContractError::AllowanceExceeded
    );
    env.buy(drop_id, keys[2], 1, payment_hash(2));
    assert_eq!(env.stats(drop_id).sold, 1);
    env.check_invariants(drop_id);
}

/// Spec gap: when the returning entry is the partially allocated one at
/// `next_waitlist_rank`, a literal scan would hand the seat straight back to
/// it. An entry that returned a ticket leaves the waitlist instead.
#[test]
fn the_returning_fan_never_gets_the_seat_back() {
    let mut env = Env::new();
    // Three seats, three fans wanting two each: allocations 2, 1, 0.
    let drop_id = env.drawn_drop(3, 2, &[2, 2, 2]);
    let keys = env.ranked_keys(drop_id);
    assert_eq!(env.drop_record(drop_id).next_waitlist_rank, 1);
    let partial = env.buy(drop_id, keys[1], 1, payment_hash(1));

    let update = env.return_ticket(&partial[0]).unwrap();
    assert!(
        events(&update).contains(&Event::Reallocated(ReallocatedEvent {
            drop_id,
            drop_key: keys[2],
            rank: 2,
        }))
    );
    let returning = env.entry(drop_id, keys[1]);
    assert_eq!((returning.allocated, returning.returned), (0, 1));
    assert_eq!(env.entry(drop_id, keys[2]).allocated, 1);
    // Rank 2 still wants one more, so the waitlist stays there.
    assert_eq!(env.drop_record(drop_id).next_waitlist_rank, 2);
    env.check_invariants(drop_id);

    // Rank 0 returns one of two: the seat goes to rank 2 again, not rank 1.
    let full = env.buy(drop_id, keys[0], 2, payment_hash(0));
    let update = env.return_ticket(&full[0]).unwrap();
    assert!(
        events(&update).contains(&Event::Reallocated(ReallocatedEvent {
            drop_id,
            drop_key: keys[2],
            rank: 2,
        }))
    );
    assert_eq!(env.entry(drop_id, keys[2]).allocated, 2);
    assert_eq!(env.entry(drop_id, keys[1]).allocated, 0);
    assert_eq!(env.drop_record(drop_id).next_waitlist_rank, 3);

    // Nobody is waiting any more: the next returned seat is unsold.
    let update = env.return_ticket(&full[1]).unwrap();
    assert!(
        !events(&update)
            .iter()
            .any(|e| matches!(e, Event::Reallocated(_)))
    );
    let stats = env.stats(drop_id);
    assert_eq!(
        (stats.allocated, stats.unsold, stats.sold, stats.refunds_due),
        (2, 1, 0, 3)
    );
    env.check_invariants(drop_id);

    // Rank 2 buys both reallocated seats.
    env.buy(drop_id, keys[2], 2, payment_hash(2));
    env.check_invariants(drop_id);
}

#[test]
fn a_return_without_waitlist_makes_the_seat_unsold() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(4, 2, &[1, 1]);
    let keys = env.ranked_keys(drop_id);
    let holders = env.buy(drop_id, keys[1], 1, payment_hash(0));
    assert_eq!(env.stats(drop_id).unsold, 2);
    let update = env.return_ticket(&holders[0]).unwrap();
    assert_eq!(events(&update).len(), 2);
    let stats = env.stats(drop_id);
    assert_eq!((stats.allocated, stats.unsold, stats.sold), (1, 3, 0));
    env.check_invariants(drop_id);
}

#[test]
fn a_return_keeps_the_entrys_open_reservation_within_its_allowance() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(4, 2, &[2, 2, 1]);
    let keys = env.ranked_keys(drop_id);
    // Rank 0 buys one, then reserves its second, then returns the first.
    let holders = env.buy(drop_id, keys[0], 1, payment_hash(0));
    let open = env.reserve(drop_id, keys[0], 1).unwrap();
    env.return_ticket(&holders[0]).unwrap();
    let entry = env.entry(drop_id, keys[0]);
    assert_eq!(
        (entry.allocated, entry.bought, entry.open_reservation),
        (1, 0, Some(open))
    );
    env.check_invariants(drop_id);
    let holder = env.fresh_holder();
    env.confirm(open, payment_hash(1), &[&holder]).unwrap();
    env.check_invariants(drop_id);
}

/// `admit` refuses at `now >= event_ends`, like `reserve` and `confirm`,
/// although the credential still reads `Active` at exactly `event_ends`.
#[test]
fn admit_stops_when_the_event_ends() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(4, 2, &[2]);
    let holders = env.buy(drop_id, drop_key(0), 2, payment_hash(0));
    let ends = env.drop_record(drop_id).event_ends.timestamp_millis();
    env.set_time(ends - 1);
    env.admit(&holders[0].id).unwrap();
    env.set_time(ends);
    assert_eq!(env.status(&holders[1].id), CredentialStatus::Active);
    assert_eq!(
        env.admit(&holders[1].id).unwrap_err(),
        ContractError::EventEnded
    );
    assert_eq!(env.ticket(&holders[1].id).state, TicketState::Valid);
}
