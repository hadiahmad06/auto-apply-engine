/**
 * local/auto-apply-answers.mjs — decides what /auto-apply may answer on a form.
 *
 * The rule is "answer from a stated fact or stop". Nothing here guesses: a
 * question with no rule, or a multiple-choice question where no regex singles
 * out exactly one option, blocks the application instead.
 */

import { readFileSync } from 'node:fs';
import * as yaml from 'js-yaml';

import { loadProfile } from './profile.mjs';


/** Start and end dates for the term a posting names, defaulting to the next summer. */
export function termDates(title = '', now = new Date()) {
  const t = title.toLowerCase();
  const term = ['spring', 'summer', 'fall', 'winter'].find((x) => t.includes(x)) || (t.includes('autumn') ? 'fall' : 'summer');
  const stated = /\b(20\d\d)\b/.exec(t);
  // Availability per term, from config/profile.yml → auto_apply.availability.
  const [startDay, endDay] = loadProfile().terms[term];
  let startYear;
  if (stated) {
    // "Winter 2027" means the break that ends in January 2027.
    startYear = term === 'winter' ? Number(stated[1]) - 1 : Number(stated[1]);
  } else {
    startYear = now.getFullYear();
    if (new Date(`${startDay}, ${startYear}`) < now) startYear += 1;
  }
  const endYear = term === 'fall' || term === 'winter' ? startYear + 1 : startYear;
  const start = `${startDay}, ${startYear}`;
  const end = `${endDay}, ${endYear}`;
  return { term, year: String(stated ? stated[1] : startYear), start, end, range: `${start} - ${end}` };
}

// Portfolio by role type, from config/profile.yml → auto_apply.portfolio. Mixed or unclear titles get default.
const HARDWARE_ROLE = /electrical|hardware|embedded|firmware|fpga|asic|rtl|verilog|digital design|design verification|silicon|analog|power|avionics|pcb|circuit|test engineer|mechatronic/i;
const SOFTWARE_ROLE = /software|\bswe\b|developer|frontend|front-end|backend|back-end|full[ -]?stack|mobile|\bweb\b|\bdata\b|machine learning|\bml\b|\bai\b|cloud|devops|security engineer/i;

export function portfolioFor(title = '') {
  const hw = HARDWARE_ROLE.test(title);
  const sw = SOFTWARE_ROLE.test(title);
  const { portfolio } = loadProfile();
  if (hw && !sw) return portfolio.hardware;
  if (sw && !hw) return portfolio.software;
  return portfolio.default;
}

const fillTerm = (text, dates) => String(text)
  .replaceAll('{portfolio}', dates.portfolio || loadProfile().portfolio.default)
  .replaceAll('{term_range}', dates.range)
  .replaceAll('{term_start}', dates.start)
  .replaceAll('{term_end}', dates.end)
  .replaceAll('{term}', dates.term)
  .replaceAll('{year}', dates.year);

export const CV_EMPLOYERS = /mcdonald|blaze pizza|planet fitness|\btarget\b|walmart|university of minnesota/i;

export function loadRules(path) {
  const parsed = yaml.load(readFileSync(path, 'utf8'));
  return (parsed?.rules || []).map((rule) => ({
    ...rule,
    qRe: new RegExp(rule.q, 'i'),
    notRe: rule.not ? new RegExp(rule.not, 'i') : null,
    mustRe: rule.must ? new RegExp(rule.must, 'i') : null,
    chooseRe: (rule.choose || []).map((c) => new RegExp(c, 'i')),
    chooseAllRe: (rule.choose_all || []).map((c) => new RegExp(c, 'i')),
  }));
}

export function matchingRules(rules, label) {
  return rules.filter((rule) => rule.qRe.test(label) && !(rule.notRe && rule.notRe.test(label)));
}

export function findRule(rules, label) {
  return matchingRules(rules, label)[0] || null;
}

/** The best option for a `must` rule: its choose list in order, first hit wins even when several match. */
export function pickRanked(rule, options) {
  for (const re of rule.chooseRe) {
    const hit = options.find((o) => re.test(o));
    if (hit) return hit;
  }
  return null;
}

/** A question whose answer a `must` rule owns: nothing else may guess it (a yes/no question is not one). */
export const isMust = (rule, options = []) => !!rule?.mustRe && !options.some((o) => /^(yes|no)\b/i.test(o));

function pickOption(rule, options, dates) {
  // "Electrical Engineering - Power" and "- Systems" both match; either beats another major.
  if (rule.mustRe) return pickRanked(rule, options);
  if (rule.only_option && options.length === 1) return options[0];
  const patterns = (rule.choose || []).some((c) => c.includes('{')) ? rule.choose.map((c) => new RegExp(fillTerm(c, dates), 'i')) : rule.chooseRe;
  for (const re of patterns) {
    const hits = options.filter((o) => re.test(o));
    if (hits.length === 1) return hits[0];
  }
  return null;
}

/**
 * @param {{label: string, kind: string, required: boolean, options?: string[]}} q
 * @returns {{action: 'answer', value: string, rule: object}
 *   | {action: 'skip', why: string}
 *   | {action: 'block', why: string}}
 */
export function decide(allRules, q, { company = '', title = '' } = {}) {
  const rules = allRules.filter((r) => !r.only_company || new RegExp(r.only_company, 'i').test(company));
  const rule = findRule(rules, q.label);
  const dates = { ...termDates(title), portfolio: portfolioFor(title) };
  const optionalSkip = (why) => ({ action: 'skip', why });

  if (!rule) return q.required ? { action: 'block', why: 'no stated answer' } : optionalSkip('optional, no stated answer');
  if (!q.required && !rule.optional) return optionalSkip('optional, left blank');
  if (rule.guard_company && CV_EMPLOYERS.test(company)) return { action: 'block', why: 'company is on your CV, so this needs you' };
  if (rule.block_company && new RegExp(rule.block_company, 'i').test(company)) return { action: 'block', why: 'your stated answer differs for this company' };

  if (q.kind === 'file') return { action: 'block', why: 'no file rule' };

  if (q.kind === 'checkbox-single') {
    return rule.tick ? { action: 'answer', value: 'checked', rule } : { action: 'block', why: 'checkbox has no approved rule' };
  }

  if (['select', 'radio', 'combobox', 'buttons', 'checkbox-group'].includes(q.kind)) {
    const options = q.options || [];
    if (!options.length) {
      return rule.answer && q.kind === 'combobox'
        ? { action: 'answer', value: rule.answer, rule }
        : { action: 'block', why: 'no options to choose from' };
    }
    // A multi-select gets every option choose_all names (e.g. both majors), when it lists
    // at least two of them; otherwise the ordered choose list picks one.
    if (q.kind === 'checkbox-group' && rule.chooseAllRe?.length) {
      const all = rule.chooseAllRe.map((re) => options.filter((o) => re.test(o))).filter((h) => h.length === 1).map((h) => h[0]);
      const unique = [...new Set(all)];
      if (unique.length >= 2) return { action: 'answer', value: unique, rule };
    }
    for (const candidate of matchingRules(rules, q.label)) {
      const picked = pickOption(candidate, options, dates);
      if (picked) return { action: 'answer', value: picked, rule: candidate };
    }
    return { action: 'block', why: `no option safely matches rule ${rule.id}` };
  }

  if (rule.answer === undefined) return { action: 'block', why: `rule ${rule.id} has no text answer` };
  return { action: 'answer', value: fillTerm(rule.answer, dates), rule };
}
