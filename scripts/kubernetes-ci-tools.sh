#!/usr/bin/env bash
# Install the same Helm release for chart tests and publication. Use a fresh directory.
set -euo pipefail

dest=${1:?Pass a new destination directory}
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    platform=linux-amd64
    helm_sha=6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656
    kind_sha=aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d
    ;;
  Darwin-arm64)
    platform=darwin-arm64
    helm_sha=f9159afca8952e25e7fd4f9b74b07cb402b11a6c38c5366f930cfd2ef27f5462
    kind_sha=0c8c7dbe5e23594a198b786c4bc13dacc101fa6196b0cb0b23a1ca44e61f4b4f
    ;;
  *) echo 'Use Linux amd64 or macOS arm64 for the pinned CI tools.' >&2; exit 1 ;;
esac
mkdir -m 700 "$dest"
cd "$dest"
curl -fsSL --retry 3 -o helm.tar.gz "https://get.helm.sh/helm-v4.3.3-$platform.tar.gz"
echo "$helm_sha  helm.tar.gz" | shasum -a 256 -c -
tar -xzf helm.tar.gz --strip-components=1 "$platform/helm"
./helm version --short
if [[ ${2:-} != helm ]]; then
  curl -fsSL --retry 3 -o kind "https://github.com/kubernetes-sigs/kind/releases/download/v0.33.0/kind-$platform"
  echo "$kind_sha  kind" | shasum -a 256 -c -
  chmod 700 kind
  ./kind version
fi
