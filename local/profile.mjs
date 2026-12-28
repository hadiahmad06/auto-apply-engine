/**
 * local/profile.mjs — the auto-apply engine's personal details, read from
 * config/profile.yml so none of them live in code.
 *
 *   candidate.full_name, phone, email, linkedin, portfolio_url  → resume header, prompts
 *   location.country, timezone → country, phone code and dates on forms (auto-apply-location.mjs)
 *   auto_apply.availability   → start/end dates per term ({term_range} in answers.yml)
 *   auto_apply.portfolio      → {portfolio} link per role type (hardware / software / default)
 *   auto_apply.bold_terms     → terms bolded on the resume when a bullet contains them
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { getCareerOpsRoot } from '../path-resolver.mjs';

// Used only for a term the profile leaves out; /setup asks for the real dates.
const DEFAULT_TERMS = { spring: ['January 15', 'May 15'], summer: ['June 1', 'August 31'], fall: ['September 1', 'December 15'], winter: ['December 20', 'January 10'] };

let cached;
export function loadProfile() {
  if (!cached) {
    const doc = load(readFileSync(join(getCareerOpsRoot(), 'config', 'profile.yml'), 'utf8')) ?? {};
    const c = doc.candidate ?? {};
    const a = doc.auto_apply ?? {};
    const site = c.portfolio_url || c.github || '';
    const url = (v) => (v && !/^https?:\/\//.test(v) ? `https://${v}` : v || '');
    cached = {
      candidate: c,
      location: doc.location ?? {},
      name: c.full_name || 'the candidate',
      fileStem: `${(c.full_name || 'Candidate').trim().replace(/[^A-Za-z0-9]+/g, '_')}_Resume`,
      terms: Object.fromEntries(Object.entries(DEFAULT_TERMS).map(([k, d]) => [k, a.availability?.[k] ?? d])),
      portfolio: {
        default: url(a.portfolio?.default || site),
        hardware: url(a.portfolio?.hardware || a.portfolio?.default || site),
        software: url(a.portfolio?.software || a.portfolio?.default || site),
      },
      boldTerms: a.bold_terms ?? [],
    };
  }
  return cached;
}
