{{- define "uc.match" -}}
app.kubernetes.io/name: usage-counter
app.kubernetes.io/instance: {{ .root.Release.Name | quote }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "uc.labels" -}}
{{ include "uc.match" . }}
app.kubernetes.io/managed-by: Helm
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
{{- end -}}

{{- define "uc.image" -}}
{{- $image := .Values.image -}}
{{- if $image.digest -}}
{{- printf "%s@%s" $image.repository $image.digest -}}
{{- else -}}
{{- printf "%s:%s" $image.repository (default .Chart.AppVersion $image.tag) -}}
{{- end -}}
{{- end -}}

{{- define "uc.security" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: {drop: ["ALL"]}
{{- end -}}

{{- define "uc.pod" -}}
automountServiceAccountToken: false
enableServiceLinks: false
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  fsGroup: 1000
  fsGroupChangePolicy: OnRootMismatch
  seccompProfile: {type: RuntimeDefault}
{{- with .Values.imagePullSecrets }}
imagePullSecrets: {{ toJson . }}
{{- end }}
{{- end -}}

{{- define "uc.dbSecret" -}}
{{- if .Values.database.cluster.enabled -}}
{{ .Release.Name }}-pg-app
{{- else -}}
{{ default (printf "%s-db" .Release.Name) .Values.database.secretName }}
{{- end -}}
{{- end -}}

{{- define "uc.vaultInit" -}}
{{- $root := . -}}
{{- $waitReplica := true -}}
{{- if hasKey . "root" -}}
{{- $root = .root -}}
{{- if hasKey . "waitReplica" -}}
{{- $waitReplica = .waitReplica -}}
{{- end -}}
{{- end -}}
initContainers:
  - name: prepare-vault
    image: {{ include "uc.image" $root | quote }}
    imagePullPolicy: {{ $root.Values.image.pullPolicy }}
    securityContext:
      {{- include "uc.security" $root | nindent 6 }}
    command:
      - python
      - -c
      - |
        import os, pathlib, time
        import psycopg
        from backend.db import database_url
        key = pathlib.Path("/input/vault-key").read_bytes()
        if len(key) != 32:
            raise SystemExit("Expected a 32 byte vault key")
        os.umask(0o077)
        pathlib.Path("/vault/vault-key").write_bytes(key)
        for attempt in range(60):
            try:
                with psycopg.connect(database_url(os.environ), connect_timeout=4, autocommit=True) as db:
                    ready = db.execute("SELECT NOT pg_is_in_recovery()").fetchone()[0]
                    {{- if and $root.Values.database.cluster.enabled $waitReplica }}
                    # A required synchronous commit must have a replica before migrations.
                    ready = ready and db.execute("SELECT EXISTS(SELECT FROM pg_stat_replication)").fetchone()[0]
                    {{- end }}
                    if ready:
                        break
            except psycopg.OperationalError:
                pass
            time.sleep(3)
        else:
            raise SystemExit("Waiting for writable PostgreSQL timed out")
    envFrom:
      - configMapRef: {name: {{ $root.Release.Name }}-runtime}
    volumeMounts:
      - {name: vault-source, mountPath: /input, readOnly: true}
      - {name: recovery, mountPath: /recovery, readOnly: true}
      - {name: vault, mountPath: /vault}
{{- end -}}

{{- define "uc.volumes" -}}
- name: vault-source
  secret:
    secretName: {{ default (printf "%s-vault" .Release.Name) .Values.storage.vaultSecretName | quote }}
    items: [{key: vault-key, path: vault-key}]
- name: vault
  emptyDir: {medium: Memory, sizeLimit: 1Mi}
- name: recovery
  projected:
    defaultMode: 288
    sources:
      - secret:
          name: {{ include "uc.dbSecret" . | quote }}
          items: [{key: password, path: password}]
      - configMap:
          name: {{ .Release.Name }}-recovery
      {{- if ne .Values.auth.mode "disabled" }}
      - secret:
          name: {{ required "auth.secretName is required for SSO" .Values.auth.secretName | quote }}
          items:
            {{- if eq .Values.auth.mode "saml" }}
            - {key: metadata.xml, path: metadata.xml}
            {{- if .Values.auth.samlRotation }}
            - {key: rotation.xml, path: rotation.xml}
            {{- end }}
            {{- else }}
            - {key: client-secret, path: client-secret}
            {{- end }}
      {{- end }}
      {{- if or .Values.database.caSecretName (and .Values.database.cluster.enabled (hasPrefix "verify-" .Values.database.sslMode)) }}
      - secret:
          name: {{ default (printf "%s-pg-ca" .Release.Name) .Values.database.caSecretName | quote }}
          items: [{key: ca.crt, path: ca.crt}]
      {{- end }}
{{- end -}}

{{- define "uc.mounts" -}}
- {name: recovery, mountPath: /recovery, readOnly: true}
- {name: vault, mountPath: /vault, readOnly: true}
{{- end -}}
