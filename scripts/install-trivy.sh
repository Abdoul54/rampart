#!/usr/bin/env sh
# Install the Trivy release pinned in scripts/trivy.lock into .tools/trivy/<version>/.
#
#   scripts/install-trivy.sh [--require-signature]
#
# 1. Downloads the release tarball for this OS/architecture over HTTPS.
# 2. Checks its SHA-256 against the hash pinned in trivy.lock (always; mismatch = abort).
# 3. Verifies its Sigstore bundle against Trivy's release workflow identity with
#    cosign (or the `sigstore` Python CLI). Without either tool it warns and
#    continues, unless --require-signature is given (the Dockerfile always uses it).
# Nothing is executed from the download until both checks pass.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
REQUIRE_SIG=0
[ "${1:-}" = "--require-signature" ] && REQUIRE_SIG=1

# trivy.lock is KEY=VALUE only; read it without sourcing.
lock() { sed -n "s/^$1=//p" "$ROOT/scripts/trivy.lock" | head -n1; }
VERSION=$(lock TRIVY_VERSION)
IDENTITY=$(lock TRIVY_CERT_IDENTITY)
ISSUER=$(lock TRIVY_CERT_ISSUER)

case "$(uname -s)" in
  Linux) OS=Linux ;;
  Darwin) OS=macOS ;;
  *) echo "Unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) ARCH=64bit ;;
  aarch64 | arm64) ARCH=ARM64 ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
EXPECTED=$(lock "TRIVY_SHA256_${OS}_${ARCH}")
[ -n "$VERSION" ] && [ -n "$EXPECTED" ] || { echo "trivy.lock has no pin for ${OS}-${ARCH}" >&2; exit 1; }

DEST="$ROOT/.tools/trivy/$VERSION"
if [ -x "$DEST/trivy" ] && [ -f "$DEST/.verified" ] && [ "$(cat "$DEST/.verified")" = "$EXPECTED" ]; then
  echo "Trivy $VERSION already installed: $DEST/trivy"
  exit 0
fi

ASSET="trivy_${VERSION}_${OS}-${ARCH}.tar.gz"
URL="https://github.com/aquasecurity/trivy/releases/download/v${VERSION}/${ASSET}"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT INT TERM

echo "Downloading $ASSET"
curl --proto '=https' --tlsv1.2 -fsSL -o "$WORK/$ASSET" "$URL"
curl --proto '=https' --tlsv1.2 -fsSL -o "$WORK/$ASSET.sigstore.json" "$URL.sigstore.json"

if command -v sha256sum > /dev/null 2>&1; then ACTUAL=$(sha256sum "$WORK/$ASSET" | cut -d' ' -f1)
else ACTUAL=$(shasum -a 256 "$WORK/$ASSET" | cut -d' ' -f1); fi
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "SHA-256 mismatch for $ASSET" >&2
  echo "  expected $EXPECTED (scripts/trivy.lock)" >&2
  echo "  got      $ACTUAL" >&2
  exit 1
fi
echo "SHA-256 matches the pin"

if command -v cosign > /dev/null 2>&1; then
  cosign verify-blob --bundle "$WORK/$ASSET.sigstore.json" \
    --certificate-identity "$IDENTITY" --certificate-oidc-issuer "$ISSUER" "$WORK/$ASSET" > /dev/null
  echo "Signature verified (cosign): $IDENTITY"
elif command -v sigstore > /dev/null 2>&1; then
  sigstore verify identity --bundle "$WORK/$ASSET.sigstore.json" \
    --cert-identity "$IDENTITY" --cert-oidc-issuer "$ISSUER" "$WORK/$ASSET" > /dev/null
  echo "Signature verified (sigstore): $IDENTITY"
elif [ "$REQUIRE_SIG" -eq 1 ]; then
  echo "--require-signature: install cosign or the sigstore CLI" >&2
  exit 1
else
  echo "WARNING: cosign/sigstore not found, signature not checked (the pinned SHA-256 still is)." >&2
fi

mkdir -p "$WORK/x"
tar -xzf "$WORK/$ASSET" -C "$WORK/x" trivy
mkdir -p "$DEST"
install -m 0755 "$WORK/x/trivy" "$DEST/trivy"
printf '%s' "$EXPECTED" > "$DEST/.verified"
echo "Installed Trivy $VERSION: $DEST/trivy"
echo "The API finds it there automatically (or set TRIVY_BIN)."
