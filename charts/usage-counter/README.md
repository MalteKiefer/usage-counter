# Usage Counter on Kubernetes

The chart packages the web service, scheduler, optional offline OCR worker and encrypted recovery CronJob. Releases pin the application image by digest. Docker Compose remains available for a single host.

## Before installing

* Use Kubernetes 1.30 or later and Helm 4. CI uses Kubernetes 1.37 and Helm 4.3.3. Use nodes compatible with the published application image (Linux amd64).
* Create a dedicated namespace. Require a network plugin that enforces NetworkPolicy. Test enforcement with the same plugin you use in production.
* Choose a PostgreSQL service and storage classes. For an existing database, use PostgreSQL 16 through 19 and a dedicated role that owns the application schema. Use the writable primary endpoint. Session locks require direct connections or session pooling. Keep schema migrations and backup jobs separate from any other installation.
* For a new [CloudNativePG cluster](https://cloudnative-pg.io/docs/devel/bootstrap/), install the operator first. CI tests version 1.31.0. Provide at least three schedulable worker nodes. Each database instance needs a persistent volume. The chart enforces separate nodes and synchronous commits to at least one standby. Writes wait if both standbys are unavailable.
* Use a POSIX storage class with ReadWriteMany for web replicas on different nodes. The web claim holds private recovery files and staging space. OCR requires a separate private claim shared with the web Pods. The worker has no database, vault or SSO mounts. Do not mount that claim in other applications. Use ReadWriteOnce only when all consumers can share one node.
* Configure the Secret references below through your secret manager. External Secrets can create the same Kubernetes Secrets. Do not put credential values in Helm values, release history or source control. Enable encryption of Secrets at rest and restrict access to Pods and logs.

## Credentials

Names below assume the release name `usage-counter`. All Secrets belong in its namespace. Use the original key when migrating an existing installation. Generating a different key will block access to the vault.

| Value | Secret data keys | When required |
| --- | --- | --- |
| `storage.vaultSecretName` | `vault-key`, exactly 32 random binary bytes | Always. Defaults to `usage-counter-vault` |
| `database.secretName` | `password` | External PostgreSQL. Defaults to `usage-counter-db`. CloudNativePG generates its own application Secret |
| `database.caSecretName` | `ca.crt` | External PostgreSQL with `verify-ca` or `verify-full`. The managed cluster uses its generated CA |
| `auth.secretName` | `metadata.xml` and optionally `rotation.xml` for Google SAML, or `client-secret` for OIDC | SSO |
| `backup.secretName` | `RESTIC_REPOSITORY`, `RESTIC_PASSWORD`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Encrypted B2 recovery |

The vault is mounted into a private memory volume with owner permissions. Restart the affected workloads after changing the referenced Secret contents. A vault key change requires a separate migration of the encrypted data. Preserve the matching old key. For SAML rotation use `auth.samlRotation=true` while both metadata files are valid.

## Install

Review [values.yaml](values.yaml) and adapt [values-production.yaml](values-production.yaml) to your host names, operator, storage classes, Gateway and identity policy. For a minimal installation against an existing PostgreSQL service, create the namespace and provision the required Secrets, then save the following as `values.local.yaml`.

```yaml
database:
  host: postgres-rw.example.internal
  name: usage
  user: usage
  sslMode: verify-full
  caSecretName: usage-db-ca
storage:
  storageClass: shared-posix
```

Install from the OCI registry or use the signed archive attached to the GitHub release as the second argument. Use a fresh values file on upgrades to pick up the new image digest. For private mirrors, set `image.repository`, the verified `image.digest` and `imagePullSecrets`. To test a local tag clear `image.digest` explicitly.

```sh
helm upgrade --install usage-counter oci://ghcr.io/maltekiefer/charts/usage-counter \
  --namespace usage-counter --version 6.1.1 --values values.local.yaml --wait --timeout 15m
kubectl -n usage-counter get deployment,service,pvc,cronjob
kubectl -n usage-counter port-forward service/usage-counter-web 8080:3001
```

Open http://127.0.0.1:8080 through the port forward. Without sign in, the API binds only to Pod loopback. Grant port forwarding permission only to trusted administrators.

## Production

1. Set `database.cluster.enabled=true` for a new three instance PostgreSQL 19 cluster and use `database.sslMode=verify-full`. Leave external database host and credential references empty. The managed database and generated persistent claims carry the Helm keep policy. Keep independent backups. Do not change database mode or storage class in place without a migration.
2. Set `auth.mode=saml` or `oidc`, `auth.publicHost`, `auth.allowedEmails` and `auth.adminEmails`. Include each administrator in the allow list. Use `auth.accessMode=scoped` to enforce property grants. Google SAML uses `https://<publicHost>/auth/saml/callback` as its ACS. OIDC uses `https://<publicHost>/auth/callback`. For OIDC configure `auth.oidc.clientID` and either the Pocket ID issuer or the Google Workspace provider and domain.
3. Enable `gateway.enabled` only with SSO and exact `trustedProxyCIDRs`. Set `networkPolicy.gatewayNamespace` to the namespace of the actual proxy Pods. Reference a Gateway and its HTTPS listener in this namespace or enable `gateway.create` with an installed Gateway controller, cert-manager and a ClusterIssuer. Ensure proxies replace forwarded headers. A Gateway is never created for an unauthenticated API.
4. The default two web replicas spread across nodes and zones where possible. Enable `web.autoscaling.enabled` with a working resource metrics API. Pod disruption budgets protect at least one replica on voluntary disruptions. Two schedulers elect one active process in PostgreSQL. A standby checks for leadership every five seconds. Never run the Compose scheduler against the same database during a cutover.
5. Enable `ocr.enabled` with an enforcing CNI and test that the worker cannot connect to PostgreSQL. A single worker handles the queue. Updates finish the active document before replacing it. Job processing can pause during rescheduling. The queue is sensitive temporary data.
6. Enable `monitoring.enabled` to expose aggregate request counts only on internal port 9090. Configure `monitoring.namespace`, enable `monitoring.podMonitor` with Prometheus Operator and set `monitoring.labels` to match its selector. The optional Grafana dashboard needs a ConfigMap sidecar watching `grafana_dashboard=1`, a default Prometheus data source and kube-state-metrics. Alert on missing replicas, failing jobs and stale backups.
7. Follow the [Kubernetes recovery guide](https://github.com/MalteKiefer/usage-counter/blob/v6.1.1/BACKUPS.md#kubernetes-recovery) for B2. Retain the chart, versioned nonsecret values and access to the recovery repository outside this cluster.

## Moving from Docker Compose

Verify a fresh database and configuration backup. Rehearse restoration in an isolated database without scheduling or provider access. Configure the original vault key and SSO files. Preserve the local recovery archives separately. Quiesce writes and scheduling on the source, make and verify a final backup, then restore into the empty destination. Compare object and meter counts, readings, documents, storage links, job history and sequences. Switch traffic only after health, SSO, OCR and backup checks. Keep the source offline and intact. After new writes, reconcile them before any rollback.
