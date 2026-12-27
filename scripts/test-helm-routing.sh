#!/usr/bin/env bash
# Render offline and check the built dashboard's proxy includes. No cluster,
# administrator credentials, image pulls or published ports are required.
set -euo pipefail
: "${1:?Supply the already built frontend image}"
image=$1
root=$(cd "$(dirname "$0")/.." && pwd)
chart=$root/helm/keepsave
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export KUBECONFIG=/dev/null HELM_CONFIG_HOME="$work/config" HELM_DATA_HOME="$work/data" HELM_CACHE_HOME="$work/cache"
render() { helm template review "$chart" --namespace isolated "$@"; }
reject() {
  local expected=$1
  shift
  if render "$@" > /dev/null 2>"$work/error"; then
    echo "Unexpectedly accepted an incomplete upstream configuration" >&2
    exit 1
  fi
  grep -Fq "$expected" "$work/error"
}
check_nginx() {
  docker run --rm --pull=never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --tmpfs /tmp:size=16m --pids-limit 32 \
    --cpus 1 --memory 128m --memory-swap 128m "$@" --entrypoint /bin/sh "$image" -ec '
      nginx -t
      # Limit this isolated probe to one worker even on large build hosts.
      sed -E "s/^worker_processes[[:space:]]+auto;/worker_processes 1;/" /etc/nginx/nginx.conf > /tmp/test.conf
      nginx -c /tmp/test.conf
      for path in /metrics /metrics/internal /api/v1/runner/enroll; do
        result=$(wget -Y off -T 3 -S -O /dev/null "http://127.0.0.1:3000$path" 2>&1 || true)
        if ! printf "%s" "$result" | grep -q "HTTP/1.[01] 404"; then
          echo "Expected a local 404 for $path" >&2
          exit 1
        fi
      done
      nginx -s quit
    '
}
helm lint "$chart"
check_nginx --add-host api:127.0.0.1
reject "redirect requires" --set backend.tls.redirect=true
reject "simple filenames" --set backend.tls.enabled=true,backend.tls.trustedCAConfigMap=fixture-ca
reject "simple filenames" --set backend.tls.enabled=true,backend.tls.trustedCAConfigMap=fixture-ca,backend.tls.certFile=sample.crt
reject "valid TCP port" --set backend.port=0
tls=(--set backend.tls.enabled=true,backend.tls.certFile=sample.crt,backend.tls.keyFile=sample.key)
reject "trustedCAConfigMap" "${tls[@]}"
tls+=(--set backend.tls.trustedCAConfigMap=fixture-ca)
reject "applicationOrigin is required" "${tls[@]}" --set backend.tls.redirect=true
render "${tls[@]}" --set backend.tls.redirect=true,backend.tls.applicationOrigin=https://vault.example.invalid \
  -s templates/deployment-backend.yaml >"$work/backend"
grep -Fq 'value: "https://vault.example.invalid"' "$work/backend"
render --set ingress.enabled=true -s templates/ingress.yaml >"$work/ingress"
grep -Fq 'name: review-frontend' "$work/ingress"
if grep -Fq 'name: review-backend' "$work/ingress"; then exit 1; fi

for scheme in http https; do
  opts=()
  mounts=()
  if [[ $scheme == https ]]; then
    opts=("${tls[@]}")
    mounts=(-v /etc/ssl/certs/ca-certificates.crt:/etc/nginx/keepsave-trust/ca.crt:ro)
  fi
  render "${opts[@]}" --set backend.port=18080 -s templates/frontend-upstream.yaml |
    sed -n '/^  backend.conf: |$/,$ { s/^    //p; }' >"$work/backend.conf"
  chmod 644 "$work/backend.conf"
  grep -Fxq "proxy_pass $scheme://review-backend:18080;" "$work/backend.conf"
  render "${opts[@]}" -s templates/deployment-frontend.yaml >"$work/frontend"
  grep -Fq 'name: review-frontend-upstream' "$work/frontend"
  if [[ $scheme == https ]]; then
    grep -Fxq 'proxy_ssl_verify on;' "$work/backend.conf"
    grep -Fxq 'proxy_ssl_name review-backend.isolated.svc;' "$work/backend.conf"
    grep -Fq 'name: "fixture-ca"' "$work/frontend"
    if grep -q 'sample.key' "$work/frontend"; then exit 1; fi
  fi
  check_nginx --add-host review-backend:127.0.0.1 -v "$work/backend.conf:/etc/nginx/keepsave/backend.conf:ro" "${mounts[@]}"
done
echo 'Compose and Helm proxy configuration checks passed.'
