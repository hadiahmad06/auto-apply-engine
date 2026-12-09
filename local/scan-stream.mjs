#!/usr/bin/env node
/**
 * Streams a portal scan so auto-apply can start on the first finds while the
 * rest is still being read.
 *
 * Every read is a normal `scan.mjs --json` run over a slice of portals.yml
 * (through CAREER_OPS_PORTALS), so its finds land in data/pipeline.md as soon
 * as that slice ends. Two lanes run side by side:
 *   - fast: Simplify first, then Greenhouse/Ashby/Lever boards, in batches.
 *     Each batch takes seconds.
 *   - slow: Workday and other paged boards, one board per read, so one board
 *     that takes minutes holds up nothing else.
 * A board cut short by its page cap is not a stop: it goes to the back of the
 * slow lane and is read again with a higher max_pages. Boards remembered as
 * slow or cut short start at the back next time.
 *
 * Status:  data/auto-apply/scan-stream.json  ({ pid, startedAt, finishedAt, done, total, ... })
 * Memory:  data/auto-apply/scan-big.json     (per board: seconds, max_pages, why)
 *
 * Usage: node local/scan-stream.mjs [--batch 16]
 * SCAN_STREAM_DRY=1 passes --dry-run to every read (nothing written but the status files).
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import { getCareerOpsRoot } from '../path-resolver.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = getCareerOpsRoot();
const DIR = join(ROOT, 'data', 'auto-apply');
export const STATUS = join(DIR, 'scan-stream.json');
const BIG = join(DIR, 'scan-big.json');
const TMP = join(DIR, 'scan-tmp');
const PORTALS = process.env.CAREER_OPS_PORTALS || join(ROOT, 'portals.yml');
const DRY = Boolean(process.env.SCAN_STREAM_DRY);
// A board cut short is read again with this many times its pages (or LONG_READ_PAGES
// when it had no max_pages of its own). Each provider still applies its own hard cap.
const LONG_READ_FACTOR = 4;
const LONG_READ_PAGES = 200;
// A single read that runs this long is stopped; its board is remembered as slow.
const READ_TIMEOUT_MS = 30 * 60 * 1000;
// A board whose read took longer than this goes to the back next time.
const SLOW_SECONDS = 120;

const readJson = (p, fallback) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; } };

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** The stream's status, with `running` worked out from its pid. */
export function scanStatus() {
  const s = readJson(STATUS, null);
  if (!s) return { running: false, finishedAt: null };
  return { ...s, running: !s.finishedAt && alive(s.pid) };
}

/** The last JSON object a scan --json run printed. */
function receiptOf(stdout) {
  const start = stdout.lastIndexOf('\n{');
  const text = start >= 0 ? stdout.slice(start + 1) : stdout.trim();
  try { return JSON.parse(text); } catch { return null; }
}

/** Boards whose reads page through a big site: Workday. */
const isSlow = (e) => /myworkdayjobs|workday/i.test(`${e.provider || ''} ${e.careers_url || ''} ${e.api || ''}`);
const isFeed = (e) => /simplify/i.test(`${e.provider || ''} ${e.name || ''}`);

let reads = 0;
function readSlice(config, entries, { extras = false } = {}) {
  mkdirSync(TMP, { recursive: true });
  const file = join(TMP, `portals-${process.pid}-${reads++}.yml`);
  writeFileSync(file, yaml.dump({
    ...config,
    tracked_companies: entries,
    // Job boards and search queries are not per-company: one read carries them.
    job_boards: extras ? (config.job_boards || []) : [],
    search_queries: extras ? (config.search_queries || []) : [],
  }, { lineWidth: -1 }));
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(process.execPath, ['scan.mjs', '--json', ...(DRY ? ['--dry-run'] : [])], {
      cwd: CODE, env: { ...process.env, CAREER_OPS_PORTALS: file }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const timer = setTimeout(() => child.kill('SIGTERM'), READ_TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      rmSync(file, { force: true });
      const seconds = Math.round((Date.now() - started) / 1000);
      const error = signal ? `stopped after ${seconds}s` : code > 2 ? (stderr.trim().split('\n').pop() || `exit ${code}`) : null;
      done({ receipt: receiptOf(stdout), error, seconds });
    });
  });
}

const SLOW_PARALLEL = Math.max(1, Number(process.env.SCAN_SLOW_PARALLEL) || 3);

export async function streamScan({ batchSize = 16 } = {}) {
  const config = yaml.load(readFileSync(PORTALS, 'utf8')) || {};
  const enabled = (config.tracked_companies || []).filter((e) => e && e.enabled !== false);
  const big = readJson(BIG, {});
  const longRead = (e) => {
    const pages = Number.isInteger(e.max_pages) && e.max_pages > 0 ? e.max_pages * LONG_READ_FACTOR : LONG_READ_PAGES;
    return { ...e, max_pages: Math.max(pages, big[e.name]?.maxPages || 0) };
  };
  const known = (e) => big[e.name];
  // Fast lane: the Simplify feed alone first (most roles), then one-shot boards in batches.
  const feed = enabled.filter((e) => isFeed(e) && !known(e));
  const fast = enabled.filter((e) => !isFeed(e) && !isSlow(e) && !known(e));
  // Slow lane: one board per read; boards remembered as slow or cut short go last, quickest first.
  const remembered = enabled.filter(known).sort((a, b) => (big[a.name].seconds || 0) - (big[b.name].seconds || 0))
    .map((e) => (big[e.name].maxPages ? longRead(e) : e));
  const slow = [...enabled.filter((e) => isSlow(e) && !known(e)), ...remembered];
  const retried = new Set(enabled.filter((e) => big[e.name]?.maxPages).map((e) => e.name));

  const status = { pid: process.pid, startedAt: new Date().toISOString(), finishedAt: null, done: 0, total: enabled.length, added: 0, deferred: [], stillPartial: [], errors: [], dryRun: DRY };
  const save = () => writeFileSync(STATUS, JSON.stringify(status, null, 2));
  save();

  const settle = (entries, { receipt, error, seconds }, lane) => {
    status.done += entries.length;
    if (error) status.errors.push(`${entries.map((e) => e.name).join(', ')}: ${error.slice(0, 200)}`);
    if (lane === 'slow') {
      const e = entries[0];
      if (seconds >= SLOW_SECONDS || error) big[e.name] = { ...big[e.name], seconds, at: new Date().toISOString(), why: error ? 'read stopped' : 'slow read' };
      else if (big[e.name] && !big[e.name].maxPages) delete big[e.name]; // quick again: back to normal
    }
    if (receipt) {
      status.added += receipt.added || 0;
      for (const p of receipt.partial || []) {
        if (p.reason === 'descriptions-omitted') continue;
        const entry = entries.find((e) => e.name === p.company);
        if (!entry) continue;
        if (retried.has(entry.name) || p.reason === 'structural') {
          // structural = a fixed split bound; more pages reach the same wall.
          // Already on the long read and still cut short: leave it, and say so.
          status.stillPartial.push(`${entry.name} (${p.reason}${Number.isFinite(p.fetched) ? `, ${p.fetched} read` : ''})`);
          continue;
        }
        // Cut short: to the back of the slow lane, read again with more pages.
        retried.add(entry.name);
        const again = longRead(entry);
        big[entry.name] = { ...big[entry.name], maxPages: again.max_pages, at: new Date().toISOString(), why: p.reason };
        slow.push(again);
        status.total += 1;
        status.deferred.push(entry.name);
      }
    }
    writeFileSync(BIG, JSON.stringify(big, null, 2));
    save();
  };

  let fastDone = false;
  const fastLane = async () => {
    let first = true;
    if (feed.length) { settle(feed, await readSlice(config, feed, { extras: true }), 'fast'); first = false; }
    while (fast.length) {
      const entries = fast.splice(0, batchSize);
      settle(entries, await readSlice(config, entries, { extras: first }), 'fast');
      first = false;
    }
  };
  const slowWorker = async () => {
    // slow grows while the fast lane runs: a cut-short board is pushed onto it.
    for (;;) {
      const entry = slow.shift();
      if (!entry) {
        if (!fastDone) { await new Promise((r) => setTimeout(r, 2000)); continue; }
        break;
      }
      settle([entry], await readSlice(config, [entry]), 'slow');
    }
  };
  // Each Workday tenant is its own host, so a few reads at once stay polite.
  const slowLane = () => Promise.all(Array.from({ length: SLOW_PARALLEL }, slowWorker));
  await Promise.all([fastLane().finally(() => { fastDone = true; }), slowLane()]);

  status.finishedAt = new Date().toISOString();
  save();
  return status;
}

if (isMainModule(import.meta.url)) {
  const i = process.argv.indexOf('--batch');
  const batchSize = i > 0 ? Math.max(1, Number(process.argv[i + 1]) || 16) : 16;
  const running = scanStatus();
  if (running.running && running.pid !== process.pid) {
    console.log(`A scan is already streaming (pid ${running.pid}).`);
    process.exit(0);
  }
  const s = await streamScan({ batchSize });
  console.log(`[${new Date().toISOString().slice(11, 19)}] Scan done: ${s.done} board reads, ${s.added} new roles.${s.deferred.length ? ` Read last with more pages: ${s.deferred.join(', ')}.` : ''}${s.stillPartial.length ? ` Still cut short: ${s.stillPartial.join(', ')}.` : ''}${s.errors.length ? ` Problems: ${s.errors.join(' | ')}` : ''}`);
}
