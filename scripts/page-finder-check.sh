#!/usr/bin/env bash
# The page finder's Swift checks (#117): Vision on synthetic frames and the finder's lifecycle
# (mobile/modules/tracebuddy-ar/tests/PageFinderCheck.swift). They need Xcode's Swift compiler, so on a machine without
# it (the Linux CI runner) this says so and stops; run it on a Mac.
set -euo pipefail
cd "$(dirname "$0")/.."
if ! command -v xcrun >/dev/null 2>&1 || ! xcrun --find swiftc >/dev/null 2>&1; then
  echo "– page finder Swift checks skipped: no Xcode Swift compiler on this machine (run npm run check:page-finder on a Mac)"
  exit 0
fi
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -parse-as-library -suppress-warnings -o "$out/page-finder-check" \
  "$ios/TraceBuddyUprightRenderer.swift" "$ios/TraceBuddyPageFinder.swift" \
  mobile/modules/tracebuddy-ar/tests/PageFinderCheck.swift
"$out/page-finder-check"
