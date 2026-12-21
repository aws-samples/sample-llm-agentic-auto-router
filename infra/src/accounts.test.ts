// Bedrock Accounts in the infrastructure (ADR 0006, 0007; task 12-20 multi-account-mantle PR 3): the Account boundary
// context, its enforcement in the router stack (STS endpoint and AssumeRole, permissions boundary, endpoint policies),
// and the private path to bedrock-mantle in another Region (a small VPC there, peering, a private hosted zone).
import { App, Validations, aws_ecr as ecr, aws_ecs as ecs, aws_lambda as lambda } from 'aws-cdk-lib'
import { Template } from 'aws-cdk-lib/assertions'
import { AwsSolutionsChecks } from 'cdk-nag'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { MantleLinkStack, mantleLinkDnsPriority, MantleRegionStack } from './mantle-region.ts'
import { DEFAULT_POLICY_FILE, deployModels, mantleStatements } from './models.ts'
import { resolveSettings, ROUTER_SUBNET_CIDRS, ROUTER_VPC_CIDR, type Settings } from './settings.ts'
import { RouterStack } from './stack.ts'
import { testTempDir } from './test-outdir.ts'

const ACCOUNT = '0'.repeat(12)
const B = '222222222222'
const C = '333333333333'
const REGION = 'ap-southeast-1'
const ctx = (c: Record<string, string>) => ({ tryGetContext: (k: string) => c[k] })
const settings = (c: Record<string, string> = {}): Settings => resolveSettings(ctx({ region: REGION, account: ACCOUNT, tags: '{"Owner":"test-owner"}', ...c }), {}, DEFAULT_POLICY_FILE)
const ACCTS = { accountIds: `${B},${C}`, accountRegions: 'us-east-1', mantle: 'on' }
type Res = Record<string, { Type: string; Properties?: Record<string, any> }>
const ofType = (r: Res, t: string) => Object.entries(r).filter(([, x]) => x.Type === t)

function router(s: Settings, nag = false) {
  const app = new App({ outdir: testTempDir('infra-accounts') })
  const stack = new RouterStack(app, 'llmar-router', { env: { account: s.account, region: s.region }, settings: s, models: deployModels(s),
    image: ecs.ContainerImage.fromRegistry(`${s.account}.dkr.ecr.${s.region}.amazonaws.com/llmar-router:test`),
    lambdaCode: (sc, cmd) => lambda.DockerImageCode.fromEcr(ecr.Repository.fromRepositoryName(sc, `Repo${cmd.replace(/[^A-Za-z]/g, '')}`, 'llmar-catalog-test'), { cmd: [cmd] }) })
  if (nag) Validations.of(app).addPlugins(new AwsSolutionsChecks(app))
  return { app, res: Template.fromStack(stack).toJSON().Resources as Res }
}

describe('settings: the Account boundary', () => {
  it('defaults: no boundary; with accounts, the role prefix <prefix>-bedrock- and a CIDR per Region', () => {
    expect(settings().accounts).toEqual({ boundary: { accountIds: [], orgIds: [], rolePrefix: '', regions: [] }, regionCidrs: {} })
    expect(settings({ ...ACCTS, accountRegions: 'us-east-1,eu-west-1' }).accounts).toEqual({
      boundary: { accountIds: [B, C], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1', 'eu-west-1'] },
      regionCidrs: { 'us-east-1': '10.91.0.0/24', 'eu-west-1': '10.92.0.0/24' } })
    expect(settings({ ...ACCTS, accountRegionCidrs: 'us-east-1:10.95.0.0/24' }).accounts.regionCidrs).toEqual({ 'us-east-1': '10.95.0.0/24' })
  })
  it('refuses bad ids, the deploy Region, the router CIDR and a CIDR for an unlisted Region', () => {
    expect(() => settings({ accountIds: '12' })).toThrow(/accountIds/)
    expect(() => settings({ accountRegions: REGION })).toThrow(/is the deploy Region/)
    expect(() => settings({ ...ACCTS, accountRegionCidrs: 'us-east-1:10.90.0.0/24' })).toThrow(/not the router VPC/)
    expect(() => settings({ ...ACCTS, accountRegionCidrs: 'eu-west-1:10.93.0.0/24' })).toThrow(/one of accountRegions/)
  })
})

describe('router stack with Accounts (cdk-nag green)', () => {
  const { app, res } = router(settings(ACCTS), true)
  it('synthesizes with cdk-nag', () => { expect(() => app.synth()).not.toThrow() })
  it('router subnets are the CIDRs the remote endpoint SG admits', () => {
    expect(ofType(res, 'AWS::EC2::Subnet').filter(([id]) => id.startsWith('VpcprivateSubnet')).map(([, x]) => x.Properties?.CidrBlock).sort()).toEqual([...ROUTER_SUBNET_CIDRS])
  })
  it('STS interface endpoint: only the task role, only AssumeRole on the prefix\'s roles in the allowed accounts', () => {
    const [, sts] = ofType(res, 'AWS::EC2::VPCEndpoint').find(([, x]) => JSON.stringify(x.Properties?.ServiceName).includes('.sts')) ?? []
    expect(sts?.Properties).toMatchObject({ PrivateDnsEnabled: true })
    expect(sts?.Properties?.PolicyDocument.Statement).toEqual([expect.objectContaining({ Action: 'sts:AssumeRole', Resource: 'arn:aws:iam::*:role/llmar-bedrock-*',
      Condition: { StringEquals: { 'aws:ResourceAccount': [B, C] } }, Principal: { AWS: { 'Fn::GetAtt': [expect.stringMatching(/^TaskRole/), 'Arn'] } } })])
  })
  it('task role and permissions boundary: AssumeRole on the prefix in the allowed accounts; Mantle in the deploy and Account Regions', () => {
    const policy = ofType(res, 'AWS::IAM::Policy').find(([id]) => id.startsWith('TaskRoleAccounts'))?.[1]
    expect(policy?.Properties?.PolicyDocument.Statement).toEqual([{ Sid: 'AssumeAccountRoles', Effect: 'Allow', Action: 'sts:AssumeRole', Resource: 'arn:aws:iam::*:role/llmar-bedrock-*',
      Condition: { StringEquals: { 'aws:ResourceAccount': [B, C] } } }])
    const boundary = JSON.stringify(ofType(res, 'AWS::IAM::ManagedPolicy').find(([, x]) => x.Properties?.ManagedPolicyName === 'llmar-router-boundary')?.[1].Properties?.PolicyDocument)
    expect(boundary).toContain('"Sid":"AssumeAccountRoles"')
    expect(boundary).toContain('arn:aws:bedrock-mantle:ap-southeast-1:')
    expect(boundary).toContain('arn:aws:bedrock-mantle:us-east-1:')
  })
  it('bedrock-runtime and bedrock-mantle endpoints admit Account role sessions inside the boundary only', () => {
    for (const svc of ['bedrock-runtime', 'bedrock-mantle']) {
      const [, ep] = ofType(res, 'AWS::EC2::VPCEndpoint').find(([, x]) => JSON.stringify(x.Properties?.ServiceName).includes(svc)) ?? []
      expect(ep?.Properties?.PolicyDocument.Statement).toContainEqual(expect.objectContaining({ Principal: '*',
        Condition: { StringEquals: { 'aws:PrincipalAccount': [B, C] }, ArnLike: { 'aws:PrincipalArn': 'arn:aws:iam::*:role/llmar-bedrock-*' } } }))
    }
  })
  it('publishes the router subnets\' route tables for the link stacks', () => {
    expect(ofType(res, 'AWS::SSM::Parameter').map(([, x]) => x.Properties?.Name)).toContain('/llmar/router/route-tables')
    expect(ofType(router(settings({ mantle: 'on' })).res, 'AWS::SSM::Parameter').map(([, x]) => x.Properties?.Name)).not.toContain('/llmar/router/route-tables')
  })
  it('router SG reaches the us-east-1 VPC on 443; the router knows the boundary; catalog-refresh lists both Regions', () => {
    const sg = ofType(res, 'AWS::EC2::SecurityGroup').find(([, x]) => x.Properties?.GroupName === 'llmar-router')?.[1]
    expect(sg?.Properties?.SecurityGroupEgress).toContainEqual(expect.objectContaining({ CidrIp: '10.91.0.0/24', FromPort: 443, ToPort: 443 }))
    const env = Object.fromEntries(ofType(res, 'AWS::ECS::TaskDefinition')[0]![1].Properties!.ContainerDefinitions[0].Environment.map((x: any) => [x.Name, x.Value]))
    expect(JSON.parse(env.ROUTER_ACCOUNT_BOUNDARY)).toEqual({ accountIds: [B, C], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1'] })
    expect(env.ROUTER_HOME_ACCOUNT).toEqual({ Ref: 'AWS::AccountId' })
    const refresh = ofType(res, 'AWS::Lambda::Function').find(([, x]) => x.Properties?.FunctionName === 'llmar-catalog-refresh')?.[1]
    expect(refresh?.Properties?.Environment.Variables.MANTLE_REGIONS).toBe('ap-southeast-1,us-east-1')
  })
  it('the router knows each Account Region\'s CIDR (private-path check) and publishes its VPC id for the link stacks', () => {
    const env = Object.fromEntries(ofType(res, 'AWS::ECS::TaskDefinition')[0]![1].Properties!.ContainerDefinitions[0].Environment.map((x: any) => [x.Name, x.Value]))
    expect(JSON.parse(env.ROUTER_ACCOUNT_REGION_CIDRS)).toEqual({ 'us-east-1': '10.91.0.0/24' })
    expect(ofType(res, 'AWS::SSM::Parameter').map(([, x]) => x.Properties?.Name)).toContain('/llmar/router/vpc-id')
    const plainEnv = JSON.stringify(ofType(router(settings({ mantle: 'on' })).res, 'AWS::ECS::TaskDefinition'))
    expect(plainEnv).not.toContain('ROUTER_ACCOUNT_REGION_CIDRS')
  })
  it('nat-dns: the router\'s own DNS Firewall list allows only the deploy Region\'s bedrock-mantle name (B1)', () => {
    const nat = router(settings({ ...ACCTS, providerEgressMode: 'nat-dns', providerEgressAzs: '1', providerHosts: '*' })).res
    const lists = ofType(nat, 'AWS::Route53Resolver::FirewallDomainList').map(([, x]) => x.Properties?.Domains).filter(Boolean)
    expect(lists.flat()).toContain('bedrock-mantle.ap-southeast-1.api.aws')
    expect(JSON.stringify(nat)).not.toContain('bedrock-mantle.us-east-1.api.aws')
  })
  it('router subnets follow the router VPC CIDR (derived, not hard-coded)', () => {
    expect(ofType(res, 'AWS::EC2::VPC')[0]?.[1].Properties?.CidrBlock).toBe(ROUTER_VPC_CIDR)
    expect(ROUTER_SUBNET_CIDRS).toEqual(['10.90.0.0/26', '10.90.0.64/26'])
  })
  it('base-universe Mantle models get CreateInference in each Region that offers them, with that Region\'s models only (S3, N4)', () => {
    const st = mantleStatements(['openai.a', 'openai.b', 'openai.c'], { models: [
      { modelId: 'openai.a', endpointScope: 'in-region', service: 'mantle' },
      { modelId: 'openai.b', endpointScope: 'in-region', service: 'mantle', regions: ['us-east-1'] },
      { modelId: 'openai.c', endpointScope: 'in-region', service: 'mantle', regions: [REGION, 'us-east-1', 'eu-west-1'] },
    ] }, REGION, ACCOUNT, [REGION, 'us-east-1'])
    expect(st).toEqual([
      { sid: 'MantleInference', resources: [`arn:aws:bedrock-mantle:${REGION}:${ACCOUNT}:project/default`], conditions: { StringEquals: { 'bedrock-mantle:Model': ['openai.a', 'openai.c'] } } },
      { sid: 'MantleInferenceUsEast1', resources: [`arn:aws:bedrock-mantle:us-east-1:${ACCOUNT}:project/default`], conditions: { StringEquals: { 'bedrock-mantle:Model': ['openai.b', 'openai.c'] } } },
    ])
  })
  it('without a boundary: no STS endpoint, no AssumeRole, the endpoints admit the task role only', () => {
    const plain = router(settings({ mantle: 'on' })).res
    expect(JSON.stringify(plain)).not.toMatch(/aws:ResourceAccount|\.sts"|aws:PrincipalAccount|TaskRoleAccounts/)
  })
})

describe('the private path to bedrock-mantle in us-east-1', () => {
  const s = settings(ACCTS)
  const app = new App({ outdir: testTempDir('infra-mantle-region') })
  const remote = new MantleRegionStack(app, 'llmar-mantle-us-east-1', { env: { account: ACCOUNT, region: 'us-east-1' }, prefix: 'llmar', homeRegion: REGION, region: 'us-east-1',
    cidr: '10.91.0.0/24', boundary: s.accounts.boundary, tags: s.tags })
  const link = new MantleLinkStack(app, 'llmar-mantle-link-us-east-1', { env: { account: ACCOUNT, region: REGION }, prefix: 'llmar', homeRegion: REGION, region: 'us-east-1',
    cidr: '10.91.0.0/24', peeringId: remote.peering.ref, tags: s.tags })
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app))
  const r = Template.fromStack(remote).toJSON().Resources as Res
  const l = Template.fromStack(link).toJSON().Resources as Res

  it('synthesizes with cdk-nag', () => { expect(() => app.synth()).not.toThrow() })
  it('an isolated VPC (no IGW, no NAT) whose endpoint SG admits only the router subnets on 443', () => {
    expect(ofType(r, 'AWS::EC2::VPC')[0]?.[1].Properties?.CidrBlock).toBe('10.91.0.0/24')
    expect(ofType(r, 'AWS::EC2::InternetGateway')).toEqual([])
    expect(ofType(r, 'AWS::EC2::NatGateway')).toEqual([])
    const sg = ofType(r, 'AWS::EC2::SecurityGroup').find(([, x]) => String(x.Properties?.GroupName).includes('endpoint'))?.[1]
    expect(sg?.Properties?.SecurityGroupIngress.map((x: any) => [x.CidrIp, x.FromPort, x.ToPort])).toEqual(ROUTER_SUBNET_CIDRS.map((c) => [c, 443, 443]))
  })
  it('the bedrock-mantle endpoint admits the task role and the boundary\'s role sessions', () => {
    const ep = ofType(r, 'AWS::EC2::VPCEndpoint')[0]?.[1].Properties
    expect(JSON.stringify(ep?.ServiceName)).toContain('bedrock-mantle')
    expect(ep?.PrivateDnsEnabled).toBe(false)
    expect(ep?.PolicyDocument.Statement).toHaveLength(2)
    expect(JSON.stringify(ep?.PolicyDocument.Statement[0].Principal)).toContain(':role/llmar-router-task')
    expect(ep?.PolicyDocument.Statement[1].Condition).toEqual({ StringEquals: { 'aws:PrincipalAccount': [B, C] }, ArnLike: { 'aws:PrincipalArn': 'arn:aws:iam::*:role/llmar-bedrock-*' } })
  })
  it('peering to the router VPC, routes both ways, and a private hosted zone for the real host name in the router VPC', () => {
    expect(ofType(r, 'AWS::EC2::VPCPeeringConnection')[0]?.[1].Properties).toMatchObject({ PeerRegion: REGION })
    expect(ofType(r, 'AWS::EC2::Route').map(([, x]) => x.Properties?.DestinationCidrBlock)).toEqual(['10.90.0.0/24', '10.90.0.0/24'])
    const zone = ofType(r, 'AWS::Route53::HostedZone')[0]?.[1].Properties
    expect(zone?.Name).toBe('bedrock-mantle.us-east-1.api.aws')
    expect(zone?.VPCs).toEqual([{ VPCId: expect.any(String), VPCRegion: REGION }])
    expect(ofType(r, 'AWS::Route53::RecordSet')[0]?.[1].Properties).toMatchObject({ Name: 'bedrock-mantle.us-east-1.api.aws', Type: 'A' })
    const routes = ofType(l, 'AWS::EC2::Route').map(([, x]) => x.Properties)
    expect(routes.map((x) => x?.DestinationCidrBlock)).toEqual(['10.91.0.0/24', '10.91.0.0/24'])
    expect(JSON.stringify(routes)).toContain('Fn::Split')
    // Without nat-dns the link stack has no DNS Firewall rule (the VPC resolver answers the private hosted zone).
    expect(ofType(l, 'AWS::Route53Resolver::FirewallRuleGroupAssociation')).toEqual([])
  })
  it('nat-dns: the link stack, not the router stack, allows the name, before the router\'s BLOCK rule (B1)', () => {
    const app2 = new App({ outdir: testTempDir('infra-mantle-link-dns') })
    const remote2 = new MantleRegionStack(app2, 'llmar-mantle-us-east-1', { env: { account: ACCOUNT, region: 'us-east-1' }, prefix: 'llmar', homeRegion: REGION, region: 'us-east-1',
      cidr: '10.91.0.0/24', boundary: s.accounts.boundary, tags: s.tags })
    const link2 = new MantleLinkStack(app2, 'llmar-mantle-link-us-east-1', { env: { account: ACCOUNT, region: REGION }, prefix: 'llmar', homeRegion: REGION, region: 'us-east-1',
      cidr: '10.91.0.0/24', peeringId: remote2.peering.ref, natDns: true, dnsPriority: mantleLinkDnsPriority(0), tags: s.tags })
    Validations.of(app2).addPlugins(new AwsSolutionsChecks(app2))
    expect(() => app2.synth()).not.toThrow()
    const t = Template.fromStack(link2).toJSON()
    const lr = t.Resources as Res
    expect(ofType(lr, 'AWS::Route53Resolver::FirewallDomainList').map(([, x]) => x.Properties?.Domains)).toEqual([['bedrock-mantle.us-east-1.api.aws']])
    expect(ofType(lr, 'AWS::Route53Resolver::FirewallRuleGroup')[0]?.[1].Properties?.FirewallRules).toEqual([expect.objectContaining({ Action: 'ALLOW', Priority: 100 })])
    const assoc = ofType(lr, 'AWS::Route53Resolver::FirewallRuleGroupAssociation')[0]?.[1].Properties
    expect(assoc?.Priority).toBe(900)
    expect(assoc?.Priority).toBeLessThan(1000) // the router's association (and its BLOCK rule) comes after
    // The router VPC id comes from the router stack's SSM parameter; the stack depends on the remote stack's peering,
    // so it is deployed after the zone exists and destroyed before it goes.
    expect(JSON.stringify(t.Parameters)).toContain('/llmar/router/vpc-id')
    expect(JSON.stringify(ofType(lr, 'AWS::EC2::Route'))).toMatch(/ExportsReader|Peering/i)
  })
})

describe('the Account role template (account side)', () => {
  const text = readFileSync(new URL('../templates/bedrock-account-role.yaml', import.meta.url), 'utf8')
  it('Marketplace: Subscribe and ViewSubscriptions only (N1); optional aws:SourceVpce limit (N2)', () => {
    expect(text).not.toContain('Unsubscribe')
    expect(text).toContain('[aws-marketplace:Subscribe, aws-marketplace:ViewSubscriptions]')
    expect(text).toMatch(/RouterVpcEndpointIds:\n\s+Type: CommaDelimitedList\n\s+Default: ''/)
    expect(text).toMatch(/- !If\n\s+- HasSourceVpce\n\s+- Sid: OnlyThroughRouterEndpoints\n\s+Effect: Deny/)
    expect(text).toContain("StringNotEquals: { 'aws:SourceVpce': !Ref RouterVpcEndpointIds }")
  })
})

describe('the API key user template (account side, ADR 0008)', () => {
  const text = readFileSync(new URL('../templates/bedrock-account-key-user.yaml', import.meta.url), 'utf8')
  it('one IAM user: CallWithBearerToken on *, CreateInference on the Region\'s default project; nothing else', () => {
    expect(text.match(/Type: AWS::IAM::\w+/g)).toEqual(['Type: AWS::IAM::User'])
    expect(text.match(/Action: [^\n]+/g)).toEqual(['Action: bedrock-mantle:CallWithBearerToken', 'Action: bedrock-mantle:CreateInference'])
    expect(text).toContain("Resource: !Sub 'arn:${AWS::Partition}:bedrock-mantle:${MantleRegion}:${AWS::AccountId}:project/default'")
    expect(text).not.toMatch(/LoginProfile|AccessKey|ManagedPolicyArns|AmazonBedrock/)
  })
})

describe('API key Accounts (-c mantleApiKeys=on, ADR 0008)', () => {
  const KEYS = { ...ACCTS, mantleApiKeys: 'on', providerEgressMode: 'nat-dns', providerEgressAzs: '1', providerHosts: '*' }
  const bearer = { Principal: '*', Action: ['bedrock-mantle:CallWithBearerToken', 'bedrock-mantle:CreateInference'], Resource: '*', Condition: { StringEquals: { 'aws:PrincipalAccount': [B, C] } } }
  const endpoint = (res: Res, svc: string) => ofType(res, 'AWS::EC2::VPCEndpoint').find(([, x]) => JSON.stringify(x.Properties?.ServiceName).includes(svc))?.[1]
  const envOf = (res: Res) => Object.fromEntries(ofType(res, 'AWS::ECS::TaskDefinition')[0]![1].Properties!.ContainerDefinitions[0].Environment.map((x: any) => [x.Name, x.Value]))
  it('settings: off by default; on needs other accounts and a Mantle endpoint', () => {
    expect(settings(ACCTS).mantleApiKeys).toBe(false)
    expect(settings({ ...ACCTS, mantleApiKeys: 'on' }).mantleApiKeys).toBe(true)
    expect(() => settings({ mantle: 'on', mantleApiKeys: 'on' })).toThrow(/accountIds or accountOrgIds/)
    expect(() => settings({ accountIds: B, mantleApiKeys: 'on' })).toThrow(/bedrock-mantle endpoint/)
    expect(() => settings({ ...ACCTS, mantleApiKeys: 'yes' })).toThrow(/mantleApiKeys/)
  })
  const on = router(settings(KEYS), true)
  const off = router(settings({ ...KEYS, mantleApiKeys: 'off' }))
  it('synthesizes with cdk-nag', () => { expect(() => on.app.synth()).not.toThrow() })
  it('the deploy Region\'s bedrock-mantle endpoint admits bearer calls of the boundary\'s accounts only with the flag; bedrock-runtime never', () => {
    expect(endpoint(on.res, 'bedrock-mantle')?.Properties?.PolicyDocument.Statement).toContainEqual(expect.objectContaining({ Sid: 'ApiKeyAccounts', ...bearer }))
    expect(JSON.stringify(endpoint(off.res, 'bedrock-mantle'))).not.toContain('CallWithBearerToken')
    expect(JSON.stringify(endpoint(on.res, 'bedrock-runtime'))).not.toContain('CallWithBearerToken')
    // The existing statements are unchanged: the flag only adds one.
    const without = (st: any[]) => st.filter((x) => x.Sid !== 'ApiKeyAccounts')
    expect(without(endpoint(on.res, 'bedrock-mantle')?.Properties?.PolicyDocument.Statement)).toEqual(endpoint(off.res, 'bedrock-mantle')?.Properties?.PolicyDocument.Statement)
  })
  it('an Organization boundary: the statement conditions on aws:PrincipalOrgID', () => {
    const org = router(settings({ accountOrgIds: 'o-abcdefghij', mantle: 'on', mantleApiKeys: 'on' })).res
    expect(endpoint(org, 'bedrock-mantle')?.Properties?.PolicyDocument.Statement).toContainEqual(expect.objectContaining({ Sid: 'ApiKeyAccountsOrg', Condition: { StringEquals: { 'aws:PrincipalOrgID': ['o-abcdefghij'] } } }))
  })
  it('the task role reads <prefix>/accounts/* only through the secretsmanager endpoint, which admits only the task role', () => {
    const pol = ofType(on.res, 'AWS::IAM::Policy').find(([id]) => id.startsWith('TaskRoleAccountKeys'))?.[1]
    expect(pol?.Properties?.PolicyDocument.Statement).toEqual([expect.objectContaining({ Sid: 'AccountKeys', Action: 'secretsmanager:GetSecretValue',
      Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':secretsmanager:ap-southeast-1:', { Ref: 'AWS::AccountId' }, ':secret:llmar/accounts/*']] },
      Condition: { StringEquals: { 'aws:SourceVpce': expect.anything() } } })])
    const boundary = JSON.stringify(ofType(on.res, 'AWS::IAM::ManagedPolicy').find(([, x]) => x.Properties?.ManagedPolicyName === 'llmar-router-boundary')?.[1].Properties?.PolicyDocument)
    expect(boundary).toContain('"Sid":"AccountKeys"')
    const sm = endpoint(on.res, 'secretsmanager')?.Properties?.PolicyDocument.Statement as any[]
    expect(sm.some((x) => JSON.stringify(x.Resource).includes('llmar/accounts/*') && x.Condition.ArnEquals['aws:PrincipalArn'])).toBe(true)
    expect(envOf(on.res).ROUTER_ACCOUNT_KEY_PREFIX).toBe('llmar')
    expect(envOf(off.res).ROUTER_ACCOUNT_KEY_PREFIX).toBeUndefined()
    expect(ofType(off.res, 'AWS::IAM::Policy').some(([id]) => id.startsWith('TaskRoleAccountKeys'))).toBe(false)
    expect(JSON.stringify(off.res)).not.toContain('llmar/accounts/')
  })
  it('without an egress mode the flag still gets a secretsmanager endpoint (keys only)', () => {
    const bare = router(settings({ ...ACCTS, mantleApiKeys: 'on' })).res
    expect(endpoint(bare, 'secretsmanager')).toBeDefined()
    expect(JSON.stringify(endpoint(bare, 'secretsmanager'))).not.toContain('llmar/providers/')
  })
  it('the console reads the key prefix from the router\'s parameter (none = off)', () => {
    const params = (res: Res) => Object.fromEntries(ofType(res, 'AWS::SSM::Parameter').map(([, x]) => [x.Properties?.Name, x.Properties?.Value]))
    expect(params(on.res)['/llmar/router/account-key-prefix']).toBe('llmar')
    expect(params(off.res)['/llmar/router/account-key-prefix']).toBe('none')
  })
  it('the remote bedrock-mantle endpoint gets the same statement with the flag', () => {
    const mk = (id: string, apiKeys: boolean) => Template.fromStack(new MantleRegionStack(new App({ outdir: testTempDir(`infra-mantle-region-${id}`) }), id, { env: { account: ACCOUNT, region: 'us-east-1' }, prefix: 'llmar', homeRegion: REGION, region: 'us-east-1',
      cidr: '10.91.0.0/24', boundary: settings(KEYS).accounts.boundary, apiKeys, tags: {} })).toJSON().Resources as Res
    expect(endpoint(mk('keys-on', true), 'bedrock-mantle')?.Properties?.PolicyDocument.Statement).toContainEqual(expect.objectContaining({ Sid: 'ApiKeyAccounts', ...bearer }))
    expect(JSON.stringify(endpoint(mk('keys-off', false), 'bedrock-mantle'))).not.toContain('CallWithBearerToken')
  })
})

describe('API key Accounts in any account (-c mantleApiKeyAccounts=any, ADR 0009)', () => {
  const KEYS = { ...ACCTS, mantleApiKeys: 'on', providerEgressMode: 'nat-dns', providerEgressAzs: '1', providerHosts: '*' }
  const ANY = { ...KEYS, mantleApiKeyAccounts: 'any' }
  const endpoint = (res: Res, svc: string) => ofType(res, 'AWS::EC2::VPCEndpoint').find(([, x]) => JSON.stringify(x.Properties?.ServiceName).includes(svc))?.[1]
  const statements = (res: Res, svc: string) => endpoint(res, svc)?.Properties?.PolicyDocument.Statement as any[]
  const envOf = (res: Res) => Object.fromEntries(ofType(res, 'AWS::ECS::TaskDefinition')[0]![1].Properties!.ContainerDefinitions[0].Environment.map((x: any) => [x.Name, x.Value]))
  const params = (res: Res) => Object.fromEntries(ofType(res, 'AWS::SSM::Parameter').map(([, x]) => [x.Properties?.Name, x.Properties?.Value]))
  const unconditioned = { Sid: 'ApiKeyAccounts', Effect: 'Allow', Principal: '*', Action: ['bedrock-mantle:CallWithBearerToken', 'bedrock-mantle:CreateInference'], Resource: '*' }
  it('settings: boundary by default (no field); any goes into the boundary; any needs mantleApiKeys=on; bad values refused', () => {
    expect(settings(KEYS).accounts.boundary).not.toHaveProperty('apiKeyAccounts')
    expect(settings({ ...KEYS, mantleApiKeyAccounts: 'boundary' }).accounts.boundary).toEqual(settings(KEYS).accounts.boundary)
    expect(settings(ANY).accounts.boundary).toEqual({ ...settings(KEYS).accounts.boundary, apiKeyAccounts: 'any' })
    expect(() => settings({ ...ACCTS, mantleApiKeyAccounts: 'any' })).toThrow(/mantleApiKeyAccounts: any needs -c mantleApiKeys=on/)
    expect(() => settings({ ...KEYS, mantleApiKeyAccounts: 'all' })).toThrow(/mantleApiKeyAccounts: 'boundary' \| 'any', got 'all'/)
    // any: no accountIds or accountOrgIds needed (still a Mantle endpoint).
    expect(settings({ mantle: 'on', mantleApiKeys: 'on', mantleApiKeyAccounts: 'any' }).accounts.boundary).toEqual({ accountIds: [], orgIds: [], rolePrefix: '', regions: [], apiKeyAccounts: 'any' })
    expect(() => settings({ mantle: 'on', mantleApiKeys: 'on' })).toThrow(/accountIds or accountOrgIds/)
    expect(() => settings({ mantleApiKeys: 'on', mantleApiKeyAccounts: 'any' })).toThrow(/bedrock-mantle endpoint/)
  })
  const any = router(settings(ANY), true)
  const bounded = router(settings(KEYS))
  it('synthesizes with cdk-nag', () => { expect(() => any.app.synth()).not.toThrow() })
  it('the deploy Region\'s bedrock-mantle endpoint: one API key statement without a condition; every other statement unchanged', () => {
    const st = statements(any.res, 'bedrock-mantle')
    expect(st.filter((x) => x.Sid?.startsWith('ApiKeyAccounts'))).toEqual([unconditioned])
    const others = (s: any[]) => s.filter((x) => !x.Sid?.startsWith('ApiKeyAccounts'))
    expect(others(st)).toEqual(others(statements(bounded.res, 'bedrock-mantle')))
    // The role-prefix statement still conditions on the boundary's accounts and the prefix.
    expect(st).toContainEqual(expect.objectContaining({ Condition: { StringEquals: { 'aws:PrincipalAccount': [B, C] }, ArnLike: { 'aws:PrincipalArn': 'arn:aws:iam::*:role/llmar-bedrock-*' } } }))
  })
  it('bedrock-runtime, STS, the task role\'s AssumeRole and its permissions boundary are unchanged', () => {
    for (const svc of ['bedrock-runtime', '.sts']) expect(endpoint(any.res, svc)).toEqual(endpoint(bounded.res, svc))
    const pol = (res: Res) => ofType(res, 'AWS::IAM::Policy').find(([id]) => id.startsWith('TaskRoleAccounts'))?.[1]
    expect(pol(any.res)).toEqual(pol(bounded.res))
    const pb = (res: Res) => ofType(res, 'AWS::IAM::ManagedPolicy').find(([, x]) => x.Properties?.ManagedPolicyName === 'llmar-router-boundary')?.[1]
    expect(pb(any.res)).toEqual(pb(bounded.res))
  })
  it('the router and the console learn the mode with the boundary (env and SSM parameter)', () => {
    expect(JSON.parse(envOf(any.res).ROUTER_ACCOUNT_BOUNDARY)).toMatchObject({ apiKeyAccounts: 'any' })
    expect(JSON.parse(envOf(bounded.res).ROUTER_ACCOUNT_BOUNDARY)).not.toHaveProperty('apiKeyAccounts')
    expect(JSON.parse(params(any.res)['/llmar/router/account-boundary'])).toMatchObject({ apiKeyAccounts: 'any' })
    expect(JSON.parse(params(bounded.res)['/llmar/router/account-boundary'])).not.toHaveProperty('apiKeyAccounts')
  })
  it('an Organization boundary with any: the same single unconditioned statement (no Org statement)', () => {
    const org = router(settings({ accountOrgIds: 'o-abcdefghij', mantle: 'on', mantleApiKeys: 'on', mantleApiKeyAccounts: 'any' })).res
    expect(statements(org, 'bedrock-mantle').filter((x) => x.Sid?.startsWith('ApiKeyAccounts'))).toEqual([unconditioned])
  })
  it('no other accounts at all: the task role statement and the unconditioned API key statement only; no STS endpoint', () => {
    const lone = router(settings({ mantle: 'on', mantleApiKeys: 'on', mantleApiKeyAccounts: 'any' })).res
    const st = statements(lone, 'bedrock-mantle')
    expect(st).toHaveLength(2)
    expect(st).toContainEqual(unconditioned)
    expect(endpoint(lone, '.sts')).toBeUndefined()
  })
  it('the remote bedrock-mantle endpoint gets the unconditioned statement too; its other statements unchanged', () => {
    const mk = (id: string, c: Record<string, string>) => Template.fromStack(new MantleRegionStack(new App({ outdir: testTempDir(`infra-mantle-region-${id}`) }), id, { env: { account: ACCOUNT, region: 'us-east-1' }, prefix: 'llmar', homeRegion: REGION, region: 'us-east-1',
      cidr: '10.91.0.0/24', boundary: settings(c).accounts.boundary, apiKeys: true, tags: {} })).toJSON().Resources as Res
    const a = statements(mk('any', ANY), 'bedrock-mantle')
    const b = statements(mk('bounded', KEYS), 'bedrock-mantle')
    expect(a.filter((x) => x.Sid?.startsWith('ApiKeyAccounts'))).toEqual([unconditioned])
    expect(a.filter((x) => !x.Sid?.startsWith('ApiKeyAccounts'))).toEqual(b.filter((x) => !x.Sid?.startsWith('ApiKeyAccounts')))
  })
})
