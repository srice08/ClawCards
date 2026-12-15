#!/usr/bin/env bash
# Every check this repo has, in one run. Prints one line per check, then a
# SUMMARY line with counts; exits non-zero if any check failed. Read the
# counts: a check that ran nothing didn't pass.
#
#   bash scripts/check.sh
#
# Needs python3 and Node 24.16+ with dependencies installed (npm ci).
set -uo pipefail
cd "$(dirname "$0")/.."

ok=0 failed=0 skipped=0
pass() { echo "ok    $1"; ok=$((ok + 1)); }
fail() { echo "FAIL  $1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/      /'; failed=$((failed + 1)); }
skip() { echo "SKIP  $1"; skipped=$((skipped + 1)); }

# Python: the reference sender, the guide checker and their tests.
out=$(python3 -m unittest discover -s examples/tests 2>&1)
ran=$(printf '%s\n' "$out" | sed -n 's/^Ran \([0-9]*\) tests\{0,1\}.*/\1/p')
if printf '%s\n' "$out" | tail -1 | grep -q '^OK' && [ "${ran:-0}" -gt 0 ]; then
  pass "python tests: $ran ran ($(printf '%s\n' "$out" | tail -1))"
else
  fail "python tests: ${ran:-0} ran" "$(printf '%s\n' "$out" | tail -25)"
fi

out=$(python3 scripts/check-guide.py 2>&1) && pass "card guide: $out" || fail "card guide" "$out"

out=$(python3 scripts/check-app-sync.py 2>&1); code=$?
if [ $code -ne 0 ]; then fail "app sync" "$out"
elif printf '%s' "$out" | grep -q '^SKIP'; then skip "${out#SKIP }"
else pass "${out#ok }"; fi

# The lockfile must name the public registry: a mirror's URLs fail in CI and
# leak a private hostname. If npm wrote a mirror, rewrite the hosts to
# https://registry.npmjs.org/ (integrity hashes don't change).
bad=$(grep -o '"resolved": "[^"]*"' package-lock.json | grep -v '"https://registry.npmjs.org/' | head -3)
[ -z "$bad" ] && pass "lockfile: public registry only" || fail "lockfile: resolved URLs outside registry.npmjs.org" "$bad"

if [ ! -d node_modules ]; then
  fail "node: dependencies missing" "run: npm ci"
else
  out=$(npm test --silent 2>&1)
  tests=$(printf '%s\n' "$out" | sed -n 's/^ℹ tests \([0-9]*\)/\1/p')
  fails=$(printf '%s\n' "$out" | sed -n 's/^ℹ fail \([0-9]*\)/\1/p')
  if [ "${fails:-1}" = "0" ] && [ "${tests:-0}" -gt 0 ]; then pass "node tests: $tests ran, 0 failed"
  else fail "node tests: ${tests:-0} ran, ${fails:-?} failed" "$(printf '%s\n' "$out" | grep -E '✖|Error' | head -20)"; fi

  out=$(npx tsc -p tsconfig.json --noEmit 2>&1) && pass "typecheck" || fail "typecheck" "$out"

  # What a git install runs: the compiled entry, loading schema/ and
  # renderer.json from the package root, with no .ts imports left.
  rm -rf dist
  if out=$(npx tsc -p tsconfig.json 2>&1); then
    out=$(node --input-type=module -e '
      const p = (await import("./dist/index.js")).default;
      let tools = [];
      p.register({ id: "clawcards", pluginConfig: { teamId: "ABCDE12345" },
        logger: { info() {}, warn() {}, error() {} },
        registerService() {}, on() {},
        registerTool(f) { tools = f({}).map((t) => t.name); },
        runtime: { state: { openKeyedStoreV2() { throw new Error("unused"); } }, system: { enqueueSessionEvent() {} } } });
      const card = await import("./dist/card.js");
      card.cardUrl({ v: 2, minRenderer: 2, id: "x", summary: "s", body: [{ type: "text", text: "hi" }], actions: [] });
      console.log(tools.join(","));' 2>&1)
    if [ $? -eq 0 ] && ! grep -l '\.ts"' dist/*.js >/dev/null 2>&1; then pass "built entry loads: $out"
    else fail "built entry" "$out"; fi
  else
    fail "build" "$out"
  fi
  rm -rf dist
fi

echo "SUMMARY: $ok ok, $failed failed, $skipped skipped"
[ $failed -eq 0 ]
