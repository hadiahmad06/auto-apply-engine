// local/test/workday.test.mjs — the Workday driver offline: page-state detection on
// pages captured from a real tenant, field reading, dates, CV parsing, the
// verification-mail parser and the password generator. No network, no accounts.
//
//   node --test local/test/workday.test.mjs

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';

process.env.AUTO_APPLY_QUIET = '1';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { classify, cvExperience, dateParts, drive, workdayApiUrl, postingStatusOf, fillPage, fitValue, readPage, releaseTurn, repairInvalid, touchTurn, tryTakeTurn, turnOwner, workdayPostingUrl, isWorkday } from '../auto-apply-workday.mjs';
import { applyUrl, atsOf } from '../auto-apply.mjs';
import { decide, loadRules } from '../auto-apply-answers.mjs';
import { loadProfile } from '../profile.mjs';
import { DECLINE } from '../auto-apply-forms.mjs';
import { decodeMail, extractWorkdayVerification, quietly, setHold } from '../auto-apply-human.mjs';
import { generatePassword } from '../workday-password.mjs';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'workday');
let browser;
let page;

before(async () => {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  // Fixtures link Workday's CSS and fonts; keep the tests offline.
  await page.route('**/*', (route) => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
});
after(async () => { await browser?.close(); });

async function load(html) {
  await page.setContent(html, { waitUntil: 'domcontentloaded' });
}
const fixture = (name) => readFileSync(join(FIXTURES, `${name}.html`), 'utf8');

// ── Page states, from pages captured on a real tenant ────────────────────────

const CAPTURED = {
  posting: 'posting',
  'start-popup': 'start-popup',
  'sign-in-loading': 'loading',
  'sign-in-form': 'sign-in',
  'create-account-form': 'create-account',
  closed: 'closed',
  'already-applied': 'applied',
  cloudflare: 'bot-check',
  'forgot-password': 'forgot-password',
  maintenance: 'unavailable',
};

for (const [name, expected] of Object.entries(CAPTURED)) {
  test(`captured page "${name}" reads as ${expected}`, async () => {
    await load(fixture(name));
    assert.equal((await classify(page)).state, expected);
  });
}

// ── Page states with no capture yet: minimal pages with the same markers ─────

const bar = (step) => `<ol data-automation-id="progressBar"><li data-automation-id="progressBarActiveStep">current step 2 of 7 ${step}</li></ol>`;

test('a wizard step reads as wizard, with its step name', async () => {
  await load(`<div data-automation-id="applyFlowPage">${bar('My Information')}<input id="a"></div>`);
  assert.deepEqual(await classify(page), { state: 'wizard', step: 'My Information', errors: [] });
});

test('the review step reads as review', async () => {
  await load(`<div data-automation-id="applyFlowPage">${bar('Review')}<button data-automation-id="pageFooterNextButton">Submit</button></div>`);
  assert.equal((await classify(page)).state, 'review');
});

test('a confirmation reads as submitted', async () => {
  await load('<div data-automation-id="wd-popup-content"><h2>Application Submitted</h2><p>Thank you for applying.</p></div>');
  assert.equal((await classify(page)).state, 'submitted');
});

test('"check your email" after Create Account reads as verify-pending', async () => {
  await load(`<div data-automation-id="applyFlowPage">${bar('Create Account/Sign In')}<p>We sent a verification email to your address. Verify your account to continue.</p></div>`);
  assert.equal((await classify(page)).state, 'verify-pending');
});

test('the email sign-in choice reads as sign-in-choice', async () => {
  await load(`<div data-automation-id="applyFlowPage">${bar('Create Account/Sign In')}<button data-automation-id="SignInWithEmailButton">Sign in with email</button></div>`);
  assert.equal((await classify(page)).state, 'sign-in-choice');
});

test('a draft at this employer reads as posting (Continue Application)', async () => {
  await load('<h2 data-automation-id="jobPostingHeader">Intern</h2><a data-automation-id="continueButton">Continue Application</a>');
  assert.equal((await classify(page)).state, 'posting');
});

test('an account-exists error stays on create-account and is reported', async () => {
  await load(`${bar('Create Account/Sign In')}<input data-automation-id="email"><input data-automation-id="password"><input data-automation-id="verifyPassword"><div data-automation-id="errorMessage">An account with this email already exists.</div>`);
  const s = await classify(page);
  assert.equal(s.state, 'create-account');
  assert.match(s.errors.join(' '), /already exists/);
});

test('Candidate Home and blank pages read as other', async () => {
  await load('<h1>Candidate Home</h1><p>My Applications</p>');
  assert.equal((await classify(page)).state, 'other');
});

test('an upload notice is not an error', async () => {
  await load(`<div data-automation-id="applyFlowPage">${bar('My Experience')}<div role="alert">Resume.pdf successfully uploaded</div><input id="a"></div>`);
  assert.deepEqual((await classify(page)).errors, []);
});

// ── Reading fields ───────────────────────────────────────────────────────────

test('a date inside a Work Experience entry belongs to that entry, not to its own date group', async () => {
  await load(`
    <div data-automation-id="applyFlowPage">
      <div role="group" aria-labelledby="we1"><h4 id="we1">Work Experience 1</h4>
        <div data-automation-id="formField-jobTitle"><label for="jt">Job Title*</label><input id="jt" aria-required="true"></div>
        <div data-automation-id="formField-startDate"><label>From*</label>
          <div role="group" aria-labelledby="cv1"><span id="cv1">current value is MM/YYYY</span>
            <div data-automation-id="dateInputWrapper">
              <input data-automation-id="dateSectionMonth-input" aria-required="true"><input data-automation-id="dateSectionYear-input">
            </div>
          </div>
        </div>
      </div>
    </div>`);
  const fields = await readPage(page);
  const date = fields.find((f) => f.kind === 'date');
  assert.equal(date.section, 'Work Experience 1');
  assert.equal(date.label, 'From');
  assert.deepEqual(Object.keys(date.parts), ['month', 'year']);
  assert.equal(fields.find((f) => f.label === 'Job Title').required, true);
});

test('a dropdown reads its question, not its current value', async () => {
  await load(`
    <div data-automation-id="applyFlowPage">
      <div data-automation-id="formField-device"><label id="l1">Phone Device Type*</label>
        <button aria-haspopup="listbox" aria-labelledby="l1 v1"><span id="v1">Select One</span></button></div>
    </div>`);
  const [q] = await readPage(page);
  assert.equal(q.kind, 'select');
  assert.equal(q.label, 'Phone Device Type');
  assert.equal(q.filled, false);
});

// ── Pure helpers ─────────────────────────────────────────────────────────────

test('dates in every form the answers use', () => {
  assert.deepEqual(dateParts('May 2028'), { month: '05', day: '01', year: '2028' });
  assert.deepEqual(dateParts('09/2024'), { month: '09', day: '01', year: '2024' });
  assert.deepEqual(dateParts('12/06/2026'), { month: '12', day: '06', year: '2026' });
  assert.deepEqual(dateParts('2028-05-01'), { year: '2028', month: '05', day: '01' });
  assert.equal(dateParts('soon'), null);
});

test('Workday URLs: detected, tracking stripped, apply suffix dropped', () => {
  assert.equal(isWorkday('https://acme.wd5.myworkdayjobs.com/x'), true);
  assert.equal(isWorkday('https://boards.greenhouse.io/x'), false);
  assert.equal(workdayPostingUrl('https://acme.wd1.myworkdayjobs.com/Ext/job/X_R1/apply/applyManually?utm_source=S'), 'https://acme.wd1.myworkdayjobs.com/Ext/job/X_R1');
});

test('work history comes from cv.md: one employer with its department, several employers listed', () => {
  const root = mkdtempSync(join(tmpdir(), 'wd-cv-'));
  writeFileSync(join(root, 'cv.md'), [
    '# Test Person', '## Education', '### Some University', '## Experience',
    '### Some University • Department of Physics — Springfield, IL', '**Lab Assistant**', 'Aug 2026 – Present', '- Helps in the lab.',
    '### Shop A • Shop B — Shelbyville, IL', '**Retail**', 'Sep 2022 – May 2026', '- Sold things.', '- Stocked shelves.',
    '## Skills', '- none',
  ].join('\n'));
  const jobs = cvExperience(root);
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs[0], { company: 'Some University', title: 'Lab Assistant', location: 'Springfield, IL', current: true, from: '08/2026', to: '', description: 'Helps in the lab.' });
  assert.equal(jobs[1].company, 'Shop A, Shop B');
  assert.equal(jobs[1].to, '05/2026');
  assert.equal(jobs[1].description, 'Sold things.\nStocked shelves.');
});

test('verification mail: the activation link is found through quoted-printable HTML', () => {
  const raw = [
    'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: quoted-printable', '',
    '<p>Verify your candidate account</p><a href=3D"https://acme.wd5.myworkdayjobs.com/E=',
    'xt/activate/abc123TOKEN/?redirect=3D%2FExt%2Fjob%2FX&amp;x=3D1">Verify</a>',
    '<a href=3D"https://www.workday.com/en-us/privacy.html">Privacy</a>',
  ].join('\r\n');
  const found = extractWorkdayVerification(decodeMail(raw), 'acme.wd5.myworkdayjobs.com');
  assert.deepEqual(found, { link: 'https://acme.wd5.myworkdayjobs.com/Ext/activate/abc123TOKEN/?redirect=%2FExt%2Fjob%2FX&x=1' });
});

test('verification mail: a one-time code when there is no link', () => {
  assert.deepEqual(extractWorkdayVerification('Your verification code is: 48213X. It expires soon.'), { code: '48213X' });
  assert.equal(extractWorkdayVerification('Thanks for applying to Acme.'), null);
});

test('generated passwords meet Workday rules and differ every time', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const pw = generatePassword();
    assert.equal(pw.length, 20);
    for (const re of [/[A-Z]/, /[a-z]/, /\d/, /[!@#$%^&*]/]) assert.match(pw, re);
    seen.add(pw);
  }
  assert.equal(seen.size, 200);
});

// ── Recovering from rejected fields (Leidos: LinkedIn without www) ───────────

test('LinkedIn links are written the way Workday validates them', () => {
  const q = { label: 'LinkedIn:' };
  assert.equal(fitValue(q, 'https://linkedin.com/in/someone'), 'https://www.linkedin.com/in/someone');
  assert.equal(fitValue(q, 'linkedin.com/in/someone'), 'https://www.linkedin.com/in/someone');
  assert.equal(fitValue(q, 'https://www.linkedin.com/in/someone'), 'https://www.linkedin.com/in/someone');
  assert.equal(fitValue({ label: 'Website' }, 'https://linkedin.com/in/x'), 'https://linkedin.com/in/x');
});

test('a rejected page: LinkedIn is fixed, an optional field is cleared, a required one is reported', async () => {
  const field = (id, label, value, required) => `<label for="${id}">${label}</label><input id="${id}" value="${value}" aria-required="${required}" aria-invalid="true" aria-describedby="e-${id}"><p id="e-${id}" data-automation-id="inputAlert">Error: Invalid ${label}</p>`;
  await load(`<div data-automation-id="applyFlowPage">${bar('My Experience')}
    ${field('li', 'LinkedIn:', 'https://linkedin.com/in/someone', 'false')}
    ${field('tw', 'Twitter:', 'not a url', 'false')}
    ${field('gpa', 'GPA', '9', 'true')}</div>`);
  const log = [];
  const unfixed = await repairInvalid(page, log, 'My Experience');
  assert.equal(await page.locator('#li').inputValue(), 'https://www.linkedin.com/in/someone');
  assert.equal(await page.locator('#tw').inputValue(), '');
  assert.equal(await page.locator('#gpa').inputValue(), '9');
  assert.deepEqual(unfixed, ['GPA: Invalid GPA']);
  assert.deepEqual(log.map((l) => l.rule), ['format-fix', 'cleared']);
});

// ── Leidos, 2026-12-06: today's date as degree completion, "Female" as gender ─

function rulesFrom(yaml) {
  const dir = mkdtempSync(join(tmpdir(), 'wd-rules-'));
  writeFileSync(join(dir, 'answers.yml'), yaml);
  return loadRules(join(dir, 'answers.yml'));
}
const RULES = rulesFrom(`rules:
  - id: graduation
    q: 'expected graduation'
    answer: May 2028
    source: cv.md
  - id: demographic_decline
    q: '^(gender|race)'
    choose: ['decline|prefer not']
    source: decline
`);

test('"Not Declared" counts as declining', () => {
  for (const o of ['Not Declared', 'I choose not to disclose', 'I do not wish to answer', 'Decline to self-identify']) assert.match(o, DECLINE);
  for (const o of ['Female', 'Male', 'No']) assert.doesNotMatch(o, DECLINE);
});

const dateField = (label, month = '', year = '') => `
  <div data-automation-id="formField-q"><label>${label}*</label>
    <div data-automation-id="dateInputWrapper">
      <input data-automation-id="dateSectionMonth-input" aria-required="true" value="${month}"><input data-automation-id="dateSectionYear-input" value="${year}">
    </div></div>`;
const genderRadios = (checked = '') => `
  <fieldset><legend>Gender*</legend>
    ${['Female', 'Male', 'Not Declared'].map((o, i) => `<input type="radio" name="g" id="g${i}" aria-required="true"${o === checked ? ' checked' : ''}><label for="g${i}">${o}</label>`).join('')}
  </fieldset>`;
const datePicked = () => page.evaluate(() => [...document.querySelectorAll('input[data-automation-id^="dateSection"]')].map((e) => e.value).join('/'));
const radioPicked = () => page.evaluate(() => document.querySelector('input[name="g"]:checked')?.nextElementSibling.textContent || '');

test('a degree completion date is your expected graduation, never today', async () => {
  await load(`<div data-automation-id="applyFlowPage">${bar('Application Questions 1 of 2')}${dateField('5a. Expected degree completion date.')}</div>`);
  const log = [];
  await fillPage(page, { rules: RULES, company: 'Acme', title: 'Intern', step: 'Application Questions 1 of 2' }, log);
  assert.equal(await datePicked(), '05/2028');
});

test('an unknown required date is left for you, not filled with today', async () => {
  await load(`<div data-automation-id="applyFlowPage">${bar('Application Questions 1 of 2')}${dateField('Date of last physical exam')}</div>`);
  const blockers = await fillPage(page, { rules: RULES, company: 'Acme', title: 'Intern', step: 'Application Questions 1 of 2' }, []);
  assert.equal(await datePicked(), '/');
  assert.equal(blockers.length, 1);
});

test('gender with no matching decline pattern still declines, never picks the first option', async () => {
  await load(`<div data-automation-id="applyFlowPage">${bar('Voluntary Disclosures')}${genderRadios()}</div>`);
  await fillPage(page, { rules: RULES, company: 'Acme', title: 'Intern', step: 'Voluntary Disclosures' }, []);
  assert.equal(await radioPicked(), 'Not Declared');
});

test('a draft with a wrong date or gender is corrected on the next run', async () => {
  await load(`<div data-automation-id="applyFlowPage">${bar('Application Questions 1 of 2')}${dateField('Expected degree completion date', '12', '2026')}${genderRadios('Female')}</div>`);
  const log = [];
  await fillPage(page, { rules: RULES, company: 'Acme', title: 'Intern', step: 'Application Questions 1 of 2' }, log);
  assert.equal(await datePicked(), '05/2028');
  assert.equal(await radioPicked(), 'Not Declared');
  assert.ok(log.some((l) => /replaced "12\/2026"/.test(l.source)));
});

// ── Several windows at once: one human step at a time ────────────────────────

test('only one window holds the turn; it passes on when released', () => {
  const root = mkdtempSync(join(tmpdir(), 'wd-turn-'));
  mkdirSync(join(root, 'data', 'auto-apply'), { recursive: true });
  assert.equal(tryTakeTurn(root, 'Acme'), true);
  assert.equal(tryTakeTurn(root, 'Acme'), true, 'the holder keeps it');
  assert.equal(tryTakeTurn(root, 'Globex'), false, 'a second window waits');
  assert.equal(turnOwner(root), 'Acme');
  releaseTurn(root);
  assert.equal(tryTakeTurn(root, 'Globex'), true);
  releaseTurn(root);
});

test('a turn left by a process that died is taken over', () => {
  const root = mkdtempSync(join(tmpdir(), 'wd-turn-'));
  const dir = join(root, 'data', 'auto-apply', 'human-turn.lock');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: 999999, who: 'Crashed', at: Date.now() }));
  assert.equal(tryTakeTurn(root, 'Acme'), true);
  assert.equal(turnOwner(root), 'Acme');
  releaseTurn(root);
});

test('a demographic check-if-true box is left unchecked and does not block (Toro)', async () => {
  await load(`<div data-automation-id="applyFlowPage">${bar('Voluntary Disclosures')}<input type="checkbox" id="h" aria-required="true"><label for="h">Please check if you are Hispanic or Latino.*</label></div>`);
  const blockers = await fillPage(page, { rules: RULES, company: 'Acme', title: 'Intern', step: 'Voluntary Disclosures' }, []);
  assert.equal(await page.locator('#h').isChecked(), false);
  assert.deepEqual(blockers, []);
});

// ── ModMed: the phone code's chip read as a choice in the next list ──────────

test('a click-to-open list is answered, and the phone code chip is never touched', async () => {
  const rules = rulesFrom(`rules:
  - id: heard_about
    q: 'how did you hear'
    answer: Simplify internship list
    choose: ['simplify', '^other$']
    source: test
`);
  await load(`<div data-automation-id="applyFlowPage">${bar('My Information')}
    <div data-automation-id="formField-source"><label for="src">How Did You Hear About Us?*</label>
      <div data-automation-id="multiselectInputContainer"><input id="src" data-uxi-widget-type="selectinput" aria-required="true"></div>
      <ul role="listbox" id="srcList" style="display:none">
        ${['Employee Referral', 'Other', 'Third Party Job Boards'].map((o) => `<li role="option" data-automation-id="promptOption">${o}</li>`).join('')}
      </ul></div>
    <div data-automation-id="formField-phoneCode"><label for="pc">Country Phone Code*</label>
      <div data-automation-id="multiselectInputContainer"><input id="pc" data-uxi-widget-type="selectinput">
        <div data-automation-id="selectedItem" role="option">United States of America (+1)</div></div></div>
    </div>
    <script>
      const list = document.getElementById('srcList');
      document.getElementById('src').addEventListener('click', () => { list.style.display = 'block'; });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') list.style.display = 'none'; });
      list.addEventListener('click', (e) => {
        const pill = document.createElement('div');
        pill.setAttribute('data-automation-id', 'selectedItem');
        pill.textContent = e.target.textContent;
        document.querySelector('[data-automation-id="formField-source"]').appendChild(pill);
        list.style.display = 'none';
      });
      document.querySelector('[data-automation-id="formField-phoneCode"] [data-automation-id="selectedItem"]').addEventListener('click', (e) => e.target.remove());
    </script>`);
  const blockers = await fillPage(page, { rules, company: 'Acme', title: 'Intern', step: 'My Information' }, []);
  assert.deepEqual(blockers, []);
  assert.equal(await page.locator('[data-automation-id="formField-source"] [data-automation-id="selectedItem"]').innerText(), 'Other');
  assert.equal(await page.locator('[data-automation-id="formField-phoneCode"] [data-automation-id="selectedItem"]').count(), 1);
});

// ── Travelling: Workday preselects the country the browser is in ─────────────

// Country, phone code and state as Workday draws them; changing the country redraws the state.
const travelForm = (country, code) => `<div data-automation-id="applyFlowPage">${bar('My Information')}
    <div data-automation-id="formField-country"><label for="c">Country*</label><button id="c" aria-haspopup="listbox" aria-required="true">${country}</button></div>
    <div id="region"></div>
    <div data-automation-id="formField-countryPhoneCode"><label for="pc">Country Phone Code*</label>
      <div data-automation-id="multiselectInputContainer"><input id="pc" data-uxi-widget-type="selectinput" aria-required="true">
        <ul id="chips"><li data-automation-id="selectedItem" role="option"><i data-automation-id="DELETE_charm" style="display:inline-block;width:9px;height:9px" onclick="this.parentElement.remove()"></i>${code}</li></ul></div></div>
    <ul role="listbox" id="list"></ul>
    <button data-automation-id="pageFooterNextButton" onclick="window.next?.()">Save and Continue</button></div>
    <script>{
      const list = document.getElementById('list');
      const show = (items, choose) => { list.innerHTML = ''; for (const t of items) { const li = document.createElement('li'); li.setAttribute('role', 'option'); li.textContent = t; li.onclick = () => { list.innerHTML = ''; choose(t); }; list.append(li); } };
      const c = document.getElementById('c');
      const region = () => { document.getElementById('region').innerHTML = /America/.test(c.textContent) ? '<div data-automation-id="formField-countryRegion"><label for="s">State*</label><button id="s" aria-haspopup="listbox" aria-required="true">Select One</button></div>' : '';
        const s = document.getElementById('s'); if (s) s.onclick = () => show(['Alabama', 'Minnesota', 'Wisconsin'], (t) => { s.textContent = t; }); };
      c.onclick = () => show(['Pakistan', 'United States Minor Outlying Islands', 'United States of America'], (t) => { c.textContent = t; region(); });
      document.getElementById('pc').onclick = () => show(['Pakistan (+92)', 'United States Minor Outlying Islands (+1)', 'United States of America (+1)'], (t) => { const li = document.createElement('li'); li.setAttribute('data-automation-id', 'selectedItem'); li.setAttribute('role', 'option'); li.textContent = t; document.getElementById('chips').append(li); });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') list.innerHTML = ''; });
      region();
    }</script>`;
const US = { location: { country: 'United States', timezone: 'America/Chicago' }, candidate: { location: 'Minneapolis, MN' } };

test('Workday\'s own country never stands: country, phone code and state come from the profile', async () => {
  Object.assign(loadProfile(), US);
  await load(travelForm('Pakistan', 'Pakistan (+92)'));
  const log = [];
  assert.deepEqual(await fillPage(page, { rules: [], company: 'Acme', title: 'Intern', step: 'My Information' }, log), []);
  const got = Object.fromEntries((await readPage(page)).map((q) => [q.label, q.value]));
  assert.equal(got.Country, 'United States of America');
  assert.equal(got.State, 'Minnesota');
  assert.match(got['Country Phone Code'], /United States of America \(\+1\)$/);
  assert.doesNotMatch(got['Country Phone Code'], /Pakistan/);
  assert.match(log.find((a) => a.question === 'Country').source, /replaced "Pakistan"/);
});

test('a country that cannot be corrected stops the application', async () => {
  Object.assign(loadProfile(), US);
  await load(travelForm('Pakistan', 'United States of America (+1)').replace(", 'United States of America'], (t) => { c.", '], (t) => { c.'));
  const blockers = await fillPage(page, { rules: [], company: 'Acme', title: 'Intern', step: 'My Information' }, []);
  assert.deepEqual(blockers.map((b) => [b.label, b.required]), [['Country', true]]);
});

test('an older draft at Review with the wrong country goes back and is corrected', async () => {
  Object.assign(loadProfile(), US);
  const ctx = await browser.newContext();
  const pg = await ctx.newPage();
  let country = 'Pakistan';
  await pg.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.searchParams.get('c')) country = u.searchParams.get('c');
    const info = travelForm(country, 'United States of America (+1)').replace('<script>{', "<script>{window.next = () => { location.href = '/review?c=' + encodeURIComponent(document.getElementById('c').textContent); };");
    const review = `<div data-automation-id="applyFlowPage">${bar('Review')}<h3>Address</h3><p>1 Main St</p><p>${country}</p><h3>Phone</h3><button data-automation-id="pageFooterBackButton" onclick="location.href='/info'">Back</button><button data-automation-id="pageFooterNextButton">Submit</button></div>`;
    return route.fulfill({ contentType: 'text/html', body: u.pathname === '/info' ? info : review });
  });
  const res = await drive(pg, { url: 'https://acme.wd1.myworkdayjobs.com/x/job/y/z_R1', root: turnRoot(), rules: [], company: 'Acme', title: 'Intern', dryRun: true, reviewWaitMs: 0, tickMs: 100, recordDir: '', io: { say() {}, notify() {}, hasPassword: () => false } });
  await ctx.close();
  assert.equal(res.outcome, 'review');
  assert.equal(country, 'United States of America');
});

// ── Major: Electrical Engineering is the hard default ───────────────────────

const majorRules = () => rulesFrom(`rules:
  - id: major
    q: '^discipline\\b|\\bmajor\\b|field of study'
    answer: Computer Science and Electrical Engineering
    must: 'electrical|\\beecs\\b|\\bece\\b'
    search: Electrical
    choose: ['electrical engineering.*and.*computer science', '^electrical engineering$', '^electrical engineering\\b', '^electrical (and|&) computer engineering', 'electrical', '^computer engineering$', '^computer science$', '^computer (and|&) information sciences?$']
    choose_all: ['^computer science$', '^electrical engineering$']
    source: test
`);
// A Field of Study prompt that, like Workday's, picks a lone search result by itself.
const majorPrompt = (all, chips = [], { multi = false, delay = 50 } = {}) => `<div data-automation-id="applyFlowPage">${bar('Application Questions')}
    <div data-automation-id="formField-fos"><label for="f">Field of Study*</label><div data-automation-id="multiselectInputContainer">
      <input id="f" data-uxi-widget-type="selectinput" aria-required="true"><ul id="chips"></ul></div></div><ul role="listbox" id="list"></ul></div>
    <script>{
      const all = ${JSON.stringify(all)}; const f = document.getElementById('f'); const list = document.getElementById('list'); const chips = document.getElementById('chips');
      const add = (t) => { ${multi ? '' : "chips.innerHTML = '';"} const li = document.createElement('li'); li.setAttribute('data-automation-id', 'selectedItem'); li.setAttribute('role', 'option'); li.innerHTML = '<i data-automation-id="DELETE_charm" style="display:inline-block;width:9px;height:9px"></i>' + t; li.firstChild.onclick = () => li.remove(); chips.append(li); list.innerHTML = ''; };
      const show = (items) => { list.innerHTML = ''; for (const t of items) { const li = document.createElement('li'); li.setAttribute('role', 'option'); li.textContent = t; li.onclick = () => add(t); list.append(li); } };
      f.addEventListener('click', () => show(all.slice(0, 2)));
      f.addEventListener('keydown', (e) => { if (e.key !== 'Enter') return; const hits = all.filter((t) => t.toLowerCase().includes(f.value.toLowerCase())); setTimeout(() => (hits.length === 1 ? add(hits[0]) : show(hits)), ${delay}); });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') list.innerHTML = ''; });
      ${JSON.stringify(chips)}.forEach(add);
    }</script>`;
const LIST = ['Accounting', 'Aviation Computer Science', 'Computer Science', 'Computer and Information Science', 'Electrical Technology'];
for (const [name, all, chips, opts, want] of [
  ['a lone result Workday picks by itself is the answer, even on a slow connection', [...LIST, 'Electrical Engineering'], [], { multi: true, delay: 3000 }, 'Electrical Engineering'],
  ['Computer Science from an earlier application is replaced', [...LIST, 'Electrical Engineering'], ['Computer Science'], {}, 'Electrical Engineering'],
  ['both majors may stand together, nothing else beside them', [...LIST, 'Electrical Engineering'], ['Accounting', 'Computer Science'], { multi: true }, 'Computer Science, Electrical Engineering'],
  ['a combined major stands', [...LIST, 'Electrical Engineering and Computer Science', 'Electrical Engineering'], ['Electrical Engineering and Computer Science'], {}, 'Electrical Engineering and Computer Science'],
  ['without any electrical option, one computing major at most', ['Accounting', 'Computer Science', 'History'], [], { multi: true }, 'Computer Science'],
]) {
  test(`major: ${name}`, async () => {
    await load(majorPrompt(all, chips, opts));
    assert.deepEqual(await fillPage(page, { rules: majorRules(), company: 'Acme', title: 'Software Intern', step: 'Application Questions' }, []), []);
    assert.equal((await readPage(page))[0].value, want);
  });
}

test('major: dropdowns and checkboxes pick Electrical Engineering even when several options match', () => {
  const rules = majorRules();
  const ask = (kind, options) => decide(rules, { label: 'What is your major?', kind, required: true, options }, { company: 'Acme', title: 'Software Intern' }).value;
  assert.equal(ask('select', ['Computer Science', 'Electrical Engineering - Power', 'Electrical Engineering - Systems']), 'Electrical Engineering - Power');
  assert.equal(ask('radio', ['Computer Science', 'Electrical Engineering']), 'Electrical Engineering');
  assert.deepEqual(ask('checkbox-group', ['Computer Science', 'Electrical Engineering', 'Other']), ['Computer Science', 'Electrical Engineering']);
  assert.equal(ask('checkbox-group', ['Computer Science', 'Electrical & Computer Engineering']), 'Electrical & Computer Engineering');
});

// ── /auto-apply: Workday windows side by side, one asking you at a time ──────

const turnRoot = () => { const r = mkdtempSync(join(tmpdir(), 'wd-turn-')); mkdirSync(join(r, 'data', 'auto-apply'), { recursive: true }); return r; };

test('/auto-apply treats Workday postings as reachable, applying at the posting', () => {
  const url = 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/US-TX-Austin/AI-Intern_JR2027170?utm_source=Simplify&ref=Simplify';
  assert.equal(atsOf(url), 'workday');
  assert.equal(applyUrl(url), 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/US-TX-Austin/AI-Intern_JR2027170');
  assert.equal(atsOf('https://job-boards.greenhouse.io/acme/jobs/1'), 'greenhouse');
});

test('one process with several windows: each releases only its own turn', () => {
  const root = turnRoot();
  assert.equal(tryTakeTurn(root, 'Acme'), true);
  assert.equal(tryTakeTurn(root, 'Globex'), false);
  releaseTurn(root, 'Globex');
  assert.equal(turnOwner(root), 'Acme', "Globex can't give away Acme's turn");
  releaseTurn(root, 'Acme');
  assert.equal(turnOwner(root), '');
});

test('a holder that stops refreshing loses the turn; one that refreshes keeps it', () => {
  const root = turnRoot();
  const dir = join(root, 'data', 'auto-apply', 'human-turn.lock');
  assert.equal(tryTakeTurn(root, 'Acme'), true);
  const owner = JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8'));
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ ...owner, at: Date.now() - 2 * 60 * 1000 }));
  touchTurn(root, 'Acme');
  assert.equal(tryTakeTurn(root, 'Globex'), false, 'refreshed, still held');
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ ...owner, at: Date.now() - 4 * 60 * 1000 }));
  assert.equal(tryTakeTurn(root, 'Globex'), true, 'silent for 4 min, taken over');
  releaseTurn(root, 'Globex');
});

test('windows open one at a time, never while another holds your attention', async () => {
  const root = turnRoot();
  assert.equal(tryTakeTurn(root, 'Review at Acme'), true);
  const opened = [];
  const a = quietly(root, 'opening A', async () => { opened.push('A'); });
  const b = quietly(root, 'opening B', async () => { opened.push('B'); });
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual(opened, [], 'nothing opens while Review holds the turn');
  releaseTurn(root, 'Review at Acme');
  await Promise.all([a, b]);
  assert.deepEqual(opened.sort(), ['A', 'B']);
  assert.equal(turnOwner(root), '');
});

test('Review waits for the turn, then holds it until you submit', async () => {
  const root = turnRoot();
  const recordDir = mkdtempSync(join(tmpdir(), 'wd-rec-'));
  const ctx = await browser.newContext();
  const pg = await ctx.newPage();
  await pg.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: `<div data-automation-id="applyFlowPage">${bar('Review')}<button data-automation-id="pageFooterNextButton">Submit</button></div>` }));
  assert.equal(tryTakeTurn(root, 'Globex password'), true);
  const run = drive(pg, { url: 'https://acme.wd1.myworkdayjobs.com/en-US/careers/job/X/Intern_R1', root, company: 'Acme', recordDir, dryRun: true, reviewWaitMs: 60000, who: 'Acme review', rules: [] });
  await new Promise((r) => setTimeout(r, 5000));
  assert.equal(turnOwner(root), 'Globex password', 'Review waits while another window has you');
  releaseTurn(root, 'Globex password');
  await new Promise((r) => setTimeout(r, 5000));
  assert.equal(turnOwner(root), 'Acme review', 'then Review takes the turn');
  assert.equal(tryTakeTurn(root, 'opening Initech'), false, 'and no new window can open meanwhile');
  await pg.evaluate(() => { document.body.innerHTML = '<h2>Thank you for applying</h2>'; });
  const result = await run;
  assert.equal(result.outcome, 'sent');
  assert.equal(turnOwner(root), '', 'given back once submitted');
  await ctx.close();
});

// ── Password reset by email ──────────────────────────────────────────────────

test('the reset email gives its passwordreset link; a verification lookup ignores it', () => {
  const mail = 'Click this link to reset your password\nhttps://acme.wd1.myworkdayjobs.com/External/passwordreset/abc123def456ghi789jkl012mno345/?redirect=%2Fen-US%2FExternal%2FuserHome\nThe link will expire after 2 hours.';
  assert.deepEqual(extractWorkdayVerification(mail, 'acme.wd1.myworkdayjobs.com', 'reset'),
    { link: 'https://acme.wd1.myworkdayjobs.com/External/passwordreset/abc123def456ghi789jkl012mno345/?redirect=%2Fen-US%2FExternal%2FuserHome' });
  assert.equal(extractWorkdayVerification(mail, 'acme.wd1.myworkdayjobs.com'), null, 'never used as a verification link');
  const verify = 'Verify your candidate account https://acme.wd1.myworkdayjobs.com/External/activate/tok123456789/?redirect=x';
  assert.equal(extractWorkdayVerification(verify, 'acme.wd1.myworkdayjobs.com', 'reset'), null, 'and the other way round');
});

test('the page a reset link opens reads as reset-password, not create-account', async () => {
  const ctx = await browser.newContext();
  const pg = await ctx.newPage();
  await pg.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<h2>Reset Password</h2><input type="password" data-automation-id="password"><input type="password" data-automation-id="verifyPassword"><button>Reset Password</button>' }));
  await pg.goto('https://acme.wd1.myworkdayjobs.com/External/passwordreset/abc123/');
  assert.equal((await classify(pg)).state, 'reset-password');
  await ctx.close();
});

test('a held window does nothing at all: clicks, typing and navigation wait until released', async () => {
  const ctx = await browser.newContext();
  const pg = await ctx.newPage();
  await pg.setContent('<input id="a"><button id="b" onclick="this.textContent=\'clicked\'">go</button>');
  let held = true;
  setHold(pg, () => held);
  const order = [];
  const typing = pg.locator('#a').fill('hello').then(() => order.push('fill'));
  const clicking = pg.locator('#b').click().then(() => order.push('click'));
  const keys = pg.keyboard.type('x').then(() => order.push('keys'));
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(order, [], 'nothing happens while held');
  assert.equal(await pg.locator('#a').inputValue(), '');
  held = false;
  await Promise.all([typing, clicking, keys]);
  assert.equal(await pg.locator('#b').innerText(), 'clicked');
  await ctx.close();
});

test('a posting maps to its job API address, with or without a locale', () => {
  assert.equal(workdayApiUrl('https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/US-TX-Austin/AI-Intern_JR1?utm_source=x'),
    'https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/job/US-TX-Austin/AI-Intern_JR1');
  assert.equal(workdayApiUrl('https://modmed.wd501.myworkdayjobs.com/ModMed12/job/Boca-Raton-FL/Intern_R5148'),
    'https://modmed.wd501.myworkdayjobs.com/wday/cxs/modmed/ModMed12/job/Boca-Raton-FL/Intern_R5148');
  assert.equal(workdayApiUrl('https://acme.wd1.myworkdayjobs.com/careers'), null);
});

test('the job API: removed postings (403 S22) are closed, rate limits retry, open ones open', () => {
  assert.equal(postingStatusOf(403, { errorCode: 'S22', message: 'permission denied' }), 'closed');
  assert.equal(postingStatusOf(404, null), 'closed');
  assert.equal(postingStatusOf(429, null), 'retry');
  assert.equal(postingStatusOf(200, { jobPostingInfo: { title: 'Intern' } }), 'open');
  assert.equal(postingStatusOf(200, { jobPostingInfo: { canApply: false } }), 'closed');
  assert.equal(postingStatusOf(403, { errorCode: 'S1' }), 'unknown');
});

test('no window ever saves or restores storageState (it flashes a tab through every saved site)', () => {
  for (const f of ['workday-try.mjs', 'auto-apply.mjs']) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace(/\/\/.*$/gm, '');
    assert.ok(!/storageState\s*[(:]/.test(src), `${f} uses storageState`);
  }
});
