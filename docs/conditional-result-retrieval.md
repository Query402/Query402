# Conditional Query Result Retrieval

Query402 supports versioned, conditional reads of previously paid query results across the API and agent client.

## API Contract

### Endpoint

`GET /api/results/:traceId`

### Authorization

Every request must identify the owning payer via one of:

- `x-query402-payer: <payer>`
- `Authorization: Bearer <payer>`

Ownership is verified using a constant-time comparison against the SHA-256 hash of the payer that settled the original paid query. Authorization is enforced **before** `If-None-Match` evaluation so an unauthorized caller cannot probe whether an ETag matches via `304 Not Modified`.

### Caching & Validation Headers

Authorized responses (`200 OK` and `304 Not Modified`) include:

- `Cache-Control: private, no-cache, must-revalidate` (forbids shared proxy caching while permitting private client revalidation)
- `Vary: x-query402-payer, authorization`
- `ETag: "v<version>-<hash>"`
- `X-Query402-Result-Version: <version>`

Paid query responses (`GET /x402/search`, `/x402/news`, `/x402/scrape`) also emit `ETag` and `X-Query402-Result-Version` so callers can pass the initial ETag straight into subsequent conditional reads.

### Response & Failure Behavior

| Status             | Meaning                                                                           | Cache-Control                        |
| ------------------ | --------------------------------------------------------------------------------- | ------------------------------------ |
| `200 OK`           | Fresh or updated result version (`{ traceId, version, etag, updatedAt, data }`)   | `private, no-cache, must-revalidate` |
| `304 Not Modified` | Result version matches `If-None-Match` (strong, weak `W/...`, or `*`); empty body | `private, no-cache, must-revalidate` |
| `400 Bad Request`  | Malformed `traceId` (`errorCode: "invalid_trace_id"`)                             | `no-store`                           |
| `401 Unauthorized` | Missing payer identity (`errorCode: "unauthorized"`)                              | `no-store`                           |
| `403 Forbidden`    | Caller does not own the requested `traceId` (`errorCode: "forbidden"`)            | `no-store`                           |
| `404 Not Found`    | Unknown `traceId` (`errorCode: "result_not_found"`)                               | `no-store`                           |

## Agent Client

Use `fetchConditionalQueryResult` from `@query402/agent-client`:

```ts
const res = await fetchConditionalQueryResult({
  traceId,
  payer,
  etag: previousEtag
});
if (res.notModified) {
  // Reuse locally cached result
} else {
  // Consume res.body.data and store res.etag
}
```

Non-`200`/`304` responses throw `ConditionalResultError` with `status` and `errorCode` without exposing raw payer or authorization headers.
