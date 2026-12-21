/**
 * Does a scorer agree with the owner? The fast-fail question of P0: before any harness work counts, the automatic
 * score must rank videos the owner liked above the ones he did not. Measures: pairwise agreement (of every pair the
 * owner rated differently, the share the scorer orders the same way; ties by the scorer count half) and Spearman's rho.
 */
export type EvalItem = {id: string; owner: number; score?: number; note?: string};
export type EvalResult = {n: number; pairs: number; agree: number; pairwise: number; spearman: number; pass: boolean; worst: {a: string; b: string; owner: [number, number]; score: [number, number]}[]};
export type Thresholds = {pairwise: number; spearman: number; minItems: number};
export const DEFAULT_THRESHOLDS: Thresholds = {pairwise: 0.8, spearman: 0.6, minItems: 6};

/** Average ranks, ties sharing the mean rank (1-based). */
export const ranks = (xs: number[]): number[] => {
  const idx = xs.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  const r = new Array<number>(xs.length);
  for (let i = 0; i < idx.length;) {
    let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
};

export const spearman = (a: number[], b: number[]): number => {
  const ra = ranks(a), rb = ranks(b), n = a.length, m = (n + 1) / 2;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { num += (ra[i] - m) * (rb[i] - m); da += (ra[i] - m) ** 2; db += (rb[i] - m) ** 2; }
  return da && db ? num / Math.sqrt(da * db) : 0;
};

export const evaluate = (items: EvalItem[], t: Thresholds = DEFAULT_THRESHOLDS): EvalResult => {
  const xs = items.filter((x): x is EvalItem & {score: number} => typeof x.score === 'number' && Number.isFinite(x.score));
  let pairs = 0, agree = 0;
  const bad: EvalResult['worst'] = [];
  for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) {
    const o = Math.sign(xs[i].owner - xs[j].owner); if (!o) continue;
    pairs++;
    const s = Math.sign(xs[i].score - xs[j].score);
    if (s === o) agree++; else if (!s) agree += 0.5;
    else bad.push({a: xs[i].id, b: xs[j].id, owner: [xs[i].owner, xs[j].owner], score: [xs[i].score, xs[j].score]});
  }
  const pairwise = pairs ? agree / pairs : 0, rho = xs.length > 1 ? spearman(xs.map((x) => x.owner), xs.map((x) => x.score)) : 0;
  bad.sort((p, q) => Math.abs(q.owner[0] - q.owner[1]) - Math.abs(p.owner[0] - p.owner[1]));
  return {n: xs.length, pairs, agree, pairwise, spearman: rho, pass: xs.length >= t.minItems && pairwise >= t.pairwise && rho >= t.spearman, worst: bad.slice(0, 5)};
};
