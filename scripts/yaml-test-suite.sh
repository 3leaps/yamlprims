#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Run the pinned yaml-test-suite (data-2022-01-17) against the Rust reference
# implementation and the pure-Go twin, verifying byte-for-byte parity and
# exact agreement with the committed known-differences pin in both directions.
#
# Optional environment variables:
#   YAML_TEST_SUITE_ARCHIVE  Path to a local copy of the pinned .tar.gz archive
#   YAML_TEST_SUITE_DIR      Path to an extracted local checkout of the pinned commit
#   YAML_TEST_SUITE_JSON_OUT Optional path to write the JSON summary report
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/yamlprims-yts.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

cargo build --locked -p yamlprims --example structcorpus >/dev/null
rust_driver="${CARGO_TARGET_DIR:-$root/target}/debug/examples/structcorpus"
if [ ! -x "$rust_driver" ] && [ -x "${rust_driver}.exe" ]; then
  rust_driver="${rust_driver}.exe"
fi

go_driver="$tmp/structcorpus-driver-go"
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) go_driver="${go_driver}.exe" ;;
esac
GOWORK=off CGO_ENABLED=0 go build -o "$go_driver" ./cmd/structcorpus-driver

# Always compile current TypeScript source cleanly and fail closed if Node/tsc
# are absent so 3-way yaml-test-suite never silently skips TypeScript.
command -v node >/dev/null 2>&1 || { echo "yaml-test-suite: node is required for 3-way check" >&2; exit 1; }
ts_pkg="$root/bindings/typescript"
if [ ! -x "$ts_pkg/node_modules/.bin/tsc" ]; then
  (cd "$ts_pkg" && npm ci --ignore-scripts --no-audit --no-fund --silent)
fi
(cd "$ts_pkg" && rm -rf dist && node_modules/.bin/tsc -p tsconfig.json)

python="${PYTHON:-python3}"
pin="$root/conformance/pins/yaml-test-suite-2022-01-17.json"

args=(
  --pin "$pin"
  --rust-driver "$rust_driver"
  --go-driver "$go_driver"
  --ts-driver "$root/scripts/ts-crosscheck-driver.mjs"
)
if [ -n "${YAML_TEST_SUITE_ARCHIVE:-}" ]; then
  args+=(--archive "$YAML_TEST_SUITE_ARCHIVE")
elif [ -n "${YAML_TEST_SUITE_DIR:-}" ]; then
  args+=(--dir "$YAML_TEST_SUITE_DIR")
fi
if [ -n "${YAML_TEST_SUITE_JSON_OUT:-}" ]; then
  args+=(--json-out "$YAML_TEST_SUITE_JSON_OUT")
fi

"$python" -I -B "$root/conformance/scripts/yaml_test_suite.py" ${args[@]+"${args[@]}"}
