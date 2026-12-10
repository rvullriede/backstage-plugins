---
'@dweber019/backstage-plugin-api-docs-module-wsdl-backend': minor
---

Download imported schemas through the Backstage `UrlReader`, so imports from private repositories with a configured integration work. Hosts without an integration are still fetched directly. Add the optional `backstage.io/wsdl-definition-url` annotation (URL or path relative to `backstage.io/managed-by-location`) as base for relative imports. `createRouter` now requires the `urlReader` option.
