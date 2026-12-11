const GATE_HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4';
const COST_PCT = 0.10;
const LEVERAGE = 2;
const OPEN_BEFORE_SEC = 90;

let tradingEnabled = false;
let openedPositions = {};
let startBalance = null;
let lastRebalance = null;

export default {
  async scheduled(event, env, ctx) {
    if (tradingEnabled) ctx.waitUntil(runArbitrage(env));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const target = url.searchParams.get('url');
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
    }
    if (url.pathname === '/toggle') {
      tradingEnabled = url.searchParams.get('on') === '1';
      let rebalanceResult = null;
      if (tradingEnabled) {
        rebalanceResult = await rebalance(env);
        lastRebalance = rebalanceResult;
        const b = await getBalance(env);
        if (b.ok) startBalance = parseFloat(b.total);
      }
      return new Response(JSON.stringify({ ok: true, enabled: tradingEnabled, rebalance: rebalanceResult }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/status') {
      return new Response(JSON.stringify({ enabled: tradingEnabled, positions: Object.keys(openedPositions), lastRebalance }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/balance') {
      const balance = await getBalance(env);
      if (balance.ok && startBalance) {
        balance.pnl = (parseFloat(balance.total) - startBalance).toFixed(1);
      }
      return new Response(JSON.stringify(balance), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/rebalance') {
      const result = await rebalance(env);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (target) {
      try {
        const res = await fetch(target);
        const data = await res.text();
        return new Response(data, { status: res.status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      }
    }
    if (url.pathname === '/run') {
      if (!tradingEnabled) return new Response(JSON.stringify({ ok: false, msg: 'disabled' }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      const result = await runArbitrage(env);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    return new Response('ok');
  }
};

function getSecondsToSettle() {
  const now = new Date();
  const utcHour = now.getUTCHours();
  const nextHours = [0, 8, 16, 24];
  let next = nextHours.find(h => h > utcHour);
  if (next === undefined) next = 24;
  const settle = new Date(now);
  settle.setUTCHours(next === 24 ? 0 : next, 0, 0, 0);
  if (next === 24) settle.setUTCDate(settle.getUTCDate() + 1);
  return Math.floor((settle - now) / 1000);
}

async function sha512Hex(text) {
  const hash = await crypto.subtle.digest('SHA-512', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha512Hex(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function gateRequest(env, method, path, bodyStr, query) {
  const ts = (Date.now() / 1000).toString();
  const bodyHash = await sha512Hex(bodyStr || '');
  const fullPath = PREFIX + path;
  const q = query || '';
  const signStr = method + '\n' + fullPath + '\n' + q + '\n' + bodyHash + '\n' + ts;
  const sign = await hmacSha512Hex(env.GATE_API_SECRET, signStr);
  const url = GATE_HOST + fullPath + (q ? '?' + q : '');
  const res = await fetch(url, {
    method,
    headers: { 'KEY': env.GATE_API_KEY, 'Timestamp': ts, 'SIGN': sign, 'Content-Type': 'application/json' },
    body: bodyStr || undefined
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text, status: res.status }; }
}

async function getBalance(env) {
  try {
    const spot = await gateRequest(env, 'GET', '/spot/accounts', '');
    const fut = await gateRequest(env, 'GET', '/futures/usdt/accounts', '');
    let spotUsdt = 0;
    if (Array.isArray(spot)) {
      const u = spot.find(a => a.currency === 'USDT');
      if (u) spotUsdt = parseFloat(u.available) + parseFloat(u.locked || 0);
    }
    const futUsdt = fut.total ? parseFloat(fut.total) : 0;
    const total = spotUsdt + futUsdt;
    return { ok: true, total: total.toFixed(1), spot: spotUsdt.toFixed(1), fut: futUsdt.toFixed(1), spotRaw: spotUsdt, futRaw: futUsdt };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function rebalance(env) {
  const b = await getBalance(env);
  if (!b.ok) return { ok: false, error: 'balance failed', detail: b };
  const total = b.spotRaw + b.futRaw;
  const half = total / 2;
  const diff = b.spotRaw - half;
  if (Math.abs(diff) < 0.1) return { ok: true, msg: 'already balanced', spot: b.spot, fut: b.fut };

  let transferResult;
  if (diff > 0) {
    transferResult = await gateRequest(env, 'POST', '/wallet/transfers', JSON.stringify({
      currency: 'USDT',
      from: 'spot',
      to: 'futures',
      amount: diff.toFixed(2),
      settle: 'usdt'
    }));
  } else {
    transferResult = await gateRequest(env, 'POST', '/wallet/transfers', JSON.stringify({
      currency: 'USDT',
      from: 'futures',
      to: 'spot',
      amount: Math.abs(diff).toFixed(2),
      settle: 'usdt'
    }));
  }
  return { ok: true, transferred: diff.toFixed(2), result: transferResult, before: { spot: b.spot, fut: b.fut } };
}

async function closePositions(env) {
  const results = [];
  for (const pair of Object.keys(openedPositions)) {
    const pos = openedPositions[pair];
    const futClose = await gateRequest(env, 'POST', '/futures/usdt/orders', JSON.stringify({
      contract: pair, size: -pos.futSize, price: '0', tif: 'ioc', reduce_only: true
    }));
    const spotClose = await gateRequest(env, 'POST', '/spot/orders', JSON.stringify({
      currency_pair: pair, side: pos.spotSide === 'buy' ? 'sell' : 'buy', amount: pos.qty, type: 'market', time_in_force: 'ioc', account: 'spot'
    }));
    results.push({ pair, futClose, spotClose });
    delete openedPositions[pair];
  }
  return results;
}

async function runArbitrage(env) {
  if (!env.GATE_API_KEY || !env.GATE_API_SECRET) return { ok: false, msg: 'no key' };
  const secsToSettle = getSecondsToSettle();

  if (secsToSettle > 3600 && Object.keys(openedPositions).length > 0) {
    const closed = await closePositions(env);
    const reb = await rebalance(env);
    return { ok: true, msg: 'closed and rebalanced', closed, reb };
  }

  if (secsToSettle > OPEN_BEFORE_SEC) {
    return { ok: true, msg: 'waiting', secsToSettle };
  }

  if (Object.keys(openedPositions).length > 0) {
    return { ok: true, msg: 'already opened', secsToSettle };
  }

  try {
    const reb = await rebalance(env);
    const balance = await getBalance(env);
    if (!balance.ok) return { ok: false, msg: 'balance error' };

    const totalUsdt = parseFloat(balance.total);
    if (totalUsdt < 5) return { ok: false, msg: 'insufficient balance' };

    const halfUsdt = totalUsdt / 2;

    const [spotRes, futRes] = await Promise.all([
      fetch(GATE_HOST + PREFIX + '/spot/tickers'),
      fetch(GATE_HOST + PREFIX + '/futures/usdt/tickers')
    ]);
    const spot = await spotRes.json();
    const fut = await futRes.json();
    const spotMap = {};
    spot.forEach(t => { if (t.currency_pair && t.last) spotMap[t.currency_pair] = parseFloat(t.last); });

    let best = null;
    fut.forEach(f => {
      if (!f.contract || !f.last || f.funding_rate == null) return;
      const pair = f.contract;
      if (!spotMap[pair]) return;
      const rate = parseFloat(f.funding_rate);
      const absRate = Math.abs(rate * 100);
      if (absRate <= COST_PCT) return;
      const netPct = absRate - COST_PCT;
      const leveragedPct = netPct * LEVERAGE;
      if (!best || leveragedPct > best.leveragedPct) {
        best = { pair, spotPrice: spotMap[pair], ratePct: rate * 100, netPct, leveragedPct, dir: rate > 0 ? 'short_fut' : 'long_fut' };
      }
    });
    if (!best) return { ok: true, msg: 'no opportunity', secsToSettle, reb };

    await gateRequest(env, 'POST', '/futures/usdt/positions/' + best.pair + '/leverage', '', 'leverage=' + LEVERAGE);

    const qty = (halfUsdt / best.spotPrice).toFixed(2);
    const futSize = best.dir === 'short_fut' ? -parseFloat(qty) : parseFloat(qty);
    const spotSide = best.dir === 'short_fut' ? 'buy' : 'sell';

    const futBody = JSON.stringify({ contract: best.pair, size: futSize, price: '0', tif: 'ioc' });
    const spotBody = JSON.stringify({ currency_pair: best.pair, side: spotSide, amount: qty, type: 'market', time_in_force: 'ioc', account: 'spot' });

    const [futOrder, spotOrder] = await Promise.all([
      gateRequest(env, 'POST', '/futures/usdt/orders', futBody),
      gateRequest(env, 'POST', '/spot/orders', spotBody)
    ]);

    openedPositions[best.pair] = { futSize, spotSide, qty };
    return { ok: true, msg: 'opened', best, futOrder, spotOrder, secsToSettle, used: halfUsdt.toFixed(1) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
