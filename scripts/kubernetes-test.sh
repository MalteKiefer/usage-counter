#!/usr/bin/env bash
# Test only a new single node kind cluster. Never use a developer's Kubernetes context.
set -euo pipefail

app=${1:-usage-counter:ci}
database=${2:-usage-counter-db:ci}
[[ "$app" =~ ^[a-z0-9._/-]+:[a-zA-Z0-9._-]+$ && "$database" =~ ^[a-z0-9._/-]+:[a-zA-Z0-9._-]+$ ]]
chart=charts/usage-counter
scratch="$(mktemp -d)"
export KUBECONFIG="$scratch/kubeconfig"
cluster="uc-test-$(openssl rand -hex 5)"

helm lint --strict "$chart"
helm lint --strict "$chart" -f "$chart/values-production.yaml"
helm template uc "$chart" -f "$chart/values-production.yaml" > "$scratch/production.yaml"
for resource in Cluster HorizontalPodAutoscaler PodDisruptionBudget NetworkPolicy Certificate Gateway HTTPRoute CronJob PodMonitor; do
  grep -Fx "kind: $resource" "$scratch/production.yaml"
done
if helm template uc "$chart" --set gateway.enabled=true > /dev/null 2>"$scratch/rejected"; then
  echo 'An unauthenticated Gateway must be rejected.' >&2
  exit 1
fi
grep -Eiq 'auth|sso' "$scratch/rejected"
helm template uc "$chart" --set scheduler.replicas=0 > "$scratch/isolated.yaml"
grep -Fxq '  replicas: 0' "$scratch/isolated.yaml"
helm package "$chart" -d "$scratch"

echo "Using isolated cluster $cluster and $KUBECONFIG"
kind create cluster --name "$cluster" --wait 120s --kubeconfig "$KUBECONFIG" \
  --image kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5
test "$(kubectl config current-context)" = "kind-$cluster"
diagnostics() {
  kubectl get deployment,pod,job,pvc -o wide
  kubectl get events --field-selector type=Warning -o custom-columns=TYPE:.reason,OBJECT:.involvedObject.name
}
trap diagnostics ERR
kind load docker-image --name "$cluster" "$app" "$database"

# All credentials and volumes belong exclusively to this synthetic installation.
openssl rand -hex 32 | tr -d '\n' | kubectl create secret generic uc-db --from-file=password=/dev/stdin
openssl rand 32 | kubectl create secret generic uc-vault --from-file=vault-key=/dev/stdin
openssl rand -hex 32 | tr -d '\n' | kubectl create secret generic uc-backup --from-file=RESTIC_PASSWORD=/dev/stdin \
  --from-literal=RESTIC_REPOSITORY=/restic --from-literal=AWS_ACCESS_KEY_ID=unused --from-literal=AWS_SECRET_ACCESS_KEY=unused
sed "s|image: usage-counter-db:ci|image: $database|" scripts/kubernetes-ci-db.yaml | kubectl create -f -
kubectl rollout status deployment/uc-db --timeout=120s

# One node is sufficient for shared ReadWriteOnce claims in this test only.
helm install uc "$scratch"/usage-counter-*.tgz --timeout 4m --wait \
  --set "image.repository=${app%:*},image.pullPolicy=Never" --set-string "image.tag=${app##*:}" \
  --set database.host=uc-db,database.secretName=uc-db,database.sslMode=disable \
  --set 'storage.vaultSecretName=uc-vault,storage.accessModes[0]=ReadWriteOnce' \
  --set 'ocr.enabled=true,ocr.accessModes[0]=ReadWriteOnce' \
  --set backup.enabled=true,backup.external=true,backup.secretName=uc-backup,backup.localClaim=uc-restic \
  --set backup.suspend=true --set monitoring.enabled=true
for component in web scheduler ocr; do
  kubectl rollout status "deployment/uc-$component" --timeout=120s
done
for component in web scheduler; do
  test "$(kubectl get deployment "uc-$component" -o jsonpath='{.status.readyReplicas}')" = 2
done

# Prove the worker cannot make a database connection even though the same endpoint is reachable from web.
db_ip=$(kubectl get pod -l app=uc-db -o jsonpath='{.items[0].status.podIP}')
for component in web ocr; do
  kubectl exec -i "deployment/uc-$component" -- python - "$db_ip" "$component" <<'PY'
import socket, sys
with socket.socket() as sock:
    sock.settimeout(3)
    assert (sock.connect_ex((sys.argv[1], 5432)) == 0) == (sys.argv[2] == "web")
PY
done

# Reuse the PDF and scanned contract fixtures. All HTTP traffic stays on loopback.
: > "$scratch/forward"
kubectl port-forward --address 127.0.0.1 service/uc-web :3001 > "$scratch/forward" &
forward=$!
trap 'kill "$forward" 2>/dev/null || true' EXIT
for _ in {1..30}; do
  port=$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9]*\) .*/\1/p' "$scratch/forward")
  if [[ -n "$port" ]]; then break; fi
  sleep 1
done
test -n "$port"
OCR_TEST_ORIGIN="http://127.0.0.1:$port" node scripts/check-contract-ocr.js --native
kill "$forward"
wait "$forward" || true
trap - EXIT

# Check each replica independently, including shared data and metrics.
web_pods=$(kubectl get pods -l app.kubernetes.io/component=web -o name)
test "$(echo "$web_pods" | grep -c '^pod/')" = 2
for pod in $web_pods; do
  kubectl exec -i "$pod" -- python - <<'PY'
import json, os, urllib.request
assert os.environ["SCHEDULER_ENABLED"] == "false" and os.environ["WEB_HA_ENABLED"] == "true"
with urllib.request.urlopen("http://127.0.0.1:3001/api/objects", timeout=5) as response:
    assert any(o["name"] == "Synthetic contract OCR" for o in json.load(response))
with urllib.request.urlopen("http://127.0.0.1:9090/metrics", timeout=5) as response:
    assert b"usage_http_requests_total" in response.read()
PY
done

# A single session holds the scheduler lease. A rolling replacement must elect a new owner.
sql() {
  kubectl exec deployment/uc-db -- psql -X -U postgres -d "${2:-usage}" -v ON_ERROR_STOP=1 -Atqc "$1"
}
leader() {
  local pid
  for _ in {1..30}; do
    pid=$(sql "SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted
      AND classid=610003 AND objid=current_schema()::regnamespace::oid AND objsubid=2
      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")
    if [[ "$pid" =~ ^[0-9]+$ && "$pid" != "${1:-}" ]]; then echo "$pid"; return; fi
    sleep 2
  done
  return 1
}
first=$(leader)
kubectl rollout restart deployment/uc-scheduler
kubectl rollout status deployment/uc-scheduler --timeout=150s
leader "$first" > /dev/null

# Initialize only the brand new local repository, then use the installed CronJob as shipped.
kubectl create job uc-backup-test --from=cronjob/uc-backup --dry-run=client -o json |
  jq '.spec.template.spec |= (.initContainers += [(.containers[0] |
    .name="init-local" | .command=["restic","--no-cache","init"] | .args=[])])' |
  kubectl create -f -
kubectl wait --for=condition=complete job/uc-backup-test --timeout=180s

# Restore the encrypted snapshot into a second empty database and verify the actual fixture.
kubectl exec deployment/uc-db -- createdb -U postgres --owner usage uc_recovery
restore=$(cat <<'SH'
set -eu -o pipefail
test "$RESTIC_REPOSITORY" = /restic
restic --no-cache check --read-data
restic --no-cache dump --tag usage-config latest /usage-config.tar |
  python -c 'import sys,tarfile; assert {"vault-key","config/runtime.json","config/password"} <= set(tarfile.open(fileobj=sys.stdin.buffer,mode="r|").getnames())'
restic --no-cache dump --tag usage-external-index latest /usage-external.json |
  python -c 'import json,sys; index=json.load(sys.stdin); assert index["stable"] and not index["failed"]'
restic --no-cache dump --tag usage-postgresql latest /usage-postgresql.dump |
  pg_restore --no-password --exit-on-error \
    --host="$POSTGRES_HOST" --username="$POSTGRES_USER" --dbname=uc_recovery --no-owner --no-acl
SH
)
kubectl create job uc-restore-test --from=cronjob/uc-backup --dry-run=client -o json |
  jq --arg restore "$restore" '.spec.template.spec.containers[0] |= (
    .command=["sh","-c",$restore] | .args=[] |
    .env += [{name:"PGPASSWORD",valueFrom:{secretKeyRef:{name:"uc-db",key:"password"}}}])' |
  kubectl create -f -
kubectl wait --for=condition=complete job/uc-restore-test --timeout=180s
test "$(sql "SELECT count(*) FROM objects WHERE name='Synthetic contract OCR'" uc_recovery)" = 1
test "$(sql 'SELECT count(*) FROM contract_documents' uc_recovery)" = 1
echo 'Verified replicated access, scheduler handoff, OCR isolation and isolated PostgreSQL recovery.'

# A changed runtime config must roll the workloads, including the offline PID 1 worker.
helm upgrade uc "$scratch"/usage-counter-*.tgz --reuse-values --wait --timeout 150s \
  --set-string 'allowedHosts[0]=internal.example.test'
kubectl rollout status deployment/uc-ocr --timeout=60s
test "$(sql "SELECT count(*) FROM objects WHERE name='Synthetic contract OCR'")" = 1
