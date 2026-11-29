// Token Launch Radar — entrypoint (Node 22, standard library only).
//
// Reads the sealed DefiLlama snapshot, values every pre-token protocol the
// watchlist rule would not set aside, and writes:
//   <out>/board.json    the ranked board (gate format)
//   <out>/data.js       the same board plus model evidence, for the dashboard
//   <out>/dashboard/    a copy of this repository's static dashboard
//   <out>/screenshots/  a copy of this repository's three screenshots
//   <out>/dossier.json  buildDossier() from vendor/makefun-board.ts
//
// Local run:  mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
// In the grader the defaults apply: input /input/snapshot.json, output /output.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ageBucket,
  ageYears,
  buildOdds,
  cleanComps,
  curveValue,
  economics,
  farmPlan,
  fitCurve,
  launchOdds,
  parseSnapshot,
  polishComps,
  recordsNoToken,
  referenceCapital,
  setAsideReason,
  validate,
  type Protocol,
  type Snapshot,
} from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const repoDir = fileURLToPath(new URL('.', import.meta.url));

function argValue(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && process.argv[at + 1]) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : fallback;
}

const inputPath = argValue('input', '/input');
const snapshotFile = inputPath.endsWith('.json') ? inputPath : join(inputPath, 'snapshot.json');
if (!existsSync(snapshotFile)) {
  process.stderr.write(`radar: snapshot not found at ${snapshotFile}\n`);
  process.exit(2);
}
const outDir = argValue('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
const snapshot: Snapshot = parseSnapshot(readFileSync(snapshotFile, 'utf8'));

// ------------------------------------------------------------ model run

const comps = polishComps(cleanComps(snapshot));
const fit = fitCurve(comps);
const validation = validate(comps);
const odds = buildOdds(snapshot);
const watchlist = new Set(snapshot.watchlist);

interface Row {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_years: number | null;
  watchlist: boolean;
  curve_value_usd: number;
  growth_mult: number;
  seasoning: number;
  launch_odds: number;
  expected_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  capital_usd: number;
  gas_usd: number;
  hours: number;
  reward_usd: number;
  net_usd: number;
  verdict: string;
}

const scored: Omit<Row, 'rank'>[] = [];
const aside: { slug: string; name: string; category: string | null; tvl_usd: number; reason: string }[] = [];

for (const p of snapshot.protocols) {
  if (!recordsNoToken(p)) continue;
  const reason = setAsideReason(p);
  if (reason !== null) {
    aside.push({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, reason });
    continue;
  }
  const age = ageYears(p, snapshot.as_of);
  const curve = curveValue(fit, p.tvl_usd);
  // Growth: the 7-day TVL change (percent, clamped to +/-30%) projected over
  // two weeks, read through the curve's slope rather than applied raw.
  const weekly = p.change_7d === null ? 0 : Math.max(-30, Math.min(30, p.change_7d)) / 100;
  const growthMult = (1 + weekly) ** (2 * fit.slope);
  const seasoning = age === null ? 0.88 : 0.8 + 0.2 * Math.min(age / 3, 1);
  const impliedRaw = curve * growthMult * seasoning;
  const o = launchOdds(odds, p, snapshot.as_of);
  const plan = farmPlan(p, referenceCapital(p.tvl_usd), age);
  const econ = economics(impliedRaw * o, p.tvl_usd, plan.gas_total_usd, plan.hours);
  scored.push({
    slug: p.slug,
    name: p.name,
    implied_value_usd: Math.max(1, Math.min(100_000_000_000_000, Math.round(impliedRaw))),
    farm_steps: plan.steps,
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    listed_at: p.listed_at,
    age_years: age === null ? null : Math.round(age * 10) / 10,
    watchlist: watchlist.has(p.slug),
    curve_value_usd: Math.round(curve),
    growth_mult: Math.round(growthMult * 1000) / 1000,
    seasoning: Math.round(seasoning * 1000) / 1000,
    launch_odds: Math.round(o * 1000) / 1000,
    expected_value_usd: Math.round(impliedRaw * o),
    implied_low_usd: Math.max(1, Math.round(impliedRaw * validation.loo_band_low)),
    implied_high_usd: Math.round(impliedRaw * validation.loo_band_high),
    capital_usd: econ.capital_usd,
    gas_usd: Math.round(econ.gas_usd * 100) / 100,
    hours: Math.round(econ.hours * 10) / 10,
    reward_usd: Math.round(econ.reward_usd),
    net_usd: Math.round(econ.net_usd),
    verdict: econ.verdict,
  });
}

// Rank by implied value; deterministic tie-breaks keep two runs identical.
scored.sort((a, b) => b.implied_value_usd - a.implied_value_usd || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
const rows: Row[] = [];
let prev = Number.POSITIVE_INFINITY;
scored.forEach((r, i) => {
  const v = Math.min(r.implied_value_usd, prev); // ranks never rise in value
  prev = v;
  rows.push({ ...r, implied_value_usd: v, rank: i + 1 });
});

// ------------------------------------------------------------ self-check

const problems: string[] = [];
if (rows.length < 100 || rows.length > 4000) problems.push(`board holds ${rows.length} rows, outside 100..4000`);
for (const slug of snapshot.watchlist) {
  if (!rows.some((r) => r.slug === slug)) problems.push(`watchlist slug missing from board: ${slug}`);
}
rows.forEach((r, i) => {
  if (r.rank !== i + 1) problems.push(`rank sequence broken at ${r.slug}`);
  if (i > 0 && r.implied_value_usd > rows[i - 1]!.implied_value_usd) problems.push(`implied value rises at rank ${r.rank}`);
  if (r.farm_steps.length < 3 || r.farm_steps.length > 12) problems.push(`${r.slug}: ${r.farm_steps.length} farm steps`);
  for (const s of r.farm_steps) {
    const len = s.trim().length;
    if (len < 20 || len > 600) problems.push(`${r.slug}: farm step of ${len} chars`);
  }
});
if (new Set(rows.map((r) => r.implied_value_usd)).size < 2) problems.push('all implied values identical');
if (problems.length > 0) {
  process.stderr.write(`radar: board refused by self-check:\n- ${problems.slice(0, 10).join('\n- ')}\n`);
  process.exit(1);
}

// ------------------------------------------------------------ dashboard data

const live = snapshot.protocols
  .filter((p) => !recordsNoToken(p) && p.mcap_usd !== null && p.mcap_usd > 0)
  .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
  .map((p) => ({
    slug: p.slug,
    name: p.name,
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    mcap_usd: p.mcap_usd,
    symbol: p.symbol,
    listed_at: p.listed_at,
    in_comps: comps.some((c) => c.slug === p.slug),
  }));

const radar = {
  meta: {
    title: 'Token Launch Radar',
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
  },
  stats: {
    protocols: snapshot.protocols.length,
    watchlist: snapshot.watchlist.length,
    board_rows: rows.length,
    live: live.length,
    set_aside: aside.length,
    comps: comps.length,
  },
  model: {
    intercept: Math.round(fit.intercept * 10000) / 10000,
    slope: Math.round(fit.slope * 10000) / 10000,
    comps_n: fit.n,
    validation: {
      loo_median_miss: Math.round(validation.loo_median_miss * 100) / 100,
      loo_within_3x_pct: Math.round(validation.loo_within_3x_pct * 10) / 10,
      loo_band_low: Math.round(validation.loo_band_low * 1000) / 1000,
      loo_band_high: Math.round(validation.loo_band_high * 1000) / 1000,
      fold_median_miss: Math.round(validation.fold_median_miss * 100) / 100,
      time_median_miss: Math.round(validation.time_median_miss * 100) / 100,
      time_train_n: validation.time_train_n,
      time_test_n: validation.time_test_n,
    },
    airdrop_fraction: 0.1,
    competing_share_of_tvl: 0.02,
  },
  rows,
  live,
  aside: aside.sort((a, b) => b.tvl_usd - a.tvl_usd),
};

// ------------------------------------------------------------ write output

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows })}\n`);
const dataScript = `window.RADAR = ${JSON.stringify(radar).replace(/</g, '\\u003c')};\n`;
writeFileSync(join(outDir, 'data.js'), dataScript);

function copyDir(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const names: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const src = join(from, name);
    if (!statSync(src).isFile()) continue;
    copyFileSync(src, join(to, name));
    names.push(name);
  }
  return names;
}

copyDir(join(repoDir, 'dashboard'), join(outDir, 'dashboard'));
const shots = copyDir(join(repoDir, 'screenshots'), join(outDir, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`radar: screenshots/ holds ${shots.length} images, need at least 3\n`);
  process.exit(1);
}

writeFileSync(
  join(outDir, 'dossier.json'),
  buildDossier(outDir, {
    text_max_bytes: 65_536,
    screenshots: { max: 4, max_bytes: 524_288 },
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  }),
);

process.stdout.write(
  `radar: ${snapshot.protocols.length} protocols, watchlist ${snapshot.watchlist.length}/40 covered, ${rows.length} board rows, ${live.length} live, ${aside.length} set aside\n` +
    `radar: comps n=${fit.n}, log10(FDV) = ${fit.intercept.toFixed(4)} + ${fit.slope.toFixed(4)} * log10(TVL), LOO median miss x${validation.loo_median_miss.toFixed(2)}, within-3x ${validation.loo_within_3x_pct.toFixed(1)}%\n`,
);
