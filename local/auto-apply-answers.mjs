/**
 * local/auto-apply-answers.mjs — decides what /auto-apply may answer on a form.
 *
 * The rule is "answer from a stated fact or stop". Nothing here guesses: a
 * question with no rule, or a multiple-choice question where no regex singles
 * out exactly one option, blocks the application instead.
 */

import { readFileSync } from 'node:fs';
import * as yaml from 'js-yaml';

// Hadi's stated availability per term, 2026-11-02. Fall and winter cross into the next year.
const TERMS = { spring: ['January 20', 'May 20'], summer: ['May 12', 'September 6'], fall: ['September 1', 'January 15'], winter: ['December 23', 'January 18'] };

/** Start and end dates for the term a posting names, defaulting to the next summer. */
export function termDates(title = '', now = new Date()) {
  const t = title.toLowerCase();
  const term = ['spring', 'summer', 'fall', 'winter'].find((x) => t.includes(x)) || (t.includes('autumn') ? 'fall' : 'summer');
  const stated = /\b(20\d\d)\b/.exec(t);
  const [startDay, endDay] = TERMS[term];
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

// Hadi's portfolio, by role type (stated 2026-11-03). Mixed or unclear titles get the main page.
const HARDWARE_ROLE = /electrical|hardware|embedded|firmware|fpga|asic|rtl|verilog|digital design|design verification|silicon|analog|power|avionics|pcb|circuit|test engineer|mechatronic/i;
const SOFTWARE_ROLE = /software|\bswe\b|developer|frontend|front-end|backend|back-end|full[ -]?stack|mobile|\bweb\b|\bdata\b|machine learning|\bml\b|\bai\b|cloud|devops|security engineer/i;

export function portfolioFor(title = '') {
  const hw = HARDWARE_ROLE.test(title);
  const sw = SOFTWARE_ROLE.test(title);
  if (hw && !sw) return 'https://hadiahm.ad/hw';
  if (sw && !hw) return 'https://hadiahm.ad/sw';
  return 'https://hadiahm.ad/';
}

const fillTerm = (text, dates) => String(text)
  .replaceAll('{portfolio}', dates.portfolio || 'https://hadiahm.ad/')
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
    chooseRe: (rule.choose || []).map((c) => new RegExp(c, 'i')),
  }));
}

export function matchingRules(rules, label) {
  return rules.filter((rule) => rule.qRe.test(label) && !(rule.notRe && rule.notRe.test(label)));
}

export function findRule(rules, label) {
  return matchingRules(rules, label)[0] || null;
}

function pickOption(rule, options, dates) {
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
    for (const candidate of matchingRules(rules, q.label)) {
      const picked = pickOption(candidate, options, dates);
      if (picked) return { action: 'answer', value: picked, rule: candidate };
    }
    return { action: 'block', why: `no option safely matches rule ${rule.id}` };
  }

  if (rule.answer === undefined) return { action: 'block', why: `rule ${rule.id} has no text answer` };
  return { action: 'answer', value: fillTerm(rule.answer, dates), rule };
}
