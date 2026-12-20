---
status: accepted
---

# An Account is a dimension of the built-in Bedrock provider, not a new provider

One AWS account's Bedrock quota is not enough for a busy deployment, so the router spreads Bedrock traffic over several accounts. We model each account as an **Account** of the built-in `bedrock` provider. A model id and its family are the same in every Account. What differs per Account is quota and cache domain: a prompt cache, account-bound Claude thinking and stored responses live in one account only. The router reaches every Account through the same Bedrock endpoints in the deploy Region, with temporary credentials from STS AssumeRole into a role in that account, signed with SigV4. It never holds long-lived keys.

Bedrock offers inference on two services, `runtime` (bedrock-runtime) and `mantle` (bedrock-mantle). Both are part of the same provider and every Account supports both. A Mantle model has its own id, distinct from the runtime id of the same model line, and a conversation never fails over between the two services.

## Considered Options

- **Each extra account as a registry provider with a Bedrock API key.** Rejected:
  - Routing, failover, families and siblings would treat the same model in two accounts as two families, so a conversation could not move between Accounts at a cache break, and every pool would list each model once per account.
  - API keys are long-lived secrets that the router would have to hold.
  - Registry providers leave through the egress path, not the Bedrock VPC endpoints, so the endpoint policies could not limit which accounts are reached.
- **A separate router deployment per account.** Rejected: budgets, identity and cache-aware routing are per deployment, so a caller's conversation could not use another account's quota.
- **Spread across Regions instead.** Left to inference profiles, as today. v1 keeps every Account in the deploy Region, because the router reaches Bedrock only through VPC endpoints in that Region.

## Consequences

- The configuration gains a list of Accounts, each with a weight and an explicit model list. The Home account is always present and offers every model.
- Cache warmth, cooldown and usage accounting are keyed by Account. Moving a conversation to another Account is priced as a cold cache.
- Usage records, metrics and logs name an Account by its code only, never by account id or role ARN. Prices are the same in every Account, and budgets stay per principal.
- Errors must be classified as capacity or access failures per (Account, model), because a 429 in one Account says nothing about another.
