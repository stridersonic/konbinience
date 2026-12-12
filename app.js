// Konbinience web app for people who shop on someone's behalf.
// Cards arrive encrypted in the link after "#"; the code unlocks them on this device only.
import {
  CATEGORY_LABELS, acceptedCards, cellsAround, combos, confidentPick, decodeTile, decryptPack, nearest, storeEnglish,
} from './core.js?v=202612120451';

const view = document.getElementById('view');
const KEY_PACK = 'kn_pack';
const KEY_PAYS = 'kn_pays';
const KEY_LINK = 'kn_link'; // the link the stored cards came from, so a newer link asks for its code
const DEFAULT_PAYS = ['cash', 'suica'];

const state = {
  rules: null,
  pack: load(KEY_PACK, null),
  pays: load(KEY_PAYS, null),
  token: linkToken(),
  packLink: load(KEY_LINK, null),
  tiles: new Map(),
  nearby: [],
  accuracy: 0,
  chosenProgram: null,
};

function linkToken() {
  return location.hash.startsWith('#k1.') ? location.hash.slice(1) : null;
}

function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: keep in memory */ }
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (n) => `${n.toFixed(1)}%`;
const byId = (list, id) => (list || []).find((x) => x.id === id);
const twoD = new Set(['QR_CODE', 'DATA_MATRIX', 'AZTEC', 'PDF_417']);

function render(html) {
  view.innerHTML = html;
  window.scrollTo(0, 0);
}

// ---- start ------------------------------------------------------------------------------------------

async function start() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.go === 'settings') showSettings(); else home();
  }));
  // A link opened while the page is already showing only changes the hash.
  window.addEventListener('hashchange', () => {
    const t = linkToken();
    if (t && t !== state.token) { state.token = t; home(); }
  });
  try {
    state.rules = await (await fetch('rules.json', { cache: 'no-cache' })).json();
  } catch {
    try { state.rules = await (await fetch('rules.json')).json(); } catch { /* offline, no cache */ }
  }
  if (!state.rules) return render('<div class="card"><p class="warn">Couldn’t load the store rules. Check the connection and reload.</p></div>');
  home();
}

function home() {
  if (!state.pack) return state.token ? showUnlock() : showNoLink();
  // Cards are stored, but this is a different link (e.g. updated cards): ask for its code.
  // Cards saved before links were remembered (packLink null) count as this link.
  if (state.token && state.packLink && state.token !== state.packLink) return showUnlock('', true);
  if (!state.pays) return showSettings(true);
  locate();
}

// ---- unlock -----------------------------------------------------------------------------------------

function showNoLink() {
  render(`
    <h1>Point cards for your shopping</h1>
    <div class="card">
      <p>Open the link you were sent (for example in Slack) on this phone. It contains the point cards to show at the register.</p>
      <p class="muted">Nothing is stored until you unlock it with the code you were given.</p>
    </div>`);
}

function showUnlock(error = '', replacing = false) {
  render(`
    <h1>Unlock the cards</h1>
    <div class="card">
      <p>Enter the 8-character code you were told.</p>
      <form id="unlock" autocomplete="off">
        <input class="code" id="code" type="text" inputmode="text" autocapitalize="characters" spellcheck="false"
               maxlength="9" placeholder="XXXX-XXXX" aria-label="Unlock code">
        <p class="warn small" id="err">${esc(error)}</p>
        <button class="btn block" id="go" type="submit">Unlock</button>
      </form>
      ${replacing ? `<p class="muted small">This is a new link. Its cards replace the ones on this phone (${esc(state.pack.label || 'earlier link')}).</p>
      <button class="btn secondary block" id="keep" type="button">Keep the cards I have</button>` : ''}
      <p class="muted small">Tip: in Safari tap Share › Add to Home Screen. Opening it from the Home Screen asks for the code once more.</p>
    </div>`);
  const code = document.getElementById('code');
  code.focus();
  document.getElementById('keep')?.addEventListener('click', () => {
    state.token = null;
    history.replaceState(null, '', location.pathname + location.search);
    home();
  });
  code.addEventListener('input', () => {
    const raw = code.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    code.value = raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
  });
  document.getElementById('unlock').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('go');
    btn.disabled = true;
    btn.textContent = 'Unlocking…';
    try {
      const pack = JSON.parse(await decryptPack(state.token, code.value));
      if (!pack || !Array.isArray(pack.cards)) throw new Error('bad');
      state.pack = pack;
      save(KEY_PACK, pack);
      state.packLink = state.token;
      save(KEY_LINK, state.token);
      home();
    } catch (err) {
      showUnlock(err?.message === 'not-a-card-link' ? 'This link isn’t a Konbinience card link.' : 'That code didn’t work. Check it and try again.', replacing);
    }
  });
}

// ---- find the store ---------------------------------------------------------------------------------

async function loadTile(name) {
  if (state.tiles.has(name)) return state.tiles.get(name);
  let stores = [];
  try {
    const r = await fetch(`stores/${name}.json`);
    if (r.ok) stores = decodeTile(await r.json());
  } catch { /* offline and not cached */ }
  state.tiles.set(name, stores);
  return stores;
}

function locate() {
  render('<div class="spinner" role="status" aria-label="Finding your store"></div><p class="muted" style="text-align:center">Finding your store…</p>');
  if (!navigator.geolocation) return showPicker('This browser can’t share location. Pick the store yourself.');
  navigator.geolocation.getCurrentPosition(async (pos) => {
    const { latitude: lat, longitude: lon, accuracy } = pos.coords;
    state.accuracy = accuracy || 0;
    const tiles = await Promise.all(cellsAround(lat, lon).map(loadTile));
    state.nearby = nearest(tiles.flat(), lat, lon, 8, Math.max(300, accuracy || 0));
    const pick = confidentPick(state.nearby, accuracy);
    if (pick) showStore(pick.chain, pick.name, pick.en);
    else showPicker(state.nearby.length ? 'Several stores are close by. Which one are you in?' : 'No tracked store within 300 m. Pick the chain yourself.');
  }, (err) => {
    const msg = err.code === 1
      ? 'Location is off for this page. Allow it in Settings › Privacy › Location Services › Safari Websites, or pick the store yourself.'
      : 'Couldn’t get your location. Pick the store yourself, or try again.';
    showPicker(msg);
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
}

function showPicker(message = '') {
  const chains = state.rules.chains;
  const near = state.nearby.map((s, i) => {
    const c = byId(chains, s.chain);
    return `<li><button data-near="${i}"><span class="dot" style="background:${esc(c?.color || '#888')}"></span>
      <span class="grow">${esc(storeEnglish(c, s.en) || s.name)}<br><span class="muted small">${esc(s.name || c?.name_ja || '')}</span></span><span class="dist">${Math.round(s.d)} m</span></button></li>`;
  }).join('');
  render(`
    <h1>Which store are you in?</h1>
    ${message ? `<p class="muted">${esc(message)}</p>` : ''}
    ${near ? `<ul class="list">${near}</ul>` : ''}
    <div class="row" style="margin:12px 0"><button class="btn secondary" id="retry">Find me again</button></div>
    <input type="search" id="q" placeholder="Search chains (e.g. Lawson, マツキヨ)" aria-label="Search chains">
    <div id="chains"></div>`);
  view.querySelectorAll('[data-near]').forEach((b) => b.addEventListener('click', () => {
    const s = state.nearby[Number(b.dataset.near)];
    showStore(s.chain, s.name, s.en);
  }));
  document.getElementById('retry').addEventListener('click', locate);
  const q = document.getElementById('q');
  const draw = () => {
    const t = q.value.trim().toLowerCase();
    const hits = chains.filter((c) => !t || `${c.name} ${c.name_ja}`.toLowerCase().includes(t));
    const groups = {};
    hits.forEach((c) => (groups[c.category || 'konbini'] ||= []).push(c));
    document.getElementById('chains').innerHTML = Object.keys(CATEGORY_LABELS).filter((k) => groups[k]).map((k) => `
      <div class="cat">${esc(CATEGORY_LABELS[k])}</div>
      <ul class="list">${groups[k].map((c) => `<li><button data-chain="${esc(c.id)}"><span class="dot" style="background:${esc(c.color || '#888')}"></span>
        <span class="grow">${esc(c.name)} <span class="muted">${esc(c.name_ja && c.name_ja !== c.name ? c.name_ja : '')}</span></span></button></li>`).join('')}</ul>`).join('');
    document.querySelectorAll('[data-chain]').forEach((b) => b.addEventListener('click', () => showStore(b.dataset.chain, null, null)));
  };
  q.addEventListener('input', draw);
  draw();
}

// ---- the store card ---------------------------------------------------------------------------------

/** None of the shared cards earns here: say which cards would, so they can be added to the link. */
function noCardHere(rules, chain, whose) {
  const progs = acceptedCards(chain).map((p) => byId(rules.programs, p.program) || { id: p.program, name: p.program });
  if (!progs.length) return '<p>This store has no point card. Just pay.</p>';
  // A code that changes each time (7-Eleven app) can't travel in a link.
  const names = progs.map((p) => (p.dynamic_barcode ? `${p.name} (only in its own app)` : p.name));
  const shareable = progs.some((p) => !p.dynamic_barcode);
  return `<p>None of ${whose} point cards earn here. Just pay.</p>
    <p class="muted small">Cards that earn here: ${esc(names.join(', '))}.${shareable ? ' Ask for a new link with one of them.' : ''}</p>`;
}

function showStore(chainId, storeName, storeEn) {
  const { rules, pack } = state;
  const chain = byId(rules.chains, chainId);
  if (!chain) return showPicker();
  // A card whose code renews every few minutes (an app barcode) went stale the moment it was copied into a link:
  // leave it out rather than show a code the register rejects as expired.
  const cards = new Map(pack.cards.filter((c) => !byId(rules.programs, c.program)?.dynamic_barcode).map((c) => [c.program, c]));
  const ranked = combos(rules, chain, new Set(cards.keys()), new Set(state.pays || DEFAULT_PAYS));
  const usable = [...new Map(ranked.filter((c) => c.point).map((c) => [c.point.program, c.point])).values()];
  const pick = ranked.find((c) => c.point?.program === state.chosenProgram) || ranked[0];
  const point = pick.point;
  const program = point && byId(rules.programs, point.program);
  const card = point && cards.get(point.program);
  const payment = pick.pay && byId(rules.payments, pick.pay.payment);
  const whose = pack.label ? `${esc(pack.label)}’s` : 'the';

  const barcode = card?.png ? `
    <div class="barcode">
      <img class="${twoD.has(card.format) ? 'twod' : 'oned'}" alt="${esc(program?.name || card.name)} barcode" src="data:image/png;base64,${esc(card.png)}">
      <div class="num">${esc(card.value)}</div>
    </div>` : '';

  render(`
    <div class="store-head" style="background:${esc(chain.color || '#1b5e20')}">
      <div><div class="name">${esc(chain.name)}</div>${storeEn ? `<div class="sub"><b>${esc(storeEn)}</b></div>` : ''}<div class="sub">${esc(storeName || chain.name_ja || chain.name)}</div></div>
      <div class="pct">≈ ${pct(pick.total)}</div>
    </div>

    <div class="step">① Show this point card first</div>
    ${point ? `
      <div class="big">${esc(program?.name || point.program)} <span class="muted">${esc(program?.name_ja || '')}</span> · +${pct(pick.pointPct)}</div>
      <div class="say">「${esc(program?.name_ja || program?.name)}でお願いします」</div>
      ${barcode}
      ${point.note ? `<p class="muted small">${esc(point.note)}</p>` : ''}
      ${usable.length > 1 ? `<div class="chips">${usable.map((u) => `<button class="chip" data-prog="${esc(u.program)}" aria-pressed="${u.program === point.program}">${esc(byId(rules.programs, u.program)?.name || u.program)}</button>`).join('')}</div>` : ''}
    ` : noCardHere(rules, chain, whose)}

    <div class="step">② Then pay with</div>
    ${pick.pay ? `
      <div class="big">${esc(payment?.name || pick.pay.payment)} · +${pct(pick.payPct)}</div>
      ${pick.pay.note ? `<p class="muted small">${esc(pick.pay.note)}</p>` : ''}
    ` : '<p>Any way you like: none of your payment methods earn extra here. <button class="link" data-go2="settings">Set how you pay</button></p>'}
    ${pick.bonusPct > 0 ? `<p class="small">Campaign +${pct(pick.bonusPct)}: ${esc(pick.notes.join('; '))}</p>` : ''}

    ${(chain.tips || []).length || chain.exclusions ? `
      <div class="card"><ul class="tips small">${(chain.tips || []).map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
      ${chain.exclusions ? `<p class="muted small">No points on: ${esc(chain.exclusions)}</p>` : ''}</div>` : ''}

    <p class="muted small">Turn the screen brightness up so the scanner reads the barcode.</p>
    <div class="row wrap">
      <button class="btn secondary" id="wrong">Wrong store?</button>
      <button class="btn secondary" id="again">Find me again</button>
    </div>`);

  view.querySelectorAll('[data-prog]').forEach((b) => b.addEventListener('click', () => {
    state.chosenProgram = b.dataset.prog;
    showStore(chainId, storeName, storeEn);
  }));
  view.querySelector('[data-go2]')?.addEventListener('click', () => showSettings());
  document.getElementById('wrong').addEventListener('click', () => showPicker());
  document.getElementById('again').addEventListener('click', () => { state.chosenProgram = null; locate(); });
}

// ---- settings ---------------------------------------------------------------------------------------

function showSettings(first = false) {
  const pays = new Set(state.pays || DEFAULT_PAYS);
  const list = state.rules.payments.map((p) => `
    <label class="check"><input type="checkbox" value="${esc(p.id)}" ${pays.has(p.id) ? 'checked' : ''}>
      <span><b>${esc(p.name)}</b><br><span class="muted small">${esc(p.name_ja || '')}</span></span></label>`).join('');
  const cards = state.pack ? state.pack.cards.map((c) => esc(c.name)).join(', ') : '';
  render(`
    <h1>${first ? 'How do you pay?' : 'Settings'}</h1>
    <p class="muted">Tick what <b>you</b> can pay with. The advice picks the best of these at each store.</p>
    <div class="card" id="pays">${list}</div>
    <button class="btn block" id="done">${first ? 'Continue' : 'Save'}</button>
    ${state.pack ? `
      <h2>Cards on this phone</h2>
      <div class="card"><p>${cards || 'None'}</p>
      <p class="muted small">From ${esc(state.pack.label || 'the person who sent the link')}, ${esc((state.pack.created || '').slice(0, 10))}.</p>
      <button class="btn secondary" id="forget">Remove these cards from this phone</button></div>` : ''}`);
  document.getElementById('done').addEventListener('click', () => {
    state.pays = [...view.querySelectorAll('#pays input:checked')].map((i) => i.value);
    save(KEY_PAYS, state.pays);
    home();
  });
  document.getElementById('forget')?.addEventListener('click', () => {
    if (!confirm('Remove the shared cards from this phone? You’ll need the link and code again.')) return;
    localStorage.removeItem(KEY_PACK);
    localStorage.removeItem(KEY_LINK);
    state.packLink = null;
    state.pack = null;
    home();
  });
}

start();
