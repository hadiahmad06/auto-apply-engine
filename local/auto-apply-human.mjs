/**
 * local/auto-apply-human.mjs — the fast human-step lane.
 *
 * When Submit hits a captcha or Greenhouse's emailed security code, the window
 * stays open and comes to the front, a notification fires, and (for Greenhouse)
 * the code is read from Gmail, copied to the clipboard and shown box by box.
 * Hadi does the human step; this only watches for the confirmation. Nothing here
 * types the code or touches the captcha.
 *
 * Gmail access: IMAP through curl, using GMAIL_IMAP_USER and GMAIL_APP_PASSWORD
 * from the data root's .env (an app password Hadi creates himself). Without them
 * the lane still runs; Hadi reads the code from his inbox.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const WAIT_MS = Number(process.env.AUTO_APPLY_HUMAN_WAIT_MS) || 5 * 60 * 1000;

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

/** Live line straight to the terminal: the run loop captures stdout until the step ends. */
export function say(msg) {
  try { const fd = openSync('/dev/tty', 'w'); writeSync(fd, `${msg}\n`); } catch { process.stderr.write(`${msg}\n`); }
}

export function notify(title, msg) {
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

/**
 * Holds the page open for Hadi. Returns { outcome: 'sent' | 'bot-check', evidence }.
 * `isDone(page)` says whether the confirmation is showing.
 */
export async function humanLane(page, { root, company, title, kind, baseline, isDone }) {
  await page.bringToFront().catch(() => {});
  const emailCode = /code/i.test(kind);
  say(`\n>>> YOUR TURN: ${title} @ ${company}. ${emailCode ? 'Greenhouse emailed a security code.' : 'Solve the captcha in the open window, then Submit.'}`);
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
        say(`    CODE: ${found.code}  (copied, paste into the first box)`);
        say(`    ${[...found.code].map((ch, i) => `Box ${i + 1}: ${ch}`).join('   ')}`);
        notify(`${company} code: ${found.code}`, 'Copied. Paste it into the first box, then Submit.');
      }
    }
    await page.waitForTimeout(3000);
  }
  if (shown) markUsed(root, shown.uid, shown.code);
  say(`    Timed out: ${company} goes to irrelevant.`);
  return { outcome: 'bot-check', evidence: `${kind}; nobody finished the human step within ${Math.round(WAIT_MS / 60000)} min` };
}
