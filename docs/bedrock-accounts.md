# Bedrock accounts: onboarding checklist

Bedrock requests can be served through several **Accounts** (an AWS account in one Region; GLOSSARY, ADR 0006). The
deployment fixes the **Account boundary** (ADR 0007); admins then add Accounts on the console's **Bedrock accounts**
page. This checklist adds one Account. It needs the Account owner (for the role) and a console admin.

## 1. The deployment allows it (deployer, CDK context)

| Context key | Meaning |
|---|---|
| `accountIds` | Comma list of AWS account ids that may be Accounts (or `accountOrgIds`: Organization ids `o-…`). The Home account is always allowed. Prefer account ids when an Organization holds accounts you do not want reachable. |
| `accountRolePrefix` | Account roles' name prefix. Default `<prefix>-bedrock-`. |
| `accountRegions` | Regions other than the deploy Region that Accounts may be in. Each gets a `<prefix>-mantle-<region>` stack (a small VPC with a bedrock-mantle interface endpoint, peered to the router VPC, and a private hosted zone for `bedrock-mantle.<region>.api.aws`) and a `<prefix>-mantle-link-<region>` stack (the router subnets' routes and, with `providerEgressMode=nat-dns`, the DNS Firewall rule that lets the router VPC resolve that name). Outside the deploy Region an Account serves Mantle models only. |
| `accountRegionCidrs` | `<region>:<10.x.y.0/24>,...`, the remote VPCs' CIDRs. Default `10.91.0.0/24`, `10.92.0.0/24`, … in `accountRegions` order; never the router VPC's `10.90.0.0/24`. |
| `mantleApiKeyAccounts` | `boundary` (default) or `any`, with `mantleApiKeys=on` (ADR 0009): `any` lets [API key Accounts](#5-api-key-accounts-adr-0008-0009) be in any AWS account but the Home one, so adding one needs no deploy. Role Accounts and every Account's Region keep the boundary. |

Check first that each Region offers the endpoint service: `aws ec2 describe-vpc-endpoint-services --region <region>
--service-names com.amazonaws.<region>.bedrock-mantle`.

**Deploy and teardown order.** Deploy: the router stack, then `-mantle-<region>` (it looks up the router VPC by its
Name tag and creates the private hosted zone), then `-mantle-link-<region>`. Destroy in reverse: `-mantle-link-<region>`,
then `-mantle-<region>`, then the router stack. Why: without the private hosted zone the name
`bedrock-mantle.<region>.api.aws` resolves to public addresses, and with an egress mode the router subnets route to a
NAT. Two guards keep Mantle calls off that path:

- With `nat-dns`, the router VPC resolves the name only through the link stack's DNS Firewall rule. The link stack
  depends on the remote stack (it reads the peering from it), so it is deployed after the zone and destroyed before it:
  outside that window the router's own BLOCK rule answers NXDOMAIN.
- The router checks the name before every call to another Region's bedrock-mantle (cached 30 s): every address must
  be inside that Region's VPC CIDR (`ROUTER_ACCOUNT_REGION_CIDRS`), or the request gets 503 `no-private-path` and the
  router writes an `account-private-path` alert line. This holds in every egress mode, including a zone association
  removed out of band.

After the remote stack deploys, `dig bedrock-mantle.<region>.api.aws` from a router task should return an address in
the Region's CIDR (`10.91.0.x` by default).

The boundary is enforced without the console: the task role may assume only roles with the prefix in the allowed
accounts or Organizations (`aws:ResourceAccount` / `aws:ResourceOrgID`), its permissions boundary matches, and the STS,
bedrock-runtime and bedrock-mantle endpoint policies admit only the task role and sessions of those roles
(`aws:PrincipalAccount` / `aws:PrincipalOrgID` plus the role ARN pattern). With `-c mantleApiKeys=on` (default off;
ADR 0008) both bedrock-mantle endpoint policies also admit bearer-token calls (`bedrock-mantle:CallWithBearerToken` and
`CreateInference`) from any principal of an allowed account or Organization, with no role-name condition, for
[API key Accounts](#5-api-key-accounts-adr-0008-0009); the bedrock-runtime and STS endpoint policies are unchanged.
With `-c mantleApiKeyAccounts=any` (ADR 0009) that statement has no account condition: the Mantle endpoints admit those
calls from any AWS account (SigV4 calls too, since the endpoint cannot tell them apart), while the role statements and
the STS and bedrock-runtime endpoints keep the boundary.

## 2. The Account owner deploys the role (account side)

Deploy `infra/templates/bedrock-account-role.yaml` in the Account's AWS account (IAM is global; one stack per account):

- `RouterAccountId`: the Home account; `RouterTaskRoleName`: `<prefix>-router-task`;
- `RoleName`: starts with the boundary's prefix (default `llmar-bedrock-invoke`);
- `ExternalId`: a value you generate (for example `openssl rand -hex 24`); give it to the console admin over a private
  channel;
- `AllowedRegions`: the Regions you will add this account in;
- `RouterVpcEndpointIds` (optional): the router deployment's bedrock-runtime and bedrock-mantle VPC endpoint ids (the
  router stack's, and the `-mantle-<region>` stacks' `EndpointId` outputs). Set, Bedrock calls with this role's sessions
  are refused unless they arrive through one of them (`aws:SourceVpce`), so credentials taken out of the router task
  cannot be used elsewhere. The cost: the list must change whenever those endpoints are replaced, and a call through a
  global cross-Region profile should be checked once after setting it.

The role trusts only the router task role with that ExternalId, and allows bedrock-runtime invocation (foundation models,
inference profiles, the Responses default project), `bedrock-mantle:CreateInference` on the default project, and the
Marketplace subscription Bedrock makes on a third-party model's first use (Subscribe and ViewSubscriptions).

The ExternalId guards against confused-deputy use by other AWS accounts, not against the Home account itself: anyone in
the Home account who can act as the router task role (or change its trust) can use this account's Bedrock. Treat Home
account administrators as trusted by every Account owner.

Then, in that account:

- **Model access:** request or accept access to the models you will list (some need the Anthropic first-use form,
  which an Organization management account can provide for its members).
- **Quotas:** check the Region's Bedrock and Mantle quotas in Service Quotas (new accounts often start below the
  published defaults); Mantle has input and output tokens per minute and no RPM.
- **SCPs:** if the account is in an Organization, SCPs must allow the actions above, and `aws:RequestedRegion =
  unspecified` for global cross-Region profiles.

An Account in the Home AWS account but another Region needs none of this: the task role signs for it (no role, no
ExternalId), and the deploy grants it Mantle inference in its Region.

## 3. The console admin adds the Account

On **Bedrock accounts**: a code (shown in logs and metrics instead of the account id), the account id, its Region, the
role ARN and ExternalId (not for the Home AWS account), enabled, weight, and the models it serves (a subset of the
catalog; outside the deploy Region, Mantle models offered there). Validate and activate. The console checks the section
against the boundary and the catalog, and refuses a document that does not fit. The ExternalId is write-only: the
console never shows it again (it is masked in every answer), and a save that leaves it masked keeps the stored value.

A model the catalog later drops (or no longer offers in the Account's Region) does not hold the router back: it skips
that model for the Account and logs a warning on the config line; edit the Account's model list to clear it.

### How the router picks an Account

- **Weighted and sticky.** Each Account has a weight; the Home account's is `homeWeight`. A lineage draws its Account by
  weight when it starts, among the enabled Accounts that serve the model, and keeps it in its lineage state (the state
  store), so every router task sees the same assignment. The assignment is per serving set (the Accounts that serve a
  model): a lineage moving between a Home-only runtime model and a us-east-1 Mantle model keeps both, with no switch.
  It draws again only when its (Account, model) is cooling down, or at a break point where the cache is cold anyway
  (idle expiry, the turn after a compaction, prefix reset); a compaction request itself keeps its Account. Sub-agents
  are new lineages. Moving to another Account leaves that serving set's cache records behind, so core prices the move
  as cold (counted as an Account switch, not as a cache miss). A weight of 0 never takes a model offline: such an
  Account serves only when no weighted one is free. A response chain stays on its Account (the `resp:` alias carries
  it, with or without session headers).
- **Failures.** A non-2xx answer is classified by its `x-amzn-errortype` header, then the body's `error.code` /
  `error.type`, then the status. Capacity (throttling, quota, unavailable, not ready, `rate_limit_error` /
  `rate_limit_exceeded` including Mantle's `tpm (InputTokens)` limit, `overloaded_error`, 429, 529) cools the
  (Account, model) for 30-60 s. Access (`AccessDeniedException`, or the model not found on a request that names no
  other resource, or a failed AssumeRole) cools it for 10 minutes and writes an `account-access` alert line when the
  pair starts cooling (at most once per 30 minutes). Validation errors, a chain's unknown `previous_response_id` and
  other client mistakes never cool anything. A model's only serving Account is never cooled, so a deployment whose
  runtime models are served by the Home account alone behaves as before Accounts, except that a
  `ServiceQuotaExceededException` (a 400) is recorded like a 429.
- **Retries, before the first byte, inside the one header deadline.** First another Account on the same profile (when
  another Account serves the model), then another profile in the same Account, exactly as `profileRotateOn` allows
  (default 429). At most one profile rotation, never back to an (Account, profile) already tried, and two retries only
  when one is an Account move. Never inside a `previous_response_id` chain. A missing private path or a failed AssumeRole
  allows only an Account move, never a rotation, and is not recorded as a model failure. Across requests: other
  Accounts, then other profiles, then a same-tier sibling (core), then the 429 passes through.
- **Error bodies.** Account ids and ARNs in upstream error messages are replaced before the client sees them (every
  Account, the Home account included); the error type and code stay, and the line logs `upstreamRequestId`.
- **Mantle output-TPM cutoff.** A Mantle 200 that ends on a length finish with usage, below the client's own limit, is
  relayed unchanged and cools the (Account, model) as a capacity failure. Without usage it is never a cutoff.
- **Account-bound state.** Claude thinking signatures and OpenAI encrypted reasoning go with an Account switch
  unchanged (bodies are never rewritten for it); such switches are counted (`AccountSwitchesBound`). The Bedrock
  compatibility edits never touch history.
- **The tier assessor** always calls through the Home account.

## 4. Check it

- The router's config line lists the Account codes (`accounts`). Request lines carry `account` (the code),
  `accountRegion` (outside the deploy Region), `accountRetries`, `accountFrom` / `accountSwitchedFrom`,
  `accountSwitchBound` and `outputCutoff`; usage records keep the same codes. EMF adds an `Account` dimension set (`Account`,
  `Account` × `ServedModel`) when the configuration has Accounts (the existing dimension sets are unchanged) with `AccountRetries`, `AccountSwitches`, `AccountSwitchesBound` and `OutputCutoffs`.
- `packages/router/e2e/account_errors.py` captures each Account's real error shapes (status, error type and code only)
  with a few tiny direct calls; run it at the deploy gate.
- A failed AssumeRole surfaces as a 502 with an STS error code in the router log, never the message or the ExternalId.
  The failure is remembered 30-60 s per Account, so a wrong ExternalId does not cost every request an STS call.
- Costs are priced from the serving Account's Region (a Mantle model the catalog prices in both Regions).
- Costs land in the Account that served the call; the endpoints' hourly and data charges, and the peering's inter-Region
  transfer, stay in the Home account.

## 5. API key Accounts (ADR 0008, 0009)

An Account's **Account auth** is `role` (sections 2 and 3: AssumeRole with an ExternalId; the default) or `apiKey`, for
an account whose owner can hand over a Bedrock API key but not deploy the role. Prefer the role where it is possible:
AWS recommends temporary credentials over API keys, and a long-term key is a long-lived secret this deployment holds.

### What an API key Account can do

- **Mantle, OpenAI dialects only.** The router calls bedrock-mantle with `Authorization: Bearer <key>` for Chat
  Completions and Responses, without SigV4. The Account may list only Mantle models whose dialects are those two.
  bedrock-runtime and Mantle's Anthropic Messages dialect are not served with keys.
- **Which accounts.** The deployment must run with `-c mantleApiKeys=on`. The Home AWS account can never be an API key
  Account. What else depends on `-c mantleApiKeyAccounts`:
  - `boundary` (the default; ADR 0008): the account must be in `accountIds` (or `accountOrgIds`), so a new account
    needs a deploy. Both kinds of bedrock-mantle endpoint (the deploy Region's and each `<prefix>-mantle-<region>`
    stack's) admit bearer calls from principals of those accounts. The condition is the account
    (`aws:PrincipalAccount` / `aws:PrincipalOrgID`), not a role name, because a long-term key resolves to an IAM user
    and a short-term key to the role that made it.
  - `any` (ADR 0009): any other AWS account, with no deploy. The endpoints' statement has no account condition, so
    they admit `CallWithBearerToken` and `CreateInference` from principals of any account, SigV4 callers included.
    Only the router tasks (and, for a remote endpoint, the router subnets) can reach them. A console admin can then
    send prompts and their cost to the account of any key they paste; every key save is audited.

  The Account's Region must be the deploy Region or in `accountRegions` in both modes, so a new Region still needs a
  deploy. The bedrock-runtime and STS endpoint policies are unchanged, and role Accounts keep every boundary check.
  Traffic takes the same private path as role Accounts.
- **Two kinds of key.** A long-term key (`ABSK…`, an IAM service-specific credential on an IAM user) for lasting
  onboarding, with an optional expiry date entered in the console; a short-term key (`bedrock-api-key-…`, at most
  12 hours and never past the session that made it, bound to one Region) for tests and temporary capacity. The console
  marks a short-term key temporary. An expired key takes the Account out of selection until a new key is saved (no
  failure, no cooldown); the router writes an `account-key-expiry` line 30 minutes before a short-term key expires and
  7 days before a long-term key's date, and again when it expires. A short-term key also ends with the session that
  made it: if that session ends first, Mantle refuses the key early (a 401), which the router treats as a refused key
  (access failure, cooldown, alert), and the 30-minute warning may never come.
- **Write-only storage.** The key goes to the Secrets Manager secret `<prefix>/accounts/<code>`, never into the
  configuration document. The console shows only "set", the last 4 characters, the save time, the kind and the expiry;
  no API returns the key, and the console's role cannot read it (no `GetSecretValue`). The router reads it through the
  secretsmanager VPC endpoint every minute and keeps the last good value when a read fails, unless it has expired.
  Removing the key, or activating a configuration without the Account, schedules the secret's deletion with a 7-day
  recovery window; the router stops using it within a minute. Activating a version that has the Account again (a roll
  back) within the window restores it. Logs carry a key fingerprint (first 8 hex digits of its
  sha256), never the key.
- **The account comes from the key.** A short-term key's account is found with `sts:GetAccessKeyInfo` on its access
  key id. A long-term key's comes from its alias, which ends in `-at-<account id>` (undocumented, but seen on real
  keys). The console fills the Account's account id from the key and shows it read-only. You type it only when the key
  names no account (a long-term key without that suffix). A key whose account differs from the Account's is refused.
- **Save-time checks.** A short-term key is decoded (Region, expiry, access key id). It must be in the Account's Region
  and unexpired. A long-term key is checked for its format. The account must not be the Home AWS account, and with
  `boundary` it must be inside the boundary. With an Organization boundary, any account id is accepted at save time
  (as in validation); the endpoint policy holds it to the Organization. With `boundary` the endpoint policy enforces a
  long-term key's account at run time; with `any` nothing checks it, so it only labels the Account. The key is stored bound to the account id and Region
  it was checked against: edit either, and the key must be saved again. A refused account answers 400
  `account-outside-boundary`, whose message says which: the Home AWS account, or (with `boundary`) an account outside
  the boundary (add it to the deploy setting `accountIds` and redeploy; `accountOrgIds` admits a whole Organization,
  see section 1). A Region outside the boundary answers the same code, listing the allowed Regions and naming
  `accountRegions` (a new Region also needs its stacks, section 1).
- **Refused keys never reach clients.** When no other Account can take the request, the client gets 502
  `{"error":"upstream unavailable","code":"account-key-refused"}` (or `account-refused` for another access refusal, such as the model not enabled there), never Mantle's 401 (OpenAI clients would take it
  for their own key) or its text; the request line keeps Mantle's status and code (`accountKeyRefused`), and the call
  is not recorded as a model failure.
- **Failures.** For an API key Account, a 401 and the error types `invalid_api_key`, `authentication_error` and
  `permission_denied_error` are access failures (10-minute cooldown, `account-access` alert, a move to another Account
  when one serves the model). Mantle answers a malformed, deactivated or expired key with 401, no `x-amzn-errortype`,
  `error.type` `permission_denied_error` and `error.code` `invalid_api_key`. It accepts a short-term key for a few
  minutes past its expiry; the router does not rely on that and stops at the decoded expiry. Home and role Accounts
  classify as before.

### Onboarding with a long-term key (the account owner)

1. Deploy `infra/templates/bedrock-account-key-user.yaml` in the account (IAM is global; `MantleRegion` is the
   Account's Region, default `us-east-1`). It creates one IAM user with an inline policy:
   `bedrock-mantle:CallWithBearerToken` on `*` and `bedrock-mantle:CreateInference` on
   `arn:aws:bedrock-mantle:<region>:<account>:project/default`. No console password, no access keys.
2. Create the key (shown once; hand it to the console admin over a private channel):
   `aws iam create-service-specific-credential --user-name <user> --service-name bedrock.amazonaws.com --credential-age-days 90`.
   Note the expiry date it prints: the admin enters it in the console, so the router stops using the key then and
   alerts a week before.
3. To rotate: create a second key (at most two per user), have the admin save it, then delete the old one with
   `aws iam delete-service-specific-credential`. To cut a leaked key off at once:
   `aws iam update-service-specific-credential --status Inactive`.

Do not use the key the Bedrock console creates for you: it makes a `BedrockAPIKey-xxx` user with
`AmazonBedrockLimitedAccess`, which grants far more than inference on Mantle. If you must, replace that policy with the
template's two statements.

Model access and quotas are as in section 2 (Mantle has input and output tokens per minute and no RPM).

### Onboarding with a short-term key (tests, temporary capacity)

1. Sign in to the account, switch the Bedrock console to the Account's Region (for example us-east-1), and make sure
   the signed-in role has the template's two permissions: `bedrock-mantle:CallWithBearerToken` and
   `bedrock-mantle:CreateInference` on the Region's default project.
2. Generate a short-term API key (Bedrock console, API keys; or `aws-bedrock-token-generator`). It lasts at most
   12 hours and never longer than the signed-in session.
3. Paste it into the console (below). It cannot be revoked; it simply expires.

### The console admin adds the Account

On **Bedrock accounts**, add the Account with **Account auth** `API key` (shown only with `-c mantleApiKeys=on`). Fill
in the code, Region, enabled, weight and its Mantle OpenAI-dialect models, and paste the key in the same form, in
either order. There is no role ARN and no ExternalId. The form looks the key up when you paste it and fills the account
id read-only (and, for a short-term key, its Region). For a long-term key, also enter its expiry date: the router stops
using the key at 00:00 UTC on that date. The account id field opens for typing only when the key names no account.
Saving the form stores the key first; the Account joins the draft only when the key is stored. A key from the Home AWS
account, from an account outside the boundary (with `boundary`), for another Region, or an expired one is refused
before it is stored. Validate and activate the configuration as for any Account; until a key is saved, the Account is
left out of selection. To rotate a key later, use **Key** in the table: a key from another account than the Account's
is refused there.

Check it: request lines served by the Account carry `account` (its code) and `accountKey` (the fingerprint); the
router writes `kind: "account-key"` lines when it loads, loses or recovers a key. `packages/router/e2e/account_errors.py
--keys <code>=<ENV_VAR>` (or `--mint <code>=<profile>` for a short-term key) makes two tiny direct calls per key and
records the error shapes the classifier sees.
