#!/usr/bin/env bash
# Run from codex-rs. Cargo resolves the entire workspace, even though the CLI
# uses the packaged code-mode host and never links V8. Supply the exact locked
# crate without recursively fetching the Chromium and V8 submodules.
set -euo pipefail

url=https://github.com/openai-oss-forks/rusty_v8.git
rev=$(awk -F'[#"]' -v url="$url" 'index($0, "git+" url "?rev=") {print $3}' Cargo.lock)
[[ "$rev" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected one locked rusty_v8 revision" >&2; exit 1; }

crate="$RUNNER_TEMP/vendor/v8"
git init -q "$crate"
git -C "$crate" fetch --depth=1 --no-tags "$url" "$rev"
git -C "$crate" checkout -q --detach "$rev"
echo '{"files":{},"package":null}' > "$crate/.cargo-checksum.json"
cat > "$RUNNER_TEMP/v8.toml" <<EOF
[source.rusty-v8]
git = "$url"
rev = "$rev"
replace-with = "local-v8"
[source.local-v8]
directory = "$RUNNER_TEMP/vendor"
EOF
