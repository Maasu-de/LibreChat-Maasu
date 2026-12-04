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
`GOVERNANCE_API_BASE_URL` (the gateway's `/v1` base URL), and
`LIBRECHAT_SERVICE_CREDENTIAL`. Keep `OPENAI_MODERATION=false`.
The gateway repository's Compose deployment fixes these switches for the pilot.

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

Group and membership auditing uses the same service credential. The audit endpoint
defaults to the Gateway base URL with `/v1` replaced by
`/api/v1/internal/group-audit`, preserving any reverse-proxy prefix. To use a
different internal endpoint, set `GOVERNANCE_AUDIT_URL`, for example
`http://governance-backend:8000/api/v1/internal/group-audit`. Apply the Gateway's
`V11__group_governance_audit.sql` migration before enabling group management.
An unavailable audit service leaves durable pending events for retry; a missing
audit endpoint or credential prevents group mutations.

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


## Group audit delivery and recovery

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
