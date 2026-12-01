import { Site } from '@ever-jobs/models';

export interface CompanyUrlResolution {
  site?: Site;
  slug?: string;
}

/**
 * Known canonical ATS board hosts. The first non-empty path segment is
 * treated as the board slug when the site uses a /{slug} URL layout.
 */
const COMPANY_URL_HOST_SITE_MAP: Record<string, Site> = {
  'boards.greenhouse.io': Site.GREENHOUSE,
  'job-boards.greenhouse.io': Site.GREENHOUSE,
  'jobs.ashbyhq.com': Site.ASHBY,
  'jobs.lever.co': Site.LEVER,
  'careers.kula.ai': Site.KULA_AI,
};

/**
 * Greenhouse embed URLs (`/embed/job_board?for=<slug>`,
 * `/embed/job_app?for=<slug>&token=...`) name the board in the `for` query
 * parameter; the first path segment there is the literal 'embed'.
 */
const GREENHOUSE_EMBED_SEGMENT = 'embed';

/**
 * Derive a `Site` token and optional `companySlug` from a canonical ATS
 * career-board URL. Returns an empty object when the host is not a known
 * ATS board host or the URL cannot be parsed.
 *
 * On the Greenhouse hosts, an `/embed/...` URL takes the slug from the
 * trimmed `for` query parameter; without a non-empty `for` it returns the
 * site with no slug, so the plugin reports the missing slug instead of
 * searching the board 'embed'.
 *
 * Examples:
 *   https://boards.greenhouse.io/vast
 *     → { site: Site.GREENHOUSE, slug: 'vast' }
 *   https://jobs.ashbyhq.com/northwoodspace
 *     → { site: Site.ASHBY, slug: 'northwoodspace' }
 *   https://job-boards.greenhouse.io/trueanomalyinc/jobs/123
 *     → { site: Site.GREENHOUSE, slug: 'trueanomalyinc' }
 *   https://boards.greenhouse.io/embed/job_board?for=stripe
 *     → { site: Site.GREENHOUSE, slug: 'stripe' }
 *   https://job-boards.greenhouse.io/embed/job_app?for=acme&token=1
 *     → { site: Site.GREENHOUSE, slug: 'acme' }
 *   https://boards.greenhouse.io/embed/job_board
 *     → { site: Site.GREENHOUSE }
 */
export function resolveCompanyUrl(url: string | undefined): CompanyUrlResolution {
  if (!url || typeof url !== 'string') {
    return {};
  }

  let normalized = url.trim();
  if (!normalized) {
    return {};
  }

  if (!/^https?:\/\//i.test(normalized)) {
    normalized = `https://${normalized}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return {};
  }

  const host = parsed.hostname.toLowerCase();
  const site = COMPANY_URL_HOST_SITE_MAP[host];
  if (!site) {
    return {};
  }

  const slug = parsed.pathname
    .split('/')
    .map((segment) => segment.trim())
    .find((segment) => segment.length > 0);

  if (site === Site.GREENHOUSE && slug === GREENHOUSE_EMBED_SEGMENT) {
    const board = parsed.searchParams.get('for')?.trim();
    return board ? { site, slug: board } : { site };
  }

  return { site, slug };
}
