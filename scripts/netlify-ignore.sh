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

# Everything `npm run build` (tsc -b && vite build) reads, apart from
# package.json, which is compared below.
# Root .env* files (Vite reads them), .npmrc and .node-version (npm ci and
# Netlify read them) are inputs too, even though none exist today.
inputs=(
  src public shared index.html
  package-lock.json .nvmrc .node-version .npmrc ':(glob).env*'
  vite.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json
  netlify.toml scripts/netlify-ignore.sh
)

git diff --quiet "$base" "$head" -- "${inputs[@]}"
status=$?
if [ "$status" -eq 1 ]; then
  echo "netlify-ignore: web inputs changed; building"
  exit 1
fi
if [ "$status" -ne 0 ]; then
  echo "netlify-ignore: git diff failed ($status); building"
  exit 1
fi

git diff --quiet "$base" "$head" -- package.json
status=$?
if [ "$status" -eq 0 ]; then
  echo "netlify-ignore: no web inputs changed between $base and $head; skipping"
  exit 0
fi
if [ "$status" -ne 1 ]; then
  echo "netlify-ignore: git diff failed ($status); building"
  exit 1
fi

# package.json changed. Most merges only add check scripts, which the web
# build never runs. Skip only if everything else in package.json is equal,
# including the build hooks, and the build script runs no other npm script.
if ! command -v node >/dev/null 2>&1; then
  echo "netlify-ignore: package.json changed and node is unavailable; building"
  exit 1
fi
before="$(git show "$base:package.json" 2>/dev/null)" || { echo "netlify-ignore: cannot read $base:package.json; building"; exit 1; }
after="$(git show "$head:package.json" 2>/dev/null)" || { echo "netlify-ignore: cannot read $head:package.json; building"; exit 1; }
BEFORE="$before" AFTER="$after" node -e '
  const kept = ["build", "prebuild", "postbuild", "preinstall", "install", "postinstall",
    "preprepare", "prepare", "postprepare", "prepublish", "dependencies"]
  const delegates = /\bnpm\b.*\brun(?:-script)?\b|\bnpm_execpath\b|\bnpm-run-all2?\b|\brun-[sp]\b|\byarn\b|\bpnpm\b|\bbun\b|\bnpx\b/
  const web = (raw) => {
    const pkg = JSON.parse(raw)
    const scripts = pkg.scripts || {}
    for (const name of kept) {
      if (delegates.test(String(scripts[name] ?? ""))) throw new Error(name + " may run other scripts")
    }
    pkg.scripts = Object.fromEntries(kept.filter((name) => name in scripts).map((name) => [name, scripts[name]]))
    return JSON.stringify(pkg)
  }
  process.exit(web(process.env.BEFORE) === web(process.env.AFTER) ? 0 : 1)
' 2>/dev/null
status=$?
if [ "$status" -eq 0 ]; then
  echo "netlify-ignore: only non-build package.json scripts changed between $base and $head; skipping"
  exit 0
fi
echo "netlify-ignore: package.json changed in a way the web build may read; building"
exit 1
