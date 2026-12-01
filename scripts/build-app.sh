#!/bin/bash
# Builds Bridge.app with the project's Rust toolchain.
#
# macOS remembers folder permissions (such as Desktop access) per app signature. An unsigned
# ("ad-hoc") build gets a new signature every time, so macOS asks again after each rebuild.
# Signing with the same local certificate keeps the signature stable, so you're asked only once.
# Create the certificate once in Keychain Access (see README: "Stop the Desktop access prompt").
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -x "$PWD/.toolchain/cargo/bin/cargo" ]]; then
  export RUSTUP_HOME="$PWD/.toolchain/rustup" CARGO_HOME="$PWD/.toolchain/cargo" PATH="$PWD/.toolchain/cargo/bin:$PATH"
fi
IDENTITY="${THOUGHTWEB_SIGNING_IDENTITY:-ThoughtWeb Local}"
if security find-identity -p codesigning 2>/dev/null | grep -q "\"$IDENTITY\""; then
  export APPLE_SIGNING_IDENTITY="$IDENTITY"
  echo "Signing with \"$IDENTITY\", so macOS keeps remembering Bridge's folder access."
else
  # Without a certificate, still sign the whole app ("ad-hoc"). An app whose bundle isn't signed
  # opens here but is reported as "damaged" on another Mac after it's downloaded.
  export APPLE_SIGNING_IDENTITY="-"
  echo "No \"$IDENTITY\" certificate found: signing ad hoc. macOS will ask for folder access again after this build."
fi
npx tauri build --bundles app "$@"
