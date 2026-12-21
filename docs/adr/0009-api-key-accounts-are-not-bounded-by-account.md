---
status: accepted
---

# API key Accounts may be in any AWS account (`-c mantleApiKeyAccounts=any`); Regions and role Accounts keep the boundary

Partly amends ADR 0008: "an API key Account's account must be in `accountIds` (or `accountOrgIds`), so a new account still needs one deploy", the account condition of the Mantle endpoints' API key statement, and its rejected option "admins may add API key accounts outside the deploy-time boundary". ADR 0007 is unchanged for role Accounts, and its Region boundary holds for every Account. Decided by the owner on 2026-12-21.

With ADR 0008, onboarding an account that hands over a Bedrock API key still costs a deploy: its account id goes into `accountIds`, so that the Mantle endpoints admit its principals. The owner wants an admin to add such an account with the key alone. So a deployment may let API key Accounts be in any AWS account:

- **Deploy flag.** `-c mantleApiKeyAccounts=any|boundary`, default `boundary` (ADR 0008 as written). It needs `-c mantleApiKeys=on`. With `any`, the API key statement of both kinds of Mantle endpoint (the deploy Region's and each `<prefix>-mantle-<region>` stack's) keeps Principal `*` and the actions `bedrock-mantle:CallWithBearerToken` and `bedrock-mantle:CreateInference`, and has no `aws:PrincipalAccount` or `aws:PrincipalOrgID` condition. The task-role and role-prefix statements, the bedrock-runtime endpoint, the STS endpoint and the task role's `sts:AssumeRole` statements are unchanged, so role Accounts stay inside the boundary. With `any`, `mantleApiKeys=on` no longer needs `accountIds` or `accountOrgIds`.
- **Validation.** With `any`, an API key Account's account need not be in `accountIds` or `accountOrgIds`: in the configuration validation (shared by the router and the console) and in the console's key route. Still refused: the Home AWS account (Home always signs with the task role), and a Region that is neither the deploy Region nor in `accountRegions`. Role Accounts keep every boundary check. The router and the console learn the mode with the Account boundary they already read (the router's environment, the console's SSM parameter), so it changes only by a deploy: the router stack first, then the console, as for any boundary change.
- **The account comes from the key**, in both modes. A short-term key's account is found with `sts:GetAccessKeyInfo` on its access key id; a long-term key's from its alias suffix `-at-<12 digits>` (undocumented, seen on a real key on 2026-12-21). The console fills the Account's account id from the key and shows it read-only. An admin types it only when the key names no account (a long-term key without that suffix). A key whose account differs from the Account's is refused. An admin can paste the key first or fill in the rest first; neither needs the account id typed.
- **Regions still need a deploy.** A Region outside the deploy Region needs `accountRegions` and its private-path stacks (ADR 0007). Adding an account does not.

## Considered Options

- **Keep ADR 0008's account condition (a deploy per account).** It stays the default. Rejected as the only mode: the owner wants accounts onboarded by key, without a deploy.
- **Admit only bearer calls without an account condition** (CreateInference only when `bedrock-mantle:BearerTokenType` is present). Rejected: tested live on 2026-12-21 (closed PR #15). The key is not in the CreateInference request context at the VPC endpoint, so `Null: false` refused every key.
- **Let admins edit `accountIds` in the console, with a Lambda that updates the endpoint policies.** Rejected for ADR 0007's reason: the console would hold endpoint-policy write rights, and the boundary would be the console's decision anyway.
- **Lift the account boundary for role Accounts too.** Rejected: not asked for. It would also open the bedrock-runtime endpoint, the STS endpoint and the task role's `sts:AssumeRole` to every account.
- **Send API key Accounts to Mantle's public endpoint over the egress path.** Rejected: Bedrock traffic never takes a NAT or an internet route (ADR 0007).

## Consequences

Accepted costs with `any`:

- **The Mantle endpoints no longer check the caller's account.** They admit `CallWithBearerToken` and `CreateInference` from a principal of any AWS account. Because no condition can tell a bearer call from a SigV4 call there (above), this covers SigV4 callers from any account too, not only Bedrock API keys. Three things still hold. The network: the deploy Region's endpoint admits 443 only from the router tasks' security group, and each remote endpoint only from the router subnets. IAM in the caller's own account. And the validation above. A workload that runs in the router subnets with credentials or a key of any AWS account can call Mantle inference through these endpoints. Before, only principals of the boundary's accounts could.
- **For API key Accounts, the console no longer has ADR 0007's backstop.** That rule kept a console admin from sending prompts, and their cost, to an arbitrary account. Now an admin can send them to the account of any key they paste, for the Mantle OpenAI-dialect models the Account lists. Console admins are trusted with that choice. Every key save is audited (the key's fingerprint and the Account), and so is every activation. Role Accounts, bedrock-runtime, and Regions keep the backstop.
- **A long-term key's account is not verified.** It is whatever the alias suffix says, or what the admin typed when there is none. It labels the Account and binds the stored key, but it guards nothing at run time. The same goes for the Home-account refusal of a long-term key without the suffix. The deployment holds no IAM users in the Home account (ADR 0008), and the Home account always reaches Mantle with the task role.
- **No change for existing deployments.** `boundary` stays the default. A synth without the flag is identical to one before it.
- **Undoing it needs care.** Turning `any` back off takes a deploy. After it, the router refuses an active document that has an API key Account outside the boundary, and new tasks boot on the baked configuration instead. So activate a version without those Accounts before that deploy.
