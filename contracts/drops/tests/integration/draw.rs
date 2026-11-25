//! `enter`, `draw` and `drawPage`, with the draw recomputed independently in
//! plain Rust.

use crate::common::*;
use concordium_smart_contract_testing::Address;
use concordium_std::HashSha2256;
use fairseat_drops::*;

/// Create a drop and move to its entry window.
fn open_drop(env: &mut Env, supply: u32, cap: u32) -> (DropId, CreateDropParams) {
    let mut params = env.drop_params();
    params.supply = supply;
    params.cap_per_fan = cap;
    let drop_id = env.create_drop(&params);
    env.set_time(params.entry_opens.timestamp_millis());
    (drop_id, params)
}

#[test]
fn enter_records_entries_and_the_entries_hash() {
    let mut env = Env::new();
    let (drop_id, _) = open_drop(&mut env, 4, 2);
    let update = env
        .call(
            alias(OPERATOR, 2),
            "enter",
            &EnterParams {
                drop_id,
                drop_key: drop_key(0),
                quantity: 2,
                proof_hash: proof_hash(0),
            },
        )
        .unwrap();
    assert_eq!(
        events(&update),
        vec![Event::EntryAdded(EntryAddedEvent {
            drop_id,
            index: 0,
            drop_key: drop_key(0),
            quantity: 2,
            proof_hash: proof_hash(0),
        })]
    );
    env.enter(drop_id, drop_key(1), 1).unwrap();

    let entry = env.entry(drop_id, drop_key(0));
    assert_eq!(
        entry,
        EntryView {
            index: 0,
            drop_key: drop_key(0),
            quantity: 2,
            proof_hash: proof_hash(0),
            rank: None,
            allocated: 0,
            bought: 0,
            returned: 0,
            lapsed: 0,
            buy_by: None,
            open_reservation: None,
        }
    );
    assert_eq!(env.entry(drop_id, drop_key(1)).index, 1);
    let expected = recompute_draw(SECRET, BLOCK_HASH, &[(drop_key(0), 2), (drop_key(1), 1)], 4);
    let record = env.drop_record(drop_id);
    assert_eq!(record.entry_count, 2);
    assert_eq!(record.entries_hash, HashSha2256(expected.entries_hash));
    assert_eq!(env.stats(drop_id).entries, 2);
    assert_eq!(
        env.view::<EntryView>(
            "entry",
            &EntryParams {
                drop_id,
                drop_key: drop_key(9)
            }
        )
        .unwrap_err(),
        ContractError::EntryNotFound
    );
    assert_eq!(
        env.view::<Vec<DrawOrderItem>>(
            "drawOrder",
            &DrawOrderParams {
                drop_id,
                from_rank: 0,
                limit: 10
            }
        )
        .unwrap_err(),
        ContractError::WrongDropStatus
    );
}

#[test]
fn enter_checks_role_window_quantity_and_duplicates() {
    let mut env = Env::new();
    let mut params = env.drop_params();
    params.supply = 4;
    params.cap_per_fan = 2;
    let drop_id = env.create_drop(&params);
    let opens = params.entry_opens.timestamp_millis();
    let closes = params.entry_closes.timestamp_millis();
    let enter = |env: &mut Env, sender, n: u32, quantity: u32| {
        env.call(
            sender,
            "enter",
            &EnterParams {
                drop_id,
                drop_key: drop_key(n),
                quantity,
                proof_hash: proof_hash(n),
            },
        )
    };

    // Before the window.
    env.set_time(opens - 1);
    assert_eq!(
        enter(&mut env, OPERATOR, 0, 1).unwrap_err(),
        ContractError::OutsideEntryWindow
    );
    env.set_time(opens);
    enter(&mut env, OPERATOR, 0, 1).unwrap();
    for sender in [ORGANISER, ADMIN, OTHER_OPERATOR, STRANGER] {
        assert_eq!(
            enter(&mut env, sender, 1, 1).unwrap_err(),
            ContractError::NotAuthorized
        );
    }
    assert_eq!(
        enter(&mut env, OPERATOR, 0, 1).unwrap_err(),
        ContractError::EntryAlreadyExists
    );
    assert_eq!(
        enter(&mut env, OPERATOR, 1, 0).unwrap_err(),
        ContractError::InvalidQuantity
    );
    assert_eq!(
        enter(&mut env, OPERATOR, 1, 3).unwrap_err(),
        ContractError::InvalidQuantity
    );
    assert_eq!(
        env.call(
            OPERATOR,
            "enter",
            &EnterParams {
                drop_id: 7,
                drop_key: drop_key(1),
                quantity: 1,
                proof_hash: proof_hash(1),
            }
        )
        .unwrap_err(),
        ContractError::DropNotFound
    );
    env.set_time(closes - 1);
    enter(&mut env, alias(OPERATOR, 1), 1, 2).unwrap();
    // The window closes at `entry_closes`.
    env.set_time(closes);
    assert_eq!(
        enter(&mut env, OPERATOR, 2, 1).unwrap_err(),
        ContractError::OutsideEntryWindow
    );
    // After the draw the drop is no longer open.
    env.draw(drop_id).unwrap();
    assert_eq!(
        enter(&mut env, OPERATOR, 2, 1).unwrap_err(),
        ContractError::WrongDropStatus
    );

    // A drop key may enter different drops.
    let other = env.create_drop(&env.drop_params());
    env.set_time(env.drop_record(other).entry_opens.timestamp_millis());
    env.enter(other, drop_key(0), 1).unwrap();
}

#[test]
fn draw_checks_role_time_and_secret() {
    let mut env = Env::new();
    let (drop_id, params) = open_drop(&mut env, 2, 1);
    env.enter(drop_id, drop_key(0), 1).unwrap();
    let draw = |env: &mut Env, sender, secret: [u8; 32]| {
        env.call(
            sender,
            "draw",
            &DrawParams {
                drop_id,
                secret: DrawSecret(secret),
                block_hash: HashSha2256(BLOCK_HASH),
            },
        )
    };
    let closes = params.entry_closes.timestamp_millis();
    env.set_time(closes - 1);
    assert_eq!(
        draw(&mut env, OPERATOR, SECRET).unwrap_err(),
        ContractError::EntriesStillOpen
    );
    env.set_time(closes);
    for sender in [ADMIN, OTHER_OPERATOR, OTHER_ORGANISER, STRANGER] {
        assert_eq!(
            draw(&mut env, sender, SECRET).unwrap_err(),
            ContractError::NotAuthorized
        );
    }
    let mut wrong = SECRET;
    wrong[31] ^= 1;
    assert_eq!(
        draw(&mut env, OPERATOR, wrong).unwrap_err(),
        ContractError::WrongSecret
    );
    // The organiser may draw too, through an alias. With an entry, the
    // reveal leaves the drop `Drawing` until the entry is ranked.
    draw(&mut env, alias(ORGANISER, 5), SECRET).unwrap();
    assert_eq!(env.drop_record(drop_id).status, DropStatus::Drawing);
    assert_eq!(
        draw(&mut env, OPERATOR, SECRET).unwrap_err(),
        ContractError::WrongDropStatus
    );
    env.rank_all(drop_id, MAX_DRAW_PAGE);
    assert_eq!(env.drop_record(drop_id).status, DropStatus::Drawn);
    assert_eq!(
        draw(&mut env, OPERATOR, SECRET).unwrap_err(),
        ContractError::WrongDropStatus
    );
}

/// Invariant 6: the draw is reproducible from the secret, the block hash and
/// the entries, and the pages reproduce exactly the single-pass order.
#[test]
fn draw_is_reproducible_outside_the_contract() {
    let mut env = Env::new();
    let quantities: Vec<u32> = (0..40).map(|n| 1 + n % 3).collect();
    let (drop_id, _) = open_drop(&mut env, 23, 3);
    let mut entries = Vec::new();
    for (n, quantity) in quantities.iter().enumerate() {
        env.enter(drop_id, drop_key(n as u32), *quantity).unwrap();
        entries.push((drop_key(n as u32), *quantity));
    }
    let closes = env.drop_record(drop_id).entry_closes.timestamp_millis();
    env.set_time(closes + 5 * SECOND);
    let block_hash = [0x42; 32];
    let update = env
        .call(
            OPERATOR,
            "draw",
            &DrawParams {
                drop_id,
                secret: DrawSecret(SECRET),
                block_hash: HashSha2256(block_hash),
            },
        )
        .unwrap();

    let expected = recompute_draw(SECRET, block_hash, &entries, 23);
    assert_eq!(expected.allocated_total, 23);
    assert_eq!(
        events(&update),
        vec![Event::DrawRevealed(DrawRevealedEvent {
            drop_id,
            secret: DrawSecret(SECRET),
            block_hash: HashSha2256(block_hash),
            entries_hash: HashSha2256(expected.entries_hash),
            seed: HashSha2256(expected.seed),
            entry_count: 40,
        })]
    );
    let record = env.drop_record(drop_id);
    assert_eq!(record.status, DropStatus::Drawing);
    assert_eq!(
        (
            record.ranked,
            record.last_ranked,
            record.allocated,
            record.unsold
        ),
        (0, None, 0, 23)
    );
    assert!(env.draw_order(drop_id).is_empty());

    // Pages of 7 from anyone, in the recomputed order.
    let sorted: Vec<DropKey> = expected
        .ranked
        .iter()
        .map(|(_, index, _, _)| entries[*index as usize].0)
        .collect();
    assert_eq!(env.sorted_keys(drop_id), sorted);
    let page_time = env.now() + MINUTE;
    env.set_time(page_time);
    for (n, chunk) in sorted.chunks(7).enumerate() {
        let update = env.draw_page(drop_id, chunk).unwrap();
        let mut expected_events = vec![Event::DrawPageRanked(DrawPageRankedEvent {
            drop_id,
            from_rank: 7 * n as u32,
            count: chunk.len() as u32,
        })];
        if 7 * n + chunk.len() == 40 {
            expected_events.push(Event::DrawCompleted(DrawCompletedEvent {
                drop_id,
                entry_count: 40,
                allocated_total: 23,
                unsold: 0,
                buy_by: ts(page_time + BUY_WINDOW),
            }));
        } else {
            assert_eq!(env.drop_record(drop_id).status, DropStatus::Drawing);
        }
        assert_eq!(events(&update), expected_events);
    }

    // The full order through the view, and through pages of 7.
    let order = env.draw_order(drop_id);
    assert_eq!(order.len(), entries.len());
    for (item, (rank, index, quantity, allocated)) in order.iter().zip(&expected.ranked) {
        assert_eq!(item.rank, *rank);
        assert_eq!(item.drop_key, entries[*index as usize].0);
        assert_eq!(item.quantity, *quantity);
        assert_eq!(item.allocated, *allocated);
        assert_eq!(item.bought, 0);
        let entry = env.entry(drop_id, item.drop_key);
        assert_eq!(entry.rank, Some(*rank));
        assert_eq!(entry.index, *index);
        // Every allocation made by the draw shares the deadline set when the
        // last page was ranked.
        let deadline = (*allocated > 0).then(|| ts(page_time + BUY_WINDOW));
        assert_eq!((item.buy_by, entry.buy_by), (deadline, deadline));
    }
    let mut paged = Vec::new();
    let mut from_rank = 0;
    loop {
        let page: Vec<DrawOrderItem> = env
            .view(
                "drawOrder",
                &DrawOrderParams {
                    drop_id,
                    from_rank,
                    limit: 7,
                },
            )
            .unwrap();
        if page.is_empty() {
            break;
        }
        assert!(page.len() <= 7);
        from_rank += page.len() as u32;
        paged.extend(page);
    }
    assert_eq!(paged, order);

    let record = env.drop_record(drop_id);
    assert_eq!(
        record.draw,
        Some(DrawRecord {
            secret: DrawSecret(SECRET),
            block_hash: HashSha2256(block_hash),
            seed: HashSha2256(expected.seed),
        })
    );
    assert_eq!(record.status, DropStatus::Drawn);
    assert_eq!(record.ranked, 40);
    assert_eq!(record.next_waitlist_rank, expected.next_waitlist_rank);
    assert_eq!(
        record.draw_winners,
        expected.ranked.iter().filter(|r| r.3 > 0).count() as u32
    );
    assert_eq!(record.draw_buy_by, Some(ts(page_time + BUY_WINDOW)));
    let last = *expected.ranked.last().unwrap();
    assert_eq!(
        record.last_ranked,
        Some(LastRanked {
            score: HashSha2256(score(expected.seed, &entries[last.1 as usize].0)),
            index: last.1,
        })
    );
    let stats = env.stats(drop_id);
    assert_eq!(stats.allocated, 23);
    assert_eq!(stats.unsold, 0);
    env.check_invariants(drop_id);

    // A different block hash gives a different order.
    let other = recompute_draw(SECRET, [0x43; 32], &entries, 23);
    assert_ne!(other.ranked, expected.ranked);
}

/// The paged draw equals a full recompute for every page size, including
/// one key per page and one page for everything, with quantities that leave
/// a partial allocation and a waitlist.
#[test]
fn paged_draw_equals_a_full_recompute_for_any_page_size() {
    let mut env = Env::new();
    let quantities: Vec<u32> = (0..61).map(|n| 1 + (n * 7) % 4).collect();
    let supply = 50;
    let mut first_order: Option<Vec<DrawOrderItem>> = None;
    for page in [1u32, 2, 5, 16, 60, 61, MAX_DRAW_PAGE] {
        let (drop_id, _) = open_drop(&mut env, supply, 4);
        for (n, quantity) in quantities.iter().enumerate() {
            env.enter(drop_id, drop_key(n as u32), *quantity).unwrap();
        }
        let closes = env.drop_record(drop_id).entry_closes.timestamp_millis();
        env.set_time(closes);
        env.reveal_by(OPERATOR, drop_id).unwrap();
        let pages = env.rank_all(drop_id, page);
        assert_eq!(pages.len(), 61usize.div_ceil(page as usize));

        let entries = env.entries_of(drop_id);
        let expected = recompute_draw(SECRET, BLOCK_HASH, &entries, supply);
        let order = env.draw_order(drop_id);
        let got: Vec<(u32, DropKey, u32, u32)> = order
            .iter()
            .map(|i| (i.rank, i.drop_key, i.quantity, i.allocated))
            .collect();
        let want: Vec<(u32, DropKey, u32, u32)> = expected
            .ranked
            .iter()
            .map(|(rank, index, quantity, allocated)| {
                (*rank, entries[*index as usize].0, *quantity, *allocated)
            })
            .collect();
        assert_eq!(got, want, "page size {page}");
        let record = env.drop_record(drop_id);
        assert_eq!(record.status, DropStatus::Drawn);
        assert_eq!(record.next_waitlist_rank, expected.next_waitlist_rank);
        assert_eq!(record.allocated, expected.allocated_total);
        assert_eq!(record.unsold, supply - expected.allocated_total);
        env.check_invariants(drop_id);
        // Every page size gives the same order (the drops share their inputs).
        let comparable: Vec<DrawOrderItem> = order
            .into_iter()
            .map(|mut item| {
                item.buy_by = None;
                item
            })
            .collect();
        match &first_order {
            None => first_order = Some(comparable),
            Some(first) => assert_eq!(&comparable, first, "page size {page}"),
        }
        env.set_time(env.now() + MINUTE);
    }
}

/// Every way to send a key that does not continue the order is refused, and
/// a refused page changes nothing.
#[test]
fn draw_page_refuses_anything_but_the_next_keys_in_order() {
    let mut env = Env::new();
    let (drop_id, _) = open_drop(&mut env, 4, 2);
    for n in 0..12 {
        env.enter(drop_id, drop_key(n), 1 + n % 2).unwrap();
    }
    // Another drop with its own entries.
    let (other, _) = open_drop(&mut env, 4, 2);
    env.enter(other, drop_key(100), 1).unwrap();

    // Before the reveal.
    assert_eq!(
        env.draw_page(drop_id, &[drop_key(0)]).unwrap_err(),
        ContractError::WrongDropStatus
    );
    let closes = env.drop_record(drop_id).entry_closes.timestamp_millis();
    env.set_time(closes);
    env.reveal_by(OPERATOR, drop_id).unwrap();
    let sorted = env.sorted_keys(drop_id);
    let before = env.drop_record(drop_id);

    // Only the operator and the organiser send pages.
    for sender in [STRANGER, ADMIN, OTHER_OPERATOR, OTHER_ORGANISER] {
        assert_eq!(
            env.draw_page_by(sender, drop_id, &sorted[..1]).unwrap_err(),
            ContractError::NotAuthorized
        );
    }

    let refused = |env: &mut Env, keys: &[DropKey]| env.draw_page(drop_id, keys).unwrap_err();
    // Empty and oversized pages.
    assert_eq!(refused(&mut env, &[]), ContractError::InvalidDrawPage);
    let oversized = vec![sorted[0]; MAX_DRAW_PAGE as usize + 1];
    assert_eq!(
        refused(&mut env, &oversized),
        ContractError::InvalidDrawPage
    );
    // Unknown keys, and a key of another drop.
    assert_eq!(
        refused(&mut env, &[sorted[0], drop_key(99)]),
        ContractError::EntryNotFound
    );
    assert_eq!(
        refused(&mut env, &[drop_key(100)]),
        ContractError::EntryNotFound
    );
    assert_eq!(
        env.call(
            STRANGER,
            "drawPage",
            &DrawPageParams {
                drop_id: 77,
                drop_keys: vec![sorted[0]]
            }
        )
        .unwrap_err(),
        ContractError::DropNotFound
    );
    // Wrong order inside a page, and a duplicate.
    assert_eq!(
        refused(&mut env, &[sorted[1], sorted[0]]),
        ContractError::DrawOrderViolated
    );
    assert_eq!(
        refused(&mut env, &[sorted[0], sorted[0]]),
        ContractError::DrawOrderViolated
    );
    // Rejected pages change nothing.
    assert_eq!(env.drop_record(drop_id), before);
    assert!(env.draw_order(drop_id).is_empty());

    // An organiser alias may send pages too.
    env.draw_page_by(alias(ORGANISER, 3), drop_id, &sorted[..2])
        .unwrap();
    env.draw_page_by(alias(OPERATOR, 3), drop_id, &sorted[2..3])
        .unwrap();
    // A page that skips a key is accepted, and the skipped key can never be
    // ranked afterwards, because it is lower than everything after it. That
    // is why only the operator and the organiser may send pages.
    assert_eq!(
        refused(&mut env, &[sorted[4], sorted[3]]),
        ContractError::DrawOrderViolated
    );
    env.draw_page(drop_id, &[sorted[3], sorted[5]]).unwrap();
    assert_eq!(
        refused(&mut env, &[sorted[4]]),
        ContractError::DrawOrderViolated
    );
    let stuck = env.drop_record(drop_id);
    assert_eq!(stuck.status, DropStatus::Drawing);
    assert_eq!(stuck.ranked, 5);
    // An already ranked key, alone or repeated in a later page.
    assert_eq!(
        refused(&mut env, &[sorted[0]]),
        ContractError::DrawOrderViolated
    );
    assert_eq!(
        refused(&mut env, &[sorted[5]]),
        ContractError::DrawOrderViolated
    );
    assert_eq!(env.drop_record(drop_id), stuck);
    // The rest can be ranked, but the count never reaches the entry count.
    env.draw_page(drop_id, &sorted[6..]).unwrap();
    let stuck = env.drop_record(drop_id);
    assert_eq!((stuck.status, stuck.ranked), (DropStatus::Drawing, 11));
    // The only way out is a visible cancellation.
    env.cancel(drop_id).unwrap();
    let cancellation = env.drop_record(drop_id).cancellation.unwrap();
    assert_eq!(cancellation.phase, CancelPhase::Drawing);
}

/// A skipped key makes the draw impossible to complete, so the pages that
/// do complete are exactly the sorted permutation. Here the draw is
/// completed correctly, then a page after completion is refused.
#[test]
fn draw_page_after_completion_is_refused() {
    let mut env = Env::new();
    let drop_id = env.drawn_drop(4, 2, &[1, 2, 1]);
    let sorted = env.sorted_keys(drop_id);
    assert_eq!(env.drop_record(drop_id).status, DropStatus::Drawn);
    for keys in [&sorted[..1], &sorted[2..], &[drop_key(9)][..]] {
        assert_eq!(
            env.draw_page(drop_id, keys).unwrap_err(),
            ContractError::WrongDropStatus
        );
    }
    env.check_invariants(drop_id);
}

/// While the drop is `Drawing` nothing can be entered, reserved, lapsed or
/// voided; the views show the ranked prefix; the organiser may cancel.
#[test]
fn nothing_but_ranking_and_cancelling_while_drawing() {
    let mut env = Env::new();
    let (drop_id, params) = open_drop(&mut env, 3, 2);
    for n in 0..6 {
        env.enter(drop_id, drop_key(n), 2).unwrap();
    }
    let closes = params.entry_closes.timestamp_millis();
    env.set_time(closes);
    env.reveal_by(OPERATOR, drop_id).unwrap();
    let sorted = env.sorted_keys(drop_id);
    env.draw_page(drop_id, &sorted[..2]).unwrap();

    let record = env.drop_record(drop_id);
    assert_eq!(record.status, DropStatus::Drawing);
    assert_eq!((record.ranked, record.allocated, record.unsold), (2, 3, 0));
    assert_eq!(record.next_waitlist_rank, 1);
    assert_eq!(record.draw_buy_by, None);
    let prefix = env.draw_order(drop_id);
    assert_eq!(
        prefix
            .iter()
            .map(|i| (i.drop_key, i.allocated, i.buy_by))
            .collect::<Vec<_>>(),
        vec![(sorted[0], 2, None), (sorted[1], 1, None)]
    );
    assert_eq!(env.entry(drop_id, sorted[1]).rank, Some(1));
    assert_eq!(env.entry(drop_id, sorted[2]).rank, None);
    env.check_invariants(drop_id);

    assert_eq!(
        env.enter(drop_id, drop_key(50), 1).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(
        env.reserve(drop_id, sorted[0], 1).unwrap_err(),
        ContractError::WrongDropStatus
    );
    env.set_time(closes + BUY_WINDOW + HOUR);
    assert_eq!(
        env.lapse(drop_id, sorted[0]).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(
        env.call(STRANGER, "voidUnrevealed", &drop_id).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(
        env.reveal_by(OPERATOR, drop_id).unwrap_err(),
        ContractError::WrongDropStatus
    );

    // The organiser cancels mid-draw: the phase says so, and ranking stops.
    let update = env.cancel(drop_id).unwrap();
    assert_eq!(
        events(&update),
        vec![Event::DropCancelled(DropCancelledEvent {
            drop_id,
            kind: CancelKind::Organiser,
            phase: CancelPhase::Drawing,
            by: Address::Account(ORGANISER),
            reason: "venue unavailable".to_string(),
            valid_tickets: 0,
        })]
    );
    assert_eq!(
        env.draw_page(drop_id, &sorted[2..]).unwrap_err(),
        ContractError::WrongDropStatus
    );
    assert_eq!(env.draw_order(drop_id).len(), 2);
    assert_eq!(env.stats(drop_id).refunds_due, 0);
}

/// The buy window of the draw's allocations starts when the last page is
/// ranked, so a slow draw never eats into the time to buy.
#[test]
fn the_buy_window_starts_when_the_draw_completes() {
    let mut env = Env::new();
    let (drop_id, params) = open_drop(&mut env, 2, 1);
    for n in 0..3 {
        env.enter(drop_id, drop_key(n), 1).unwrap();
    }
    env.set_time(params.entry_closes.timestamp_millis());
    env.reveal_by(OPERATOR, drop_id).unwrap();
    let sorted = env.sorted_keys(drop_id);
    env.draw_page(drop_id, &sorted[..1]).unwrap();
    // The last page lands long after the first.
    let completed = env.now() + 2 * BUY_WINDOW;
    env.set_time(completed);
    env.draw_page(drop_id, &sorted[1..]).unwrap();
    let deadline = ts(completed + BUY_WINDOW);
    assert_eq!(env.drop_record(drop_id).draw_buy_by, Some(deadline));
    for (key, buy_by) in [
        (sorted[0], Some(deadline)),
        (sorted[1], Some(deadline)),
        (sorted[2], None),
    ] {
        assert_eq!(env.entry(drop_id, key).buy_by, buy_by);
    }
    // The first winner can still buy, and cannot be lapsed yet.
    assert_eq!(
        env.lapse(drop_id, sorted[0]).unwrap_err(),
        ContractError::BuyWindowOpen
    );
    env.set_time(completed + BUY_WINDOW - 1);
    env.buy(drop_id, sorted[0], 1, payment_hash(0));
    env.set_time(completed + BUY_WINDOW);
    assert_eq!(
        env.reserve(drop_id, sorted[1], 1).unwrap_err(),
        ContractError::BuyWindowClosed
    );
    env.lapse(drop_id, sorted[1]).unwrap();
    // The waitlisted entry got the seat with its own, later deadline.
    assert_eq!(
        env.entry(drop_id, sorted[2]).buy_by,
        Some(ts(completed + 2 * BUY_WINDOW))
    );
    env.check_invariants(drop_id);
}

#[test]
fn draw_with_spare_supply_and_with_no_entries() {
    let mut env = Env::new();
    // 3 fans want 5 tickets, 8 seats: everyone is fully allocated.
    let drop_id = env.drawn_drop(8, 2, &[2, 1, 2]);
    let record = env.drop_record(drop_id);
    assert_eq!(record.next_waitlist_rank, 3);
    assert_eq!(record.draw_winners, 3);
    let stats = env.stats(drop_id);
    assert_eq!((stats.allocated, stats.unsold), (5, 3));
    assert!(
        env.draw_order(drop_id)
            .iter()
            .all(|item| item.allocated == item.quantity)
    );
    env.check_invariants(drop_id);

    // No entries at all: the reveal completes the draw on its own.
    let mut params = env.drop_params();
    params.supply = 8;
    let drop_id = env.create_drop(&params);
    env.set_time(params.entry_closes.timestamp_millis());
    let update = env.reveal_by(OPERATOR, drop_id).unwrap();
    let evs = events(&update);
    assert_eq!(evs.len(), 2);
    assert!(matches!(&evs[0], Event::DrawRevealed(e) if e.entry_count == 0));
    assert_eq!(
        evs[1],
        Event::DrawCompleted(DrawCompletedEvent {
            drop_id,
            entry_count: 0,
            allocated_total: 0,
            unsold: 8,
            buy_by: ts(env.now() + BUY_WINDOW),
        })
    );
    let record = env.drop_record(drop_id);
    assert_eq!(record.status, DropStatus::Drawn);
    let stats = env.stats(drop_id);
    assert_eq!((stats.allocated, stats.unsold), (0, 8));
    assert!(env.draw_order(drop_id).is_empty());
    assert_eq!(record.next_waitlist_rank, 0);
    assert_eq!(
        env.draw_page(drop_id, &[drop_key(0)]).unwrap_err(),
        ContractError::WrongDropStatus
    );
    env.check_invariants(drop_id);
}

#[test]
fn draw_allocates_partially_at_the_boundary() {
    let mut env = Env::new();
    // Every fan wants 2; 5 seats: two full, one partial, the rest waiting.
    let drop_id = env.drawn_drop(5, 2, &[2, 2, 2, 2, 2]);
    let allocations: Vec<u32> = env
        .draw_order(drop_id)
        .iter()
        .map(|item| item.allocated)
        .collect();
    assert_eq!(allocations, vec![2, 2, 1, 0, 0]);
    let record = env.drop_record(drop_id);
    assert_eq!(record.next_waitlist_rank, 2);
    assert_eq!(record.draw_winners, 3);
    env.check_invariants(drop_id);
}

#[test]
fn entries_view_lists_every_entry_in_index_order_and_rebuilds_the_entries_hash() {
    let mut env = Env::new();
    let (drop_id, _) = open_drop(&mut env, 4, 2);
    for n in 0..7u32 {
        env.enter(drop_id, drop_key(n), 1 + n % 2).unwrap();
    }
    // Paged reads, including a page that runs past the end, return each entry once, in index order.
    let mut items: Vec<EntriesItem> = Vec::new();
    for from in [0u32, 3, 6] {
        let page: Vec<EntriesItem> = env
            .view(
                "entries",
                &EntriesParams {
                    drop_id,
                    from_index: from,
                    limit: 3,
                },
            )
            .unwrap();
        items.extend(page);
    }
    assert_eq!(items.len(), 7);
    for (i, it) in items.iter().enumerate() {
        assert_eq!(it.index, i as u32);
        assert_eq!(it.drop_key, drop_key(i as u32));
        assert_eq!(it.quantity, 1 + (i as u32) % 2);
    }
    // The entries hash chain over the view equals the one the contract stores.
    let mut h = [0u8; 32];
    for it in &items {
        let mut buf = h.to_vec();
        buf.extend_from_slice(&it.drop_key.0);
        buf.extend_from_slice(&it.quantity.to_le_bytes());
        h = sha256(&buf);
    }
    let record = env.drop_record(drop_id);
    assert_eq!(record.entries_hash, HashSha2256(h));
    // Past the end and an unknown drop.
    let empty: Vec<EntriesItem> = env
        .view(
            "entries",
            &EntriesParams {
                drop_id,
                from_index: 50,
                limit: 3,
            },
        )
        .unwrap();
    assert!(empty.is_empty());
    assert_eq!(
        env.view::<Vec<EntriesItem>>(
            "entries",
            &EntriesParams {
                drop_id: 999,
                from_index: 0,
                limit: 3
            }
        )
        .unwrap_err(),
        ContractError::DropNotFound
    );
}
