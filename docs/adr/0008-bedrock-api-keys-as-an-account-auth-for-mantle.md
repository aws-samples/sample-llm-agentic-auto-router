---
status: accepted
---

# Bedrock API keys are a second Account auth, for Mantle's OpenAI dialects only

Partly amends ADR 0006 (the router "never holds long-lived keys"; the rejected "registry provider with a Bedrock API key") and ADR 0007 (the endpoints admit only the task role and sessions of prefix roles). ADR 0006's decision that an Account is a dimension of the built-in Bedrock provider is unchanged, and so is ADR 0007's deploy-time Account boundary.

Some accounts can give us Bedrock capacity but cannot deploy the `llmar-bedrock-invoke` role: their owner hands over only a Bedrock API key. So an Account gains an **Account auth**: `role` (STS AssumeRole with an ExternalId, as today; the default when the field is absent) or `apiKey`. An **API key Account** is still an Account of the built-in provider (same model ids, families, weights, cooldowns, cache domain), reached through the same VPC endpoints and private paths; only the credential differs. The Home account always signs with the ECS task role. Each Account has exactly one auth.

What limits it:

- **Mantle, OpenAI dialects only (v1).** The router sends `Authorization: Bearer <key>` to bedrock-mantle for Chat Completions and Responses, with no SigV4 signer. An API key Account may list only Mantle models whose dialects are those two. bedrock-runtime and Mantle's Anthropic Messages dialect (`x-api-key` plus `anthropic-workspace-id`) are later work.
- **Both key types.** A long-term key (`ABSK…`, an IAM service-specific credential on an IAM user) for lasting onboarding, with an optional expiry date the admin enters. A short-term key (`bedrock-api-key-…`, a presigned SigV4 URL, at most 12 hours and never past the session that made it), for tests and temporary capacity; the console marks it temporary. An expired key is not a failure: the Account leaves selection until a new key is saved. Alerts fire 30 minutes before a short-term key expires and 7 days before a long-term key's entered date.
- **The Account boundary is enforced by account at the Mantle endpoints.** Behind the deploy flag `-c mantleApiKeys=on` (default off), both Mantle VPC endpoint policies (the deploy Region's and each `<prefix>-mantle-<region>` stack's) gain one statement: principal `*`, actions `bedrock-mantle:CreateInference` and `bedrock-mantle:CallWithBearerToken`, condition `aws:PrincipalAccount` (or `aws:PrincipalOrgID`) in the boundary. There is no role-name condition: a long-term key resolves to an IAM user, a short-term key to the role that generated it. The bedrock-runtime endpoint policy is unchanged. An API key Account's account must be in `accountIds` (or `accountOrgIds`), so a new account still needs one deploy; the Home AWS account is not in the statement and cannot be an API key Account.
- **Write-only key storage (ADR 0002's pattern).** The key lives in the Secrets Manager secret `<prefix>/accounts/<code>`, never in the configuration document. The console API can create, put, describe, tag, delete and restore that secret, never read it; its page shows only "set", the last 4 characters and the save time. The router reads it through the secretsmanager VPC endpoint (`aws:SourceVpce`), refreshes it every minute, and keeps the last good value when a refresh fails unless that value has expired. Deleting an Account schedules its secret for deletion with a 7-day recovery window. Logs carry only a key fingerprint (the first 8 hex digits of its sha256).
- **Save-time checks.** A short-term key is decoded (Region, expiry, access key id) and its account looked up with `sts:GetAccessKeyInfo`; the console refuses it unless that account is the Account's, inside the boundary, the Region matches and it has not expired. A long-term key's account cannot be derived offline in general, so its format is checked; when its alias names an account (`…-at-<account id>`, an undocumented shape), a different account is refused, and nothing is accepted because of it. The endpoint policy enforces the account at run time.
- **Failures.** For an API key Account, a bare 401, `authentication_error` and `invalid_api_key` are access failures, like the existing access types: 10-minute cooldown, `account-access` alert, the request moves to another Account when the model has more than one. Home and role Accounts classify exactly as before.

## Considered Options

- **Keep AssumeRole only (ADR 0006/0007 as written).** Rejected: an account whose owner cannot deploy a role could not contribute capacity at all.
- **Each such account as a registry provider (ADR 0002) with its key.** Rejected for the reasons ADR 0006 gives: the same model in two accounts would be two families, and registry traffic leaves through the egress path instead of the Bedrock endpoints, so no endpoint policy could hold it to the boundary.
- **Keys in the configuration document (like the ExternalId).** Rejected: the document is readable by everything that reads the config bucket and is copied into every version; a key is a bearer credential, not a confused-deputy guard.
- **Admins may add API key accounts outside the deploy-time boundary.** Rejected (ADR 0007): a console admin could send prompts and billing to any account.
- **Also serve bedrock-runtime and Mantle's Anthropic dialect with keys now.** Deferred: each needs its own header shape and endpoint-policy statement, and v1's use is OpenAI-dialect Mantle capacity.

## Consequences

- AWS does not document how VPC endpoint policies evaluate bearer requests (which principal and `aws:PrincipalAccount` they see), so the statement is verified live (a key from an account in the boundary passes, a key from an account outside it is refused) before a deployment relies on it, and the deploy flag keeps it off until a deployment opts in.
- The router task role gains `secretsmanager:GetSecretValue` on `<prefix>/accounts/*` (through the endpoint only); the console API role gains write-only rights on the same prefix and `sts:GetAccessKeyInfo`.
- A long-term key is a long-lived secret held by the deployment. AWS recommends temporary credentials first; the onboarding guide ships a least-privilege IAM user template (`infra/templates/bedrock-account-key-user.yaml`) and recommends short key lifetimes and the role path wherever it is possible.
- A leaked key works from anywhere, not only through our endpoints: the endpoint policy limits which accounts the router reaches, not where a key can be used. The key owner can deactivate a long-term key; a short-term key cannot be revoked and lives at most 12 hours.
