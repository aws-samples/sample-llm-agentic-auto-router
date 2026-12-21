// Mock console API implementing the contract (design v1 §2.4, @auto-router/console-contract) over the mock dataset.
// Authorization mirrors production: a JWT check like the HTTP API authorizer (signature, expiry, token_use, scope,
// client) answering 401/403 itself, then the route table's group check (403 forbidden), then self-scoping by the
// token's sub (another principal's ids → 404). Bound to 127.0.0.1 by server.ts.

import type {
  AccountKeyInfo, AccountKeyStatus, AccountsSectionDoc, AccountsView, ActivateRequest, ApiErrorBody, AuditQuery, Baseline, BudgetsPatch, BudgetStatus, Cap, ClientPatch, ConfigDocument, ConfigSectionName, ConfigState, CreateClientRequest, DeploymentSettings, ReportedConfig, RouterMode, SettingSource,
  DeploymentInfo, Dialect, HealthRange, HealthReport, InviteRequest, LaneBinding, Member, MemberDetail, MemberPatch, PrincipalKey, Profile, RecordQuery, Role,
  SaveDraftRequest, SavingsQuery, Series, SettingsPatch, SetupInfo, StatusClass, Tier, UsageDimension, UsageQuery, ValidateRequest, TranslateRulesRequest, TranslateRulesResponse,
} from '@auto-router/console-contract'
import { ACCOUNT_ID_PATTERN, ACCOUNT_ID_REQUIRED, ACCOUNT_KEY_TEXT_REQUIRED, accountKeyTextOk, apiKeyAccountRefusal, apiKeyRegionAllowed, apiKeyRegionRefusal, longTermKeyAccount, parseAccountKey, REGION_PATTERN, type AccountBoundary } from '@auto-router/pricing'
import { allowed, externalIdChanges, isDay, maskExternalIds, unmaskExternalIds, matchRoute, qBool, qList, qStr } from '@auto-router/console-contract'
import { guardedModelIds, isLaneName } from '@auto-router/core'
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { filterRecords, savingsReport, scope, session, summaryOf, usageReport } from './aggregate.ts'
import { CatalogHttpError, createCatalogRoutes, currentCatalog, effectiveUniverse } from './catalog.ts'
import { configVersion, PREFIX, REGION, rng, type MockAccountKey, type MockDb } from './data.ts'

/** The mock deployment's Account boundary (ADR 0007): one other AWS account and us-east-1. Fake ids. */
export const MOCK_HOME_ACCOUNT = '000000000000'
export const MOCK_ACCOUNT_BOUNDARY = { accountIds: ['222222222222'], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1'] }
import { CustomRuleQueryError, customRuleEvidence } from './custom-rules.ts'
import { FamilyQueryError, familyRules } from './families.ts'
import { MOCK_ACCOUNTS } from './idp.ts'
import type { JwtKey } from './jwt.ts'
import { changedSections, interimValidator } from './validate.ts'
import { allowedArns, registryModelIds, registryOf, registryView, routingCatalog, sectionFor } from './providers.ts'

export interface ApiOptions {
  db: MockDb
  key: JwtKey
  issuer: string
  clientId: string
  scope: string
  /** Served at /config.json (mock mode). */
  runtimeConfig: Record<string, unknown>
  idp: { revokeAllFor(sub: string): void }
  latencyMs?: number
  /** Test knob: the next identity publish fails (502 identity-delivery-failed) until republished. */
  failIdentityDeliveryOnce?: boolean
  /** Simulated grant / refresh function durations (ms). */
  grantMs?: number
  refreshMs?: number
}

/** console-api's English fallback for identity-keys-not-loaded (73); the UI keys off error.reason, not this text. */
function keysText(k: MockDb['identityKeys']): string {
  const why = k.reason === 'no-fresh-task' ? 'no router task has reported its state in the last 15 minutes'
    : k.reason === 'partial' ? (k.running === undefined ? `${k.fresh} task(s) report state, but the running task count cannot be read` : `${k.fresh} of ${k.running} running tasks report state`)
    : k.reason === 'not-configured' ? `identity is not configured on task ${k.task} (deploy with identity)`
    : `task ${k.task} has not loaded the user pool signing keys (jwks)`
  return `identity require refused: ${why}`
}

/** No console version can be served (MockDb.configFailure). */
function configFailure(db: MockDb): void {
  if (db.configFailure === 404) throw new HttpError(404, 'not-found', 'no active config version')
  if (db.configFailure === 503) throw new HttpError(503, 'config-unavailable', 'no active console version and config/baked.json unreadable')
}

class HttpError extends Error {
  readonly status: number
  readonly code: string
  readonly issues: ApiErrorBody['error']['issues'] | undefined
  readonly reason: string | undefined
  constructor(status: number, code: string, message: string, issues?: ApiErrorBody['error']['issues'], reason?: string) {
    super(message)
    this.status = status
    this.code = code
    this.issues = issues
    this.reason = reason
  }
}

const TIERS: readonly Tier[] = ['fast', 'standard', 'frontier']
const DIALECTS: readonly Dialect[] = ['anthropic-messages', 'openai-chat', 'openai-responses']
const BASELINES: readonly Baseline[] = ['static', 'standard', 'frontier', 'observe-default']
const STATUS: readonly StatusClass[] = ['2xx', '4xx', '5xx', '499']
const APPLY_MS = 35_000

interface Caller { sub: string; key: PrincipalKey; role: Role; name: string }

function listOf<T extends string>(sp: URLSearchParams, k: string, allowedValues?: readonly T[]): T[] | undefined {
  const v = qList(sp, k)
  if (v && allowedValues && !v.every((x) => (allowedValues as readonly string[]).includes(x))) throw new HttpError(400, 'bad-request', `invalid ${k}`)
  return v as T[] | undefined
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let n = 0
  for await (const c of req) { n += (c as Buffer).length; if (n > 1_000_000) throw new HttpError(413, 'bad-request', 'body too large'); chunks.push(c as Buffer) }
  if (n === 0) return undefined
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new HttpError(400, 'bad-request', 'invalid JSON body') }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A JSON object body typed as T (shape checks follow per handler); 400 otherwise. */
function asBody<T>(v: unknown): T {
  if (!isObj(v)) throw new HttpError(400, 'bad-request', 'a JSON object body is required')
  return v as T
}

export function createApi(o: ApiOptions) {
  const { db } = o
  const failConfig = () => configFailure(db)
  const keysMessage = () => keysText(db.identityKeys)
  const keysIssue = () => ({ path: '/identity/mode', message: keysMessage(), code: 'identity' as const, rule: 'identity-keys-not-loaded' })
  const applying = new Map<string, number>()
  // The catalog in force and the effective universe follow the dynamic catalog (rollbacks, grants).
  const cat = () => currentCatalog(db.catalogMock)
  const universe = () => effectiveUniverse(db.catalogMock)
  const catalogRef = () => ({ region: cat().region, version: cat().version })
  // ADR 0002: the registry of a document is its providers section, else the deploy-time (baked) one; routing sees its
  // models too, outside the IAM universe.
  const registryFor = (doc: ConfigDocument | undefined) => { const s = sectionFor(doc, db.baked); return registryOf(s.section, s.version) }
  const inForce = () => (active().n >= 1 ? active().document : undefined)
  const routed = (c = cat(), doc = inForce()) => routingCatalog(c, registryFor(doc))
  const routable = (doc = inForce()) => [...new Set([...universe(), ...registryModelIds(registryFor(doc))])]
  const providerCtx = () => ({ boundary: db.boundary, allowedArns: allowedArns(db.baked) })
  // ADR 0009: the Account boundary, with apiKeyAccounts `any` when the mock runs with MOCK_API_KEY_ACCOUNTS=any.
  const accountBoundary = (): AccountBoundary => (db.apiKeyAccounts === 'any' ? { ...MOCK_ACCOUNT_BOUNDARY, apiKeyAccounts: 'any' } : MOCK_ACCOUNT_BOUNDARY)
  /**
   * The account a key names (ADR 0009). The mock has no STS: a short-term key's access key id that ends in 12 digits
   * names that account, any other the boundary's first account. A long-term key: its alias suffix, as the API.
   */
  const mockKeyAccount = (key: string, parsed: Extract<ReturnType<typeof parseAccountKey>, { ok: true }>): { accountId?: string; accountSource: 'sts' | 'alias' | 'none' } => {
    if (parsed.kind === 'short-term') return { accountId: /(\d{12})$/.exec(parsed.accessKeyId)?.[1] ?? MOCK_ACCOUNT_BOUNDARY.accountIds[0]!, accountSource: 'sts' }
    const named = longTermKeyAccount(key)
    return named ? { accountId: named, accountSource: 'alias' } : { accountSource: 'none' }
  }
  const validatorFor = (doc: unknown, c = cat()) => {
    const d = (typeof doc === 'object' && doc !== null ? doc : undefined) as ConfigDocument | undefined
    return interimValidator({ catalog: routed(c, d), universe: routable(d), packs: db.packs.packs, providers: providerCtx(),
      accounts: { boundary: accountBoundary(), homeAccountId: MOCK_HOME_ACCOUNT, deployRegion: REGION, apiKeys: true } })
  }
  const validator = { validate: (doc: unknown) => validatorFor(doc).validate(doc),
    effects: (prev: ConfigDocument, next: ConfigDocument) => validatorFor(next).effects(prev, next) }
  const catalogRoutes = createCatalogRoutes(db.catalogMock, {
    guarded: () => guardedModelIds(active().document, db.baked),
    validateWith: (catalog) => validatorFor(active().document, catalog).validate(active().document),
    ...(o.grantMs !== undefined ? { grantMs: o.grantMs } : {}), ...(o.refreshMs !== undefined ? { refreshMs: o.refreshMs } : {}),
    audit: (action, target, summary, extra) => { if (currentCaller) audit(currentCaller, action, target, summary, extra) },
  })
  let currentCaller: Caller | undefined
  /**
   * The role is read per request from the member table (active ∧ role), never from the token's cognito:groups
   * claim: a demoted or disabled admin loses admin routes at once with the same token (0d review; C6 does the same).
   * The claim only has to say the caller is in some console group.
   */
  const roleOf = (sub: string, groups: unknown): Role | undefined => {
    const g = Array.isArray(groups) ? groups : []
    if (!g.includes('admin') && !g.includes('member')) return undefined
    const m = db.members.find((x) => x.id === sub)
    return m && m.status === 'active' ? m.role : undefined
  }

  function authenticate(req: IncomingMessage): { claims: Record<string, unknown> } | { status: 401 | 403 } {
    const h = req.headers.authorization
    const m = typeof h === 'string' ? /^Bearer ([A-Za-z0-9._-]+)$/.exec(h) : null
    const claims = m ? o.key.verify(m[1] as string) : undefined
    if (!claims || claims.iss !== o.issuer || claims.token_use !== 'access' || claims.client_id !== o.clientId) return { status: 401 }
    const scopes = typeof claims.scope === 'string' ? claims.scope.split(' ') : []
    if (!scopes.includes(o.scope)) return { status: 403 }
    return { claims }
  }

  const active = () => db.versions.at(-1)!
  const mode = () => (active().document.policy.mode as 'observe' | 'auto') ?? 'observe'

  /**
   * 0d-effective-config §1/§4: per section, effective = active document ?? baked; a baked-sourced value is 'unknown'
   * when config/baked.json cannot be read. Never a guessed default.
   */
  function effective(): NonNullable<ConfigState['effective']> {
    const a = active()
    const baked = db.bakedReadable ? db.baked : undefined
    const fromBaked = a.n === 0 // the active document is the baked one itself
    const pick = <K extends ConfigSectionName>(k: K): { doc?: ConfigDocument; setting: { source: SettingSource; version?: string } } => {
      if (!fromBaked && a.document[k] !== undefined) return { doc: a.document, setting: { source: 'document', version: a.version } }
      if (baked) return { doc: baked, setting: { source: 'baked', version: baked.version } }
      return { setting: { source: 'unknown' } }
    }
    const pol = pick('policy'); const idn = pick('identity'); const asr = pick('assessor'); const acc = pick('access')
    const policy = pol.doc?.policy as { mode?: RouterMode; version?: string } | undefined
    const assessor = asr.doc?.assessor
    const val = <T,>(s: { source: SettingSource; version?: string }, v: T | undefined) => (v === undefined || s.source === 'unknown' ? { ...s } : { ...s, value: v })
    // providers (ADR 0002): 'document' only when the active console document has the section; otherwise the deploy-time
    // registry applies ('baked'), carried in bakedProviders, never copied into the effective document.
    const provDoc = !fromBaked && a.document.providers !== undefined
    const sources = { policy: pol.setting.source, identity: idn.setting.source, assessor: asr.setting.source, access: acc.setting.source,
      providers: provDoc ? 'document' as const : baked || db.baked.providers ? 'baked' as const : 'unknown' as const }
    const out: NonNullable<ConfigState['effective']> = {
      identityMode: val(idn.setting, idn.doc?.identity?.mode),
      routerMode: val(pol.setting, policy?.mode),
      policyVersion: val(pol.setting, policy?.version),
      assessorMode: val(asr.setting, assessor?.mode),
      assessorPack: val(asr.setting, assessor && 'pack' in assessor ? assessor.pack : undefined),
      assessorModel: val(asr.setting, assessor && 'model' in assessor ? assessor.model : undefined),
      sources,
      ...(baked ? { bakedVersion: baked.version } : {}),
      ...(db.baked.providers ? { bakedProviders: structuredClone(db.baked.providers) } : {}),
    }
    if ([pol, idn, asr, acc].every((x) => x.setting.source !== 'unknown')) {
      const { providers: _p, ...base } = fromBaked ? baked! : a.document
      out.document = { ...base, policy: pol.doc!.policy, assessor: asr.doc!.assessor!, identity: idn.doc!.identity!, access: acc.doc!.access, ...(provDoc ? { providers: a.document.providers! } : {}) }
    }
    return out
  }

  /** Latest config line per router task: what the tasks really run (0d §3). */
  function reported(eff: NonNullable<ConfigState['effective']>): ReportedConfig[] {
    const at = new Date(Date.now() - 20_000).toISOString()
    const runs = { identityMode: eff.identityMode.value, assessorMode: eff.assessorMode.value, policyVersion: eff.policyVersion.value, mode: eff.routerMode.value }
    const comparable = Object.values(eff.sources).every((x) => x !== 'unknown')
    const sources = Object.fromEntries(Object.entries(eff.sources).filter(([, v]) => v !== 'unknown')) as ReportedConfig['sources']
    const task = (id: string, e: ReportedConfig['effective'], cv: string): ReportedConfig => ({
      task: id, at, configVersion: cv, effective: e, ...(sources ? { sources } : {}),
      ...(comparable ? { matches: JSON.stringify(e) === JSON.stringify(runs) } : {}),
    })
    const out = [task('router/1a2b3c', runs, active().version)]
    out.push(db.reportedMismatch
      ? task('router/4d5e6f', { ...runs, policyVersion: 'policy-old', identityMode: 'off' }, '1-20260101T000000Z')
      : task('router/4d5e6f', runs, active().version))
    return out
  }
  const month = () => new Date(db.now).toISOString().slice(0, 7)
  const today = () => new Date(db.now).toISOString().slice(0, 10)

  function effectiveModes(): Pick<DeploymentInfo, 'mode' | 'identityMode' | 'effective'> {
    const e = effective()
    const { sources: _s, document: _d, bakedVersion: _b, ...settings } = e
    return { mode: e.routerMode.value ?? 'unknown', identityMode: e.identityMode.value ?? 'unknown', effective: settings }
  }

  function deployment(): DeploymentInfo {
    return {
      prefix: PREFIX, region: REGION, ...effectiveModes(), catalog: catalogRef(),
      retentionDays: db.settings.retentionDays, rollupDays: 400, defaultBaseline: db.settings.defaultBaseline, ingestLagSeconds: 45,
      dataAsOf: db.records.at(-1)?.detail.ts ?? new Date(db.now).toISOString(),
    }
  }

  /** Budget spend = ΣA + ΣX for the UTC month: actual cost plus (uncached) assessor cost (design §2.3a). */
  function spent(key: PrincipalKey): number {
    const m = month()
    return db.records.filter((r) => r.p === key && r.detail.ts.startsWith(m))
      .reduce((s, r) => s + (r.detail.costUsd ?? 0) + (r.detail.assessorDetail && !r.detail.assessorDetail.cached ? r.detail.assessorDetail.costUsd ?? 0 : 0), 0)
  }

  let failIdentityOnce = o.failIdentityDeliveryOnce === true
  /** Regenerates identity/*.json; a failed put is audited, answers 502 and leaves the state notDelivered. */
  function publishIdentity(c: Caller, what: string): void {
    if (failIdentityOnce) {
      failIdentityOnce = false
      db.identityDelivery = { state: 'notDelivered', at: new Date().toISOString(), errorCode: 'AccessDenied' }
      db.audit.push({ id: randomUUID(), ts: new Date().toISOString(), actor: { kind: 'user', key: c.key, name: c.name }, action: 'member.update', target: 'identity', summary: `identity publish failed after ${what}`, requestId: `req-${randomBytes(4).toString('hex')}`, result: 'failed', errorCode: 'identity-delivery-failed' })
      throw new HttpError(502, 'identity-delivery-failed', 'the change is saved, but identity/*.json could not be written; republish')
    }
    db.identityDelivery = { state: 'delivered', at: new Date().toISOString() }
  }

  /** identity/principals.json first (per-principal cap), then the principal's group default (design 0.16). */
  function capFor(key: PrincipalKey, role: Role): Cap | undefined {
    const e = db.principalEntries.get(key)
    return e?.cap ?? active().document.access.groups[e?.group ?? role]
  }

  /** The effective policy's lanes (ADR 0004): the active document's, else the baked one's. */
  const effectiveLanes = () => ((effective().document?.policy ?? active().document.policy) as { lanes?: Record<string, { sealed?: boolean; models?: Record<string, Array<{ model: string }>> }> }).lanes ?? {}

  /** console-api laneOf: undefined = no change, null = unbind, else a sealed lane under identity require (422 otherwise). */
  function laneOf(v: unknown, at: string): string | null | undefined {
    if (v === undefined || v === null) return v
    const bad = (message: string): never => { throw new HttpError(422, 'lane-binding-invalid', message, [{ path: at, message, code: 'access', rule: 'lane-binding-invalid' }]) }
    if (!isLaneName(v)) bad('a lane name is required')
    const lane = effectiveLanes()[v as string]
    if (!lane) bad(`the active policy has no lane ${v as string}`)
    if (lane?.sealed !== true) bad(`lane ${v as string} is not sealed: only a sealed lane keeps a caller's requests inside it`)
    if (effective().identityMode.value !== 'require') bad("a binding needs identity mode 'require': otherwise a request without a token is served outside the lane")
    if (!db.laneSupport) bad('not every running router task reports lane support: deploy a router image with lanes first')
    return v as string
  }

  /** console-api laneBindingOf: the caller's binding with the lane's models, when the lane is still there. */
  function laneBindingFor(sub: string): LaneBinding | undefined {
    const name = db.members.find((x) => x.id === sub)?.lane
    const lane = name ? effectiveLanes()[name] : undefined
    if (!name || !lane) return undefined
    const models: LaneBinding['models'] = {}
    for (const [d, list] of Object.entries(lane.models ?? {})) models[d as Dialect] = list.map((e) => e.model)
    return { name, models }
  }

  function syncPrincipal(key: PrincipalKey, group: 'admin' | 'member' | 'service', cap: Cap | undefined) {
    db.principalEntries.set(key, cap ? { group, cap } : { group })
  }

  function memberView(m: Member): Member {
    const t = applying.get(m.id)
    const v: Member = { ...m, costThisMonthUsd: spent(`user:${m.id}`) }
    if (t !== undefined && Date.now() - t < APPLY_MS) v.applying = true
    else delete v.applying
    return v
  }

  function audit(c: Caller, action: Parameters<typeof db.audit.push>[0]['action'], target: string, summary: string, extra: { before?: unknown; after?: unknown } = {}) {
    db.audit.push({ id: randomUUID(), ts: new Date().toISOString(), actor: { kind: 'user', key: c.key, name: c.name }, action, target, summary, requestId: `req-${randomBytes(4).toString('hex')}`, result: 'succeeded', ...extra })
  }

  // ---------------------------------------------------------------- query parsing
  function dayRange(sp: URLSearchParams) {
    const from = qStr(sp, 'from')
    const to = qStr(sp, 'to')
    if (!isDay(from) || !isDay(to) || from > to) throw new HttpError(400, 'bad-request', 'from and to must be UTC days, from <= to')
    return { from, to }
  }

  function usageQuery(sp: URLSearchParams, admin: boolean): UsageQuery {
    const q: UsageQuery = { ...dayRange(sp) }
    const dims: readonly UsageDimension[] = admin ? ['model', 'tier', 'dialect', 'day', 'caller', 'lane'] : ['model', 'tier', 'dialect', 'day', 'lane']
    const g = qStr(sp, 'groupBy'); if (g) { if (!(dims as readonly string[]).includes(g)) throw new HttpError(400, 'bad-request', 'invalid groupBy'); q.groupBy = g as UsageDimension }
    const s = qStr(sp, 'stackBy'); if (s) { if (!(dims as readonly string[]).includes(s) || s === 'day') throw new HttpError(400, 'bad-request', 'invalid stackBy'); q.stackBy = s as UsageQuery['stackBy'] & string }
    const caller = qList(sp, 'caller'); if (caller) { if (!admin) throw new HttpError(400, 'bad-request', 'caller filter is admin only'); q.caller = caller }
    const model = qList(sp, 'model'); if (model) q.model = model
    const tier = listOf(sp, 'tier', TIERS); if (tier) q.tier = tier
    const dialect = listOf(sp, 'dialect', DIALECTS); if (dialect) q.dialect = dialect
    const status = listOf(sp, 'status', STATUS); if (status) q.status = status
    return q
  }

  function savingsQuery(sp: URLSearchParams, admin: boolean): SavingsQuery {
    const q: SavingsQuery = { view: 'savings', ...dayRange(sp) }
    const b = qStr(sp, 'baseline'); if (b) { if (!(BASELINES as readonly string[]).includes(b)) throw new HttpError(400, 'bad-request', 'invalid baseline'); q.baseline = b as Baseline }
    const g = qStr(sp, 'groupBy'); if (g) { if (!['model', 'dialect', ...(admin ? ['caller'] : [])].includes(g)) throw new HttpError(400, 'bad-request', 'invalid groupBy'); q.groupBy = g as SavingsQuery['groupBy'] & string }
    const caller = qList(sp, 'caller'); if (caller) { if (!admin) throw new HttpError(400, 'bad-request', 'caller filter is admin only'); q.caller = caller }
    const dialect = listOf(sp, 'dialect', DIALECTS); if (dialect) q.dialect = dialect
    return q
  }

  function recordQuery(sp: URLSearchParams, admin: boolean): RecordQuery {
    const from = qStr(sp, 'from'); const to = qStr(sp, 'to')
    if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) throw new HttpError(400, 'bad-request', 'from and to must be ISO timestamps')
    const q: RecordQuery = { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
    const caller = qList(sp, 'caller'); if (caller) { if (!admin) throw new HttpError(400, 'bad-request', 'caller filter is admin only'); q.caller = caller }
    const sess = qStr(sp, 'session'); if (sess) q.session = sess
    const dialect = listOf(sp, 'dialect', DIALECTS); if (dialect) q.dialect = dialect
    const action = qList(sp, 'action'); if (action) q.action = action as RecordQuery['action'] & string[]
    const point = qList(sp, 'point'); if (point) q.point = point as RecordQuery['point'] & string[]
    const model = qList(sp, 'model'); if (model) q.model = model
    const tier = listOf(sp, 'tier', TIERS); if (tier) q.tier = tier
    const lane = qList(sp, 'lane'); if (lane) q.lane = lane
    const status = listOf(sp, 'status', STATUS); if (status) q.status = status
    const md = qStr(sp, 'mode'); if (md) { if (md !== 'observe' && md !== 'auto') throw new HttpError(400, 'bad-request', 'invalid mode'); q.mode = md }
    for (const k of ['assessor', 'failover', 'wouldChooseDiffers'] as const) { const b = qBool(sp, k); if (b !== undefined) q[k] = b }
    const miss = qStr(sp, 'miss'); if (miss) q.miss = miss as RecordQuery['miss'] & string
    const cursor = qStr(sp, 'cursor'); if (cursor) q.cursor = cursor
    const limit = Number(qStr(sp, 'limit') ?? 50)
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, 'bad-request', 'limit must be 1..200')
    q.limit = limit
    return q
  }

  function page<T>(items: T[], cursor: string | undefined, limit: number) {
    const start = cursor ? Number(cursor) : 0
    if (!Number.isInteger(start) || start < 0) throw new HttpError(400, 'bad-request', 'invalid cursor')
    const slice = items.slice(start, start + limit)
    return start + limit < items.length ? { items: slice, nextCursor: String(start + limit) } : { items: slice }
  }

  // ---------------------------------------------------------------- config helpers
  function configState(): ConfigState {
    const a = active()
    const age = Date.now() - Date.parse(a.createdAt)
    const router = db.router.reportedVersion === a.version || age > 4000 ? { ...db.router, status: db.router.status === 'rejected' ? 'rejected' as const : 'active' as const, reportedVersion: db.router.status === 'rejected' ? db.router.reportedVersion : a.version } : { status: 'pending' as const, reportedVersion: db.router.reportedVersion }
    const s: ConfigState = {
      active: a, router: { ...(router as ConfigState['router']), identityKeysLoaded: db.identityKeys.loaded, identityKeys: db.identityKeys }, delivery: db.configDelivery, universe: routable(),
      effective: effective(), reported: reported(effective()),
      catalog: { ...catalogRef(), models: routed().models.map((m) => ({ modelId: m.modelId, tier: m.tier as Tier, dialects: m.dialects as Dialect[], contextWindow: m.contextWindow, price: { input: m.price.input, output: m.price.output }, ...(m.serviceTier ? { serviceTier: m.serviceTier } : {}), ...(m.provider ? { provider: m.provider } : {}) })) },
      ...(db.rulesTranslator ? { rulesTranslator: db.rulesTranslator } : {}),
    }
    if (db.draft) {
      const changed = externalIdChanges(db.draft.document, active().document)
      s.draft = { ...db.draft, document: maskExternalIds(db.draft.document), ...(changed.length ? { externalIdChanges: changed } : {}) }
    }
    // ExternalIds are write-only (console-api config.ts).
    s.active = { ...s.active, document: maskExternalIds(s.active.document) }
    if (s.effective?.document) s.effective.document = maskExternalIds(s.effective.document)
    return s
  }
  /** A document sent back with masked ExternalIds: the stored values of the same Accounts. */
  const unmask = <T,>(doc: T): T => unmaskExternalIds(doc, [db.draft?.document, active().document, ...[...db.versions].reverse().map((v) => v.document)])

  // ---------------------------------------------------------------- handlers
  async function dispatch(id: string, params: Record<string, string>, sp: URLSearchParams, req: IncomingMessage, c: Caller): Promise<[number, unknown]> {
    const admin = id.startsWith('admin.')
    const own = admin ? undefined : c.key
    const account = MOCK_ACCOUNTS.find((a) => a.sub === c.sub)
    switch (id) {
      case 'me.profile': {
        const m = db.members.find((x) => x.id === c.sub)
        const p: Profile = { principal: c.key, username: account?.username ?? c.sub, role: c.role, groups: account?.groups ?? [], deployment: deployment() }
        if (account) { p.name = account.name; p.email = account.email }
        if (m?.budget) p.budget = { ...m.budget, spentUsd: spent(c.key), month: month() } satisfies BudgetStatus
        const lane = laneBindingFor(c.sub)
        const cap = capFor(c.key, c.role); if (cap && !lane) p.tierLimit = cap
        if (lane) p.lane = lane
        const first = db.records.find((r) => r.p === c.key); if (first) p.firstRequestAt = first.detail.ts
        return [200, p]
      }
      case 'me.usage': case 'admin.usage': {
        if (qStr(sp, 'view') === 'savings') return [200, savingsReport(db, own, savingsQuery(sp, admin))]
        if (qStr(sp, 'view') && qStr(sp, 'view') !== 'usage') throw new HttpError(400, 'bad-request', 'invalid view')
        return [200, usageReport(db, own, usageQuery(sp, admin))]
      }
      case 'me.records': case 'admin.records': {
        const q = recordQuery(sp, admin)
        const rs = filterRecords(scope(db, own), q).reverse()
        return [200, page(rs.map((r) => summaryOf(r, admin)), q.cursor, q.limit ?? 50)]
      }
      case 'me.record': case 'admin.record': {
        const ts = qStr(sp, 'ts')
        const who = qStr(sp, 'caller')
        if (who && !admin) throw new HttpError(400, 'bad-request', 'caller is admin only')
        if (ts && Number.isNaN(Date.parse(ts))) throw new HttpError(400, 'bad-request', 'ts must be an ISO timestamp')
        const r = scope(db, own).find((x) => x.detail.reqId === params.reqId && (!ts || x.detail.ts === ts) && (!who || x.p === who))
        if (!r) throw new HttpError(404, 'not-found', 'record not found')
        const d = { ...r.detail }
        if (!admin) delete d.caller
        else d.caller ??= { key: 'none', kind: 'none' }
        return [200, d]
      }
      case 'me.session': case 'admin.session': {
        let pool = scope(db, own)
        if (admin) {
          const who = qStr(sp, 'caller')
          if (!who) throw new HttpError(400, 'bad-request', 'caller=<kind:id> is required (a session label is unique per caller)')
          pool = pool.filter((r) => r.p === who)
        }
        const s = session(db, pool, params.label as string, admin)
        if (!s) throw new HttpError(404, 'not-found', 'session not found')
        return [200, s]
      }
      case 'me.latest': {
        const since = new Date(db.now - 10 * 60_000).toISOString()
        const r = [...scope(db, c.key)].reverse().find((x) => x.detail.ts >= since)
        return [200, r ? { record: { ts: r.detail.ts, reqId: r.detail.reqId, dialect: r.detail.dialect, requested: r.detail.requested, servedModel: r.detail.servedModel, status: r.detail.status } } : {}]
      }
      case 'me.setup': {
        const doc = active().document
        const pol = doc.policy as { pools: Record<Dialect, { defaultTier: Tier; models: Array<{ model: string; tier?: Tier }> }>; aliases?: Record<string, Tier | 'default'>; observeDefaults?: Partial<Record<Dialect, string>> }
        const cap = capFor(c.key, c.role)
        const max = cap?.maxTier ? TIERS.indexOf(cap.maxTier) : 2
        const tierOf = (m: { model: string; tier?: Tier }) => m.tier ?? (db.catalog.models.find((x) => x.modelId === m.model)?.tier as Tier)
        const domain = `https://${PREFIX}-mock.auth.${REGION}.amazoncognito.com`
        const s: SetupInfo = {
          gatewayUrl: db.gateway.url, inferenceUrl: `${db.gateway.url}/inference`, cognitoDomain: domain, tokenEndpoint: `${domain}/oauth2/token`,
          authorizeEndpoint: `${domain}/oauth2/authorize`, clientId: 'cli-mock-client-id', scope: `${PREFIX}/invoke`, redirectPorts: [48951, 48952, 48953], codexOauthPort: 48954,
          configureJson: { schemaVersion: 1, region: REGION, cognitoDomain: domain, clientId: 'cli-mock-client-id', scope: `${PREFIX}/invoke`, redirectPorts: [48951, 48952, 48953], codexOauthPort: 48954, gatewayUrl: db.gateway.url, identityHeader: 'x-api-key', refreshDays: 30 },
          ...effectiveModes(), observeDefaults: pol.observeDefaults ?? {},
          aliases: pol.aliases ?? { auto: 'default', 'auto:fast': 'fast', 'auto:standard': 'standard', 'auto:frontier': 'frontier' },
          pools: laneBindingFor(c.sub) ? [] : (Object.entries(pol.pools) as Array<[Dialect, { defaultTier: Tier; models: Array<{ model: string; tier?: Tier }> }]>).map(([dialect, p]) => ({
            dialect, defaultTier: p.defaultTier,
            tiers: TIERS.filter((t) => TIERS.indexOf(t) <= max).map((t) => ({ tier: t, models: p.models.filter((m) => tierOf(m) === t).map((m) => m.model) })),
          })),
          refreshDays: 30, forwardedHeaders: db.gateway.forwardedHeaders,
        }
        // ADR 0004: a bound caller is served by its lane only: no pools, no tier limit.
        const lane = laneBindingFor(c.sub)
        if (lane) s.lane = lane
        else if (cap) s.tierLimit = cap
        const m = db.members.find((x) => x.id === c.sub)
        if (m?.budget) s.budget = { ...m.budget, spentUsd: spent(c.key), month: month() }
        return [200, s]
      }
      case 'me.signOutEverywhere': {
        o.idp.revokeAllFor(c.sub)
        audit(c, 'member.signOut', account?.email ?? c.sub, 'Signed out everywhere (self)')
        return [200, { ok: true }]
      }
      case 'packs.get': {
        const p = db.packs.packs.find((x) => x.packVersion === params.packVersion)
        if (!p) throw new HttpError(404, 'not-found', 'pack version not in the archive')
        return [200, p]
      }
      // ---- members
      case 'admin.members.list': return [200, { items: db.members.map(memberView), identity: db.identityDelivery }]
      case 'admin.members.get': {
        const m = db.members.find((x) => x.id === params.id)
        if (!m) throw new HttpError(404, 'not-found', 'member not found')
        const sessions = new Map<string, { session: string; last: string; requests: number; costUsd: number }>()
        for (const r of db.records.filter((x) => x.p === `user:${m.id}`)) {
          const s = sessions.get(r.detail.session ?? '') ?? { session: r.detail.session ?? '', last: r.detail.ts, requests: 0, costUsd: 0 }
          sessions.set(s.session, s); s.last = r.detail.ts; s.requests++; s.costUsd += r.detail.costUsd ?? 0
        }
        const d: MemberDetail = { ...memberView(m), history: db.memberHistory.get(m.id) ?? [], sessions: [...sessions.values()].reverse().slice(0, 10) }
        if (m.budget) d.budgetStatus = { ...m.budget, spentUsd: spent(`user:${m.id}`), month: month() }
        return [200, d]
      }
      case 'admin.members.invite': {
        const b = asBody<InviteRequest>(await readJson(req))
        if (typeof b.email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(b.email) || typeof b.name !== 'string' || !b.name.trim() || (b.role !== 'admin' && b.role !== 'member')) {
          throw new HttpError(400, 'bad-request', 'email, name and role are required')
        }
        if (db.members.some((m) => m.email.toLowerCase() === b.email.toLowerCase())) throw new HttpError(409, 'email-exists', 'a user with this e-mail exists')
        const lane = laneOf(b.lane, '/lane')
        const id = `u-${randomBytes(4).toString('hex')}`
        const m: Member = { id, username: b.email.split('@')[0] as string, name: b.name.trim(), email: b.email, role: b.role, status: 'invited', mfa: 'not-enrolled', createdAt: new Date().toISOString(), costThisMonthUsd: 0 }
        if (b.budget) m.budget = b.budget
        if (b.tierLimit) m.tierLimit = b.tierLimit
        if (lane) m.lane = lane
        db.members.push(m)
        syncPrincipal(`user:${id}`, m.role, m.tierLimit)
        db.memberHistory.set(id, [{ ts: m.createdAt, status: 'invited', by: c.name }])
        audit(c, 'member.invite', b.email, `Invited ${m.name} (${m.role})`)
        publishIdentity(c, 'invite')
        return [201, memberView(m)]
      }
      case 'admin.members.patch': {
        const m = db.members.find((x) => x.id === params.id)
        if (!m) throw new HttpError(404, 'not-found', 'member not found')
        const b = asBody<MemberPatch>(await readJson(req))
        const lane = laneOf(b.lane, '/lane')
        if (b.role !== undefined) {
          if (b.role !== 'admin' && b.role !== 'member') throw new HttpError(400, 'bad-request', 'invalid role')
          if (m.role === 'admin' && b.role === 'member' && db.members.filter((x) => x.role === 'admin' && x.status !== 'disabled').length <= 1) throw new HttpError(409, 'last-admin', 'cannot remove the last admin')
          const before = m.role
          m.role = b.role
          db.memberHistory.get(m.id)?.push({ ts: new Date().toISOString(), status: 'role', by: c.name, detail: `${before} -> ${b.role}` })
          audit(c, 'member.role', m.email, `Role ${before} -> ${b.role}`, { before, after: b.role })
        }
        if (b.budget !== undefined) { if (b.budget === null) delete m.budget; else m.budget = b.budget }
        if (b.tierLimit !== undefined) { if (b.tierLimit === null) delete m.tierLimit; else m.tierLimit = b.tierLimit }
        if (lane !== undefined) { if (lane === null) delete m.lane; else m.lane = lane }
        if (b.budget !== undefined || b.tierLimit !== undefined) audit(c, 'member.update', m.email, 'Budget or tier limit changed')
        if (lane !== undefined) audit(c, 'member.update', m.email, lane === null ? 'Lane binding removed' : `Bound to lane ${lane}`)
        syncPrincipal(`user:${m.id}`, m.role, m.tierLimit)
        applying.set(m.id, Date.now())
        publishIdentity(c, 'member change')
        return [200, memberView(m)]
      }
      case 'admin.members.action': {
        const m = db.members.find((x) => x.id === params.id)
        if (!m) throw new HttpError(404, 'not-found', 'member not found')
        const b = (await readJson(req)) as { action?: string } | undefined
        const now = new Date().toISOString()
        switch (b?.action) {
          case 'disable':
            if (m.id === c.sub) throw new HttpError(409, 'cannot-disable-self', 'you cannot disable yourself')
            if (m.role === 'admin' && db.members.filter((x) => x.role === 'admin' && x.status !== 'disabled').length <= 1) throw new HttpError(409, 'last-admin', 'cannot disable the last admin')
            m.status = 'disabled'; o.idp.revokeAllFor(m.id); applying.set(m.id, Date.now())
            db.memberHistory.get(m.id)?.push({ ts: now, status: 'disabled', by: c.name }); audit(c, 'member.disable', m.email, `Disabled ${m.name}`)
            break
          case 'enable':
            m.status = 'active'; applying.set(m.id, Date.now())
            db.memberHistory.get(m.id)?.push({ ts: now, status: 'active', by: c.name }); audit(c, 'member.enable', m.email, `Enabled ${m.name}`)
            break
          case 'sign-out': o.idp.revokeAllFor(m.id); audit(c, 'member.signOut', m.email, `Signed ${m.name} out everywhere`); break
          case 'resend-invite':
            if (m.status !== 'invited') throw new HttpError(409, 'bad-request', 'only invited members get a new invite')
            audit(c, 'member.invite', m.email, `Re-sent the invite to ${m.name}`)
            break
          default: throw new HttpError(400, 'bad-request', 'unknown action')
        }
        if (b.action === 'disable' || b.action === 'enable') publishIdentity(c, b.action)
        return [200, memberView(m)]
      }
      case 'admin.members.delete': {
        const i = db.members.findIndex((x) => x.id === params.id)
        if (i < 0) throw new HttpError(404, 'not-found', 'member not found')
        const m = db.members[i]!
        if (m.status !== 'disabled') throw new HttpError(409, 'not-disabled', 'disable the member first')
        db.members.splice(i, 1)
        const p = db.principals.get(`user:${m.id}`); if (p) p.caller = { ...p.caller, deleted: true }
        audit(c, 'member.delete', m.email, `Deleted ${m.name}`)
        return [204, undefined]
      }
      // ---- service clients
      case 'admin.clients.list': return [200, { items: db.clients.map((x) => ({ ...x, costThisMonthUsd: spent(`client:${x.id}`) })), identity: db.identityDelivery }]
      case 'admin.clients.create': {
        const b = asBody<CreateClientRequest>(await readJson(req))
        if (typeof b.name !== 'string' || !/^[A-Za-z0-9 ._-]{1,64}$/.test(b.name)) throw new HttpError(400, 'bad-request', 'name is required (letters, digits, space . _ -)')
        const lane = laneOf(b.lane, '/lane')
        const client = { id: `c-${randomBytes(6).toString('hex')}`, name: b.name, status: 'active' as const, createdAt: new Date().toISOString(), costThisMonthUsd: 0, scope: `${PREFIX}/invoke`, ...(b.description ? { description: b.description } : {}), ...(b.budget ? { budget: b.budget } : {}), ...(b.tierLimit ? { tierLimit: b.tierLimit } : {}), ...(lane ? { lane } : {}) }
        db.clients.push(client)
        const p = `client:${client.id}`
        syncPrincipal(p, 'service', client.tierLimit)
        db.principals.set(p, { key: p, caller: { key: p, kind: 'client', name: client.name } })
        audit(c, 'client.create', client.name, `Created service client ${client.name}`)
        return [201, { client, secret: randomBytes(32).toString('base64url'), tokenEndpoint: `https://${PREFIX}-mock.auth.${REGION}.amazoncognito.com/oauth2/token`, scope: client.scope }]
      }
      case 'admin.clients.patch': {
        const x = db.clients.find((y) => y.id === params.id)
        if (!x) throw new HttpError(404, 'not-found', 'client not found')
        const b = asBody<ClientPatch>(await readJson(req))
        const lane = laneOf(b.lane, '/lane')
        if (lane !== undefined) { if (lane === null) delete x.lane; else x.lane = lane }
        if (typeof b.name === 'string') x.name = b.name
        if (typeof b.description === 'string') x.description = b.description
        if (b.budget !== undefined) { if (b.budget === null) delete x.budget; else x.budget = b.budget }
        if (b.tierLimit !== undefined) { if (b.tierLimit === null) delete x.tierLimit; else x.tierLimit = b.tierLimit }
        syncPrincipal(`client:${x.id}`, 'service', x.tierLimit)
        audit(c, 'client.update', x.name, 'Service client changed')
        return [200, x]
      }
      case 'admin.clients.action': {
        const x = db.clients.find((y) => y.id === params.id)
        if (!x) throw new HttpError(404, 'not-found', 'client not found')
        const b = (await readJson(req)) as { action?: string } | undefined
        if (b?.action === 'rotate-secret') {
          audit(c, 'client.rotate', x.name, `Rotated the secret of ${x.name}`)
          return [200, { client: x, secret: randomBytes(32).toString('base64url'), tokenEndpoint: `https://${PREFIX}-mock.auth.${REGION}.amazoncognito.com/oauth2/token`, scope: x.scope }]
        }
        if (b?.action === 'disable') { x.status = 'disabled'; audit(c, 'client.disable', x.name, `Disabled ${x.name}`); return [200, x] }
        if (b?.action === 'enable') { x.status = 'active'; audit(c, 'client.enable', x.name, `Enabled ${x.name}`); return [200, x] }
        throw new HttpError(400, 'bad-request', 'unknown action')
      }
      case 'admin.clients.delete': {
        const i = db.clients.findIndex((y) => y.id === params.id)
        if (i < 0) throw new HttpError(404, 'not-found', 'client not found')
        if (db.clients[i]!.status !== 'disabled') throw new HttpError(409, 'not-disabled', 'disable the client first')
        const [x] = db.clients.splice(i, 1)
        audit(c, 'client.delete', x!.name, `Deleted ${x!.name}`)
        return [204, undefined]
      }
      // ---- config
      case 'admin.config.get': failConfig(); return [200, configState()]
      case 'admin.config.saveDraft': {
        const b = asBody<SaveDraftRequest>(await readJson(req))
        if (!isObj(b.document) || typeof b.baseVersion !== 'string') throw new HttpError(400, 'bad-request', 'document and baseVersion are required')
        db.draft = { document: unmask(b.document as ConfigDocument), author: c.name, updatedAt: new Date().toISOString(), baseVersion: b.baseVersion }
        audit(c, 'config.draft', 'config draft', 'Saved a draft')
        return [200, configState()]
      }
      case 'admin.config.discardDraft': {
        if (db.draft) audit(c, 'config.discard', 'config draft', 'Discarded the draft')
        delete db.draft
        return [200, configState()]
      }
      case 'admin.config.redeliver': {
        audit(c, 'config.redeliver', `config ${active().version}`, `Re-delivered ${active().version}`)
        db.router = { status: 'pending', ...(db.router.reportedVersion ? { reportedVersion: db.router.reportedVersion } : {}) }
        db.configDelivery = { state: 'delivered', at: new Date().toISOString() }
        return [200, configState()]
      }
      case 'admin.identity.republish': {
        publishIdentity(c, 'republish')
        audit(c, 'member.update', 'identity', 'Republished identity/blocks.json and principals.json')
        return [200, { identity: db.identityDelivery }]
      }
      case 'admin.config.versions': failConfig(); return [200, { items: [...db.versions].reverse().map(({ document: _d, ...meta }) => meta) }]
      case 'admin.config.version': {
        const v = db.versions.find((x) => x.version === params.version)
        if (!v) throw new HttpError(404, 'not-found', 'version not found')
        const { document, ...meta } = v
        return [200, { meta, document: maskExternalIds(document) }]
      }
      case 'admin.config.validate': {
        const b = asBody<ValidateRequest>(await readJson(req))
        b.document = unmask(b.document)
        const issues = validator.validate(b.document)
        const doc = b.document as ConfigDocument
        return [200, { ok: issues.length === 0, issues, effects: issues.length ? [] : validator.effects(active().document, doc), changed: issues.length ? [] : changedSections(active().document, doc) }]
      }
      case 'admin.config.activate': {
        const b = asBody<ActivateRequest>(await readJson(req))
        b.document = unmask(b.document)
        if (typeof b.comment !== 'string' || !b.comment.trim()) throw new HttpError(400, 'bad-request', 'a comment is required')
        if (b.baseVersion !== active().version) throw new HttpError(409, 'config-version-moved', `version ${active().version} was activated while you were editing`)
        const n = active().n + 1
        const version = configVersion(n, Date.now())
        // The editor's document carries the version it started from; activation stamps the new one.
        const issues = validator.validate({ ...b.document, version })
        if (b.document.identity?.mode === 'require' && active().document.identity?.mode !== 'require' && !db.identityKeys.loaded) {
          // 73: its own code, the reason beside the issue.
          throw new HttpError(422, 'identity-keys-not-loaded', keysMessage(), [keysIssue()], db.identityKeys.reason)
        }
        if (issues.length) throw new HttpError(422, 'validation-failed', 'the document is invalid', issues)
        // ADR 0004 (console-api config.ts): a binding holds only under identity require.
        const bound = [...db.members, ...db.clients].filter((x) => x.lane !== undefined)
        if (bound.length && b.document.identity?.mode !== 'require') {
          const message = `${bound.length} caller(s) are bound to lanes; a binding holds only under identity 'require' (unbind them first)`
          throw new HttpError(422, 'lane-binding-identity', `identity ${b.document.identity?.mode ?? 'unknown'} refused: ${message}`, [{ path: '/identity/mode', message, code: 'identity', rule: 'lane-binding-identity' }])
        }
        const effects = validator.effects(active().document, b.document)
        if (effects.some((e) => e.severity === 'disruptive') && !b.confirmDisruptive) throw new HttpError(409, 'disruptive-unconfirmed', 'this change makes requests fail at once; confirm it')
        const document: ConfigDocument = { ...b.document, version }
        const meta = { version, n, author: c.name, createdAt: new Date().toISOString(), comment: b.comment.trim(), changed: changedSections(active().document, document), ...(b.rollbackOf ? { rollbackOf: b.rollbackOf } : {}) }
        db.versions.push({ ...meta, document })
        delete db.draft
        db.router = { status: 'pending', ...(db.router.reportedVersion ? { reportedVersion: db.router.reportedVersion } : {}) }
        audit(c, b.rollbackOf ? 'config.rollback' : 'config.activate', `config ${version}`, b.rollbackOf ? `Rolled back to ${b.rollbackOf} as ${version}` : `Activated ${version}`)
        return [200, { version: meta }]
      }
      case 'admin.config.familyRules': {
        try { return [200, familyRules(db, sp)] } catch (e) {
          if (e instanceof FamilyQueryError) throw new HttpError(400, 'bad-request', e.message)
          throw e
        }
      }
      case 'admin.assessor.customRules': {
        try { return [200, customRuleEvidence(db, sp)] } catch (e) {
          if (e instanceof CustomRuleQueryError) throw new HttpError(400, 'bad-request', e.message)
          throw e
        }
      }
      case 'admin.config.translateRules': {
        // Canned answers (task 11-10-console-routing-form §9): the real endpoint asks the deploy's rulesModel.
        const b = asBody<TranslateRulesRequest>(await readJson(req))
        if (!db.rulesTranslator) throw new HttpError(503, 'translate-unavailable', 'natural-language rules are off in this deployment')
        if (typeof b.text !== 'string' || b.text.trim().length < 1 || b.text.length > 500) throw new HttpError(400, 'bad-request', 'text: 1..500 characters')
        await new Promise((r) => setTimeout(r, 600))
        if (/unavailable/i.test(b.text)) throw new HttpError(503, 'translate-unavailable', 'the rules model did not answer')
        const zh = b.locale === 'zh-CN'
        const long = /long|100k|长/i.test(b.text)
        const plan = /plan|计划/i.test(b.text)
        // Task content (task 11-18): a proposed admin assessor rule instead of "task-content".
        const visual = /visual|animation|video|动画|视觉|视频/i.test(b.text)
        // ADR 0004: a sentence about HR work, with a lane `hr` in the active policy, becomes a rule into that lane.
        const hrLane = effectiveLanes().hr
        const hr = hrLane !== undefined && /\bhr\b|人事/i.test(b.text)
        const out: TranslateRulesResponse = hr
          ? {
            rules: [{ id: 'nl-1', when: { agentId: ['hr'] }, lane: 'hr' }],
            assessorRules: [{ source: zh ? '人事工作只用 hr 通道' : 'HR work stays in the hr lane', lane: 'hr', instruction: 'The task handles HR work: personnel records, compensation, hiring or performance reviews.' }],
            unsupported: [], model: db.rulesTranslator.model, costUsd: 0.0012, latencyMs: 1700, ...(hrLane.sealed ? { sealedLaneRule: true as const } : {}),
          }
          : visual
          ? {
            rules: /sub-?agent|子代理|子 agent/i.test(b.text) ? [{ id: 'nl-1', when: { lineageKind: 'subagent' }, tier: 'fast' }] : [],
            assessorRules: [{ source: zh ? '动画、视频或好看的视觉 UI 设计用 frontier 模型' : 'animation or video work, or good-looking visual UI design, should use a frontier model', tier: 'frontier',
              instruction: "The task is animation or video work, or designing a good-looking visual UI (layout, styling, motion). Judge the session's task, the first user message included." }],
            unsupported: [], model: db.rulesTranslator.model, costUsd: 0.0013, latencyMs: 1900,
          }
          : plan
          ? { rules: [{ id: 'nl-1', when: { permissionMode: ['plan'] }, tier: 'frontier' }], unsupported: [], model: db.rulesTranslator.model, costUsd: 0.0011, latencyMs: 1800 }
          : long
          ? { rules: [{ id: 'nl-1', when: { minPromptTokens: 100000 }, tier: 'frontier' }], unsupported: [], model: db.rulesTranslator.model, costUsd: 0.0011, latencyMs: 1800 }
          : {
            rules: [{ id: 'nl-1', when: { lineageKind: 'subagent' }, tier: 'fast' }],
            unsupported: [{ text: zh ? '难的调试任务用最好的模型' : 'hard debugging uses the best one', reason: 'task-content' }],
            model: db.rulesTranslator.model, costUsd: 0.0011, latencyMs: 1800,
          }
        audit(c, 'config.translateRules', 'routing rules', `Translated a sentence into ${out.rules.length} rule(s)${out.assessorRules?.length ? ` and ${out.assessorRules.length} assessor rule(s)` : ''}`)
        return [200, out]
      }
      case 'admin.assessor.packs': {
        const rs = db.records.filter((r) => r.detail.ts.slice(0, 10) >= new Date(db.now - 7 * 86_400_000).toISOString().slice(0, 10))
        const consulted = rs.filter((r) => r.detail.assessorDetail)
        const lat = consulted.map((r) => r.detail.assessorDetail!.latencyMs).sort((a, b) => a - b)
        const byTier: Record<string, number> = {}
        for (const r of consulted) { const t = r.detail.assessorDetail!.tier ?? 'no-opinion'; byTier[t] = (byTier[t] ?? 0) + 1 }
        const pct = (q: number) => lat.length ? lat[Math.min(lat.length - 1, Math.floor(q * lat.length))]! : 0
        return [200, {
          ...db.packs,
          stats: {
            range: { from: new Date(db.now - 7 * 86_400_000).toISOString().slice(0, 10), to: today() }, consultations: consulted.length,
            share: rs.length ? consulted.length / rs.length : 0, byTier,
            unavailableRate: consulted.length ? consulted.filter((r) => r.detail.assessorDetail!.status !== 'ok').length / consulted.length : 0,
            appliedRate: 0, cachedShare: 0, latencyP50Ms: pct(0.5), latencyP95Ms: pct(0.95),
            costUsd: consulted.reduce((s, r) => s + (r.detail.assessorDetail!.costUsd ?? 0), 0),
          },
        }]
      }
      case 'admin.gateway': return [200, db.gateway]
      case 'admin.accounts.get': {
        const section = (inForce() as { accounts?: AccountsSectionDoc }).accounts
        return [200, { boundary: accountBoundary(), home: { code: 'home', accountId: MOCK_HOME_ACCOUNT, region: REGION, weight: section?.homeWeight ?? 100 },
          accounts: maskExternalIds({ accounts: section ?? { accounts: [] } }).accounts.accounts, source: section ? 'document' : 'none', apiKeys: true } satisfies AccountsView]
      }
      // ADR 0008: write-only keys of API key Accounts (Secrets Manager <prefix>/accounts/<code>); the value is never
      // returned. The mock decodes short-term keys like the API, and takes the body's account as the key's owner (no STS).
      case 'admin.accounts.keyInfo': {
        const b = asBody<{ key?: unknown }>(await readJson(req))
        for (const k of Object.keys(b)) if (k !== 'key') throw new HttpError(400, 'bad-request', `${k.slice(0, 40)}: unexpected key`)
        if (!accountKeyTextOk(b.key)) throw new HttpError(400, 'bad-request', ACCOUNT_KEY_TEXT_REQUIRED)
        const parsed = parseAccountKey(b.key)
        if (!parsed.ok) throw new HttpError(400, 'bad-key', `key: ${parsed.reason}`)
        const { accountId, accountSource } = mockKeyAccount(b.key, parsed)
        return [200, { kind: parsed.kind, accountSource, ...(accountId ? { accountId } : {}),
          ...(parsed.kind === 'short-term' ? { region: parsed.region, expiresAt: parsed.expiresAt } : {}) } satisfies AccountKeyInfo]
      }
      case 'admin.accounts.key.get': case 'admin.accounts.key.put': case 'admin.accounts.key.delete': {
        const code = params.code ?? ''
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(code) || code === 'home') throw new HttpError(400, 'bad-request', 'code: an Account code')
        const statusOf = (k: MockAccountKey | undefined): AccountKeyStatus => (k ? { set: true, updatedAt: k.updatedAt, last4: k.value.slice(-4), kind: k.kind,
          ...(k.expiresAt ? { expiresAt: k.expiresAt } : {}), accountId: k.accountId, region: k.region } : { set: false })
        if (id === 'admin.accounts.key.get') return [200, statusOf(db.accountKeys.get(code))]
        if (id === 'admin.accounts.key.put') {
          const b = asBody<{ key?: unknown; accountId?: unknown; region?: unknown; expiresAt?: unknown }>(await readJson(req))
          const key = typeof b.key === 'string' ? b.key : ''
          // In the API's order, with its shared checks: key text, account id format (when given), Region, the given account
          // (Home, boundary), the key's form, the key's own account (ADR 0009). Not mirrored: unknown body fields,
          // expiresAt on a short-term key.
          if (!accountKeyTextOk(key)) throw new HttpError(400, 'bad-request', ACCOUNT_KEY_TEXT_REQUIRED)
          const given = b.accountId
          if (given !== undefined && (typeof given !== 'string' || !ACCOUNT_ID_PATTERN.test(given))) throw new HttpError(400, 'bad-request', ACCOUNT_ID_REQUIRED)
          if (typeof b.region !== 'string' || !REGION_PATTERN.test(b.region)) throw new HttpError(400, 'bad-request', 'region: the Account\'s AWS Region required')
          const boundary = accountBoundary()
          if (!apiKeyRegionAllowed(boundary, REGION, b.region)) throw new HttpError(400, 'account-outside-boundary', apiKeyRegionRefusal(boundary, REGION))
          const refuse = (accountId: string) => {
            const refusal = apiKeyAccountRefusal(boundary, MOCK_HOME_ACCOUNT, accountId)
            if (refusal) throw new HttpError(400, 'account-outside-boundary', refusal)
          }
          if (given !== undefined) refuse(given as string)
          const parsed = parseAccountKey(key)
          if (!parsed.ok) throw new HttpError(400, 'bad-key', `key: ${parsed.reason}`)
          const owner = mockKeyAccount(key, parsed).accountId
          if (owner !== undefined && given !== undefined && owner !== given) throw new HttpError(400, 'key-account-mismatch', 'key: made by another AWS account than this Account\'s')
          const accountId = owner ?? (given as string | undefined)
          if (accountId === undefined) throw new HttpError(400, 'bad-request', 'accountId: required, because this key does not name its AWS account')
          refuse(accountId)
          let expiresAt: string | undefined
          if (parsed.kind === 'short-term') {
            if (parsed.region !== b.region) throw new HttpError(400, 'key-region-mismatch', `key: a short-term key for ${parsed.region}`)
            if (Date.parse(parsed.expiresAt) <= Date.now()) throw new HttpError(400, 'key-expired', `key: expired at ${parsed.expiresAt}`)
            expiresAt = parsed.expiresAt
          } else if (b.expiresAt !== undefined) {
            const t = typeof b.expiresAt === 'string' ? Date.parse(b.expiresAt) : Number.NaN
            if (!Number.isFinite(t) || t <= Date.now()) throw new HttpError(400, 'bad-request', 'expiresAt: a future ISO 8601 date')
            expiresAt = new Date(t).toISOString()
          }
          // As the API: a live API key Account's key keeps its account and Region (409 account-in-force).
          const live = (inForce() as { accounts?: AccountsSectionDoc } | undefined)?.accounts?.accounts.find((a) => a.code === code && a.auth === 'apiKey')
          if (live && (live.accountId !== accountId || live.region !== b.region)) throw new HttpError(409, 'account-in-force', "an API key Account in force uses this code with another account or Region than this key's: its key must be for the same account and Region (to move it, remove the Account and activate that first, or use another code)")
          const k: MockAccountKey = { value: key, kind: parsed.kind, accountId, region: b.region, updatedAt: new Date().toISOString(), ...(expiresAt ? { expiresAt } : {}) }
          db.accountKeys.set(code, k)
          audit(c, 'account.key.set', `account:${code}`, `Set the ${parsed.kind} key of account ${code}`, { after: { action: 'set', account: code } })
          return [200, statusOf(k)]
        }
        db.accountKeys.delete(code)
        audit(c, 'account.key.delete', `account:${code}`, `Scheduled deletion of the key of account ${code}`, { after: { action: 'delete', account: code } })
        return [200, { set: false }]
      }
      case 'admin.providers.get': {
        const s = sectionFor(inForce(), db.baked)
        return [200, registryView(registryOf(s.section, s.version), { source: s.source, boundary: db.boundary, managedKeys: db.secretPrefix !== undefined })]
      }
      // ADR 0002: write-only provider keys (Secrets Manager <prefix>/providers/<id>); the value is never returned.
      case 'admin.providers.key.get': case 'admin.providers.key.put': case 'admin.providers.key.delete': {
        const pid = params.id ?? ''
        if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(pid)) throw new HttpError(400, 'bad-request', 'id: a provider id')
        if (db.secretPrefix === undefined) throw new HttpError(503, 'provider-keys-unavailable', 'this deployment gives the console no provider secret prefix')
        if (id === 'admin.providers.key.get') {
          const k = db.providerKeys.get(pid)
          return [200, k ? { set: true, updatedAt: k.updatedAt } : { set: false }]
        }
        if (id === 'admin.providers.key.put') {
          const b = asBody<{ key?: unknown }>(await readJson(req))
          const key = b.key
          if (typeof key !== 'string' || key.length < 1 || key.length > 4096 || !/^[\x20-\x7E]+$/.test(key)) throw new HttpError(400, 'bad-request', 'key: 1-4096 printable characters')
          const updatedAt = new Date().toISOString()
          db.providerKeys.set(pid, { value: key, updatedAt })
          audit(c, 'provider.key.set', `provider:${pid}`, `Set the key of provider ${pid}`, { after: { action: 'set', providerId: pid } })
          return [200, { set: true, updatedAt }]
        }
        db.providerKeys.delete(pid)
        audit(c, 'provider.key.delete', `provider:${pid}`, `Scheduled deletion of the key of provider ${pid}`, { after: { action: 'delete', providerId: pid } })
        return [200, { set: false }]
      }
      case 'admin.audit': {
        const q: AuditQuery = { ...dayRange(sp) }
        const actor = qStr(sp, 'actor'); const action = qList(sp, 'action'); const target = qStr(sp, 'target')
        const items = [...db.audit].reverse().filter((e) => {
          const d = e.ts.slice(0, 10)
          if (d < q.from || d > q.to) return false
          if (actor && !(e.actor.name ?? e.actor.kind).toLowerCase().includes(actor.toLowerCase())) return false
          if (action && !action.includes(e.action)) return false
          if (target && !e.target.toLowerCase().includes(target.toLowerCase())) return false
          return true
        })
        return [200, page(items, qStr(sp, 'cursor'), Number(qStr(sp, 'limit') ?? 50))]
      }
      case 'admin.health': {
        const range = (qStr(sp, 'range') ?? '24h') as HealthRange
        if (!['1h', '6h', '24h', '7d'].includes(range)) throw new HttpError(400, 'bad-request', 'invalid range')
        return [200, health(range)]
      }
      case 'admin.budgets.get': {
        const per = [
          ...db.members.filter((m) => m.budget).map((m) => ({ caller: db.principals.get(`user:${m.id}`)?.caller ?? { key: `user:${m.id}`, kind: 'user' as const, name: m.name }, budget: m.budget!, spentUsd: spent(`user:${m.id}`) })),
          ...db.clients.filter((x) => x.budget).map((x) => ({ caller: { key: `client:${x.id}`, kind: 'client' as const, name: x.name }, budget: x.budget!, spentUsd: spent(`client:${x.id}`) })),
        ]
        return [200, db.defaultBudget ? { default: db.defaultBudget, perPrincipal: per } : { perPrincipal: per }]
      }
      case 'admin.budgets.put': {
        const b = asBody<BudgetsPatch>(await readJson(req))
        if (!('default' in b)) throw new HttpError(400, 'bad-request', 'default is required (a budget or null)')
        if (b.default === null) delete db.defaultBudget
        else if (isObj(b.default) && typeof b.default.monthlyUsd === 'number' && b.default.monthlyUsd > 0) db.defaultBudget = b.default
        else throw new HttpError(400, 'bad-request', 'invalid budget')
        audit(c, 'settings.change', 'default budget', 'Default budget changed')
        return [200, { ok: true }]
      }
      case 'admin.settings.get': return [200, settingsView()]
      case 'admin.settings.patch': {
        const b = asBody<SettingsPatch>(await readJson(req))
        if ('retentionDays' in b) throw new HttpError(400, 'bad-request', 'retentionDays is the deploy parameter recordRetentionDays; change it with a CDK deploy')
        if (b.defaultBaseline !== undefined) {
          if (!BASELINES.includes(b.defaultBaseline)) throw new HttpError(422, 'validation-failed', 'invalid baseline', [{ path: '/defaultBaseline', message: 'unknown baseline' }])
          db.settings.defaultBaseline = b.defaultBaseline
        }
        audit(c, 'settings.change', 'deployment settings', 'Deployment settings changed', { after: b })
        return [200, settingsView()]
      }
    }
    if (id.startsWith('admin.models.') || id.startsWith('admin.catalog.')) {
      const body = req.method === 'GET' ? undefined : await readJson(req)
      currentCaller = c
      try {
        return catalogRoutes.dispatch(id, params, body)
      } catch (e) {
        if (e instanceof CatalogHttpError) throw new HttpError(e.status, e.code, e.message, e.issues)
        throw e
      } finally { currentCaller = undefined }
    }
    throw new HttpError(404, 'not-found', 'route not found')
  }

  function settingsView(): DeploymentSettings {
    return {
      defaultBaseline: db.settings.defaultBaseline,
      readOnly: { retentionDays: db.settings.retentionDays, refreshDays: 30, catalog: catalogRef(), universe: universe() },
      identity: db.identityDelivery,
    }
  }

  function health(range: HealthRange): HealthReport {
    const steps = { '1h': [60, 60_000], '6h': [72, 300_000], '24h': [96, 900_000], '7d': [168, 3600_000] }[range] as [number, number]
    const r = rng(7)
    const series = (base: number, amp: number): Series[] => Array.from({ length: steps[0] }, (_, i) => ({
      t: new Date(db.now - (steps[0] - 1 - i) * steps[1]).toISOString(), v: Math.max(0, base + amp * Math.sin(i / 6) + (r() - 0.5) * amp * 0.6),
    }))
    return {
      range, tasks: { running: 2, desired: 2 },
      requestsPerMin: series(14, 6), rate4xx: series(0.012, 0.006), rate5xx: series(0.002, 0.002), failovers: series(0.3, 0.3),
      overheadP50: series(4, 1), overheadP99: series(11, 3), ttfbP50: series(900, 200), ttfbP99: series(3100, 700), hitRate: series(0.86, 0.04), switches: series(0.5, 0.4),
      missesByReason: { ttl_expired: 12, model_changed: 3, prefix_changed: 2 },
      assessor: { latencyP50Ms: 610, latencyP95Ms: 1180, unavailableRate: 0.05 },
      fallbackSigns: { router5xx: 2, unhealthyTargets: 0, tasksBelowDesired: false },
      config: { activeVersion: active().version, ...(db.router.reportedVersion ? { reportedVersion: db.router.reportedVersion } : {}), rejections: 0 },
      ingestLagSeconds: 45,
      alarms: [{ name: `${PREFIX}-router-5xx`, state: 'OK', since: new Date(db.now - 86_400_000).toISOString() }],
    }
  }

  function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra })
    res.end(body === undefined ? '' : JSON.stringify(body))
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (o.latencyMs) await new Promise((r) => setTimeout(r, o.latencyMs))
    if (req.method === 'GET' && url.pathname === '/config.json') return send(res, 200, o.runtimeConfig)
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { message: 'Not Found' })
    // 1. The JWT authorizer (production: API Gateway answers these, with its own bodies).
    const auth = authenticate(req)
    if ('status' in auth) return send(res, auth.status, { message: auth.status === 401 ? 'Unauthorized' : 'Forbidden' }, auth.status === 401 ? { 'www-authenticate': 'Bearer' } : {})
    const requestId = `req-${randomBytes(6).toString('hex')}`
    try {
      const m = matchRoute(req.method ?? 'GET', url.pathname)
      if (!m) throw new HttpError(404, 'not-found', 'route not found')
      // 2. The group check per route.
      const sub = auth.claims.sub as string
      const role = roleOf(sub, auth.claims['cognito:groups'])
      if (!allowed(m.route, role)) throw new HttpError(403, 'forbidden', 'this route needs another group')
      const account = MOCK_ACCOUNTS.find((a) => a.sub === sub)
      const caller: Caller = { sub, key: `user:${sub}`, role: role as Role, name: account?.name ?? sub }
      const [status, body] = await dispatch(m.route.id, m.params, url.searchParams, req, caller)
      send(res, status, body)
    } catch (e) {
      if (e instanceof HttpError) {
        const body: ApiErrorBody = { error: { code: e.code, message: e.message, requestId } }
        if (e.issues) body.error.issues = e.issues
        if (e.reason) body.error.reason = e.reason
        return send(res, e.status, body)
      }
      send(res, 500, { error: { code: 'internal', message: 'internal error', requestId } } satisfies ApiErrorBody)
    }
  }

  return { handle }
}
