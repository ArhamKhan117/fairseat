# CIS-4 registry and Web3 ID issuer spike notes

## Provenance

`src/lib.rs`, `tests/tests.rs` and `README.md` are copied unchanged from Concordium's `examples/credential-registry` (github.com/Concordium/concordium-rust-smart-contracts, main at commit a760ba0d, MPL-2.0).
`LICENSE` is the upstream MPL-2.0 text, and the crate description says it is based on that example.
The only change is `Cargo.toml`: path deps replaced by pinned crates.io versions (`concordium-std =11.0.0`, `concordium-cis2 =7.0.1`, dev: `concordium-smart-contract-testing =5.0.0`, `concordium-std-derive =6.1.0`), plus an empty `[workspace]` and the upstream examples' release profile (`opt-level = "s"`, `codegen-units = 1`).
No source change was needed; upstream main is already `#![no_std]` for concordium-std 11.

## Contract build and tests

- `cargo concordium build --schema-embed --out dist/credential_registry.wasm.v1` builds with no warnings.
- Module size: 81638 bytes, with an embedded schema of 12776 bytes.
- The local, non-verifiable build has sha256 `ea79b74f461fc2539e6fc90691be22b22f1108546a610b1ba086d917ebbc8cf3`.
  By reading `WasmModule::get_module_ref` in concordium_base this should be the module reference, but it was not confirmed on chain.
- `--schema-embed` is now the default in cargo-concordium 5; the flag only prints a deprecation note.
- `cargo concordium test` passes all 4 integration tests (init, register, revoke by holder, restore).
- Use `cargo concordium test`, not plain `cargo test`, because the tests load `concordium-out/module.wasm.v1`, which only `cargo concordium test` writes (ignored by the crate `.gitignore`).
- The root `.gitignore` ignores every `dist/` directory, so the built module is not committed; rebuild it before deploying, or use `--verifiable` for a reproducible module.

## Contract interface (contract name `credential_registry`)

All JSON below is the schema JSON form for `serializeInitContractParameters` / `serializeUpdateContractParameters` from `@concordium/web-sdk/schema` with the embedded schema.
The init, `registerCredential`, `revokeCredentialIssuer` and `credentialEntry` examples were run through that serializer and accepted (145, 103, 42 and 32 bytes).
Options are `{"None":[]}` or `{"Some":[x]}`, timestamps are RFC 3339 strings, keys are 64 lowercase hex characters, and `auxiliary_data` is a byte array (`[]`).

### Init: `InitParams`

```json
{
  "issuer_metadata": { "url": "https://fairseat.example/issuer.json", "hash": { "None": [] } },
  "credential_type": { "credential_type": "FairseatTicketCredential" },
  "schema": { "schema_ref": { "url": "https://fairseat.example/schemas/ticket.json", "hash": { "None": [] } } },
  "issuer_account": { "None": [] },
  "issuer_key": "<64 hex: issuer Ed25519 public key>",
  "revocation_keys": []
}
```

`issuer_account: None` means the init sender becomes the issuer account.
`credential_type` is a string of at most 255 bytes, and `revocation_keys` holds at most 255 keys.
Init logs `IssuerMetadata`, one `RevocationKey` (Register) per key, then `Schema`.

### `registerCredential`: `RegisterCredentialParam`

```json
{
  "credential_info": {
    "holder_id": "<64 hex: holder Ed25519 public key>",
    "holder_revocable": true,
    "valid_from": "2026-12-02T12:00:00Z",
    "valid_until": { "Some": ["2027-01-31T23:59:59Z"] },
    "metadata_url": { "url": "https://fairseat.example/credentials/ticket.json", "hash": { "None": [] } }
  },
  "auxiliary_data": []
}
```

This matches `CIS4.RegisterCredentialParamJson` in the web-sdk.
By reading `serializeCIS4RegisterCredentialParam`, `CIS4Contract.registerCredential` from `@concordium/web-sdk/cis4` uses the same byte layout, but that was not executed.
It rejects with `CredentialAlreadyExists` if the `holder_id` is already registered, so every credential needs a fresh holder key.

### Views

The return shapes below are read from the schema template (`--schema-template-out`), not from an executed call.

- `credentialEntry` and `credentialStatus` both take a `CredentialHolderId`, which is the holder public key as a 64-character hex JSON string (raw 32 bytes on the wire).
- `credentialEntry` returns `{ "credential_info": <CredentialInfo as above>, "schema_ref": { "schema_ref": { "url", "hash" } }, "revocation_nonce": <u64> }`.
- `credentialStatus` returns one of `{"Active":[]}`, `{"Revoked":[]}`, `{"Expired":[]}`, `{"NotActivated":[]}`, computed from the block slot time.
- Both reject with `CredentialNotFound` for an unknown holder.
- Other views: `issuer` (issuer public key), `registryMetadata`, `revocationKeys`, `supports`.

### Events (`CredentialEvent`, tagged enum)

`Register` (tag 249), `Revoke` (248), `IssuerMetadata` (247), `CredentialMetadata` (246), `Schema` (245), `RevocationKey` (244), and `Restore` (0, not part of CIS-4).
`Revoke` carries `revoker`: `Issuer`, `Holder` or `Other(<revocation key>)`, plus an optional reason.

### Authorization

- `registerCredential`, `revokeCredentialIssuer`, `restoreCredential`, `registerRevocationKeys`, `removeRevocationKeys`, `updateIssuerMetadata`, `updateCredentialSchema`, `updateCredentialMetadata`, `setImplementors` and `upgrade` require the sender to be `issuer_account` (an account, checked with `sender.matches_account`), otherwise `NotAuthorized`.
- `issuer_key` is never checked on-chain; it is only stored and served by the `issuer` view so verifiers can check the commitment signature off-chain.
- `revokeCredentialHolder` is authorized by the holder's Ed25519 signature over `"WEB3ID:REVOKE"` plus the serialized `RevocationDataHolder`, only if `holder_revocable`, so any account can submit it.
- `revokeCredentialOther` is authorized by a signature from a registered revocation key, so any account can submit it.
- Revocation only succeeds from `Active` or `NotActivated`.

## Issuer CLI (`tools/web3id-issuer`)

The CLI does the same thing as `make_secrets` in Concordium's `services/web3id-issuer` (concordium-web3id, main at cd2eba92).
It creates fresh `pedersen_commitment::Randomness` per attribute and calls `concordium_base::web3id::SignedCommitments::from_secrets` (concordium_base 11.0.0).
All hex comes from concordium_base's own serde, the same types the web-sdk wasm parses.

```sh
cd tools/web3id-issuer && cargo build --release
./target/release/web3id-issuer --self-test
./target/release/web3id-issuer < input.json > output.json
```

Input:

```json
{
  "globalContext": "<object from grpc.getCryptographicParameters(): genesisString, bulletproofGenerators, onChainCommitmentKey>",
  "issuerContract": { "index": 1234, "subindex": 0 },
  "holderPublicKey": "<64 hex, or the did:ccd:testnet:pkc:<hex> DID the wallet passes to the callback>",
  "issuerSecretKey": "<64 hex>",
  "attributes": { "seatId": "A-12", "eventId": 42, "issuedAt": { "type": "date-time", "timestamp": "2026-12-02T12:00:00Z" } },
  "network": "testnet"
}
```

Output (one line of JSON):

```json
{
  "randomness": { "<name>": "<64 hex>" },
  "signature": "<128 hex>",
  "commitments": { "<name>": "<96 hex>" },
  "issuerPublicKey": "<64 hex>",
  "holderId": "<64 hex>",
  "proof": { "type": "Ed25519Signature2020", "verificationMethod": "did:ccd:testnet:pkc:<issuerPublicKey>", "proofPurpose": "assertionMethod", "proofValue": "<signature>" }
}
```

- For `createWeb3CommitmentInput(holderSecretKey, credentialSubject, randomness, signature)`, pass `out.randomness` and `out.signature`.
- For the wallet's `addWeb3IdCredential` callback, return `{ randomness: out.randomness, proof: out.proof }`.
- `network` is optional (default `testnet`) and only affects `proof.verificationMethod`.
- Unknown top-level input fields and an empty `attributes` map are rejected.
- The `proof` object and the callback shape were matched against `CredentialProof` in browser-wallet-api-helpers by reading; no real wallet has run `addWeb3IdCredential` with them yet.
- Errors go to stderr with exit code 1, and the secret key is never echoed.

### Verification status

- `--self-test` and `cargo test --release` pass.
  They issue with random keys, parse the emitted JSON back, recompute the commitments from the values and emitted randomness, verify with concordium_base's `SignedCommitments::verify_signature`, and check that a tampered value, another contract, another holder and another issuer key all fail.
- `cargo clippy --release --all-targets` is clean.
- `npx tsx tools/web3id-issuer/check.ts` from the repo root passed all 8 checks against live testnet cryptographic parameters (read-only gRPC call).
  It covers `verifyWeb3IdCredentialSignature` accepting the CLI output and rejecting a tampered value or another registry.
  It also covers `getVerifiablePresentation` with `createWeb3CommitmentInput` proving a reveal and a range statement, `verifyPresentation` accepting the result, and the presentation carrying exactly the CLI's commitments.
- The root `tsconfig.json` only includes `scripts/**`, so `check.ts` is not covered by a repo type check; it does type check cleanly with the same options.

## Constraints and traps

- The registry's `issuer_key` must be the public half of the CLI's `issuerSecretKey`, and `holderPublicKey` must equal the registered `holder_id`.
- The signature binds the registry contract address, so commitments can only be signed after the registry instance exists.
- A string attribute is at most 31 bytes, because longer strings cannot be embedded in a field element; the CLI rejects them.
- Integer attributes are unsigned 64 bit only.
  Pass them as JSON numbers, and use json-bigint for values above 2^53.
- `date-time` attributes are embedded as milliseconds since chrono's minimum date plus a 366 day offset, not Unix milliseconds.
  Use the SDK's statement builders for date range proofs instead of hand-computing bounds.
- A Web3 ID credential statement in a proof request must include `type` (for example `["VerifiableCredential","ConcordiumVerifiableCredential","FairseatTicketCredential"]`).
  Without it, the wasm fails with `Field type is not present`.
- The CLI's `rand` must stay on 0.8, because concordium_base 11 uses 0.8 traits.
