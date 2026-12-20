# Bedrock accounts: onboarding checklist

Bedrock requests can be served through several **Accounts** (an AWS account in one Region; GLOSSARY, ADR 0006). The
deployment fixes the **Account boundary** (ADR 0007); admins then add Accounts on the console's **Bedrock accounts**
page. This checklist adds one Account. It needs the Account owner (for the role) and a console admin.

## 1. The deployment allows it (deployer, CDK context)

| Context key | Meaning |
|---|---|
| `accountIds` | Comma list of AWS account ids that may be Accounts (or `accountOrgIds`: Organization ids `o-…`). The Home account is always allowed. Prefer account ids when an Organization holds accounts you do not want reachable. |
| `accountRolePrefix` | Account roles' name prefix. Default `<prefix>-bedrock-`. |
| `accountRegions` | Regions other than the deploy Region that Accounts may be in. Each gets a `<prefix>-mantle-<region>` stack (a small VPC with a bedrock-mantle interface endpoint, peered to the router VPC, and a private hosted zone for `bedrock-mantle.<region>.api.aws`) and a `<prefix>-mantle-link-<region>` stack (the router subnets' routes). Outside the deploy Region an Account serves Mantle models only. |
| `accountRegionCidrs` | `<region>:<10.x.y.0/24>,...`, the remote VPCs' CIDRs. Default `10.91.0.0/24`, `10.92.0.0/24`, … in `accountRegions` order; never the router VPC's `10.90.0.0/24`. |

Check first that each Region offers the endpoint service: `aws ec2 describe-vpc-endpoint-services --region <region>
--service-names com.amazonaws.<region>.bedrock-mantle`. Deploy order: the router stack, then the `-mantle-<region>`
and `-mantle-link-<region>` stacks (they look up the router VPC by its Name tag); destroy them before the router stack.

The boundary is enforced without the console: the task role may assume only roles with the prefix in the allowed
accounts or Organizations (`aws:ResourceAccount` / `aws:ResourceOrgID`), its permissions boundary matches, and the STS,
bedrock-runtime and bedrock-mantle endpoint policies admit only the task role and sessions of those roles
(`aws:PrincipalAccount` / `aws:PrincipalOrgID` plus the role ARN pattern).

## 2. The Account owner deploys the role (account side)

Deploy `infra/templates/bedrock-account-role.yaml` in the Account's AWS account (IAM is global; one stack per account):

- `RouterAccountId`: the Home account; `RouterTaskRoleName`: `<prefix>-router-task`;
- `RoleName`: starts with the boundary's prefix (default `llmar-bedrock-invoke`);
- `ExternalId`: a value you generate (for example `openssl rand -hex 24`); give it to the console admin over a private
  channel;
- `AllowedRegions`: the Regions you will add this account in.

The role trusts only the router task role with that ExternalId, and allows bedrock-runtime invocation (foundation models,
inference profiles, the Responses default project), `bedrock-mantle:CreateInference` on the default project, and the
Marketplace subscription Bedrock makes on a third-party model's first use.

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
catalog; outside the deploy Region, Mantle models offered there). Validate and activate. The router checks the section
against the boundary and the catalog, and refuses a document that does not fit.

Until weighted selection (PR 4) ships, the router serves a request through the Home account when it can, else the first
enabled Account with a weight above 0 that lists the model.

## 4. Check it

- The router's config line lists the Account codes (`accounts`), and request lines carry `account` (the code).
- A failed AssumeRole surfaces as a 502 with an STS error code in the router log, never the message or the ExternalId.
- Costs land in the Account that served the call; the endpoints' hourly and data charges, and the peering's inter-Region
  transfer, stay in the Home account.
