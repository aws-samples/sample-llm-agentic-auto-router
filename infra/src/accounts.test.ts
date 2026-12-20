// Bedrock Accounts in the infrastructure (ADR 0006, 0007; task 12-20 multi-account-mantle PR 3): the Account boundary
// context, its enforcement in the router stack (STS endpoint and AssumeRole, permissions boundary, endpoint policies),
// and the private path to bedrock-mantle in another Region (a small VPC there, peering, a private hosted zone).
import { App, Validations, aws_ecr as ecr, aws_ecs as ecs, aws_lambda as lambda } from 'aws-cdk-lib'
import { Template } from 'aws-cdk-lib/assertions'
import { AwsSolutionsChecks } from 'cdk-nag'
import { describe, expect, it } from 'vitest'
import { MantleLinkStack, MantleRegionStack } from './mantle-region.ts'
import { DEFAULT_POLICY_FILE, deployModels } from './models.ts'
import { resolveSettings, ROUTER_SUBNET_CIDRS, type Settings } from './settings.ts'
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
  })
})
