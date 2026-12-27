#!/usr/bin/env bash
# Exercise an unpacked, already trusted KeepSave review artifact. No running
# service, operator key, or connection to an existing database is required.
set -euo pipefail
umask 077
if [[ $# != 1 || $EUID = 0 ]]; then
  echo "Run as a normal user: PG_BIN=/path/to/pg16/bin bash scripts/test-workload-candidate.sh EXTRACTED_DIR" >&2
  exit 2
fi
repo=$(cd "$(dirname "$0")/.." && pwd)
kit=$(realpath "$1")
pg=$(realpath "${PG_BIN:?Set PG_BIN to the PostgreSQL 16 binary directory}")
python=$(command -v python3)
[[ $("$pg/postgres" --version) == *" 16."* ]] || { echo 'Use PostgreSQL 16' >&2; exit 2; }
[[ -z $(git -C "$repo" status --porcelain -- backend-rust/tests backend/internal/api/openapi/core.json) ]] || {
  echo 'Use the unchanged test files from the candidate commit.' >&2
  exit 2
}
head=$(git -C "$repo" rev-parse HEAD)
"$python" -B -c 'import json,sys
with open(sys.argv[1], encoding="utf-8") as f:
    if json.load(f)["commit"] != sys.argv[2]:
        sys.exit("Check out the same source revision as the archive.")' "$kit/build/manifest.json" "$head"
(cd "$kit" && sha256sum --quiet --check SHA256SUMS)
result=$(mktemp -d "$PWD/keepsave-check.XXXXXXXX")
fixture=$(mktemp -d "${TMPDIR:-/tmp}/ks-rc-check.XXXXXXXX")
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/backend-rust/tests" "$fixture/backend/internal/api/openapi"
cp "$repo"/backend-rust/tests/*.{robot,py} "$fixture/backend-rust/tests/"
cp "$repo/backend/internal/api/openapi/core.json" "$fixture/backend/internal/api/openapi/"
ln -s "$kit/sql" "$fixture/backend-rust/sql"
echo "Private test report  $result"
# The full sweep also needs the checkout's synthetic Go interop peer.
suites=(workload_safety.robot)
if [[ -n "${KEEPSAVE_GO_CRYPTO_REFERENCE:-}" ]]; then
  export KEEPSAVE_GO_CRYPTO_REFERENCE
  KEEPSAVE_GO_CRYPTO_REFERENCE=$(realpath "$KEEPSAVE_GO_CRYPTO_REFERENCE")
  [[ -x "$KEEPSAVE_GO_CRYPTO_REFERENCE" ]] || { echo "Missing crypto test peer" >&2; exit 2; }
  suites=(acceptance.robot auth_parity.robot revocation_parity.robot metadata_parity.robot
    secret_read_parity.robot batch_history_parity.robot secret_write_parity.robot workload_safety.robot)
fi
export PG_BIN="$pg" TMPDIR="$fixture" KEEPSAVE_GO_TEST_BINARY="$kit/bin/keepsave-go"
export KEEPSAVE_RUST_TEST_BINARY="$kit/bin/keepsave-public-api"
unset ROBOT_OPTIONS REBOT_OPTIONS PYTHONOPTIMIZE HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
export NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1
systemd-run --user --scope --quiet -p CPUQuota=200% -p MemoryMax=4G -p MemorySwapMax=0 -p TasksMax=512 \
  timeout --kill-after=10s 600s unshare --user --map-current-user --net --keep-caps /bin/bash -ec '
    ip link set lo up
    cd "$1/backend-rust/tests"
    python=$2
    result=$3
    kit=$4
    shift 4
    "$python" -B -m pip --isolated install --no-cache-dir --no-compile --no-index --no-deps \
      --target "$TMPDIR/sdks/python" "$kit"/sdks/python/*.whl
    PYTHONPATH="$TMPDIR/sdks/python" "$python" -B -c "import keepsave,inspect
from importlib.metadata import version
assert keepsave.__version__ == version(\"keepsave\")
assert \"expected_revision\" in inspect.signature(keepsave.KeepSaveClient.update_secret).parameters
assert callable(keepsave.KeepSaveClient.report_workload_health)"
    "$python" -B -m robot --outputdir "$result" "$@"
  ' review "$fixture" "$python" "$result" "$kit" "${suites[@]}"
