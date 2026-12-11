const GATE_HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4';
const COST_PCT = 0.10;
const LEVERAGE = 2;
const OPEN_BEFORE_SEC = 180;
const MAX_MIN_ORDER = 5;

let contractInfo = {};
let memPositions = {};
let memEnabled = false;

function round1(n) {
  return Math.floor(n * 10) / 10;
}

export default {
  async scheduled(event, env, ctx) {
    const enabled = await getEnabled(env);
    if (enabled) ctx.waitUntil(runArbitrage(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
    }
    if (url.pathname === '/debug') {
      return new Response(JSON.stringify({
        hasSTATE: !!env.STATE,
        envKeys: Object.keys(env),
        hasKV: !!env.STATE
      }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/' && !url.searchParams.has('url')) {
      const html = await fetch('https://ljch999.github.io/sijie-company/');
      return new Response(await html.text(), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    if (url.pathname === '/balance') {
      const b = await getBalance(env);
      return new Response(JSON.stringify(b), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/status') {
      const enabled = await getEnabled(env);
      const positions = await getPositions(env);
      return new Response(JSON.stringify({ enabled, positions: Object.keys(positions), hasKV: !!env.STATE }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/toggle') {
      const on = url.searchParams.get('on') === '1';
      await setEnabled(env, on);
      return new Response(JSON.stringify({ ok: true, enabled: on }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/run') {
      const enabled = await getEnabled(env);
      if (!enabled) return new Response(JSON.stringify({ ok: true, msg: 'disabled' }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      const result = await runArbitrage(env);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.searchParams.get('url')) {
      try {
        const res = await fetch(url.searchParams.get('url'));
        return new Response(await res.text(), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      }
    }
    return new Response('ok');
  }
};

async function getEnabled(env) {
  if (env.STATE) {
    try {
      const val = await env.STATE.get('enabled');
      return val === '1';
    } catch { return memEnabled; }
  }
  return memEnabled;
}

async function setEnabled(env, val) {
  memEnabled = val;
  if (env.STATE) {
    try { await env.STATE.put('enabled', val ? '1' : '0'); } catch {}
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
  try { return JSON.parse(text); } catch { return { raw: text.substring(0, 200), status: res.status }; }
}

async function getBalance(env) {
  const unified = await gateRequest(env, 'GET', '/unified/accounts', '');
  const balances = {};
  if (unified && unified.balances) {
    for (const [coin, info] of Object.entries(unified.balances)) {
      const avail = parseFloat(info.available);
      if (avail > 0) balances[coin] = avail;
    }
  }
  return { balances, usdt: balances.USDT || 0, total: unified.unified_account_total };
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

async function setLeverage(env, contract) {
  const query = 'margin_mode=cross&leverage=' + LEVERAGE;
  return await gateRequest(env, 'POST', '/futures/usdt/positions/' + contract + '/set_leverage', '', query);
}

async function closePositions(env) {
  const positions = await getPositions(env);
  const results = [];
  for (const pair of Object.keys(positions)) {
    const pos = positions[pair];
    const futClose = await gateRequest(env, 'POST', '/futures/usdt/orders', JSON.stringify({
      contract: pair, size: -pos.futSize, price: '0', tif: 'ioc', reduce_only: true, pos_margin_mode: 'cross'
    }));
    const spotClose = await gateRequest(env, 'POST', '/spot/orders', JSON.stringify({
      currency_pair: pair, side: 'sell', amount: pos.coinQty, type: 'market', time_in_force: 'ioc', account: 'unified'
    }));
    results.push({ pair, futClose, spotClose });
    delete positions[pair];
  }
  await savePositions(env, positions);
  return results;
}

async function rollback(env, pair, futOrder, spotOrder, coinQty, futSize) {
  const results = [];
  if (futOrder && futOrder.id) {
    const close = await gateRequest(env, 'POST', '/futures/usdt/orders', JSON.stringify({
      contract: pair, size: -futSize, price: '0', tif: 'ioc', reduce_only: true, pos_margin_mode: 'cross'
    }));
    results.push({ type: 'fut_close', close });
  }
  if (spotOrder && spotOrder.id) {
    const close = await gateRequest(env, 'POST', '/spot/orders', JSON.stringify({
      currency_pair: pair, side: 'sell', amount: coinQty, type: 'market', time_in_force: 'ioc', account: 'unified'
    }));
    results.push({ type: 'spot_close', close });
  }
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
    return { ok: true, msg: 'already opened', positions: Object.keys(positions) };
  }

  try {
    await loadContractInfo();

    const bal = await getBalance(env);
    const totalUsdt = bal.usdt;
    if (totalUsdt < 6) return { ok: false, msg: 'insufficient balance', total: totalUsdt };

    const spotUsdt = round1(totalUsdt * 2 / 3);
    const futMargin = round1(totalUsdt / 3);
    const notional = spotUsdt;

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
      if (minOrder > spotUsdt) return;
      const rate = parseFloat(f.funding_rate);
      if (rate <= 0) return;
      const ratePct = rate * 100;
      if (ratePct <= COST_PCT) return;
      const netPct = ratePct - COST_PCT;
      candidates.push({ pair, spotPrice: spotMap[pair], ratePct, netPct, minOrder });
    });
    candidates.sort((a, b) => b.netPct - a.netPct);

    if (candidates.length === 0) return { ok: true, msg: 'no opportunity', secsToSettle };

    for (const best of candidates) {
      if (spotUsdt < 3) continue;

      const info = contractInfo[best.pair];
      const quanto = info ? info.quanto : 1;
      const contracts = Math.floor((notional / best.spotPrice) / quanto);
      if (contracts < 1) continue;
      const futSize = -contracts;
      const coinQty = contracts * quanto;

      await gateRequest(env, 'POST', '/futures/usdt/positions/cross_mode', JSON.stringify({
        mode: 'CROSS',
        contract: best.pair
      }));

      const levResult = await setLeverage(env, best.pair);
      if (levResult.label) continue;

      const futBody = JSON.stringify({
        contract: best.pair,
        size: futSize,
        price: '0',
        tif: 'ioc',
        pos_margin_mode: 'cross'
      });
      const spotBody = JSON.stringify({
        currency_pair: best.pair,
        side: 'buy',
        amount: spotUsdt.toFixed(1),
        type: 'market',
        time_in_force: 'ioc',
        account: 'unified'
      });

      const [futOrder, spotOrder] = await Promise.all([
        gateRequest(env, 'POST', '/futures/usdt/orders', futBody),
        gateRequest(env, 'POST', '/spot/orders', spotBody)
      ]);

      const futOk = futOrder && futOrder.id && (futOrder.status === 'finished' || futOrder.status === 'closed');
      const spotOk = spotOrder && spotOrder.id && (spotOrder.status === 'closed' || spotOrder.status === 'finished');

      if (futOk && spotOk) {
        positions[best.pair] = { futSize, coinQty: coinQty.toFixed(2), used: spotUsdt };
        await savePositions(env, positions);
        return { ok: true, msg: 'opened', best, spotUsdt, futMargin, notional, leverage: LEVERAGE };
      }

      if (futOk || spotOk) {
        const rollbackResult = await rollback(env, best.pair, futOrder, spotOrder, coinQty.toFixed(2), futSize);
        return { ok: false, msg: 'partial, rolled back', best, futOrder, spotOrder, rollback: rollbackResult };
      }
    }

    return { ok: true, msg: 'no affordable opportunity', secsToSettle };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
