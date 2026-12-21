---
status: accepted; Mantle endpoint admission partly amended by ADR 0008
---

# The Account boundary is fixed at deploy time and enforced at the VPC endpoints; admins manage Accounts in the console

Extends ADR 0002 to Bedrock Accounts. Admins add, edit and disable Accounts in the console: a code name, the AWS account and its Region, the role ARN to assume and its ExternalId, whether it is enabled, its weight, and the models it serves. An Account in the Home AWS account but another Region has no role ARN and no ExternalId: the task role signs for it. Accounts are a section of the configuration document, so they activate, roll back and are audited with the pools that use them. Which accounts may be reached at all is the deployer's decision. The deployment declares an **Account boundary**: allowed Organization IDs (or account IDs), allowed Regions, and a role-name prefix. The boundary is enforced in places that do not depend on the console:

- the router task role may call `sts:AssumeRole` only on roles whose name starts with the prefix, in an allowed Organization or account (`aws:ResourceOrgID` or `aws:ResourceAccount`), and its permissions boundary matches;
- the bedrock-runtime VPC endpoint policy admits only the task role and sessions of roles that match the prefix, in an allowed Organization or account (`aws:PrincipalOrgID` or `aws:PrincipalAccount`);
- the bedrock-mantle VPC endpoint policies (in the deploy Region and in every allowed Region) have the same rule (partly amended by ADR 0008: with `-c mantleApiKeys=on` they also admit bearer-token calls from any principal of an allowed account or Organization, with no role-name condition, for API key Accounts);
- allowed Regions: the task role's grants and its permissions boundary name only allowed Regions in their resource ARNs (needed anyway for an Account in the Home AWS account but another Region), with `aws:RequestedRegion` where a resource ARN has no Region; and interface endpoints, private hosted zones and DNS Firewall allow entries exist only for allowed Regions, so the router has no network path to a Region outside the boundary.

An Account outside the boundary is refused when the configuration is validated. If one slipped through, the router could not assume its role, and its calls would not pass the endpoints.

## Considered Options

- **Accounts fixed at deploy time.** Rejected: adding an account or rotating an ExternalId would need a redeploy by whoever owns the infrastructure, the same problem ADR 0002 solved for providers.
- **Let admins change the boundary too.** Rejected: the console would need IAM and endpoint-policy permissions, and a console admin could send every user's prompts, and their billing, to any account.
- **Enforce the boundary only in validation.** Rejected: one code path would separate prompts from an arbitrary account. The endpoint policies make the network refuse it as well.

## Consequences

- The router reaches Bedrock only through VPC endpoints: new `sts` and `bedrock-mantle` interface endpoints, and no NAT for Bedrock.
- An Account in another Region is reached privately as well (amended 2026-12-20, owner decision), in this order of preference: an interface endpoint in the router VPC for that Region's service (cross-Region PrivateLink), when AWS offers it for the service; otherwise a small VPC in that Region with the service's interface endpoint, reached over inter-Region VPC peering (or a Transit Gateway if that fits the stack better), with a Route 53 private hosted zone for the service's real host name associated with the router VPC. Bedrock traffic never takes a NAT or an internet route; changing that needs a new ADR. On 2026-12-20, cross-Region PrivateLink from us-west-2 lists `com.amazonaws.us-east-1.bedrock-runtime` but not `bedrock-mantle`, so the owner chose the second path for Mantle in us-east-1 (first use: GPT-6.3 Astra, which bedrock-mantle offers in us-east-1 only). Its details:
  - the remote VPC's CIDR does not overlap the router VPC's, and both sides' route tables send the other CIDR to the peering connection;
  - the remote endpoint's policy applies the same Account boundary, and its security group admits only the router subnets' CIDRs, on 443;
  - with the `nat-dns` egress mode, the router VPC must be allowed to resolve `bedrock-mantle.<region>.api.aws`, or it cannot resolve the private hosted zone's name. Without the zone the same name resolves publicly and the router subnets route to a NAT, so the allow must never outlive the zone (PR #11 review): the link stack, deployed after the remote stack and destroyed before it, owns that DNS Firewall rule, and the router refuses a call (503 `no-private-path`) unless the name resolves inside the remote VPC's CIDR, in every egress mode;
  - Mantle discovery for that Region (catalog-refresh, outside the VPC) calls the Region's public bedrock-mantle endpoint with the Home account's credentials; only inference uses the private path;
  - inter-Region data transfer over the peering connection is charged to the Home account.
- An Account's owner deploys a role that trusts the Home account's router task role with an ExternalId; the project ships a template and an onboarding checklist for it.
- Inference charges land in the Account that served the call; endpoint hourly and data charges stay in the Home account.
