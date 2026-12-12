#!/usr/bin/env bash
# The release's step "Signing identities" on a Mac (.github/workflows/release.yml): a build of a
# channel that LAZURIO_APP_SIGNED_CHANNELS names itself stops when part of the Developer ID is
# missing, rather no release than an unsigned Mac in a channel that signs. While the variable is
# unset, before the Owner puts the identities in place with it, the Mac builds ad hoc as before.
# scripts/mac-developer-id-required.test.ts tries every case.
#
# Reads MAC_NAMES ("NAME=true" or "NAME=false" for each of the Developer ID's names, as the step
# lists them), SIGNED_CHANNELS (the variable's value, empty when unset) and CHANNEL (the build's).
set -euo pipefail

# As the job picks its Environment, `contains(format(' {0} ', channels), format(' {0} ', channel))`:
# GitHub's contains ignores case, so `Nightly` signs `nightly` there and here alike.
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
[[ " $(lower "${SIGNED_CHANNELS:-}") " == *" $(lower "$CHANNEL") "* ]] || exit 0
missing=""
for pair in $MAC_NAMES; do
  [[ "${pair#*=}" == "true" ]] || missing+=" ${pair%%=*}"
done
if [[ -n "$missing" ]]; then
  echo "::error::LAZURIO_APP_SIGNED_CHANNELS has the channel $CHANNEL sign, and the Environment lacks$missing of the Developer ID"
  exit 1
fi
