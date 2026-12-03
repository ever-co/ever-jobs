# Spec 1762 — Cerulean job search

| Field | Value |
| --- | --- |
| Spec ID | 1762 |
| Slug | cerulean-source |
| Status | Implemented |
| Date | 2026-12-02 |

People searching Ever Jobs can select `cerulean` to find openings at luxury houses worldwide. The source reads Cerulean's public search API over HTTPS without credentials. It links to the listing supplied by Cerulean and identifies the source on each result. Outgoing listing links carry `utm_source=ever-jobs`, `utm_medium=feed` and `utm_campaign=jobs-feed` while preserving other query parameters and the fragment. The source ID comes from the listing slug.

## Acceptance criteria

- List mode, keyword, location and supported employment types use the same source in the API, CLI and MCP. Searches with a recency constraint use the published timestamp.
- Pagination respects the requested offset and result count, the API's page limits and a bounded request budget. Each request accepts up to 48 rows and starts at an offset no higher than 10,000. A search reads up to 25 pages. Duplicate and malformed listings do not cause duplicate results or prevent valid rows from being returned.
- Unknown dates and work arrangements remain unknown. A search requiring remote work or easy application returns no unverifiable matches. Listing summaries and locations are preserved when available.
- A failed API page returns source diagnostics alongside any jobs already fetched. No credentials, HTML scraping, employer-link resolution or application submission are required.

## Source contract

The canonical job URL and employer name come from the response. The description is the search excerpt. Ever Jobs passes a single city, region or country in `location`. The separate Indeed/Glassdoor country default does not restrict this worldwide board. Cerulean returns the raw employment type even for types outside the normalized Ever Jobs enum. Remote-only and easy-apply searches require information the response does not supply.

[Public search API and terms](https://ceruleanjobs.com/about/developers/)
