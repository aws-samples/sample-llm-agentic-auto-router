// The private path to bedrock-mantle in another Region (ADR 0007 as amended 2026-12-20): cross-Region PrivateLink does
// not offer bedrock-mantle, so each Account Region (-c accountRegions) gets
//   <prefix>-mantle-<region>  (in that Region): a small isolated VPC (-c accountRegionCidrs, never the router VPC's
//       CIDR), a bedrock-mantle interface endpoint whose policy applies the Account boundary and whose security group
//       admits only the router subnets on 443, inter-Region VPC peering to the router VPC, routes back to it, and a
//       Route 53 private hosted zone for bedrock-mantle.<region>.api.aws associated with the router VPC (an alias
//       record to the endpoint), so the router resolves the real host name to the endpoint's private addresses;
//   <prefix>-mantle-link-<region>  (in the deploy Region): the router subnets' routes to that VPC over the peering, and
//       (providerEgressMode=nat-dns) the DNS Firewall rule that lets the router VPC resolve bedrock-mantle.<region>.api.aws.
// No NAT and no internet route anywhere. Deploy order: router stack, then the remote stack (it creates the zone), then
// the link stack; destroy in reverse: the link stack, the remote stack, then the router stack. The name is resolvable
// only while the link stack exists, and the link stack depends on the remote stack (the peering export), so the allow
// never outlives the zone: without the zone the name meets the router's BLOCK rule (NXDOMAIN) instead of resolving to
// public bedrock-mantle and leaving through the NAT (PR #11 review B1). The router also checks every call fail-closed:
// the name must resolve inside this CIDR (packages/router private-path.ts, ROUTER_ACCOUNT_REGION_CIDRS). The router
// stack opens 443 from its SG to the CIDR.
import { Aws, CfnOutput, Fn, RemovalPolicy, Stack, Tags, aws_ec2 as ec2, aws_iam as iam, aws_logs as logs, aws_route53 as route53, aws_route53resolver as r53r, aws_ssm as ssm, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import { MANTLE_ACTIONS } from '@auto-router/catalog-service'
import type { AccountBoundary } from '@auto-router/pricing'
import { DNS_FIREWALL_ASSOCIATION_PRIORITY } from './egress.ts'
import { routerRouteTablesParam, routerVpcIdParam, ROUTER_SUBNET_CIDRS, ROUTER_VPC_CIDR } from './settings.ts'
import { accountEndpointStatements, apiKeyEndpointStatements } from './stack.ts'

export interface MantleRegionProps extends StackProps {
  prefix: string
  /** The deploy Region (the router VPC's). */
  homeRegion: string
  /** This stack's Region (an Account Region) and its VPC CIDR. */
  region: string
  cidr: string
  boundary: AccountBoundary
  /** -c mantleApiKeys=on (ADR 0008): the endpoint also admits bearer-token calls of API key Accounts in the boundary. */
  apiKeys?: boolean
  tags: Record<string, string>
}

export const mantleHostOf = (region: string): string => `bedrock-mantle.${region}.api.aws`
export const mantleRegionStackName = (prefix: string, region: string): string => `${prefix}-mantle-${region}`
export const mantleLinkStackName = (prefix: string, region: string): string => `${prefix}-mantle-link-${region}`

/**
 * The router VPC, looked up by its Name tag (`<prefix>-vpc`) in the deploy Region: its id only (subnets are grouped by
 * their Name tag, since the NAT subnets of an egress mode carry no aws-cdk:subnet-name tag).
 */
const routerVpc = (scope: Construct, prefix: string, homeRegion: string): ec2.IVpc =>
  ec2.Vpc.fromLookup(scope, 'RouterVpc', { vpcName: `${prefix}-vpc`, region: homeRegion, subnetGroupNameTag: 'Name' })

export class MantleRegionStack extends Stack {
  readonly peering: ec2.CfnVPCPeeringConnection

  constructor(scope: Construct, id: string, props: MantleRegionProps) {
    super(scope, id, { ...props, crossRegionReferences: true })
    const n = (x: string) => `${props.prefix}-${x}`
    const router = routerVpc(this, props.prefix, props.homeRegion)
    const vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: n(`mantle-${props.region}`), ipAddresses: ec2.IpAddresses.cidr(props.cidr), maxAzs: 2, natGateways: 0,
      subnetConfiguration: [{ name: 'endpoint', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 26 }], restrictDefaultSecurityGroup: true,
    })
    const flow = new logs.LogGroup(this, 'FlowLogs', { logGroupName: `/${props.prefix}/mantle-${props.region}-vpc-flow`, retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY })
    vpc.addFlowLog('Flow', { destination: ec2.FlowLogDestination.toCloudWatchLogs(flow), trafficType: ec2.FlowLogTrafficType.REJECT })
    const sg = new ec2.SecurityGroup(this, 'EndpointSg', { vpc, securityGroupName: n(`mantle-${props.region}-endpoint`), description: 'bedrock-mantle endpoint: 443 from the router subnets only', allowAllOutbound: false })
    for (const c of ROUTER_SUBNET_CIDRS) sg.addIngressRule(ec2.Peer.ipv4(c), ec2.Port.tcp(443), 'router subnet (VPC peering)')
    // Private DNS off: the router VPC resolves the name through the private hosted zone below, not this VPC.
    const endpoint = vpc.addInterfaceEndpoint('BedrockMantle', {
      service: new ec2.InterfaceVpcEndpointAwsService('bedrock-mantle'), subnets: { subnets: vpc.isolatedSubnets }, securityGroups: [sg], privateDnsEnabled: false, open: false,
    })
    // The task role (it signs for an Account of the Home AWS account here) and sessions of the boundary's roles.
    endpoint.addToPolicy(new iam.PolicyStatement({
      principals: [new iam.ArnPrincipal(`arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/${n('router-task')}`)], actions: [...MANTLE_ACTIONS], resources: ['*'],
    }))
    for (const st of accountEndpointStatements(props.boundary, [...MANTLE_ACTIONS])) endpoint.addToPolicy(new iam.PolicyStatement(st))
    // API key Accounts (ADR 0008): any principal of an allowed account or Organization, bearer calls only.
    if (props.apiKeys) for (const st of apiKeyEndpointStatements(props.boundary)) endpoint.addToPolicy(new iam.PolicyStatement(st))

    // Peering to the router VPC (same account; CloudFormation accepts it) and the routes back.
    this.peering = new ec2.CfnVPCPeeringConnection(this, 'Peering', { vpcId: vpc.vpcId, peerVpcId: router.vpcId, peerRegion: props.homeRegion,
      tags: [{ key: 'Name', value: n(`mantle-${props.region}`) }] })
    vpc.isolatedSubnets.forEach((s, i) => new ec2.CfnRoute(this, `ToRouter${i}`, { routeTableId: s.routeTable.routeTableId, destinationCidrBlock: ROUTER_VPC_CIDR, vpcPeeringConnectionId: this.peering.ref }))

    // bedrock-mantle.<region>.api.aws in the router VPC: the endpoint's private addresses.
    const zone = new route53.CfnHostedZone(this, 'Zone', { name: mantleHostOf(props.region), vpcs: [{ vpcId: router.vpcId, vpcRegion: props.homeRegion }],
      hostedZoneConfig: { comment: `${props.prefix}: bedrock-mantle in ${props.region} over VPC peering (router VPC only)` } })
    // The endpoint's first DNS entry is `<hosted zone id>:<regional DNS name>`.
    const entry = Fn.split(':', Fn.select(0, endpoint.vpcEndpointDnsEntries))
    new route53.CfnRecordSet(this, 'Alias', { hostedZoneId: zone.ref, name: mantleHostOf(props.region), type: 'A',
      aliasTarget: { dnsName: Fn.select(1, entry), hostedZoneId: Fn.select(0, entry), evaluateTargetHealth: false } })

    new CfnOutput(this, 'PeeringId', { value: this.peering.ref })
    new CfnOutput(this, 'EndpointId', { value: endpoint.vpcEndpointId })
    for (const [k, v] of Object.entries(props.tags)) Tags.of(this).add(k, v)
  }
}

export interface MantleLinkProps extends StackProps {
  prefix: string
  homeRegion: string
  region: string
  cidr: string
  peeringId: string
  /**
   * providerEgressMode=nat-dns: the router VPC resolves names through its DNS Firewall, so this stack allows the
   * Region's bedrock-mantle name (an association evaluated before the router's own rule group and its BLOCK rule).
   */
  natDns?: boolean
  /** The DNS Firewall association's priority (unique per VPC; mantleLinkDnsPriority). */
  dnsPriority?: number
  tags: Record<string, string>
}

/** The link stacks' DNS Firewall association priorities: before the router's (lower runs first), one per Region. */
export const mantleLinkDnsPriority = (index: number): number => DNS_FIREWALL_ASSOCIATION_PRIORITY - 100 + index

/** The router subnets' routes to an Account Region's VPC over the peering (deploy Region). */
export class MantleLinkStack extends Stack {
  constructor(scope: Construct, id: string, props: MantleLinkProps) {
    super(scope, id, { ...props, crossRegionReferences: true })
    // The router subnets' route tables, as the router stack publishes them (an SSM parameter, read at deploy time).
    const tables = Fn.split(',', ssm.StringParameter.valueForStringParameter(this, routerRouteTablesParam(props.prefix)), ROUTER_SUBNET_CIDRS.length)
    ROUTER_SUBNET_CIDRS.forEach((_, i) => new ec2.CfnRoute(this, `ToMantle${i}`, { routeTableId: Fn.select(i, tables), destinationCidrBlock: props.cidr, vpcPeeringConnectionId: props.peeringId }))
    if (props.natDns) {
      const n = (x: string) => `${props.prefix}-${x}`
      const list = new r53r.CfnFirewallDomainList(this, 'DomainList', { name: n(`egress-mantle-${props.region}`), domains: [mantleHostOf(props.region)] })
      const group = new r53r.CfnFirewallRuleGroup(this, 'DnsFirewall', { name: n(`egress-mantle-${props.region}`),
        firewallRules: [{ firewallDomainListId: list.attrId, priority: 100, action: 'ALLOW', firewallDomainRedirectionAction: 'TRUST_REDIRECTION_DOMAIN' }] })
      new r53r.CfnFirewallRuleGroupAssociation(this, 'DnsFirewallAssociation', { name: n(`egress-mantle-${props.region}`), firewallRuleGroupId: group.attrId,
        vpcId: ssm.StringParameter.valueForStringParameter(this, routerVpcIdParam(props.prefix)), priority: props.dnsPriority ?? mantleLinkDnsPriority(0), mutationProtection: 'DISABLED' })
    }
    for (const [k, v] of Object.entries(props.tags)) Tags.of(this).add(k, v)
  }
}
