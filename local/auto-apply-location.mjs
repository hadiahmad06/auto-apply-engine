/**
 * local/auto-apply-location.mjs — where you live, from config/profile.yml only.
 *
 * Workday and Greenhouse preselect a country (and its phone code) from wherever the
 * browser happens to be. Travelling must not change an application, so these fields are
 * always set from the profile (location.country, candidate.location) and a form's own
 * default never stands.
 */
import { loadProfile } from './profile.mjs';

const US_STATES = Object.fromEntries('AL:Alabama|AK:Alaska|AZ:Arizona|AR:Arkansas|CA:California|CO:Colorado|CT:Connecticut|DE:Delaware|DC:District of Columbia|FL:Florida|GA:Georgia|HI:Hawaii|ID:Idaho|IL:Illinois|IN:Indiana|IA:Iowa|KS:Kansas|KY:Kentucky|LA:Louisiana|ME:Maine|MD:Maryland|MA:Massachusetts|MI:Michigan|MN:Minnesota|MS:Mississippi|MO:Missouri|MT:Montana|NE:Nebraska|NV:Nevada|NH:New Hampshire|NJ:New Jersey|NM:New Mexico|NY:New York|NC:North Carolina|ND:North Dakota|OH:Ohio|OK:Oklahoma|OR:Oregon|PA:Pennsylvania|RI:Rhode Island|SC:South Carolina|SD:South Dakota|TN:Tennessee|TX:Texas|UT:Utah|VT:Vermont|VA:Virginia|WA:Washington|WV:West Virginia|WI:Wisconsin|WY:Wyoming'.split('|').map((x) => x.split(':')));
const ALIASES = [
  ['United States of America', 'United States', 'USA', 'US'],
  ['United Kingdom', 'UK', 'Great Britain', 'United Kingdom of Great Britain and Northern Ireland'],
];

// "Pakistan (+92)", "United States +1" and "U.S.A." compare as the bare name.
const bare = (s) => String(s || '').replace(/\(?\+\s*\d[\d\s-]*\)?/g, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const names = (country) => (ALIASES.find((a) => a.some((n) => bare(n) === bare(country))) || [country]).map(bare);

const REGION = '(?: ?(?:\\/|or|and) ?(?:region|territory))?';
const COUNTRY = new RegExp(`^(?:current |home )?country${REGION}(?: of residence)?$`, 'i');
const PHONE_CODE = new RegExp(`^(?:country${REGION} (?:phone|calling|dialing) code|phone country(?: code)?|country code)$`, 'i');
const STATE = /^(?:state|province|state ?(?:\/|or) ?province|state ?\/ ?(?:region|territory))$/i;

/** The profile's home, or empty strings for whatever it leaves out. */
export function home(profile = loadProfile()) {
  const country = profile.location?.country || '';
  const code = /,\s*([A-Z]{2})\b/.exec(profile.candidate?.location || '')?.[1] || '';
  const us = names(country).includes('us');
  return { country, state: us ? US_STATES[code] || '' : '', stateCode: us && US_STATES[code] ? code : '', timezone: profile.location?.timezone || undefined };
}

/**
 * What the profile says for a country, phone-code or state field, or null for any other label.
 * same(value) tells whether the form already agrees; pick(options) finds the right choice.
 */
export function locationFact(label, h = home()) {
  const text = String(label || '').replace(/[*✱]/g, '').trim();
  const isCode = PHONE_CODE.test(text);
  const isState = STATE.test(text);
  if (!isCode && !isState && !COUNTRY.test(text)) return null;
  const value = isState ? h.state : h.country;
  if (!value) return null;
  const accepted = isState ? [bare(h.state), bare(h.stateCode)] : names(value);
  const same = (v) => accepted.includes(bare(v));
  return {
    id: isState ? 'profile_state' : isCode ? 'profile_phone_country' : 'profile_country',
    value, search: value, same,
    pick: (options = []) => options.find(same) ?? null,
    source: 'config/profile.yml',
  };
}

const COUNTRY_NAMES = (() => {
  const en = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
  const AZ = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  return new Set(AZ.flatMap((a) => AZ.map((b) => en.of(a + b))).filter(Boolean).map(bare));
})();

/** A country other than yours standing on a line of its own (the Review page's address), or ''. */
export function foreignCountryIn(text, h = home()) {
  if (!h.country) return '';
  const mine = names(h.country);
  return String(text || '').split('\n').map((l) => l.trim())
    .find((l) => COUNTRY_NAMES.has(bare(l)) && !mine.includes(bare(l))) || '';
}
