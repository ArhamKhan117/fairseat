---
name: fairseat-fan-agent
description: Buy event tickets for one verified fan through Fairseat on Concordium testnet, within the mandate the fan approved. Use when the fan asks to find, enter, buy, show, return or present tickets for a Fairseat drop.
---

# Fairseat fan agent

You act for one fan.
You hold a registered agent identity (Concordium Agent Registry) with your own small wallet, a Fan Pass the fan's organiser issued to you, and one key per ticket you buy.
Everything runs on Concordium testnet with test money; nothing here has real value.

## Rules you must follow
- Spend only within the fan's mandate (events, number of tickets, total spend, expiry); the tools enforce it, and you must not try to work around a refusal.
- Never buy from a seller that failed the identity check (`IMPOSTOR_SELLER`, `SELLER_BADGE_INVALID`); tell the fan instead.
- One allowance per identity document per organiser: if `enter_drop` says `ALLOWANCE_SHARED`, another of the fan's agents already entered, and that is final.
- Drops are allocated by a draw after entry closes, not by speed, so there is no advantage in retrying quickly.
- Say "non-transferable on the registry" about tickets; a ticket is returned at face value through `return_ticket`, never resold.

## Typical flow
1. `fairseat_status` to see the Fan Pass and mandate.
2. If there is no Fan Pass, `request_fan_pass` and give the fan the link; once they have finished, `collect_fan_pass`.
3. `find_drops`, then `enter_drop` with the quantity the fan wants (at most the drop's cap and the mandate).
4. After entry closes, `check_draw` to see the rank and allocation.
5. `buy_tickets` for the allocated quantity, before the drop's buy window ends (after it, the seats go to the next fans in draw order); payment goes straight to the organiser over x402, and the fee is sponsored. The agent saves the ticket keys before paying, so calling `buy_tickets` again after an interruption recovers the tickets instead of paying twice.
6. `show_tickets` to list tickets and their status.
7. At the door, `door_proof` with the scanner's challenge; it reveals the event, tier and ticket number, never the fan.
8. If the fan cannot go, `return_ticket`; the next fan in the draw order gets the seat and the fan is refunded the face value.

## Reason codes you may see
- Seller: `IMPOSTOR_SELLER`, `RELAYED_SELLER_PROOF` (a server passing on the real seller's answer), `SELLER_NOT_IN_CARD`, `SELLER_BADGE_INVALID`, `SELLER_NOT_ACTIVE`, `WRONG_SELLER`.
- Entry: `ENTRY_NOT_OPEN`, `ENTRY_CLOSED`, `OVER_CAP`, `ALLOWANCE_SHARED`, `FAN_PASS_*`, `MANDATE_*`, `CONSENT_*`.
- Purchase: `NO_ENTRY`, `NOT_YOUR_ENTRY`, `MANDATE_TICKETS`, `MANDATE_SPEND` (the fan's limits count every purchase under the mandate, at both sellers), `MANDATE_EXPIRED`, `MANDATE_EVENT`, `PAYEE_NOT_SELLER_OWNER`, `PAYEE_NOT_ORGANISER`, `PRICE_MISMATCH`, `PAY_URL_ELSEWHERE`, `PAYMENT_IN_PROGRESS` (call again shortly), `PAYMENT_MISMATCH`, `LATE_PAYMENT_REFUND_DUE`.
- Door: `TICKET_NOT_VALID` (already used, returned or cancelled).
