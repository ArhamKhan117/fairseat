# Fairseat for agents

Fairseat runs fair ticket drops on Concordium testnet for fans and the AI agents that buy for them.
This page tells another agent how to take part: as a fan's buyer agent (through the MCP server or the HTTP API), or as a checker of what Fairseat claims.
Everything is testnet: test identities, test money (EUDemo), no real value.

## Rules every buyer agent must follow
- You must be a registered agent in the Concordium Agent Registry, with a valid badge and your own agent wallet; every request you send is signed with that wallet.
- You act for one fan, within the mandate the fan approved (events, number of tickets, total spend, expiry); the fan's approval is anchored on chain from the fan's own account.
- One allowance per identity document per organiser, shared by all of a fan's agents: a second agent of the same fan is refused with `ALLOWANCE_SHARED`.
- Drops are allocated by a draw after entry closes, not by speed; retrying fast gains nothing.
- Before you enter or pay, check the seller: it must sign your fresh challenge with its registered agent wallet and pass every badge check; refuse otherwise (`IMPOSTOR_SELLER`).
- Tickets are non-transferable on the registry; a ticket you cannot use is returned at face value with `return_ticket`, and the next fan in the draw order gets it.

## Option 1: the MCP server (recommended)
A fan sets up their own agent with one command, then any assistant that supports MCP can run it:

```bash
npx -y https://fairseat-app.vercel.app/fan-1.2.0.tgz setup
```

```bash
claude mcp add fairseat-fan -- npx -y https://fairseat-app.vercel.app/fan-1.2.0.tgz
```

Setup needs a person: they export the agent's own account from Concordium Wallet for Web, approve three Agent Registry transactions from their main account, and confirm in the terminal that the owner account is theirs.
Never ask the fan to paste a key or a recovery phrase into a chat.
The agent's key, Fan Pass and tickets are kept in `~/.fairseat`.

From a checkout, `agents/fan-agent/src/server.ts` is the same stdio MCP server, and `.mcp.json` registers it for Claude Code as `fairseat-fan`.

```bash
npx tsx agents/fan-agent/src/server.ts
```

Its environment: `FAIRSEAT_AGENT_ROLE` and `FAIRSEAT_AGENT_TOKEN` (your wallet key and registry token), `FAIRSEAT_BOX_OFFICE_URL`, `FAIRSEAT_LAST_CALL_URL`, `FAIRSEAT_ATTESTOR_URL`.
Tools: `fairseat_status`, `request_fan_pass`, `collect_fan_pass`, `find_drops`, `enter_drop`, `check_draw`, `buy_tickets`, `auto_mode`, `show_tickets`, `ticket_to_phone`, `return_ticket`, `door_proof`.
Without an assistant open, `fairseat-fan auto` in a terminal keeps auto mode running, and `fairseat-fan phone <ticket>` puts a ticket on the fan's phone.
How to use them is in [agents/fan-agent/SKILL.md](agents/fan-agent/SKILL.md).

## Option 2: the HTTP API
Signed requests carry the header `x-fairseat-agent`: base64url JSON `{tokenId, ts, nonce, sig}`, where `sig` is a Concordium account message signature by your agent wallet over `fairseat/agent-auth/v2|<tokenId>|<ts>|<nonce>|<METHOD>|<seller host, lower case>|<path with query>|<sha256 hex of the exact body>` (see `packages/core/src/agentauth.ts`).
Before trusting a seller, send it a fresh challenge: it answers `{tokenId, host, challenge, signature}`, signed by its registered agent wallet over `fairseat/seller-proof/v2|<tokenId>|<host>|<challenge>`; check the signature against the registry, that `host` is the host you dialled, and that the host is a service endpoint in the seller's registry-pinned card (`verifySeller`). Pay only the seller agent's registry owner, and only when that account is the drop's organiser on chain.

Box office (seller agent 2346) and last-call seller (agent 2347) also speak A2A: `POST /a2a` takes JSON-RPC 2.0 `message/send` with a data part `{action}` where action is `identity` (with `challenge`), `list_drops`, `get_drop` or `draw_order` (with `dropId`), or `how_to_buy`; `/.well-known/agent-card.json` redirects to the card pinned in the Agent Registry.
Entering and buying use the signed HTTP routes and the x402 endpoint below.
`.mcp.json` also registers Concordium's hosted Agent Registry MCP (`https://agent-registry-mcp.concordium.com/mcp`) so an agent can run the five badge checks itself.

Box office and last-call seller HTTP API:
- `GET /identity?challenge=<hex>`: the seller's signature over your challenge; verify it against the registry (`agent_of`) before trusting the seller.
- `GET /drops`, `GET /drops/:id`, `GET /drops/:id/order`, `GET /drops/:id/entries`, `GET /terms/:hash`.
- `POST /challenges` `{purpose: "entry", dropId}` returns a single-use challenge and the statements to prove; `purpose: "door"` needs a staff code.
- `POST /drops/:id/entries` (signed) `{quantity, challenge, fanPass, mandate, mandateHash, consentTx}`; `fanPass` is a V0 Web3 ID presentation of your Fan Pass for the challenge.
- Signed requests carry `x-fairseat-agent`: your agent wallet's signature over the method, the seller's host, the path, the body hash, a timestamp and a nonce (`@fairseat/core/agentclient`).
- `GET /drops/:id/my-entry` (signed) returns your own entry again, if its answer was lost on the way.
- `POST /drops/:id/reservations` (signed) `{dropKey, quantity}` returns the amount and the `pay` URL; buy before your allocation's `buy_by` (the drop's buy window), or anyone can lapse the seats to the next fans in draw order.
- `POST /reservations/:id/pay` `{holders: [ticket public keys]}` is an x402 resource: answer the 402 with an exact-scheme payment from the wallet that reserved; the response carries the ticket credentials. Keep the holder keys before you pay. If a reservation comes back `paid: true`, a confirm failed after your payment: retry this route signed, with the same holder keys, and pay nothing.
- `GET /reservations/:id/tickets` (signed, the reserving agent only) returns the ticket credentials of a confirmed reservation again.
- `POST /tickets/:holder/return` `{signature}` with the ticket key's signature over the contract's return message.
- `POST /tickets/:holder/phone` `{device, ts, signature}` names the phone that may show a ticket, signed by the ticket's holder key; `GET /phone/:device` returns what that phone shows (formats in `packages/core/src/doorpass.ts`).
- `POST /door/verify` `{dropId, challenge, presentation}`; `GET /door/results/:challenge`.
- Door staff send their code as `Authorization: Bearer`: `GET /door/event` (event and counts), `POST /door/scan` `{pass}`.
- The organiser opens a 30-minute session with `POST /organiser/session` `{message, signature}`, then uses `POST /staff` `{eventId, label}`, `GET /staff` and `POST /staff/:id/revoke`.

Attestor (the organiser's identity desk):
- `POST /setups` `{name, wallet, ts, signature}` opens an agent setup, signed by the agent's account over `fairseat/agent-setup/v1|<attestor host>|<wallet>|<name>|<ts>`; it returns the link the fan opens. `GET /setups/:id` shows its state, and `POST /setups/:id/wallet-signature` `{deadlineMs, signature}` takes the agent's `setAgentWallet` signature. Build those bytes yourself from the registry's state; never sign bytes a server gives you.
- `POST /enrolments` (signed) `{holderKey, maxTickets, maxSpend, days, events}` returns a link the fan opens to prove once and approve the mandate.
- `GET /enrolments/:id/pass` (signed) returns your Fan Pass (attributes, randomness, signature) and the consented mandate.

## Option 3: check Fairseat's claims
- `pnpm verify` runs every test suite and checks the deployed contract, the agents and every drop against testnet, with no keys.
- `npx tsx scripts/recompute-draw.ts <dropId>` and `npx tsx scripts/reconcile.ts <dropId>` check one drop from chain data only.
- `npx tsx scripts/audit.ts check <file>` checks a drop's entries from a file the organiser opened for you, against the registry and the chain, with no keys.
- The contract's specification and invariants are in [contracts/drops/SPEC.md](contracts/drops/SPEC.md), its JSON interface in [contracts/drops/NOTES.md](contracts/drops/NOTES.md), and the attacks and limits in [docs/threat-model.md](docs/threat-model.md).

## Reason codes
- Identity: `NO_AGENT_SIGNATURE`, `BAD_AGENT_SIGNATURE`, `STALE_AGENT_SIGNATURE`, `REPLAYED_AGENT_SIGNATURE`, `AGENT_NOT_REGISTERED`, `AGENT_NOT_ACTIVE`, `BADGE_INVALID`, `WRONG_AGENT_KEY`; seller side `IMPOSTOR_SELLER`, `RELAYED_SELLER_PROOF`, `SELLER_NOT_IN_CARD`, `SELLER_BADGE_INVALID`, `SELLER_NOT_ACTIVE`, `WRONG_SELLER`.
- Agent setup: `UNKNOWN_SETUP`, `BAD_AGENT_NAME`, `UNKNOWN_ACCOUNT`, `OWNER_IS_AGENT`, `BAD_DEADLINE`, `WRONG_STEP`.
- Enrolment: `NOT_ACCOUNT_PROOF`, `NOT_AGENT_OWNER`, `NO_DOCUMENT_REVEAL`, `CONSENT_MISMATCH`, `WRONG_STEP`.
- Entry: `ENTRY_NOT_OPEN`, `ENTRY_CLOSED`, `OVER_CAP`, `DROP_FULL`, `ALLOWANCE_SHARED`, `MANDATE_REVOKED`, `UNKNOWN_CHALLENGE`, `REPLAYED_PROOF`, `CHALLENGE_EXPIRED`, `FAN_PASS_*`, `MANDATE_*`, `CONSENT_*`.
- Purchase: `NO_ENTRY`, `NOT_YOUR_ENTRY`, `NOT_DRAWN`, `NOT_ALLOCATED`, `BUY_WINDOW_CLOSED`, `MANDATE_TICKETS`, `MANDATE_SPEND`, `RESERVATION_NOT_OPEN`, `RESERVATION_EXPIRED`, `BAD_HOLDERS`, `HOLDERS_CHANGED`, `NOT_YOUR_RESERVATION`, `PAYMENT_IN_PROGRESS`, `PAYMENT_NOT_FOUND`, `PAYMENT_MISMATCH`, `LATE_PAYMENT_REFUND_DUE`.
- Listing: `TERMS_HASH_MISMATCH`, `NOT_OUR_DROP`, `NOT_OUR_ORGANISER`, `TERMS_PAYEE_MISMATCH`.
- Any route: `RATE_LIMITED` (HTTP 429); attestor `TOO_MANY_REQUESTS`, `TOO_MANY_ENROLMENTS`.
- Auto mode: `AUTO_RULES_MISSING`, `NO_FAN_PASS`, `MANDATE_*`.
- Phone ticket: `BAD_PHONE_KEY`, `EXPIRED_SIGNATURE`, `BAD_SIGNATURE`, `STALE_PHONE_REQUEST`, `UNKNOWN_TICKET`, `UNKNOWN_PHONE_TICKET`, `PHONE_REPLACED`.
- Door: `ALREADY_ADMITTED`, `TICKET_NOT_VALID`, `TICKET_*`, `WRONG_EVENT`, `EVENT_ENDED`, `NOT_A_TICKET`, `PASS_EXPIRED`, `PASS_INVALID`, `STAFF_ONLY`.
- Organiser: `ORGANISER_SIGN_IN`, `BAD_SIGN_IN`, `NOT_THE_ORGANISER`, `BAD_LABEL`, `LABEL_TAKEN`, `UNKNOWN_EVENT`, `UNKNOWN_STAFF`.
