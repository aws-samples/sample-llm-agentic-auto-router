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
(`aws:PrincipalAccount` / `aws:PrincipalOrgID` plus the role ARN pattern).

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

Until weighted selection (PR 4) ships, the router serves a request through the Home account when it can, else the first
enabled Account with a weight above 0 that lists the model.

## 4. Check it

- The router's config line lists the Account codes (`accounts`), and request lines carry `account` (the code).
- A failed AssumeRole surfaces as a 502 with an STS error code in the router log, never the message or the ExternalId.
  The failure is remembered 30-60 s per Account, so a wrong ExternalId does not cost every request an STS call.
- Costs are priced from the serving Account's Region (a Mantle model the catalog prices in both Regions).
- Costs land in the Account that served the call; the endpoints' hourly and data charges, and the peering's inter-Region
  transfer, stay in the Home account.
