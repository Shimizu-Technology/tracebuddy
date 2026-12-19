#!/usr/bin/env bash
# Netlify "ignore" command for the tracebuddy-gu web site.
# Exit 0 skips the build; any other exit builds. Every production deploy
# spends shared team credits, so skip only when we can prove the web app's
# inputs are unchanged. Anything uncertain builds.
set -u

base="${CACHED_COMMIT_REF:-}"
head="${COMMIT_REF:-}"

# No previous deploy, an explicit redeploy of the same commit, or history
# the shallow clone lacks: build.
if [ -z "$base" ] || [ -z "$head" ] || [ "$base" = "$head" ]; then
  echo "netlify-ignore: no comparable previous deploy; building"
  exit 1
fi
if ! git cat-file -e "$base^{commit}" 2>/dev/null || ! git cat-file -e "$head^{commit}" 2>/dev/null; then
  echo "netlify-ignore: $base or $head not in this clone; building"
  exit 1
fi

# Everything `npm run build` (tsc -b && vite build) reads.
inputs=(
  src public shared index.html
  package.json package-lock.json .nvmrc
  vite.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json
  netlify.toml scripts/netlify-ignore.sh
)

git diff --quiet "$base" "$head" -- "${inputs[@]}"
status=$?
if [ "$status" -eq 0 ]; then
  echo "netlify-ignore: no web inputs changed between $base and $head; skipping"
  exit 0
fi
if [ "$status" -eq 1 ]; then
  echo "netlify-ignore: web inputs changed; building"
  exit 1
fi
echo "netlify-ignore: git diff failed ($status); building"
exit 1
