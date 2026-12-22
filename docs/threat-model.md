# Fairseat threat model

This document lists the attacks Fairseat is designed against, what stops each one, and what does not.
Everything runs on Concordium testnet, where identities are typed in by the tester and tokens are test tokens; on mainnet a real identity provider checks each document.

## Parties and what each one holds
- The fan: a Concordium identity and account in their own wallet.
- The fan's agent: a registered agent (Agent Registry) with its own low-balance wallet, the Fan Pass the attestor delegated to it, and one fresh key per ticket.
- The organiser: the payee account; it creates and cancels drops and sends refunds.
- The box office: the organiser's registered seller agent with its own wallet; it is the drops contract's operator.
- The attestor: the organiser's identity desk; it verifies proofs and issues Fan Passes.
- The facilitator: verifies and settles x402 payments; its sponsor account pays the CCD fees.
- The draw service: holds each drop's draw secret until entries close.
- Door staff: a code for one event, from the organiser; the sellers keep only its hash.
- The fan's phone: a key of its own that shows one ticket at the door; the ticket's holder key stays with the agent.
- Keys per service: the facilitator holds the sponsor key; the attestor holds the attestor key, the sponsor key (to co-sign the fan's sponsored consent) and the Fan Pass issuer key; the box office and the last-call seller each hold their own operator key and the ticket issuer key; the draw service holds both operator keys; the attestor and both sellers share the organiser's fan-key secret.
- The organiser's own account key stays on the organiser's machine: no service can create or cancel a drop, or send a refund.
- The audit key's secret half also stays there: the sellers hold only its public half, so they can seal entry evidence and not open it.

## Attacks and answers

### One person with many accounts
- The allowance is keyed by the identity document, not by the account: the attestor derives `fanId = HMAC(organiser secret, document issuer | document number)` from a one-time reveal.
- Every account opened under one identity reveals the same document, so it yields the same fan id and the same allowance.
- The contract counts against a per-drop key `HMAC(organiser secret, dropId | fanId)` and accepts one entry per key.

### One person with many identity documents
- A second document gives a second allowance; this is the honest limit, and Fairseat says "one allowance per identity document per organiser", never "one per person".
- A per-verifier pseudonym from the identity layer would remove the document reveal; Concordium does not offer one today.

### Many agents for one fan
- Each agent gets its own Fan Pass, but every pass of one fan carries the same fan id, so all of a fan's agents share one allowance.
- The second agent's entry is refused with `ALLOWANCE_SHARED`; the end-to-end script shows it with two agents of the same fan, 2344 and 2348.

### A bot without a badge, or a copied badge
- Every agent request is signed with the account registered as the agent's agentWallet, over the method, the receiving service's host, the path, the body hash, a timestamp and a nonce, so a request signed for one seller cannot be replayed at another.
- Used nonces are kept in each service's database, so a restart does not reopen the two-minute replay window.
- The box office reads the registry entry (`agent_of`), requires the hosted badge check with every check true, and verifies the signature with the wallet account's keys.
- Unsigned requests are refused with `NO_AGENT_SIGNATURE`, a copied badge signed with another key with `WRONG_AGENT_KEY`, and a replayed request with `REPLAYED_AGENT_SIGNATURE`.

### An impostor seller
- Before entering or paying, the fan's agent sends the seller a fresh challenge and requires a signature by the seller agent's registered wallet, plus the full badge check (registry entry, active, card URL, card bytes, owner).
- A server that copies the box office's listings and badge but not its key is refused with `IMPOSTOR_SELLER`.
- A server that relays the challenge to the real box office and hands back its genuine signature is refused with `RELAYED_SELLER_PROOF`: the seller signs its own configured host, and the agent compares it with the host it dialled.
- The dialled host must also be a service endpoint in the seller's card, whose bytes are pinned in the registry (`SELLER_NOT_IN_CARD`); localhost is allowed for development.
- Even past those checks, the agent pays only the seller agent's registry owner, and only for a drop whose on-chain organiser is that owner, at the on-chain price, at the seller's own address (`PAYEE_NOT_SELLER_OWNER`, `PRICE_MISMATCH`, `PAY_URL_ELSEWHERE`).

### Replayed identity proofs
- Enrolment uses Verify and Access V1: the attestor anchors each request on chain, accepts one presentation per request, and anchors an audit record.
- web-sdk 12.1.0 `createChecked` does not await its context comparison, so a presentation replayed against another request is not caught there; Fairseat compares the contexts itself and awaits the anchor block check (`scripts/checks/v1-replay.ts`).
- Fan Pass and ticket proofs use single-use challenges issued by the box office, valid for five minutes.

### Proofs for someone else's agent
- The enrolment proof must be account-based, and the proving account must own the agent in the registry; another fan's proof is refused with `NOT_AGENT_OWNER`.
- A Fan Pass carries the agent's token id, and the box office refuses a pass presented by another agent (`FAN_PASS_OTHER_AGENT`).
- With the Concordium ID App the proof is identity-based: it cannot name an account, so it cannot show that the person who proved owns the agent; Fairseat then binds it through the mandate consent, which must be sent from the agent owner's account, and records the enrolment's proof kind.

### Replayed or stretched mandates
- The mandate names the fan, the agent's token and wallet, the events, the ticket and spend limits and an expiry.
- Its hash is anchored by a register-data transaction sent from the fan's own account (fee sponsored), and the box office checks that transaction on the node.
- The box office enforces the limits at entry and at purchase, counting tickets and spend across every reservation under the mandate in its own records.
- Each seller only sees its own records, so the fan's agent also counts its own purchases under the mandate across both sellers and refuses a purchase that would exceed either limit; its x402 client caps every payment at what is left of the spend limit.

### A fan changing their mind
- The fan withdraws a mandate the way they gave it: a register-data transaction from their own account carrying `{"fairseat":"revoke/v1","mandate":<hash>}` (the "Revoke" button on the web app's tickets page).
- Every seller looks it up in the account's public transaction list before an entry or a purchase and refuses with `MANDATE_REVOKED`; the fan's agent checks it too. The Fan Pass stays issued, but without a valid mandate no seller accepts it.

### A lost service database
- Refunds owed are found from chain data, not from a seller's records: the organiser's `pay-refunds` reads the contract's views and its operators' transactions (`@fairseat/core/refunds`), so a lost database cannot hide a refund.
- A seller's own rows (entries with their agent and mandate, reservations, issued credentials) are not on chain by design, so after a loss those drops keep working on chain but the seller cannot hand credentials back again; backups are on the path to production.

### Payment without a ticket
- Tickets are issued only after the payment is read back from the node: finalized, one transfer, the right token, from the reserving agent's wallet, to the organiser, for the exact amount.
- The x402 settle step can report failure although the transfer finalized, so the facilitator journals every submitted hash and the box office looks it up instead of retrying.
- A payment that finalizes after its reservation expired is registered on chain as a late payment, and a refund of the full amount is recorded as owed.
- A payment signed by any account other than the reserving agent's wallet is refused before it is settled, so no money moves; if the node ever shows a settled payment differently from the reservation, the amount is listed under `/refunds-due` for a manual refund.

### Paying twice
- The pay route takes one attempt per reservation at a time, and records the payer and the payment's nonce before settling.
- If an answer is lost after settling, the next call finds that payment in the facilitator's journal (kept on disk) by payer and nonce instead of asking for another.
- If `confirm` landed on chain but its answer was lost, the next call reads the reservation on chain and only issues the credentials, which is safe to repeat.
- Each signing account sends one transaction at a time per process, and a nonce clash with another process re-signs with a fresh nonce.

### Someone else claiming a paid reservation
- The paid call binds the ticket holder keys to the payment, and they are stored with it before `confirm`.
- If `confirm` fails, only the agent that reserved can retry (a signed request), and the retry confirms to the same holder keys, so another caller who learns the reservation number gets nothing.
- The fan's agent writes its ticket keys to disk before paying, and can fetch the credentials of a confirmed reservation again with a signed request, so a crash or a lost response never strands paid tickets.

### Listing someone else's drop
- Anyone can create a drop on chain and name a seller as its operator, but a seller lists only drops created by the organiser it sells for (`NOT_OUR_ORGANISER`).
- Payment and refund hashes are recorded per organiser in the contract, so a drop created by someone else cannot use up a fan's real payment hash and block its confirmation.

### Taking over an agent during setup
- A setup link only lets someone offer to own the agent; it gives no access to the agent's account.
- The agent reads the owner from the Agent Registry, shows it to the fan in their own terminal, and signs only after the fan confirms that the account is theirs.
- The agent builds the `setAgentWallet` message itself from the registry's state, so neither the web page nor the attestor can get it to sign anything else; the signature is tied to one agent, one owner, one nonce and a deadline.
- The agent's account is separate from the fan's, so a stolen agent key exposes only the money in that account and the tickets the agent holds, and the fan can revoke the mandate from their own account.
- The attestor hosts the agent's card; the registry pins its hash, so a changed card fails the badge check.

### Flooding the services
- Every service applies a per-client request budget, with a lower one for writes.
- Each enrolment can ask for a few anchored proof requests and consent transactions only, and each agent can open a few enrolments a day, so the attestor's and the sponsor's CCD cannot be drained through them.

### Ticket without a payment
- The contract issues tickets only in `confirm`, which records a payment hash that was never used before.
- The contract cannot read token transfers (contracts cannot hold or see Protocol-Level Tokens), so the public reconcile check compares every recorded payment hash with the transfer on chain.

### Double refunds
- The contract records each refund once, per ticket or per late payment, and each refund transaction hash can be used only once.

### Resale above face value
- Tickets are non-transferable on the registry: they are CIS-4 credentials bound to a fresh holder key, and only the issuer, the holder or a revocation key can change their status.
- A fan who cannot go returns the ticket at face value; the next fan in the draw order gets the seat, so the seller never chooses the buyer and a side payment has nothing to attach to.
- A ticket is a bearer key, so a fan can still sell the key off platform; Fairseat removes the platform route for touting, not every route.
- A planned option for high-demand events (not built yet) is a fresh age proof at the door, which narrows key sales without identifying the fan.

### Double entry at the door
- The seller decides each admission by writing one row per ticket, so of two gates scanning a ticket at the same moment exactly one admits it (`ALREADY_ADMITTED` at the other); the credential is then revoked on chain with reason "admitted", retried until it lands, also after a restart.
- A ticket whose return is on its way is refused, and an admitted ticket cannot be returned.
- The proof path (a challenge on the door page) goes through the same decision, and Concordium Wallet for Web itself no longer offers a revoked ticket.
- The door learns which valid ticket was shown (event, tier, number), never the fan's name, account or fan id.

### A copied or stolen phone ticket
- The phone's code is signed for a 15-second step and accepted for about a minute, so a photo of the screen soon stops working (`PASS_EXPIRED`).
- The link that puts a ticket on a phone carries the phone's key after the `#`, which browsers do not send to servers; the agent shows it as a QR code on the fan's screen only, never to the assistant, and deletes the page after ten minutes.
- The phone's key only opens the door: it cannot return the ticket, and asking the agent for a new code replaces the phone at once (`PHONE_REPLACED`).

### Someone posing as door staff
- Scans, event counts and door challenges need a staff code, which only the organiser can make, after signing in with the organiser account.
- A code works for one event (`WRONG_EVENT`), ends with the event, is stored as a hash, and can be withdrawn at once.
- Staff see the event, tier and ticket number, never the fan.

### The attestor seeing document numbers
- The attestor sees the document issuer and number once, during verification, and keeps only the keyed hash.
- The anchored audit record commits to the full presentation, which contains the revealed number; Fairseat keeps only the anchor and discards the record, so the anchor cannot be opened later.
- The fan id is pseudonymous personal data under GDPR; the chain holds only per-drop keys, ticket holder keys and payment hashes.

### The organiser biasing the draw
- The draw service commits to `sha256(secret)` in the drop's terms before entry opens.
- After entry closes it reveals the secret with the hash of the first finalized block after the close; the contract checks the commitment, computes the seed and ranks every entry.
- Anyone can recompute the ranking and allocation from public data, and the recompute also checks that the block hash is the first finalized block after the close.
- The ranking is written in pages (version 3): the contract accepts a page only if every key is an entry of the drop and each score is strictly higher than the last one ranked, and the drop becomes Drawn only when every entry is ranked, so a completed draw is exactly the order the seed determines.
- Pages come from the operator or the organiser only: a page that skipped an entry would leave that entry unrankable, so an open entrypoint would let anyone strand a drop; a stranded drop can only be cancelled (its phase is recorded as `Drawing`), and nothing is sold or owed while it is ranking.
- The contract accepts any 32 bytes as the block hash (contracts cannot read block hashes), so a wrong block is caught by the public recompute, not by the contract.
- If the secret is not revealed within an hour of the close, anyone can void the drop on chain, and every refund it owes is recorded; the draw itself is then refused.
- The organiser can still cancel after seeing the result; the cancellation records the phase it happened in, so a re-rolled drop is visible on chain.
- The operator records the entries, each with a proof hash on chain that commits to the evidence for it: the agent's signed request, the consent transaction and the Fan Pass presentation.
- An auditor checks that evidence with `scripts/audit.ts check`, which reports an entry with a changed or missing record, an agent whose signature does not fit, and a fan id used twice.
- The evidence is stored encrypted to the organiser's audit key, because it links agents and their owners' accounts to a drop; the sellers cannot open what they stored.

### Winners who never pay
- Each allocation has a deadline (`buy_window` after it is given); after it, anyone can lapse the unbought seats, which go to the next fans in draw order, each with a fresh deadline, or become unsold seats for the last-call seller.
- The leadership election nonce is never used: it is known in advance.
- The draw secrets live only in the draw service's own data volume; the sellers run in separate containers with their own volumes and cannot read them.

### Linking a fan across drops
- On chain, a fan appears only as a per-drop key, so two drops cannot be linked from chain data alone.
- The contract does not store the payer account; the payment hash recorded at confirmation still links a ticket to the paying agent wallet and through it to the agent's registry owner.

### Agents spending more than they should
- Each agent has its own wallet with a small balance, an x402 spend cap per payment, and accepts only the configured token.
- The agent pays only the organiser recorded for the drop on chain and only the reserved amount: its x402 client drops every other payment option before signing (a recipient allowlist), so a seller cannot redirect or inflate a payment.
- Auto mode runs the same functions as the assistant's tools, one action at a time across processes, only for the events, quantity and price the fan set.
- The agent, each seller and the x402 client all enforce these limits; Protocol-Level Locks can add an on-chain check once Concordium ships them.
