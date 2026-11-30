import { SourcePlugin } from '@ever-jobs/plugin';

import { Injectable, Logger } from '@nestjs/common';
import {
  classifyScrapeError,
  IScraper,
  ScraperInputDto,
  JobResponseDto,
  JobPostDto,
  LocationDto,
  CompensationDto,
  CompensationInterval,
  Site,
  DescriptionFormat,
} from '@ever-jobs/models';
import { createHttpClient, extractEmails, htmlToPlainText, markdownConverter, parseLocationList, toDateOnly } from '@ever-jobs/common';
import { JOBICY_API_URL, JOBICY_GEO_ALIASES, JOBICY_GEO_SLUGS, JOBICY_HEADERS } from './jobicy.constants';
import { JobicyJob, JobicyApiResponse } from './jobicy.types';

/** One location part as a Jobicy geo slug, or undefined when Jobicy has none. */
function matchJobicyGeo(part: string): string | undefined {
  const key = part.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!key) return undefined;
  const slug = key.replace(/ /g, '-');
  if (JOBICY_GEO_SLUGS.has(slug)) return slug;
  return JOBICY_GEO_ALIASES.get(key);
}

/**
 * The Jobicy `geo` slug for a free-text location (T-2981), or undefined.
 *
 * Jobicy accepts only its own slugs (`JOBICY_GEO_SLUGS`) and answers any other
 * `geo` — a city such as `New York` — with HTTP 400. The whole location is tried
 * first (`Germany`, `Hong Kong`, `United States`), then its last comma-separated
 * part, the country (`Berlin, Germany` gives `germany`).
 */
export function jobicyGeo(location: string | null | undefined): string | undefined {
  if (!location) return undefined;
  const whole = matchJobicyGeo(location);
  if (whole) return whole;
  const parts = location.split(',');
  return parts.length > 1 ? matchJobicyGeo(parts[parts.length - 1]) : undefined;
}

@SourcePlugin({
  site: Site.JOBICY,
  name: 'Jobicy',
  category: 'remote',
})
@Injectable()
export class JobicyService implements IScraper {
  private readonly logger = new Logger(JobicyService.name);

  async scrape(input: ScraperInputDto): Promise<JobResponseDto> {
    const count = Math.min(input.resultsWanted ?? 50, 50);

    const client = createHttpClient({
      proxies: input.proxies,
      caCert: input.caCert,
      timeout: input.requestTimeout,
    });
    client.setHeaders(JOBICY_HEADERS);

    const params: Record<string, string | number> = {
      count,
    };

    if (input.location) {
      const geo = jobicyGeo(input.location);
      if (geo) {
        params.geo = geo;
      } else {
        this.logger.debug(`Jobicy has no geo for location "${input.location}"; searching without a location filter`);
      }
    }
    if (input.searchTerm) {
      params.tag = input.searchTerm;
    }

    this.logger.log(`Fetching Jobicy remote jobs (count=${count})`);

    try {
      const response = await client.get<JobicyApiResponse>(JOBICY_API_URL, {
        params,
      });

      const rawJobs = response.data?.jobs ?? [];
      this.logger.log(`Jobicy returned ${rawJobs.length} jobs`);

      const jobs: JobPostDto[] = [];

      for (const raw of rawJobs) {
        try {
          const job = this.mapJob(raw, input.descriptionFormat);
          if (job) jobs.push(job);
        } catch (err: any) {
          this.logger.warn(`Error mapping Jobicy job ${raw.id}: ${err.message}`);
        }
      }

      return new JobResponseDto(jobs);
    } catch (err: any) {
      this.logger.error(`Jobicy scrape error: ${err.message}`);
      return new JobResponseDto([], classifyScrapeError(err));
    }
  }

  private mapJob(raw: JobicyJob, descriptionFormat?: DescriptionFormat): JobPostDto | null {
    if (!raw.jobTitle || !raw.url) return null;

    // Process description (Jobicy returns HTML)
    let description: string | null = raw.jobDescription ?? null;
    if (description) {
      if (descriptionFormat === DescriptionFormat.PLAIN) {
        description = htmlToPlainText(description);
      } else if (descriptionFormat === DescriptionFormat.MARKDOWN) {
        description = markdownConverter(description) ?? description;
      }
    }

    // Build compensation
    let compensation: CompensationDto | null = null;
    const hasMin = raw.annualSalaryMin != null && raw.annualSalaryMin !== 0;
    const hasMax = raw.annualSalaryMax != null && raw.annualSalaryMax !== 0;
    if (hasMin || hasMax) {
      compensation = new CompensationDto({
        interval: CompensationInterval.YEARLY,
        minAmount: raw.annualSalaryMin ?? null,
        maxAmount: raw.annualSalaryMax ?? null,
        currency: raw.salaryCurrency ?? 'USD',
      });
    }

    // Build location
    const locationParsed = parseLocationList([raw.jobGeo ?? null]);
    const location = locationParsed.location;

    // Parse date
    let datePosted: string | null = null;
    if (raw.pubDate) {
      try {
        datePosted = toDateOnly(raw.pubDate);
      } catch {
        datePosted = raw.pubDate;
      }
    }

    return new JobPostDto({
      id: `jobicy-${raw.id}`,
      title: raw.jobTitle,
      companyName: raw.companyName ?? null,
      companyLogo: raw.companyLogo ?? null,
      jobUrl: raw.url,
      location,
      ...(locationParsed.locations.length > 0 ? { locations: locationParsed.locations } : {}),
      description,
      compensation,
      datePosted,
      isRemote: (true) || locationParsed.remoteMentioned,
      jobLevel: raw.jobLevel ?? null,
      companyIndustry: raw.jobIndustry?.join(', ') ?? null,
      emails: extractEmails(description),
      site: Site.JOBICY,
    });
  }
}
