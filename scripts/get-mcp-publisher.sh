#!/usr/bin/env bash
# Downloads the MCP Registry's publisher CLI into the current directory and
# checks its Sigstore signature first (cosign must be installed). Used by
# .github/workflows/publish-mcp.yml; the steps follow
# https://modelcontextprotocol.io/registry/github-actions.
#
# The release is pinned on purpose. To upgrade, change MCP_PUBLISHER_VERSION
# in the workflow to the intended tag; do not switch to releases/latest.
set -euo pipefail

: "${MCP_PUBLISHER_VERSION:?set MCP_PUBLISHER_VERSION to a release tag, for example v1.8.1}"

os="$(uname -s | tr '[:upper:]' '[:lower:]')"
arch="$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')"
archive="mcp-publisher_${os}_${arch}.tar.gz"
base_url="https://github.com/modelcontextprotocol/registry/releases/download/${MCP_PUBLISHER_VERSION}"

curl --fail --location --silent --show-error --output "$archive" "$base_url/$archive"
curl --fail --location --silent --show-error --output "$archive.sigstore.json" "$base_url/$archive.sigstore.json"
cosign verify-blob \
  --bundle "$archive.sigstore.json" \
  --certificate-identity "https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/${MCP_PUBLISHER_VERSION}" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  "$archive"
tar xzf "$archive" mcp-publisher
rm -f "$archive" "$archive.sigstore.json"
./mcp-publisher --help >/dev/null
echo "mcp-publisher ${MCP_PUBLISHER_VERSION} ready"
