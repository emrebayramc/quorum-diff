// N-way analysis: given one base and N versions of a file, find the regions
// that were changed and say how much the attempts agree on each of them.
//
// This module is pure. It knows nothing about git.

import { diffLines, commonLines } from './diff.js';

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
 * @returns {{ regions: Region[], edits: import('./diff.js').Edit[][] }}
 */
export function analyzeLines(base, versions, key = (s) => s) {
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
      const sig = lines.map(key).join('\n');
      const g = groups.get(sig);
      if (g) g.attempts.push(i);
      else groups.set(sig, { attempts: [i], lines });
    }
    const variants = [...groups.values()].sort(
      (p, q) => q.attempts.length - p.attempts.length || p.attempts[0] - q.attempts[0],
    );
    return {
      kind: classify(variants.map((v) => v.attempts.length), n),
      start: c.lo,
      end: c.hi,
      base: base.slice(c.lo, c.hi),
      variants,
      untouched,
      pos,
    };
  });

  return { regions, edits };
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
export function analyzeEntry(entry, key = (s) => s) {
  const { path, base, sides } = entry;
  const n = sides.length;
  const stats = sides.map((s) => (s ? { status: s.status, adds: 0, dels: 0 } : null));
  const notes = [];
  const file = { path, isNew: !base, stats, regions: [], notes };

  sides.forEach((s, i) => {
    if (s?.renamedTo) notes.push({ attempt: i, text: `renamed to ${s.renamedTo}` });
    if (s && base && s.status !== 'D' && s.mode !== base.mode) {
      notes.push({ attempt: i, text: `mode ${base.mode} → ${s.mode}` });
    }
  });

  const opaque = (base && base.opaque) || sides.some((s) => s && s.opaque);
  if (opaque) {
    file.regions.push(opaqueRegion(sides));
    return file;
  }

  if (base) {
    const versions = sides.map((s) => {
      if (!s) return null;
      if (s.status === 'D') return [];
      return s.sha === base.sha ? null : s.lines;
    });
    const { regions, edits } = analyzeLines(base.lines, versions, key);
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
  const sig = (i) => sides[i].lines.map(key).join('\n');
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
  const { regions } = analyzeLines(skeleton, versions, key);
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

function opaqueRegion(sides) {
  const n = sides.length;
  const groups = new Map();
  const untouched = [];
  sides.forEach((s, i) => {
    if (!s) return untouched.push(i);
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
