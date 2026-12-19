// N-way analysis: given one base and N versions of a file, find the regions
// that were changed and say how much the attempts agree on each of them.
//
// This module is pure. It knows nothing about git.

import { diffLines, diffRows, commonLines } from './diff.js';

/**
 * Kinds, from "skim it" to "look here":
 *   unanimous  every attempt made the same change
 *   majority   more than half of the attempts made the same change
 *   minority   two or more (but not most) made the same change, nobody disagreed
 *   solo       exactly one attempt changed this
 *   contested  attempts changed this differently and no version has a majority
 */
export const KINDS = ['contested', 'solo', 'minority', 'majority', 'unanimous'];

/**
 * @param {number[]} sizes supporters of each changed variant, largest first
 * @param {number} n number of attempts
 */
export function classify(sizes, n) {
  const top = sizes[0];
  if (top === n) return 'unanimous';
  if (top * 2 > n) return 'majority';
  if (sizes.length > 1) return 'contested';
  return top === 1 ? 'solo' : 'minority';
}

/**
 * @typedef {object} Variant
 * @property {number[]} attempts indexes of the attempts that produced this text
 * @property {string[] | null} lines resulting text of the region (null: opaque)
 * @property {boolean} [deleted] the file was deleted
 * @property {string} [blob] short blob id for opaque variants
 * @property {boolean} [cosmetic] members differ from each other in blank lines only
 * @property {{ attempts: number[], lines: string[] }[]} [alts] the other exact texts in a cosmetic group
 * @property {{ attempts: number[], line: number }[]} [elsewhere] attempts that inserted the same lines at another place
 *
 * @typedef {object} Region
 * @property {string} kind
 * @property {number} start first base line of the region (0-based)
 * @property {number} end one past the last base line
 * @property {string[] | null} base base text of the region
 * @property {Variant[]} variants changed versions, most supported first
 * @property {number[]} untouched attempts that left this region alone
 * @property {(number | null)[]} pos 1-based line of the region in each attempt's file
 * @property {boolean} [skeleton] lines shared by every attempt that added the file
 * @property {boolean} [opaque] binary / too large / not a regular file
 */

/**
 * Cluster the edits of every version and compare the results.
 * @param {string[]} base
 * @param {(string[] | null)[]} versions null means "did not change the file"
 * @param {(s: string) => string} key
 * @param {{ strict?: boolean }} [opts] strict: compare exactly, see loosen()
 * @returns {{ regions: Region[], absorbed: Region[], edits: import('./diff.js').Edit[][] }}
 */
export function analyzeLines(base, versions, key = (s) => s, { strict = false } = {}) {
  const n = versions.length;
  const edits = versions.map((v) => (v ? diffLines(base, v, key) : []));

  const all = [];
  edits.forEach((list, i) => {
    for (const e of list) all.push({ i, lo: e.start, hi: e.start + e.del, e });
  });
  all.sort((p, q) => p.lo - q.lo || p.hi - q.hi);

  // Edits that overlap or touch belong to the same region, as in a git merge.
  const clusters = [];
  for (const it of all) {
    const c = clusters[clusters.length - 1];
    if (c && it.lo <= c.hi) {
      c.hi = Math.max(c.hi, it.hi);
      c.items.push(it);
    } else {
      clusters.push({ lo: it.lo, hi: it.hi, items: [it] });
    }
  }

  // Running line offset of each attempt, to locate regions in its own file.
  const shift = new Array(n).fill(0);

  const regions = clusters.map((c) => {
    const groups = new Map();
    const untouched = [];
    const pos = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (versions[i]) pos[i] = c.lo + shift[i] + 1;
      const mine = c.items.filter((it) => it.i === i);
      if (!mine.length) {
        untouched.push(i);
        continue;
      }
      const lines = [];
      let at = c.lo;
      for (const { e } of mine) {
        for (; at < e.start; at++) lines.push(base[at]);
        for (const s of e.ins) lines.push(s);
        at = e.start + e.del;
        shift[i] += e.ins.length - e.del;
      }
      for (; at < c.hi; at++) lines.push(base[at]);
      const sig = JSON.stringify(lines.map(key)); // [] and [''] must differ
      const g = groups.get(sig);
      if (g) g.attempts.push(i);
      else groups.set(sig, { attempts: [i], lines });
    }
    const variants = strict ? [...groups.values()] : mergeBlank([...groups.values()], key);
    return rank({ kind: '', start: c.lo, end: c.hi, base: base.slice(c.lo, c.hi), variants, untouched, pos }, n);
  });

  if (strict) return { regions, absorbed: [], edits };
  const absorbed = absorbMoved(regions, key, n);
  return { regions: regions.filter((r) => !absorbed.includes(r)), absorbed, edits };
}

/** Every attempt behind a version: those with this text here, plus those who put the same lines elsewhere. */
export function supporters(variant) {
  if (!variant.elsewhere) return variant.attempts;
  return [...variant.attempts, ...variant.elsewhere.flatMap((e) => e.attempts)].sort((a, b) => a - b);
}

/** Order a region's versions by support and set its kind. */
function rank(region, n) {
  const size = (v) => supporters(v).length;
  region.variants.sort((p, q) => size(q) - size(p) || p.attempts[0] - q.attempts[0]);
  region.kind = classify(region.variants.map(size), n);
  return region;
}

const blank = (s) => s.trim() === '';

/**
 * Versions that differ only in blank lines are one version. The text shown
 * (and used for a consensus branch) is the one most attempts wrote exactly.
 */
function mergeBlank(groups, key) {
  if (groups.length < 2) return groups;
  const loose = new Map();
  for (const g of groups) {
    const sig = g.lines.filter((s) => !blank(s)).map(key).join('\n');
    const list = loose.get(sig);
    if (list) list.push(g);
    else loose.set(sig, [g]);
  }
  return [...loose.values()].map((list) => {
    if (list.length === 1) return list[0];
    list.sort((p, q) => q.attempts.length - p.attempts.length || p.attempts[0] - q.attempts[0]);
    return {
      attempts: list.flatMap((g) => g.attempts).sort((a, b) => a - b),
      lines: list[0].lines,
      cosmetic: true,
      alts: list.slice(1),
    };
  });
}

// Short lines such as "}" or "break;" turn up in unrelated places. Only treat
// an insertion as "the same lines somewhere else" when it has some substance.
const MIN_MOVED_CHARS = 12;
// …and only when the two places are this close. The same line added to two
// different blocks further apart (two services in a compose file) is two changes.
const MAX_MOVED_GAP = 3;
const gap = (p, q) => Math.max(0, p.start - q.end, q.start - p.end);

/** The non-blank lines a version adds, if adding is all it does. */
function insertedSignature(region, variant, key) {
  const added = [];
  for (const row of diffRows(region.base, variant.lines, key)) {
    if (blank(row.s)) continue;
    if (row.t === '-') return null;
    if (row.t === '+') added.push(key(row.s.trim()));
  }
  const sig = added.join('\n');
  return sig.replace(/\s/g, '').length >= MIN_MOVED_CHARS ? sig : null;
}

/**
 * Two attempts can add the very same lines a line or two apart (a new entry in
 * a list, an early return before or after a blank line). Line by line those
 * are two unrelated solo changes; to a reviewer they are one change the
 * attempts agree on. Fold such a region into the one with more support.
 * @returns {Region[]} the regions that were folded into another one
 */
function absorbMoved(regions, key, n) {
  const bySig = new Map();
  for (const r of regions) {
    for (const v of r.variants) {
      const sig = insertedSignature(r, v, key);
      if (!sig) continue;
      const list = bySig.get(sig);
      if (list) list.push({ r, v });
      else bySig.set(sig, [{ r, v }]);
    }
  }
  // A group is one place and the places close to it. Closeness is measured
  // from that one place, never passed along from neighbour to neighbour: the
  // same line added to four blocks in a row is not one change.
  const groups = [];
  for (const all of bySig.values()) {
    let rest = [...all].sort((p, q) => p.r.start - q.r.start);
    while (rest.length) {
      const host = [...rest].sort((p, q) => q.v.attempts.length - p.v.attempts.length)[0];
      const near = rest.filter((it) => it !== host && gap(host.r, it.r) <= MAX_MOVED_GAP);
      groups.push([host, ...near]);
      rest = rest.filter((it) => it !== host && !near.includes(it));
    }
  }
  const absorbed = [];
  for (const list of groups) {
    if (list.length < 2) continue;
    const host = list[0];
    if (absorbed.includes(host.r)) continue;
    let changed = false;
    for (const other of list) {
      if (other.r === host.r || other.r.variants.length !== 1 || absorbed.includes(other.r)) continue;
      if (other.v.elsewhere) continue;
      if (!other.v.attempts.every((i) => host.r.untouched.includes(i))) continue;
      (host.v.elsewhere ||= []).push({ attempts: other.v.attempts, line: other.r.start + 1 });
      host.r.untouched = host.r.untouched.filter((i) => !other.v.attempts.includes(i));
      absorbed.push(other.r);
      changed = true;
    }
    if (changed) rank(host.r, n);
  }
  return absorbed;
}

/**
 * @typedef {object} Side
 * @property {string} status 'A' | 'M' | 'D' | 'R' | 'T'
 * @property {string} mode
 * @property {string} sha
 * @property {string[] | null} lines null when opaque or deleted
 * @property {boolean} [opaque]
 * @property {string} [renamedTo]
 *
 * @typedef {object} Entry
 * @property {string} path
 * @property {{ mode: string, sha: string, lines: string[] | null, opaque?: boolean } | null} base
 * @property {(Side | null)[]} sides one per attempt, null = untouched
 */

/**
 * Analyze one file across all attempts.
 * @param {Entry} entry
 * @param {(s: string) => string} key
 */
export function analyzeEntry(entry, key = (s) => s, opts = {}) {
  const { base, sides } = entry;
  const opaque = (base && base.opaque) || sides.some((s) => s && s.opaque);
  if (opaque) {
    const stats = sides.map((s) => (s ? { status: s.status, adds: 0, dels: 0 } : null));
    const content = opaqueRegion(sides, base);
    return { path: entry.path, isNew: !base, stats, regions: [...(content ? [content] : []), ...metaRegions(entry, ['name'])], absorbed: [] };
  }
  const file = analyzeText(entry, key, opts);
  file.regions.push(...metaRegions(entry));
  return file;
}

const MODE_NAME = { 100644: 'regular file', 100755: 'executable' };
const modeText = (m) => `mode ${m}${MODE_NAME[m] ? ` (${MODE_NAME[m]})` : ''}`;
const eolText = (eol) => (eol ? 'newline at end of file' : 'no newline at end of file');

/**
 * A file's name, its mode and whether it ends with a newline are not lines,
 * but attempts can agree or disagree on them like on anything else. Each
 * aspect some attempt changed becomes one region, so it is counted, shown and
 * can make a comparison contested.
 * @param {Entry} entry
 * @returns {Region[]}
 */
function metaRegions(entry, aspects = ['name', 'mode', 'eol']) {
  const { base, sides } = entry;
  const n = sides.length;
  const alive = sides.map((s, i) => (s && s.status !== 'D' ? i : -1)).filter((i) => i >= 0);
  const out = [];
  const add = (meta, baseText, valueOf, text) => {
    if (!aspects.includes(meta)) return;
    const groups = new Map();
    for (const i of alive) {
      const v = valueOf(sides[i]);
      if (v === undefined) continue;
      const g = groups.get(v);
      if (g) g.attempts.push(i);
      else groups.set(v, { attempts: [i], lines: [text(v)] });
    }
    if (!groups.size) return;
    const changed = new Set([...groups.values()].flatMap((g) => g.attempts));
    const untouched = sides.map((_, i) => i).filter((i) => !changed.has(i));
    const region = { kind: '', meta, start: 0, end: 0, base: baseText === null ? [] : [baseText], variants: [...groups.values()], untouched, pos: new Array(n).fill(null) };
    out.push(rank(region, n));
  };

  if (base) {
    const baseEol = base.eol !== false;
    add('name', entry.path, (s) => s.renamedTo || undefined, (v) => v);
    add('mode', modeText(base.mode), (s) => (s.mode !== base.mode ? s.mode : undefined), modeText);
    add('eol', eolText(baseEol), (s) => (s.eol === !baseEol ? s.eol : undefined), eolText);
  } else {
    // A new file has no earlier state; these only matter when its authors differ.
    const differ = (of) => new Set(alive.map((i) => of(sides[i]))).size > 1;
    if (differ((s) => s.mode)) add('mode', null, (s) => s.mode, modeText);
    if (differ((s) => s.eol)) add('eol', null, (s) => s.eol, eolText);
  }
  return out;
}

function analyzeText(entry, key, opts) {
  const { path, base, sides } = entry;
  const n = sides.length;
  const stats = sides.map((s) => (s ? { status: s.status, adds: 0, dels: 0 } : null));
  const file = { path, isNew: !base, stats, regions: [], absorbed: [] };

  if (base) {
    const versions = sides.map((s) => {
      if (!s) return null;
      if (s.status === 'D') return [];
      return s.sha === base.sha ? null : s.lines;
    });
    const { regions, absorbed, edits } = analyzeLines(base.lines, versions, key, opts);
    edits.forEach((list, i) => {
      for (const e of list) {
        stats[i].adds += e.ins.length;
        stats[i].dels += e.del;
      }
    });
    for (const r of regions) {
      for (const v of r.variants) {
        if (v.attempts.some((i) => sides[i].status === 'D')) v.deleted = true;
      }
    }
    file.regions = regions;
    file.absorbed = absorbed;
    return file;
  }

  // New file: there is no base to align against.
  const who = [];
  sides.forEach((s, i) => {
    if (s) {
      who.push(i);
      stats[i].adds = s.lines.length;
    }
  });
  const sig = (i) => JSON.stringify(sides[i].lines.map(key));
  const same = who.every((i) => sig(i) === sig(who[0]));
  if (who.length === 1 || same) {
    const pos = sides.map((s) => (s ? 1 : null));
    file.regions.push({
      kind: classify([who.length], n),
      start: 0,
      end: 0,
      base: [],
      variants: [{ attempts: who, lines: sides[who[0]].lines }],
      untouched: sides.map((_, i) => i).filter((i) => !sides[i]),
      pos,
    });
    return file;
  }

  // Several attempts added the same path with different content. Use the lines
  // they all share as a stand-in base, then align their differences against it.
  let skeleton = sides[who[0]].lines;
  for (const i of who.slice(1)) skeleton = commonLines(skeleton, sides[i].lines, key);
  const versions = sides.map((s) => (s ? s.lines : null));
  const { regions, absorbed } = analyzeLines(skeleton, versions, key, opts);
  file.absorbed = absorbed;
  if (skeleton.length) {
    file.regions.push({
      kind: classify([who.length], n),
      start: 0,
      end: 0,
      base: [],
      variants: [{ attempts: who, lines: skeleton }],
      untouched: sides.map((_, i) => i).filter((i) => !sides[i]),
      pos: sides.map((s) => (s ? 1 : null)),
      skeleton: true,
    });
  }
  file.skeleton = skeleton;
  file.regions.push(...regions);
  return file;
}

function opaqueRegion(sides, base) {
  const n = sides.length;
  const groups = new Map();
  const untouched = [];
  sides.forEach((s, i) => {
    // Renamed but otherwise as in the base: the name is its own region.
    const same = s && base && s.status !== 'D' && s.sha === base.sha && s.mode === base.mode;
    if (!s || same) return untouched.push(i);
    const sig = s.status === 'D' ? 'deleted' : `${s.sha}:${s.mode}`;
    const g = groups.get(sig);
    if (g) g.attempts.push(i);
    else {
      groups.set(sig, {
        attempts: [i],
        lines: null,
        deleted: s.status === 'D' || undefined,
        blob: s.status === 'D' ? undefined : s.sha.slice(0, 10),
      });
    }
  });
  if (!groups.size) return null;
  const variants = [...groups.values()].sort(
    (p, q) => q.attempts.length - p.attempts.length || p.attempts[0] - q.attempts[0],
  );
  return {
    kind: classify(variants.map((v) => v.attempts.length), n),
    start: 0,
    end: 0,
    base: null,
    variants,
    untouched,
    pos: sides.map(() => null),
    opaque: true,
  };
}
