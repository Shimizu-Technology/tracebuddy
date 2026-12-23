#!/usr/bin/env bash
# Following a moving page (#119): the follow rules, the upright pipeline driven through fakes on this Mac's GPU, and
# Vision's tracker with the per-frame budget measured (mobile/modules/tracebuddy-ar/tests/PageFollowCheck.swift). They
# need Xcode's Swift compiler: on a machine without it (the Linux CI runner) this prints a SKIP line and stops, and under
# TRACEBUDDY_NATIVE_STRICT=1 (the macOS CI job) it fails instead. The per-frame time is reported, and fails above the
# 100 ms age limit at the 75th percentile; on a quiet machine, TRACEBUDDY_FOLLOW_BUDGET=stable fails a p95 above one 30 Hz
# period (33.3 ms).
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/native-tools.sh
needs_native_tools "page follow Swift checks" check:page-follow
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -D TRACEBUDDY_PAGE_FOLLOW_CHECK -parse-as-library -suppress-warnings -o "$out/page-follow-check" \
  "$ios/TraceBuddyUprightRenderer.swift" "$ios/TraceBuddyUprightPipeline.swift" "$ios/TraceBuddyPageFollow.swift" \
  "$ios/TraceBuddyPageTracker.swift" mobile/modules/tracebuddy-ar/tests/PageFollow{Check,SequenceCheck}.swift
"$out/page-follow-check"
