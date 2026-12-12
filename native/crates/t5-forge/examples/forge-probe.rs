//! Reads one JSON string per line and prints what each t5-forge helper makes of it, for
//! `contract-test/forge-parity.ts`.

use std::io::BufRead;

use serde_json::{Value, json};
use t5_forge::remote;

fn main() {
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(Value::String(input)) = serde_json::from_str::<Value>(&line) else {
            println!("null");
            continue;
        };
        let host = remote::parse_git_remote_host(&input)
            .map(|host| json!({ "remoteUrl": host.remote_url, "host": host.host, "hostname": host.hostname }));
        let repository = |keep| {
            remote::parse_git_remote_repository(&input, keep)
                .map(|(host, path)| json!({ "host": host, "path": path }))
        };
        println!(
            "{}",
            json!({
                "canonicalPath": remote::canonical_repository_path(&input),
                "repository": repository(false),
                "repositoryKeepGit": repository(true),
                "normalized": remote::normalize_git_remote_url(&input),
                "withoutCredentials": remote::without_remote_url_credentials(&input),
                "userlessScpHost": remote::userless_scp_remote_host(&input),
                "isSsh": remote::is_ssh_remote_url(&input),
                "host": host,
                "repositoryPath": remote::repository_path_from_remote_url(&input),
                "recognized": t5_forge::recognize_remote(&input),
                "key": t5_forge::repository_key_from_remote(&input),
                "publicHost": t5_forge::find_by_public_host(&input),
            })
        );
    }
}
