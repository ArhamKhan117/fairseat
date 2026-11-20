//! Fairseat Web3 ID issuer CLI.
//!
//! Reads one JSON object on stdin and writes one JSON object on stdout: the
//! per-attribute Pedersen commitment randomness, the issuer's Ed25519 signature
//! on the commitments, and the commitments themselves.
//!
//! This is the same computation as `make_secrets` in Concordium's
//! `services/web3id-issuer` (github.com/Concordium/concordium-web3id): fresh
//! randomness per attribute, then `SignedCommitments::from_secrets`. Every hex
//! encoding comes from `concordium_base`'s own serde impls, which are the same
//! types the `@concordium/web-sdk` wasm deserializes.
//!
//! Usage:
//!   web3id-issuer < input.json > output.json
//!   web3id-issuer --self-test

use anyhow::{Context, anyhow, ensure};
use concordium_base::{
    cis4_types::IssuerKey,
    contracts_common::ContractAddress,
    ed25519::{Signature, SigningKey},
    id::{
        constants::ArCurve,
        types::{Attribute, GlobalContext},
    },
    pedersen_commitment::{Commitment, Randomness, Value},
    web3id::{
        CredentialHolderId, SignedCommitments, Web3IdAttribute,
        did::{Method, Network},
    },
};
use std::collections::BTreeMap;
use std::io::{Read, Write};

const USAGE: &str = "\
web3id-issuer - sign Web3 ID attribute commitments for a CIS-4 credential

USAGE:
    web3id-issuer < input.json > output.json
    web3id-issuer --self-test

INPUT (stdin, one JSON object):
    {
      \"globalContext\":   <@concordium/web-sdk getCryptographicParameters() result>,
      \"issuerContract\":  {\"index\": <u64>, \"subindex\": <u64>},
      \"holderPublicKey\": \"<hex 32 bytes ed25519, or did:ccd:<net>:pkc:<hex>>\",
      \"issuerSecretKey\": \"<hex 32 bytes ed25519 secret>\",
      \"attributes\":      {\"<name>\": <string (max 31 bytes) | u64 | {\"type\":\"date-time\",\"timestamp\":\"<ISO>\"}>},
      \"network\":         \"testnet\" | \"mainnet\"   (optional, default testnet; only used for proof.verificationMethod)
    }

OUTPUT (stdout, one JSON object):
    {
      \"randomness\":      {\"<name>\": \"<hex 32 bytes>\"},
      \"signature\":       \"<hex 64 bytes>\",
      \"commitments\":     {\"<name>\": \"<hex 48 bytes>\"},
      \"issuerPublicKey\": \"<hex 32 bytes>\",
      \"holderId\":        \"<hex 32 bytes>\",
      \"proof\":           {\"type\":\"Ed25519Signature2020\",\"verificationMethod\":\"did:ccd:<net>:pkc:<issuer pk>\",
                          \"proofPurpose\":\"assertionMethod\",\"proofValue\":\"<same as signature>\"}
    }

Unknown input fields and an empty attributes map are rejected.
Errors go to stderr with exit code 1. The secret key is never echoed.
";

/// The CLI input.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssueInput {
    /// As returned by `getCryptographicParameters()` in @concordium/web-sdk.
    global_context: GlobalContext<ArCurve>,
    /// The CIS-4 registry instance the credential is registered in. The
    /// signature is bound to this address.
    issuer_contract: ContractAddress,
    /// Hex Ed25519 public key of the holder, or a `did:ccd:<net>:pkc:<hex>`
    /// DID as handed to the wallet's `addWeb3IdCredential` callback. Must equal
    /// `holder_id` in the `registerCredential` call.
    holder_public_key: String,
    /// Hex 32 byte Ed25519 secret key of the issuer. Its public half must be
    /// the `issuer_key` the registry was initialized with.
    issuer_secret_key: String,
    /// Credential subject attributes, in the JSON form of @concordium/web-sdk
    /// `AttributeType`.
    attributes: BTreeMap<String, Web3IdAttribute>,
    /// Network for the `proof.verificationMethod` DID. Defaults to testnet.
    #[serde(default)]
    network: Option<Network>,
}

/// The `proof` object the browser wallet expects from the
/// `addWeb3IdCredential` callback (`CredentialProof` in
/// @concordium/browser-wallet-api-helpers).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CredentialProof {
    #[serde(rename = "type")]
    ty: &'static str,
    verification_method: String,
    proof_purpose: &'static str,
    proof_value: String,
}

/// The CLI output.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct IssueOutput {
    randomness: BTreeMap<String, Randomness<ArCurve>>,
    /// Serializes as `signature` and `commitments` using concordium_base's
    /// own serde impls.
    #[serde(flatten)]
    signed: SignedCommitments<ArCurve>,
    issuer_public_key: IssuerKey,
    holder_id: CredentialHolderId,
    proof: CredentialProof,
}

fn parse_holder(s: &str) -> anyhow::Result<CredentialHolderId> {
    if s.starts_with("did:") {
        let method: Method = s
            .parse()
            .map_err(|e| anyhow!("holderPublicKey is not a valid DID: {e}"))?;
        let key = method
            .ty
            .extract_public_key()
            .context("holderPublicKey DID must be a did:ccd:<net>:pkc:<hex> public key DID")?;
        Ok(key.into())
    } else {
        s.parse::<CredentialHolderId>()
            .map_err(|e| anyhow!("holderPublicKey must be 32 bytes of hex: {e}"))
    }
}

/// Parse the issuer secret key. Error messages deliberately never include any
/// part of the input.
fn parse_secret_key(s: &str) -> anyhow::Result<SigningKey> {
    let bytes = hex::decode(s).map_err(|_| anyhow!("issuerSecretKey is not valid hex"))?;
    let bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|_| anyhow!("issuerSecretKey must be exactly 32 bytes (64 hex characters)"))?;
    Ok(SigningKey::from_bytes(&bytes))
}

fn issue(input: IssueInput) -> anyhow::Result<IssueOutput> {
    ensure!(!input.attributes.is_empty(), "attributes must not be empty");
    let holder_id = parse_holder(&input.holder_public_key)?;
    let signer = parse_secret_key(&input.issuer_secret_key)?;

    // Fresh randomness for every attribute, as in the upstream issuer.
    let mut rng = rand::thread_rng();
    let randomness: BTreeMap<String, Randomness<ArCurve>> = input
        .attributes
        .keys()
        .map(|name| (name.clone(), Randomness::generate(&mut rng)))
        .collect();

    let signed = SignedCommitments::from_secrets(
        &input.global_context,
        &input.attributes,
        &randomness,
        &holder_id,
        &signer,
        input.issuer_contract,
    )
    .context("attribute and randomness keys do not match (internal error)")?;

    let network = input.network.unwrap_or(Network::Testnet);
    let proof = CredentialProof {
        ty: "Ed25519Signature2020",
        verification_method: Method::new_public_key(network, signer.verifying_key()).to_string(),
        proof_purpose: "assertionMethod",
        proof_value: hex::encode(signed.signature.to_bytes()),
    };
    Ok(IssueOutput {
        randomness,
        signed,
        issuer_public_key: signer.verifying_key().into(),
        holder_id,
        proof,
    })
}

/// Parse a JSON input string, issue, and return the JSON output string.
fn run(input: &str) -> anyhow::Result<String> {
    let input: IssueInput = serde_json::from_str(input).context("invalid input JSON")?;
    let output = issue(input)?;
    Ok(serde_json::to_string(&output)?)
}

/// Recompute the commitments from values and randomness and verify the issuer
/// signature on them. This mirrors `verify_web3_id_credential_signature_aux`
/// behind `verifyWeb3IdCredentialSignature` in @concordium/rust-bindings.
fn commit(
    global: &GlobalContext<ArCurve>,
    values: &BTreeMap<String, Web3IdAttribute>,
    randomness: &BTreeMap<String, Randomness<ArCurve>>,
) -> anyhow::Result<BTreeMap<String, Commitment<ArCurve>>> {
    ensure!(
        values.keys().eq(randomness.keys()),
        "values and randomness have different attribute names"
    );
    let key = &global.on_chain_commitment_key;
    Ok(values
        .iter()
        .zip(randomness.values())
        .map(|((name, value), r)| {
            let value = Value::<ArCurve>::new(value.to_field_element());
            (name.clone(), key.hide(&value, r))
        })
        .collect())
}

fn verify(
    global: &GlobalContext<ArCurve>,
    values: &BTreeMap<String, Web3IdAttribute>,
    randomness: &BTreeMap<String, Randomness<ArCurve>>,
    signature: Signature,
    holder: &CredentialHolderId,
    issuer: &IssuerKey,
    contract: ContractAddress,
) -> anyhow::Result<bool> {
    let commitments = commit(global, values, randomness)?;
    Ok(SignedCommitments {
        signature,
        commitments,
    }
    .verify_signature(holder, issuer, contract))
}

/// The output as a consumer parses it back, using concordium_base's types.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParsedOutput {
    randomness: BTreeMap<String, Randomness<ArCurve>>,
    #[serde(flatten)]
    signed: SignedCommitments<ArCurve>,
    issuer_public_key: IssuerKey,
    holder_id: CredentialHolderId,
    proof: serde_json::Value,
}

fn expect_hex(v: &serde_json::Value, bytes: usize, what: &str) -> anyhow::Result<()> {
    let s = v.as_str().with_context(|| format!("{what} is not a string"))?;
    ensure!(
        s.len() == 2 * bytes && s.bytes().all(|b| b.is_ascii_hexdigit()),
        "{what} is not {bytes} bytes of hex: {s}"
    );
    Ok(())
}

/// End to end self-test through the JSON interface: random keys, issue, parse
/// the emitted JSON back, recompute the commitments from values and the emitted
/// randomness, and verify the signature with concordium_base's verifier.
fn self_test() -> anyhow::Result<()> {
    let mut rng = rand::thread_rng();
    // Only the on-chain commitment key is used; a small generator set is fine.
    let global = GlobalContext::<ArCurve>::generate_size("fairseat self-test".into(), 4);
    let issuer = SigningKey::generate(&mut rng);
    let holder = SigningKey::generate(&mut rng);
    let contract = ContractAddress::new(7000, 0);
    let attributes = serde_json::json!({
        "seatId": "A-12",
        "eventId": 42,
        "issuedAt": {"type": "date-time", "timestamp": "2026-12-02T12:00:00Z"},
    });
    let holder_hex = hex::encode(holder.verifying_key().to_bytes());
    let input = serde_json::json!({
        "globalContext": global,
        "issuerContract": contract,
        "holderPublicKey": holder_hex,
        "issuerSecretKey": hex::encode(issuer.to_bytes()),
        "attributes": attributes,
    });

    let out: serde_json::Value = serde_json::from_str(&run(&input.to_string())?)?;

    // Wire format checks, independent of concordium_base's serde.
    expect_hex(&out["signature"], 64, "signature")?;
    expect_hex(&out["issuerPublicKey"], 32, "issuerPublicKey")?;
    ensure!(out["holderId"] == holder_hex, "holderId differs from input");
    for name in ["seatId", "eventId", "issuedAt"] {
        expect_hex(&out["randomness"][name], 32, "randomness")?;
        expect_hex(&out["commitments"][name], 48, "commitment")?;
    }
    ensure!(
        out["proof"]["proofValue"] == out["signature"],
        "proof.proofValue differs from signature"
    );

    // Parse back as a consumer would and verify like the wasm verifier does.
    let parsed: ParsedOutput = serde_json::from_value(out)?;
    let values: BTreeMap<String, Web3IdAttribute> = serde_json::from_value(attributes)?;
    let issuer_pk: IssuerKey = issuer.verifying_key().into();
    let holder_id: CredentialHolderId = holder.verifying_key().into();
    ensure!(parsed.issuer_public_key == issuer_pk, "issuerPublicKey mismatch");
    ensure!(parsed.holder_id == holder_id, "holderId mismatch");
    ensure!(
        parsed.proof["verificationMethod"] == format!("did:ccd:testnet:pkc:{issuer_pk}"),
        "unexpected proof.verificationMethod"
    );
    ensure!(
        commit(&global, &values, &parsed.randomness)? == parsed.signed.commitments,
        "emitted commitments do not match values + emitted randomness"
    );
    let sig = parsed.signed.signature;
    let check = |values: &BTreeMap<String, Web3IdAttribute>,
                 holder: &CredentialHolderId,
                 issuer: &IssuerKey,
                 contract: ContractAddress| {
        verify(&global, values, &parsed.randomness, sig, holder, issuer, contract)
    };
    ensure!(
        check(&values, &holder_id, &issuer_pk, contract)?,
        "signature does not verify"
    );

    // Negative cases: any change must break verification.
    let mut tampered = values.clone();
    tampered.insert("eventId".into(), Web3IdAttribute::Numeric(43));
    ensure!(
        !check(&tampered, &holder_id, &issuer_pk, contract)?,
        "tampered value still verifies"
    );
    let other_contract = ContractAddress::new(7001, 0);
    ensure!(
        !check(&values, &holder_id, &issuer_pk, other_contract)?,
        "other contract still verifies"
    );
    let other: CredentialHolderId = SigningKey::generate(&mut rng).verifying_key().into();
    ensure!(
        !check(&values, &other, &issuer_pk, contract)?,
        "other holder still verifies"
    );
    let other: IssuerKey = SigningKey::generate(&mut rng).verifying_key().into();
    ensure!(
        !check(&values, &holder_id, &other, contract)?,
        "other issuer key still verifies"
    );

    // The holder may be given as the DID the wallet hands to the callback.
    let mut did_input = input.clone();
    did_input["holderPublicKey"] = format!("did:ccd:testnet:pkc:{holder_hex}").into();
    let did_out: serde_json::Value = serde_json::from_str(&run(&did_input.to_string())?)?;
    ensure!(did_out["holderId"] == holder_hex, "DID holder not parsed");

    // Strings longer than 31 bytes cannot be committed to.
    let mut long_input = input.clone();
    long_input["attributes"]["seatId"] = "x".repeat(32).into();
    ensure!(
        run(&long_input.to_string()).is_err(),
        "32 byte string attribute was accepted"
    );
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] => {
            let mut input = String::new();
            std::io::stdin()
                .read_to_string(&mut input)
                .context("failed to read stdin")
                .and_then(|_| run(&input))
                .map(|mut out| {
                    out.push('\n');
                    out
                })
        }
        ["--self-test"] => self_test().map(|()| "self-test passed\n".to_string()),
        ["-h" | "--help"] => Ok(USAGE.to_string()),
        _ => {
            eprint!("{USAGE}");
            std::process::exit(2);
        }
    };
    match result {
        Ok(out) => {
            let mut stdout = std::io::stdout().lock();
            if stdout.write_all(out.as_bytes()).and_then(|_| stdout.flush()).is_err() {
                std::process::exit(1);
            }
        }
        Err(e) => {
            eprintln!("error: {e:#}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn self_test_passes() {
        super::self_test().unwrap();
    }
}
