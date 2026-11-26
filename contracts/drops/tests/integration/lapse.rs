//! Buy windows and `lapse`: unbought allocations move down the waitlist
//! (invariant 11).

use crate::common::*;
use fairseat_drops::*;

/// Three seats, cap 2, three fans wanting 2 each: rank 0 gets 2, rank 1 gets
/// 1 (partial, at `next_waitlist_rank`), rank 2 waits.
fn three_by_two(env: &mut Env) -> (DropId, Vec<DropKey>) {
    let drop_id = env.drawn_drop(3, 2, &[2, 2, 2]);
    (drop_id, env.ranked_keys(drop_id))
}

fn lapsed_event(drop_id: DropId, key: DropKey, released: u32) -> Event {
    Event::AllocationLapsed(AllocationLapsedEvent {
        drop_id,
        drop_key: key,
        released,
    })
}

fn reallocated(drop_id: DropId, key: DropKey, rank: u32) -> Event {
    Event::Reallocated(ReallocatedEvent {
        drop_id,
        drop_key: key,
        rank,
    })
}

#[test]
fn the_draw_gives_every_winner_a_buy_deadline() {
    let mut env = Env::new();
    let (drop_id, keys) = three_by_two(&mut env);
    let buy_by = Some(ts(env.now() + BUY_WINDOW));
    let order = env.draw_order(drop_id);
    assert_eq!(
        order
            .iter()
            .map(|i| (i.allocated, i.buy_by))
            .collect::<Vec<_>>(),
        vec![(2, buy_by), (1, buy_by), (0, None)]
    );
    assert_eq!(env.entry(drop_id, keys[0]).buy_by, buy_by);
    assert_eq!(env.entry(drop_id, keys[2]).buy_by, None);
    assert_eq!(env.drop_record(drop_id).buy_window.millis(), BUY_WINDOW);
    env.check_invariants(drop_id);
}

#[test]
fn lapse_checks_status_time_and_allocation() {
    let mut env = Env::new();
    // Not drawn yet.
    let open = env.create_drop(&env.drop_params());
    assert_eq!(
        env.lapse(open, drop_key(0)).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(
        env.lapse(99, drop_key(0)).unwrap_err(),
        ContractError::DropNotFound
    );

    let (drop_id, keys) = three_by_two(&mut env);
    let buy_by = env
        .entry(drop_id, keys[0])
        .buy_by
        .unwrap()
        .timestamp_millis();
    assert_eq!(
        env.lapse(drop_id, drop_key(77)).unwrap_err(),
        ContractError::EntryNotFound
    );
    // Nothing allocated.
    assert_eq!(
        env.lapse(drop_id, keys[2]).unwrap_err(),
        ContractError::NothingToLapse
    );
    // Rank 0 buys everything inside the window; rank 1 does nothing.
    env.buy(drop_id, keys[0], 2, payment_hash(0));
    env.set_time(buy_by - 1);
    assert_eq!(
        env.lapse(drop_id, keys[1]).unwrap_err(),
        ContractError::BuyWindowOpen
    );
    env.set_time(buy_by);
    assert_eq!(
        env.lapse(drop_id, keys[0]).unwrap_err(),
        ContractError::NothingToLapse
    );
    // `reserve` closes at `buy_by`.
    assert_eq!(
        env.reserve(drop_id, keys[1], 1).unwrap_err(),
        ContractError::BuyWindowClosed
    );
    env.check_invariants(drop_id);

    // Cancelled: nothing lapses any more.
    env.cancel(drop_id).unwrap();
    assert_eq!(
        env.lapse(drop_id, keys[1]).unwrap_err(),
        ContractError::WrongDropStatus
    );
}

/// A reservation opened just before `buy_by` can still be paid and confirmed
/// after it; a lapse waits for it, then releases only what was not bought.
#[test]
fn an_open_reservation_holds_off_the_lapse_until_it_expires_or_confirms() {
    let mut env = Env::new();
    let (drop_id, keys) = three_by_two(&mut env);
    let buy_by = env
        .entry(drop_id, keys[0])
        .buy_by
        .unwrap()
        .timestamp_millis();
    env.set_time(buy_by - 1);
    let id = env.reserve(drop_id, keys[0], 1).unwrap();
    env.set_time(buy_by);
    assert_eq!(
        env.lapse(drop_id, keys[0]).unwrap_err(),
        ContractError::ReservationAlreadyOpen
    );
    env.set_time(buy_by + MINUTE);
    let holder = env.fresh_holder();
    env.confirm(id, payment_hash(0), &[&holder]).unwrap();

    // Anyone may lapse; the unbought seat goes to rank 1, the partial entry.
    let update = env.lapse(drop_id, keys[0]).unwrap();
    assert_eq!(
        events(&update),
        vec![
            lapsed_event(drop_id, keys[0], 1),
            reallocated(drop_id, keys[1], 1),
        ]
    );
    let lapsed = env.entry(drop_id, keys[0]);
    assert_eq!((lapsed.allocated, lapsed.bought, lapsed.lapsed), (1, 1, 1));
    let receiver = env.entry(drop_id, keys[1]);
    assert_eq!(receiver.allocated, 2);
    assert_eq!(receiver.buy_by, Some(ts(env.now() + BUY_WINDOW)));
    let record = env.drop_record(drop_id);
    assert_eq!((record.seats_lapsed, record.next_waitlist_rank), (1, 2));
    // The fan kept the ticket it paid for.
    assert_eq!(env.ticket(&holder.id).state, TicketState::Valid);
    env.check_invariants(drop_id);
}

#[test]
fn lapse_expires_a_stale_reservation_first() {
    let mut env = Env::new();
    let (drop_id, keys) = three_by_two(&mut env);
    let buy_by = env
        .entry(drop_id, keys[0])
        .buy_by
        .unwrap()
        .timestamp_millis();
    env.set_time(buy_by - 1);
    let id = env.reserve(drop_id, keys[0], 2).unwrap();
    let expires = env.reservation(id).expires.timestamp_millis();
    assert_eq!(env.stats(drop_id).reserved, 2);
    env.set_time(expires);
    let update = env.lapse(drop_id, keys[0]).unwrap();
    assert_eq!(
        events(&update),
        vec![
            Event::ReservationExpired(ReservationExpiredEvent {
                reservation_id: id,
                drop_id,
                drop_key: keys[0],
                quantity: 2,
            }),
            lapsed_event(drop_id, keys[0], 2),
            // Rank 1 fills up, then rank 2 gets the second seat.
            reallocated(drop_id, keys[1], 1),
            reallocated(drop_id, keys[2], 2),
        ]
    );
    assert_eq!(env.reservation(id).state, ReservationState::Expired);
    assert_eq!(env.entry(drop_id, keys[0]).open_reservation, None);
    let stats = env.stats(drop_id);
    assert_eq!((stats.reserved, stats.allocated, stats.unsold), (0, 3, 0));
    // A late payment for the expired reservation is still recordable.
    env.call(
        OPERATOR,
        "registerLatePayment",
        &LatePaymentParams {
            reservation_id: id,
            payment_hash: payment_hash(9),
        },
    )
    .unwrap();
    env.check_invariants(drop_id);
}

/// The lapse cascades: rank 0 never pays, its seats go to rank 1, which
/// never pays either, so they go on to rank 2, which buys one and lets the
/// other lapse with nobody left waiting.
#[test]
fn a_lapse_cascades_to_a_waitlisted_entry_that_also_lapses() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(2, 2, &[2, 2, 2]);
    let keys = env.ranked_keys(drop_id);
    let t1 = env
        .entry(drop_id, keys[0])
        .buy_by
        .unwrap()
        .timestamp_millis();
    assert_eq!(env.entry(drop_id, keys[1]).buy_by, None);

    env.set_time(t1);
    let update = env.lapse(drop_id, keys[0]).unwrap();
    assert_eq!(
        events(&update),
        vec![
            lapsed_event(drop_id, keys[0], 2),
            reallocated(drop_id, keys[1], 1),
            reallocated(drop_id, keys[1], 1),
        ]
    );
    let second = env.entry(drop_id, keys[1]);
    assert_eq!(second.allocated, 2);
    assert_eq!(second.buy_by, Some(ts(t1 + BUY_WINDOW)));
    env.check_invariants(drop_id);
    // The new holder of the seats gets a full window of its own.
    assert_eq!(
        env.lapse(drop_id, keys[1]).unwrap_err(),
        ContractError::BuyWindowOpen
    );
    env.reserve(drop_id, keys[1], 2).unwrap();

    // Rank 1 lets its reservation expire and never pays.
    let t2 = t1 + BUY_WINDOW;
    env.set_time(t2);
    let update = env.lapse(drop_id, keys[1]).unwrap();
    let mut evs = events(&update);
    assert!(matches!(evs.remove(0), Event::ReservationExpired(_)));
    assert_eq!(
        evs,
        vec![
            lapsed_event(drop_id, keys[1], 2),
            reallocated(drop_id, keys[2], 2),
            reallocated(drop_id, keys[2], 2),
        ]
    );
    assert_eq!(
        env.entry(drop_id, keys[2]).buy_by,
        Some(ts(t2 + BUY_WINDOW))
    );
    env.check_invariants(drop_id);

    // Rank 2 buys one and lets the other lapse: nobody is left waiting.
    let holders = env.buy(drop_id, keys[2], 1, payment_hash(2));
    env.set_time(t2 + BUY_WINDOW);
    let update = env.lapse(drop_id, keys[2]).unwrap();
    assert_eq!(events(&update), vec![lapsed_event(drop_id, keys[2], 1)]);
    let record = env.drop_record(drop_id);
    assert_eq!(
        (
            record.allocated,
            record.sold,
            record.unsold,
            record.seats_lapsed,
            record.next_waitlist_rank
        ),
        (1, 1, 1, 5, 3)
    );
    env.check_invariants(drop_id);

    // A lapsed entry can still return what it bought; the seat is unsold.
    env.return_ticket(&holders[0]).unwrap();
    let stats = env.stats(drop_id);
    assert_eq!(
        (stats.allocated, stats.sold, stats.unsold, stats.refunds_due),
        (0, 0, 2, 1)
    );
    env.check_invariants(drop_id);
}

/// A lapsed entry leaves the waitlist for good: neither its own released
/// seats nor later returns come back to it, even when it is the partially
/// allocated entry at `next_waitlist_rank`.
#[test]
fn a_lapsed_entry_never_gets_seats_back() {
    let mut env = Env::new();
    let (drop_id, keys) = three_by_two(&mut env);
    assert_eq!(env.drop_record(drop_id).next_waitlist_rank, 1);
    let buy_by = env
        .entry(drop_id, keys[0])
        .buy_by
        .unwrap()
        .timestamp_millis();
    let bought = env.buy(drop_id, keys[0], 2, payment_hash(0));

    env.set_time(buy_by);
    let update = env.lapse(drop_id, keys[1]).unwrap();
    assert_eq!(
        events(&update),
        vec![
            lapsed_event(drop_id, keys[1], 1),
            reallocated(drop_id, keys[2], 2),
        ]
    );
    let lapsed = env.entry(drop_id, keys[1]);
    assert_eq!((lapsed.allocated, lapsed.lapsed), (0, 1));
    env.check_invariants(drop_id);

    // A later return skips the lapsed entry too.
    let update = env.return_ticket(&bought[0]).unwrap();
    assert!(events(&update).contains(&reallocated(drop_id, keys[2], 2)));
    assert_eq!(env.entry(drop_id, keys[1]).allocated, 0);
    assert_eq!(env.entry(drop_id, keys[2]).allocated, 2);
    // The lapsed entry cannot buy again.
    assert_eq!(
        env.reserve(drop_id, keys[1], 1).unwrap_err(),
        ContractError::BuyWindowClosed
    );
    env.buy(drop_id, keys[2], 2, payment_hash(2));
    env.check_invariants(drop_id);
}

#[test]
fn a_returned_seat_comes_with_a_fresh_buy_deadline() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(2, 1, &[1, 1, 1]);
    let keys = env.ranked_keys(drop_id);
    let draw_buy_by = env.entry(drop_id, keys[0]).buy_by;
    let holders = env.buy(drop_id, keys[0], 1, payment_hash(0));
    env.set_time(env.now() + 3 * HOUR);
    env.return_ticket(&holders[0]).unwrap();
    let receiver = env.entry(drop_id, keys[2]);
    assert_eq!(receiver.allocated, 1);
    assert_eq!(receiver.buy_by, Some(ts(env.now() + BUY_WINDOW)));
    assert_ne!(receiver.buy_by, draw_buy_by);
    env.check_invariants(drop_id);
}
