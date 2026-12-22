#!/bin/sh
# #141 & #247:
# 1) Compiles the Android Photos gate & sanitizer math Kotlin with JVM test cases and runs them on a JVM.
# 2) Compiles the entire Android module (TraceBuddyActionsModule.kt, PhotoStorage.kt, PhotoSanitizer.kt, etc.)
#    against android.jar + compile-only Expo/AndroidX stubs so import/type/syntax errors cannot slip through.
# Needs kotlinc: KOTLINC, kotlinc on PATH, or Android Studio's bundled one. JAVA_HOME and ANDROID_HOME/ANDROID_JAR as usual.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src="$here/../../mobile/modules/tracebuddy-actions/android/src/main/java/expo/modules/tracebuddyactions"
kotlinc=${KOTLINC:-}
if [ -z "$kotlinc" ]; then
  if command -v kotlinc >/dev/null 2>&1; then kotlinc=kotlinc
  elif [ -x "/Applications/Android Studio.app/Contents/plugins/Kotlin/kotlinc/bin/kotlinc" ]; then kotlinc="/Applications/Android Studio.app/Contents/plugins/Kotlin/kotlinc/bin/kotlinc"
  else echo "kotlinc not found: set KOTLINC" >&2; exit 2
  fi
fi

find_android_jar() {
  if [ -n "${ANDROID_JAR:-}" ] && [ -f "$ANDROID_JAR" ]; then
    echo "$ANDROID_JAR"
    return 0
  fi
  for sdk in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Library/Android/sdk" "/usr/local/lib/android/sdk" "$HOME/Android/Sdk"; do
    [ -n "$sdk" ] && [ -d "$sdk/platforms" ] || continue
    jar=$(ls -1 "$sdk"/platforms/android-*/android.jar 2>/dev/null | sort -V | tail -n 1 || true)
    if [ -n "$jar" ] && [ -f "$jar" ]; then
      echo "$jar"
      return 0
    fi
  done
  return 1
}

out=$(mktemp -d "${TMPDIR:-/tmp}/photo-gate.XXXXXX")
trap 'rm -rf "$out"' EXIT

# 1. Pure Kotlin JVM cases
if ! "$kotlinc" -nowarn -include-runtime \
  "$src/PhotoGate.kt" "$src/LegacyPublication.kt" "$src/PhotoSanitizerMath.kt" \
  "$here/PhotoGateCases.kt" "$here/RecoveryCases.kt" "$here/PhotoSanitizerCases.kt" \
  -d "$out/cases.jar" >"$out/jvm.log" 2>&1; then
  cat "$out/jvm.log" >&2
  exit 1
fi
java ${JAVA_OPTS:-} -cp "$out/cases.jar" expo.modules.tracebuddyactions.PhotoGateCasesKt

# 2. Full Android module compile check (TraceBuddyActionsModule.kt, PhotoStorage.kt, PhotoSanitizer.kt, etc.)
android_jar=$(find_android_jar || true)
if [ -z "$android_jar" ]; then
  echo "android.jar not found: set ANDROID_HOME, ANDROID_SDK_ROOT, or ANDROID_JAR" >&2
  exit 2
fi
if ! "$kotlinc" -nowarn -cp "$android_jar" \
  "$here/stubs"/*.kt \
  "$src/PhotoGate.kt" "$src/LegacyPublication.kt" "$src/PhotoSanitizerMath.kt" \
  "$src/PhotoSanitizer.kt" "$src/PhotoStorage.kt" "$src/WorksheetPrintDocument.kt" \
  "$src/TraceBuddyActionsModule.kt" \
  -d "$out/android-module.jar" >"$out/android.log" 2>&1; then
  cat "$out/android.log" >&2
  exit 1
fi
echo "Android module compile check passed ($(basename "$(dirname "$android_jar")"))"
