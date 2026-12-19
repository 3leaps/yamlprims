#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Build the Python binding's release wheel for one platform, then install it
# into a fresh environment and run the binding tests and the corpus against
# it. Used by the tag workflow; runs the same way locally.
#
#   build-wheel.sh <target> <out-dir>
#
# On Linux it must run inside the pinned manylinux2014 image for <target>
# (glibc 2.17): it installs the pinned Rust toolchain with the pinned
# rustup-init (config/ci-tools.sha256) and tags the wheel manylinux2014.
# On macOS and Windows it uses the runner's Rust and Python.
# PYTHON names the interpreter (CPython 3.10 or later); the wheel is abi3.
set -euo pipefail

target="${1:?target required}"
out="${2:?output directory required}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "${root}"
toolchain="$(sed -n 's/^rust-version = "\(.*\)"/\1/p' Cargo.toml)"
python="${PYTHON:-python3}"
work="$(mktemp -d "${TMPDIR:-/tmp}/yamlprims-wheel.XXXXXX")"
# BUILD_WHEEL_KEEP=1 keeps the scratch directory for diagnosis.
# shellcheck disable=SC2154
[ "${BUILD_WHEEL_KEEP:-}" = 1 ] || trap 'rc=$?; rm -rf "${work}"; exit "${rc}"' EXIT

case "${target}" in
  x86_64-unknown-linux-gnu | aarch64-unknown-linux-gnu)
    platform=linux
    [ -f /etc/os-release ] && grep -q 'CentOS Linux' /etc/os-release && [ "$(ldd --version | head -1 | awk '{print $NF}')" = 2.17 ] ||
      { echo "build-wheel: Linux wheels build only inside the manylinux2014 image" >&2; exit 1; }
    [ "$(uname -m)" = "${target%%-*}" ] || { echo "build-wheel: host is not ${target}" >&2; exit 1; }
    name="rustup-init-1.29.1-${target}"
    want="$(awk -v n="${name}" '$2 == n { print $1 }' config/ci-tools.sha256)"
    [ -n "${want}" ] || { echo "build-wheel: no pin for ${name}" >&2; exit 1; }
    curl --proto '=https' --tlsv1.2 --fail --silent --show-error --retry 3 --output "${work}/rustup-init" \
      "https://static.rust-lang.org/rustup/archive/1.29.1/${target}/rustup-init"
    got="$(sha256sum "${work}/rustup-init" | cut -c1-64)"
    [ "${got}" = "${want}" ] || { echo "build-wheel: rustup-init checksum ${got} != ${want}" >&2; exit 1; }
    chmod +x "${work}/rustup-init"
    "${work}/rustup-init" -y -q --no-modify-path --profile minimal --default-toolchain "${toolchain}" >/dev/null
    export PATH="${HOME}/.cargo/bin:${PATH}"
    python=/opt/python/cp310-cp310/bin/python
    compat=(--compatibility manylinux2014)
    ;;
  aarch64-apple-darwin | x86_64-pc-windows-msvc | aarch64-pc-windows-msvc)
    platform=native
    export RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN:-${toolchain}}"
    compat=()
    ;;
  *) echo "build-wheel: unsupported target ${target}" >&2; exit 2 ;;
esac
grep -q "^rustc ${toolchain} " <<< "$(rustc --version)" || { echo "build-wheel: rustc is not ${toolchain}" >&2; exit 1; }
[ "$(rustc -vV | awk '/^host:/{print $2}')" = "${target}" ] || { echo "build-wheel: rustc host is not ${target}" >&2; exit 1; }

"${python}" -I -m venv "${work}/build"
build_python="${work}/build/bin/python"
[ -x "${build_python}" ] || build_python="${work}/build/Scripts/python.exe"
"${build_python}" -I -m pip install --quiet --disable-pip-version-check --require-hashes \
  --only-binary :all: -r config/python-build-requirements.txt
# Map the checkout and the tool homes to fixed names: no build-host path in
# the extension.
# Git Bash on Windows spells a drive path as /d/a while rustc sees D:\a or
# D:/a, so on Windows each directory is remapped in both native spellings.
here="$(pwd -P)" cargo_home="${CARGO_HOME:-${HOME}/.cargo}" rustup_home="${RUSTUP_HOME:-${HOME}/.rustup}" home="${HOME}"
rustflags=""
for pair in "${here}=/yamlprims" "${cargo_home}=/cargo" "${rustup_home}=/rustup"; do
  dir="${pair%=*}" to="${pair##*=}"
  if command -v cygpath >/dev/null 2>&1; then
    rustflags+=" --remap-path-prefix=$(cygpath -w "${dir}")=${to} --remap-path-prefix=$(cygpath -m "${dir}")=${to}"
  else
    rustflags+=" --remap-path-prefix=${dir}=${to}"
  fi
done
if command -v cygpath >/dev/null 2>&1; then
  here="$(cygpath -m "${here}")" cargo_home="$(cygpath -m "${cargo_home}")"
  rustup_home="$(cygpath -m "${rustup_home}")" home="$(cygpath -m "${home}")"
fi
# The MSVC linker records the PDB's full path in the DLL; record its name only.
# RUSTFLAGS already holds native paths: Git Bash must not convert it.
case "$(rustc -vV | awk '/^host:/{print $2}')" in *-windows-msvc) rustflags+=" -Clink-arg=/PDBALTPATH:%_PDB%" ;; esac
MSYS2_ENV_CONV_EXCL=RUSTFLAGS RUSTFLAGS="${rustflags}" \
  "${build_python}" -I -m maturin build --release --locked --quiet ${compat[@]+"${compat[@]}"} \
  --manifest-path bindings/python/Cargo.toml --interpreter "${build_python}" --out "${work}/wheels"
wheels=("${work}"/wheels/yamlprims-*.whl)
[ "${#wheels[@]}" -eq 1 ] && [ -f "${wheels[0]}" ] || { echo "build-wheel: expected one wheel" >&2; exit 1; }
wheel="${wheels[0]##*/}"
version="$(tr -d ' \t\r\n' < VERSION)"
case "${target}" in
  x86_64-unknown-linux-gnu)  want="yamlprims-${version}-cp310-abi3-manylinux_2_17_x86_64.manylinux2014_x86_64.whl" ;;
  aarch64-unknown-linux-gnu) want="yamlprims-${version}-cp310-abi3-manylinux_2_17_aarch64.manylinux2014_aarch64.whl" ;;
  aarch64-apple-darwin)      want="yamlprims-${version}-cp310-abi3-macosx_11_0_arm64.whl" ;;
  x86_64-pc-windows-msvc)    want="yamlprims-${version}-cp310-abi3-win_amd64.whl" ;;
  aarch64-pc-windows-msvc)   want="yamlprims-${version}-cp310-abi3-win_arm64.whl" ;;
esac
[ "${wheel}" = "${want}" ] || { echo "build-wheel: built ${wheel}, expected ${want}" >&2; exit 1; }

# The wheel itself, installed alone, must pass the binding tests and the corpus.
"${python}" -I -m venv "${work}/test"
test_python="${work}/test/bin/python"
[ -x "${test_python}" ] || test_python="${work}/test/Scripts/python.exe"
"${test_python}" -I -m pip install --quiet --disable-pip-version-check --no-index --no-deps "${work}/wheels/${wheel}"
tests="${root}/bindings/python/tests"
(cd "${work}" && YAMLPRIMS_VECTORS_FILE="${root}/conformance/vectors/cases.jsonl" \
  "${test_python}" -I -m unittest discover -s "${tests}" -t "${tests}") 2>"${work}/unittest.log" ||
  { cat "${work}/unittest.log" >&2; exit 1; }
! grep -q 'skipped' "${work}/unittest.log" || { echo "build-wheel: tests must not skip" >&2; exit 1; }
"${test_python}" -I scripts/host-path-check.py "${work}/wheels/${wheel}" \
  "${here}" "${cargo_home}" "${rustup_home}" "${home}" ||
  { echo "build-wheel: the wheel embeds a build-host path" >&2; exit 1; }
mkdir -p "${out}"
cp "${work}/wheels/${wheel}" "${out}/"
[ -s "${out}/${wheel}" ] || { echo "build-wheel: missing output ${out}/${wheel}" >&2; exit 1; }
echo "[ok] ${wheel} (${platform})"
