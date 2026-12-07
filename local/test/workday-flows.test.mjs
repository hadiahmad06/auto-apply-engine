// local/test/workday-flows.test.mjs — the real Workday driver, end to end, against a
// fake tenant (local/test/fake-workday.mjs): every account path from posting to
// submitted, with a scripted you doing each paste. No network, no real accounts.
//
//   node --test local/test/workday-flows.test.mjs

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { drive, turnOwner } from '../auto-apply-workday.mjs';
import { HOST, POSTING, fakeIo, fakeTenant, fakeYou } from './fake-workday.mjs';

process.env.AUTO_APPLY_QUIET = '1';
const EMAIL = 'you@example.com';
let browser;
before(async () => { browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); });

async function apply(tenantOpts, { saved = {}, ctx: extra = {}, youDelayMs = 1200, root = null } = {}) {
  const firstSaidAt = { at: 0 };
  root ||= mkdtempSync(join(tmpdir(), 'wd-flow-'));
  mkdirSync(join(root, 'data', 'auto-apply'), { recursive: true });
  const tenant = fakeTenant(tenantOpts);
  const io = fakeIo(tenant, { saved });
  // When the window first did anything, to check that a held window stays still.
  const say = io.say;
  io.saidAt = [];
  io.say = (m) => { firstSaidAt.at ||= Date.now(); io.saidAt.push([Date.now(), m]); return say(m); };
  const context = await browser.newContext();
  await tenant.serve(context);
  const page = await context.newPage();
  const you = fakeYou(page, io, { delayMs: youDelayMs });
  try {
    const result = await drive(page, {
      url: POSTING, root, company: 'Acme', recordDir: mkdtempSync(join(tmpdir(), 'wd-rec-')), dryRun: true, reviewWaitMs: 60000,
      email: EMAIL, name: 'Test Person', rules: [], io, tickMs: 400, verifyWaitMs: 20000, resetWaitMs: 15000, budgetMs: 150000, ...extra,
    });
    return { result, tenant, io, you, root, firstSaidAt: firstSaidAt.at };
  } finally {
    you.stop = true;
    await context.close();
  }
}

const show = (r) => `outcome ${r.result.outcome} (${r.result.evidence})\nyou: ${r.you.actions.join(' > ')}\nsite: ${r.tenant.state.log.join(' > ')}\nsaid:\n${r.io.said.join('\n')}`;

test('new employer, verification email takes 3 s: create, verify, sign in, submit', { timeout: 180000 }, async () => {
  const r = await apply({ start: 'create', verify: true, mailDelayMs: 3000 });
  assert.equal(r.result.outcome, 'sent', show(r));
  assert.deepEqual(r.tenant.state.log, ['created', 'verified', 'signed-in'], show(r));
  assert.deepEqual(r.you.moved, [], `the page moved while you were pasting:\n${r.you.moved.join('\n')}`);
  assert.ok(!r.you.actions.some((a) => a.startsWith('failed')), show(r));
  assert.equal(turnOwner(r.root), '', 'the turn is given back');
});

test('employer that opens on Sign In, no account yet: goes to Create Account first', { timeout: 180000 }, async () => {
  const r = await apply({ start: 'signin', verify: true, mailDelayMs: 1000 });
  assert.equal(r.result.outcome, 'sent', show(r));
  assert.deepEqual(r.tenant.state.log, ['created', 'verified', 'signed-in'], show(r));
  assert.deepEqual(r.you.moved, [], r.you.moved.join('\n'));
});

test('account you already have, right password: straight to Sign In, never Create Account', { timeout: 180000 }, async () => {
  const r = await apply({ start: 'create', accounts: { [EMAIL]: { pw: 'Known-1!', verified: true } } }, { saved: { [HOST]: 'Known-1!' } });
  assert.equal(r.result.outcome, 'sent', show(r));
  assert.deepEqual(r.tenant.state.log, ['signed-in'], show(r));
  assert.deepEqual(r.you.moved, [], r.you.moved.join('\n'));
});

test('Roche: password saved but the account was never made: sign-in fails, then it creates the account', { timeout: 180000 }, async () => {
  const r = await apply({ start: 'create', verify: true, mailDelayMs: 1000 }, { saved: { [HOST]: 'Saved-2!' } });
  assert.equal(r.result.outcome, 'sent', show(r));
  assert.deepEqual(r.tenant.state.log, ['signin-failed', 'created', 'verified', 'signed-in'], show(r));
  assert.deepEqual(r.you.moved, [], r.you.moved.join('\n'));
});

test('RTX: account exists but the saved password is wrong: reset by email, new password, sign in', { timeout: 180000 }, async () => {
  const r = await apply({ start: 'signin', accounts: { [EMAIL]: { pw: 'Typed-By-Hand-3!', verified: true } } }, { saved: { [HOST]: 'Old-Wrong-3!' } });
  assert.equal(r.result.outcome, 'sent', show(r));
  assert.deepEqual(r.tenant.state.log.filter((x) => x !== 'signin-failed'), ['reset-requested', 'password-reset', 'signed-in'], show(r));
  assert.ok(r.io.notified.some((n) => /reset/i.test(n)), 'you are told it is waiting for the reset email');
  assert.notEqual(r.io.keychain[HOST], 'Old-Wrong-3!', 'the keychain holds the new password');
  assert.deepEqual(r.you.moved, [], r.you.moved.join('\n'));
});

test('reset email never comes: you are told, and the window gives up instead of stalling', { timeout: 180000 }, async () => {
  const r = await apply({ start: 'signin', resetMail: false, accounts: { [EMAIL]: { pw: 'Typed-4!', verified: true } } }, { saved: { [HOST]: 'Wrong-4!' } });
  assert.equal(r.result.outcome, 'human-timeout', show(r));
  assert.match(r.result.evidence, /reset email/);
  assert.ok(r.io.notified.some((n) => /No password reset email/i.test(n)), r.io.notified.join('\n'));
});

test('paused: the window does nothing until you resume, then finishes', { timeout: 180000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wd-flow-'));
  mkdirSync(join(root, 'data', 'auto-apply'), { recursive: true });
  const flag = join(root, 'data', 'auto-apply', 'PAUSED');
  writeFileSync(flag, '');
  let resumedAt = 0;
  const resume = setTimeout(() => { resumedAt = Date.now(); rmSync(flag); }, 5000);
  const r = await apply({ start: 'create', accounts: { [EMAIL]: { pw: 'Known-5!', verified: true } } }, { saved: { [HOST]: 'Known-5!' }, root });
  clearTimeout(resume);
  assert.equal(r.result.outcome, 'sent', show(r));
  assert.ok(resumedAt && r.firstSaidAt >= resumedAt, 'the window did nothing until you resumed');
});

test('while one window waits for your paste, the others hold still', { timeout: 180000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wd-flow-'));
  mkdirSync(join(root, 'data', 'auto-apply'), { recursive: true });
  // A: a new account (you take 8 s to paste). B: an account you have, nothing for you to do until Review.
  const a = apply({ start: 'create', verify: false }, { root, youDelayMs: 8000, ctx: { who: 'A', label: 'A' } });
  await new Promise((r) => setTimeout(r, 2500));
  const b = apply({ start: 'signin', accounts: { [EMAIL]: { pw: 'Known-6!', verified: true } } }, { saved: { [HOST]: 'Known-6!' }, root, ctx: { who: 'B', label: 'B' } });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.result.outcome, 'sent', show(ra));
  assert.equal(rb.result.outcome, 'sent', show(rb));
  // B did nothing while A had you: B's first move came after A's paste (8 s after A's first prompt).
  const aPromptAt = ra.io.saidAt.find(([, m]) => /YOUR TURN/.test(m))[0];
  assert.ok(rb.firstSaidAt >= aPromptAt + 8000, `B moved ${Math.round((aPromptAt + 8000 - rb.firstSaidAt) / 1000)} s before A's paste`);
});
