# infra: router stack and admin console stack (CDK, TypeScript)

Step-by-step procedure for deploys, upgrades, checks and rollback: [docs/deploy-runbook.md](../docs/deploy-runbook.md).

This is the CDK app for the router data plane (design: `docs/tasks/11-04-router-dataplane-mvp/design.md` §3/§4). The hop shape was verified end to end in spike V9d (`spikes/apigw-hop`).

```
pnpm install --frozen-lockfile                                       # from the repository root; versions are pinned in pnpm-lock.yaml
pnpm -C infra typecheck && pnpm -C infra test                        # assertions + cdk-nag (AwsSolutions) in-process
cd infra && npx cdk synth -c region=<aws-region> -c account=<account-id>   # any Region with a price catalog
```

## Shape

```
client --Cognito access token in Authorization and x-api-key (scope <prefix>/invoke)--> AgentCore Gateway <prefix>-gw
  (CUSTOM_JWT, scope-only: it authenticates Authorization; members use the `cli` app client, service clients client credentials)
  catch-all rule (every model name) -> target router: inference provider, SigV4 execute-api, managed private endpoint
                        (routingDomain = the execute-api VPC endpoint's DNS name); x-api-key is forwarded unchanged
       router 5XX / connection error / timeout -> request fails (no model fallback or direct Bedrock target)
  -> private REST API <prefix>-api (AWS_IAM, stage v1, ANY /{proxy+}, HTTP_PROXY, streaming, 15 min)
     resource policy: Allow the gateway role via this VPC endpoint; Deny any other endpoint; Deny any other principal
     integration headers: x-router-caller-arn <- context.identity.userArn, x-router-source-vpce <- context.identity.vpceId,
                          x-amz-security-token <- 'redacted' (the gateway session token never reaches the router)
  -> VPC link -> internal NLB (SG with no ingress rules; PrivateLink inbound rules not enforced)
  -> ECS Fargate <prefix>-router (ARM64, private isolated subnets; SG: 8080 from the NLB SG only)
     verifies the x-api-key JWT in process (keys, block lists and caller list polled from the config bucket)
  -> bedrock-runtime / ECR / Logs interface endpoints (+ bedrock-mantle with -c mantle=on) + S3 gateway endpoint (no IGW, no NAT)
  -> with -c providerEgressMode=firewall: registry hostnames on 443 via Network Firewall -> NAT -> IGW (see External provider egress)
  -> with -c providerEgressMode=nat-dns: 443 via NAT -> IGW; the VPC resolves only AWS names and the configured providers' hosts (DNS Firewall)
  -> with -c stateStore=dynamodb: table <prefix>-router-state through a DynamoDB gateway endpoint
```

## Deploy inputs

Nothing about a particular deployment is built into the code. These are all CDK context values (`-c key=value`):

| Key | Default | Notes |
|---|---|---|
| `region` | none | **Required, explicit.** There is no fallback to the shell's Region. Any Region works: synth checks the policy against the shipped model metadata, and the deploy-time catalog refresh captures the Region's prices and availability (see [Dynamic catalog](#dynamic-catalog-refresh-and-grants)). Regions outside the `azIds` table need `-c azIds`. |
| `account` | none | **Required.** Sets the stack's `env.account`, so CDK refuses credentials for any other account. `-c account=env` explicitly opts in to the CLI credentials' account. |
| `azIds` | per-Region table in `src/settings.ts` | Two AZ IDs supported by AgentCore Gateway managed private endpoints. Required for Regions not in the table. |
| `prefix` | `llmar` | Prefix for physical names, the Cognito scope and the domain. **Use one unique per deployment** in an account and Region. The gateway role's trust policy is scoped to `gateway/<prefix>-gw-*` (it cannot name the gateway itself without a cycle), so two deployments sharing a prefix could assume each other's gateway role. |
| `tags` | `{"Project":"llm-auto-router","Purpose":"mvp"}` | A JSON object merged over the defaults, e.g. `-c tags='{"Owner":"team-x"}'`. |
| `policyFile` | `packages/router/config/policy.default.json` | Validated against the shipped model metadata at synth (ids, dialects, cache TTLs). The deploy-time refresh then fails the deploy if the Region does not offer one of its models, and the router validates it again at boot. |
| `catalogFile` | none | Optional: a catalog you captured (see `packages/pricing/README.md`), for offline deploys. It is passed to the router as its boot catalog and sets which models `allowedModelUniverse=catalog` covers. |
| `providersFile` | none | Optional: the initial provider registry (`packages/pricing/src/providers.ts`; ADRs `docs/adr/0001-external-providers-same-dialect.md`, `0002-console-managed-providers.md`, `0003-nat-dns-egress.md`), baked into the configuration like the policy. Admins can then edit providers in the console (Providers page), which overrides it. It declares OpenAI- or Anthropic-compatible endpoints other than Bedrock, their auth and their models' prices; a deployed registry needs `https` endpoints and either `managed` secrets (the key an admin enters in the console) or Secrets Manager `arn` secrets in the deploy's account and Region (no `env` secrets). The policy may then name `<provider>/<model>` ids. Registry models are never IAM-granted and never part of `allowedModelUniverse`. Prompts sent to these models leave AWS's boundary to wherever the endpoint runs. |
| `providerEgress` | none | Comma list of IPv4 `<cidr>[:<port>]` (port 443 by default): router security-group egress to private provider endpoints (peering, PrivateLink, VPN). Routes and private DNS for them are yours to set up (see [Self-hosted models on AWS](#self-hosted-models-on-aws-vllm-sglang)). Nothing wider than `/8`. Used by every `providerEgressMode`. |
| `providerEgressMode` | none | The egress boundary's mode (ADR 0002). Without it the deployment allows no providers other than Bedrock, from a `providersFile` or the console. Required with a `providersFile`; may also be set without one, so admins can add providers in the console. `private`: provider endpoints only through `providerEgress`, no internet path. `firewall`: NAT gateway behind an AWS Network Firewall that passes TLS on 443 to `providerHosts` and the `providersFile` hostnames only. `nat-dns`: NAT gateway with router egress 443 to `0.0.0.0/0`, and a Route 53 Resolver DNS Firewall on the VPC that resolves only AWS service names (`*.amazonaws.com`) and the exact hosts of the providers in the active configuration, kept in sync at every console activation without a deploy: much cheaper than `firewall`, but filtering by DNS only (see the residual risk in [External provider egress](#external-provider-egress)). `bring-your-own`: router egress 443 to `0.0.0.0/0` (or only the `providerEgress` CIDRs), with your own route and filtering. Any mode adds a secretsmanager endpoint and lets the router read, and the console API write, `<prefix>/providers/*` secrets. See [External provider egress](#external-provider-egress). |
| `providerHosts` | none | `firewall`, `nat-dns` or `bring-your-own` only: the ceiling of what providers may ever reach, as a comma list of hostnames (`api.example.com`) or `*.<domain>` patterns (any name under the domain, never the domain itself), or `*` alone (any host; `nat-dns` and `bring-your-own` only), with which you delegate the choice of destinations to console admins. Console-managed providers must lie inside it. `firewall` allowlists the patterns themselves (with the `providersFile` hostnames). `nat-dns` resolves only the configured providers' exact hosts inside it. Both need a non-empty ceiling (this or `providersFile` hostnames). `bring-your-own` only checks console providers against it. Changing it needs a deploy: it is the deployer's boundary, not the admin's. |
| `providerEgressAzs` | none | `firewall` and `nat-dns` only, and required there: `1` = one NAT gateway (and, with `firewall`, one firewall endpoint) in the first `azIds` AZ, used by both router subnets; `2` = one per AZ. See the cost notes in [External provider egress](#external-provider-egress). |
| `providerEgressAck` | none | `bring-your-own` only, and required there: `unfiltered`, acknowledging that this stack does not filter that egress. |
| `allowedModelUniverse` | `policy` | Models the router may invoke, and so the models an admin can put in a console policy. `policy` is the policy file's models; `catalog` is every model the Region is known to offer (its bundled catalog or `catalogFile`; in a Region without either, the shipped global models); a comma list adds those model ids (shipped metadata) to the policy file's models. Models an admin confirms later in the console are granted on top of this base without a redeploy (dynamic grants). The task role's grants, `ROUTER_MODEL_UNIVERSE` and the console's allowed list all follow it. Pass the same value on every router deploy: after a narrower one, requests that the active console policy routes to a dropped model fail with 400 `pin-not-allowed`, so remove those models from the policy first. Redeploy the console after the router, since it reads the list at deploy. |
| `routerDesiredCount` | `0` | Deploy at 0, run the anonymous-denial checks (E0), then redeploy with 1. More than 1 needs `stateStore=dynamodb`; synth refuses it otherwise. |
| `routerAutoscale` | none | `<min>,<max>`: Application Auto Scaling target tracking on the service's average CPU instead of a fixed `routerDesiredCount` (give one or the other). The template then has no desired count, so a deploy keeps the scaled count. More than one task needs `stateStore=dynamodb`. Scale-out cooldown 60 s, scale-in 300 s. |
| `routerScaleCpu` | `60` | CPU target in percent (10–90) for `routerAutoscale`. One 1-vCPU task uses about 0.46% per short streamed request/s and saturates near 210 RPS ([load test](../docs/experiments/router-loadtest.zh-CN.md)). |
| `mantle` | `off` | `on`: the Mantle Bedrock service in the deploy Region (models with `service: "mantle"`, e.g. `openai.gpt-6-astra`). Adds a bedrock-mantle interface endpoint (private DNS, policy: task role only), its name `bedrock-mantle.<region>.api.aws` to the `nat-dns` allow list, and Mantle discovery to catalog-refresh (`GET /v1/models`, prices from the Region's mantle SKUs; ids bedrock-runtime also uses are refused). First check that the Region offers the endpoint service: `aws ec2 describe-vpc-endpoint-services --region <region> --service-names com.amazonaws.<region>.bedrock-mantle`; CloudFormation fails where it does not. Discovered Mantle models are pending until an admin confirms them. |
| `accountIds`, `accountOrgIds` | none | The Account boundary (ADR 0007): comma lists of AWS account ids or Organization ids (`o-…`) whose roles the router may assume. Adds an STS interface endpoint, a task-role statement `sts:AssumeRole` on `arn:aws:iam::*:role/<accountRolePrefix>*` limited by `aws:ResourceAccount` / `aws:ResourceOrgID` (also in the permissions boundary), and endpoint-policy statements on bedrock-runtime and bedrock-mantle admitting those roles' sessions (`aws:PrincipalAccount` / `aws:PrincipalOrgID` + the role ARN pattern). See `docs/bedrock-accounts.md`. |
| `accountRolePrefix` | `<prefix>-bedrock-` with accounts | Account roles' name prefix. |
| `accountRegions` | none | Regions other than the deploy Region that Accounts may be in (Mantle models only there). Each adds stacks `<prefix>-mantle-<region>` (small isolated VPC, bedrock-mantle endpoint with the boundary's policy and an SG admitting the router subnets on 443, inter-Region peering, a private hosted zone for `bedrock-mantle.<region>.api.aws` associated with the router VPC) and `<prefix>-mantle-link-<region>` (router subnet routes and, with nat-dns, the DNS Firewall rule allowing that name), plus router SG egress 443 to that VPC, `ROUTER_ACCOUNT_REGION_CIDRS` (the router calls a Region's bedrock-mantle only while its name resolves inside that CIDR), Mantle grants in that Region in the permissions boundary, and Mantle discovery there. Deploy the router stack, then `-mantle-<region>`, then `-mantle-link-<region>`; destroy in reverse (docs/bedrock-accounts.md). |
| `accountRegionCidrs` | `10.91.0.0/24`, `10.92.0.0/24`, … | `<region>:<10.x.y.0/24>,...`: the remote VPCs' CIDRs (never the router VPC's `10.90.0.0/24`). |
| `mantleApiKeys` | `off` | `on`: API key Accounts (ADR 0008; docs/bedrock-accounts.md section 5). Both kinds of bedrock-mantle endpoint (the deploy Region's with `mantle=on`, and each `<prefix>-mantle-<region>` stack's) gain one statement: principal `*`, `bedrock-mantle:CallWithBearerToken` and `CreateInference`, condition `aws:PrincipalAccount` in `accountIds` (or `aws:PrincipalOrgID` in `accountOrgIds`), no role-name condition. The task role may read Secrets Manager `<prefix>/accounts/*` (GetSecretValue, only through the secretsmanager endpoint, which is created if no provider secret needs it, and whose policy admits only the task role); the router gets `ROUTER_ACCOUNT_KEY_PREFIX`; the router stack's SSM parameter `/<prefix>/router/account-key-prefix` (`none` when off) turns on the console's write-only rights on that prefix and `sts:GetAccessKeyInfo`. Needs `accountIds` or `accountOrgIds`, and a Mantle endpoint (`mantle=on` or `accountRegions`). The bedrock-runtime endpoint policy is unchanged. |
| `mantleApiKeyAccounts` | `boundary` | `any` (ADR 0009; needs `mantleApiKeys=on`): API key Accounts may be in any AWS account but the Home one, so adding one needs no deploy. The API key statement of both kinds of bedrock-mantle endpoint loses its account condition (principal `*`, `CallWithBearerToken` and `CreateInference`, no condition), so those endpoints admit principals of any account, SigV4 callers included (no condition key tells a bearer call apart there); only the router tasks (and the router subnets, for a remote endpoint) can reach them. The task-role and role-prefix statements, the bedrock-runtime and STS endpoints and the AssumeRole grants are unchanged: role Accounts keep the boundary through AssumeRole and validation (on Mantle the unconditioned statement makes the role-prefix statement moot), and every Account's Region must still be the deploy Region or in `accountRegions`. The mode travels in the Account boundary (`apiKeyAccounts: "any"` in `ROUTER_ACCOUNT_BOUNDARY` and the console's SSM parameter); with it `mantleApiKeys=on` no longer needs `accountIds` or `accountOrgIds`. In both directions deploy the router stack, then the console straight after (the console reads the boundary from the router stack's SSM parameter), and edit no Accounts in between. To narrow back to `boundary`: before the deploy, check that the console's Bedrock accounts page marks no API key Account as allowed only by `mantleApiKeyAccounts=any` (otherwise activate a version without them), and check the page again after the console deploy. With such an Account still in force, every new router task refuses the whole active document and serves the baked one: every console-made setting (Accounts, pools and rules, providers, identity mode, lanes and their bindings) is lost until the document validates again. |
| `stateStore` | `memory` | Where the router keeps its per-session routing state. `memory`: in the task's process. `dynamodb`: a table shared by all tasks; needs the `DynamoDbPrefixListId` stack parameter. See [Router state store](#router-state-store). |
| `throttle` | `1000,2000` | API stage throttling `<rate>,<burst>`. API Gateway and Bedrock quotas are shared by everything in the account and Region, so size this to leave room for other workloads. AgentCore Gateway's own rate (200 requests/s per account by default) is lower; see the [runbook](../docs/deploy-runbook.md#72-quotas-and-limits-on-the-request-path). |
| `identityMode` | `observe` | Deploy default for the router's identity mode (`off`, `observe`, `require`). The console can override it per config version. |
| `cliRedirectPorts` | `52817,52818,52819` | Loopback callback ports registered on the `cli` app client for `llmar login` (127.0.0.1 only). |
| `codexOauthPort` | `52820` | The callback port registered for Codex's own sign-in (`gateway_oauth`). Must differ from `cliRedirectPorts`. |
| `cliRefreshDays` | `30` | Refresh-token lifetime of the `cli` client: how long a member's `llmar` sign-in lasts. |
| `packsArchive` | on | `off` skips staging the assessor packs archive that the console reads. |
| `catalogGrantConcurrency` | `1` | Reserved concurrency of `catalog-grant`: one grant sync at a time (async invokes queue and are retried). `none` drops the reservation, for accounts whose Lambda concurrency limit cannot reserve any; concurrent syncs then converge through the conditional `universe.json` write. |

Example:

```
npx cdk deploy -c region=<aws-region> -c account=<account-id> -c prefix=<unique-prefix> \
  -c tags='{"Owner":"<team>"}' --parameters S3PrefixListId=<pl-id>
```

The `S3PrefixListId` stack parameter is the Region's `com.amazonaws.<region>.s3` managed prefix list, used for ECR image layers. Look it up with `aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.<region>.s3`.

With `-c stateStore=dynamodb` the stack has a second parameter, `DynamoDbPrefixListId`: the Region's `com.amazonaws.<region>.dynamodb` managed prefix list (same command, with `.dynamodb`). When the app has more than one stack (`-c console=true`), name the stack in both: `--parameters <prefix>-router:S3PrefixListId=<pl-id> --parameters <prefix>-router:DynamoDbPrefixListId=<pl-id>`.

## IAM

- **Task role.** `bedrock:InvokeModel*` on exactly the router's allowed models: the policy's pool models, failover profiles and observe defaults, plus the models `allowedModelUniverse` adds. It follows the documented cross-Region inference pattern:
  - global profiles: the profile in the deploy Region, the foundation model in that Region, and `arn:aws:bedrock:::foundation-model/<id>` with `aws:RequestedRegion = unspecified`, all tied to the profile ARNs;
  - geographic profiles: the foundation model in any destination Region of the profile.
  There are no wildcard model ARNs for global profiles.
  - **Responses also needs the default project.** The Bedrock User Guide (Responses API, "Using the Responses API on the bedrock-runtime endpoint" > Permissions) says creating a response authorizes `bedrock:InvokeModel` on the account's default project, in addition to the inference target. So the stack grants `bedrock:InvokeModel` on `arn:aws:bedrock:<region>:<account>:project/*`, limited with `bedrock:ModelArn` to the inference profiles of the allowed models that serve Responses (with the default universe, the Responses pool's models).
  - Stored-response management (`GetInvoke`/`CancelInvoke`/`DeleteInvoke`) is not granted.
  - **Mantle models** (catalog entries with `service: "mantle"`, the Mantle Bedrock service at `bedrock-mantle.<region>.api.aws`): `bedrock-mantle:CreateInference` on the account's default project `arn:aws:bedrock-mantle:<region>:<account>:project/default`, limited with the `bedrock-mantle:Model` condition key to the allowed Mantle ids. The shipped universe has none, so the stack grants none; with `-c mantle=on`, catalog-refresh lists Mantle models with `bedrock-mantle:ListModels` on the same project and the catalog-grant Lambda adds the grant when an admin confirms one. The permissions boundary allows `bedrock-mantle:CreateInference` on that project only.
- **Endpoint policies.** The bedrock-runtime endpoint admits only the task role, for `bedrock:InvokeModel*`. With `-c mantle=on`, the bedrock-mantle interface endpoint (private DNS `bedrock-mantle.<region>.api.aws`) admits only the task role, for `bedrock-mantle:CreateInference`. The execute-api endpoint admits only the gateway role, for `execute-api:Invoke`. With `stateStore=dynamodb`, the DynamoDB gateway endpoint admits only the task role, for `dynamodb:GetItem`, `PutItem` and `UpdateItem` on the state table. With a `providersFile` that references Secrets Manager secrets, a secretsmanager interface endpoint admits only the task role, for `secretsmanager:GetSecretValue` on exactly those secrets. With `-c mantleApiKeys=on`, both kinds of bedrock-mantle endpoint also admit bearer-token calls (`bedrock-mantle:CallWithBearerToken`, `CreateInference`) from principals of the Account boundary's accounts (ADR 0008), and the secretsmanager endpoint admits the task role for `<prefix>/accounts/*`. With `-c mantleApiKeyAccounts=any` that statement has no account condition: principals of any AWS account (ADR 0009).
- **Default security group.** It is stripped of all rules (`restrictDefaultSecurityGroup`, a small CDK custom resource).
- **Gateway role.** Only `execute-api:Invoke` on the router API stage, including model discovery through the router. It has no Bedrock invoke or connector-discovery grants.
- **Task role permissions boundary** (`<prefix>-router-boundary`). Allows Bedrock invoke on the Region's inference profiles, foundation models and the default project, and reads of the config document, the identity objects and `catalog/current.json`, `catalog/universe.json`, `catalog/versions/*`. Nothing else, so no policy attached to the task role, CloudFormation-managed or dynamic, can exceed it. With `stateStore=dynamodb` the boundary and the role both gain one statement: the three item actions on the state table, with `aws:SourceVpce` equal to the stack's DynamoDB endpoint. With provider secrets they both gain `secretsmanager:GetSecretValue` on exactly the registry's secret ARNs, with `aws:SourceVpce` equal to the secretsmanager endpoint.
- **Catalog functions.**
  - `catalog-refresh`: `pricing:GetProducts`, `bedrock:ListInferenceProfiles`, `bedrock:ListFoundationModels`; read/write of its `catalog/*` objects; read of the config documents; invoke of `catalog-grant`.
  - `catalog-grant`: create/version/delete only the four policies `<prefix>-dyn-models-1..4`; attach/detach them only on the task role (`iam:PolicyARN` condition); read/write `catalog/models.json` and `catalog/universe.json`.
  - `catalog-grant-cleanup`: list, detach and delete those four policies, at stack delete only.
  - The bucket policy lets only `catalog-refresh` write `catalog/versions/*`, `changes/*`, `snapshots/*` and `notices.json`, and only `catalog-grant` write `catalog/universe.json`.

## Dynamic catalog (refresh and grants)

Prices, availability and model metadata live in the config bucket under `catalog/`, not in the code. The router,
console and usage ingest read them (`packages/pricing/README.md`, "Dynamic catalog building blocks", has the object
contracts).

- **`catalog-refresh`** runs daily at 03:00 UTC, on demand from the console ("refresh now"), and once per deploy
  before the ECS service starts. Each run:
  - captures the Price List rows and the Region's inference profiles and foundation models;
  - adds models it has not seen as `pending` or `unclassified`, and updates its API-derived fields;
  - builds a catalog from the `confirmed` models.
  It publishes a new immutable version (`catalog/versions/<YYYY-MM-DD.N>.json`, with a change log) only when the
  content changed and no blocking notice applies. A refresh after a console rollback does not publish (`held`)
  until an admin refresh resumes it. Published versions always sort after the Region's bundled catalog version (for example
  `2026-11-16.2` or later in us-west-2, whose bundled catalog is `2026-11-16.1`), so a version label never names two catalogs.
- **`catalog-grant`** turns `confirmed` models outside the CloudFormation base grant into exact-ARN invoke statements.
  Those are admin-added models, or shipped models an admin confirmed. It writes them into
  `<prefix>-dyn-models-1..4` on the task role, without a redeploy, and then records them in `catalog/universe.json`.
  An un-confirmed model leaves the universe first; its grant is removed one router config poll later (35 s,
  `UNCONFIRM_DELAY_MS`), so no router still routes to it when the grant goes.
- **Concurrent writers.** Every write to `catalog/` is conditional (If-Match / If-None-Match). A writer that loses
  re-reads and retries, so an admin edit made during a refresh is kept. The bucket policy allowlists the writers of each
  key (refresh, grant, console-api, the cleanup function), for writes and deletes; the stack's auto-delete-objects
  provider may delete everything at teardown. Noncurrent object versions under `catalog/` expire after 30 days.
- **Models in use stay granted.** A model the active or baked configuration uses (a pool model, failover, observe
  default or the assessor model) keeps its grant whatever its models.json state, and the console refuses to un-confirm
  it (`model-in-policy`). Confirming a model asks for a manual refresh: the model is granted once it is published (grant
  status `awaiting-catalog` until then); while the catalog is held after a rollback, confirm answers `catalog-held`. A
  rollback to a version the configuration in force does not validate against answers `rollback-invalid`.
- **Cost.** A few Price List API pages and two Bedrock list calls a day, plus one Lambda run each. The snapshots
  (`catalog/snapshots/`, about 50 KB each) accumulate; delete old ones if you like.

**Troubleshooting: the deploy fails at `CatalogDeployRefresh`.** The deploy-time refresh fails only on models the
deploy itself introduces: the baked policy's models (pools, failovers, observe defaults), the assessor model, and the
base universe (`allowedModelUniverse`), when the catalog that will be in force (the new one, or the current one when
nothing is published) lacks them. The status reason lists them, for example `catalog-refresh (deploy, <region>): not
published: policy model global.x.y is missing from the catalog: not offered in <region>`. Remove the model from the
policy file or the universe (or deploy to a Region that offers it) and deploy again. Live state (a model the console's
active policy uses, an incomplete Bedrock listing, a rollback hold) is recorded in `catalog/notices.json` but never
fails a deploy, and inputs that passed once (`catalog/deploy-inputs.json`) never fail a later re-run, so a CloudFormation
rollback that re-runs an earlier deploy's refresh cannot fail on live state. `listing-incomplete` means the Bedrock
listing missed many confirmed models compared with the last published catalog; if the removals are real, run a manual
refresh with `acceptIncomplete`:

```
aws lambda invoke --function-name <prefix>-catalog-refresh --payload '{"mode":"manual","acceptIncomplete":true}' \
  --cli-binary-format raw-in-base64-out /dev/stdout
```

`catalog/notices.json` always holds the latest refresh's outcome and notices.

## Router state store

The router keeps per-session routing state: which model a conversation lineage is on, and cache-warmth records. It
holds no prompt content. `-c stateStore` chooses where:

- **`memory`** (default). The state lives in the task's process. A restart or a deploy loses it, and the router starts
  routing cold, which costs cache hits, not correctness. Two tasks would each keep their own state: a lineage's requests
  would land on different tasks and lose cache stickiness. So synth refuses `routerDesiredCount` above 1 in this mode.
- **`dynamodb`**. The stack adds:
  - the table `<prefix>-router-state`: partition key `pk`, on-demand billing, items expired by TTL (attribute `exp`),
    default encryption at rest, no stream, no point-in-time recovery (the state is short-lived and rebuilt by the next
    requests);
  - a DynamoDB gateway endpoint on the private subnets' route tables, and a router security group rule for port 443 to
    the `DynamoDbPrefixListId` prefix list;
  - the task role grant and endpoint policy described under [IAM](#iam);
  - the router environment variable `ROUTER_STATE_TABLE` and the stack output `StateTableName`.

  Every task then reads and writes the same state, and it survives restarts and deploys.

To switch an existing deployment, add `-c stateStore=dynamodb` and the `DynamoDbPrefixListId` parameter to the usual
deploy command; pass both on every later deploy. The deploy replaces the router tasks, and the new ones start with an
empty table. Switching back to `memory` deletes the table and the endpoint.

**Cost.** The table is billed per read and write request and for the little storage it holds (on-demand mode); it has
no fixed hourly charge. AWS makes no additional charge for gateway endpoints.

## Deploys and task stops

A deploy replaces router tasks: the new task starts and passes its health checks first, then the old one is stopped.
LLM streams run for minutes, so the old task is given as long as Fargate allows:

1. ECS deregisters the old task from the NLB target group. For the 30-second deregistration delay the task serves as
   usual; the NLB sends it no new connections and leaves the open ones alone.
2. ECS sends SIGTERM. The router stops accepting connections and lets in-flight requests finish for 105 seconds
   (`ROUTER_SHUTDOWN_GRACE_MS`).
3. The router then ends the requests still running, so that each writes its log line with the usage billed so far, and
   exits. ECS sends SIGKILL 120 seconds after SIGTERM (the container's `stopTimeout`, the Fargate maximum).

A stream that is running when a deploy starts therefore has about 135 seconds to finish. A longer one is cut, and the
client has to retry. Each task stop adds up to 150 seconds to a deploy. The target group keeps
`deregistration_delay.connection_termination.enabled` at `false`; with `true` the NLB would close every stream when the
deregistration delay ends, before the router is told to stop.

## In-VPC transport

TLS ends at API Gateway. The VPC link → internal NLB → router task leg is plain HTTP on port 8080, reachable only
through the VPC link (NLB security group without ingress rules, router security group admitting only the NLB).
To encrypt that leg too, add a TLS listener with an ACM certificate to the NLB and change the integration URI to
`https://`; the router itself does not terminate TLS.

## External provider egress

**Who decides what (ADR 0002).** The deployment fixes the egress boundary: `providerEgressMode`, `providerHosts` and `providerEgress`. The router receives it as `ROUTER_PROVIDER_BOUNDARY` and the console reads it from `/<prefix>/router/provider-boundary`. Admins then add, edit and remove providers in the console, inside that boundary: a provider outside it is refused when the configuration is validated, and the network refuses it in any case (firewall rules, DNS Firewall, no route, security group). Provider API keys an admin enters go to Secrets Manager as `<prefix>/providers/<provider id>`. The console API may create, update, describe and delete only those secrets and never reads them. The router may read only those and the `providersFile`'s `arn` secrets, and only through the secretsmanager endpoint.


Providers in the `providersFile` registry are reached as `-c providerEgressMode` says (design `docs/tasks/11-28-external-providers` §5, ADR `docs/adr/0001-external-providers-same-dialect.md`). Hostname vs. address cannot be told apart at synth, so the mode is a declaration: synth refuses a registry without one.

| Mode | Internet path | Router SG egress | What synth checks |
|---|---|---|---|
| `private` | none (no IGW, NAT or public IPs) | the `providerEgress` CIDRs | every endpoint is covered by a `providerEgress` rule: an IP host inside a rule's CIDR on its port, a hostname on a port some rule opens |
| `firewall` | router subnet → Network Firewall → NAT gateway → IGW | 443 to `0.0.0.0/0`, plus `providerEgress` | `providerEgressAzs` given; the allowlist is the registry's `https` hostnames on 443 (at most 200); IP hosts and other ports must be covered by `providerEgress`, as in `private` |
| `nat-dns` | router subnet → NAT gateway → IGW; names filtered by Route 53 Resolver DNS Firewall | 443 to `0.0.0.0/0`, plus `providerEgress` | as `firewall`, and `providerHosts` may be `*`; the DNS Firewall's provider list follows the active configuration |
| `bring-your-own` | yours: add it to the route tables of the `RouterRouteTableIds` output | 443 to `0.0.0.0/0`, or only `providerEgress` when given | `providerEgressAck=unfiltered`; without `providerEgress`, every endpoint on 443 |

**Firewall architecture.** The firewall sits before the NAT gateway, one of the two layouts in the Network Firewall developer guide ([Architecture with an internet gateway and a NAT gateway](https://docs.aws.amazon.com/network-firewall/latest/developerguide/arch-igw-ngw.html); [knowledge center: Network Firewall with a NAT gateway](https://repost.aws/knowledge-center/network-firewall-set-up-with-nat-gateway)). Alert logs then show the tasks' own addresses, and the internet gateway needs no edge route table. Per AZ (`src/egress.ts`):

```
router subnet RT    0.0.0.0/0 -> firewall endpoint of the AZ (AZ 0 with providerEgressAzs=1)
firewall subnet RT  0.0.0.0/0 -> NAT gateway of the AZ                      (10.90.0.192/28, .208/28)
NAT subnet RT       0.0.0.0/0 -> IGW; <router subnet CIDR> -> its firewall endpoint (return path)   (10.90.0.128/28, .144/28)
```

The new subnets sit beside the router's two isolated `/26` subnets (the layout is in `src/egress.ts`: NAT subnets `10.90.0.128/28` and `.144/28` in both NAT modes, firewall subnets `.192/28` and `.208/28` in `firewall` only, `.160/27` and `.224/27` free), so switching modes never replaces the router subnets, their route tables or the VPC endpoints (the Bedrock endpoint, its private DNS and the S3 gateway routes stay as they are; a test compares them across modes). There is one firewall per AZ sharing one policy: a firewall's `EndpointIds` attribute is unordered, and a single-subnet firewall makes its endpoint selectable with intrinsic functions alone.

**Rules.** One stateful rule group in strict order: a `pass tls … 443 (tls.sni; content:"<host>"; startswith; endswith; nocase; flow:to_server, established)` rule per host, then drops for TCP to other ports, UDP and ICMP. The policy's default actions are `aws:drop_established` and `aws:alert_established`: established flows that match no pass rule (another SNI, no SNI, not TLS) are dropped and logged, while the TCP handshake to 443 is not dropped, so the ClientHello's SNI can be matched. This follows the documented strict-order pattern ([troubleshooting rules](https://docs.aws.amazon.com/network-firewall/latest/developerguide/troubleshooting-rules.html)). It is verified against the documentation and by synth-level tests of the rule string only: the stack has not been deployed in this mode. Alert logs go to `/<prefix>/egress-firewall` (one week). The rule group's capacity is fixed at 250, so a registry change never replaces it.

**Limits of a hostname allowlist.** The firewall matches the TLS SNI, not the destination address: a compromised task could open TLS to any address with an allowed SNI. Nothing inspects inside TLS. If you need more, add Route 53 Resolver DNS Firewall (as `nat-dns` does), TLS inspection, or a proxy through `bring-your-own`. Prompts sent to these providers leave AWS.

**Cost of `firewall`** (on top of [Cost and teardown](#cost-and-teardown)). Per AZ: one Network Firewall endpoint (USD 0.395/hour in the [pricing page](https://aws.amazon.com/network-firewall/pricing/) example, about USD 288/month, plus USD 0.065/GB processed), one NAT gateway and one Elastic IP (about USD 3.60/month). The pricing page waives the NAT gateway's hourly and data-processing charges when it sits in the same path as a standard firewall endpoint, as here. So `providerEgressAzs=1` costs about USD 290/month plus traffic, and `2` about twice that. With `1`, provider egress fails if that AZ does (Bedrock traffic does not use this path), and the other AZ's tasks cross AZs to reach it. Prices vary by Region: re-check them.

**`nat-dns` architecture** (ADR `docs/adr/0003-nat-dns-egress.md`, `src/egress.ts`). The same NAT layer as `firewall`, without the firewall: the IGW, the NAT subnets, their Elastic IPs and NAT gateways have the same construct ids in both modes, so switching between `firewall` and `nat-dns` keeps them (and the public addresses) and only retargets the router routes. Per AZ:

```
router subnet RT    0.0.0.0/0 -> NAT gateway of the AZ (AZ 0 with providerEgressAzs=1)
NAT subnet RT       0.0.0.0/0 -> IGW                                       (10.90.0.128/28, .144/28)
```

The router security group opens TCP 443 to `0.0.0.0/0`; other ports only to the `providerEgress` CIDRs. Hostnames are filtered by one [Route 53 Resolver DNS Firewall](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-dns-firewall.html) rule group, `<prefix>-egress-dns`, associated with the router VPC (association priority 1000). Its rules are evaluated from the lowest priority number up, and the first match decides:

| Priority | Action | Domain list | Domains |
|---|---|---|---|
| 100 | ALLOW | `<prefix>-egress-aws` | `*.amazonaws.com`: every AWS name the VPC resolves (the interface endpoints' private DNS names, the S3 and DynamoDB gateway names, ECR's layer bucket, STS), and `bedrock-mantle.<region>.api.aws` (the Mantle endpoint's private DNS name, outside amazonaws.com) |
| 200 | ALLOW | `<prefix>-egress-providers` | managed at runtime, not by CloudFormation: the exact hosts of the effective configuration's providers |
| 300 | BLOCK (NXDOMAIN) | `<prefix>-egress-all` | `*` |

**The provider list follows the configuration, not the deploy.** `<prefix>-egress-providers` has no `Domains` in the template, so a deploy never rewrites or wipes it. The `<prefix>-provider-dns-sync` function (`packages/catalog-service/src/provider-dns.ts`, outside the VPC) replaces its content (`UpdateFirewallDomains`, `REPLACE`) with the hosts of the configuration the router runs: the active document's `providers` section, else the baked one (`config/baked.json`, from `providersFile`). It lists each `https` provider's exact host. It never lists the ceiling's patterns, never a host outside the ceiling, and no IP literals (they need no DNS). An empty list is sent as the single name `none.provider-dns.invalid`, which never resolves (`.invalid` is reserved). The function waits until the list is `COMPLETE`. It runs:

- at every console activation, synchronously, with the document about to become active, before the console writes `config/active.json`. If the sync fails, nothing is activated and the console shows `provider-dns-sync-failed`. Config and allow list always agree. Redeliver syncs again before it writes. When an activation writes nothing (conflict, failed delivery), the console re-syncs from `config/active.json`. Two activations at the same moment both sync; the later one wins, and the next activation or deploy corrects any race;
- from a deploy-time Trigger, after the config bucket and the baked document, before the router service, whenever the function's version changes: a new image, a new baked document or a new boundary.

Its role may read `config/active.json` and `config/baked.json` and list the bucket (so a missing `config/active.json` reads as absent, not as access denied). It may call `UpdateFirewallDomains` and `GetFirewallDomainList` on that one list. console-api gets the function's name from the SSM parameter `/<prefix>/router/provider-dns-sync-function` (`none` in the other modes) and may invoke only that function, and only when the parameter is not `none`. Deploy the router stack before the console stack, since the console reads that parameter.

Domain syntax is DNS Firewall's: `*.example.com` matches every subdomain but not `example.com`, and other entries match exactly. Both allow rules use `TRUST_REDIRECTION_DOMAIN`: once a name is allowed, the CNAME chain behind it (usually a CDN name) is not checked again, so it isn't blocked by the catch-all rule. The VPC's DNS Firewall configuration keeps its default, fail closed (`FirewallFailOpen` `DISABLED`: queries DNS Firewall cannot evaluate get `SERVFAIL`). CloudFormation has no resource for that setting, so the stack does not set it. Check it after a deploy with `aws route53resolver get-firewall-config --resource-id <VpcId output>`, and never enable fail-open on this VPC. The router's default routes depend on the rule group association, so the internet route never exists before the filter. DNS queries are not logged (Resolver query logging is not configured). A blocked name gets NXDOMAIN, so a call to that provider fails as a connection error; the rule group's CloudWatch metrics count blocked queries. A test evaluates the rules against every VPC endpoint's names and the router's own AWS calls, with an empty provider list too. Like `firewall`, this is verified against the documentation and by synth-level tests only: the stack has not been deployed in this mode.

**Residual risk of `nat-dns`.** DNS filtering only controls which names resolve, not where packets go. Anything in the VPC that connects to an IP address directly, or resolves names some other way (DNS over HTTPS to a resolver reachable on 443 at an allowed or literal address, or a hostname inside an allowed `*.` pattern that someone else controls), reaches any internet address on 443. This stops ordinary misrouting: a mistyped or unconfigured provider URL fails to resolve. It also stops casual exfiltration by name, but not a compromised task. With `providerHosts=*` the destinations are whatever console admins configure: the console's activation audit is then the record of where prompts may go. If you need enforcement by destination, use `firewall` (TLS SNI) or your own inspection through `bring-your-own`. Prompts sent to these providers leave AWS.

**Cost of `nat-dns`** (on top of [Cost and teardown](#cost-and-teardown)). Per AZ: one NAT gateway (hourly plus per GB processed; the [Amazon VPC pricing page](https://aws.amazon.com/vpc/pricing/) example uses USD 0.045/hour and USD 0.045/GB in US East (Ohio), about USD 33/month before traffic) and one Elastic IP (about USD 3.60/month). DNS Firewall bills per domain name in your domain lists and per million DNS queries from the VPC, all queries including those for AWS names; provider-dns-sync runs only at deploys and activations; the [Amazon Route 53 pricing page](https://aws.amazon.com/route53/pricing/) lists USD 0.0005 per domain per month and USD 0.60 per million queries (first billion per month). With a handful of hosts, `providerEgressAzs=1` comes to about USD 37/month plus traffic and queries, against about USD 290/month for `firewall`. `2` doubles the NAT part. Internet data transfer out is billed as usual in both modes. With `1`, provider egress fails if that AZ does, as for `firewall`. Prices vary by Region: re-check them.

### Self-hosted models on AWS (vLLM, SGLang)

vLLM and SGLang serve the OpenAI Chat Completions API, so a model you run on EC2, EKS, ECS or SageMaker joins the router as a provider like any other. You add it in the console (or in a `providersFile`), with no code change. Three rules apply to every deployed router, whatever the mode:

- **https with a publicly trusted certificate.** The router speaks plain http only to a loopback host and trusts only the public CAs bundled with Node.js. A certificate from ACM Private CA or a self-signed one fails the TLS handshake. vLLM's default `http://<host>:8000` therefore needs a TLS terminator in front: a load balancer with a public ACM certificate for a name in a domain you own (ACM public certificates are free and work on internal load balancers).
- **A hostname, on 443 in `firewall` and `nat-dns`.** In those modes the console refuses other ports, and it refuses an IP literal unless a `providerEgress` CIDR covers it. In `private` mode any port works, but only through a `providerEgress` rule (`<cidr>:<port>`, a redeploy).
- **A name the router VPC resolves.** A Route 53 private hosted zone associated with the router VPC (the `VpcId` output) is the usual way. In `nat-dns` the DNS Firewall lets the name through as soon as the console activates the provider (the provider list follows the configuration). In `firewall` the name must also be inside `providerHosts`.

**Network path.** Pick one. The router VPC is `10.90.0.0/24`, so a model VPC you connect to it must not overlap it.

| Path | What you create | Router-side change |
|---|---|---|
| **PrivateLink (recommended)** | In the model VPC: a network load balancer with a TLS 443 listener (ACM certificate for, say, `vllm.models.example.com`) forwarding to the servers' port (8000), and a VPC endpoint service on it that allows the router's account. In the router VPC: an interface endpoint for that service in the `PrivateSubnetIds` subnets, with a security group allowing 443 from the `VpcCidr` output; and a private hosted zone `models.example.com` associated with the router VPC, with an alias record `vllm.models.example.com` to the endpoint's Regional DNS name | none in `firewall`, `nat-dns` and `bring-your-own` (the router security group already opens 443, and the endpoint is inside the VPC, so no route is needed). `private`: redeploy with `-c providerEgress=10.90.0.0/24:443` |
| VPC peering or Transit Gateway | An internal Application Load Balancer with an HTTPS 443 listener and an ACM certificate; the peering or attachment; a route to the model VPC's CIDR in the route tables of the `PrivateSubnetIds` subnets and the return route on the model side; the private hosted zone as above, aliased to the load balancer | `private`: redeploy with `-c providerEgress=<model VPC CIDR>:443`. Other modes: none (443 is open; the more specific route wins over `0.0.0.0/0`) |
| Internet-facing load balancer | HTTPS 443 with a public certificate, its security group allowing only the NAT gateways' Elastic IPs, and an API key on the server | none in `nat-dns`, `firewall` (hostname inside `providerHosts`) and `bring-your-own`. Not recommended: the endpoint is reachable from the internet, and prompts leave AWS's private network |

**Cost of the PrivateLink path** (list prices in US East (N. Virginia) and US West (Oregon), 730 hours a month; from the [AWS PrivateLink](https://aws.amazon.com/privatelink/pricing/) and [Elastic Load Balancing](https://aws.amazon.com/elasticloadbalancing/pricing/) pricing pages). The GPU instances dominate; the network path is small next to them.

| Item | Billed | Per month |
|---|---|---|
| Interface endpoint (router account) | USD 0.01 per hour per AZ, plus USD 0.01 per GB processed | about USD 14.60 in 2 AZs, 7.30 in 1 |
| Network load balancer (model account) | USD 0.0225 per hour, plus USD 0.006 per NLCU-hour | about USD 16.40 before traffic |
| Route 53 private hosted zone | USD 0.50 per zone; alias queries to AWS resources are free | USD 0.50 |
| ACM public certificate, endpoint service | free | 0 |
| **Fixed** | | **about USD 31.50** (USD 24 with the endpoint in 1 AZ) |

Traffic adds about USD 0.016 per GB: the endpoint's USD 0.01 and about USD 0.006 of NLB capacity, since processed bytes (1 GB per NLCU-hour) are the dimension that counts at this scale. The connection dimensions (50 new and 3,000 active TLS connections per NLCU) stay far away, as the router reuses its upstream connections. A coding agent resends its whole context on every call, about 0.4 MB for 100K tokens, and responses are small: 10,000 calls a day are about 120 GB a month (about USD 2), 100,000 a day about 1.2 TB (about USD 20). Not included: cross-AZ data transfer when the NLB needs cross-zone load balancing to reach servers in one AZ (standard inter-AZ rates, USD 0.01 per GB each way), and the servers. With the model VPC in another account, the endpoint is billed to the router's account and the NLB to the model's. For comparison: peering has no hourly charge (free within an AZ) but needs an internal ALB (about USD 16.40 a month plus LCUs); two Transit Gateway attachments are about USD 73 a month plus USD 0.02 per GB; the internet path adds NAT processing (USD 0.045 per GB in `nat-dns`) and data transfer out. Prices vary by Region: re-check them.

The interface endpoint, the private hosted zone association and any peering routes live in the router VPC but outside this stack. Delete them before `cdk destroy`, or the VPC and its subnets cannot be deleted. The stack never replaces the router subnets or their route tables (a mode switch keeps them too), so the routes you add stay.

**Server flags.** Tool calls need the server to parse them: without these flags a coding agent gets tool calls back as plain text.

| | vLLM (`vllm serve <model>`) | SGLang (`python -m sglang.launch_server`) |
|---|---|---|
| name the router forwards (`upstreamModel`) | `--served-model-name <name>` | `--served-model-name <name>` |
| API key (the key the admin enters in the console) | `--api-key <key>` | `--api-key <key>` |
| context window (`contextWindow`) | `--max-model-len <n>` | `--context-length <n>` |
| tool calls | `--enable-auto-tool-choice --tool-call-parser <parser for the model>` | `--tool-call-parser <parser for the model>` |
| reasoning models | `--reasoning-parser <parser>` | `--reasoning-parser <parser>` |
| cached tokens in `usage` | `--enable-prompt-tokens-details` (prefix caching is on by default) | `--enable-cache-report` |

**Provider entry.** In the console's Providers page, or as an entry of `providersFile`:

```jsonc
{
  "id": "vllm",
  "baseUrl": "https://vllm.models.example.com",      // the router appends /v1/chat/completions
  "auth": { "scheme": "bearer", "secret": { "managed": true } },   // the console writes the key to <prefix>/providers/vllm
  "models": [{
    "upstreamModel": "qwen3-coder",                   // = --served-model-name
    "family": "other", "tier": "fast",
    "dialects": ["openai-chat"],
    "contextWindow": 131072,                          // = --max-model-len / --context-length
    "price": { "input": 0.05, "output": 0.2, "cacheRead": 0.005, "cacheWrite": { "5m": 0.05 } },
    "cache": { "mode": "implicit", "minTokens": 16, "ttls": ["5m"], "defaultTtl": "5m" }
  }]
}
```

- **Price.** USD per million tokens. A self-hosted model may price everything at 0. To keep savings and budgets meaningful, divide the fleet's hourly cost by its measured throughput instead.
- **Cache.** `implicit` only when the server reports cached tokens (the flags above); otherwise use `"mode": "none"` with `"ttls": []`. Prefix-cache entries on your server live as long as GPU memory allows, not a fixed TTL; `5m` is the router's estimate for its cache-aware switching.
- **Dialects.** Declare only what your server version answers. Both serve `openai-chat`. Recent vLLM versions also serve `/v1/responses` and `/v1/messages`: send one request of each before you add `openai-responses` or `anthropic-messages`.
- **Auth.** `{ "scheme": "none" }` works when the network path is the only control. Prefer an API key: it stops anything else in the model VPC from using the router's path, and the console never shows the key again.
- **Family** is scoped to the provider: a conversation never carries reasoning state between `vllm/…` and a Bedrock model. Put the model in a pool beside Bedrock models of the same tier, and they are its siblings: when the server answers 429 or 5xx, or cannot be reached, the conversation moves to one of them on its next call. The router does not queue for your GPUs, so size the fleet for peak or let the siblings absorb the overflow.
- **Check it.** After activation, send a request with `x-router-hint: pin=vllm/qwen3-coder` and look for `vllm/qwen3-coder` in the `x-router-model` response header. A key saved in the console reaches the running router tasks within 5 minutes (`SECRET_REFRESH_MS`).

## Deploy order

1. One-time: `cdk bootstrap aws://<account>/<region>`. The router image is a CDK Docker asset (ARM64).
2. `cdk deploy … -c routerDesiredCount=0`. Then run E0: anonymous, wrong token, direct API call, direct NLB and task IP. All must be denied.
3. `cdk deploy … -c routerDesiredCount=1`, and run E0 again. For more than one task, deploy with
   `-c stateStore=dynamodb` (see [Router state store](#router-state-store)). The identity mode starts at `-c identityMode` (default
   `observe`). The `jwks-sync` Lambda copies the user pool's signing keys into the config bucket every 5 minutes; the
   router reads them from there, since it has no internet access.
4. Cognito generates the client secret, and it is never a stack output. Read it with `aws cognito-idp describe-user-pool-client`. With the console, admins create service clients there instead.
   The admin console stack is deployed after this one (see [Admin console](#admin-console-console-stack)) and destroyed before it.
   Full order: router stack; console stack with `consoleBundle` and `ingest` off; then `consoleBundle=true`; then `ingest=true`.
   The router stack's deploy-time catalog refresh (a CDK Trigger) runs before the ECS service. It seeds
   `catalog/models.json`, captures the Region's prices and availability, and publishes the first catalog version.
   If a policy model is not offered in the Region, the deploy fails and rolls back (see
   [Troubleshooting](#dynamic-catalog-refresh-and-grants)).
5. Teardown: `cdk destroy`. Then do the verification listing, which must be empty:
   - tagged resources;
   - `<prefix>-` gateways, REST APIs, VPC links, load balancers, VPC endpoints and resource gateways;
   - ECS clusters, VPCs and Cognito pools;
   - the DynamoDB table `<prefix>-router-state` (`stateStore=dynamodb` only; `cdk destroy` deletes it with its items);
   - log groups `/<prefix>/*`, and `/aws/ecs/containerinsights/<prefix>-cluster/*` (normally absent, since Container Insights is off);
   - the default-SG custom resource's Lambda log group `/aws/lambda/<stack>-CustomVpcRestrictDefaultSG…`, which Lambda creates at runtime and `cdk destroy` leaves behind. Delete it by hand. The same applies to the CDK Trigger provider's log group (`/aws/lambda/<stack>-AWSCDKTriggerCustomResourceProvi…`);
   - IAM policies `<prefix>-dyn-models-1..4` and `<prefix>-router-boundary`. The cleanup custom resource first writes `catalog/grant-draining` (grant syncs refuse from then on), then detaches and deletes the dynamic policies in two passes before the task role; if a destroy stopped half way, delete them by hand (detach from `<prefix>-router-task` first).

## Cost and teardown

- **Fixed cost while deployed,** even at `routerDesiredCount=0`. Estimate for ap-southeast-1 from the AWS Price List API (On-Demand, retrieved 2026-11-05, 730 hours/month); other Regions differ and prices change, so re-check with the [AWS Pricing Calculator](https://calculator.aws/) for your Region:
  - 5 interface endpoints (bedrock-runtime, ecr.api, ecr.dkr, logs, execute-api) × 2 AZs at USD 0.013 per endpoint-AZ-hour: about USD 94.90/month (with `-c mantle=on` a sixth, bedrock-mantle: about USD 19/month more);
  - the internal NLB at USD 0.0252/hour: about USD 18.40/month;
  - total about USD 113/month, plus usage: endpoint data processing (USD 0.01/GB), NLB LCUs (USD 0.006/LCU-hour) and the VPC flow-log group, which is small. The S3 gateway endpoint is free, and so is the DynamoDB gateway endpoint of `stateStore=dynamodb`; its table is billed per request (see [Router state store](#router-state-store)).
- **Per task:** each Fargate router task (1 vCPU / 2 GB, ARM64) costs about USD 36/month in ap-southeast-1 (USD 0.04045 per vCPU-hour + USD 0.00442 per GB-hour, same Price List source).
- **Per request:** API Gateway requests and streaming, AgentCore Gateway requests and its data processing to the customer VPC (USD 0.006/GB on the AgentCore pricing page), and Bedrock tokens. The managed private endpoint has no hourly charge in your account: its resource configuration lives in the AgentCore service account.
- **Cognito.** Machine-to-machine token requests are billed per token issued. Service clients should cache the 60-minute access token rather than fetch one per call. Member sign-ins (`cli` app client) count as monthly active users.
- **What `cdk destroy` leaves behind.** The CDK bootstrap resources outlive it: the router image in the `cdk-…-container-assets-<account>-<region>` ECR repository, and staged files in the `cdk-…-assets-<account>-<region>` S3 bucket.
  - To remove only this app's assets, delete the image tags or objects listed in `cdk.out/*.assets.json`.
  - Remove the bootstrap stack only if nothing else in the account and Region uses it.

## Admin console (console stack)

`-c console=true` adds a second stack, `<prefix>-console`, to the same app (design:
`docs/tasks/11-08-admin-console/design.md`; user guide: [docs/console/README.md](../docs/console/README.md)). It reads
the router stack's values from SSM parameters under `/<prefix>/router/`, never from stack exports, so the two stacks
deploy and destroy on their own. Deploy it after the router stack and destroy it first.

```
browser --HTTPS--> CloudFront -+- /*     --OAC--> S3 site bucket (private, Block Public Access; SPA bundle + config.json, no data)
                               +- /api/* -------> HTTP API (JWT authorizer: user pool, console client, scope <prefix>/console)
                                                    -> console-api Lambda -> DynamoDB console + usage tables, Cognito admin (this pool),
                                                                             S3 config bucket (config/, identity/), AgentCore Get/List,
                                                                             CloudWatch GetMetricData
router log group --subscription (kind model|error|rejected|config)--> usage-ingest Lambda -> DynamoDB usage (+ SQS dead-letter queue)
```

### Console inputs

| Key | Default | Notes |
|---|---|---|
| `console` | off | `true` adds the console stack. |
| `consoleBundle` | `false` | Upload the built web app (`pnpm -C packages/console-web build`). Leave it off for the first deploy. |
| `consoleBundleDir` | `packages/console-web/dist` | A path inside the repository. |
| `ingest` | `false` | Subscribe usage-ingest to the router log group, so usage data starts flowing. |
| `adminEmail` | none | Creates the first admin user (see "First admin" below). |
| `recordRetentionDays` | `90` | Per-request records expire after this many days. Daily totals are kept 400 days. |
| `budgets` | `on` | `off` hides budgets and stops budget evaluation. |
| `consoleThrottle` | `1000,2000` | HTTP API stage throttling `<rate>,<burst>`. |
| `rulesModel` | `global.openai.gpt-6.1-sol` | Model that turns a sentence into routing rules on the routing page (edit time only, about $0.005 a call). Any model in the Region catalog with Chat Completions or Messages; the console API may invoke only this one. `none` turns it off. |

**Repository links in the web app.** By default Get started shows a working `curl` for the `llmar` CLI (the raw URL
of `tools/llmar/llmar` in `https://github.com/aws-samples/sample-llm-agentic-auto-router`) and repository paths
become links. If you build from a fork, build the bundle with `VITE_CONSOLE_REPO_URL=https://github.com/<owner>/<repo>`
(and `VITE_CONSOLE_REPO_BRANCH`, default `main`) to point them at your copy. An empty `VITE_CONSOLE_REPO_URL`
turns the links off, and the console shows placeholders instead:

```bash
VITE_CONSOLE_REPO_URL=https://github.com/<owner>/<repo> pnpm -C packages/console-web build
```

**Invite e-mail.** Invites use Cognito's default e-mail sender, which has a low daily quota. For larger teams,
configure Amazon SES as the user pool's e-mail sender (a verified SES identity in the same Region) before inviting
many members.

**First admin.** `-c adminEmail=<e-mail>` creates the first admin through a custom resource: Cognito e-mails a
temporary password, and the address is added to the `admin` group. Use it on the first console deploy, or again
later if no admin is left. The admin then invites everyone else from the Members page.

### Console deploy order

Anonymous denial is verified before any restricted content exists (design §4 security checklist):

1. `cdk deploy <prefix>-console -c console=true -c adminEmail=<e-mail> …` with `consoleBundle` and `ingest` off. This
   creates the API, the tables and an empty site bucket.
2. Check: every `/api/*` route answers 401 without a token, and the site bucket answers 403 when called directly
   (only CloudFront can read it).
3. Deploy again with `-c consoleBundle=true` to upload the web app. Sign in as the first admin (set a new password)
   and check the pages.
4. Deploy again with `-c ingest=true`. Usage data starts flowing from the router log group.
5. Identity rollout, in the console (Settings, Deployment): keep `observe` while members set up their tools, check
   that the unattributed share on the Overview is near zero, then switch to `require`. The console refuses
   `require` until the router reports that its signing keys are loaded.

Outputs: `ConsoleUrl`, `ApiUrl`, `ConsoleClientId`, `SiteBucketName`, `ConsoleTableName`, `UsageTableName`,
`IngestDlqUrl`.

### Production hardening: MFA

The user pool ships with MFA off. For production, require TOTP MFA (an authenticator app) for every sign-in. Set it
on the pool in the router stack (`infra/src/stack.ts`): `mfa: cognito.Mfa.REQUIRED` and
`mfaSecondFactor: { otp: true, sms: false }`, then deploy. Make the change in the stack rather than with
`aws cognito-idp set-user-pool-mfa-config`, so the template and the pool stay the same. Users then set up an
authenticator app at their next sign-in; the console and `llmar login` use Cognito's managed login pages, which
handle the setup and the code prompt.

### Console cost

Estimate from list prices (us-east-1 used as the reference; other Regions differ a little, and prices change):

- **Idle: under USD 1/month.** CloudFront, the HTTP API, Lambda, SQS and DynamoDB on demand cost nothing without
  traffic; DynamoDB storage is cents; about six CloudWatch alarms are about USD 0.60. The router's polling of the
  config and identity objects is about USD 0.10 per task per month.
- **Console use:** about USD 2–3 per million console API calls.
- **Usage ingest:** about USD 8 per million router requests (mostly DynamoDB writes), under 0.1% of the Bedrock
  spend for the same requests.
- **Cognito:** member sign-ins count as monthly active users (free tier, check the current tier on the pricing
  page); service clients pay per issued token.
- WAF on CloudFront is not deployed. Adding it costs about USD 5/month plus USD 1 per rule.

These are estimates from published list prices, not measured bills; check them with the
[AWS Pricing Calculator](https://calculator.aws/) for your Region.

### Console teardown

1. **Export first if the data matters.** Destroying the console stack deletes both tables: the console table
   (config versions, the audit log, member profiles with budgets and tier limits) and the usage table (request
   records and daily totals). Point-in-time recovery does not outlive the table. Export them before you destroy,
   for example with a DynamoDB export to S3 (`aws dynamodb export-table-to-point-in-time`) or a scan.
2. `cdk destroy <prefix>-console`, before the router stack.
3. Then `cdk destroy` the router stack as above.
4. Verification listing, in addition to the router stack's: CloudFront distributions and the site bucket named
   `<prefix>-`, HTTP APIs `<prefix>-`, DynamoDB tables `<prefix>-`, SQS queues `<prefix>-usage-ingest-dlq`, the
   SSM parameters under `/<prefix>/router/`, and Lambda log groups `/aws/lambda/<prefix>-*`.
5. The tables, the site bucket (emptied automatically) and the stack's own log groups are deleted with the stack.
   Lambda functions that CDK adds for its own custom resources (for example the web app upload) create their log
   groups at runtime, and `cdk destroy` leaves those behind: list `/aws/lambda/<prefix>-console-*` and delete them.

### Deploy notes and troubleshooting

Found and fixed in the first live deploy; listed so you recognise them:

- **Gateway target updates call the router.** Creating or updating the router target runs model discovery
  (`GET /v1/models`) against the router, so the targets wait for the ECS service, and discovery requests carry no
  source ARN. A target stuck in a failed state usually means the router was not up yet: deploy again.
- **Refresh-token rotation.** Cognito refuses the `ALLOW_REFRESH_TOKEN_AUTH` flow on a client with refresh-token
  rotation on, so the console and `cli` clients do not list it.
- **The web app's `config.json`** must match the SPA's schema (a contract test checks it). A mismatch shows "This
  console is not configured" in the browser.
- **Lambda code runs under Node type stripping**, so TypeScript parameter properties are not allowed;
  `scripts/node-strip-check.mjs` catches them.
- **Deploy-time defaults.** Settings that no console config version sets come from `config/baked.json` in the
  config bucket. The console shows each value's source; if it cannot read that file, it says so and does not guess.
- **`require` needs fresh router state lines.** Each router task reports its state every 5 minutes. The console
  refuses `require` unless every running task reported within 15 minutes with its signing keys loaded.
- **The gateway answers an expired access token with 403, not 401.** The body is `insufficient_scope` ("The request
  requires higher privileges than provided by the access token"), and Claude Code shows it as "Please run /login".
  The `AWS/Bedrock-AgentCore` metric `InboundAuthorizationFailure` tells the causes apart by `ExceptionType`:
  `InvalidInboundTokenException` (401: missing or malformed token), `ForbiddenAccessInboundTokenException` (403:
  valid token without the invoke scope, such as an ID token) and `UnauthorizedInboundTokenException` (403: expired
  token). `llmar` refreshes when a client asks again for the same token right away (see
  [tools/llmar/README.md](../tools/llmar/README.md)).
- **Ingest failures** go to the dead-letter queue (`IngestDlqUrl`, with an alarm). Replay them after the fix as
  described in [packages/usage-ingest/README.md](../packages/usage-ingest/README.md#failures-and-replay).

### Verified end to end (2026-11-08, ap-southeast-1)

Router and console stacks deployed, identity mode at its `observe` default:

- Gateway: anonymous and bad tokens get 401; client-credentials and member tokens are served on Messages, Chat and
  Responses; the router logs the verified caller; a concrete model id is pinned through the router.
- Console API: all 41 `/api` routes answer 401 anonymously and with a junk bearer, through CloudFront and directly;
  a member gets 403 on admin routes and 404 on another member's record; a console token gets 403 at the gateway.
- Web app: security headers present; the site bucket answers 403 directly and 200 through CloudFront; no tokens in
  `localStorage`; English and Chinese pages; "Sign out" and "Sign out everywhere" revoke the tokens.
- Member path: invite, `llmar configure`, `llmar login` on a headless host (127.0.0.1 callback), calls on all three
  APIs, Claude Code (`apiKeyHelper`) and Codex (`auth.command` plus `x-api-key`). All five test requests were
  attributed to the member in records and usage within about 10 seconds.
- Runtime changes: a config edit reached the router in at most 32 seconds and rolled back. In `require`, a call
  without `x-api-key` got 401 `identity-missing`. Disable gave 403 `identity-blocked` after 16 seconds, enable served
  again after 32 seconds. A hard-stop budget gave 429 `budget-exceeded` after 23 seconds and was lifted 45 seconds
  after removal (these budget times include ingest; expect a few minutes in general).
- Router-measured Bedrock spend for the whole test: under USD 0.01.

## Experiment runner (`<prefix>-runner`, separate app)

`src/runner-app.ts` is a second CDK app with one stack, `<prefix>-runner`. It shares nothing with the router stack, and you deploy and destroy it on its own. It holds **N identical x86 EC2 instances** (`runnerCount`, default 1), which run third-party amd64 task images for the Codex experiments (R2E-Gym; DeepSWE v1.1 via Harbor, one task shard per runner).

- **Why one stack with N instances, not N stacks.** The runners share one VPC, SG, role, secret grant and flow-log group. So there is one deploy, one destroy and one teardown listing, and the instances can't drift apart: they get the same instance type, the same AMI parameter (resolved once per deploy) and the same bootstrap. Only `RUNNER_INDEX` in the env file differs. Each runner is still **stopped on its own** with `aws ec2 stop-instances` when its shard is done. A stopped runner keeps its disk (results, images) and pays only for the volume. User data does not re-run on start; Docker and the firewall come back on boot.
- **Network.** A new VPC (`10.91.0.0/24`) with one public subnet, placed by AZ ID, an internet gateway, no NAT, no VPC endpoints, and flow logs (all traffic, `/<prefix>/runner-vpc-flow`, 1 week). Each instance has a public IPv4 address. The subnet does not assign one by default.
- **Security group.** No inbound rules; egress TCP 443 and 80 only. There is no key pair, so the only way in is SSM Session Manager or Run Command.
- **Instances.**
  - Type: `m7i.2xlarge` by default. Arm (Graviton) types are refused, because the task images are amd64.
  - Image: the latest AL2023 x86_64 AMI from its public SSM parameter, resolved at deploy time.
  - Disk: a gp3 root volume (`runnerVolumeGb`, default 300 GB per runner), encrypted and deleted with the instance.
  - Optional swap file (`runnerSwapGb`).
  - Basic monitoring.
  - Each has the tags Name `<prefix>-runner-<i>` and `RunnerIndex=<i>`.
- **Bootstrap (user data, host only; nothing is fetched from inside a container).**
  - `dnf install docker git tar gzip` (Docker 25). AL2023's docker package has no compose plugin, and its buildx (0.12) is too old for compose v5 `build` (needs ≥ 0.17).
  - The `docker compose` plugin v5.7.0, buildx v0.38.2 and uv 0.13.6, the same versions as the Harbor dry run. Each is a GitHub release asset checked against its pinned sha256 before use. The plugins go to `/usr/local/lib/docker/cli-plugins`, which the CLI searches before the package's directory, and user data checks both versions at the end.
  - sshd is disabled, and user data fails unless nothing listens on port 22. The only way in is SSM.
  - Harbor 0.25.0 as a uv tool with uv-managed Python 3.13 (`--managed-python`, so never a system Python). It is resolved with `--exclude-newer 2026-11-05T00:00:00Z`, so its dependencies don't drift. It is on PATH as `/usr/local/bin/harbor`.
  - `/etc/docker/daemon.json` pins docker0's address (`bip` 172.17.0.1/16). It sets the containers' upstream DNS to `192.0.2.53` (TEST-NET-1, which never answers): compose service names still resolve, external names fail, and because the upstream isn't a loopback address, dockerd never forwards container queries from the host's namespace. It also sets `default-address-pools` to 10.200.0.0/16 in /24s: 256 networks instead of Docker's default of about 30. Harbor creates a compose network per trial for the agent and another for the verifier, and crashed trials can leak them. The pool doesn't overlap the VPC (10.91.0.0/24) or docker0.
  - The firewall (below), then Docker. The pins are `RUNNER_TOOLS` in `src/runner.ts`.
- **Driver contract** (for the orchestration around `harbor run`):
  - `/etc/llmar-runner.env` (sourceable) holds:
    - `RUNNER_INDEX` and `RUNNER_COUNT`;
    - `PROXY_ADDR=172.17.0.1` and `PROXY_PORT`;
    - `HARBOR_VERSION` and `WORK_DIR=/srv/runner`;
    - `RESULTS_PREFIX=runs/<i>/`, the only prefix this runner may write in the results bucket (`ResultsBucketName`);
    - `UV_PYTHON_INSTALL_DIR` and `UV_TOOL_DIR`;
    - `PREPULL_IMAGES`, Harbor's own images by digest (`HARBOR_PREPULL_IMAGES`);
    - `DRIVER_PYTHON`, the path of that uv-managed Python 3.13, for a stdlib-only driver.
  - `/srv/runner` is an empty root-only work dir.
  - `/usr/local/bin/runner-metrics` (root, system python3, no network) prints one JSON line of cumulative counters. Read it before and after each trial (and periodically) and diff:
    - `load` (1/5/15) and `ncpu`;
    - `cpu_jiffies` from `/proc/stat`, including `steal`;
    - `mem_available_kb`, `swap_total_kb` and `swap_free_kb`;
    - `pswpin` and `pswpout` (pages swapped in and out, from `/proc/vmstat`);
    - `psi`: the PSI `some_total_us` and `full_total_us` from `/proc/pressure/{cpu,memory,io}` (cpu has `some`, and `full` on newer kernels). With swap, memory pressure shows up as slowdown rather than OOM kills, and timeouts are scored;
    - the kernel's `oom_kill` count;
    - `docker_free_bytes`;
  - Per-container OOM comes from the container state (`docker inspect … .State.OOMKilled`) before teardown, not from runner-metrics.
- **No instance credentials inside containers.**
  - IMDSv2 is required with a hop limit of 1, and the IPv6 IMDS endpoint and instance tags in IMDS are off. A token response cannot cross the extra hop to a container on a Docker bridge network.
- **Host firewall for the container bridges** (`docker0` and every user-defined `br-*` bridge, which includes Harbor's per-trial compose networks). User data installs `/usr/local/sbin/runner-firewall` as a `docker.service` `ExecStartPost`, so it is re-applied on every Docker start. Containers with a restart policy could start before it is applied, so don't give task containers one. If any rule fails, `docker.service` fails and nothing runs (fail-closed).
  - **Forwarded** (`DOCKER-USER`): everything entering from a bridge is dropped, plus `169.254.169.254` from anywhere. Containers get no internet, no IMDS, no VPC hosts and no external DNS. Docker's embedded resolver answers compose names only; its upstream is `192.0.2.53`, and those queries leave from the container's namespace and are dropped, so there is no DNS exfiltration through dockerd. They also get no container-to-container traffic: the script loads `br_netfilter` and sets `net.bridge.bridge-nf-call-ip{,6}tables=1` before any rule, so bridged traffic is filtered too.
  - **To the host** (`INPUT`, chain `RUNNER-BRIDGE-IN`): from a bridge, only replies and TCP to **172.17.0.1:`runnerProxyPort`** (default 8088). Everything else is dropped, including the proxy port on any other host address. Containers on any compose network reach 172.17.0.1 through their own gateway, because it is a host-local address. The host-side proxy must bind exactly there.
  - **IPv6**: everything from a bridge is dropped (`INPUT` and `FORWARD`), so link-local IPv6 can't reach host services either. The VPC has no IPv6.
  - **Harbor's egress sidecar.** The sidecar is gost plus nftables, with `NET_ADMIN`/`NET_RAW`, in the trial's own network namespace, which the `main` container shares. It enforces the per-trial allowlist (the IP literal 172.17.0.1) as a second layer. The host rules bound it from outside: gost's allowed connection to 172.17.0.1:8088 is the only one the host admits. The sidecar needs no other egress: with an IP-literal allowlist it does no DNS, and its image build has no `RUN` network step. Its caps act only on that namespace. The agent process in `main` does not get them.
  - **Raw sockets bypass the sidecar.** `main` and the verifier keep Docker's default `NET_RAW`, and a raw `AF_PACKET` frame from the shared namespace skips the sidecar's nftables (security review F1). The host rules above are the actual boundary: such a frame still gets only 172.17.0.1:8088. The Harbor integration therefore runs the verifier (and oracle and no-op runs) with `network_mode: none` (loopback only), and the agent container drops `NET_RAW`. A custom seccomp profile that denies `AF_PACKET` was considered and not added: it adds nothing on top of that, and it would have to match Docker 25.0.18's built-in default exactly.
  - Through the sidecar, the allowlisted 172.17.0.1 is reachable on every port. So the host rule, TCP 8088 only, is the port boundary, and sshd is off as well.
  - **Image pulls** are made by `dockerd` on the host (OUTPUT), so these rules don't affect them. **BuildKit `RUN` steps are different**: they run in their own network namespace on docker0 (checked on Docker 25.0.18), so `DOCKER-USER` drops their traffic. The DeepSWE verifier image (`tests/Dockerfile`: `FROM` the task image, `COPY`, `RUN chmod`) needs no network. A `RUN` step that does need the network (apt, npm, curl) **fails here by design**. Stage such artifacts on the host instead; for example, the Codex binary is mounted read-only.
  - What hop limit 1 does not cover is a process on the host: the host-side proxy can reach IMDS. **It must refuse `169.254.0.0/16` and `fd00:ec2::254` as destinations.**
- **Agent binaries (Codex, Claude Code) are staged by the harness, not by this stack.** The Harbor harness downloads each pinned agent release on the host and checks its sha256 (`experiments/deepswe-harbor`, its `stage-*` commands run by the fleet's setup step). It bind-mounts the binary read-only into the agent container, so Harbor finds the requested version and installs nothing. The user data fetches no agent, so a version bump needs no redeploy and doesn't restart the instances. With egress `none`, anything an agent sends other than its model calls fails closed whatever its own settings say: telemetry, auto-update, error reporting, any vendor endpoint. External names resolve through `192.0.2.53`, which never answers, everything forwarded from a bridge is dropped, and the only host port it reaches is `172.17.0.1:8088`. The model calls go to the host proxy there, with a dummy key. The worst case is a DNS timeout inside the trial. With egress `internet` (below), the agent's environment settings turn that traffic off, not the firewall. Blocking vendor hosts at the firewall would mean IP denies on shared CDN and cloud addresses that tasks also download from.
- **Container egress `internet` (`-c runnerContainerEgress=internet`; Terminal-Bench, whose tasks are network_mode `public`).** The default `none` is everything above, byte for byte. `internet` adds one network, and every other bridge keeps the rules above.
  - **The online network** `llmar-online`: Linux bridge `br-llmon`, `10.201.0.0/24` (outside the VPC, docker0 and the compose pool), `enable_icc=false`, Docker's MASQUERADE, IPv4 only. The user data creates it after Docker starts and checks its options. The driver attaches the trial's container to it (compose overlay, `external: true`), sets the container's DNS to `ONLINE_DNS`, and refuses to start if the network is missing or differs.
  - **From `br-llmon`** (`RUNNER-ONLINE-OUT`, jumped to from the top of `DOCKER-USER`, above the drops): replies; DNS (UDP/TCP 53) to the VPC resolver `169.254.169.253` only; new TCP connections to **public IPv4 on 443 and 80**, the security group's ports. Never another container (same bridge or any other bridge) or a non-public address: every non-global block of the IANA special-purpose registry (`RUNNER_NON_PUBLIC_V4`: IMDS and the rest of 169.254/16, the VPC and all of 10/8, 172.16/12, 192.168/16, 100.64/10, documentation and benchmarking ranges, multicast and reserved) is dropped. Other public TCP ports get a TCP reset, other protocols (QUIC included) ICMP admin-prohibited, so they fail at once instead of timing out on the SG.
  - **To `br-llmon`** (`RUNNER-ONLINE-IN`): replies only, so no inbound connection, published port or not. To the host and over IPv6, unchanged: only `172.17.0.1:8088`.
  - **DNS.** Security groups and network ACLs can't filter traffic to the Amazon DNS server, and with egress limited to TCP 80/443 public resolvers are unreachable, so the online network uses the VPC resolver. daemon.json is unchanged: every other network still gets `192.0.2.53`.
  - **Connection log.** Each new TCP connection from `br-llmon`, accepted or rejected, is logged to the kernel log with the prefix `llmar-online: ` (interfaces, source and destination address and port; no payload): `journalctl -k --grep llmar-online -o short-iso-precise`. VPC flow logs record container traffic under the instance's private IP, so they can't tell a container from the host.
  - **Env file:** `CONTAINER_EGRESS=internet`, `ONLINE_NETWORK=llmar-online`, `ONLINE_DNS=169.254.169.253`. With `none` none of these keys is written; absent means `none`.
  - **Switching a running runner** (no redeploy): `runner-ssm/runner-egress-internet.sh` and `runner-egress-none.sh`, generated from `src/runner.ts` (`node src/runner-ssm.ts`; a test fails if they differ). Run one as root through Run Command (`AWS-RunShellScript`) while **no container runs**: it refuses otherwise. It backs up the firewall script and env file under `/var/lib/llmar-runner/egress-backup/`, installs what a fresh deploy with that mode has, applies it (dockerd keeps running), creates or checks the online network, and checks every rule. `none` restores the deployed rule set exactly and leaves the (now offline) network in place. Both are idempotent; each undoes the other. The scripts assume proxy port 8088 and fail if the env file says otherwise.
  - **Tests without a runner.** `test/runner-netns/packets.sh` runs a firewall script in an unprivileged user and network namespace (real iptables-nft, veth, bridges, `br_netfilter`, conntrack and NAT, with Docker 25's bridge rules) and probes what containers on each bridge reach; `switch.sh` dry-runs the switch scripts. `runner-egress.test.ts` runs both where the kernel allows it.
- **Instance role** (one, shared by the instances).
  - The SSM Agent minimum for Session Manager and Run Command, inline on `*`: `ssm:UpdateInstanceInformation`, `ssmmessages:{Create,Open}{Control,Data}Channel`, and `ec2messages:{AcknowledgeMessage,DeleteMessage,FailMessage,GetEndpoint,GetMessages,SendReply}`. It does not get `AmazonSSMManagedInstanceCore` and its `ssm:GetParameter(s)`, document and association reads on `*`. State Manager associations and Session Manager logging to S3 or CloudWatch are therefore not available.
  - `secretsmanager:GetSecretValue` on exactly one secret ARN.
  - Only with a direct model (`runnerDirectModel`, default GPT-6.1 Sol, for arm D of the R2E-Gym run: Codex straight to bedrock-runtime Responses): `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on that model only. This uses the same global-profile pattern as the task role, plus the Responses default-project grant limited by `bedrock:ModelArn` to it. **With `-c runnerDirectModel=none` (DeepSWE: no direct arm) the role has no Bedrock action at all.**
  - `s3:PutObject` on the runner's own results prefix (below).
  - Nothing else. The secret must use the default `aws/secretsmanager` key; a customer-managed key would also need `kms:Decrypt`, which is not granted.
- **Results bucket** (private; for fetching the full trial dirs).
  - Block Public Access (all four), SSE-S3, TLS only (`enforceSSL`) and `BucketOwnerEnforced` (no ACLs). The bucket policy holds only the TLS deny, so there are no public grants.
  - Not versioned. Objects expire after 30 days; incomplete multipart uploads are aborted after 1 day. The name is generated.
  - **Runner `i` may only `s3:PutObject` under `runs/<i>/`.** This is per instance, not just per role: the policy `PutRunResults` on the shared role has one statement per runner, conditioned on the global key `ec2:SourceInstanceARN` (present on every request signed with instance-profile credentials) equal to that runner's instance. The policy names the instances, so it is a separate `AWS::IAM::Policy`; inline on the role it would be a cycle.
  - No runner can get, list, delete or set ACLs. So upload with `aws s3 cp` (`--recursive`) or a tarball, **not `aws s3 sync`**, which needs `ListBucket`. Reads happen from the operator's credentials.
  - No `autoDeleteObjects` (no extra Lambda): **empty the bucket before `cdk destroy`** (below).
- **Output.**
  - `InstanceIds`: a comma list ordered by `RunnerIndex`.
  - `ResultsBucketName`.

| Key | Default | Notes |
|---|---|---|
| `region`, `account`, `prefix`, `tags` | as for the router stack | `tags` merge over `{"Project":"llm-auto-router","Purpose":"experiment-runner"}`. The Region needs a bundled price catalog unless `runnerDirectModel=none`. |
| `runnerSecretArn` | none | **Required.** The full ARN, including the 6-character suffix, of a secret in the deploy Region and account. Create it before deploying. |
| `runnerCount` | `1` | 1–8 identical runners. Above 1, `runnerInstanceType` is **required**: a fleet never falls back to the 32 GiB default. |
| `runnerDirectModel` | `global.openai.gpt-6.1-sol` | The one model the role may invoke directly (must be in the Region catalog, with Responses), or `none` for no Bedrock grant. |
| `runnerAzId` | the first AZ ID in the Region's table | E.g. `apse1-az1`. Pick one that offers the instance type. |
| `runnerInstanceType` | `m7i.2xlarge` | x86_64 only. |
| `runnerVolumeGb` | `300` | Per runner, 50–4000. |
| `runnerSwapGb` | `0` | Swap file on the root volume, at most half of `runnerVolumeGb`. |
| `runnerProxyPort` | `8088` | The only host port that containers on the bridges can reach, on 172.17.0.1 only. The host-side proxy listens on it. |
| `runnerContainerEgress` | `none` | `none`: nothing forwarded from any bridge (DeepSWE). `internet`: the `llmar-online` network also reaches public IPv4 on TCP 80/443 and the VPC resolver (Terminal-Bench); see above. |
| `runnerAmiId` | none | Pins the AMI. Without it, a redeploy after a new AL2023 release **replaces the instances**, and their disks with them. Pin it, or don't redeploy during a run. |

```
cd infra                                   # same R, A, P, OWNER as the router deploy; same CDK bootstrap
RCTX="-c region=$R -c account=$A -c prefix=$P -c tags={\"Owner\":\"$OWNER\"} -c runnerSecretArn=<secret-arn>"
# DeepSWE v1.1 via Harbor (design §6/§9): 4 runners, 8 vCPU / 64 GB, sized for one ~28-task shard each
RCTX="$RCTX -c runnerCount=4 -c runnerInstanceType=r7i.2xlarge -c runnerVolumeGb=250 -c runnerSwapGb=32 -c runnerDirectModel=none"
npx cdk deploy  --app 'node src/runner-app.ts' $RCTX     # synth runs cdk-nag
aws s3 rm "s3://<ResultsBucketName>" --recursive         # first: the bucket must be empty (no autoDeleteObjects)
npx cdk destroy --app 'node src/runner-app.ts' $RCTX
```

**Sizing for DeepSWE v1.1** (one shard per runner, 6 concurrent trials plus their verifiers):
- **Task images.** The 113 images `public.ecr.aws/d3j8x8q7/swe-bench-202605:<ext_id>-v1.1` are single-platform linux/amd64 manifests (measured from the registry manifests on 2026-11-05, without pulling). Per image, the compressed size is 0.76–2.55 GB (median 0.85), but most of that is a shared base (about 0.75 GB in every image). The unique compressed layers of all 113 images come to 24.3 GB. For one shard:
  - random 4-way splits: 8.9 GB median, 13.4 GB worst;
  - bound: the 29 largest images together are 18.3 GB.
  Unpacked on overlay2 that is roughly 3× (2.5–4×), so up to about **75 GB** per shard.
- **Running containers.** Harbor 0.25.0 limits CPU and memory, but not storage (the tasks' `storage_mb = 20480` is not enforced on overlay2/xfs). So the writable layers of 6 agent and 6 verifier containers are budgeted at 8 GB each: **96 GB**. Harbor deletes trial environments by default; keep it that way.
- **Verifier images** add a few MB each on top of the task image (layers are shared).
- **Other:** swap 32 GB; Harbor trial outputs, logs, uv, Python and the OS about 20 GB.
- **Total:** about 223 GB in the bad case, about 115 GB typically. So **250 GB per runner**.
- **Memory.** 6 trials at 2 CPU / 8 GB each, plus verifiers (8 GB limits), can exceed 64 GB briefly. The 32 GB swap (swappiness 10) is a buffer against OOM kills. `runner-metrics` reports swap-in/out, memory/cpu/io PSI, `steal` and `oom_kill`, so the driver can log them per trial.
- **Concurrency: 6 or 5, decided by the pilot, then fixed.** Start the pilot at 6 concurrent trials per runner. Drop to **5** if, during agent phases, there is sustained swap-in (`pswpin` rising across samples) or memory PSI (`psi.memory.some_total_us` growing by a noticeable share of wall time). Whichever value the pilot picks is used **on all runners for the whole run**: it is part of the setup, not a knob to change mid-run, because concurrency changes per-trial latency and so the scored timeouts.
- **Pre-pull** on each runner, by host `dockerd`:
  - `PREPULL_IMAGES` from the env file: `alpine:3.23.4@sha256:5b10f4…` (Harbor's nftables kernel probe) `gogost/gost:3.2.7-nightly.20260602@sha256:afc013…` (the sidecar base) and `python:3.13-alpine@sha256:7984cf…` (the isolation suite's probe image);
  - the shard's task images.
  On this kernel, `nft_fib_inet` is a module and `/proc/config.gz` is absent, so Harbor's probe passes and the modules load on demand. The pilot must confirm that the sidecar starts.

- **After deploy, check (each runner):**
  - no inbound rules on the SG;
  - `MetadataOptions` with `HttpTokens=required` and `HttpPutResponseHopLimit=1` (`aws ec2 describe-instances`);
  - `sudo iptables -S DOCKER-USER`, `sudo iptables -S RUNNER-BRIDGE-IN` and `sudo ip6tables -S INPUT` show the rules above;
  - `swapon --show`, `docker compose version`, `harbor --version`, `cat /etc/llmar-runner.env` and `sudo runner-metrics`;
  - from a container on the default bridge and on a compose network, `curl -m 3 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60'` gets no token, an external host and the VPC resolver time out, `getent hosts example.com` fails (while the compose service name resolves), `172.17.0.1:22` and `<gateway>:8088` are refused or time out, and `172.17.0.1:8088` reaches the proxy.
- **Wait for cloud-init first.** Run `sudo cloud-init status --wait` (it should end with `status: done`) before any check or run. Until the user data finishes, Docker is inactive and the firewall isn't applied yet; a probe in that window may also see `iptables` call the chains "incompatible", which is transient. The tool installs make the first boot take a few minutes. Afterwards, `systemctl status docker` shows the `ExecStartPost` (`runner-firewall`) exited 0.
- **Pilot checks, before any task image runs.**
  - Never run a task container with `--network host` or `--privileged`. Either one bypasses the bridge firewall, and host networking also bypasses hop limit 1. Don't add capabilities like `NET_ADMIN` or a `--restart` policy either. The one exception is Harbor's own egress sidecar (`NET_ADMIN`/`NET_RAW` in the trial's namespace; see above). A task's own `docker-compose.yaml` must not add any; DeepSWE v1.1 tasks ship none.
  - `/usr/sbin/iptables` and `ip6tables` exist, and `systemctl is-active docker` reports active. The user data fails early if either is missing.
  - With Harbor's allowlist set to 172.17.0.1, the agent container reaches the proxy, and nothing else: an external host, a hostname, the VPC resolver and IMDS must all fail. The verifier (no network) reaches nothing.
- **After destroy,** nothing `<prefix>-runner*` is left: the instances, VPC, role, instance profiles, flow-log group and results bucket. If the bucket was not empty, `cdk destroy` fails on it; empty it and run the destroy again. The exception is the default-SG custom resource's Lambda log group, as for the router stack. The secret is not part of the stack; delete it separately.
- **Running the experiment router.**
  - Policy: `-c policyFile=packages/router/config/policy.experiment.ap-southeast-1.json`, which is the default policy in `auto` mode.
  - Assessor: `-c assessorMode=auto -c assessorAutoRules=all`.

**Cost while deployed, per runner.** On-demand prices for ap-southeast-1 from the AWS Price List API, retrieved 2026-11-05. Prices change, so re-check before relying on them.
- r7i.2xlarge (8 vCPU / 64 GiB): USD 0.6384/h. It is offered in apse1-az1, az2 and az3.
- gp3: USD 0.096/GB-month. 250 GB is USD 24/month, or about USD 0.033/h, and is still paid while the instance is stopped.
- Public IPv4 address: USD 0.005/h, only while the instance is running.
- Flow logs: CloudWatch Logs ingestion, small. Results bucket: S3 storage and PUT requests, small.
- Image pulls are inbound, so free. Egress to the internet is billed per GB.
- Total for 4 × (r7i.2xlarge + 250 GB): about **USD 2.69/h**, or USD 2.71/h with the four public IPv4 addresses. That is about USD 65/day. A stopped runner costs about USD 0.033/h.
- The default `m7i.2xlarge` (32 GiB) is cheaper. Check its price for the Region.

## Limits and things to check in E2E

All quotas and limits on the request path (AgentCore Gateway, API Gateway, router, Bedrock, Cognito, DynamoDB), and which ones to raise before a rollout, are collected in the [deployment runbook](../docs/deploy-runbook.md#72-quotas-and-limits-on-the-request-path).

- **Request size.** 10 MiB per request: the API Gateway REST payload cap, below the gateway's 12 MB. A larger request gets 413 from API Gateway.
- **Streams.** Up to 15 minutes. API Gateway's idle timeout for private endpoints is 5 minutes; the router's own idle timeout (240 s) fires first.
- **Fail closed.** Both the `auto*` rule and the catch-all route only to the router, without `StaticRoute.Fallback`. Router 5XX, connection failures and timeouts fail the request instead of calling fixed models. There is no direct Bedrock target, and the gateway role has no Bedrock permissions. The router's own profile retry and policy failover remain unchanged.
  - Deploy-level E2E must verify failures for Messages, Chat Completions and Responses with the router stopped or returning 503, and recovery after the router becomes healthy. Existing E6/E7 fallback results describe the old deployment, not this behavior.
- **Old bundled schema.** The `MatchModels` override follows the CloudFormation reference, but the schema bundled with aws-cdk-lib predates it (warning F3018 is acknowledged).
- **Catch-all rule.** Every model name goes to the router (lowest-priority rule; verified in the identity spike, S7). A concrete Bedrock model id is a pin there: served if it is in the policy and within the caller's tier limit, otherwise 400 `pin-not-allowed` or `access-cap`. No request can reach Bedrock without the router.
- **Logging.** API Gateway access and execution logging need the account-level API Gateway CloudWatch role. The stack does not set it; the cdk-nag findings are acknowledged with that reason.
