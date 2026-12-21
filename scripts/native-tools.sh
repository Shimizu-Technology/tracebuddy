# Sourced by the native Swift check scripts. needs_native_tools "<checks>" "<npm script>" stops the caller when this
# machine has no Xcode Swift compiler or macOS SDK: with a SKIP line (the Linux CI runner), or as a failure under
# TRACEBUDDY_NATIVE_STRICT=1 (the macOS CI job, where a missing tool must never pass for a skipped check).
needs_native_tools() {
  local checks="$1" script="$2" missing=""
  if ! command -v xcrun >/dev/null 2>&1; then
    missing="no xcrun"
  elif ! xcrun --find swiftc >/dev/null 2>&1; then
    missing="no Swift compiler"
  elif ! xcrun --sdk macosx --show-sdk-path >/dev/null 2>&1; then
    missing="no macOS SDK"
  fi
  [ -z "$missing" ] && return 0
  if [ "${TRACEBUDDY_NATIVE_STRICT:-}" = 1 ]; then
    echo "FAILED: $checks can't run: $missing on this machine (TRACEBUDDY_NATIVE_STRICT=1)" >&2
    exit 1
  fi
  echo "SKIP: $checks: $missing on this machine (run npm run $script on a Mac)"
  exit 0
}
