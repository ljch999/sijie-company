const GATE_HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4';
const COST_PCT = 0.10;
const LEVERAGE = 2;
const OPEN_BEFORE_SEC = 90;
const MAX_MIN_ORDER = 5;

let contractInfo = {};
let memEnabled = false;
let memStartBalance = null;
let memPositions = {};

export default {
  async scheduled(event, env, ctx) {
    const enabled = await getEnabled(env);
    if (enabled) ctx.waitUntil(runArbitrage(env));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const target = url.searchParams.get('url');
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
    }
    if (url.pathname === '/debug') {
      let kvTest = null;
      if (env.STATE) {
        try {
          await env.STATE.put('test', 'ok');
          kvTest = await env.STATE.get('test');
        } catch (e) { kvTest = e.message; }
      }
      return new Response(JSON.stringify({
        hasState: !!env.STATE,
        kvTest,
        keys: Object.keys(env).filter(k => !k.startsWith('GATE'))
      }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/toggle') {
      const on = url.searchParams.get('on') === '1';
      const result = await setEnabled(env, on);
      if (on) {
        const b = await getBalance(env);
        if (b.ok) await setStartBalance(env, b.total);
      }
      return new Response(JSON.stringify({ ok: true, enabled: on, result }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/status') {
      const enabled = await getEnabled(env);
      const positions = await getPositions(env);
      return new Response(JSON.stringify({ enabled, positions: Object.keys(positions), hasKV: !!env.STATE }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/balance') {
      try {
        const balance = await getBalance(env);
        const start = await getStartBalance(env);
        if (balance.ok && start) {
          balance.pnl = (parseFloat(balance.total) - parseFloat(start)).toFixed(1);
        }
        return new Response(JSON.stringify(balance), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      }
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
      const enabled = await getEnabled(env);
      if (!enabled) return new Response(JSON.stringify({ ok: false, msg: 'disabled', hasKV: !!env.STATE }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      const result = await runArbitrage(env);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    return new Response('ok');
  }
};

async function getEnabled(env) {
  if (env.STATE) {
    try { return (await env.STATE.get('enabled')) === '1'; } catch { return memEnabled; }
  }
  return memEnabled;
}

async function setEnabled(env, on) {
  memEnabled = on;
  if (env.STATE) {
    try {
      await env.STATE.put('enabled', on ? '1' : '0');
      const check = await env.STATE.get('enabled');
      return { wrote: true, check };
    } catch (e) { return { wrote: false, error: e.message }; }
  }
  return { wrote: false, reason: 'no kv' };
}

async function getStartBalance(env) {
  if (env.STATE) {
    try { return await env.STATE.get('startBalance'); } catch { return memStartBalance; }
  }
  return memStartBalance;
}

async function setStartBalance(env, val) {
  memStartBalance = val;
  if (env.STATE) {
    try { await env.STATE.put('startBalance', val); } catch {}
  }
}

async function getPositions(env) {
  if (env.STATE) {
    try { return await env.STATE.get('positions', 'json') || {}; } catch { return memPositions; }
  }
  return memPositions;
}

async function savePositions(env, positions) {
  memPositions = positions;
  if (env.STATE) {
    try { await env.STATE.put('positions', JSON.stringify(positions)); } catch {}
  }
}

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
    const unified = await gateRequest(env, 'GET', '/unified/accounts', '');
    let total = 0;
    if (unified && unified.total) {
      total = parseFloat(unified.total);
    } else {
      const spot = await gateRequest(env, 'GET', '/spot/accounts', '');
      const fut = await gateRequest(env, 'GET', '/futures/usdt/accounts', '');
      let spotUsdt = 0;
      if (Array.isArray(spot)) {
        const u = spot.find(a => a.currency === 'USDT');
        if (u) spotUsdt = parseFloat(u.available) + parseFloat(u.locked || 0);
      }
      const futUsdt = fut.total ? parseFloat(fut.total) : 0;
      total = spotUsdt + futUsdt;
    }
    return { ok: true, total: total.toFixed(1), spot: total.toFixed(1), fut: '0.0' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function loadContractInfo() {
  if (Object.keys(contractInfo).length > 0) return;
  const res = await fetch(GATE_HOST + PREFIX + '/futures/usdt/contracts');
  const data = await res.json();
  data.forEach(c => {
    contractInfo[c.name] = {
      sizeMin: c.order_size_min || 1,
      quanto: parseFloat(c.quanto_multiplier || 1)
    };
  });
}

function getMinOrderValue(pair, price) {
  const info = contractInfo[pair];
  if (!info) return 999;
  return info.sizeMin * info.quanto * price;
}

async function closePositions(env) {
  const positions = await getPositions(env);
  const results = [];
  for (const pair of Object.keys(positions)) {
    const pos = positions[pair];
    const futClose = await gateRequest(env, 'POST', '/futures/usdt/orders', JSON.stringify({
      contract: pair, size: -pos.futSize, price: '0', tif: 'ioc', reduce_only: true
    }));
    const spotClose = await gateRequest(env, 'POST', '/spot/orders', JSON.stringify({
      currency_pair: pair, side: pos.spotSide === 'buy' ? 'sell' : 'buy', amount: pos.qty, type: 'market', account: 'unified'
    }));
    results.push({ pair, futClose, spotClose });
    delete positions[pair];
  }
  await savePositions(env, positions);
  return results;
}

async function runArbitrage(env) {
  if (!env.GATE_API_KEY || !env.GATE_API_SECRET) return { ok: false, msg: 'no key' };
  const secsToSettle = getSecondsToSettle();
  const positions = await getPositions(env);

  if (secsToSettle > 3600 && Object.keys(positions).length > 0) {
    const closed = await closePositions(env);
    return { ok: true, msg: 'closed', closed };
  }

  if (secsToSettle > OPEN_BEFORE_SEC) {
    return { ok: true, msg: 'waiting', secsToSettle };
  }

  if (Object.keys(positions).length > 0) {
    return { ok: true, msg: 'already opened', secsToSettle };
  }

  try {
    await loadContractInfo();

    const balance = await getBalance(env);
    if (!balance.ok) return { ok: false, msg: 'balance error' };

    const totalUsdt = parseFloat(balance.total);
    if (totalUsdt < 1) return { ok: false, msg: 'insufficient balance' };

    const useUsdt = totalUsdt / 2;

    const [spotRes, futRes] = await Promise.all([
      fetch(GATE_HOST + PREFIX + '/spot/tickers'),
      fetch(GATE_HOST + PREFIX + '/futures/usdt/tickers')
    ]);
    const spot = await spotRes.json();
    const fut = await futRes.json();
    const spotMap = {};
    spot.forEach(t => { if (t.currency_pair && t.last) spotMap[t.currency_pair] = parseFloat(t.last); });

    let candidates = [];
    fut.forEach(f => {
      if (!f.contract || !f.last || f.funding_rate == null) return;
      const pair = f.contract;
      if (!spotMap[pair]) return;
      const price = parseFloat(f.last);
      const minOrder = getMinOrderValue(pair, price);
      if (minOrder > MAX_MIN_ORDER) return;
      const rate = parseFloat(f.funding_rate);
      const absRate = Math.abs(rate * 100);
      if (absRate <= COST_PCT) return;
      const netPct = absRate - COST_PCT;
      const leveragedPct = netPct * LEVERAGE;
      candidates.push({ pair, spotPrice: spotMap[pair], ratePct: rate * 100, netPct, leveragedPct, dir: rate > 0 ? 'short_fut' : 'long_fut', minOrder });
    });
    candidates.sort((a, b) => b.leveragedPct - a.leveragedPct);

    if (candidates.length === 0) return { ok: true, msg: 'no opportunity', secsToSettle };

    for (const best of candidates) {
      if (useUsdt < best.minOrder) continue;

      await gateRequest(env, 'POST', '/futures/usdt/positions/cross_mode', JSON.stringify({
        mode: 'ISOLATED',
        contract: best.pair
      }));

      const qty = useUsdt / best.spotPrice;
      const qtyStr = qty.toFixed(2);
      const futSize = best.dir === 'short_fut' ? -parseFloat(qtyStr) : parseFloat(qtyStr);
      const spotSide = best.dir === 'short_fut' ? 'buy' : 'sell';

      const futBody = JSON.stringify({ contract: best.pair, size: futSize, price: '0', tif: 'ioc' });
      const spotBody = JSON.stringify({ currency_pair: best.pair, side: spotSide, amount: qtyStr, type: 'market', account: 'unified' });

      const [futOrder, spotOrder] = await Promise.all([
        gateRequest(env, 'POST', '/futures/usdt/orders', futBody),
        gateRequest(env, 'POST', '/spot/orders', spotBody)
      ]);

      if (futOrder.id && spotOrder.id) {
        positions[best.pair] = { futSize, spotSide, qty: qtyStr };
        await savePositions(env, positions);
        return { ok: true, msg: 'opened', best, futOrder, spotOrder, secsToSettle, used: useUsdt.toFixed(1) };
      }
    }

    return { ok: true, msg: 'no affordable opportunity', secsToSettle, tried: candidates.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
