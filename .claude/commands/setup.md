---
description: First-time setup for this auto-apply engine. Walks a new user through install, CV, LaTeX, profile, answers and a dry run, one step at a time.
---

Arguments: $ARGUMENTS

You are setting this repo up for someone who just cloned it. It is career-ops (see `AGENTS.md`) plus a personal auto-apply engine in `local/`, which fills job application forms **and submits them on its own**. Get the user from a fresh clone to a successful dry run.

## How to run this

- **One step at a time.** Say what the step is in one line, do the parts you can do yourself, then ask **one** question and wait. Never stack questions.
- Each step ends with a check you run. Report it as ✅ or ❌. Move on only after ✅.
- Do the typing for them. Write files yourself from their answers. Only ask them to run a command when it needs their password or their own login.
- Before you start, run `node doctor.mjs --json` and `ls cv.md config/profile.yml portals.yml data/auto-apply/answers.yml data/auto-apply/facts.md data/templates/ 2>&1`. Skip every step whose check already passes, and tell the user which ones you skipped.
- If they say "later" to an optional step, skip it and keep going.
- Every fact about the user comes from them, from their CV, or from documents they give you. Never invent a fact, a number, or an answer to a legal question.

## Step 1: Install

Run these yourself and fix what fails:

1. `node --version` (needs 20 or newer) and `npm install`.
2. `npx playwright install chromium`.
3. **LaTeX engine:** `node install-latex-engine.mjs` installs tectonic next to the scripts, and tectonic downloads LaTeX packages on its own. If that fails, the user can install MacTeX (or TeX Live), which gives `pdflatex`.
4. **Claude CLI for Haiku:** `claude --version`. The engine calls Haiku through it to rank roles and answer form questions. If `claude` is not logged in, ask the user to run `claude auth login` themselves.

Check: `node doctor.mjs` shows no failing check except the ones the next steps fix.

## Step 2: CV (`cv.md`)

Ask for their CV: pasted text, a PDF/DOCX path, or a LinkedIn export. Convert it to `cv.md` **in the exact shape the engine reads**. `parseCv()` in `local/auto-apply.mjs` picks CV entries from this file and never rewrites a word, so the shape matters:

```markdown
# Full Name

## Experience
### Company — City, ST
Job Title
Month YYYY – Month YYYY
- Bullet, written exactly as it should appear on a resume.

## Projects
### Project Name — short context
Role or one-line summary
Month YYYY – Present
- Bullet.

## Education
### School — City, ST
Degree, Major
Month YYYY – Month YYYY
- Relevant Coursework: Course A, Course B, Course C

## Technical Skills
- **Languages:** Python, C, ...
- **Tools:** Git, ...
```

Keep their wording. Reorder, don't rewrite. Every number in a bullet must come from them.

Check: `node --input-type=module -e "import {parseCv} from './local/auto-apply.mjs'; import {readFileSync} from 'fs'; const c=parseCv(readFileSync('cv.md','utf8')); console.log({experience:c.experience.length, projects:c.projects.length, skills:c.skills.length, school:c.education?.name})"` shows non-zero counts and their school.

## Step 3: Profile and targeting

Follow the onboarding in `AGENTS.md` (Steps 2-3): ask its questions one at a time, then write both files with `node onboard-write.mjs`. Also make sure `config/profile.yml` → `candidate` has `full_name`, `email`, `phone`, `linkedin` and `portfolio_url` (or `github`). The resume header is built from those fields.

The engine was built for an **internship** search, which is why `portals.yml` sets `skip_tiers: [entry, mid, senior]`. Ask whether they want internships or full-time roles, and set `skip_tiers` to match.

Then personalize `modes/_profile.md` from their CV (archetypes, what they want, deal-breakers). The engine ranks roles against it.

Check: `node doctor.mjs --json` shows `onboardingNeeded: false` and an empty `unpersonalized`.

## Step 4: Resume template (LaTeX)

1. `mkdir -p data/templates && cp local/starter/cv-template.libertinus-classic.tex data/templates/`.
2. In `config/profile.yml`, set `cv.template: libertinus-classic`.
3. The template has one spot for extra lines under Education (awards, clubs), marked `% Add your own lines here`. Ask if they want any there. If not, leave it.

Check: the dry run in Step 8 builds a PDF at `output/auto/_preflight/`. Open it with the user and ask if it looks right.

## Step 5: Answers and facts

The engine answers form questions from two files. Both are gitignored, so they stay on this machine.

1. `mkdir -p data/auto-apply && cp local/starter/answers.example.yml data/auto-apply/answers.yml && cp local/starter/facts.example.md data/auto-apply/facts.md`.
2. **`facts.md`**: go section by section, one section per question. Most facts come straight from `cv.md` and `config/profile.yml`, so fill those in yourself and only ask about what's missing: work authorization, sponsorship, availability, test scores, and so on.
3. **`answers.yml`**: every `'<fill in>'` gets a value from `facts.md`, `cv.md` or the user. Delete any rule they don't want, and any rule with `only_company` that doesn't apply to them. Set each `source:` to where that answer came from.
4. **Legal-weight questions** (citizenship, work authorization, sponsorship, degree, GPA, criminal history, attestations) get the user's true answer or "prefer not to say". Never a guess.

Check: `node local/auto-apply.mjs queue show` runs without a YAML error.

## Step 6: Replace the previous owner's details in the code

The engine was written for one person, so a few of their details are written into the code. Show the user each spot, then put in their details (or read them from `config/profile.yml`):

- `local/auto-apply-ai.mjs`: the Haiku prompt names the previous owner ("on ... behalf", their location). Replace those with the new user's name and location, or read them from the profile.
- `local/auto-apply-answers.mjs`: `TERMS` (availability dates per term) and the portfolio URLs that `{portfolio}` resolves to. Ask for their dates and site.
- `local/auto-apply.mjs`: the `BOLD` list, terms from the previous owner's CV that get bolded on the resume. Replace it with 10-30 specific terms from the new `cv.md` (tools, numbers, standards), or empty it.
- `.claude/commands/auto-apply.md` and code comments: the previous owner's first name. Replace it with the new user's.

Check: `grep -rn "hadiahm.ad\|Hadi" local/*.mjs .claude/commands/*.md` finds nothing left that would change what the engine sends.

## Step 7: Optional extras

Ask about each in one line. Skipping is fine.

- **Gmail code reading:** some ATSs email a one-time code. With `GMAIL_IMAP_USER` and `GMAIL_APP_PASSWORD` (a Google app password the user creates themselves) in `.env`, the engine reads the code by itself. The user types the password into `.env`, never into chat.
- **`AUTO_APPLY_MIN_SCORE`** (default 60): the lowest match score the engine applies to.
- **`AUTO_APPLY_LEVER=playwright`**: by default, Lever postings are saved for Claude in Chrome, because Lever rejects the automated browser after its captcha.
- **Morning brief:** `local/io.career-ops.morning.plist` is a launchd job with the previous owner's paths in it. Edit the paths before loading it, or skip it.

## Step 8: Dry run

1. Run `node local/auto-apply.mjs run --dry-run` (it scans the portals itself), and keep re-running it until the output has no `CONTINUE` line. A dry run fills forms and builds resumes but **never submits**.
2. Show the user the final "Would send X of Y" block and `data/auto-apply/lists.md`.
3. If a line starts with `STOP:`, fix that setup problem and run again.

Check: at least one role shows "Would send", and the resume PDF from Step 4 looks right to the user.

## Step 9: Going live

Explain plainly, in a few lines:

- `/auto-apply` **submits real applications with no review**, using `answers.yml`, `facts.md` and Haiku. A low-confidence answer still gets sent.
- `/queue show` lists roles waiting on an answer. `/queue log` shows every answer given.
- `/sprint` is the slower mode: it prepares up to 3 applications and the user clicks Submit.

Do not run `/auto-apply` for real yourself. The user starts it by typing `/auto-apply` when they're ready.

End with a short summary of what's set up and what they skipped.
