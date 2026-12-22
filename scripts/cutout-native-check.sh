#!/usr/bin/env bash
# Run cutout extraction and privacy checks against the production Swift types.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/native-tools.sh
needs_native_tools "paper cutout Swift checks" check:cutout-native
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -O -swift-version 6 -strict-concurrency=complete -warnings-as-errors -parse-as-library -o "$out/cutout-check" \
  "$ios/TraceBuddyPaperRequestLedger.swift" "$ios/TraceBuddyPaperPixels.swift" "$ios/TraceBuddyCutoutPixels.swift" \
  "$ios/TraceBuddyPostcardPixels.swift" "$ios/TraceBuddyPostcardFile.swift" mobile/modules/tracebuddy-ar/tests/CutoutChecks.swift
"$out/cutout-check"
