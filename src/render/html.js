// Self-contained HTML report: no external assets, works offline.

import { pct } from '../score.js';
import { supporters } from '../analyze.js';
import { ORDER, KIND_HINT, ids, names, where, variantView, variantNote, variantTags, fileSummary, checkText } from './common.js';

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

const CSS = `
:root {
  color-scheme: light dark;
  --bg: #f6f7f9; --panel: #ffffff; --text: #1c2026; --muted: #667085; --line: #e3e6eb;
  --code: #f9fafb; --add: #e6f6ea; --add-text: #135c2c; --del: #fdecec; --del-text: #8f1d1d;
  --contested: #d92d20; --solo: #b7791f; --minority: #b7791f; --majority: #2563eb; --unanimous: #1a8f4c;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #101216; --panel: #181b21; --text: #e6e8ec; --muted: #98a2b3; --line: #2a2f38;
    --code: #14171c; --add: #12301d; --add-text: #8fdca8; --del: #3a1717; --del-text: #f2a3a3;
    --contested: #f97066; --solo: #e0a94a; --minority: #e0a94a; --majority: #6ea0ff; --unanimous: #4cc38a;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1280px; margin: 0 auto; padding: 32px 24px 80px; }
h1 { font-size: 22px; margin: 0 0 4px; letter-spacing: -0.01em; }
h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin: 36px 0 12px; font-weight: 600; }
.sub { color: var(--muted); margin: 0 0 24px; }
code, pre, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; }
.card.pick { border-color: var(--unanimous); box-shadow: 0 0 0 1px var(--unanimous) inset; }
.card .top { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.tag { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 22px; padding: 0 6px; border-radius: 6px; background: var(--text); color: var(--panel); font-weight: 700; font-size: 12px; }
.name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pill { margin-left: auto; font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); white-space: nowrap; }
.pill.ok { color: var(--unanimous); border-color: var(--unanimous); }
.pill.bad { color: var(--contested); border-color: var(--contested); }
.meter { height: 6px; border-radius: 3px; background: var(--line); overflow: hidden; margin: 4px 0 10px; }
.meter i { display: block; height: 100%; background: var(--majority); }
.kv { display: flex; justify-content: space-between; color: var(--muted); font-size: 12.5px; }
.kv b { color: var(--text); font-weight: 600; }
.plus { color: var(--add-text); } .minus { color: var(--del-text); }
.note { margin: 16px 0 0; padding: 12px 16px; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; }
table { border-collapse: collapse; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
th, td { padding: 6px 12px; border-bottom: 1px solid var(--line); text-align: left; font-size: 13px; }
tr:last-child td { border-bottom: 0; }
th { color: var(--muted); font-weight: 600; }
td.c, th.c { text-align: center; }
td.dim { color: var(--muted); }
.chips { display: flex; flex-wrap: wrap; gap: 8px; position: sticky; top: 0; background: var(--bg); padding: 10px 0; z-index: 2; }
.chip { cursor: pointer; user-select: none; border: 1px solid var(--line); background: var(--panel); color: var(--text); border-radius: 999px; padding: 5px 12px; font: inherit; font-size: 13px; display: inline-flex; gap: 6px; align-items: center; }
.chip::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--k); }
.chip[aria-pressed="false"] { opacity: 0.45; }
.k-contested { --k: var(--contested); } .k-solo { --k: var(--solo); } .k-minority { --k: var(--minority); }
.k-majority { --k: var(--majority); } .k-unanimous { --k: var(--unanimous); }
.file { margin-top: 28px; }
.file > header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px; margin-bottom: 10px; }
.file .path { font-weight: 600; font-size: 14px; }
.file .sum { color: var(--muted); font-size: 12.5px; }
.region { background: var(--panel); border: 1px solid var(--line); border-left: 4px solid var(--k); border-radius: 8px; margin-bottom: 10px; }
.region > summary { list-style: none; cursor: pointer; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 9px 14px; }
.region > summary::-webkit-details-marker { display: none; }
.kind { color: var(--k); font-weight: 700; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
.loc { color: var(--muted); }
.who { margin-left: auto; color: var(--muted); font-size: 12.5px; }
.variants { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 1px; border-top: 1px solid var(--line); overflow: hidden; border-radius: 0 0 8px 0; }
.variant { background: var(--panel); min-width: 0; box-shadow: 0 0 0 1px var(--line); }
.variant > header { padding: 7px 14px; display: flex; gap: 8px; align-items: center; border-bottom: 1px solid var(--line); font-size: 12.5px; }
.variant > header .names { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.variant .msg { padding: 10px 14px; color: var(--muted); font-style: italic; }
pre { margin: 0; padding: 8px 0; background: var(--code); overflow: auto; max-height: 520px; }
pre span { display: block; padding: 0 14px; white-space: pre; min-height: 1.5em; }
pre .a { background: var(--add); color: var(--add-text); }
pre .d { background: var(--del); color: var(--del-text); }
pre .x { color: var(--muted); }
body.hide-contested .region.k-contested, body.hide-solo .region.k-solo, body.hide-minority .region.k-minority,
body.hide-majority .region.k-majority, body.hide-unanimous .region.k-unanimous { display: none; }
footer { margin-top: 48px; color: var(--muted); font-size: 12.5px; }
`;

const JS = `
document.querySelectorAll('.chip').forEach(function (chip) {
  chip.addEventListener('click', function () {
    var on = chip.getAttribute('aria-pressed') !== 'true';
    chip.setAttribute('aria-pressed', String(on));
    document.body.classList.toggle('hide-' + chip.dataset.kind, !on);
    document.querySelectorAll('.file').forEach(function (f) {
      var any = Array.prototype.some.call(f.querySelectorAll('.region'), function (r) {
        return getComputedStyle(r).display !== 'none';
      });
      f.style.display = any ? '' : 'none';
    });
  });
});
`;

export function renderHtml(model, opts = {}) {
  const { scores, checks, suggestion } = model;
  const n = model.attempts.length;
  const h = [];
  const title = `quorum-diff: ${n} attempts against ${model.base.label}`;

  h.push(`<!doctype html><html lang="en"><head><meta charset="utf-8">`);
  h.push(`<meta name="viewport" content="width=device-width, initial-scale=1">`);
  h.push(`<title>${esc(title)}</title><style>${CSS}</style></head><body><main>`);
  h.push(`<h1>quorum-diff</h1><p class="sub">${n} attempts against <code>${esc(model.base.label)}</code></p>`);

  h.push(`<div class="cards">`);
  model.attempts.forEach((a, i) => {
    const s = scores.attempts[i];
    const pick = suggestion && suggestion.pick === i;
    h.push(`<div class="card${pick ? ' pick' : ''}"><div class="top"><span class="tag">${esc(a.id)}</span>`);
    h.push(`<span class="name" title="${esc(a.spec)}">${esc(a.name)}</span>`);
    if (checks) h.push(`<span class="pill ${checks[i].ok ? 'ok' : 'bad'}">${esc(checkText(checks[i]))}</span>`);
    else if (pick) h.push(`<span class="pill ok">suggested</span>`);
    h.push(`</div>`);
    h.push(`<div class="kv"><span>agrees with the others</span><b>${pct(s.agreement)}</b></div>`);
    h.push(`<div class="meter"><i style="width:${Math.round((s.agreement ?? 0) * 100)}%"></i></div>`);
    h.push(`<div class="kv"><span>files</span><b>${s.files}</b></div>`);
    h.push(`<div class="kv"><span>lines</span><b><span class="plus">+${s.adds}</span> <span class="minus">−${s.dels}</span></b></div>`);
    h.push(`<div class="kv"><span>against the majority</span><b>${s.missed + s.dissent}</b></div>`);
    h.push(`<div class="kv"><span>solo regions</span><b>${s.solo}</b></div>`);
    if (a.dirty) h.push(`<div class="kv"><span>includes uncommitted work</span></div>`);
    h.push(`</div>`);
  });
  h.push(`</div>`);

  if (suggestion) {
    if (suggestion.pick === null) h.push(`<p class="note"><b>No clear pick.</b> ${esc(suggestion.why)}.</p>`);
    else {
      const a = model.attempts[suggestion.pick];
      h.push(`<p class="note"><b>Suggested starting point: ${esc(a.id)} ${esc(a.name)}.</b> ${esc(suggestion.why)}. A heuristic, not a verdict.</p>`);
    }
  }

  const total = ORDER.reduce((s, k) => s + scores.totals[k], 0);
  if (!total) {
    h.push(`<p class="note">No attempt changed anything against the base.</p></main></body></html>`);
    return h.join('');
  }

  if (n > 2) {
    h.push(`<h2>Agreement between attempts</h2><table><tr><th></th>${model.attempts.map((a) => `<th class="c">${esc(a.id)}</th>`).join('')}</tr>`);
    model.attempts.forEach((a, i) => {
      h.push(`<tr><th>${esc(a.id)} <span style="font-weight:400">${esc(a.name)}</span></th>`);
      scores.matrix[i].forEach((v, j) => {
        if (i === j) h.push(`<td class="c dim">–</td>`);
        else {
          const alpha = v === null ? 0 : (0.08 + v * 0.42).toFixed(2);
          h.push(`<td class="c" style="background:rgba(37,99,235,${alpha})">${pct(v)}</td>`);
        }
      });
      h.push(`</tr>`);
    });
    h.push(`</table>`);
  }

  h.push(`<h2>Files</h2><table><tr><th>file</th>${model.attempts.map((a) => `<th class="c">${esc(a.id)}</th>`).join('')}<th>regions</th></tr>`);
  model.files.forEach((f, fi) => {
    h.push(`<tr><td><a class="mono" href="#f${fi}" style="color:inherit">${esc(f.path)}</a></td>`);
    for (const s of f.stats) h.push(`<td class="c${s ? '' : ' dim'}">${s ? esc(s.status) : '·'}</td>`);
    h.push(`<td class="dim">${esc(fileSummary(f))}</td></tr>`);
  });
  h.push(`</table>`);

  h.push(`<h2>Regions</h2><div class="chips">`);
  for (const k of ORDER) {
    if (!scores.totals[k]) continue;
    h.push(`<button type="button" class="chip k-${k}" data-kind="${k}" aria-pressed="true" title="${esc(KIND_HINT[k])}">${k} <b>${scores.totals[k]}</b></button>`);
  }
  h.push(`</div>`);

  // Files with something to decide come first; the files table above keeps path order.
  const rank = Object.fromEntries(ORDER.map((k, i) => [k, i]));
  const urgency = (f) => Math.min(ORDER.length, ...f.regions.map((r) => rank[r.kind]));
  const byUrgency = model.files.map((f, fi) => ({ f, fi })).sort((p, q) => urgency(p.f) - urgency(q.f) || p.fi - q.fi);
  byUrgency.forEach(({ f, fi }) => {
    h.push(`<section class="file" id="f${fi}"><header><span class="path mono">${esc(f.path)}</span><span class="sum">${esc(fileSummary(f))}</span></header>`);
    const regions = [...f.regions].sort((p, q) => rank[p.kind] - rank[q.kind] || p.start - q.start);
    for (const r of regions) {
      const open = r.kind !== 'unanimous' ? ' open' : '';
      h.push(`<details class="region k-${r.kind}"${open}><summary><span class="kind">${r.kind}</span>`);
      h.push(`<span class="loc mono">${esc(where(f, r))}</span>`);
      const who = r.variants.map((v) => ids(model, supporters(v))).join(' vs ');
      const rest = r.untouched.length && r.untouched.length < n ? ` · untouched: ${ids(model, r.untouched)}` : '';
      h.push(`<span class="who">${esc(who + rest)}</span></summary><div class="variants">`);
      r.variants.forEach((v, vi) => {
        const { rows, against } = variantView(r, v, vi, opts.key);
        h.push(`<div class="variant"><header>${v.attempts.map((i) => `<span class="tag">${esc(model.attempts[i].id)}</span>`).join('')}`);
        h.push(`<span class="names">${esc(names(model, v.attempts))}${against ? ` · shown against ${esc(ids(model, against))}` : ''}</span></header>`);
        for (const tag of variantTags(model, v)) h.push(`<div class="msg">${esc(tag)}</div>`);
        const note = variantNote(v);
        if (note && (v.deleted || v.lines === null || rows.length === 0)) h.push(`<div class="msg">${esc(note)}</div>`);
        if (!v.deleted && rows.length) {
          h.push(`<pre>`);
          for (const row of rows) {
            const cls = row.t === '+' ? 'a' : row.t === '-' ? 'd' : 'x';
            h.push(`<span class="${cls}">${row.t}${esc(row.s)}</span>`);
          }
          h.push(`</pre>`);
        }
        h.push(`</div>`);
      });
      h.push(`</div></details>`);
    }
    h.push(`</section>`);
  });

  h.push(`<footer>Generated by quorum-diff. Agreement: of the regions either attempt touched, the share where both made the same change.</footer>`);
  h.push(`</main><script>${JS}</script></body></html>`);
  return h.join('');
}
