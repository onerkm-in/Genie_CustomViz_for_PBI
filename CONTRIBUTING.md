# Contributing

Thank you for your interest in contributing to the Databricks Genie AI
Assistant for Power BI.

## Developer Certificate of Origin (DCO)

By contributing to this project, you certify that your contribution is your
original work (or you have the right to submit it) and that you agree to the
[Developer Certificate of Origin](https://developercertificate.org/).

**All commits must be signed off** using `git commit -s` to indicate DCO
agreement:

```
Signed-off-by: Your Name <your-email@example.com>
```

Commits without a sign-off will not be accepted.

## How to Contribute

### Bug Reports

1. Search existing issues first to avoid duplicates.
2. Open a new issue with:
   - Steps to reproduce
   - Expected behavior
   - Actual behavior
   - Power BI version (Desktop or Service)
   - Browser (if Service)

### Feature Requests

Open an issue with the `enhancement` label. Describe the use case and why
it matters.

### Pull Requests

1. Fork the repository.
2. Create a feature branch from `main`.
3. Make your changes.
4. Run the build to verify:
   ```bash
   cd genieChatVisual
   npm install
   npx tsc -p tsconfig.json --noEmit
   npm run package
   ```
5. Sign off your commits (`git commit -s`).
6. Open a pull request against `main`.

### Code Style

- TypeScript strict mode is encouraged.
- Use `XMLHttpRequest` for API calls in the visual (not `fetch()`).
- All colors must go through CSS custom properties (no hardcoded hex in
  components).
- LESS for styles, no CSS-in-JS.
- Zero external npm packages in the visual beyond the PBI SDK and React.

### Proxy Contributions

The proxy (`scripts/genie-proxy.mjs`) must remain zero-dependency (Node.js
built-ins only).

## License

By contributing, you agree that your contributions will be licensed under
the [MIT License](./LICENSE).
