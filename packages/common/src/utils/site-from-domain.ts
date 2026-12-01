import { Site } from '@ever-jobs/models';

/**
 * Extract the hostname from a raw string that may be a full URL, a protocol-
 * relative URL, or a domain without a scheme (with or without a port, path,
 * query or fragment, e.g. `acme.com/careers`).
 *
 * A string that cannot be parsed as a host is returned trimmed.
 */
function extractHost(domainOrUrl: string): string {
  const trimmed = domainOrUrl.trim();
  let candidate: string;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else if (trimmed.startsWith('//')) {
    candidate = `https:${trimmed}`;
  } else {
    // No scheme (T-2984): parse it as an https URL so a path such as
    // `acme.com/careers` does not stay on the host. A bare domain gives the
    // same host as before.
    candidate = `https://${trimmed}`;
  }
  try {
    return new URL(candidate).hostname;
  } catch {
    return trimmed;
  }
}

/**
 * Normalize a company domain or URL to a bare, comparable host: scheme and path
 * stripped, lower-cased, leading `www.` removed.
 *
 * Shared by `deriveSiteToken` and by the plugin registry's declared-domain index
 * (Spec 5086), so a plugin's declaration and a caller's domain can never
 * disagree about what the host is.
 */
export function normalizeCompanyHost(domainOrUrl: string): string {
  return extractHost(domainOrUrl).toLowerCase().replace(/^www\./i, '');
}

/**
 * Derive the plugin token string from a company domain or URL without checking
 * whether it is registered as a `Site` value. Used to build clear error messages
 * when a domain cannot be resolved.
 *
 * Rule (Spec 5069):
 * 1. Lower-case and trim.
 * 2. Strip a leading `www.` and any scheme/path.
 * 3. Strip a trailing `.com`.
 * 4. Replace every remaining `.` with `_`.
 *
 * A plugin whose token does not follow this rule declares its domains instead
 * (`IPluginMetadata.companyDomains`, Spec 5086).
 */
export function deriveSiteToken(domainOrUrl: string): string {
  let host = normalizeCompanyHost(domainOrUrl);

  if (host.endsWith('.com')) {
    host = host.slice(0, -4);
  }

  return host.replace(/\./g, '_');
}

/**
 * Derive a registered `Site` token from a company domain or URL.
 *
 * Returns `undefined` when the derived token is not a registered `Site` value.
 *
 * Examples:
 * - `boomsupersonic.com` → `boomsupersonic`
 * - `hyl.io` → `hyl_io`
 * - `https://www.boomsupersonic.com/careers` → `boomsupersonic`
 * - `boomsupersonic.com/careers` → `boomsupersonic`
 */
export function siteFromDomain(domainOrUrl: string): Site | undefined {
  const token = deriveSiteToken(domainOrUrl);
  return (Object.values(Site) as string[]).find((s) => s === token) as Site | undefined;
}
