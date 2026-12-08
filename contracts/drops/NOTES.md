# Fairseat drops contract notes

## Provenance

`SPEC.md` is the specification and the source of truth.
`src/lib.rs` implements it as one contract, `fairseat_drops`, that is also the CIS-4 credential registry for the tickets.
The CIS-4 part (credential types, events and their tags, the three revocation paths, the CIS-4 views and the serialization helpers) is copied from Concordium's `examples/credential-registry` (github.com/Concordium/concordium-rust-smart-contracts, main at commit a760ba0d, MPL-2.0) and adapted.
The unchanged upstream copy is in `../credential-registry/`.
`src/lib.rs` and the tests carry the MPL-2.0 notice, `LICENSE` is the upstream MPL-2.0 text, and the crate license is MPL-2.0.
`Cargo.toml` mirrors the example's pins (`concordium-std =11.0.0`, `concordium-cis2 =7.0.1`, dev `concordium-smart-contract-testing =5.0.0`, `concordium-std-derive =6.1.0`), its empty `[workspace]` and its release profile.
The extra dev dependencies (`concordium-rust-sdk`, `serde_json`, `sha2`, `ed25519-dalek`) are already in the testing crate's graph; they read the embedded schema, recompute the draw and sign holder messages in the tests.
`rust-toolchain.toml` pins Rust 1.98.1 with the `wasm32v1-none` target, so a verifiable build records the same toolchain on every machine.

## Build and test

- `cargo concordium build --out dist/fairseat_drops.wasm.v1` builds the module with the schema embedded (the default in cargo-concordium 5).
- `cargo concordium test` builds `concordium-out/module.wasm.v1` and runs all integration tests (`tests/integration/`), which load that file.
  Plain `cargo test` only works after `cargo concordium test` has written the module.
- `cargo clippy --all-targets` and `cargo fmt --check` are clean.
- Energy figures print with `cargo test --test integration energy -- --nocapture`.
- The figures at the full 100,000 entries come from `full_scale_energy`, which is ignored by default because it sends 100,000 entries (about 6.5 ms each in a debug build): run `cargo test --release --test integration full_scale_energy -- --ignored --nocapture` after `cargo concordium test`.
- To test the deployable module itself, copy `dist/fairseat_drops.wasm.v1` over `concordium-out/module.wasm.v1` and run plain `cargo test --test integration` (`cargo concordium test` would overwrite it with a host build).
  Version 1 (`0.1.0` sources, instance `<13214,0>`) passed all 49 of its tests against its verifiable module; version 2 (instance `<13272,0>`, module `b79be0b49dee3c3d911de5572d990a803cc5ed8a64365b91d946d75e240f1ed3`) is a verifiable build whose source archive is `verifiable/fairseat_drops-2.0.0.tar`; `cargo concordium verify-build` says the source and module match.
  Version 3 (instance `<13274,0>`, module `68e4dd84255b4027318b5c140e7fa8338e5e85715241085953739e0762157943`) is a verifiable build whose source archive is `verifiable/fairseat_drops-3.0.0.tar` (sha256 `2dd0f392...`); `cargo concordium verify-build` says the source and module match.
- `FAIRSEAT_PRINT_EXAMPLES=1 cargo test --test integration examples_run -- --nocapture` prints the actual view and event JSON below, for when the contract or the examples change.
- Module size of version 3: 194,893 bytes for a plain host build (`cargo concordium build`), the same file `cargo concordium test` writes; its schema alone (`--schema-out`) is 60,769 bytes.
  A verifiable build adds a few hundred bytes of build info; the deployed version 3 module (`68e4dd84...`, instance `<13274,0>`) is that build, from `verifiable/fairseat_drops-3.0.0.tar`, and `cargo concordium verify-build` reports "Source and module match".
- Module size of version 2: 211,702 bytes for a plain host build, of which the embedded schema is 55,265 bytes.
- Version 1 was 189,607 bytes as a verifiable build and 189,368 bytes as a host build; its embedded schema was 47,759 bytes, because the error enum is repeated in the schema of every entrypoint.
- At the 754.6 CCD measured for deploying the 81,638-byte registry module, a deployment costs roughly 1,750 CCD.
- The release profile has `overflow-checks = true`, so an arithmetic overflow traps (the transaction fails) instead of wrapping.
- `dist/` and `concordium-out/` are ignored by git.

## Constants and limits

- `MAX_ENTRIES_PER_DROP = 100_000`; the 100,001st entry rejects with `TooManyEntries` (checked by `full_scale_energy`).
- `MAX_DRAW_PAGE = 400` drop keys per `drawPage`; the largest of the 250 pages of a 100,000-entry draw measured 303,585 energy (see "Energy"), and a full page's parameter is 12,812 bytes (the 65,535-byte parameter limit alone would allow 2,047 keys).
  A page costs more in a larger drop: 1,000-key pages measured 298,881 energy at 2,010 entries but up to 571,262 at 100,000, so the limit was set from the 100,000-entry run.
- `MAX_SUPPLY = 20_000`; `createDrop` rejects a larger supply with `InvalidSupply`.
- `MAX_CAP_PER_FAN = 1_000`; `createDrop` rejects a larger `cap_per_fan` with `InvalidCap`.
  `lapse` releases every unbought seat of an entry in one call and hands each to the waitlist; releasing 1,000 seats to 1,000 different entries measured 252,155 energy in a 1,006-entry drop and 417,868 inside the 100,000-entry drop (ranks 19,001 to 20,000), 14% of the 3,000,000 block limit.
  That is 250 to 420 energy per seat, so without this cap a `cap_per_fan` of 20,000 could put one lapse at 5,000,000 to 8,000,000 energy (extrapolated, not measured), over the block limit, and those seats could never be lapsed.
- `MAX_REVOKES_PER_CALL = 500` cancel `Revoke` events per `cancelDrop`, `voidUnrevealed` or `emitCancelRevokes` call (about 61 energy each, so a full batch is about 33,000 energy).
- `REVEAL_WINDOW = 1 hour`: `draw` must happen before `entry_closes + REVEAL_WINDOW`, and from then on anyone may call `voidUnrevealed`.
- `buy_window` is per drop (`createDrop`, at least 1 ms).
- `MAX_TICKETS_PER_RESERVATION = 32`; a fan with a larger allowance reserves in several rounds.
- `MAX_STRING = 256` bytes for every URL (terms, ticket metadata, issuer metadata, schema, credential metadata) and for the cancel reason.
- `MAX_TOKEN_ID = 32` bytes; the token id and terms URL must not be empty.
- One logged event is at most 512 bytes.
  A CIS-4 `Register` event holds the schema URL and the ticket metadata URL, so `createDrop` rejects ticket metadata that would not fit with the current schema (`EventTooLarge`).
  The contract remembers the largest ticket metadata of any drop, and `updateCredentialSchema` rejects a schema URL that would make an existing drop's tickets unconfirmable.
- The credential type must be `FairseatTicket`; init rejects anything else.

## Roles

- `admin`: the init sender (`issuer_account` in the init parameter is ignored).
  It alone calls `registerRevocationKeys`, `removeRevocationKeys`, `updateIssuerMetadata`, `updateCredentialSchema` and `updateCredentialMetadata`.
- `organiser`: the `createDrop` sender, the payee.
  It alone cancels its drop; it may also `draw`, `drawPage` and `recordRefund`.
- `operator`: named in `createDrop`.
  It calls `enter`, `draw`, `drawPage`, `reserve`, `confirm`, `registerLatePayment`, `admit`, `revokeCredentialIssuer` and `recordRefund` for its drop.
- Ticket holder: the Ed25519 key behind a holder id; it signs `returnTicket` and `revokeCredentialHolder`, and anyone may submit them.
- Revocation keys (registered by the admin): each signs `revokeCredentialOther` and can revoke any ticket of any drop; the ticket then owes a refund.
- `expire`, `lapse` and `voidUnrevealed` are open to anyone (each only when its time rule holds), and so is `emitCancelRevokes` for a cancelled drop; the views are free.
- Every account check uses `is_alias`, so any of the 2^24 aliases of an account is accepted (the tests send from aliases).
  The example's issuer check used `==`; this contract does not.
- A contract can never be organiser, operator or admin.

## Contract interface (contract name `fairseat_drops`)

All JSON below is the schema JSON form for `serializeInitContractParameters` and `serializeUpdateContractParameters` from `@concordium/web-sdk` with the embedded schema.
`tests/integration/schema_examples.rs` reads every block below from this file, serializes it with the schema embedded in the built module, and checks that each entrypoint with a parameter has an example.
It then runs the init, `createDrop`, `enter`, `draw`, `drawPage`, `reserve`, `confirm` and `admit` examples on a fresh test chain, and every view result and event shown below must equal what the contract returned or logged.
Conventions: options are `{"None":[]}` or `{"Some":[x]}`, timestamps are RFC 3339 strings, durations are strings like `"15m"`, hashes, keys and the draw secret are lowercase hex, signatures are 128 hex characters, and accounts are base58 addresses.
Returned JSON writes timestamps as `2027-01-20T09:00:00+00:00` and durations as `0d 0h 15m 0s 0ms`.
The addresses below are test addresses made from repeated bytes (admin `32Ace...`, organiser `36b45...`, operator `3B1VV...`), not real accounts.

### Init: `InitParams`

Same fields and bytes as the credential-registry example.
Init logs `IssuerMetadata`, one `RevocationKey` (Register) per key, then `Schema`.

```json init
{
  "issuer_metadata": { "url": "https://fairseat-indol.vercel.app/credentials/issuer.json", "hash": { "None": [] } },
  "credential_type": { "credential_type": "FairseatTicket" },
  "schema": { "schema_ref": { "url": "https://fairseat-indol.vercel.app/credentials/ticket-schema.json", "hash": { "None": [] } } },
  "issuer_account": { "None": [] },
  "issuer_key": "6c306a775eb988be9d775c3d0140c064c99df471bc8af00da09edc2f89fdc058",
  "revocation_keys": []
}
```

### `createDrop` (returns the `DropId`, a u64)

Checks `now <= entry_opens < entry_closes < event_ends`, `presale_closes` in `(entry_opens, entry_closes]`, `supply` in `1..=20000`, `cap_per_fan` in `1..=min(supply, 1000)`, `reservation_ttl > 0`, `buy_window > 0` (`InvalidBuyWindow`), and the string limits.
`buy_window` is how long an entry has to buy its allocation after the allocation last grew (see "Buy windows and lapse").
`draw_commitment` is `sha256(secret)` for the 32-byte secret revealed in `draw`; the example's secret is in the `draw` example.

```json param createDrop
{
  "operator": "3B1VVgL8Uac9jwjJpp4MtVdZ4yynZ13B4uMdHXwhZF5fsxYTVL",
  "terms_hash": "c166bd54d08d8ea13d16f916c36c16e3981276d9e19f9b0fa3dbb83c50053ec3",
  "terms_url": "https://fairseat-indol.vercel.app/drops/terms-0.json",
  "token_id": "EUDemo",
  "token_decimals": 6,
  "price": 180000000,
  "supply": 200,
  "cap_per_fan": 4,
  "entry_opens": "2027-01-18T09:00:00Z",
  "entry_closes": "2027-01-20T09:00:00Z",
  "presale_closes": { "Some": ["2027-01-19T09:00:00Z"] },
  "event_ends": "2027-02-13T22:00:00Z",
  "reservation_ttl": "15m",
  "buy_window": "2d",
  "draw_commitment": "3ffcde7c1d1225cf756a2f8cda5e02068c8ea9ccb1ec01ef026f73a88b83b4e5",
  "ticket_metadata": { "url": "https://fairseat-indol.vercel.app/credentials/ticket-metadata.json", "hash": { "None": [] } }
}
```

### `enter` (operator)

`quantity` is `1..=cap_per_fan`, the drop must be `Open` and `entry_opens <= now < entry_closes`, and a drop key enters a drop once.
The entry gets the next index, and `entries_hash = sha256(entries_hash || drop_key || quantity u32 LE)`, starting from 32 zero bytes.

```json param enter
{
  "drop_id": 0,
  "drop_key": "0f1fc4b7e76898d11142e13b1737ee0f5319b43537850f874d4e7443c1046a6b",
  "quantity": 2,
  "proof_hash": "73819ae4650f177509c0c148193e39becf3f3f6aec7e9e6995ec19c876f2d796"
}
```

### `draw` (operator or organiser)

Needs an `Open` drop, `entry_closes <= now < entry_closes + REVEAL_WINDOW` (`EntriesStillOpen` before, `RevealDeadlinePassed` after) and `sha256(secret) == draw_commitment`; the algorithm is described under "Draw".
It stores the seed and ranks nothing: the drop becomes `Drawing`, with `allocated = 0`, `unsold = supply` and `ranked = 0`, and `drawPage` ranks the entries.
With no entries the drop becomes `Drawn` at once, and `draw` logs `DrawCompleted` after `DrawRevealed`.

```json param draw
{
  "drop_id": 0,
  "secret": "1132920d6aa5a929420632c207af4dd986bb805cec2fefacb6ff3b578fe5cb79",
  "block_hash": "802a3799bf8593aa0617b2c450ae68ca2eac54e8409e2f4bbdf1ac29d8579bcc"
}
```

### `drawPage` (operator or organiser)

Ranks the next 1 to `MAX_DRAW_PAGE` (400) entries of a `Drawing` drop.
`drop_keys` continues the draw order from the drop's `ranked` count: every key must be an entry of the drop (`EntryNotFound`), and its `(score, entry index)`, with `score = sha256(seed || drop_key)` compared as 32 bytes, must be strictly greater than that of the previous key and of the drop's `last_ranked` (`DrawOrderViolated`).
An empty or longer page rejects with `InvalidDrawPage`, a page for a drop that is not `Drawing` (also after the last page) with `WrongDropStatus`, and any other sender with `NotAuthorized`.
A rejected page changes nothing.
Each key gets the next rank and `allocated = min(quantity, remaining supply)`; the last page makes the drop `Drawn` and sets `draw_buy_by = now + buy_window`.
The page below ranks both entries of the example run (the second fan first, by score) and completes the draw.

```json param drawPage
{
  "drop_id": 0,
  "drop_keys": [
    "38d48fe57e277068e21bf15b5e8d6d6114e04aa8bca52a8ed1d15ac26b7a50a0",
    "0f1fc4b7e76898d11142e13b1737ee0f5319b43537850f874d4e7443c1046a6b"
  ]
}
```

### `reserve` (operator; returns the `ReservationId`, a u64)

Needs a `Drawn` drop, `now < event_ends`, `now < buy_by` of the entry (`BuyWindowClosed`), `quantity` in `1..=32` and `bought + quantity <= allocated`.
An open reservation of the entry that has expired is expired first; one that has not rejects with `ReservationAlreadyOpen`.
`amount = quantity * price` and `expires = now + reservation_ttl`.

```json param reserve
{
  "drop_id": 0,
  "drop_key": "0f1fc4b7e76898d11142e13b1737ee0f5319b43537850f874d4e7443c1046a6b",
  "quantity": 2
}
```

### `confirm` (operator)

Needs a `Drawn` drop, `now < event_ends`, an `Open` reservation with `now < expires`, a payment hash never recorded before for this drop's organiser (as a payment or a refund), and exactly `quantity` distinct, unregistered holder ids.
`confirm` does not look at `buy_by`: a reservation opened before the deadline can be paid and confirmed until it expires.
It registers one CIS-4 credential per holder (holder revocable, valid from now until `event_ends`, the drop's ticket metadata) and logs one `Register` per ticket, then `Confirmed`.

```json param confirm
{
  "reservation_id": 0,
  "payment_hash": "2fb592230d1e0c906b36a19e99741006d0986238383e10d200c8857c6a86cc38",
  "holders": [
    "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
    "ab155abdb978371d35164c88a452e494d7ef288f4ad39d93b59f2adcc10158e6"
  ]
}
```

### `expire` (anyone)

The parameter is the reservation id; it needs an `Open` reservation and `now >= expires`, in any drop status.

```json param expire
0
```

### `registerLatePayment` (operator)

Records a payment for an `Expired` reservation as `LateRefundDue` with the reservation's amount.
The payment hash must be new for this drop's organiser.

```json param registerLatePayment
{
  "reservation_id": 0,
  "payment_hash": "1de51d198fc133b24b403d056534d95c813090ecbfab31e6965a3d67f81a3cb2"
}
```

### `returnTicket` (anyone, signed by the holder)

The holder signs these 79 bytes with the ticket key (plain Ed25519 over the bytes, no prehash):

| Bytes | Field | Encoding |
|---|---|---|
| 0..15 | `"FAIRSEAT:RETURN"` | ASCII, no length prefix |
| 15..23 | contract index | u64 little endian |
| 23..31 | contract subindex | u64 little endian |
| 31..63 | `holder_id` | the 32-byte Ed25519 public key |
| 63..71 | `revocation_nonce` | u64 little endian |
| 71..79 | `valid_until` | u64 little endian, milliseconds since the Unix epoch |

The nonce is the `revocation_nonce` from `credentialEntry`; it increments on return.
`valid_until` is the same timestamp as in the parameter: the call rejects with `ExpiredSignature` once `now > valid_until` (a return at exactly `valid_until` succeeds), and with `WrongSignature` if the parameter's `valid_until` differs from the signed one.
The function `return_message` in `src/lib.rs` builds the same bytes.
Test vector (`return_message_test_vector` in `tests/integration/tickets.rs`): contract `<13300,0>`, holder id `fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7`, nonce 0 and `valid_until` `2027-01-21T12:00:00Z` (1800532800000 ms) give:

```text
46414952534541543a52455455524ef4330000000000000000000000000000fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7000000000000000000321e38a3010000
```

Needs a `Valid` ticket, an `Active` credential and a `Drawn` drop.

```json param returnTicket
{
  "holder_id": "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
  "valid_until": "2027-01-21T12:00:00Z",
  "signature": "be0ae0352492fb4d985af76a833010ab36562dd6f14bcd5f3abff2e985caf74c37371fa8d779c2044ba30eec079638e69a26920640110c0ec2dc62daee07a12a"
}
```

### `admit` (operator)

Needs a `Valid` ticket, `now < event_ends` (`EventEnded`, like `reserve` and `confirm`; the credential itself still reads `Active` at exactly `event_ends`), and an `Active` credential (so not cancelled).

```json param admit
{
  "holder_id": "ab155abdb978371d35164c88a452e494d7ef288f4ad39d93b59f2adcc10158e6"
}
```

### `cancelDrop` (organiser)

From `Open`, `Drawing` or `Drawn`; the reason is at most 256 bytes.
The drop records `cancellation`: the kind (`Organiser`), the phase it was in (`Open`, `Drawing` or `Drawn`), the sender, the time and the reason.
It logs one CIS-4 `Revoke` (revoker `Issuer`, reason `cancelled`) for each of the first `MAX_REVOKES_PER_CALL` (500) tickets that are still `Valid`, then `DropCancelled` with `valid_tickets`, the number of tickets that get a cancel `Revoke` in all.
`emitCancelRevokes` logs the rest.

```json param cancelDrop
{
  "drop_id": 0,
  "reason": "Venue unavailable"
}
```

### `recordRefund` (organiser or operator)

`target` is `{"Ticket":[holder_id]}` or `{"LatePayment":[{"drop_id":..., "payment_hash":...}]}`.
A late payment resolves only through the drop of its own reservation (`PaymentNotFound` otherwise), and the sender must be that drop's organiser or operator.
The refund hash must never have been recorded as a refund or a payment for this drop's organiser.

```json param recordRefund
{
  "target": { "Ticket": ["fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7"] },
  "refund_hash": "08543d28ea7e0ac7865573d398ccd14d34753bb12511a65cb468c9e5496df9df"
}
```

A late payment is named with its drop:

```json param recordRefund
{
  "target": {
    "LatePayment": [
      {
        "drop_id": 0,
        "payment_hash": "1de51d198fc133b24b403d056534d95c813090ecbfab31e6965a3d67f81a3cb2"
      }
    ]
  },
  "refund_hash": "08543d28ea7e0ac7865573d398ccd14d34753bb12511a65cb468c9e5496df9df"
}
```

### `lapse` (anyone)

Releases the unbought allocation of an entry whose buy window has passed.
Needs a `Drawn` drop, an entry with `allocated > bought` (`NothingToLapse`), `now >= buy_by` (`BuyWindowOpen`), and no open reservation that has not expired (`ReservationAlreadyOpen`); an expired one is expired first.
The entry keeps what it bought (`allocated = bought`, `lapsed += released`) and leaves the waitlist for good.
Each released seat goes to the waitlist exactly as a returned seat does, or becomes unsold.

```json param lapse
{
  "drop_id": 0,
  "drop_key": "38d48fe57e277068e21bf15b5e8d6d6114e04aa8bca52a8ed1d15ac26b7a50a0"
}
```

### `voidUnrevealed` (anyone)

Cancels a drop whose draw was never revealed, once `now >= entry_closes + REVEAL_WINDOW` (`RevealWindowOpen` before).
Needs an `Open` drop.
The effects are those of `cancelDrop`, with kind `Unrevealed`, phase `Open`, the sender as `by` and reason `draw not revealed`.

```json param voidUnrevealed
0
```

### `emitCancelRevokes` (anyone)

The parameter is the drop id.
Logs the next cancel `Revoke` events of a cancelled drop, at most `MAX_REVOKES_PER_CALL` (500), from the drop's cursor `cancel_revokes_logged`, until `cancel_revokes_remaining` is 0.
Rejects with `WrongDropStatus` unless the drop is `Cancelled`, and with `NoRevokesPending` when nothing is left.
Every ticket of a cancelled drop reads `Revoked` through `credentialStatus` from the cancellation on, whether its event was logged yet or not.

```json param emitCancelRevokes
0
```

### CIS-4 entrypoints

`registerCredential` keeps the CIS-4 parameter but always rejects with `UseConfirm`.

```json param registerCredential
{
  "credential_info": {
    "holder_id": "f1936c9c705940cca393d2a9b792b365496d757fb3a5e33a2a045c989902f110",
    "holder_revocable": true,
    "valid_from": "2027-01-20T09:00:00Z",
    "valid_until": { "Some": ["2027-02-13T22:00:00Z"] },
    "metadata_url": { "url": "https://fairseat-indol.vercel.app/credentials/ticket-metadata.json", "hash": { "None": [] } }
  },
  "auxiliary_data": []
}
```

`revokeCredentialHolder` works as in the example: the holder signs `"WEB3ID:REVOKE"` followed by the serialized `data` (`serializationHelperHolderRevoke` has its schema), only for holder-revocable credentials, with the current nonce, this contract, this entrypoint and a future timestamp.
The ticket becomes `Revoked` with no refund and no reallocation (the holder gives the ticket up).

```json param revokeCredentialHolder
{
  "signature": "be0ae0352492fb4d985af76a833010ab36562dd6f14bcd5f3abff2e985caf74c37371fa8d779c2044ba30eec079638e69a26920640110c0ec2dc62daee07a12a",
  "data": {
    "credential_id": "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
    "signing_data": {
      "contract_address": { "index": 13300, "subindex": 0 },
      "entry_point": "revokeCredentialHolder",
      "nonce": 0,
      "timestamp": "2027-01-21T12:00:00Z"
    },
    "reason": { "Some": [{ "reason": "Lost my phone" }] }
  }
}
```

```json param serializationHelperHolderRevoke
{
  "credential_id": "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
  "signing_data": {
    "contract_address": { "index": 13300, "subindex": 0 },
    "entry_point": "revokeCredentialHolder",
    "nonce": 0,
    "timestamp": "2027-01-21T12:00:00Z"
  },
  "reason": { "Some": [{ "reason": "Lost my phone" }] }
}
```

`revokeCredentialOther` is signed the same way by a registered revocation key, with that key's nonce from `revocationKeys`.
A `Valid` ticket revoked this way becomes `Revoked` with a refund `Due` and no reallocation.

```json param revokeCredentialOther
{
  "signature": "be0ae0352492fb4d985af76a833010ab36562dd6f14bcd5f3abff2e985caf74c37371fa8d779c2044ba30eec079638e69a26920640110c0ec2dc62daee07a12a",
  "data": {
    "credential_id": "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
    "signing_data": {
      "contract_address": { "index": 13300, "subindex": 0 },
      "entry_point": "revokeCredentialOther",
      "nonce": 0,
      "timestamp": "2027-01-21T12:00:00Z"
    },
    "revocation_key": "cdf95163e6ffbff09613612b4a3dea35eef3cffd49bcdc79eaeae8eaa075ce23",
    "reason": { "Some": [{ "reason": "Fraud" }] }
  }
}
```

```json param serializationHelperOtherRevoke
{
  "credential_id": "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
  "signing_data": {
    "contract_address": { "index": 13300, "subindex": 0 },
    "entry_point": "revokeCredentialOther",
    "nonce": 0,
    "timestamp": "2027-01-21T12:00:00Z"
  },
  "revocation_key": "cdf95163e6ffbff09613612b4a3dea35eef3cffd49bcdc79eaeae8eaa075ce23",
  "reason": { "Some": [{ "reason": "Fraud" }] }
}
```

`revokeCredentialIssuer` is for the operator of the ticket's drop only, and marks the ticket `Revoked` with the given reason and a refund `Due`, with no reallocation.

```json param revokeCredentialIssuer
{
  "credential_id": "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
  "reason": { "Some": [{ "reason": "Duplicate order" }] },
  "auxiliary_data": []
}
```

Admin only:

```json param registerRevocationKeys
{
  "keys": ["cdf95163e6ffbff09613612b4a3dea35eef3cffd49bcdc79eaeae8eaa075ce23"],
  "auxiliary_data": []
}
```

```json param removeRevocationKeys
{
  "keys": ["cdf95163e6ffbff09613612b4a3dea35eef3cffd49bcdc79eaeae8eaa075ce23"],
  "auxiliary_data": []
}
```

```json param updateIssuerMetadata
{ "url": "https://fairseat-indol.vercel.app/credentials/issuer.json", "hash": { "None": [] } }
```

```json param updateCredentialSchema
{ "schema_ref": { "url": "https://fairseat-indol.vercel.app/credentials/ticket-schema.json", "hash": { "None": [] } } }
```

```json param updateCredentialMetadata
[
  {
    "credential_id": "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
    "metadata_url": { "url": "https://fairseat-indol.vercel.app/credentials/ticket-metadata.json", "hash": { "None": [] } }
  }
]
```

There is no `upgrade`, `restoreCredential` or `setImplementors`.
`registerCredential`, `serializationHelperHolderRevoke`, `serializationHelperOtherRevoke` and every CIS-4 view keep the example's parameters and bytes.

### Views

The return values below are what the contract returned in the example run: after `createDrop`, two entries (the `enter` example and a second fan with quantity 1), `draw`, `drawPage`, `reserve`, `confirm` and `admit` of the second holder.
After the views, the run moves to the second fan's `buy_by`, runs the `lapse` example (the second fan never bought) and the `cancelDrop` example; the events below include theirs.
Unknown ids reject with `DropNotFound`, `EntryNotFound`, `ReservationNotFound`, `TicketNotFound`, `PaymentNotFound` or `CredentialNotFound`.

`drop` takes a `DropId` and returns the stored drop with its counters.
`cancellation` is `{"Some":[{"kind","phase","by","at","reason"}]}` once the drop is cancelled, with `kind` `Organiser` or `Unrevealed`, `phase` `Open` or `Drawn` (the status before cancelling) and `by` the sender as an address (`{"Account":[...]}`).
`valid_tickets` counts tickets still `Valid`, `tickets_revoked` counts issuer-side revocations (each owes a refund), and `seats_lapsed` counts seats released by `lapse`.
`status` is `Open`, `Drawing`, `Drawn` or `Cancelled`.
The draw progress: `ranked` is the number of entries ranked so far (the next page starts at that rank, and it equals `entry_count` once `Drawn`), `last_ranked` is `{"None":[]}` or `{"Some":[{"score","index"}]}` for the last ranked entry, `draw_winners` is the number of leading ranks that got seats from the draw, and `draw_buy_by` is the buy deadline of every allocation made by the draw (`None` until the drop is `Drawn`).
From the reveal on, `allocated + unsold == supply`; while `Drawing` they count what the pages so far allocated.
The cancel cursor: `cancel_revokes_logged` cancel `Revoke` events are logged and `cancel_revokes_remaining` are left for `emitCancelRevokes` (both 0 until a cancellation).
After the example run's `cancelDrop`, the `drop` view's `cancellation` is:

```json
{
  "Some": [
    {
      "kind": { "Organiser": [] },
      "phase": { "Drawn": [] },
      "by": { "Account": ["36b45GZhnwp9SA4B5R3E2s1g5rtjwHKNvdGqEvG8bAWwkSWLxr"] },
      "at": "2027-01-22T09:00:00+00:00",
      "reason": "Venue unavailable"
    }
  ]
}
```

```json param drop
0
```

```json return drop
{
  "organiser": "36b45GZhnwp9SA4B5R3E2s1g5rtjwHKNvdGqEvG8bAWwkSWLxr",
  "operator": "3B1VVgL8Uac9jwjJpp4MtVdZ4yynZ13B4uMdHXwhZF5fsxYTVL",
  "terms_hash": "c166bd54d08d8ea13d16f916c36c16e3981276d9e19f9b0fa3dbb83c50053ec3",
  "terms_url": "https://fairseat-indol.vercel.app/drops/terms-0.json",
  "token_id": "EUDemo",
  "token_decimals": 6,
  "price": 180000000,
  "supply": 200,
  "cap_per_fan": 4,
  "entry_opens": "2027-01-18T09:00:00+00:00",
  "entry_closes": "2027-01-20T09:00:00+00:00",
  "presale_closes": { "Some": ["2027-01-19T09:00:00+00:00"] },
  "event_ends": "2027-02-13T22:00:00+00:00",
  "reservation_ttl": "0d 0h 15m 0s 0ms",
  "buy_window": "2d 0h 0m 0s 0ms",
  "draw_commitment": "3ffcde7c1d1225cf756a2f8cda5e02068c8ea9ccb1ec01ef026f73a88b83b4e5",
  "ticket_metadata": { "url": "https://fairseat-indol.vercel.app/credentials/ticket-metadata.json", "hash": { "None": [] } },
  "status": { "Drawn": [] },
  "cancellation": { "None": [] },
  "entry_count": 2,
  "entries_hash": "6283eb65c7f34597daf7aba74162c2eb7059632afe0f0b24eda02d034e67868d",
  "draw": {
    "Some": [
      {
        "secret": "1132920d6aa5a929420632c207af4dd986bb805cec2fefacb6ff3b578fe5cb79",
        "block_hash": "802a3799bf8593aa0617b2c450ae68ca2eac54e8409e2f4bbdf1ac29d8579bcc",
        "seed": "12e15e26a097c138a6c5ba97935fdabc03f3287329b4ee0e2204c3b9b87b7f0e"
      }
    ]
  },
  "ranked": 2,
  "last_ranked": {
    "Some": [{ "score": "f0cd33d0ec7003ae54b3fd832e3d2de5fc0b54e0936133d6bba629f1c898ea9e", "index": 0 }]
  },
  "draw_winners": 2,
  "draw_buy_by": { "Some": ["2027-01-22T09:00:00+00:00"] },
  "allocated": 3,
  "next_waitlist_rank": 2,
  "reserved": 0,
  "sold": 2,
  "unsold": 197,
  "seats_lapsed": 0,
  "tickets_issued": 2,
  "valid_tickets": 1,
  "tickets_returned": 0,
  "tickets_revoked": 0,
  "ticket_refunds_recorded": 0,
  "late_payments": 0,
  "late_refunds_recorded": 0,
  "cancel_revokes_logged": 0,
  "cancel_revokes_remaining": 0
}
```

`entry` takes the drop and the drop key; `rank` is `None` until a page ranks the entry, and `buy_by` is the effective deadline: the entry's own once it received a returned or lapsed seat, else the drop's `draw_buy_by` if the draw gave it seats, else `None`.

```json param entry
{
  "drop_id": 0,
  "drop_key": "0f1fc4b7e76898d11142e13b1737ee0f5319b43537850f874d4e7443c1046a6b"
}
```

```json return entry
{
  "index": 0,
  "drop_key": "0f1fc4b7e76898d11142e13b1737ee0f5319b43537850f874d4e7443c1046a6b",
  "quantity": 2,
  "proof_hash": "73819ae4650f177509c0c148193e39becf3f3f6aec7e9e6995ec19c876f2d796",
  "rank": { "Some": [1] },
  "allocated": 2,
  "bought": 2,
  "returned": 0,
  "lapsed": 0,
  "buy_by": { "Some": ["2027-01-22T09:00:00+00:00"] },
  "open_reservation": { "None": [] }
}
```

`reservation` takes a `ReservationId`.

```json param reservation
0
```

```json return reservation
{
  "drop_id": 0,
  "drop_key": "0f1fc4b7e76898d11142e13b1737ee0f5319b43537850f874d4e7443c1046a6b",
  "entry_index": 0,
  "quantity": 2,
  "amount": 360000000,
  "expires": "2027-01-20T09:15:00+00:00",
  "state": { "Confirmed": [] },
  "payment_hash": { "Some": ["2fb592230d1e0c906b36a19e99741006d0986238383e10d200c8857c6a86cc38"] }
}
```

`ticket` takes a holder id and returns the effective state: a `Valid` ticket of a cancelled drop reads `Cancelled`, and every ticket of a cancelled drop without a refund reads `Due`.

```json param ticket
"fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7"
```

```json return ticket
{
  "drop_id": 0,
  "ticket_no": 1,
  "reservation_id": 0,
  "entry_index": 0,
  "state": { "Valid": [] },
  "refund": { "None": [] }
}
```

`payment` takes `{drop_id, payment_hash}`: payment hashes are unique per organiser, the drop names the organiser, and the payment must belong to a reservation of that drop (`PaymentNotFound` otherwise, `DropNotFound` for an unknown drop).
`state` is `Confirmed`, `LateRefundDue` or `LateRefunded` with the refund hash.

```json param payment
{
  "drop_id": 0,
  "payment_hash": "2fb592230d1e0c906b36a19e99741006d0986238383e10d200c8857c6a86cc38"
}
```

```json return payment
{
  "reservation_id": 0,
  "amount": 360000000,
  "state": { "Confirmed": [] }
}
```

`entries` returns up to `limit` (at most 1,000) entries of a drop from `from_index`, in the order they were added, each `(index, drop_key, quantity)`: exactly the inputs of the entries hash, so the hash and the draw can be recomputed from this view alone, and the operator builds `drawPage` pages from it. It works in every status; an unknown drop rejects with `DropNotFound`.

```json param entries
{
  "drop_id": 0,
  "from_index": 0,
  "limit": 1000
}
```

`drawOrder` returns up to `limit` items from `from_rank` among the ranks assigned so far (all of them once `Drawn`, the ranked prefix while `Drawing`), each `(rank, drop_key, quantity, allocated, bought, buy_by)` as named fields with the effective `buy_by`; before the reveal it rejects with `WrongDropStatus`.
It reads one draw-order slot and one entry per item, so its cost follows `limit`, not the number of entries.

```json param drawOrder
{
  "drop_id": 0,
  "from_rank": 0,
  "limit": 50
}
```

```json return drawOrder
[
  {
    "rank": 0,
    "drop_key": "38d48fe57e277068e21bf15b5e8d6d6114e04aa8bca52a8ed1d15ac26b7a50a0",
    "quantity": 1,
    "allocated": 1,
    "bought": 0,
    "buy_by": { "Some": ["2027-01-22T09:00:00+00:00"] }
  },
  {
    "rank": 1,
    "drop_key": "0f1fc4b7e76898d11142e13b1737ee0f5319b43537850f874d4e7443c1046a6b",
    "quantity": 2,
    "allocated": 2,
    "bought": 2,
    "buy_by": { "Some": ["2027-01-22T09:00:00+00:00"] }
  }
]
```

`stats` takes a `DropId`.
`refunds_due` counts refunds owed and not yet recorded (returned tickets, tickets revoked by the issuer side, every ticket of a cancelled drop, and late payments); `refunds_recorded` counts recorded ones.

```json param stats
0
```

```json return stats
{
  "entries": 2,
  "allocated": 3,
  "reserved": 0,
  "sold": 2,
  "unsold": 197,
  "refunds_due": 0,
  "refunds_recorded": 0
}
```

`credentialEntry` and `credentialStatus` take a holder id.
`credentialStatus` is `Revoked` if the ticket was admitted, returned or revoked, or its drop is cancelled; otherwise `NotActivated`, `Active` or `Expired` from the validity dates and the block time (expired once `event_ends < now`).
After a cancellation the credential entry's own `revoked` flag is not rewritten: the status is computed from the drop, and the `Revoke` events logged by the cancellation tell indexers.

```json param credentialEntry
"fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7"
```

```json return credentialEntry
{
  "credential_info": {
    "holder_id": "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
    "holder_revocable": true,
    "valid_from": "2027-01-20T09:00:00+00:00",
    "valid_until": { "Some": ["2027-02-13T22:00:00+00:00"] },
    "metadata_url": { "url": "https://fairseat-indol.vercel.app/credentials/ticket-metadata.json", "hash": { "None": [] } }
  },
  "schema_ref": { "schema_ref": { "url": "https://fairseat-indol.vercel.app/credentials/ticket-schema.json", "hash": { "None": [] } } },
  "revocation_nonce": 0
}
```

```json param credentialStatus
"fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7"
```

```json return credentialStatus
{ "Active": [] }
```

`supports` reports `Support` for `CIS-0` and `CIS-4` and `NoSupport` for anything else.

```json param supports
["CIS-0", "CIS-4", "CIS-2"]
```

`issuer`, `registryMetadata` and `revocationKeys` take no parameter and return what the example returns: the issuer key, `{issuer_metadata, credential_type, credential_schema}` and a list of `(key, nonce)`.

### Events

One tagged enum, `Event`, with hand-written serialization so the CIS-4 tags and bytes are exactly the example's.

| Tag | Event | Fields |
|---|---|---|
| 249 | `Register` (CIS-4) | `holder_id`, `schema_ref`, `credential_type`, `metadata_url` |
| 248 | `Revoke` (CIS-4) | `holder_id`, `revoker` (`Issuer`, `Holder` or `Other(key)`), `reason` |
| 247 | `IssuerMetadata` (CIS-4) | `url`, `hash` |
| 246 | `CredentialMetadata` (CIS-4) | `credential_id`, `metadata_url` |
| 245 | `Schema` (CIS-4) | `credential_type`, `schema_ref` |
| 244 | `RevocationKey` (CIS-4) | `key`, `action` (`Register` or `Remove`) |
| 1 | `DropCreated` | `drop_id`, `organiser`, `operator`, `terms_hash`, `terms_url`, `token_id`, `token_decimals`, `price`, `supply`, `cap_per_fan`, `entry_opens`, `entry_closes`, `presale_closes`, `event_ends`, `reservation_ttl`, `buy_window`, `draw_commitment` |
| 2 | `EntryAdded` | `drop_id`, `index`, `drop_key`, `quantity`, `proof_hash` |
| 3 | `DrawRevealed` | `drop_id`, `secret`, `block_hash`, `entries_hash`, `seed`, `entry_count` |
| 4 | `Reserved` | `reservation_id`, `drop_id`, `drop_key`, `quantity`, `amount`, `expires` |
| 5 | `ReservationExpired` | `reservation_id`, `drop_id`, `drop_key`, `quantity` |
| 6 | `Confirmed` | `reservation_id`, `payment_hash`, `amount`, `first_ticket_no`, `quantity` |
| 7 | `LatePaymentRegistered` | `reservation_id`, `payment_hash`, `amount` |
| 8 | `TicketAdmitted` | `drop_id`, `holder_id`, `ticket_no` |
| 9 | `TicketReturned` | `drop_id`, `holder_id`, `ticket_no` |
| 10 | `Reallocated` | `drop_id`, `drop_key`, `rank` |
| 11 | `DropCancelled` | `drop_id`, `kind`, `phase`, `by`, `reason`, `valid_tickets` |
| 12 | `RefundRecorded` | `target`, `refund_hash`, `amount` |
| 13 | `AllocationLapsed` | `drop_id`, `drop_key`, `released` |
| 14 | `DrawPageRanked` | `drop_id`, `from_rank`, `count` |
| 15 | `DrawCompleted` | `drop_id`, `entry_count`, `allocated_total`, `unsold`, `buy_by` |

Tag 0 (the example's `Restore`) is never logged.
`DropCreated` leaves out `ticket_metadata` so it always fits in 512 bytes (499 bytes at the longest terms URL and token id); the `drop` view has it.
`confirm` logs one `Register` per ticket, then `Confirmed`.
`admit` logs `Revoke` (revoker `Issuer`, reason `admitted`), then `TicketAdmitted`.
`returnTicket` logs `Revoke` (revoker `Holder`, reason `returned`), then `Reallocated` if a seat moves, then `TicketReturned`.
`reserve` logs `ReservationExpired` before `Reserved` when it expires a stale reservation of the same entry.
`lapse` logs `ReservationExpired` if it expires a stale reservation, then `AllocationLapsed`, then one `Reallocated` per released seat that went to the waitlist.
`draw` logs `DrawRevealed`, and with no entries `DrawCompleted` right after it.
`drawPage` logs `DrawPageRanked`, and after the last page `DrawCompleted`; `DrawRevealed` no longer carries `allocated_total`, `DrawCompleted` does.
`cancelDrop` and `voidUnrevealed` log one `Revoke` (revoker `Issuer`, reason `cancelled`) for each of the first 500 tickets that are still `Valid`, then `DropCancelled`, whose `valid_tickets` says how many cancel `Revoke` events are owed in all.
`emitCancelRevokes` logs the next at most 500 of them.

Events from the example run (the draw, its page, the reservation, the first ticket's `Register`, the confirmation, the admission, the lapse and the cancellation):

```json event
{
  "DrawRevealed": {
    "drop_id": 0,
    "secret": "1132920d6aa5a929420632c207af4dd986bb805cec2fefacb6ff3b578fe5cb79",
    "block_hash": "802a3799bf8593aa0617b2c450ae68ca2eac54e8409e2f4bbdf1ac29d8579bcc",
    "entries_hash": "6283eb65c7f34597daf7aba74162c2eb7059632afe0f0b24eda02d034e67868d",
    "seed": "12e15e26a097c138a6c5ba97935fdabc03f3287329b4ee0e2204c3b9b87b7f0e",
    "entry_count": 2
  }
}
```

```json event
{
  "DrawPageRanked": {
    "drop_id": 0,
    "from_rank": 0,
    "count": 2
  }
}
```

```json event
{
  "DrawCompleted": {
    "drop_id": 0,
    "entry_count": 2,
    "allocated_total": 3,
    "unsold": 197,
    "buy_by": "2027-01-22T09:00:00+00:00"
  }
}
```

```json event
{
  "Reserved": {
    "reservation_id": 0,
    "drop_id": 0,
    "drop_key": "0f1fc4b7e76898d11142e13b1737ee0f5319b43537850f874d4e7443c1046a6b",
    "quantity": 2,
    "amount": 360000000,
    "expires": "2027-01-20T09:15:00+00:00"
  }
}
```

```json event
{
  "Register": {
    "holder_id": "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
    "schema_ref": { "schema_ref": { "url": "https://fairseat-indol.vercel.app/credentials/ticket-schema.json", "hash": { "None": [] } } },
    "credential_type": { "credential_type": "FairseatTicket" },
    "metadata_url": { "url": "https://fairseat-indol.vercel.app/credentials/ticket-metadata.json", "hash": { "None": [] } }
  }
}
```

```json event
{
  "Confirmed": {
    "reservation_id": 0,
    "payment_hash": "2fb592230d1e0c906b36a19e99741006d0986238383e10d200c8857c6a86cc38",
    "amount": 360000000,
    "first_ticket_no": 1,
    "quantity": 2
  }
}
```

```json event
{
  "Revoke": {
    "holder_id": "ab155abdb978371d35164c88a452e494d7ef288f4ad39d93b59f2adcc10158e6",
    "revoker": { "Issuer": [] },
    "reason": { "Some": [{ "reason": "admitted" }] }
  }
}
```

```json event
{
  "TicketAdmitted": {
    "drop_id": 0,
    "holder_id": "ab155abdb978371d35164c88a452e494d7ef288f4ad39d93b59f2adcc10158e6",
    "ticket_no": 2
  }
}
```

```json event
{
  "AllocationLapsed": {
    "drop_id": 0,
    "drop_key": "38d48fe57e277068e21bf15b5e8d6d6114e04aa8bca52a8ed1d15ac26b7a50a0",
    "released": 1
  }
}
```

```json event
{
  "Revoke": {
    "holder_id": "fc294e58bf899004e7589fdeabcec3401f6f3929b583e81dfa0c115ab5329da7",
    "revoker": { "Issuer": [] },
    "reason": { "Some": [{ "reason": "cancelled" }] }
  }
}
```

```json event
{
  "DropCancelled": {
    "drop_id": 0,
    "kind": { "Organiser": [] },
    "phase": { "Drawn": [] },
    "by": { "Account": ["36b45GZhnwp9SA4B5R3E2s1g5rtjwHKNvdGqEvG8bAWwkSWLxr"] },
    "reason": "Venue unavailable",
    "valid_tickets": 1
  }
}
```

### Errors

`ContractError` is the return value of every rejected update and view, with reject code `-(index + 1)`.
The first twenty variants are the example's, in the same order, so shared codes match (`ParseParamsError` -1, `CredentialNotFound` -2, `NotAuthorized` -8).
Init cannot return a value, so an init rejection only carries the code (`InvalidCredentialType` is -22).
Version 2 appends its errors after `RefundHashAlreadyUsed` (-55), so every earlier code keeps its value: `InvalidBuyWindow` -56, `BuyWindowClosed` -57, `BuyWindowOpen` -58, `NothingToLapse` -59, `RevealWindowOpen` -60, `RevealDeadlinePassed` -61.
Version 3 appends `InvalidDrawPage` -62 (an empty page or more than 400 keys), `DrawOrderViolated` -63 (a page key out of order, repeated or already ranked) and `NoRevokesPending` -64 (`emitCancelRevokes` with nothing left).
A supply above `MAX_SUPPLY` reuses `InvalidSupply` (-25), and a `cap_per_fan` above `MAX_CAP_PER_FAN` reuses `InvalidCap` (-26).
An expired return signature reuses the example's `ExpiredSignature` (-12), and `admit` at or after `event_ends` reuses `EventEnded` (-42).

## Draw

1. `draw` reveals: `seed = sha256(secret || block_hash || entries_hash)` (96 bytes in), stored on the drop and logged in `DrawRevealed`; the drop becomes `Drawing`.
2. Each entry has `score = sha256(seed || drop_key)` (64 bytes in).
3. Entries are ranked by ascending score, comparing the 32 bytes lexicographically (a big-endian 256-bit number), ties broken by entry index (a tie needs a sha256 collision).
4. `drawPage` takes the next keys in that order, 1 to 400 per page, and checks each one: an entry of this drop, and `(score, index)` strictly greater than the last ranked entry's (the drop's `last_ranked`).
   So every completed draw is exactly this order, whoever computed the pages.
5. In rank order each entry gets `allocated = min(quantity, remaining supply)`.
6. `next_waitlist_rank` is the first rank that did not get its full quantity (the entry count if none), `allocated` is the total, and `unsold = supply - allocated`.
7. When the last entry is ranked, the drop becomes `Drawn` and `draw_buy_by = now + buy_window`.

For the draw service: after `draw`, read `ranked` and `last_ranked` from the `drop` view, build pages from the full list of logged entries (`EntryAdded` events, in index order) sorted as above, and send them in order; resume from `ranked` after any failure.
A page that omits an entry is accepted, but the omitted entry can then never be ranked, so the drop can only be cancelled: always page through the complete sorted list, and check `ranked` and `last_ranked` before each page.
That is also why only the operator and the organiser may send pages: open to anyone, one page with the highest-scoring key would strand any drop.
A page sent twice (for example a retry after a timeout that did land) rejects with `DrawOrderViolated` and changes nothing.

The `drawOrder` view and the entry ranks give the order, and `DrawRevealed` has every input, so anyone can recompute it.
`recompute_draw` in `tests/integration/common.rs` does so with the `sha2` crate, and the tests compare it with the contract for every page size from 1 key to the whole draw (61 entries), for 40 entries in pages of 7, and for 100,000 entries in pages of 400 (`full_scale_energy`).
A wrong secret rejects with `WrongSecret`, and the contract cannot read block hashes, so the public recompute page must check that `block_hash` is the first finalized block after `entry_closes`.

## Returns and reallocation

A return revokes the credential, makes the ticket `Returned` with a refund `Due`, and gives the seat back: the returning entry gets `allocated -= 1`, `bought -= 1` and `returned += 1`.
The seat then goes to the first entry from `next_waitlist_rank` onwards that has `allocated < quantity`, has never returned a ticket and never lapsed (`Reallocated`, and the receiver gets `buy_by = now + buy_window`), or else `unsold += 1`.
An entry that returned a ticket leaves the waitlist for good, so the returning fan never gets the seat back, even when it is the partially allocated entry at `next_waitlist_rank`.
`next_waitlist_rank` only moves forward.
`returnTicket` and `lapse` share this step (`hand_seat_to_waitlist` in `src/lib.rs`).
It reads the draw order by rank from the keyed map `(drop, rank) -> entry index`, and every rank above `next_waitlist_rank` is an untouched waitlist entry, so it reads at most two entries per seat, whatever the number of entries.

## Buy windows and lapse

Every allocation made by the draw must be bought by the drop's `draw_buy_by`: the time the last page was ranked plus `buy_window`.
So the time to buy starts when reservations become possible, however long the paging took; with per-page deadlines an entry ranked in an early page could already be lapsable when the drop became `Drawn`.
Every time an entry receives a returned or lapsed seat, its own `buy_by` becomes `now + buy_window`, which then replaces `draw_buy_by` for it.
`reserve` refuses at or after `buy_by` (`BuyWindowClosed`), so an entry cannot hold seats past its deadline by reserving again and again.
A reservation opened before `buy_by` can still be confirmed until it expires.
From `buy_by` on, anyone may call `lapse` for an entry with `allocated > bought`: an expired open reservation is expired first, an unexpired one blocks the lapse until it expires or confirms.
The entry keeps its tickets (`allocated = bought`), `lapsed` counts the released seats, and the entry never receives seats again.
Each released seat goes to the waitlist like a returned seat, so a lapse can cascade: the receiver gets a fresh window and can lapse in turn.
Without anyone waiting, the seats become unsold.
`AllocationLapsed` is logged before the `Reallocated` events of the released seats.

## Reveal deadline and cancellation

The draw must be revealed before `entry_closes + REVEAL_WINDOW` (1 hour).
From then on `draw` refuses (`RevealDeadlinePassed`) and anyone may call `voidUnrevealed`, which cancels the drop with reason `draw not revealed`.
Every cancellation is recorded on the drop and in `DropCancelled`: the kind (`Organiser` for `cancelDrop`, `Unrevealed` for `voidUnrevealed`), the phase the drop was in (`Open` or `Drawn`), the sender and the reason; the drop also records the time.
Cancelling after the draw stays allowed (real events get cancelled), and the phase makes it visible.
A cancellation leads to one CIS-4 `Revoke` (revoker `Issuer`, reason `cancelled`) for every ticket that is still `Valid`, so an indexer that follows events sees no cancelled ticket as live.
The contract keeps the `Valid` tickets of each drop in a packed slot list (`valid_tickets`, `valid_slots`): `confirm` appends, and `admit`, `returnTicket` and the three revocations move the last slot into the freed one.
After a cancellation that list is frozen, because `admit`, `returnTicket`, `confirm` and the three revocations all reject for a cancelled drop (a test tries each between batches).
`cancelDrop` and `voidUnrevealed` log the `Revoke` events of the first 500 slots, and `emitCancelRevokes` (anyone) logs the next 500 from the cursor `cancel_revokes_logged` until `cancel_revokes_remaining` is 0, so every such ticket gets exactly one event and no call grows with the supply.
`credentialStatus` reads `Revoked` for every ticket of a cancelled drop from the cancellation on, whether its event was logged yet or not.

## Payment and refund hash scope

Payment and refund hashes are unique per organiser, keyed by the first 29 bytes of the organiser's account address (`hash_scope`), which all 2^24 aliases of an account share.
Version 1 kept one namespace for the whole contract, so another account could create its own drop, reserve, and `confirm` (or `recordRefund`) with a fan's real payment hash (or the organiser's real refund hash) first, which blocked the real confirmation (or refund record) forever.
Within one organiser, a hash recorded as a payment or a refund can never be recorded again as either, across all of that organiser's drops.
The `payment` view and `RefundTarget::LatePayment` name the drop (`PaymentRef`), and a payment resolves only through the drop of its own reservation, so another drop of the same organiser (with another operator) can neither read nor refund it there.

## Invariants and tests

`cargo concordium test` runs 81 integration tests in `tests/integration/`, plus one ignored full-scale test (`full_scale_energy`, 100,000 entries).
They cover every entrypoint and view with its failure cases, alias senders for every role, the block time rules (entry window edges, draw at `entry_closes` and at the reveal deadline, confirm and expiry at `expires`, `buy_by`, `event_ends`, the return signature at `valid_until`), and the twelve invariants of `SPEC.md`.
`draw.rs` checks the paged draw against a full recompute for page sizes 1, 2, 5, 16, 60, 61 and 400 over 61 entries, refuses a wrong order, a duplicate, an already ranked key, an unknown key, another drop's key, an empty and an oversized page, other senders and a page after completion (each leaving the drop unchanged), shows that a skipped key strands the draw, and checks that nothing but ranking and cancelling works while `Drawing` and that the draw's buy window starts at completion.
`cancel_refunds.rs` cancels a drop with 1,001 valid tickets and checks that `cancelDrop` and two `emitCancelRevokes` calls log exactly one `Revoke` per valid ticket, and that no admission, return or revocation works between the batches.
`tickets.rs` checks the return signature's expiry and a fixed 79-byte test vector, and `admit` at `event_ends`.
`Env::check_invariants` in `tests/integration/common.rs` checks invariants 1 and 2 and the counters after most scenarios: per entry `bought + open reserved <= allocated <= quantity <= cap_per_fan`, `sold + reserved <= supply`, `allocated + unsold == supply`, `valid_tickets <= sold`, that the drop counters equal the sums over the entries, and that `drawOrder` and `entry` agree on `buy_by`.
`cis4.rs` checks the byte layout of the CIS-4 events, `credentialEntry`, `credentialStatus` and `registryMetadata` against hand-built bytes.
`hash_scope.rs`, `lapse.rs` and `reveal_deadline.rs` cover the version 2 fixes, and `cancel_refunds.rs` and `cis4.rs` cover the `Revoke` events on cancel and the refunds after issuer-side revocations.
Before the fix, five reproductions written against the version 1 interface failed on the version 1 module: a payment hash and a refund hash claimed by another organiser, a draw accepted hours after entries closed, no `Revoke` on cancel, and no refund after an issuer revocation.
They were then rewritten for the version 2 interface as the tests named above; lapse and the cancellation record had no version 1 behaviour to reproduce, only missing entrypoints and fields.
`create_drop.rs` pins the reject codes, including the new ones, and the tags of `DropStatus` and `CancelPhase`.

## Energy

Measured with the testing library's cost model on the host build that `cargo concordium test` writes (version 3), with `cargo test --test integration energy -- --nocapture`, and at 100,000 entries with the ignored `full_scale_energy` test (see "Build and test").
The figure is `energy_used` of the whole transaction: header, execution, module load and state storage.
These are test figures: testnet has run above them before (a 1-ticket `confirm` used 4,587 against 4,208 measured for 2 tickets in version 1), so set limits with a margin.
The "entries" column is the number of entries in the drop when the figure was measured.

| Call | Entries | Energy |
|---|---|---|
| `enter`, index 0 / 809 | 810 | 2,421 / 3,047 |
| `enter`, index 0 / 1,000 / 10,000 / 99,999 | 100,000 | 2,421 / 3,056 / 3,272 / 3,545 |
| `draw` (the reveal only) | 810 / 100,000 | 2,274 / 2,274 |
| `drawPage`, 1 / 10 / 100 keys, all allocated | 810 | 2,766 / 6,490 / 34,198 |
| `drawPage`, 400 keys (`MAX_DRAW_PAGE`), all allocated | 810 | 124,169 |
| the same, a fresh drop in a contract holding the 100,000-entry drop | 810 | 119,102 |
| `drawPage`, 400 keys, 1 seat (399 waitlisted), completing the draw | 400 | 115,498 |
| `drawPage`, last 10 keys, completing the draw | 810 | 7,073 |
| `drawPage`, 400 keys: first / last / largest of 250 pages | 100,000 | 200,499 / 280,769 / 303,585 |
| `drawPage`, all 250 pages together | 100,000 | 63,566,700 |
| `drawPage`, 500 keys: first / last / largest of 200 pages (earlier run, `MAX_DRAW_PAGE` 500) | 100,000 | 244,644 / 324,854 / 358,446 |
| `drawPage`, 1,000 keys: first / last / largest of 100 pages (earlier run, `MAX_DRAW_PAGE` 1,000) | 100,000 | 448,299 / 535,981 / 571,262 |
| `reserve` | 4 | 2,637 |
| `confirm`, 1 / 2 / 4 / 32 tickets | 4 | 3,988 / 5,299 / 7,012 / 35,023 |
| `confirm`, 32 tickets, a fresh drop in a contract holding about 21,000 tickets | 1 | 66,253 |
| `admit` | 4 | 3,823 |
| `revokeCredentialIssuer` | 4 | 3,765 |
| `returnTicket` with a reallocation | 2 | 3,915 |
| `returnTicket` with a reallocation to rank 20,002 | 100,000 | 4,318 |
| `registerLatePayment` | 1 | 2,482 |
| `recordRefund`, ticket / late payment | 2 / 1 | 2,961 / 2,790 |
| `lapse`, 1 seat to the waitlist | 4 | 2,695 |
| `lapse`, 1 seat to rank 20,001 | 100,000 | 3,735 |
| `lapse`, 32 seats to one waiting entry | 4 | 5,680 |
| `lapse`, 1,000 seats (`MAX_CAP_PER_FAN`) to 1,000 different entries | 1,006 | 252,155 |
| the same, ranks 19,001 to 20,000 of the 100,000-entry drop | 100,000 | 417,868 |
| `lapse`, 1 seat, stale reservation expired first, nobody waiting | 1 | 2,688 |
| `voidUnrevealed` | 256 | 2,112 |
| `cancelDrop`, open drop | 0 | 2,114 |
| `cancelDrop`, drawn, 1 / 32 / 500 valid tickets | 1 / 1 / 16 | 2,485 / 4,384 / 32,814 |
| `cancelDrop`, drawn, 1,007 valid tickets (logs 500) | 32 | 32,859 |
| `emitCancelRevokes`, 500 / 7 events | 32 | 32,716 / 2,947 |
| `cancelDrop` at 20,000 (`MAX_SUPPLY`) valid tickets, then 39 `emitCancelRevokes` (first / last) | 625 | 32,967, then 32,824 / 32,824 |

The figures from the 100,000-entry drop come from `full_scale_energy`, run in release mode; it passed with `MAX_DRAW_PAGE` at 400 and failed its 500,000 page budget at 1,000.
`drawPage` grows with the drop it ranks: about 310 energy per key at 810 entries and up to about 760 per key at 100,000 (per key one `entry_index` lookup, one sha256, one entry read and write and one draw-order insert).
It does not grow with other drops in the contract: a 400-key page on a fresh 810-entry drop cost 119,102 next to the 100,000-entry drop, against 124,169 in a contract without it.
Smaller pages cost a little more per key (250 pages of 400 used 63.6 million energy in all, 100 pages of 1,000 used 50.4 million), so `MAX_DRAW_PAGE` is the largest round size whose worst page stayed near 60% of the 500,000 budget at 100,000 entries.
At the testnet price seen so far (a 60,000-energy limit reserved about 504 CCD, so about 0.0084 CCD per energy), one 400-key page costs about 1,000 CCD at 810 entries and about 2,500 CCD at 100,000, a whole 100,000-entry draw about 530,000 CCD, and the sender must hold a page's whole energy limit up front.
`enter` grows slowly with the drop: 2,421 at index 0, about 3,500 at index 99,999.
`confirm` grows with the number of tickets in the whole contract (credentials and tickets are keyed by holder id across drops): 35,023 for 32 tickets in a fresh contract, 66,253 with about 21,000 tickets already issued.
`lapse` and `returnTicket` handing on one seat cost about the same at rank 20,001 of 100,000 as in a 4-entry drop, because the waitlist scan reads at most two entries through the keyed draw order (version 2 cloned the whole order vector in every `lapse` and `returnTicket`).
`lapse` costs 250 to 420 energy per released seat when each seat goes to a different entry, so `MAX_CAP_PER_FAN` bounds it at about 420,000 in a 100,000-entry drop.
`cancelDrop` and `emitCancelRevokes` cost about 61 to 66 energy per `Revoke` event, so each call stays near 33,000 up to `MAX_SUPPLY` tickets (measured at 20,000).

## Decisions where SPEC.md is silent or unsafe

- Returns: an entry that returned a ticket leaves the waitlist.
  Read literally, the scan from `next_waitlist_rank` would hand the seat straight back to the returning entry when it is the partially allocated one at that rank.
- Lapses: an entry that lapsed leaves the waitlist for the same reason.
- `reserve` refuses at or after `buy_by` (`BuyWindowClosed`); without it an entry could hold seats forever by letting a reservation expire and reserving again in one transaction.
- An entry receives a seat (and a fresh `buy_by`) even if its own earlier window had passed and nobody has lapsed it yet.
- Issuer-side revocations (`revokeCredentialIssuer`, `revokeCredentialOther`) owe a refund but do not reallocate the seat; the ticket stays counted in `sold`.
- `unsold` starts at `supply - allocated` at the draw, so `allocated + unsold == supply` always holds; SPEC.md only defines the increment on a return.
- `reserve` and `confirm` reject with `EventEnded` once `now >= event_ends`, so a fan never pays for a ticket that is born expired; the payment then goes the late payment way.
- `MAX_TICKETS_PER_RESERVATION = 32` is new, so a paid reservation always fits one `confirm` with a small parameter, energy and log count.
  It is a design choice, not a chain limit: since protocol 5 the number of logs per call is unlimited, and a 32-ticket `confirm` uses about 35,000 energy.
- URL limits apply to every URL, and `createDrop` and `updateCredentialSchema` keep CIS-4 `Register` events within the 512-byte log limit (`EventTooLarge`).
- The draw secret is a 32-byte array on the wire, like `[u8; 32]`, but its schema type is a byte array, so its JSON form is hex instead of 32 numbers.
- `drawOrder` items are a struct with named fields in the order `(rank, drop_key, quantity, allocated, bought, buy_by)`; the bytes equal the tuple's.
- In a cancelled drop every ticket that was not returned owes one refund, including `Admitted` and `Revoked` tickets (invariant 9 read literally).
- The `ticket` view reports `Cancelled` for a `Valid` ticket of a cancelled drop; `Cancelled` is never stored.
- `expire`, `registerLatePayment` and `recordRefund` keep working after `cancelDrop`, so a payment for a reservation that was open at cancellation can still be refunded once the reservation expires.
- A reservation may have more than one late payment; each one is owed back.
- `admit` and `revokeCredentialIssuer` do not change the revocation nonce (as in the example); `returnTicket` and `revokeCredentialHolder` do.
- `setImplementors` from the example is left out, so `supports` answers `NoSupport` for every standard other than CIS-0 and CIS-4.
- `createDrop` also rejects an empty `terms_url`, `token_id` or ticket metadata URL, and a contract sender.
- `drawOrder` rejects with `WrongDropStatus` before the draw instead of returning an empty list.
- A ticket is still `Active` at exactly `event_ends` and `Expired` after it, as in the example (`valid_until < now`).
- The example's error variants are kept in order, including the ones this contract never returns, so shared reject codes match.
- Stored records carry a few extra fields for the views: the entry's `returned` and `lapsed` counts, the reservation's `payment_hash` and `entry_index`, and the ticket's `entry_index`.

Version 3 decisions:

- `drawPage` is for the operator and the organiser, not anyone (the design asked for anyone).
  The checks make every completed draw correct, but a page that skips an entry is accepted and leaves that entry unrankable forever, so an open entrypoint would let one stranger page strand any drop in `Drawing`; a test shows the stranded drop and its only exit, `cancelDrop` with phase `Drawing`.
- A drop stranded in `Drawing` (by a wrong page, or because the operator stops) can only be cancelled by the organiser; `voidUnrevealed` does not apply, because the draw was revealed.
  Nothing can be reserved, paid or issued while `Drawing`, so no money is owed.
- The draw's allocations share one buy deadline, `draw_buy_by`, set when the last page is ranked, instead of a `buy_by` written at page time (see "Buy windows and lapse"); `buy_by` on a stored entry is only set when it receives a returned or lapsed seat, and the views show the effective value.
- `(score, entry index)` is compared, not the score alone, so the paged order equals the single-pass order (ties broken by index) even in the impossible case of equal scores.
- `drawPage` also rejects a key whose entry already has a rank (`DrawOrderViolated`); the ordering check already implies it.
- `drawOrder` works while `Drawing` and returns the ranked prefix, so the draw service can resume and the recompute page can show progress.
- `draw` with no entries completes at once and logs `DrawCompleted` too, so an indexer can watch for `DrawCompleted` alone.
- `MAX_CAP_PER_FAN = 1_000` is new: with `MAX_SUPPLY` at 20,000 and `cap_per_fan` up to the supply, one `lapse` could otherwise exceed the block limit.
- `DropCancelled` gained `valid_tickets`, so an indexer knows how many cancel `Revoke` events to expect; `DrawRevealed` lost `allocated_total`, which `DrawCompleted` now carries.
- `returnTicket` reuses the example's `ExpiredSignature` for an expired signature, and `admit` reuses `EventEnded`; `admit` checks `event_ends` after the ticket state, so an admitted or returned ticket still reports `WrongTicketState`.

## Verifiable build

cargo-concordium 5 changed the interface: `--verifiable` is a flag, and the image comes from `--verifiable-image`, default `concordium/verifiable-sc-wasm32v1:1`.
That tag is the only one of `docker.io/concordium/verifiable-sc-wasm32v1`; on 2026-12-03 it was `sha256:c839542a0ba402019a1f430d4279f519f43c40aff82ec44e6c467e70cd395e78` (linux/amd64, Rust 1.85.1 base, emulated on Apple silicon).
The older `concordium/verifiable-sc:<rust version>` images (up to 1.86.0) belong to the `wasm32-unknown-unknown` builds of earlier cargo-concordium versions.
The image's `/run-copy.sh` installs the toolchain that the host's `rustc --version` reports (1.98.1, pinned by `rust-toolchain.toml`) with the `wasm32v1-none` target, so the container needs network access to fetch the toolchain and the crates.

```sh
cd contracts/drops
cargo concordium build --verifiable --out dist/fairseat_drops.wasm.v1
cargo concordium print-build-info --module dist/fairseat_drops.wasm.v1
cargo concordium verify-build --module dist/fairseat_drops.wasm.v1 --source dist/fairseat_drops.wasm.v1.tar
shasum -a 256 dist/fairseat_drops.wasm.v1
```

- The build writes the module and `dist/fairseat_drops.wasm.v1.tar`, a deterministic tar of every file of the crate that git does not ignore (so `src`, `tests`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `LICENSE`, `SPEC.md` and this file).
- The module embeds the build info: the image, the command (`cargo +1.98.1 build --target wasm32v1-none --profile release --package fairseat_drops --target-dir /b/t --locked`), the sha256 of the tar and an optional source link.
- The module reference is the sha256 of the `.wasm.v1` file (a test checks this), and it covers the schema and build info sections too.
  Any edit to any archived file, this one included, changes the tar hash and so the module reference of the next build.
- `verify-build` strips the custom sections and compares the rebuilt code, so it passes with or without a source link.
- A source link can be set at build time (`--source-link <url>`) or afterwards with `cargo concordium edit-build-info --module dist/fairseat_drops.wasm.v1 --source-link <url> --verify`, where `--verify` downloads the URL and checks it against the archive hash.
  Either way the link is inside the module, so it changes the module reference; set it before deploying, and deploy that exact file.
- With the link set, `verify-build` without `--source` downloads the tar from the link.
- A rebuild from the same sources reuses the existing output when the tar, command and image are unchanged.
