// Cloudflare Worker 代理 — 优先 DeepSeek
export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400'
        }
      });
    }

    if (request.method !== 'POST') {
      return new Response('Only POST', { status: 405 });
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    const messages = body.messages || [];
    const max_tokens = Math.min(body.max_tokens || 100, 150);
    const temperature = body.temperature || 0.7;

    const providers = [];

    // DeepSeek 优先
    if (env.DEEPSEEK_KEY) {
      providers.push({
        name: 'DeepSeek',
        url: 'https://api.deepseek.com/v1/chat/completions',
        model: 'deepseek-chat',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${env.DEEPSEEK_KEY}`
        },
        timeout: 10000
      });
    }

    // 备用免 Key
    providers.push(
      {
        name: 'Kilo',
        url: 'https://ai-gateway.kilo.ai/api/v1/chat/completions',
        model: 'kilo-auto/free',
        headers: { 'Content-Type': 'application/json' },
        timeout: 6000
      },
      {
        name: 'Pollinations',
        url: 'https://text.pollinations.ai/openai/chat/completions',
        model: 'openai-fast',
        headers: { 'Content-Type': 'application/json' },
        timeout: 5500
      },
      {
        name: 'OVH',
        url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
        model: 'Qwen2.5-7B-Instruct',
        headers: { 'Content-Type': 'application/json' },
        timeout: 7000
      },
      {
        name: 'Horde',
        url: 'https://oai.aihorde.net/v1/chat/completions',
        model: 'koboldcpp/mythomax-l2-13b',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer 0000000000' },
        timeout: 9000
      }
    );

    for (const p of providers) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), p.timeout);
        const res = await fetch(p.url, {
          method: 'POST',
          headers: p.headers,
          body: JSON.stringify({
            model: p.model,
            messages,
            max_tokens,
            temperature
          }),
          signal: controller.signal
        });
        clearTimeout(timeout);

        if (!res.ok) continue;

        const data = await res.json();
        const reply = data.choices?.[0]?.message?.content;

        if (reply && reply.trim()) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: reply.trim() } }],
            provider: p.name
          }), {
            headers: {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'no-store'
            }
          });
        }
      } catch (e) {
        continue;
      }
    }

    return new Response(JSON.stringify({
      choices: [{ message: { content: '好的老板，我正在处理。' } }],
      provider: 'fallback'
    }), {
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }
};