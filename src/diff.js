// Line diff (Myers O(ND)) with no dependencies.
//
// An edit says: replace base[start .. start+del) with `ins`.
// Edits are returned in order and never touch each other.

/** @typedef {{ start: number, del: number, ins: string[] }} Edit */

// Beyond this many differing lines we stop searching for a minimal diff and
// report the whole differing middle as one edit. Keeps memory bounded.
const MAX_D = 3000;

/**
 * @param {string[]} a base lines
 * @param {string[]} b new lines
 * @param {(line: string) => string} [key] maps a line to what is compared
 * @returns {Edit[]}
 */
export function diffLines(a, b, key = (s) => s) {
  const ids = new Map();
  const id = (s) => {
    const k = key(s);
    let v = ids.get(k);
    if (v === undefined) {
      v = ids.size;
      ids.set(k, v);
    }
    return v;
  };
  const A = Int32Array.from(a, (s) => id(s));
  const B = Int32Array.from(b, (s) => id(s));
  const n = A.length;
  const m = B.length;

  let pre = 0;
  while (pre < n && pre < m && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < n - pre && suf < m - pre && A[n - 1 - suf] === B[m - 1 - suf]) suf++;

  const a2 = A.subarray(pre, n - suf);
  const b2 = B.subarray(pre, m - suf);
  if (a2.length === 0 && b2.length === 0) return [];

  const ops = a2.length && b2.length ? myers(a2, b2) : null;
  if (!ops) return [{ start: pre, del: a2.length, ins: b.slice(pre, m - suf) }];

  /** @type {Edit[]} */
  const edits = [];
  let cur = null;
  for (let i = 0; i < ops.length; i += 3) {
    const x = ops[i + 1] + pre;
    if (!cur || cur.start + cur.del !== x) {
      cur = { start: x, del: 0, ins: [] };
      edits.push(cur);
    }
    if (ops[i] === 0) cur.del++;
    else cur.ins.push(b[ops[i + 2] + pre]);
  }
  return edits;
}

/**
 * Returns a flat array of triples [type, x, y] in forward order.
 * type 0: delete a[x]; type 1: insert b[y] in front of a[x].
 * Returns null when the inputs differ by more than MAX_D lines.
 */
function myers(a, b) {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_D);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  let found = -1;

  outer: for (let d = 0; d <= max; d++) {
    // Only the window [-d-1, d+1] is ever read back.
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break outer;
      }
    }
  }
  if (found < 0) return null;

  const rev = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const w = trace[d]; // w[j] === v[off - d - 1 + j] before round d
    const at = (k) => w[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
    }
    if (x === prevX) rev.push(1, prevX, prevY);
    else rev.push(0, prevX, prevY);
    x = prevX;
    y = prevY;
  }

  const ops = new Array(rev.length);
  for (let i = rev.length - 3, j = 0; i >= 0; i -= 3, j += 3) {
    ops[j] = rev[i];
    ops[j + 1] = rev[i + 1];
    ops[j + 2] = rev[i + 2];
  }
  return ops;
}

/** Apply edits to base lines. */
export function applyEdits(base, edits) {
  const out = [];
  let pos = 0;
  for (const e of edits) {
    for (; pos < e.start; pos++) out.push(base[pos]);
    for (const line of e.ins) out.push(line);
    pos = e.start + e.del;
  }
  for (; pos < base.length; pos++) out.push(base[pos]);
  return out;
}

/** Lines of `a` that survive in `b`, in order (a common subsequence). */
export function commonLines(a, b, key) {
  const edits = diffLines(a, b, key);
  const out = [];
  let pos = 0;
  for (const e of edits) {
    for (; pos < e.start; pos++) out.push(a[pos]);
    pos = e.start + e.del;
  }
  for (; pos < a.length; pos++) out.push(a[pos]);
  return out;
}

/**
 * Unified-style rows for showing `next` against `base`.
 * @returns {{ t: ' ' | '-' | '+', s: string }[]}
 */
export function diffRows(base, next, key) {
  const rows = [];
  let pos = 0;
  for (const e of diffLines(base, next, key)) {
    for (; pos < e.start; pos++) rows.push({ t: ' ', s: base[pos] });
    for (let i = 0; i < e.del; i++) rows.push({ t: '-', s: base[e.start + i] });
    for (const s of e.ins) rows.push({ t: '+', s });
    pos = e.start + e.del;
  }
  for (; pos < base.length; pos++) rows.push({ t: ' ', s: base[pos] });
  return rows;
}
