#!/usr/bin/env bash
# The paper review's Swift checks (#128): request ledger, vault and core wiping, preview-bound confirmation, crop isolation and cancelling on
# real bitmaps and camera-buffer zeroing (mobile/modules/tracebuddy-ar/tests/PaperReviewChecks.swift). They need
# Xcode's Swift compiler: on a machine without it (the Linux CI runner) this prints a SKIP line and stops, and under
# TRACEBUDDY_NATIVE_STRICT=1 (the macOS CI job) it fails instead.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/native-tools.sh
needs_native_tools "paper review Swift checks" check:paper-native
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -O -parse-as-library -o "$out/paper-review-check" \
  "$ios/TraceBuddyPaperRequestLedger.swift" "$ios/TraceBuddyPaperLayout.swift" "$ios/TraceBuddyPaperPixels.swift" "$ios/TraceBuddyPaperReviewCore.swift" "$ios/TraceBuddyPostcardFile.swift" \
  mobile/modules/tracebuddy-ar/tests/PaperReviewChecks.swift
"$out/paper-review-check"
