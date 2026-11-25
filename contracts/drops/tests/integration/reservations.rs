//! `reserve`, `confirm`, `expire` and `registerLatePayment`.

use crate::common::*;
use concordium_std::HashSha2256;
use fairseat_drops::*;

/// A drawn drop with supply 3 where every fan wants 2: ranks 0 and 1 are
/// allocated 2 and 1, rank 2 waits. Returns the drop and the ranked keys.
fn drawn(env: &mut Env) -> (DropId, Vec<DropKey>) {
    let drop_id = env.drawn_drop(3, 2, &[2, 2, 2]);
    let keys = env.ranked_keys(drop_id);
    (drop_id, keys)
}

#[test]
fn reserve_records_the_reservation() {
    let mut env = Env::new();
    let (drop_id, keys) = drawn(&mut env);
    let now = env.now();
    let update = env
        .call(
            alias(OPERATOR, 3),
            "reserve",
            &ReserveParams {
                drop_id,
                drop_key: keys[0],
                quantity: 2,
            },
        )
        .unwrap();
    let reservation_id: ReservationId = update.parse_return_value().unwrap();
    assert_eq!(reservation_id, 0);
    assert_eq!(
        events(&update),
        vec![Event::Reserved(ReservedEvent {
            reservation_id: 0,
            drop_id,
            drop_key: keys[0],
            quantity: 2,
            amount: 2 * PRICE,
            expires: ts(now + TTL),
        })]
    );
    let entry = env.entry(drop_id, keys[0]);
    assert_eq!(
        env.reservation(0),
        Reservation {
            drop_id,
            drop_key: keys[0],
            entry_index: entry.index,
            quantity: 2,
            amount: 2 * PRICE,
            expires: ts(now + TTL),
            state: ReservationState::Open,
            payment_hash: None,
        }
    );
    assert_eq!(entry.open_reservation, Some(0));
    assert_eq!(env.stats(drop_id).reserved, 2);
    env.check_invariants(drop_id);
    // Reservation ids are global.
    assert_eq!(env.reserve(drop_id, keys[1], 1).unwrap(), 1);
    assert_eq!(
        env.view::<Reservation>("reservation", &9u64).unwrap_err(),
        ContractError::ReservationNotFound
    );
}

#[test]
fn reserve_enforces_role_status_and_allowance() {
    let mut env = Env::new();
    let mut params = env.drop_params();
    params.supply = 3;
    params.cap_per_fan = 2;
    let drop_id = env.create_drop(&params);
    env.set_time(params.entry_opens.timestamp_millis());
    for n in 0..3 {
        env.enter(drop_id, drop_key(n), 2).unwrap();
    }
    // Not drawn yet.
    assert_eq!(
        env.reserve(drop_id, drop_key(0), 1).unwrap_err(),
        ContractError::WrongDropStatus
    );
    env.set_time(params.entry_closes.timestamp_millis());
    env.draw(drop_id).unwrap();
    let keys = env.ranked_keys(drop_id);
    let reserve = |env: &mut Env, sender, key: DropKey, quantity: u32| {
        env.call(
            sender,
            "reserve",
            &ReserveParams {
                drop_id,
                drop_key: key,
                quantity,
            },
        )
    };

    for sender in [ORGANISER, ADMIN, OTHER_OPERATOR, STRANGER] {
        assert_eq!(
            reserve(&mut env, sender, keys[0], 1).unwrap_err(),
            ContractError::NotAuthorized
        );
    }
    assert_eq!(
        reserve(&mut env, OPERATOR, drop_key(99), 1).unwrap_err(),
        ContractError::EntryNotFound
    );
    assert_eq!(
        reserve(&mut env, OPERATOR, keys[0], 0).unwrap_err(),
        ContractError::InvalidQuantity
    );
    assert_eq!(
        reserve(&mut env, OPERATOR, keys[0], MAX_TICKETS_PER_RESERVATION + 1).unwrap_err(),
        ContractError::InvalidQuantity
    );
    // Allowance: rank 0 has 2, rank 1 has 1, rank 2 has 0.
    assert_eq!(
        reserve(&mut env, OPERATOR, keys[0], 3).unwrap_err(),
        ContractError::AllowanceExceeded
    );
    assert_eq!(
        reserve(&mut env, OPERATOR, keys[1], 2).unwrap_err(),
        ContractError::AllowanceExceeded
    );
    assert_eq!(
        reserve(&mut env, OPERATOR, keys[2], 1).unwrap_err(),
        ContractError::AllowanceExceeded
    );
    // One open reservation per entry.
    let first = env.reserve(drop_id, keys[0], 1).unwrap();
    assert_eq!(
        env.reserve(drop_id, keys[0], 1).unwrap_err(),
        ContractError::ReservationAlreadyOpen
    );
    // Buying 1 leaves 1 more.
    let holder = env.fresh_holder();
    env.confirm(first, payment_hash(1), &[&holder]).unwrap();
    assert_eq!(
        env.reserve(drop_id, keys[0], 2).unwrap_err(),
        ContractError::AllowanceExceeded
    );
    env.reserve(drop_id, keys[0], 1).unwrap();
    env.check_invariants(drop_id);

    // No reservation at or after the end of the event.
    let ends = env.drop_record(drop_id).event_ends.timestamp_millis();
    env.set_time(ends);
    assert_eq!(
        env.reserve(drop_id, keys[1], 1).unwrap_err(),
        ContractError::EventEnded
    );
    assert_eq!(
        env.reserve(7, keys[1], 1).unwrap_err(),
        ContractError::DropNotFound
    );
}

#[test]
fn reserve_expires_a_stale_reservation_of_the_entry_first() {
    let mut env = Env::new();
    let (drop_id, keys) = drawn(&mut env);
    let first = env.reserve(drop_id, keys[0], 2).unwrap();
    let expires = env.reservation(first).expires.timestamp_millis();
    env.set_time(expires - 1);
    assert_eq!(
        env.reserve(drop_id, keys[0], 1).unwrap_err(),
        ContractError::ReservationAlreadyOpen
    );
    env.set_time(expires);
    let update = env
        .call(
            OPERATOR,
            "reserve",
            &ReserveParams {
                drop_id,
                drop_key: keys[0],
                quantity: 1,
            },
        )
        .unwrap();
    let second: ReservationId = update.parse_return_value().unwrap();
    assert_eq!(
        events(&update),
        vec![
            Event::ReservationExpired(ReservationExpiredEvent {
                reservation_id: first,
                drop_id,
                drop_key: keys[0],
                quantity: 2,
            }),
            Event::Reserved(ReservedEvent {
                reservation_id: second,
                drop_id,
                drop_key: keys[0],
                quantity: 1,
                amount: PRICE,
                expires: ts(expires + TTL),
            }),
        ]
    );
    assert_eq!(env.reservation(first).state, ReservationState::Expired);
    assert_eq!(env.stats(drop_id).reserved, 1);
    env.check_invariants(drop_id);
}

#[test]
fn expire_follows_the_time_rules() {
    let mut env = Env::new();
    let (drop_id, keys) = drawn(&mut env);
    let id = env.reserve(drop_id, keys[0], 2).unwrap();
    let expires = env.reservation(id).expires.timestamp_millis();
    env.set_time(expires - 1);
    assert_eq!(
        env.call(STRANGER, "expire", &id).unwrap_err(),
        ContractError::ReservationNotExpired
    );
    env.set_time(expires);
    // Anyone may expire.
    let update = env.call(STRANGER, "expire", &id).unwrap();
    assert_eq!(
        events(&update),
        vec![Event::ReservationExpired(ReservationExpiredEvent {
            reservation_id: id,
            drop_id,
            drop_key: keys[0],
            quantity: 2,
        })]
    );
    assert_eq!(env.reservation(id).state, ReservationState::Expired);
    assert_eq!(env.entry(drop_id, keys[0]).open_reservation, None);
    assert_eq!(env.stats(drop_id).reserved, 0);
    assert_eq!(
        env.call(STRANGER, "expire", &id).unwrap_err(),
        ContractError::WrongReservationState
    );
    assert_eq!(
        env.call(STRANGER, "expire", &99u64).unwrap_err(),
        ContractError::ReservationNotFound
    );
    // The entry may reserve again, and a confirmed reservation never expires.
    let again = env.reserve(drop_id, keys[0], 2).unwrap();
    let holders = env.fresh_holders(2);
    env.confirm(again, payment_hash(2), &[&holders[0], &holders[1]])
        .unwrap();
    env.set_time(env.now() + 2 * TTL);
    assert_eq!(
        env.call(STRANGER, "expire", &again).unwrap_err(),
        ContractError::WrongReservationState
    );
    env.check_invariants(drop_id);
}

#[test]
fn confirm_issues_tickets_and_records_the_payment() {
    let mut env = Env::new();
    let (drop_id, keys) = drawn(&mut env);
    let id = env.reserve(drop_id, keys[0], 2).unwrap();
    let holders = env.fresh_holders(2);
    let update = env
        .call(
            alias(OPERATOR, 8),
            "confirm",
            &ConfirmParams {
                reservation_id: id,
                payment_hash: payment_hash(1),
                holders: vec![holders[0].id, holders[1].id],
            },
        )
        .unwrap();
    let schema_ref = SchemaRef {
        schema_ref: metadata(SCHEMA_URL),
    };
    let register = |holder: &Holder| {
        Event::Register(CredentialEventData {
            holder_id: holder.id,
            schema_ref: schema_ref.clone(),
            credential_type: CredentialType {
                credential_type: TICKET_CREDENTIAL_TYPE.to_string(),
            },
            metadata_url: metadata(TICKET_METADATA_URL),
        })
    };
    assert_eq!(
        events(&update),
        vec![
            register(&holders[0]),
            register(&holders[1]),
            Event::Confirmed(ConfirmedEvent {
                reservation_id: id,
                payment_hash: payment_hash(1),
                amount: 2 * PRICE,
                first_ticket_no: 1,
                quantity: 2,
            }),
        ]
    );
    let entry_index = env.entry(drop_id, keys[0]).index;
    for (n, holder) in holders.iter().enumerate() {
        assert_eq!(
            env.ticket(&holder.id),
            Ticket {
                drop_id,
                ticket_no: 1 + n as u32,
                reservation_id: id,
                entry_index,
                state: TicketState::Valid,
                refund: RefundState::None,
            }
        );
        assert_eq!(env.status(&holder.id), CredentialStatus::Active);
    }
    let reservation = env.reservation(id);
    assert_eq!(reservation.state, ReservationState::Confirmed);
    assert_eq!(reservation.payment_hash, Some(payment_hash(1)));
    let payment = env.payment(drop_id, payment_hash(1)).unwrap();
    assert_eq!(
        payment,
        Payment {
            reservation_id: id,
            amount: 2 * PRICE,
            state: PaymentState::Confirmed,
        }
    );
    assert_eq!(
        env.payment(drop_id, payment_hash(9)).unwrap_err(),
        ContractError::PaymentNotFound
    );
    let entry = env.entry(drop_id, keys[0]);
    assert_eq!((entry.bought, entry.open_reservation), (2, None));
    let stats = env.stats(drop_id);
    assert_eq!((stats.sold, stats.reserved), (2, 0));
    assert_eq!(env.drop_record(drop_id).tickets_issued, 2);
    env.check_invariants(drop_id);

    // Ticket numbers continue per drop.
    let id = env.reserve(drop_id, keys[1], 1).unwrap();
    let holder = env.fresh_holder();
    let update = env.confirm(id, payment_hash(2), &[&holder]).unwrap();
    assert!(matches!(
        events(&update).last(),
        Some(Event::Confirmed(ConfirmedEvent {
            first_ticket_no: 3,
            ..
        }))
    ));
    assert_eq!(env.ticket(&holder.id).ticket_no, 3);
}

#[test]
fn confirm_rejects_bad_confirmations() {
    let mut env = Env::new();
    let (drop_id, keys) = drawn(&mut env);
    let id = env.reserve(drop_id, keys[0], 2).unwrap();
    let holders = env.fresh_holders(3);
    let confirm = |env: &mut Env, sender, payment: HashSha2256, ids: Vec<_>| {
        env.call(
            sender,
            "confirm",
            &ConfirmParams {
                reservation_id: id,
                payment_hash: payment,
                holders: ids,
            },
        )
    };
    let two = vec![holders[0].id, holders[1].id];

    for sender in [ORGANISER, ADMIN, OTHER_OPERATOR, STRANGER] {
        assert_eq!(
            confirm(&mut env, sender, payment_hash(1), two.clone()).unwrap_err(),
            ContractError::NotAuthorized
        );
    }
    assert_eq!(
        confirm(&mut env, OPERATOR, payment_hash(1), vec![holders[0].id]).unwrap_err(),
        ContractError::HolderCountMismatch
    );
    assert_eq!(
        confirm(
            &mut env,
            OPERATOR,
            payment_hash(1),
            vec![holders[0].id, holders[1].id, holders[2].id]
        )
        .unwrap_err(),
        ContractError::HolderCountMismatch
    );
    // Holder ids must be pairwise distinct.
    assert_eq!(
        confirm(
            &mut env,
            OPERATOR,
            payment_hash(1),
            vec![holders[0].id, holders[0].id]
        )
        .unwrap_err(),
        ContractError::CredentialAlreadyExists
    );
    assert_eq!(
        env.call(
            OPERATOR,
            "confirm",
            &ConfirmParams {
                reservation_id: 42,
                payment_hash: payment_hash(1),
                holders: two.clone(),
            }
        )
        .unwrap_err(),
        ContractError::ReservationNotFound
    );

    // A holder id that already has a ticket cannot get another.
    let other = env.reserve(drop_id, keys[1], 1).unwrap();
    env.confirm(other, payment_hash(5), &[&holders[2]]).unwrap();
    assert_eq!(
        confirm(
            &mut env,
            OPERATOR,
            payment_hash(1),
            vec![holders[0].id, holders[2].id]
        )
        .unwrap_err(),
        ContractError::CredentialAlreadyExists
    );
    // A payment hash can confirm only once.
    assert_eq!(
        confirm(&mut env, OPERATOR, payment_hash(5), two.clone()).unwrap_err(),
        ContractError::PaymentAlreadyRecorded
    );

    // Not at or after expiry.
    let expires = env.reservation(id).expires.timestamp_millis();
    env.set_time(expires - 1);
    confirm(&mut env, OPERATOR, payment_hash(1), two.clone()).unwrap();
    assert_eq!(
        confirm(&mut env, OPERATOR, payment_hash(2), two.clone()).unwrap_err(),
        ContractError::WrongReservationState
    );
    env.check_invariants(drop_id);
}

/// Invariant 7: no confirmation at or after expiry, even before anyone calls
/// `expire`; once expired, a reservation never confirms.
#[test]
fn confirm_fails_at_expiry() {
    let mut env = Env::new();
    let (drop_id, keys) = drawn(&mut env);
    let id = env.reserve(drop_id, keys[0], 1).unwrap();
    let expires = env.reservation(id).expires.timestamp_millis();
    let holder = env.fresh_holder();
    env.set_time(expires);
    assert_eq!(
        env.confirm(id, payment_hash(1), &[&holder]).unwrap_err(),
        ContractError::ReservationExpired
    );
    env.call(STRANGER, "expire", &id).unwrap();
    assert_eq!(
        env.confirm(id, payment_hash(1), &[&holder]).unwrap_err(),
        ContractError::WrongReservationState
    );
    // No ticket exists for the holder.
    assert_eq!(
        env.view::<Ticket>("ticket", &holder.id).unwrap_err(),
        ContractError::TicketNotFound
    );
    env.check_invariants(drop_id);
}

#[test]
fn confirm_fails_after_the_event_ends() {
    let mut env = Env::new();
    let mut params = env.drop_params();
    params.supply = 1;
    params.cap_per_fan = 1;
    params.event_ends = ts(params.entry_closes.timestamp_millis() + MINUTE);
    let drop_id = env.create_drop(&params);
    env.set_time(params.entry_opens.timestamp_millis());
    env.enter(drop_id, drop_key(0), 1).unwrap();
    env.set_time(params.entry_closes.timestamp_millis());
    env.draw(drop_id).unwrap();
    let id = env.reserve(drop_id, drop_key(0), 1).unwrap();
    // The reservation outlives the event; a ticket bought now would be dead.
    env.set_time(params.event_ends.timestamp_millis());
    let holder = env.fresh_holder();
    assert_eq!(
        env.confirm(id, payment_hash(1), &[&holder]).unwrap_err(),
        ContractError::EventEnded
    );
}

#[test]
fn late_payments_are_recorded_for_expired_reservations_only() {
    let mut env = Env::new();
    let (drop_id, keys) = drawn(&mut env);
    let id = env.reserve(drop_id, keys[0], 2).unwrap();
    let late = |env: &mut Env, sender, payment: HashSha2256| {
        env.call(
            sender,
            "registerLatePayment",
            &LatePaymentParams {
                reservation_id: id,
                payment_hash: payment,
            },
        )
    };
    assert_eq!(
        late(&mut env, OPERATOR, payment_hash(1)).unwrap_err(),
        ContractError::WrongReservationState
    );
    env.set_time(env.reservation(id).expires.timestamp_millis());
    // Still open until someone expires it.
    assert_eq!(
        late(&mut env, OPERATOR, payment_hash(1)).unwrap_err(),
        ContractError::WrongReservationState
    );
    env.call(STRANGER, "expire", &id).unwrap();
    for sender in [ORGANISER, ADMIN, STRANGER] {
        assert_eq!(
            late(&mut env, sender, payment_hash(1)).unwrap_err(),
            ContractError::NotAuthorized
        );
    }
    let update = late(&mut env, alias(OPERATOR, 6), payment_hash(1)).unwrap();
    assert_eq!(
        events(&update),
        vec![Event::LatePaymentRegistered(LatePaymentRegisteredEvent {
            reservation_id: id,
            payment_hash: payment_hash(1),
            amount: 2 * PRICE,
        })]
    );
    let payment = env.payment(drop_id, payment_hash(1)).unwrap();
    assert_eq!(
        payment,
        Payment {
            reservation_id: id,
            amount: 2 * PRICE,
            state: PaymentState::LateRefundDue,
        }
    );
    assert_eq!(
        late(&mut env, OPERATOR, payment_hash(1)).unwrap_err(),
        ContractError::PaymentAlreadyRecorded
    );
    // A second, distinct late payment for the same reservation is owed too.
    late(&mut env, OPERATOR, payment_hash(2)).unwrap();
    assert_eq!(env.stats(drop_id).refunds_due, 2);

    // A hash that confirmed another reservation cannot be a late payment.
    let other = env.reserve(drop_id, keys[1], 1).unwrap();
    let holder = env.fresh_holder();
    env.confirm(other, payment_hash(3), &[&holder]).unwrap();
    assert_eq!(
        late(&mut env, OPERATOR, payment_hash(3)).unwrap_err(),
        ContractError::PaymentAlreadyRecorded
    );
    // A late payment hash cannot later confirm a reservation.
    let id2 = env.reserve(drop_id, keys[0], 2).unwrap();
    let holders = env.fresh_holders(2);
    assert_eq!(
        env.confirm(id2, payment_hash(1), &[&holders[0], &holders[1]])
            .unwrap_err(),
        ContractError::PaymentAlreadyRecorded
    );
    env.check_invariants(drop_id);
}

/// Invariant 4: every confirmed ticket has a payment, and the number of
/// valid tickets of a reservation equals its quantity.
#[test]
fn every_ticket_has_a_payment() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(6, 3, &[3, 2, 1]);
    let keys = env.ranked_keys(drop_id);
    let mut bought = Vec::new();
    for (n, key) in keys.iter().enumerate() {
        let quantity = env.entry(drop_id, *key).allocated;
        let holders = env.buy(drop_id, *key, quantity, payment_hash(n as u32));
        bought.push((n as u32, quantity, holders));
    }
    for (n, quantity, holders) in &bought {
        let payment = env.payment(drop_id, payment_hash(*n)).unwrap();
        assert_eq!(payment.state, PaymentState::Confirmed);
        assert_eq!(payment.amount, u64::from(*quantity) * PRICE);
        let reservation = env.reservation(payment.reservation_id);
        assert_eq!(reservation.payment_hash, Some(payment_hash(*n)));
        let valid = holders
            .iter()
            .filter(|h| env.ticket(&h.id).reservation_id == payment.reservation_id)
            .filter(|h| env.ticket(&h.id).state == TicketState::Valid)
            .count();
        assert_eq!(valid as u32, reservation.quantity);
    }
    // Ticket numbers are 1..=6 without gaps or repeats.
    let mut numbers: Vec<u32> = bought
        .iter()
        .flat_map(|(_, _, holders)| holders.iter().map(|h| env.ticket(&h.id).ticket_no))
        .collect();
    numbers.sort();
    assert_eq!(numbers, (1..=6).collect::<Vec<u32>>());
    let stats = env.stats(drop_id);
    assert_eq!((stats.sold, stats.allocated, stats.unsold), (6, 6, 0));
    env.check_invariants(drop_id);
}
