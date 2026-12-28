// HTTP/2 JSON fetch for Workday CXS endpoints.
//
// Workday's WAF answers Node's HTTP/1.1 requests with 429 whether or not the
// TLS ClientHello carries ALPN (the #7785 workaround stopped being enough on
// 2026-12-07), while curl and Node's own HTTP/2 client get 200 from the same
// IP at the same moment. So a Workday request that comes back 429 is retried
// once over node:http2 before it counts as rate-limited.
//
// Only https://*.myworkdayjobs.com is allowed through here: this path skips
// the shared transport's IP guard, cache and pacing, so it must never be a
// general-purpose fetch.

import http2 from 'node:http2';
import zlib from 'node:zlib';

const WORKDAY_HOST_RE = /^[\w-]+\.wd[\w-]*\.myworkdayjobs\.com$/i;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const DROP_HEADERS = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length']);

export function isWorkdayHost(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && WORKDAY_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

function plainHeaders(headers) {
  const out = {};
  if (!headers) return out;
  const entries = typeof headers.entries === 'function' && !(headers instanceof Array)
    ? headers.entries()
    : Object.entries(headers);
  for (const [k, v] of entries) {
    const key = String(k).toLowerCase();
    if (!DROP_HEADERS.has(key) && v != null) out[key] = String(v);
  }
  return out;
}

function decode(buf, encoding) {
  switch ((encoding || '').toLowerCase()) {
    case 'gzip': return zlib.gunzipSync(buf);
    case 'deflate': return zlib.inflateSync(buf);
    case 'br': return zlib.brotliDecompressSync(buf);
    default: return buf;
  }
}

/**
 * POST/GET a Workday CXS URL over HTTP/2 and parse the JSON answer.
 * @param {string} url
 * @param {{ method?: string, headers?: object, body?: string|null, timeoutMs?: number }} [opts]
 * @returns {Promise<any>}
 * @throws {Error} with `.status` on a non-2xx answer.
 */
export function h2FetchJson(url, { method = 'GET', headers = {}, body = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!isWorkdayHost(url)) return Promise.reject(new Error(`h2FetchJson: not a Workday host: ${url}`));
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    let settled = false;
    const client = http2.connect(u.origin);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.close();
      fn(value);
    };
    const timer = setTimeout(() => {
      client.destroy();
      const err = new Error(`h2 request timed out after ${timeoutMs} ms: ${url}`);
      err.code = 'ETIMEDOUT';
      finish(reject, err);
    }, timeoutMs);
    client.on('error', (err) => finish(reject, err));

    const req = client.request({
      ...plainHeaders(headers),
      'accept-encoding': 'gzip, deflate, br',
      ':method': method,
      ':path': `${u.pathname}${u.search}`,
    });
    let status = 0;
    let encoding = '';
    let size = 0;
    const chunks = [];
    req.on('response', (h) => {
      status = Number(h[':status']);
      encoding = h['content-encoding'] || '';
    });
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.close();
        const err = new Error(`h2 response over ${MAX_BODY_BYTES} bytes: ${url}`);
        err.code = 'response_too_large';
        finish(reject, err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', (err) => finish(reject, err));
    req.on('end', () => {
      let text;
      try {
        text = decode(Buffer.concat(chunks), encoding).toString('utf8');
      } catch (err) {
        finish(reject, err);
        return;
      }
      if (status < 200 || status >= 300) {
        const err = new Error(`HTTP ${status} (h2) from ${url}`);
        err.status = status;
        finish(reject, err);
        return;
      }
      try {
        finish(resolve, JSON.parse(text.replace(/^﻿/, '')));
      } catch (err) {
        finish(reject, err);
      }
    });
    req.end(body ?? undefined);
  });
}
