#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# The TypeScript package outside Node: it must load, and agree with Node on
# every shared conformance vector case, in
#
# 1. a headless Chrome page under `default-src 'none'; script-src 'self'`
#    (no 'unsafe-eval', no 'wasm-unsafe-eval'), and on a second page that
#    adds only 'wasm-unsafe-eval';
# 2. the workerd runtime (pinned release, ES module worker) with Node.js
#    compatibility turned off (`no_nodejs_compat`; the pinned compatibility
#    date otherwise implies it and provides node:fs).
#
# Each environment proves it enforces its policy on every run, in a document
# or worker that never loads yamlprims (so the package cannot change that
# evidence): a probe page per policy, and a probe worker. Negative controls
# must be refused for the expected reason: on the probe pages, EvalError and
# CompileError each with exactly one securitypolicyviolation for script-src
# naming 'eval' or 'wasm-eval'; in the probe worker, the isolate's own errors
# for code generation, and a missing node:fs. Positive controls must succeed:
# a dependency-free module loads everywhere, and WebAssembly compiles on the
# 'wasm-unsafe-eval' probe page. The package runs separately, in a package
# page per policy (it must cause no violation at all) and a package worker,
# and must agree with Node on every vector case. Any control or report with
# the wrong result fails the gate (bindings/typescript/runtime-gate/check.mjs).
#
# Inputs reach every runtime as a generated ES module and results leave the
# pages through the DOM (dumped by headless Chrome, one fresh browser profile
# per document). The violation evidence does not rely on the DOM, which page
# script (the package included) can rewrite: each policy also names
# report-uri /csp-report (a reporting directive that relaxes nothing), and
# the reports Chrome itself sends there must be exactly the probes' on a
# probe page, and only the page's own end-of-run canary on a package page
# (bindings/typescript/runtime-gate/reports.mjs).
#
# Environment:
#   RUNTIME_GATE_TARBALL      use this packed package instead of building one
#   CHROME_BIN                the Chrome binary (default: found on this host)
#   RUNTIME_GATE_SKIP_BROWSER=1  skip the browser pages (reported loudly)
#   RUNTIME_GATE_CACHE        where the verified workerd binary is kept
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
python="${PYTHON:-python3}"
pkg="${root}/bindings/typescript"
assets="${pkg}/runtime-gate"
pins="${root}/config/ci-tools.sha256"
workerd_version="1.20261123.1"
compat_date="2026-11-20"
work="$(mktemp -d "${TMPDIR:-/tmp}/yamlprims-rtgate.XXXXXX")"
server_pid=""
workerd_pid=""
cleanup() {
  # wait reaps each child, so the shell prints no job-termination notice.
  [ -z "${server_pid}" ] || { kill "${server_pid}" 2>/dev/null; wait "${server_pid}" 2>/dev/null; } || true
  [ -z "${workerd_pid}" ] || { kill "${workerd_pid}" 2>/dev/null; wait "${workerd_pid}" 2>/dev/null; } || true
  rm -rf "${work}"
}
trap cleanup EXIT
if [ -n "${RUNTIME_GATE_TARBALL:-}" ]; then
  case "${RUNTIME_GATE_TARBALL}" in
    /*) tarball="${RUNTIME_GATE_TARBALL}" ;;
    *) tarball="$(pwd)/${RUNTIME_GATE_TARBALL}" ;;
  esac
fi
cd "${root}"

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -c1-64; else shasum -a 256 "$1" | cut -c1-64; fi
}
pinned() {
  local name="$1" want
  want="$(awk -v n="${name}" '$2 == n { print $1 }' "${pins}")"
  [ -n "${want}" ] || { echo "ts-runtime-gate: no pin for ${name} in config/ci-tools.sha256" >&2; exit 1; }
  printf '%s' "${want}"
}

# The package: a given tarball, or built and packed cleanly like ts-check.
if [ -n "${RUNTIME_GATE_TARBALL:-}" ]; then
  :
else
  (cd "${pkg}" && npm ci --ignore-scripts --no-audit --no-fund --silent && rm -rf dist && node_modules/.bin/tsc -p tsconfig.json)
  tarball="$(cd "${pkg}" && npm pack --silent --pack-destination "${work}")"
  tarball="${work}/${tarball##*/}"
fi
[ -f "${tarball}" ] || { echo "ts-runtime-gate: no package tarball at ${tarball}" >&2; exit 1; }

# A consumer with the installed package, the shared assets and the vector corpus
# as an ES module; Node's lines are the reference.
consumer="${work}/consumer"
mkdir -p "${consumer}"
printf '{"name":"consumer","private":true,"type":"module"}\n' > "${consumer}/package.json"
(cd "${consumer}" && npm install --offline --ignore-scripts --no-audit --no-fund --silent "${tarball}")
dist="${consumer}/node_modules/@3leaps/yamlprims/dist"
"${python}" -I - "${root}/conformance/vectors/cases.jsonl" "${consumer}/cases.mjs" "${work}/expected.ids" <<'PY'
import json, pathlib, sys
src = pathlib.Path(sys.argv[1])
cases = []
ids = []
for raw in src.read_text(encoding="utf-8").splitlines():
    if not raw.strip():
        continue
    row = json.loads(raw)
    cases.append(row)
    ids.append(row["id"])
pathlib.Path(sys.argv[2]).write_text("export default " + json.dumps(cases) + ";\n", encoding="utf-8")
pathlib.Path(sys.argv[3]).write_text("\n".join(ids) + "\n", encoding="utf-8")
PY
cp "${assets}/corpus-lines.mjs" "${consumer}/"
cat > "${consumer}/node-lines.mjs" <<'JS'
import * as yamlprims from "@3leaps/yamlprims";
import cases from "./cases.mjs";
import { corpusLines } from "./corpus-lines.mjs";
console.log(corpusLines(yamlprims, cases).join("\n"));
JS
(cd "${consumer}" && node node-lines.mjs) > "${work}/node.lines"
cut -d" " -f1 "${work}/node.lines" > "${work}/node.ids"
cmp -s "${work}/expected.ids" "${work}/node.ids" || {
  echo "ts-runtime-gate: the corpus lines do not cover every case of cases.jsonl in order" >&2
  exit 1
}
count="$(wc -l < "${work}/expected.ids" | tr -d ' ')"
echo "ts-runtime-gate: reference Node lines ready (${count} cases)" >&2

# The checker itself, on synthetic reports (with or without a browser).
node "${assets}/selftest.mjs" "${assets}/check.mjs" "${work}/node.lines" "${work}"

# The files every runtime loads: the package's built modules under
# yamlprims/, the corpus, the shared helpers and the controls.
site="${work}/site"
mkdir -p "${site}/yamlprims"
cp -R "${dist}/." "${site}/yamlprims/"
cp "${consumer}/cases.mjs" "${assets}/corpus-lines.mjs" "${assets}/trivial.mjs" "${site}/"

# 1. Browser pages.
find_chrome() {
  if [ -n "${CHROME_BIN:-}" ]; then printf '%s' "${CHROME_BIN}"; return; fi
  local mac="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" c
  [ -x "${mac}" ] && { printf '%s' "${mac}"; return; }
  for c in google-chrome google-chrome-stable chromium chromium-browser; do
    command -v "${c}" >/dev/null 2>&1 && { command -v "${c}"; return; }
  done
}
if [ "${RUNTIME_GATE_SKIP_BROWSER:-}" = "1" ]; then
  echo "ts-runtime-gate: WARNING: RUNTIME_GATE_SKIP_BROWSER=1; the strict-CSP browser pages were NOT run" >&2
else
  chrome="$(find_chrome || true)"
  if [ -z "${chrome}" ]; then
    echo "ts-runtime-gate: no Chrome found (set CHROME_BIN, or RUNTIME_GATE_SKIP_BROWSER=1 to skip the pages)" >&2
    exit 1
  fi
  cp "${assets}/index.html" "${assets}/page.mjs" "${assets}/probe.html" "${assets}/probe.mjs" "${assets}/probe-lib.mjs" "${site}/"
  : > "${work}/csp-reports.ndjson"
  node "${assets}/server.mjs" "${site}" "${work}/csp-reports.ndjson" > "${work}/server.out" 2>&1 &
  server_pid=$!
  port=""
  for _ in $(seq 1 100); do
    port="$(sed -n 's/^port \([0-9][0-9]*\)$/\1/p' "${work}/server.out")"
    [ -n "${port}" ] && break
    sleep 0.1
  done
  [ -n "${port}" ] || { echo "ts-runtime-gate: the page server did not start" >&2; cat "${work}/server.out" >&2; exit 1; }
  sandbox=()
  # GitHub's Linux runners cannot start Chrome's sandbox (unprivileged user
  # namespaces are restricted). The sandbox does not take part in CSP.
  [ "$(uname -s)" = "Linux" ] && sandbox=(--no-sandbox)
  # Four documents, each in its own browser run and fresh profile: the probe
  # page and the package page under each policy.
  for doc in strict-probe:probe.html strict-page: wasm-probe:probe.html wasm-page:; do
    kind="${doc%%:*}"
    path="${kind%%-*}/${doc#*:}"
    "${chrome}" --headless=new --disable-gpu --no-first-run --no-default-browser-check --disable-extensions \
      ${sandbox[@]+"${sandbox[@]}"} --user-data-dir="${work}/chrome-${kind}" --virtual-time-budget=60000 \
      --dump-dom "http://127.0.0.1:${port}/${path}" > "${work}/${kind}.html" 2>"${work}/${kind}.chrome.log" ||
      { echo "ts-runtime-gate: Chrome failed on ${path}" >&2; tail -20 "${work}/${kind}.chrome.log" >&2; exit 1; }
    "${python}" -I - "${work}/${kind}.html" "${work}/${kind}.json" <<'PY' ||
import html, re, sys
dom = open(sys.argv[1], encoding="utf-8").read()
m = re.search(r'<pre id="result">(.*?)</pre>', dom, re.S)
if not m or m.group(1) == "pending":
    sys.exit("the page wrote no report")
open(sys.argv[2], "w", encoding="utf-8").write(html.unescape(m.group(1)))
PY
      { echo "ts-runtime-gate: no report from ${path}" >&2; exit 1; }
    node "${assets}/check.mjs" "${kind}" "${work}/${kind}.json" "${work}/node.lines"
    node "${assets}/reports.mjs" "${kind}" "${work}/csp-reports.ndjson"
  done
  echo "ts-runtime-gate: browser $("${chrome}" --version 2>/dev/null | head -1)" >&2
fi

# 2. workerd: the pinned release for this host, checked against both pins
# (the downloaded .gz and the binary inside it) before it runs.
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 ;;
  Linux-x86_64) platform=linux-64 ;;
  Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
  *) echo "ts-runtime-gate: no pinned workerd for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
cache="${RUNTIME_GATE_CACHE:-${XDG_CACHE_HOME:-${HOME}/.cache}/yamlprims}"
workerd="${cache}/workerd-${workerd_version}-${platform}"
want_bin="$(pinned "workerd-${workerd_version}-${platform}")"
if [ ! -f "${workerd}" ] || [ "$(sha256 "${workerd}")" != "${want_bin}" ]; then
  mkdir -p "${cache}"
  gz="${work}/workerd-${platform}.gz"
  curl -sSfL --retry 3 -o "${gz}" "https://github.com/cloudflare/workerd/releases/download/v${workerd_version}/workerd-${platform}.gz"
  [ "$(sha256 "${gz}")" = "$(pinned "workerd-${workerd_version}-${platform}.gz")" ] ||
    { echo "ts-runtime-gate: workerd-${platform}.gz does not match its pin" >&2; exit 1; }
  gunzip -c "${gz}" > "${work}/workerd.bin"
  [ "$(sha256 "${work}/workerd.bin")" = "${want_bin}" ] ||
    { echo "ts-runtime-gate: the workerd binary does not match its pin" >&2; exit 1; }
  chmod +x "${work}/workerd.bin"
  mv "${work}/workerd.bin" "${workerd}"
fi
[ "$(sha256 "${workerd}")" = "${want_bin}" ] || { echo "ts-runtime-gate: cached workerd does not match its pin" >&2; exit 1; }

# Two workers under the same configuration, each on its own socket: the
# probe worker (no yamlprims module at all) and the package worker.
wdir="${work}/worker"
cp -R "${site}" "${wdir}"
cp "${assets}/probe-worker.mjs" "${assets}/package-worker.mjs" "${assets}/probe-lib.mjs" "${wdir}/"
free_port() { node -e 'const s=require("node:net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
probe_port="$(free_port)"
package_port="$(free_port)"
# shellcheck disable=SC2016
node -e '
const fs = require("node:fs"), path = require("node:path");
const [dir, probePort, packagePort, date] = process.argv.slice(1);
function walkJs(base, rel = "") {
  const out = [];
  for (const ent of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...walkJs(base, next));
    else if (ent.isFile() && ent.name.endsWith(".js")) out.push(`yamlprims/${next}`);
  }
  return out.sort();
}
const pkgMods = ["package-worker.mjs", "corpus-lines.mjs", "trivial.mjs", "cases.mjs",
  ...walkJs(path.join(dir, "yamlprims"))];
const probeMods = ["probe-worker.mjs", "probe-lib.mjs", "trivial.mjs"];
const list = (mods) => mods.map((m) => `    (name = "${m}", esModule = embed "${m}")`).join(",\n");
const worker = (id, mods) => `const ${id} :Workerd.Worker = (
  modules = [
${list(mods)}
  ],
  compatibilityDate = "${date}",
  compatibilityFlags = [ "no_nodejs_compat" ],
);
`;
fs.writeFileSync(path.join(dir, "config.capnp"), `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [ (name = "probe", worker = .probe), (name = "package", worker = .package) ],
  sockets = [
    (name = "probe", address = "127.0.0.1:${probePort}", http = (), service = "probe"),
    (name = "package", address = "127.0.0.1:${packagePort}", http = (), service = "package"),
  ],
);

${worker("probe", probeMods)}
${worker("package", pkgMods)}`);
' "${wdir}" "${probe_port}" "${package_port}" "${compat_date}"
"${workerd}" serve "${wdir}/config.capnp" > "${work}/workerd.log" 2>&1 &
workerd_pid=$!
for which in probe:"${probe_port}" package:"${package_port}"; do
  name="${which%%:*}"
  ok=""
  for _ in $(seq 1 100); do
    if curl -sSf -o "${work}/workerd-${name}.json" "http://127.0.0.1:${which#*:}/" 2>/dev/null; then ok=1; break; fi
    kill -0 "${workerd_pid}" 2>/dev/null || break
    sleep 0.2
  done
  [ -n "${ok}" ] || { echo "ts-runtime-gate: no answer from the workerd ${name} worker" >&2; tail -20 "${work}/workerd.log" >&2; exit 1; }
  node "${assets}/check.mjs" "workerd-${name}" "${work}/workerd-${name}.json" "${work}/node.lines"
done
echo "ts-runtime-gate: workerd ${workerd_version} ($("${workerd}" --version 2>/dev/null | head -1)), compatibility date ${compat_date}" >&2
echo "[ok] ts-runtime-gate"
