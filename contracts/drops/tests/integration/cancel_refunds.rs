//! `cancelDrop` and `recordRefund` (invariants 5 and 9).

use crate::common::*;
use concordium_smart_contract_testing::Address;
use fairseat_drops::*;

/// A drawn drop (supply 4, three fans wanting 2, 1 and 2) with rank 0
/// holding 2 tickets and rank 1 holding 1. Returns the drop, ranked keys and
/// the holders.
fn sold_out(env: &mut Env) -> (DropId, Vec<DropKey>, Vec<Holder>) {
    let drop_id = env.drawn_drop(4, 2, &[2, 2, 2]);
    let keys = env.ranked_keys(drop_id);
    let mut holders = env.buy(drop_id, keys[0], 2, payment_hash(0));
    holders.extend(env.buy(drop_id, keys[1], 1, payment_hash(1)));
    (drop_id, keys, holders)
}

#[test]
fn cancel_drop_is_for_the_organiser_and_terminal() {
    let mut env = Env::new();
    let drop_id = env.create_drop(&env.drop_params());
    let cancel = |env: &mut Env, sender, reason: String| {
        env.call(sender, "cancelDrop", &CancelParams { drop_id, reason })
    };
    for sender in [OPERATOR, ADMIN, OTHER_ORGANISER, STRANGER] {
        assert_eq!(
            cancel(&mut env, sender, "no".to_string()).unwrap_err(),
            ContractError::NotAuthorized
        );
    }
    assert_eq!(
        cancel(&mut env, ORGANISER, "r".repeat(MAX_STRING + 1)).unwrap_err(),
        ContractError::InvalidString
    );
    // Cancelling an open drop, through an alias.
    let update = cancel(&mut env, alias(ORGANISER, 12), "r".repeat(MAX_STRING)).unwrap();
    assert_eq!(
        events(&update),
        vec![Event::DropCancelled(DropCancelledEvent {
            drop_id,
            kind: CancelKind::Organiser,
            phase: CancelPhase::Open,
            by: Address::Account(alias(ORGANISER, 12)),
            reason: "r".repeat(MAX_STRING),
            valid_tickets: 0,
        })]
    );
    // The longest cancellation event fits in one log.
    assert!(raw_events(&update)[0].len() <= MAX_LOG_SIZE);
    let record = env.drop_record(drop_id);
    assert_eq!(record.status, DropStatus::Cancelled);
    assert_eq!(
        record.cancellation,
        Some(Cancellation {
            kind: CancelKind::Organiser,
            phase: CancelPhase::Open,
            by: Address::Account(alias(ORGANISER, 12)),
            at: ts(env.now()),
            reason: "r".repeat(MAX_STRING),
        })
    );
    assert_eq!(
        cancel(&mut env, ORGANISER, "again".to_string()).unwrap_err(),
        ContractError::WrongDropStatus
    );
    // No entries or draw after cancellation.
    env.set_time(env.drop_record(drop_id).entry_opens.timestamp_millis());
    assert_eq!(
        env.enter(drop_id, drop_key(0), 1).unwrap_err(),
        ContractError::WrongDropStatus
    );
    env.set_time(env.drop_record(drop_id).entry_closes.timestamp_millis());
    assert_eq!(
        env.draw(drop_id).unwrap_err(),
        ContractError::WrongDropStatus
    );
}

/// Invariant 9: after `cancelDrop`, no reservation, confirmation, admission
/// or return succeeds, and every unreturned ticket owes exactly one refund.
#[test]
fn cancellation_stops_sales_and_makes_every_ticket_refundable() {
    let mut env = Env::new();
    let (drop_id, keys, holders) = sold_out(&mut env);
    // Before cancelling: one ticket admitted, one returned and refunded.
    env.admit(&holders[0].id).unwrap();
    env.return_ticket(&holders[1]).unwrap();
    env.record_refund(
        ORGANISER,
        RefundTarget::Ticket(holders[1].id),
        refund_hash(1),
    )
    .unwrap();
    // Rank 2 got the returned seat and holds an open reservation.
    let open = env.reserve(drop_id, keys[2], 1).unwrap();
    assert_eq!(env.stats(drop_id).refunds_due, 0);

    env.cancel(drop_id).unwrap();

    // Every ticket reads as revoked.
    for holder in &holders {
        assert_eq!(env.status(&holder.id), CredentialStatus::Revoked);
    }
    assert_eq!(env.ticket(&holders[2].id).state, TicketState::Cancelled);
    assert_eq!(env.ticket(&holders[2].id).refund, RefundState::Due);
    assert_eq!(env.ticket(&holders[0].id).state, TicketState::Admitted);
    assert_eq!(env.ticket(&holders[0].id).refund, RefundState::Due);
    assert_eq!(
        env.ticket(&holders[1].id).refund,
        RefundState::Refunded {
            refund_hash: refund_hash(1)
        }
    );

    // Nothing sells, admits or returns any more.
    let holder = env.fresh_holder();
    assert_eq!(
        env.confirm(open, payment_hash(7), &[&holder]).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(
        env.reserve(drop_id, keys[0], 1).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(
        env.admit(&holders[2].id).unwrap_err(),
        ContractError::CredentialNotActive
    );
    assert_eq!(
        env.return_ticket(&holders[2]).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(
        env.call(
            OPERATOR,
            "revokeCredentialIssuer",
            &RevokeCredentialIssuerParam {
                credential_id: holders[2].id,
                reason: None,
                auxiliary_data: vec![],
            }
        )
        .unwrap_err(),
        ContractError::IncorrectStatusBeforeRevocation
    );

    // The admitted ticket and the valid ticket owe one refund each; the
    // returned ticket was already refunded.
    let stats = env.stats(drop_id);
    assert_eq!((stats.refunds_due, stats.refunds_recorded), (2, 1));
    assert_eq!(
        env.record_refund(
            ORGANISER,
            RefundTarget::Ticket(holders[1].id),
            refund_hash(2)
        )
        .unwrap_err(),
        ContractError::RefundAlreadyRecorded
    );
    for (n, holder) in [&holders[0], &holders[2]].into_iter().enumerate() {
        let update = env
            .record_refund(
                OPERATOR,
                RefundTarget::Ticket(holder.id),
                refund_hash(10 + n as u32),
            )
            .unwrap();
        assert_eq!(
            events(&update),
            vec![Event::RefundRecorded(RefundRecordedEvent {
                target: RefundTarget::Ticket(holder.id),
                refund_hash: refund_hash(10 + n as u32),
                amount: PRICE,
            })]
        );
        assert_eq!(
            env.record_refund(ORGANISER, RefundTarget::Ticket(holder.id), refund_hash(20))
                .unwrap_err(),
            ContractError::RefundAlreadyRecorded
        );
    }
    let stats = env.stats(drop_id);
    assert_eq!((stats.refunds_due, stats.refunds_recorded), (0, 3));

    // The open reservation can still expire, and a payment that arrived for
    // it can be recorded and refunded.
    let expires = env.reservation(open).expires.timestamp_millis();
    env.set_time(expires);
    env.call(STRANGER, "expire", &open).unwrap();
    env.call(
        OPERATOR,
        "registerLatePayment",
        &LatePaymentParams {
            reservation_id: open,
            payment_hash: payment_hash(7),
        },
    )
    .unwrap();
    assert_eq!(env.stats(drop_id).refunds_due, 1);
    env.record_refund(
        ORGANISER,
        RefundTarget::LatePayment(PaymentRef {
            drop_id,
            payment_hash: payment_hash(7),
        }),
        refund_hash(30),
    )
    .unwrap();
    let stats = env.stats(drop_id);
    assert_eq!((stats.refunds_due, stats.refunds_recorded), (0, 4));
    assert_eq!(stats.reserved, 0);
}

/// An issuer-side revocation of a paid, unused ticket owes the fan a refund
/// in a live drop, and the counters stay consistent once it is recorded
/// (`stats` would underflow if the refund were not counted as owed).
#[test]
fn issuer_revocation_owes_a_refund() {
    let mut env = Env::new();
    let (drop_id, _keys, holders) = sold_out(&mut env);
    env.call(
        OPERATOR,
        "revokeCredentialIssuer",
        &RevokeCredentialIssuerParam {
            credential_id: holders[2].id,
            reason: None,
            auxiliary_data: vec![],
        },
    )
    .unwrap();
    let ticket = env.ticket(&holders[2].id);
    assert_eq!(
        (ticket.state, ticket.refund),
        (TicketState::Revoked, RefundState::Due)
    );
    let record = env.drop_record(drop_id);
    assert_eq!((record.tickets_revoked, record.valid_tickets), (1, 2));
    // No reallocation: the seat stays sold.
    let stats = env.stats(drop_id);
    assert_eq!(
        (stats.sold, stats.refunds_due, stats.refunds_recorded),
        (3, 1, 0)
    );
    let update = env
        .record_refund(
            OPERATOR,
            RefundTarget::Ticket(holders[2].id),
            refund_hash(1),
        )
        .unwrap();
    assert_eq!(
        events(&update),
        vec![Event::RefundRecorded(RefundRecordedEvent {
            target: RefundTarget::Ticket(holders[2].id),
            refund_hash: refund_hash(1),
            amount: PRICE,
        })]
    );
    let stats = env.stats(drop_id);
    assert_eq!((stats.refunds_due, stats.refunds_recorded), (0, 1));
    assert_eq!(
        env.record_refund(
            ORGANISER,
            RefundTarget::Ticket(holders[2].id),
            refund_hash(2)
        )
        .unwrap_err(),
        ContractError::RefundAlreadyRecorded
    );
    env.check_invariants(drop_id);

    // Cancelling afterwards: the two other tickets owe one refund each, the
    // revoked one stays refunded once, and only the two valid tickets get a
    // `Revoke` event.
    let update = env.cancel(drop_id).unwrap();
    let revoked: Vec<_> = events(&update)
        .into_iter()
        .filter_map(|e| match e {
            Event::Revoke(r) => Some(r.holder_id),
            _ => None,
        })
        .collect();
    assert_eq!(revoked.len(), 2);
    assert!(!revoked.contains(&holders[2].id));
    let stats = env.stats(drop_id);
    assert_eq!((stats.refunds_due, stats.refunds_recorded), (2, 1));
    assert_eq!(
        env.ticket(&holders[2].id).refund,
        RefundState::Refunded {
            refund_hash: refund_hash(1)
        }
    );
}

/// Invariant 5: a refund is recorded at most once per ticket or late
/// payment, and a refund hash is used at most once.
#[test]
fn refunds_are_recorded_once_with_fresh_hashes() {
    let mut env = Env::new();
    let (drop_id, keys, holders) = sold_out(&mut env);

    // A valid ticket of a live drop owes nothing.
    assert_eq!(
        env.record_refund(
            ORGANISER,
            RefundTarget::Ticket(holders[0].id),
            refund_hash(1)
        )
        .unwrap_err(),
        ContractError::NoRefundDue
    );
    // A confirmed payment owes nothing.
    assert_eq!(
        env.record_refund(
            ORGANISER,
            RefundTarget::LatePayment(PaymentRef {
                drop_id,
                payment_hash: payment_hash(0),
            }),
            refund_hash(1)
        )
        .unwrap_err(),
        ContractError::NoRefundDue
    );
    let unknown = env.fresh_holder();
    assert_eq!(
        env.record_refund(ORGANISER, RefundTarget::Ticket(unknown.id), refund_hash(1))
            .unwrap_err(),
        ContractError::TicketNotFound
    );
    assert_eq!(
        env.record_refund(
            ORGANISER,
            RefundTarget::LatePayment(PaymentRef {
                drop_id,
                payment_hash: payment_hash(99),
            }),
            refund_hash(1)
        )
        .unwrap_err(),
        ContractError::PaymentNotFound
    );

    env.return_ticket(&holders[0]).unwrap();
    env.return_ticket(&holders[1]).unwrap();
    for sender in [ADMIN, OTHER_ORGANISER, OTHER_OPERATOR, STRANGER] {
        assert_eq!(
            env.record_refund(sender, RefundTarget::Ticket(holders[0].id), refund_hash(1))
                .unwrap_err(),
            ContractError::NotAuthorized
        );
    }
    // A payment hash cannot be a refund hash.
    assert_eq!(
        env.record_refund(
            ORGANISER,
            RefundTarget::Ticket(holders[0].id),
            payment_hash(0)
        )
        .unwrap_err(),
        ContractError::RefundHashAlreadyUsed
    );
    let update = env
        .record_refund(
            alias(ORGANISER, 1),
            RefundTarget::Ticket(holders[0].id),
            refund_hash(1),
        )
        .unwrap();
    assert_eq!(
        events(&update),
        vec![Event::RefundRecorded(RefundRecordedEvent {
            target: RefundTarget::Ticket(holders[0].id),
            refund_hash: refund_hash(1),
            amount: PRICE,
        })]
    );
    assert_eq!(
        env.ticket(&holders[0].id).refund,
        RefundState::Refunded {
            refund_hash: refund_hash(1)
        }
    );
    // Once per ticket, and once per refund hash.
    assert_eq!(
        env.record_refund(
            ORGANISER,
            RefundTarget::Ticket(holders[0].id),
            refund_hash(2)
        )
        .unwrap_err(),
        ContractError::RefundAlreadyRecorded
    );
    assert_eq!(
        env.record_refund(
            OPERATOR,
            RefundTarget::Ticket(holders[1].id),
            refund_hash(1)
        )
        .unwrap_err(),
        ContractError::RefundHashAlreadyUsed
    );
    env.record_refund(
        alias(OPERATOR, 1),
        RefundTarget::Ticket(holders[1].id),
        refund_hash(2),
    )
    .unwrap();

    // Late payments: refund the reservation's amount once.
    let id = env.reserve(drop_id, keys[2], 2).unwrap();
    env.set_time(env.reservation(id).expires.timestamp_millis());
    env.call(STRANGER, "expire", &id).unwrap();
    env.call(
        OPERATOR,
        "registerLatePayment",
        &LatePaymentParams {
            reservation_id: id,
            payment_hash: payment_hash(5),
        },
    )
    .unwrap();
    // A refund hash cannot later be used as a payment hash either.
    assert_eq!(
        env.call(
            OPERATOR,
            "registerLatePayment",
            &LatePaymentParams {
                reservation_id: id,
                payment_hash: refund_hash(1),
            },
        )
        .unwrap_err(),
        ContractError::PaymentAlreadyRecorded
    );
    let update = env
        .record_refund(
            OPERATOR,
            RefundTarget::LatePayment(PaymentRef {
                drop_id,
                payment_hash: payment_hash(5),
            }),
            refund_hash(3),
        )
        .unwrap();
    assert_eq!(
        events(&update),
        vec![Event::RefundRecorded(RefundRecordedEvent {
            target: RefundTarget::LatePayment(PaymentRef {
                drop_id,
                payment_hash: payment_hash(5),
            }),
            refund_hash: refund_hash(3),
            amount: 2 * PRICE,
        })]
    );
    let payment = env.payment(drop_id, payment_hash(5)).unwrap();
    assert_eq!(
        payment.state,
        PaymentState::LateRefunded {
            refund_hash: refund_hash(3)
        }
    );
    assert_eq!(
        env.record_refund(
            ORGANISER,
            RefundTarget::LatePayment(PaymentRef {
                drop_id,
                payment_hash: payment_hash(5),
            }),
            refund_hash(4)
        )
        .unwrap_err(),
        ContractError::RefundAlreadyRecorded
    );
    let stats = env.stats(drop_id);
    assert_eq!((stats.refunds_due, stats.refunds_recorded), (0, 3));
    env.check_invariants(drop_id);
}

/// Cancelling after the draw is allowed and visible: the drop records the
/// phase and the canceller, and every ticket that is still `Valid` gets one
/// CIS-4 `Revoke` (revoker `Issuer`, reason `cancelled`), so an indexer that
/// follows events sees no cancelled ticket as live. Admitted, returned and
/// revoked tickets get none.
#[test]
fn cancelling_after_the_draw_is_marked_and_revokes_every_valid_ticket() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(8, 4, &[4, 4]);
    let keys = env.ranked_keys(drop_id);
    let first = env.buy(drop_id, keys[0], 4, payment_hash(0));
    let second = env.buy(drop_id, keys[1], 3, payment_hash(1));
    assert_eq!(env.drop_record(drop_id).valid_tickets, 7);
    // Leave the valid set from the middle and the end, in mixed order.
    env.admit(&first[0].id).unwrap();
    env.return_ticket(&second[2]).unwrap();
    env.call(
        OPERATOR,
        "revokeCredentialIssuer",
        &RevokeCredentialIssuerParam {
            credential_id: first[1].id,
            reason: None,
            auxiliary_data: vec![],
        },
    )
    .unwrap();
    assert_eq!(env.drop_record(drop_id).valid_tickets, 4);
    env.check_invariants(drop_id);

    let update = env
        .call(
            alias(ORGANISER, 5),
            "cancelDrop",
            &CancelParams {
                drop_id,
                reason: "venue flooded".to_string(),
            },
        )
        .unwrap();
    let evs = events(&update);
    assert_eq!(evs.len(), 5);
    let mut revoked = Vec::new();
    for e in &evs[..4] {
        match e {
            Event::Revoke(RevokeCredentialEvent {
                holder_id,
                revoker: Revoker::Issuer,
                reason: Some(Reason { reason }),
            }) if reason == REASON_CANCELLED => revoked.push(holder_id.0),
            other => panic!("unexpected event {other:?}"),
        }
    }
    revoked.sort();
    let mut expected: Vec<_> = [&first[2], &first[3], &second[0], &second[1]]
        .iter()
        .map(|h| h.id.0)
        .collect();
    expected.sort();
    assert_eq!(revoked, expected);
    assert_eq!(
        evs[4],
        Event::DropCancelled(DropCancelledEvent {
            drop_id,
            kind: CancelKind::Organiser,
            phase: CancelPhase::Drawn,
            by: Address::Account(alias(ORGANISER, 5)),
            reason: "venue flooded".to_string(),
            valid_tickets: 4,
        })
    );
    let cancellation = env.drop_record(drop_id).cancellation.unwrap();
    assert_eq!(
        (cancellation.kind, cancellation.phase),
        (CancelKind::Organiser, CancelPhase::Drawn)
    );
    for holder in first.iter().chain(second.iter()) {
        assert_eq!(env.status(&holder.id), CredentialStatus::Revoked);
    }
    // Every ticket owes exactly one refund.
    assert_eq!(env.stats(drop_id).refunds_due, 7);
}

/// Invariant 9 with more valid tickets than one call logs: `cancelDrop` logs
/// the first `MAX_REVOKES_PER_CALL` `Revoke` events, `emitCancelRevokes`
/// (anyone) the rest in batches, and every ticket that was `Valid` gets
/// exactly one. Between batches nothing can change the frozen ticket list.
#[test]
fn cancel_revokes_are_logged_in_batches_exactly_once() {
    use crate::cis4::{holder_revoke_param, other_revoke_param};
    let mut env = Env::new();
    let batch = MAX_REVOKES_PER_CALL;
    let valid = 2 * batch + 3;
    let (drop_id, holders) = env.drop_with_tickets(valid);
    // A ticket admitted and one returned before the cancellation get no
    // cancel event.
    env.admit(&holders[0].id).unwrap();
    env.return_ticket(&holders[1]).unwrap();
    let valid = valid - 2;
    assert_eq!(
        env.call(STRANGER, "emitCancelRevokes", &drop_id)
            .unwrap_err(),
        ContractError::WrongDropStatus
    );

    let mut revoked = Vec::new();
    let mut collect = |update: &concordium_smart_contract_testing::ContractInvokeSuccess| {
        let mut count = 0;
        for event in events(update) {
            if let Event::Revoke(RevokeCredentialEvent {
                holder_id,
                revoker: Revoker::Issuer,
                reason: Some(Reason { reason }),
            }) = event
            {
                assert_eq!(reason, REASON_CANCELLED);
                revoked.push(holder_id.0);
                count += 1;
            }
        }
        count
    };
    let update = env.cancel(drop_id).unwrap();
    assert_eq!(collect(&update), batch);
    assert!(matches!(
        events(&update).last(),
        Some(Event::DropCancelled(DropCancelledEvent { valid_tickets, .. })) if *valid_tickets == valid
    ));
    let record = env.drop_record(drop_id);
    assert_eq!(
        (
            record.cancel_revokes_logged,
            record.cancel_revokes_remaining
        ),
        (batch, valid - batch)
    );

    // Between batches: no admission, return or revocation of any ticket,
    // whether its event was logged yet or not.
    let contract = env.contract;
    for holder in [&holders[2], &holders[valid as usize + 1]] {
        assert_eq!(env.status(&holder.id), CredentialStatus::Revoked);
        assert_eq!(
            env.admit(&holder.id).unwrap_err(),
            ContractError::CredentialNotActive
        );
        assert_eq!(
            env.return_ticket(holder).unwrap_err(),
            ContractError::WrongDropStatus
        );
        assert_eq!(
            env.call(
                OPERATOR,
                "revokeCredentialIssuer",
                &RevokeCredentialIssuerParam {
                    credential_id: holder.id,
                    reason: None,
                    auxiliary_data: vec![],
                },
            )
            .unwrap_err(),
            ContractError::IncorrectStatusBeforeRevocation
        );
        let param = holder_revoke_param(
            holder,
            0,
            contract,
            "revokeCredentialHolder",
            env.now() + HOUR,
        );
        assert_eq!(
            env.call(STRANGER, "revokeCredentialHolder", &param)
                .unwrap_err(),
            ContractError::IncorrectStatusBeforeRevocation
        );
        let param = other_revoke_param(&env, &holder.id, 1, 0);
        assert_eq!(
            env.call(STRANGER, "revokeCredentialOther", &param)
                .unwrap_err(),
            ContractError::IncorrectStatusBeforeRevocation
        );
    }
    assert_eq!(env.drop_record(drop_id).valid_tickets, valid);

    // Anyone logs the next batches until none is left.
    let update = env
        .call(alias(STRANGER, 1), "emitCancelRevokes", &drop_id)
        .unwrap();
    assert_eq!(collect(&update), batch);
    let update = env.call(STRANGER, "emitCancelRevokes", &drop_id).unwrap();
    assert_eq!(collect(&update), valid - 2 * batch);
    let record = env.drop_record(drop_id);
    assert_eq!(
        (
            record.cancel_revokes_logged,
            record.cancel_revokes_remaining
        ),
        (valid, 0)
    );
    assert_eq!(
        env.call(STRANGER, "emitCancelRevokes", &drop_id)
            .unwrap_err(),
        ContractError::NoRevokesPending
    );
    assert_eq!(
        env.call(STRANGER, "emitCancelRevokes", &99u64).unwrap_err(),
        ContractError::DropNotFound
    );

    // Exactly the tickets that were valid at cancellation, each once.
    let mut expected: Vec<[u8; 32]> = holders[2..].iter().map(|h| h.id.0).collect();
    expected.sort();
    revoked.sort();
    assert_eq!(revoked, expected);
    // Every ticket of the cancelled drop owes one refund, the admitted and
    // the returned one included.
    assert_eq!(env.stats(drop_id).refunds_due, valid + 2);
}

/// A cancelled drop with no valid tickets has nothing to emit.
#[test]
fn emit_cancel_revokes_with_nothing_left() {
    let mut env = Env::new();
    let (drop_id, _) = env.drop_with_tickets(3);
    let update = env.cancel(drop_id).unwrap();
    assert_eq!(events(&update).len(), 4);
    assert_eq!(env.drop_record(drop_id).cancel_revokes_remaining, 0);
    assert_eq!(
        env.call(STRANGER, "emitCancelRevokes", &drop_id)
            .unwrap_err(),
        ContractError::NoRevokesPending
    );
}
