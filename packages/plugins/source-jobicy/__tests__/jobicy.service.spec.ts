import 'reflect-metadata';

const mockGet = jest.fn();

jest.mock('@ever-jobs/common', () => ({
  ...(jest.requireActual('@ever-jobs/common') as object),
  createHttpClient: () => ({ get: mockGet, setHeaders: jest.fn() }),
}));

import { Logger } from '@nestjs/common';
import { CompensationInterval, DescriptionFormat, ScraperInputDto, Site } from '@ever-jobs/models';
import { JOBICY_API_URL } from '../src/jobicy.constants';
import { JobicyService, jobicyGeo } from '../src/jobicy.service';

const sampleJob = {
  id: 123456,
  url: 'https://jobicy.com/jobs/123456-senior-backend-engineer',
  jobSlug: '123456-senior-backend-engineer',
  jobTitle: 'Senior Backend Engineer',
  companyName: 'Acme',
  companyLogo: 'https://jobicy.com/data/server-nyc0409/galaxy/mercury/2026/11/acme.png',
  jobIndustry: ['Software Engineering', 'DevOps'],
  jobType: ['full-time'],
  jobGeo: 'Germany',
  jobLevel: 'Senior',
  jobExcerpt: 'Build APIs.',
  jobDescription: '<p>Build APIs. Write to <a href="mailto:jobs@acme.example">jobs@acme.example</a>.</p>',
  pubDate: '2026-11-28 09:15:00',
  annualSalaryMin: 90000,
  annualSalaryMax: 120000,
  salaryCurrency: 'EUR',
};

/** The query params of the one Jobicy request the scrape made. */
const sentParams = (): Record<string, string | number> => {
  expect(mockGet).toHaveBeenCalledTimes(1);
  const [url, config] = mockGet.mock.calls[0];
  expect(url).toBe(JOBICY_API_URL);
  return config.params;
};

/**
 * T-2981 — the Jobicy API takes only its own `geo` slugs (`usa`, `germany`,
 * `anywhere`, ...): `geo=New York` and `geo=london` answer HTTP 400
 * "Invalid 'geo' value". The plugin sent `input.location` as `geo` verbatim, so
 * every search with a city or free-text location got 0 Jobicy jobs and a
 * `bad_input` diagnostic. It now sends a slug only when the location (or its
 * last comma-separated part) names one, and leaves `geo` out otherwise.
 */
describe('JobicyService geo parameter (T-2981)', () => {
  const scrape = (location?: string) =>
    new JobicyService().scrape(new ScraperInputDto({ searchTerm: 'engineer', location }));

  beforeEach(() => {
    jest.clearAllMocks();
    mockGet.mockResolvedValue({ data: { jobs: [sampleJob] } });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("sends no geo for a city ('New York') and still returns the jobs", async () => {
    const result = await scrape('New York');

    const params = sentParams();
    expect(params).not.toHaveProperty('geo');
    expect(params).toEqual({ count: expect.any(Number), tag: 'engineer' });
    expect(result.jobs).toHaveLength(1);
  });

  it('logs a dropped location at debug level', async () => {
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

    await scrape('New York');

    expect(debug).toHaveBeenCalledWith(expect.stringContaining('New York'));
  });

  it("sends geo 'germany' for 'Germany'", async () => {
    await scrape('Germany');

    expect(sentParams().geo).toBe('germany');
  });

  it("sends geo 'germany' for 'Berlin, Germany'", async () => {
    await scrape('Berlin, Germany');

    expect(sentParams().geo).toBe('germany');
  });

  it("sends geo 'usa' for 'United States'", async () => {
    await scrape('United States');

    expect(sentParams().geo).toBe('usa');
  });

  it('sends no geo without a location', async () => {
    await scrape();

    const params = sentParams();
    expect(params).not.toHaveProperty('geo');
    expect(params).toEqual({ count: expect.any(Number), tag: 'engineer' });
  });

  // Jobicy reads geo=remote as no filter, but geo=anywhere keeps only jobs open
  // worldwide: 'Remote' must not narrow the search to 'anywhere'.
  it("sends no geo for 'Remote' so it still searches every job", async () => {
    await scrape('Remote');

    const params = sentParams();
    expect(params).not.toHaveProperty('geo');
    expect(params).toEqual({ count: expect.any(Number), tag: 'engineer' });
  });
});

describe('jobicyGeo (T-2981)', () => {
  it.each([
    ['germany', 'germany'],
    ['  GERMANY  ', 'germany'],
    ['Hong Kong', 'hong-kong'],
    ['hong-kong', 'hong-kong'],
    ['Costa  Rica', 'costa-rica'],
    ['USA', 'usa'],
    ['US', 'usa'],
    ['America', 'usa'],
    ['United Kingdom', 'uk'],
    ['Great Britain', 'uk'],
    ['England', 'uk'],
    ['Worldwide', 'anywhere'],
    ['EMEA', 'emea'],
    ['Austin, TX, US', 'usa'],
    ['Remote, US', 'usa'],
    ['London, United Kingdom', 'uk'],
    ['Lisbon,Portugal', 'portugal'],
  ])('maps %p to %p', (location, slug) => {
    expect(jobicyGeo(location)).toBe(slug);
  });

  it.each([
    ['New York'],
    ['london'],
    ['New York, NY'],
    ['Berlin, '],
    ['Remote'],
    ['remote'],
    [''],
    ['   '],
    ['constructor'],
    ['toString'],
  ])('gives no slug for %p', (location) => {
    expect(jobicyGeo(location)).toBeUndefined();
  });

  it('gives no slug for a missing location', () => {
    expect(jobicyGeo(undefined)).toBeUndefined();
    expect(jobicyGeo(null)).toBeUndefined();
  });
});

describe('JobicyService job mapping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('maps a Jobicy job to a JobPostDto', async () => {
    mockGet.mockResolvedValue({ data: { jobs: [sampleJob] } });

    const result = await new JobicyService().scrape(
      new ScraperInputDto({ searchTerm: 'engineer', descriptionFormat: DescriptionFormat.PLAIN }),
    );

    expect(result.jobs).toHaveLength(1);
    const job = result.jobs[0];
    expect(job).toMatchObject({
      id: 'jobicy-123456',
      title: 'Senior Backend Engineer',
      companyName: 'Acme',
      companyLogo: sampleJob.companyLogo,
      jobUrl: sampleJob.url,
      datePosted: '2026-11-28',
      isRemote: true,
      jobLevel: 'Senior',
      companyIndustry: 'Software Engineering, DevOps',
      site: Site.JOBICY,
    });
    expect(job.compensation).toMatchObject({
      interval: CompensationInterval.YEARLY,
      minAmount: 90000,
      maxAmount: 120000,
      currency: 'EUR',
    });
    expect(job.description).toContain('Build APIs.');
    expect(job.description).not.toContain('<p>');
    expect(job.emails).toEqual(['jobs@acme.example']);
  });
});
