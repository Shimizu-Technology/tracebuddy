#!/usr/bin/env bash
# Checks the persisted postcard using the production resampler, encoder and file writer.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/native-tools.sh
needs_native_tools "stored postcard Swift checks" check:postcard-native
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -O -parse-as-library -o "$out/postcard-check" \
  "$ios/TraceBuddyPaperRequestLedger.swift" "$ios/TraceBuddyPaperPixels.swift" "$ios/TraceBuddyPostcardPixels.swift" "$ios/TraceBuddyPostcardFile.swift" \
  mobile/modules/tracebuddy-ar/tests/PostcardChecks.swift
"$out/postcard-check" mobile/modules/tracebuddy-ar/tests/postcard-file-names.json
