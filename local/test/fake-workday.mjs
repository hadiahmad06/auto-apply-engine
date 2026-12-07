// local/test/fake-workday.mjs — a pretend Workday tenant, a pretend inbox, keychain and
// clipboard, and a scripted "you" who does each human step when asked. It runs the real
// driver (drive) end to end with no network, no real accounts, no real clipboard.
//
// The pages carry the same data-automation-id markers as real Workday, so classify()
// reads them the way it reads the real thing.

export const HOST = 'acme.wd1.myworkdayjobs.com';
export const POSTING = `https://${HOST}/External/job/Remote/Intern_R1`;
const BASE = `https://${HOST}/External`;

const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const bar = (step) => `<ol data-automation-id="progressBar"><li data-automation-id="progressBarActiveStep">current step 1 of 3 ${step}</li></ol>`;
const err = (msg) => (msg ? `<div data-automation-id="errorMessage">${esc(msg)}</div>` : '');
const go = (path) => `location.href='${BASE}${path}?'+new URLSearchParams(Object.fromEntries([...document.querySelectorAll('input')].filter(i=>i.name).map(i=>[i.name,i.type==='checkbox'?String(i.checked):i.value]))).toString()`;

/**
 * One fake tenant. Options:
 *  start: 'create' | 'signin'   which form Workday shows first
 *  verify: true                 new accounts must open the emailed link before signing in
 *  mailDelayMs: 0               how long the verification email takes
 *  resetMail: true              whether a reset request sends an email
 *  accounts: { email: { pw, verified } }
 */
export function fakeTenant({ start = 'create', verify = true, mailDelayMs = 0, resetMail = true, accounts = {} } = {}) {
  const state = { accounts: structuredClone(accounts), signedIn: false, mail: [], uid: 100, submitted: false, log: [] };
  const sendMail = (kind, link) => {
    state.uid += 1;
    state.mail.push({ uid: state.uid, kind, link, at: Date.now() + (kind === 'verify' ? mailDelayMs : 0) });
  };

  function page(path, q) {
    const form = (step, inner) => `<html><head><title>Acme</title></head><body>${bar(step)}<div data-automation-id="applyFlowPage">${inner}</div></body></html>`;
    if (/\/job\/Remote\/Intern_R1$/.test(path)) {
      return `<html><body><h2 data-automation-id="jobPostingHeader">Hardware Intern</h2><div data-automation-id="jobPostingDescription">Build things.</div>
        <button data-automation-id="adventureButton" onclick="location.href='${BASE}/job/Remote/Intern_R1/apply'">Apply</button></body></html>`;
    }
    if (/\/apply$/.test(path)) {
      return `<html><body><div role="dialog"><button data-automation-id="applyManually" onclick="location.href='${state.signedIn ? `${BASE}/flow/info` : `${BASE}/login?mode=${start}`}'">Apply Manually</button></div></body></html>`;
    }
    if (path.endsWith('/login')) {
      const mode = q.get('mode') || start;
      if (mode === 'create') {
        return form('Create Account/Sign In', `${err(q.get('err'))}
          <input data-automation-id="email" name="email" value="${esc(q.get('email') || '')}">
          <input type="password" data-automation-id="password" name="pw">
          <input type="password" data-automation-id="verifyPassword" name="pw2">
          <input type="checkbox" data-automation-id="createAccountCheckbox" name="agree">
          <button data-automation-id="createAccountSubmitButton" onclick="${go('/do/create')}">Create Account</button>
          <button data-automation-id="signInLink" onclick="location.href='${BASE}/login?mode=signin'">Sign In</button>`);
      }
      if (mode === 'forgot') {
        return form('Create Account/Sign In', `${q.get('sent') ? '<p>If an account exists, we sent you an email.</p>' : ''}
          <input data-automation-id="email" name="email">
          <button data-automation-id="resetPasswordButton" onclick="${go('/do/forgot')}">Reset Password</button>
          <button data-automation-id="signInLink" onclick="location.href='${BASE}/login?mode=signin'">Sign In</button>`);
      }
      return form('Create Account/Sign In', `${err(q.get('err'))}
        <input data-automation-id="email" name="email">
        <input type="password" data-automation-id="password" name="pw">
        <button data-automation-id="signInSubmitButton" onclick="${go('/do/signin')}">Sign In</button>
        <button data-automation-id="forgotPasswordLink" onclick="location.href='${BASE}/login?mode=forgot'">Forgot your password?</button>
        <button data-automation-id="createAccountLink" onclick="location.href='${BASE}/login?mode=create'">Create Account</button>`);
    }
    if (/\/passwordreset\//.test(path)) {
      return `<html><body><h2>Reset Password</h2><input type="password" data-automation-id="password" name="pw"><input type="password" data-automation-id="verifyPassword" name="pw2">
        <input type="hidden" name="tok" value="${esc(path.split('/passwordreset/')[1].replace(/\/$/, ''))}">
        <button data-automation-id="resetSubmit" onclick="${go('/do/reset')}">Reset Password</button></body></html>`;
    }
    if (path.endsWith('/flow/info')) {
      return form('My Information', `<label for="pn">Preferred Name</label><input id="pn" type="text">
        <button data-automation-id="pageFooterNextButton" onclick="location.href='${BASE}/flow/review'">Save and Continue</button>`);
    }
    if (path.endsWith('/flow/review')) {
      return form('Review', `<p>Check your application.</p><button data-automation-id="pageFooterNextButton" onclick="location.href='${BASE}/do/submit'">Submit</button>`);
    }
    if (path.endsWith('/thanks')) return '<html><body><h2>Thank you for applying</h2></body></html>';
    return '<html><body>Not found</body></html>';
  }

  function action(path, q) {
    const email = q.get('email');
    const acct = state.accounts[email];
    if (path.endsWith('/do/create')) {
      if (acct) return `/login?mode=create&err=${encodeURIComponent('An account already exists with this email address.')}`;
      if (!q.get('pw') || q.get('pw') !== q.get('pw2') || q.get('agree') !== 'true') return `/login?mode=create&err=${encodeURIComponent('Fix the errors on this page.')}`;
      state.accounts[email] = { pw: q.get('pw'), verified: !verify };
      if (verify) sendMail('verify', `${BASE}/activate/v${state.uid + 1}/?redirect=x`);
      state.log.push('created');
      return '/login?mode=signin';
    }
    if (path.endsWith('/do/signin')) {
      if (!acct || acct.pw !== q.get('pw') || !acct.verified) {
        state.log.push('signin-failed');
        return `/login?mode=signin&err=${encodeURIComponent('You may have entered the wrong email address or password or your account might be locked.')}`;
      }
      state.signedIn = true;
      state.log.push('signed-in');
      return '/flow/info';
    }
    if (path.endsWith('/do/forgot')) {
      if (acct && resetMail) sendMail('reset', `${BASE}/passwordreset/r${state.uid + 1}/?redirect=x`);
      state.log.push('reset-requested');
      return '/login?mode=forgot&sent=1';
    }
    if (path.endsWith('/do/reset')) {
      const owner = Object.values(state.accounts)[0];
      if (owner && q.get('pw') && q.get('pw') === q.get('pw2')) { owner.pw = q.get('pw'); owner.verified = true; state.log.push('password-reset'); }
      return '/login?mode=signin';
    }
    if (path.endsWith('/do/submit')) { state.submitted = true; return '/thanks'; }
    return null;
  }

  // Playwright doesn't intercept the request a 302 leads to (it would go to the real
  // internet), so "redirects" here are a page that moves itself.
  const moveTo = (url) => ({ contentType: 'text/html', body: `<html><body><script>location.replace(${JSON.stringify(url)})</script></body></html>` });

  /** Serves the tenant inside a Playwright context. */
  async function serve(context) {
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== HOST) return route.abort();
      if (/\/activate\//.test(url.pathname)) {
        const a = Object.values(state.accounts).find((x) => !x.verified);
        if (a) a.verified = true;
        state.log.push('verified');
        return route.fulfill(moveTo(`${BASE}/login?mode=signin`));
      }
      const next = action(url.pathname, url.searchParams);
      if (next) return route.fulfill(moveTo(`${BASE}${next}`));
      return route.fulfill({ contentType: 'text/html', body: page(url.pathname, url.searchParams) });
    });
  }

  return { state, serve };
}

/** A pretend inbox, keychain and clipboard with the driver's io shape. */
export function fakeIo(tenant, { saved = {} } = {}) {
  const keychain = { ...saved };
  const used = new Set();
  const io = {
    clipboard: '',
    said: [],
    notified: [],
    keychain,
    hasMailAccess: () => true,
    workdayMailBaseline: () => 0,
    newWorkdayVerification: (_root, baseline, { kind = 'verify' } = {}) => {
      const m = tenant.state.mail.find((x) => x.kind === kind && x.uid > (baseline || 0) && !used.has(x.uid) && x.at <= Date.now());
      return m ? { uid: m.uid, link: m.link } : null;
    },
    markWorkdayUsed: (_root, uid) => used.add(uid),
    notify: (title, msg) => io.notified.push(`${title}: ${msg}`),
    say: (msg) => io.said.push(msg),
    hasPassword: (host) => !!keychain[host],
    copyPassword: (host) => { if (!keychain[host]) return false; io.clipboard = keychain[host]; return true; },
    newPassword: (host) => {
      if (keychain[host]) { io.clipboard = keychain[host]; return 'existing'; }
      keychain[host] = `Pw-${Object.keys(keychain).length + 1}-new!`;
      io.clipboard = keychain[host];
      return 'created';
    },
    resetPassword: (host) => { keychain[host] = `Pw-reset-${Date.now() % 1000}!`; io.clipboard = keychain[host]; return true; },
    clearClipboard: () => { io.clipboard = ''; },
    copy: (text) => { io.clipboard = text; },
  };
  return io;
}

/**
 * You, scripted: after each YOUR TURN / READY line, waits a moment (a person reading
 * the prompt), then does what it says with what's on the clipboard. Records any time
 * the page moved between the prompt and the action, the bug where the window "keeps
 * moving" while you paste.
 */
export function fakeYou(page, io, { delayMs = 1200 } = {}) {
  const done = { actions: [], moved: [], stop: false };
  let seen = 0;
  (async () => {
    while (!done.stop) {
      await new Promise((r) => setTimeout(r, 200));
      if (io.said.length <= seen) continue;
      const fresh = io.said.slice(seen);
      seen = io.said.length;
      const prompt = fresh.reverse().find((m) => /YOUR TURN|READY/.test(m));
      if (!prompt || page.isClosed()) continue;
      const urlAtPrompt = page.url();
      await new Promise((r) => setTimeout(r, delayMs));
      if (page.isClosed()) continue;
      if (page.url() !== urlAtPrompt) done.moved.push(`${prompt.trim().slice(0, 60)} | ${urlAtPrompt} -> ${page.url()}`);
      const has = async (id) => (await page.locator(`[data-automation-id="${id}"]`).count()) > 0;
      try {
        if (/Cmd\+L/.test(prompt) && /^https?:/.test(io.clipboard)) {
          done.actions.push('open link');
          await page.goto(io.clipboard);
        } else if (await has('verifyPassword') && await has('createAccountSubmitButton')) {
          done.actions.push('create account');
          await page.fill('[data-automation-id="password"]', io.clipboard);
          await page.fill('[data-automation-id="verifyPassword"]', io.clipboard);
          await page.check('[data-automation-id="createAccountCheckbox"]');
          await page.click('[data-automation-id="createAccountSubmitButton"]');
        } else if (await has('verifyPassword')) {
          done.actions.push('set new password');
          await page.fill('[data-automation-id="password"]', io.clipboard);
          await page.fill('[data-automation-id="verifyPassword"]', io.clipboard);
          await page.click('button');
        } else if (await has('signInSubmitButton')) {
          done.actions.push('sign in');
          await page.fill('[data-automation-id="password"]', io.clipboard);
          await page.click('[data-automation-id="signInSubmitButton"]');
        } else if (/READY/.test(prompt)) {
          done.actions.push('submit');
          await page.click('[data-automation-id="pageFooterNextButton"]');
        }
      } catch (e) { done.actions.push(`failed: ${e.message.split('\n')[0]}`); }
    }
  })();
  return done;
}
