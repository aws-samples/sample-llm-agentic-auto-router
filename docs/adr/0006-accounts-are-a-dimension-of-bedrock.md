---
status: accepted; long-lived keys and the API-key alternative partly amended by ADR 0008
---

# An Account is a dimension of the built-in Bedrock provider, not a new provider

One AWS account's Bedrock quota is not enough for a busy deployment, so the router spreads Bedrock traffic over several accounts. We model each account as an **Account** of the built-in `bedrock` provider. A model id and its family are the same in every Account. What differs per Account is quota and cache domain: a prompt cache, account-bound Claude thinking and stored responses live in one account only. Quotas and prompt caches are also per Region, so an Account is an AWS account in one Region, and the same AWS account in another Region is another Account (amended 2026-12-20, owner decision; first written as "every Account is in the deploy Region"). The router signs every call with SigV4 and never holds long-lived keys (partly amended by ADR 0008: an API key Account's calls carry a Bedrock API key, write-only in Secrets Manager, to Mantle's OpenAI dialects). For an Account in another AWS account it uses temporary credentials from STS AssumeRole into a role there. For an Account in the deploy account but another Region it needs no AssumeRole: the task role signs for that Region, so the task role's grants and its permissions boundary must cover it.

Bedrock offers inference on two services, `runtime` (bedrock-runtime) and `mantle` (bedrock-mantle). Both are part of the same provider. An Account can offer both, but not every Account does: Mantle, its interface endpoint and its models are not in every Region, and an Account outside the deploy Region is reached only through the private paths the deployment builds for it (ADR 0007). Today that is a path to its Region's bedrock-mantle, so such an Account serves Mantle models only; bedrock-runtime there would need a private path of its own (cross-Region PrivateLink offers bedrock-runtime). A Mantle model has its own id, distinct from the runtime id of the same model line, and a failing model never fails over to the other service.

## Considered Options

- **Each extra account as a registry provider with a Bedrock API key.** Rejected:
  - Routing, failover, families and siblings would treat the same model in two accounts as two families, so a conversation could not move between Accounts at a cache break, and every pool would list each model once per account.
  - API keys are long-lived secrets that the router would have to hold. (Partly amended by ADR 0008: an Account, not a registry provider, may now authenticate with a Bedrock API key; the other two reasons still rule out the registry route.)
  - Registry providers leave through the egress path, not the Bedrock VPC endpoints, so the endpoint policies could not limit which accounts are reached.
- **A separate router deployment per account.** Rejected: budgets, identity and cache-aware routing are per deployment, so a caller's conversation could not use another account's quota.
- **Spread across Regions with inference profiles only.** Kept where a model has profiles, but it does not reach a model that a Region offers only on Mantle (no profiles there), such as GPT-6.3 Astra in us-east-1. An Account in another Region does.
- **Every Account in the deploy Region (the first version of this ADR).** Relaxed on 2026-12-20: the owner wants a us-east-1 Mantle model in the auto-routing pools of a us-west-2 deployment.

## Consequences

- The configuration gains a list of Accounts, each with a Region, a weight and an explicit model list. The Home account is the deploy account in the deploy Region; it is always present and serves every model of its Region's catalog. An Account in another Region serves the models listed for it, which must be offered in that Region.
- Catalog discovery of Mantle models takes the Region as a parameter, and prices come from that Region's SKUs.
- Cache warmth, cooldown and usage accounting are keyed by Account. Moving a conversation to another Account is priced as a cold cache.
- Usage records, metrics and logs name an Account by its code only, never by account id or role ARN. Prices are per Region: the same for every Account in one Region, from that Region's SKUs, and cost accounting prices a call with the serving Account's Region. Budgets stay per principal.
- Errors must be classified as capacity or access failures per (Account, model), because a 429 in one Account says nothing about another.
