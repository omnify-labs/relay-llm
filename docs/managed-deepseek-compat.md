# Server-only managed DeepSeek migration

The user approved routing both legacy Dassi Flash/Pro and current Dassi Pro to
`deepseek-flash` without changing installed extensions. Only the explicit model IDs
in `legacyGoogleOperation` and the two native generation methods qualify. An unknown
model or another Google endpoint remains rejected by the managed allowlist.

## Boundaries

- JWT verification, region policy, per-run budget checks and request IDs remain in
  the existing ingress. Translation validates inputs after authentication and before
  budget admission, so malformed input cannot claim a concurrent-run slot. BYOK calls
  made directly to a provider are outside this route.
- The Gemini-to-DeepSeek request adapter handles system instructions, text, inline
  screenshots, function declarations, parallel function calls/results and tool-result
  screenshots. It matches tool calls by ID, or by ordered name when old Google clients
  omit IDs. Provider-side cache/file handles, audio, non-function tools, orphaned tool
  results and multiple candidates are rejected explicitly rather than silently lost.
- Thinking is enabled only when requested and prior tool messages contain replayable
  reasoning. Existing Gemini-only signatures cannot become DeepSeek reasoning state;
  those histories continue with DeepSeek thinking disabled. Nothing pretends to verify
  or generate a Google thought signature.
- SSE conversion emits reasoning/text incrementally and full function-call arguments
  once complete. Truncated/invalid events fail instead of inventing successful output.
  Cancellation aborts DeepSeek. Neither conversion nor upstream errors retry a model call.
- Mid-stream failures close the stream with an error; the Google SDK reports its
  failed read rather than seeing a fabricated STOP. Actual completed DeepSeek usage
  remains billable if later client decoding fails. Interrupted calls without terminal
  usage remain unresolved under the existing policy; the adapter never invents zero
  usage or automatically replays the task.
- Responses retain the requested legacy model ID for client history continuity.
  Actual usage is read once from the unmodified DeepSeek branch, including cache hits
  and completion tokens (which already contain reasoning). The existing price override,
  atomic usage insert and exactly-once charge remain authoritative. No historical rows
  or tariff tables change.
- Empty `GOOGLE_DEEPSEEK_USERS` disables migration; comma-separated UUIDs pilot;
  `*` enables all managed users. No secret belongs in that value. Missing DeepSeek
  credentials fails closed rather than sending the request to Google.

## Rollout

1. Run typecheck, lint, unit/integration tests and both Node/Worker builds.
2. Verify the public model routes actually reach the production Node deployment;
   the Worker in this repository is documented as staging. If a production Worker
   route exists, wire the same adapter before claiming all traffic is migrated.
3. Deploy with one existing internal account UUID in `GOOGLE_DEEPSEEK_USERS`.
   Preserve a private server-side environment backup and previous image identifier.
4. Verify non-streaming and streaming requests through the public hostname for both
   legacy Flash and Pro IDs, native DeepSeek passthrough, tool calls/results, screenshot
   input, long context, failed auth, and cancellation. Confirm actual provider/model and
   exactly one billed usage row per completed request ID in the database. Never print
   JWTs, provider credentials, private conversation content or whole environment files.
5. Enable `*` and repeat model-route smoke tests. Roll back by restoring the previous
   flag and image through blue/green deployment. No extension install or local config
   editing is part of deployment. Already broken Google access is not an availability
   fallback: a rollback may restore that known upstream error.

## Checks

`google-deepseek.test.ts` exercises conversion, byte-split UTF-8/SSE, parallel tool
history, screenshots, long context, usage mapping and rejected inputs.
`google-deepseek-handler.test.ts` exercises real authentication/budget middleware,
the upstream boundary, pilot isolation, one actual DeepSeek charge, provider errors,
credential isolation, redirects and cancellation. Existing native-provider tests must
continue to pass unchanged.
