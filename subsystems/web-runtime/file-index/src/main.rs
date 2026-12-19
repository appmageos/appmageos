use appmage_file_index::server::{Options, client, run, runtime_dir};
use std::path::PathBuf;

const USAGE: &str = "usage: appmage-file-index [--config PATH] [--socket PATH] [--root DIR]... | [--socket PATH] --client JSON
  --config PATH  configuration written by the session server (default $XDG_RUNTIME_DIR/appmage-file-index.json)
  --socket PATH  where to listen (default $XDG_RUNTIME_DIR/appmage-file-index.sock)
  --root DIR     index DIR with the default rules, without a configuration file (by hand)
  --client JSON  send one request to a running index and print the reply";

fn main() {
    let mut args = std::env::args().skip(1);
    let mut config: Option<PathBuf> = None;
    let mut socket: Option<PathBuf> = None;
    let mut roots = Vec::new();
    let mut request: Option<String> = None;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--config" => config = args.next().map(PathBuf::from),
            "--socket" => socket = args.next().map(PathBuf::from),
            "--root" => roots.extend(args.next().map(PathBuf::from)),
            "--client" => request = args.next(),
            "-h" | "--help" => {
                println!("{USAGE}");
                return;
            }
            other => {
                eprintln!("appmage-file-index: unknown argument {other}\n{USAGE}");
                std::process::exit(2);
            }
        }
    }
    let socket = socket.unwrap_or_else(|| runtime_dir().join("appmage-file-index.sock"));
    if let Some(req) = request {
        std::process::exit(client(&socket, &req));
    }
    let config = if roots.is_empty() { Some(config.unwrap_or_else(|| runtime_dir().join("appmage-file-index.json"))) } else { config };
    std::process::exit(run(Options { config, socket, roots }));
}
