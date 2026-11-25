// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

//! Integration tests for the `fairseat_drops` contract. They load
//! `concordium-out/module.wasm.v1`, so run them with `cargo concordium test`.

mod cancel_refunds;
mod cis4;
mod common;
mod create_drop;
mod draw;
mod energy;
mod hash_scope;
mod lapse;
mod reservations;
mod reveal_deadline;
mod schema_examples;
mod tickets;
