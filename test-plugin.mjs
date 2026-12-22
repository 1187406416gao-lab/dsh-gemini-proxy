import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL('C:/Users/11874/Documents/deepseek-harness/default-workspace/dsh-gemini-proxy/lib/index.js').href);
const tools = new Map();
const ctx = {
  tools: {
    register(def) {
      tools.set(def.name, def);
      return () => tools.delete(def.name);
    },
  },
  effect(fn) {
    // fn returns cleanup; don't run
    return fn();
  },
};
mod.apply(ctx, {
  enabled: true,
  proxyUrl: 'http://127.0.0.1:7897',
  hosts: ['https://generativelanguage.googleapis.com'],
  biliAdminUrl: 'http://127.0.0.1:18787',
  timeoutMs: 8000,
});
await new Promise((r) => setTimeout(r, 500));
console.log('registered:', [...tools.keys()]);
const status = await tools.get('gemini_proxy_status').execute({});
console.log('STATUS:', JSON.stringify(status, null, 2).slice(0, 1600));
const verify = await tools.get('gemini_proxy_verify').execute({});
console.log('VERIFY:', JSON.stringify(verify, null, 2).slice(0, 1600));
const cfgRes = await tools.get('gemini_proxy_configure').execute({});
console.log('CONFIGURE(sync-only):', JSON.stringify(cfgRes, null, 2).slice(0, 1200));
