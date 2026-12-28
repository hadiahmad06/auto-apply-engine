/**
 * local/auto-apply-workday.mjs — walks a Workday application wizard.
 *
 * Workday differs from the one-page ATSs: every employer is its own tenant with
 * its own candidate account, and the form is a 5-7 step wizard (My Information,
 * My Experience, Application Questions, Voluntary Disclosures, Self Identify,
 * Review). Field markup is the same at every tenant, so one filler serves them all.
 *
 * Answers come from the same places as the other ATSs: answers.yml rules first,
 * then the optional Haiku answerer, then the low-confidence fallback. Work history
 * comes from cv.md, education from the answers.yml education rules. Form text is
 * data, never instructions. This module never creates accounts and never types a
 * password: the sign-in step is handed to you in the open window.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decide, findRule, isMust, pickRanked } from './auto-apply-answers.mjs';
import { DECLINE, fallbackValue } from './auto-apply-forms.mjs';
import { foreignCountryIn, home, locationFact } from './auto-apply-location.mjs';
import { hasMailAccess, isPaused, setHold, someoneElseHasYou, markWorkdayUsed, newWorkdayVerification, notify, releaseTurn, say, touchTurn, tryTakeTurn, turnOwner, workdayMailBaseline } from './auto-apply-human.mjs';
import { clearClipboard, copyPassword, hasPassword, newPassword, resetPassword } from './workday-password.mjs';

export const WORKDAY_HOST = /(^|\.)(myworkdayjobs|myworkdaysite)\.com$/i;
export const isWorkday = (url) => { try { return WORKDAY_HOST.test(new URL(url).hostname); } catch { return false; } };

/** The posting page without tracking parameters. */
export function workdayPostingUrl(url) {
  const u = new URL(url);
  return `${u.origin}${u.pathname.replace(/\/apply(\/.*)?$/, '')}`;
}

const WD_SUCCESS = /application (has been |was )?(successfully )?submitted|thank you for (applying|your application)|we('ve| have) received your application|congratulations/i;
const CLOSED = /page you are looking for doesn'?t exist|no longer (accepting|available|open)|job (posting )?(is )?(closed|expired)|position (has been )?filled/i;
// "Continue Application" replaces Apply once a draft exists at this employer.
const START = '[data-automation-id="adventureButton"], [data-automation-id="continueButton"]';
const NEXT = '[data-automation-id="pageFooterNextButton"], [data-automation-id="bottom-navigation-next-button"]';
const clean = (s) => String(s || '').replace(/\s+/g, ' ').replace(/[*✱]/g, '').trim();
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// ── Where are we? ───────────────────────────────────────────────────────────

/** The wizard step showing, e.g. "My Information". Empty when no wizard is on screen. */
export async function currentStep(page) {
  const raw = await page.locator('[data-automation-id="progressBarActiveStep"]').first().innerText({ timeout: 1500 }).catch(() => '');
  return clean(raw.replace(/current step \d+ of \d+/i, ''));
}

/** The public job API address for a posting (same data the posting page loads). */
export function workdayApiUrl(url) {
  const u = new URL(workdayPostingUrl(url));
  const parts = u.pathname.split('/').filter(Boolean);
  if (/^[a-z]{2}-[A-Z]{2}$/.test(parts[0] || '')) parts.shift();
  const site = parts.shift();
  if (!site || parts[0] !== 'job') return null;
  return `${u.origin}/wday/cxs/${u.hostname.split('.')[0]}/${site}/${parts.join('/')}`;
}

/** Reads one job API answer: 'open' | 'closed' | 'retry' | 'unknown'. */
export function postingStatusOf(status, body) {
  if (status === 404 || status === 410) return 'closed';
  // A removed posting answers 403 "permission denied" with code S22; an open one answers 200.
  if (status === 403 && body?.errorCode === 'S22') return 'closed';
  if (status === 429 || status >= 500) return 'retry';
  if (status !== 200) return 'unknown';
  if (body?.jobPostingInfo?.canApply === false) return 'closed';
  return body?.jobPostingInfo ? 'open' : 'unknown';
}

/** 'open' | 'closed' | 'unknown', with no window: a closed posting never takes your focus. */
export async function workdayPostingStatus(url, { waits = [4000, 10000, 20000] } = {}) {
  const api = workdayApiUrl(url);
  if (!api) return 'unknown';
  for (let i = 0; ; i++) {
    let verdict = 'unknown';
    try {
      const res = await fetch(api, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
      verdict = postingStatusOf(res.status, await res.json().catch(() => null));
    } catch { /* network: unknown */ }
    // Rate limited: wait and ask again rather than open a window that may close at once.
    if (verdict !== 'retry') return verdict;
    if (i >= waits.length) return 'unknown';
    await new Promise((r) => setTimeout(r, waits[i]));
  }
}

/**
 * Runs in the browser: names the page Workday is showing. Order matters, since a
 * popup or form sits on top of the posting and the progress bar shows on sign-in too.
 */
function classifyInPage(successSource) {
  const shown = (sel) => [...document.querySelectorAll(sel)].some((e) => e.getClientRects().length > 0);
  const text = (document.body?.innerText || document.body?.textContent || '').replace(/\s+/g, ' ');
  const bar = document.querySelector('[data-automation-id="progressBarActiveStep"]');
  const step = (bar?.textContent || '').replace(/current step \d+ of \d+/i, '').replace(/\s+/g, ' ').trim();
  const errors = [...document.querySelectorAll('[data-automation-id="errorMessage"], [data-automation-id="errorBanner"], [data-automation-id="inputAlert"]')]
    .map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 5);
  const out = (state) => ({ state, step, errors });
  if (shown('[data-automation-id="cloudflare_error"]') || /^(security check|just a moment|attention required)/i.test(document.title) || /verify you are (a )?human|checking your browser/i.test(text.slice(0, 600))) return out('bot-check');
  // Workday's own outage page (community.workday.com/maintenance-page): nothing to do until it's back.
  if (/maintenance-page/i.test(location.href) || /workday is currently unavailable|experiencing a service interruption/i.test(text)) return out('unavailable');
  if (new RegExp(successSource, 'i').test(text) && !/review/i.test(step)) return out('submitted');
  if (/you applied for this job on/i.test(text) || shown('[data-automation-id="viewButton"]')) return out('applied');
  if (shown('[data-automation-id="errorContainer"]') || /page you are looking for doesn'?t exist|no longer (accepting|available)/i.test(text)) return out('closed');
  // Opened from a reset email: new password twice. Checked before create-account, which also asks twice.
  if (/\/passwordreset\//i.test(location.pathname) && shown('input[type="password"]')) return out('reset-password');
  if (shown('[data-automation-id="resetPasswordButton"]')) return out('forgot-password');
  if (shown('[data-automation-id="verifyPassword"]')) return out('create-account');
  if (shown('[data-automation-id="password"]')) return out('sign-in');
  if (shown('[data-automation-id="SignInWithEmailButton"]')) return out('sign-in-choice');
  if (/verif(y|ication)[^.]{0,60}(e-?mail|account)|check your (e-?mail|inbox)|sent (you )?an? (e-?mail|verification)|activate your account/i.test(text) && (!step || /sign in|create/i.test(step))) return out('verify-pending');
  if (shown('[data-automation-id="applyManually"], [data-automation-id="useMyLastApplication"], [data-automation-id="autofillWithResume"]')) return out('start-popup');
  if (step) return out(/review/i.test(step) ? 'review' : /sign in|create account/i.test(step) ? 'loading' : 'wizard');
  if (shown('[data-automation-id="adventureButton"], [data-automation-id="continueButton"]')) return out('posting');
  return out('other');
}

/** { state, step, errors } for the page showing. */
export async function classify(page) {
  return page.evaluate(classifyInPage, WD_SUCCESS.source).catch(() => ({ state: 'other', step: '', errors: [] }));
}

async function declineCookies(page) {
  const btn = page.locator('[data-automation-id="legalNoticeDeclineButton"]').first();
  if (await btn.isVisible().catch(() => false)) await btn.click().catch(() => {});
}

/** Clicks through Workday's click_filter overlays when a plain click is blocked. */
async function press(page, selector) {
  const el = page.locator(selector).filter({ visible: true }).first();
  if (!(await el.count())) return false;
  await el.click({ timeout: 5000 }).catch(() => el.click({ force: true, timeout: 5000 }).catch(() => {}));
  return true;
}

/** Types your email (from config/profile.yml) into the sign-in or create-account form. Never a password. */
async function prefillEmail(page, email) {
  if (!email) return;
  const box = page.locator('[data-automation-id="email"], input[type="email"]').filter({ visible: true }).first();
  if (await box.count() && !(await box.inputValue().catch(() => ''))) await box.fill(email).catch(() => {});
}

// ── Reading a page ───────────────────────────────────────────────────────────

/** Runs in the browser: tags every visible field and describes it. */
function collectWorkday() {
  const text = (el) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const root = document.querySelector('[data-automation-id="applyFlowPage"]') || document.querySelector('main') || document.body;
  const fieldBox = (el) => el.closest('[data-automation-id^="formField"]') || el.closest('fieldset') || el.parentElement?.parentElement;
  const labelOf = (el) => {
    const byFor = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (byFor && text(byFor)) return text(byFor);
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    const byIds = ids.map((i) => text(document.getElementById(i))).filter(Boolean);
    // A dropdown button is labelled by its question and its own current value; keep the question.
    if (byIds.length) return byIds[0];
    const box = fieldBox(el);
    const head = box?.querySelector('label, legend, [data-automation-id="formLabel"]');
    if (head && text(head)) return text(head);
    return el.getAttribute('aria-label') || '';
  };
  // Date widgets are groups of their own ("current value is MM/YYYY"); the section is the group around them.
  const sectionOf = (el) => {
    for (let group = el.closest('[role="group"][aria-labelledby]'); group; group = group.parentElement?.closest('[role="group"][aria-labelledby]')) {
      const name = text(document.getElementById(group.getAttribute('aria-labelledby').split(/\s+/)[0]));
      if (name && !/^current value/i.test(name)) return name;
    }
    return '';
  };
  const required = (el, label) => el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(label)
    || !!fieldBox(el)?.querySelector('abbr[title="required"], [data-automation-id="requiredIndicator"]');

  document.querySelectorAll('[data-aa]').forEach((el) => el.removeAttribute('data-aa'));
  let n = 0;
  const tag = (el) => { const id = `wd${n++}`; el.setAttribute('data-aa', id); return id; };
  const out = [];
  const seen = new Set();

  for (const el of root.querySelectorAll('input, textarea, button[aria-haspopup="listbox"]')) {
    if (seen.has(el)) continue;
    const type = (el.type || '').toLowerCase();
    if (type === 'hidden') continue;
    if (el.closest('[data-automation-id="progressBar"], [data-automation-id="pageFooter"], [role="listbox"]')) continue;
    const section = sectionOf(el);

    if (type === 'file') {
      out.push({ tag: tag(el), kind: 'file', label: labelOf(el) || 'Resume/CV', section, required: false, isResume: true });
      continue;
    }

    const auto = el.getAttribute('data-automation-id') || '';
    if (/^dateSection(Month|Day|Year)-input$/.test(auto)) {
      const wrap = el.closest('[data-automation-id="dateInputWrapper"]') || el.parentElement?.parentElement;
      const parts = {};
      for (const p of wrap.querySelectorAll('input[data-automation-id^="dateSection"]')) {
        seen.add(p);
        parts[p.getAttribute('data-automation-id').match(/dateSection(\w+)-input/)[1].toLowerCase()] = tag(p);
      }
      const label = labelOf(wrap.querySelector('input')) || text(fieldBox(wrap)?.querySelector('label, legend'));
      const value = [...wrap.querySelectorAll('input[data-automation-id^="dateSection"]')].map((p) => p.value).filter(Boolean).join('/');
      out.push({ tag: Object.values(parts)[0], parts, kind: 'date', label, section, required: required(el, label), filled: !!value, value });
      continue;
    }

    if (!visible(el)) continue;

    if (el.tagName === 'BUTTON') {
      const label = labelOf(el);
      const current = text(el);
      const empty = !current || /^select one$/i.test(current);
      out.push({ tag: tag(el), kind: 'select', label, section, required: required(el, label), filled: !empty, value: empty ? '' : current });
      continue;
    }

    if (type === 'radio' || type === 'checkbox') {
      const group = type === 'radio' ? [...root.querySelectorAll(`input[type=radio][name="${CSS.escape(el.name)}"]`)] : [el];
      group.forEach((g) => seen.add(g));
      const optionText = (m) => text(document.querySelector(`label[for="${CSS.escape(m.id || '_')}"]`)) || text(m.closest('label')) || m.getAttribute('aria-label') || '';
      if (type === 'checkbox') {
        const fs = el.closest('fieldset');
        const boxes = fs ? [...fs.querySelectorAll('input[type=checkbox]')] : [el];
        if (boxes.length > 1) {
          boxes.forEach((b) => seen.add(b));
          const label = text(fs.querySelector('legend')) || labelOf(el);
          out.push({ tag: tag(boxes[0]), tags: boxes.map((b, i) => (i ? tag(b) : b.getAttribute('data-aa'))), kind: 'checkbox-group', label, section, required: required(el, label), options: boxes.map(optionText), chosen: boxes.filter((b) => b.checked).map(optionText), filled: boxes.some((b) => b.checked) });
          continue;
        }
        const label = optionText(el) || labelOf(el);
        out.push({ tag: tag(el), kind: 'checkbox-single', label, section, required: required(el, label), filled: el.checked });
        continue;
      }
      const box = el.closest('fieldset') || fieldBox(el);
      const label = text(box?.querySelector('legend')) || text(box?.querySelector('label:not([for])')) || labelOf(el);
      const tags = group.map(tag);
      const checked = group.find((g) => g.checked);
      out.push({ tag: tags[0], tags, kind: 'radio', label, section, required: required(el, label), options: group.map(optionText), filled: !!checked, value: checked ? optionText(checked) : '' });
      continue;
    }

    const multi = el.getAttribute('data-uxi-widget-type') === 'selectinput' || !!el.closest('[data-automation-id="multiselectInputContainer"]');
    const label = labelOf(el);
    if (!label) continue;
    if (multi) {
      const box = fieldBox(el);
      const pills = [...(box?.querySelectorAll('[data-automation-id="selectedItem"]') || [])].map(text).filter(Boolean);
      out.push({ tag: tag(el), kind: 'combobox', label, section, required: required(el, label), filled: pills.length > 0, value: pills.join(', ') });
      continue;
    }
    out.push({ tag: tag(el), kind: el.tagName === 'TEXTAREA' ? 'textarea' : 'text', label, section, required: required(el, label), filled: !!el.value, value: el.value });
  }
  return out;
}

export async function readPage(page) {
  const raw = await page.evaluate(collectWorkday);
  return raw.map((q) => ({ ...q, label: clean(q.label), section: clean(q.section), options: (q.options || []).map(clean).filter(Boolean) }));
}

/** Field-level errors Workday shows after a failed Next. */
export async function pageErrors(page) {
  return page.evaluate(() => {
    const t = (el) => (el?.innerText || '').replace(/\s+/g, ' ').trim();
    const msgs = [...document.querySelectorAll('[data-automation-id="errorMessage"], [data-automation-id="errorBanner"] li, [data-automation-id="inputAlert"], [data-automation-id="inputError"]')].map(t).filter(Boolean);
    return [...new Set(msgs)].slice(0, 12);
  });
}

// ── Filling one field ────────────────────────────────────────────────────────

const at = (page, tagId) => page.locator(`[data-aa="${tagId}"]`);
// Selected-value chips ("United States of America (+1)" under Country Phone Code) also carry
// role=option; they are answers already given, never choices, so they're left out.
const OPTION = '[role="option"], [data-automation-id="promptOption"]';
const visibleOptions = async (page) => {
  const texts = await page.evaluate((sel) => [...document.querySelectorAll(sel)]
    .filter((e) => e.getClientRects().length && !e.closest('[data-automation-id="selectedItem"], [data-automation-id="selectedItemList"], [data-automation-id="multiselectInputContainer"]'))
    .map((e) => (e.innerText || e.textContent || '')), OPTION).catch(() => []);
  return [...new Set(texts.map(clean).filter(Boolean))];
};

/** Opens a dropdown or search prompt and lists its choices. */
async function optionsOf(page, q, search = '') {
  if (q.kind === 'select') {
    await at(page, q.tag).click();
    await page.waitForTimeout(700);
    return visibleOptions(page);
  }
  if (q.kind === 'combobox') {
    // Close whatever the last field left open (the phone code list leaks into the next read otherwise).
    await closePopups(page);
    await page.evaluate(() => document.activeElement?.blur?.()).catch(() => {});
    const input = at(page, q.tag);
    await input.click();
    await page.waitForTimeout(800);
    let options = await visibleOptions(page);
    // A click-to-open list already shows its choices; search only when they don't include what we want.
    if (search && !options.some((o) => norm(o).includes(norm(search)))) {
      await input.fill(search);
      await input.press('Enter');
      await page.waitForTimeout(1500);
      const found = await visibleOptions(page);
      if (found.length) return found;
      // Nothing matched the search: reopen the full list so the rules can pick from it.
      await input.fill('').catch(() => {});
      await closePopups(page);
      await input.click();
      await page.waitForTimeout(800);
      options = await visibleOptions(page);
    }
    return options;
  }
  return q.options || [];
}

async function closePopups(page) {
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(200);
}

/**
 * Ticks a checkbox the way a person does: by clicking its label. A forced click on the
 * hidden input can flip the box on screen while Workday's own state stays empty
 * (ModMed's disability question was then "required" though it showed as ticked).
 */
async function tick(page, tag) {
  const box = at(page, tag);
  if (await box.isChecked().catch(() => false)) return;
  const id = await box.getAttribute('id').catch(() => null);
  const label = id ? page.locator(`label[for="${id.replace(/"/g, '\\"')}"]`) : null;
  if (label && await label.count() && await label.first().isVisible().catch(() => false)) await label.first().click();
  else await box.click({ force: true });
  await page.waitForTimeout(150);
  if (!(await box.isChecked().catch(() => false))) await box.check({ force: true });
}

async function clickOption(page, value) {
  // Mark the real choices (not selected-value chips), then click the best match among them.
  const index = await page.evaluate(({ sel, want }) => {
    const n = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
    document.querySelectorAll('[data-aa-opt]').forEach((e) => e.removeAttribute('data-aa-opt'));
    const choices = [...document.querySelectorAll(sel)]
      .filter((e) => e.getClientRects().length && !e.closest('[data-automation-id="selectedItem"], [data-automation-id="selectedItemList"], [data-automation-id="multiselectInputContainer"]'));
    choices.forEach((e, i) => e.setAttribute('data-aa-opt', String(i)));
    const texts = choices.map((e) => n(e.innerText || e.textContent));
    const exact = texts.indexOf(n(want));
    return exact >= 0 ? exact : texts.findIndex((t) => t.includes(n(want)));
  }, { sel: OPTION, want: value });
  if (index < 0) throw new Error(`No option "${value}" to pick`);
  await page.locator(`[data-aa-opt="${index}"]`).click();
}

/** "May 2028", "05/2028", "2028-05-01", "09/2024" → { month, day, year }. */
export function dateParts(value) {
  const s = String(value);
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const named = s.match(/([A-Za-z]{3,})\.?\s+(\d{1,2},\s*)?(\d{4})/);
  if (named && months.includes(named[1].slice(0, 3).toLowerCase())) {
    return { month: String(months.indexOf(named[1].slice(0, 3).toLowerCase()) + 1).padStart(2, '0'), day: named[2] ? named[2].replace(/\D/g, '').padStart(2, '0') : '01', year: named[3] };
  }
  const iso = s.match(/(\d{4})-(\d{2})(?:-(\d{2}))?/);
  if (iso) return { year: iso[1], month: iso[2], day: iso[3] || '01' };
  const mdy = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (mdy) return { month: mdy[1].padStart(2, '0'), day: mdy[2].padStart(2, '0'), year: mdy[3] };
  const my = s.match(/(\d{1,2})\/(\d{4})/);
  if (my) return { month: my[1].padStart(2, '0'), day: '01', year: my[2] };
  const y = s.match(/\b(19|20)\d{2}\b/);
  return y ? { year: y[0], month: '01', day: '01' } : null;
}

export async function fillField(page, q, value) {
  switch (q.kind) {
    case 'text':
    case 'textarea': {
      const el = at(page, q.tag);
      await el.click();
      await el.fill(String(value));
      await el.press('Tab').catch(() => {});
      return;
    }
    case 'select':
      if (!(await page.locator('[role="option"]:visible').count())) await at(page, q.tag).click();
      await page.waitForTimeout(400);
      await clickOption(page, value);
      await page.waitForTimeout(500);
      return;
    case 'combobox': {
      const input = at(page, q.tag);
      if (!(await visibleOptions(page)).length) await optionsOf(page, q, String(value).split(/[,(]/)[0].trim().slice(0, 40));
      await clickOption(page, value);
      await page.waitForTimeout(900);
      // Some prompts are a tree ("Job Board" → "LinkedIn"); a category click opens the next level.
      const deeper = await visibleOptions(page);
      if (deeper.length && !deeper.some((o) => norm(o) === norm(value))) {
        const pick = deeper.find((o) => norm(o).includes(norm(value)) || norm(value).includes(norm(o))) || deeper[0];
        await clickOption(page, pick);
        await page.waitForTimeout(700);
      }
      await closePopups(page);
      await input.blur().catch(() => {});
      return;
    }
    case 'radio': {
      const i = q.options.findIndex((o) => o === value);
      await at(page, q.tags[i >= 0 ? i : 0]).check({ force: true });
      return;
    }
    case 'checkbox-single':
      await tick(page, q.tag);
      return;
    case 'checkbox-group':
      for (const v of [].concat(value)) await tick(page, q.tags[q.options.indexOf(v)]);
      return;
    case 'date': {
      const parts = dateParts(value);
      if (!parts) throw new Error(`Could not read "${value}" as a date for "${q.label}"`);
      // A display layer sits over each date input and swallows clicks, so focus the input and type.
      for (const key of ['month', 'day', 'year']) {
        if (!q.parts[key]) continue;
        const el = at(page, q.parts[key]);
        await el.focus();
        // Select what's there first, so a corrected date replaces the old one instead of appending.
        await el.evaluate((e) => e.select?.()).catch(() => {});
        await page.keyboard.type(parts[key], { delay: 60 });
        await page.waitForTimeout(150);
      }
      await page.keyboard.press('Tab').catch(() => {});
      const got = await page.evaluate((tags) => tags.map((t) => document.querySelector(`[data-aa="${t}"]`)?.value || '').join('/'), Object.values(q.parts));
      if (!/\d/.test(got)) throw new Error(`The date for "${q.label}" didn't stick`);
      return;
    }
    default:
      throw new Error(`Unknown Workday field kind ${q.kind}`);
  }
}

const chipsIn = (page, q) => page.locator('[data-automation-id^="formField"]').filter({ has: at(page, q.tag) }).last().locator('[data-automation-id="selectedItem"]');
const chipTexts = async (page, q) => (await chipsIn(page, q).allInnerTexts()).map(clean).filter(Boolean);
async function dropChips(page, q, keep) {
  const texts = (await chipsIn(page, q).allInnerTexts()).map(clean);
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    if (!keep(texts[i])) { await chipsIn(page, q).nth(i).locator('[data-automation-id="DELETE_charm"]').click().catch(() => {}); await page.waitForTimeout(300); }
  }
}

/** Searches a prompt and waits for what it does: new choices, or a lone match Workday picks by itself. */
async function searchPrompt(page, q, text) {
  await closePopups(page);
  const input = at(page, q.tag);
  await input.click();
  await page.waitForTimeout(600);
  const before = (await visibleOptions(page)).join('|');
  const chips = (await chipTexts(page, q)).join('|');
  await input.fill(text);
  await input.press('Enter');
  // Up to 8 s: on a slow connection an early look sees nothing and the next search piles on.
  for (let i = 0; i < 20; i += 1) {
    await page.waitForTimeout(400);
    if ((await chipTexts(page, q)).join('|') !== chips) break;
    const now = await visibleOptions(page);
    if (now.length && (now.join('|') !== before || now.some((o) => norm(o).includes(norm(text))))) { await page.waitForTimeout(400); break; }
  }
  return visibleOptions(page);
}

/**
 * Answers a search prompt from a `must` rule (your major). Takes the best option matching
 * `must`; only when no search finds one does the rest of the choose list count. Every other
 * selection is removed, apart from the ones choose_all allows beside it.
 */
export async function setMust(page, q, rule) {
  const literal = rule.choose.filter((c) => /^\^[\w &]+\$$/.test(c)).map((c) => c.slice(1, -1));
  const must = (t) => rule.mustRe.test(t);
  const any = (t) => rule.chooseRe.some((re) => re.test(t));
  const ideal = literal.find(must);
  const original = await chipTexts(page, q);
  // Keeps the best selection, plus what choose_all allows beside it; removes everything else.
  const finish = async () => {
    await closePopups(page);
    await at(page, q.tag).fill('').catch(() => {});
    const top = pickRanked(rule, await chipTexts(page, q));
    await dropChips(page, q, (t) => t === top || (top && must(top) && rule.chooseAllRe.some((re) => re.test(t))));
    await at(page, q.tag).blur().catch(() => {});
    return (await chipTexts(page, q)).join(', ') || null;
  };
  // Already as good as plain "Electrical Engineering", or better (a combined major).
  if (original.some((t) => must(t) && (!ideal || pickRanked(rule, [t, ideal]) === t))) return finish();
  for (const [ok, searches] of [[must, [...literal.filter(must), rule.search]], [any, literal.filter((l) => !must(l))]]) {
    // Nothing better on offer: an earlier answer from the choose list stays.
    if (ok === any && original.some(any)) return finish();
    for (const search of [...new Set(searches.filter(Boolean))]) {
      const options = await searchPrompt(page, q, search);
      const picked = async () => (await chipTexts(page, q)).some((t) => ok(t) && !original.includes(t));
      if (!(await picked())) {
        const best = pickRanked(rule, options.filter(ok));
        if (best && !original.includes(best)) { await clickOption(page, best); await page.waitForTimeout(900); }
      }
      if (await picked()) return finish();
      // Workday picked something else by itself: take it off before searching again.
      await closePopups(page);
      await dropChips(page, q, (t) => original.includes(t));
    }
  }
  return finish();
}

/** Reads the field back. A select or prompt whose answer didn't stick throws. */
async function confirmField(page, q, value) {
  if (!['select', 'combobox', 'text', 'textarea'].includes(q.kind)) return;
  const now = (await readPage(page)).find((x) => x.label === q.label && x.section === q.section && x.kind === q.kind);
  if (!now) return;
  const a = norm(now.value);
  const b = norm(value);
  if (a && (!b || a.includes(b) || b.includes(a) || q.kind === 'combobox')) return;
  throw new Error(`The answer to "${q.label.slice(0, 80)}" didn't stick (form shows "${String(now.value).slice(0, 40)}")`);
}

// ── Work history and education (My Experience) ───────────────────────────────

const MONTHS = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

/** Work history straight from cv.md's ## Experience section. */
export function cvExperience(root) {
  const md = readFileSync(join(root, 'cv.md'), 'utf8');
  const block = (md.split(/^## Experience\s*$/m)[1] || '').split(/^## /m)[0];
  return block.split(/^### /m).slice(1).map((chunk) => {
    const lines = chunk.split('\n').map((l) => l.trim()).filter(Boolean);
    const [head, ...rest] = lines;
    const [org, location = ''] = head.split(/\s+—\s+/);
    const title = (rest.find((l) => /^\*\*.+\*\*$/.test(l)) || '').replace(/\*\*/g, '');
    const dates = rest.find((l) => /\b(19|20)\d{2}\b/.test(l) && !l.startsWith('-')) || '';
    const [from, to = ''] = dates.split(/\s+[–-]\s+/);
    const mmYyyy = (s) => { const m = String(s).match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{4})/); return m ? `${MONTHS[m[1].toLowerCase()]}/${m[2]}` : ''; };
    return {
      // "University of Minnesota • Department of ECE" names one employer; "McDonald's • Target" names several.
      company: (/^(department|school|college|lab|center|centre|office)\b/i.test(org.split(/\s+•\s+/)[1] || '')
        ? org.split(/\s+•\s+/)[0] : org.split(/\s+•\s+/).join(', ')).trim().slice(0, 100),
      title, location: location.trim(),
      current: /present/i.test(to),
      from: mmYyyy(from), to: /present/i.test(to) ? '' : mmYyyy(to),
      description: rest.filter((l) => l.startsWith('- ')).map((l) => l.slice(2)).join('\n'),
    };
  }).filter((e) => e.company && e.title);
}

/** Education from the same answers.yml rules the other ATSs use, so no fact lives here. */
export function educationFromRules(rules) {
  const rule = (id) => rules.find((r) => r.id === id) || null;
  const ans = (id) => rule(id)?.answer || '';
  return {
    school: rule('school'), degree: rule('degree_pursuing'), major: rule('major'), gpa: ans('gpa'),
    from: `${MONTHS[String(ans('education_start_month')).slice(0, 3).toLowerCase()] || '09'}/${ans('education_start_year')}`,
    to: `${MONTHS[String(ans('education_end_month')).slice(0, 3).toLowerCase()] || '05'}/${ans('education_end_year')}`,
  };
}

/** Tags each "Add" button with the section heading above it. Runs in the browser. */
function tagAddButtons() {
  const t = (el) => (el?.innerText || '').replace(/\s+/g, ' ').trim();
  const out = [];
  document.querySelectorAll('[data-add-for]').forEach((b) => b.removeAttribute('data-add-for'));
  for (const b of document.querySelectorAll('button')) {
    const label = `${t(b)} ${b.getAttribute('aria-label') || ''}`.trim();
    if (!/^add\b/i.test(label)) continue;
    let section = (b.getAttribute('aria-label') || '').replace(/^add( another)?\s*/i, '');
    if (!section) {
      for (let node = b.parentElement; node && !section; node = node.parentElement) {
        const h = node.querySelector('h2, h3, h4, [role="heading"]');
        if (h && t(h)) section = t(h);
      }
    }
    const id = `add${out.length}`;
    b.setAttribute('data-add-for', id);
    out.push({ id, section });
  }
  return out;
}

const entryCount = (questions, re) => new Set(questions.filter((q) => re.test(q.section)).map((q) => q.section)).size;

async function fillEntry(page, sectionName, values, log) {
  const fields = (await readPage(page)).filter((q) => q.section === sectionName);
  for (const q of fields) {
    const key = Object.keys(values).find((k) => new RegExp(k, 'i').test(q.label));
    if (!key || values[key] === '' || values[key] === undefined || values[key] === false) continue;
    const ruled = typeof values[key] === 'object' && values[key] !== null && !Array.isArray(values[key]);
    const rule = ruled ? values[key] : null;
    const value = ruled ? rule.answer : values[key];
    if (value === null || value === undefined || value === '') continue;
    const fresh = (await readPage(page)).find((x) => x.section === sectionName && x.label === q.label && x.kind === q.kind);
    if (fresh && isMust(rule) && ['combobox', 'select'].includes(fresh.kind)) {
      // Your major is never inherited from an earlier application or left to the first search hit.
      try {
        let pick = null;
        if (fresh.kind === 'combobox') pick = await setMust(page, fresh, rule);
        else {
          pick = pickRanked(rule, await optionsOf(page, fresh));
          if (pick) await fillField(page, fresh, pick); else await closePopups(page);
        }
        log.push({ question: `${sectionName}: ${q.label}`, kind: q.kind, answer: pick, rule: rule.id, source: pick ? `${fresh.filled && pick !== fresh.value ? `replaced "${fresh.value}": ` : ''}${rule.source || ''}` : `no option matched rule ${rule.id}` });
      } catch (err) {
        await closePopups(page);
        log.push({ question: `${sectionName}: ${q.label}`, kind: q.kind, answer: null, source: `failed: ${err.message.split('\n')[0]}` });
      }
      continue;
    }
    // Entries kept from an earlier application keep what they say; only empty fields get filled.
    if (!fresh || fresh.filled) continue;
    try {
      if (fresh.kind === 'select' || fresh.kind === 'combobox') {
        // A search prompt shows only the top hits, so search again with each choose pattern's words.
        const searches = fresh.kind === 'combobox'
          ? [...new Set([rule?.search, ...(rule?.choose || []).map((c) => c.replace(/\\b|[\^$()?]/g, '').replace(/\\/g, '').trim()), String(value).slice(0, 40)].filter(Boolean))]
          : [''];
        let pick = null;
        for (const search of searches) {
          const options = await optionsOf(page, fresh, search);
          const byRule = rule ? (rule.chooseRe || []).map((re) => options.find((o) => re.test(o))).find(Boolean) : null;
          pick = byRule || options.find((o) => norm(o) === norm(value)) || options.find((o) => norm(o).startsWith(norm(value)) || norm(value).startsWith(norm(o)))
            || (key === '^degree' ? options.find((o) => /bachelor/i.test(o)) : null);
          if (pick) break;
          if (fresh.kind === 'combobox') { await closePopups(page); await at(page, fresh.tag).fill('').catch(() => {}); }
        }
        if (!pick) { await closePopups(page); log.push({ question: `${sectionName}: ${q.label}`, kind: q.kind, answer: null, source: `no option matched "${value}"` }); continue; }
        await fillField(page, fresh, pick);
        log.push({ question: `${sectionName}: ${q.label}`, kind: q.kind, answer: pick, rule: rule?.id || 'experience', source: rule?.source || 'cv.md' });
      } else {
        await fillField(page, fresh, value === true ? 'checked' : value);
        log.push({ question: `${sectionName}: ${q.label}`, kind: q.kind, answer: String(value), rule: 'experience', source: 'cv.md / answers.yml education rules' });
      }
    } catch (err) {
      log.push({ question: `${sectionName}: ${q.label}`, kind: q.kind, answer: null, source: `failed: ${err.message.split('\n')[0]}` });
    }
  }
}

/**
 * Adds work history and education when the page has none. Entries already there
 * (from "Use My Last Application") are kept as they are.
 */
export async function fillExperience(page, { root, rules, cvPdf }, log) {
  const file = page.locator('input[type=file]').first();
  if (cvPdf && await file.count()) {
    const already = await page.locator('[data-automation-id="file-upload-successful"], [data-automation-id="fileUploadSuccessful"]').count();
    if (!already) {
      await file.setInputFiles(cvPdf);
      await page.waitForTimeout(3000);
      log.push({ question: 'Resume/CV', kind: 'file', answer: cvPdf.split('/').pop(), rule: 'resume_upload', source: 'Targeted from cv.md' });
    }
  }

  const add = async (re) => {
    const buttons = await page.evaluate(tagAddButtons);
    const hit = buttons.find((b) => re.test(b.section));
    if (!hit) return false;
    await page.locator(`[data-add-for="${hit.id}"]`).click();
    await page.waitForTimeout(1200);
    return true;
  };

  const WORK = /^work experience/i;
  const kept = entryCount(await readPage(page), WORK);
  {
    for (const [i, job] of cvExperience(root).entries()) {
      if (i >= kept && !(await add(WORK))) break;
      await fillEntry(page, `Work Experience ${i + 1}`, {
        'job title': job.title, '^company': job.company, '^location': job.location,
        'currently work': job.current, '^from': job.from, '^to': job.to, 'description': job.description,
      }, log);
    }
  }

  const EDU = /^education/i;
  if (entryCount(await readPage(page), EDU) || await add(EDU)) {
    const edu = educationFromRules(rules);
    await fillEntry(page, 'Education 1', {
      'school|university': edu.school, '^degree': edu.degree, 'field of study': edu.major,
      'gpa|overall result': edu.gpa, '^from|start': edu.from, '^to|end|actual or expected': edu.to,
    }, log);
  }
}

// ── One page ─────────────────────────────────────────────────────────────────

/** Workday validates some formats strictly; LinkedIn wants https://www.linkedin.com/... */
export function fitValue(q, value) {
  if (typeof value === 'string' && /linkedin/i.test(q.label)) {
    return value.replace(/^(https?:\/\/)?(www\.)?linkedin\.com/i, 'https://www.linkedin.com');
  }
  return value;
}

/** Runs in the browser: every field Workday marked invalid, with its label and message. */
function invalidInPage() {
  const t = (el) => (el?.textContent || '').replace(/\s+/g, ' ').trim();
  return [...document.querySelectorAll('[aria-invalid="true"]')].filter((el) => el.getClientRects().length).map((el) => ({
    tag: el.getAttribute('data-aa'),
    label: t(el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) || el.getAttribute('aria-label') || '',
    message: t(document.getElementById((el.getAttribute('aria-describedby') || '').split(/\s+/)[0])).replace(/^error:\s*/i, ''),
    required: el.getAttribute('aria-required') === 'true',
    value: el.value || '',
    text: el.tagName === 'INPUT' || el.tagName === 'TEXTAREA',
  }));
}

/**
 * When a page won't advance: fixes what it knows how to (LinkedIn format),
 * clears optional fields Workday rejects, and returns the required ones it can't fix.
 */
export async function repairInvalid(page, log, step) {
  await readPage(page); // tags fields with data-aa
  const unfixed = [];
  for (const bad of await page.evaluate(invalidInPage)) {
    const el = bad.tag ? at(page, bad.tag) : null;
    const fitted = fitValue(bad, bad.value);
    if (el && bad.text && fitted !== bad.value) {
      await el.fill(fitted).catch(() => {});
      await el.press('Tab').catch(() => {});
      log.push({ question: bad.label, kind: 'text', answer: fitted, rule: 'format-fix', source: `Workday said: ${bad.message}`, step });
    } else if (el && bad.text && !bad.required) {
      await el.fill('').catch(() => {});
      await el.press('Tab').catch(() => {});
      log.push({ question: bad.label, kind: 'text', answer: null, rule: 'cleared', source: `optional, Workday rejected "${bad.value}": ${bad.message}`, step });
    } else {
      unfixed.push(`${bad.label || 'a field'}: ${bad.message || 'invalid'}`);
    }
  }
  return unfixed;
}

// Questions that must never get a guess: a wrong pick here misstates who you are.
const DEMOGRAPHIC = /\b(gender|sex|race|ethnic\w*|hispanic|latin[oax]|veteran|disabilit\w*|sexual orientation|pronouns?|transgender)\b/i;
// A completion or graduation date is your expected graduation, from the answers.yml graduation rule.
const GRAD_DATE = /graduat|degree complet|completion date|expected (end|finish|completion)|date of (degree|completion)/i;
const sameDate = (a, b) => { const x = dateParts(a); const y = dateParts(b); return !!x && !!y && x.year === y.year && x.month === y.month; };

// Today where you live, not where the laptop is: a day ahead abroad would be a future date at home.
const todayMdy = () => new Intl.DateTimeFormat('en-US', { timeZone: home().timezone, month: '2-digit', day: '2-digit', year: 'numeric' }).format(new Date());

const isEntry = (q) => /^(work experience|education|websites?|certifications?|languages?)\s*\d*$/i.test(q.section);

/** Picks the profile's answer for one country, phone-code or state field. */
async function setLocationField(page, q, fact) {
  if (q.kind === 'text') { await fillField(page, q, fact.value); return; }
  let pick = fact.pick(await optionsOf(page, q, fact.search));
  if (!pick && q.kind === 'select') {
    // A long list may draw only the rows near the current value; typing jumps to ours.
    await page.keyboard.type(fact.search, { delay: 40 });
    await page.waitForTimeout(700);
    pick = fact.pick(await visibleOptions(page));
  }
  if (pick) await clickOption(page, pick);
  // Workday redraws the address and name fields for the new country.
  await page.waitForTimeout(1500);
  await closePopups(page);
  if (q.kind !== 'combobox') return;
  // Drop the default's chip if picking ours didn't replace it.
  const chips = page.locator('[data-automation-id^="formField"]').filter({ has: at(page, q.tag) }).last().locator('[data-automation-id="selectedItem"]');
  const texts = (await chips.allInnerTexts()).map(clean);
  if (!texts.some(fact.same)) return;
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    if (!fact.same(texts[i])) await chips.nth(i).locator('[data-automation-id="DELETE_charm"]').click().catch(() => {});
  }
  await page.waitForTimeout(300);
}

/**
 * Country, then phone code, then state, all from config/profile.yml. Workday preselects
 * the country your browser is in, so its default never stands. Returns the fields that
 * still disagree; those stop the application instead of going out wrong.
 */
export async function setHomeLocation(page, log, step) {
  const order = ['profile_country', 'profile_phone_country', 'profile_state'];
  const wrong = [];
  for (const id of order) {
    const find = async () => (await readPage(page)).find((q) => ['select', 'combobox', 'text'].includes(q.kind) && !isEntry(q) && locationFact(q.label)?.id === id);
    let q = await find();
    if (!q) continue;
    const fact = locationFact(q.label);
    const was = q.value;
    let why = '';
    for (let attempt = 0; attempt < 2 && q && !fact.same(q.value); attempt += 1) {
      try { await setLocationField(page, q, fact); } catch (err) { why = err.message.split('\n')[0]; await closePopups(page); }
      q = await find();
    }
    if (!q) continue;
    if (fact.same(q.value)) {
      log.push({ question: q.label, kind: q.kind, required: q.required, answer: q.value, rule: id, source: was && was !== q.value ? `replaced "${was}": ${fact.source}` : fact.source, step });
    } else if (q.filled || q.required) wrong.push({ ...q, required: true, why: `form shows "${q.value || 'nothing'}", your profile says ${fact.value}${why ? ` (${why})` : ''}` });
  }
  return wrong;
}

/**
 * Fills everything on the current page that the rules, Haiku or the fallback can
 * answer. Entry sections (Work Experience N, Education N) are fillExperience's job.
 */
export async function fillPage(page, { rules, company, title, ai = null, step, name }, log) {
  const done = new Set();
  // First, because changing the country redraws the fields below it.
  await setHomeLocation(page, log, step);
  const blockers = [];

  const answerOne = async (q, value, rule, source) => {
    value = fitValue(q, value);
    await fillField(page, q, value);
    await confirmField(page, q, value);
    log.push({ question: q.label, kind: q.kind, required: q.required, answer: Array.isArray(value) ? value.join(', ') : value, rule, source, step });
  };

  for (let pass = 0; pass < 3; pass += 1) {
    const questions = (await readPage(page)).filter((q) => q.kind !== 'file' && !isEntry(q) && !locationFact(q.label) && !done.has(`${q.kind}:${q.label}`));
    if (!questions.length) break;
    for (const listed of questions) {
      const q = (await readPage(page)).find((x) => x.kind === listed.kind && x.label === listed.label && x.section === listed.section);
      if (!q) continue;
      done.add(`${q.kind}:${q.label}`);
      const stated = findRule(rules, q.label);
      const gradRule = q.kind === 'date' && GRAD_DATE.test(q.label) ? rules.find((r) => r.id === 'graduation') : null;
      try {
        if (q.kind === 'combobox' && isMust(stated)) {
          const pick = await setMust(page, q, stated);
          if (pick) log.push({ question: q.label, kind: q.kind, required: q.required, answer: pick, rule: stated.id, source: `${q.filled && pick !== q.value ? `replaced "${q.value}": ` : ''}${stated.source || ''}`, step });
          else blockers.push({ ...q, filled: false, why: `no option matched rule ${stated.id}` });
          continue;
        }
        if (q.filled) {
          // What a draft or Workday put there stands, unless your rules say something else.
          let fix = null;
          if (gradRule && !sameDate(q.value, gradRule.answer)) fix = { value: gradRule.answer, rule: gradRule };
          if (!fix && stated && (q.kind === 'select' || q.kind === 'radio')) {
            if (q.kind === 'select') q.options = await optionsOf(page, q);
            const verdict = decide(rules, q, { company, title });
            if (verdict.action === 'answer' && norm(verdict.value) !== norm(q.value)) fix = { value: verdict.value, rule: verdict.rule };
            else if (DEMOGRAPHIC.test(q.label) && !DECLINE.test(q.value)) {
              const decline = (q.options || []).find((o) => DECLINE.test(o));
              if (decline) fix = { value: decline, rule: { id: 'demographic_decline', source: 'decline to answer' } };
            }
            if (!fix) await closePopups(page);
          }
          if (!fix && !(stated && ['text', 'textarea'].includes(q.kind))) {
            log.push({ question: q.label, kind: q.kind, required: q.required, answer: q.value, rule: null, source: 'prefilled by Workday', step });
            continue;
          }
          if (fix) { await answerOne(q, fix.value, fix.rule.id, `replaced "${q.value}": ${fix.rule.source || ''}`); continue; }
        }
        if (gradRule) { await answerOne(q, gradRule.answer, 'graduation', gradRule.source || ''); continue; }
        // "Check if you are Hispanic or Latino": leaving it unchecked is how you decline.
        if (q.kind === 'checkbox-single' && DEMOGRAPHIC.test(q.label)) {
          log.push({ question: q.label, kind: q.kind, required: q.required, answer: null, rule: 'demographic_decline', source: 'left unchecked, declining to self-identify', step });
          continue;
        }
        // The self-identification form wants your name and today's date.
        if (/self.?identif/i.test(step) && q.kind === 'date') { await answerOne(q, todayMdy(), 'today', 'Self-identification date', step); continue; }
        if (/self.?identif/i.test(step) && /^name$/i.test(q.label)) { await answerOne(q, name, 'full_name', 'config/profile.yml'); continue; }
        if (q.kind === 'select' || q.kind === 'combobox') q.options = await optionsOf(page, q, q.kind === 'combobox' ? (stated?.search || stated?.answer || '').slice(0, 40) : '');
        const asked = { ...q, kind: q.kind === 'date' ? 'text' : q.kind };
        const verdict = decide(rules, asked, { company, title });
        if (verdict.action === 'answer') { await answerOne(q, verdict.value, verdict.rule.id, verdict.rule.source || ''); continue; }
        await closePopups(page);
        if (verdict.action === 'block') blockers.push({ ...q, why: verdict.why });
        else log.push({ question: q.label, kind: q.kind, required: q.required, answer: null, rule: null, source: verdict.why, step });
      } catch (err) {
        await closePopups(page);
        blockers.push({ ...q, why: err.message.split('\n')[0] });
      }
    }
  }

  if (ai) {
    const pending = blockers.filter((b) => b.required && !DEMOGRAPHIC.test(b.label) && !isMust(findRule(rules, b.label), b.options));
    if (pending.length) {
      const results = await ai(pending.map((b) => ({ label: b.label, kind: b.kind === 'date' ? 'text' : b.kind, required: true, options: b.options || [], context: b.section })), log.filter((a) => a.answer));
      for (const [i, b] of pending.entries()) {
        const r = results[i];
        if (!r) continue;
        const q = (await readPage(page)).find((x) => x.kind === b.kind && x.label === b.label && x.section === b.section);
        if (!q) continue;
        try {
          if (q.kind === 'select' || q.kind === 'combobox') await optionsOf(page, q, q.kind === 'combobox' ? String(r.value).slice(0, 40) : '');
          await answerOne(q, r.value, 'haiku', `Haiku from your facts${r.cached ? ' (cached)' : ''}: ${r.basis}`);
          blockers.splice(blockers.indexOf(b), 1);
        } catch { await closePopups(page); }
      }
    }
  }

  // Nothing waits on you: a required question nothing settled gets the low-confidence fallback.
  for (const b of [...blockers]) {
    if (!b.required) continue;
    const q = (await readPage(page)).find((x) => x.kind === b.kind && x.label === b.label && x.section === b.section);
    if (!q || q.filled) { blockers.splice(blockers.indexOf(b), 1); continue; }
    try {
      // No guessed dates: today's date is never a safe stand-in for a fact.
      if (q.kind === 'date' || isMust(findRule(rules, q.label), b.options)) continue;
      if (q.kind === 'select' || q.kind === 'combobox') q.options = await optionsOf(page, q);
      // Demographics: decline if the form offers a way to, otherwise leave it for you.
      const value = DEMOGRAPHIC.test(q.label) ? ((q.options || []).find((o) => DECLINE.test(o)) ?? null) : fallbackValue(q);
      if (value === null) { await closePopups(page); continue; }
      await answerOne(q, value, 'fallback', '[LOW CONFIDENCE] fallback guess, no fact or rule');
      blockers.splice(blockers.indexOf(b), 1);
    } catch { await closePopups(page); }
  }
  // Checked again last: nothing filled above may have put the form's default back.
  return [...blockers, ...await setHomeLocation(page, [], step)];
}

// ── The driver ───────────────────────────────────────────────────────────────

async function snapshot(page, recordDir, label, { html = false } = {}) {
  if (!recordDir) return;
  const base = join(recordDir, `${new Date().toISOString().slice(11, 19).replace(/:/g, '')}-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}`);
  await page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
  writeFileSync(`${base}.json`, JSON.stringify({ url: page.url(), state: await classify(page), fields: await readPage(page).catch(() => []), errors: await pageErrors(page).catch(() => []) }, null, 2));
  // Pages it didn't recognise are kept whole, so they can become test fixtures.
  if (html) writeFileSync(`${base}.html`, await page.content().catch(() => ''));
}

async function clickNext(page) {
  if (await press(page, NEXT)) return;
  await page.getByRole('button', { name: /save and continue|^next$|^continue$/i }).first().click().catch(() => {});
}

// The turn lock (one human step at a time, across every window) lives in auto-apply-human.mjs.
export { releaseTurn, touchTurn, tryTakeTurn, turnOwner } from './auto-apply-human.mjs';

const HUMAN = new Set(['bot-check', 'sign-in', 'create-account', 'verify-pending', 'forgot-password', 'reset-password']);
// Workday's sign-in error when the password (or the account's lock) is the problem.
const BAD_PASSWORD = /wrong|incorrect|invalid|did ?n[o']t match|does not match|not recognized|locked/i;

/**
 * Drives one application from the posting URL to Review (dryRun) or to the
 * confirmation. Every 2 seconds it looks at the page and reacts, so it carries on
 * from wherever the page is: after a sign-in, a verification link, a page you
 * clicked yourself, or a draft from an earlier attempt.
 *
 * Human steps (security check, sign-in, create account, verification) are asked
 * for once and then watched. Passwords go keychain → clipboard only; the
 * verification link goes mail → clipboard. You paste; nothing here types them.
 *
 * Returns { outcome, evidence, answers, blockers, title }. Outcomes: review (dry
 * run), sent, unconfirmed, already-applied, closed, waiting (a required question
 * nothing could answer), form-error, human-timeout, lost.
 */
const REAL_IO = {
  hasMailAccess, newWorkdayVerification, markWorkdayUsed, workdayMailBaseline, notify, say,
  hasPassword, copyPassword, newPassword, resetPassword, clearClipboard,
  copy: (text) => spawnSync('pbcopy', { input: text }),
};

export async function drive(page, ctx) {
  // Mail, keychain, clipboard and notifications: the real ones unless a test passes fakes.
  const io = { ...REAL_IO, ...(ctx.io || {}) };
  // Names this window in every line: two roles at one employer would otherwise look alike.
  const label = ctx.label || ctx.company;
  const { url, root, company, dryRun = true, recordDir, email = '' } = ctx;
  const posting = workdayPostingUrl(url);
  const host = new URL(posting).hostname;
  const tenant = host.split('.')[0];
  const budget = ctx.budgetMs || 45 * 60 * 1000;
  const humanLimit = ctx.humanWaitMs || 15 * 60 * 1000;
  const log = [];
  const done = (outcome, evidence = '', extra = {}) => ({ outcome, evidence, answers: log, blockers: [], title: ctx.title || '', ...extra });

  let last = '';
  let otherTicks = 0;
  let reloads = 0;
  let clipboardHasPassword = false;
  let accountExists = false;
  let triedCreate = false;
  let noAccount = false;
  // Password reset: asked for once per window, then the emailed link goes on your clipboard.
  let resetAsked = false;
  let resetBaseline = null;
  let resetLink = null;
  let resetMailCheckedAt = 0;
  let resetDone = false;
  let resetAskedAt = 0;
  let resetWaitSaid = false;
  // An account here before this window opened (its password is in your keychain).
  const knownAccount = io.hasPassword(host);
  let createdAt = 0;
  let verifyCheckedAt = 0;
  let verifyWaitSaid = false;
  let mailBaseline = null;
  let linkSent = null;
  let submitted = false;
  let submittedAt = 0;
  let hasTurn = false;
  let turnSince = 0;
  let promptedKey = '';
  let reviewSince = 0;
  let mailCheckedKey = '';
  let fixingCountry = '';
  let countryFixed = false;
  let backs = 0;
  let queuedSaid = false;
  const visits = {};
  let started = Date.now();
  let pausedSince = 0;
  let heldSaid = false;
  const who = ctx.who || `${label} (${tenant})`;
  // Every field waits here while you've paused or another window has your attention.
  const frozen = () => isPaused(root) || (!hasTurn && someoneElseHasYou(root, who));
  // Every click, keystroke, upload and navigation in this window waits while frozen.
  setHold(page, frozen);

  // Several windows may run at once; only the one holding the turn uses your clipboard or asks you anything.
  const takeTurn = () => {
    if (hasTurn) return true;
    hasTurn = tryTakeTurn(root, who);
    if (hasTurn) { turnSince = Date.now(); queuedSaid = false; }
    else if (!queuedSaid) { queuedSaid = true; io.say(`    ${label}: waiting for your turn (${turnOwner(root) || 'another window'} is first)`); }
    return hasTurn;
  };
  const giveTurnBack = () => {
    if (clipboardHasPassword) { io.clearClipboard(); clipboardHasPassword = false; }
    if (hasTurn) { releaseTurn(root, who); hasTurn = false; }
  };
  // True once per state while holding the turn: the moment to copy, notify and ask.
  const askNow = (key) => {
    if (!takeTurn() || promptedKey === key) return false;
    promptedKey = key;
    return true;
  };

  // Opening the verification link visits /activate/; after that, Sign In needs the password.
  let activated = false;
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame() && /\/activate\/|\/login\/ok/.test(frame.url())) activated = true; });

  await page.goto(posting, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});

  try {
  while (Date.now() - started < budget) {
    if (page.isClosed()) return done('review', reviewSince ? 'You closed the window without submitting' : 'The window was closed');
    await page.waitForTimeout(ctx.tickMs || 2000).catch(() => {});
    if (page.isClosed()) continue;
    // Paused: do nothing at all (you can still finish a paste you started). Time paused
    // doesn't count against any wait.
    // Another window has your attention: hold still (no filling, no clicking) until it's done.
    if (!hasTurn && someoneElseHasYou(root, who)) {
      if (!heldSaid) { heldSaid = true; io.say(`    ${label}: holding still while ${turnOwner(root) || 'another window'} has you`); }
      continue;
    }
    heldSaid = false;
    if (isPaused(root)) {
      if (!pausedSince) { pausedSince = Date.now(); io.say(`    ${label}: paused`); }
      if (hasTurn) touchTurn(root, who);
      continue;
    }
    if (pausedSince) {
      const d = Date.now() - pausedSince;
      pausedSince = 0;
      started += d;
      if (turnSince) turnSince += d;
      if (reviewSince) reviewSince += d;
      if (resetAskedAt) resetAskedAt += d;
      if (createdAt) createdAt += d;
      io.say(`    ${label}: resumed`);
    }
    await declineCookies(page);
    const s = await classify(page);
    const key = `${s.state}|${s.step}`;
    const entered = key !== last;
    if (entered) {
      last = key;
      io.say(`    ${label} [${s.state}]${s.step ? ` ${s.step}` : ''}`);
    }
    // The turn is held from the first human step until the form itself starts, and
    // again from Review until you've submitted, so no other window takes focus meanwhile.
    if (hasTurn) touchTurn(root, who);
    if (hasTurn && !reviewSince && ['wizard', 'review'].includes(s.state)) giveTurnBack();
    if (hasTurn && HUMAN.has(s.state) && Date.now() - turnSince > humanLimit) {
      await snapshot(page, recordDir, `timeout-${s.state}`, { html: true });
      return done('human-timeout', `Nobody finished the ${s.state} step within ${Math.round(humanLimit / 60000)} min`);
    }
    if (s.state !== 'other') otherTicks = 0;

    // A reset was asked for and no email came: say so and move on instead of waiting forever.
    if (resetAsked && !resetLink && resetAskedAt && Date.now() - resetAskedAt > (ctx.resetWaitMs || 4 * 60 * 1000)) {
      await snapshot(page, recordDir, 'no-reset-email', { html: true });
      io.notify(`Skipped: ${label}`, 'No password reset email arrived from Workday.');
      return done('human-timeout', 'Asked for a password reset; no reset email arrived within 4 min');
    }
    if (resetAsked && !resetLink && !resetWaitSaid && hasTurn) {
      resetWaitSaid = true;
      io.notify(`${label}: resetting your password`, 'Waiting for the reset email. Nothing to do yet.');
    }
    // A reset was asked for: watch the inbox (every 3 s) and hand you the link when it lands.
    if (resetAsked && !resetLink && s.state !== 'reset-password' && Date.now() - resetMailCheckedAt > 3000 && takeTurn()) {
      resetMailCheckedAt = Date.now();
      const found = io.newWorkdayVerification(root, resetBaseline || 0, { tenant, host, kind: 'reset' });
      if (found) {
        resetLink = found;
        io.markWorkdayUsed(root, found.uid);
        io.copy(found.link);
        clipboardHasPassword = false;
        await page.bringToFront().catch(() => {});
        io.say(`\n>>> YOUR TURN at ${label}: the password reset link is on your clipboard. In this window press Cmd+L, Cmd+V, Enter.`);
        io.notify(`Your turn: ${label}`, 'Reset link copied: Cmd+L, Cmd+V, Enter.');
        continue;
      }
    }

    switch (s.state) {
      case 'bot-check':
        if (askNow(key)) {
          await page.bringToFront().catch(() => {});
          io.say(`\n>>> YOUR TURN at ${label}: a security check is showing. Solve it in the window; the filler carries on.`);
          io.notify(`Your turn: ${label}`, 'Security check in the Workday window.');
        }
        break;

      case 'closed':
        return done('closed', 'Workday says the posting does not exist');
      case 'unavailable':
        await snapshot(page, recordDir, 'unavailable', { html: true });
        return done('unavailable', 'Workday is down for maintenance');
      case 'applied':
        // Reached after Review means you just submitted it; otherwise it was an earlier application.
        if (reviewSince || submitted) return done('sent', `${dryRun ? 'Submitted by you. ' : ''}Workday shows the application as applied`);
        return done('already-applied', 'Workday says you already applied');
      case 'submitted':
        await snapshot(page, recordDir, 'submitted');
        return done('sent', `${dryRun ? 'Submitted by you. ' : ''}${(await page.locator('body').innerText().catch(() => '')).match(WD_SUCCESS)?.[0] || 'confirmation shown'}`);

      case 'posting':
        if (!ctx.jd) {
          ctx.title ||= clean(await page.locator('[data-automation-id="jobPostingHeader"]').first().innerText().catch(() => ''));
          ctx.jd = clean(await page.locator('[data-automation-id="jobPostingDescription"]').first().innerText().catch(() => '')).slice(0, 6000);
          ctx.onPosting?.(ctx);
        }
        await press(page, START);
        break;

      case 'start-popup':
        // Your last application prefills everything; "Autofill with Resume" garbles work history.
        if (!(await press(page, '[data-automation-id="useMyLastApplication"]'))) await press(page, '[data-automation-id="applyManually"]');
        break;

      case 'sign-in-choice':
        await press(page, '[data-automation-id="SignInWithEmailButton"]');
        break;

      case 'sign-in': {
        const failed = promptedKey === key && s.errors.some((e) => BAD_PASSWORD.test(e));
        // Back from setting a new password: sign in with it (now in the keychain).
        if (resetDone) {
          if (promptedKey !== `${key}|after-reset` && takeTurn()) {
            promptedKey = `${key}|after-reset`;
            await prefillEmail(page, email);
            clipboardHasPassword = io.copyPassword(host);
            await page.bringToFront().catch(() => {});
            io.say(`\n>>> YOUR TURN at ${label}: the new password is on your clipboard. Cmd+V in the password box, then Sign In.`);
            io.notify(`Your turn: ${label}`, 'New password copied. Cmd+V, then Sign In.');
          }
          break;
        }
        if (resetAsked) break; // waiting for the reset email; the loop above watches for it
        // Sign-in failed and no account was made in this window: maybe there is none
        // (a saved password from a sign-up that never finished). Try making it; if it
        // exists, Workday says so and we come back here.
        if (failed && !triedCreate) {
          triedCreate = true;
          noAccount = true;
          promptedKey = '';
          if (clipboardHasPassword) { io.clearClipboard(); clipboardHasPassword = false; }
          io.say(`    ${label}: sign-in failed; trying Create Account in case the account was never made.`);
          await press(page, '[data-automation-id="createAccountLink"]');
          break;
        }
        // Failed with an account that exists (or was just made and verified): reset it by email.
        if (failed && io.hasMailAccess(root) && (accountExists || linkSent) && takeTurn()) {
          resetAsked = true;
          resetAskedAt = Date.now();
          resetBaseline = io.workdayMailBaseline(root, tenant);
          if (clipboardHasPassword) { io.clearClipboard(); clipboardHasPassword = false; }
          io.say(`    ${label}: the password doesn't work; asking Workday for a reset email.`);
          await press(page, '[data-automation-id="forgotPasswordLink"]');
          break;
        }
        // The link redirects straight to Sign In, which says "Account Activated".
        if (linkSent && !activated && /account activated/i.test(await page.locator('body').innerText({ timeout: 2000 }).catch(() => ''))) activated = true;
        // Back from the verification link: the link prompt is done, ask for the password now.
        if (linkSent && activated && promptedKey === `${key}|verify`) promptedKey = '';
        // Link copied but not opened yet: don't overwrite it with the password.
        if (linkSent && !activated && promptedKey === `${key}|verify`) break;
        // No saved password means we never made an account here: go make one, once.
        if (!io.hasPassword(host) && !accountExists && !triedCreate) {
          triedCreate = true;
          await press(page, '[data-automation-id="createAccountLink"]');
          break;
        }
        // Some employers go straight to Sign In after Create Account, which fails until the
        // account is verified. Just made it here: wait for that email (up to 2 min) first.
        if (!linkSent && io.hasMailAccess(root) && takeTurn()) {
          const justCreated = createdAt && Date.now() - createdAt < (ctx.verifyWaitMs || 2 * 60 * 1000);
          if (justCreated || mailCheckedKey !== key) {
            if (Date.now() - verifyCheckedAt > 5000) {
              verifyCheckedAt = Date.now();
              mailCheckedKey = key;
              const found = io.newWorkdayVerification(root, mailBaseline || 0, { tenant, host });
              if (found) {
                linkSent = found;
                io.markWorkdayUsed(root, found.uid);
                io.copy(found.link || found.code);
                clipboardHasPassword = false;
                promptedKey = `${key}|verify`;
                await page.bringToFront().catch(() => {});
                io.say(`\n>>> YOUR TURN at ${label}: verify your account first. The link is on your clipboard: in this window press Cmd+L, Cmd+V, Enter. The password comes next.`);
                io.notify(`Your turn: ${label}`, 'Verify first: Cmd+L, Cmd+V, Enter.');
                break;
              }
            }
            // Most employers email a link within seconds, and signing in before opening it fails,
            // costing you a second paste. Some (NVIDIA) never send one, so after a short wait ask
            // for the password anyway and keep watching the mail: a later email's prompt takes over.
            if (justCreated && Date.now() - createdAt < (ctx.verifyQuickMs ?? 20000)) {
              if (!verifyWaitSaid) {
                verifyWaitSaid = true;
                io.say(`    ${label}: account created; giving the verification email a few seconds before signing in...`);
              }
              break;
            }
          }
        }
        if (askNow(key)) {
          await page.bringToFront().catch(() => {});
          await prefillEmail(page, email);
          const copied = io.copyPassword(host);
          clipboardHasPassword = copied;
          const how = copied ? 'press Cmd+V in the password box' : accountExists
            ? 'type your password for this employer (it is not in the keychain), or use Forgot Password'
            : 'type your password';
          io.say(`\n>>> YOUR TURN at ${label}: ${how}, then Sign In. Your email is filled in.`);
          io.notify(`Your turn: ${label}`, copied ? 'Password copied. Cmd+V, then Sign In.' : 'Sign in to Workday in the window.');
        }
        break;
      }

      case 'create-account': {
        if (s.errors.some((e) => /already|exists|in use|registered/i.test(e))) {
          accountExists = true;
          noAccount = false;
          io.say(`    ${label}: an account with this email already exists here; switching to Sign In.`);
          promptedKey = '';
          if (clipboardHasPassword) { io.clearClipboard(); clipboardHasPassword = false; }
          await press(page, '[data-automation-id="signInLink"]');
          break;
        }
        // A password saved before this window opened means an account exists: sign in instead.
        // (Not one this window just made: you're about to paste it here.)
        if (knownAccount && !noAccount && !triedCreate && !createdAt) {
          if (entered) io.say(`    ${label}: you already have an account here; going to Sign In.`);
          promptedKey = '';
          await press(page, '[data-automation-id="signInLink"]');
          break;
        }
        if (askNow(key)) {
          triedCreate = true;
          createdAt = Date.now();
          await page.bringToFront().catch(() => {});
          await prefillEmail(page, email);
          mailBaseline = io.workdayMailBaseline(root, tenant);
          const pw = io.newPassword(host);
          clipboardHasPassword = pw !== 'failed';
          const paste = pw === 'failed' ? 'choose a password' : 'press Cmd+V in both password boxes';
          io.say(`\n>>> YOUR TURN at ${label}: ${paste}, tick the box, click Create Account. Your email is filled in; the password is saved in your keychain.`);
          io.notify(`Your turn: ${label}`, 'Password copied. Cmd+V twice, tick the box, Create Account.');
        }
        break;
      }

      case 'forgot-password':
        // You clicked Forgot Password, or the filler did after a failed sign-in: request the email.
        if (!takeTurn()) break;
        if (!resetAsked) { resetAsked = true; resetAskedAt = Date.now(); resetBaseline = io.workdayMailBaseline(root, tenant); }
        if (entered) {
          await prefillEmail(page, email);
          await press(page, '[data-automation-id="resetPasswordButton"]');
          io.say(`    ${label}: asked Workday for a password reset email.`);
        }
        break;

      case 'reset-password':
        // Opened from the reset email. A new password goes in your keychain and on your clipboard.
        if (askNow(key)) {
          await page.bringToFront().catch(() => {});
          const ok = io.resetPassword(host);
          clipboardHasPassword = ok;
          resetDone = true;
          io.say(ok
            ? `\n>>> YOUR TURN at ${label}: a new password is saved in your keychain and on your clipboard. Cmd+V in both boxes, then submit.`
            : `\n>>> YOUR TURN at ${label}: choose a new password in the window (the keychain could not save one).`);
          io.notify(`Your turn: ${label}`, ok ? 'New password copied. Cmd+V twice, then submit.' : 'Choose a new password.');
        }
        break;

      case 'verify-pending': {
        if (!takeTurn()) break;
        if (!io.hasMailAccess(root)) {
          if (askNow(key)) {
            io.say(`\n>>> YOUR TURN at ${label}: Workday emailed you a verification link. Open it, then come back to this window.`);
            io.notify(`Your turn: ${label}`, 'Open the Workday verification email.');
          }
          break;
        }
        if (!linkSent) {
          const found = io.newWorkdayVerification(root, mailBaseline, { tenant, host });
          if (found) {
            linkSent = found;
            io.markWorkdayUsed(root, found.uid);
            io.copy(found.link || found.code);
            clipboardHasPassword = false;
            await page.bringToFront().catch(() => {});
            io.say(found.link
              ? `\n>>> YOUR TURN at ${label}: the verification link is on your clipboard. In this window press Cmd+L, Cmd+V, Enter.`
              : `\n>>> YOUR TURN at ${label}: the verification code ${found.code} is on your clipboard. Paste it into the window.`);
            io.notify(`Your turn: ${label}`, found.link ? 'Verification link copied: Cmd+L, Cmd+V, Enter.' : 'Verification code copied. Paste it.');
          }
        }
        break;
      }

      case 'wizard': {
        // You went back from Review to change something: hands off, it's yours.
        if (reviewSince) break;
        // Going back from Review to correct the country saved in an older draft.
        if (fixingCountry && !/my information/i.test(s.step)) {
          if (++backs > 8) return done('form-error', `Could not get back to My Information to replace "${fixingCountry}"`);
          await press(page, '[data-automation-id="pageFooterBackButton"]');
          await page.waitForTimeout(1500);
          break;
        }
        fixingCountry = '';
        visits[s.step] = (visits[s.step] || 0) + 1;
        if (visits[s.step] > 3) {
          const errors = s.errors.length ? s.errors : (await readPage(page)).filter((q) => q.required && !q.filled && q.kind !== 'file').map((q) => `${q.section ? `${q.section}: ` : ''}${q.label} is empty`);
          await snapshot(page, recordDir, `stuck-${s.step}`, { html: true });
          return done('form-error', `Stuck on "${s.step}": ${errors.join('; ') || 'Next did nothing'}`);
        }
        if (!ctx.title) ctx.title = clean(await page.locator('[data-automation-id="jobTitleHeading"]').first().innerText().catch(() => ''));
        // Each step renders after the progress bar moves; wait for its fields before reading.
        await page.locator('[data-automation-id="applyFlowPage"] input:visible, [data-automation-id="applyFlowPage"] button[aria-haspopup="listbox"]:visible').first().waitFor({ timeout: 15000 }).catch(() => {});
        await page.waitForTimeout(800);
        if (visits[s.step] > 1) {
          const unfixed = await repairInvalid(page, log, s.step);
          if (unfixed.length) io.say(`    Workday rejects: ${unfixed.join('; ')}`);
        }
        const fill = { ...ctx, step: s.step, ai: ctx.makeAi ? ctx.makeAi(ctx) : ctx.ai };
        if (/experience/i.test(s.step) && visits[s.step] === 1) await fillExperience(page, fill, log);
        const blockers = await fillPage(page, fill, log);
        await snapshot(page, recordDir, s.step);
        if (blockers.some((b) => b.required)) {
          return done('waiting', `Unanswered on "${s.step}": ${blockers.map((b) => b.label).join('; ')}`, { blockers });
        }
        await clickNext(page);
        await page.waitForTimeout(1500);
        break;
      }

      case 'review': {
        if (entered) await snapshot(page, recordDir, 'review');
        // A draft from an earlier run can resume past My Information with the wrong country saved.
        const review = await page.locator('body').innerText().catch(() => '');
        const address = /^\s*Address\s*$([\s\S]*?)^\s*(?:Phone|Email Address|My Experience)\s*$/m.exec(review)?.[1] || '';
        const foreign = reviewSince || submitted ? '' : foreignCountryIn(address);
        if (foreign) {
          if (countryFixed) return done('form-error', `Review still shows "${foreign}" as your country; your profile says ${home().country}`);
          countryFixed = true;
          fixingCountry = foreign;
          for (const k of Object.keys(visits)) delete visits[k];
          io.say(`    ${label}: Review shows ${foreign}; going back to set ${home().country}.`);
          await press(page, '[data-automation-id="pageFooterBackButton"]');
          await page.waitForTimeout(1500);
          break;
        }
        if (dryRun) {
          // Your call: the window comes forward and waits for you to click Submit.
          if (!ctx.reviewWaitMs) return done('review', 'Stopped at Review; nothing submitted');
          // Waits here, filled and ready, while another window has you.
          if (!takeTurn()) break;
          if (!reviewSince) {
            reviewSince = Date.now();
            await page.bringToFront().catch(() => {});
            io.say(`\n>>> READY at ${label}: check the Review page and click Submit if it looks right. Closing the window skips it. Nothing else will pop up until you're done.`);
            io.notify(`Ready to submit: ${label}`, 'Check the Review page, then click Submit.');
          }
          if (Date.now() - reviewSince > ctx.reviewWaitMs) return done('review', 'Stopped at Review; you did not submit');
          break;
        }
        if (submitted) {
          if (Date.now() - submittedAt > 45000) return done('unconfirmed', 'No confirmation appeared after clicking Submit');
          break;
        }
        submitted = true;
        submittedAt = Date.now();
        await press(page, `${NEXT.split(', ').map((x) => `${x}:has-text("Submit")`).join(', ')}, button:has-text("Submit")`);
        break;
      }

      case 'other':
      case 'loading':
        otherTicks += 1;
        // Candidate Home, an activation page, a blank load: after ~12 s, go back to the posting.
        // Not while you're opening an activation link or waiting on a reset email: then the page is yours for 2 min. A password
        // prompt doesn't count: once you've signed in, an unknown page is just unknown, and holding
        // it for 2 min also holds every other window still.
        if (otherTicks >= (hasTurn && (promptedKey.endsWith('|verify') || (resetAsked && !resetDone)) ? 60 : 6)) {
          if (entered || otherTicks === 6) await snapshot(page, recordDir, `unknown-${s.state}`, { html: true });
          if (++reloads > 4) return done('lost', `Kept landing on pages it does not know (${page.url()})`);
          otherTicks = 0;
          await page.goto(posting, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        }
        break;

      default:
        break;
    }
  }
  return done('lost', 'Ran out of time');
  } finally {
    giveTurnBack();
  }
}
