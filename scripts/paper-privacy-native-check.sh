#!/usr/bin/env bash
# Paper privacy (#130): marker sheets through the production crop, postcard encoder and file writer, and a kept photo
# with camera metadata through the production kept-photo reader (mobile/modules/tracebuddy-ar/tests/PaperPrivacyChecks.swift).
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/native-tools.sh
needs_native_tools "paper privacy Swift checks" check:paper-privacy-native
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -O -parse-as-library -o "$out/paper-privacy-check" \
  "$ios/TraceBuddyPaperRequestLedger.swift" "$ios/TraceBuddyPaperPixels.swift" "$ios/TraceBuddyPostcardPixels.swift" "$ios/TraceBuddyPostcardFile.swift" \
  mobile/modules/tracebuddy-ar/tests/PaperPrivacyChecks.swift
"$out/paper-privacy-check"
