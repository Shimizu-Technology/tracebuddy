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
# Compile once, then balance the independent fixture groups. Keep their logs
# separate so a fast group cannot hide a failure in a slower one.
suites=(paper captures-paper lighting art stocks)
pids=()
for suite in "${suites[@]}"; do
  "$out/cutout-check" "$suite" > "$out/$suite.log" 2>&1 &
  pids+=("$!")
done
status=0
for pid in "${pids[@]}"; do
  wait "$pid" || status=1
done
for suite in "${suites[@]}"; do
  cat "$out/$suite.log"
done
exit "$status"
