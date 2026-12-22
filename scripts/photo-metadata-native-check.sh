#!/usr/bin/env bash
# Checks native iOS/macOS photo metadata stripping and orientation baking using the production PhotoSanitizer.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/native-tools.sh
needs_native_tools "photo metadata Swift checks" check:photo-metadata-native
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
ios=mobile/modules/tracebuddy-actions/ios
xcrun swiftc -O -parse-as-library -o "$out/photo-metadata-check" \
  "$ios/PhotoSanitizer.swift" \
  mobile/modules/tracebuddy-actions/tests/PhotoSanitizerChecks.swift
"$out/photo-metadata-check"
