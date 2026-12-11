// Gate 套利后台任务
// 需要在 Cloudflare Worker 设置 Secret: GATE_API_KEY, GATE_API_SECRET

const GATE_API = 'https://api.gateio.ws/api/v4';
const COST_PCT = 0.10;

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkAndTrade(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 代理请求（前端用）
    const target = url.searchParams.get('url');
    if (target) {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
          }
        });
      }
      try {
        const res = await fetch(target, {
          headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
        });
        const data = await res.text();
        return new Response(data, {
          status: res.status,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
          }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      }
    }

    // 手动触发检查
    if (url.pathname === '/check') {
      const result = await checkAndTrade(env);
      return new Response(JSON.stringify(result), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    return new Response('Gate Arbitrage Worker', { status: 200 });
  }
};

async function checkAndTrade(env) {
  const apiKey = env.GATE_API_KEY;
  const apiSecret = env.GATE_API_SECRET;

  if (!apiKey || !apiSecret) {
    return { ok: false, msg: 'API Key 未配置' };
  }

  try {
    // 获取行情
    const [spotRes, futRes] = await Promise.all([
      fetch(GATE_API + '/spot/tickers'),
      fetch(GATE_API + '/futures/usdt/tickers')
    ]);
    const spot = await spotRes.json();
    const fut = await futRes.json();

    const spotMap = {};
    spot.forEach(t => { if (t.currency_pair && t.last) spotMap[t.currency_pair] = parseFloat(t.last); });

    // 找最高利润机会
    let best = null;
    fut.forEach(f => {
      if (!f.contract || !f.last || f.funding_rate == null) return;
      const pair = f.contract;
      if (!spotMap[pair]) return;
      const rate = parseFloat(f.funding_rate);
      const absRate = Math.abs(rate * 100);
      if (absRate <= COST_PCT) return;
      const netPct = absRate - COST_PCT;
      if (!best || netPct > best.netPct) {
        best = { pair, rate, absRate, netPct, dir: rate > 0 ? 'short_fut' : 'long_fut' };
      }
    });

    if (!best) {
      return { ok: true, msg: '暂无利润机会' };
    }

    // TODO: 实际下单逻辑（需要签名）
    // 这里只记录机会，真正下单需要实现 Gate 签名
    return {
      ok: true,
      msg: '发现机会',
      opportunity: best,
      note: '下单逻辑待实现（需要 API Secret 签名）'
    };

  } catch (e) {
    return { ok: false, msg: e.message };
  }
}
