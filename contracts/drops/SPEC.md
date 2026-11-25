# Fairseat drops contract: specification

Contract name `fairseat_drops`, concordium-std 11, built as a verifiable build with the schema embedded.
This is version 3 (crate version `3.0.0`), for a new instance; version 2 (instance `<13272,0>`) and version 1 (instance `<13214,0>`) stay as they were.
Version 3 ranks the draw in pages, so a drop takes up to 100,000 entries instead of 256, and its supply goes up to 20,000.
One contract holds the drop rules, the entries, the draw, the reservations, the payment records, the tickets and the refund obligations.
The same contract is the CIS-4 credential registry for tickets (credential type `FairseatTicket`), so a confirmed purchase and its ticket credentials are written in one transaction.
Money never touches the contract: contracts cannot hold Protocol-Level Tokens, so fans pay the organiser account to account over x402 and the contract records the obligation and the payment hash.

## Roles
- `admin`: the account that initialised the contract; it updates the registry metadata, the credential schema and credential metadata, and registers and removes revocation keys.
  It cannot create, change or cancel drops, and it cannot issue tickets.
- Revocation keys (registered by the admin): each can revoke any ticket with a signed `revokeCredentialOther`, as in the CIS-4 example; the ticket then owes its fan a refund.
- `organiser` of a drop: the account that sent `createDrop`; it is the payee and the only account that can cancel the drop.
  It may also reveal and rank the draw.
- `operator` of a drop: the box-office agent's account named in `createDrop`; it records entries, reveals and ranks the draw, and records reservations, confirmations, admissions and late payments.
- A ticket's holder: whoever holds the Ed25519 secret key of the ticket's holder id; it authorises a return with a signature.
- Anyone: `expire`, `lapse` and `voidUnrevealed`, each only when its time rule holds, and `emitCancelRevokes` for a cancelled drop.
- Every account comparison uses `is_alias` (an account has 2^24 aliases).

## Identifiers
- `DropId = u64`, sequential from 0.
- `DropKey = HashSha2256`: `HMAC(organiser secret, "fairseat/drop-key/v1|" + dropId + "|" + fanId)`, computed off chain; the contract never sees a fan key, so a fan cannot be linked across drops from chain data.
- `ReservationId = u64`, sequential from 0, global.
- `CredentialHolderId = PublicKeyEd25519`, one per ticket.
- `PaymentHash = HashSha2256`, the hash of the finalized x402 transfer.
- Hash scope: payment and refund hashes are unique per organiser, keyed by the first 29 bytes of the organiser's account address (shared by all its aliases), never contract-wide.
- `PaymentRef = { drop_id, payment_hash }` names a payment; it resolves only through the drop of the payment's own reservation.

## Constants
- `MAX_ENTRIES_PER_DROP = 100_000`.
  The draw is ranked in pages and every call that touches the draw order costs in proportion to its own work, so the limit only bounds the number of pages.
- `MAX_DRAW_PAGE = 400` drop keys per `drawPage`, so a full page stays well under 500,000 energy even in a full 100,000-entry drop (measured and recorded in `NOTES.md`).
- `MAX_SUPPLY = 20_000`.
- `MAX_CAP_PER_FAN = 1_000`: `lapse` hands every released seat to the waitlist in one call, so the seats one entry can hold bound its energy (measured and recorded in `NOTES.md`).
- `MAX_REVOKES_PER_CALL = 500` cancel `Revoke` events per `cancelDrop`, `voidUnrevealed` or `emitCancelRevokes` call.
- `MAX_TICKETS_PER_RESERVATION = 32`.
- `REVEAL_WINDOW = 1 hour`: the draw must be revealed before `entry_closes + REVEAL_WINDOW`.
- `MAX_STRING = 256` bytes for URLs and reasons; token ids at most 32 bytes.

## Init: `InitParams`
Same fields and serialization as Concordium's credential-registry example, so CIS-4 tools read it unchanged.
- `issuer_metadata: MetadataUrl`, `credential_type: CredentialType` (must be `FairseatTicket`), `schema: CredentialSchemaRef`, `issuer_account: Option<AccountAddress>` (ignored; `admin` is the sender), `issuer_key: PublicKeyEd25519`, `revocation_keys: Vec<PublicKeyEd25519>`.
- Logs the same `IssuerMetadata`, `RevocationKey` and `Schema` CIS-4 events as the example.

## Drop lifecycle
`Open` (entries accepted inside the window) -> `Drawing` (the draw is revealed and the entries are ranked in pages) -> `Drawn` (allocations fixed, reservations and confirmations allowed) -> optionally `Cancelled` (terminal).
`draw` goes from `Open` straight to `Drawn` when the drop has no entries.
`Open` -> `Cancelled` by the organiser at any time, or by anyone with `voidUnrevealed` once the reveal deadline has passed without a draw.
`Drawing` -> `Cancelled` and `Drawn` -> `Cancelled` by the organiser only; the drop records the phase it was cancelled in.
The status enum is `Open` 0, `Drawn` 1, `Cancelled` 2, `Drawing` 3 (appended in version 3, so earlier tags keep their values).

### `createDrop(CreateDropParams) -> DropId` (sender becomes the organiser)
- `operator: AccountAddress`
- `terms_hash: HashSha2256`, `terms_url: String` (the full terms JSON is published off chain; its hash is anchored here before the drop opens)
- `token_id: String` (for example `EUDemo`), `token_decimals: u8`, `price: u64` (atomic units per ticket)
- `supply: u32` (1..=`MAX_SUPPLY`), `cap_per_fan: u32` (1..=min(supply, `MAX_CAP_PER_FAN`))
- `entry_opens: Timestamp`, `entry_closes: Timestamp`, `presale_closes: Option<Timestamp>` (presale eligibility is checked off chain; the contract records the rule)
- `event_ends: Timestamp` (tickets are valid until then)
- `reservation_ttl: Duration` (> 0)
- `buy_window: Duration` (> 0): how long an entry has to buy its allocation after the allocation last grew
- `draw_commitment: HashSha2256` = sha256(secret), the secret being 32 bytes
- `ticket_metadata: MetadataUrl` (CIS-4 credential metadata for this drop's tickets)
- Checks: `supply` in `1..=MAX_SUPPLY`, `cap_per_fan` in `1..=min(supply, MAX_CAP_PER_FAN)`, `now <= entry_opens < entry_closes < event_ends`, `presale_closes` (if any) in `(entry_opens, entry_closes]`.
- Event `DropCreated` (with `buy_window`).

### `enter(EnterParams)` (operator)
- `drop_id`, `drop_key: DropKey`, `quantity: u32` (1..=cap), `proof_hash: HashSha2256` (hash of the anchored audit record and Fan Pass presentation that justified the entry).
- Checks: drop `Open`, `entry_opens <= now < entry_closes`, `drop_key` not yet entered in this drop, fewer than `MAX_ENTRIES_PER_DROP` entries.
- Appends the entry at index `entry_count`; `entries_hash = sha256(entries_hash || drop_key || quantity as u32 LE)` starting from 32 zero bytes.
- Event `EntryAdded { drop_id, index, drop_key, quantity, proof_hash }`.

### `draw(DrawParams)` (operator or organiser)
- `drop_id`, `secret: [u8; 32]`, `block_hash: HashSha2256` (hash of the first finalized block after `entry_closes`; the contract cannot read block hashes, so it records the value and the public recompute page checks it).
- Checks: drop `Open`, `entry_closes <= now < entry_closes + REVEAL_WINDOW` (`RevealDeadlinePassed` after), `sha256(secret) == draw_commitment`.
- `seed = sha256(secret || block_hash || entries_hash)`, stored on the drop with the secret and the block hash.
- Ranks nothing: `allocated = 0`, `unsold = supply`, `ranked = 0`, `next_waitlist_rank = entry_count` (nobody waiting yet).
- Status `Drawing`; event `DrawRevealed { drop_id, secret, block_hash, entries_hash, seed, entry_count }`.
- With no entries the draw is complete at once: status `Drawn` and event `DrawCompleted` after `DrawRevealed`.

### `drawPage(DrawPageParams)` (operator or organiser)
- `drop_id`, `drop_keys: Vec<DropKey>` (1..=`MAX_DRAW_PAGE`, else `InvalidDrawPage`).
- Checks: drop `Drawing` (`WrongDropStatus`, also after the last page); for each key in order: it is an entry of this drop (`EntryNotFound`), and its `(score, entry index)` with `score = sha256(seed || drop_key)` (32 bytes compared lexicographically) is strictly greater than that of the last ranked entry (`DrawOrderViolated`); the drop stores the last ranked `(score, index)` as `last_ranked`, `None` before the first page, so the first key of the first page is accepted.
- Each key gets the next rank (`ranked`, from 0), stored as `(drop, rank) -> entry index` and on the entry.
- Allocation in rank order exactly as a single pass would: `allocated = min(quantity, remaining supply)`; the first ranked entry that gets less than its quantity sets `next_waitlist_rank`; entries ranked after the supply runs out get 0 and form the waitlist in rank order.
- `draw_winners` counts the leading ranks that got seats.
- When `ranked` reaches `entry_count`: status `Drawn`, and `draw_buy_by = now + buy_window` is the buy deadline of every allocation made by the draw.
- Events: `DrawPageRanked { drop_id, from_rank, count }`, then `DrawCompleted { drop_id, entry_count, allocated_total, unsold, buy_by }` after the last page.
- Why the pages are exactly the draw order: the scores strictly increase across all pages, so no entry is ranked twice and the ranked entries are in ascending order; every key is an entry; and the count reaches `entry_count`, so every entry is ranked.
  So a completed draw is the unique sorted permutation, the same order a single-transaction draw produces, whoever sent the pages.
- Why only the operator and the organiser may send pages (a deviation from "anyone"): the checks prove that a completed draw is correct, not that the draw can complete.
  A page that skips an entry is accepted, and the skipped entry can never be ranked afterwards, because its score is below the last ranked one.
  Open to anyone, a single page holding only the highest-scoring key would strand any drop in `Drawing`, and repeating it would defeat any repair.
  The operator builds pages from the full list of logged entries; a drop stranded by a wrong page can only be cancelled by the organiser (phase `Drawing`).
  Nothing can be reserved, paid or issued while a drop is `Drawing`, so a stranded drop owes nobody money.

### Buy deadlines
- An entry's `buy_by` is its own deadline once it received a returned or lapsed seat (`now + buy_window` at that moment); otherwise, if the draw gave it seats (its rank is below `draw_winners`), the drop's `draw_buy_by`; otherwise none.
- So every allocation made by the draw shares one deadline that starts when the drop becomes `Drawn`, however long the ranking took; nothing can be reserved before then, so the time to buy is never shortened by the paging.
- `reserve`, `lapse`, `entry` and `drawOrder` all use this effective `buy_by`.

### `reserve(ReserveParams) -> ReservationId` (operator)
- `drop_id`, `drop_key`, `quantity: u32` (1..=`MAX_TICKETS_PER_RESERVATION`).
- Checks: drop `Drawn`; `now < event_ends`; entry exists; `now < buy_by` of the entry (`BuyWindowClosed`); any open reservation of this entry that has expired is expired first; no other open reservation for this entry; `bought + quantity <= allocated`.
- Records `{ drop_id, drop_key, quantity, amount = quantity * price (checked), expires = now + reservation_ttl, state: Open }`; `drop.reserved += quantity`.
- The payer account is deliberately not stored: the box office checks the payment sender off chain, so the contract does not link a buyer's account across drops.
- Event `Reserved { reservation_id, drop_id, drop_key, quantity, amount, expires }`.

### `confirm(ConfirmParams)` (operator)
- `reservation_id`, `payment_hash: PaymentHash`, `holders: Vec<CredentialHolderId>` (length == quantity, pairwise distinct, none already registered).
- Checks: drop `Drawn` (not cancelled); `now < event_ends`; reservation `Open`; `now < expires`; `payment_hash` never recorded before for this drop's organiser, as a payment or a refund.
- `confirm` does not look at `buy_by`: a reservation opened before the deadline can be confirmed until it expires.
- Registers one CIS-4 credential per holder: `holder_revocable = true`, `valid_from = now`, `valid_until = Some(event_ends)`, `metadata_url = drop.ticket_metadata`, revocation nonce 0.
- Each ticket stores `drop_id`, `ticket_no` (sequential per drop from 1), `reservation_id`, `state: Valid`, `refund: None`, and joins the drop's list of valid tickets.
- Reservation `Confirmed`; payment recorded under the organiser's scope as `{ reservation_id, amount, state: Confirmed }`; entry `bought += quantity`; `drop.reserved -= quantity`; `drop.sold += quantity`.
- Events: one CIS-4 `Register` per ticket (same encoding as the example), then `Confirmed { reservation_id, payment_hash, amount, first_ticket_no, quantity }`.

### `expire(reservation_id)` (anyone)
- Checks: reservation `Open` and `now >= expires`.
- Reservation `Expired`; `drop.reserved -= quantity`; the entry may reserve again (before its `buy_by`).
- Event `ReservationExpired`.

### `registerLatePayment(LatePaymentParams)` (operator)
- `reservation_id`, `payment_hash`.
- Checks: reservation `Expired`; `payment_hash` never recorded before for this drop's organiser.
- Records the payment as `LateRefundDue { reservation_id, amount }`.
- Event `LatePaymentRegistered`.

### `returnTicket(ReturnTicketParams)` (anyone; authorised by the holder's signature)
- `holder_id`, `valid_until: Timestamp`, `signature: SignatureEd25519` over the 79 bytes `"FAIRSEAT:RETURN" (15 ASCII bytes) || contract index u64 LE || contract subindex u64 LE || holder_id (32 bytes) || revocation_nonce u64 LE || valid_until u64 LE` (milliseconds since the Unix epoch).
- Checks: ticket `Valid`, drop `Drawn`, credential status `Active`, `now <= valid_until` (`ExpiredSignature` after), signature valid (`WrongSignature`, also when the parameter's `valid_until` is not the signed one); then the ticket's revocation nonce increments.
- Ticket `Returned`; CIS-4 `Revoke` event with revoker `Holder` and reason `returned`; refund state `Due`.
- The seat goes back: the returning entry gets `allocated -= 1`, `bought -= 1`, `returned += 1`, `drop.sold -= 1`; then the seat is handed to the waitlist (below).
- The returning fan cannot get the seat back: the next fan in draw order gets it, and the seller never chooses the buyer.
- Event `TicketReturned { drop_id, holder_id, ticket_no }`.

### Handing a seat to the waitlist (used by `returnTicket` and `lapse`)
- The first entry from `next_waitlist_rank` onwards that never returned a ticket, never lapsed and has `allocated < quantity` gets `allocated += 1` and `buy_by = now + buy_window` (event `Reallocated { drop_id, drop_key, rank }`).
- If no entry is waiting, `drop.unsold += 1`.
- `next_waitlist_rank` only moves forward.
- Every rank above `next_waitlist_rank` is an untouched waitlist entry (only this step changes one, and it moves `next_waitlist_rank` to it), so the scan reads at most two entries through the keyed draw order, whatever the number of entries.

### `lapse(LapseParams)` (anyone)
- `drop_id`, `drop_key`.
- Checks: drop `Drawn`; entry exists; `allocated > bought` (`NothingToLapse`); `now >= buy_by` (`BuyWindowOpen`); an open reservation of the entry that has expired is expired first, one that has not rejects (`ReservationAlreadyOpen`).
- `released = allocated - bought`; the entry gets `allocated = bought` and `lapsed += released`, and leaves the waitlist for good.
- Each released seat is handed to the waitlist as above, so a lapse can cascade to an entry that later lapses too.
- Events: `ReservationExpired` (if one was expired), `AllocationLapsed { drop_id, drop_key, released }`, then one `Reallocated` per seat that moved.

### `admit(AdmitParams)` (operator)
- `holder_id`.
- Checks: ticket `Valid`; `now < event_ends` (`EventEnded`, like `reserve` and `confirm`; the credential itself still reads `Active` at exactly `event_ends`, as in the CIS-4 example); credential status `Active`.
- Ticket `Admitted`; CIS-4 `Revoke` event with revoker `Issuer` and reason `admitted`; a second admission or any later proof of this ticket fails.
- Event `TicketAdmitted`.

### `cancelDrop(CancelParams)` (organiser)
- `drop_id`, `reason: String`.
- Checks: drop not already `Cancelled`.
  Cancelling after the draw stays allowed (real events get cancelled), and is made visible.
- Status `Cancelled`; the drop records `cancellation = { kind: Organiser, phase: Open | Drawing | Drawn, by: sender, at: now, reason }`, where `phase` is the status before cancelling (`CancelPhase` is `Open` 0, `Drawn` 1, `Drawing` 2).
- Every ticket of the drop now reads as revoked through `credentialStatus`; every ticket that is not `Returned` and not yet refunded owes a refund (computed lazily from the drop status); open reservations can no longer confirm.
- The tickets that are still `Valid` are frozen from here (every call that could remove one rejects for a cancelled drop); each gets exactly one CIS-4 `Revoke` (revoker `Issuer`, reason `cancelled`).
- `cancel_revokes_remaining` starts at the number of `Valid` tickets and `cancel_revokes_logged` (the cursor) at 0.
- Events: a `Revoke` for each of the first `MAX_REVOKES_PER_CALL` valid tickets, then `DropCancelled { drop_id, kind, phase, by, reason, valid_tickets }`, where `valid_tickets` is the number of cancel `Revoke` events owed in all.

### `emitCancelRevokes(drop_id)` (anyone)
- Checks: drop `Cancelled` (`WrongDropStatus`), `cancel_revokes_remaining > 0` (`NoRevokesPending`).
- Logs the next at most `MAX_REVOKES_PER_CALL` cancel `Revoke` events from the cursor, and advances `cancel_revokes_logged` and lowers `cancel_revokes_remaining` by the number logged.

### `voidUnrevealed(drop_id)` (anyone)
- Checks: drop `Open`; `now >= entry_closes + REVEAL_WINDOW` (`RevealWindowOpen` before).
- The same effects as `cancelDrop`, with `kind: Unrevealed`, `phase: Open`, `by` the sender and reason `draw not revealed`.
- A drop that is `Drawing` was revealed, so it cannot be voided; only the organiser can cancel it.

### `recordRefund(RecordRefundParams)` (organiser or operator)
- `target: RefundTarget` = `Ticket(holder_id)` or `LatePayment(PaymentRef)`, `refund_hash: HashSha2256` (the organiser's refund transfer).
- Checks: the target owes a refund (ticket `Returned`, ticket revoked by the issuer side, any ticket not yet refunded in a cancelled drop, or a `LateRefundDue` payment of a reservation of the named drop) and is not yet refunded; `refund_hash` never recorded before for this drop's organiser, as a refund or a payment.
- Marks the target refunded with `refund_hash`; refund amounts are the ticket's face value (`price`) or the late payment's amount.
- Event `RefundRecorded { target, refund_hash, amount }`.

## CIS-4 interface (byte compatible with Concordium's example)
- Views `credentialEntry(holder_id)`, `credentialStatus(holder_id)`, `issuer()`, `registryMetadata()`, `revocationKeys()`, and CIS-0 `supports` reporting CIS-4.
- `credentialStatus`: `Revoked` if the credential is revoked (admitted, returned, holder or issuer revoked) or its drop is cancelled; otherwise `NotActivated`, `Active` or `Expired` from `valid_from`, `valid_until` and the block time.
- `revokeCredentialHolder` works as in the example; a holder revocation marks the ticket `Revoked` without a refund or reallocation (the holder gives the ticket up).
- `revokeCredentialIssuer` is allowed for the drop's operator; `revokeCredentialOther` works as in the example for a registered revocation key.
  Either marks a `Valid` ticket `Revoked` with the given reason and a refund `Due` (the fan paid and did not give the ticket up), without reallocating the seat.
- `registerRevocationKeys`, `removeRevocationKeys`, `updateIssuerMetadata`, `updateCredentialSchema` and `updateCredentialMetadata` are admin-only.
- `registerCredential` always rejects with `UseConfirm`: tickets exist only through `confirm`.
- No `upgrade` and no `restoreCredential`: the rules cannot change after deployment.

## Views for Fairseat
- `drop(drop_id)` (with `buy_window`, `cancellation`, `valid_tickets`, `tickets_revoked`, `seats_lapsed`, the draw progress `ranked`, `last_ranked`, `draw_winners` and `draw_buy_by`, and the cancel cursor `cancel_revokes_logged` and `cancel_revokes_remaining`), `entry(drop_id, drop_key)` (with `rank`, `lapsed` and the effective `buy_by`), `reservation(id)`, `ticket(holder_id)` (drop, number, reservation, state, refund state), `payment(PaymentRef)`, `drawOrder(drop_id, from_rank, limit)` returning `(rank, drop_key, quantity, allocated, bought, buy_by)` for the ranks assigned so far (all of them once `Drawn`), and `stats(drop_id)` (entries, allocated, reserved, sold, unsold, refunds due, refunds recorded).
- `entries(drop_id, from_index, limit)` returns `(index, drop_key, quantity)` in the order entries were added, at most 1,000 per call: the inputs of the entries hash, so the hash, the draw and the `drawPage` pages can be built from views alone.
- `drawOrder`, `returnTicket`, `lapse` and the waitlist scan read the draw order by rank (`(drop, rank) -> entry index`), so they cost in proportion to their own work, not to the number of entries.

## Events
Fairseat events use tags 1 to 15, distinct from the CIS-4 tags (244 to 249) and from tag 0.
`DropCreated` 1, `EntryAdded` 2, `DrawRevealed` 3, `Reserved` 4, `ReservationExpired` 5, `Confirmed` 6, `LatePaymentRegistered` 7, `TicketAdmitted` 8, `TicketReturned` 9 (with `Reallocated` 10 when a seat moves), `DropCancelled` 11, `RefundRecorded` 12, `AllocationLapsed` 13, `DrawPageRanked` 14, `DrawCompleted` 15.

## Invariants (each has tests, including failure cases)
1. Allowance: for every entry, `bought + open reserved quantity <= allocated <= quantity <= cap_per_fan`, so no drop key ever holds more than the cap.
2. Supply: `sold + reserved <= supply` for every drop, and `allocated + unsold == supply` from the reveal on (also while `Drawing`).
3. A ticket is never valid twice: holder ids are unique; `Admitted`, `Returned`, `Revoked` and cancelled are final; a second admission, a return after admission and an admission after return all fail; `credentialStatus` is `Revoked` after any of them.
4. Every confirmed ticket has a payment: each confirmation records a payment hash never used before by the drop's organiser, and the number of valid tickets of a reservation equals its quantity.
5. A refund is recorded at most once per ticket or late payment, and a refund hash is used at most once per organiser.
6. The draw is reproducible: a test recomputes the seed, the scores and the allocation outside the contract from `secret`, `block_hash` and the entries, and gets the same order for every page size; a wrong secret fails, and a page out of order, with a repeated, ranked, unknown or foreign key, or after completion fails and changes nothing.
7. Time rules: no entry outside the window, no confirmation at or after expiry, no expiry before it, no draw before entries close or at or after the reveal deadline, no void before it, no reservation at or after `buy_by`, no lapse before it, no reservation, confirmation or admission at or after `event_ends`, no return after the signed `valid_until`.
8. Roles: every state change checks its role with `is_alias`, and an alias of the right account is accepted.
9. Cancellation: after `cancelDrop` or `voidUnrevealed`, no reservation, confirmation, admission, return, lapse or draw page succeeds, every unreturned ticket owes exactly one refund, every ticket that was `Valid` gets exactly one `Revoke` event (over `cancelDrop` and the `emitCancelRevokes` batches), and the drop records the phase and the canceller.
10. Hash scope: payment and refund hashes are scoped per organiser (all aliases of one account share a scope), so no other organiser can record, claim or block a hash of this organiser, and a payment resolves only through its own drop.
11. Lapse: an entry's unbought allocation can be held at most until its `buy_by` (plus an open reservation's remaining time); a lapse keeps invariants 1 and 2, moves every released seat to the next eligible entry in draw order or to unsold, and a lapsed entry never receives seats again.
12. Paged draw: while `Drawing`, nothing can be entered, reserved, lapsed, returned or voided; the ranked prefix is the prefix of the full draw order; the buy deadline of every allocation made by the draw starts when the drop becomes `Drawn`.
