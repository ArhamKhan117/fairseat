<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light.png">
  <img src="assets/readme/hero-light.png" alt="Fairseat: fair ticket drops for fans and their AI agents, without scalpers" width="960">
</picture>

<p align="center">
  <a href="https://fairseat-app.vercel.app"><img alt="Live app" src="https://img.shields.io/badge/live_app-fairseat--app.vercel.app-0b0c0e?style=flat-square"></a>
  <img alt="Concordium testnet" src="https://img.shields.io/badge/Concordium-testnet_only-0b0c0e?style=flat-square">
  <img alt="Drops contract: 81 tests, verifiable build" src="https://img.shields.io/badge/drops_contract-81_tests,_verifiable_build-0b0c0e?style=flat-square">
  <img alt="Payments: x402 in EUDemo" src="https://img.shields.io/badge/payments-x402_in_EUDemo-0b0c0e?style=flat-square">
  <img alt="Fan agent: MCP server" src="https://img.shields.io/badge/fan_agent-MCP_server-0b0c0e?style=flat-square">
  <br>
  <img alt="Node 22" src="https://img.shields.io/badge/Node-22-5f5f6b?style=flat-square">
  <img alt="Rust with cargo-concordium 5" src="https://img.shields.io/badge/Rust-cargo--concordium_5-5f5f6b?style=flat-square">
  <a href="LICENSE"><img alt="MIT, contracts MPL-2.0" src="https://img.shields.io/badge/license-MIT,_contracts_MPL--2.0-5f5f6b?style=flat-square"></a>
</p>

<p align="center">
  <a href="https://fairseat-app.vercel.app"><b>Live app</b></a> &nbsp;|&nbsp;
  <a href="https://youtu.be/gzjCjedh86I"><b>Demo video</b></a> &nbsp;|&nbsp;
  <a href="#how-it-works">How it works</a> &nbsp;|&nbsp;
  <a href="#try-it">Try it</a> &nbsp;|&nbsp;
  <a href="#judges-guide">Judges' guide</a> &nbsp;|&nbsp;
  <a href="#design-boundaries">Design</a> &nbsp;|&nbsp;
  <a href="docs/threat-model.md">Threat model</a>
</p>

Fair ticket drops for fans and their AI agents, built to keep scalpers' bots and fake accounts out.
Built for the Concordium Trusted Agents Hackathon, on Concordium testnet.

An organiser's box-office agent sells through a draw anyone can recompute, and a fan's agent buys within a mandate the fan approved.
Each fan gets one allowance per identity document per organiser, proved privately with Concordium ID, and shared by all of that fan's agents.
Payment is x402 in a stablecoin, straight to the organiser, with the fee sponsored, and each ticket is a credential that is non-transferable on the registry.

> [!NOTE]
> Everything here runs on Concordium testnet, with test identities and test tokens; no real funds are involved.

## Contents

- [Live](#live)
- [The problem](#the-problem)
- [How it works](#how-it-works)
- [At the door](#at-the-door)
- [How two agents trust each other](#how-two-agents-trust-each-other)
- [The draw](#the-draw)
- [Try it](#try-it)
- [On chain](#on-chain-testnet)
- [Judges' guide](#judges-guide)
- [Design boundaries](#design-boundaries)
- [Path to production](#path-to-production)
- [Repository](#repository)
- [License](#license)

## Live

| What | Where |
|---|---|
| Web app | [fairseat-app.vercel.app](https://fairseat-app.vercel.app): a landing page, and a dashboard with drops, public draw recompute, reconcile, your tickets, agents, door staff, organiser console and status; plus the ticket page and the door scanner for phones |
| Box office (seller agent 2346) | [box.34-88-206-175.sslip.io](https://box.34-88-206-175.sslip.io/health) |
| Last-call seller (agent 2347) | [lastcall.34-88-206-175.sslip.io](https://lastcall.34-88-206-175.sslip.io/health) |
| Attestor (enrolment and Fan Pass) | [attestor.34-88-206-175.sslip.io](https://attestor.34-88-206-175.sslip.io/health) |
| Draw service | [draw.34-88-206-175.sslip.io](https://draw.34-88-206-175.sslip.io/health) |
| Agent Cards and credential metadata | [fairseat-indol.vercel.app](https://fairseat-indol.vercel.app) |
| Demo video (every transaction real) | [youtu.be/gzjCjedh86I](https://youtu.be/gzjCjedh86I) |
| X | [@UseFairseat](https://x.com/UseFairseat) |

The four services run on one GCP VM, each in its own container; the x402 facilitator is internal only.

## The problem

Ticket limits counted per account are limits counted per fake account.
The FTC's 2025 complaint against Live Nation and Ticketmaster alleges that five brokers controlled 6,345 accounts holding 246,407 tickets ([FTC press release](https://www.ftc.gov/news-events/news/press-releases/2025/09/ftc-sues-live-nation-ticketmaster-engaging-illegal-ticket-resale-tactics-deceiving-artists-consumers)), and in September 2026 the court denied the companies' motion to dismiss ([order](https://www.ftc.gov/system/files/ftc_gov/pdf/LiveNation-OrderDenyingMTD.pdf)).
AI shopping agents make it worse: a fan's agent and a scalper's bot send almost the same traffic, and the industry's stated fix is to count limits per verified identity, not per session.
Fairseat does that, for agents, with zero-knowledge proofs instead of passport photos.

## How it works

<img src="assets/readme/pipeline.png" alt="One drop from commitment to the door, in three columns. Before entry opens, the organiser anchors the terms and a draw commitment, and the fan proves age and residence once, approves a mandate and gets a Fan Pass. In the middle, the draw: agents check each other, one allowance per identity document per organiser, the seed from the secret, the first finalized block after the close and the entries hash, and a ranking written in pages of 400. On the right, winners reserve, pay over x402 and receive a credential ticket, which works once at the door." width="960">

1. **The organiser creates a drop.**
   The terms (event, price in EUDemo, seats, allowance per fan, age and residence rules, entry window, draw commitment) are hashed and anchored in the drops contract before entry opens.
2. **The fan proves once, privately.**
   From the account that owns their agent (Concordium Wallet for Web), the fan proves age 18+ and Nordic residence with Concordium Verify and Access, and reveals the identity document issuer and number one time.
   The enrolment page also offers the Concordium ID App and mobile wallet over WalletConnect.
   The organiser's attestor keeps only a keyed hash (the fan id), anchors an audit record, and discards the raw values.
3. **The fan approves a mandate for their agent.**
   Events, maximum tickets, maximum spend and expiry; the mandate's hash is anchored by a transaction from the fan's own account, with the fee sponsored.
   The attestor then issues a Fan Pass (a CIS-4 credential) to a key the agent holds, so later drops need no new reveal.
   With auto mode on, the agent then enters the events the fan named and buys what it wins by itself, within the mandate and the fan's own price limit.
   The fan can revoke it at any time with one more transaction from their own account; every seller then refuses it (`MANDATE_REVOKED`).
4. **Agents check each other** before anything is entered or paid ([below](#how-two-agents-trust-each-other)).
5. **A draw, not a queue**, that anyone can recompute from chain data ([below](#the-draw)).
6. **Winners pay over x402.**
   Reserve, pay, confirm: the fan's agent pays EUDemo from its own wallet straight to the organiser, Fairseat's facilitator sponsors the fee, and the box office reads the transfer back from the node before the contract records the payment hash and issues the tickets.
   The agent's payment client only pays the organiser recorded for the drop on chain, and only the reserved amount (a recipient allowlist and spend cap in code, written so Protocol-Level Locks could enforce them later).
7. **Tickets are credentials.**
   Each ticket is a CIS-4 credential in the drops contract with a fresh holder key.
   The agent puts it on the fan's phone, staff scan it at the door, and the ticket is revoked as admitted ([below](#at-the-door)).
   A fan who cannot go returns the ticket at face value; the next fan in the draw order gets the seat, and the organiser's refund is recorded on chain.
8. **Leftover seats go to a separate last-call agent.**
   Seats a drop leaves unsold become a follow-on drop run by the organiser's last-call seller agent (its own registered agent and wallet), with a short entry window and its own draw, open only to Fan Pass holders.
   Cancellations, late payments and returns all end in refunds the contract records once.

## At the door

1. **The ticket moves to the phone.**
   The fan asks their agent for the ticket on their phone and scans one QR code.
   The phone gets a key of its own, which the ticket's holder key signs for, so the ticket's own key stays with the agent; naming a new phone replaces the old one.
2. **The phone shows a code that changes every 15 seconds.**
   Each code is signed by the phone's key and works for about a minute, so a photo of the screen soon stops working.
3. **Staff scan it with any phone camera.**
   The organiser signs in with their account and makes a link per gate or person; each link opens the scanner for one event, ends with the event, and can be withdrawn.
   The scanner shows green or red, with the ticket's number and tier and a live count, never a name.
4. **One entry per ticket, at any number of gates.**
   The seller decides each scan at once, so two gates scanning the same ticket let it in once; the admission is then recorded on chain.

Fans whose ticket stays with their agent or wallet can still enter with a proof: the door page shows a challenge, and the answer reveals the event, tier and number.

## How two agents trust each other

<img src="assets/readme/handshake.png" alt="A sequence between four lifelines: the fan agent, the box office, the Agent Registry and Concordium testnet. First the fan agent checks the seller: it sends a fresh challenge over A2A, the box office signs it together with its token and host using its registered agent wallet, the fan agent reads the seller from the Agent Registry and requires the host to be the card's endpoint, refusing IMPOSTOR_SELLER or RELAYED_SELLER_PROOF otherwise. Then the seller checks the fan agent: a signed entry with a Fan Pass proof, a registry lookup of the fan agent, a chain check of the mandate, revocation and allowance, and an answer that is either a recorded entry or a stable reason code." width="960">

Over A2A, the fan's agent checks the box office's badge and requires it to sign a fresh challenge, naming its own host, with its registered agent wallet.
The host must be the one the agent dialled and a service endpoint in the seller's registry-pinned card, so an impostor seller is refused, and so is a server that relays the real seller's answers.
The agent pays only the seller agent's registry owner, and only when that account is the drop's organiser on chain.
The box office checks the fan agent's badge and signature, its Fan Pass proof and the anchored mandate before it records an entry.
Every refusal carries a stable reason code, for example `ALLOWANCE_SHARED` when a second agent of the same fan tries to enter.

## The draw

<img src="assets/readme/draw.png" alt="A timeline of six steps: commit the hash of a secret before entry opens, chain each entry into the entries hash during the entry window, take the first block finalized after the close, reveal the seed as the hash of the secret, block and entries hash within an hour, rank entries by the hash of seed and drop key in pages of 400, and allocate seats in that order during the buy window. Below, a schematic draw order and the five checks the recompute script prints as PASS." width="960">

The organiser commits to a secret's hash before entry opens.
After entry closes, the secret is revealed with the hash of the first finalized block after the close, and every entry is ranked by `sha256(seed || drop key)`.
The ranking is written in pages of up to 400 entries: the contract accepts a page only if each entry's score is strictly higher than the last one ranked, and the draw completes only when every entry is ranked.
So the order on chain is the one the seed determines, for up to 100,000 entries a drop.
A secret that is not revealed within an hour lets anyone void the drop (`voidUnrevealed`).

Every drop page in the web app reruns the draw in your browser, and so does this script, from chain data only:

```bash
npx tsx scripts/recompute-draw.ts 16
```

## Try it

### Without any keys

| Check | How |
|---|---|
| Browse drops, recompute a draw, reconcile payments | Open the [live web app](https://fairseat-app.vercel.app); each drop page reads the drop, its entries and its draw order from the contract on a testnet node, in your browser |
| Every test suite and every public claim | `pnpm verify` (below) |
| The fan agent verifies both live sellers | The first command below |
| A relaying impostor seller is refused | The last two commands below |

The fan agent verifies both live sellers (registry entry, badge, and a fresh challenge signed by each seller's agent wallet naming its own host) and lists their drops:

```bash
FAIRSEAT_BOX_OFFICE_URL=https://box.34-88-206-175.sslip.io FAIRSEAT_LAST_CALL_URL=https://lastcall.34-88-206-175.sslip.io FAIRSEAT_AGENT_DIR=/tmp/fairseat-agent npx tsx scripts/agent.ts fan_a_agent 2344 find_drops
```

An impostor that relays the agent's challenge to the real box office and hands back its genuine signature is refused with `RELAYED_SELLER_PROOF`; start it, then point the agent at it:

```bash
FAIRSEAT_BOX_OFFICE_URL=https://box.34-88-206-175.sslip.io npx tsx scripts/e2e/impostor-box-office.ts 7198 relay
```

```bash
FAIRSEAT_BOX_OFFICE_URL=http://localhost:7198 FAIRSEAT_LAST_CALL_URL=https://lastcall.34-88-206-175.sslip.io FAIRSEAT_AGENT_DIR=/tmp/fairseat-agent npx tsx scripts/agent.ts fan_a_agent 2344 find_drops
```

### Set up

| Needs | For |
|---|---|
| Node 22 and pnpm | everything |
| Rust with `cargo-concordium` 5.0.0 | the contract tests and the Web3 ID issuer CLI |
| Docker | `cargo concordium verify-build`, which `pnpm verify` runs |

```bash
pnpm install
```

```bash
cargo build --release --manifest-path tools/web3id-issuer/Cargo.toml
```

Check every claim and run every test suite at once, with no keys:

```bash
pnpm verify
```

Check any drop yourself, from chain data only:

```bash
npx tsx scripts/recompute-draw.ts 0
```

```bash
npx tsx scripts/reconcile.ts 0
```

### Run the flows on testnet

The flow scripts sign as the demo organiser, fans and agents, so they need this project's testnet keys in `internal/`, which are not in the repository.
Start the four services, each in its own terminal:

| Service | Port | Command |
|---|---|---|
| x402 facilitator | 7100 | `npx tsx services/facilitator/src/server.ts` |
| Attestor | 7101 | `npx tsx services/attestor/src/server.ts` |
| Box office | 7102 | `npx tsx services/box-office/src/server.ts` |
| Draw service | 7103 | `npx tsx services/draw/src/server.ts` |
| Last-call seller (optional) | 7104 | the box office again with `FAIRSEAT_OPERATOR_ROLE=last_call` |

Then run a flow through the fan agents' MCP servers:

| Script | What it shows |
|---|---|
| `scripts/e2e/core-flow.ts` | The impostor seller refused, a bot without a badge refused, two fans entering, a second agent of the same fan refused as `ALLOWANCE_SHARED`, the draw revealed and recomputed, the purchases, the door admitting a ticket once, a return going to the next fan in the draw order, the organiser's refund, and the public checks, each with a CCDExplorer link |
| `scripts/e2e/match-day.ts` | Two agents on auto mode entering, winning and buying by themselves, tickets moved to phones, two gates scanning (one ticket at both at once, an old picture, a replaced phone, staff of another event, a withdrawn link), a return, and the entry audit, with a changed and a missing record caught |
| `scripts/e2e/edge-paths.ts` | A payment found when settle gives no hash, a late payment, a cancelled drop, refunds paid once; needs the box office started with the test-only switches `FAIRSEAT_TEST_IGNORE_SETTLE_HASH=1` and `FAIRSEAT_TEST_ALLOW_LATE_PAY=1` |
| `scripts/e2e/last-call.ts` | Leftover seats handed to the last-call seller; needs the last-call seller on port 7104 |

```bash
npx tsx scripts/e2e/core-flow.ts
```

### From an AI assistant

Set up your own agent with one command; it needs Node 22 and Concordium Wallet for Web on testnet:

```bash
npx -y https://fairseat-app.vercel.app/fan-1.2.0.tgz setup
```

You give the agent its own wallet account, then approve three Agent Registry transactions from your main account on a page of the web app.
Then add it to Claude Code, or run the part after `--` from any assistant that supports MCP:

```bash
claude mcp add fairseat-fan -- npx -y https://fairseat-app.vercel.app/fan-1.2.0.tgz
```

`agents/fan-agent/SKILL.md` tells an agent how to use it.
From a checkout, `.mcp.json` registers the same agent together with Concordium's hosted Agent Registry MCP.
Other agents can start from [AGENTS.md](AGENTS.md) and [llms.txt](llms.txt).

## On chain (testnet)

| What | Where |
|---|---|
| Drops contract (also the CIS-4 ticket registry) | [`<13274,0>`](https://ccdexplorer.io/testnet/instance/13274/0), version 3.0.0 (paged draw, up to 100,000 entries a drop), verifiable build, module `68e4dd84...` |
| Earlier drops contract versions, still readable | 2.0.0 [`<13272,0>`](https://ccdexplorer.io/testnet/instance/13272/0) and 1.0.0 [`<13214,0>`](https://ccdexplorer.io/testnet/instance/13214/0) |
| Fan Pass registry (CIS-4) | [`<13213,0>`](https://ccdexplorer.io/testnet/instance/13213/0) |
| Box office agent | Agent Registry token 2346, badge `JyP9UgQec45ATJfik9Cfp` |
| Last-call seller agent | token 2347, badge `JyP9UhW8Y5a6HRuUxxDPs` |
| Fan agents | 2344 (Freja), 2348 (Freja's second agent), 2345 (Mads) |
| Payment token | EUDemo (allow-listed PLT) |

Every run of `scripts/e2e/core-flow.ts` prints a CCDExplorer link for each transaction it makes.

**The paged draw at scale.**
On testnet, through the hosted services, drop 10 on `<13274,0>` took 410 synthetic entries (random drop keys from `scripts/checks/scale-draw.ts`, not real fans).
The hosted draw service revealed it in [`a84feda5...`](https://ccdexplorer.io/testnet/transaction/a84feda5435f6b003056e429ce2f3d4ce6240b1749e17e292a66841a6a072fd4) and ranked it in two pages, [`a497c04d...`](https://ccdexplorer.io/testnet/transaction/a497c04d67b639b33d51050b3f835463d3d649a17304f16baf5f9d0125df2494) (400 entries) and [`5eb342ce...`](https://ccdexplorer.io/testnet/transaction/5eb342ce274a224cf7ec8ce973464d6558b3afb81592ddd484cdff8ff969b9a4) (10).
Its drop page and `scripts/recompute-draw.ts 10` reproduce the order from chain data.
An earlier 450-entry run against a local stack (drop 6) did the same.

**Which drops are listed.**
The web app lists the drops the hosted sellers run.
On `<13274,0>`, drops 0 to 6 came from test runs against a local stack (their anchored terms URLs point at localhost), so they are on chain but not listed.
Drop 2 among them was created by another account to show the box office refusing it (`NOT_OUR_ORGANISER`) and was voided on chain once its reveal window passed (`voidUnrevealed`), as were version 2 drops 7 and 11 from interrupted runs.
On 7 December a deploy that split the services' storage lost the hosted services' own records (listings, reservation rows, draw records).
Drops 7 to 9 were re-listed with terms rebuilt from chain data (each matching its anchored hash), and their on-chain records are complete, but the services no longer hold rows for their purchases.
Scale-test drop 10 was cancelled once the test ended, because its synthetic winners can never buy.
Drops 7 to 20 were sold for the first demo organiser account by its seller agents 1659 and 1678.
From drop 23 the hosted services sell for a second demo organiser account, as agents 2346 and 2347, on the same contracts.
Drops 17, 21 and 22 are on chain but not listed; drops 23 and 24 took their place.

## Judges' guide

| Criterion | Evidence |
|---|---|
| Depth of integration | Verify and Access V1 (account-based, anchored request and audit record), CIS-4 credentials (Fan Pass and tickets), Concordium Wallet for Web for proofs, sponsored consent, drop creation and ticket credentials (see [Wallet evidence](#wallet-evidence)), the Concordium ID App and mobile wallet over WalletConnect, Agent Registry badges and agent wallets on both sides, x402 with sponsored PLT transfers, sponsored register-data consent from the fan's own account, and one Rust contract with 81 tests. |
| Works end to end | `scripts/e2e/core-flow.ts` runs the whole flow on testnet through the MCP agents and prints a CCDExplorer link for every step; `edge-paths.ts` and `last-call.ts` cover late payments, cancellation, refunds and leftover seats; `pnpm verify` re-checks the contract build, the agents, every draw and every payment and refund from chain data. |
| Credible path to production | See [Path to production](#path-to-production): measured fees per ticket, who pays them, what a fan has to do, and what changes for mainnet. |
| Usefulness | Built for the agentic ticketing pilot Concordium announced with the Danish ice hockey union ([announcement](https://www.concordium.com/article/concordium-hits-the-ice-official-ai-partner-of-the-danish-national-hockey-team)). |

### Wallet evidence

These legs ran in Concordium Wallet for Web on testnet, against the credential registry `<13208,0>`, and every transaction is on chain.

| Leg | Transactions |
|---|---|
| V1 proof answered by the wallet | request anchor [`0d318990...`](https://ccdexplorer.io/testnet/transaction/0d3189908a66b14c592852f47d6b5328d94147cb99ccd091348d6c967b61dee8), audit anchor [`ea906153...`](https://ccdexplorer.io/testnet/transaction/ea9061532323381351afdcaa5ef62e5b0c8bba55901d32c0adbea4872bf364fc) |
| Mandate consent signed and sent by the wallet from the fan's account, fee sponsored | [`3e69c423...`](https://ccdexplorer.io/testnet/transaction/3e69c423e8839ab1eaefe7319c3a75c052f2191f11eb71df884979f48b9eba32) |
| A ticket credential added to the wallet, proved to Concordium's hosted verifier, then revoked as admitted; after that the wallet itself offers no credential to prove | registered [`19c20641...`](https://ccdexplorer.io/testnet/transaction/19c2064108108cc3ed5afa401edde7f2792144ff0ff5642b46fec5f2eb91aa45), revoked [`2e16f61a...`](https://ccdexplorer.io/testnet/transaction/2e16f61a25a07089d833a38ed4c92ec3886e7dc1a1387a17d44e380ed2ccb268) |

## Design boundaries

- Allowances count per identity document per organiser: a fan's agents share one allowance, and each identity document gets its own.
- A drop holds up to 100,000 entries and 20,000 seats, with up to 1,000 tickets per identity document, and the ranking is written in pages of 400.
  Measured on testnet: a 400-entry page of a 410-entry drop used 115,832 energy (about 1,230 testnet CCD, or 2.3 EUR at the mainnet energy price).
  From the contract's test harness: a page in a 100,000-entry drop uses about 300,000 energy, so a full 100,000-entry draw is 250 pages, about 63.6 million energy, roughly 1,300 EUR (about 1.3 cents per entry).
  The seller's operator wallet holds each page's energy up front, and the organiser can also send pages; past 100,000 entries the seller answers `DROP_FULL`.
- The attestor sees the document issuer and number once, during verification, and keeps only a keyed hash.
- Testnet identities are typed in by the tester; on mainnet a real identity provider checks each document.
- Tickets are non-transferable on the registry, and a fan who cannot go returns the ticket at face value to the next fan in the draw order, so the platform offers no resale route.
- Tokens move account to account, so the contract records each payment hash and the public reconcile check matches every one against the chain.
- The organiser pays refunds: the contract records what is owed and what was paid, once, the organiser finds what is owed from chain data (`pay-refunds`), and `pnpm verify` checks every recorded refund against its transfer.
- Agent spend limits are enforced at three points: the fan's agent counts its purchases under the mandate across both sellers, each seller checks the mandate again, and the x402 client caps each payment and pays only the drop's organiser.
- A proof from a wallet account binds the fan's account to the agent directly; a proof from the Concordium ID App is identity based, and the binding then comes from the mandate consent sent from the owner's account.
- Agent identity is read live from Concordium's hosted Agent Registry (`agent_of` and the badge check, cached for a minute).
- The organiser runs its own drops: its seller adds the entries (each with a proof hash), it reveals the draw secret, and it can cancel a drop, with the cancellation, its phase and every refund owed on chain.
  The draw recompute proves the arithmetic and that the block was the first finalized one after the close.
- The seller agents (box office and last call) are deterministic services with their own registry identities and wallets, on purpose: a seller should apply published terms the same way to every fan, not improvise.
  The reasoning agent is on the fan's side: the MCP fan agent, driven by any MCP host such as Claude.
- The full analysis is in [docs/threat-model.md](docs/threat-model.md).

## Path to production

**Who it is for first.**
Concordium named itself AI partner of the Danish national ice hockey team and announced a verified-fan programme and an agentic ticketing pilot; Fairseat is built for that use case.
Danish clubs and Nordic festivals come next, where reselling above the original price is already illegal in Denmark ([Forbrugerrådet Tænk](https://taenk.dk/raadgivning-og-rettigheder/koncertbilletter-undgaa-betale-overpris)).

**What a ticket costs in fees.**
Concordium prices energy in euros: 1 EUR buys 50,000 energy on mainnet and on testnet (`euroPerEnergy` in the chain parameters), so these testnet measurements carry over.

| Step | Energy (measured on testnet) | EUR | Paid by |
|---|---:|---:|---|
| Fan enrolment, once per fan and organiser (two anchors, sponsored consent, Fan Pass) | about 3,500 (estimated from its parts) | about 0.07 | organiser (attestor and sponsor) |
| Entry | 2,819 | 0.06 | organiser's seller agent |
| Reserve | 2,497 | 0.05 | organiser's seller agent |
| Payment (sponsored PLT transfer) | 791 | 0.02 | organiser's sponsor |
| Confirm and issue, 1 ticket | 4,488 | 0.09 | organiser's seller agent |
| Door admission, per ticket | 2,219 | 0.04 | organiser's seller agent |

A fan who buys one ticket costs the organiser about 0.26 EUR in network fees, and an entry that loses the draw about 0.06 EUR; the fan pays none.
That is far below a typical ticketing service fee, so the organiser can absorb it.

**What a fan does.**
Once: get a Concordium identity in the Concordium ID App or wallet (a real identity provider checks a document), set up their agent with one command and three wallet approvals, and approve the mandate on the enrolment page.
After that the fan's agent enters and buys on its own; the fan only signs again when the mandate expires.

**Who registers a fan's agent.**
In production the fan never runs a script: the AI assistant or app that hosts the fan's agent registers it in the Agent Registry with the fan's wallet as owner (one approval in the wallet), gives it its own low-balance wallet, and pins its card; the enrolment page then does the one-time proof and the mandate.
Today the fan does it with the `setup` command: the agent signs with its own account, the fan's wallet registers it, links that account and publishes its card, and the agent asks the fan to confirm the owner account before it signs.
The attestor hosts the agent's card and never sees a private key.

**Auditable entries.**
Each entry carries a proof hash on chain, and the seller keeps what it commits to: the fan agent's signed request with its drop key, the consent transaction and the Fan Pass proof.
The seller encrypts it to the organiser's audit key before it sends the entry; the secret half of that key stays on the organiser's machine.
For an audit, the organiser opens one drop's records for the auditor, who checks them against the registry and the chain with one command and no keys:

```bash
npx tsx scripts/audit.ts open 25 audit.json
npx tsx scripts/audit.ts check audit.json
```

The check confirms each entry's hash, signature, Fan Pass, mandate and consent, and that no entry is missing and no fan entered twice.
The file names agents and their owners' accounts, so it goes to the auditor only.

**Doors.**
A ticket is admitted by the seller that sold it (the contract lets only a drop's operator admit).
A staff link carries access to every seller that lists the event, and the scanner sends each ticket to the right one, so one gate handles box office and last-call tickets together.

**What changes for mainnet.**

| Area | Today on testnet | For mainnet |
|---|---|---|
| Organiser identity | A testnet person identity | A Global FinReg company identity with an LEI, so the seller agents' badges point to an accountable company |
| Payment token | EUDemo, testnet only | A mainnet stablecoin with real supply: StablR EURR or USDR are listed on mainnet today ([wallet proxy](https://wallet-proxy.mainnet.concordium.software/v0/plt/tokens)) |
| Fees | The facilitator and sponsor run with a CCD float | The organiser tops up the float; the seller agents hold about a month of contract fees and warn below 200 CCD |
| Agent spend limits | Enforced by the agent, each seller and the x402 client | Also on chain with Protocol-Level Locks once Concordium ships them |
| Operations | One VM, each service in its own container with its own data volume (so no seller can read the draw service's unrevealed secrets), SQLite files with daily disk snapshots kept for 14 days, a health check every 30 minutes (`.github/workflows/health.yml`), and `sslip.io` hostnames | A managed database with point-in-time backups, the draw secrets in a key store, monitoring, and a real domain |
| Contract | Deployed from a verifiable build with no upgrade entrypoint, so what is reviewed is exactly what runs | An independent audit; each new version is a new instance (three so far on testnet), so the version a drop runs on never changes under it |
| Scale | The paged draw handles up to 100,000 entries a drop | Beyond that a drop would need a second level, such as a Merkle commitment to the entry list |

## Repository

<img src="assets/readme/repository.png" alt="What runs where, in three columns. Agents and clients: the fan agent, an MCP server with 12 tools that pays only within its mandate and signs with its own key, and the web app. Services: the seller agents (box office 2346 and last call 2347), the draw service, and the attestor and facilitator. On chain: the drops contract at 13274,0, also the CIS-4 ticket registry, with 81 tests and a verifiable build, Concordium's hosted Agent Registry and Verify and Access, and the Fan Pass registry." width="960">

<img src="assets/readme/tree.png" alt="The annotated file tree: contracts/drops with lib.rs, 81 integration tests, SPEC.md, NOTES.md and the verifiable source archives highlighted; then the shared TypeScript in packages/core, the four services with their ports, the fan agent, the web app, the cards site, the Web3 ID issuer CLI, the scripts including verify.ts and the e2e flows, deploy and the threat model." width="960">

The figures are drawn from the web app's own colour tokens, logo paths and fonts by `tools/make_readme_art.py` (Pillow; `pip install -r tools/requirements-readme-art.txt`, after `pnpm install`):

```bash
python3 -m tools.make_readme_art
```

## License

MIT ([LICENSE](LICENSE)), except the two smart contracts in `contracts/drops/` and `contracts/credential-registry/`, which stay MPL-2.0 because they build on Concordium's MPL-2.0 credential-registry example.
