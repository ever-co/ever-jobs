import {
  Controller,
  Post,
  Body,
  Logger,
  Query,
  Res,
  StreamableFile,
  Optional,
  Inject,
  BadRequestException,
  HttpException,
  HttpStatus,
  Req,
} from '@nestjs/common';
import {
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import {
  ScraperInputDto,
  JobPostDto,
  SourceDiagnosticDto,
  summarizeSourceDiagnostics,
  DEFAULT_DIAGNOSTICS_LIMIT,
  type DiagnosticsMode,
  JobAnalysisDto,
  LIVENESS_CHECKER_TOKEN,
  LEGITIMACY_CHECKER_TOKEN,
  type ILivenessChecker,
  type ILegitimacyChecker,
  type LegitimacyInput,
  type RawHttpEntry,
  JOB_LIVENESS_REASON_FRESH_FETCH,
  JOB_LIVENESS_REASON_LISTED,
} from '@ever-jobs/models';
import { ConfigService } from '@nestjs/config';
import {
  applyJobExclusions,
  exclusionSpecFromInput,
  hasExclusionInput,
  runWithScrapeContext,
  toCsvCell,
} from '@ever-jobs/common';
import {
  LIVENESS_CRAWL_SITE,
  livenessDeadlineMs,
  livenessTrustFreshFetch,
  livenessTrustListedMaxAgeMs,
} from './crawl-policy.mapping';
import { JobsService, readMaxSearchLocations } from './jobs.service';
import { AggregateResult, JobsAggregator } from './jobs.aggregator';
import {
  NDJSON_CONTENT_TYPE,
  NDJSON_HEARTBEAT_MS,
  NdjsonWriter,
} from './ndjson-writer';
import {
  SearchProgress,
  SearchRunOptions,
  clampResultsWanted,
  describeTerm,
  dropCallerCaCert,
  normalizeSearchInput,
} from './search-input';
import { SearchCompleteness, failedSingleSourceReason, isSearchCompleteness } from './search-completeness';
import { SEARCH_CACHE_ENDPOINT, readCachedSearch, toCachedSearch } from './search-cache';
import {
  DEFAULT_CACHE_MAX_JOBS,
  DEFAULT_FANOUT_DEADLINE_MS,
  DEFAULT_LIVENESS_MAX_URLS,
  DEFAULT_MAX_RESULTS_WANTED,
  isCacheableJobCount,
} from '../config/search-config';
import {
  SEARCH_DEADLINE_ALLOW_UNBOUNDED_ENV_VAR,
  SEARCH_DEADLINE_MAX_ENV_VAR,
  clampRequestedDeadline,
  sanitizeDeadlineCap,
} from '../config/search-deadline-config';
import {
  INCLUDE_RAW_API_KEYS_ENV_VAR,
  INCLUDE_RAW_ENABLED_ENV_VAR,
  INCLUDE_RAW_MAX_CONCURRENT_ENV_VAR,
  includeRawMaxConcurrent,
} from '../config/include-raw-config';
import { assertIncludeRawAllowed } from '../auth/include-raw-access';
import { AnalyticsService } from '@ever-jobs/analytics';
import { CacheService } from '../cache/cache.service';
import { searchCacheParams } from './search-cache-params';

/**
 * Crawl-policy site key for liveness enrichment (Spec 1690) — defined in
 * `crawl-policy.mapping.ts` (so the crawl-policy endpoint can accept it) and
 * re-exported here. The probes run in a scrape context under this site, so they
 * obey the global crawl policy (honest UA, per-host pacing, back-off, egress
 * guard) and an operator can tune them on their own with
 * `EVER_JOBS_CRAWL_POLICIES={"sites":{"liveness-http":{...}}}`. The search
 * caller's `crawl` is deliberately not applied: liveness probes other hosts than
 * the search did, and a caller's `retries` would override the checker's own
 * `retries: 0` (one cheap verdict, not a retry storm). The batch is bounded by
 * `EVER_JOBS_LIVENESS_DEADLINE_MS` (default 60 s).
 */
export { LIVENESS_CRAWL_SITE };

/**
 * The fan-out stopped starting sources because the NDJSON client disconnected
 * (Spec 1721 / FR-14). Thrown by `runSearch` so the partial result is never
 * cached, deduped or persisted.
 */
export class SearchCancelledError extends Error {
  constructor() {
    super('client disconnected; the fan-out stopped starting sources and the partial result was discarded');
    this.name = 'SearchCancelledError';
  }
}

/**
 * Jobs classified per step of an NDJSON stream (Spec 1730 / FR-12): each step
 * attaches `careerLevel` to this many jobs, then writes their lines. Around
 * 15–25 ms of classification on an idle core, so the first job line is not held
 * back by the rest of the set; the classification itself yields to the event
 * loop inside the aggregator (NFR-2).
 */
export const NDJSON_CAREER_LEVEL_CHUNK = 256;

@ApiTags('Jobs')
@Controller('api/jobs')
export class JobsController {
  private readonly logger = new Logger(JobsController.name);

  /**
   * `include_raw` searches scraping right now (fork-sync hardening). Each can
   * retain up to 20 MiB of upstream bodies and always runs a fresh scrape, so
   * they are bounded by `rawCapture.maxConcurrent` per process.
   */
  private rawCaptureInFlight = 0;

  constructor(
    private readonly jobsService: JobsService,
    private readonly aggregator: JobsAggregator,
    private readonly analyticsService: AnalyticsService,
    private readonly cacheService: CacheService,
    private readonly configService: ConfigService,
    // Spec 740 — opt-in corpus signals. Optional so the controller boots even if a checker
    // module isn't wired; enrichment is simply skipped when the binding is absent.
    @Optional()
    @Inject(LIVENESS_CHECKER_TOKEN)
    private readonly livenessChecker?: ILivenessChecker,
    @Optional()
    @Inject(LEGITIMACY_CHECKER_TOKEN)
    private readonly legitimacyChecker?: ILegitimacyChecker,
  ) {}

  /**
   * POST /api/jobs/search
   *
   * Primary job search endpoint. Accepts a JSON body with search criteria
   * and returns results with caching, CSV export, and pagination support.
   *
   * Output format and pagination are controlled via query parameters:
   *   ?format=csv    → returns CSV file download
   *   ?format=ndjson → streams one JSON line per job (Spec 1721)
   *   ?paginate=true&page=1&page_size=10 → paginated JSON
   *   ?dedup=false   → opt out of cross-source deduplication (default true)
   *
   * Omitting `searchTerm` (or sending null / "" / whitespace) is LIST MODE
   * (Spec 1720): every selected source lists what it can, no keyword filter.
   */
  @Post('search')
  @ApiOperation({
    summary: 'Search for jobs across multiple sources',
    description:
      'Searches selected job boards concurrently and returns a merged, sorted list of job postings. ' +
      'Supports caching, CSV export (via ?format=csv), NDJSON streaming (via ?format=ndjson), pagination ' +
      '(via ?paginate=true), and cross-source deduplication (default ?dedup=true; pass ?dedup=false to opt out). ' +
      'Omit `searchTerm` for LIST MODE: every selected source returns what it can list without a keyword, ' +
      'up to `resultsWanted` per source. Use ?format=ndjson for list mode: it streams the whole result of one crawl. ' +
      'An unpaginated JSON or CSV body is built as one string and is capped only by EVER_JOBS_MAX_JOBS_PER_SEARCH ' +
      '(default 40000 raw jobs). ?paginate=true is not a substitute: each page is a separate request, and pages share ' +
      'one crawl only while the search cache holds its raw set (ENABLE_CACHE=true, off by default, AND the raw set ' +
      'within EVER_JOBS_CACHE_MAX_JOBS, default 5000; incomplete crawls are never cached). Otherwise every page re-runs ' +
      'the whole fan-out, and pages can disagree (a job on two pages or on none, count changing between pages). ' +
      'Every job carries a stable cross-source `dedupKey`. ' +
      'Spec 1700: `locations` searches several places in one request (per_source then has one row per ' +
      '(source, location)); `excludeTitleTerms` / `excludeKeywords` / `excludePresets` drop matching jobs after ' +
      'dedup — `count` and pagination are post-exclusion (NDJSON streams only the kept jobs), and the JSON response ' +
      'carries `exclusion_metrics` (with `samples` when ?diagnostics is set) whenever an exclusion field was supplied.',
  })
  @ApiQuery({
    name: 'format',
    required: false,
    enum: ['json', 'csv', 'ndjson'],
    description:
      'Output format: json (default), csv, or ndjson. ndjson streams Content-Type application/x-ndjson: ' +
      '{"type":"progress","sourcesDone":n,"sourcesTotal":m,"jobs":k} immediately (0/0/0), at fan-out start and at most every ~10 s, ' +
      'then one {"type":"job","data":{…}} per job (same order and per-job shape as json), then ' +
      '{"type":"end","total":N,"deduped":bool,"durationMs":ms,"complete":bool,"stopReason":"deadline"|"job_ceiling"|null,' +
      '"sourcesSkipped":n,"sourcesFailed":n,"sourcesPartial":n,"problemSources":[{"site":"…","reason":"…"}],"problemSourcesTotal":n} ' +
      '— complete=false means the fan-out deadline or the job ceiling left sources unscraped, so a job missing from this result ' +
      'may still be open. Decide expiry PER SOURCE: only a selected source that is not in problemSources (failed, partial, ' +
      'skipped, cut at resultsWanted, or not queried in list mode — at most 2500 listed, which fits the whole catalogue; ' +
      'problemSourcesTotal > its length means truncated, then assume none clean) ran cleanly and may expire its postings. ' +
      'Decide expiry on a dedup=false crawl: with dedup=true a posting can be missing merely because it was merged into ' +
      "another source's record. A source that stops below resultsWanted because of its own paging limit is not listed, " +
      'so absence from one clean crawl is evidence, not proof. Incomplete crawls are never cached. ' +
      'On failure after headers: {"type":"error","message":"…"} ' +
      'and NO end line — treat a missing end line as a truncated result. Ignore unknown line types. ' +
      'paginate/page/page_size are ignored in ndjson mode.',
    example: 'json',
  })
  @ApiQuery({
    name: 'paginate',
    required: false,
    type: Boolean,
    description:
      'Enable pagination. Each page is a separate search: pages share one crawl only while the search cache holds its ' +
      'raw set (ENABLE_CACHE=true and at most EVER_JOBS_CACHE_MAX_JOBS raw jobs); otherwise every page re-runs the ' +
      'whole fan-out. Use format=ndjson for list mode.',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, description: 'Page number (when paginate=true)' })
  @ApiQuery({ name: 'page_size', required: false, type: Number, description: 'Results per page (1-100, default 10)' })
  @ApiQuery({
    name: 'dedup',
    required: false,
    type: Boolean,
    description:
      'Cross-source deduplication. Default true — collapses identical or near-duplicate jobs surfaced by multiple sources into one record. Pass false to keep every observation as a separate result (Spec 003 / FR-1).',
  })
  @ApiQuery({
    name: 'diagnostics',
    required: false,
    description:
      'Per-source outcome breakdown. Off by default — a full fan-out covers ~1 800 sources, and returning a row for each put hundreds of KB of mostly-`ok`/`empty` noise on every response. `true` returns only actionable reasons (blocked, browser_unavailable, fetch_error, timeout, bad_input, circuit_open, unknown); `all` returns every row. `per_source_summary` always reports the complete picture, including rows not returned.',
    example: 'true',
  })
  @ApiQuery({
    name: 'diagnostics_limit',
    required: false,
    type: Number,
    description: 'Cap on returned per_source rows (default 200). Non-positive means no cap.',
  })
  @ApiQuery({
    name: 'include_raw',
    required: false,
    type: Boolean,
    description:
      'Raw HTTP capture for a single source (Spec 5161), an operator debugging aid. Off unless the server sets ' +
      `${INCLUDE_RAW_ENABLED_ENV_VAR}=true (403 otherwise). It needs API key auth on (ENABLE_API_KEY_AUTH=true; ` +
      '503 otherwise) and a valid key in the API key header: a missing or unknown key gets 403 from the global API ' +
      'key guard before the search runs, and no configured API_KEYS gets 503. The key must also be listed in ' +
      `${INCLUDE_RAW_API_KEYS_ENV_VAR} (503 while that list is empty, 403 for a key not in it). Credentials are ` +
      'scrubbed from every entry (the server\'s API keys and secrets, the request\'s own auth values, ' +
      'credential-named query params and JSON fields such as tokens, keyed URL paths), shown as "REDACTED". ' +
      'Valid only when the request resolves to exactly one source; otherwise 400. At most ' +
      `${INCLUDE_RAW_MAX_CONCURRENT_ENV_VAR} (default 2) capture searches run at once; more get 429. Skips the cache ` +
      'read and adds `raw_by_source` to the JSON response (not to ndjson). Two flags say why bodies are missing: ' +
      '`bodies_withheld: "opt_out" | "auth_endpoint"`, set by the capture layer when the plugin opted the request ' +
      'out or the URL is a token / auth endpoint (that entry has no `body` / `request_body`); and ' +
      '`body_withheld: "caller_supplied_url"`, set by the API when the request names its own target ' +
      '(`companyUrl`, or a `companySlug` that can name a host): then every entry keeps only metadata (status, url, ' +
      'final_url, content_type, body_bytes, elapsed_ms, and `bodies_withheld` when set) instead of `body` / ' +
      '`request_body`.',
  })
  @ApiQuery({
    name: 'deadline_ms',
    required: false,
    type: Number,
    description:
      'Per-request fan-out wall-clock budget in ms, a non-negative integer (Spec 5164). Valid only when the request ' +
      'resolves to exactly one source; otherwise 400. A blank, non-numeric, negative or fractional value is a 400. ' +
      'Replaces the server deadline (EVER_JOBS_FANOUT_DEADLINE_MS) for this request only, but by default can only ' +
      `SHORTEN it: a larger value is capped to ${SEARCH_DEADLINE_MAX_ENV_VAR} (default: the server deadline). ` +
      '`0` asks for no deadline and is capped the same way unless the server sets ' +
      `${SEARCH_DEADLINE_ALLOW_UNBOUNDED_ENV_VAR}=true. The deadline actually used is returned in the ` +
      '`X-Search-Deadline-Ms` response header (`0` = none). Ignored by format=ndjson.',
  })
  @ApiQuery({
    name: 'liveness',
    required: false,
    type: Boolean,
    description:
      'Probe each returned posting URL (liveness-http) and attach liveness {state, checkedAt}. Off unless requested. ' +
      'The server can refuse it (EVER_JOBS_LIVENESS_ENABLED=false → no liveness field) and caps probes per request ' +
      '(EVER_JOBS_LIVENESS_MAX_URLS, default 100; jobs past the cap carry no liveness). A posting its source ' +
      'fetched during this request (jobUrlFetchedAt) or listed in an index fetched within ' +
      'EVER_JOBS_LIVENESS_TRUST_LISTED_MAX_AGE_MS (jobUrlListedAt, default 10 min) is not probed: it gets ' +
      "liveness {state: 'active', checkedAt, reason: 'fresh-fetch' | 'listed'}.",
  })
  @ApiQuery({
    name: 'legitimacy',
    required: false,
    type: Boolean,
    description: 'Attach an in-process legitimacy verdict {state, reasons} to each returned job. Off unless requested.',
  })
  @ApiResponse({ status: 200, description: 'Job search results (json / csv / ndjson)' })
  @ApiResponse({
    status: 400,
    description:
      'Invalid input, e.g. an unknown siteCategories value or a companyDomain that maps to no plugin (also for ndjson — checked before the stream starts)',
  })
  @ApiResponse({
    status: 403,
    description:
      'With API key auth on, a missing or unknown API key (the global API key guard, before the search runs); ' +
      `include_raw while the server has it disabled, or with a key not in ${INCLUDE_RAW_API_KEYS_ENV_VAR}`,
  })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded, or too many include_raw searches at once' })
  @ApiResponse({
    status: 503,
    description: `include_raw while API key auth is off, or no API_KEYS or ${INCLUDE_RAW_API_KEYS_ENV_VAR} are configured`,
  })
  async searchJobs(
    @Body() input: ScraperInputDto,
    @Query('format') format?: string,
    @Query('paginate') paginateRaw?: string,
    @Query('page') pageRaw?: string,
    @Query('page_size') pageSizeRaw?: string,
    @Query('dedup') dedupRaw?: string,
    @Query('liveness') livenessRaw?: string,
    @Query('legitimacy') legitimacyRaw?: string,
    @Res({ passthrough: true }) res?: Response,
    // Appended after `res` deliberately. Nest binds these by decorator, so
    // order is irrelevant at runtime — but the parameter list is positional for
    // direct callers (the unit tests construct the controller and call it
    // directly), and inserting ahead of `res` silently shifts it.
    @Query('diagnostics') diagnosticsRaw?: string,
    @Query('diagnostics_limit') diagnosticsLimitRaw?: string,
    @Query('include_raw') includeRawRaw?: string,
    @Query('deadline_ms') deadlineMsRaw?: string,
    // Fork-sync hardening — `include_raw` checks the API key on this request.
    @Req() req?: Request,
  ) {
    // Spec 1720 — normalise the keyword BEFORE logging and the cache lookup,
    // so "", "   ", null and an omitted term are one request and one cache
    // entry, and the log never prints term="undefined".
    normalizeSearchInput(input);
    // T-2880 — before the cache key and every path below (JSON, CSV, NDJSON).
    this.stripCallerCaCert(input);
    // Spec 1720 / FR-12 — clamp before the cache key, so an over-cap request
    // shares the entry of the request the server will actually run.
    const maxResultsWanted = this.configService.get<number>(
      'search.maxResultsWanted',
      DEFAULT_MAX_RESULTS_WANTED,
    );
    const askedResults = clampResultsWanted(input, maxResultsWanted);
    if (askedResults !== undefined) {
      this.logger.warn(
        `resultsWanted ${askedResults} clamped to ${maxResultsWanted} per source (EVER_JOBS_MAX_RESULTS_WANTED)`,
      );
    }
    this.logger.log(
      `Search request: sites=${input.siteType?.join(',') ?? 'all'}` +
        `${input.siteCategories?.length ? `, categories=${input.siteCategories.join(',')}` : ''}` +
        `, term=${describeTerm(input)}, location=${input.location ? JSON.stringify(input.location) : '<none>'}` +
        (input.locations ? `, locations=${JSON.stringify(input.locations)}` : ''),
    );

    // ── Helper parsers ────────────────────
    const parseBool = (v?: string): boolean =>
      v !== undefined && ['true', '1', 'yes'].includes(v.toLowerCase());
    /** Like parseBool but with a configurable default when the param is absent. */
    const parseBoolWithDefault = (v: string | undefined, fallback: boolean): boolean => {
      if (v === undefined) return fallback;
      const s = v.toLowerCase();
      if (['true', '1', 'yes'].includes(s)) return true;
      if (['false', '0', 'no'].includes(s)) return false;
      return fallback;
    };
    const parseNum = (v?: string): number | undefined =>
      v === undefined ? undefined : Number(v) || undefined;
    /**
     * `diagnostics` is opt-in: a full fan-out produces ~1 800 rows, so emitting
     * them by default put hundreds of kilobytes of mostly-`ok`/`empty` noise on
     * every response. `true` returns only the reasons an operator can act on;
     * `all` returns every row. Both are capped, and the summary always reports
     * the full picture regardless of what was returned.
     */
    /**
     * Deliberately not `parseNum`: that returns `Number(v) || undefined`, so a
     * literal `0` is falsy and falls through to the default cap — which would
     * silently truncate the very request (`?diagnostics_limit=0`) documented as
     * meaning "no cap". Zero and negatives are passed through for the helper to
     * interpret; only absent or non-numeric input takes the default.
     */
    const parseLimit = (v?: string): number | undefined => {
      if (v === undefined) return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };
    const parseDiagnosticsMode = (v?: string): DiagnosticsMode => {
      if (v === undefined) return 'off';
      const s = v.toLowerCase();
      if (s === 'all') return 'all';
      if (['true', '1', 'yes'].includes(s)) return 'actionable';
      return 'off';
    };

    // Spec 5161 — raw HTTP capture is a debugging aid for one source at a
    // time; the service 400s when the selection resolves to anything else.
    // Fork-sync hardening: it returns data fetched with the server's identity
    // and credentials, so it needs the operator opt-in AND an admin key that
    // is also in EVER_JOBS_INCLUDE_RAW_API_KEYS (403 / 503; see
    // `assertIncludeRawAllowed`). Checked before any cache or scrape work, and for
    // format=ndjson too: NDJSON ignores the flag, but the answer to an
    // unauthorised include_raw request should not depend on the format.
    const includeRaw = parseBool(includeRawRaw);
    if (includeRaw) assertIncludeRawAllowed(this.configService, req, this.logger);

    // Spec 5164 — per-request deadline override. Deliberately not `parseNum`
    // (which folds `0` into the default): `0` is meaningful here — it asks
    // for no deadline. Fork-sync hardening: bad input is a 400, and the value
    // is capped so a caller can only shorten the operator's deadline unless
    // the operator allows more (see `resolveDeadlineOverride`).
    const deadlineMs =
      deadlineMsRaw === undefined ? undefined : this.resolveDeadlineOverride(deadlineMsRaw);

    const dedup = parseBoolWithDefault(dedupRaw, true);

    // Spec 1714 FR-16 — taken BEFORE the cache lookup: a job whose plugin fetched
    // its `jobUrl` at or after this instant (`jobUrlFetchedAt`) was read during
    // this very request, so `?liveness=true` need not probe it again. (The NDJSON
    // path uses its own `startedAt`, also taken before its cache lookup.)
    const requestStartedAt = Date.now();

    // ── NDJSON stream (Spec 1721) ─────────
    // Same cache → fan-out → dedup → corpus-signal pipeline as JSON, but the
    // whole set is streamed line by line; pagination params are ignored.
    if (format?.toLowerCase() === 'ndjson') {
      // Spec 1721 / FR-13 — input the search would reject before scraping is
      // a 400 here, while no status line has been committed yet; inside the
      // stream it could only be a `201` + an `error` line.
      this.jobsService.assertSearchable(input);
      return this.streamNdjson(
        input,
        { dedup, liveness: parseBool(livenessRaw), legitimacy: parseBool(legitimacyRaw) },
        res,
      );
    }

    // The deadline this request actually runs with, so a capped caller can
    // see it (NDJSON above does not take the override).
    if (deadlineMs !== undefined) res?.setHeader?.('X-Search-Deadline-Ms', String(deadlineMs));

    // ── Cache → fan-out → dedup (shared with NDJSON) ──
    // Fork-sync hardening — an include_raw search holds a capture slot while
    // it scrapes (429 when all are taken).
    const releaseCaptureSlot = includeRaw ? this.acquireRawCaptureSlot() : undefined;
    const { aggregated, perSource, fromCache, rawBySource } = await this.runSearch(input, dedup, {
      captureRaw: includeRaw,
      deadlineMs,
    }).finally(() => releaseCaptureSlot?.());
    const jobs = aggregated.jobs;

    // ── Output window (Spec 5025) ─────────
    // Resolved BEFORE enrichment so corpus signals are computed only for the
    // records we actually return. Previously the pagination slice happened
    // *after* `enrichLiveness`, so a `?paginate=true&page_size=25` request over
    // a 16 000-job corpus issued 16 000 outbound liveness probes and then threw
    // 15 975 of the verdicts away — minutes to tens of minutes of work, and the
    // whole corpus pinned in memory for the duration, per request.
    //
    // CSV returns the full set, so it keeps the full-corpus window.
    const isCsv = format?.toLowerCase() === 'csv';
    const paginate = !isCsv && parseBool(paginateRaw);

    let page = 1;
    let pageSize = 0;
    let totalPages = 0;
    let outputJobs = jobs;

    if (paginate) {
      page = Math.max(1, parseNum(pageRaw) ?? 1);
      pageSize = Math.min(100, Math.max(1, parseNum(pageSizeRaw) ?? 10));
      totalPages = Math.ceil(jobs.length / pageSize);
      const start = (page - 1) * pageSize;
      outputJobs = jobs.slice(start, start + pageSize);
    }

    // ── Career level (Spec 1730 / FR-12) — the returned window only ──
    // A page of a 30 000-job list-mode search classifies page_size jobs; JSON
    // and CSV return every job, so they classify every job. With a filter the
    // aggregator already classified the whole set and nothing is deferred.
    if (aggregated.careerLevelDeferred) await this.aggregator.attachCareerLevel(outputJobs);

    // ── Corpus signals (Spec 740; scoped by Spec 5025) — opt-in ──
    // A search-cache hit ran no plugin, so nothing in it counts as fresh.
    await this.applyCorpusSignals(
      outputJobs,
      parseBool(livenessRaw),
      parseBool(legitimacyRaw),
      fromCache ? undefined : requestStartedAt,
    );

    // ── CSV output ────────────────────────
    if (isCsv) {
      const csvLines = this.jobsToCsv(outputJobs);
      res!.setHeader('Content-Type', 'text/csv');
      res!.setHeader('Content-Disposition', 'attachment; filename=jobs.csv');
      return new StreamableFile(Buffer.from(csvLines, 'utf-8'));
    }

    // ── Per-source diagnostics (opt-in, filtered, capped) ──
    const diagnosticsMode = parseDiagnosticsMode(diagnosticsRaw);
    const diagnostics = summarizeSourceDiagnostics(
      perSource,
      diagnosticsMode,
      parseLimit(diagnosticsLimitRaw) ?? DEFAULT_DIAGNOSTICS_LIMIT,
    );
    // Spec 1700 — present only when an exclusion field was supplied.
    const exclusionKeys = this.exclusionResponseKeys(aggregated, diagnosticsMode !== 'off');

    // ── Pagination ────────────────────────
    if (paginate) {
      return {
        count: jobs.length,
        total_pages: totalPages,
        current_page: page,
        page_size: pageSize,
        jobs: outputJobs,
        cached: fromCache,
        deduped: aggregated.deduped,
        raw_count: aggregated.rawCount,
        dedup_metrics: aggregated.dedupMetrics,
        per_source: diagnostics.rows,
        per_source_summary: diagnostics.summary,
        ...(includeRaw ? { raw_by_source: rawBySource } : {}),
        next_page: page < totalPages ? page + 1 : null,
        previous_page: page > 1 ? page - 1 : null,
        ...exclusionKeys,
      };
    }

    // ── Standard JSON ─────────────────────
    // `outputJobs === jobs` on this path (no pagination window was applied);
    // referencing it keeps the "enriched set is exactly the returned set"
    // invariant visible at every exit.
    return {
      count: jobs.length,
      jobs: outputJobs,
      cached: fromCache,
      deduped: aggregated.deduped,
      raw_count: aggregated.rawCount,
      dedup_metrics: aggregated.dedupMetrics,
      per_source: diagnostics.rows,
      per_source_summary: diagnostics.summary,
      ...(includeRaw ? { raw_by_source: rawBySource } : {}),
      ...exclusionKeys,
    };
  }

  /**
   * Validate and cap `?deadline_ms` (Spec 5164; fork-sync hardening).
   *
   * - Not a single non-blank string, not an integer, or negative → 400.
   *   (`Number('')` is `0`, so a bare `?deadline_ms=` used to switch the
   *   deadline off.)
   * - Capped at `search.deadlineMaxMs`, which defaults to the operator's own
   *   fan-out deadline: callers can only shorten it. `0` ("none") is capped
   *   the same way. Only `search.deadlineAllowUnbounded` lifts the cap.
   * - The ceiling is re-validated here: a missing or invalid value falls back
   *   to the fan-out deadline (fail closed).
   */
  private resolveDeadlineOverride(raw: unknown): number {
    const text = typeof raw === 'string' ? raw.trim() : '';
    const requested = text === '' ? Number.NaN : Number(text);
    if (!Number.isInteger(requested) || requested < 0) {
      throw new BadRequestException(
        `deadline_ms must be a non-negative integer number of milliseconds; got ${JSON.stringify(raw)}`,
      );
    }
    const fanoutDeadlineMs = this.configService.get<number>(
      'search.deadlineMs',
      DEFAULT_FANOUT_DEADLINE_MS,
    );
    const maxMs = sanitizeDeadlineCap(
      this.configService.get<unknown>('search.deadlineMaxMs'),
      fanoutDeadlineMs,
    );
    const allowUnbounded =
      this.configService.get<boolean>('search.deadlineAllowUnbounded', false) === true;
    const effective = clampRequestedDeadline(requested, { maxMs, allowUnbounded });
    if (effective !== requested) {
      this.logger.log(
        `deadline_ms=${requested} capped to ${effective}ms ` +
          `(${SEARCH_DEADLINE_MAX_ENV_VAR}; ${SEARCH_DEADLINE_ALLOW_UNBOUNDED_ENV_VAR}=${allowUnbounded})`,
      );
    }
    return effective;
  }

  /**
   * T-2880 — a caller's `caCert` turns off upstream TLS certificate checks for
   * its whole search, so it is dropped unless the operator set
   * EVER_JOBS_ALLOW_CALLER_INSECURE_TLS=true (`proxy.allowCallerInsecureTls`).
   */
  private stripCallerCaCert(input: ScraperInputDto): void {
    dropCallerCaCert(
      input,
      this.configService.get<boolean>('proxy.allowCallerInsecureTls', false) === true,
      this.logger,
    );
  }

  /**
   * Take one of the `rawCapture.maxConcurrent` capture slots, or throw 429.
   * Returns the release function (idempotent).
   */
  private acquireRawCaptureSlot(): () => void {
    const max = includeRawMaxConcurrent(this.configService.get<unknown>('rawCapture.maxConcurrent'));
    if (this.rawCaptureInFlight >= max) {
      this.logger.warn(`include_raw refused: ${this.rawCaptureInFlight} capture search(es) already running`);
      throw new HttpException(
        `include_raw: ${max} capture search(es) already running (${INCLUDE_RAW_MAX_CONCURRENT_ENV_VAR}); retry later`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.rawCaptureInFlight++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.rawCaptureInFlight--;
    };
  }

  /**
   * Snake-cased exclusion keys for the JSON response (Spec 1700). Empty when
   * no exclusion field was supplied, so an unfiltered response is unchanged.
   * `samples` (at most 20) only with `?diagnostics=true|all`.
   */
  private exclusionResponseKeys(
    aggregated: AggregateResult,
    includeSamples: boolean,
  ): Record<string, unknown> {
    const keys: Record<string, unknown> = {};
    const metrics = aggregated.exclusionMetrics;
    if (metrics) {
      keys.exclusion_metrics = {
        excluded_count: metrics.excludedCount,
        excluded_raw_count: metrics.excludedRawCount,
        by_term: metrics.byTerm.map((t) => ({ term: t.term, source: t.source, count: t.count })),
        ignored_terms: metrics.ignoredTerms.map((t) => ({ term: t.term, reason: t.reason })),
        ...(includeSamples
          ? {
              samples: (aggregated.excludedSamples ?? []).map(({ job, match }) => ({
                id: job.id ?? null,
                site: job.site ?? null,
                title: job.title ?? null,
                term: match.term,
                source: match.source,
                field: match.field,
              })),
            }
          : {}),
      };
    }
    if (aggregated.exclusionError) {
      keys.exclusion_error = aggregated.exclusionError;
    }
    return keys;
  }

  /**
   * POST /api/jobs/analyze
   *
   * Searches jobs then returns summary statistics, company intelligence,
   * and per-site comparison — a different response shape from /search.
   * The exclusion filters (Spec 1700) and the `careerLevels` filter
   * (Spec 1730) narrow the analysed set exactly as they narrow /search.
   */
  @Post('analyze')
  @ApiOperation({
    summary: 'Search and analyze jobs',
    description:
      'Searches jobs from selected sites, then returns summary statistics, company intelligence, and per-site comparison. ' +
      'The exclusion filters (excludeTitleTerms, excludeKeywords, excludePresets) and careerLevels remove the same jobs ' +
      'from the analysis as they remove from a /search result. A careerLevels filter that cannot be applied (no ' +
      'career-level classifier available) is a 503, as on /search.',
  })
  @ApiResponse({
    status: 200,
    description: 'Full analysis including summary, company insights, and site comparison.',
  })
  async analyzeJobs(@Body() input: ScraperInputDto): Promise<JobAnalysisDto> {
    this.stripCallerCaCert(input);
    this.logger.log(
      `Analyze request: sites=${input.siteType?.join(',') ?? 'all'}, term=${describeTerm(input)}, location=${input.location ? JSON.stringify(input.location) : '<none>'}`,
    );
    const found = await this.jobsService.searchJobs(input);
    // Spec 1700 — analyse the same set a search with these exclusions returns.
    // T-2883 — and the same `careerLevels` filter (Spec 1730). That filter
    // lives in the aggregator, so a request with one goes through it (no dedup,
    // no persistence, no URL skip: the analysis keeps its raw fan-out). It
    // fails closed with 503 when it cannot run, as /search does. A request
    // without `careerLevels` (or with `[]`) keeps the pre-T-2883 path.
    let jobs = found;
    if (input.careerLevels?.length) {
      const filtered = await this.aggregator.aggregateRaw(found, {
        dedup: false,
        persist: false,
        dedupByUrl: false,
        careerLevels: input.careerLevels,
        ...(hasExclusionInput(input) ? { exclusions: exclusionSpecFromInput(input) } : {}),
      });
      jobs = filtered.jobs;
    } else if (hasExclusionInput(input)) {
      jobs = applyJobExclusions(found, exclusionSpecFromInput(input)).kept;
    }
    // T-2605 — the summary needs the flag the jobs were scraped with.
    const analysis = this.analyticsService.analyze(jobs, {
      enforceAnnualSalary: input.enforceAnnualSalary,
    });
    this.logger.log(`Analysis complete: ${analysis.summary.totalJobs} jobs, ${analysis.companies.length} companies`);
    return analysis;
  }

  // ── Shared search pipeline (JSON + NDJSON) ──

  /**
   * Cache lookup → fan-out on miss → cache write (RAW fan-out) → dedup +
   * optional persistence. The single implementation behind both the JSON and
   * the NDJSON path, so the two can never return different job sets.
   */
  private async runSearch(
    input: ScraperInputDto,
    dedup: boolean,
    hooks: SearchRunOptions = {},
    options: { requireCompleteness?: boolean } = {},
  ): Promise<{
    aggregated: AggregateResult;
    perSource: SourceDiagnosticDto[];
    fromCache: boolean;
    /**
     * Spec 1721 / FR-15 — completeness of the crawl that produced the raw set.
     * `undefined` when the crawl's record is unknown: a `JobsService` that
     * reported none, or a cache entry without one (served on the JSON path only).
     */
    completeness: SearchCompleteness | undefined;
    /** Spec 5161 — captured raw HTTP entries by site; `{}` unless `hooks.captureRaw`. */
    rawBySource: Record<string, RawHttpEntry[]>;
  }> {
    // ── Cache check (cache stores RAW fan-out — dedup runs per-request) ──
    // Spec 1721 / FR-19 — ONE entry holds the raw set and the completeness
    // record of the crawl that produced it (see ./search-cache).
    // Spec 1700: exclusion fields never reach the key (they filter after the
    // cache) and `locations` keys case-insensitively in the caller's order.
    // `careerLevels` filters after the cache too (Spec 1730), so it is not part
    // of the key: the same search with a different (or no) filter reuses the
    // cached fan-out instead of re-scraping.
    const cacheParams = searchCacheParams(
      input,
      { endpoint: SEARCH_CACHE_ENDPOINT, careerLevels: undefined },
      readMaxSearchLocations(this.configService),
    );
    // Spec 5161 — `captureRaw` skips the read: a hit ran no scrapers, so
    // there would be nothing to capture. The write is unchanged — the entry
    // stores only the `JobPostDto[]` fan-out, which never carries capture data.
    const hit = hooks.captureRaw
      ? null
      : readCachedSearch(await this.cacheService.get<unknown>(cacheParams));
    let cached: JobPostDto[] | null = hit?.jobs ?? null;
    let completeness: SearchCompleteness | undefined = hit?.completeness;
    if (cached && options.requireCompleteness && !completeness) {
      // No valid record in the entry: the NDJSON end line would have to
      // guess, so run the fan-out instead (FR-17).
      this.logger.log('Cache hit without a completeness record — running the fan-out (NDJSON reports completeness)');
      cached = null;
    }
    let rawJobs: JobPostDto[];
    let fromCache = false;
    // Per-source outcome breakdown (Spec 5082). Only meaningful on a fresh
    // fan-out — a cache hit ran no scrapers, so it stays empty.
    let perSource: SourceDiagnosticDto[] = [];
    let rawBySource: Record<string, RawHttpEntry[]> = {};

    if (cached) {
      rawJobs = cached;
      fromCache = true;
      this.logger.log(`Cache hit — returning ${rawJobs.length} cached results`);
    } else {
      const result = await this.jobsService.searchJobsWithDiagnostics(input, hooks);
      // Spec 1721 / FR-14 — sources were left unstarted because the caller
      // went away: a partial answer must never be cached (a retry would be
      // served the truncated set), deduped or persisted.
      if (result.cancelled) {
        throw new SearchCancelledError();
      }
      rawJobs = result.jobs;
      perSource = result.perSource;
      rawBySource = result.rawBySource;
      if (isSearchCompleteness(result.completeness)) {
        completeness = result.completeness;
      } else {
        this.logger.warn('JobsService reported no crawl completeness; the NDJSON end line will omit it');
      }
      // Spec 1720 / FR-13 — a large set is served but not cached: in the
      // in-process LRU it would pin every job for the whole TTL.
      // Spec 1721 / FR-20 — nor is an incomplete crawl: a retry within the TTL
      // must get a fresh chance at the sources the bound left out.
      const cacheMaxJobs = this.configService.get<number>('cache.maxJobs', DEFAULT_CACHE_MAX_JOBS);
      // Spec 5164 — a failed single-source result must not poison the cache:
      // a deadline-abandoned scrape caches `[]` for the full TTL and every
      // repeat call returns it instead of re-scraping. Single-source only —
      // on a fan-out at least one failure is normal (e.g. browser_unavailable
      // on browser-less deployments), so a wide rule would disable caching.
      // T-2982 — one source searched in several locations reports one row per
      // location, so the check covers every row of that one site.
      const failedSingleSource = failedSingleSourceReason(perSource);
      if (completeness?.complete === false) {
        this.logger.log(`Not caching an incomplete crawl (${completeness.stopReason})`);
      } else if (failedSingleSource) {
        this.logger.log(`Not caching a failed single-source result (${failedSingleSource})`);
      } else if (isCacheableJobCount(rawJobs.length, cacheMaxJobs)) {
        await this.cacheService.set(cacheParams, toCachedSearch(rawJobs, completeness));
      } else {
        this.logger.log(
          `Not caching ${rawJobs.length} raw jobs (EVER_JOBS_CACHE_MAX_JOBS=${cacheMaxJobs})`,
        );
      }
    }

    // ── Dedup (Spec 003 / FR-1) ───────────
    // Persistence follows `store.persistSearch` (Spec 5024; since Spec 1722
    // off by default, on by default for an explicitly selected durable store).
    // The fallback below only applies when no configuration is loaded at all.
    const persist = this.configService.get<boolean>('store.persistSearch', true);
    // Spec 1730 — the careerLevels filter runs inside the aggregator. JSON and
    // NDJSON both come through here, so it applies identically to both.
    // FR-12 — without a filter, careerLevel is attached by the caller to the
    // jobs it actually returns (the page, the streamed chunks), not here to
    // the whole deduplicated set: see `aggregated.careerLevelDeferred`.
    // Spec 1700 — exclusions run in the aggregator, after dedup and before
    // the pagination window, so `count` / `total_pages` are post-exclusion
    // and excluded jobs are never liveness-probed. Passed only when supplied,
    // so an unfiltered request takes exactly the pre-Spec-1700 path.
    const aggregated = await this.aggregator.aggregateRaw(rawJobs, {
      dedup,
      persist,
      careerLevels: input.careerLevels,
      deferCareerLevel: true,
      ...(hasExclusionInput(input) ? { exclusions: exclusionSpecFromInput(input) } : {}),
    });

    this.logger.log(
      `Returning ${aggregated.jobs.length} jobs (raw=${aggregated.rawCount}, deduped=${aggregated.deduped}, cached=${fromCache})`,
    );
    return { aggregated, perSource, fromCache, completeness, rawBySource };
  }

  // ── NDJSON streaming (Spec 1721) ──

  /**
   * Start an NDJSON response and return it as a `StreamableFile`.
   *
   * The producer runs detached: this method returns before any scraping so
   * Nest's interceptors finish first (flushing from inside the handler would
   * make `LoggingInterceptor`'s `X-Process-Time` header throw). The first
   * line is written into the stream synchronously, here (Spec 1721 / FR-12),
   * so the headers reach the client as soon as Nest pipes the stream — before
   * the cache lookup, and on a cache hit before dedup/persistence of the whole
   * cached set, which can take seconds.
   */
  private streamNdjson(
    input: ScraperInputDto,
    flags: { dedup: boolean; liveness: boolean; legitimacy: boolean },
    res?: Response,
  ): StreamableFile {
    const startedAt = Date.now();
    res?.setHeader('Content-Type', NDJSON_CONTENT_TYPE);
    res?.setHeader('Cache-Control', 'no-cache');
    // nginx (ingress) buffers proxied responses by default; this header turns
    // that off for this response so lines reach the client as written.
    res?.setHeader('X-Accel-Buffering', 'no');

    const writer = new NdjsonWriter();
    // A client that goes away stops the writer and, through `isCancelled`
    // below, stops the fan-out from STARTING further sources (Spec 1721 /
    // FR-14). In-flight scrapers cannot be aborted (no AbortSignal in the
    // plugin contract) and finish detached, as they do at the deadline.
    res?.once?.('close', () => {
      if (!writer.isClosed) {
        this.logger.warn('NDJSON client disconnected before the end line');
        writer.abort();
      }
    });

    // Spec 1721 / FR-12 — the first line, synchronously. It is also what the
    // heartbeat repeats until the fan-out reports real progress.
    let latest: SearchProgress = { sourcesDone: 0, sourcesTotal: 0, jobs: 0 };
    writer.writeNow({ type: 'progress', ...latest });
    let announced = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined = setInterval(() => {
      writer.writeNow({ type: 'progress', ...latest });
    }, NDJSON_HEARTBEAT_MS);
    heartbeat.unref?.();
    const stopHeartbeat = (): void => {
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };
    const onProgress = (progress: SearchProgress): void => {
      latest = { ...progress };
      if (!announced) {
        // Fan-out start: the first line, sent immediately.
        announced = true;
        writer.writeNow({ type: 'progress', ...latest });
      }
    };

    void this.produceNdjson(input, flags, writer, onProgress, startedAt, {
      onFetched: (rawCount) => {
        // Cache hit: no fan-out ran; report the set's size in the heartbeats
        // that keep the connection alive while liveness works through it.
        if (!announced) latest = { sourcesDone: 0, sourcesTotal: 0, jobs: rawCount };
      },
      // No progress line may land between job lines or after the end line.
      onStreamStart: stopHeartbeat,
      isCancelled: () => writer.isClosed,
    }).finally(stopHeartbeat);

    return new StreamableFile(writer.stream, { type: NDJSON_CONTENT_TYPE });
  }

  /**
   * Body of the NDJSON response. Never rejects: every failure becomes one
   * `{"type":"error"}` line and the stream closes WITHOUT an `end` line,
   * which is how consumers recognise a truncated result.
   */
  private async produceNdjson(
    input: ScraperInputDto,
    flags: { dedup: boolean; liveness: boolean; legitimacy: boolean },
    writer: NdjsonWriter,
    onProgress: (progress: SearchProgress) => void,
    startedAt: number,
    hooks: {
      onFetched: (rawCount: number) => void;
      onStreamStart: () => void;
      isCancelled: () => boolean;
    },
  ): Promise<void> {
    try {
      const { aggregated, fromCache, completeness } = await this.runSearch(
        input,
        flags.dedup,
        { onProgress, isCancelled: hooks.isCancelled },
        { requireCompleteness: true },
      );
      hooks.onFetched(aggregated.rawCount);
      const jobs = aggregated.jobs;
      // A client that left during the fan-out gets no liveness probes (outbound
      // requests) or classification it can never receive (PR #101 review).
      if (hooks.isCancelled()) {
        this.logger.warn(`NDJSON client left before streaming; skipping enrichment of ${jobs.length} jobs`);
        writer.end();
        return;
      }
      // Spec 1714 FR-16 — `startedAt` precedes the cache lookup; a cache hit trusts nothing.
      await this.applyCorpusSignals(jobs, flags.liveness, flags.legitimacy, fromCache ? undefined : startedAt);

      hooks.onStreamStart();
      // Spec 1730 / FR-12 — careerLevel is attached chunk by chunk as the
      // lines are written, so the first job line does not wait for the whole
      // set and a consumer that leaves early stops the classification too.
      let classify = aggregated.careerLevelDeferred === true;
      for (let start = 0; start < jobs.length; start += NDJSON_CAREER_LEVEL_CHUNK) {
        if (hooks.isCancelled()) return; // consumer went away: classify no further chunk
        const chunk = jobs.slice(start, start + NDJSON_CAREER_LEVEL_CHUNK);
        // A classifier that failed once is not retried per chunk (one warning,
        // not one per 256 jobs); the rest of the stream stays unclassified.
        if (classify) classify = await this.aggregator.attachCareerLevel(chunk);
        for (const job of chunk) {
          if (!(await writer.writeJob(job))) return; // consumer went away
        }
      }
      // Spec 1721 / FR-15 — the crawl-completeness fields are additive; they
      // are omitted (never guessed) only if the service reported none.
      await writer.write({
        type: 'end',
        total: jobs.length,
        deduped: aggregated.deduped,
        durationMs: Date.now() - startedAt,
        ...(completeness && {
          complete: completeness.complete,
          stopReason: completeness.stopReason,
          sourcesSkipped: completeness.sourcesSkipped,
          sourcesFailed: completeness.sourcesFailed,
          // FR-20 — per-source detail for expiry decisions.
          sourcesPartial: completeness.sourcesPartial,
          problemSources: completeness.problemSources,
          problemSourcesTotal: completeness.problemSourcesTotal,
        }),
      });
      writer.end();
      this.logger.log(
        `NDJSON stream complete: ${jobs.length} jobs (cached=${fromCache}` +
          `${completeness && !completeness.complete ? `, INCOMPLETE: ${completeness.stopReason}, ${completeness.sourcesSkipped} sources skipped` : ''}` +
          `) in ${Date.now() - startedAt}ms`,
      );
    } catch (err) {
      if (err instanceof SearchCancelledError) {
        // Nobody is reading: nothing to write, nothing cached or persisted.
        this.logger.warn(`NDJSON search abandoned after ${Date.now() - startedAt}ms: ${err.message}`);
        writer.end();
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`NDJSON stream failed after headers: ${message}`);
      writer.writeNow({ type: 'error', message });
      writer.end();
    }
  }

  // ── Corpus-signal enrichment (Spec 740) ──

  /**
   * Opt-in corpus signals for exactly the jobs being returned.
   * Order matters: legitimacy folds in liveness's off-platform redirect
   * signal (`job.liveness?.state === 'expired'`), so liveness runs first.
   */
  private async applyCorpusSignals(
    jobs: JobPostDto[],
    liveness: boolean,
    legitimacy: boolean,
    trustSince?: number,
  ): Promise<void> {
    if (liveness && this.livenessChecker && this.livenessAllowed()) {
      await this.enrichLiveness(jobs, trustSince);
    }
    if (legitimacy && this.legitimacyChecker) {
      this.enrichLegitimacy(jobs);
    }
  }

  /**
   * Spec 1723 — server gate. `EVER_JOBS_LIVENESS_ENABLED=false` refuses the
   * per-request flag: nothing is probed and no `liveness` field is set.
   */
  private livenessAllowed(): boolean {
    const enabled = this.configService.get<boolean>('liveness.enabled', true) !== false;
    if (!enabled) {
      this.logger.debug('liveness requested but EVER_JOBS_LIVENESS_ENABLED=false — not probing');
    }
    return enabled;
  }

  /**
   * Attach per-posting liveness (active/expired/uncertain) by probing each result URL via the
   * `ILivenessChecker` (Spec 721). Best-effort: any failure degrades the probed jobs to
   * `uncertain` and never aborts the request.
   *
   * The probes run in a `liveness-http` scrape context, so they obey the crawl policy of each
   * probed HOST — including a builtin host policy such as `*.softy.pro` (Spec 1714 FR-8).
   *
   * `trustSince` (Spec 1714 FR-16; the request start, `undefined` on a search-cache hit): a job
   * whose `jobUrlFetchedAt` is not older than it — its plugin fetched and parsed `jobUrl` during
   * this very request — is marked `{ state: 'active', checkedAt: jobUrlFetchedAt, reason:
   * 'fresh-fetch' }` and NOT probed again. `EVER_JOBS_LIVENESS_TRUST_FRESH_FETCH=false` turns
   * that off (the pre-1714 behaviour). A job whose source listed it in an index fetched at
   * most `EVER_JOBS_LIVENESS_TRUST_LISTED_MAX_AGE_MS` ago (`jobUrlListedAt`, measured against
   * now, so on a cache hit too) is marked `{ state: 'active', checkedAt: jobUrlListedAt,
   * reason: 'listed' }` and not probed either (Spec 1715 review A3; `0` turns it off). With
   * both off every URL is probed. Probe verdicts keep their pre-1714 shape (no `reason`).
   *
   * Spec 1723 — at most `EVER_JOBS_LIVENESS_MAX_URLS` URLs (default 100) are probed, the
   * first ones in output order among the jobs still needing a probe (trusted jobs cost no
   * probe, so they do not count); jobs past the cap are left without a `liveness` field.
   */
  private async enrichLiveness(jobs: JobPostDto[], trustSince?: number): Promise<void> {
    let toProbe = this.markFreshlyFetched(jobs, trustSince);
    // Every job was trusted (fetched or listed): nothing left to probe. (With nothing trusted,
    // `toProbe` is `jobs` itself and the batch runs exactly as before, even when empty.)
    if (toProbe !== jobs && toProbe.length === 0) return;
    const maxUrls = this.configService.get<number>('liveness.maxUrls', DEFAULT_LIVENESS_MAX_URLS);
    if (maxUrls > 0 && toProbe.length > maxUrls) {
      this.logger.warn(
        `Liveness capped: probing ${maxUrls} of ${toProbe.length} jobs (EVER_JOBS_LIVENESS_MAX_URLS)`,
      );
      toProbe = toProbe.slice(0, maxUrls);
    }
    try {
      // Bounded (Spec 1690): probes queued behind a paced or cooling-down host are
      // aborted at the deadline (the checker reports them `uncertain`) instead of
      // holding the response for as long as a server's Retry-After.
      const deadlineMs = livenessDeadlineMs();
      const signal = deadlineMs > 0 ? AbortSignal.timeout(deadlineMs) : undefined;
      const verdicts = await runWithScrapeContext({ site: LIVENESS_CRAWL_SITE, ...(signal ? { signal } : {}) }, () =>
        this.livenessChecker!.checkBatch(toProbe.map((j) => j.jobUrl)),
      );
      toProbe.forEach((job, i) => {
        const v = verdicts[i];
        job.liveness = v
          ? { state: v.result, checkedAt: v.checkedAt }
          : { state: 'uncertain' };
      });
    } catch (err) {
      this.logger.warn(
        `Liveness enrichment failed; defaulting to uncertain: ${err instanceof Error ? err.message : err}`,
      );
      for (const job of toProbe) job.liveness = { state: 'uncertain' };
    }
  }

  /**
   * Mark the jobs whose liveness their source already vouched for, and return the ones that
   * still need a probe, in order. Returns `jobs` itself when nothing is trusted.
   *
   * - Spec 1714 FR-16 — `jobUrlFetchedAt` at or after `trustSince` (the plugin fetched `jobUrl`
   *   during this request) and not after NOW: `reason: 'fresh-fetch'`. Needs `trustSince` (none
   *   on a cache hit) and `EVER_JOBS_LIVENESS_TRUST_FRESH_FETCH` (default on). A fetch time in
   *   the future (a plugin clock ahead of ours, or a bad value) is not trusted: the job is
   *   probed (review of PR #105, the same bound as `jobUrlListedAt`).
   * - Spec 1715 review A3 — otherwise, `jobUrlListedAt` at most
   *   `EVER_JOBS_LIVENESS_TRUST_LISTED_MAX_AGE_MS` before NOW (default 10 min; `0` = off, the
   *   pre-fix behaviour): `reason: 'listed'`. Measured against now, not the request start, so a
   *   search-cache hit whose listing is still young is trusted too. A listing time in the future
   *   (a clock ahead of ours, e.g. another replica sharing the search cache) is not trusted: the
   *   job is probed, as before the fix.
   */
  private markFreshlyFetched(jobs: JobPostDto[], trustSince: number | undefined): JobPostDto[] {
    const trustFetched = trustSince !== undefined && livenessTrustFreshFetch();
    const listedMaxAgeMs = livenessTrustListedMaxAgeMs();
    if (!trustFetched && listedMaxAgeMs <= 0) return jobs;
    const now = Date.now();
    const toProbe: JobPostDto[] = [];
    let fetched = 0;
    let listed = 0;
    for (const job of jobs) {
      if (trustFetched) {
        const fetchedAt = typeof job.jobUrlFetchedAt === 'string' ? Date.parse(job.jobUrlFetchedAt) : Number.NaN;
        if (Number.isFinite(fetchedAt) && fetchedAt >= (trustSince as number) && fetchedAt <= now) {
          job.liveness = {
            state: 'active',
            checkedAt: job.jobUrlFetchedAt as string,
            reason: JOB_LIVENESS_REASON_FRESH_FETCH,
          };
          fetched++;
          continue;
        }
      }
      if (listedMaxAgeMs > 0) {
        const listedAt = typeof job.jobUrlListedAt === 'string' ? Date.parse(job.jobUrlListedAt) : Number.NaN;
        if (Number.isFinite(listedAt) && listedAt <= now && now - listedAt <= listedMaxAgeMs) {
          job.liveness = {
            state: 'active',
            checkedAt: job.jobUrlListedAt as string,
            reason: JOB_LIVENESS_REASON_LISTED,
          };
          listed++;
          continue;
        }
      }
      toProbe.push(job);
    }
    if (fetched > 0) {
      this.logger.log(
        `Liveness: ${fetched} job(s) fetched by their source during this request marked active without a probe ` +
          `(EVER_JOBS_LIVENESS_TRUST_FRESH_FETCH=false probes them anyway)`,
      );
    }
    if (listed > 0) {
      this.logger.log(
        `Liveness: ${listed} job(s) listed by their source within the last ${listedMaxAgeMs} ms marked active ` +
          `without a probe (EVER_JOBS_LIVENESS_TRUST_LISTED_MAX_AGE_MS=0 probes them anyway)`,
      );
    }
    return fetched + listed > 0 ? toProbe : jobs;
  }

  /**
   * Attach per-posting legitimacy (verified/likely/uncertain) via the deterministic
   * `ILegitimacyChecker` (Spec 740). Pure + in-memory; derives its input from already-present
   * fields. Folds in the liveness off-platform redirect when liveness ran first.
   */
  private enrichLegitimacy(jobs: JobPostDto[]): void {
    const inputs: LegitimacyInput[] = jobs.map((job) => ({
      hasCompensation: job.compensation != null,
      sourceCount: 1,
      isFromAts: !!job.atsType,
      hasCompanyLogo: !!job.companyLogo,
      descriptionLength: job.description?.length ?? 0,
      redirectsOffPlatform: job.liveness?.state === 'expired' ? true : undefined,
    }));
    const verdicts = this.legitimacyChecker!.assessBatch(inputs);
    jobs.forEach((job, i) => {
      const v = verdicts[i]!;
      job.legitimacy = { state: v.state, reasons: v.reasons };
    });
  }

  // ── CSV helper ──────────────────────────

  /** Convert jobs array to CSV string. */
  private jobsToCsv(jobs: JobPostDto[]): string {
    if (jobs.length === 0) return 'No results\n';

    // Flatten nested objects for CSV
    // Arrays are joined with "; "; object items (e.g. `locations`, `offices`)
    // are written as JSON so they do not print as "[object Object]".
    const joinList = (items: unknown[]): string =>
      items
        .map((item) =>
          item !== null && typeof item === 'object' ? JSON.stringify(item) : String(item ?? ''),
        )
        .join('; ');

    // Cells stay raw here; `toCsvCell` guards and quotes them at write time.
    const flatJobs = jobs.map((job) => {
      const flat: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(job)) {
        if (value === null || value === undefined) {
          flat[key] = '';
        } else if (Array.isArray(value)) {
          flat[key] = joinList(value);
        } else if (typeof value === 'object' && !(value instanceof Date)) {
          for (const [subKey, subVal] of Object.entries(value as Record<string, any>)) {
            // Nested arrays (e.g. `legitimacy.reasons`) read like top-level ones.
            flat[`${key}.${subKey}`] = Array.isArray(subVal) ? joinList(subVal) : (subVal ?? '');
          }
        } else {
          flat[key] = value;
        }
      }
      return flat;
    });

    // Collect all unique headers
    const headers = new Set<string>();
    for (const row of flatJobs) {
      for (const key of Object.keys(row)) {
        headers.add(key);
      }
    }
    const headerArr = [...headers];

    const lines = [headerArr.map(toCsvCell).join(',')];
    for (const row of flatJobs) {
      lines.push(headerArr.map((h) => toCsvCell(row[h])).join(','));
    }
    return lines.join('\n') + '\n';
  }
}
