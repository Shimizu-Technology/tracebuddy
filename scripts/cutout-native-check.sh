#!/usr/bin/env bash
# Run cutout extraction and privacy checks against the production Swift types.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/native-tools.sh
needs_native_tools "paper cutout Swift checks" check:cutout-native
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
# Compile main's reader in the same process, changing only its type name.
sed 's/TraceBuddyPostcardFile/TraceBuddyLegacyPostcardFile/g' \
  scripts/fixtures/app-15ca9e72/TraceBuddyPostcardFile.swift.txt > "$out/TraceBuddyLegacyPostcardFile.swift"
xcrun swiftc -O -whole-module-optimization -swift-version 6 -strict-concurrency=complete -warnings-as-errors -parse-as-library -o "$out/cutout-check" \
  "$ios/TraceBuddyPaperRequestLedger.swift" "$ios/TraceBuddyPaperReviewCore.swift" "$ios/TraceBuddyPaperPixels.swift" "$ios/TraceBuddyCutoutPixels.swift" \
  "$ios/TraceBuddyPaperShadow.swift" "$ios/TraceBuddyCutoutTouchUp.swift" mobile/modules/tracebuddy-ar/tests/CutoutTouchUpChecks.swift \
  "$out/TraceBuddyLegacyPostcardFile.swift" "$ios/TraceBuddyPostcardPixels.swift" "$ios/TraceBuddyPostcardFile.swift" mobile/modules/tracebuddy-ar/tests/CutoutChecks.swift \
  mobile/modules/tracebuddy-ar/tests/RealisticCutoutChecks.swift \
  mobile/modules/tracebuddy-ar/tests/RobustCutoutChecks.swift \
  mobile/modules/tracebuddy-ar/tests/CutoutPaperStructureChecks.swift \
  mobile/modules/tracebuddy-ar/tests/CutoutPaperColorChecks.swift \
  mobile/modules/tracebuddy-ar/tests/CutoutEdgePaperChecks.swift \
  mobile/modules/tracebuddy-ar/tests/CutoutIlluminationChecks.swift \
  mobile/modules/tracebuddy-ar/tests/CutoutSafetyChecks.swift \
  mobile/modules/tracebuddy-ar/tests/CutoutWarmStockChecks.swift
# The suites use independent fixtures. Compile once, then use two cores
# without racing the fixture output or concealing either suite's failure.
"$out/cutout-check" paper > "$out/paper.log" 2>&1 &
paper=$!
"$out/cutout-check" captures > "$out/captures.log" 2>&1 &
captures=$!
status=0
wait "$paper" || status=1
wait "$captures" || status=1
cat "$out/paper.log" "$out/captures.log"
exit "$status"
