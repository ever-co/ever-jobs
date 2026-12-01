export const JOBICY_API_URL = 'https://jobicy.com/api/v2/remote-jobs';
export const JOBICY_HEADERS: Record<string, string> = {
  Accept: 'application/json',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129 Safari/537.36',
};

/**
 * The `geo` values the Jobicy API accepts (T-2981). Any other value — a city
 * such as `New York` or `london` — is rejected with HTTP 400 "Invalid 'geo'
 * value". Static copy of the `geoSlug` list from
 * `GET https://jobicy.com/api/v2/remote-jobs?get=locations` (55 slugs, 2026-12-01).
 */
export const JOBICY_GEO_SLUGS: ReadonlySet<string> = new Set([
  'anywhere',
  'apac',
  'emea',
  'latam',
  'argentina',
  'australia',
  'austria',
  'belgium',
  'brazil',
  'bulgaria',
  'canada',
  'china',
  'costa-rica',
  'croatia',
  'cyprus',
  'czechia',
  'denmark',
  'estonia',
  'europe',
  'finland',
  'france',
  'germany',
  'greece',
  'hong-kong',
  'hungary',
  'ireland',
  'israel',
  'italy',
  'japan',
  'latvia',
  'lithuania',
  'malaysia',
  'mexico',
  'netherlands',
  'new-zealand',
  'norway',
  'philippines',
  'poland',
  'portugal',
  'romania',
  'serbia',
  'singapore',
  'slovakia',
  'slovenia',
  'south-korea',
  'spain',
  'sweden',
  'switzerland',
  'thailand',
  'turkiye',
  'united-arab-emirates',
  'uk',
  'ukraine',
  'usa',
  'vietnam',
]);

/**
 * Common names for a Jobicy geo that its slug does not spell (T-2981), keyed by
 * the lower-cased location with single spaces.
 *
 * `remote` is deliberately absent. Jobicy lists only remote jobs and reads
 * `geo=remote` as no filter (every job), while `geo=anywhere` keeps only jobs
 * open worldwide. So a `Remote` location sends no `geo` and still searches every
 * job, as it did before T-2981. `worldwide` is Jobicy's own alias of `anywhere`.
 */
export const JOBICY_GEO_ALIASES: ReadonlyMap<string, string> = new Map([
  ['united states', 'usa'],
  ['us', 'usa'],
  ['america', 'usa'],
  ['united kingdom', 'uk'],
  ['great britain', 'uk'],
  ['england', 'uk'],
  ['worldwide', 'anywhere'],
]);
