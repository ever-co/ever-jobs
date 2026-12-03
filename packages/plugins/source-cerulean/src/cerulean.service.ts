import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { createHttpClient, postedFromTimestamp, postedTimeFields } from '@ever-jobs/common';
import {
  classifyScrapeError,
  getJobTypeFromString,
  IScraper,
  JobPostDto,
  JobResponseDto,
  JobType,
  LocationDto,
  ScrapeDiagnostics,
  ScraperInputDto,
  Site,
} from '@ever-jobs/models';
import { SourcePlugin } from '@ever-jobs/plugin';

const SEARCH_URL = 'https://ceruleanjobs.com/api/search';
const PAGE_SIZE = 48;
const MAX_OFFSET = 10_000;
const MAX_PAGES = 25;

const EMPLOYMENT_FILTERS: Partial<Record<JobType, string>> = {
  [JobType.FULL_TIME]: 'full-time',
  [JobType.PART_TIME]: 'part-time',
  [JobType.CONTRACT]: 'contract',
  [JobType.TEMPORARY]: 'temporary',
  [JobType.INTERNSHIP]: 'internship',
  [JobType.VOLUNTEER]: 'volunteer',
  [JobType.PER_DIEM]: 'per-diem',
  [JobType.OTHER]: 'other',
};

const pageSchema = z.object({ results: z.array(z.unknown()), hasMore: z.boolean() });
const listingSchema = z.object({
  slug: z.string().trim().min(1),
  title: z.string().trim().min(1),
  url: z.string().url().startsWith('https://ceruleanjobs.com/jobs/'),
  brand: z.object({ name: z.string(), logoUrl: z.string().nullish() }),
  description: z.string().nullish(),
  city: z.string().nullish(),
  region: z.string().nullish(),
  country: z.string().nullish(),
  datePosted: z.string().nullish(),
  employmentType: z.string().nullish(),
  seniorityLevel: z.string().nullish(),
  industry: z.string().nullish(),
  department: z.string().nullish(),
});

function mapListing(raw: z.infer<typeof listingSchema>, now: number, cutoff?: number): JobPostDto | null {
  const posted = postedFromTimestamp(raw.datePosted, now);
  if (cutoff !== undefined && (!posted.datePostedAt || Date.parse(posted.datePostedAt) < cutoff)) {
    return null;
  }

  const jobUrl = new URL(raw.url);
  jobUrl.searchParams.set('utm_source', 'ever-jobs');
  jobUrl.searchParams.set('utm_medium', 'feed');
  jobUrl.searchParams.set('utm_campaign', 'jobs-feed');
  const jobType = raw.employmentType && getJobTypeFromString(raw.employmentType);
  return new JobPostDto({
    id: 'cerulean-' + raw.slug,
    site: Site.CERULEAN,
    title: raw.title,
    companyName: raw.brand.name || null,
    companyLogo: raw.brand.logoUrl || null,
    jobUrl: jobUrl.href,
    description: raw.description || null,
    location: raw.city || raw.region || raw.country
      ? new LocationDto({ city: raw.city || null, state: raw.region || null, country: raw.country || null })
      : null,
    employmentType: raw.employmentType || null,
    jobType: jobType ? [jobType] : null,
    jobLevel: raw.seniorityLevel || null,
    companyIndustry: raw.industry || null,
    department: raw.department || null,
    ...postedTimeFields(posted),
  });
}

@SourcePlugin({
  site: Site.CERULEAN,
  name: 'Cerulean',
  category: 'niche',
  description: 'Jobs at luxury houses worldwide',
})
@Injectable()
export class CeruleanService implements IScraper {
  async scrape(input: ScraperInputDto): Promise<JobResponseDto> {
    const wanted = Math.trunc(input.resultsWanted ?? 15);
    let offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const employment = input.jobType && EMPLOYMENT_FILTERS[input.jobType];
    if (!Number.isFinite(wanted) || wanted <= 0 || !Number.isFinite(offset) || offset > MAX_OFFSET) {
      return new JobResponseDto();
    }
    if (input.isRemote || input.easyApply || (input.jobType && !employment)) {
      return new JobResponseDto();
    }

    const client = createHttpClient({
      proxies: input.proxies,
      caCert: input.caCert,
      timeout: input.requestTimeout,
    });
    const jobs: JobPostDto[] = [];
    const seen = new Set<string>();
    const now = Date.now();
    const cutoff = input.hoursOld == null ? undefined : now - input.hoursOld * 3_600_000;
    try {
      for (let page = 0; page < MAX_PAGES && offset <= MAX_OFFSET && jobs.length < wanted; page++) {
        const response = await client.get<unknown>(SEARCH_URL, {
          params: {
            query: input.searchTerm || undefined,
            location: input.location || undefined,
            'employment-type': employment,
            limit: cutoff === undefined ? Math.min(PAGE_SIZE, wanted - jobs.length) : PAGE_SIZE,
            offset,
          },
        });
        const { results, hasMore } = pageSchema.parse(response.data);
        for (const row of results) {
          const parsed = listingSchema.safeParse(row);
          if (!parsed.success || seen.has(parsed.data.slug)) continue;
          const job = mapListing(parsed.data, now, cutoff);
          if (!job) continue;
          seen.add(parsed.data.slug);
          jobs.push(job);
          if (jobs.length === wanted) break;
        }
        if (!hasMore || results.length === 0) break;
        offset += results.length;
      }
    } catch (error) {
      const failure = error instanceof z.ZodError
        ? new ScrapeDiagnostics('fetch_error', 'Cerulean returned an invalid search response')
        : classifyScrapeError(error);
      return new JobResponseDto(jobs, jobs.length ? new ScrapeDiagnostics('partial', failure.detail) : failure);
    }
    return new JobResponseDto(jobs);
  }
}
