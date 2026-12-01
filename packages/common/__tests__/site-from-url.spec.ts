import { resolveCompanyUrl } from '../src/utils/site-from-url';
import { Site } from '@ever-jobs/models';

describe('resolveCompanyUrl', () => {
  it('resolves Greenhouse board URLs and extracts the slug', () => {
    expect(resolveCompanyUrl('https://boards.greenhouse.io/vast')).toEqual({
      site: Site.GREENHOUSE,
      slug: 'vast',
    });
    expect(resolveCompanyUrl('https://job-boards.greenhouse.io/trueanomalyinc/jobs/123')).toEqual({
      site: Site.GREENHOUSE,
      slug: 'trueanomalyinc',
    });
  });

  // Career pages link Greenhouse as /embed/job_board?for=<slug> or
  // /embed/job_app?for=<slug>&token=...; the board is the `for` parameter,
  // not the 'embed' path segment (T-2983).
  it('takes the Greenhouse board from ?for= on an /embed/ URL', () => {
    expect(resolveCompanyUrl('https://boards.greenhouse.io/embed/job_board?for=stripe')).toEqual({
      site: Site.GREENHOUSE,
      slug: 'stripe',
    });
    expect(resolveCompanyUrl('job-boards.greenhouse.io/embed/job_app?for=acme&token=1')).toEqual({
      site: Site.GREENHOUSE,
      slug: 'acme',
    });
    expect(resolveCompanyUrl('https://boards.greenhouse.io/embed/job_board?for=%20stripe%20')).toEqual({
      site: Site.GREENHOUSE,
      slug: 'stripe',
    });
  });

  it('gives no slug for a Greenhouse /embed/ URL without a usable ?for=', () => {
    for (const url of [
      'https://boards.greenhouse.io/embed/job_board',
      'https://job-boards.greenhouse.io/embed/job_app?token=1',
      'https://boards.greenhouse.io/embed/job_board?for=',
      'https://boards.greenhouse.io/embed/job_board?for=%20%20',
    ]) {
      const resolved = resolveCompanyUrl(url);
      expect(resolved).toEqual({ site: Site.GREENHOUSE });
      expect(resolved).not.toHaveProperty('slug');
    }
  });

  it('reads ?for= only on the Greenhouse /embed/ path', () => {
    // A non-embed Greenhouse path keeps its first segment.
    expect(resolveCompanyUrl('https://boards.greenhouse.io/vast?for=other')).toEqual({
      site: Site.GREENHOUSE,
      slug: 'vast',
    });
    // Other hosts keep the first segment, even when it is 'embed'.
    expect(resolveCompanyUrl('https://jobs.lever.co/embed?for=other')).toEqual({
      site: Site.LEVER,
      slug: 'embed',
    });
    expect(resolveCompanyUrl('https://jobs.ashbyhq.com/embed/job_board?for=other')).toEqual({
      site: Site.ASHBY,
      slug: 'embed',
    });
  });

  it('resolves Ashby board URLs and extracts the slug', () => {
    expect(resolveCompanyUrl('https://jobs.ashbyhq.com/northwoodspace')).toEqual({
      site: Site.ASHBY,
      slug: 'northwoodspace',
    });
    expect(resolveCompanyUrl('https://jobs.ashbyhq.com/northwoodspace?department=engineering')).toEqual({
      site: Site.ASHBY,
      slug: 'northwoodspace',
    });
  });

  it('resolves Lever board URLs and extracts the slug', () => {
    expect(resolveCompanyUrl('https://jobs.lever.co/exampleco')).toEqual({
      site: Site.LEVER,
      slug: 'exampleco',
    });
  });

  it('tolerates URLs without a scheme', () => {
    expect(resolveCompanyUrl('boards.greenhouse.io/vast')).toEqual({
      site: Site.GREENHOUSE,
      slug: 'vast',
    });
  });

  it('returns an empty object for unknown hosts', () => {
    expect(resolveCompanyUrl('https://example.com/careers')).toEqual({});
    expect(resolveCompanyUrl('https://careers.ibm.com')).toEqual({});
  });

  it('returns an empty object for malformed input', () => {
    expect(resolveCompanyUrl('')).toEqual({});
    expect(resolveCompanyUrl('   ')).toEqual({});
    expect(resolveCompanyUrl('not a url')).toEqual({});
  });
});
