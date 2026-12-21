#!/usr/bin/env bash
# The upright page's Swift checks (#115, #182): the app's shader on this Mac's GPU and the render pipeline that feeds it
# (mobile/modules/tracebuddy-ar/tests/UprightPageCheck.swift). They need Xcode's Swift compiler and a Metal GPU, so on a
# machine without them (the Linux CI runner) this says so and stops; run it on a Mac.
set -euo pipefail
cd "$(dirname "$0")/.."
if ! command -v xcrun >/dev/null 2>&1 || ! xcrun --find swiftc >/dev/null 2>&1; then
  echo "– upright page Swift checks skipped: no Xcode Swift compiler on this machine (run npm run check:upright-native on a Mac)"
  exit 0
fi
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -parse-as-library -suppress-warnings -o "$out/upright-page-check" \
  "$ios/TraceBuddyUprightRenderer.swift" "$ios/TraceBuddyUprightPipeline.swift" \
  mobile/modules/tracebuddy-ar/tests/UprightPageCheck.swift
"$out/upright-page-check" mobile/modules/tracebuddy-ar/tests/upright-pages.json
