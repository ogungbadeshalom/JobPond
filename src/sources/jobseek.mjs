// jobseek source adapter — keyless MCP endpoint (jseek.co/mcp) over Streamable HTTP.
// initialize -> tools/call("search_jobs", { q, limit }) -> { companies: [{ name, slug, topPostings: [...] }] }
// NOTE: MUST omit `wm` when wanting all work modes (empty string returns 0 results).
// LICENSE: jobseek data is CC BY-NC 4.0 — live search only, never bulk republish.

const JOBSEEK_MCP = 'https://jseek.co/mcp';
let _id = 0; // monotonic JSON-RPC id (Date.now collides under concurrency)

async function rpc(method, params) {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: ++_id,
    method,
    ...(params !== undefined ? { params } : {}),
  });
  const res = await fetch(JOBSEEK_MCP, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2024-11-05',
    },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`jobseek MCP HTTP ${res.status}`);
  const text = await res.text();
  let msg;
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (l.startsWith('data:')) {
      try {
        msg = JSON.parse(l.slice(5).trim());
      } catch {
        /* keep-alive frame */
      }
    }
  }
  if (msg?.error) throw new Error(`jobseek MCP error: ${msg.error.message || JSON.stringify(msg.error)}`);
  return msg?.result;
}

async function ensureReady() {
  await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'applyos-job-river', version: '0.1' },
  });
}

async function searchJobs(args) {
  const result = await rpc('tools/call', { name: 'search_jobs', arguments: args });
  let payload = null;
  for (const c of result?.content ?? []) {
    if (c.type === 'json') payload = c.json;
    else if (c.type === 'text' && c.text) {
      try {
        payload = JSON.parse(c.text);
      } catch {
        /* not json */
      }
    }
    if (payload) break;
  }
  return payload ?? { companies: [] };
}

function toCandidate(co, j) {
  if (!j.id && !j.url) return null;
  const c = {
    job_url: j.url || `https://jseek.co/en/company/${co.slug ?? ''}?show=${j.id}`,
    site: 'jobseek',
    board: 'jobseek',
    title: (j.title || '').trim() || 'Untitled role',
    company: (co.name || '').trim() || '',
  };
  if (j.location) c.location = String(j.location);
  return c;
}

export async function fetchJobseek({ term, limit = 50 } = {}) {
  await ensureReady();
  const payload = await searchJobs({ q: term ?? '', limit: limit ?? 50 });
  const out = [];
  for (const co of payload.companies ?? []) {
    for (const j of co.topPostings ?? []) {
      const c = toCandidate(co, j);
      if (c) out.push(c);
      if (out.length >= (limit ?? 50)) return out;
    }
  }
  return out;
}

export const jobseekSource = {
  name: 'jobseek',
  listJobs: fetchJobseek,
};