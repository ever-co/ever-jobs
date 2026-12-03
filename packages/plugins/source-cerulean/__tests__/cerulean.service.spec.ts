import { createHttpClient } from '@ever-jobs/common';
import { JobType, ScraperInputDto, Site } from '@ever-jobs/models';
import { CeruleanService } from '@ever-jobs/source-cerulean';

jest.mock('@ever-jobs/common', () => ({
  ...jest.requireActual('@ever-jobs/common'),
  createHttpClient: jest.fn(),
}));

const searchUrl = 'https://ceruleanjobs.com/api/search';
const listing = (slug: string) => ({
  slug, title: 'Watchmaker', brand: { name: 'Example House' },
  url: 'https://ceruleanjobs.com/jobs/' + slug + '/',
  city: 'Geneva', region: 'Geneva', country: 'Switzerland', employmentType: 'full-time',
});
const page = (results: unknown[], hasMore = false) => ({ data: { results, hasMore } });

describe('CeruleanService', () => {
  const get = jest.fn();
  const service = new CeruleanService();

  beforeEach(() => {
    get.mockReset();
    jest.mocked(createHttpClient).mockReturnValue({ get } as unknown as ReturnType<typeof createHttpClient>);
  });

  it('passes supported filters and keeps the original URL, posting time, location and attribution', async () => {
    const raw = { ...listing('watchmaker'), datePosted: '2025-04-05T08:30:15Z',
      description: 'Service watches.', seniorityLevel: 'senior', industry: 'watches-horology', department: 'production' };
    get.mockResolvedValueOnce(page([raw]));
    const { jobs } = await service.scrape(new ScraperInputDto({
      searchTerm: 'watchmaker', location: 'Switzerland', jobType: JobType.FULL_TIME, resultsWanted: 1, offset: 3,
    }));
    expect(get).toHaveBeenCalledWith(searchUrl, { params: {
      query: 'watchmaker', location: 'Switzerland', 'employment-type': 'full-time', limit: 1, offset: 3,
    } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      id: 'cerulean-watchmaker', title: 'Watchmaker', companyName: 'Example House', site: Site.CERULEAN,
      jobUrl: raw.url + '?utm_source=ever-jobs&utm_medium=feed&utm_campaign=jobs-feed', description: raw.description, jobLevel: 'senior', department: 'production',
      companyIndustry: 'watches-horology', jobType: [JobType.FULL_TIME], employmentType: 'full-time',
      location: { city: 'Geneva', state: 'Geneva', country: 'Switzerland' }, datePosted: '2025-04-05',
      datePostedAt: '2025-04-05T08:30:15.000Z', datePostedBasis: 'timestamp', datePostedPrecision: 'exact',
    });
    expect(jobs[0].jobUrlDirect).toBeUndefined();
    expect(jobs[0].isRemote).toBeUndefined();
  });

  it('tags only the listing link and preserves its other query parameters, fragment and identifier', async () => {
    const raw = listing('buyer');
    raw.url += '?locale=en&tag=a&tag=b&utm_source=old&utm_source=older#apply';
    get.mockResolvedValueOnce(page([raw]));
    const { jobs } = await service.scrape(new ScraperInputDto({ resultsWanted: 1 }));
    const link = new URL(jobs[0].jobUrl);
    expect(jobs[0].id).toBe('cerulean-buyer');
    expect(link.pathname).toBe('/jobs/buyer/');
    expect(link.searchParams.getAll('utm_source')).toEqual(['ever-jobs']);
    expect(link.searchParams.get('utm_medium')).toBe('feed');
    expect(link.searchParams.get('utm_campaign')).toBe('jobs-feed');
    expect(link.searchParams.get('locale')).toBe('en');
    expect(link.searchParams.getAll('tag')).toEqual(['a', 'b']);
    expect(link.hash).toBe('#apply');
  });

  it('lists globally by default and advances by raw rows across duplicates and malformed listings', async () => {
    get.mockResolvedValueOnce(page([listing('first'), null, { ...listing('bad'), url: 'https://example.org/jobs/1' }], true))
      .mockResolvedValueOnce(page([listing('first'), listing('second')], true))
      .mockResolvedValueOnce(page([listing('third')]));
    const { jobs } = await service.scrape(new ScraperInputDto({ resultsWanted: 3, offset: 8 }));
    expect(get.mock.calls.map(([, opts]) => opts.params.offset)).toEqual([8, 11, 13]);
    expect(get.mock.calls[0][1].params).toEqual({ query: undefined, location: undefined, 'employment-type': undefined, limit: 3, offset: 8 });
    expect(jobs.map(j => j.id)).toEqual(['cerulean-first', 'cerulean-second', 'cerulean-third']);
    expect(jobs[0].datePosted).toBeNull();
  });

  it('applies an exact recency cutoff across pages without reporting an undated listing', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2025-04-06T12:00:00Z'));
    try {
      get.mockResolvedValueOnce(page([listing('undated'), { ...listing('old'), datePosted: '2025-04-06T09:59:59Z' }], true))
        .mockResolvedValueOnce(page([{ ...listing('boundary'), datePosted: '2025-04-06T10:00:00Z' }]));
      const { jobs } = await service.scrape(new ScraperInputDto({ resultsWanted: 1, hoursOld: 2 }));
      expect(jobs.map(j => j.id)).toEqual(['cerulean-boundary']);
      expect(get.mock.calls.map(([, opts]) => [opts.params.limit, opts.params.offset])).toEqual([[48, 0], [48, 2]]);
    } finally {
      now.mockRestore();
    }
  });

  it.each([{ isRemote: true }, { easyApply: true }, { jobType: JobType.NIGHTS }, { offset: 10_001 }, { resultsWanted: 0 }])(
    'avoids requesting a page for an unsupported filter or range (%j)', async input => {
      expect((await service.scrape(new ScraperInputDto(input))).jobs).toEqual([]);
      expect(get).not.toHaveBeenCalled();
    },
  );

  it('stops at the maximum API offset and never repeats the final page', async () => {
    get.mockResolvedValue(page([listing('last')], true));
    expect((await service.scrape(new ScraperInputDto({ resultsWanted: 100, offset: 10_000 }))).jobs).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][1].params.limit).toBe(48);
  });

  it('bounds the page count even if the API keeps repeating a listing', async () => {
    get.mockResolvedValue(page([listing('repeated')], true));
    expect((await service.scrape(new ScraperInputDto({ resultsWanted: 2 }))).jobs).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(25);
  });

  it('reports a malformed response separately from an empty search', async () => {
    get.mockResolvedValueOnce({ data: {} }).mockResolvedValueOnce(page([]));
    expect((await service.scrape(new ScraperInputDto())).diagnostics?.reason).toBe('fetch_error');
    expect((await service.scrape(new ScraperInputDto())).diagnostics).toBeUndefined();
  });

  it('retains earlier jobs with a partial diagnostic when a later request times out', async () => {
    get.mockResolvedValueOnce(page([listing('first')], true)).mockRejectedValueOnce(new Error('timeout'));
    const { jobs, diagnostics } = await service.scrape(new ScraperInputDto());
    expect(jobs.map(j => j.id)).toEqual(['cerulean-first']);
    expect(diagnostics).toMatchObject({ reason: 'partial', detail: expect.stringMatching(/timeout/i) });
  });
});
