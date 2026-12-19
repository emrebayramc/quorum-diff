// Helpers shared by the renderers.

import { diffRows } from '../diff.js';
import { KINDS, supporters } from '../analyze.js';

export const KIND_LABEL = {
  contested: 'contested',
  solo: 'solo',
  minority: 'minority',
  majority: 'majority',
  unanimous: 'unanimous',
};

export const KIND_HINT = {
  contested: 'the attempts disagree here: this is a decision to make',
  solo: 'only one attempt did this: needed, or scope creep?',
  minority: 'a few attempts did this, the others left it alone',
  majority: 'most attempts made the same change',
  unanimous: 'every attempt made the same change',
};

/** Review order: what needs a human first. */
export const ORDER = KINDS;

export const ids = (model, attempts) => attempts.map((i) => model.attempts[i].id).join(' ');
export const names = (model, attempts) => attempts.map((i) => model.attempts[i].name).join(', ');

const META_LABEL = { name: 'file name', mode: 'file mode', eol: 'end of file' };

/** "src/a.ts:12-18", "src/a.ts (new file)", … */
export function where(file, region) {
  if (region.opaque) return `${file.path} (binary or non-text)`;
  if (region.meta) return `${file.path} (${META_LABEL[region.meta]})`;
  if (file.isNew) {
    if (region.skeleton) return `${file.path} (new file, shared lines)`;
    if (!file.skeleton) return `${file.path} (new file)`;
    const v = region.variants[0];
    const line = region.pos[v.attempts[0]];
    return `${file.path} (new file, near line ${line})`;
  }
  if (region.end === region.start) return `${file.path}:${region.start + 1} (insert)`;
  if (region.end - region.start === 1) return `${file.path}:${region.start + 1}`;
  return `${file.path}:${region.start + 1}-${region.end}`;
}

/** One-line description of who did what in a region. */
export function sides(model, region) {
  const n = model.attempts.length;
  const parts = region.variants.map((v) => ids(model, supporters(v)));
  let s = parts.join(' vs ');
  if (region.untouched.length && region.untouched.length < n) {
    s += `  (untouched: ${ids(model, region.untouched)})`;
  }
  return s;
}

/**
 * Rows to display for a variant. The first (most supported) version is shown
 * as a diff against the base. A later version that is mostly the same as the
 * first is shown as a diff against the first, so the disagreement stands out.
 * @returns {{ rows: { t: string, s: string }[], against: number[] | null }}
 */
export function variantView(region, variant, index, key) {
  if (variant.lines === null) return { rows: [], against: null };
  const top = region.variants[0];
  if (index > 0 && top.lines && top.lines.length && variant.lines.length) {
    const rows = diffRows(top.lines, variant.lines, key);
    const same = rows.filter((r) => r.t === ' ').length;
    if (same * 2 >= Math.max(top.lines.length, variant.lines.length)) return { rows, against: top.attempts };
  }
  if (!region.base || region.base.length === 0) {
    return { rows: variant.lines.map((s) => ({ t: '+', s })), against: null };
  }
  return { rows: diffRows(region.base, variant.lines, key), against: null };
}

/** Remarks about how a version's supporters differ among themselves. */
export function variantTags(model, variant) {
  const tags = [];
  for (const e of variant.elsewhere || []) tags.push(`${ids(model, e.attempts)} added the same lines at line ${e.line}`);
  if (variant.cosmetic) tags.push('blank lines differ');
  return tags;
}

export function variantNote(variant) {
  if (variant.deleted) return 'deletes the file';
  if (variant.lines === null) return `binary or non-text content ${variant.blob ?? ''}`.trim();
  if (variant.lines.length === 0) return 'removes these lines';
  return null;
}

/** Summary of a file's regions, e.g. "2 unanimous · 1 contested". */
export function fileSummary(file) {
  const counts = {};
  for (const r of file.regions) counts[r.kind] = (counts[r.kind] || 0) + 1;
  return ORDER.filter((k) => counts[k]).map((k) => `${counts[k]} ${k}`).join(' · ');
}

export function statusCell(stat) {
  if (!stat) return '·';
  return stat.status;
}

export const fmtMs = (ms) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);

export function checkText(check) {
  if (!check) return '';
  if (check.timedOut) return `timed out after ${fmtMs(check.ms)}`;
  return check.ok ? `pass ${fmtMs(check.ms)}` : `fail (exit ${check.code ?? '?'}) ${fmtMs(check.ms)}`;
}

/** Flat list of [file, region] in review order. */
export function reviewList(model, only) {
  const list = [];
  for (const kind of ORDER) {
    if (only && !only.has(kind)) continue;
    for (const file of model.files) {
      for (const region of file.regions) if (region.kind === kind) list.push({ file, region });
    }
  }
  return list;
}
