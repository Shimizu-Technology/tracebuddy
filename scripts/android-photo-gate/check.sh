#!/bin/sh
# #141: compiles the Android Photos gate's own Kotlin (PhotoGate.kt, LegacyPublication.kt) with PhotoGateCases.kt and
# runs the cases on a JVM. Needs kotlinc: KOTLINC, kotlinc on PATH, or Android Studio's bundled one. JAVA_HOME as usual.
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
out=$(mktemp -d "${TMPDIR:-/tmp}/photo-gate.XXXXXX")
trap 'rm -rf "$out"' EXIT
"$kotlinc" -nowarn -include-runtime "$src/PhotoGate.kt" "$src/LegacyPublication.kt" "$src/PhotoSanitizerMath.kt" "$here/PhotoGateCases.kt" "$here/RecoveryCases.kt" "$here/PhotoSanitizerCases.kt" -d "$out/cases.jar" 2>&1 | grep -v '^warning:' || true
[ -f "$out/cases.jar" ] || { echo "compile failed" >&2; exit 1; }
java ${JAVA_OPTS:-} -cp "$out/cases.jar" expo.modules.tracebuddyactions.PhotoGateCasesKt
