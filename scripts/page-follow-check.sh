#!/usr/bin/env bash
# Following a moving page (#119): the follow rules, the upright pipeline driven through fakes on this Mac's GPU, and
# Vision's tracker with the per-frame budget measured (mobile/modules/tracebuddy-ar/tests/PageFollowCheck.swift). They
# need Xcode's Swift compiler: on a machine without it (the Linux CI runner) this prints a SKIP line and stops, and under
# TRACEBUDDY_NATIVE_STRICT=1 (the macOS CI job) it fails instead.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/native-tools.sh
needs_native_tools "page follow Swift checks" check:page-follow
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -parse-as-library -suppress-warnings -o "$out/page-follow-check" \
  "$ios/TraceBuddyUprightRenderer.swift" "$ios/TraceBuddyUprightPipeline.swift" "$ios/TraceBuddyPageFollow.swift" \
  "$ios/TraceBuddyPageTracker.swift" mobile/modules/tracebuddy-ar/tests/PageFollowCheck.swift
"$out/page-follow-check"
