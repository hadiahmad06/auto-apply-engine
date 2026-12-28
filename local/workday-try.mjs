#!/usr/bin/env node
/**
 * local/workday-try.mjs — run the Workday driver on one posting in a visible window.
 *
 *   node local/workday-try.mjs <workday-posting-url> [--company Name] [--title Role] [--cv file.pdf]
 *                              [--record dir] [--no-tracker] [--stop-at-review] [--no-ai] [--submit]
 *
 * Waits at Review for you to click Submit (the window comes forward and holds your
 * attention until you do). --stop-at-review ends there instead; --submit clicks it.
 * /auto-apply starts this as a background worker, one per Workday window, with
 * --record and --no-tracker: it reads record.json and updates the tracker itself. The driver reacts to whatever the page
 * shows: it signs you up at a new employer (password saved in your keychain and
 * put on your clipboard; you paste), finds the verification email, signs in,
 * resumes drafts, and fills every step. Cookies are kept in
 * data/auto-apply/workday-state.json. Every page is saved under data/auto-apply/records/.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { freshLaunchOptions } from '../apply-scope.mjs';
import { getCareerOpsRoot } from '../path-resolver.mjs';
import { makeAnswerer } from './auto-apply-ai.mjs';
import { loadRules } from './auto-apply-answers.mjs';
import { clearLive, quietly, say, setLive, setProgressRoot } from './auto-apply-human.mjs';
import { loadProfile } from './profile.mjs';
import { drive, isWorkday } from './auto-apply-workday.mjs';

const ROOT = getCareerOpsRoot();
setProgressRoot(ROOT);
const CODE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(ROOT, 'data', 'auto-apply');
const STATE = join(DIR, 'workday-state.json');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const url = args.find((a) => /^https?:\/\//.test(a));
if (!url || !isWorkday(url)) {
  console.error('Usage: node local/workday-try.mjs <workday-posting-url> [--company Name] [--title Role] [--cv file.pdf] [--record dir] [--no-tracker] [--stop-at-review] [--no-ai] [--goal-resume] [--submit]');
  process.exit(2);
}

/** One tracker row per sent application, through the same TSV merge every mode uses. */
function addToTracker(rec) {
  const run = (a) => spawnSync(process.execPath, a, { cwd: CODE, encoding: 'utf8', timeout: 120000 });
  const num = (run(['reserve-report-num.mjs']).stdout || '').trim();
  if (!/^\d{3,}$/.test(num)) return false;
  const cell = (v) => String(v ?? '').replace(/[\t\n|]/g, ' ').trim();
  const dir = join(ROOT, 'batch', 'tracker-additions');
  mkdirSync(dir, { recursive: true });
  const row = [Number(num), new Date().toISOString().slice(0, 10), cell(rec.company), cell(rec.title || 'Workday application'), 'Applied', 'N/A', '✅', '—',
    'Workday: filled by local/workday-try.mjs, submitted by you', rec.url.replace(/\?.*$/, '')].join('\t');
  writeFileSync(join(dir, `${num}-${cell(rec.company).toLowerCase().replace(/[^a-z0-9]+/g, '-')}.tsv`), `num\tdate\tcompany\trole\tstatus\tscore\tpdf\treport\tnotes\turl\n${row}\n`);
  const merged = run(['merge-tracker.mjs']);
  run(['reserve-report-num.mjs', '--release', num]);
  return merged.status === 0;
}

/** Is this company + role already a tracker row? (Never overwrite a later status with Applied.) */
function inTracker(rec) {
  const file = process.env.CAREER_OPS_TRACKER || join(ROOT, 'data', 'applications.md');
  if (!existsSync(file)) return false;
  const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const company = norm(rec.company);
  const title = norm(rec.title);
  return readFileSync(file, 'utf8').split('\n').some((line) => {
    const cells = line.split('|').map(norm);
    return cells.includes(company) && (!title || cells.some((c) => c === title));
  });
}

function latestResume() {
  const base = join(ROOT, 'output', 'auto');
  if (!existsSync(base)) return null;
  const pdfs = readdirSync(base).map((d) => join(base, d, `${loadProfile().fileStem}.pdf`)).filter(existsSync);
  return pdfs.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] || null;
}

const tenant = new URL(url).hostname.split('.')[0];
const company = opt('--company') || tenant;
const cvPdf = opt('--cv') || latestResume();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const recordDir = opt('--record') ? resolve(opt('--record')) : join(DIR, 'records', `${stamp}-workday-${tenant}`);
mkdirSync(recordDir, { recursive: true });
const record = {
  company, role: opt('--title') || '', url, ats: 'workday', dryRun: flag('--stop-at-review'), pid: process.pid,
  resume: cvPdf, goalResume: flag('--goal-resume'), startedAt: new Date().toISOString(), outcome: 'started', answers: [], blockers: [],
};
const save = () => writeFileSync(join(recordDir, 'record.json'), JSON.stringify(record, null, 2));

save();
// A new window takes focus, so it opens only while nothing else has your attention.
const who = `${company} (${tenant}) ${process.pid}`;
const label = opt('--title') ? `${company} · ${opt('--title').slice(0, 40)}` : company;
setLive({ company, title: opt('--title') || '', label, state: 'opening', step: '' });
say(`Workday: ${company} waiting to open its window...`);
const { browser, context, page } = await quietly(ROOT, `opening ${who}`, async () => {
  const b = await chromium.launch(freshLaunchOptions({ headless: false }));
  // Cookies only. Restoring saved local storage makes Playwright open a blank tab for
  // every employer site it has seen, which flashes through them and takes your focus.
  // viewport: null draws the page at the real window size. Playwright's fixed 1280x720
  // default leaves a strip around the page and breaks captcha grids (columns vanish).
  const c = await b.newContext({ viewport: null });
  try { await c.addCookies(JSON.parse(readFileSync(STATE, 'utf8')).cookies || []); } catch { /* none saved yet */ }
  return { browser: b, context: c, page: await c.newPage() };
});
page.setDefaultTimeout(15000);
// Keep cookies every 15 s, so a crash never costs a sign-in. Several windows share
// the file, so each save merges into what's there instead of replacing it.
export function mergeStorage(saved, mine) {
  const cookieKey = (c) => `${c.name}|${c.domain}|${c.path}`;
  const cookies = new Map((saved?.cookies || []).map((c) => [cookieKey(c), c]));
  for (const c of mine.cookies || []) cookies.set(cookieKey(c), c);
  // Local storage is never restored (see above), so none is kept.
  return { cookies: [...cookies.values()], origins: [] };
}
async function keepCookies() {
  try {
    // context.cookies(), never context.storageState(): that one opens a blank tab and
    // steps through every site this window visited that isn't on screen, every save.
    const mine = { cookies: await context.cookies() };
    let saved = null;
    try { saved = JSON.parse(readFileSync(STATE, 'utf8')); } catch { /* first save */ }
    const tmp = `${STATE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(mergeStorage(saved, mine)));
    renameSync(tmp, STATE);
  } catch { /* browser already closed */ }
}
const cookieTimer = setInterval(keepCookies, 15000);
// Stopping the run (q, Ctrl+C, a closed terminal) kills this window too. Remember it,
// so the closed window is filed as "stopped", never as your decision not to send.
let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { stopping = true; });

try {
  say(`Workday try: ${url}\n  resume: ${cvPdf || 'none found (pass --cv)'}\n  record: ${recordDir}`);
  const rules = loadRules(join(DIR, 'answers.yml'));
  let ai = null;
  const result = await drive(page, {
    url, root: ROOT, rules, company, cvPdf, recordDir, dryRun: !flag('--submit'), who, title: opt('--title') || '',
    label,
    // Without --submit it waits at Review for you to click Submit, up to 20 minutes once
    // it has your attention. Waiting for other windows doesn't count.
    reviewWaitMs: flag('--stop-at-review') ? 0 : 20 * 60 * 1000,
    budgetMs: 3 * 60 * 60 * 1000,
    email: loadProfile().candidate.email, name: loadProfile().name,
    // The answerer needs the posting text, which the driver reads on the posting page.
    makeAi: (ctx) => (flag('--no-ai') ? null : (ai ||= makeAnswerer(ROOT, { company, title: ctx.title || '', location: '', jd: ctx.jd || '' }))),
  });
  Object.assign(record, result);
  record.role = record.title || record.role;
  // Workday saying "already applied" for a role missing from the tracker means you
  // submitted it in an earlier window that closed before the confirmation was seen.
  if (!flag('--no-tracker') && (record.outcome === 'sent' || (record.outcome === 'already-applied' && !inTracker(record)))) {
    record.tracker = addToTracker(record) ? 'added' : 'failed';
  }
} catch (err) {
  record.outcome = 'error';
  record.evidence = err.message.split('\n')[0];
  await page.screenshot({ path: join(recordDir, 'error.png'), fullPage: true }).catch(() => {});
} finally {
  clearInterval(cookieTimer);
  if (stopping && !['sent', 'already-applied', 'closed', 'unconfirmed'].includes(record.outcome)) {
    record.outcome = 'stopped';
    record.evidence = 'The run was stopped before this one was sent';
  }
  record.finishedAt = new Date().toISOString();
  save();
  await keepCookies();
  const answered = (record.answers || []).filter((a) => a.answer).length;
  say(`\nOutcome: ${record.outcome}${record.evidence ? ` — ${record.evidence}` : ''}\nAnswered ${answered} fields. Record: ${recordDir}`);
  if (record.tracker) say(record.tracker === 'added' ? `Added to the tracker as Applied: ${company}, ${record.title}.` : 'Could not add it to the tracker; add it by hand.');
  await browser.close().catch(() => {});
  clearLive();
}
