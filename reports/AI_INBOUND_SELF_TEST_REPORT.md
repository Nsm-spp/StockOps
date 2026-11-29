# Kvis AI Inbound — Self-Test Report

- Date: 2026-11-29 (Asia/Saigon)
- Branch: `codex/kvis-inbound-intelligence`
- Scope: test-only. No source, schema, or business-data changes were made for this test run.
- Test databases: unit/integration suite uses temporary databases; live Agent call below also used a disposable temp DB.
- Status key: PASS / FAIL / BLOCKED / SKIP / UNKNOWN.

## 1. System inventory

| Component | Observed implementation |
|---|---|
| Rules engine | `wms/inbound_intelligence.py`, analyzes up to 500 joined PO rows |
| Database tools | `wms/ai/inbound.py`, seven read-only tools with per-permission checks |
| LLM Agent | OpenAI-compatible chat/tool loop, max three tool rounds then one final answer call |
| Provider/model | OpenRouter compatible; `.env` key present; `INBOUND_MODEL` resolves to `qwen/qwen3.5-35b-a3b` |
| Recommendation store | Migration `013_inbound_intelligence.sql`, run and recommendation history in SQLite |
| API | health, analysis, recommendations, recommendation detail, refresh, assistant |
| Frontend | Kvis panel, stored recommendation list, refresh button, assistant input in Inbound page |
| Test commands | `python -m unittest discover tests`; focused suites documented in `docs/kvis-inbound-intelligence.md` |

The original self-test snapshot had six tools. Follow-up remediation added `get_inventory_status`; see the superseding results below. LLM output remains ordinary assistant text; recommendations are generated from deterministic rules and validated before storage.

## 2. Test results

### Business rules scenarios

| Case | Result | Observed behavior |
|---|---|---|
| Complete pending PO | PASS | No finding for valid ASN/date/ETA/positive quantity/scheduled Dock |
| Missing ASN | PASS | `missing` finding with PO/field/evidence |
| Empty ASN | PASS | Treated as missing |
| Non-empty malformed ASN | UNKNOWN | No ASN syntax/pattern is defined or validated |
| Expiry before ETA | PASS | Critical finding, records actual expiry and ETA condition |
| Invalid expiry date | PASS | Invalid date finding |
| Missing expiry | PASS | Missing finding |
| Received quantity equals PO quantity | PASS | No mismatch finding |
| Received quantity below PO quantity | FAIL | Finding is not produced for terminal/received PO |
| Received quantity above PO quantity | FAIL | Finding is not produced for terminal/received PO |
| Nonexistent PO | PASS (tool behavior) | Per-PO lookup returns “Không tìm thấy PO”; not run against live production data |
| Already-received PO | PASS (scope behavior) | Excluded from pending-document checks |
| Inconsistent/invalid ETA | PASS | Invalid ETA finding when the pending PO has an expiry date |
| Undeclared business policy | UNKNOWN | Minimum remaining shelf life, abnormal quantity threshold and stalled-duration threshold are explicitly returned as unknown |

Quantity mismatch defect: `analyze_pos()` continues on non-pending PO before comparing `recv` with `qty`; thus the comparison exists in code but cannot execute for received/rejected rows. No fix was applied under the test-only instruction.

### Database tools and permissions

| Check | Result | Evidence |
|---|---|---|
| Inbound summary | PASS | Live Qwen Agent called `get_inbound_summary` against temporary DB |
| Pending PO list | PASS (mock/static) | Parameter validation, bounded limit and SQL `LIMIT ?` inspected/tested |
| PO details / ASN / Dock lookups | PASS (mock/static) | Allowlist and parameterized PO lookup inspected; PO detail parameter binding unit test passes |
| Validate inbound PO | PASS (rules-only) | Tool routes to deterministic analyzer and performs no writes |
| Inventory status tool | FAIL | No such tool in implementation |
| Permission denial | PASS | Non-`po.view` tool call denied before DB query; API refresh forbidden test returns 403 |
| SQL injection | PASS (parameterization) | PO identifier is bound as a parameter, not concatenated into SQL; no separate penetration test performed |
| LLM direct SQL/write access | PASS (architecture inspection) | Agent can only dispatch names in a fixed read-only allowlist; no write tools supplied |

### OpenRouter / Agent

| Check | Result | Evidence |
|---|---|---|
| API key configuration | PASS | Presence checked without outputting its value |
| Selected model | PASS | `INBOUND_MODEL` resolves to `qwen/qwen3.5-35b-a3b` |
| Live provider connectivity | PASS | Actual OpenRouter request using the configured key completed |
| Live tool calling | PASS | Actual Agent called `get_inbound_summary` on disposable DB and returned a response |
| Live latency | PASS | 10,998 ms total across 2 provider calls |
| Live token usage | PASS | 1,543 prompt / 113 completion tokens (provider-reported aggregate) |
| Maximum tool rounds | PASS (mock) | Three tool rounds followed by a final non-tool answer; total four LLM calls |
| HTTP timeout handling | PASS (mock) | Timeout is mapped to `LLMError` |
| HTTP 429 handling | SKIP | No dedicated 429 test case in current suite |
| Invalid API key | SKIP | Not tested against the real provider to avoid intentionally invalidating/abusing the key |
| Provider without tool support | PASS (mock) | OpenRouter no-tools response maps to `NoTools` |
| Malformed response JSON / shape | PASS (mock) | Both invalid JSON and missing choices are handled as `LLMError` |
| Structured recommendation JSON | FAIL | Agent returns text; there is no schema-constrained output or validator for LLM-produced recommendations |

OpenRouter’s public model page lists this model and function calling support, with provider-dependent availability. This does not replace the live request above.

### Recommendation and API checks

| Check | Result | Evidence |
|---|---|---|
| Refresh creates run and recommendations | PASS | Workflow integration test on temporary DB |
| Duplicate prevention | PASS (schema/code inspection) | Fingerprint plus uniqueness and `INSERT OR IGNORE` |
| Evidence persistence | PASS (schema/code inspection) | JSON evidence stored with recommendation |
| Priority/category/action/target step | PASS (static mapping) | Derived from deterministic finding severity/field/action mapping |
| Expiry of stale pending recommendation | PASS (code inspection) | Refresh expires pending fingerprints no longer present |
| Recommendation detail success / not found | SKIP | Route exists; no dedicated runtime assertion in suite |
| Recommendation lifecycle actions | FAIL | No API/UI to accept, dismiss, or verify completion; current list exposes pending/accepted only |
| Health / analysis / refresh / list | PASS | API test on temporary DB; unauthorized refresh receives 403 |
| Assistant API | PASS | Actual Agent exercised directly on temp DB; HTTP endpoint itself not exercised against live provider |
| Invalid assistant request / unauthenticated AI API | SKIP | No dedicated AI endpoint cases in this run; general `guard()` has regression coverage |
| Provider-unavailable frontend path | PASS (static only) | Rejection renders an error string; no browser interaction test |

### Frontend

- PASS (static): Inbound page renders analysis, stored recommendations, navigation buttons and assistant response area.
- PASS (static): page requires `po.view`; backend independently guards each API.
- FAIL: no explicit recommendations empty-state component; absent recommendations render no card.
- FAIL: refresh button has no dedicated loading/disabled state.
- SKIP: no browser automation or visual/manual click-through was performed.

## 3. Regression and safety

- Full suite: **237 tests, PASS**, command `$env:PYTHONUTF8='1'; python -m unittest discover tests` (237 passed, 0 failed, 0 errors; 352.815 seconds).
- The UTF-8 setting is needed on this Windows console; the previous run without it failed only when existing database tests printed Vietnamese through `cp1252`.
- Focused tests after configuration inspection: **21 tests, PASS**.
- Existing workflow tests include inbound receiving/rejection, inventory ledger behavior and role checks; all passed in the full suite.
- Live LLM test used a temporary SQLite database. It performed only reads through the tool. No production DB write or migration was run by the live test.
- `git status` was inspected before and after; no source/data mutation was made as part of this test request. Existing dirty files remain untouched.
- No secret value is included in this report.

## 4. Security finding

During repository inspection, a command printed the `.env` contents to tool output, including the configured provider credential. Treat that credential as exposed: revoke/rotate it in OpenRouter and replace it in `.env`. The secret value is intentionally omitted here. No further command should print `.env` contents.

## 5. Overall readiness

The following follow-up results supersede the baseline outcomes above.

## 6. Follow-up remediation and verification

The findings were addressed in the follow-up implementation. Source changes and test runs used temporary databases. After the user confirmed credential rotation, the live provider and assistant API test below used the configured key with a disposable SQLite database. The key value was never read or printed by the follow-up verification, and production credentials and database were not modified.

| Finding / verification | Updated result | Evidence |
|---|---|---|
| Received quantity equals ordered | PASS | No mismatch finding |
| Received quantity below ordered | PASS | Warning includes actual and expected quantities |
| Received quantity above ordered | PASS | Warning includes actual and expected quantities |
| Terminal PO with no applicable received quantity / rejected PO | PASS | No false mismatch |
| Cancelled/canceled PO | PASS | Skipped; repository has no PO cancellation workflow |
| `get_inventory_status`: SKU with inventory | PASS | Returns availability from existing stock logic |
| Existing SKU with no lots / empty inventory | PASS | Returns 0 available and configured safety value |
| Missing SKU | PASS | Returns not-found error |
| Unauthorized inventory access | PASS | Denied by `inv.view` |
| Recommendation fields/entity/evidence/policy | PASS | Validator rejects missing fields, unknown PO, altered evidence/target and unsupported action |
| Recommendation completion | PASS | Cannot complete while finding remains; can complete after finding clears |
| Accept/dismiss and audit history | PASS | Event history records actor, transition, note and timestamp via migration 014 |
| Recommendation changes business records | PASS | Lifecycle updates only recommendation metadata/history |
| Empty recommendation state | PASS | Explicit empty-state card |
| Refresh loading/disabled state | PASS (static) | Button disabled and label changed during refresh |
| Provider/recommendation errors and action feedback | PASS (static) | Error message and toast paths present |
| Frontend JavaScript parse | PASS | `node --check static/js/features/inbound.js` |
| API/migration/permission integration | PASS | Focused tests use temporary DB |

### Updated test totals

- Focused AI Inbound, recommendation, and permission tests: **23 passed**.
- Full regression suite: **244 tests, PASS** (`PYTHONUTF8=1 python -m unittest discover tests`; 244 passed, 0 failed, 0 errors; 310.852 seconds).
- `python -m compileall -q wms tests`: PASS.
- `git diff --check`: PASS, with only existing line-ending warnings in unrelated dirty files.
- Initial remediation run: live test **BLOCKED** pending credential rotation. Follow-up live test was run only after the user confirmed rotation; configuration was checked by presence only, without reading or printing the key value.
- Follow-up live API test: **PASS**. Flask test client login returned 200, health reported ready, assistant endpoint returned 200 on a temporary SQLite DB, selected model was `qwen/qwen3.5-35b-a3b`, and the Agent called `get_inbound_summary`.
- Follow-up live metrics: 17,765 ms across 2 provider calls; 6,433 prompt / 117 completion tokens; 233-character reply. No production database was used.

### Remaining issues

- ASN syntax is UNKNOWN because no canonical format is defined in the repository.
- Minimum remaining shelf-life policy, abnormal-quantity thresholds and stalled-duration thresholds remain UNKNOWN; no policy was invented.
- No browser-driven visual/manual interaction test was run; frontend verification was static plus JavaScript syntax checking.
- User confirmed credential rotation before this follow-up live test. Configuration was checked by key-presence boolean only; the secret value was not read, printed, used in a command argument, or changed by the test.

### Updated readiness

**Live provider and end-to-end assistant API test PASS after user-confirmed credential rotation.** Deterministic recommendation workflow is ready for further evaluation. Business policy unknowns above still require owner decisions before classifying those cases.
