//! Checks the JSON examples in `NOTES.md` against the schema embedded in the
//! built module, and runs part of them against the contract.
//!
//! Every fenced block in `NOTES.md` whose info string is `json init`,
//! `json param <entrypoint>`, `json return <entrypoint>` or `json event` is
//! serialized with the embedded schema. The init, drop, entry, draw,
//! drawPage, reserve, confirm and admit examples are then sent to a fresh
//! contract, the views are read, and then the lapse and cancelDrop examples
//! run. Every `return` and `event` example must equal the JSON the contract
//! actually produced. Run with `FAIRSEAT_PRINT_EXAMPLES=1` and `--nocapture`
//! to print the actual JSON when the contract or the examples change.

use crate::common::*;
use concordium_rust_sdk::base::contracts_common::{
    Cursor,
    schema::{Type, VersionedModuleSchema},
};
use concordium_rust_sdk::smart_contracts::engine::utils::get_embedded_schema_v1;
use concordium_smart_contract_testing::*;
use fairseat_drops::*;
use serde_json::Value;
use std::collections::BTreeMap;

const CONTRACT: &str = "fairseat_drops";

/// Block time when the examples start: 2027-01-15T08:00:00Z.
const START: u64 = 1_800_000_000_000;

#[derive(Debug)]
struct Example {
    kind: String,
    name: String,
    json: Value,
}

fn notes_examples() -> Vec<Example> {
    let notes = std::fs::read_to_string("NOTES.md").expect("NOTES.md exists");
    let mut examples = Vec::new();
    let mut lines = notes.lines();
    while let Some(line) = lines.next() {
        let Some(info) = line.strip_prefix("```json ") else {
            continue;
        };
        let mut words = info.split_whitespace();
        let kind = words.next().unwrap_or_default().to_string();
        let name = words.next().unwrap_or_default().to_string();
        let body: Vec<&str> = lines.by_ref().take_while(|l| *l != "```").collect();
        let json = serde_json::from_str(&body.join("\n"))
            .unwrap_or_else(|e| panic!("invalid JSON in `{info}` example: {e}"));
        examples.push(Example { kind, name, json });
    }
    examples
}

fn schema() -> VersionedModuleSchema {
    let module = std::fs::read(MODULE_PATH).expect("module exists");
    // Skip the 8-byte version and length header of a `.wasm.v1` file.
    get_embedded_schema_v1(&module[8..]).expect("embedded schema")
}

fn example<'a>(examples: &'a [Example], kind: &str, name: &str) -> &'a Value {
    &examples
        .iter()
        .find(|e| e.kind == kind && e.name == name)
        .unwrap_or_else(|| panic!("NOTES.md has no `json {kind} {name}` example"))
        .json
}

fn serial(ty: &Type, json: &Value, what: &str) -> Vec<u8> {
    ty.serial_value(json)
        .unwrap_or_else(|e| panic!("{what} does not match the schema: {e:?}"))
}

fn to_json(ty: &Type, bytes: &[u8]) -> Value {
    let mut cursor = Cursor::new(bytes);
    let json = ty.to_json(&mut cursor).expect("bytes match the schema");
    assert_eq!(cursor.offset, bytes.len(), "trailing bytes");
    json
}

/// Every example serializes with the embedded schema, and every entrypoint
/// that takes a parameter has an example.
#[test]
fn every_example_serializes_with_the_embedded_schema() {
    let examples = notes_examples();
    let schema = schema();
    let VersionedModuleSchema::V3(module) = &schema else {
        panic!("expected a V3 schema");
    };
    let contract = &module.contracts[CONTRACT];

    let mut checked = BTreeMap::new();
    for e in &examples {
        let ty = match e.kind.as_str() {
            "init" => schema.get_init_param_schema(CONTRACT).unwrap(),
            "param" => schema
                .get_receive_param_schema(CONTRACT, &e.name)
                .unwrap_or_else(|_| panic!("no parameter schema for {}", e.name)),
            "return" => schema
                .get_receive_return_value_schema(CONTRACT, &e.name)
                .unwrap_or_else(|_| panic!("no return schema for {}", e.name)),
            "event" => schema.get_event_schema(CONTRACT).unwrap(),
            other => panic!("unknown example kind {other}"),
        };
        let bytes = serial(&ty, &e.json, &format!("`{} {}`", e.kind, e.name));
        checked.insert((e.kind.clone(), e.name.clone()), bytes);
    }

    // Typed round trips for the Fairseat parameters.
    let typed = |name: &str| checked[&("param".to_string(), name.to_string())].clone();
    parse_all::<CreateDropParams>(&typed("createDrop"));
    parse_all::<EnterParams>(&typed("enter"));
    parse_all::<DrawParams>(&typed("draw"));
    parse_all::<DrawPageParams>(&typed("drawPage"));
    parse_all::<ReserveParams>(&typed("reserve"));
    parse_all::<ConfirmParams>(&typed("confirm"));
    parse_all::<ReservationId>(&typed("expire"));
    parse_all::<LatePaymentParams>(&typed("registerLatePayment"));
    parse_all::<ReturnTicketParams>(&typed("returnTicket"));
    parse_all::<AdmitParams>(&typed("admit"));
    parse_all::<CancelParams>(&typed("cancelDrop"));
    parse_all::<RecordRefundParams>(&typed("recordRefund"));
    parse_all::<LapseParams>(&typed("lapse"));
    parse_all::<DropId>(&typed("voidUnrevealed"));
    parse_all::<DropId>(&typed("emitCancelRevokes"));
    parse_all::<PaymentRef>(&typed("payment"));
    // Both `recordRefund` examples (ticket and late payment) parse.
    let refund_type = schema
        .get_receive_param_schema(CONTRACT, "recordRefund")
        .unwrap();
    let mut targets = Vec::new();
    for e in examples
        .iter()
        .filter(|e| e.kind == "param" && e.name == "recordRefund")
    {
        let params: RecordRefundParams = parse_all(&serial(&refund_type, &e.json, "recordRefund"));
        targets.push(params.target);
    }
    assert!(matches!(
        targets[..],
        [RefundTarget::Ticket(_), RefundTarget::LatePayment(_)]
    ));
    parse_all::<InitParams>(&checked[&("init".to_string(), String::new())]);

    for (name, function) in &contract.receive {
        if function.parameter.is_some() {
            assert!(
                checked.contains_key(&("param".to_string(), name.clone())),
                "NOTES.md has no `json param {name}` example"
            );
        }
    }
    for view in [
        "drop",
        "entry",
        "reservation",
        "ticket",
        "payment",
        "drawOrder",
        "stats",
        "credentialEntry",
        "credentialStatus",
    ] {
        assert!(
            checked.contains_key(&("return".to_string(), view.to_string())),
            "NOTES.md has no `json return {view}` example"
        );
    }
}

/// Runs the examples as a short drop and compares every `return` and `event`
/// example with what the contract produced.
#[test]
fn examples_run_against_the_contract() {
    let examples = notes_examples();
    let schema = schema();
    // With FAIRSEAT_PRINT_EXAMPLES=1 the test prints the actual views and
    // events in NOTES.md form instead of comparing (to regenerate the docs).
    let print_only = std::env::var_os("FAIRSEAT_PRINT_EXAMPLES").is_some();
    let param = |name: &str| {
        let ty = schema.get_receive_param_schema(CONTRACT, name).unwrap();
        OwnedParameter::new_unchecked(serial(&ty, example(&examples, "param", name), name))
    };
    let event_type = schema.get_event_schema(CONTRACT).unwrap();

    let mut chain = Chain::builder().block_time(ts(START)).build().unwrap();
    for account in [ADMIN, ORGANISER, OPERATOR, STRANGER] {
        chain.create_account(Account::new(account, Amount::from_ccd(1_000_000)));
    }
    let deployment = chain
        .module_deploy_v1(SIGNER, ADMIN, module_load_v1(MODULE_PATH).unwrap())
        .unwrap();
    let init_type = schema.get_init_param_schema(CONTRACT).unwrap();
    let init = chain
        .contract_init(
            SIGNER,
            ADMIN,
            Energy::from(ENERGY),
            InitContractPayload {
                amount: Amount::zero(),
                mod_ref: deployment.module_reference,
                init_name: OwnedContractName::new_unchecked(format!("init_{CONTRACT}")),
                param: OwnedParameter::new_unchecked(serial(
                    &init_type,
                    example(&examples, "init", ""),
                    "init",
                )),
            },
        )
        .expect("the init example initialises the contract");
    let contract = init.contract_address;
    let mut emitted: Vec<Value> = init
        .events
        .iter()
        .map(|e| to_json(&event_type, e.as_ref()))
        .collect();

    let mut update = |chain: &mut Chain, sender: AccountAddress, name: &str, message| {
        let result = chain
            .contract_update(
                SIGNER,
                sender,
                Address::Account(sender),
                Energy::from(ENERGY),
                UpdateContractPayload {
                    amount: Amount::zero(),
                    address: contract,
                    receive_name: OwnedReceiveName::new_unchecked(format!("{CONTRACT}.{name}")),
                    message,
                },
            )
            .unwrap_or_else(|e| panic!("{name} example fails: {:?}", contract_error(e)));
        for (_, events) in result.events() {
            emitted.extend(events.iter().map(|e| to_json(&event_type, e.as_ref())));
        }
        result
    };
    let tick_to = |chain: &mut Chain, rfc3339: &Value| {
        // The schema turns an RFC 3339 string into milliseconds (u64 LE).
        let bytes = serial(&Type::Timestamp, rfc3339, "timestamp");
        let target = u64::from_le_bytes(bytes.try_into().unwrap());
        let now = chain.block_time().timestamp_millis();
        chain
            .tick_block_time(Duration::from_millis(target - now))
            .unwrap();
    };

    let created = update(&mut chain, ORGANISER, "createDrop", param("createDrop"));
    assert_eq!(created.parse_return_value::<DropId>().unwrap(), 0);
    let create_json = example(&examples, "param", "createDrop");
    tick_to(&mut chain, &create_json["entry_opens"]);
    update(&mut chain, OPERATOR, "enter", param("enter"));
    // A second fan, not in the examples.
    let second = EnterParams {
        drop_id: 0,
        drop_key: hash(b"second fan"),
        quantity: 1,
        proof_hash: hash(b"second fan proof"),
    };
    update(
        &mut chain,
        OPERATOR,
        "enter",
        OwnedParameter::from_serial(&second).unwrap(),
    );
    tick_to(&mut chain, &create_json["entry_closes"]);
    update(&mut chain, OPERATOR, "draw", param("draw"));
    update(&mut chain, OPERATOR, "drawPage", param("drawPage"));
    let reserved = update(&mut chain, OPERATOR, "reserve", param("reserve"));
    assert_eq!(reserved.parse_return_value::<ReservationId>().unwrap(), 0);
    update(&mut chain, OPERATOR, "confirm", param("confirm"));
    update(&mut chain, OPERATOR, "admit", param("admit"));

    // Views: the returned JSON must equal the `return` examples.
    for e in examples.iter().filter(|e| e.kind == "return") {
        let return_type = schema
            .get_receive_return_value_schema(CONTRACT, &e.name)
            .unwrap();
        let message = match e.name.as_str() {
            "issuer" | "registryMetadata" | "revocationKeys" => OwnedParameter::empty(),
            name => param(name),
        };
        let result = chain
            .contract_invoke(
                STRANGER,
                Address::Account(STRANGER),
                Energy::from(ENERGY),
                UpdateContractPayload {
                    amount: Amount::zero(),
                    address: contract,
                    receive_name: OwnedReceiveName::new_unchecked(format!("{CONTRACT}.{}", e.name)),
                    message,
                },
            )
            .unwrap_or_else(|err| panic!("view {} fails: {:?}", e.name, contract_error(err)));
        let actual = to_json(&return_type, &result.return_value);
        if print_only {
            println!(
                "```json return {}\n{}\n```",
                e.name,
                serde_json::to_string_pretty(&actual).unwrap()
            );
            continue;
        }
        assert_eq!(
            actual,
            e.json,
            "`json return {}` differs from the contract; actual:\n{}",
            e.name,
            serde_json::to_string_pretty(&actual).unwrap()
        );
    }

    // After the views: the second fan never buys, so once its buy window
    // has passed anyone can lapse its seat; then the organiser cancels.
    let lapse_json = example(&examples, "param", "lapse");
    assert_eq!(
        lapse_json["drop_key"],
        Value::String(hex(&second.drop_key.0)),
        "the lapse example names the second fan"
    );
    let buy_window = serial(&Type::Duration, &create_json["buy_window"], "buy_window");
    let buy_window = u64::from_le_bytes(buy_window.try_into().unwrap());
    let closes = serial(
        &Type::Timestamp,
        &create_json["entry_closes"],
        "entry_closes",
    );
    let buy_by = u64::from_le_bytes(closes.try_into().unwrap()) + buy_window;
    let now = chain.block_time().timestamp_millis();
    chain
        .tick_block_time(Duration::from_millis(buy_by - now))
        .unwrap();
    update(&mut chain, STRANGER, "lapse", param("lapse"));
    update(&mut chain, ORGANISER, "cancelDrop", param("cancelDrop"));
    // The `drop` view's `cancellation` after the cancel, as shown in NOTES.md.
    let drop_type = schema
        .get_receive_return_value_schema(CONTRACT, "drop")
        .unwrap();
    let viewed = chain
        .contract_invoke(
            STRANGER,
            Address::Account(STRANGER),
            Energy::from(ENERGY),
            UpdateContractPayload {
                amount: Amount::zero(),
                address: contract,
                receive_name: OwnedReceiveName::new_unchecked(format!("{CONTRACT}.drop")),
                message: param("drop"),
            },
        )
        .unwrap();
    let cancellation = to_json(&drop_type, &viewed.return_value)["cancellation"].clone();
    let expected = cancellation_example();
    if print_only {
        println!(
            "drop.cancellation after cancelDrop:\n{}",
            serde_json::to_string_pretty(&cancellation).unwrap()
        );
    } else {
        assert_eq!(
            cancellation,
            expected,
            "the cancellation example in NOTES.md differs; actual:\n{}",
            serde_json::to_string_pretty(&cancellation).unwrap()
        );
    }

    if print_only {
        for event in &emitted {
            println!(
                "```json event\n{}\n```",
                serde_json::to_string_pretty(event).unwrap()
            );
        }
        return;
    }
    // Events: every example must have been emitted exactly like that.
    for e in examples.iter().filter(|e| e.kind == "event") {
        assert!(
            emitted.contains(&e.json),
            "`json event` example was not emitted; emitted events:\n{}",
            serde_json::to_string_pretty(&emitted).unwrap()
        );
    }
}

/// The module reference of a v1 module is the sha256 of the `.wasm.v1` file
/// (version, length and Wasm bytes), so `shasum -a 256` gives it.
#[test]
fn module_reference_is_the_sha256_of_the_module_file() {
    let bytes = std::fs::read(MODULE_PATH).expect("module exists");
    let mut chain = Chain::new();
    chain.create_account(Account::new(ADMIN, Amount::from_ccd(1_000_000)));
    let deployment = chain
        .module_deploy_v1(SIGNER, ADMIN, module_load_v1(MODULE_PATH).unwrap())
        .unwrap();
    assert_eq!(deployment.module_reference.bytes, sha256(&bytes));
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The plain ```json block in NOTES.md that follows the line starting with
/// "After the example run's `cancelDrop`".
fn cancellation_example() -> Value {
    let notes = std::fs::read_to_string("NOTES.md").expect("NOTES.md exists");
    let after = notes
        .split_once("After the example run's `cancelDrop`")
        .expect("NOTES.md shows the cancellation")
        .1;
    let body = after
        .split_once("```json\n")
        .expect("a json block follows")
        .1
        .split_once("\n```")
        .expect("the block ends")
        .0;
    serde_json::from_str(body).expect("valid JSON")
}
