// Terminal report.

import { pct } from '../score.js';
import {
  ORDER,
  KIND_HINT,
  ids,
  names,
  where,
  sides,
  variantView,
  variantNote,
  variantTags,
  fileSummary,
  statusCell,
  checkText,
} from './common.js';

const ANSI = /\x1b\[[0-9;]*m/g;
const len = (s) => s.replace(ANSI, '').length;
const pad = (s, w) => s + ' '.repeat(Math.max(0, w - len(s)));

function palette(on) {
  const wrap = (code) => (s) => (on ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    blue: wrap('34'),
    magenta: wrap('35'),
    cyan: wrap('36'),
  };
}

function table(rows, gap = 2) {
  const widths = [];
  for (const r of rows) r.forEach((c, i) => (widths[i] = Math.max(widths[i] || 0, len(c))));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : pad(c, widths[i]))).join(' '.repeat(gap)).trimEnd());
}

/**
 * @param {any} model
 * @param {{ color?: boolean, only?: Set<string> | null, all?: boolean, stat?: boolean, maxLines?: number, key?: (s: string) => string }} opts
 */
export function renderText(model, opts = {}) {
  const c = palette(Boolean(opts.color));
  const maxLines = opts.maxLines ?? 30;
  const kindColor = { contested: c.red, solo: c.yellow, minority: c.yellow, majority: c.cyan, unanimous: c.green };
  const out = [];
  const n = model.attempts.length;
  const { scores, checks, suggestion } = model;

  out.push(`${c.bold('quorum-diff')}  ${n} attempts against ${model.base.label}`);
  out.push('');

  const head = ['', 'attempt', 'files', 'lines', ...(checks ? ['check'] : []), 'agrees', 'vs majority', 'solo'].map((h) => c.dim(h));
  const rows = [head];
  model.attempts.forEach((a, i) => {
    const s = scores.attempts[i];
    const against = s.missed + s.dissent;
    const row = [
      c.bold(a.id),
      a.name + (a.dirty ? c.dim(' *') : ''),
      String(s.files),
      `${c.green('+' + s.adds)} ${c.red('-' + s.dels)}`,
    ];
    if (checks) row.push(checks[i].ok ? c.green(checkText(checks[i])) : c.red(checkText(checks[i])));
    row.push(pct(s.agreement), against ? c.yellow(String(against)) : '0', s.solo ? c.yellow(String(s.solo)) : '0');
    rows.push(row);
  });
  for (const line of table(rows)) out.push('  ' + line);
  if (model.attempts.some((a) => a.dirty)) out.push(c.dim('  * includes uncommitted work'));
  out.push('');

  if (suggestion) {
    if (suggestion.pick === null) out.push(`  ${c.bold('No clear pick:')} ${suggestion.why}`);
    else {
      const a = model.attempts[suggestion.pick];
      out.push(`  ${c.bold('Suggested starting point:')} ${a.id} ${a.name} — ${suggestion.why}`);
    }
    out.push('');
  }

  const total = ORDER.reduce((s, k) => s + scores.totals[k], 0);
  if (total === 0) {
    out.push('  No attempt changed anything against the base.');
    return out.join('\n') + '\n';
  }
  const parts = ORDER.filter((k) => scores.totals[k]).map((k) => kindColor[k](`${scores.totals[k]} ${k}`));
  out.push(`  ${total} changed region${total > 1 ? 's' : ''}: ${parts.join(c.dim(' · '))}`);
  out.push('');

  if (n > 2) {
    out.push(c.dim('  agreement between attempts'));
    const m = [['', ...model.attempts.map((a) => c.bold(a.id))]];
    model.attempts.forEach((a, i) => {
      m.push([c.bold(a.id), ...scores.matrix[i].map((v, j) => (i === j ? c.dim('–') : pct(v)))]);
    });
    for (const line of table(m, 3)) out.push('  ' + line);
    out.push('');
  }

  out.push(c.dim('  files'));
  const frows = [['', ...model.attempts.map((a) => c.bold(a.id)), '']];
  for (const f of model.files) {
    frows.push([f.path, ...f.stats.map((s) => (s ? s.status : c.dim(statusCell(s)))), c.dim(fileSummary(f))]);
  }
  for (const line of table(frows)) out.push('  ' + line);
  out.push('');

  if (opts.stat) return out.join('\n');

  for (const kind of ORDER) {
    if (opts.only && !opts.only.has(kind)) continue;
    const items = [];
    for (const file of model.files) for (const region of file.regions) if (region.kind === kind) items.push({ file, region });
    if (!items.length) continue;
    const collapsed = kind === 'unanimous' && !opts.all && !(opts.only && opts.only.has(kind));
    out.push(`${kindColor[kind](c.bold(kind.toUpperCase()))} ${c.dim(`(${items.length}) ${KIND_HINT[kind]}`)}`);
    out.push('');
    for (const { file, region } of items) {
      if (collapsed) {
        const v = region.variants[0];
        const size = v.lines ? `${v.lines.length} line${v.lines.length === 1 ? '' : 's'}` : variantNote(v);
        out.push(`  ${where(file, region)}  ${c.dim(size)}`);
        continue;
      }
      out.push(`  ${c.bold(where(file, region))}  ${c.dim(sides(model, region))}`);
      region.variants.forEach((v, vi) => {
        const last = vi === region.variants.length - 1;
        const { rows, against } = variantView(region, v, vi, opts.key);
        const versus = against ? c.dim(`  · shown against ${ids(model, against)}`) : '';
        out.push(`  ${vi === 0 ? '┌' : '├'} ${c.bold(ids(model, v.attempts))} ${c.dim(names(model, v.attempts))}${versus}`);
        for (const tag of variantTags(model, v)) out.push(`  │ ${c.dim(`(${tag})`)}`);
        const note = variantNote(v);
        if (note && (v.deleted || v.lines === null || rows.length === 0)) out.push(`  │ ${c.dim(note)}`);
        if (!v.deleted) {
          const shown = maxLines > 0 ? rows.slice(0, maxLines) : rows;
          for (const r of shown) {
            const text = `${r.t}${r.s}`;
            out.push(`  │ ${r.t === '+' ? c.green(text) : r.t === '-' ? c.red(text) : c.dim(text)}`);
          }
          if (shown.length < rows.length) out.push(`  │ ${c.dim(`… ${rows.length - shown.length} more lines`)}`);
        }
        if (last) out.push('  └');
      });
      out.push('');
    }
    if (collapsed) {
      out.push(c.dim('  (pass --all to print these in full)'));
      out.push('');
    }
  }

  return out.join('\n');
}
