# LLM Auto Router

A router that sits between agent clients and model providers and picks, per request, which model serves a conversation, keeping identity, policy and cost accounting on one path.

## Language

**Provider**:
An upstream that serves inference: one set of endpoints, one way of authenticating, and the models reachable through them. Bedrock is the built-in provider; others are endpoints the deployer brings.
_Avoid_: Backend, upstream (as a noun for the whole thing), vendor

**Dialect**:
The client-facing API shape of a request: Anthropic Messages, OpenAI Chat Completions, or OpenAI Responses. A request keeps its dialect end to end; the router never translates between dialects.
_Avoid_: Protocol, format, API type

**Provider registry**:
The declaration of which providers other than Bedrock exist, how each is reached and authenticated, and which models with which prices each offers. Admins edit it as part of the configuration; a deployment may supply its initial value.
_Avoid_: Provider config, endpoint list

**Egress boundary**:
Where a deployment allows prompts to leave for providers other than Bedrock: hostname patterns or private address ranges, fixed at deploy time. Every provider in the registry must lie inside it.
_Avoid_: Allowlist (alone), egress config

**Family**:
A line of models from one provider whose conversation state may carry over between them. The same model line offered by two providers is two families.
_Avoid_: Vendor, model series

**Sibling**:
Another model of the same tier in the same pool, which a failing conversation moves to on its next call. A sibling may belong to a different provider.
_Avoid_: Fallback, backup model

**Pool**:
The set of models, each with a tier, that may serve requests of one dialect. Models from different providers may share a pool.
_Avoid_: Model list, group

**Tier**:
A rung on the ordered capability ladder fast < standard < frontier. Caps, upgrades and savings baselines compare tiers by this order.
_Avoid_: Level, grade (档位 when it means a Lane)

**Lane**:
A named route an admin defines beside the tier ladder, served by the models the admin assigns to it. A lane is not ranked against tiers or other lanes, so caps and upgrades never move a request into or out of one.
_Avoid_: Custom tier, extra tier

**Sealed lane**:
A lane whose conversations never reach a model outside it, however they entered: every call they cause stays in the lane, and a request the lane cannot serve is refused rather than sent elsewhere. A lane that is not sealed hands its requests back to the pool when it cannot serve them.
_Avoid_: Private lane, compliance lane

**Lane binding**:
The assignment of a caller to a sealed lane: everything that caller sends is served in that lane, whatever it says. The only way to guarantee that a caller's prompts reach no models outside a lane; an admin rule that sends matching conversations to a lane is best effort.
_Avoid_: Lane rule, lane pin

**Account**:
An AWS account in one Region through which the built-in Bedrock provider is reached, with its own quota and its own cache domain. Quotas and prompt caches are per account and Region, so the same AWS account in another Region is another Account. A model and its family are the same in every Account; an Account is not a separate provider.
_Avoid_: Tenant, Bedrock provider (for one account), sub-account

**Home account**:
The account the deployment runs in, in the deploy Region. It is always an Account, cannot be removed, and offers every model its Region offers. A model that only another Region offers is served by Accounts in that Region.
_Avoid_: Main account, primary account, default account

**Account boundary**:
The deployer's fixed set of organizations or accounts, Regions, and a role-name prefix, that every Account must fall within. Admins choose Accounts only inside it. A deployment may exempt API key Accounts from its accounts, never from its Regions. It is the Accounts' counterpart of the Egress boundary.
_Avoid_: Account allowlist, trusted accounts

**Account auth**:
How the router authenticates to one Account: `role` (temporary credentials from a role inside the Account boundary, or the task role itself for the Home AWS account) or `apiKey` (a Bedrock API key the admin enters, for Mantle's OpenAI dialects only). Each Account has exactly one; the Home account always uses the task role.
_Avoid_: Credential type, auth mode (alone), login

**API key Account**:
An Account whose Account auth is a Bedrock API key instead of a role, for an AWS account whose owner can hand over a key but not deploy the role. Its account comes from its key and must lie inside the Account boundary, unless the deployment lets API key Accounts be in any AWS account but the Home one. Its Region must always lie inside the boundary. It serves only Mantle models of the OpenAI dialects, and its key is stored write-only. A short-term key makes it a temporary Account that leaves selection when the key expires.
_Avoid_: Key account, external account, API key provider

**Bedrock service**:
Which of Bedrock's two inference services a model is called on: `runtime` or `mantle`. An Account can offer both. A model belongs to one Bedrock service, and a failing model never fails over to the other service.
_Avoid_: Endpoint (for this distinction), engine, API (alone)

**Account assignment**:
The Account a conversation lineage is currently served through. It is chosen when the lineage starts and kept while the cache is warm.
_Avoid_: Binding, account pin, affinity

**Cooldown**:
A period during which one model in one Account is left out of selection after it failed.
_Avoid_: Circuit breaker, denylist, backoff (for this)

**Capacity failure**:
A refusal because an Account has no room for a model right now (throttling, quota, overload, a cut-off response). It ends after a short cooldown.
_Avoid_: Throttle (as the general term), 429 (as a kind)

**Access failure**:
A refusal because an Account cannot use a model at all (no access, no such model). It needs a person to fix it, so its cooldown is long and it raises an alert.
_Avoid_: Auth error, permission error (alone)
