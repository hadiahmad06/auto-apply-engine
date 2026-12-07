#!/usr/bin/env node
/**
 * local/workday-password.mjs — one strong password per Workday employer, kept in
 * your macOS login keychain. Nothing here prints a password: it goes from the
 * keychain to your clipboard, and you paste it with Cmd+V.
 *
 *   node local/workday-password.mjs new  <workday-url-or-host>   # make + save + copy (keeps an existing one)
 *   node local/workday-password.mjs copy <workday-url-or-host>   # copy the saved one
 *   node local/workday-password.mjs has  <workday-url-or-host>   # exit 0 if one is saved
 *   node local/workday-password.mjs reset <workday-url-or-host>  # make a NEW one, replace the saved one, copy it
 *                                                                # (for a password you set by hand: paste it as the new password)
 *
 * Each item is an internet password: server = the employer's Workday host
 * (e.g. globalhr.wd5.myworkdayjobs.com), account = your email from
 * config/profile.yml. Keychain Access shows them under "Workday — <host>".
 */

import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { isMainModule } from '../lib/is-main-module.mjs';
import { loadProfile } from './profile.mjs';

const hostOf = (s) => { try { return new URL(s).hostname; } catch { return String(s).trim(); } };
const sec = (args) => spawnSync('/usr/bin/security', args, { encoding: 'utf8' });

/** 20 characters with every class Workday asks for (upper, lower, digit, symbol). */
export function generatePassword(length = 20) {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#$%^&*'];
  const all = sets.join('');
  const chars = sets.map((s) => s[randomInt(s.length)]);
  while (chars.length < length) chars.push(all[randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i -= 1) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

const account = () => loadProfile().candidate.email;

export function hasPassword(target) {
  return sec(['find-internet-password', '-s', hostOf(target), '-a', account()]).status === 0;
}

function toClipboard(value) {
  return spawnSync('pbcopy', { input: value }).status === 0;
}

/** Copies the saved password to the clipboard. Returns false when none is saved. */
export function copyPassword(target) {
  const res = sec(['find-internet-password', '-s', hostOf(target), '-a', account(), '-w']);
  if (res.status !== 0) return false;
  return toClipboard(res.stdout.replace(/\n$/, ''));
}

/** Makes and saves a password unless one exists, then copies it. Returns 'created' | 'existing' | 'failed'. */
export function newPassword(target) {
  const host = hostOf(target);
  if (hasPassword(host)) return copyPassword(host) ? 'existing' : 'failed';
  const res = sec(['add-internet-password', '-s', host, '-a', account(), '-r', 'htps', '-l', `Workday — ${host}`, '-j', 'Made by career-ops local/workday-password.mjs', '-w', generatePassword()]);
  if (res.status !== 0) return 'failed';
  return copyPassword(host) ? 'created' : 'failed';
}

/** Makes a new password, replaces the saved one (-U updates in place), and copies it. */
export function resetPassword(target) {
  const host = hostOf(target);
  const res = sec(['add-internet-password', '-U', '-s', host, '-a', account(), '-r', 'htps', '-l', `Workday — ${host}`, '-j', 'Made by career-ops local/workday-password.mjs', '-w', generatePassword()]);
  return res.status === 0 && copyPassword(host);
}

export function clearClipboard() { toClipboard(''); }

if (isMainModule(import.meta.url)) {
  const [cmd, target] = process.argv.slice(2);
  if (!['new', 'copy', 'has', 'reset'].includes(cmd) || !target) {
    console.error('Usage: node local/workday-password.mjs new|copy|has|reset <workday-url-or-host>');
    process.exit(2);
  }
  if (cmd === 'has') process.exit(hasPassword(target) ? 0 : 1);
  if (cmd === 'copy') {
    const ok = copyPassword(target);
    console.log(ok ? `Copied the ${hostOf(target)} password. Paste it with Cmd+V.` : `No saved password for ${hostOf(target)}.`);
    process.exit(ok ? 0 : 1);
  }
  if (cmd === 'reset') {
    const ok = resetPassword(target);
    console.log(ok ? `Made a new password for ${hostOf(target)}, replaced the saved one, and copied it. Paste it as your new password with Cmd+V.` : 'Could not save or copy the new password.');
    process.exit(ok ? 0 : 1);
  }
  const result = newPassword(target);
  console.log({ created: `Saved a new password for ${hostOf(target)} and copied it. Paste it with Cmd+V.`, existing: `A password for ${hostOf(target)} was already saved; copied it. Paste it with Cmd+V.`, failed: 'Could not save or copy the password.' }[result]);
  process.exit(result === 'failed' ? 1 : 0);
}
