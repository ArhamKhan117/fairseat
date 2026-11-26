//! The reveal deadline: `draw` only before `entry_closes + REVEAL_WINDOW`,
//! and `voidUnrevealed` for anyone from then on.

use crate::common::*;
use concordium_smart_contract_testing::Address;
use fairseat_drops::*;

/// A drop with two entries whose entry window has closed, not drawn.
fn closed(env: &mut Env) -> (DropId, u64) {
    let params = env.drop_params();
    let drop_id = env.create_drop(&params);
    env.set_time(params.entry_opens.timestamp_millis());
    env.enter(drop_id, drop_key(0), 1).unwrap();
    env.enter(drop_id, drop_key(1), 2).unwrap();
    let deadline = params.entry_closes.timestamp_millis() + REVEAL_WINDOW.millis();
    env.set_time(params.entry_closes.timestamp_millis());
    (drop_id, deadline)
}

#[test]
fn the_reveal_window_is_one_hour() {
    assert_eq!(REVEAL_WINDOW.millis(), HOUR);
}

#[test]
fn draw_is_refused_from_the_reveal_deadline() {
    let mut env = Env::new();
    let (late, deadline) = closed(&mut env);
    env.set_time(deadline);
    assert_eq!(
        env.draw(late).unwrap_err(),
        ContractError::RevealDeadlinePassed
    );
    assert_eq!(
        env.draw_by(ORGANISER, late).unwrap_err(),
        ContractError::RevealDeadlinePassed
    );

    // One millisecond before the deadline the draw still goes through.
    let (in_time, deadline) = closed(&mut env);
    env.set_time(deadline - 1);
    env.draw(in_time).unwrap();
    assert_eq!(env.drop_record(in_time).status, DropStatus::Drawn);
}

#[test]
fn anyone_may_void_an_unrevealed_drop_after_the_deadline() {
    let mut env = Env::new();
    let (drop_id, deadline) = closed(&mut env);
    let void = |env: &mut Env, sender| env.call(sender, "voidUnrevealed", &drop_id);

    env.set_time(deadline - 1);
    assert_eq!(
        void(&mut env, STRANGER).unwrap_err(),
        ContractError::RevealWindowOpen
    );
    assert_eq!(
        env.call(STRANGER, "voidUnrevealed", &99u64).unwrap_err(),
        ContractError::DropNotFound
    );
    env.set_time(deadline);
    let update = void(&mut env, STRANGER).unwrap();
    assert_eq!(
        events(&update),
        vec![Event::DropCancelled(DropCancelledEvent {
            drop_id,
            kind: CancelKind::Unrevealed,
            phase: CancelPhase::Open,
            by: Address::Account(STRANGER),
            reason: REASON_NOT_REVEALED.to_string(),
            valid_tickets: 0,
        })]
    );
    let record = env.drop_record(drop_id);
    assert_eq!(record.status, DropStatus::Cancelled);
    assert_eq!(
        record.cancellation,
        Some(Cancellation {
            kind: CancelKind::Unrevealed,
            phase: CancelPhase::Open,
            by: Address::Account(STRANGER),
            at: ts(deadline),
            reason: REASON_NOT_REVEALED.to_string(),
        })
    );
    // Terminal: no draw, no second void, no organiser cancel.
    assert_eq!(
        env.draw(drop_id).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(
        void(&mut env, STRANGER).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(
        env.cancel(drop_id).unwrap_err(),
        ContractError::WrongDropStatus
    );
    let stats = env.stats(drop_id);
    assert_eq!(
        (stats.entries, stats.allocated, stats.refunds_due),
        (2, 0, 0)
    );
}

#[test]
fn a_drawn_drop_cannot_be_voided() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(2, 1, &[1]);
    let deadline = env.drop_record(drop_id).entry_closes.timestamp_millis() + HOUR;
    env.set_time(deadline + DAY);
    assert_eq!(
        env.call(STRANGER, "voidUnrevealed", &drop_id).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(env.drop_record(drop_id).status, DropStatus::Drawn);
}
