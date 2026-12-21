#!/usr/bin/env bash
# The upright page's Swift checks (#115, #182): the app's shader on this Mac's GPU and the render pipeline that feeds it
# (mobile/modules/tracebuddy-ar/tests/UprightPageCheck.swift). They need Xcode's Swift compiler and a Metal GPU: on a
# machine without them (the Linux CI runner) this prints a SKIP line and stops, and under TRACEBUDDY_NATIVE_STRICT=1
# (the macOS CI job) it fails instead.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/native-tools.sh
needs_native_tools "upright page Swift checks" check:upright-native
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -parse-as-library -suppress-warnings -o "$out/upright-page-check" \
  "$ios/TraceBuddyUprightRenderer.swift" "$ios/TraceBuddyUprightPipeline.swift" "$ios/TraceBuddyPageFollow.swift" \
  "$ios/TraceBuddyPageTracker.swift" mobile/modules/tracebuddy-ar/tests/UprightPageCheck.swift
"$out/upright-page-check" mobile/modules/tracebuddy-ar/tests/upright-pages.json
