#!/usr/bin/env bash
# Builds a small repository in which three "agents" attempted the same task
# ("add retries to fetchJson"), each in its own worktree, then runs quorum-diff.
#
#   bash examples/demo.sh [target-dir]
#
# Nothing outside target-dir is touched.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
QD="node $HERE/../bin/quorum-diff.js"
ROOT="${1:-$(mktemp -d)/quorum-demo}"
REPO="$ROOT/repo"
G=(git -c user.name=demo -c user.email=demo@example.com -c commit.gpgsign=false)

rm -rf "$ROOT"
mkdir -p "$REPO/src" "$REPO/test"
cd "$REPO"
git init -q -b main

cat > package.json <<'EOF'
{ "name": "demo", "version": "1.0.0", "type": "module" }
EOF

cat > README.md <<'EOF'
# demo

Tiny HTTP helpers.

## Usage

    import { fetchJson } from './src/http.js';
EOF

cat > src/http.js <<'EOF'
// Small HTTP helpers.

const DEFAULT_TIMEOUT_MS = 5000;

export async function fetchJson(url, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`GET ${url} failed with ${res.status}`);
  }
  return res.json();
}

export function buildUrl(base, params) {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}
EOF

cat > test/http.test.js <<'EOF'
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchJson, buildUrl } from '../src/http.js';

test('buildUrl adds params', () => {
  assert.equal(buildUrl('https://x.test/a', { q: '1' }), 'https://x.test/a?q=1');
});

test('fetchJson returns the parsed body', async () => {
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ hi: 1 }) });
  assert.deepEqual(await fetchJson('https://x.test'), { hi: 1 });
});
EOF

"${G[@]}" add -A
"${G[@]}" commit -q -m "initial"

for name in claude codex gemini; do
  git worktree add -q -b "attempt/$name" "$ROOT/attempts/$name" main
done

# ---------------------------------------------------------------- shared bits
http_with_retry() { # $1 = retryable expression
  cat <<EOF
// Small HTTP helpers.
import { withRetry } from './retry.js';

const DEFAULT_TIMEOUT_MS = 5000;

export async function fetchJson(url, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = 3 } = {}) {
  return withRetry(async () => {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      const err = new Error(\`GET \${url} failed with \${res.status}\`);
      err.retryable = $1;
      throw err;
    }
    return res.json();
  }, { retries });
}

export function buildUrl(base, params) {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}
EOF
}

retry_js() { # $1 = backoff expression
  cat <<EOF
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withRetry(fn, { retries = 3, baseDelayMs = 20 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (err.retryable === false || attempt === retries) break;
      await sleep($1);
    }
  }
  throw lastError;
}
EOF
}

retry_test() {
  cat <<'EOF'

test('fetchJson retries on 503 and then succeeds', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls < 3) return { ok: false, status: 503 };
    return { ok: true, status: 200, json: async () => ({ hi: 1 }) };
  };
  assert.deepEqual(await fetchJson('https://x.test'), { hi: 1 });
  assert.equal(calls, 3);
});
EOF
}

readme_note() {
  cat <<'EOF'

## Retries

`fetchJson` retries failed requests up to `retries` times (default 3).
EOF
}

# --------------------------------------------------------------------- claude
cd "$ROOT/attempts/claude"
http_with_retry 'res.status >= 500 || res.status === 429' > src/http.js
retry_js 'baseDelayMs * 2 ** attempt' > src/retry.js
retry_test >> test/http.test.js
readme_note >> README.md
"${G[@]}" add -A
"${G[@]}" commit -q -m "Add retries to fetchJson"

# ---------------------------------------------------------------------- codex
# Same idea, linear backoff, no test, and two unrequested "cleanups":
# a longer default timeout and buildUrl returning a URL object (breaks a test).
cd "$ROOT/attempts/codex"
http_with_retry 'res.status >= 500 || res.status === 429' \
  | sed -e 's/DEFAULT_TIMEOUT_MS = 5000/DEFAULT_TIMEOUT_MS = 10000/' \
        -e 's/return url.toString();/return url;/' > src/http.js
retry_js 'baseDelayMs * (attempt + 1)' > src/retry.js
"${G[@]}" add -A
"${G[@]}" commit -q -m "Add retry support"

# --------------------------------------------------------------------- gemini
# Retries only on 5xx, capped backoff with jitter, extra doc page.
# Left uncommitted on purpose: quorum-diff reads worktrees as they are.
cd "$ROOT/attempts/gemini"
http_with_retry 'res.status >= 500' > src/http.js
retry_js 'Math.min(baseDelayMs * 2 ** attempt, 2000) + Math.random() * 10' > src/retry.js
retry_test >> test/http.test.js
readme_note >> README.md
mkdir -p docs
cat > docs/retries.md <<'EOF'
# Retries

Requests are retried on 5xx responses with capped exponential backoff.
EOF

cd "$REPO"
echo
echo "Demo repository: $REPO"
echo "Attempts:        $ROOT/attempts/{claude,codex,gemini}"
echo
set +e
$QD --worktrees --run 'node --test' --html "$ROOT/report.html" "${@:2}"
status=$?
echo
echo "HTML report: $ROOT/report.html"
exit $status
