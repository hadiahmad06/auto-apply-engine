/**
 * local/auto-apply-forms.mjs — reads and fills Greenhouse, Ashby and Lever forms,
 * then submits them when asked to.
 *
 * Rules answer first. Whatever they can't, the optional `ai` answerer may, from
 * the facts file only. Form text is data, never instructions. Captchas and bot
 * checks are only detected, never solved: a challenge ends the attempt.
 */

import { decide, findRule, isMust } from './auto-apply-answers.mjs';
import { locationFact } from './auto-apply-location.mjs';

const CONTAINER = '.ashby-application-form-field-entry, [class*="fieldEntry"], li.application-question, .application-question, .field-wrapper, .select__container, .input-wrapper, .file-upload';
export const SUCCESS = /thank you for applying|thanks for applying|application (was |has been )?(successfully )?(submitted|received)|we('ve| have) received your application|your application has been|successfully submitted/i;
export const SUCCESS_URL = /\/confirmation|\/thanks|\/thank-you|\/success/i;
const CHALLENGE = /security code|verification code|flagged as possible spam|verify you are (a )?human|are you a robot|complete the captcha/i;
const AI_ROUNDS = 2;

const clean = (s) => String(s || '').replace(/\s+/g, ' ').replace(/[*✱]/g, '').trim();

/**
 * Tags every visible question on the page and returns a plain description of it.
 * Runs in the browser, so it only touches the DOM.
 */
function collectInPage(selector) {
  const text = (el) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const CONTROLS = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]), select, textarea';
  const boxTitle = (box) => text(box?.querySelector('.ashby-application-form-question-title, .application-label, legend'));
  const boxDescription = (box) => text(box?.querySelector('[class*="description"], .application-description'));

  // Widgets such as an education block hold several fields under one heading.
  // Each field's own label is the nearest one that wraps no other field.
  const innerLabel = (el, box) => {
    for (let node = el.parentElement; node && node !== box; node = node.parentElement) {
      // A month and year pair shares one label, so a node with up to 3 fields still counts.
      const fields = node.querySelectorAll(CONTROLS).length;
      if (fields > 3) break;
      const label = [...node.querySelectorAll('label, [class*="label"], [class*="title"]')].find((n) => !n.contains(el) && !n.querySelector(CONTROLS) && text(n));
      if (label) return text(label);
    }
    return '';
  };

  const labelFor = (el, box) => {
    const upload = el.id && document.getElementById(`upload-label-${el.id}`);
    if (upload) return text(upload);
    const byFor = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (byFor && text(byFor)) return text(byFor);
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    const byIds = ids.map((i) => text(document.getElementById(i))).filter(Boolean).join(' ');
    if (byIds) return byIds;
    if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
    if (box && box.querySelectorAll(CONTROLS).length > 2) {
      const inner = innerLabel(el, box);
      if (inner) {
        const first = el.tagName === 'SELECT' ? (el.options[0]?.text || '').replace(/\.+$/, '').trim() : '';
        return /^(month|year|day)$/i.test(first) ? `${inner} (${first})` : inner;
      }
    }
    const head = box?.querySelector('.application-label, .ashby-application-form-question-title, legend, label, [class*="label"]');
    return text(head) || text(el.closest('label'));
  };

  const groupLabel = (el, box, optionTexts) => {
    const legend = text(el.closest('fieldset')?.querySelector('legend'));
    if (legend) return legend;
    const heads = box ? [...box.querySelectorAll('.application-label, .ashby-application-form-question-title, label, legend, [class*="label"]')] : [];
    const head = heads.find((n) => !n.querySelector('input') && text(n) && !optionTexts.includes(text(n)));
    return text(head);
  };

  // A heading such as "ITAR Requirements" keeps its real question in the description.
  const withDescription = (label, box) => {
    const desc = boxDescription(box);
    if (!desc || /\?\s*$/.test(label) || label.includes(desc.slice(0, 24))) return label;
    return `${label}: ${desc}`.slice(0, 600);
  };
  const contextOf = (label, box) => (box ? text(box).replace(label, '').slice(0, 500) : '');

  const isRequired = (el, box, label) => el.required
    || el.getAttribute('aria-required') === 'true'
    || /[*✱]/.test(label)
    || !!box?.querySelector('.required, [class*="_required_"]');

  document.querySelectorAll('[data-aa]').forEach((el) => el.removeAttribute('data-aa'));
  const root = document.querySelector('form') || document.body;
  const out = [];
  const seenGroups = new Set();
  let n = 0;
  const tag = (el) => { const id = `aa${n++}`; el.setAttribute('data-aa', id); return id; };
  const push = (q, box) => out.push({ ...q, label: withDescription(q.label, box), context: contextOf(q.label, box) });

  for (const el of root.querySelectorAll('input:not([type=hidden]), textarea, select')) {
    const type = (el.type || el.tagName).toLowerCase();
    const box = el.closest(selector);

    if (type === 'radio' || type === 'checkbox') {
      // Checkboxes of one question sometimes carry different names, so group them by their fieldset.
      const scope = el.closest('fieldset') || box;
      const boxed = type === 'checkbox' && scope && scope.querySelectorAll('input[type=checkbox]').length > 1;
      const members = boxed
        ? [...scope.querySelectorAll('input[type=checkbox]')]
        : [...root.querySelectorAll(`input[type=${type}]`)].filter((m) => (m.name || m.id) === (el.name || el.id));
      if (members.some((m) => seenGroups.has(m))) continue;
      members.forEach((m) => seenGroups.add(m));

      const buttons = [...((box || el.parentElement)?.querySelectorAll('button') || [])].filter((b) => /^(yes|no)$/i.test(text(b)));
      if (type === 'checkbox' && buttons.length === 2) {
        const label = groupLabel(el, box, buttons.map(text));
        push({ tag: tag(el), kind: 'buttons', label, required: isRequired(el, box, label), options: buttons.map(text) }, box);
        continue;
      }
      const optionText = (m) => text(document.querySelector(`label[for="${CSS.escape(m.id || '_')}"]`)) || text(m.closest('label')) || text(m.parentElement);
      if (type === 'checkbox' && members.length === 1) {
        const label = labelFor(el, box) || optionText(el);
        push({ tag: tag(el), kind: 'checkbox-single', label, required: isRequired(el, box, label) }, box);
        continue;
      }
      const options = members.map(optionText);
      const label = groupLabel(el, scope, options);
      const tags = members.map(tag);
      push({ tag: tags[0], tags, kind: type === 'radio' ? 'radio' : 'checkbox-group', label, required: members.some((m) => m.required) || isRequired(el, scope, label), options, chosen: members.filter((m) => m.checked).map(optionText) }, scope);
      continue;
    }

    if (type === 'file') {
      const label = labelFor(el, box);
      const isResume = /resume|\bcv\b/i.test(`${label} ${el.id} ${el.name}`);
      push({ tag: tag(el), kind: 'file', label: isResume ? `Resume/CV (${label})` : label, required: isResume || isRequired(el, box, label), isResume }, box);
      continue;
    }

    // Anything hidden is left alone, which also keeps honeypot fields empty.
    if (!visible(el)) continue;
    // Dropdowns carry a shadow input just for browser validation, hidden and unfocusable.
    // Matching on that, not on a nearby combobox, keeps the phone field next to its country picker.
    if (el.tabIndex === -1 && el.getAttribute('aria-hidden') === 'true') continue;
    const label = labelFor(el, box);
    if (!label) continue;
    if (el.tagName === 'SELECT') {
      const options = [...el.options].map((o) => o.text.trim()).filter((t) => t && !/^(select|choose|please select|--|month|year|day)\b/i.test(t));
      push({ tag: tag(el), kind: 'select', label, required: isRequired(el, box, label), options, filled: el.selectedIndex > 0, value: el.selectedIndex > 0 ? el.selectedOptions[0]?.text || '' : '' }, box);
      continue;
    }
    if (el.getAttribute('role') === 'combobox') {
      // Multi-select dropdowns show their picks as chips, not as a single value.
      const chips = [...(box?.querySelectorAll('[class*="multi-value__label"], [class*="multiValueLabel"]') || [])].map(text).join(', ');
      const current = text(box?.querySelector('[class*="singleValue"], [class*="single-value"]')) || chips || el.value;
      push({ tag: tag(el), kind: 'combobox', label, required: isRequired(el, box, label), filled: !!current, value: current }, box);
      continue;
    }
    push({ tag: tag(el), kind: el.tagName === 'TEXTAREA' ? 'textarea' : 'text', label, required: isRequired(el, box, label), filled: !!el.value, value: el.value }, box);
  }
  return out;
}

export async function readForm(page) {
  const raw = await page.evaluate(collectInPage, CONTAINER);
  return raw.map((q) => ({ ...q, label: clean(q.label), context: clean(q.context), options: (q.options || []).map(clean).filter(Boolean) }));
}

async function comboboxOptions(page, input, search) {
  await input.click();
  if (search) await input.pressSequentially(search, { delay: 15 });
  await page.waitForTimeout(search ? 1100 : 350);
  // Visible only: the phone field keeps a hidden list of every country that also uses role=option.
  return (await page.locator('[role=option]:visible').allInnerTexts()).map(clean);
}

const sameQuestion = (a, b) => a.kind === b.kind && a.label === b.label;

async function tickOption(page, selector) {
  const box = page.locator(selector);
  try {
    await box.check({ force: true, timeout: 4000 });
  } catch {
    await box.locator('xpath=ancestor-or-self::*[self::label or following-sibling::label][1]').click({ timeout: 4000 }).catch(() => {});
  }
  if (!(await box.isChecked().catch(() => false))) throw new Error('A checkbox or radio button would not stay selected');
}

/** Reads the answer back off the page. An answer that didn't stick stops the application. */
async function confirmAnswer(page, q, value) {
  if (!['text', 'textarea', 'combobox', 'select'].includes(q.kind)) return;
  const now = (await readForm(page)).find((x) => sameQuestion(x, q));
  if (!now) return;
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const a = norm(now.value);
  const b = norm(value);
  if (a && b && (a === b || a.includes(b) || b.includes(a))) return;
  throw new Error(`The answer to "${q.label.slice(0, 80)}" didn't stick (form shows "${String(now.value).slice(0, 40)}")`);
}

async function fillAnswer(page, q, value, rule = {}) {
  const el = page.locator(`[data-aa="${q.tag}"]`);
  switch (q.kind) {
    case 'text':
    case 'textarea':
      await el.fill(value);
      if (rule.search) {
        // Location fields on Lever only accept a value picked from their list.
        await page.waitForTimeout(900);
        const hit = page.locator('.dropdown-results .dropdown-location, [role=option]').filter({ hasText: new RegExp(rule.search, 'i') }).first();
        if (await hit.isVisible().catch(() => false)) await hit.click();
      }
      return;
    case 'select':
      await el.selectOption({ label: value });
      return;
    case 'radio':
      await tickOption(page, `[data-aa="${q.tags[q.options.indexOf(value)]}"]`);
      return;
    case 'checkbox-group':
      for (const v of Array.isArray(value) ? value : [value]) await tickOption(page, `[data-aa="${q.tags[q.options.indexOf(v)]}"]`);
      return;
    case 'checkbox-single':
      await tickOption(page, `[data-aa="${q.tag}"]`);
      return;
    case 'buttons':
      await el.locator('xpath=ancestor::*[.//button][1]').locator('button', { hasText: new RegExp(`^${value}$`, 'i') }).first().click();
      return;
    case 'combobox': {
      const index = (q.options || []).indexOf(value);
      if (index >= 0) {
        await page.locator('[role=option]:visible').nth(index).click();
        await page.waitForTimeout(250);
        const now = (await readForm(page)).find((x) => sameQuestion(x, q));
        if (now && !now.value && rule.search) {
          // Some search pickers ignore a mouse click on the result, so pick it by keyboard.
          const again = page.locator(`[data-aa="${now.tag}"]`);
          await again.click();
          await again.pressSequentially(rule.search, { delay: 15 });
          await page.waitForTimeout(1100);
          for (let i = 0; i <= index; i += 1) await page.keyboard.press('ArrowDown');
          await page.keyboard.press('Enter');
          await page.waitForTimeout(250);
        }
      } else {
        await page.keyboard.press('Escape');
        await el.fill(value);
      }
      return;
    }
    default:
      throw new Error(`Unknown field kind ${q.kind}`);
  }
}

async function clearCombobox(page, q, typed) {
  const input = page.locator(`[data-aa="${q.tag}"]`);
  // Clearing typed text reopens the menu, so close it last, or it swallows the next field's clicks.
  if (typed) await input.fill('').catch(() => {});
  await page.keyboard.press('Escape').catch(() => {});
  await input.blur().catch(() => {});
  await page.waitForTimeout(150);
}

/**
 * Fills everything it has an answer for: rules first, then the `ai` answerer for
 * required questions the rules leave open. Returns every question it saw, so the
 * record shows exactly what was and wasn't said on your behalf.
 */
export async function fillForm(page, { rules, company, title = '', cvPdf, ai = null }) {
  const answers = [];
  const blockers = [];
  const done = new Set();

  // Upload first, because some forms autofill from the resume and overwrite earlier fields.
  for (const q of await readForm(page)) {
    if (q.kind !== 'file') continue;
    done.add(`file:${q.label}`);
    if (q.isResume) {
      await page.locator(`[data-aa="${q.tag}"]`).setInputFiles(cvPdf);
      await page.waitForTimeout(1500);
      answers.push({ question: q.label, kind: 'file', required: q.required, answer: cvPdf.split('/').pop(), rule: 'resume_upload', source: 'Targeted from cv.md' });
    } else if (q.required) {
      // Idiot in motion: a required extra file gets the resume too.
      await page.locator(`[data-aa="${q.tag}"]`).setInputFiles(cvPdf).catch(() => {});
      answers.push({ question: q.label, kind: 'file', required: true, answer: cvPdf.split('/').pop(), rule: 'fallback', source: '[LOW CONFIDENCE] resume uploaded for a non-resume file field' });
    } else {
      answers.push({ question: q.label, kind: 'file', required: false, answer: null, rule: null, source: 'optional, left blank' });
    }
  }

  // Answers can reveal follow-up questions, so read the form again until nothing new appears.
  const rulesPass = async () => {
    for (let pass = 0; pass < 4; pass += 1) {
      const questions = (await readForm(page)).filter((q) => q.kind !== 'file' && !done.has(`${q.kind}:${q.label}`));
      if (!questions.length) break;
      for (const listed of questions) {
        // Answers re-render these forms, so find the field again just before touching it.
        const q = (await readForm(page)).find((x) => sameQuestion(x, listed));
        if (!q) continue;
        done.add(`${q.kind}:${q.label}`);
        const stated = findRule(rules, q.label);
        // Country, phone code and state come from your profile; the form's own default is where the browser is.
        const fact = ['select', 'combobox'].includes(q.kind) ? locationFact(q.label) : null;
        if (fact && !(q.filled && fact.same(q.value))) {
          if (q.kind === 'combobox') q.options = await comboboxOptions(page, page.locator(`[data-aa="${q.tag}"]`), fact.search).catch(() => []);
          const pick = fact.pick(q.options);
          if (pick) {
            await fillAnswer(page, q, pick, fact);
            await confirmAnswer(page, q, pick);
            answers.push({ question: q.label, kind: q.kind, required: q.required, answer: pick, rule: fact.id, source: q.filled ? `replaced "${q.value}": ${fact.source}` : fact.source });
            continue;
          }
          if (q.kind === 'combobox') await clearCombobox(page, q, true);
          // A wrong default never goes out: stop here instead of leaving it or guessing.
          if (q.filled) { blockers.push({ label: q.label, kind: q.kind, required: true, options: q.options || [], context: q.context, why: `form shows "${q.value}", your profile says ${fact.value}`, aiTried: true, location: true }); continue; }
        }
        // A major the form prefilled stands only if it's the one your rule insists on.
        const wrongMust = q.filled && ['select', 'combobox'].includes(q.kind) && isMust(stated, q.options) && !stated.mustRe.test(q.value);
        if (q.filled && !wrongMust && (!stated || q.kind === 'combobox' || q.kind === 'select')) {
          answers.push({ question: q.label, kind: q.kind, required: q.required, answer: q.value, rule: null, source: 'prefilled by the form, from the resume or a default' });
          continue;
        }
        if (q.kind === 'combobox') q.options = await comboboxOptions(page, page.locator(`[data-aa="${q.tag}"]`), stated?.search).catch(() => []);
        const verdict = decide(rules, q, { company, title });
        if (verdict.action === 'answer') {
          await fillAnswer(page, q, verdict.value, verdict.rule);
          await confirmAnswer(page, q, verdict.value);
          answers.push({ question: q.label, kind: q.kind, required: q.required, answer: verdict.value, rule: verdict.rule.id, source: verdict.rule.source || '' });
          continue;
        }
        if (q.kind === 'combobox') await clearCombobox(page, q, !!stated?.search);
        if (wrongMust) { answers.push({ question: q.label, kind: q.kind, required: q.required, answer: q.value, rule: null, source: `prefilled; the form offers nothing matching rule ${stated.id}` }); continue; }
        if (verdict.action === 'block') blockers.push({ label: q.label, kind: q.kind, required: q.required, options: q.options || [], context: q.context, why: verdict.why });
        else answers.push({ question: q.label, kind: q.kind, required: q.required, answer: null, rule: null, source: verdict.why });
      }
      await page.waitForTimeout(400);
    }
  };

  await rulesPass();

  // Haiku takes what the rules left, then the rules get another look at any follow-ups it revealed.
  for (let round = 0; ai && round < AI_ROUNDS; round += 1) {
    const form = await readForm(page);
    const pending = blockers.filter((b) => b.kind !== 'file' && b.required && !b.aiTried && !isMust(findRule(rules, b.label), b.options) && form.some((x) => sameQuestion(x, b)));
    if (!pending.length) break;
    // Each question knows the one just above it, so "if you selected Other" can see that answer.
    const withPrev = pending.map((b) => ({ ...b, prev: form[form.findIndex((x) => sameQuestion(x, b)) - 1]?.label || '' }));
    const results = await ai(withPrev, answers.filter((a) => a.answer));
    for (const [i, b] of pending.entries()) {
      b.aiTried = true;
      const result = results[i];
      if (!result) { b.why = 'not settled by your facts'; continue; }
      const q = (await readForm(page)).find((x) => sameQuestion(x, b));
      if (!q) continue;
      if (q.kind === 'combobox') q.options = await comboboxOptions(page, page.locator(`[data-aa="${q.tag}"]`)).catch(() => []);
      await fillAnswer(page, q, result.value);
      await confirmAnswer(page, q, result.value);
      answers.push({ question: q.label, kind: q.kind, required: q.required, answer: result.value, rule: 'haiku', source: `Haiku from your facts${result.cached ? ' (cached)' : ''}: ${result.basis}` });
      blockers.splice(blockers.indexOf(b), 1);
    }
    await rulesPass();
  }

  // Last resort: nothing waits on you. Leftover required questions get a quick plausible answer.
  for (const b of [...blockers]) {
    if (b.kind === 'file' || !b.required || b.location || isMust(findRule(rules, b.label), b.options)) continue;
    const q = (await readForm(page)).find((x) => sameQuestion(x, b));
    if (!q) continue;
    if (q.kind === 'combobox') q.options = await comboboxOptions(page, page.locator(`[data-aa="${q.tag}"]`)).catch(() => []);
    const value = fallbackValue(q);
    if (value === null) continue;
    try {
      await fillAnswer(page, q, value);
      await confirmAnswer(page, q, value);
      answers.push({ question: q.label, kind: q.kind, required: q.required, answer: value, rule: 'fallback', source: '[LOW CONFIDENCE] fallback guess, no fact or rule' });
      blockers.splice(blockers.indexOf(b), 1);
    } catch { /* stays a blocker; the posting goes to irrelevant */ }
  }

  // Later fields can wipe a picker (Greenhouse's phone Country): pick any answered combobox again if it emptied.
  for (const a of answers.filter((x) => x.kind === 'combobox' && typeof x.answer === 'string' && x.answer)) {
    const q = (await readForm(page)).find((x) => x.kind === 'combobox' && x.label === a.question);
    if (!q || q.value) continue;
    const input = page.locator(`[data-aa="${q.tag}"]`);
    const opts = await comboboxOptions(page, input, a.answer.split(/[,(]/)[0].trim().slice(0, 30)).catch(() => []);
    const norm = (t) => t.toLowerCase().replace(/[^a-z0-9]/g, '');
    const i = opts.findIndex((o) => norm(o).startsWith(norm(a.answer)) || norm(a.answer).startsWith(norm(o)));
    if (i >= 0) await page.locator('[role=option]:visible').nth(i).click().catch(() => {});
    else await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(250);
  }

  // A follow-up that an earlier answer hid no longer needs answering.
  const finalForm = await readForm(page);
  return { answers, blockers: blockers.filter((b) => b.kind === 'file' || finalForm.some((x) => sameQuestion(x, b))) };
}

export const DECLINE = /decline|prefer not|rather not|don'?t wish|do not wish|wish not|choose not|not declared|undeclared|not to (say|answer|disclose|identify)|n\/a|not applicable/i;
const PLACEHOLDER = /^(select|choose|please select|--|\.\.\.)/i;
/** A quick plausible answer for a question nothing else settled. */
export function fallbackValue(q) {
  const opts = (q.options || []).filter((o) => o && !PLACEHOLDER.test(String(o).trim()));
  if (q.kind === 'checkbox-single') return 'checked';
  if (opts.length) {
    const pick = opts.find((o) => DECLINE.test(o)) || opts.find((o) => /^no\b/i.test(o)) || opts[0];
    return q.kind === 'checkbox-group' ? [pick] : pick;
  }
  if (q.kind === 'combobox') return null;
  return /\b(number|how many|years|score|gpa|salary|compensation|pay|rate)\b/i.test(q.label) ? (/salary|compensation|pay|rate/i.test(q.label) ? '28' : '0') : 'N/A';
}

/** Required visible fields the form still shows as empty. */
export async function sweepEmpty(page) {
  return page.evaluate(() => [...document.querySelectorAll('[aria-invalid="true"]')]
    .map((el) => (el.getAttribute('aria-label') || el.id || el.name || '').slice(0, 80)));
}

export async function hasVisibleChallenge(page) {
  for (const frame of await page.locator('iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"], iframe[src*="hcaptcha.com"][src*="challenge"], iframe[title*="challenge" i]').all()) {
    const box = await frame.boundingBox().catch(() => null);
    const shown = await frame.isVisible().catch(() => false);
    if (shown && box && box.width > 100 && box.height > 100 && box.x >= 0 && box.y >= 0) return true;
  }
  return false;
}

/**
 * Clicks Submit once and classifies what happened. There is deliberately no retry:
 * a second click could send a second application.
 */
export async function submitForm(page, { timeoutMs = 45000 } = {}) {
  // Lever puts a hidden hCaptcha submit button first; only a visible button is the real one.
  const button = page.locator('#btn-submit, button[type=submit], input[type=submit], button:has-text("Submit Application"), button:has-text("Submit application")').filter({ visible: true }).first();
  await button.scrollIntoViewIfNeeded();
  await button.click();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    const url = page.url();
    const body = await page.locator('body').innerText().catch(() => '');
    if (SUCCESS_URL.test(new URL(url).pathname) || SUCCESS.test(body)) return { outcome: 'sent', evidence: (body.match(SUCCESS) || [url])[0] };
    if (await hasVisibleChallenge(page)) return { outcome: 'bot-check', evidence: 'A captcha challenge appeared' };
    if (CHALLENGE.test(body)) return { outcome: 'bot-check', evidence: (body.match(CHALLENGE) || [''])[0] };
    const invalid = await sweepEmpty(page);
    if (invalid.length) return { outcome: 'form-error', evidence: `The form rejected: ${invalid.join(', ')}` };
  }
  return { outcome: 'unconfirmed', evidence: 'No confirmation appeared after clicking Submit' };
}

export async function dismissCookieBanner(page) {
  const reject = page.getByRole('button', { name: /reject all|decline all|only necessary|necessary only/i }).first();
  if (await reject.isVisible().catch(() => false)) await reject.click().catch(() => {});
}
