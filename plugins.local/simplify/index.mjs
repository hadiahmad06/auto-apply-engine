// @ts-check
// simplify — internship roles from the public SimplifyJobs GitHub lists.
//
// Each row links to the employer's own posting, so the scanner's normal title,
// location, age and dedup filters apply unchanged. Closed rows carry no apply
// link and are skipped.

const DEFAULT_REPO = 'Summer2027-Internships';
const DEFAULT_SECTIONS = ['Software Engineering', 'Hardware Engineering'];
const DAY_MS = 86_400_000;

const decodeEntities = (s) => s
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'")
  .replace(/&nbsp;/g, ' ');

// Strip tags and the status icons the list adds to names (sponsorship, citizenship, FAANG+).
const cleanText = (html) => decodeEntities(html.replace(/<[^>]*>/g, ' '))
  .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
  .replace(/\s+/g, ' ')
  .trim();

const cellsOf = (row) => [...row.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);

// The employer link is the first href that is not Simplify's own autofill page.
function applyUrl(cell) {
  for (const m of cell.matchAll(/href="([^"]+)"/gi)) {
    if (!/simplify\.jobs\//.test(m[1])) return decodeEntities(m[1]);
  }
  return null;
}

// "3 locations" rows keep the real cities in a <details> block.
function locationOf(cell) {
  const body = cell.replace(/<summary>[\s\S]*?<\/summary>/gi, '').replace(/<\/?br\s*\/?>/gi, '; ');
  return cleanText(body).replace(/^;\s*|;\s*$/g, '');
}

function postedAtFromAge(age, now) {
  const m = /^(\d+)\s*(d|w|mo|y)/i.exec(age.trim());
  if (!m) return undefined;
  const days = Number(m[1]) * { d: 1, w: 7, mo: 30, y: 365 }[m[2].toLowerCase()];
  return now - days * DAY_MS;
}

/** Split the README into { heading, body } sections at its "## " headings. */
function sectionsOf(markdown) {
  const parts = markdown.split(/^## /m).slice(1);
  return parts.map((p) => {
    const nl = p.indexOf('\n');
    return { heading: p.slice(0, nl), body: p.slice(nl) };
  });
}

/** Exported for the smoke test: parse README text into scanner jobs. */
export function parseListings(markdown, { sections = DEFAULT_SECTIONS, now = Date.now(), source = 'simplify' } = {}) {
  const jobs = [];
  for (const { heading, body } of sectionsOf(markdown)) {
    if (!sections.some((s) => heading.includes(s))) continue;
    let company = '';
    for (const rowMatch of body.matchAll(/<tr>([\s\S]*?)<\/tr>/gi)) {
      const cells = cellsOf(rowMatch[1]);
      if (cells.length < 5) continue;
      const name = cleanText(cells[0]);
      if (name && !/^↳/.test(name)) company = name;
      const url = applyUrl(cells[3]);
      const title = cleanText(cells[1]);
      if (!url || !title || !company) continue;
      jobs.push({
        title,
        url,
        company,
        location: locationOf(cells[2]),
        postedAt: postedAtFromAge(cleanText(cells[4]), now),
        source,
      });
    }
  }
  return jobs;
}

export default {
  provider: {
    id: 'simplify',
    async fetch(entry, ctx) {
      const repo = entry.repo || DEFAULT_REPO;
      if (!/^[A-Za-z0-9._-]+$/.test(repo)) throw new Error(`simplify: invalid repo name "${repo}"`);
      const url = `https://raw.githubusercontent.com/SimplifyJobs/${repo}/dev/README.md`;
      const markdown = await ctx.fetchText(url);
      return parseListings(markdown, { sections: entry.sections || DEFAULT_SECTIONS });
    },
  },
};
