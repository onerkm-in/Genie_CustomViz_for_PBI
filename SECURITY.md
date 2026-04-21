# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| 1.0.x   | ✅ Current |

## Reporting a Vulnerability

If you discover a security vulnerability in this project, **please do not
open a public GitHub issue.**

Instead, report it privately:

1. **GitHub Security Advisories (preferred):**
   Navigate to this repository → **Security** tab → **Report a vulnerability**.

2. **Email:** If GitHub Security Advisories are not available, contact the
   maintainer(s) directly. Include:
   - A description of the vulnerability
   - Steps to reproduce
   - Potential impact
   - Suggested fix (if any)

## Response Timeline

- **Acknowledgment:** within 72 hours of report
- **Initial assessment:** within 7 days
- **Fix or mitigation:** best effort, typically within 30 days for
  confirmed vulnerabilities

## Scope

The following components are in scope:

- Power BI custom visual source code (`genieChatVisual/src/`)
- Proxy server (`scripts/genie-proxy.mjs`)
- Build configuration and capabilities declarations

The following are **out of scope**:

- Databricks platform security (report to Databricks directly)
- Power BI platform security (report to Microsoft directly)
- Third-party npm packages (report to the package maintainer)

## Security Design Notes

- The visual uses `XMLHttpRequest` (not `fetch()`) for Power BI Desktop
  compatibility within sandboxed iframes.
- The optional proxy validates that target hosts end with `.databricks.com`
  or `.azuredatabricks.net` to prevent SSRF.
- Databricks PATs are never logged, stored on disk, or echoed in error
  responses by the proxy.
- CORS on the local dev proxy defaults to localhost origins. Do not expose
  the proxy on a public network without restricting `GENIE_CORS_ORIGIN`.
