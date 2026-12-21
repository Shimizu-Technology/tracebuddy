#!/usr/bin/env bash
# The page finder's Swift checks (#117): Vision on synthetic frames and the finder's lifecycle
# (mobile/modules/tracebuddy-ar/tests/PageFinderCheck.swift). They need Xcode's Swift compiler: on a machine without it
# (the Linux CI runner) this prints a SKIP line and stops, and under TRACEBUDDY_NATIVE_STRICT=1 (the macOS CI job) it
# fails instead.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/native-tools.sh
needs_native_tools "page finder Swift checks" check:page-finder
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-ar/ios
xcrun swiftc -parse-as-library -suppress-warnings -o "$out/page-finder-check" \
  "$ios/TraceBuddyUprightRenderer.swift" "$ios/TraceBuddyPageFinder.swift" \
  mobile/modules/tracebuddy-ar/tests/PageFinderCheck.swift
"$out/page-finder-check"
