import {
  OnModuleInit, Injectable, Logger, Optional, BadRequestException, ForbiddenException,
} from '@nestjs/common';
import {
  Site, ScraperInputDto, JobPostDto, JobResponseDto, IScraper,
  Country,
  ERR_SOURCE_CIRCUIT_OPEN,
  SourceDiagnosticDto, ScrapeReason, ScrapeDiagnostics, classifyScrapeError,
} from '@ever-jobs/models';
import {
  postProcessCompensation, postedSortKey, siteFromDomain, deriveSiteToken, resolveCompanyUrl,
  normalizeCompanyHost, type CompanyUrlResolution,
  createRawCaptureSink, drainRawCapture, runWithRawCapture, normalizeJobPost,
  resolveSearchLocations, clampMaxLocations, runWithHttpMemo, httpMemoMethodsFromEnv,
  runWithScrapeContext, readCrawlPolicyEnv, getEffectiveCrawlPolicy, crawlCallerProxiesAllowed,
  crawlCallerProxiesAllowedFor, resolveCallerOverrides, scrubRawErrorText, scrubRawUrl,
  type CallerOverridesResolution, type RawCaptureScrubber, type CrawlPolicyEnvConfig,
  type CrawlPolicyOverride, type PluginCrawlPolicy, type ScrapeContext,
} from '@ever-jobs/common';
import type { RawCaptureSink, RawHttpEntry } from '@ever-jobs/models';
import { ConfigService } from '@nestjs/config';
import { PluginRegistry, CircuitBreakerInterceptor, CircuitBreakerService, IPluginMetadata } from '@ever-jobs/plugin';
import { MetricsService } from '../metrics/metrics.service';
import { buildCallerCrawlOverride, callerRequestTimeout, searchStopOn503 } from './crawl-policy.mapping';
import {
  SearchRunOptions,
  callerSuppliesFetchTarget,
  clampResultsWanted,
  describeTerm,
  isListMode,
  normalizeSearchInput,
  parseSiteCategories,
} from './search-input';
import { DEFAULT_MAX_JOBS_PER_SEARCH, DEFAULT_MAX_RESULTS_WANTED } from '../config/search-config';
import { INCLUDE_RAW_ENABLED_ENV_VAR } from '../config/include-raw-config';
import { collectRawCaptureSecrets, redactRawEntry } from './raw-entry-redaction';
import {
  COMPLETE_SEARCH,
  ProblemSource,
  SearchCompleteness,
  SearchStopReason,
  buildSearchCompleteness,
  problemOfRanSource,
} from './search-completeness';

/**
 * Detail carried by the per-source row of a plugin that was not dispatched
 * because it needs a keyword and the request is in list mode (Spec 1720).
 */
export const LIST_MODE_SKIPPED_DETAIL =
  'requires a searchTerm; not queried in list mode (Spec 1720)';

/**
 * Detail of a source not started because the fan-out already holds
 * EVER_JOBS_MAX_JOBS_PER_SEARCH raw jobs (Spec 1720 / FR-12). Carries no
 * number and no site name: `classifyScrapeError` would read e.g. "=500" as an
 * HTTP 5xx, so the row is classified `unknown` (actionable) with this detail.
 */
export const JOB_CAP_SKIPPED_DETAIL =
  'skipped: per-search job ceiling reached (EVER_JOBS_MAX_JOBS_PER_SEARCH)';

/**
 * The 400 message for `companyDomain` values that map to no plugin. One
 * builder for the search and for {@link JobsService.assertSearchable}, so the
 * NDJSON pre-check and the search can never word it differently.
 */
function unresolvedDomainsMessage(domains: ReadonlyArray<string>): string {
  return domains
    .map((domain) => `domain \`${domain}\` → token \`${deriveSiteToken(domain)}\` is not a registered plugin`)
    .join('; ');
}

/**
 * T-3007 — the 400 message for a `companyUrl` on a known ATS board host that
 * names no board. One builder for the search and for
 * {@link JobsService.assertSearchable}. It names the host only, never the URL:
 * a Greenhouse embed link carries a `token`.
 */
function companyUrlNamesNoBoardMessage(companyUrl: string, site: Site): string {
  const host = normalizeCompanyHost(companyUrl);
  const embedHint = site === Site.GREENHOUSE ? ', add `?for=<board>` to a Greenhouse embed URL' : '';
  return (
    `companyUrl host \`${host}\` names no board: use \`https://${host}/<board>\`${embedHint}, ` +
    'or pass `companySlug`'
  );
}

/**
 * Why a raw entry carries no body (Spec 5161 hardening, fork sync): the
 * caller chose the URL the source fetched (see `callerSuppliesFetchTarget`).
 */
export const RAW_BODY_WITHHELD_CALLER_URL = 'caller_supplied_url';

/** A metadata-only raw entry, flagged with why its bodies are missing. */
export type WithheldRawHttpEntry = RawHttpEntry & {
  body_withheld: typeof RAW_BODY_WITHHELD_CALLER_URL;
};

/**
 * Longest `error` text kept on a metadata-only entry. Transport errors
 * ("timeout of 12000ms exceeded", "net::ERR_ABORTED") fit easily; the cap
 * only makes sure no free text grows into a body substitute.
 */
const WITHHELD_ERROR_MAX_CHARS = 300;

/**
 * Reduce a raw entry to request metadata: status, URLs, content type, sizes,
 * timing and the capture layer's `bodies_withheld` reason (`opt_out` /
 * `auth_endpoint`, so a withheld token call stays recognisable). `body` and
 * `request_body` are dropped. An allow-list, so a field added to
 * `RawHttpEntry` later stays out until it is listed here.
 *
 * Two flags can appear together and are kept apart on purpose:
 * `bodies_withheld` comes from the capture layer, `body_withheld` from this
 * API (the caller chose the fetch target).
 *
 * The URLs and the error text that remain are credential-scrubbed
 * (`scrubRawUrl` / `scrubRawErrorText` under `scrubber`, from
 * `collectRawCaptureSecrets`): a keyed source puts its key in exactly these
 * fields. The error is scrubbed BEFORE it is capped, so the cap can never
 * cut a secret into a prefix the scrub no longer recognises.
 */
export function toMetadataOnlyRawEntry(
  entry: RawHttpEntry,
  scrubber?: RawCaptureScrubber,
): WithheldRawHttpEntry {
  const meta: WithheldRawHttpEntry = {
    seq: entry.seq,
    attempt: entry.attempt,
    method: entry.method,
    url: scrubRawUrl(entry.url, scrubber),
    status: entry.status,
    elapsed_ms: entry.elapsed_ms,
    body_bytes: entry.body_bytes,
    truncated: entry.truncated,
    body_withheld: RAW_BODY_WITHHELD_CALLER_URL,
  };
  if (entry.final_url !== undefined) meta.final_url = scrubRawUrl(entry.final_url, scrubber);
  if (entry.content_type !== undefined) meta.content_type = entry.content_type;
  if (entry.bodies_withheld !== undefined) meta.bodies_withheld = entry.bodies_withheld;
  if (typeof entry.error === 'string') {
    meta.error = scrubRawErrorText(entry.error, scrubber).slice(0, WITHHELD_ERROR_MAX_CHARS);
  }
  return meta;
}


/**
 * Default ceiling on simultaneously-dispatched sources (Spec 5026).
 *
 * Chosen to bound peak memory without materially regressing latency for the
 * *narrow* selections that dominate real traffic. Peak in-flight state becomes
 * `concurrency × (response body + parsed DOM + result array)` instead of
 * `sources × (…)` — with the catalogue at ~1.8k sources that is roughly a
 * 28× reduction in worst-case simultaneous allocation.
 *
 * Note the trade-off: for a genuinely catalogue-wide search this serialises
 * work into ~28 waves, so wall-clock goes up. The real fix for width is to
 * stop defaulting `siteType` to the entire catalogue (see the spec's
 * follow-up) — this constant is the safety net, not the cure.
 *
 * Override with `EVER_JOBS_SEARCH_CONCURRENCY`.
 */
export const DEFAULT_SEARCH_CONCURRENCY = 64;

/**
 * Default wall-clock budget for one fan-out, milliseconds (Spec 5026).
 *
 * Matches the Hust client's own abort (`DEFAULT_FETCH_TIMEOUT_MS = 120_000`):
 * past this point nobody is waiting for the answer, so continuing to schedule
 * sources only burns memory in a handler whose response will be discarded.
 * Sources already in flight are allowed to finish.
 *
 * `0` (or negative) disables the deadline. Override with
 * `EVER_JOBS_FANOUT_DEADLINE_MS` (Spec 1721; the older
 * `EVER_JOBS_SEARCH_DEADLINE_MS` still works as a fallback).
 */
export const DEFAULT_SEARCH_DEADLINE_MS = 120_000;

/**
 * Upper bound accepted for `search.concurrency` (Spec 5026).
 *
 * A misconfigured `EVER_JOBS_SEARCH_CONCURRENCY` must not be able to restore
 * the unbounded fan-out. `Infinity`, `NaN`, and values above this ceiling all
 * fall back to {@link DEFAULT_SEARCH_CONCURRENCY} rather than being honoured.
 */
export const MAX_SEARCH_CONCURRENCY = 512;

/**
 * `code` of the `AbortSignal` reason a scrape receives when the search deadline
 * abandons it (Spec 1690 §4.6). HttpClient/BrowserPool see the signal through
 * the scrape context and cancel queued and in-flight requests.
 */
export const ERR_SCRAPE_DEADLINE_ABORTED = 'ERR_SCRAPE_DEADLINE_ABORTED';

/** Per-dispatch options for {@link JobsService} `scrapeOne` (Spec 1690). */
interface ScrapeOneOptions {
  /**
   * The caller's crawl override, built once per search. When the key is absent
   * it is built from `input` (a direct call); `undefined` means "caller set
   * nothing".
   */
  callerCrawl?: CrawlPolicyOverride;
  /** Aborted when the search deadline abandons this source. */
  signal?: AbortSignal;
  /** Spec 5161 — raw capture sink; when set the scrape runs under `runWithRawCapture`. */
  sink?: RawCaptureSink;
}

/**
 * Normalise a configured concurrency into `[1, MAX_SEARCH_CONCURRENCY]`.
 * Non-finite or out-of-range input resolves to
 * {@link DEFAULT_SEARCH_CONCURRENCY} — silently honouring `Infinity` would
 * spawn one worker per source and defeat the whole bound.
 */
export function clampConcurrency(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 1 || n > MAX_SEARCH_CONCURRENCY) {
    return DEFAULT_SEARCH_CONCURRENCY;
  }
  return Math.floor(n);
}

/**
 * Rejection of a source still in flight when the fan-out deadline passes
 * (Spec 5026). Its own class so the fan-out can count the source as skipped
 * in the crawl-completeness record (Spec 1721 / FR-15); the message is the
 * one this rejection always carried, so the per-source row still classifies
 * as `timeout`.
 */
export class FanoutDeadlineError extends Error {
  constructor(site: Site) {
    super(`${site}: abandoned (search deadline exceeded mid-flight)`);
    this.name = 'FanoutDeadlineError';
  }
}

/**
 * Reject `promise` once `deadlineAt` passes (Spec 5026).
 *
 * The deadline check in the worker loop only stops us *starting* new sources.
 * Without this race, a single source whose socket never settles keeps its
 * worker pending forever, `Promise.allSettled` never resolves, and the whole
 * `searchJobs` handler is pinned — exactly the zombie-handler failure mode the
 * deadline was added to prevent.
 *
 * The plugin contract has no AbortSignal (see Spec 5026 task T11), so the
 * `scrapeOne` promise itself cannot be cancelled. Since Spec 1690 `onExpire`
 * fires when the deadline abandons the source: `JobsService` uses it to abort
 * the scrape's `AbortController`, which the scrape context hands to every
 * HttpClient/BrowserPool call, so queued and in-flight requests stop instead of
 * running on detached (`EVER_JOBS_CRAWL_ABORT_ON_DEADLINE=false` restores the
 * detached behaviour). Either way this guarantees that the *handler* returns
 * and the response is sent, rather than the request living as long as the
 * slowest hung socket.
 *
 * The timer is always cleared, so a fast source leaves nothing behind.
 */
function withDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number,
  site: Site,
  onExpire?: () => void,
): Promise<T> {
  const remaining = deadlineAt - Date.now();
  if (!Number.isFinite(remaining)) return promise;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Reject first so the handler always sees the deadline error, not
      // whatever the aborted scrape rejects with a few microtasks later.
      reject(new FanoutDeadlineError(site));
      try {
        onExpire?.();
      } catch {
        // An abort hook must never turn a deadline into an uncaught exception.
      }
    }, Math.max(0, remaining));
  });

  return Promise.race([promise, expiry]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  }) as Promise<T>;
}

// ── Multi-location search (Spec 1700) ────────────────────────────────

/**
 * Env var for the number of `locations` entries actually searched (Spec 1700).
 * Clamped into `[1, HARD_MAX_SEARCH_LOCATIONS]` by `clampMaxLocations`; a bad
 * value falls back to `DEFAULT_MAX_SEARCH_LOCATIONS` (10). Read through
 * `search.maxLocations` first, so a config-file key wins when one is added.
 */
export const SEARCH_MAX_LOCATIONS_ENV = 'EVER_JOBS_SEARCH_MAX_LOCATIONS';

/**
 * Env var for the pause between two consecutive location calls to the SAME
 * source in a multi-location search, milliseconds (Spec 1700). `0` disables.
 */
export const SEARCH_LOCATION_INTERVAL_ENV = 'EVER_JOBS_SEARCH_LOCATION_INTERVAL_MS';

/**
 * Default pause between one source's location calls (Spec 1700).
 *
 * Most company and ATS plugins fetch their whole board and filter by location
 * locally, so N locations fetch the same board N times. The calls are already
 * sequential per source; this spaces them so a board never sees a burst from
 * one search. Sources still run in parallel with each other.
 *
 * Since Spec 1690 the crawl policy's host limiter also paces every request per
 * host (bucket concurrency, minimum interval, whole-bucket back-off after a
 * 429/503), and the Spec 1700 response memo answers repeated board fetches
 * without a request. This pause is kept on top of both as a per-source gap
 * between location calls; `EVER_JOBS_SEARCH_LOCATION_INTERVAL_MS=0` leaves the
 * pacing to the limiter (and a plugin's declared `minRequestIntervalMs`) alone.
 */
export const DEFAULT_SEARCH_LOCATION_INTERVAL_MS = 500;

/** Upper bound accepted for the location interval (Spec 1700). */
export const MAX_SEARCH_LOCATION_INTERVAL_MS = 10_000;

/**
 * Upper bound honoured for a plugin's declared
 * `IPluginMetadata.minRequestIntervalMs` (Spec 1700), so a typo in one
 * plugin cannot stall a search.
 */
export const MAX_PLUGIN_REQUEST_INTERVAL_MS = 30_000;

/**
 * The pause between two location calls to one source: the operator's
 * interval, raised to the gap the plugin itself keeps between requests
 * (LinkedIn 3-7 s, Glassdoor 5 s, ...). A declared gap applies even when the
 * operator set the interval to 0, because it is the plugin's own contract
 * with its host.
 */
export function locationPauseMs(intervalMs: number, declaredMs: unknown): number {
  const declared =
    typeof declaredMs === 'number' && Number.isFinite(declaredMs) && declaredMs > 0
      ? Math.min(Math.floor(declaredMs), MAX_PLUGIN_REQUEST_INTERVAL_MS)
      : 0;
  return Math.max(intervalMs, declared);
}

/** Minimal config seam shared by the service, the controller and the resolver. */
export interface SearchConfigReader {
  get(key: string): unknown;
}

/** The `locations` cap in force (Spec 1700). */
export function readMaxSearchLocations(config: SearchConfigReader): number {
  return clampMaxLocations(config.get('search.maxLocations') ?? config.get(SEARCH_MAX_LOCATIONS_ENV));
}

/**
 * Normalise a configured location interval into
 * `[0, MAX_SEARCH_LOCATION_INTERVAL_MS]`; anything unparsable or out of range
 * resolves to {@link DEFAULT_SEARCH_LOCATION_INTERVAL_MS}.
 */
export function clampLocationInterval(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_SEARCH_LOCATION_INTERVAL_MS;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MAX_SEARCH_LOCATION_INTERVAL_MS) {
    return DEFAULT_SEARCH_LOCATION_INTERVAL_MS;
  }
  return Math.floor(n);
}

/**
 * A per-source diagnostic row for one (source, location) pair of a
 * multi-location search (Spec 1700). `site` stays the bare site key, so
 * consumers that group by `site` keep working.
 */
export class LocatedSourceDiagnosticDto extends SourceDiagnosticDto {
  location: string;

  constructor(site: string, count: number, reason: ScrapeReason, detail: string | undefined, location: string) {
    super(site, count, reason, detail);
    this.location = location;
  }
}

/** Why the rest of a source's locations were not attempted. */
interface LocationRefusal {
  readonly reason: ScrapeReason;
  /** The location whose call showed the refusal. */
  readonly trigger: string;
}

/** What happened to one (source, location) call. */
interface LocationOutcome {
  readonly location: string;
  readonly settled?: PromiseSettledResult<JobResponseDto>;
  /** Set when the call was not made because the source already refused us. */
  readonly notAttempted?: LocationRefusal;
  /** Set when the call was not made because the search deadline had passed. */
  readonly deadlineSkipped?: boolean;
  /**
   * Set when the search deadline abandoned the call mid-flight and its scrape's
   * outstanding requests were aborted (Spec 1690 §4.6).
   */
  readonly deadlineAborted?: boolean;
}

const RATE_LIMIT_TEXT = /\b429\b|too many requests|rate[ -]?limit/i;

/** A 503 in an error message or a `fetch_error` diagnostic's detail (Spec 1714 FR-14). */
const SERVICE_UNAVAILABLE_TEXT = /\b503\b|service unavailable/i;

/**
 * Did this thrown error show the source refusing us (Spec 1700)? A 429, an
 * open circuit breaker, anything `classifyScrapeError` calls `blocked`
 * (401/403/407, captcha, challenge, a robots.txt refusal under the crawl
 * policy) or `rate_limited` (Spec 1690: the host asked us to back off longer
 * than we wait, or its rate-limit bucket gave no slot in time), and — since
 * Spec 1714 (audit G17) — a 503 "Service Unavailable" unless `stopOn503` is off
 * (`EVER_JOBS_SEARCH_STOP_ON_503=false`, the pre-1714 behaviour). Timeouts,
 * other 5xx and 404s are not refusals: the next location may well succeed.
 */
function refusalFromError(err: unknown, stopOn503 = true): ScrapeReason | undefined {
  const e = err as { code?: unknown; response?: { status?: unknown } } | null | undefined;
  if (e?.code === ERR_SOURCE_CIRCUIT_OPEN) return 'circuit_open';
  if (e?.response?.status === 429) return 'fetch_error';
  if (stopOn503 && e?.response?.status === 503) return 'fetch_error';
  const diag = classifyScrapeError(err);
  if (diag.reason === 'blocked') return 'blocked';
  if (diag.reason === 'rate_limited') return 'rate_limited';
  if (diag.reason === 'fetch_error' && RATE_LIMIT_TEXT.test(diag.detail ?? '')) return 'fetch_error';
  if (stopOn503 && diag.reason === 'fetch_error' && SERVICE_UNAVAILABLE_TEXT.test(diag.detail ?? '')) {
    return 'fetch_error';
  }
  return undefined;
}

/**
 * The same test for a plugin that swallowed its error and resolved with a
 * diagnostic instead: `rate_limited`, `blocked`, `circuit_open`, a 429
 * `fetch_error` and — unless `stopOn503` is off — a 503 `fetch_error` (Spec 1714).
 */
function refusalFromDiagnostics(diag: ScrapeDiagnostics | undefined, stopOn503 = true): ScrapeReason | undefined {
  if (!diag) return undefined;
  if (diag.reason === 'blocked' || diag.reason === 'circuit_open' || diag.reason === 'rate_limited') {
    return diag.reason;
  }
  if (diag.reason === 'fetch_error' && RATE_LIMIT_TEXT.test(diag.detail ?? '')) return 'fetch_error';
  if (stopOn503 && diag.reason === 'fetch_error' && SERVICE_UNAVAILABLE_TEXT.test(diag.detail ?? '')) {
    return 'fetch_error';
  }
  return undefined;
}

/**
 * Identity of a posting within one source, for removing the duplicates the
 * location fan-out itself creates (the same posting returned for two
 * locations). Scoped by site — the same id from two sources is the dedup
 * engine's call, not ours — and built from BOTH `id` and `jobUrl`: some
 * plugins derive `id` from the row index, so an id-only key would collapse
 * two different postings that happen to share a position. A job with neither
 * is kept, since we cannot prove it is a duplicate.
 */
function fanoutIdentity(site: string, job: JobPostDto): string | undefined {
  const id = typeof job.id === 'string' && job.id ? job.id : '';
  const url = typeof job.jobUrl === 'string' && job.jobUrl ? job.jobUrl : '';
  if (!id && !url) return undefined;
  return `${site}\u0000${id}\u0000${url}`;
}

/**
 * Per-source outcome row for one settled scrape (Spec 5082). The reason comes
 * from the plugin's own diagnostics when it set them (e.g.
 * `browser_unavailable`, `blocked`); otherwise it is inferred from the settled
 * outcome: jobs → `ok`, empty → `empty`, thrown → classify.
 */
function settledDiagnostic(
  site: string,
  result: PromiseSettledResult<JobResponseDto> | undefined,
): { count: number; reason: ScrapeReason; detail?: string } {
  if (result?.status === 'fulfilled') {
    const jobs = result.value.jobs;
    const diag = result.value.diagnostics;
    // A source that returned jobs AND reported a diagnostic is `partial`:
    // it got some of the board before something failed. Calling that `ok`
    // hid a partial outage behind a non-zero count, and left an `ok` row
    // carrying an error string in `detail`.
    const reason: ScrapeReason =
      jobs.length > 0 ? (diag ? 'partial' : 'ok') : (diag?.reason ?? 'empty');
    return { count: jobs.length, reason, detail: diag?.detail };
  }
  // "We deliberately stopped calling this source" is its own operational
  // state, not an unclassifiable error — the breaker is already tracked
  // for metrics and logs, so don't collapse it to `unknown` here.
  const err = result?.reason as { code?: unknown } | undefined;
  const diag =
    err?.code === ERR_SOURCE_CIRCUIT_OPEN
      ? new ScrapeDiagnostics('circuit_open', `circuit open for ${site}`)
      : classifyScrapeError(result?.reason);
  return { count: 0, reason: diag.reason, detail: diag.detail };
}

/**
 * Central orchestration service for job searching.
 *
 * All individual scraper injections have been replaced by a single
 * PluginRegistry injection. The registry is automatically populated
 * at bootstrap by PluginDiscoveryService scanning for @SourcePlugin()
 * decorated services.
 */
@Injectable()
export class JobsService implements OnModuleInit {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    private readonly registry: PluginRegistry,
    private readonly configService: ConfigService,
    private readonly metrics: MetricsService,
    /**
     * Spec 005 / T04 — when {@link CircuitBreakerModule} is imported by
     * {@link JobsModule} this is bound and every per-site `scrape()` call
     * is wrapped in {@link CircuitBreakerInterceptor.wrap}. When the
     * interceptor is *not* bound the service degrades to the prior
     * behaviour (raw `scraper.scrape()` call, no breaker enforcement) so
     * test bootstraps that don't import the breaker module keep working.
     */
    @Optional() private readonly circuitBreaker?: CircuitBreakerInterceptor,
  ) {}

  onModuleInit() {
    this.logger.log(
      `JobsService initialized with ${this.registry.size} source plugins`,
    );

    // Log all registered sources for debugging
    const sources = this.registry.listSources();
    for (const source of sources) {
      this.logger.debug(`  → ${source.site}: ${source.name} (${source.category})`);
    }
  }

  /**
   * Orchestrates concurrent searching across selected sites.
   * Runs all selected source modules in parallel via Promise.allSettled.
   *
   * Routing rules (when no explicit siteType or companyDomain is provided):
   * - If `companySlug` provided → only ATS scrapers run (they need a slug)
   * - Otherwise → search + company scrapers run (ATS scrapers skipped)
   *
   * When `siteType` or `companyDomain` is provided, the resolved set is used
   * regardless of `companySlug`. `companyDomain` values are mapped to `Site`
   * tokens via `siteFromDomain`; unresolved domains throw `BadRequestException`.
   */
  async searchJobs(input: ScraperInputDto): Promise<JobPostDto[]> {
    return (await this.searchJobsWithDiagnostics(input)).jobs;
  }

  /**
   * Spec 1721 / FR-13 — reject, before anything is streamed, the input that
   * {@link searchJobsWithDiagnostics} would reject before scraping: an unknown
   * `siteCategories` value, `companyDomain` values that resolve to no
   * plugin while nothing else selects a source, or (T-3007) a `companyUrl`
   * on an ATS board host that names no board (see
   * {@link assertCompanyUrlNamesBoard}). Throws the same
   * `BadRequestException` (same message) the search itself would, so the
   * NDJSON path can answer 400 instead of `201` + an `error` line.
   *
   * Pure: unlike the search it does not normalise or mutate `input`, so the
   * caller's cache key is unaffected.
   */
  assertSearchable(input: ScraperInputDto): void {
    parseSiteCategories(input.siteCategories);
    const { resolved, unresolved } = this.resolveCompanyDomains(input.companyDomain);
    const companyUrlFallback = resolveCompanyUrl(input.companyUrl);
    let selected = this.buildEffectiveSites(input.siteType, resolved);
    if (selected.length === 0 && companyUrlFallback.site) {
      selected = [companyUrlFallback.site];
    }
    if (selected.length === 0 && unresolved.length > 0) {
      throw new BadRequestException(unresolvedDomainsMessage(unresolved));
    }
    this.assertCompanyUrlNamesBoard(input, companyUrlFallback, selected);
  }

  /**
   * T-3007 — a `companyUrl` on a known ATS board host that names no board (a
   * Greenhouse `/embed/` URL without a non-empty `?for=`, or a bare host such
   * as `https://jobs.lever.co/`) selects that ATS but gives no `companySlug`.
   * When that ATS is the only selected site and the caller sent no
   * `companySlug`, no board is ever requested: the plugin returns nothing and
   * the search would succeed with 0 jobs (reason `empty`), which the caller
   * cannot tell from an empty board. Throws `BadRequestException` naming the host instead.
   * An explicit `companySlug`, or two or more selected sites, is left alone.
   * Shared by the search and {@link assertSearchable}.
   */
  private assertCompanyUrlNamesBoard(
    input: ScraperInputDto,
    companyUrlFallback: CompanyUrlResolution,
    selected: ReadonlyArray<Site>,
  ): void {
    if (
      !companyUrlFallback.site ||
      companyUrlFallback.slug ||
      input.companySlug ||
      selected.length !== 1 ||
      selected[0] !== companyUrlFallback.site
    ) {
      return;
    }
    throw new BadRequestException(
      companyUrlNamesNoBoardMessage(input.companyUrl as string, companyUrlFallback.site),
    );
  }

  /**
   * Like {@link searchJobs} but also returns a per-source outcome breakdown
   * (Spec 5082): one {@link SourceDiagnosticDto} per fanned-out source with its
   * count and a categorized `reason`, so a caller can tell an empty board apart
   * from a blocked/errored source. `searchJobs` is a thin wrapper over this.
   *
   * Multi-location (Spec 1700): when `input.locations` resolves to two or more
   * locations, every selected source is called once per location, one location
   * after another (sources still run in parallel), each call with the caller's
   * own `offset` and `resultsWanted`. The rows become one
   * {@link LocatedSourceDiagnosticDto} per (source, location). With `locations`
   * absent nothing here changes.
   *
   * Spec 1720/1721: list mode (no keyword), `siteCategories`, the per-search
   * job ceiling, caller cancellation, progress and the crawl-completeness
   * record apply in both modes; the completeness counters are per SOURCE (a
   * multi-location source cut short by a bound counts once).
   */
  async searchJobsWithDiagnostics(
    input: ScraperInputDto,
    options: SearchRunOptions = {},
  ): Promise<{
    jobs: JobPostDto[];
    perSource: SourceDiagnosticDto[];
    /** Spec 1721 / FR-15 — did the fan-out run every selected source? */
    completeness: SearchCompleteness;
    /** Spec 5161 — captured raw HTTP entries by site; `{}` unless `captureRaw`. */
    rawBySource: Record<string, RawHttpEntry[]>;
    cancelled?: true;
  }> {
    // Spec 5161 — `captureRaw` arrives as an options field, never a
    // `ScraperInputDto` field: `input` is spread into the controller's
    // `cacheParams` and into every plugin's `scraperInput`, so a field would
    // leak into the cache key and reach plugins.
    const captureRaw = options.captureRaw === true;
    // Fork-sync hardening — the operator switch is checked here as well as in
    // the controller (which also requires an admin key), so no other entry
    // point can turn capture on while the operator has it off.
    if (captureRaw && this.configService.get<boolean>('rawCapture.enabled', false) !== true) {
      throw new ForbiddenException(
        `include_raw is disabled on this server (${INCLUDE_RAW_ENABLED_ENV_VAR})`,
      );
    }
    // Decided on the caller's own input, before the companyUrl fallback below
    // fills in `companySlug`: when the caller chose the URL, raw entries keep
    // only metadata (see `toMetadataOnlyRawEntry`).
    const withholdRawBodies = captureRaw && callerSuppliesFetchTarget(input);
    // Spec 5164 — a per-request deadline override arrives the same way
    // (options, never a DTO field) so it stays out of `cacheParams` and out
    // of every plugin's input.
    const deadlineOverride = options.deadlineMs;
    // Spec 1720 — one keyword semantics for every entry point: omitted, null,
    // "" and whitespace-only all mean list mode and reach plugins as an absent
    // `searchTerm`, never as "undefined"/"null"/"   ".
    normalizeSearchInput(input);
    const listMode = isListMode(input);
    const categories = parseSiteCategories(input.siteCategories);

    // Spec 1720 / FR-12 — server-side result-size bounds, for every entry
    // point (the controller clamps too, before its cache key; idempotent).
    const maxResultsWanted = this.configService.get<number>(
      'search.maxResultsWanted',
      DEFAULT_MAX_RESULTS_WANTED,
    );
    const maxJobsPerSearch = this.configService.get<number>(
      'search.maxJobsPerSearch',
      DEFAULT_MAX_JOBS_PER_SEARCH,
    );
    const asked = clampResultsWanted(input, maxResultsWanted);
    if (asked !== undefined) {
      this.logger.warn(
        `resultsWanted ${asked} clamped to ${maxResultsWanted} per source (EVER_JOBS_MAX_RESULTS_WANTED)`,
      );
    }

    // After normalising, so a single-location clone carries the normalised term.
    const plan = this.planLocations(input);
    input = plan.input;
    const searchLocations = plan.locations;
    const multi = searchLocations.length > 1;

    const atsSites = new Set<Site>(this.registry.listAtsSites());
    const { resolved: resolvedSites, unresolved: unresolvedDomains } =
      this.resolveCompanyDomains(input.companyDomain);
    let effectiveSites = this.buildEffectiveSites(input.siteType, resolvedSites);

    // If no explicit site is selected, fall back to an unambiguous canonical
    // ATS board URL in `companyUrl`. The host selects the plugin and the board
    // slug (the first path segment, or `?for=` on a Greenhouse `/embed/` URL)
    // provides `companySlug` when it is not already set.
    const companyUrlFallback = resolveCompanyUrl(input.companyUrl);
    if (effectiveSites.length === 0 && companyUrlFallback.site) {
      effectiveSites = [companyUrlFallback.site];
    }
    // Only when that provider is the *sole* selection. `companySlug` is shared
    // by every scraper in the fan-out, so writing a Greenhouse tenant into it
    // while Ashby is also selected sends Ashby to a board that is not its own
    // (raised by Greptile on PR #87).
    if (
      companyUrlFallback.site &&
      !input.companySlug &&
      companyUrlFallback.slug &&
      effectiveSites.length === 1 &&
      effectiveSites[0] === companyUrlFallback.site
    ) {
      input.companySlug = companyUrlFallback.slug;
    }
    // T-3007 — a board host with no board, as the only selection and with no
    // `companySlug`, would request nothing and succeed with 0 jobs: a 400.
    this.assertCompanyUrlNamesBoard(input, companyUrlFallback, effectiveSites);

    if (effectiveSites.length === 0 && unresolvedDomains.length > 0) {
      throw new BadRequestException(unresolvedDomainsMessage(unresolvedDomains));
    }

    let sites: Site[];

    if (effectiveSites.length) {
      // Explicit site selection (from siteType and/or companyDomain) — respect it
      sites = effectiveSites;
    } else if (input.companySlug) {
      // companySlug provided but no explicit sites → ATS scrapers only
      sites = [...atsSites];
    } else {
      // Default: search + company scrapers (skip ATS — they need a slug)
      sites = this.registry.listSiteKeys().filter(
        (s: Site) => !atsSites.has(s),
      );
    }

    // Spec 1720 — plugin metadata drives both the category filter and the
    // list-mode keyword check. One pass per request (~1.9k entries).
    const metadataBySite = new Map<string, IPluginMetadata>(
      this.registry.listSources().map((meta) => [meta.site, meta]),
    );
    if (categories) {
      if (effectiveSites.length) {
        this.logger.debug(
          `siteCategories [${[...categories].join(', ')}] ignored: siteType/companyDomain selection wins`,
        );
      } else {
        // Narrow the DEFAULT selection computed above, so ATS plugins keep
        // needing a companySlug exactly as they do without the filter.
        sites = sites.filter((site) => {
          const category = metadataBySite.get(site)?.category;
          return category !== undefined && categories.has(category);
        });
      }
    }

    const selectedScrapers: { site: Site; scraper: IScraper }[] = [];
    const keywordSkipped: Site[] = [];

    for (const site of sites) {
      const scraper = this.registry.getScraper(site);
      if (!scraper) {
        this.logger.warn(`Unknown site: ${site}`);
        continue;
      }
      if (listMode && metadataBySite.get(site)?.requiresSearchTerm) {
        this.logger.debug(`${site}: ${LIST_MODE_SKIPPED_DETAIL}`);
        keywordSkipped.push(site);
        continue;
      }
      selectedScrapers.push({ site, scraper });
    }
    const keywordSkippedRows = keywordSkipped.map(
      (site) => new SourceDiagnosticDto(site, 0, 'empty', LIST_MODE_SKIPPED_DETAIL),
    );
    // Spec 1721 / FR-20 — a source list mode does not query cannot be used to
    // expire its postings, although it neither failed nor was skipped.
    const keywordProblems: ProblemSource[] = keywordSkipped.map((site) => ({
      site,
      reason: 'keyword_required',
    }));

    // Spec 5161 — the single-source check must run BEFORE the zero-source
    // early return, or a `include_raw` request resolving to no source would
    // return an empty 200 instead of the documented 400.
    if (captureRaw && selectedScrapers.length !== 1) {
      throw new BadRequestException(
        `include_raw requires exactly one source; got ${selectedScrapers.length}`,
      );
    }

    // Spec 5164 — same gate as include_raw: a caller-supplied deadline bounds
    // the fan-out's width as well as its duration, so it is accepted only for
    // a single-source request.
    if (deadlineOverride !== undefined && selectedScrapers.length !== 1) {
      throw new BadRequestException(
        `deadline_ms requires exactly one source; got ${selectedScrapers.length}`,
      );
    }

    if (selectedScrapers.length === 0) {
      this.logger.warn('No valid scrapers selected');
      return {
        jobs: [],
        perSource: keywordSkippedRows,
        completeness: buildSearchCompleteness(null, 0, [], keywordProblems),
        rawBySource: {},
      };
    }

    // Spec 5026 — bounded fan-out. Previously this was a bare
    // `Promise.allSettled(selectedScrapers.map(...))`, i.e. every selected
    // source dispatched at once. Because `ScraperInputDto`'s constructor
    // defaults `siteType` to `Object.values(Site)` and `ValidationPipe({
    // transform: true })` runs that constructor, the default selection is the
    // ENTIRE catalogue — so a single request opened ~1.8k concurrent HTTP
    // conversations and held every response body, parsed DOM and result array
    // in memory simultaneously. Peak memory is now O(concurrency), not
    // O(sources).
    // Clamped, not just floored. `Math.max(1, x)` alone would happily accept
    // `Infinity` or `1e9` — and since the pool spawns
    // `Math.min(concurrency, sources)` workers, either value silently restores
    // the unbounded fan-out this spec exists to prevent. A non-finite or
    // out-of-range setting falls back to the default rather than being
    // honoured.
    const concurrency = clampConcurrency(
      this.configService.get<number>('search.concurrency', DEFAULT_SEARCH_CONCURRENCY),
    );
    const deadlineMs =
      deadlineOverride ??
      this.configService.get<number>(
        'search.deadlineMs',
        DEFAULT_SEARCH_DEADLINE_MS,
      );
    const deadlineAt =
      deadlineMs > 0 ? Date.now() + deadlineMs : Number.POSITIVE_INFINITY;

    const intervalMs = multi
      ? clampLocationInterval(
          this.configService.get('search.locationIntervalMs') ??
            this.configService.get(SEARCH_LOCATION_INTERVAL_ENV),
        )
      : 0;

    this.logger.log(
      `Running ${selectedScrapers.length} scrapers (concurrency ${concurrency}, ` +
        `deadline ${deadlineMs > 0 ? `${deadlineMs}ms` : 'none'}` +
        (multi ? `, ${searchLocations.length} locations each, ${intervalMs}ms apart` : '') +
        `, term=${describeTerm(input)}${listMode ? ' [list mode]' : ''}): ` +
        `${selectedScrapers.map((s) => s.site).join(', ')}`,
    );

    // Spec 1690 §4.1 — the caller's crawl policy (the `crawl` object plus the
    // legacy flat fields the caller actually sent), built and validated once
    // per search. One shared object also lets the policy resolver memoise per
    // caller instead of per source.
    const callerCrawl = this.buildCallerCrawl(input);
    if (input.proxies?.length && this.callerProxies(input) === undefined) {
      this.logger.warn(
        `Search proxies ignored (${input.proxies.length} supplied): EVER_JOBS_CRAWL_CALLER_PROXIES=none ` +
          `(the default unless EVER_JOBS_CRAWL_CALLER_OVERRIDES=any)`,
      );
    } else {
      // Spec 1714 FR-5 — allowed globally, but a source's own lock refuses them.
      const locked = this.sitesRefusingCallerProxies(input, selectedScrapers.map((s) => s.site));
      if (locked.length > 0) {
        this.logger.warn(
          `Search proxies ignored for ${locked.join(', ')}: the source's caller-override lock refuses ` +
            `caller proxies (an operator EVER_JOBS_CRAWL_POLICIES sites.<site>.callerOverrides="any" allows them)`,
        );
      }
    }

    const results: PromiseSettledResult<JobResponseDto>[] = new Array(
      selectedScrapers.length,
    );
    // Spec 1700 — multi-location mode: one entry per site, one outcome per
    // location, in caller location order.
    const locationOutcomes: LocationOutcome[][] = multi
      ? new Array(selectedScrapers.length)
      : [];
    // Spec 5161 — one capture sink per source, created by the worker right
    // before dispatch (a deadline-skipped source never gets one, which is
    // what keeps it out of `rawBySource` entirely).
    const sinks: (RawCaptureSink | undefined)[] = new Array(selectedScrapers.length);
    let cursor = 0;
    // Calls not started because of the deadline — per source, or per
    // (source, location) call in multi-location mode.
    let skipped = 0;
    // In-flight calls whose outstanding requests the deadline aborted (Spec 1690).
    let aborted = 0;
    // Spec 1721 / FR-14 — sources not started because the caller went away.
    let cancelledSkipped = 0;
    // Spec 1720 / FR-12 — raw jobs collected so far, and sources not started
    // because that reached EVER_JOBS_MAX_JOBS_PER_SEARCH.
    let collected = 0;
    let capSkipped = 0;
    // Spec 1721 / FR-15 — the first bound that stopped the fan-out, the
    // sources a bound skipped or cut short (the completeness record's
    // `sourcesSkipped`), and every source that did not run to the end on its
    // own, cancelled ones included (their rows are not failures).
    let firstStop: SearchStopReason | null = null;
    const boundStopped = new Set<number>();
    const stopped = new Set<number>();
    // Set when the deadline race abandons a call. Node schedules that timer
    // against libuv's cached loop time, so it can fire a few ms before
    // `Date.now()` reaches `deadlineAt` — and the worker would then START
    // the next source after the deadline had already cut one short.
    let deadlinePassed = false;
    const isCancelled = (): boolean => {
      if (!options.isCancelled) return false;
      try {
        return options.isCancelled() === true;
      } catch {
        return false;
      }
    };

    // Spec 1721 — progress for the NDJSON heartbeat. A throwing listener must
    // never break the fan-out it is observing.
    let sourcesDone = 0;
    let jobsSoFar = 0;
    const reportProgress = (settledJobs?: number): void => {
      if (!options.onProgress) return;
      if (settledJobs !== undefined) {
        sourcesDone++;
        jobsSoFar += settledJobs;
      }
      try {
        options.onProgress({
          sourcesDone,
          sourcesTotal: selectedScrapers.length,
          jobs: jobsSoFar,
        });
      } catch (err) {
        this.logger.warn(
          `progress listener threw (ignored): ${err instanceof Error ? err.message : err}`,
        );
      }
    };
    reportProgress();

    // A source not started: the same rejection for its row, or for every one
    // of its (source, location) rows in multi-location mode.
    const notStarted = (index: number, reason: Error, deadline = false): void => {
      const settled: PromiseSettledResult<JobResponseDto> = { status: 'rejected', reason };
      results[index] = settled;
      if (multi) {
        locationOutcomes[index] = searchLocations.map((location) => ({
          location,
          settled,
          ...(deadline ? { deadlineSkipped: true } : {}),
        }));
      }
      reportProgress(0);
    };

    // Shared-cursor worker pool — same shape as
    // `LivenessHttpService.checkBatch` (Spec 721), which is the established
    // in-repo pattern for bounded fan-out.
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor++;
        if (index >= selectedScrapers.length) return;

        const { site, scraper } = selectedScrapers[index];

        // Past the deadline we stop STARTING work and drain the remaining
        // queue as skipped. Already-running scrapers are raced against the
        // deadline and, since Spec 1690, aborted when it passes.
        if (deadlinePassed || Date.now() >= deadlineAt) {
          skipped += multi ? searchLocations.length : 1;
          firstStop ??= 'deadline';
          boundStopped.add(index);
          stopped.add(index);
          this.metrics.scraperRequestsTotal.inc({ site, status: 'deadline_skipped' });
          notStarted(index, new Error(`${site}: skipped (search deadline exceeded)`), true);
          continue;
        }
        // Spec 1721 / FR-14 — same shape as the deadline: nobody is waiting
        // for this answer any more, so stop scraping third-party sites for it.
        if (isCancelled()) {
          cancelledSkipped++;
          // Not a failure either. No stop reason: a cancelled result is
          // discarded by the caller (FR-14) and its record never reaches one.
          stopped.add(index);
          this.metrics.scraperRequestsTotal.inc({ site, status: 'cancelled_skipped' });
          notStarted(index, new Error(`${site}: skipped (caller disconnected)`));
          continue;
        }
        // Spec 1720 / FR-12 — a memory bound, handled like the deadline: stop
        // STARTING sources; in-flight ones finish, so the peak is at most the
        // ceiling plus `concurrency × resultsWanted` (× locations). The detail
        // deliberately carries no number or site name, so the error classifier
        // cannot read it as an HTTP status.
        if (maxJobsPerSearch > 0 && collected >= maxJobsPerSearch) {
          capSkipped++;
          firstStop ??= 'job_ceiling';
          boundStopped.add(index);
          stopped.add(index);
          this.metrics.scraperRequestsTotal.inc({ site, status: 'job_cap_skipped' });
          notStarted(index, new Error(JOB_CAP_SKIPPED_DETAIL));
          continue;
        }

        // Spec 5161 — sinks live in the worker, not inside `scrapeOne`: the
        // deadline path and the rejected path both need the sink, and neither
        // can see `scrapeOne`'s locals. A deadline-skipped source never gets
        // a sink, which is what keeps it out of `rawBySource` entirely.
        const sink = captureRaw ? createRawCaptureSink() : undefined;
        sinks[index] = sink;

        // Spec 1700 — the unit of work is still one site; its locations run
        // sequentially inside it, so one search never opens concurrent
        // conversations with one source. The loop applies the same deadline
        // rule per location and never throws.
        if (multi) {
          const outcomes = await this.scrapeSiteAcrossLocations(
            site,
            scraper,
            input,
            searchLocations,
            deadlineAt,
            intervalMs,
            callerCrawl,
            sink,
          );
          locationOutcomes[index] = outcomes;
          let found = 0;
          let cut = false;
          for (const outcome of outcomes) {
            if (outcome.deadlineSkipped) {
              skipped++;
              cut = true;
            }
            if (outcome.deadlineAborted) aborted++;
            const settled = outcome.settled;
            if (settled?.status === 'fulfilled') {
              found += settled.value?.jobs?.length ?? 0;
            } else if (settled?.reason instanceof FanoutDeadlineError) {
              cut = true;
            }
          }
          collected += found;
          if (cut) {
            deadlinePassed = true;
            firstStop ??= 'deadline';
            boundStopped.add(index);
            stopped.add(index);
          }
          reportProgress(found);
          continue;
        }

        // Spec 1690 §4.6 — one AbortController per scrape. Its signal travels in
        // the scrape context; the deadline aborts it so the abandoned source's
        // queued and in-flight requests stop.
        const controller = new AbortController();
        try {
          // Race against the deadline as well as checking it before starting:
          // a source that never settles would otherwise keep this worker (and
          // therefore the whole handler) pending indefinitely.
          const value = await withDeadline(
            this.scrapeOne(site, scraper, input, { callerCrawl, signal: controller.signal, sink }),
            deadlineAt,
            site,
            () => {
              if (this.abortAtDeadline(site, controller)) aborted++;
            },
          );
          results[index] = { status: 'fulfilled', value };
          collected += value?.jobs?.length ?? 0;
          reportProgress(value?.jobs?.length ?? 0);
        } catch (err) {
          results[index] = { status: 'rejected', reason: err };
          if (err instanceof FanoutDeadlineError) {
            deadlinePassed = true;
            firstStop ??= 'deadline';
            boundStopped.add(index);
            stopped.add(index);
          }
          reportProgress(0);
        }
      }
    };

    await Promise.allSettled(
      Array.from({ length: Math.min(concurrency, selectedScrapers.length) }, () =>
        worker(),
      ),
    );

    if (skipped > 0) {
      this.logger.warn(
        multi
          ? `Search deadline (${deadlineMs}ms) exceeded — skipped ${skipped} of ` +
              `${selectedScrapers.length * searchLocations.length} (source, location) calls. ` +
              `Raise EVER_JOBS_FANOUT_DEADLINE_MS, or narrow siteType or locations.`
          : `Search deadline (${deadlineMs}ms) exceeded — skipped ${skipped} of ` +
              `${selectedScrapers.length} sources. Raise EVER_JOBS_FANOUT_DEADLINE_MS, ` +
              `pass ?deadline_ms on a single-source request, or narrow siteType ` +
              `to cover more of the catalogue.`,
      );
    }
    if (aborted > 0) {
      this.logger.warn(
        `Search deadline (${deadlineMs}ms) abandoned ${aborted} in-flight source(s); ` +
          `their outstanding requests were aborted (EVER_JOBS_CRAWL_ABORT_ON_DEADLINE=false ` +
          `lets them run on detached).`,
      );
    }
    if (cancelledSkipped > 0) {
      this.logger.warn(
        `Caller disconnected — did not start ${cancelledSkipped} of ${selectedScrapers.length} sources ` +
          `(in-flight sources were allowed to finish).`,
      );
    }
    if (capSkipped > 0) {
      this.logger.warn(
        `Job ceiling reached (${collected} raw jobs >= EVER_JOBS_MAX_JOBS_PER_SEARCH=${maxJobsPerSearch}) — ` +
          `did not start ${capSkipped} of ${selectedScrapers.length} sources. Raise the ceiling, lower ` +
          `resultsWanted, or narrow siteType/siteCategories.`,
      );
    }
    // Aggregate results from fulfilled searches + derive a per-source outcome
    // (Spec 5082) — see `settledDiagnostic` for how the reason is chosen.
    const allJobs: JobPostDto[] = [];
    const perSource: SourceDiagnosticDto[] = [];
    // Rows of the calls that RAN — the failure count excludes sources a bound
    // skipped or abandoned (counted as skipped instead) and sources a
    // disconnect left unstarted.
    const ranRows: SourceDiagnosticDto[] = [];
    // Spec 1721 / FR-20 — every selected source whose result must not be used
    // to expire its postings, once per source, in fan-out order.
    const problems: ProblemSource[] = [];
    const noteSource = (index: number, rows: ReadonlyArray<SourceDiagnosticDto>): void => {
      const site = selectedScrapers[index]?.site ?? 'unknown';
      if (stopped.has(index)) {
        problems.push({ site, reason: 'skipped' });
        return;
      }
      ranRows.push(...rows);
      for (const row of rows) {
        const problem = problemOfRanSource(row, input.resultsWanted);
        if (problem) {
          problems.push(problem);
          return;
        }
      }
    };
    if (multi) {
      const rowsBySource = this.mergeLocationOutcomes(
        selectedScrapers,
        locationOutcomes,
        searchLocations.length,
        allJobs,
        perSource,
      );
      rowsBySource.forEach((rows, index) => noteSource(index, rows));
    } else {
      results.forEach((result, index) => {
        const site = selectedScrapers[index]?.site ?? 'unknown';
        if (result?.status === 'fulfilled') {
          allJobs.push(...result.value.jobs);
        }
        const diag = settledDiagnostic(site, result);
        const row = new SourceDiagnosticDto(site, diag.count, diag.reason, diag.detail);
        perSource.push(row);
        noteSource(index, [row]);
      });
    }
    const completeness = buildSearchCompleteness(firstStop, boundStopped.size, ranRows, [
      ...problems,
      ...keywordProblems,
    ]);
    if (!completeness.complete) {
      this.logger.warn(
        `Incomplete crawl (${completeness.stopReason}): ${completeness.sourcesSkipped} of ` +
          `${selectedScrapers.length} sources skipped or abandoned, ${completeness.sourcesFailed} failed`,
      );
    }

    // Post-processing: salary enrichment (mirrors Python __init__.py logic)
    for (const job of allJobs) {
      this.postProcessSalary(job, input);
    }

    // Spec 5162 — one normalize pass over the aggregated results: trim edge
    // whitespace/zero-width chars, collapse interior runs in display names,
    // blank -> null. Runs AFTER postProcessSalary so the fields it writes
    // (e.g. salarySource) get cleaned too.
    for (let i = 0; i < allJobs.length; i++) {
      allJobs[i] = normalizeJobPost(allJobs[i]);
    }

    // Sort by site name then by posted time (most recent first). Spec 1696:
    // `postedSortKey` orders by `datePostedAt` when a source gives an instant,
    // else by `datePosted` (start of its day); an unparseable date sorts last
    // instead of making the comparator return NaN.
    allJobs.sort((a, b) => {
      const siteCompare = (a.site ?? '').localeCompare(b.site ?? '');
      if (siteCompare !== 0) return siteCompare;

      return postedSortKey(b) - postedSortKey(a);
    });

    // Spec 5161 — drain, close, and snapshot each sink that ran. A timed-out
    // scrape keeps writing to its sink after `withDeadline` rejects, and
    // browser plugins often leave the final response's body read pending when
    // they return — the bounded drain is what keeps that body.
    //
    // Fork-sync hardening — a request whose fetch target came from the caller
    // (`companyUrl`, or a host-shaped `companySlug`) gets metadata only:
    // returning bodies would make the server a read proxy for any URL the
    // egress guard allows, fetched from the server's own address.
    //
    // Every entry, full or metadata-only, is also scrubbed once more by the
    // capture layer's rules, now with the request's own `auth` values too
    // (env credentials first, `auth` values second): see `raw-entry-redaction.ts`.
    const rawBySource: Record<string, RawHttpEntry[]> = {};
    if (captureRaw) {
      if (withholdRawBodies) {
        this.logger.warn(
          'include_raw: the caller chose the fetch target (companyUrl / companySlug); ' +
            'returning request metadata only, no bodies',
        );
      }
      const scrubber = collectRawCaptureSecrets(process.env, input.auth);
      for (let index = 0; index < sinks.length; index++) {
        const sink = sinks[index];
        if (!sink) continue;
        await drainRawCapture(sink);
        rawBySource[selectedScrapers[index].site] = sink.entries.map((entry) =>
          withholdRawBodies
            ? toMetadataOnlyRawEntry(entry, scrubber)
            : redactRawEntry(entry, scrubber),
        );
      }
    }

    // Surface `companyDomain` values that did not map to a registered Site token as
    // diagnostics when the request still had at least one valid explicit selector (Spec 5095).
    for (const domain of unresolvedDomains) {
      perSource.push(
        new SourceDiagnosticDto(
          `companyDomain:${domain}`,
          0,
          'bad_input',
          `domain \`${domain}\` → token \`${deriveSiteToken(domain)}\` is not a registered plugin`,
        ),
      );
    }

    // Spec 1700 — locations dropped by the cap are reported, not silently
    // ignored, in the same shape as the `companyDomain:` rows above.
    for (const location of plan.overCap) {
      perSource.push(
        new SourceDiagnosticDto(
          `location:${location}`,
          0,
          'bad_input',
          `dropped: over the ${plan.maxLocations}-location cap`,
        ),
      );
    }
    // Spec 1720 — keyword-only sources that list mode did not dispatch.
    perSource.push(...keywordSkippedRows);

    this.logger.log(`Total aggregated jobs: ${allJobs.length}`);
    // `cancelled` marks a PARTIAL result (sources were not started): callers
    // must not cache or persist it as if it were the answer to the request.
    return cancelledSkipped > 0
      ? { jobs: allJobs, perSource, completeness, rawBySource, cancelled: true }
      : { jobs: allJobs, perSource, completeness, rawBySource };
  }

  /**
   * Resolve the locations a search runs (Spec 1700).
   *
   * - `locations` absent → the input is returned untouched (the legacy path:
   *   same object, same plugin input, same cache key).
   * - `locations` present and resolving to 0 or 1 location → collapses to the
   *   single-location path with `location` set to that entry (or left as the
   *   caller sent it) and `locations` removed, so plugins never see a list.
   * - 2 or more → multi-location mode; the per-location clones are built in
   *   {@link scrapeSiteAcrossLocations}.
   */
  private planLocations(input: ScraperInputDto): {
    input: ScraperInputDto;
    locations: string[];
    overCap: string[];
    maxLocations: number;
  } {
    if (input.locations === undefined || input.locations === null) {
      return { input, locations: [], overCap: [], maxLocations: 0 };
    }
    const maxLocations = readMaxSearchLocations(this.configService);
    const { locations, overCap } = resolveSearchLocations(input, maxLocations);
    if (locations.length > 1) {
      return { input, locations, overCap, maxLocations };
    }
    return {
      input: new ScraperInputDto({
        ...input,
        location: locations[0] ?? input.location,
        locations: undefined,
      }),
      locations: [],
      overCap,
      maxLocations,
    };
  }

  /**
   * Run one site across every location, one after another (Spec 1700).
   *
   * - Each call gets a fresh clone of the caller's input with `location` set
   *   and `locations` removed; `offset` and `resultsWanted` are the caller's,
   *   never advanced by an earlier location.
   * - A failing location does not affect the others.
   * - Once a call shows the source refusing us (429, `rate_limited`, blocked,
   *   circuit open and, since Spec 1714, 503 — `EVER_JOBS_SEARCH_STOP_ON_503=false`
   *   restores the pre-1714 list), the remaining locations are NOT attempted —
   *   continuing would hammer a host that has already said stop.
   * - The search deadline is checked before every location and raced during
   *   each call, exactly like the single-location pool.
   * - Consecutive attempted calls are {@link locationPauseMs} apart: the
   *   operator's `intervalMs`, raised to the plugin's declared
   *   `minRequestIntervalMs`.
   * - The whole loop runs in one scoped response memo (`runWithHttpMemo`,
   *   T13): a plugin that fetches its whole board and filters locally sends
   *   the same request for every location, and every repeat is answered from
   *   the memo, so N locations cost one board fetch. A plugin that sends the
   *   location to its host builds a different request per location and still
   *   gets one real request each. `EVER_JOBS_SEARCH_LOCATION_MEMO=off` turns
   *   the memo off (every location fetches again, as before).
   *
   * Never throws.
   */
  private async scrapeSiteAcrossLocations(
    site: Site,
    scraper: IScraper,
    input: ScraperInputDto,
    locations: readonly string[],
    deadlineAt: number,
    intervalMs: number,
    callerCrawl?: CrawlPolicyOverride,
    sink?: RawCaptureSink,
  ): Promise<LocationOutcome[]> {
    // Optional call: test doubles of the registry often omit getMetadata.
    const pauseMs = locationPauseMs(intervalMs, this.registry.getMetadata?.(site)?.minRequestIntervalMs);
    const { result, stats } = await runWithHttpMemo(
      () => this.runLocationLoop(site, scraper, input, locations, deadlineAt, pauseMs, callerCrawl, sink),
      { methods: httpMemoMethodsFromEnv() },
    );
    if (stats.hits > 0) {
      this.logger.log(
        `${site}: ${locations.length} locations, ${stats.misses} requests sent, ` +
          `${stats.hits} answered from the search's response memo`,
      );
    }
    return result;
  }

  /**
   * The body of {@link scrapeSiteAcrossLocations}, inside its memo scope.
   *
   * Spec 1690: every location call goes through `scrapeOne`, so it runs in its
   * own scrape context (site, plugin crawl manifest, the caller's crawl override
   * built once per search, caller proxies) with its own `AbortController`, which
   * the search deadline aborts exactly as in the single-location pool — queued
   * and in-flight requests of an abandoned location stop, and the remaining
   * locations are skipped by the deadline check.
   */
  private async runLocationLoop(
    site: Site,
    scraper: IScraper,
    input: ScraperInputDto,
    locations: readonly string[],
    deadlineAt: number,
    intervalMs: number,
    callerCrawl?: CrawlPolicyOverride,
    sink?: RawCaptureSink,
  ): Promise<LocationOutcome[]> {
    const out: LocationOutcome[] = [];
    let refusal: LocationRefusal | undefined;
    let attempted = false;
    // Spec 1714 FR-14 — a 503 is a refusal too (EVER_JOBS_SEARCH_STOP_ON_503=false: pre-1714).
    const stopOn503 = searchStopOn503();
    // Set when the deadline race abandons a call. The timer can fire a few ms
    // before `Date.now()` reaches `deadlineAt` (libuv's cached loop time), so
    // without it the next location could still start after the cut.
    let deadlineHit = false;
    for (const location of locations) {
      if (refusal) {
        this.metrics.scraperRequestsTotal.inc({ site, status: 'location_skipped' });
        out.push({ location, notAttempted: refusal });
        continue;
      }
      if (attempted && intervalMs > 0 && !deadlineHit && Date.now() < deadlineAt) {
        await this.pause(Math.min(intervalMs, deadlineAt - Date.now()));
      }
      if (deadlineHit || Date.now() >= deadlineAt) {
        this.metrics.scraperRequestsTotal.inc({ site, status: 'deadline_skipped' });
        out.push({
          location,
          deadlineSkipped: true,
          settled: {
            status: 'rejected',
            reason: new Error(`${site}: skipped (search deadline exceeded)`),
          },
        });
        continue;
      }
      attempted = true;
      const perLocation = new ScraperInputDto({ ...input, location, locations: undefined });
      const controller = new AbortController();
      let deadlineAborted = false;
      try {
        const value = await withDeadline(
          this.scrapeOne(site, scraper, perLocation, { callerCrawl, signal: controller.signal, sink }),
          deadlineAt,
          site,
          () => {
            deadlineAborted = this.abortAtDeadline(site, controller);
          },
        );
        out.push({ location, settled: { status: 'fulfilled', value } });
        const reason = refusalFromDiagnostics(value.diagnostics, stopOn503);
        if (reason) refusal = { reason, trigger: location };
      } catch (err) {
        out.push({ location, settled: { status: 'rejected', reason: err }, deadlineAborted });
        if (err instanceof FanoutDeadlineError) deadlineHit = true;
        const reason = refusalFromError(err, stopOn503);
        if (reason) refusal = { reason, trigger: location };
      }
      if (refusal) {
        this.logger.warn(
          `${site}: refused the search for "${location}" (${refusal.reason}); ` +
            `not asking it for the remaining locations`,
        );
      }
    }
    return out;
  }

  /**
   * Merge multi-location outcomes (Spec 1700): one diagnostic row per
   * (site, location), and the jobs with the duplicates the fan-out itself
   * created removed — the same posting from the same source under two
   * locations. The first occurrence wins, in caller location order. This runs
   * before, and independently of, the cross-source dedup engine, so it also
   * applies to `?dedup=false` callers. Returns the rows of each source, by
   * fan-out index, for the crawl-completeness record (Spec 1721).
   */
  private mergeLocationOutcomes(
    selected: ReadonlyArray<{ site: Site }>,
    outcomes: ReadonlyArray<LocationOutcome[] | undefined>,
    locationCount: number,
    allJobs: JobPostDto[],
    perSource: SourceDiagnosticDto[],
  ): SourceDiagnosticDto[][] {
    const seen = new Set<string>();
    const rowsBySource: SourceDiagnosticDto[][] = [];
    let raw = 0;
    let duplicates = 0;
    selected.forEach(({ site }, index) => {
      const rows: SourceDiagnosticDto[] = [];
      rowsBySource[index] = rows;
      for (const outcome of outcomes[index] ?? []) {
        if (outcome.notAttempted) {
          rows.push(
            new LocatedSourceDiagnosticDto(
              site,
              0,
              outcome.notAttempted.reason,
              `not attempted: ${site} refused the search for "${outcome.notAttempted.trigger}"`,
              outcome.location,
            ),
          );
          continue;
        }
        const settled = outcome.settled;
        if (settled?.status === 'fulfilled') {
          for (const job of settled.value.jobs) {
            raw++;
            const key = fanoutIdentity(site, job);
            if (key !== undefined) {
              if (seen.has(key)) {
                duplicates++;
                continue;
              }
              seen.add(key);
            }
            allJobs.push(job);
          }
        }
        const row = settledDiagnostic(site, settled);
        rows.push(
          new LocatedSourceDiagnosticDto(site, row.count, row.reason, row.detail, outcome.location),
        );
      }
      perSource.push(...rows);
    });
    this.logger.log(
      `multi-location: ${selected.length} sites × ${locationCount} locations → ` +
        `${raw} raw, ${duplicates} same-source duplicates removed`,
    );
    return rowsBySource;
  }

  /** Politeness pause between one source's location calls. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  }

  /**
   * Dispatch a single source. Extracted from the fan-out loop by Spec 5026 so
   * the worker pool has a plain unit of work to schedule.
   *
   * Spec 1690 §4.1/§4.6: the scrape runs inside a scrape context carrying the
   * site, the plugin's `@SourcePlugin({ crawl })` defaults, the caller's crawl
   * override, the deadline `AbortSignal` and the caller's proxies — every
   * HttpClient/BrowserPool call the plugin makes reads its policy from there.
   */
  private async scrapeOne(
    site: Site,
    scraper: IScraper,
    input: ScraperInputDto,
    options: ScrapeOneOptions = {},
  ): Promise<JobResponseDto> {
    // Resolve retry policy for this source. Kept for backward compatibility:
    // plugins still receive a DTO with these filled in. Inside the scrape
    // context HttpClient ignores them (the context carries the policy), and
    // these FILLED values never become caller overrides — only what the
    // caller actually sent does (`callerCrawl`, built from `input`).
    const globalRetry = this.configService.get('retry');
    const perSourceRetry = globalRetry.perSource?.[site] || {};

    // Spec 1714 FR-2/FR-5/FR-7 — the source's effective caller-override mode:
    // the global EVER_JOBS_CRAWL_CALLER_OVERRIDES tightened by the plugin's own
    // lock (`@SourcePlugin({ crawl: { callerOverrides } })`, e.g. Softy's
    // `stricter`), or replaced by an operator `sites[<site>].callerOverrides`.
    // Site level: host locks are applied per request inside HttpClient.
    const crawlEnv = readCrawlPolicyEnv();
    const lock = resolveCallerOverrides({ site, plugin: this.pluginCrawlPolicy(site) }, crawlEnv);

    // Spec 1690 §4.4: a caller's proxies reach every plugin client through the
    // scrape context — unless the operator refuses them
    // (EVER_JOBS_CRAWL_CALLER_PROXIES=none; the default whenever caller
    // overrides are not `any`) or, since Spec 1714, the source's lock does
    // (`crawlCallerProxiesAllowedFor`). Refused proxies reach neither the context
    // nor the DTO a plugin could forward to createHttpClient.
    const proxies = this.callerProxies(input, lock, crawlEnv);
    // Spec 1714 FR-7 (audit K3) — requestTimeout gated by the same mode: under
    // `stricter` only ≥ 60 s, under `none` ignored; `any` (every source without a
    // lock on a default install) passes it through unchanged.
    // EVER_JOBS_CRAWL_STRICTER_RULES=1690 leaves it ungated (pre-1714).
    const timeout = callerRequestTimeout(input, lock, crawlEnv);
    if (!timeout.accepted) {
      this.logger.debug(`${site}: ${timeout.note ?? 'requestTimeout replaced by the default'}`);
    }
    const scraperInput = new ScraperInputDto({
      ...input,
      proxies,
      // Only when the gate changed it, so an ungated source gets exactly today's DTO.
      ...(timeout.value !== input.requestTimeout ? { requestTimeout: timeout.value } : {}),
      retries: input.retries ?? perSourceRetry.retries ?? globalRetry.defaultRetries,
      retryDelay: input.retryDelay ?? perSourceRetry.delayMs ?? globalRetry.defaultDelayMs,
      retryBackoff: input.retryBackoff ?? perSourceRetry.backoff ?? globalRetry.defaultBackoff,
      retryMaxDelay: input.retryMaxDelay ?? perSourceRetry.maxDelayMs ?? 30000,
    });

    const signal = options.signal;
    const scrapeContext: ScrapeContext = {
      site,
      plugin: this.pluginCrawlPolicy(site),
      caller: 'callerCrawl' in options ? options.callerCrawl : this.buildCallerCrawl(input),
      signal,
      proxies,
      // Spec 1715 audit C0 — the (site-gated) caller timeout, so HttpClient can gate it
      // again per request HOST: an unlocked plugin (e.g. jsonld with a Softy
      // companyUrl) cannot carry a tiny caller timeout to a locked host, and a short
      // caller timeout never cools a host. A value of 60 s or more is left unchanged,
      // so a search without `requestTimeout` (the DTO default, 60) behaves as before.
      ...(typeof scraperInput.requestTimeout === 'number' && Number.isFinite(scraperInput.requestTimeout)
        ? { callerRequestTimeout: scraperInput.requestTimeout }
        : {}),
    };
    // Spec 1690 §4.6 — once the deadline aborted this scrape, its failure says
    // nothing about the source's health: mark it circuit-neutral so the
    // breaker counts it neither as a failure nor as a success.
    const dispatch = async (): Promise<JobResponseDto> => {
      try {
        // Spec 5161 — the capture context wraps only the scrape call, inside
        // the scrape context, so plugin HTTP + delegated scrapes inherit the sink.
        const run = (): Promise<JobResponseDto> =>
          options.sink
            ? runWithRawCapture(options.sink, () => scraper.scrape(scraperInput))
            : scraper.scrape(scraperInput);
        return await runWithScrapeContext(scrapeContext, run);
      } catch (err) {
        throw signal?.aborted ? CircuitBreakerService.markNeutral(err) : err;
      }
    };

    this.logger.log(`Starting search for ${site} (${this.describeEffectivePolicy(scrapeContext, scraperInput)})`);
    const scraperStop = this.metrics.scraperDuration.startTimer({ site });
    try {
      // Spec 005 / T04 — wrap the per-source dispatch in the circuit
      // breaker when bound. The interceptor short-circuits with
      // `ERR_SOURCE_CIRCUIT_OPEN` once the breaker has tripped, which
      // we surface as a `circuit_open` metric status (not `error`) so
      // operators can distinguish "source down" from "we stopped
      // calling source" on the dashboard.
      const response = this.circuitBreaker
        ? await this.circuitBreaker.wrap(site, dispatch)
        : await dispatch();
      scraperStop();
      // Derive the metric from the diagnostic rather than from the promise
      // settling. A plugin that swallows its error resolves normally, so a
      // flat 'success' here reported a fully-failed scrape as a success and
      // every dashboard built on this counter was wrong.
      const outcome = response.diagnostics?.reason;
      this.metrics.scraperRequestsTotal.inc({
        site,
        status: !outcome ? 'success' : response.jobs.length > 0 ? 'partial' : outcome,
      });
      // Tag each job with the site it came from
      for (const job of response.jobs) {
        job.site = site;
      }
      this.logger.log(`${site}: found ${response.jobs.length} jobs`);
      return response;
    } catch (err: any) {
      scraperStop();
      const isCircuitOpen = err?.code === ERR_SOURCE_CIRCUIT_OPEN;
      // Spec 1690 §4.6 — we cancelled it at the search deadline; nobody is
      // waiting for this result any more.
      const isDeadlineAbort = !isCircuitOpen && signal?.aborted === true;
      this.metrics.scraperRequestsTotal.inc({
        site,
        status: isCircuitOpen ? 'circuit_open' : isDeadlineAbort ? 'deadline_aborted' : 'error',
      });
      if (isCircuitOpen) {
        // Breaker short-circuits are an *expected* fan-out outcome
        // for a degraded source — log at warn, not error, and keep
        // the message terse so logs stay readable.
        this.logger.warn(`${site}: skipped (circuit open)`);
      } else if (isDeadlineAbort) {
        this.logger.warn(`${site}: aborted at the search deadline (${err?.message ?? err})`);
      } else {
        this.logger.error(`${site} search failed: ${err.message}`);
      }
      throw err;
    }
  }

  /**
   * The caller's crawl override for a search (Spec 1690 §4.1): the `crawl`
   * object plus the legacy flat fields the caller actually sent, validated.
   * Problems are logged once here rather than once per source.
   */
  private buildCallerCrawl(input: ScraperInputDto): CrawlPolicyOverride | undefined {
    const { override, warnings } = buildCallerCrawlOverride(input);
    if (warnings.length > 0) {
      this.logger.warn(`Search crawl policy: ${warnings.join('; ')}`);
    }
    return override;
  }

  /**
   * The caller's `proxies`, when the operator lets callers supply them
   * (`EVER_JOBS_CRAWL_CALLER_PROXIES`, Spec 1690 §4.4); otherwise `undefined`.
   *
   * With a source's `lock` (Spec 1714 FR-5, `crawlCallerProxiesAllowedFor`): a
   * site owner's lock (`plugin` / `builtin-host` source) keeps them only when the
   * effective mode is `any` and the operator allows caller proxies; an operator
   * per-site value keeps them exactly when it is `any`; no lock (`default` /
   * `env-global`) decides exactly as before.
   */
  private callerProxies(
    input: ScraperInputDto,
    lock?: CallerOverridesResolution,
    env: CrawlPolicyEnvConfig = readCrawlPolicyEnv(),
  ): string[] | undefined {
    if (!input.proxies?.length) return input.proxies;
    const allowed = lock ? crawlCallerProxiesAllowedFor(lock, env) : crawlCallerProxiesAllowed(env);
    return allowed ? input.proxies : undefined;
  }

  /**
   * Sites of this search whose caller-override lock refuses the caller's
   * `proxies` although the global setting allows them (Spec 1714 FR-5), for one
   * warning per search. Empty when no proxies were sent or none is refused.
   */
  private sitesRefusingCallerProxies(input: ScraperInputDto, sites: readonly Site[]): string[] {
    if (!input.proxies?.length) return [];
    const env = readCrawlPolicyEnv();
    if (!crawlCallerProxiesAllowed(env)) return [];
    return sites.filter((site) => {
      const lock = resolveCallerOverrides({ site, plugin: this.pluginCrawlPolicy(site) }, env);
      return !crawlCallerProxiesAllowedFor(lock, env);
    });
  }

  /**
   * The retry/pacing figures this source actually runs under — the crawl policy
   * resolved for the site in its scrape context (Spec 1690), not the DTO values
   * filled in for backward compatibility, which HttpClient ignores inside the
   * context. Falls back to those, labelled, if the policy cannot be resolved.
   */
  private describeEffectivePolicy(scrapeContext: ScrapeContext, scraperInput: ScraperInputDto): string {
    try {
      const policy = runWithScrapeContext(scrapeContext, () => getEffectiveCrawlPolicy());
      return (
        `retries=${policy.retries}, backoff=${policy.retryBackoff}, ` +
        `maxPerHost=${policy.maxConcurrentPerHost}, minIntervalMs=${policy.minIntervalMs}`
      );
    } catch {
      return `DTO retries=${scraperInput.retries}, DTO backoff=${scraperInput.retryBackoff}`;
    }
  }

  /**
   * The plugin's `@SourcePlugin({ crawl })` defaults, if it declares any. The
   * optional call keeps registry stand-ins without `getMetadata` (test stubs)
   * working.
   */
  private pluginCrawlPolicy(site: Site): PluginCrawlPolicy | undefined {
    return this.registry.getMetadata?.(site)?.crawl;
  }

  /**
   * Abort a scrape the search deadline just abandoned (Spec 1690 §4.6), unless
   * `EVER_JOBS_CRAWL_ABORT_ON_DEADLINE=false`. Returns whether it aborted.
   */
  private abortAtDeadline(site: Site, controller: AbortController): boolean {
    if (controller.signal.aborted || !readCrawlPolicyEnv().abortOnDeadline) {
      return false;
    }
    const reason = Object.assign(
      new Error(`${site}: aborted (search deadline exceeded)`),
      { name: 'AbortError', code: ERR_SCRAPE_DEADLINE_ABORTED, site },
    );
    controller.abort(reason);
    this.logger.debug(`${site}: search deadline passed — aborted its outstanding requests`);
    return true;
  }

  /**
   * Resolves `companyDomain` values to registered `Site` tokens.
   *
   * A plugin that declares the domain wins (`companyDomains`, Spec 5086);
   * otherwise the token is derived from the domain (Spec 5069). Returns both
   * the resolved set and the list of domains that did not map to a registered
   * Site token; callers decide whether to fail or to surface them as diagnostics (Spec 5095).
   */
  private resolveCompanyDomains(domains: string[] | undefined): {
    resolved: Set<Site>;
    unresolved: string[];
  } {
    const resolved = new Set<Site>();
    if (!domains?.length) {
      return { resolved, unresolved: [] };
    }

    const unresolved: string[] = [];
    for (const raw of domains) {
      const trimmed = raw?.trim();
      if (!trimmed) {
        continue;
      }
      const site = this.registry.siteForDomain(trimmed) ?? siteFromDomain(trimmed);
      if (site) {
        resolved.add(site);
      } else {
        unresolved.push(trimmed);
      }
    }

    return { resolved, unresolved };
  }

  /**
   * Builds the effective list of sites from explicit `siteType` values and
   * resolved `companyDomain` values, deduplicated while preserving order.
   */
  private buildEffectiveSites(
    explicitSites: Site[] | undefined,
    resolvedSites: Set<Site>,
  ): Site[] {
    const effective = new Set<Site>();
    if (explicitSites?.length) {
      for (const site of explicitSites) {
        effective.add(site);
      }
    }
    for (const site of resolvedSites) {
      effective.add(site);
    }
    return Array.from(effective);
  }

  /**
   * Post-processes a single job's salary data.
   * If the scraper provided direct compensation, optionally convert to annual.
   * If no compensation was returned and the country is USA, try to parse salary from the description.
   * This mirrors the orchestrator logic for salary post-processing.
   *
   * Spec 1695: the rule lives in `postProcessCompensation` (pure; the
   * scraper's compensation object is never mutated). Setting
   * `EVER_JOBS_SALARY_GRAMMAR=legacy` restores the pre-1695 rules exactly.
   */
  private postProcessSalary(job: JobPostDto, input: ScraperInputDto): void {
    const { compensation, salarySource } = postProcessCompensation({
      compensation: job.compensation,
      description: job.description,
      country: input.country ?? Country.USA,
      enforceAnnualSalary: input.enforceAnnualSalary ?? false,
    });
    job.compensation = compensation;
    job.salarySource = salarySource;
  }

  /**
   * Dynamically register a new scraper (used by community plugins)
   */
  registerScraper(site: string, scraper: IScraper) {
    this.registry.registerExternal(site, scraper);
  }

  /**
   * List all currently registered source keys
   */
  listRegisteredSources(): string[] {
    return this.registry.listSiteKeys();
  }
}
