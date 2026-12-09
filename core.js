// Konbinience web: pure logic shared by the page and the Node tests (no DOM here).
// Mirrors the Android app's Optimizer.kt and ShopperShare.kt so both give the same advice.

export const ITERATIONS = 250000;

export const CATEGORY_LABELS = {
  konbini: 'Konbini', drugstore: 'Drugstore', supermarket: 'Supermarket',
  restaurant: 'Restaurant', cafe: 'Café', big_store: 'Store', fuel: 'Fuel',
};

// ---- shared-card links ------------------------------------------------------------------------------

export function normalizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function b64urlDecode(s) {
  let t = s.replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  const bin = atob(t);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** token = "k1." + base64url(salt[16] | iv[12] | ciphertext+tag), key = PBKDF2-SHA256(code). */
export async function decryptPack(token, code, subtle = globalThis.crypto.subtle) {
  if (!token || !token.startsWith('k1.')) throw new Error('not-a-card-link');
  const all = b64urlDecode(token.slice(3));
  if (all.length < 29) throw new Error('not-a-card-link');
  const salt = all.slice(0, 16);
  const iv = all.slice(16, 28);
  const ct = all.slice(28);
  const base = await subtle.importKey('raw', new TextEncoder().encode(normalizeCode(code)), 'PBKDF2', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['decrypt'],
  );
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return new TextDecoder().decode(pt);
}

// ---- rules ------------------------------------------------------------------------------------------

export function localIso(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** hour < 0 means "typical": no time-of-day or day-of-month boosts. */
export function rateAt(rule, hour, day) {
  if (hour < 0) return rule.rate;
  let r = rule.rate;
  if (rule.boost_from_hour != null && rule.boost_rate != null && hour >= rule.boost_from_hour) r = Math.max(r, rule.boost_rate);
  if (rule.boost_day_rate != null && (rule.boost_days || []).includes(day)) r = Math.max(r, rule.boost_day_rate);
  return r;
}

/** Percent actually earned on a basket when points come per `per` yen, rounded down. */
export function effective(rate, per, basket) {
  if (!per || per <= 1 || basket <= 0) return rate;
  return rate * (Math.floor(basket / per) * per) / basket;
}

export function payRules(rules, chain, todayIso) {
  const current = (chain.payments || []).filter((p) => !p.until || todayIso <= p.until);
  const listed = new Set(current.map((p) => p.payment));
  const notAccepted = new Set(chain.not_accepted || []);
  const everywhere = (rules.payments || [])
    .filter((p) => p.everywhere_rate != null && !listed.has(p.id) && !notAccepted.has(p.id))
    .map((p) => ({ payment: p.id, rate: p.everywhere_rate, per: p.everywhere_per || 1, note: '' }));
  return current.concat(everywhere);
}

/** Ranked {point, pay, pointPct, payPct, bonusPct, notes, total} for what this shopper holds. */
export function combos(rules, chain, programs, payments, now = new Date(), basket = 1250, valuation = {}) {
  const today = localIso(now);
  const hour = now.getHours();
  const day = now.getDate();
  const value = (id) => (id && valuation[id] != null ? valuation[id] : 1);
  const paymentsById = Object.fromEntries((rules.payments || []).map((p) => [p.id, p]));
  const pointOpts = (chain.points || []).filter((p) => programs.has(p.program) && (!p.until || today <= p.until)).concat([null]);
  const payList = payRules(rules, chain, today).filter((q) => payments.has(q.payment));
  const payOpts = payList.length ? payList : [null];
  const out = [];
  for (const p of pointOpts) {
    for (const q of payOpts) {
      if (q && q.requires && (!p || p.program !== q.requires)) continue;
      const pointPct = p ? effective(rateAt(p, hour, day), p.per || 1, basket) * value(p.program) : 0;
      const payPct = q ? effective(q.rate, q.per || 1, basket) * value(paymentsById[q.payment]?.point_program) : 0;
      const camps = (rules.campaigns || []).filter((c) =>
        (!c.from || today >= c.from) && (!c.to || today <= c.to) &&
        (!c.chain || c.chain === chain.id) &&
        (c.program || c.payment) &&
        (!c.program || c.program === p?.program) &&
        (!c.payment || c.payment === q?.payment));
      const bonusPct = camps.reduce((s, c) => s + c.bonus, 0);
      out.push({ point: p, pay: q, pointPct, payPct, bonusPct, notes: camps.map((c) => c.note), total: pointPct + payPct + bonusPct });
    }
  }
  out.sort((a, b) => (b.total - a.total) || ((a.point ? 0 : 1) - (b.point ? 0 : 1)));
  return out;
}

// ---- store map --------------------------------------------------------------------------------------

export const CELLS_PER_DEGREE = 5; // 0.2° tiles

export function cellOf(lat, lon) {
  return [Math.floor(lat * CELLS_PER_DEGREE), Math.floor(lon * CELLS_PER_DEGREE)];
}

export function cellsAround(lat, lon) {
  const [a, b] = cellOf(lat, lon);
  const out = [];
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) out.push(`${a + i}_${b + j}`);
  return out;
}

export function meters(lat1, lon1, lat2, lon2) {
  const k = 111320;
  const dy = (lat2 - lat1) * k;
  const dx = (lon2 - lon1) * k * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
  return Math.sqrt(dx * dx + dy * dy);
}

/** stores: [{chain, lat, lon, name}] -> nearest first, within maxMeters. */
export function nearest(stores, lat, lon, limit = 8, maxMeters = 300) {
  return stores
    .map((s) => ({ ...s, d: meters(lat, lon, s.lat, s.lon) }))
    .filter((s) => s.d <= maxMeters)
    .sort((a, b) => a.d - b.d)
    .slice(0, limit);
}

/** The nearest store, unless it's far or a different chain is about as close (then ask). */
export function confidentPick(list, accuracy = 0) {
  const first = list[0];
  if (!first || first.d > Math.max(120, accuracy)) return null;
  const rival = list.slice(1).find((s) => s.chain !== first.chain);
  if (rival && rival.d - first.d < 25) return null;
  return first;
}

/** Tile file -> stores. Format: {"c":[chain ids], "s":[[chainIndex, lat, lon, name], ...]} */
/** "FamilyMart · Shinjuku Sanchome": the chain's English name plus the branch in romaji. */
export function storeEnglish(chain, en) {
  return [chain?.name, en].filter(Boolean).join(' · ');
}

/** Point cards a chain takes today, best rate first, one rule per card. */
export function acceptedCards(chain, now = new Date()) {
  const today = localIso(now);
  const seen = new Set();
  return (chain.points || [])
    .filter((p) => !p.until || today <= p.until)
    .sort((a, b) => b.rate - a.rate)
    .filter((p) => !seen.has(p.program) && seen.add(p.program));
}

export function decodeTile(json) {
  const chains = json.c || [];
  // en: the branch in romaji ("Shinjuku Sanchome"), when the store map has one.
  return (json.s || []).map(([ci, lat, lon, name, en = '']) => ({ chain: chains[ci], lat, lon, name, en }));
}
