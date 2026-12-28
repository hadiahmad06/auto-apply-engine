#!/usr/bin/env node
/**
 * local/apply-tui.mjs — the screen `apply` shows while it runs.
 *
 * local/apply.sh starts it. It runs the engine step by step (auto-apply.mjs run, again
 * while it prints CONTINUE) and draws what the engine writes to disk. It decides nothing
 * about applications: a drawing problem can't change what gets sent.
 *
 * Reads, all in data/auto-apply/:
 *   state.json        the run: target, sent, what's been tried, what's next
 *   live/<pid>.json   what each process is doing, and what it needs from you
 *   log.tsv           every attempt ever, for the stats
 *   scan-stream.json  the background scan
 *   progress.log      the full log (l)
 *
 * Exit codes: 0 finished, 130 you stopped it, 70 the dashboard itself broke
 * (apply.sh then carries on with the plain view).
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/is-main-module.mjs';
import { getCareerOpsRoot } from '../path-resolver.mjs';

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 24 * 60 * 60 * 1000;

// ── Text ─────────────────────────────────────────────────────────────────────

const COLOR = !process.env.NO_COLOR;
const paint = (code) => (s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = paint('1'), dim = paint('2'), green = paint('32'), yellow = paint('33'), cyan = paint('36');
const loud = paint('1;33'), good = paint('1;32'), chosen = paint('1;7');

const ANSI = /\x1b\[[0-9;]*m/g;
const isWide = (c) => (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
  || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0x1f300 && c <= 0x1faff);
const charWidth = (ch) => (/\p{M}|\u200d|\ufe0f/u.test(ch) ? 0 : isWide(ch.codePointAt(0)) ? 2 : 1);
export const width = (s) => [...String(s).replace(ANSI, '')].reduce((n, ch) => n + charWidth(ch), 0);

/** Company names, titles and errors come from job sites: no control characters reach the terminal. */
export const clean = (s) => String(s ?? '').replace(ANSI, '').replace(/\\([[\]])/g, '$1').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();

/** Plain text cut to n columns, with … when something was cut. */
export function cut(s, n) {
  const text = clean(s);
  if (width(text) <= n) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    if (used + charWidth(ch) > n - 1) break;
    out += ch;
    used += charWidth(ch);
  }
  return n > 0 ? `${out.trimEnd()}…` : '';
}
const pad = (s, n) => s + ' '.repeat(Math.max(0, n - width(s)));
const col = (s, n) => pad(cut(s, n), n);
const spread = (left, right, n) => left + ' '.repeat(Math.max(2, n - width(left) - width(right))) + right;
const num = (n) => Number(n).toLocaleString('en-US');
const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

export function wrap(s, n) {
  const lines = [''];
  for (const word of clean(s).split(' ')) {
    const last = lines[lines.length - 1];
    if (last && width(last) + 1 + width(word) > n) lines.push(word);
    else lines[lines.length - 1] = last ? `${last} ${word}` : word;
  }
  return lines.map((l) => cut(l, n));
}

function bar(value, max, n) {
  const full = max ? Math.min(n, Math.round((value / max) * n)) : 0;
  return { full: '█'.repeat(value > 0 ? Math.max(1, full) : 0), rest: '░'.repeat(n - (value > 0 ? Math.max(1, full) : 0)) };
}

function lasted(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

// ── What outcomes are called ─────────────────────────────────────────────────

// [mark, words]. ✓ sent, ! worth your look, · nothing to do.
const OUTCOME = {
  sent: ['✓', 'sent'],
  'would-send': ['✓', 'would send (dry run)'],
  waiting: ['!', 'a question needs your answer'],
  'form-error': ['!', 'form rejected it'],
  unconfirmed: ['!', 'not confirmed, check before re-sending'],
  interrupted: ['!', 'stopped right after Submit, check it'],
  'bot-check': ['!', 'bot check not finished'],
  chrome: ['!', 'Lever, saved for Claude in Chrome'],
  'form-issue': ['·', "couldn't fill the form"],
  'resume-failed': ['·', 'resume failed'],
  closed: ['·', 'posting closed'],
  duplicate: ['·', 'already in your tracker'],
  'not-submitted': ['·', 'you left it at Review'],
  stopped: ['·', 'stopped with the run'],
  unavailable: ['·', 'Workday is down'],
  'ats-paused': ['·', 'that job site is paused'],
  gone: ['·', 'no longer queued'],
  error: ['·', 'unexpected error'],
};
const outcomeOf = (o) => OUTCOME[o] || ['·', String(o).replace(/-/g, ' ')];

// Why a role in log.tsv didn't go out.
const REASON = {
  'form-error': 'form rejected it or got stuck', error: 'unexpected error', waiting: 'waiting on your answer',
  closed: 'posting closed', 'bot-check': 'bot check', review: 'left at Review', unconfirmed: 'not confirmed',
  lost: 'got lost in Workday', 'already-applied': 'already applied', 'human-timeout': 'sign-in step timed out',
  stopped: 'stopped with the run', unavailable: 'Workday was down',
};

const WORKDAY_STEP = {
  opening: 'Opening its window', posting: 'Opening the posting', 'start-popup': 'Starting the application',
  'sign-in': 'Signing in', 'sign-in-choice': 'Signing in', 'create-account': 'Creating the account',
  'verify-pending': 'Verifying the account', 'forgot-password': 'Resetting the password', 'reset-password': 'Resetting the password',
  'bot-check': 'Security check', review: 'Review', submitted: 'Sent', applied: 'Already applied', closed: 'Posting closed',
  unavailable: 'Workday is down',
};
const stepOf = (l) => (l.state === 'wizard' ? l.step : WORKDAY_STEP[l.state]) || l.step || 'Loading';

// ── Stats: every attempt ever, one count per role ────────────────────────────

/** A posting's identity: its address without tracking parameters or the /apply ending. */
export function roleKey(url) {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|ref$|embed$|source$|src$|gh_src$)/i.test(k)) u.searchParams.delete(k);
    return `${u.hostname}${u.pathname.replace(/\/+$/, '').replace(/\/(apply|application)$/, '')}${u.search}`.toLowerCase();
  } catch { return String(url); }
}

function siteOf(url) {
  let host = '';
  try { host = new URL(url).hostname; } catch { /* odd row */ }
  if (/myworkday(jobs|site)\.com$/.test(host)) return 'Workday';
  if (/greenhouse\.io$/.test(host)) return 'Greenhouse';
  if (/ashbyhq\.com$/.test(host)) return 'Ashby';
  if (/lever\.co$/.test(host)) return 'Lever';
  return 'Other';
}

/** log.tsv as one entry per role. Dry runs don't count. */
export function readRoles(tsv) {
  const roles = new Map();
  for (const line of tsv.split('\n').slice(1)) {
    const [time, outcome, company, title, url, answers] = line.split('\t');
    const at = Date.parse(time);
    if (!url || !at || outcome.startsWith('dry-run')) continue;
    const key = roleKey(url);
    if (!roles.has(key)) roles.set(key, { company, title, url, tries: [], sentAt: 0, answers: 0 });
    const role = roles.get(key);
    role.tries.push({ at, outcome });
    if (outcome === 'sent' && !role.sentAt) { role.sentAt = at; role.answers = Number(answers) || 0; }
  }
  return [...roles.values()];
}

/**
 * Counts for everything since `since`. A role tried five times is one role. It counts as
 * sent on the day it went out; a role that never went out counts under its latest reason.
 */
export function statsSince(roles, since) {
  const out = { sent: 0, tried: 0, answers: 0, sites: {}, reasons: {}, best: null };
  const days = {};
  for (const role of roles) {
    if (role.sentAt) {
      if (role.sentAt < since) continue; // sent earlier; a later look at it isn't a new role
      out.sent += 1;
      out.answers += role.answers;
      const site = siteOf(role.url);
      out.sites[site] = (out.sites[site] || 0) + 1;
      const day = new Date(role.sentAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      days[day] = (days[day] || 0) + 1;
    } else {
      const last = role.tries[role.tries.length - 1];
      if (last.at < since) continue;
      out.reasons[last.outcome] = (out.reasons[last.outcome] || 0) + 1;
    }
    out.tried += 1;
  }
  const best = Object.entries(days).sort((a, b) => b[1] - a[1])[0];
  if (best) out.best = { day: best[0], sent: best[1] };
  return out;
}

export const RANGES = [
  { key: 's', name: 'session', title: 'this session' },
  { key: 'd', name: 'day', title: 'the last 24 hours', ms: DAY },
  { key: 'w', name: 'week', title: 'the last 7 days', ms: 7 * DAY },
  { key: 'm', name: 'month', title: 'the last 30 days', ms: 30 * DAY },
  { key: 'a', name: 'all time', title: 'all time', ms: Infinity },
];
const sinceOf = (range, m) => (range.key === 's' ? m.sessionStart : range.ms === Infinity ? 0 : m.now - range.ms);

// ── Drawing: (what's on disk, what you pressed, size) in, lines out ──────────

const SPIN = [...'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'];

function rule(title, n, color) {
  const head = title ? `━━ ${title} ` : '';
  return color(head + '━'.repeat(Math.max(0, n - width(head))));
}

function header(m, ui, n) {
  const status = m.stopping ? loud('stopping')
    : m.paused ? loud('PAUSED')
      : dim('running');
  return spread(bold('AUTO-APPLY'), `${status}${dim(` · ${lasted(m.now - m.sessionStart)}`)}`, n);
}

function needBox(m, n) {
  const [first, ...rest] = m.needs;
  if (!first) return [];
  const behind = rest.length + m.waiting.length;
  const lines = [rule('NEEDS YOU', n, loud), ` ${loud('▶')} ${bold(cut([first.company, first.title].filter(Boolean).join(' · '), n - 3))}`];
  for (const l of wrap(sentence(first.need.text), n - 4)) lines.push(`   ${l}`);
  if (first.need.code) lines.push(`   ${good(cut([...clean(first.need.code)].join(' '), n - 4))}`);
  if (behind) lines.push(dim(`   ${plural(behind, 'more window')} waiting behind this one`));
  lines.push(rule('', n, loud), '');
  return lines;
}
const sentence = (s) => clean(s).replace(/^[a-z]/, (c) => c.toUpperCase());

/** The same ask in one line, for the stats and log screens. */
function needStrip(m, n) {
  const first = m.needs[0];
  if (!first) return [];
  const ask = first.need.code ? `paste the code: ${[...clean(first.need.code)].join(' ')}` : clean(first.need.text);
  return ['', loud(cut(`━━ NEEDS YOU: ${clean(first.company)}, ${ask}`, n))];
}

function footer(m, ui, n, keys) {
  if (ui.armed) return ['', loud(cut('Press q again to stop everything. Any other key carries on.', n))];
  const full = keys.map(([k, what]) => `${bold(k)} ${dim(what)}`).join('   ');
  if (width(full) <= n) return ['', full];
  return ['', keys.map(([k, what]) => `${bold(k)} ${dim(what.split(' ')[0])}`).slice(0, Math.max(1, Math.floor(n / 9))).join('  ')];
}
const pauseKey = (m) => ['p', m.paused ? 'resume' : 'pause'];

function scanText(m) {
  const s = m.scan;
  if (!s?.total) return '';
  const found = plural(s.added || 0, 'new role');
  if (s.running) return `scan ${s.done || 0}/${s.total} boards, ${found}`;
  return Date.parse(s.finishedAt) >= m.sessionStart ? `scan done, ${found}` : '';
}

export function homeLines(m, ui, n, h) {
  const run = m.run;
  const top = [header(m, ui, n), ''];
  if (run) {
    const label = `SENT  ${num(run.sent)} of ${num(run.target)}`;
    const room = Math.min(40, n - width(label) - 3);
    const b = bar(run.sent, run.target, Math.max(0, room));
    top.push(`${bold(label)}   ${green(b.full)}${dim(b.rest)}`);
  } else {
    top.push(bold('GETTING READY'));
  }
  const s = statsSince(m.roles, m.sessionStart);
  const bits = [`${num(s.sent)} sent this session`, run && `${num(run.skipped)} skipped`, scanText(m)].filter(Boolean);
  top.push(dim(cut(bits.join(' · '), n)));
  for (const w of m.warnings) top.push(yellow(cut(w, n)));
  top.push('');

  const need = needBox(m, n);
  const foot = footer(m, ui, n, [pauseKey(m), ['tab', 'stats'], ['s d w m a', 'stats by range'], ['l', 'log'], ['q', 'stop everything']]);
  let room = h - top.length - need.length - foot.length;

  const spin = m.paused ? dim('‖') : cyan(SPIN[ui.tick % SPIN.length]);
  const nameW = Math.max(10, Math.floor((n - 6) * 0.26));
  const roleW = Math.max(10, Math.floor((n - 6) * 0.42));
  const stepW = Math.max(6, n - nameW - roleW - 7);
  const working = m.working.map((l) => {
    const held = l.waiting || (m.needs.length > 0 && l.state);
    const what = m.paused ? 'paused' : l.waiting ? 'waiting for you' : held ? 'on hold for you' : stepOf(l);
    return ` ${held ? dim('◦') : spin} ${col(l.company, nameW)}  ${dim(col(l.title, roleW))}  ${cut(what, stepW)}`;
  });
  if (!working.length) working.push(dim(cut(` ${m.phase || (m.needs.length ? 'Everything else is on hold until you finish.' : m.paused ? 'Nothing starts until you resume.' : 'Picking the next one...')}`, n)));
  const work = [];
  if (room >= 3) {
    const max = Math.max(1, Math.min(working.length, room - 2 - (room > 9 ? 5 : 0)));
    work.push(bold(cyan('WORKING ON NOW')), ...working.slice(0, max));
    if (working.length > max) work[work.length - 1] = dim(`   and ${working.length - max + 1} more`);
    work.push('');
    room -= work.length;
  }

  const next = [];
  if (room >= 5 && m.next.length) {
    const names = [...new Set(m.next.map((e) => clean(e.company)))].slice(0, 6);
    next.push(`${bold(cyan('NEXT UP'))}  ${cut(names.join(', '), n - 9)}`, '');
    room -= 2;
  }

  const recent = [];
  if (room >= 2) {
    recent.push(bold(cyan('JUST HAPPENED')));
    const rows = m.recent.slice(0, room - 1);
    if (!rows.length) recent.push(dim(' Nothing finished yet.'));
    for (const r of rows) {
      const [mark, words] = outcomeOf(r.outcome);
      const color = mark === '✓' ? green : mark === '!' ? yellow : dim;
      const time = new Date(r.at).toTimeString().slice(0, 5);
      const what = [words, r.detail].filter(Boolean).join(': ');
      recent.push(` ${color(mark)} ${dim(time)}  ${col(r.company, nameW)}  ${color(cut(what, n - nameW - 12))}`);
    }
  }
  return pin([...top, ...need, ...work, ...next, ...recent], foot, h);
}

export function statsLines(m, ui, n, h) {
  const range = RANGES[ui.range];
  const s = statsSince(m.roles, sinceOf(range, m));
  const tabs = RANGES.map((r, i) => (i === ui.range ? chosen(` ${r.name.toUpperCase()} `) : dim(` ${r.name} `))).join(' ');
  const lines = [header(m, ui, n), '', width(tabs) + 14 <= n ? spread(tabs, dim('tab ▸ next'), n) : tabs, dim('─'.repeat(n)), ''];
  const foot = [...needStrip(m, n), ...footer(m, ui, n, [['esc', 'back'], ['s d w m a', 'range'], pauseKey(m), ['l', 'log'], ['q', 'stop everything']])];

  if (!s.tried) {
    lines.push(`Nothing tried in ${range.title} yet.`);
    return pin(lines, foot, h);
  }
  const best = range.ms > DAY && s.best ? `best day ${s.best.sent} (${s.best.day})` : '';
  lines.push(spread(`${good(`SENT  ${num(s.sent)}`)}`, dim(best), Math.min(n, 60)));
  lines.push(dim(cut(`${plural(s.tried, 'role')} tried, ${Math.round((s.sent / s.tried) * 100)}% went out · ${plural(s.answers, 'question')} answered`, n)), '');

  const chart = (title, rows, color) => {
    if (!rows.length) return;
    const free = h - foot.length - lines.length;
    if (free < 2) return;
    const shown = rows.length > free - 2 ? rows.slice(0, Math.max(1, free - 3)) : rows;
    const restCount = rows.slice(shown.length).reduce((t, r) => t + r[1], 0);
    const all = restCount ? [...shown, ['other', restCount]] : shown;
    const labelW = Math.min(30, Math.max(...all.map((r) => width(r[0]))));
    const max = Math.max(...all.map((r) => r[1]));
    const room = Math.max(4, Math.min(32, n - labelW - 10));
    lines.push(bold(cyan(title)));
    for (const [label, count] of all) lines.push(` ${col(label, labelW)}  ${num(count).padStart(5)}  ${color(bar(count, max, room).full)}`);
    lines.push('');
  };
  const sorted = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]);
  chart('BY SITE', sorted(s.sites), green);
  chart("WHY THE REST DIDN'T GO OUT", sorted(s.reasons).map(([k, v]) => [REASON[k] || k.replace(/-/g, ' '), v]), yellow);
  return pin(lines, foot, h);
}

export function logLines(m, ui, n, h) {
  const top = [header(m, ui, n), ''];
  const foot = [...needStrip(m, n), ...footer(m, ui, n, [['esc', 'back'], ['↑ ↓', 'scroll'], pauseKey(m), ['q', 'stop everything']])];
  const room = Math.max(1, h - top.length - foot.length);
  ui.scroll = Math.max(0, Math.min(ui.scroll, Math.max(0, m.log.length - room)));
  const end = m.log.length - ui.scroll;
  const rows = m.log.slice(Math.max(0, end - room), end).map((l) => {
    const text = cut(l, n);
    return />>>|CODE:/.test(l) ? loud(text) : /\*\*Sent/.test(l) ? green(text) : text;
  });
  return pin([...top, ...(rows.length ? rows : [dim('Nothing logged yet.')])], foot, h);
}

/** Body on top, footer on the last lines, exactly h lines. */
function pin(body, foot, h) {
  const room = Math.max(0, h - foot.length);
  const lines = body.slice(0, room);
  while (lines.length < room) lines.push('');
  return [...lines, ...foot].slice(-h);
}

export function frame(m, ui, cols, rows) {
  const n = Math.max(20, Math.min(cols - 4, 92));
  const h = Math.max(4, rows - 1);
  const draw = { home: homeLines, stats: statsLines, log: logLines }[ui.view];
  return ['', ...draw(m, ui, n, h)].slice(0, rows).map((l) => (l ? `  ${l}` : l));
}

// ── Reading the engine's files ───────────────────────────────────────────────

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** Parses a file again only when it changed. Half-written files keep the last good value. */
function cached(file, parse, fallback) {
  let stamp = '';
  let value = fallback;
  return () => {
    try {
      const st = statSync(file);
      const now = `${st.mtimeMs}:${st.size}`;
      if (now !== stamp) { value = parse(readFileSync(file, 'utf8')); stamp = now; }
    } catch { /* missing or mid-write */ }
    return value;
  };
}

/** Lines added to progress.log since the dashboard opened. */
function follow(file) {
  let pos = 0;
  let partial = Buffer.alloc(0);
  const lines = [];
  try { pos = statSync(file).size; } catch { /* not there yet */ }
  return () => {
    try {
      const size = statSync(file).size;
      if (size < pos) { pos = 0; partial = Buffer.alloc(0); }
      if (size > pos) {
        const buf = Buffer.alloc(size - pos);
        const fd = openSync(file, 'r');
        let got = 0;
        try { got = readSync(fd, buf, 0, buf.length, pos); } finally { closeSync(fd); }
        pos += got;
        const all = Buffer.concat([partial, buf.subarray(0, got)]);
        const cutAt = all.lastIndexOf(10) + 1;
        partial = all.subarray(cutAt);
        lines.push(...all.subarray(0, cutAt).toString('utf8').split('\n').filter(Boolean));
        if (lines.length > 5000) lines.splice(0, lines.length - 5000);
      }
    } catch { /* not there yet */ }
    return lines;
  };
}

function readLive(dir) {
  const out = [];
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return out; }
  for (const f of files) {
    try {
      const l = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (alive(l.pid)) out.push(l);
      else rmSync(join(dir, f), { force: true });
    } catch { /* replaced or removed this instant */ }
  }
  return out.sort((a, b) => a.pid - b.pid);
}

const SITE = { workday: 'Workday', greenhouse: 'Greenhouse', ashby: 'Ashby', lever: 'Lever' };

/** The parts of state.json the screen shows. */
export function runView(state, sessionStart) {
  const over = !state?.runs?.real;
  const run = state?.runs?.real || (Date.parse(state?.lastRun?.finishedAt) >= sessionStart ? state.lastRun : null);
  if (!run) return null;
  const queued = new Map((state.queue || []).map((e) => [e.url, e]));
  const find = (url) => queued.get(url) || state.handled?.[url] || {};
  const tried = Object.entries(run.tried || {});
  const recent = Object.entries(run.triedAt || {})
    .map(([url, at]) => {
      const e = find(url);
      const outcome = run.tried[url];
      const detail = outcome === 'form-issue' || outcome === 'form-error' ? e.issue || e.evidence
        : outcome === 'waiting' ? e.blockers?.[0]?.label
          : outcome === 'sent' ? e.title : '';
      return { at: Date.parse(at), outcome, company: e.company || 'Unknown', title: e.title || '', detail: shorten(detail) };
    })
    .filter((r) => r.at >= sessionStart)
    .sort((a, b) => b.at - a.at);
  const next = (run.pool || []).filter((u) => !run.tried?.[u] && !run.workers?.[u]).map(find)
    .filter((e) => e.company && !(run.pausedAts || []).includes(e.ats));
  return {
    over, sent: (run.sent || []).length, target: run.target || 0,
    skipped: tried.filter(([, o]) => o !== 'sent').length,
    outcomes: tried.map(([, o]) => o), recent, next,
    pausedSites: (run.pausedAts || []).map((a) => SITE[a] || a), haikuDown: Boolean(run.haikuDown),
  };
}
const shorten = (s) => clean(s).replace(/^The form rejected:\s*/i, '').replace(/^(Error: )+/, '');

function reader(dir, sessionStart) {
  const state = cached(join(dir, 'state.json'), (t) => runView(JSON.parse(t), sessionStart), null);
  const roles = cached(join(dir, 'log.tsv'), readRoles, []);
  const scan = cached(join(dir, 'scan-stream.json'), JSON.parse, null);
  const log = follow(join(dir, 'progress.log'));
  return () => {
    const run = state();
    const live = readLive(join(dir, 'live'));
    const s = scan();
    const apps = live.filter((l) => l.company);
    return {
      now: Date.now(), sessionStart, run, roles: roles(), log: log(),
      scan: s && { ...s, running: !s.finishedAt && alive(s.pid) },
      paused: existsSync(join(dir, 'PAUSED')),
      needs: apps.filter((l) => l.need), waiting: apps.filter((l) => !l.need && l.waiting),
      working: apps.filter((l) => !l.need),
      phase: live.find((l) => !l.company && l.phase)?.phase || '',
      recent: run?.recent || [],
      next: (run?.next || []).filter((e) => !apps.some((l) => l.company === e.company && l.title === e.title)),
      warnings: [
        ...(run?.pausedSites || []).map((site) => `${site} is off for this run: 3 forms in a row failed there.`),
        ...(run?.haikuDown ? ['Haiku is logged out, so answers are basic. Run `claude auth login` later.'] : []),
      ],
    };
  };
}

// ── Keys ─────────────────────────────────────────────────────────────────────

/** Splits terminal input into keys, so an arrow key never reads as Esc plus letters. */
export const keysIn = (chunk) => String(chunk).match(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO.|[\s\S]/g) || [];

/** Applies one key to the screen. Returns 'quit', 'pause' or nothing. */
export function press(ui, key) {
  const k = key.length === 1 ? key.toLowerCase() : key;
  if (k === '\x03') return 'quit'; // Ctrl+C is never a slip
  if (k === 'q') {
    if (ui.armed) return 'quit';
    ui.armed = Date.now();
    return null;
  }
  ui.armed = 0;
  if (k === 'p') return 'pause';
  const range = RANGES.findIndex((r) => r.key === k);
  if (range >= 0) { ui.view = 'stats'; ui.range = range; }
  else if (k === '\t' || k === '\x1b[Z') {
    if (ui.view !== 'stats') { ui.view = 'stats'; ui.range = 0; }
    else ui.range = (ui.range + (k === '\t' ? 1 : RANGES.length - 1)) % RANGES.length;
  }
  else if (k === '\x1b') ui.view = 'home';
  else if (k === 'l') { ui.view = ui.view === 'log' ? 'home' : 'log'; ui.scroll = 0; }
  else if (ui.view === 'log') {
    const by = { '\x1b[A': 1, '\x1bOA': 1, '\x1b[B': -1, '\x1bOB': -1, '\x1b[5~': 15, '\x1b[6~': -15 }[k];
    if (by) ui.scroll = Math.max(0, ui.scroll + by);
  }
  return null;
}

// ── What stays in the terminal afterwards ────────────────────────────────────

export function summary(m, ending, stepOut = '') {
  const s = statsSince(m.roles, m.sessionStart);
  const run = m.run;
  const lines = ['', `${bold('AUTO-APPLY')}  ${ending === 'done' ? 'finished' : ending === 'quit' ? 'stopped' : loud('stopped early')} ${dim(`after ${lasted(m.now - m.sessionStart)}`)}`, ''];
  lines.push(`  ${good(`${plural(s.sent, 'application')} sent this session`)}${run ? dim(`, ${run.sent} of ${run.target} for this run`) : ''}`);
  for (const r of m.roles.filter((x) => x.sentAt >= m.sessionStart)) lines.push(`  ${green('✓')} ${cut(`${r.company} · ${r.title}`, 90)}`);

  const counts = {};
  for (const o of run?.outcomes || []) if (o !== 'sent') counts[o] = (counts[o] || 0) + 1;
  const skipped = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (skipped.length) {
    lines.push('', bold('  Skipped in this run'));
    for (const [o, c] of skipped) lines.push(`  ${String(c).padStart(4)}  ${outcomeOf(o)[1]}`);
  }
  const fix = [];
  for (const site of run?.pausedSites || []) fix.push(`${site} was switched off after 3 failed forms in a row. The records are in data/auto-apply/records/.`);
  if (counts.waiting) fix.push(`${plural(counts.waiting, 'role is', 'roles are')} waiting on answers. /queue show lists the questions.`);
  if (counts.unconfirmed || counts.interrupted) fix.push(`${plural((counts.unconfirmed || 0) + (counts.interrupted || 0), 'application')} may or may not have gone out. Check before re-sending.`);
  if (run?.haikuDown) fix.push('Haiku is logged out. Run `claude auth login` once.');
  if (fix.length) lines.push('', bold('  To fix next'), ...fix.map((f) => `  - ${f}`));
  if (ending === 'stop' || ending === 'crash') {
    lines.push('', bold(ending === 'stop' ? '  Why it stopped' : '  The engine quit unexpectedly. Its last words:'));
    lines.push(...stepOut.trim().split('\n').slice(-8).map((l) => `  ${cut(l, 160)}`));
  }
  lines.push('');
  return lines.join('\n');
}

// ── Running ──────────────────────────────────────────────────────────────────

async function main() {
  const dir = join(getCareerOpsRoot(), 'data', 'auto-apply');
  mkdirSync(dir, { recursive: true });
  const pauseFile = join(dir, 'PAUSED');
  const stepFile = join(dir, 'step.out');
  const sessionStart = Date.parse(process.env.AUTO_APPLY_SESSION) || Date.now();
  const read = reader(dir, sessionStart);
  const ui = { view: 'home', range: 0, scroll: 0, tick: 0, armed: 0 };
  const out = process.stdout;
  let child = null;
  let over = false;
  let last = '';
  let model = read();

  const draw = () => {
    if (over) return;
    if (ui.armed && Date.now() - ui.armed > 4000) ui.armed = 0;
    let text;
    try { text = frame(model, ui, out.columns || 80, out.rows || 24).map((l) => `${l}\x1b[K`).join('\r\n'); }
    catch (err) { text = `  The screen hit a snag (${clean(err.message)}). Applications are still running.\x1b[K`; }
    if (text === last) return;
    last = text;
    out.write(`\x1b[?2026h\x1b[H${text}\x1b[J\x1b[?2026l`);
  };
  const restore = () => {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    out.write('\x1b[?7h\x1b[?25h\x1b[?1049l');
  };
  const end = (ending, code) => {
    if (over) return;
    over = true;
    clearInterval(timer);
    restore();
    let stepOut = '';
    try { stepOut = readFileSync(stepFile, 'utf8'); } catch { /* never started */ }
    try { out.write(`${summary(read(), ending, stepOut)}\n`); } catch { /* the run itself is fine */ }
    process.exitCode = code;
    // Long enough for the text to land, then out, whatever is still open.
    setTimeout(() => process.exit(code), 100);
  };
  const quit = () => {
    if (over) return;
    child?.kill('SIGTERM');
    end('quit', 130);
  };
  const broke = (err) => {
    if (!over) { over = true; child?.kill('SIGTERM'); restore(); }
    process.stderr.write(`The dashboard broke: ${err?.stack || err}\n`);
    process.exit(70);
  };

  out.on('error', quit); // the terminal closed
  process.on('uncaughtException', broke);
  process.on('unhandledRejection', broke);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, quit);
  out.on('resize', () => { last = ''; draw(); });

  out.write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[2J');
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    for (const key of keysIn(chunk)) {
      const act = press(ui, key);
      if (act === 'quit') { quit(); return; }
      if (act === 'pause') {
        if (existsSync(pauseFile)) rmSync(pauseFile, { force: true });
        else writeFileSync(pauseFile, '');
        model = read();
      }
    }
    draw();
  });
  const timer = setInterval(() => {
    ui.tick += 1;
    if (ui.tick % 3 === 0) { try { model = read(); } catch { /* next tick */ } }
    draw();
  }, 150);
  draw();

  const step = () => {
    const fd = openSync(stepFile, 'w');
    child = spawn(process.execPath, [join(CODE, 'local', 'auto-apply.mjs'), 'run'], { cwd: CODE, stdio: ['ignore', fd, fd], env: process.env });
    closeSync(fd);
    child.on('error', broke);
    child.on('exit', (code) => {
      child = null;
      if (over) return;
      const text = readFileSync(stepFile, 'utf8').trimEnd();
      const lastLine = text.slice(text.lastIndexOf('\n') + 1);
      if (lastLine === 'CONTINUE') step();
      else if (lastLine.startsWith('STOP:')) end('stop', 0);
      else end(code === 0 ? 'done' : 'crash', 0);
    });
  };
  step();
}

if (isMainModule(import.meta.url)) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('The dashboard needs a terminal. Start it with local/apply.sh.');
    process.exit(70);
  }
  await main();
}
