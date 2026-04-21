# Third-Party Licenses

This project uses the following open-source packages at runtime in the Power BI custom visual:

| Package | Version | License | URL |
|---------|---------|---------|-----|
| react | ^19.2.4 | MIT | https://www.npmjs.com/package/react |
| react-dom | ^19.2.4 | MIT | https://www.npmjs.com/package/react-dom |
| powerbi-visuals-api | ~5.3.0 | MIT | https://www.npmjs.com/package/powerbi-visuals-api |
| powerbi-visuals-utils-formattingmodel | 6.0.4 | MIT | https://www.npmjs.com/package/powerbi-visuals-utils-formattingmodel |

Development-only dependencies used to lint, type-check, and package the visual:

| Package | Version | License | URL |
|---------|---------|---------|-----|
| typescript | 5.5.4 | Apache-2.0 | https://www.npmjs.com/package/typescript |
| eslint | ^9.11.1 | MIT | https://www.npmjs.com/package/eslint |
| @typescript-eslint/eslint-plugin | ^8.8.0 | MIT | https://www.npmjs.com/package/@typescript-eslint/eslint-plugin |
| eslint-plugin-powerbi-visuals | ^1.0.0 | MIT | https://www.npmjs.com/package/eslint-plugin-powerbi-visuals |
| powerbi-visuals-tools | ^7.0.2 | MIT | https://www.npmjs.com/package/powerbi-visuals-tools |

The proxy server at `scripts/genie-proxy.mjs` uses only Node.js built-in modules and does not add any third-party runtime dependency.

All listed licenses are compatible with this repository's MIT license.
