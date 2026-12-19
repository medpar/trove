// Trove AI relay: an OpenAI-compatible endpoint backed by Cloudflare Workers AI (free daily
// allowance, no keys: the AI binding authenticates). Trove calls it through AI_BASE_URL.
//   POST /v1/chat/completions  {model, messages, max_tokens, temperature}
//   POST /v1/embeddings        {model, input}
// PDFs sent as a "file" part are converted with Workers AI's free document-to-Markdown.
// Also Trove's small state (sign-ins, sync bookkeeping, caches) in Workers KV, so it costs nothing
// on Vercel (Trove's TROVE_STATE_URL = https://<this worker>/state):
//   GET | PUT | DELETE /state/<name>     the JSON document stored under <name>
// Auth: Authorization: Bearer <TROVE_AI_SECRET> (or TROVE_STATE_SECRET for /state, when set).

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const fail = (status, message, type = 'error') => json({ error: { message, type } }, status);

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Workers AI errors when the free daily allowance is used up: surface them as a quota error. */
function aiError(e) {
  const msg = String(e?.message || e);
  if (/neuron|allocation|quota|limit|3036|4006|exceeded/i.test(msg)) return fail(429, `Workers AI daily free allowance used up (resets 00:00 UTC): ${msg}`, 'quota_exceeded');
  return fail(502, `Workers AI: ${msg}`);
}

function dataUrlToBlob(url) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url || '');
  if (!m) return null;
  const bytes = m[2] ? Uint8Array.from(atob(m[3]), (c) => c.charCodeAt(0)) : new TextEncoder().encode(decodeURIComponent(m[3]));
  return new Blob([bytes], { type: m[1] || 'application/octet-stream' });
}

/** Text of a completion, whatever shape the model returns. */
function textOf(out) {
  if (typeof out === 'string') return out;
  if (typeof out?.response === 'string') return out.response;
  if (out?.response && typeof out.response === 'object') return JSON.stringify(out.response);
  const msg = out?.choices?.[0]?.message || {};
  const c = msg.content;
  if (typeof c === 'string' && c.trim()) return c;
  if (Array.isArray(c)) return c.map((p) => p.text || '').join('');
  // Some models put the whole answer in the reasoning field when thinking is turned off.
  return typeof msg.reasoning_content === 'string' ? msg.reasoning_content : typeof msg.reasoning === 'string' ? msg.reasoning : '';
}

const stripThinking = (s) => s.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim();

const STATE_NAME = /^[\w.-]+(\/[\w.-]+)*$/;

async function state(req, env, name) {
  if (!env.STATE) return fail(501, 'This worker has no STATE KV namespace (see wrangler.toml)');
  if (!name || name.length > 200 || name.includes('..') || !STATE_NAME.test(name)) return fail(400, 'Bad state name');
  try {
    if (req.method === 'GET') {
      const value = await env.STATE.get(name, 'stream');
      return value ? new Response(value, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }) : fail(404, 'Not found', 'not_found');
    }
    if (req.method === 'PUT') {
      await env.STATE.put(name, await req.arrayBuffer());
      return json({ ok: true });
    }
    if (req.method === 'DELETE') {
      await env.STATE.delete(name);
      return json({ ok: true });
    }
    return fail(405, 'GET, PUT or DELETE');
  } catch (e) {
    // KV takes one write per second per key and has daily free limits: Trove retries or reports it.
    const msg = String(e?.message || e);
    return fail(/429|too many|limit/i.test(msg) ? 429 : 503, `Workers KV: ${msg}`);
  }
}

async function chat(body, env) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  // A PDF: free conversion, no model call.
  for (const m of messages) {
    for (const p of Array.isArray(m.content) ? m.content : []) {
      if (p?.type === 'file' && /^data:application\/pdf/i.test(p.file?.file_data || '')) {
        const blob = dataUrlToBlob(p.file.file_data);
        const [doc] = await env.AI.toMarkdown([{ name: p.file.filename || 'document.pdf', blob }]);
        // Keep the document text: drop the file heading, the metadata list and the page markers.
        const md = String(doc?.data || '');
        const i = md.indexOf('## Contents');
        const text = (i >= 0 ? md.slice(i + '## Contents'.length) : md.replace(/^# .*\n+## Metadata[\s\S]*?(?=\n## |$)/, '')).replace(/^### Page \d+\s*$/gm, '').trim();
        return { content: text, model: 'toMarkdown' };
      }
    }
  }
  const model = body.model || env.DEFAULT_MODEL;
  // Short structured answers: skip the hidden reasoning these models do by default.
  const input = { messages, max_tokens: Math.min(Number(body.max_tokens) || 800, 8192), temperature: body.temperature ?? 0.2 };
  if (/qwen|glm|gpt-oss|deepseek|kimi/i.test(model)) Object.assign(input, { chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'low' });
  const out = await env.AI.run(model, input);
  if (body.debug) return { content: JSON.stringify(out).slice(0, 3000), model, usage: out?.usage };
  return { content: stripThinking(textOf(out)), model, usage: out?.usage };
}

// Hourly (wrangler.toml [triggers]): ask Trove to enrich items still waiting for AI, so the
// backlog drains at the full free daily allowance instead of one batch from the daily cron.
// Trove stops a batch as soon as the allowance is used up, so later runs that day return fast.
async function drain(env) {
  if (!env.TROVE_URL || !env.TROVE_ENRICH_KEY) return;
  const res = await fetch(`${env.TROVE_URL.replace(/\/$/, '')}/api/enrich`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.TROVE_ENRICH_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ pending: true, limit: 60 }),
  });
  const r = await res.json().catch(() => ({}));
  console.log(JSON.stringify({ status: res.status, done: r.done, remaining: r.remaining, paused: r.paused || null, error: r.error || r.errors?.[0] || null }));
}

// Also hourly: ask Trove to read what you played on Spotify and YouTube on any device (phone, iPad,
// apps) with the sign-ins saved in its Settings → Shows. Trove answers right away and syncs after.
async function syncMedia(env) {
  if (!env.TROVE_URL || !env.TROVE_ENRICH_KEY) return;
  const res = await fetch(`${env.TROVE_URL.replace(/\/$/, '')}/api/media/sync`, { method: 'POST', headers: { authorization: `Bearer ${env.TROVE_ENRICH_KEY}` } });
  console.log(JSON.stringify({ media: res.status }));
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(Promise.allSettled([drain(env), syncMedia(env)]));
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/health') return json({ ok: true });
    const auth = req.headers.get('authorization') || '';
    if (url.pathname.startsWith('/state/')) {
      const secret = env.TROVE_STATE_SECRET || env.TROVE_AI_SECRET;
      if (!secret || !same(auth.replace(/^Bearer\s+/i, ''), secret)) return fail(401, 'Unauthorized', 'authentication_error');
      let name;
      try {
        name = decodeURIComponent(url.pathname.slice('/state/'.length));
      } catch {
        return fail(400, 'Bad state name');
      }
      return state(req, env, name);
    }
    if (req.method !== 'POST') return fail(405, 'POST only');
    if (!env.TROVE_AI_SECRET || !same(auth.replace(/^Bearer\s+/i, ''), env.TROVE_AI_SECRET)) return fail(401, 'Unauthorized', 'authentication_error');
    let body;
    try {
      body = await req.json();
    } catch {
      return fail(400, 'Invalid JSON');
    }
    try {
      if (url.pathname.endsWith('/chat/completions')) {
        const r = await chat(body, env);
        return json({ object: 'chat.completion', model: r.model, choices: [{ index: 0, message: { role: 'assistant', content: r.content }, finish_reason: 'stop' }], usage: r.usage });
      }
      if (url.pathname.endsWith('/embeddings')) {
        const input = Array.isArray(body.input) ? body.input : [body.input];
        const model = body.model || env.EMBED_MODEL;
        const out = await env.AI.run(model, { text: input.map((t) => String(t || ' ').slice(0, 8000)) });
        return json({ object: 'list', model, data: (out.data || []).map((embedding, index) => ({ object: 'embedding', index, embedding })) });
      }
      return fail(404, 'Unknown endpoint');
    } catch (e) {
      return aiError(e);
    }
  },
};
