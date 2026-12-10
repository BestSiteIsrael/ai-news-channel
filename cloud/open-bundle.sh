#!/usr/bin/env bash
# Decrypt a cloud run's artifact locally: cloud/open-bundle.sh <run-id> [private-key]
# Output goes to work/cloud-runs/<run-id>/ (gitignored), never into the checkout's own work/ or out/.
set -euo pipefail
run=$1; keyfile=${2:-$HOME/.ai-signal/cloud-run-key.pem}
dest=work/cloud-runs/$run; mkdir -p "$dest/enc"
gh run download "$run" -n encrypted-bundle -D "$dest/enc"
key=$(openssl pkeyutl -decrypt -inkey "$keyfile" -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -in "$dest/enc/key.enc")
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "pass:$key" -in "$dest/enc/bundle.enc" | tar xzf - -C "$dest"
echo "opened into $dest"
