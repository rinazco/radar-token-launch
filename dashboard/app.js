// Token Launch Radar — dashboard logic. Everything renders from window.RADAR
// (data.js, written by main.ts from the sealed snapshot). No network, no
// framework: sorting, filtering, detail views and the live farm economics
// are all computed here from the row data.
'use strict';

const R = window.RADAR;
const $ = (id) => document.getElementById(id);
const fmt$ = (n) => {
  if (n === null || n === undefined) return '—';
  const a = Math.abs(n);
  const s = n < 0 ? '-$' : '$';
  if (a >= 1e9) return s + (a / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return s + (a / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return s + (a / 1e3).toFixed(1) + 'K';
  return s + Math.round(a);
};
const fmtPct = (n) => (n === null ? '—' : (n > 0 ? '+' : '') + n.toFixed(1) + '%');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Farm economics, recomputed live: reward = expected x airdrop share x the
// slice of the farmer pool your capital buys against competing capital
// (assumed at 2% of TVL); net = reward - capital - gas.
function econ(row, capital, share) {
  const capture = capital / (capital + R.model.competing_share_of_tvl * row.tvl_usd);
  const reward = row.expected_value_usd * share * capture;
  const net = reward - capital - row.gas_usd;
  const verdict = net > 0 ? 'FARM' : net > -0.25 * capital ? 'THIN' : 'SKIP';
  return { reward, net, verdict };
}
// Smallest capital (searched to $1M) at which farming breaks even, or null.
function breakeven(row, share) {
  let lo = 10, hi = 1_000_000;
  if (econ(row, hi, share).net < 0) return null;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (econ(row, mid, share).net >= 0) hi = mid; else lo = mid;
  }
  return hi;
}

// ---------------------------------------------------------------- hero
$('asof').textContent = 'Snapshot ' + R.meta.as_of + ' · ' + R.meta.source;
const v = R.model.validation;
const bestNet = Math.max(...R.rows.filter((r) => r.watchlist).map((r) => econ(r, 2500, 0.1).net));
$('stats').innerHTML = [
  [R.stats.protocols, 'protocols in the sealed snapshot'],
  [R.stats.watchlist + ' / ' + R.stats.watchlist, 'watchlist covered (TVL ≥ $50M, no token)'],
  [R.stats.board_rows, 'pre-token protocols ranked'],
  [R.stats.live, 'already have a token (comps, never ranked)'],
  [R.stats.set_aside, 'pre-token but set aside (wrapped / staked / versioned)'],
  [fmt$(bestNet), 'best watchlist net at $2,500 capital, 10% share'],
].map(([b, s]) => `<div class="stat"><b>${b}</b><span>${s}</span></div>`).join('');
$('model-line').innerHTML =
  `Model: <code>log10(FDV) = ${R.model.intercept} + ${R.model.slope} × log10(TVL)</code>, fitted on ` +
  `${R.model.comps_n} cleaned live-token comps. Implied = curve × growth (7-day TVL change through the slope) ` +
  `× seasoning (age). Expected = implied × launch odds (empirical category × age cohort). ` +
  `Blind test (leave-one-out): median miss <span class="warn">×${v.loo_median_miss}</span>, ` +
  `${v.loo_within_3x_pct}% of unseen tokens valued within 3×. The model is a ranking tool, not a price promise.`;

// ---------------------------------------------------------------- filters
const cats = [...new Set(R.rows.map((r) => r.category ?? 'Uncategorized'))].sort();
$('f-cat').innerHTML += cats.map((c) => `<option>${esc(c)}</option>`).join('');
const chains = [...new Set(R.rows.flatMap((r) => r.chains))].sort();
$('f-chain').innerHTML += chains.map((c) => `<option>${esc(c)}</option>`).join('');

function currentRows() {
  const q = $('q').value.trim().toLowerCase();
  const cat = $('f-cat').value;
  const chain = $('f-chain').value;
  const watch = $('f-watch').checked;
  const sort = $('f-sort').value;
  const cap = +$('f-cap').value;
  const share = +$('f-share').value;
  let rows = R.rows.filter((r) =>
    (!q || r.name.toLowerCase().includes(q) || r.slug.includes(q)) &&
    (!cat || (r.category ?? 'Uncategorized') === cat) &&
    (!chain || r.chains.includes(chain)) &&
    (!watch || r.watchlist));
  const key = {
    rank: (r) => -r.implied_value_usd,
    expected: (r) => -r.expected_value_usd,
    tvl: (r) => -r.tvl_usd,
    age: (r) => -(r.age_years ?? -1),
    net: (r) => -econ(r, cap, share).net,
  }[sort];
  rows = [...rows].sort((a, b) => key(a) - key(b) || a.rank - b.rank);
  return { rows, cap, share };
}

function renderBoard() {
  const { rows, cap, share } = currentRows();
  $('count').textContent = `${rows.length} of ${R.rows.length} ranked protocols shown · capital ${fmt$(cap)}, airdrop share ${Math.round(share * 100)}%`;
  $('board').querySelector('tbody').innerHTML = rows.map((r) => {
    const e = econ(r, cap, share);
    return `<tr data-slug="${esc(r.slug)}">
      <td>${r.rank}</td>
      <td><span class="name">${esc(r.name)}</span>${r.watchlist ? '<span class="wl">WATCHLIST</span>' : ''}<br><span class="slug">${esc(r.slug)}</span></td>
      <td>${esc(r.category ?? '—')}</td><td>${esc(r.chains[0] ?? '—')}</td>
      <td class="num">${fmt$(r.tvl_usd)}</td>
      <td class="num ${r.change_7d === null ? '' : r.change_7d >= 0 ? 'up' : 'down'}">${fmtPct(r.change_7d)}</td>
      <td class="num">${r.age_years === null ? '—' : r.age_years.toFixed(1) + 'y'}</td>
      <td class="num"><b>${fmt$(r.implied_value_usd)}</b></td>
      <td class="num">${Math.round(r.launch_odds * 100)}%</td>
      <td class="num">${fmt$(r.expected_value_usd)}</td>
      <td class="num ${e.net >= 0 ? 'net-pos' : 'net-neg'}">${fmt$(Math.round(e.net))}</td>
      <td><span class="verdict v-${e.verdict}">${e.verdict}</span></td></tr>`;
  }).join('');
  for (const tr of $('board').querySelectorAll('tbody tr')) {
    tr.addEventListener('click', () => openDetail(tr.dataset.slug));
  }
}

// ---------------------------------------------------------------- detail
function openDetail(slug) {
  const r = R.rows.find((x) => x.slug === slug);
  if (!r) return;
  const cap = +$('f-cap').value;
  const share = +$('f-share').value;
  const e = econ(r, cap, share);
  const be = breakeven(r, share);
  const sensCaps = [500, 1000, 2500, 10000, 100000];
  const sensShares = [0.05, 0.1, 0.2];
  const sens = `<table><thead><tr><th>Net</th>${sensShares.map((s) => `<th class="num">share ${Math.round(s * 100)}%</th>`).join('')}</tr></thead><tbody>` +
    sensCaps.map((c) => `<tr><td>capital ${fmt$(c)}</td>${sensShares.map((s) => {
      const n = Math.round(econ(r, c, s).net);
      return `<td class="num ${n >= 0 ? 'net-pos' : 'net-neg'}">${fmt$(n)}</td>`;
    }).join('')}</tr>`).join('') + '</tbody></table>';
  $('detail-body').innerHTML = `
    <h2>${esc(r.name)} ${r.watchlist ? '<span class="wl">WATCHLIST</span>' : ''}</h2>
    <p class="meta">${esc(r.slug)} · ${esc(r.category ?? 'Uncategorized')} · chains: ${esc(r.chains.join(', ') || '—')} ·
    rank #${r.rank} of ${R.rows.length} · records no token on DefiLlama as of ${R.meta.as_of}</p>
    <div class="kv">
      <div><b>${fmt$(r.tvl_usd)}</b><span>TVL (snapshot)</span></div>
      <div><b>${fmtPct(r.change_7d)}</b><span>TVL change, 7 days</span></div>
      <div><b>${r.age_years === null ? 'unreported' : r.age_years.toFixed(1) + ' years'}</b><span>tracked since ${esc(r.listed_at ?? '—')}</span></div>
      <div><b>${fmt$(r.implied_value_usd)}</b><span>implied launch value</span></div>
      <div><b>${fmt$(r.implied_low_usd)} – ${fmt$(r.implied_high_usd)}</b><span>blind band (P10–P90 of leave-one-out misses)</span></div>
      <div><b>${fmt$(r.expected_value_usd)}</b><span>expected value (× ${Math.round(r.launch_odds * 100)}% cohort launch odds)</span></div>
    </div>
    <h3>How the number is built</h3>
    <table><tbody>
      <tr><td>Comps curve at this TVL</td><td class="num">${fmt$(r.curve_value_usd)}</td></tr>
      <tr><td>× growth (7d change read through the curve slope)</td><td class="num">×${r.growth_mult}</td></tr>
      <tr><td>× seasoning (age without a token)</td><td class="num">×${r.seasoning}</td></tr>
      <tr><td>= implied value</td><td class="num"><b>${fmt$(r.implied_value_usd)}</b></td></tr>
      <tr><td>× launch odds, ${esc(r.category ?? 'Uncategorized')} × age cohort (empirical share of the cohort that records a token)</td><td class="num">×${r.launch_odds}</td></tr>
      <tr><td>= expected value</td><td class="num"><b>${fmt$(r.expected_value_usd)}</b></td></tr>
    </tbody></table>
    <h3>Farm economics at ${fmt$(cap)} capital, ${Math.round(share * 100)}% airdrop share</h3>
    <p>Expected reward ${fmt$(Math.round(e.reward))} − capital ${fmt$(cap)} − gas ${fmt$(r.gas_usd)} over about
    ${r.hours} hours of work = <b class="${e.net >= 0 ? 'net-pos' : 'net-neg'}">${fmt$(Math.round(e.net))} net</b> →
    <span class="verdict v-${e.verdict}">${e.verdict}</span>.
    ${e.verdict === 'FARM' ? 'The plan pays at these assumptions.' : be !== null ? `It pays from about ${fmt$(Math.round(be))} of capital at this share — below that the gas and time eat the reward.` : 'At these assumptions it never beats holding the capital: the expected reward does not cover any stake plus gas, so the honest call is to watch it, not farm it.'}</p>
    <h3>Sensitivity — net by capital × airdrop share</h3>
    ${sens}
    <h3>Farm plan (${r.farm_steps.length} steps)</h3>
    <ol class="steps">${r.farm_steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>`;
  $('detail').hidden = false;
}
$('detail-close').addEventListener('click', () => { $('detail').hidden = true; });
$('detail').addEventListener('click', (ev) => { if (ev.target === $('detail')) $('detail').hidden = true; });

// ---------------------------------------------------------------- other tabs
function renderLive() {
  $('live-count').textContent = `${R.live.length} protocols already record a token; ${R.model.comps_n} of them are in the cleaned comps fit.`;
  $('live-table').querySelector('tbody').innerHTML = R.live.map((p) => `<tr class="static">
    <td><span class="name">${esc(p.name)}</span><br><span class="slug">${esc(p.slug)}</span></td>
    <td>${esc(p.symbol ?? '—')}</td><td>${esc(p.category ?? '—')}</td>
    <td class="num">${fmt$(p.tvl_usd)}</td><td class="num">${fmt$(p.mcap_usd)}</td>
    <td class="num">${(p.mcap_usd / p.tvl_usd).toFixed(2)}×</td><td>${p.in_comps ? 'yes' : 'no'}</td></tr>`).join('');
}
function renderAside() {
  $('aside-count').textContent = `${R.aside.length} pre-token protocols set aside, largest first.`;
  $('aside-table').querySelector('tbody').innerHTML = R.aside.map((p) => `<tr class="static">
    <td><span class="name">${esc(p.name)}</span><br><span class="slug">${esc(p.slug)}</span></td>
    <td>${esc(p.category ?? '—')}</td><td class="num">${fmt$(p.tvl_usd)}</td><td>${esc(p.reason)}</td></tr>`).join('');
}
function renderModel() {
  $('model-body').innerHTML = `
    <h2>The model, and how wrong it is</h2>
    <p>The board's implied value is the value a launch would have if the protocol's record stayed as the
    snapshot shows it. It is fitted, never assigned by name: a least-squares line through the live-token
    comparables, <code>log10(FDV) = ${R.model.intercept} + ${R.model.slope} × log10(TVL)</code>, fitted on
    ${R.model.comps_n} comps after cleaning (bridges, versioned listings, market caps under $5M with no live
    market, market-cap/TVL ratios outside 0.002×–50×, and residual outliers beyond 2.5σ removed). Each pre-token protocol is then adjusted by its own snapshot figures only: its
    7-day TVL growth read through the curve's slope, a seasoning factor from 0.80 to 1.00 across its first
    three years, and launch odds taken from how often protocols of its category and age cohort record a token.</p>
    <h3>Out-of-sample validation (on the comps, whose true values are known)</h3>
    <div class="kv">
      <div><b>×${v.loo_median_miss}</b><span>leave-one-out median miss — every token valued by a curve fitted without it</span></div>
      <div><b>${v.loo_within_3x_pct}%</b><span>of leave-one-out values land within 3× of the true market cap</span></div>
      <div><b>×${v.fold_median_miss}</b><span>5-fold median miss (deterministic folds)</span></div>
      <div><b>×${v.time_median_miss}</b><span>time-split median miss — fitted on ${v.time_train_n} pre-2024 protocols, tested on ${v.time_test_n} later ones</span></div>
      <div><b>${v.loo_band_low}× – ${v.loo_band_high}×</b><span>blind band: P10–P90 of leave-one-out predicted/actual, used for every row's range</span></div>
    </div>
    <h3>What this model cannot do</h3>
    <ul>
      <li>It cannot say whether or when a protocol will issue a token. Launch odds are a cohort frequency, not a date and not a promise.</li>
      <li>It values from TVL alone. Revenue, users, team, backers and token design are not in the snapshot, so they are not in the number.</li>
      <li>A median miss of ×${v.loo_median_miss} means a typical row is off by that factor in one direction or the other; the blind band on each detail view is the honest range.</li>
      <li>“Records no token” is DefiLlama's record as of ${R.meta.as_of}, not proof a token does not exist.</li>
    </ul>
    <h3>Farm-plan assumptions</h3>
    <p>Reference capital is tiered by TVL ($500 under $10M, up to $10,000 at $1B+). Gas is priced per action
    on the protocol's main chain. The reward model assumes ${Math.round(R.model.airdrop_fraction * 100)}% of a
    launch's expected value reaches early users, split against competing farmer capital of
    ${Math.round(R.model.competing_share_of_tvl * 100)}% of TVL. Change the capital and share at the top of
    the board and every net and verdict recomputes. Verdicts: FARM when net is positive, THIN when it is
    within a quarter of the capital of break-even, SKIP otherwise.</p>
    <p class="meta">Source: ${esc(R.meta.source)}. Dashboard renders fully offline; every number traces to the snapshot.</p>`;
}

// ---------------------------------------------------------------- tabs & wiring
for (const btn of $('tabs').querySelectorAll('button')) {
  btn.addEventListener('click', () => {
    for (const b of $('tabs').querySelectorAll('button')) b.classList.toggle('on', b === btn);
    for (const t of ['board', 'live', 'aside', 'model']) $('tab-' + t).hidden = t !== btn.dataset.tab;
  });
}
for (const id of ['q', 'f-cat', 'f-chain', 'f-sort', 'f-cap', 'f-share']) $(id).addEventListener('input', renderBoard);
$('f-watch').addEventListener('change', renderBoard);

renderBoard();
renderLive();
renderAside();
renderModel();

// Screenshot / deep-link state: ?tab=live, ?cat=Lending&watch=1, ?detail=<slug>
const params = new URLSearchParams(location.search);
if (params.get('cat')) $('f-cat').value = params.get('cat');
if (params.get('chain')) $('f-chain').value = params.get('chain');
if (params.get('watch')) $('f-watch').checked = true;
if (params.get('q')) $('q').value = params.get('q');
if (params.get('cat') || params.get('watch') || params.get('q') || params.get('chain')) renderBoard();
if (params.get('tab')) {
  const btn = [...$('tabs').querySelectorAll('button')].find((b) => b.dataset.tab === params.get('tab'));
  if (btn) btn.click();
}
if (params.get('detail')) openDetail(params.get('detail'));
