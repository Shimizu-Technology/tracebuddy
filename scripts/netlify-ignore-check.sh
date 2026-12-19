#!/usr/bin/env bash
# Checks scripts/netlify-ignore.sh against a throwaway repository.
# Exit 0 from the rule means "skip the build"; anything else means "build".
set -euo pipefail

rule="$(cd "$(dirname "$0")" && pwd)/netlify-ignore.sh"
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT
cd "$repo"
git init -q
git config user.email check@example.invalid
git config user.name check

write_pkg() { # $1 = build script, $2 = extra scripts JSON, $3 = dependencies JSON
  printf '{\n  "name": "web",\n  "scripts": { "build": %s%s },\n  "dependencies": %s\n}\n' "$1" "$2" "$3" > package.json
}
commit() { git add -A && git commit -qm "$1" && git rev-parse HEAD; }

mkdir -p src mobile
echo 'export {}' > src/main.ts
echo 'mobile' > mobile/app.ts
write_pkg '"tsc -b && vite build"' '' '{"react": "1"}'
base="$(commit base)"

failures=0
expect() { # $1 = label, $2 = expected (skip|build), $3 = base, $4 = head
  set +e
  CACHED_COMMIT_REF="$3" COMMIT_REF="$4" bash "$rule" >/dev/null 2>&1
  local code=$?
  set -e
  local got=build
  [ "$code" -eq 0 ] && got=skip
  if [ "$got" = "$2" ]; then echo "ok   $1 ($got)"; else echo "FAIL $1: expected $2, got $got"; failures=$((failures + 1)); fi
}

expect "no previous deploy" build "" "$base"
expect "redeploy of the same commit" build "$base" "$base"
expect "unknown previous commit" build "0000000000000000000000000000000000000000" "$base"

echo 'changed' > mobile/app.ts
mobile="$(commit mobile)"
expect "mobile-only change" skip "$base" "$mobile"

write_pkg '"tsc -b && vite build"' ', "check:new": "tsx check.ts"' '{"react": "1"}'
scripts="$(commit scripts)"
expect "only a check script added" skip "$mobile" "$scripts"

write_pkg '"tsc -b && vite build"' ', "check:new": "tsx check.ts && tsx more.ts"' '{"react": "1"}'
changed_script="$(commit changed-script)"
expect "only a check script changed" skip "$scripts" "$changed_script"

write_pkg '"tsc -b && vite build --mode x"' ', "check:new": "tsx check.ts && tsx more.ts"' '{"react": "1"}'
build_script="$(commit build-script)"
expect "build script changed" build "$changed_script" "$build_script"

write_pkg '"tsc -b && vite build --mode x"' ', "prebuild": "node gen.js", "check:new": "tsx check.ts && tsx more.ts"' '{"react": "1"}'
prebuild="$(commit prebuild)"
expect "prebuild hook added" build "$build_script" "$prebuild"

write_pkg '"tsc -b && vite build --mode x"' ', "prebuild": "node gen.js", "check:new": "tsx check.ts && tsx more.ts"' '{"react": "2"}'
deps="$(commit deps)"
expect "dependency changed" build "$prebuild" "$deps"

write_pkg '"npm run gen && vite build"' ', "gen": "node gen.js"' '{"react": "2"}'
runs_other="$(commit runs-other)"
write_pkg '"npm run gen && vite build"' ', "gen": "node gen2.js"' '{"react": "2"}'
runs_other_changed="$(commit runs-other-changed)"
expect "build runs another script that changed" build "$runs_other" "$runs_other_changed"

for build in '"npm --silent run gen && vite build"' '"$npm_execpath run gen && vite build"' '"bun run gen && vite build"'; do
  write_pkg "$build" ', "gen": "node gen.js"' '{"react": "2"}'
  first="$(commit "delegating build $build")"
  write_pkg "$build" ', "gen": "node gen3.js"' '{"react": "2"}'
  expect "build $build runs a script that changed" build "$first" "$(commit "changed gen for $build")"
done

write_pkg '"vite build"' ', "prebuild": "npm run gen", "gen": "node gen.js"' '{"react": "2"}'
hook="$(commit hook)"
write_pkg '"vite build"' ', "prebuild": "npm run gen", "gen": "node gen4.js"' '{"react": "2"}'
expect "prebuild runs a script that changed" build "$hook" "$(commit hook-changed)"

for lifecycle in preprepare postprepare prepublish dependencies postinstall; do
  write_pkg '"vite build"' '' '{"react": "2"}'
  before="$(commit "without $lifecycle")"
  write_pkg '"vite build"' ", \"$lifecycle\": \"node x.js\"" '{"react": "2"}'
  expect "$lifecycle hook added" build "$before" "$(commit "with $lifecycle")"
done

for file in .env .env.production .npmrc .node-version; do
  before="$(git rev-parse HEAD)"
  echo 'X=1' > "$file"
  expect "$file added" build "$before" "$(commit "add $file")"
done
before="$(git rev-parse HEAD)"
mkdir -p mobile && echo 'X=2' > mobile/.env
expect "mobile/.env added" skip "$before" "$(commit "add mobile env")"

before="$(git rev-parse HEAD)"
echo '{ broken' > package.json
broken="$(commit broken)"
expect "package.json no longer parses" build "$before" "$broken"

write_pkg '"tsc -b && vite build"' '' '{"react": "1"}'
restored="$(commit restored)"
echo 'export const x = 1' > src/main.ts
web="$(commit web)"
expect "web source changed" build "$restored" "$web"

echo 'x' > index.html
html="$(commit html)"
expect "index.html changed" build "$web" "$html"

echo 'changed again' > mobile/app.ts
write_pkg '"tsc -b && vite build"' ', "check:mobile": "tsx m.ts"' '{"react": "1"}'
mixed="$(commit mixed)"
expect "mobile change plus a check script" skip "$html" "$mixed"

if [ "$failures" -ne 0 ]; then
  echo "netlify-ignore checks: $failures failed"
  exit 1
fi
echo "netlify-ignore checks passed"
