// Turn analyzed regions into numbers people can act on.

import { KINDS, supporters } from './analyze.js';

/**
 * @param {{ regions: import('./analyze.js').Region[], stats: any[] }[]} files
 * @param {number} n
 */
export function score(files, n) {
  const totals = Object.fromEntries(KINDS.map((k) => [k, 0]));
  const attempts = Array.from({ length: n }, () => ({
    files: 0,
    adds: 0,
    dels: 0,
    regions: 0,
    withMajority: 0, // regions where it sided with a unanimous/majority change
    missed: 0, // majority changed this, it did not touch it
    dissent: 0, // majority changed this, it changed it differently
    solo: 0,
    contested: 0,
    agreement: null,
  }));
  const num = Array.from({ length: n }, () => new Array(n).fill(0));
  const den = Array.from({ length: n }, () => new Array(n).fill(0));

  for (const f of files) {
    f.stats.forEach((s, i) => {
      if (!s) return;
      attempts[i].files++;
      attempts[i].adds += s.adds;
      attempts[i].dels += s.dels;
    });
    for (const r of f.regions) {
      totals[r.kind]++;
      const group = new Array(n).fill(-1);
      r.variants.forEach((v, g) => supporters(v).forEach((i) => (group[i] = g)));
      const settled = r.kind === 'unanimous' || r.kind === 'majority';
      for (let i = 0; i < n; i++) {
        const a = attempts[i];
        if (group[i] >= 0) {
          a.regions++;
          if (r.kind === 'solo') a.solo++;
          if (r.kind === 'contested') a.contested++;
          if (settled) group[i] === 0 ? a.withMajority++ : a.dissent++;
        } else if (settled) {
          a.missed++;
        }
        for (let j = i + 1; j < n; j++) {
          if (group[i] < 0 && group[j] < 0) continue;
          // Every region counts the same. Weighting by size lets one long
          // free-form addition (a new test, say) drown out everything else.
          den[i][j]++;
          if (group[i] === group[j]) num[i][j]++;
        }
      }
    }
  }

  /** @type {(number | null)[][]} */
  const matrix = Array.from({ length: n }, () => new Array(n).fill(null));
  for (let i = 0; i < n; i++) {
    matrix[i][i] = 1;
    for (let j = i + 1; j < n; j++) {
      const v = den[i][j] ? num[i][j] / den[i][j] : null;
      matrix[i][j] = v;
      matrix[j][i] = v;
    }
  }
  for (let i = 0; i < n; i++) {
    const others = matrix[i].filter((v, j) => j !== i && v !== null);
    attempts[i].agreement = others.length ? others.reduce((s, v) => s + v, 0) / others.length : null;
  }

  return { totals, attempts, matrix };
}

/**
 * A heuristic starting point, not a verdict: among the attempts that pass the
 * check (when one was run), the one the others agree with most.
 */
export function suggest(scores, checks) {
  // An attempt that changed nothing is not a starting point.
  let pool = scores.attempts.map((_, i) => i).filter((i) => scores.attempts[i].regions > 0);
  if (!pool.length) return { pick: null, why: 'no attempt changed anything' };
  const reasons = [];
  if (checks) {
    const passing = pool.filter((i) => checks[i] && checks[i].ok);
    if (passing.length === 0) return { pick: null, why: 'no attempt that changed something passes the check' };
    if (passing.length === 1) {
      const others = checks.filter((c) => c && c.ok).length > 1;
      return { pick: passing[0], why: others ? 'the only attempt that changed something and passes the check' : 'the only attempt that passes the check' };
    }
    if (!checks.every((c) => c && c.ok)) reasons.push('passes the check');
    pool = passing;
  } else if (pool.length === 1) {
    return { pick: pool[0], why: 'the only attempt that changed anything' };
  }
  const rank = (i) => {
    const a = scores.attempts[i];
    return [a.agreement ?? 0, -(a.missed + a.dissent), -a.solo];
  };
  pool.sort((p, q) => {
    const x = rank(p);
    const y = rank(q);
    for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return y[k] - x[k];
    return p - q;
  });
  const [best, next] = pool;
  const tie = next !== undefined && rank(best).every((v, k) => v === rank(next)[k]);
  if (tie) return { pick: null, why: 'attempts are equally close to each other; read the contested regions' };
  const a = scores.attempts[best];
  if (a.agreement !== null) reasons.push(`closest to the other attempts (${pct(a.agreement)} agreement)`);
  const against = a.missed + a.dissent;
  reasons.push(against ? `goes against the majority in ${against} region${against > 1 ? 's' : ''}` : 'never goes against the majority');
  return { pick: best, why: reasons.join(', ') };
}

export const pct = (v) => (v === null || v === undefined ? '–' : `${Math.round(v * 100)}%`);
