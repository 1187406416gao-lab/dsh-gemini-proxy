// Offline unit test: fake bili admin API via global fetch stub, fake configEditor.
import { pathToFileURL } from 'node:url';

const calls = [];
let biliConfig = {
  providers: {
    'https://generativelanguage.googleapis.com': { protocol: 'google', settings: { note: 'keep' } },
    'https://old.example': { proxy: 'http://127.0.0.1:7897' },
    'https://keep.example': { protocol: 'openai', proxy: 'http://127.0.0.1:9999' },
  },
};
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url, method: init.method || 'GET', body: init.body });
  const u = new URL(url);
  if (u.pathname === '/__bili/config' && (init.method || 'GET') === 'GET') {
    return new Response(JSON.stringify({ path: 'fake', providers: biliConfig.providers }), { status: 200 });
  }
  if (u.pathname === '/__bili/config' && init.method === 'PUT') {
    const body = JSON.parse(init.body);
    biliConfig = { providers: body.providers };
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  if (u.pathname === '/__bili/config/reload' && init.method === 'POST') {
    return new Response(JSON.stringify({ ok: true, count: Object.keys(biliConfig.providers).length }), { status: 200 });
  }
  return new Response('not found', { status: 404 });
};

const mod = await import(pathToFileURL('C:/Users/11874/Documents/deepseek-harness/default-workspace/dsh-gemini-proxy/lib/index.js').href + `?t=${Date.now()}`);
const tools = new Map();
let savedConfig = { enabled: true, proxyUrl: 'http://127.0.0.1:7897', hosts: ['https://generativelanguage.googleapis.com', 'https://old.example'], biliAdminUrl: 'http://127.0.0.1:18787', timeoutMs: 8000 };
const ctx = {
  fiber: { entry: { options: { id: 'include:dsh-gemini-proxy' } } },
  get(name) {
    if (name !== 'configEditor') return undefined;
    return {
      async edit(entry, change) {
        savedConfig = change(savedConfig);
      },
    };
  },
  tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
  effect() {},
};
mod.apply(ctx, savedConfig);
await new Promise((r) => setTimeout(r, 50));

const assert = (cond, msg) => {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exitCode = 1;
  } else {
    console.log('PASS:', msg);
  }
};
assert(tools.has('gemini_proxy_status') && tools.has('gemini_proxy_verify') && tools.has('gemini_proxy_configure'), 'three tools registered');
assert(biliConfig.providers['https://generativelanguage.googleapis.com'].proxy === 'http://127.0.0.1:7897', 'initial sync sets proxy on gemini host');
assert(biliConfig.providers['https://generativelanguage.googleapis.com'].settings.note === 'keep', 'initial sync preserves other provider fields');
assert(biliConfig.providers['https://keep.example'].proxy === 'http://127.0.0.1:9999', 'initial sync leaves unrelated providers untouched');

// Invalid proxyUrl must not save
let res = await tools.get('gemini_proxy_configure').execute({ proxyUrl: 'socks5://127.0.0.1:7897' });
assert(res.ok === false && /http/.test(res.error), 'socks proxy rejected with clear error');
res = await tools.get('gemini_proxy_configure').execute({ timeoutMs: -1 });
assert(res.ok === false, 'negative timeout rejected');
res = await tools.get('gemini_proxy_configure').execute({ hosts: [] });
assert(res.ok === false, 'empty hosts rejected');

// Persist non-default timeoutMs + hosts removal (old.example should be cleaned, keep.example untouched)
res = await tools.get('gemini_proxy_configure').execute({ timeoutMs: 9000, hosts: ['https://generativelanguage.googleapis.com'] });
assert(res.saved === true && res.ok === true, 'configure persists and syncs');
assert(savedConfig.timeoutMs === 9000, 'configEditor received new timeoutMs');
assert(biliConfig.providers['https://old.example'] === undefined, 'removed host with only proxy field cleaned');
assert(biliConfig.providers['https://keep.example'].proxy === 'http://127.0.0.1:9999', 'unrelated provider still untouched');
assert(biliConfig.providers['https://generativelanguage.googleapis.com'].settings.note === 'keep', 'other fields preserved after cleanup');

// In-memory cfg updated: status reports 9000
const status = await tools.get('gemini_proxy_status').execute({});
assert(status.config.timeoutMs === 9000, 'in-memory config updated after configure');
assert(status.bili.routeOk === true && status.bili.drift.length === 0, 'status reports routeOk after configure');

// restore
res = await tools.get('gemini_proxy_configure').execute({ timeoutMs: 8000 });
const status2 = await tools.get('gemini_proxy_status').execute({});
assert(status2.config.timeoutMs === 8000, 'config restored to 8000');
console.log('calls:', calls.map((c) => `${c.method} ${new URL(c.url).pathname}`).join(', '));
