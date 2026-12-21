# Workload-based provider selection report

Compare enabled catalog providers against a local workload without executing
queries or changing live routing:

```bash
npm run report:providers -- --search 100 --news 20 --scrape 10
npm run report:providers -- --search 100 --max-price-usd 0.02 --max-latency-ms 1200 --json
```

Counts are bounded to 1,000,000 per mode. Optional price and estimated-latency
ceilings are inclusive. Providers are ranked per mode by exact price, estimated
latency, quality score, then provider id, so ties are deterministic. Disabled
or over-ceiling providers are listed with exclusion reasons. The report gives
exact projected costs in USD units and dollars, plus any uncovered modes.
Exit code is 0 when every requested mode is covered, 2 when a mode is
uncovered, and 1 for invalid input or an invalid catalog snapshot.
