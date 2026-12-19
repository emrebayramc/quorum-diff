// Markdown report: for a PR comment, or to hand to an agent acting as judge.

import { pct } from '../score.js';
import { ORDER, KIND_HINT, ids, names, where, sides, variantView, variantNote, variantTags, fileSummary, checkText } from './common.js';

const esc = (s) => String(s).replace(/\|/g, '\\|');
/** Inline code that survives backticks in the text (a file can be named `a\`b`). */
const code = (s) => {
  const text = String(s);
  const longest = Math.max(0, ...(text.match(/`+/g) || []).map((m) => m.length));
  const fence = '`'.repeat(longest + 1);
  return longest ? `${fence} ${text} ${fence}` : `\`${text}\``;
};

// A fence longer than any run of backticks inside the block.
function fence(lines) {
  let longest = 2;
  for (const l of lines) for (const m of l.match(/`+/g) || []) longest = Math.max(longest, m.length);
  return '`'.repeat(longest + 1);
}

export function renderMarkdown(model, opts = {}) {
  const maxLines = opts.maxLines ?? 60;
  const { scores, checks, suggestion } = model;
  const n = model.attempts.length;
  const out = [];

  out.push(`# quorum-diff: ${n} attempts against ${model.base.label}`);
  out.push('');
  out.push(`| | attempt | files | lines |${checks ? ' check |' : ''} agrees with others | against majority | solo regions |`);
  out.push(`|---|---|---|---|${checks ? '---|' : ''}---|---|---|`);
  model.attempts.forEach((a, i) => {
    const s = scores.attempts[i];
    const cells = [
      `**${a.id}**`,
      esc(a.name) + (a.dirty ? ' (uncommitted work included)' : ''),
      s.files,
      `+${s.adds} −${s.dels}`,
      ...(checks ? [checkText(checks[i])] : []),
      pct(s.agreement),
      s.missed + s.dissent,
      s.solo,
    ];
    out.push(`| ${cells.join(' | ')} |`);
  });
  out.push('');

  if (suggestion) {
    if (suggestion.pick === null) out.push(`**No clear pick:** ${suggestion.why}.`);
    else {
      const a = model.attempts[suggestion.pick];
      out.push(`**Suggested starting point:** ${a.id} (${a.name}): ${suggestion.why}. This is a heuristic, not a verdict.`);
    }
    out.push('');
  }

  const total = ORDER.reduce((s, k) => s + scores.totals[k], 0);
  if (!total) {
    out.push('No attempt changed anything against the base.');
    return out.join('\n') + '\n';
  }
  out.push(`**${total} changed regions:** ${ORDER.filter((k) => scores.totals[k]).map((k) => `${scores.totals[k]} ${k}`).join(' · ')}`);
  out.push('');

  out.push('## Files');
  out.push('');
  out.push(`| file | ${model.attempts.map((a) => a.id).join(' | ')} | regions |`);
  out.push(`|---|${model.attempts.map(() => '---').join('|')}|---|`);
  for (const f of model.files) {
    out.push(`| ${code(esc(f.path))} | ${f.stats.map((s) => (s ? s.status : '·')).join(' | ')} | ${fileSummary(f)} |`);
  }
  out.push('');

  if (opts.stat) return out.join('\n');

  for (const kind of ORDER) {
    if (opts.only && !opts.only.has(kind)) continue;
    const items = [];
    for (const file of model.files) for (const region of file.regions) if (region.kind === kind) items.push({ file, region });
    if (!items.length) continue;
    out.push(`## ${kind[0].toUpperCase() + kind.slice(1)} (${items.length})`);
    out.push('');
    out.push(`_${KIND_HINT[kind]}_`);
    out.push('');
    const collapsed = kind === 'unanimous' && !opts.all && !(opts.only && opts.only.has(kind));
    if (collapsed) {
      for (const { file, region } of items) {
        const v = region.variants[0];
        out.push(`- ${code(where(file, region))} (${v.lines ? `${v.lines.length} lines` : variantNote(v)})`);
      }
      out.push('');
      continue;
    }
    for (const { file, region } of items) {
      out.push(`### ${code(where(file, region))}`);
      out.push('');
      out.push(sides(model, region).trim());
      out.push('');
      region.variants.forEach((v, vi) => {
        const { rows, against } = variantView(region, v, vi, opts.key);
        out.push(`**${ids(model, v.attempts)}** (${names(model, v.attempts)})${against ? `, shown against ${ids(model, against)}` : ''}`);
        out.push('');
        for (const tag of variantTags(model, v)) out.push(`_${tag}_`, '');
        const note = variantNote(v);
        if (note && (v.deleted || v.lines === null || rows.length === 0)) {
          out.push(`_${note}_`);
          out.push('');
        }
        if (!v.deleted && rows.length) {
          const shown = maxLines > 0 ? rows.slice(0, maxLines) : rows;
          const body = shown.map((r) => `${r.t}${r.s}`);
          if (shown.length < rows.length) body.push(`… ${rows.length - shown.length} more lines`);
          const f = fence(body);
          out.push(`${f}diff`, ...body, f, '');
        }
      });
    }
  }
  return out.join('\n');
}
