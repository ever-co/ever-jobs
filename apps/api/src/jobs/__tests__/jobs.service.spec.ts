import 'reflect-metadata';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  ScraperInputDto,
  JobPostDto,
  JobResponseDto,
  Site,
  IScraper,
  Country,
  SalarySource,
  CompensationDto,
  CompensationInterval,
  ERR_SOURCE_CIRCUIT_OPEN,
  ScrapeDiagnostics,
  SourceDiagnosticDto,
} from '@ever-jobs/models';
import { PluginRegistry } from '@ever-jobs/plugin';
import { getRawCapture, normalizeCompanyHost } from '@ever-jobs/common';
import type { RawHttpEntry } from '@ever-jobs/models';

// ---------------------------------------------------------------------------
// Mock ALL source packages before importing JobsService.
// jest.mock() calls are hoisted, but can reference variables prefixed with `mock`.
//
// We auto-mock every source package with a simple class containing a scrape stub.
// This prevents TypeScript compilation of the real source files, avoiding
// cascading TS errors from dice.service.ts etc.
// ---------------------------------------------------------------------------
const mockSourceFactory = () => {
  const handler: ProxyHandler<object> = {
    get: (_target, prop) => {
      if (prop === '__esModule') return true;
      // Return a class with a scrape method for any named export
      return class { scrape = jest.fn(); };
    },
  };
  return new Proxy({}, handler);
};

jest.mock('@ever-jobs/source-linkedin', () => mockSourceFactory());
jest.mock('@ever-jobs/source-indeed', () => mockSourceFactory());
jest.mock('@ever-jobs/source-glassdoor', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ziprecruiter', () => mockSourceFactory());
jest.mock('@ever-jobs/source-google', () => mockSourceFactory());
jest.mock('@ever-jobs/source-bayt', () => mockSourceFactory());
jest.mock('@ever-jobs/source-naukri', () => mockSourceFactory());
jest.mock('@ever-jobs/source-bdjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-internshala', () => mockSourceFactory());
jest.mock('@ever-jobs/source-exa', () => mockSourceFactory());
jest.mock('@ever-jobs/source-upwork', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-ashby', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-greenhouse', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-lever', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-workable', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-smartrecruiters', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-rippling', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-workday', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-amazon', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-apple', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-microsoft', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-nvidia', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-tiktok', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-uber', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-cursor', () => mockSourceFactory());
jest.mock('@ever-jobs/source-remoteok', () => mockSourceFactory());
jest.mock('@ever-jobs/source-remotive', () => mockSourceFactory());
jest.mock('@ever-jobs/source-jobicy', () => mockSourceFactory());
jest.mock('@ever-jobs/source-himalayas', () => mockSourceFactory());
jest.mock('@ever-jobs/source-arbeitnow', () => mockSourceFactory());
jest.mock('@ever-jobs/source-weworkremotely', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-recruitee', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-teamtailor', () => mockSourceFactory());
jest.mock('@ever-jobs/source-usajobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-adzuna', () => mockSourceFactory());
jest.mock('@ever-jobs/source-reed', () => mockSourceFactory());
jest.mock('@ever-jobs/source-jooble', () => mockSourceFactory());
jest.mock('@ever-jobs/source-careerjet', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-bamboohr', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-personio', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-jazzhr', () => mockSourceFactory());
jest.mock('@ever-jobs/source-dice', () => mockSourceFactory());
jest.mock('@ever-jobs/source-simplyhired', () => mockSourceFactory());
jest.mock('@ever-jobs/source-wellfound', () => mockSourceFactory());
jest.mock('@ever-jobs/source-stepstone', () => mockSourceFactory());
jest.mock('@ever-jobs/source-monster', () => mockSourceFactory());
jest.mock('@ever-jobs/source-careerbuilder', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-icims', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-taleo', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-successfactors', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-jobvite', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-adp', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-ukg', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-google', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-meta', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-netflix', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-stripe', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-openai', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-breezyhr', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-comeet', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-pinpoint', () => mockSourceFactory());
jest.mock('@ever-jobs/source-builtin', () => mockSourceFactory());
jest.mock('@ever-jobs/source-snagajob', () => mockSourceFactory());
jest.mock('@ever-jobs/source-dribbble', () => mockSourceFactory());
// Phase 8: ATS Expansion
jest.mock('@ever-jobs/source-ats-manatal', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-paylocity', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-freshteam', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-bullhorn', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-trakstar', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-hiringthing', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-loxo', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-fountain', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-deel', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-phenom', () => mockSourceFactory());
// Phase 8: Company scrapers
jest.mock('@ever-jobs/source-company-ibm', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-boeing', () => mockSourceFactory());
jest.mock('@ever-jobs/source-company-zoom', () => mockSourceFactory());
// Phase 9: Job board expansion
jest.mock('@ever-jobs/source-themuse', () => mockSourceFactory());
jest.mock('@ever-jobs/source-workingnomads', () => mockSourceFactory());
jest.mock('@ever-jobs/source-4dayweek', () => mockSourceFactory());
jest.mock('@ever-jobs/source-startupjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-nodesk', () => mockSourceFactory());
jest.mock('@ever-jobs/source-web3career', () => mockSourceFactory());
jest.mock('@ever-jobs/source-echojobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-jobstreet', () => mockSourceFactory());
// Phase 10: Government boards & ATS expansion
jest.mock('@ever-jobs/source-careeronestop', () => mockSourceFactory());
jest.mock('@ever-jobs/source-arbeitsagentur', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-jobylon', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-homerun', () => mockSourceFactory());
// Phase 11: Niche boards & developer API expansion
jest.mock('@ever-jobs/source-hackernews', () => mockSourceFactory());
jest.mock('@ever-jobs/source-landingjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-findwork', () => mockSourceFactory());
jest.mock('@ever-jobs/source-jobdataapi', () => mockSourceFactory());
// Phase 12: ATS & niche board expansion
jest.mock('@ever-jobs/source-authenticjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-jobscore', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-talentlyft', () => mockSourceFactory());
// Phase 13: RSS niche board expansion
jest.mock('@ever-jobs/source-cryptojobslist', () => mockSourceFactory());
jest.mock('@ever-jobs/source-jobspresso', () => mockSourceFactory());
jest.mock('@ever-jobs/source-higheredjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-fossjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-larajobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-pythonjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-drupaljobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-realworkfromanywhere', () => mockSourceFactory());
jest.mock('@ever-jobs/source-golangjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-wordpressjobs', () => mockSourceFactory());
// Phase 14: API-key sources & ATS expansion
jest.mock('@ever-jobs/source-talroo', () => mockSourceFactory());
jest.mock('@ever-jobs/source-infojobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-crelate', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-ismartrecruit', () => mockSourceFactory());
jest.mock('@ever-jobs/source-ats-recruiterflow', () => mockSourceFactory());
// Phase 15: European government & regional boards
jest.mock('@ever-jobs/source-jobtechdev', () => mockSourceFactory());
jest.mock('@ever-jobs/source-francetravail', () => mockSourceFactory());
jest.mock('@ever-jobs/source-navjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-jobsacuk', () => mockSourceFactory());
jest.mock('@ever-jobs/source-jobindex', () => mockSourceFactory());
// Phase 16: Global expansion (LatAm, gig, startup, Canada)
jest.mock('@ever-jobs/source-getonboard', () => mockSourceFactory());
jest.mock('@ever-jobs/source-freelancercom', () => mockSourceFactory());
jest.mock('@ever-jobs/source-joinrise', () => mockSourceFactory());
jest.mock('@ever-jobs/source-canadajobbank', () => mockSourceFactory());
// Phase 17: Niche & international expansion (NGO, UN, IT)
jest.mock('@ever-jobs/source-reliefweb', () => mockSourceFactory());
jest.mock('@ever-jobs/source-undpjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-devitjobs', () => mockSourceFactory());
// Phase 18: Niche RSS expansion (tech, design, environment, regional)
jest.mock('@ever-jobs/source-pyjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-vuejobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-conservationjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-coroflot', () => mockSourceFactory());
jest.mock('@ever-jobs/source-berlinstartupjobs', () => mockSourceFactory());
// Phase 19: Tech niche, crypto, regional expansion
jest.mock('@ever-jobs/source-railsjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-elixirjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-crunchboard', () => mockSourceFactory());
jest.mock('@ever-jobs/source-cryptocurrencyjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-hasjob', () => mockSourceFactory());
// Phase 20: European regional & niche expansion
jest.mock('@ever-jobs/source-icrunchdata', () => mockSourceFactory());
jest.mock('@ever-jobs/source-swissdevjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-germantechjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-virtualvocations', () => mockSourceFactory());
jest.mock('@ever-jobs/source-nofluffjobs', () => mockSourceFactory());
// Phase 21: Niche & academic expansion
jest.mock('@ever-jobs/source-greenjobsboard', () => mockSourceFactory());
jest.mock('@ever-jobs/source-eurojobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-opensourcedesignjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-academiccareers', () => mockSourceFactory());
jest.mock('@ever-jobs/source-remotefirstjobs', () => mockSourceFactory());
// Phase 22: Eastern European, CIS & Singapore expansion
jest.mock('@ever-jobs/source-djinni', () => mockSourceFactory());
jest.mock('@ever-jobs/source-headhunter', () => mockSourceFactory());
jest.mock('@ever-jobs/source-habrcareer', () => mockSourceFactory());
jest.mock('@ever-jobs/source-mycareersfuture', () => mockSourceFactory());
// Phase 23: Japan, Nordic & Swiss expansion
jest.mock('@ever-jobs/source-jobsinjapan', () => mockSourceFactory());
jest.mock('@ever-jobs/source-duunitori', () => mockSourceFactory());
jest.mock('@ever-jobs/source-jobsch', () => mockSourceFactory());
// Phase 24: UK & mobile dev expansion
jest.mock('@ever-jobs/source-guardianjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-androidjobs', () => mockSourceFactory());
jest.mock('@ever-jobs/source-iosdevjobs', () => mockSourceFactory());
// Phase 25: DevOps niche expansion
jest.mock('@ever-jobs/source-devopsjobs', () => mockSourceFactory());
// Phase 25: FP, diversity & niche expansion
jest.mock('@ever-jobs/source-functionalworks', () => mockSourceFactory());
jest.mock('@ever-jobs/source-powertofly', () => mockSourceFactory());
jest.mock('@ever-jobs/source-clojurejobs', () => mockSourceFactory());
// Phase 26: Sustainability & niche expansion
jest.mock('@ever-jobs/source-ecojobs', () => mockSourceFactory());

import {
  JobsService,
  clampConcurrency,
  DEFAULT_SEARCH_CONCURRENCY,
  MAX_SEARCH_CONCURRENCY,
  RAW_BODY_WITHHELD_CALLER_URL,
  toMetadataOnlyRawEntry,
} from '../jobs.service';

const ATS_SITES = new Set<string>([
  Site.GREENHOUSE,
  Site.LEVER,
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a mock scraper that resolves with the given jobs */
function makeScraper(jobs: Partial<JobPostDto>[] = []): IScraper {
  return {
    scrape: jest.fn().mockResolvedValue(
      new JobResponseDto(
        jobs.map(
          (j) =>
            new JobPostDto({
              id: j.id ?? `job-${Math.random().toString(36).slice(2)}`,
              title: j.title ?? 'Software Engineer',
              companyName: j.companyName ?? 'Acme Corp',
              jobUrl: j.jobUrl ?? 'https://example.com/job/1',
              site: j.site,
              description: j.description,
              compensation: j.compensation,
              datePosted: j.datePosted,
              ...(j.datePostedAt !== undefined ? { datePostedAt: j.datePostedAt } : {}),
              isRemote: j.isRemote ?? false,
            }),
        ),
      ),
    ),
  };
}

/** Create a failing mock scraper */
function failingScraper(error = 'Network timeout'): IScraper {
  return { scrape: jest.fn().mockRejectedValue(new Error(error)) };
}

/**
 * Sites the stub registry reports as ATS (they require a `companySlug`).
 * Mirrors the real `PluginRegistry.listAtsSites()` for the subset these
 * tests exercise.
 */
const STUB_ATS_SITES: Site[] = [
  Site.GREENHOUSE,
  Site.LEVER,
  Site.ASHBY,
  Site.WORKABLE,
  Site.SMARTRECRUITERS,
  Site.WORKDAY,
  Site.RIPPLING,
];

/**
 * Create a JobsService instance over a stub PluginRegistry.
 *
 * Bypasses DI with `Object.create`. This harness previously set a
 * `service.scraperMap` field that the service stopped using when it migrated
 * to `PluginRegistry`, so every routing/tagging case in this file had been
 * failing on `develop`; Spec 5026 repairs it (the service is being changed
 * here anyway and the new fan-out cases need a working harness).
 *
 * `deadlineMs` defaults to `0` (disabled) so pre-existing cases are unaffected
 * by the Spec 5026 deadline; the fan-out cases opt in explicitly.
 */
function createService(
  scraperEntries: [Site, IScraper, boolean?][],
  overrides: {
    concurrency?: number;
    deadlineMs?: number;
    /** Hosts declared by plugins via `companyDomains` (Spec 5086). */
    declaredDomains?: Record<string, Site>;
    /** `rawCapture.enabled` — the include_raw operator switch; off like production. */
    rawCaptureEnabled?: boolean;
  } = {},
): JobsService {
  const scraperMap = new Map<Site, IScraper>(
    scraperEntries.map(([site, scraper]) => [site, scraper]),
  );
  // Sites the caller explicitly flags as ATS via the optional third tuple
  // element (the fork’s harness shape). Unioned with STUB_ATS_SITES below so
  // both the pre-existing routing cases and the flagged cases resolve.
  const explicitAts = new Set<Site>(
    scraperEntries.filter(([, , isAts]) => isAts).map(([site]) => site),
  );
  const service: any = Object.create(JobsService.prototype);

  service.logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };

  const declaredDomains = new Map<string, Site>(
    Object.entries(overrides.declaredDomains ?? {}) as [string, Site][],
  );

  service.registry = {
    size: scraperMap.size,
    siteForDomain: (domainOrUrl: string) =>
      declaredDomains.get(normalizeCompanyHost(domainOrUrl)),
    getScraper: (site: Site) => scraperMap.get(site),
    listSiteKeys: () => [...scraperMap.keys()],
    listAtsSites: () => [
      ...new Set([
        ...STUB_ATS_SITES.filter((s) => scraperMap.has(s)),
        ...explicitAts,
      ]),
    ],
    listSources: () =>
      [...scraperMap.keys()].map((site) => ({
        site,
        name: String(site),
        category: 'job-board',
      })),
  };

  service.configService = {
    get: (key: string, def?: unknown) => {
      if (key === 'retry') {
        return {
          defaultRetries: 0,
          defaultDelayMs: 0,
          defaultBackoff: 'linear',
          perSource: {},
        };
      }
      if (key === 'search.concurrency') return overrides.concurrency ?? 64;
      if (key === 'search.deadlineMs') return overrides.deadlineMs ?? 0;
      if (key === 'rawCapture.enabled') return overrides.rawCaptureEnabled ?? false;
      return def;
    },
  };

  service.metrics = {
    scraperDuration: { startTimer: () => () => undefined },
    scraperRequestsTotal: { inc: jest.fn() },
  };

  return service as JobsService;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('JobsService', () => {
  describe('searchJobs — site routing', () => {
    it('should use explicit siteType when provided', async () => {
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const indeed = makeScraper([{ title: 'Indeed job' }]);
      const service = createService([
        [Site.LINKEDIN, linkedin],
        [Site.INDEED, indeed],
      ]);

      const input = new ScraperInputDto({ searchTerm: 'node', siteType: [Site.LINKEDIN] });
      const result = await service.searchJobs(input);

      expect(linkedin.scrape).toHaveBeenCalled();
      expect(indeed.scrape).not.toHaveBeenCalled();
      expect(result.length).toBe(1);
      expect(result[0].title).toBe('LI job');
    });

    it('should route to ATS scrapers when companySlug is provided and no explicit sites', async () => {
      const greenhouse = makeScraper([{ title: 'GH job' }]);
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const service = createService([
        [Site.GREENHOUSE, greenhouse, true],
        [Site.LINKEDIN, linkedin],
      ]);

      const input = new ScraperInputDto({
        searchTerm: 'node',
        companySlug: 'stripe',
        siteType: undefined,
      });
      const result = await service.searchJobs(input);

      // GREENHOUSE is ATS → called; LINKEDIN is search → skipped
      expect(greenhouse.scrape).toHaveBeenCalled();
      expect(linkedin.scrape).not.toHaveBeenCalled();
      expect(result.length).toBe(1);
    });

    it('should skip ATS scrapers in default routing (no companySlug, no siteType)', async () => {
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const lever = makeScraper([{ title: 'Lever job' }]);
      const amazon = makeScraper([{ title: 'Amazon job' }]);
      const service = createService([
        [Site.LINKEDIN, linkedin],
        [Site.LEVER, lever, true],
        [Site.AMAZON, amazon],
      ]);

      const input = new ScraperInputDto({ searchTerm: 'node', siteType: undefined });
      const result = await service.searchJobs(input);

      expect(linkedin.scrape).toHaveBeenCalled();
      expect(amazon.scrape).toHaveBeenCalled();
      expect(lever.scrape).not.toHaveBeenCalled();
      expect(result.length).toBe(2);
    });

    it('should return empty array when no valid scrapers match', async () => {
      const service = createService([]);
      const input = new ScraperInputDto({ searchTerm: 'node', siteType: [Site.LINKEDIN] });
      const result = await service.searchJobs(input);
      expect(result).toEqual([]);
    });

    it('should allow ATS scrapers via explicit siteType even without companySlug', async () => {
      const lever = makeScraper([{ title: 'Lever job' }]);
      const service = createService([[Site.LEVER, lever, true]]);

      const input = new ScraperInputDto({
        searchTerm: 'node',
        siteType: [Site.LEVER],
      });
      const result = await service.searchJobs(input);

      expect(lever.scrape).toHaveBeenCalled();
      expect(result.length).toBe(1);
    });

    it('should resolve companyDomain to a registered Site token', async () => {
      const buildcover = makeScraper([{ title: 'Buildcover job' }]);
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const service = createService([
        [Site.BUILDCOVER, buildcover],
        [Site.LINKEDIN, linkedin],
      ]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['buildcover.com'],
      });
      const result = await service.searchJobs(input);

      expect(buildcover.scrape).toHaveBeenCalled();
      expect(linkedin.scrape).not.toHaveBeenCalled();
      expect(result.length).toBe(1);
      expect(result[0].title).toBe('Buildcover job');
    });

    it('should union companyDomain with explicit siteType', async () => {
      const buildcover = makeScraper([{ title: 'Buildcover job' }]);
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const service = createService([
        [Site.BUILDCOVER, buildcover],
        [Site.LINKEDIN, linkedin],
      ]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        siteType: [Site.LINKEDIN],
        companyDomain: ['buildcover.com'],
      });
      const result = await service.searchJobs(input);

      expect(linkedin.scrape).toHaveBeenCalled();
      expect(buildcover.scrape).toHaveBeenCalled();
      expect(result.length).toBe(2);
    });

    it('should throw BadRequestException for an unresolved companyDomain', async () => {
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const service = createService([[Site.LINKEDIN, linkedin]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['not-a-real-company.io'],
      });

      await expect(service.searchJobs(input)).rejects.toThrow(BadRequestException);
      await expect(service.searchJobs(input)).rejects.toThrow(
        /domain `not-a-real-company\.io` → token `not-a-real-company_io` is not a registered plugin/,
      );
      expect(linkedin.scrape).not.toHaveBeenCalled();
    });

    it('should resolve a full URL or www-prefixed domain', async () => {
      const hyl = makeScraper([{ title: 'Hylio job' }]);
      const service = createService([[Site.HYL_IO, hyl]]);

      const input = new ScraperInputDto({
        searchTerm: 'drone',
        companyDomain: ['https://www.hyl.io/careers'],
      });
      const result = await service.searchJobs(input);

      expect(hyl.scrape).toHaveBeenCalled();
      expect(result.length).toBe(1);
    });

    it('should resolve a domain given without a scheme but with a path (T-2984)', async () => {
      // Derived (buildcover) and declared (stokespace.com) domains alike: before
      // T-2984 the path stayed on the host, neither resolved, and the search was a 400.
      const buildcover = makeScraper([{ title: 'Buildcover job' }]);
      const stoke = makeScraper([{ title: 'Stoke job' }]);
      const service = createService(
        [
          [Site.BUILDCOVER, buildcover],
          [Site.STOKE_SPACE, stoke],
        ],
        { declaredDomains: { 'stokespace.com': Site.STOKE_SPACE } },
      );

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['buildcover.com/careers', 'www.stokespace.com/careers/'],
      });
      const result = await service.searchJobs(input);

      expect(buildcover.scrape).toHaveBeenCalled();
      expect(stoke.scrape).toHaveBeenCalled();
      expect(result.map((job) => job.title).sort()).toEqual(['Buildcover job', 'Stoke job']);
    });

    it('should resolve a domain declared by a plugin whose token is not derivable (Spec 5086)', async () => {
      const stoke = makeScraper([{ title: 'Stoke job' }]);
      const service = createService([[Site.STOKE_SPACE, stoke]], {
        declaredDomains: { 'stokespace.com': Site.STOKE_SPACE },
      });

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['https://www.stokespace.com/careers/'],
      });
      const result = await service.searchJobs(input);

      expect(stoke.scrape).toHaveBeenCalled();
      expect(result.length).toBe(1);
    });

    it('should prefer a declared domain over the derived token (Spec 5086)', async () => {
      const buildcover = makeScraper([{ title: 'Buildcover job' }]);
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const service = createService(
        [
          [Site.BUILDCOVER, buildcover],
          [Site.LINKEDIN, linkedin],
        ],
        { declaredDomains: { 'buildcover.com': Site.LINKEDIN } },
      );

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['buildcover.com'],
      });
      await service.searchJobs(input);

      expect(linkedin.scrape).toHaveBeenCalled();
      expect(buildcover.scrape).not.toHaveBeenCalled();
    });

    it('should still throw for a domain no plugin declares or derives (Spec 5086)', async () => {
      const stoke = makeScraper([{ title: 'Stoke job' }]);
      const service = createService([[Site.STOKE_SPACE, stoke]], {
        declaredDomains: { 'stokespace.com': Site.STOKE_SPACE },
      });

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['undeclared-company.io'],
      });

      await expect(service.searchJobs(input)).rejects.toThrow(
        /domain `undeclared-company\.io` → token `undeclared-company_io` is not a registered plugin/,
      );
    });

    it('should ignore empty or whitespace-only companyDomain entries', async () => {
      const buildcover = makeScraper([{ title: 'Buildcover job' }]);
      const service = createService([[Site.BUILDCOVER, buildcover]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['', '  ', 'buildcover.com'],
      });
      const result = await service.searchJobs(input);

      expect(buildcover.scrape).toHaveBeenCalled();
      expect(result.length).toBe(1);
    });

    it('should proceed when companyDomain has no matching Site token but siteType is valid and report a bad_input diagnostic (Spec 5095)', async () => {
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const service = createService([[Site.LINKEDIN, linkedin]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        siteType: [Site.LINKEDIN],
        companyDomain: ['not-a-real-company.io'],
      });
      const { jobs, perSource } = await service.searchJobsWithDiagnostics(input);

      expect(linkedin.scrape).toHaveBeenCalled();
      expect(jobs.length).toBe(1);
      expect(perSource).toContainEqual(
        new SourceDiagnosticDto(
          'companyDomain:not-a-real-company.io',
          0,
          'bad_input',
          'domain `not-a-real-company.io` → token `not-a-real-company_io` is not a registered plugin',
        ),
      );
    });

    it('should union resolved companyDomain with siteType and report diagnostics for companyDomain values with no matching Site token (Spec 5095)', async () => {
      const buildcover = makeScraper([{ title: 'Buildcover job' }]);
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const service = createService([
        [Site.BUILDCOVER, buildcover],
        [Site.LINKEDIN, linkedin],
      ]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        siteType: [Site.LINKEDIN],
        companyDomain: ['buildcover.com', 'unknown-company.io'],
      });
      const { jobs, perSource } = await service.searchJobsWithDiagnostics(input);

      expect(buildcover.scrape).toHaveBeenCalled();
      expect(linkedin.scrape).toHaveBeenCalled();
      expect(jobs.length).toBe(2);
      expect(perSource).toContainEqual(
        new SourceDiagnosticDto(
          'companyDomain:unknown-company.io',
          0,
          'bad_input',
          'domain `unknown-company.io` → token `unknown-company_io` is not a registered plugin',
        ),
      );
    });

    it('should still throw BadRequestException when no explicit selector maps to a registered Site token (Spec 5095)', async () => {
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const service = createService([[Site.LINKEDIN, linkedin]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['not-a-real-company.io'],
      });

      await expect(service.searchJobs(input)).rejects.toThrow(BadRequestException);
      await expect(service.searchJobs(input)).rejects.toThrow(
        /domain `not-a-real-company\.io` → token `not-a-real-company_io` is not a registered plugin/,
      );
      expect(linkedin.scrape).not.toHaveBeenCalled();
    });

    it('should fall back to companyUrl when companyDomain has no matching Site token and derive companySlug (Spec 5096)', async () => {
      const greenhouse = makeScraper([{ title: 'Greenhouse job' }]);
      const service = createService([[Site.GREENHOUSE, greenhouse]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['vastspace.com'],
        companyUrl: 'https://boards.greenhouse.io/vast',
      });
      const { jobs, perSource } = await service.searchJobsWithDiagnostics(input);

      expect(greenhouse.scrape).toHaveBeenCalled();
      expect((greenhouse.scrape as jest.Mock).mock.calls[0][0].companySlug).toBe('vast');
      expect(jobs.length).toBe(1);
      expect(perSource).toContainEqual(
        new SourceDiagnosticDto(
          'companyDomain:vastspace.com',
          0,
          'bad_input',
          'domain `vastspace.com` → token `vastspace` is not a registered plugin',
        ),
      );
    });

    it('should fall back to companyUrl for an Ashby board (Spec 5096)', async () => {
      const ashby = makeScraper([{ title: 'Ashby job' }]);
      const service = createService([[Site.ASHBY, ashby]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['northwoodspace.io'],
        companyUrl: 'https://jobs.ashbyhq.com/northwoodspace',
      });
      const { jobs } = await service.searchJobsWithDiagnostics(input);

      expect(ashby.scrape).toHaveBeenCalled();
      expect((ashby.scrape as jest.Mock).mock.calls[0][0].companySlug).toBe('northwoodspace');
      expect(jobs.length).toBe(1);
    });

    it('should send the ?for= board of a Greenhouse embed companyUrl as companySlug (T-2983)', async () => {
      const greenhouse = makeScraper([{ title: 'Greenhouse job' }]);
      const service = createService([[Site.GREENHOUSE, greenhouse]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyUrl: 'https://boards.greenhouse.io/embed/job_board?for=stripe',
      });
      await service.searchJobsWithDiagnostics(input);

      expect(greenhouse.scrape).toHaveBeenCalled();
      expect((greenhouse.scrape as jest.Mock).mock.calls[0][0].companySlug).toBe('stripe');
    });

    // T-3007 — a companyUrl on an ATS board host that names no board used to
    // reach the plugin with no `companySlug`, which requests nothing, so the
    // search succeeded with 0 jobs (reason `empty`), indistinguishable from an
    // empty board. It is a 400 naming the host, never echoing the URL (a
    // Greenhouse embed link carries a token).
    it.each([
      [
        'a Greenhouse embed URL without ?for=',
        { companyUrl: 'https://job-boards.greenhouse.io/embed/job_app?token=s3cr3t' },
        Site.GREENHOUSE,
        'job-boards.greenhouse.io',
      ],
      [
        'a Greenhouse embed URL with a blank ?for=',
        { companyUrl: 'https://boards.greenhouse.io/embed/job_board?for=%20%20&token=s3cr3t' },
        Site.GREENHOUSE,
        'boards.greenhouse.io',
      ],
      [
        'a bare Lever board host',
        { companyUrl: 'https://jobs.lever.co/' },
        Site.LEVER,
        'jobs.lever.co',
      ],
      [
        'a Greenhouse embed URL without ?for= with siteType [greenhouse]',
        { companyUrl: 'https://boards.greenhouse.io/embed/job_board?token=s3cr3t', siteType: [Site.GREENHOUSE] },
        Site.GREENHOUSE,
        'boards.greenhouse.io',
      ],
    ] as const)(
      'should answer 400 for %s and request no board (T-3007)',
      async (_label, fields, site, host) => {
        const scraper = makeScraper([{ title: 'ATS job' }]);
        const service = createService([[site, scraper]]);

        const input = new ScraperInputDto({ searchTerm: 'engineer', ...fields } as Partial<ScraperInputDto>);
        const err = await service.searchJobsWithDiagnostics(input).then(
          () => undefined,
          (e: unknown) => e,
        );

        expect(err).toBeInstanceOf(BadRequestException);
        const message = (err as Error).message;
        expect(message).toContain(`\`${host}\``);
        expect(message).toContain('names no board');
        expect(message).toContain('companySlug');
        if (site === Site.GREENHOUSE) expect(message).toContain('?for=<board>');
        expect(message).not.toContain('s3cr3t');
        expect(message).not.toContain('token');
        expect(scraper.scrape).not.toHaveBeenCalled();
      },
    );

    it('should still scrape a companyUrl that names no board when companySlug is explicit (T-3007)', async () => {
      const greenhouse = makeScraper([{ title: 'Greenhouse job' }]);
      const service = createService([[Site.GREENHOUSE, greenhouse]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyUrl: 'https://boards.greenhouse.io/embed/job_board',
        companySlug: 'stripe',
      });
      const { jobs } = await service.searchJobsWithDiagnostics(input);

      expect(greenhouse.scrape).toHaveBeenCalledTimes(1);
      expect((greenhouse.scrape as jest.Mock).mock.calls[0][0].companySlug).toBe('stripe');
      expect(jobs.length).toBe(1);
    });

    it('should not reject a companyUrl that names no board when more than one site is selected (T-3007)', async () => {
      const greenhouse = makeScraper([{ title: 'Greenhouse job' }]);
      const ashby = makeScraper([{ title: 'Ashby job' }]);
      const service = createService([
        [Site.GREENHOUSE, greenhouse],
        [Site.ASHBY, ashby],
      ]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        siteType: [Site.GREENHOUSE, Site.ASHBY],
        companyUrl: 'https://boards.greenhouse.io/embed/job_board',
      });
      await service.searchJobsWithDiagnostics(input);

      expect(greenhouse.scrape).toHaveBeenCalledTimes(1);
      expect(ashby.scrape).toHaveBeenCalledTimes(1);
      expect((greenhouse.scrape as jest.Mock).mock.calls[0][0].companySlug).toBeUndefined();
    });

    it('should not override an explicit companySlug with the companyUrl-derived slug (Spec 5096)', async () => {
      const greenhouse = makeScraper([{ title: 'Greenhouse job' }]);
      const service = createService([[Site.GREENHOUSE, greenhouse]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['vastspace.com'],
        companyUrl: 'https://boards.greenhouse.io/vast',
        companySlug: 'explicit-slug',
      });
      await service.searchJobsWithDiagnostics(input);

      expect((greenhouse.scrape as jest.Mock).mock.calls[0][0].companySlug).toBe('explicit-slug');
    });

    it('should derive companySlug from companyUrl when an explicit siteType matches the URL ATS (Spec 5096)', async () => {
      const greenhouse = makeScraper([{ title: 'Greenhouse job' }]);
      const service = createService([[Site.GREENHOUSE, greenhouse]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        siteType: [Site.GREENHOUSE],
        companyUrl: 'https://boards.greenhouse.io/trueanomalyinc/jobs/123',
      });
      await service.searchJobsWithDiagnostics(input);

      expect((greenhouse.scrape as jest.Mock).mock.calls[0][0].companySlug).toBe('trueanomalyinc');
    });

    it('should not leak a companyUrl-derived slug to a second provider (Spec 5096)', async () => {
      // `companySlug` is shared by the whole fan-out, so a Greenhouse tenant
      // must not be handed to Ashby just because both were selected.
      const greenhouse = makeScraper([{ title: 'Greenhouse job' }]);
      const ashby = makeScraper([{ title: 'Ashby job' }]);
      const service = createService([
        [Site.GREENHOUSE, greenhouse],
        [Site.ASHBY, ashby],
      ]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        siteType: [Site.GREENHOUSE, Site.ASHBY],
        companyUrl: 'https://boards.greenhouse.io/trueanomalyinc/jobs/123',
      });
      await service.searchJobsWithDiagnostics(input);

      expect((ashby.scrape as jest.Mock).mock.calls[0][0].companySlug).toBeUndefined();
      expect(
        (greenhouse.scrape as jest.Mock).mock.calls[0][0].companySlug,
      ).toBeUndefined();
    });

    it('should still throw when companyDomain and companyUrl both fail to resolve (Spec 5096)', async () => {
      const greenhouse = makeScraper([{ title: 'Greenhouse job' }]);
      const service = createService([[Site.GREENHOUSE, greenhouse]]);

      const input = new ScraperInputDto({
        searchTerm: 'engineer',
        companyDomain: ['unknown-company.io'],
        companyUrl: 'https://example.com/careers',
      });

      await expect(service.searchJobs(input)).rejects.toThrow(BadRequestException);
      await expect(service.searchJobs(input)).rejects.toThrow(
        /domain `unknown-company\.io` → token `unknown-company_io` is not a registered plugin/,
      );
      expect(greenhouse.scrape).not.toHaveBeenCalled();
    });
  });

  describe('searchJobs — bounded fan-out (Spec 5026)', () => {
    interface Tracker {
      inFlight: number;
      peak: number;
      started: number;
    }

    /** Scraper that records simultaneous in-flight calls. */
    function trackingScraper(tracker: Tracker, delayMs: number): IScraper {
      return {
        scrape: jest.fn(async () => {
          tracker.started++;
          tracker.inFlight++;
          tracker.peak = Math.max(tracker.peak, tracker.inFlight);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          tracker.inFlight--;
          return new JobResponseDto([
            new JobPostDto({
              id: `job-${tracker.started}`,
              title: 'Engineer',
              companyName: 'Acme',
              jobUrl: 'https://example.com/job',
              isRemote: false,
            }),
          ]);
        }),
      };
    }

    function nSites(n: number): Site[] {
      return (Object.values(Site) as Site[]).slice(0, n);
    }

    it('never exceeds the configured concurrency', async () => {
      const tracker: Tracker = { inFlight: 0, peak: 0, started: 0 };
      const sites = nSites(20);
      const service = createService(
        sites.map((s) => [s, trackingScraper(tracker, 10)] as [Site, IScraper]),
        { concurrency: 4 },
      );

      const result = await service.searchJobs(
        new ScraperInputDto({ searchTerm: 'node', siteType: sites }),
      );

      expect(tracker.peak).toBeLessThanOrEqual(4);
      // Sanity: the pool really is parallel, not accidentally serialised.
      expect(tracker.peak).toBeGreaterThan(1);
      // Every source still ran and every result is still collected.
      expect(tracker.started).toBe(20);
      expect(result).toHaveLength(20);
    });

    it('a concurrency of 1 serialises the fan-out', async () => {
      const tracker: Tracker = { inFlight: 0, peak: 0, started: 0 };
      const sites = nSites(5);
      const service = createService(
        sites.map((s) => [s, trackingScraper(tracker, 2)] as [Site, IScraper]),
        { concurrency: 1 },
      );

      await service.searchJobs(
        new ScraperInputDto({ searchTerm: 'node', siteType: sites }),
      );

      expect(tracker.peak).toBe(1);
      expect(tracker.started).toBe(5);
    });

    it('stops starting new sources once the deadline is exceeded', async () => {
      const tracker: Tracker = { inFlight: 0, peak: 0, started: 0 };
      const sites = nSites(12);
      const service = createService(
        sites.map((s) => [s, trackingScraper(tracker, 30)] as [Site, IScraper]),
        { concurrency: 1, deadlineMs: 60 },
      );

      const result = await service.searchJobs(
        new ScraperInputDto({ searchTerm: 'node', siteType: sites }),
      );

      // Serialised at 30ms each with a 60ms budget: a couple run, the rest are
      // drained as skipped rather than dispatched.
      expect(tracker.started).toBeGreaterThan(0);
      expect(tracker.started).toBeLessThan(12);
      // Whatever COMPLETED before the deadline is still returned — the deadline
      // sheds work, it does not fail the request. Note this is `<=` and not
      // `=== tracker.started`: a source that had already begun when the
      // deadline passed is abandoned mid-flight by the `withDeadline` race, so
      // it counts as started but contributes no jobs.
      expect(result.length).toBeGreaterThan(0);
      expect(result.length).toBeLessThanOrEqual(tracker.started);
    });

    it('deadlineMs=0 disables the deadline (every source runs)', async () => {
      const tracker: Tracker = { inFlight: 0, peak: 0, started: 0 };
      const sites = nSites(8);
      const service = createService(
        sites.map((s) => [s, trackingScraper(tracker, 5)] as [Site, IScraper]),
        { concurrency: 2, deadlineMs: 0 },
      );

      await service.searchJobs(
        new ScraperInputDto({ searchTerm: 'node', siteType: sites }),
      );

      expect(tracker.started).toBe(8);
    });

    it('options.deadlineMs overrides the configured deadline (Spec 5164)', async () => {
      // Config gives a 60ms budget but the single source needs ~150ms: under
      // the config deadline it would be abandoned mid-flight; the per-call
      // override lets it finish.
      const tracker: Tracker = { inFlight: 0, peak: 0, started: 0 };
      const sites = nSites(1);
      const service = createService(
        sites.map((s) => [s, trackingScraper(tracker, 150)] as [Site, IScraper]),
        { deadlineMs: 60 },
      );

      const { jobs } = await service.searchJobsWithDiagnostics(
        new ScraperInputDto({ searchTerm: 'node', siteType: sites }),
        { deadlineMs: 5_000 },
      );

      expect(tracker.started).toBe(1);
      expect(jobs).toHaveLength(1);
    });

    it('options.deadlineMs=0 disables the deadline for that call (Spec 5164)', async () => {
      const tracker: Tracker = { inFlight: 0, peak: 0, started: 0 };
      const sites = nSites(1);
      const service = createService(
        sites.map((s) => [s, trackingScraper(tracker, 150)] as [Site, IScraper]),
        { deadlineMs: 60 },
      );

      const { jobs } = await service.searchJobsWithDiagnostics(
        new ScraperInputDto({ searchTerm: 'node', siteType: sites }),
        { deadlineMs: 0 },
      );

      expect(jobs).toHaveLength(1);
    });

    it('options.deadlineMs on a multi-source request → 400 (Spec 5164)', async () => {
      const tracker: Tracker = { inFlight: 0, peak: 0, started: 0 };
      const sites = nSites(2);
      const service = createService(
        sites.map((s) => [s, trackingScraper(tracker, 1)] as [Site, IScraper]),
      );

      await expect(
        service.searchJobsWithDiagnostics(
          new ScraperInputDto({ searchTerm: 'node', siteType: sites }),
          { deadlineMs: 5_000 },
        ),
      ).rejects.toThrow('deadline_ms requires exactly one source; got 2');
    });

    it('a source that never settles cannot pin the handler past the deadline', async () => {
      // Greptile P1 on #29: the pre-start deadline check alone left an
      // in-flight hung scraper holding its worker forever, so
      // Promise.allSettled never resolved and searchJobs never returned.
      const sites = nSites(3);
      const hung: IScraper = { scrape: jest.fn(() => new Promise<never>(() => {})) };
      const tracker: Tracker = { inFlight: 0, peak: 0, started: 0 };
      const entries = sites.map(
        (s, i) => [s, i === 0 ? hung : trackingScraper(tracker, 2)] as [Site, IScraper],
      );
      const service = createService(entries, { concurrency: 3, deadlineMs: 120 });

      const started = Date.now();
      const result = await service.searchJobs(
        new ScraperInputDto({ searchTerm: 'node', siteType: sites }),
      );
      const elapsed = Date.now() - started;

      // Returns shortly after the deadline rather than hanging forever.
      expect(elapsed).toBeLessThan(3000);
      // The two healthy sources still contribute.
      expect(result).toHaveLength(2);
    });

    it('clamps a hostile concurrency setting instead of honouring it', async () => {
      expect(clampConcurrency(Number.POSITIVE_INFINITY)).toBe(DEFAULT_SEARCH_CONCURRENCY);
      expect(clampConcurrency(Number.NaN)).toBe(DEFAULT_SEARCH_CONCURRENCY);
      expect(clampConcurrency(1_000_000_000)).toBe(DEFAULT_SEARCH_CONCURRENCY);
      expect(clampConcurrency(0)).toBe(DEFAULT_SEARCH_CONCURRENCY);
      expect(clampConcurrency(-5)).toBe(DEFAULT_SEARCH_CONCURRENCY);
      expect(clampConcurrency(MAX_SEARCH_CONCURRENCY)).toBe(MAX_SEARCH_CONCURRENCY);
      expect(clampConcurrency(8)).toBe(8);
      expect(clampConcurrency('16')).toBe(16);

      // And end-to-end: Infinity must not restore a worker-per-source pool.
      const tracker: Tracker = { inFlight: 0, peak: 0, started: 0 };
      const sites = nSites(20);
      const service = createService(
        sites.map((s) => [s, trackingScraper(tracker, 5)] as [Site, IScraper]),
        { concurrency: Number.POSITIVE_INFINITY },
      );
      await service.searchJobs(
        new ScraperInputDto({ searchTerm: 'node', siteType: sites }),
      );
      expect(tracker.peak).toBeLessThanOrEqual(DEFAULT_SEARCH_CONCURRENCY);
    });

    it('a failing source does not stall the pool or drop its peers', async () => {
      const tracker: Tracker = { inFlight: 0, peak: 0, started: 0 };
      const sites = nSites(6);
      const entries = sites.map(
        (s, i) =>
          [s, i === 2 ? failingScraper('boom') : trackingScraper(tracker, 2)] as [
            Site,
            IScraper,
          ],
      );
      const service = createService(entries, { concurrency: 2 });

      const result = await service.searchJobs(
        new ScraperInputDto({ searchTerm: 'node', siteType: sites }),
      );

      expect(tracker.started).toBe(5);
      expect(result).toHaveLength(5);
    });
  });

  describe('searchJobs — error handling', () => {
    it('should not crash when one scraper fails', async () => {
      const linkedin = makeScraper([{ title: 'LI job' }]);
      const service = createService([
        [Site.LINKEDIN, linkedin],
        [Site.INDEED, failingScraper()],
      ]);

      const input = new ScraperInputDto({
        searchTerm: 'node',
        siteType: [Site.LINKEDIN, Site.INDEED],
      });
      const result = await service.searchJobs(input);

      expect(result.length).toBe(1);
      expect(result[0].title).toBe('LI job');
    });

    it('should return empty array when all scrapers fail', async () => {
      const service = createService([
        [Site.LINKEDIN, failingScraper('API down')],
      ]);

      const input = new ScraperInputDto({ searchTerm: 'node', siteType: [Site.LINKEDIN] });
      const result = await service.searchJobs(input);

      expect(result).toEqual([]);
    });
  });

  describe('searchJobs — result tagging and sorting', () => {
    it('should tag each job with its source site', async () => {
      const linkedin = makeScraper([{ title: 'Job A' }]);
      const indeed = makeScraper([{ title: 'Job B' }]);
      const service = createService([
        [Site.LINKEDIN, linkedin],
        [Site.INDEED, indeed],
      ]);

      const input = new ScraperInputDto({
        searchTerm: 'node',
        siteType: [Site.LINKEDIN, Site.INDEED],
      });
      const result = await service.searchJobs(input);

      const sites = result.map((j) => j.site);
      expect(sites).toContain(Site.LINKEDIN);
      expect(sites).toContain(Site.INDEED);
    });

    it('should sort results by site name then date descending', async () => {
      const scraper = makeScraper([
        { title: 'Old', datePosted: '2024-01-01' },
        { title: 'New', datePosted: '2024-06-01' },
      ]);
      const service = createService([[Site.LINKEDIN, scraper]]);

      const input = new ScraperInputDto({ searchTerm: 'node', siteType: [Site.LINKEDIN] });
      const result = await service.searchJobs(input);

      expect(result[0].title).toBe('New');
      expect(result[1].title).toBe('Old');
    });

    it('orders same-day jobs by datePostedAt and sorts an unparseable date last (Spec 1696)', async () => {
      const scraper = makeScraper([
        { title: 'Junk', datePosted: 'not a date' },
        { title: 'Morning', datePosted: '2024-06-01', datePostedAt: '2024-06-01T08:00:00Z' },
        { title: 'DayOnly', datePosted: '2024-06-01' },
        { title: 'Evening', datePosted: '2024-06-01', datePostedAt: '2024-06-01T20:30:00Z' },
        { title: 'Older', datePosted: '2024-05-31', datePostedAt: '2024-05-31T23:59:00Z' },
      ]);
      const service = createService([[Site.LINKEDIN, scraper]]);

      const input = new ScraperInputDto({ searchTerm: 'node', siteType: [Site.LINKEDIN] });
      const result = await service.searchJobs(input);

      expect(result.map((j) => j.title)).toEqual(['Evening', 'Morning', 'DayOnly', 'Older', 'Junk']);
    });
  });

  describe('postProcessSalary', () => {
    let service: JobsService;

    beforeEach(() => {
      service = createService([]);
    });

    it('should set salarySource to DIRECT_DATA when compensation exists', () => {
      const job = new JobPostDto({
        id: '1', title: 'SWE', companyName: 'Co', jobUrl: 'https://example.com',
        compensation: new CompensationDto({
          interval: CompensationInterval.YEARLY, minAmount: 100000, maxAmount: 150000, currency: 'USD',
        }),
      });

      (service as any).postProcessSalary(job, new ScraperInputDto({ searchTerm: 'node' }));
      expect(job.salarySource).toBe(SalarySource.DIRECT_DATA);
    });

    it('should convert hourly to annual when enforceAnnualSalary is true', () => {
      const job = new JobPostDto({
        id: '1', title: 'SWE', companyName: 'Co', jobUrl: 'https://example.com',
        compensation: new CompensationDto({
          interval: CompensationInterval.HOURLY, minAmount: 50, maxAmount: 100, currency: 'USD',
        }),
      });

      (service as any).postProcessSalary(
        job, new ScraperInputDto({ searchTerm: 'node', enforceAnnualSalary: true }),
      );

      expect(job.compensation!.minAmount).toBe(104000);
      expect(job.compensation!.maxAmount).toBe(208000);
    });

    it('should extract salary from description for USA jobs without compensation', () => {
      const job = new JobPostDto({
        id: '1', title: 'SWE', companyName: 'Co', jobUrl: 'https://example.com',
        description: 'Salary range: $120,000 - $180,000 per year',
      });

      (service as any).postProcessSalary(
        job, new ScraperInputDto({ searchTerm: 'node', country: Country.USA }),
      );

      expect(job.salarySource).toBe(SalarySource.DESCRIPTION);
      expect(job.compensation).toBeDefined();
      expect(job.compensation!.minAmount).toBe(120000);
      expect(job.compensation!.maxAmount).toBe(180000);
    });

    it('should not extract salary for non-USA countries', () => {
      const job = new JobPostDto({
        id: '1', title: 'SWE', companyName: 'Co', jobUrl: 'https://example.com',
        description: 'Salary range: $120,000 - $180,000 per year',
      });

      (service as any).postProcessSalary(
        job, new ScraperInputDto({ searchTerm: 'node', country: Country.UK }),
      );

      expect(job.compensation).toBeUndefined();
      expect(job.salarySource).toBeUndefined();
    });

    it('should clear salarySource when no salary data exists', () => {
      const job = new JobPostDto({
        id: '1', title: 'SWE', companyName: 'Co', jobUrl: 'https://example.com',
      });

      (service as any).postProcessSalary(
        job, new ScraperInputDto({ searchTerm: 'node' }),
      );

      expect(job.salarySource).toBeUndefined();
    });

    describe('Spec 1695 — postProcessCompensation wiring', () => {
      const GRAMMAR_ENV = 'EVER_JOBS_SALARY_GRAMMAR';
      const original = process.env[GRAMMAR_ENV];
      afterEach(() => {
        if (original === undefined) delete process.env[GRAMMAR_ENV];
        else process.env[GRAMMAR_ENV] = original;
      });

      function jobWith(fields: Partial<JobPostDto>): JobPostDto {
        return new JobPostDto({
          id: '1', title: 'SWE', companyName: 'Co', jobUrl: 'https://example.com', ...fields,
        });
      }

      it('keeps a max-only direct salary as direct data', () => {
        const job = jobWith({
          compensation: new CompensationDto({
            interval: CompensationInterval.YEARLY, maxAmount: 90000, currency: 'USD',
          }),
        });
        (service as any).postProcessSalary(job, new ScraperInputDto({ searchTerm: 'node' }));
        expect(job.salarySource).toBe(SalarySource.DIRECT_DATA);
        expect(job.compensation!.maxAmount).toBe(90000);
      });

      it('annualises a min-only hourly direct salary without mutating the scraper object', () => {
        const direct = new CompensationDto({
          interval: CompensationInterval.HOURLY, minAmount: 25, currency: 'USD',
        });
        const job = jobWith({ compensation: direct });
        (service as any).postProcessSalary(
          job, new ScraperInputDto({ searchTerm: 'node', enforceAnnualSalary: true }),
        );
        expect(job.compensation).toMatchObject({ interval: 'yearly', minAmount: 52000 });
        expect(direct).toMatchObject({ interval: 'hourly', minAmount: 25 });
        expect(job.salarySource).toBe(SalarySource.DIRECT_DATA);
      });

      it('lets the description replace a compensation that carries no amount', () => {
        const job = jobWith({
          compensation: new CompensationDto({ currency: 'USD' }),
          description: 'Base: $53,000.00/yr - $65,000.00/yr',
        });
        (service as any).postProcessSalary(
          job, new ScraperInputDto({ searchTerm: 'node', country: Country.USA }),
        );
        expect(job.salarySource).toBe(SalarySource.DESCRIPTION);
        expect(job.compensation).toMatchObject({ interval: 'yearly', minAmount: 53000, maxAmount: 65000 });
      });

      it('reads an upper-only description figure', () => {
        const job = jobWith({ description: 'Compensation: up to $90,000 annually' });
        (service as any).postProcessSalary(job, new ScraperInputDto({ searchTerm: 'node' }));
        expect(job.salarySource).toBe(SalarySource.DESCRIPTION);
        expect(job.compensation).toMatchObject({ interval: 'yearly', maxAmount: 90000 });
      });

      it('EVER_JOBS_SALARY_GRAMMAR=legacy restores the earlier rules', () => {
        process.env[GRAMMAR_ENV] = 'legacy';
        const monthly = jobWith({
          compensation: new CompensationDto({
            interval: CompensationInterval.MONTHLY, maxAmount: 4000, currency: 'USD',
          }),
        });
        (service as any).postProcessSalary(
          monthly, new ScraperInputDto({ searchTerm: 'node', enforceAnnualSalary: true }),
        );
        // Legacy: a single bound is not annualised and a max-only source is cleared.
        expect(monthly.compensation).toMatchObject({ interval: 'monthly', maxAmount: 4000 });
        expect(monthly.salarySource).toBeUndefined();

        const currencyOnly = jobWith({
          compensation: new CompensationDto({ currency: 'USD' }),
          description: 'Salary range: $120,000 - $180,000 per year',
        });
        (service as any).postProcessSalary(
          currencyOnly, new ScraperInputDto({ searchTerm: 'node', country: Country.USA }),
        );
        // Legacy: any compensation object blocks the description fallback.
        expect(currencyOnly.compensation!.minAmount).toBeUndefined();
        expect(currencyOnly.salarySource).toBeUndefined();
      });
    });
  });

  describe('searchJobsWithDiagnostics — per-source reason (Spec 5082)', () => {
    /** A scraper that resolves with zero jobs and optional plugin diagnostics. */
    function emptyScraper(diagnostics?: {
      reason: string;
      detail?: string;
    }): IScraper {
      return {
        scrape: jest
          .fn()
          .mockResolvedValue(new JobResponseDto([], diagnostics as never)),
      };
    }

    it('marks a source with jobs `ok`, a bare-empty source `empty`', async () => {
      const service = createService([
        [Site.LINKEDIN, makeScraper([{ title: 'LI job' }])],
        [Site.INDEED, emptyScraper()],
      ]);
      const input = new ScraperInputDto({
        searchTerm: 'node',
        siteType: [Site.LINKEDIN, Site.INDEED],
      });
      const { jobs, perSource } = await service.searchJobsWithDiagnostics(input);
      expect(jobs.length).toBe(1);
      const bySite = Object.fromEntries(perSource.map((s) => [s.site, s.reason]));
      expect(bySite[Site.LINKEDIN]).toBe('ok');
      expect(bySite[Site.INDEED]).toBe('empty');
    });

    it('propagates a plugin-supplied reason (browser_unavailable) verbatim', async () => {
      const service = createService([
        [
          Site.LINKEDIN,
          emptyScraper({ reason: 'browser_unavailable', detail: 'no chromium' }),
        ],
      ]);
      const input = new ScraperInputDto({ siteType: [Site.LINKEDIN] });
      const { perSource } = await service.searchJobsWithDiagnostics(input);
      expect(perSource[0].reason).toBe('browser_unavailable');
      expect(perSource[0].detail).toBe('no chromium');
    });

    it('classifies a thrown (rejected) source from its error message', async () => {
      const service = createService([
        [Site.LINKEDIN, failingScraper('connect ECONNREFUSED 1.2.3.4:443')],
      ]);
      const input = new ScraperInputDto({ siteType: [Site.LINKEDIN] });
      const { perSource } = await service.searchJobsWithDiagnostics(input);
      expect(perSource[0].reason).toBe('fetch_error');
      expect(perSource[0].count).toBe(0);
    });

    /**
     * "We deliberately stopped calling this source" is a distinct operational
     * state from "something failed and we can't categorize it" — the breaker is
     * already separated in the metrics and logs, so the diagnostics must not
     * collapse it back to `unknown`.
     */
    it('reports a breaker short-circuit as `circuit_open`, not `unknown`', async () => {
      const openBreaker: IScraper = {
        scrape: jest.fn().mockRejectedValue(
          Object.assign(new Error(`Circuit open for site ${Site.LINKEDIN}`), {
            code: ERR_SOURCE_CIRCUIT_OPEN,
          }),
        ),
      };
      const service = createService([[Site.LINKEDIN, openBreaker]]);
      const input = new ScraperInputDto({ siteType: [Site.LINKEDIN] });

      const { perSource } = await service.searchJobsWithDiagnostics(input);

      expect(perSource[0].reason).toBe('circuit_open');
      expect(perSource[0].count).toBe(0);
      expect(perSource[0].detail).toContain(Site.LINKEDIN);
    });
  });
  /**
   * These are the only assertions in the repo that would fail if the plugin
   * diagnostics contract regressed. 1,505 generated specs assert `result.jobs`
   * only, so they stay green whatever a plugin reports - a green suite is not
   * evidence this works.
   */
  describe('diagnostics contract (Spec 1680)', () => {
    /** A scraper that resolves with jobs and/or a diagnostic, never throwing. */
    function reporting(jobs: Partial<JobPostDto>[], diagnostics?: ScrapeDiagnostics): IScraper {
      return {
        scrape: jest.fn().mockResolvedValue(
          new JobResponseDto(jobs.map((j) => new JobPostDto(j as JobPostDto)), diagnostics),
        ),
      };
    }

    it('propagates a plugin-reported reason instead of flattening it to empty', async () => {
      const service = createService([
        [Site.LINKEDIN, reporting([], new ScrapeDiagnostics('blocked', 'HTTP 403'))],
      ]);

      const { perSource } = await service.searchJobsWithDiagnostics(
        new ScraperInputDto({ siteType: [Site.LINKEDIN] }),
      );

      expect(perSource[0].reason).toBe('blocked');
      expect(perSource[0].detail).toBe('HTTP 403');
    });

    it('reports jobs-plus-a-diagnostic as partial, not ok', async () => {
      const service = createService([
        [Site.LINKEDIN, reporting([{ title: 'One' }], new ScrapeDiagnostics('fetch_error', 'page 2 failed'))],
      ]);

      const { perSource } = await service.searchJobsWithDiagnostics(
        new ScraperInputDto({ siteType: [Site.LINKEDIN] }),
      );

      expect(perSource[0].reason).toBe('partial');
      expect(perSource[0].count).toBe(1);
      expect(perSource[0].detail).toBe('page 2 failed');
    });

    it('still reports a clean non-empty scrape as ok', async () => {
      const service = createService([[Site.LINKEDIN, reporting([{ title: 'One' }])]]);

      const { perSource } = await service.searchJobsWithDiagnostics(
        new ScraperInputDto({ siteType: [Site.LINKEDIN] }),
      );

      expect(perSource[0].reason).toBe('ok');
    });

    it('still reports a clean zero-job scrape as empty', async () => {
      const service = createService([[Site.LINKEDIN, reporting([])]]);

      const { perSource } = await service.searchJobsWithDiagnostics(
        new ScraperInputDto({ siteType: [Site.LINKEDIN] }),
      );

      expect(perSource[0].reason).toBe('empty');
    });

    /**
     * A swallowing plugin resolves normally, so a flat `status: 'success'`
     * counted a fully-failed scrape as a success and every dashboard built on
     * this counter was wrong.
     */
    it('derives the prometheus status from the diagnostic, not from settling', async () => {
      const service = createService([
        [Site.LINKEDIN, reporting([], new ScrapeDiagnostics('blocked', 'HTTP 403'))],
      ]);

      await service.searchJobsWithDiagnostics(new ScraperInputDto({ siteType: [Site.LINKEDIN] }));

      expect((service as any).metrics.scraperRequestsTotal.inc).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'blocked' }),
      );
    });

    it('labels a partial scrape as partial in prometheus', async () => {
      const service = createService([
        [Site.LINKEDIN, reporting([{ title: 'One' }], new ScrapeDiagnostics('fetch_error', 'x'))],
      ]);

      await service.searchJobsWithDiagnostics(new ScraperInputDto({ siteType: [Site.LINKEDIN] }));

      expect((service as any).metrics.scraperRequestsTotal.inc).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'partial' }),
      );
    });

    it('keeps status=success when a plugin reports nothing', async () => {
      const service = createService([[Site.LINKEDIN, reporting([{ title: 'One' }])]]);

      await service.searchJobsWithDiagnostics(new ScraperInputDto({ siteType: [Site.LINKEDIN] }));

      expect((service as any).metrics.scraperRequestsTotal.inc).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'success' }),
      );
    });

    describe('raw HTTP capture — Spec 5161', () => {
      const rawEntry = (url: string): RawHttpEntry => ({
        seq: 0,
        attempt: 0,
        method: 'GET',
        url,
        status: 200,
        elapsed_ms: 5,
        body_bytes: 3,
        truncated: false,
        body: 'ok',
      });

      /** A scraper that records through whatever sink is in context. */
      function capturingScraper(
        jobs: Partial<JobPostDto>[] = [],
        urls: string[] = ['https://acme.example.com/jobs'],
      ): IScraper {
        return {
          scrape: jest.fn().mockImplementation(async () => {
            const sink = getRawCapture();
            urls.forEach((u, i) => sink?.entries.push({ ...rawEntry(u), seq: i }));
            return new JobResponseDto(
              jobs.map(
                (j) =>
                  new JobPostDto({
                    id: j.id ?? 'job-1',
                    title: j.title ?? 'Engineer',
                    companyName: 'Acme',
                    jobUrl: 'https://acme.example.com/j/1',
                  }),
              ),
            );
          }),
        };
      }

      const oneSource = new ScraperInputDto({ siteType: [Site.LINKEDIN] });

      /** The operator has `EVER_JOBS_INCLUDE_RAW_ENABLED=true` (fork-sync hardening). */
      const createCaptureService = (entries: Parameters<typeof createService>[0]) =>
        createService(entries, { rawCaptureEnabled: true });

      it('400s when the request resolves to zero sources', async () => {
        const service = createCaptureService([[Site.LINKEDIN, capturingScraper()]]);
        // A domain that resolves to nothing leaves selectedScrapers empty.
        await expect(
          service.searchJobsWithDiagnostics(
            new ScraperInputDto({ companyDomain: ['nope.invalid'] }),
            { captureRaw: true },
          ),
        ).rejects.toThrow(BadRequestException);
      });

      it('400s when the request resolves to more than one source', async () => {
        const service = createCaptureService([
          [Site.LINKEDIN, capturingScraper()],
          [Site.INDEED, capturingScraper()],
        ]);
        await expect(
          service.searchJobsWithDiagnostics(
            new ScraperInputDto({ siteType: [Site.LINKEDIN, Site.INDEED] }),
            { captureRaw: true },
          ),
        ).rejects.toThrow('include_raw requires exactly one source; got 2');
      });

      it('returns captured entries under the source site key', async () => {
        const service = createCaptureService([[Site.LINKEDIN, capturingScraper([{ title: 'X' }])]]);
        const result = await service.searchJobsWithDiagnostics(oneSource, {
          captureRaw: true,
        });
        expect(result.rawBySource[Site.LINKEDIN]).toHaveLength(1);
        expect(result.rawBySource[Site.LINKEDIN][0].url).toBe(
          'https://acme.example.com/jobs',
        );
      });

      it('returns an empty rawBySource when captureRaw is not set', async () => {
        const service = createCaptureService([[Site.LINKEDIN, capturingScraper()]]);
        const result = await service.searchJobsWithDiagnostics(oneSource);
        expect(result.rawBySource).toEqual({});
      });

      it('surfaces captured entries even when the scrape throws', async () => {
        const failing: IScraper = {
          scrape: jest.fn().mockImplementation(async () => {
            getRawCapture()?.entries.push(rawEntry('https://acme.example.com/jobs'));
            throw new Error('boom');
          }),
        };
        const service = createCaptureService([[Site.LINKEDIN, failing]]);
        const result = await service.searchJobsWithDiagnostics(oneSource, {
          captureRaw: true,
        });
        expect(result.rawBySource[Site.LINKEDIN]).toHaveLength(1);
        expect(result.perSource[0].site).toBe(Site.LINKEDIN);
      });

      it('lands a delegated ATS scrape under the company source key', async () => {
        // A thin company plugin calls registry.getScraper(Site.ASHBY).scrape()
        // inside its own scrape; the capture context must follow the delegate.
        const ashby: IScraper = {
          scrape: jest.fn().mockImplementation(async () => {
            getRawCapture()?.entries.push(rawEntry('https://api.ashbyhq.com/jobs'));
            return new JobResponseDto([]);
          }),
        };
        let registryRef: { getScraper: (s: Site) => IScraper | undefined };
        const company: IScraper = {
          scrape: jest.fn().mockImplementation(async (input: ScraperInputDto) => {
            const inner = registryRef.getScraper(Site.ASHBY);
            return inner!.scrape(input);
          }),
        };
        const service = createCaptureService([
          [Site.AMAZON, company],
          [Site.ASHBY, ashby, true],
        ]);
        registryRef = (service as unknown as { registry: typeof registryRef }).registry;

        const result = await service.searchJobsWithDiagnostics(
          new ScraperInputDto({ siteType: [Site.AMAZON] }),
          { captureRaw: true },
        );
        expect(Object.keys(result.rawBySource)).toEqual([Site.AMAZON]);
        expect(result.rawBySource[Site.AMAZON][0].url).toContain('ashbyhq');
      });

      it('gives diagnostic-only selectors no key in rawBySource', async () => {
        const service = createCaptureService([[Site.LINKEDIN, capturingScraper()]]);
        const result = await service.searchJobsWithDiagnostics(
          new ScraperInputDto({
            siteType: [Site.LINKEDIN],
            companyDomain: ['nope.invalid'],
          }),
          { captureRaw: true },
        );
        expect(Object.keys(result.rawBySource)).toEqual([Site.LINKEDIN]);
      });

      it('is refused with 403 while the operator switch is off (fork-sync hardening)', async () => {
        const scraper = capturingScraper();
        const service = createService([[Site.LINKEDIN, scraper]]);
        await expect(
          service.searchJobsWithDiagnostics(oneSource, { captureRaw: true }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(scraper.scrape).not.toHaveBeenCalled();
      });

      describe('caller-chosen fetch target (fork-sync hardening)', () => {
        // An obvious fake standing in for content only the server could read.
        const SECRET = 'FAKE_SECRET_123456';

        /** One capture entry carrying both bodies and every metadata field. */
        function fullEntryScraper(): IScraper {
          return {
            scrape: jest.fn().mockImplementation(async () => {
              getRawCapture()?.entries.push({
                seq: 0,
                attempt: 1,
                method: 'POST',
                url: 'https://target.example.test/page',
                final_url: 'https://target.example.test/page/final',
                status: 500,
                error: 'Request failed with status code 500',
                elapsed_ms: 42,
                content_type: 'text/html',
                request_body: { query: SECRET },
                body: `<html>${SECRET}</html>`,
                body_bytes: 1234,
                truncated: false,
              });
              return new JobResponseDto([]);
            }),
          };
        }

        const search = (fields: Partial<ScraperInputDto>) =>
          createCaptureService([[Site.LINKEDIN, fullEntryScraper()]]).searchJobsWithDiagnostics(
            new ScraperInputDto({ siteType: [Site.LINKEDIN], ...fields }),
            { captureRaw: true },
          );

        it('keeps only metadata when the request carries a companyUrl', async () => {
          const result = await search({ companyUrl: 'https://target.example.test/page' });

          expect(result.rawBySource[Site.LINKEDIN]).toEqual([
            {
              seq: 0,
              attempt: 1,
              method: 'POST',
              url: 'https://target.example.test/page',
              final_url: 'https://target.example.test/page/final',
              status: 500,
              error: 'Request failed with status code 500',
              elapsed_ms: 42,
              content_type: 'text/html',
              body_bytes: 1234,
              truncated: false,
              body_withheld: RAW_BODY_WITHHELD_CALLER_URL,
            },
          ]);
          expect(JSON.stringify(result.rawBySource)).not.toContain(SECRET);
        });

        it.each([
          ['a dotted host', 'target.example.test'],
          ['a host with a path', 'target.example.test/x?'],
          ['userinfo', 'tenant@target.example.test'],
          ['a fragment', 'target#'],
        ])('keeps only metadata for a companySlug with %s', async (_label, companySlug) => {
          const result = await search({ companySlug });
          const [entry] = result.rawBySource[Site.LINKEDIN];
          expect(entry).not.toHaveProperty('body');
          expect(entry).not.toHaveProperty('request_body');
          expect(entry).toMatchObject({ status: 500, body_bytes: 1234 });
          expect(JSON.stringify(result.rawBySource)).not.toContain(SECRET);
        });

        it.each([
          ['no caller target', {}],
          ['a plain tenant slug', { companySlug: 'acme-corp' }],
          ['a Workday compound slug', { companySlug: 'acme:5:External' }],
          ['a blank companyUrl', { companyUrl: '   ' }],
        ])('keeps bodies with %s', async (_label, fields) => {
          const result = await search(fields as Partial<ScraperInputDto>);
          const [entry] = result.rawBySource[Site.LINKEDIN];
          expect(entry.body).toBe(`<html>${SECRET}</html>`);
          expect(entry.request_body).toEqual({ query: SECRET });
          expect(entry).not.toHaveProperty('body_withheld');
        });
      });

      describe('credential scrub (fork-sync hardening, finding 5)', () => {
        // Obvious fakes standing in for the operator's third-party credentials.
        const FAKE_ENV = {
          JOOBLE_API_KEY: 'FAKE-JOOBLE-KEY-0000-1111',
          ADZUNA_APP_ID: 'FAKEID01',
          ADZUNA_APP_KEY: 'FAKE_ADZUNA_KEY_123456',
          PERSONIO_CLIENT_ID: 'FAKE_PERSONIO_CLIENT_ID',
          PERSONIO_CLIENT_SECRET: 'FAKE_PERSONIO_SECRET_123456',
        };
        const ISSUED_TOKEN = 'FAKE_ISSUED_TOKEN_424242';
        const CALLER_KEY = 'FAKE_CALLER_SUPPLIED_KEY_5555';
        const saved: Record<string, string | undefined> = {};

        beforeAll(() => {
          for (const [name, value] of Object.entries(FAKE_ENV)) {
            saved[name] = process.env[name];
            process.env[name] = value;
          }
        });
        afterAll(() => {
          for (const name of Object.keys(FAKE_ENV)) {
            if (saved[name] === undefined) delete process.env[name];
            else process.env[name] = saved[name];
          }
        });

        /** What the Jooble, Adzuna and Personio plugins put in a capture. */
        function keyedSourceScraper(): IScraper {
          return {
            scrape: jest.fn().mockImplementation(async () => {
              const sink = getRawCapture();
              sink?.entries.push(
                {
                  seq: 0, attempt: 0, method: 'POST',
                  url: `https://jooble.org/api/${FAKE_ENV.JOOBLE_API_KEY}`,
                  status: 200, elapsed_ms: 3, body_bytes: 2, truncated: false, body: { jobs: [] },
                },
                {
                  seq: 1, attempt: 0, method: 'GET',
                  url: 'https://api.adzuna.com/v1/api/jobs/gb/search/1',
                  final_url:
                    'https://api.adzuna.com/v1/api/jobs/gb/search/1' +
                    `?app_id=${FAKE_ENV.ADZUNA_APP_ID}&app_key=${FAKE_ENV.ADZUNA_APP_KEY}&what=x`,
                  status: 401, elapsed_ms: 3, body_bytes: 2, truncated: false,
                  error: `GET https://api.adzuna.com/v1/x?app_key=${FAKE_ENV.ADZUNA_APP_KEY} failed`,
                },
                {
                  seq: 2, attempt: 0, method: 'POST',
                  url: 'https://api.personio.de/v1/auth',
                  status: 200, elapsed_ms: 3, body_bytes: 2, truncated: false,
                  request_body: {
                    client_id: FAKE_ENV.PERSONIO_CLIENT_ID,
                    client_secret: FAKE_ENV.PERSONIO_CLIENT_SECRET,
                  },
                  body: { success: true, data: { token: ISSUED_TOKEN } },
                },
                {
                  seq: 3, attempt: 0, method: 'GET',
                  url: `https://partner.example.test/feed?apikey=${CALLER_KEY}`,
                  status: 200, elapsed_ms: 3, body_bytes: 2, truncated: false,
                  body: `<echo>${CALLER_KEY}</echo>`,
                },
              );
              return new JobResponseDto([]);
            }),
          };
        }

        const leaked = (raw: unknown): string[] => {
          const serialized = JSON.stringify(raw);
          return [...Object.values(FAKE_ENV), ISSUED_TOKEN, CALLER_KEY].filter((value) =>
            serialized.includes(value),
          );
        };

        it('returns full entries with no server or caller credential in any field', async () => {
          const result = await createCaptureService([
            [Site.LINKEDIN, keyedSourceScraper()],
          ]).searchJobsWithDiagnostics(
            new ScraperInputDto({
              siteType: [Site.LINKEDIN],
              auth: { jooble: { apiKey: CALLER_KEY } } as never,
            }),
            { captureRaw: true },
          );
          const entries = result.rawBySource[Site.LINKEDIN];
          expect(entries).toHaveLength(4);
          expect(leaked(result.rawBySource)).toEqual([]);
          expect(entries[0].url).toBe('https://jooble.org/api/REDACTED');
          expect(entries[1].final_url).toContain('app_id=REDACTED&app_key=REDACTED&what=x');
          expect(entries[2].request_body).toEqual({
            client_id: 'REDACTED',
            client_secret: 'REDACTED',
          });
          expect(entries[2].body).toEqual({ success: true, data: { token: 'REDACTED' } });
          // Structure and non-credential fields survive.
          expect(entries[0].body).toEqual({ jobs: [] });
          expect(entries.map((e) => e.status)).toEqual([200, 401, 200, 200]);
        });

        it('scrubs url, final_url and error on the metadata-only form too', async () => {
          const result = await createCaptureService([
            [Site.LINKEDIN, keyedSourceScraper()],
          ]).searchJobsWithDiagnostics(
            new ScraperInputDto({
              siteType: [Site.LINKEDIN],
              companyUrl: 'https://target.example.test/page',
            }),
            { captureRaw: true },
          );
          const entries = result.rawBySource[Site.LINKEDIN];
          expect(entries.every((e) => (e as { body_withheld?: string }).body_withheld)).toBe(true);
          expect(leaked(result.rawBySource)).toEqual([]);
          expect(entries[0].url).toBe('https://jooble.org/api/REDACTED');
          expect(entries[1].final_url).not.toContain(FAKE_ENV.ADZUNA_APP_KEY);
          expect(entries[1].error).not.toContain(FAKE_ENV.ADZUNA_APP_KEY);
        });
      });
    });
  });
});

describe('toMetadataOnlyRawEntry (Spec 5161, fork-sync hardening)', () => {
  const base: RawHttpEntry = {
    seq: 3,
    attempt: 0,
    method: 'GET',
    url: 'https://target.example.test/a',
    status: 200,
    elapsed_ms: 7,
    body_bytes: 10,
    truncated: true,
    body: 'FAKE_SECRET_123456',
    request_body: { q: 'FAKE_SECRET_123456' },
  };

  it('is an allow-list: a field it does not know is dropped too', () => {
    const extended = { ...base, response_headers: { 'set-cookie': 'FAKE_SECRET_123456' } };
    const meta = toMetadataOnlyRawEntry(extended as RawHttpEntry);
    expect(JSON.stringify(meta)).not.toContain('FAKE_SECRET_123456');
    expect(meta).toEqual({
      seq: 3,
      attempt: 0,
      method: 'GET',
      url: 'https://target.example.test/a',
      status: 200,
      elapsed_ms: 7,
      body_bytes: 10,
      truncated: true,
      body_withheld: RAW_BODY_WITHHELD_CALLER_URL,
    });
  });

  it('caps the error text', () => {
    const meta = toMetadataOnlyRawEntry({ ...base, error: 'x'.repeat(5_000) });
    expect(meta.error).toHaveLength(300);
  });

  it('keeps the capture layer bodies_withheld reason next to body_withheld (round 3)', () => {
    const meta = toMetadataOnlyRawEntry({
      ...base,
      method: 'POST',
      url: 'https://api.personio.de/v1/auth',
      bodies_withheld: 'auth_endpoint',
    });
    expect(meta).toMatchObject({ bodies_withheld: 'auth_endpoint', body_withheld: RAW_BODY_WITHHELD_CALLER_URL });
    expect(meta).not.toHaveProperty('body');
    expect(meta).not.toHaveProperty('request_body');
  });

  it('leaves the input entry untouched', () => {
    const entry = { ...base };
    toMetadataOnlyRawEntry(entry);
    expect(entry.body).toBe('FAKE_SECRET_123456');
  });
});
