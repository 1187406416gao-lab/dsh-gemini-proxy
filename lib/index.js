/**
 * dsh-gemini-proxy
 *
 * Keeps the billion-context (bili) upstream route table pointed at a local
 * HTTP proxy for the configured Gemini upstream origins. DSH's Gemini
 * requests are intercepted by bili (native fetch chain), so a per-provider
 * `proxy` route entry is the working network lever.
 *
 * Config (cordis.patch.yml row, editable through the Configure tool):
 *   enabled      boolean   default true
 *   proxyUrl     string    default http://127.0.0.1:7897
 *   hosts        string[]  default ["https://generativelanguage.googleapis.com"]
 *   biliAdminUrl string    default http://127.0.0.1:18787
 *   timeoutMs    number    default 8000
 *
 * Tools:
 *   gemini_proxy_status    read-only report: config, bili route drift, proxy TCP reachability
 *   gemini_proxy_verify    end-to-end CONNECT/TLS/HTTPS check through the proxy for each host
 *   gemini_proxy_configure persist config (configEditor) and/or re-sync the bili route table
 */
import net from 'node:net';
import tls from 'node:tls';

const DEFAULTS = Object.freeze({
  enabled: true,
  proxyUrl: 'http://127.0.0.1:7897',
  hosts: ['https://generativelanguage.googleapis.com'],
  biliAdminUrl: 'http://127.0.0.1:18787',
  timeoutMs: 8000,
});

let Schema;
try {
  const mod = await import('@deepseek-ai/schemastery');
  Schema = mod.default ?? mod;
} catch {
  Schema = undefined;
}

export const name = 'gemini-proxy';
export const inject = ['tools'];

export const Config = Schema
  ? Schema.object({
      enabled: Schema.boolean().default(true),
      proxyUrl: Schema.string().default(DEFAULTS.proxyUrl),
      hosts: Schema.array(Schema.string()).default([...DEFAULTS.hosts]),
      biliAdminUrl: Schema.string().default(DEFAULTS.biliAdminUrl),
      timeoutMs: Schema.number().default(DEFAULTS.timeoutMs),
    })
  : undefined;

export function apply(ctx, rawConfig) {
  let cfg = normalizeConfig(rawConfig ?? {});
  const state = {
    lastSync: null,
    lastError: null,
    appliedAt: new Date().toISOString(),
  };

  const log = (msg) => console.warn(`[dsh-gemini-proxy] ${msg}`);

  function normalizeConfig(input) {
    const src = input && typeof input === 'object' ? input : {};
    const merged = { ...DEFAULTS, ...src };
    return {
      enabled: merged.enabled !== false,
      proxyUrl: typeof merged.proxyUrl === 'string' ? merged.proxyUrl.trim() : DEFAULTS.proxyUrl,
      hosts: Array.isArray(merged.hosts)
        ? merged.hosts.map((v) => String(v).trim()).filter(Boolean)
        : [...DEFAULTS.hosts],
      biliAdminUrl:
        typeof merged.biliAdminUrl === 'string' && merged.biliAdminUrl.trim()
          ? merged.biliAdminUrl.trim().replace(/\/+$/, '')
          : DEFAULTS.biliAdminUrl,
      timeoutMs:
        typeof merged.timeoutMs === 'number' && merged.timeoutMs > 0
          ? Math.min(Math.floor(merged.timeoutMs), 120000)
          : DEFAULTS.timeoutMs,
    };
  }

  function validateProxyUrl(raw, biliAdminUrl) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      return { ok: false, error: `proxyUrl 不是合法 URL: ${raw}` };
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return {
        ok: false,
        error: `proxyUrl 仅支持 http:// 或 https:// (当前 ${u.protocol}); SOCKS 请使用 VPN 客户端的混合 HTTP 端口`,
      };
    }
    if (!u.hostname) return { ok: false, error: 'proxyUrl 缺少主机名' };
    if (u.pathname && u.pathname !== '/' && u.pathname !== '') {
      return { ok: false, error: `proxyUrl 不能带路径: ${u.pathname}` };
    }
    try {
      const b = new URL(biliAdminUrl);
      if (u.hostname === b.hostname && u.port === b.port) {
        return { ok: false, error: 'proxyUrl 指向了 bili 管理端口本身，会形成回环' };
      }
    } catch {
      /* ignore */
    }
    return { ok: true, value: `${u.protocol}//${u.host}` };
  }

  function validateHosts(hosts) {
    const out = [];
    for (const h of hosts) {
      let u;
      try {
        u = new URL(h);
      } catch {
        return { ok: false, error: `host 不是合法 URL: ${h}` };
      }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        return { ok: false, error: `host 仅支持 http(s): ${h}` };
      }
      const origin = `${u.protocol}//${u.host}`;
      if (!out.includes(origin)) out.push(origin);
    }
    if (out.length === 0) return { ok: false, error: 'hosts 不能为空' };
    return { ok: true, value: out };
  }

  async function biliRequest(pathname, init, timeoutMs) {
    const url = `${cfg.biliAdminUrl}${pathname}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (!res.ok) {
        const msg = data && (data.error || data.message) ? (data.error || data.message) : text.slice(0, 200);
        throw new Error(`bili ${pathname} HTTP ${res.status}: ${msg}`);
      }
      return data;
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new Error(`bili ${pathname} 请求超时 (${timeoutMs}ms) — bili 是否正在运行?`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function readBiliConfig() {
    const data = await biliRequest('/__bili/config', { method: 'GET' }, cfg.timeoutMs);
    const providers =
      data && data.providers && typeof data.providers === 'object' && !Array.isArray(data.providers)
        ? data.providers
        : (data?.raw?.providers ?? {});
    return { data, providers };
  }

  function driftOf(providers) {
    const drift = [];
    for (const host of cfg.hosts) {
      const entry = providers[host];
      if (!entry || typeof entry !== 'object') {
        drift.push({ host, expectedProxy: cfg.proxyUrl, actualProxy: null, reason: 'missing-route' });
      } else if (entry.proxy !== cfg.proxyUrl) {
        drift.push({
          host,
          expectedProxy: cfg.proxyUrl,
          actualProxy: entry.proxy ?? null,
          reason: entry.proxy ? 'proxy-mismatch' : 'no-proxy',
        });
      }
    }
    return drift;
  }

  async function syncRoutes(effective, removedHosts = []) {
    const active = effective ?? cfg;
    if (!active.enabled) {
      state.lastSync = { at: new Date().toISOString(), ok: true, skipped: true, reason: 'disabled' };
      return state.lastSync;
    }
    const proxyCheck = validateProxyUrl(active.proxyUrl, active.biliAdminUrl);
    if (!proxyCheck.ok) throw new Error(proxyCheck.error);
    const hostCheck = validateHosts(active.hosts);
    if (!hostCheck.ok) throw new Error(hostCheck.error);

    const { providers } = await readBiliConfig();
    const next = { ...providers };
    const cleaned = [];
    for (const host of removedHosts) {
      if (!host || hostCheck.value.includes(host)) continue;
      const entry = next[host];
      if (entry && typeof entry === 'object' && entry.proxy) {
        const { proxy: _drop, ...rest } = entry;
        const restKeys = Object.keys(rest);
        if (restKeys.length === 0 || (restKeys.length === 1 && rest.protocol === 'google')) delete next[host];
        else next[host] = rest;
        cleaned.push(host);
      }
    }
    for (const host of hostCheck.value) {
      const prev = providers[host] && typeof providers[host] === 'object' ? providers[host] : {};
      next[host] = { ...prev, protocol: prev.protocol ?? 'google', proxy: proxyCheck.value };
    }
    await biliRequest(
      '/__bili/config',
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providers: next }),
      },
      active.timeoutMs,
    );
    const reload = await biliRequest('/__bili/config/reload', { method: 'POST' }, active.timeoutMs);
    state.lastSync = {
      at: new Date().toISOString(),
      ok: true,
      proxyUrl: proxyCheck.value,
      hosts: hostCheck.value,
      cleanedHosts: cleaned,
      biliReload: reload,
    };
    state.lastError = null;
    return state.lastSync;
  }

  async function probeTcp(host, port, timeoutMs) {
    return await new Promise((resolve) => {
      const started = Date.now();
      const socket = net.connect({ host, port });
      const done = (result) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve({ ...result, host, port, ms: Date.now() - started });
      };
      socket.setTimeout(timeoutMs, () => done({ ok: false, error: `TCP 连接超时 (${timeoutMs}ms)`, code: 'ETIMEDOUT' }));
      socket.once('connect', () => done({ ok: true, code: 'CONNECTED' }));
      socket.once('error', (error) => done({ ok: false, error: error.message || String(error), code: error.code || 'ERR' }));
    });
  }

  async function proxyConnectTest(proxyUrl, targetHost) {
    const p = new URL(proxyUrl);
    const proxyHost = p.hostname.replace(/^\[|\]$/g, '');
    const proxyPort = p.port ? Number(p.port) : p.protocol === 'https:' ? 443 : 80;
    const targetPort = 443;
    const timeoutMs = cfg.timeoutMs;
    return await new Promise((resolve) => {
      const result = { proxyUrl, targetHost, port: targetPort, ok: false, stage: 'proxy-connect' };
      let settled = false;
      let socket;
      const finish = (patch) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        Object.assign(result, patch);
        try {
          socket?.destroy();
        } catch {}
        resolve(result);
      };
      const timer = setTimeout(
        () => finish({ ok: false, error: `验证超时 (${timeoutMs}ms)`, code: 'ETIMEDOUT' }),
        timeoutMs,
      );
      const onError = (stage) => (error) =>
        finish({ ok: false, error: error?.message || String(error), code: error?.code || 'ERR', stage });
      try {
        socket = p.protocol === 'https:'
          ? tls.connect({ host: proxyHost, port: proxyPort, servername: proxyHost })
          : net.connect({ host: proxyHost, port: proxyPort });
        socket.once('error', onError('proxy-connect'));
        socket.once(p.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
          result.stage = 'tunnel';
          const auth =
            p.username || p.password
              ? `Proxy-Authorization: Basic ${Buffer.from(
                  `${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`,
                ).toString('base64')}\r\n`
              : '';
          socket.write(
            `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}\r\n`,
          );
          let buf = '';
          const onData = (chunk) => {
            buf += chunk.toString('latin1');
            const end = buf.indexOf('\r\n\r\n');
            if (end === -1) return;
            socket.removeListener('data', onData);
            const statusLine = buf.slice(0, buf.indexOf('\r\n'));
            const m = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
            const code = m ? Number(m[1]) : 0;
            if (code !== 200) {
              finish({
                ok: false,
                stage: 'tunnel',
                status: code,
                error: `代理 CONNECT 返回 ${statusLine}${code === 407 ? ' (代理需要认证, 请在 proxyUrl 中带用户名密码)' : ''}`,
              });
              return;
            }
            result.stage = 'tls';
            const tlsSocket = tls.connect({ socket, servername: targetHost });
            tlsSocket.once('error', (error) =>
              finish({ ok: false, stage: 'tls', error: error?.message || String(error), code: error?.code }),
            );
            tlsSocket.once('secureConnect', () => {
              result.stage = 'http';
              tlsSocket.write(
                `GET / HTTP/1.1\r\nHost: ${targetHost}\r\nUser-Agent: dsh-gemini-proxy-verify\r\nConnection: close\r\n\r\n`,
              );
            });
            let httpBuf = '';
            tlsSocket.on('data', (chunk) => {
              httpBuf += chunk.toString('latin1');
              const lineEnd = httpBuf.indexOf('\r\n');
              if (lineEnd === -1) return;
              const line = httpBuf.slice(0, lineEnd);
              const hm = /^HTTP\/\d\.\d\s+(\d{3})/.exec(line);
              finish({
                ok: true,
                stage: 'http',
                status: hm ? Number(hm[1]) : null,
                statusLine: line,
              });
              tlsSocket.destroy();
            });
          };
          socket.on('data', onData);
        });
      } catch (error) {
        finish({ ok: false, error: error?.message || String(error), code: error?.code || 'ERR', stage: 'proxy-connect' });
      }
    });
  }

  async function buildStatus() {
    const report = {
      config: cfg,
      defaults: DEFAULTS,
      appliedAt: state.appliedAt,
      lastSync: state.lastSync,
      lastError: state.lastError,
      bili: { adminUrl: cfg.biliAdminUrl, reachable: false, providers: {}, drift: [] },
      proxy: { url: cfg.proxyUrl, reachable: false },
    };
    const v = validateProxyUrl(cfg.proxyUrl, cfg.biliAdminUrl);
    if (v.ok) {
      const u = new URL(v.value);
      report.proxy = {
        url: v.value,
        reachable: false,
        host: u.hostname,
        port: u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80,
      };
      const tcp = await probeTcp(u.hostname.replace(/^\[|\]$/g, ''), report.proxy.port, cfg.timeoutMs);
      report.proxy.reachable = tcp.ok;
      report.proxy.tcp = tcp;
    } else {
      report.proxy.error = v.error;
    }
    try {
      const { data, providers } = await readBiliConfig();
      report.bili.reachable = true;
      report.bili.configPath = data?.path ?? null;
      report.bili.providers = providers;
      report.bili.drift = driftOf(providers);
      report.bili.routeOk = report.bili.drift.length === 0;
    } catch (error) {
      report.bili.error = error?.message || String(error);
    }
    return report;
  }

  async function buildVerify() {
    const out = { proxyUrl: cfg.proxyUrl, hosts: [], bili: {}, ok: false };
    const v = validateProxyUrl(cfg.proxyUrl, cfg.biliAdminUrl);
    if (!v.ok) {
      out.error = v.error;
      return out;
    }
    const h = validateHosts(cfg.hosts);
    if (!h.ok) {
      out.error = h.error;
      return out;
    }
    try {
      const { providers } = await readBiliConfig();
      out.bili = {
        reachable: true,
        drift: driftOf(providers),
        routeOk: driftOf(providers).length === 0,
      };
    } catch (error) {
      out.bili = { reachable: false, error: error?.message || String(error) };
    }
    for (const host of h.value) {
      const u = new URL(host);
      const r = await proxyConnectTest(v.value, u.hostname);
      out.hosts.push({ host, ...r });
    }
    out.ok = out.hosts.length > 0 && out.hosts.every((x) => x.ok) && out.bili.routeOk === true;
    return out;
  }

  function registerTool(definition) {
    try {
      if (
        typeof globalThis.harness !== 'undefined' &&
        globalThis.harness &&
        typeof globalThis.harness.defineTool === 'function' &&
        typeof globalThis.harness.registerTool === 'function'
      ) {
        try {
          return globalThis.harness.registerTool(ctx, globalThis.harness.defineTool(definition));
        } catch (error) {
          log(`defineTool failed for "${definition.name}": ${error?.message || String(error)}; retrying with empty parameters`);
          return globalThis.harness.registerTool(
            ctx,
            globalThis.harness.defineTool({ ...definition, parameters: { type: 'object', properties: {} } }),
          );
        }
      }
      if (ctx && ctx.tools && typeof ctx.tools.register === 'function') {
        return ctx.tools.register(definition);
      }
      log(`no tool registration API available; tool "${definition.name}" not registered`);
    } catch (error) {
      log(`tool registration failed for "${definition.name}": ${error?.message || String(error)}`);
    }
    return () => {};
  }

  const output = {
    schema: { type: 'object', additionalProperties: true },
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
    },
  };

  const disposers = [];
  const register = (definition) => {
    const dispose = registerTool(definition);
    disposers.push(() => {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {}
    });
    return dispose;
  };

  register({
    name: 'gemini_proxy_status',
    description:
      'Report the Gemini proxy route state: plugin config, whether the bili route table points the Gemini hosts at the configured local proxy, and whether that proxy port accepts TCP connections. Read-only.',
    parameters: { type: 'object', properties: {} },
    output,
    async execute() {
      try {
        return await buildStatus();
      } catch (error) {
        return { error: error?.message || String(error) };
      }
    },
  });

  register({
    name: 'gemini_proxy_verify',
    description:
      'Verify end-to-end connectivity for the configured Gemini hosts: CONNECT tunnel through the local proxy, TLS handshake, and an HTTPS GET, plus bili route-table consistency. Does not use an API key.',
    parameters: { type: 'object', properties: {} },
    output,
    async execute() {
      try {
        return await buildVerify();
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }
    },
  });

  register({
    name: 'gemini_proxy_configure',
    description:
      'Update the Gemini proxy plugin configuration (persisted to the profile through the config editor) and/or re-apply the bili upstream route table. Omit all fields to just re-sync the route table.',
    parameters: {
      type: 'object',
      properties: {
        proxyUrl: {
          type: 'string',
          description: 'Local HTTP/HTTPS proxy origin, e.g. http://127.0.0.1:7897.',
        },
        hosts: {
          type: 'array',
          items: { type: 'string' },
          description: 'Upstream origins to route, e.g. ["https://generativelanguage.googleapis.com"].',
        },
        enabled: { type: 'boolean', description: 'Whether the plugin keeps the bili route table in sync.' },
        biliAdminUrl: {
          type: 'string',
          description: 'bili admin API origin, e.g. http://127.0.0.1:18787.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Timeout in milliseconds for bili admin and connectivity probes.',
        },
      },
    },
    output,
    async execute(args) {
      try {
        const patch = {};
        if (args && typeof args === 'object') {
          if (args.biliAdminUrl !== undefined) {
            let bu;
            try {
              bu = new URL(String(args.biliAdminUrl).trim());
            } catch {
              return { saved: false, ok: false, error: `biliAdminUrl 不是合法 URL: ${args.biliAdminUrl}` };
            }
            if (bu.protocol !== 'http:' && bu.protocol !== 'https:') {
              return { saved: false, ok: false, error: `biliAdminUrl 仅支持 http(s): ${bu.protocol}` };
            }
            patch.biliAdminUrl = `${bu.protocol}//${bu.host}`;
          }
          if (args.timeoutMs !== undefined) {
            const t = Number(args.timeoutMs);
            if (!Number.isFinite(t) || t <= 0) return { saved: false, ok: false, error: 'timeoutMs 必须是正数' };
            patch.timeoutMs = Math.min(Math.floor(t), 120000);
          }
          const nextBili = patch.biliAdminUrl ?? cfg.biliAdminUrl;
          if (args.proxyUrl !== undefined) {
            const v = validateProxyUrl(String(args.proxyUrl).trim(), nextBili);
            if (!v.ok) return { saved: false, ok: false, error: v.error };
            patch.proxyUrl = v.value;
          }
          if (args.hosts !== undefined) {
            const h = validateHosts(Array.isArray(args.hosts) ? args.hosts : []);
            if (!h.ok) return { saved: false, ok: false, error: h.error };
            patch.hosts = h.value;
          }
          if (args.enabled !== undefined) {
            if (typeof args.enabled !== 'boolean') return { saved: false, ok: false, error: 'enabled 必须是布尔值' };
            patch.enabled = args.enabled;
          }
        }
        const next = normalizeConfig({ ...cfg, ...patch });
        const removedHosts = patch.hosts ? cfg.hosts.filter((h) => !next.hosts.includes(h)) : [];
        let saved = Object.keys(patch).length === 0;
        let saveNote = 'no config fields supplied — re-syncing only';
        if (Object.keys(patch).length > 0) {
          const entry = ctx?.fiber?.entry;
          const editor = ctx?.get?.('configEditor');
          if (entry === undefined || editor === undefined) {
            saveNote = 'configEditor unavailable in this profile — configuration not saved, applying in memory only';
            saved = false;
          } else {
            await editor.edit(entry, (current) => ({ ...(current && typeof current === 'object' ? current : {}), ...patch }));
            saved = true;
            saveNote = 'configuration saved';
          }
        }
        let sync;
        try {
          sync = await syncRoutes(next, removedHosts);
        } catch (error) {
          state.lastError = error?.message || String(error);
          return { saved, saveNote, ok: false, proxyUrl: next.proxyUrl, error: state.lastError };
        }
        cfg = next;
        return { saved, saveNote, ok: true, proxyUrl: next.proxyUrl, hosts: next.hosts, enabled: next.enabled, sync };
      } catch (error) {
        state.lastError = error?.message || String(error);
        return { saved: false, ok: false, error: state.lastError };
      }
    },
  });

  // Keep resources owned by the plugin fiber when the host supports effects.
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect?.(() => () => {
      for (const d of disposers.splice(0)) d();
    });
  } else if (typeof ctx?.on === 'function') {
    try {
      ctx.on('dispose', () => {
        for (const d of disposers.splice(0)) d();
      });
    } catch {}
  }

  // Initial sync: never throw from apply; failures are reported via status/configure.
  syncRoutes().catch((error) => {
    state.lastError = error?.message || String(error);
    log(`initial route sync failed: ${state.lastError}`);
  });
}
