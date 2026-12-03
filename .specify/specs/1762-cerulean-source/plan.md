# Plan — Cerulean job search

| Field | Value |
| --- | --- |
| Spec ID | 1762 |
| Slug | cerulean-source |
| Status | Implemented |
| Date | 2026-12-02 |

Register a Nest source plugin using the Arbeitnow module layout and the shared HTTP client. Map the documented response to JobPostDto, retaining Cerulean's attribution and listing URL. Use the site enum and existing source registries for API, CLI, merge and MCP discovery.

Exercise mapping, time and type filters, offset pagination, deduplication and partial failures with fixtures. Check discovery and run a read-only search against the public API through the plugin.
