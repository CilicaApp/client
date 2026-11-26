//! `cilica-task-runner`, started by the Cilica server (docs/proposals/server-plan.md §12).
//!
//!   cilica-task-runner run      Read one job from standard input, run it, write the outcome
//!   cilica-task-runner keygen   Print a new runner identity for the server to seal and publish
//!   cilica-task-runner version  Print the version and job protocol, for the server's health check
//!
//! Each line on standard output is one JSON object. Standard error carries codes only.

use std::process::ExitCode;

use cilica_runner::{PROTOCOL, TaskRunner, keygen};
use tokio::io::AsyncReadExt;

/// The largest job accepted on standard input.
const MAX_JOB_BYTES: u64 = 4 * 1024 * 1024;

#[tokio::main]
async fn main() -> ExitCode {
    let command = std::env::args().nth(1).unwrap_or_default();
    match command.as_str() {
        "run" => {
            // One job in, one outcome out
            let mut job = Vec::new();
            if tokio::io::stdin().take(MAX_JOB_BYTES).read_to_end(&mut job).await.is_err() {
                eprintln!("error: could not read the job");
                return ExitCode::from(2);
            }
            let output = TaskRunner::new().run(&job).await;
            println!("{}", serde_json::to_string(&output).expect("the outcome always serialises"));
            ExitCode::SUCCESS
        }
        "keygen" => {
            println!("{}", keygen());
            ExitCode::SUCCESS
        }
        "version" => {
            println!("{}", serde_json::json!({ "version": env!("CARGO_PKG_VERSION"), "protocol": PROTOCOL }));
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("usage: cilica-task-runner run | keygen | version");
            ExitCode::from(64)
        }
    }
}
