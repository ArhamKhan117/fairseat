//! Energy measurements for the calls whose energy limits the services set.
//! Run with `--nocapture` to see the figures (they are recorded in NOTES.md).
//!
//! The figures at the full `MAX_ENTRIES_PER_DROP` come from
//! `full_scale_energy`, which is ignored by default because it sends 100,000
//! entries (run it with `cargo test --release --test integration
//! full_scale_energy -- --ignored --nocapture`).

use crate::common::*;
use concordium_std::HashSha2256;
use fairseat_drops::*;

/// The block energy limit; a transaction cannot use more.
const BLOCK_LIMIT: u64 = 3_000_000;
/// No single call may come near the block limit.
const BUDGET: u64 = BLOCK_LIMIT / 2;
/// A full `drawPage` must stay well under this.
const PAGE_BUDGET: u64 = 500_000;

fn energy(update: &concordium_smart_contract_testing::ContractInvokeSuccess) -> u64 {
    update.energy_used.energy
}

/// Create a drop with `entries` fans asking for `quantity` each and close
/// entries. Returns the drop and the energy of every `enter`.
fn closed_drop(env: &mut Env, entries: u32, supply: u32, quantity: u32) -> (DropId, Vec<u64>) {
    let mut params = env.drop_params();
    params.supply = supply;
    params.cap_per_fan = quantity.min(supply).min(MAX_CAP_PER_FAN);
    let drop_id = env.create_drop(&params);
    env.set_time(params.entry_opens.timestamp_millis());
    let mut enter_energy = Vec::new();
    for n in 0..entries {
        let update = env
            .enter(drop_id, drop_key(n), quantity)
            .expect("enter succeeds");
        enter_energy.push(energy(&update));
    }
    env.set_time(params.entry_closes.timestamp_millis());
    (drop_id, enter_energy)
}

/// `draw` (the reveal) and `drawPage` at several page sizes, with every key
/// allocated (every entry gets seats, the worst case) and with every key
/// waitlisted.
#[test]
fn draw_energy() {
    let mut env = Env::new();
    let page = MAX_DRAW_PAGE;
    let entries = 2 * page + 10;
    let (drop_id, enter_energy) = closed_drop(&mut env, entries, entries, 1);
    println!(
        "ENERGY enter (index 0 / index {}): {} / {}",
        entries - 1,
        enter_energy[0],
        enter_energy[enter_energy.len() - 1]
    );
    let reveal = energy(&env.reveal_by(OPERATOR, drop_id).unwrap());
    println!("ENERGY draw (reveal), {entries} entries: {reveal}");
    let keys = env.sorted_keys(drop_id);
    let mut from = 0usize;
    for size in [1usize, 10, 100, page as usize - 111] {
        let used = energy(&env.draw_page(drop_id, &keys[from..from + size]).unwrap());
        println!("ENERGY drawPage, {size} keys, all allocated: {used}");
        from += size;
    }
    let full = env
        .draw_page(drop_id, &keys[from..from + page as usize])
        .unwrap();
    from += page as usize;
    let full_energy = energy(&full);
    println!("ENERGY drawPage, {page} keys (MAX_DRAW_PAGE), all allocated: {full_energy}");
    assert!(full_energy < PAGE_BUDGET, "drawPage used {full_energy}");
    let last = env.draw_page(drop_id, &keys[from..]).unwrap();
    assert_eq!(
        events(&last).len(),
        2,
        "the last page logs DrawPageRanked and DrawCompleted"
    );
    println!(
        "ENERGY drawPage, last {} keys, with DrawCompleted: {}",
        keys.len() - from,
        energy(&last)
    );
    assert_eq!(env.stats(drop_id).allocated, entries);
    env.check_invariants(drop_id);

    // Oversubscribed: 1 seat, so all but the first key are waitlisted.
    let (drop_id, _) = closed_drop(&mut env, page, 1, 1);
    env.reveal_by(OPERATOR, drop_id).unwrap();
    let keys = env.sorted_keys(drop_id);
    let used = energy(&env.draw_page(drop_id, &keys).unwrap());
    println!("ENERGY drawPage, {page} keys, 1 seat (oversubscribed), completing: {used}");
    assert!(used < PAGE_BUDGET);
    env.check_invariants(drop_id);

    // A page of `MAX_DRAW_PAGE` keys fits in a parameter.
    let param = concordium_smart_contract_testing::OwnedParameter::from_serial(&DrawPageParams {
        drop_id: 0,
        drop_keys: vec![HashSha2256([0; 32]); MAX_DRAW_PAGE as usize],
    });
    assert!(param.is_ok(), "a full page fits in a parameter");
}

/// `confirm` with 1, 2, 4 and the maximum tickets per reservation, and the
/// other per-ticket calls.
#[test]
fn ticket_call_energy() {
    let mut env = Env::new();
    let cap = MAX_TICKETS_PER_RESERVATION;
    let sizes = [1u32, 2, 4, cap];
    let drop_id = env.drawn_drop(sizes.iter().sum(), cap, &sizes);
    let order = env.draw_order(drop_id);

    let mut first_holders = Vec::new();
    for (n, size) in sizes.iter().enumerate() {
        let key = order
            .iter()
            .find(|i| i.quantity == *size && i.allocated == *size)
            .unwrap()
            .drop_key;
        let reserve = env
            .call(
                OPERATOR,
                "reserve",
                &ReserveParams {
                    drop_id,
                    drop_key: key,
                    quantity: *size,
                },
            )
            .expect("reserve succeeds");
        let reservation_id: ReservationId = reserve.parse_return_value().unwrap();
        let holders = env.fresh_holders(*size);
        let refs: Vec<&Holder> = holders.iter().collect();
        let confirm = env
            .confirm(reservation_id, payment_hash(n as u32), &refs)
            .expect("confirm succeeds");
        if n == 0 {
            println!("ENERGY reserve: {}", energy(&reserve));
        }
        println!("ENERGY confirm, {size} tickets: {}", energy(&confirm));
        first_holders.push(holders);
    }

    let admit = env.admit(&first_holders[1][0].id).expect("admit succeeds");
    println!("ENERGY admit: {}", energy(&admit));
    let revoke = env
        .call(
            OPERATOR,
            "revokeCredentialIssuer",
            &RevokeCredentialIssuerParam {
                credential_id: first_holders[2][0].id,
                reason: None,
                auxiliary_data: vec![],
            },
        )
        .expect("revoke succeeds");
    println!("ENERGY revokeCredentialIssuer: {}", energy(&revoke));
    env.check_invariants(drop_id);

    // One seat, two fans: the second waits and gets the returned seat.
    let drop_id = env.drawn_drop(1, 1, &[1, 1]);
    let keys = env.ranked_keys(drop_id);
    let holders = env.buy(drop_id, keys[0], 1, payment_hash(100));
    let return_ticket = env.return_ticket(&holders[0]).expect("return succeeds");
    assert!(
        events(&return_ticket)
            .iter()
            .any(|e| matches!(e, Event::Reallocated(_)))
    );
    println!(
        "ENERGY returnTicket with a reallocation (2 entries): {}",
        energy(&return_ticket)
    );
    let refund = env
        .record_refund(
            ORGANISER,
            RefundTarget::Ticket(holders[0].id),
            refund_hash(1),
        )
        .expect("refund records");
    println!("ENERGY recordRefund, ticket: {}", energy(&refund));
}

/// `recordRefund` for a late payment.
#[test]
fn late_refund_energy() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(2, 1, &[1]);
    let id = env.reserve(drop_id, drop_key(0), 1).unwrap();
    env.set_time(env.reservation(id).expires.timestamp_millis());
    env.call(STRANGER, "expire", &id).unwrap();
    let late = env
        .call(
            OPERATOR,
            "registerLatePayment",
            &LatePaymentParams {
                reservation_id: id,
                payment_hash: payment_hash(1),
            },
        )
        .unwrap();
    let refund = env
        .record_refund(
            OPERATOR,
            RefundTarget::LatePayment(PaymentRef {
                drop_id,
                payment_hash: payment_hash(1),
            }),
            refund_hash(1),
        )
        .unwrap();
    println!("ENERGY registerLatePayment: {}", energy(&late));
    println!("ENERGY recordRefund, late payment: {}", energy(&refund));
}

/// A drop where the entry `whale` (asking for `whale_quantity`) is ranked
/// first, followed by `small` entries asking for 1 seat each, with
/// `whale_quantity` seats: the whale gets every seat and everyone else
/// waits. The whale's key is searched so that it ranks first.
fn whale_drop(env: &mut Env, whale_quantity: u32, small: u32) -> (DropId, DropKey) {
    let mut params = env.drop_params();
    params.supply = whale_quantity;
    params.cap_per_fan = whale_quantity;
    let small_entries: Vec<(DropKey, u32)> = (0..small).map(|n| (drop_key(n), 1)).collect();
    let whale = (0u32..)
        .map(|n| hash(format!("whale|{n}").as_bytes()))
        .find(|key| {
            let mut entries = small_entries.clone();
            entries.push((*key, whale_quantity));
            let expected = recompute_draw(SECRET, BLOCK_HASH, &entries, whale_quantity);
            expected.ranked[0].1 == small
        })
        .unwrap();
    let drop_id = env.create_drop(&params);
    env.set_time(params.entry_opens.timestamp_millis());
    for (key, quantity) in &small_entries {
        env.enter(drop_id, *key, *quantity).unwrap();
    }
    env.enter(drop_id, whale, whale_quantity).unwrap();
    env.set_time(params.entry_closes.timestamp_millis());
    env.draw(drop_id).unwrap();
    assert_eq!(env.entry(drop_id, whale).allocated, whale_quantity);
    (drop_id, whale)
}

/// `lapse` releasing 1 seat and `cap` seats to the waitlist, `MAX_CAP_PER_FAN`
/// seats each to a different entry (the worst case), and 1 seat with nobody
/// waiting after expiring a stale reservation.
#[test]
fn lapse_energy() {
    let mut env = Env::new();
    let cap = MAX_TICKETS_PER_RESERVATION;
    // Rank 0 holds `cap` seats, rank 1 holds 1 of `cap`, the rest wait.
    let drop_id = env.drawn_drop(cap + 1, cap, &[cap, cap, cap, cap]);
    let keys = env.ranked_keys(drop_id);
    let buy_by = env
        .entry(drop_id, keys[0])
        .buy_by
        .unwrap()
        .timestamp_millis();
    env.set_time(buy_by);
    let one = env.lapse(drop_id, keys[1]).unwrap();
    assert_eq!(events(&one).len(), 2);
    println!("ENERGY lapse, 1 seat to the waitlist: {}", energy(&one));
    let many = env.lapse(drop_id, keys[0]).unwrap();
    assert_eq!(events(&many).len(), 1 + cap as usize);
    println!(
        "ENERGY lapse, {cap} seats to the waitlist (one receiver): {}",
        energy(&many)
    );
    env.check_invariants(drop_id);

    // `MAX_CAP_PER_FAN` seats released at once, each to a different entry.
    let (drop_id, whale) = whale_drop(&mut env, MAX_CAP_PER_FAN, MAX_CAP_PER_FAN + 5);
    let buy_by = env.entry(drop_id, whale).buy_by.unwrap().timestamp_millis();
    env.set_time(buy_by);
    let max = env.lapse(drop_id, whale).unwrap();
    assert_eq!(events(&max).len(), 1 + MAX_CAP_PER_FAN as usize);
    let receivers = env
        .draw_order(drop_id)
        .iter()
        .filter(|i| i.allocated == 1)
        .count();
    assert_eq!(receivers, MAX_CAP_PER_FAN as usize);
    println!(
        "ENERGY lapse, {MAX_CAP_PER_FAN} seats (MAX_CAP_PER_FAN) to {MAX_CAP_PER_FAN} entries: {}",
        energy(&max)
    );
    assert!(energy(&max) < PAGE_BUDGET);
    env.check_invariants(drop_id);

    // Nobody waiting, and a stale reservation expired first.
    let drop_id = env.drawn_drop(2, 1, &[1]);
    let buy_by = env
        .entry(drop_id, drop_key(0))
        .buy_by
        .unwrap()
        .timestamp_millis();
    env.set_time(buy_by - 1);
    let id = env.reserve(drop_id, drop_key(0), 1).unwrap();
    env.set_time(env.reservation(id).expires.timestamp_millis());
    let stale = env.lapse(drop_id, drop_key(0)).unwrap();
    assert_eq!(events(&stale).len(), 2);
    println!(
        "ENERGY lapse, 1 seat, stale reservation expired, nobody waiting: {}",
        energy(&stale)
    );
    env.check_invariants(drop_id);
}

#[test]
fn void_unrevealed_energy() {
    let mut env = Env::new();
    let (drop_id, _) = closed_drop(&mut env, 256, 100, 1);
    let deadline = env.drop_record(drop_id).entry_closes.timestamp_millis() + HOUR;
    env.set_time(deadline);
    let void = env.call(STRANGER, "voidUnrevealed", &drop_id).unwrap();
    println!("ENERGY voidUnrevealed (256 entries): {}", energy(&void));
}

/// `cancelDrop` logs at most `MAX_REVOKES_PER_CALL` `Revoke` events: measure
/// it with no tickets, 1, 32 and `MAX_REVOKES_PER_CALL` valid tickets, and
/// with more, followed by `emitCancelRevokes`.
#[test]
fn cancel_energy() {
    let mut env = Env::new();
    let open = env.create_drop(&env.drop_params());
    let open_cancel = energy(&env.cancel(open).unwrap());
    println!("ENERGY cancelDrop, open drop: {open_cancel}");

    let batch = MAX_REVOKES_PER_CALL;
    let mut figures = Vec::new();
    for valid in [1u32, MAX_TICKETS_PER_RESERVATION, batch] {
        let (drop_id, _) = env.drop_with_tickets(valid);
        let update = env.cancel(drop_id).unwrap();
        assert_eq!(events(&update).len(), valid as usize + 1);
        let used = energy(&update);
        println!("ENERGY cancelDrop, drawn, {valid} valid tickets: {used}");
        assert!(used < BUDGET, "cancelDrop used {used}");
        figures.push((valid, used));
        env.set_time(env.now() + MINUTE);
    }
    let (n1, e1) = figures[0];
    let (n2, e2) = figures[figures.len() - 1];
    println!(
        "ENERGY cancelDrop per revoke event: {:.1}",
        (e2 - e1) as f64 / f64::from(n2 - n1)
    );

    // More tickets than one call logs: the rest follow in batches.
    let valid = 2 * batch + 7;
    let (drop_id, _) = env.drop_with_tickets(valid);
    let update = env.cancel(drop_id).unwrap();
    assert_eq!(events(&update).len(), batch as usize + 1);
    println!(
        "ENERGY cancelDrop, drawn, {valid} valid tickets (logs {batch}): {}",
        energy(&update)
    );
    let full = env.call(STRANGER, "emitCancelRevokes", &drop_id).unwrap();
    assert_eq!(events(&full).len(), batch as usize);
    println!(
        "ENERGY emitCancelRevokes, {batch} events: {}",
        energy(&full)
    );
    let rest = env.call(STRANGER, "emitCancelRevokes", &drop_id).unwrap();
    assert_eq!(events(&rest).len(), 7);
    println!("ENERGY emitCancelRevokes, 7 events: {}", energy(&rest));
}

/// The full-scale figures: `MAX_ENTRIES_PER_DROP` entries (one of them a
/// "whale" asking for `MAX_CAP_PER_FAN` seats), a draw ranked in full pages
/// and checked against a recompute, the whale's lapse handing
/// `MAX_CAP_PER_FAN` seats to as many waiting entries, a lapse and a return
/// that each hand a seat on, a cancellation of a drop at `MAX_SUPPLY`
/// tickets, and a page on a small drop in the same, large contract. Ignored
/// by default (it sends 100,000 entries); see the module comment.
#[test]
#[ignore]
fn full_scale_energy() {
    let mut env = Env::new();
    let entries = MAX_ENTRIES_PER_DROP;
    let supply = MAX_SUPPLY;
    let mut params = env.drop_params();
    params.supply = supply;
    params.cap_per_fan = MAX_CAP_PER_FAN;
    // Fans `0..entries - 1` ask for 1 seat; the whale, entered last, asks
    // for `MAX_CAP_PER_FAN`. Its key is searched so that the draw gives it
    // every seat it asks for.
    let small: Vec<(DropKey, u32)> = (0..entries - 1).map(|n| (drop_key(n), 1)).collect();
    let whale = (0u32..)
        .map(|n| hash(format!("whale|{n}").as_bytes()))
        .find(|key| {
            let mut all = small.clone();
            all.push((*key, MAX_CAP_PER_FAN));
            let expected = recompute_draw(SECRET, BLOCK_HASH, &all, supply);
            expected
                .ranked
                .iter()
                .any(|r| r.1 == entries - 1 && r.3 == MAX_CAP_PER_FAN)
        })
        .unwrap();
    let drop_id = env.create_drop(&params);
    env.set_time(params.entry_opens.timestamp_millis());
    let mut enter_energy = Vec::new();
    for (key, quantity) in &small {
        enter_energy.push(energy(&env.enter(drop_id, *key, *quantity).unwrap()));
    }
    enter_energy.push(energy(&env.enter(drop_id, whale, MAX_CAP_PER_FAN).unwrap()));
    println!(
        "ENERGY enter (index 0 / 1,000 / 10,000 / {}): {} / {} / {} / {}",
        entries - 1,
        enter_energy[0],
        enter_energy[1_000],
        enter_energy[10_000],
        enter_energy[entries as usize - 1]
    );
    // The entry limit holds.
    assert_eq!(
        env.enter(drop_id, drop_key(entries), 1).unwrap_err(),
        ContractError::TooManyEntries
    );
    env.set_time(params.entry_closes.timestamp_millis());

    let reveal = energy(&env.reveal_by(OPERATOR, drop_id).unwrap());
    println!("ENERGY draw (reveal), {entries} entries: {reveal}");
    let pages = env.rank_all(drop_id, MAX_DRAW_PAGE);
    assert_eq!(pages.len(), entries.div_ceil(MAX_DRAW_PAGE) as usize);
    let page_energy: Vec<u64> = pages.iter().map(energy).collect();
    let max_page = *page_energy.iter().max().unwrap();
    println!(
        "ENERGY drawPage, {MAX_DRAW_PAGE} keys: first {} / last {} / max {max_page} / total {} over {} pages",
        page_energy[0],
        page_energy[page_energy.len() - 1],
        page_energy.iter().sum::<u64>(),
        page_energy.len()
    );
    assert!(max_page < PAGE_BUDGET);

    // The paged draw equals the full recompute.
    let all = env.entries_of(drop_id);
    let expected = recompute_draw(SECRET, BLOCK_HASH, &all, supply);
    let order = env.draw_order(drop_id);
    assert_eq!(order.len(), entries as usize);
    for (item, (rank, index, quantity, allocated)) in order.iter().zip(&expected.ranked) {
        assert_eq!(
            (item.rank, item.drop_key, item.quantity, item.allocated),
            (*rank, all[*index as usize].0, *quantity, *allocated)
        );
    }
    let record = env.drop_record(drop_id);
    assert_eq!(record.status, DropStatus::Drawn);
    assert_eq!(record.next_waitlist_rank, expected.next_waitlist_rank);
    assert_eq!(env.entry(drop_id, whale).allocated, MAX_CAP_PER_FAN);

    // Two small winners other than the whale: one buys (to return later),
    // one never buys (to lapse).
    let winners: Vec<DropKey> = order
        .iter()
        .filter(|i| i.allocated == 1 && i.quantity == 1)
        .map(|i| i.drop_key)
        .take(2)
        .collect();
    let holders = env.buy(drop_id, winners[0], 1, payment_hash(1));
    env.set_time(record.draw_buy_by.unwrap().timestamp_millis());

    // The whale lapses: every one of its seats goes to a different waiting
    // entry, deep in the 100,000-entry drop.
    let first_receiver = env.drop_record(drop_id).next_waitlist_rank;
    let max = env.lapse(drop_id, whale).unwrap();
    let ranks: Vec<u32> = events(&max)
        .iter()
        .filter_map(|e| match e {
            Event::Reallocated(r) => Some(r.rank),
            _ => None,
        })
        .collect();
    assert_eq!(ranks.len(), MAX_CAP_PER_FAN as usize);
    assert_eq!(ranks[0], first_receiver);
    assert!(ranks.windows(2).all(|w| w[1] == w[0] + 1));
    println!(
        "ENERGY lapse, {MAX_CAP_PER_FAN} seats to {MAX_CAP_PER_FAN} entries (ranks {} to {}) of {entries}: {}",
        ranks[0],
        ranks[ranks.len() - 1],
        energy(&max)
    );
    assert!(energy(&max) < BUDGET);

    // A small winner lapses, and a ticket is returned: each hands one seat on.
    let next = env.drop_record(drop_id).next_waitlist_rank;
    let lapse = env.lapse(drop_id, winners[1]).unwrap();
    assert!(matches!(
        events(&lapse).last(),
        Some(Event::Reallocated(ReallocatedEvent { rank, .. })) if *rank == next
    ));
    println!(
        "ENERGY lapse, 1 seat to rank {next} of {entries}: {}",
        energy(&lapse)
    );
    let ret = env.return_ticket(&holders[0]).unwrap();
    assert!(events(&ret).iter().any(
        |e| matches!(e, Event::Reallocated(ReallocatedEvent { rank, .. }) if *rank == next + 1)
    ));
    println!(
        "ENERGY returnTicket with a reallocation to rank {} of {entries}: {}",
        next + 1,
        energy(&ret)
    );
    let tail: Vec<DrawOrderItem> = env
        .view(
            "drawOrder",
            &DrawOrderParams {
                drop_id,
                from_rank: entries - 100,
                limit: 100,
            },
        )
        .unwrap();
    assert_eq!(tail.len(), 100);
    assert_eq!(tail[99].rank, entries - 1);
    env.check_invariants(drop_id);

    // A page on a fresh, small drop in this large contract.
    let (small_drop, _) = closed_drop(&mut env, 2 * MAX_DRAW_PAGE + 10, 1, 1);
    env.reveal_by(OPERATOR, small_drop).unwrap();
    let keys = env.sorted_keys(small_drop);
    let page = env
        .draw_page(small_drop, &keys[..MAX_DRAW_PAGE as usize])
        .unwrap();
    println!(
        "ENERGY drawPage, {MAX_DRAW_PAGE} keys, fresh {}-entry drop, large contract: {}",
        2 * MAX_DRAW_PAGE + 10,
        energy(&page)
    );

    // A cancellation at `MAX_SUPPLY` valid tickets: every one gets exactly
    // one `Revoke`, in batches.
    let (cancel_drop_id, ticket_holders) = env.drop_with_tickets(supply);
    let cancel = env.cancel(cancel_drop_id).unwrap();
    let mut revoked = events(&cancel)
        .iter()
        .filter(|e| matches!(e, Event::Revoke(_)))
        .count();
    let mut emit_energy = Vec::new();
    loop {
        match env.call(STRANGER, "emitCancelRevokes", &cancel_drop_id) {
            Ok(update) => {
                revoked += events(&update).len();
                emit_energy.push(energy(&update));
            }
            Err(e) => {
                assert_eq!(e, ContractError::NoRevokesPending);
                break;
            }
        }
    }
    assert_eq!(revoked, ticket_holders.len());
    assert_eq!(revoked as u32, supply);
    println!(
        "ENERGY cancelDrop at {supply} valid tickets: {} / emitCancelRevokes first / last of {}: {} / {}",
        energy(&cancel),
        emit_energy.len(),
        emit_energy[0],
        emit_energy[emit_energy.len() - 1]
    );

    let sizes = [MAX_TICKETS_PER_RESERVATION];
    let confirm_drop = env.drawn_drop(sizes[0], sizes[0], &sizes);
    let id = env.reserve(confirm_drop, drop_key(0), sizes[0]).unwrap();
    let holders = env.fresh_holders(sizes[0]);
    let refs: Vec<&Holder> = holders.iter().collect();
    let confirm = env.confirm(id, payment_hash(77), &refs).unwrap();
    println!(
        "ENERGY confirm, {} tickets, fresh drop, large contract: {}",
        sizes[0],
        energy(&confirm)
    );
}
