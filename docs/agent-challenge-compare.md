# Comparing two saved payment challenges

`compare-challenges` explains how two saved 402 payment challenges differ, for diagnosing changed
payment requirements in offline integration tests. It reads two local files and nothing else: it does
not build a signer, call a wallet, submit a payment or use the network, and it prints only public
fields (scheme, network, asset, amount, `payTo`, the resource path and its `provider`). Other fields in
a fixture (signatures, payloads, headers, descriptions, query strings) are never printed.

```
npm run cli --workspace @query402/agent-client -- compare-challenges <left.json> <right.json> [--json]
```

A fixture is a JSON `PaymentRequired` object, or the base64 `PAYMENT-REQUIRED` header value. Each is
checked first (at most 64 KiB and 20 options; each option needs `scheme`, `network` like
`stellar:testnet`, `asset`, `payTo` and a non-negative decimal `amount` string; no duplicate options).
A fixture that fails is reported as **invalid**, naming the field and never its value, which is kept
apart from a valid pair that **differs**.

| Exit code | Meaning                                    |
| --------- | ------------------------------------------ |
| 0         | The challenges are equivalent              |
| 1         | Both are valid and they differ             |
| 2         | An input is invalid (or the arguments are) |

## How options are compared

- An option is identified by `scheme | network | asset | payTo`, not by its position, so reordering
  `accepts` is not a difference (the output notes it when it happens).
- Amounts are compared by value: `10000`, `010000` and `10000.0` are the same amount and are not a
  difference.
- An option whose `network` or `asset` changed is reported as one `changed` option, when the pairing
  is unambiguous (the same `scheme` and `payTo`, one candidate on each side). Otherwise it is one
  `removed` and one `added` option.
- Resources are compared by path and `provider` only; host and other query parameters are ignored.

## Reproducible example

From the repository root, with the fixtures in `apps/agent-client/examples/challenge-compare/`:

```
npm run --silent cli --workspace @query402/agent-client -- compare-challenges \
  examples/challenge-compare/before.json examples/challenge-compare/after.json
```

(Run from `apps/agent-client`, or prefix the paths accordingly.) Expected output, exit code 1:

```
challenges differ
  resource provider: search.basic -> search.premium
  changed option exact|stellar:testnet|CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA|GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
    network: stellar:testnet -> stellar:pubnet
    asset: CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA -> CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75
  added option exact|stellar:testnet|CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA|GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBZZZZ
  unchanged options: 0
```

The first option moved from testnet to pubnet and its amount was rewritten as `010000.0`, which is
the same value, so only the network and asset are listed. Add `--json` for the same result as stable
JSON (`status`, then `diff` with `identical`, `resource`, `options`, `unchanged`, `equivalentAmounts`,
`reordered`).

The same file against itself exits 0:

```
challenges are equivalent
  unchanged options: 1
```

An invalid input exits 2 (`invalid.json` has an empty `accepts`):

```
invalid input
  right: accepts: must be a non-empty array
```

`npm run` reports any non-zero exit as 1; call `tsx src/cli.ts compare-challenges ...` directly to see
the exit code.
