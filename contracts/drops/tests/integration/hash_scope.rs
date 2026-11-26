//! Payment and refund hashes are unique per organiser (the first 29 bytes of
//! the organiser's account, shared by all its aliases), not per contract
//! (invariant 10).

use crate::common::*;
use fairseat_drops::*;

/// The fan's agent pays the real organiser. Another account creates its own
/// drop, names itself organiser, and confirms its own reservation with the
/// fan's real payment hash before the real box office does. The real
/// confirmation must still succeed, and each drop's `payment` view shows its
/// own record.
#[test]
fn another_organiser_cannot_claim_a_payment_hash() {
    let mut env = Env::new();
    let real = env.drawn_drop_of(ORGANISER, OPERATOR, 2, 1, &[1]);
    let attacker = env.drawn_drop_of(OTHER_ORGANISER, OTHER_OPERATOR, 2, 1, &[1]);
    let real_res = env.reserve(real, drop_key(0), 1).unwrap();
    let attacker_res = env
        .reserve_by(OTHER_OPERATOR, attacker, drop_key(0), 1)
        .unwrap();

    let attacker_holder = env.fresh_holder();
    env.confirm_by(
        OTHER_OPERATOR,
        attacker_res,
        payment_hash(1),
        &[&attacker_holder],
    )
    .unwrap();
    let holder = env.fresh_holder();
    env.confirm(real_res, payment_hash(1), &[&holder])
        .expect("the fan's payment confirms at the real organiser");

    assert_eq!(
        env.payment(real, payment_hash(1)).unwrap().reservation_id,
        real_res
    );
    assert_eq!(
        env.payment(attacker, payment_hash(1))
            .unwrap()
            .reservation_id,
        attacker_res
    );
    env.check_invariants(real);
    env.check_invariants(attacker);
}

/// The same attack on `recordRefund`: another organiser records the real
/// organiser's refund hash first; the real refund must still be recordable.
#[test]
fn another_organiser_cannot_claim_a_refund_hash() {
    let mut env = Env::new();
    let real = env.drawn_drop_of(ORGANISER, OPERATOR, 2, 1, &[1]);
    let attacker = env.drawn_drop_of(OTHER_ORGANISER, OTHER_OPERATOR, 2, 1, &[1]);
    let holders = env.buy(real, drop_key(0), 1, payment_hash(1));
    let attacker_holders = env.buy_by(OTHER_OPERATOR, attacker, drop_key(0), 1, payment_hash(2));
    env.return_ticket(&holders[0]).unwrap();
    env.return_ticket(&attacker_holders[0]).unwrap();

    env.record_refund(
        OTHER_ORGANISER,
        RefundTarget::Ticket(attacker_holders[0].id),
        refund_hash(1),
    )
    .unwrap();
    env.record_refund(
        ORGANISER,
        RefundTarget::Ticket(holders[0].id),
        refund_hash(1),
    )
    .expect("the real refund is recordable");
    assert_eq!(
        env.ticket(&holders[0].id).refund,
        RefundState::Refunded {
            refund_hash: refund_hash(1)
        }
    );
}

/// All aliases of one organiser share one hash scope: a hash recorded in a
/// drop created from one alias is used in a drop created from another alias,
/// as a payment and as a refund, in both directions.
#[test]
fn aliases_of_an_organiser_share_one_hash_scope() {
    let mut env = Env::new();
    let first = env.drawn_drop_of(ORGANISER, OPERATOR, 4, 2, &[2, 2]);
    let second = env.drawn_drop_of(alias(ORGANISER, 3), OTHER_OPERATOR, 4, 2, &[2, 2]);
    assert_eq!(env.drop_record(second).organiser, alias(ORGANISER, 3));

    let holders = env.buy(first, drop_key(0), 1, payment_hash(1));
    let id = env
        .reserve_by(OTHER_OPERATOR, second, drop_key(0), 1)
        .unwrap();
    let holder = env.fresh_holder();
    // A payment hash of the first drop cannot confirm in the second.
    assert_eq!(
        env.confirm_by(OTHER_OPERATOR, id, payment_hash(1), &[&holder])
            .unwrap_err(),
        ContractError::PaymentAlreadyRecorded
    );
    env.confirm_by(OTHER_OPERATOR, id, payment_hash(2), &[&holder])
        .unwrap();

    // A refund hash of the first drop cannot be a payment or refund hash in
    // the second, and a payment hash of the second cannot be a refund hash
    // in the first.
    env.return_ticket(&holders[0]).unwrap();
    env.return_ticket(&holder).unwrap();
    assert_eq!(
        env.record_refund(
            ORGANISER,
            RefundTarget::Ticket(holders[0].id),
            payment_hash(2)
        )
        .unwrap_err(),
        ContractError::RefundHashAlreadyUsed
    );
    env.record_refund(
        ORGANISER,
        RefundTarget::Ticket(holders[0].id),
        refund_hash(1),
    )
    .unwrap();
    assert_eq!(
        env.record_refund(
            alias(ORGANISER, 3),
            RefundTarget::Ticket(holder.id),
            refund_hash(1)
        )
        .unwrap_err(),
        ContractError::RefundHashAlreadyUsed
    );
    let id = env
        .reserve_by(OTHER_OPERATOR, second, drop_key(1), 1)
        .unwrap();
    let other = env.fresh_holder();
    assert_eq!(
        env.confirm_by(OTHER_OPERATOR, id, refund_hash(1), &[&other])
            .unwrap_err(),
        ContractError::PaymentAlreadyRecorded
    );
    env.record_refund(
        alias(ORGANISER, 9),
        RefundTarget::Ticket(holder.id),
        refund_hash(2),
    )
    .unwrap();
}

/// A payment is named with its drop and resolves only through the drop of
/// its own reservation, even between two drops of one organiser with
/// different operators: the other drop's operator can neither see it there
/// nor record its refund.
#[test]
fn a_payment_resolves_only_through_its_own_drop() {
    let mut env = Env::new();
    let first = env.drawn_drop_of(ORGANISER, OPERATOR, 2, 1, &[1]);
    let second = env.drawn_drop_of(ORGANISER, OTHER_OPERATOR, 2, 1, &[1]);
    let id = env.reserve(first, drop_key(0), 1).unwrap();
    env.set_time(env.reservation(id).expires.timestamp_millis());
    env.call(STRANGER, "expire", &id).unwrap();
    env.call(
        OPERATOR,
        "registerLatePayment",
        &LatePaymentParams {
            reservation_id: id,
            payment_hash: payment_hash(1),
        },
    )
    .unwrap();

    assert_eq!(
        env.payment(first, payment_hash(1)).unwrap().state,
        PaymentState::LateRefundDue
    );
    assert_eq!(
        env.payment(second, payment_hash(1)).unwrap_err(),
        ContractError::PaymentNotFound
    );
    assert_eq!(
        env.payment(99, payment_hash(1)).unwrap_err(),
        ContractError::DropNotFound
    );
    let through = |drop_id| {
        RefundTarget::LatePayment(PaymentRef {
            drop_id,
            payment_hash: payment_hash(1),
        })
    };
    assert_eq!(
        env.record_refund(OTHER_OPERATOR, through(second), refund_hash(1))
            .unwrap_err(),
        ContractError::PaymentNotFound
    );
    assert_eq!(
        env.record_refund(OTHER_OPERATOR, through(first), refund_hash(1))
            .unwrap_err(),
        ContractError::NotAuthorized
    );
    assert_eq!(
        env.record_refund(OPERATOR, through(99), refund_hash(1))
            .unwrap_err(),
        ContractError::DropNotFound
    );
    let update = env
        .record_refund(OPERATOR, through(first), refund_hash(1))
        .unwrap();
    assert_eq!(
        events(&update),
        vec![Event::RefundRecorded(RefundRecordedEvent {
            target: through(first),
            refund_hash: refund_hash(1),
            amount: PRICE,
        })]
    );
    let (a, b) = (env.stats(first), env.stats(second));
    assert_eq!((a.refunds_due, a.refunds_recorded), (0, 1));
    assert_eq!((b.refunds_due, b.refunds_recorded), (0, 0));
}

#[test]
fn hash_scope_is_the_first_29_bytes() {
    for n in [0, 1, 7, 1 << 20] {
        assert_eq!(hash_scope(&alias(ORGANISER, n + 1)), hash_scope(&ORGANISER));
    }
    assert_ne!(hash_scope(&ORGANISER), hash_scope(&OTHER_ORGANISER));
    assert_eq!(hash_scope(&ORGANISER)[..], ORGANISER.0[..29]);
}
