#!/usr/bin/env bash
# The paper review's Swift checks (#128): request ledger, vault and core wiping, preview-bound confirmation, crop isolation and cancelling on
# real bitmaps and camera-buffer zeroing (mobile/modules/tracebuddy-ar/tests/PaperReviewChecks.swift). They need
# Xcode's Swift compiler, so on a machine without it (the Linux CI runner) this says so and stops; run it on a Mac.
set -euo pipefail
cd "$(dirname "$0")/.."
if ! command -v xcrun >/dev/null 2>&1 || ! xcrun --find swiftc >/dev/null 2>&1; then
  echo "– paper review Swift checks skipped: no Xcode Swift compiler on this machine (run npm run check:paper-native on a Mac)"
  exit 0
fi
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -O -parse-as-library -o "$out/paper-review-check" \
  "$ios/TraceBuddyPaperRequestLedger.swift" "$ios/TraceBuddyPaperLayout.swift" "$ios/TraceBuddyPaperPixels.swift" "$ios/TraceBuddyPaperReviewCore.swift" \
  mobile/modules/tracebuddy-ar/tests/PaperReviewChecks.swift
"$out/paper-review-check"
