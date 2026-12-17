#!/usr/bin/env bash
# Install an isolated, three worker cluster. Prove a real PostgreSQL switchover.
set -euo pipefail

app=${1:-usage-counter:ci}
[[ "$app" =~ ^[a-z0-9._/-]+:[a-zA-Z0-9._-]+$ ]]
scratch=$(mktemp -d)
export KUBECONFIG="$scratch/kubeconfig"
cluster="uc-ha-$(openssl rand -hex 5)"
echo "Using isolated cluster $cluster and $KUBECONFIG"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    platform=linux_x86_64
    cli_sha=b2da505c3d06dc0bf6149fa69bc20aca96ec4ad2c6a8c53bbc7c0ba110ce3fe3
    ;;
  Darwin-arm64)
    platform=darwin_arm64
    cli_sha=c8ba9908f561d67ae8ff7eba541fcdf513282154ceefb3439f62356f67955440
    ;;
  *) exit 1 ;;
esac
url=https://github.com/cloudnative-pg/cloudnative-pg/releases/download/v1.31.0
curl -fsSL --retry 3 "$url/cnpg-1.31.0.yaml" -o "$scratch/operator.yaml"
echo "8c21ba315125dc9b32f7c7e91dd25afd417b13865d5d4b1fd924b3387a404520  $scratch/operator.yaml" | shasum -a 256 -c -
curl -fsSL --retry 3 "$url/kubectl-cnpg_1.31.0_$platform.tar.gz" -o "$scratch/cli.tar.gz"
echo "$cli_sha  $scratch/cli.tar.gz" | shasum -a 256 -c -
tar -xzf "$scratch/cli.tar.gz" -C "$scratch" kubectl-cnpg
kind create cluster --name "$cluster" --wait 120s --kubeconfig "$KUBECONFIG" \
  --image kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5 --config=- <<'CONFIG'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
  - role: worker
  - role: worker
  - role: worker
CONFIG
test "$(kubectl config current-context)" = "kind-$cluster"
diagnostics() {
  kubectl get pods,clusters.postgresql.cnpg.io -o wide
  kubectl get events --field-selector type=Warning -o custom-columns=TYPE:.reason,OBJECT:.involvedObject.name | tail -15
}
trap diagnostics ERR
sed 's|image: ghcr.io/cloudnative-pg/cloudnative-pg:1.31.0$|image: ghcr.io/cloudnative-pg/cloudnative-pg:1.31.0@sha256:6ed63fb1eabc68487e1abdc5ca70973ccb8caced885f887a8953f0260ca9293e|' "$scratch/operator.yaml" |
  kubectl apply --server-side -f - > /dev/null
kubectl rollout status -n cnpg-system deployment/cnpg-controller-manager --timeout=180s
kind load docker-image --name "$cluster" "$app"
openssl rand 32 | kubectl create secret generic ha-vault --from-file=vault-key=/dev/stdin
# kind's local storage is node bound. Use a single application replica for this database test.
helm install ha charts/usage-counter --set "image.repository=${app%:*},image.pullPolicy=Never" \
  --set-string "image.tag=${app##*:}" --set web.replicas=1,scheduler.replicas=1 \
  --set 'storage.accessModes[0]=ReadWriteOnce' --set database.cluster.enabled=true,database.sslMode=verify-full
kubectl wait --for=condition=Ready cluster.postgresql.cnpg.io/ha-pg --timeout=360s
kubectl rollout status deployment/ha-web --timeout=180s
kubectl rollout status deployment/ha-scheduler --timeout=180s
test "$(kubectl get pod -l cnpg.io/cluster=ha-pg,cnpg.io/podRole=instance -o json | jq '[.items[].spec.nodeName] | unique | length')" = 3
primary() { kubectl get cluster.postgresql.cnpg.io ha-pg -o jsonpath='{.status.currentPrimary}'; }
first=$(primary)
test -n "$first"
replica=$(kubectl get pod -l cnpg.io/cluster=ha-pg,cnpg.io/podRole=instance -o json | jq -r --arg old "$first" '[.items[].metadata.name | select(. != $old)][0]')
kubectl exec -i deployment/ha-web -- python - <<'PY'
import os
from backend.db import connect, database_url
with connect(database_url(os.environ)) as db:
    assert db.execute("SHOW synchronous_standby_names").fetchone()[0]
    db.execute("INSERT INTO objects (name,time_zone) VALUES ('switchover','UTC')")
PY
"$scratch/kubectl-cnpg" promote ha-pg "$replica"
for _ in {1..90}; do
  if [[ $(primary) == "$replica" ]]; then break; fi
  sleep 2
done
test "$(primary)" = "$replica"
kubectl wait --for=condition=Ready cluster.postgresql.cnpg.io/ha-pg --timeout=180s
kubectl rollout status deployment/ha-web --timeout=120s
kubectl exec -i deployment/ha-web -- python - <<'PY'
import json, os, urllib.request
from backend.db import connect, database_url
with urllib.request.urlopen("http://127.0.0.1:3001/api/objects", timeout=10) as response:
    assert any(o["name"] == "switchover" for o in json.load(response))
with connect(database_url(os.environ)) as db:
    assert db.execute("UPDATE objects SET name='verified' WHERE name='switchover'").rowcount == 1
PY
echo "Verified synchronous PostgreSQL switchover from $first to $replica with TLS and persistent data."
