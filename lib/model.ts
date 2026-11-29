// Token Launch Radar — model library.
//
// Pipeline: sealed DefiLlama snapshot -> cleaned comps curve -> per-protocol
// implied value (curve x growth x seasoning), launch odds from empirical
// category x age cohorts, expected value, and a costed farm plan per row.
// Everything is derived from the snapshot's own fields at run time; no
// protocol name is hardcoded anywhere in the valuation.
//
// Validation is out-of-sample by construction and reported, not hidden:
// leave-one-out (blind), deterministic 5-fold, and a time split.

export interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

export function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Snapshot;
  if (!Array.isArray(raw.protocols) || !Array.isArray(raw.watchlist)) {
    throw new Error('snapshot: protocols/watchlist missing');
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Universe splits

const SET_ASIDE_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'CEX',
]);
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

/** Why a pre-token protocol is set aside instead of ranked, or null. */
export function setAsideReason(p: Protocol): string | null {
  if (p.category !== null && SET_ASIDE_CATEGORIES.has(p.category)) {
    return `category ${p.category}: a wrapped, staked, bridged or exchange product of value that already trades`;
  }
  if (VERSION_SUFFIX.test(p.name)) return 'versioned listing of another protocol (name ends in a version marker)';
  if (WRAPPED_WORD.test(p.name)) return 'name marks it as a wrapped or staked product of a token that already trades';
  if (EXCHANGE_PREFIX.test(p.name)) return 'an exchange product; its value belongs to the exchange, not a launch of its own';
  return null;
}

export const recordsNoToken = (p: Protocol): boolean => p.gecko_id === null && p.symbol === null;

// ---------------------------------------------------------------------------
// Comps curve: log10(mcap) = intercept + slope * log10(tvl), least squares.

export interface Fit {
  intercept: number;
  slope: number;
  n: number;
}

export function fitCurve(points: { tvl_usd: number; mcap_usd: number }[]): Fit {
  const xs = points.map((p) => Math.log10(p.tvl_usd));
  const ys = points.map((p) => Math.log10(p.mcap_usd));
  const n = points.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) * (xs[i]! - mx);
  }
  const slope = sxy / sxx;
  return { intercept: my - slope * mx, slope, n };
}

export const curveValue = (fit: Fit, tvl: number): number => 10 ** (fit.intercept + fit.slope * Math.log10(tvl));

interface Comp extends Protocol {
  tvl_usd: number;
  mcap_usd: number;
}

/** Token-bearing protocols usable as valuation comparables, cleaned. */
export function cleanComps(snapshot: Snapshot): Comp[] {
  const out: Comp[] = [];
  for (const p of snapshot.protocols) {
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    if (p.mcap_usd < 5_000_000) continue; // no live market: the price is noise, not a comparable
    if (p.category === 'Bridge') continue;
    if (VERSION_SUFFIX.test(p.name)) continue;
    const ratio = p.mcap_usd / p.tvl_usd;
    if (ratio > 50 || ratio < 0.002) continue; // dead tokens and other protocols' tokens
    out.push(p as Comp);
  }
  return out.sort((a, b) => (a.slug < b.slug ? -1 : 1));
}

/**
 * Iteratively drop comps whose log-residual sits beyond 2.5 sigma of the
 * fitted curve (at most 3 rounds). A handful of live tokens are priced on
 * narratives no TVL curve can see; leaving them in bends the curve for
 * every pre-token protocol ranked with it.
 */
export function polishComps(comps: Comp[]): Comp[] {
  let cur = comps;
  for (let round = 0; round < 3; round++) {
    const fit = fitCurve(cur);
    const resid = cur.map((p) => Math.log10(p.mcap_usd) - (fit.intercept + fit.slope * Math.log10(p.tvl_usd)));
    const sd = Math.sqrt(resid.reduce((a, r) => a + r * r, 0) / resid.length);
    const next = cur.filter((_, i) => Math.abs(resid[i]!) <= 2.5 * sd);
    if (next.length === cur.length) break;
    cur = next;
  }
  return cur;
}

// ---------------------------------------------------------------------------
// Out-of-sample validation of the curve on the comps themselves.

export interface Validation {
  loo_median_miss: number;
  loo_within_3x_pct: number;
  loo_band_low: number; // P10 of predicted/actual, leave-one-out
  loo_band_high: number; // P90 of predicted/actual, leave-one-out
  fold_median_miss: number;
  time_median_miss: number;
  time_train_n: number;
  time_test_n: number;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const quantile = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))]!;
};
const missOf = (pred: number, actual: number): number => Math.max(pred / actual, actual / pred);

/** Deterministic fold from the slug, so every run folds identically. */
function foldOf(slug: string): number {
  let h = 0;
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return h % 5;
}

export function validate(comps: Comp[]): Validation {
  // Leave-one-out via the hat matrix of the simple linear regression.
  const xs = comps.map((p) => Math.log10(p.tvl_usd));
  const ys = comps.map((p) => Math.log10(p.mcap_usd));
  const n = comps.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const sxx = xs.reduce((a, x) => a + (x - mx) * (x - mx), 0);
  const full = fitCurve(comps);
  const looRatios: number[] = [];
  const looMisses: number[] = [];
  for (let i = 0; i < n; i++) {
    const resid = ys[i]! - (full.intercept + full.slope * xs[i]!);
    const h = 1 / n + ((xs[i]! - mx) * (xs[i]! - mx)) / sxx;
    const looPred = 10 ** (ys[i]! - resid / (1 - h));
    looRatios.push(looPred / comps[i]!.mcap_usd);
    looMisses.push(missOf(looPred, comps[i]!.mcap_usd));
  }
  // 5-fold.
  const foldMisses: number[] = [];
  for (let f = 0; f < 5; f++) {
    const train = comps.filter((p) => foldOf(p.slug) !== f);
    const test = comps.filter((p) => foldOf(p.slug) === f);
    if (train.length < 10 || test.length === 0) continue;
    const fit = fitCurve(train);
    for (const p of test) foldMisses.push(missOf(curveValue(fit, p.tvl_usd), p.mcap_usd));
  }
  // Time split: fit on protocols listed before 2024, test on the rest.
  const train = comps.filter((p) => p.listed_at !== null && p.listed_at < '2024-01-01');
  const test = comps.filter((p) => p.listed_at !== null && p.listed_at >= '2024-01-01');
  const timeFit = fitCurve(train);
  const timeMisses = test.map((p) => missOf(curveValue(timeFit, p.tvl_usd), p.mcap_usd));
  return {
    loo_median_miss: median(looMisses),
    loo_within_3x_pct: (100 * looMisses.filter((m) => m <= 3).length) / looMisses.length,
    loo_band_low: quantile(looRatios, 0.1),
    loo_band_high: quantile(looRatios, 0.9),
    fold_median_miss: median(foldMisses),
    time_median_miss: median(timeMisses),
    time_train_n: train.length,
    time_test_n: test.length,
  };
}

// ---------------------------------------------------------------------------
// Launch odds: empirical share of a category x age cohort that records a token.

export type AgeBucket = 'under-1y' | '1-to-3y' | 'over-3y' | 'unknown-age';

export function ageYears(p: Protocol, asOf: string): number | null {
  if (p.listed_at === null) return null;
  const days = (Date.parse(asOf) - Date.parse(p.listed_at)) / 86_400_000;
  return days / 365.25;
}

export function ageBucket(age: number | null): AgeBucket {
  if (age === null) return 'unknown-age';
  if (age < 1) return 'under-1y';
  if (age < 3) return '1-to-3y';
  return 'over-3y';
}

export interface OddsTable {
  global: number;
  byCohort: Map<string, number>;
}

export function buildOdds(snapshot: Snapshot): OddsTable {
  const counts = new Map<string, { tok: number; all: number }>();
  let tokAll = 0;
  for (const p of snapshot.protocols) {
    const key = `${p.category ?? 'Uncategorized'}|${ageBucket(ageYears(p, snapshot.as_of))}`;
    const c = counts.get(key) ?? { tok: 0, all: 0 };
    c.all += 1;
    if (!recordsNoToken(p)) {
      c.tok += 1;
      tokAll += 1;
    }
    counts.set(key, c);
  }
  const global = tokAll / snapshot.protocols.length;
  const byCohort = new Map<string, number>();
  // Prior of 20 pseudo-protocols at the global rate keeps small cohorts honest.
  for (const [key, c] of counts) byCohort.set(key, (c.tok + 20 * global) / (c.all + 20));
  return { global, byCohort };
}

export function launchOdds(odds: OddsTable, p: Protocol, asOf: string): number {
  const key = `${p.category ?? 'Uncategorized'}|${ageBucket(ageYears(p, asOf))}`;
  return odds.byCohort.get(key) ?? odds.global;
}

// ---------------------------------------------------------------------------
// Farm plan economics.

export const GAS_PER_ACTION: Record<string, number> = {
  Ethereum: 12,
  Solana: 0.05,
  Base: 0.15,
  Arbitrum: 0.25,
  BSC: 0.3,
  Polygon: 0.05,
  'Polygon zkEVM': 0.1,
  Avalanche: 0.4,
  OP: 0.2,
  Optimism: 0.2,
  Linea: 0.2,
  Scroll: 0.25,
  Mantle: 0.1,
  Sui: 0.05,
  Aptos: 0.05,
  Tron: 1.2,
  Bitcoin: 2.5,
};

export const gasFor = (p: Protocol): number => GAS_PER_ACTION[p.chains[0] ?? ''] ?? 1;

/** Reference farming capital, tiered by the protocol's TVL. */
export function referenceCapital(tvl: number): number {
  if (tvl >= 1_000_000_000) return 10_000;
  if (tvl >= 250_000_000) return 5_000;
  if (tvl >= 50_000_000) return 2_500;
  if (tvl >= 10_000_000) return 1_000;
  return 500;
}

/** Share of a launch's value assumed to reach early users, as a fraction. */
export const AIRDROP_FRACTION = 0.1;
/** Competing farmer capital assumed to chase a protocol, as a share of TVL. */
export const COMPETING_SHARE_OF_TVL = 0.02;

export interface Economics {
  capital_usd: number;
  gas_usd: number;
  hours: number;
  reward_usd: number;
  net_usd: number;
  verdict: 'FARM' | 'THIN' | 'SKIP';
}

export function economics(expectedValue: number, tvl: number, gasTotal: number, hours: number): Economics {
  const capital = referenceCapital(tvl);
  const capture = capital / (capital + COMPETING_SHARE_OF_TVL * tvl);
  const reward = expectedValue * AIRDROP_FRACTION * capture;
  const net = reward - capital - gasTotal;
  const verdict = net > 0 ? 'FARM' : net > -0.25 * capital ? 'THIN' : 'SKIP';
  return { capital_usd: capital, gas_usd: gasTotal, hours, reward_usd: reward, net_usd: net, verdict };
}

// ---------------------------------------------------------------------------
// Farm plans: concrete, costed steps derived from category, chain, TVL, age.

const money = (n: number): string =>
  n >= 100 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toFixed(2)}`;

interface ActionPair {
  primary: string;
  secondary: string;
}

function actionsFor(category: string | null): ActionPair {
  const c = category ?? '';
  if (/dex|derivatives|perpetual/i.test(c)) return { primary: 'make swaps through the main markets', secondary: 'add liquidity to a flagship pool and keep the position open' };
  if (/lending/i.test(c)) return { primary: 'supply a blue-chip collateral asset to the main market', secondary: 'borrow a small, well-collateralised amount and repay it before the week ends' };
  if (/yield|aggregator/i.test(c)) return { primary: 'deposit into the flagship vault and hold the vault shares', secondary: 'move a second, smaller deposit through a different vault or strategy' };
  if (/rwa|real world/i.test(c)) return { primary: 'complete onboarding and deposit into the flagship real-world-asset product', secondary: 'hold the position through a full distribution or reporting cycle' };
  if (/gaming|game|nft/i.test(c)) return { primary: 'play the core game loop with a funded account', secondary: 'buy or mint one in-game asset and use it in play' };
  if (/cdp|stablecoin/i.test(c)) return { primary: 'deposit collateral and mint a small amount of the stablecoin', secondary: 'provide the stablecoin to its main liquidity pool' };
  if (/options|structured/i.test(c)) return { primary: 'deposit into the flagship options vault', secondary: 'buy one small, short-dated option through the main market' };
  if (/privacy|identity|social/i.test(c)) return { primary: 'use the core product end to end with a funded account', secondary: 'repeat the core action from a second profile or device the product allows' };
  return { primary: 'use the protocol\u2019s core product with a funded wallet', secondary: 'repeat the core action through a second route the product offers (another market, pool or chain)' };
}

export interface FarmPlan {
  steps: string[];
  gas_total_usd: number;
  hours: number;
}

export function farmPlan(p: Protocol, capital: number, age: number | null): FarmPlan {
  const chain = p.chains[0] ?? 'its main chain';
  const gas = gasFor(p);
  const act = actionsFor(p.category);
  const cat = p.category ?? 'uncategorised';
  const holdDays = age === null ? 45 : Math.round(30 + Math.min(age, 3) * 10); // 30-60 days by age
  const weeks = Math.max(4, Math.round(holdDays / 7));
  const gasTotal = gas * (6 + weeks);
  const hours = 0.25 + 0.5 + 0.75 + weeks * 0.25 + 1;
  const steps = [
    `Set up a fresh wallet for ${p.name} only and write the seed phrase on paper, offline. Cost $0, about 15 minutes; never reuse this wallet for unrelated airdrop hunts.`,
    `Fund the wallet on ${chain} with ${money(capital)} plus gas headroom. One native transfer in, about ${money(gas * 2)} in fees, 10 minutes; keep the position sized to what you can leave untouched for ${holdDays} days.`,
    `Primary action (${cat}): ${act.primary}, committing the full ${money(capital)}. About ${money(gas)} gas on ${chain}, 30 minutes including reading the market or pool terms first.`,
    `Second, different action: ${act.secondary}. About ${money(gas)} gas, 30 minutes; two distinct action types read as real use, one repeated action does not.`,
    `Qualifying action once a week for ${weeks} weeks: repeat the cheaper of the two actions at small size. About ${money(gas)} gas and 15 minutes a week, ${money(gas * weeks)} over the hold.`,
    `Hold the position for ${holdDays} days (protocol age ${age === null ? 'unreported' : `${age.toFixed(1)} years`} on DefiLlama). No cost beyond the locked capital; check the position weekly for pool or market changes.`,
    `Watch the protocol\u2019s official points or announcement page; claim only from a link the protocol itself publishes and never pay anyone to claim for you. Cost $0, 20 minutes.`,
    `Keep a farm log from day one: wallet address, dates, every transaction hash and running cost (capital ${money(capital)}, gas about ${money(gasTotal)}). Cost $0, 5 minutes a week; the log is your proof of activity.`,
  ];
  return { steps, gas_total_usd: gasTotal, hours };
}
