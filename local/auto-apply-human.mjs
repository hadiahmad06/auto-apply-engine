/**
 * local/auto-apply-human.mjs — the fast human-step lane.
 *
 * When Submit hits a captcha or Greenhouse's emailed security code, the window
 * stays open and comes to the front, a notification fires, and (for Greenhouse)
 * the code is read from Gmail, copied to the clipboard and shown box by box.
 * You do the human step; this only watches for the confirmation. Nothing here
 * types the code or touches the captcha.
 *
 * Gmail access: IMAP through curl, using GMAIL_IMAP_USER and GMAIL_APP_PASSWORD
 * from the data root's .env (an app password you create yourself). Without them
 * the lane still runs; you read the code from your inbox.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

const WAIT_MS = Number(process.env.AUTO_APPLY_HUMAN_WAIT_MS) || 5 * 60 * 1000;
// How long a captcha or code waits for another window to finish with you first.
const TURN_WAIT_MS = 4 * 60 * 1000;

function envFile(root) {
  const p = join(root, '.env');
  const out = {};
  if (!existsSync(p)) return out;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*"?([^"\n]*)"?\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function creds(root) {
  const e = { ...envFile(root), ...process.env };
  return e.GMAIL_IMAP_USER && e.GMAIL_APP_PASSWORD ? { user: e.GMAIL_IMAP_USER, pass: e.GMAIL_APP_PASSWORD.replace(/\s+/g, '') } : null;
}

// ── Progress and pause, shared by the engine and every Workday window ─────────
// local/apply.sh sets AUTO_APPLY_PROGRESS=1 and shows data/auto-apply/progress.log live,
// so lines from background windows (which have no terminal) reach you too.

const autoDir = (root) => join(root, 'data', 'auto-apply');
let progressRoot = null;
/** Where progress lines go: the data root, set once by whoever starts. */
export function setProgressRoot(root) { progressRoot = root; }

/** One timestamped line in progress.log. */
export function progress(msg) {
  if (!progressRoot) return;
  const time = new Date().toTimeString().slice(0, 8);
  const lines = String(msg).split('\n').filter((l) => l.trim()).map((l) => `[${time}] ${l}`).join('\n');
  if (!lines) return;
  try { mkdirSync(autoDir(progressRoot), { recursive: true }); appendFileSync(join(autoDir(progressRoot), 'progress.log'), `${lines}\n`); } catch { /* progress is best effort */ }
}

// ── What each process is doing right now, for the dashboard (local/apply-tui.mjs) ──
// One small file per process in data/auto-apply/live/, named by its pid, so a process
// that dies takes its line off the screen without anyone cleaning up.
//   { pid, company, title, label, step, phase, waiting, need: { text, code }, at }

export const liveDir = (root) => join(autoDir(root), 'live');
let live = null;

/** Merges fields into this process's live status. */
export function setLive(fields) {
  if (!progressRoot) return;
  live = { ...(live || { pid: process.pid }), ...fields, at: Date.now() };
  try {
    const dir = liveDir(progressRoot);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${process.pid}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(live));
    renameSync(`${file}.tmp`, file); // never half-written when the dashboard reads it
  } catch { /* the dashboard is best effort */ }
}

/** This process is between applications. */
export function clearLive() {
  if (!live) return;
  live = null;
  try { rmSync(join(liveDir(progressRoot), `${process.pid}.json`), { force: true }); } catch { /* best effort */ }
}

/** Keeps the live status in step with what a Workday window says. Lines start with its label. */
function followLive(msg) {
  if (!live?.label) return;
  const text = String(msg).trim();
  const ask = text.match(/^>>> (?:YOUR TURN|READY) at /);
  if (ask) {
    const rest = text.slice(ask[0].length);
    if (rest.startsWith(`${live.label}: `)) setLive({ need: { text: rest.slice(live.label.length + 2) }, waiting: false });
    return;
  }
  if (!text.startsWith(live.label)) return;
  const rest = text.slice(live.label.length);
  const state = rest.match(/^ \[([\w-]+)\] ?(.*)$/);
  if (state) setLive({ state: state[1], step: state[2], need: null, waiting: false });
  else if (rest.startsWith(': waiting for your turn')) setLive({ waiting: true });
}

/** Live line for you: progress.log under apply.sh, else straight to the terminal. */
export function say(msg) {
  progress(msg);
  followLive(msg);
  if (process.env.AUTO_APPLY_PROGRESS) return;
  try { const fd = openSync('/dev/tty', 'w'); writeSync(fd, `${msg}\n`); } catch { process.stderr.write(`${msg}\n`); }
}

/** Paused with `local/apply.sh pause` (or p in its terminal): nothing new starts and no window acts. */
export const isPaused = (root) => existsSync(join(autoDir(root), 'PAUSED'));

/** Waits out a pause. */
export async function whilePaused(root) {
  while (isPaused(root)) await new Promise((r) => setTimeout(r, 1500));
}

export function notify(title, msg) {
  if (process.env.AUTO_APPLY_QUIET) return; // tests
  const q = (s) => JSON.stringify(String(s).slice(0, 200));
  spawnSync('osascript', ['-e', `display notification ${q(msg)} with title ${q(title)} sound name "Glass"`]);
}

function imap(c, url, command) {
  // Credentials go in on stdin, never on the command line.
  const config = `user = ${JSON.stringify(`${c.user}:${c.pass}`)}\n`;
  const args = ['-s', '--max-time', '20', '-K', '-', url];
  if (command) args.push('-X', command);
  const r = spawnSync('curl', args, { input: config, encoding: 'utf8' });
  return r.status === 0 ? r.stdout : '';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function greenhouseUids(c) {
  const d = new Date(Date.now() - 24 * 3600 * 1000);
  const since = `${d.getDate()}-${MONTHS[d.getMonth()]}-${d.getFullYear()}`;
  const out = imap(c, 'imaps://imap.gmail.com/INBOX', `UID SEARCH FROM "greenhouse" SINCE ${since}`);
  return (out.match(/\* SEARCH([\d ]*)/)?.[1] || '').trim().split(/\s+/).filter(Boolean).map(Number);
}

/** Highest Greenhouse mail UID right now; codes must arrive after it. */
export function emailBaseline(root) {
  const c = creds(root);
  if (!c) return null;
  return Math.max(0, ...greenhouseUids(c));
}

export function extractCode(raw) {
  // Only the message body: drop MIME headers and boundaries, which carry stable ids that look like codes.
  const parts = raw.split(/\r?\n--[^\r\n]+\r?\n/);
  const bodies = parts.map((part) => {
    const split = part.search(/\r?\n\r?\n/);
    const head = split >= 0 && /^[\s\S]*?Content-/i.test(part.slice(0, split)) ? part.slice(0, split) : '';
    const body = head ? part.slice(split) : part;
    return /base64/i.test(head) ? Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8') : body;
  });
  const text = bodies.join(' ').replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const m = text.match(/(?:security code field on your application|code field on your application|security code is|verification code is|your code is|application)\s*:\s*([A-Za-z0-9]{6,10})\b/i);
  return m ? m[1] : null;
}

/** A raw IMAP body as plain text: MIME parts decoded, quoted-printable and HTML flattened, links kept. */
export function decodeMail(raw) {
  const parts = String(raw).split(/\r?\n--[^\r\n]+\r?\n/);
  const bodies = parts.map((part) => {
    const split = part.search(/\r?\n\r?\n/);
    const head = split >= 0 && /^[\s\S]*?Content-/i.test(part.slice(0, split)) ? part.slice(0, split) : '';
    const body = head ? part.slice(split) : part;
    if (/base64/i.test(head)) return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
    if (/quoted-printable/i.test(head) || /=\r?\n/.test(body)) {
      return Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
    }
    return body;
  });
  return bodies.join(' ')
    .replace(/<a\b[^>]*href="([^"]+)"[^>]*>/gi, ' $1 ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
}

// ── Workday account verification ─────────────────────────────────────────────
// Workday mails "Verify your candidate account" from <tenant>@otp.workday.com.

function workdayUids(c, tenant) {
  const d = new Date(Date.now() - 24 * 3600 * 1000);
  const since = `${d.getDate()}-${MONTHS[d.getMonth()]}-${d.getFullYear()}`;
  const out = imap(c, 'imaps://imap.gmail.com/INBOX', `UID SEARCH FROM "${tenant ? `${tenant}@` : ''}otp.workday.com" SINCE ${since}`);
  return (out.match(/\* SEARCH([\d ]*)/)?.[1] || '').trim().split(/\s+/).filter(Boolean).map(Number);
}

/** Highest Workday verification mail UID right now; the one we want must arrive after it. */
export function workdayMailBaseline(root, tenant) {
  const c = creds(root);
  if (!c) return null;
  return Math.max(0, ...workdayUids(c, tenant));
}

/**
 * The verification link (or code) in a Workday mail's text. kind 'reset' wants the
 * password-reset link (.../passwordreset/<token>/) instead; the two never mix, since
 * both mails come from the same sender.
 */
export function extractWorkdayVerification(text, host = '', kind = 'verify') {
  const urls = [...text.matchAll(/https?:\/\/[^\s"'<>)]+/g)].map((m) => m[0].replace(/[.,;]+$/, ''));
  const all = urls.filter((u) => /myworkday(jobs|site)?\.com|workday\.com/i.test(u) && !/privacy|unsubscribe|\.(png|jpg|gif)\b/i.test(u));
  if (kind === 'reset') {
    const reset = all.find((u) => (!host || u.includes(host)) && /\/passwordreset\//i.test(u)) || all.find((u) => /\/passwordreset\//i.test(u));
    return reset ? { link: reset } : null;
  }
  if (/reset your password/i.test(text)) return null;
  const workday = all.filter((u) => !/\/passwordreset\//i.test(u));
  const link = workday.find((u) => (!host || u.includes(host)) && /verif|activat|confirm|token|otp/i.test(u))
    || workday.find((u) => /verif|activat|confirm|token|otp/i.test(u));
  if (link) return { link };
  const code = text.match(/(?:verification code|one[- ]time (?:pass)?code|your code)\s*(?:is)?\s*:?\s*([A-Za-z0-9]{4,10})\b/i);
  return code ? { code: code[1] } : null;
}

/** Newest unused Workday verification after the baseline: { uid, link } or { uid, code }. */
export function newWorkdayVerification(root, baseline, { tenant, host, kind = 'verify' }) {
  const c = creds(root);
  if (!c) return null;
  const used = loadUsed(root);
  const fresh = workdayUids(c, tenant).filter((u) => u > (baseline || 0) && !used.uids.includes(u)).sort((a, b) => b - a);
  for (const uid of fresh.slice(0, 3)) {
    const found = extractWorkdayVerification(decodeMail(imap(c, `imaps://imap.gmail.com/INBOX;UID=${uid}`)), host, kind);
    if (found) return { uid, ...found };
  }
  return null;
}

export function markWorkdayUsed(root, uid) { markUsed(root, uid, null); }
export const hasMailAccess = (root) => !!creds(root);

const usedPath = (root) => join(root, 'data', 'auto-apply', 'used-codes.json');
const loadUsed = (root) => { try { return JSON.parse(readFileSync(usedPath(root), 'utf8')); } catch { return { uids: [], codes: [] }; } };
function markUsed(root, uid, code) {
  const u = loadUsed(root);
  if (uid && !u.uids.includes(uid)) u.uids.push(uid);
  if (code && !u.codes.includes(code)) u.codes.push(code);
  writeFileSync(usedPath(root), JSON.stringify({ uids: u.uids.slice(-500), codes: u.codes.slice(-500) }));
}

/** Newest Greenhouse code mail after the baseline that no earlier application used. */
function newCode(root, baseline) {
  const c = creds(root);
  if (!c) return null;
  const used = loadUsed(root);
  const fresh = greenhouseUids(c).filter((u) => u > (baseline || 0) && !used.uids.includes(u)).sort((a, b) => b - a);
  for (const uid of fresh.slice(0, 3)) {
    const code = extractCode(imap(c, `imaps://imap.gmail.com/INBOX;UID=${uid};SECTION=TEXT`));
    if (code && !used.codes.includes(code)) return { uid, code };
  }
  return null;
}

// ── Your attention: one window at a time ──────────────────────────────────────
// Every moment that grabs you (a new window opening, a password to paste, a link to
// open, a captcha, Review waiting for Submit) first takes this turn. It is a
// directory, because mkdir is atomic: two windows, or two processes, can't both win.
// The holder refreshes it while it waits on you; a holder that died or went silent
// for TURN_STALE_MS loses it.

const TURN_STALE_MS = 3 * 60 * 1000;
const turnDir = (root) => join(root, 'data', 'auto-apply', 'human-turn.lock');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readOwner = (root) => { try { return JSON.parse(readFileSync(join(turnDir(root), 'owner.json'), 'utf8')); } catch { return null; } };

/** Who holds the turn, or '' when nobody does. */
export function turnOwner(root) { return readOwner(root)?.who || ''; }

/** Takes the turn if it's free (or its holder died or went silent). True when you hold it. */
export function tryTakeTurn(root, who) {
  const dir = turnDir(root);
  try {
    mkdirSync(dirname(dir), { recursive: true });
    mkdirSync(dir);
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, who, at: Date.now() }));
    return true;
  } catch {
    const owner = readOwner(root);
    if (!owner) return false; // just taken, owner not written yet
    if (owner.pid === process.pid && owner.who === who) return true;
    if (!alive(owner.pid) || Date.now() - owner.at > TURN_STALE_MS) {
      rmSync(dir, { recursive: true, force: true });
      return tryTakeTurn(root, who);
    }
    return false;
  }
}

/** True while another live window (not `who`) has your attention. */
export function someoneElseHasYou(root, who) {
  const owner = readOwner(root);
  if (!owner || (owner.pid === process.pid && owner.who === who)) return false;
  return alive(owner.pid) && Date.now() - owner.at <= TURN_STALE_MS;
}

/** True while a window in another process has your attention (the engine's own captcha turn doesn't count). */
export function anotherProcessHasYou(root) {
  const owner = readOwner(root);
  return !!owner && owner.pid !== process.pid && alive(owner.pid) && Date.now() - owner.at <= TURN_STALE_MS;
}

/** Keeps a held turn fresh while it waits on you. */
export function touchTurn(root, who) {
  const owner = readOwner(root);
  if (owner && owner.pid === process.pid && (!who || owner.who === who)) {
    try { writeFileSync(join(turnDir(root), 'owner.json'), JSON.stringify({ ...owner, at: Date.now() })); } catch { /* released meanwhile */ }
  }
}

/** Gives the turn back. Only its holder can (same process and, when given, same window). */
export function releaseTurn(root, who) {
  const owner = readOwner(root);
  if (owner && owner.pid === process.pid && (!who || owner.who === who)) rmSync(turnDir(root), { recursive: true, force: true });
  if (live?.need || live?.waiting) setLive({ need: null, waiting: false });
}

/** Waits for the turn, up to maxWaitMs. True once held. */
export async function waitForTurn(root, who, maxWaitMs = Infinity) {
  const until = Date.now() + maxWaitMs;
  while (!tryTakeTurn(root, who)) {
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return true;
}

/**
 * Runs fn while holding the turn, e.g. opening a window (a new window takes focus).
 * Waits while someone else is busy with you.
 */
export async function quietly(root, who, fn) {
  await whilePaused(root);
  await waitForTurn(root, who);
  try { return await fn(); } finally { releaseTurn(root, who); }
}

// ── Holding still: every automated action waits while it should ──────────────
// A window registers a hold (setHold); from then on every Playwright action on its
// page (click, type, fill, upload, navigate, key press) first waits while the hold
// says so: you paused, or another window has your attention. One hook on Playwright's
// action methods, so no code path in any filler can slip past it.

const holdFns = new WeakMap();
let holdsInstalled = false;
const LOCATOR_ACTIONS = ['click', 'dblclick', 'fill', 'check', 'uncheck', 'setChecked', 'setInputFiles', 'press', 'pressSequentially', 'type', 'selectOption', 'focus', 'hover', 'tap', 'clear', 'dispatchEvent'];
const PAGE_ACTIONS = ['goto', 'reload', 'goBack', 'click', 'fill', 'check', 'type', 'press', 'setInputFiles', 'selectOption'];
const KEYBOARD_ACTIONS = ['type', 'press', 'insertText', 'down', 'up'];

function wrapActions(proto, names, pageOf) {
  for (const name of names) {
    const original = proto[name];
    if (typeof original !== 'function' || original.held) continue;
    const wrapped = async function heldAction(...args) {
      let pg = null;
      try { pg = pageOf(this); } catch { /* not tied to a page */ }
      const wait = pg && holdFns.get(pg);
      if (wait) await wait();
      return original.apply(this, args);
    };
    wrapped.held = true;
    proto[name] = wrapped;
  }
}

/** Makes every action on `page` wait while shouldWait() is true. */
export function setHold(page, shouldWait) {
  if (!holdsInstalled) {
    holdsInstalled = true;
    wrapActions(Object.getPrototypeOf(page.locator('html')), LOCATOR_ACTIONS, (l) => l.page());
    wrapActions(Object.getPrototypeOf(page), PAGE_ACTIONS, (p) => p);
    wrapActions(Object.getPrototypeOf(page.keyboard), KEYBOARD_ACTIONS, (k) => k._page);
  }
  holdFns.set(page, async () => { while (shouldWait() && !page.isClosed()) await new Promise((r) => setTimeout(r, 700)); });
}

/**
 * Holds the page open for you. Returns { outcome: 'sent' | 'bot-check', evidence }.
 * `isDone(page)` says whether the confirmation is showing.
 */
export async function humanLane(page, { root, company, title, kind, baseline, isDone, turnWaitMs = TURN_WAIT_MS }) {
  // Wait while another window has you (a Workday Review, a password), then come forward.
  const who = `${company}: ${title}`;
  setLive({ waiting: true });
  if (!(await waitForTurn(root, who, turnWaitMs))) {
    return { outcome: 'bot-check', evidence: `${kind}; another window had your attention the whole ${Math.round(turnWaitMs / 1000)} s it could wait` };
  }
  try {
    return await laneWithTurn(page, { root, company, title, kind, baseline, isDone, who });
  } finally {
    releaseTurn(root, who);
  }
}

async function laneWithTurn(page, { root, company, title, kind, baseline, isDone, who }) {
  await page.bringToFront().catch(() => {});
  const emailCode = /code/i.test(kind);
  say(`\n>>> YOUR TURN: ${title} @ ${company}. ${emailCode ? 'Greenhouse emailed a security code.' : 'Solve the captcha in the open window, then Submit.'}`);
  setLive({
    waiting: false,
    need: { text: !emailCode ? 'Solve the captcha in the open window, then click Submit.'
      : creds(root) ? 'Greenhouse is emailing you a security code. It shows up here in a few seconds.'
        : 'Greenhouse emailed you a security code. Copy it from your inbox into the open window, then click Submit.' },
  });
  notify(`Your turn: ${company}`, emailCode ? 'Fetching the security code from your email...' : 'Captcha in the open window. Solve it and Submit.');
  if (emailCode && !creds(root)) say('    (No Gmail app password in .env, so grab the code from your inbox.)');

  const deadline = Date.now() + WAIT_MS;
  let shown = null;
  while (Date.now() < deadline) {
    if (await isDone(page).catch(() => false)) {
      if (shown) markUsed(root, shown.uid, shown.code);
      say(`    Sent: ${company}.`);
      return { outcome: 'sent', evidence: 'Confirmed after the human step' };
    }
    if (emailCode) {
      // Keeps watching: a newer code (a resend) replaces the one on screen.
      const found = newCode(root, baseline);
      if (found && found.code !== shown?.code) {
        if (shown) markUsed(root, shown.uid, shown.code);
        shown = found;
        spawnSync('pbcopy', { input: found.code });
        setLive({ need: { text: 'Paste this code into the first box (already copied), then click Submit:', code: found.code } });
        say(`    CODE: ${found.code}  (copied, paste into the first box)`);
        say(`    ${[...found.code].map((ch, i) => `Box ${i + 1}: ${ch}`).join('   ')}`);
        notify(`${company} code: ${found.code}`, 'Copied. Paste it into the first box, then Submit.');
      }
    }
    touchTurn(root, who);
    await page.waitForTimeout(3000);
  }
  if (shown) markUsed(root, shown.uid, shown.code);
  say(`    Timed out: ${company} goes to irrelevant.`);
  return { outcome: 'bot-check', evidence: `${kind}; nobody finished the human step within ${Math.round(WAIT_MS / 60000)} min` };
}
