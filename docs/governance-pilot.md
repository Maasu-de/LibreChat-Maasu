# Governance Gateway pilot

The Governance Gateway calls LibreChat's group and usage-label read endpoints
with `GOVERNANCE_GATEWAY_SERVICE_CREDENTIAL`. This credential is server-only and
separate from `LIBRECHAT_SERVICE_CREDENTIAL`, which LibreChat sends in the reverse
direction. End-user OIDC tokens are never forwarded between the services.

Governance administrator mapping reads only a directly available claim from the
validated ID token. Entra group-overage resolution is not used for this mapping;
configure the IdP to emit the claim directly or access is denied. Existing generic
OIDC login and role-sync behavior remains unchanged.

Pilot OIDC administrators use the separate `GOVERNANCE_ADMIN` role. It inherits
USER chat permissions, and the API grants only group/membership operations plus
session verification. The group editor reads its capabilities at
`/api/admin/groups/capabilities` and searches membership candidates at
`/api/admin/groups/users/search`; all other management APIs return 403, even if broad grants
were previously assigned to the user or one of their groups. Full `ADMIN` remains distinct.
Previously mapped pilot OIDC ADMIN sessions are narrowed at the authentication
boundary immediately. Their persisted role migrates on the next login or refresh.

Set `GOVERNANCE_PILOT_ENABLED=true`, `GOVERNANCE_DLP_ENABLED=true`,
`OPENID_REUSE_TOKENS=true`,
`GOVERNANCE_API_BASE_URL` (the gateway's `/v1` base URL),
`LIBRECHAT_SERVICE_CREDENTIAL`, `PILOT_TENANT_ID`, and
`USAGE_PSEUDONYMIZATION_SECRET`. Keep `OPENAI_MODERATION=false`.
The gateway repository's Compose deployment fixes these switches for the pilot
and passes the tenant ID and pseudonymization secret to both servers.

`PILOT_TENANT_ID` must be the Gateway tenant UUID. Hyphenated, compact 32-hex,
braced, and `urn:uuid:` spellings are normalized to the same lowercase,
hyphenated UUID in membership audits and usage-label resolution, matching the
Gateway's UUID representation. Malformed or unsupported UUID spellings prevent
pilot group mutations with 503 before any write. `USAGE_PSEUDONYMIZATION_SECRET` must be the same
stable server-only secret used by the Gateway backend for request audit actors
and usage pseudonyms. Copy both values from that deployment into LibreChat's
`.env`; do not generate a separate LibreChat secret or rotate it on restart.
Existing pilot installations must add both settings before deploying this audit
version: a missing value makes every group mutation return 503 before any write.
The settings are listed in `.env.example`. `deploy-compose.yml` loads them through
`env_file: .env`; `docker-compose.yml` mounts `.env` for server-side dotenv loading.
For another container orchestrator, inject both into the LibreChat server process
and the Gateway backend, then recreate/restart both with matching values.

Pilot configuration rejects disabled or missing OpenID token reuse. Every OpenID
authentication refresh contacts the IdP and synchronizes administrator entitlement.
OpenID users with older LibreChat refresh sessions must sign in again; those local
sessions cannot renew credentials in pilot mode, even after token reuse is enabled.

In pilot mode, `OPENID_ADMIN_ROLE_PARAMETER_PATH` defaults to `realm_access.roles`
when omitted. The administrator value uses `OPENID_ADMIN_ROLE`, then the legacy
`KEYCLOAK_ADMIN_ROLE` only if the canonical setting is absent, then
`governance-admin` if both are absent. Explicit blanks never activate a fallback.
Empty or whitespace-only settings reject governed startup, login, and refresh;
they never grant administrator access. With valid configuration, ordinary users
without the administrator claim can still log in if other login requirements pass.
A stored LibreChat `ADMIN` role cannot substitute for the claim.

The resolver checks the complete path as an exact own top-level claim name first,
including dotted and URL-style keys. Only if it is absent does it traverse
dot-separated object keys. An invalid existing top-level value does not fall
back to a nested value. Array indexing is not supported; arrays are accepted as
final claim values. Strings and string-array entries are trimmed and compared
exactly and case-sensitively; blank and non-string entries are ignored. Delimited
strings are not split into roles.

Configuration and claim trimming follows ECMAScript `String.trim()`, matching the
Gateway: leading/trailing whitespace and line terminators, including `U+FEFF`,
are removed; `U+001C` through `U+001F` and `U+0085` are retained. Configure the same
mapping in LibreChat and the Gateway. Outside pilot mode, the existing
administrator mapping remains unchanged, including its token-source setting.

**Upgrade note:** remove existing `OPENID_ADMIN_ROLE=` and
`OPENID_ADMIN_ROLE_PARAMETER_PATH=` assignments to use defaults, or set explicit
valid values. A blank legacy alias also fails if the canonical role is omitted.
An `.env` copied from an older example can otherwise prevent governed startup or
login. The bundled Compose files load or mount `.env`; they do not supply fallback
values for these administrator settings.

Set `GOVERNANCE_GATEWAY_SERVICE_CREDENTIAL` in LibreChat and the Gateway web
process to the same dedicated secret. The two read endpoints return 503 when it
is absent and 401 for a missing or incorrect bearer credential.

Group and membership audit delivery uses `LIBRECHAT_SERVICE_CREDENTIAL`, which
LibreChat sends to the Gateway. It does not use the reverse-direction
`GOVERNANCE_GATEWAY_SERVICE_CREDENTIAL`. The audit endpoint
defaults to the Gateway base URL with `/v1` replaced by
`/api/v1/internal/group-audit`, preserving any reverse-proxy prefix. To use a
different internal endpoint, set `GOVERNANCE_AUDIT_URL`, for example
`http://governance-backend:8000/api/v1/internal/group-audit`. Apply the Gateway's
`V11__group_governance_audit.sql` migration before enabling group management.
An unavailable audit service leaves durable pending events for retry; a missing
audit endpoint, service credential, tenant ID or pseudonymization secret prevents
group mutations with 503.

Governed chat history deletions use the same durable delivery worker. Set
`GOVERNANCE_CHAT_DELETION_AUDIT_URL` to use an explicit receiver. Otherwise, the
worker replaces the terminal `/group-audit` path segment in `GOVERNANCE_AUDIT_URL`
with `/chat-deletion-audit`, preserving the audit host and path prefix. A custom
group route requires the explicit deletion URL. When neither audit URL is set,
the worker derives the receiver from `GOVERNANCE_API_BASE_URL` by replacing
`/v1` with `/api/v1/internal/chat-deletion-audit`. Enable the receiver before
rolling out the deletion routes.
A failed cleanup of related data is reported separately from the committed
deletion. As with group events, rejected deliveries can be replayed after the
configuration or receiver is corrected.

MongoDB must support transactions so group writes and their audit outbox entries
commit together. Both `docker-compose.yml` and `deploy-compose.yml` configure a
single-member replica set named `rs0`. Their health check initializes an unconfigured
replica set and waits for a writable primary before the API starts. Existing
`data-node` contents are retained when MongoDB is restarted with this configuration;
do not delete the data directory. Existing replica sets must use the matching set
name and member addresses, or supply a Compose override for their topology.
An external MongoDB deployment must be a replica set or sharded cluster, with a
matching `MONGO_URI` supplied through a Compose override. For a backend running
outside Docker, use an address reachable from that host and configure replica-set
member addresses accordingly; the bundled member advertises `mongodb:27017` on
the Compose network.

The [capability inventory and deployment baseline](https://github.com/Maasu-de/ai-governance-gateway/blob/main/docs/librechat-pilot-features.md)
classifies supported text chat and the integrations excluded from the pilot.
Only the server-configured **AI Governance Gateway** endpoint and its fetched
model catalog are available. Restrictions apply equally to administrators,
configuration overrides, saved conversation settings and direct API requests.
Existing history remains readable; start a new gateway chat when older history
contains attachments, tools or incompatible settings.

The policy lives in `packages/api/src/governance`: configuration restrictions
run before application defaults and after database overrides; the Express guard
runs before feature routers; saved history is checked before chat initialization;
the outbound adapter checks the final text request and forwards its signed DLP
token. The startup flag also hides unsupported controls and overrides persisted
speech/tool choices. Leaving pilot mode disabled preserves upstream behavior.

Rebuild the fork after applying these changes; updating YAML alone is insufficient.
Use Node 24.16.0 and the repository's locked dependencies.

```sh
# From packages/api
npx jest --runInBand src/governance/tests src/app/service.spec.ts \
  src/endpoints/config/endpoints.spec.ts src/endpoints/custom/initialize.spec.ts

# From client
npx jest --runInBand --coverage=false useGenerationsByLatest.pilot \
  components/Nav/Settings/__tests__ \
  hooks/Chat/__tests__/useChatFunctions.governance.spec.tsx
```

Deployment smoke checks: send text and follow-ups, change logical model, test
WARN/MASK/BLOCK, stop/reconnect a stream, inspect saved history and manually rename
a conversation. Check both regular and admin accounts; unsupported feature APIs
must return 403 even when invoked directly. No live-provider calls are required
by the regression tests.

## MCP schema comparison

MCP Connections compares tool input and output schemas that use JSON Schema
2020-12 or Draft-07. A schema without a `$schema` declaration uses 2020-12.

If a tool uses another dialect, MCP Connections marks the affected input or
output schema as unverified and omits that schema's contents. The safe parts
of the tool definition remain visible. Draft review and dispatch require
verified comparison evidence even when the displayed fingerprint matches.

## Group audit delivery and recovery

### Format-upgrade maintenance window

Drain the old wire format before switching the Gateway. Disable all group writes
on every LibreChat instance (including configured background writers), but leave
the previous compatible Gateway and delivery workers running. Pending legacy
payloads may contain raw member IDs and omit names, causes, or update snapshots;
changing their UUIDs or replaying them against a new strict endpoint does not
upgrade that data.

Resolve failures and replay quarantined records against their previous compatible
endpoint, preserving their payloads and IDs. In the LibreChat MongoDB database,
check every group outbox entry, including quarantined records and active leases:

```sh
mongosh "$MONGO_URI" --quiet --eval '
const remaining = await db.getCollection("governance_group_audit_outbox")
  .countDocuments({"payload.resource.type": "group"});
if (remaining !== 0) {
  print("Upgrade blocked: " + remaining + " group audit deliveries remain");
  quit(1);
}
print("Group audit outbox drained");
'
```

Only proceed on success, with group writes still disabled. Stop the old LibreChat
instances, deploy the compatible Gateway first, then the published producer from
the release manifest. Verify delivery using synthetic accounts before resuming
group mutations. Never discard queued deliveries or invent missing audit details.
If the upgrade fails before writes resume, keep maintenance enabled and restore
the previous compatible pair. Once new writes have resumed, check queued payload
compatibility before any rollback.

The compatible Gateway acknowledges old-format retries only when their mutation
receipt already exists for the authenticated tenant. It never stores that old
payload as a new event. Unseen legacy payloads still require their old compatible
endpoint, so the empty-outbox check is mandatory. Regression tests cover old
creation, update, deletion, addition, and removal payloads, quarantine replay,
and preservation of the original mutation IDs and occurrence times.

### Delivery worker and replay

MongoDB must support transactions (replica set). A group mutation and its outbox
event commit atomically; the request returns without contacting the Gateway.
The background worker polls every five seconds, claims events with a 30-second
lease, and sends up to 100 due events per pass. Crashed workers' leases expire.
Each payload carries `occurred_at`, the original UTC mutation time, separately
from the Gateway/PostgreSQL audit `timestamp` (recording time). Legacy pending
events use their original outbox `createdAt` when delivered.

The `governance_group_audit_outbox` collection stores `retryCount`,
`nextAttemptAt`, `status`, and a sanitized `lastError` containing only a fixed
category and optional HTTP status. Transient failures retry indefinitely with
exponential backoff from five seconds to five minutes. HTTP 4xx responses other
than 408, 425, and 429 quarantine the event. Later events keep delivering; the
mutation UUID keeps retries idempotent at the Gateway.

Alert on error logs containing `[Governance audit] Event quarantined` and
`[Governance audit] Quarantined events require replay`. The worker repeats a
quarantine-count alert at most once per minute while quarantined events remain.
Connect these logs to the deployment's alerting sink before production. Inspect
quarantined records in MongoDB and correct the rejected payload/configuration
before replay; no provider response body or token is retained as an error.

After building the packages, run from the repository root with the deployment's
`MONGO_URI` configured:

```sh
node scripts/replay-governance-audit.js <mutation-uuid> [more-mutation-uuids]
```

Replay resets the selected quarantined records to pending with immediate retry.
It preserves mutation IDs, actor/resource, and occurrence time. There is no
browser-facing replay endpoint.

Raw member-ID validation remains independent of audit subject resolution.
Outside pilot mode, creation and removal retain the existing database casting
and validation behavior. In pilot mode, the existing raw-ID checks for creation,
addition, and individual removal run before the mutation transaction: identifiers
must be non-empty strings of at most 256 characters. Rejected removals do not
change the stored members or create an audit delivery. Deleting a group still
uses its actual stored members rather than imposing new input restrictions.

Source identifiers remain case-sensitive, including identifiers that look like
24-hex MongoDB IDs. Audit resolution suppresses a case variant only when it is
established to be an ineffective native ObjectId alias; a lowercase source alias
alone is not evidence of such a native identity.

Group audit comparisons follow the effective membership lookup: when a user has
`idOnTheSource`, only that exact source identifier grants membership. A leftover
native ObjectId alias does not keep the user in the group after the source alias
is removed. Audit events reflect that effective change without changing the
stored membership behavior. Every new membership event includes
`resource.affected_subject_ref_kind`: `user` for resolved accounts and
`unresolved_member` when no account was found for the stored identifier. Neither
kind persists the raw member identifier in the outbox or Gateway audit event.

Resolved accounts use the native LibreChat user ID for their tenant-scoped HMAC,
matching the request/usage pseudonym with the same tenant and secret. Unknown
member identifiers remain accepted. Their pseudonyms are stable only while the
same identifier remains unresolved. If an account is provisioned later,
subsequent membership events use the account's native ID, which may produce a
different reference. Earlier events are immutable and cannot reliably be linked
to that account or its request actor. This is an explicit limitation of the
stability guarantee for membership created before provisioning, not an identity
reconciliation mechanism. This scenario depends on unresolved member identifiers,
not on the identity provider's brand; a pilot that never stores such identifiers
does not encounter it.

The Gateway preserves the kind in audit queries and CSV exports and displays a
warning for unresolved references. Older events without a kind remain unspecified.
Deploy the Gateway that accepts this optional field before the updated LibreChat
producer; older Gateway versions reject unknown audit fields.

An unresolved source identifier is not a verified person: one alias can grant
membership to multiple accounts under different issuers. Its marker deliberately
does not claim a link to one future account. Strict correlation across account
provisioning requires a separately agreed issuer-scoped identity-binding contract.

## Conversation deletion audit delivery

Deploy a Gateway version that serves the conversation-deletion audit endpoint
before deploying this LibreChat version. The dedicated
`governance_chat_deletion_audit_outbox` retries HTTP 404 with backoff so it can
recover when the receiver becomes available. Delivery requires a direct HTTP 204
acknowledgement. HTTP 401 quarantines the entry for operator replay after the
credential or endpoint configuration is corrected.

The audit event records the committed deletion. Post-commit cleanup failures
are reported through `cleanupFailures` in the deletion response, a user-facing
notification, and the LibreChat log. Repeating a committed single-conversation
deletion retries tool-call and shared-link cleanup without creating another
deletion event.

`governance_deleted_conversations` stores one marker per deleted conversation
in the same transaction as the deletion. Each marker contains only the owner
ID and conversation ID. Governed saves check it to prevent a delayed generation
from recreating deleted history. Retain these markers for the lifetime of the
governed chat database. There is no expiration, because pending saves have no
enforced maximum age.

## Inline MCP approval

When a tool needs confirmation, its inline card shows the connection, tool,
and expandable JSON for the full governed payload. Approve and run releases
that call in the active agent turn after the server verifies current policy
and definitions. Reject completes the call as rejected. Stop cancels the
run and closes its pending calls. The Stop response and the final stream event
carry the same checked content, so either can update the live chat. Stopped
responses preserve newer streamed text and each settled call's verified
outcome. A call that reached dispatch without a confirmed
result shows an unknown outcome and warns that retrying may repeat the
operation. Starting a replacement turn in the same
conversation cancels approvals and closes stream attachments for the replaced
generation. The replacement starts with its own replay state. Stop and committed
deletion still reach the generating replica after the browser disconnects.
Single-conversation deletion and Delete all stop the active generations for
the conversations deleted by that transaction. An unknown provider
outcome stops further dispatch for that turn and cancels any waiting sibling
approvals. Dispatch also stops if the approval expires during verification.
Each card covers one call and one delivery
stage. Result approval covers sending an already obtained result to the
named model and tier and never repeats the operation. Tool confirmation and
argument warnings appear in one card with the governed, schema-checked
arguments used for execution. A result warning has its own card with the
governed model content. Denied, unsupported or unverified results can still
appear as saved tool output. The model receives a fixed status message in
place of the withheld content.
The runtime withholds structured payloads containing non-finite numbers or
integers that JavaScript cannot reliably represent. A tool can represent
large identifiers as strings so the exact digits can be checked.

The usual prompt review still occurs before the first model request with
tool definitions. Confirming the prompt leaves the separate call and result
checks in force. After result approvals settle, the runtime refreshes the
actor's groups and the active policy before constructing the model request.
It withholds results whose evaluation is stale or whose approval expired and
records the final withholding decision in the audit trail.

Protected history can be reused after deselecting the tool, provided the
current policy allows both the source and receiver. Comparisons check saved
results for both models before either send and offer no new tool calls. A
saved result that lacks verified provenance or would require a new result
approval stops the affected turn and leaves the draft available. If a later
model call in the same run would need to reuse an already consumed result
approval, it receives a withheld-result status for that operation.
The production runtime is opt-in through
`GOVERNANCE_MCP_EXECUTION_ENABLED=true` on the governed services.

Clients advertise support with `X-LibreChat-MCP-Approval: v1` when starting
a chat or a direct tool call. The header opts into the protocol. A client
that omits it receives a structured `UNSUPPORTED` outcome with the stage and
reasons if approval is required. The direct approval routes accept authenticated
non-browser clients and apply the existing user rate limit to tool calls.
A direct tool call that requires approval returns HTTP 409 with either
`UNSUPPORTED` or `PENDING`. The latter includes
an approval with the exact inspectable JSON payload and its expiry. Send the
decision for that ID and token to `POST /api/agents/tools/mcp-approvals/resolve`.
A successful direct approval returns the tool result in that response.
Other decisions return `REJECTED`, `CANCELLED`, or `EXPIRED`. Unknown,
mismatched, and consumed approvals return HTTP 409 with `INVALID`.
After a run cancels a pending approval, the original caller may receive
`CANCELLED` once using its original token before expiry. A cancellation
response has no tool result. If the
current policy or provider definition precludes dispatch, the direct call
returns the existing governed denial outcome. An uncertain provider outcome
returns the existing retry warning.

Each governed proposal receives a server-generated operation ID scoped to its
generation. The existing tool step carries that ID. The authenticated
`GET /api/agents/tools/mcp-approvals/pending` endpoint takes the conversation,
assistant message and server operation ID (the `toolCallId` query parameter).
It returns the operation's exact governed arguments and checked execution status,
plus a pending approval when available. An onward-result approval is tracked
independently and remains actionable after execution succeeds. Approving it
authorizes transfer to the bound model and never reruns the tool.
Tokens are only returned by the
authenticated, non-cacheable approval endpoint. Model-provided IDs are
checked before dispatch. IDs over 128 UTF-16 code units are unsupported, and
repeated IDs within one generation cannot dispatch again. Identical ID metadata
repeated for the same streamed call is accepted. Conflicting IDs for that call
prevent dispatch. Each rejected
proposal retains its own addressable operation record.

A decision accepted before expiry may dispatch within the latency of writing the
dispatch record, even if that write is acknowledged just after the deadline.

The supported production configuration for governed MCP approvals is one
LibreChat instance with in-memory generation jobs. A reload can recover
pending cards while the original job is alive. An in-memory attachment also
restores pending cards when another tab consumed the initial stream replay.
In Redis mode a new stream replays persisted events for its generation, and a
resumed stream delivers events after its snapshot before switching to live
delivery. Resume snapshots
preserve content positions and authoritative message IDs.

The generation job store holds one record for each governed operation, even
when confirmation is disabled. Live polling, group summaries, resume, Stop and
history use the same checked status and exact arguments. A completed sibling
can show its status before the rest of the batch finishes. The ordinary tool
steps deliver the results. Existing history without an operation projection
keeps the ordinary tool display, including provider JSON with status fields.

Orderly timeout and capacity cleanup use the same finalization as Stop. They
invalidate pending approvals and preserve checked outcomes and saved results.
A dispatched call whose result is unavailable is marked as outcome unknown.

Governed chat reserves prompt and assistant response IDs on the server and uses
the same conversation for the job, approval lookup, saved messages and restart
recovery. Governed requests cannot override the prompt or conversation IDs.
Deleting an assistant reply retires its recovery marker. On reload, retained
job status can identify a reply to look up. If the reply is unavailable, the
browser checks saved history for the reply or its marker before showing an
interruption warning. A deleted reply stays absent.

If Stop or the stream cannot deliver a governed terminal response, the browser
briefly checks authenticated history for the finalized reply with the reserved
message ID in that conversation. Stop waits for the start acknowledgement to get
that identity, even if the user navigates away after clicking Stop. On reload,
the browser uses the reserved response ID from status or the saved prompt to
check for the exact finalized reply. This also covers a missing reply, a
text-only partial, and a partial whose visible tool calls have already settled.
A resumed stream keeps the reserved reply ID
even before its first tool proposal, so a late Stop cannot cancel a replacement
generation.
If the finalized reply is unavailable, the browser keeps verified outcomes and
warns the user to check before retrying. When the server confirms an error ended
the generation before any tool proposal was admitted, the browser displays the
server error directly.

When startup finds an unfinished turn whose saved prompt had governed tools
available, it keeps the saved results and terminal outcomes. Unresolved calls
show outcome unknown. The response includes an interruption warning even if
the job is gone, the assistant message was missing, or a later tool batch was
never saved. The warning may appear even if the run never used a tool. The
operation cannot resume or replay. The approval service expires any decisions
still held by the interrupted process.

A Redis job interrupted before its first operation was recorded may appear
active until its job expires. Additional recovery for independent Redis
expiry and coordination across application replicas are deferred. An unmapped
proposal makes no provider call and has no connection audit event. Mapped
calls still record non-execution outcomes with metadata only.
After an ambiguous network error when starting a governed chat, the browser
avoids automatic resubmission. Check the conversation before starting another
operation.

The test-only execution gate stays in place while argument and result
protection is integrated.
