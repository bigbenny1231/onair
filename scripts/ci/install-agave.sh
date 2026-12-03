#!/usr/bin/env bash
# Install the pinned Agave release (solana CLI, solana-keygen, solana-test-validator) into $1/solana-release/bin.
# devnet-deploy deploys with this CLI: the pinned Anchor image's older CLI refuses SBPF v3 programs before sending them
# ("Detected sbpf_version required by the executable which are not enabled", found by devnet-rehearsal).
set -euo pipefail
dir=${1:?usage: install-agave.sh <dir>}
AGAVE_VERSION=v4.4.1
AGAVE_SHA256=5b0f0fc7e4eedace05f6455de00aa1f2f3d1642068f1e8d50760ba49112c3941
mkdir -p "$dir"
curl -sSfL --retry 4 -o "$dir/agave.tar.bz2" "https://github.com/anza-xyz/agave/releases/download/$AGAVE_VERSION/solana-release-x86_64-unknown-linux-gnu.tar.bz2"
echo "$AGAVE_SHA256  $dir/agave.tar.bz2" | sha256sum -c -
tar xjf "$dir/agave.tar.bz2" -C "$dir" && rm "$dir/agave.tar.bz2"
"$dir/solana-release/bin/solana" --version
