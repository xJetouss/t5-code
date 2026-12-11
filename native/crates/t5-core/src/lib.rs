//! T5 Code's core in Rust (phase 0 of `native/PLAN.md`). It starts with the parts the TypeScript
//! server most often waits on: the model lists of custom providers and the local model servers
//! behind them. Later phases add settings, sessions, Git, terminal and the WebSocket server.

pub mod local_services;
pub mod models;
pub mod provider_check;
