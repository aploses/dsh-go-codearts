// 手机端的 CodeArts 入口：上游整份服务端代码已并入 lib/core.mjs，网页设置卡在 lib/client/。
// 这里把登录、账号状态、今日用量搬到原生胶囊和面板里。
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { linkHostDeps, resolveHostModules, hostModulesOrThrow } from './host.mjs'

// ── 宿主依赖自愈 ──────────────────────────────────────────────────────────
// 宿主依赖几乎全是 peerDependencies。
// `dsh plugin add` 把本插件装下来时，pnpm 只会装 provider 包本身，
// 它自己的 node_modules 是空的，于是 import 时抛
// "Cannot find package '@deepseek-ai/dsh-llm'" / "@earendil-works/pi-ai"，
// 整个插件起不来。这里在模块加载阶段（早于 provider 被 import）给它补一条
// 指向宿主 node_modules 的链接；补过就跳过，pnpm 重装后会自动再补。
import { existsSync as __exists, symlinkSync as __link } from 'node:fs'
import { join as __join, dirname as __dirname, basename as __basename } from 'node:path'
import { fileURLToPath as __fileURL } from 'node:url'

function __hostModules() {
  return resolveHostModules()
}

// 本插件直接依赖的宿主包（core.mjs 里的 import 全集）。
const HOST_DEPS = [
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-llm-pi-ai',
  '@deepseek-ai/dsh-settings',
  '@deepseek-ai/schemastery',
  'partial-json',
  'undici',
]

function __ensureHostDeps() {
  hostModulesOrThrow('dsh-go-codearts')
  const here = __dirname(__fileURL(import.meta.url))
  const nm = __dirname(__dirname(here))
  // 只处理真正装在 <profile>/node_modules 下的情况；link 到开发目录时跳过。
  if (__basename(nm) !== 'node_modules') return
  // 逐个包建软链，不把整个宿主 node_modules 链进来，避免被 npm 顺着链清空宿主。
  linkHostDeps(__dirname(here), HOST_DEPS, ['node_modules'])
}

__ensureHostDeps()
// 上游 CodeArts 服务端整份代码已并入本包（lib/core.mjs）。
// 必须先建好宿主依赖链接再动态载入，静态 import 会在建链接之前解析而失败。
let Schema
let core
try {
  ;({ default: Schema } = await import('@deepseek-ai/schemastery'))
  core = await import('./core.mjs')
} catch (error) {
  throw new Error(
    `[dsh-go-codearts] 加载宿主依赖失败：${error && error.message ? error.message : error}。` +
      `请确认是以 dsh plugin add 装进 <profile>/node_modules（开发目录需自备 node_modules 链接），` +
      `或设置 DSH_HOST_NODE_MODULES=<DSH 的 node_modules 绝对路径>。`,
  )
}
// ──────────────────────────────────────────────────────────────────────────


export const name = 'dsh-go-codearts'
export const inject = core.inject

function dshHome() {
  const env = process.env.DSH_HOME
  return env !== undefined && env !== '' ? env : join(homedir(), '.dsh')
}

let modCache = null
let ctxRef = null   // 引擎根 ctx：用于写 pinned 后强制重载 provider，让切号即时生效
let settingsRef = null   // 引擎 settings 服务：原生设置页改的开关写进 provider 配置
const CODEARTS_PROVIDER_ENTRY = 'dsh-go-codearts'   // 合并后 provider 就挂在本 entry 上
/** 优先用插件自带的 vendor 副本（解压即用），没有再退回宿主 profile 里装的。 */
async function codearts() {
  if (modCache !== null) return modCache
  const candidates = [join(dirname(fileURLToPath(import.meta.url)))]
  const profilesDir = join(dshHome(), 'profiles')
  let profiles = []
  try {
    profiles = await readdir(profilesDir)
  } catch {}
  // （已并入本包，无需回退到 profile 安装的副本）
  for (const lib of candidates) {
    let files = []
    try {
      files = await readdir(lib)
    } catch {
      continue
    }
    const auth = files.find((f) => /^auth-.*\.mjs$/.test(f))
    const upstream = files.find((f) => /^upstream-.*\.mjs$/.test(f))
    if (auth === undefined || upstream === undefined) continue
    modCache = {
      mod: await import(pathToFileURL(join(lib, auth)).href),
      up: await import(pathToFileURL(join(lib, upstream)).href),
      lib,
    }
    return modCache
  }
  throw new Error('插件自带的 CodeArts 副本损坏')
}

const SEL_FILE = () => join(dshHome(), '.codearts-account.json')
function loadCurrentId() {
  try { return String(JSON.parse(readFileSync(SEL_FILE(), 'utf8')).account ?? '') } catch { return '' }
}
function saveCurrentId(id) {
  try { writeFileSync(SEL_FILE(), JSON.stringify({ account: id }), 'utf8') } catch {}
}
let currentId = loadCurrentId()
let logoutArmed = ''

/** 从账号列表里挑当前账号：显式选择优先，否则用上游 selected，否则第一个。 */
function pickAccount(accounts) {
  if (currentId !== '') return accounts.find((a) => String(a.id) === currentId) ?? accounts.find((a) => a.selected === true) ?? accounts[0]
  return accounts.find((a) => a.selected === true) ?? accounts[0]
}

async function readAccounts() {
  try {
    const doc = JSON.parse(await readFile(join(dshHome(), '.codearts-accounts.json'), 'utf8'))
    const order = Array.isArray(doc.order) ? doc.order : Object.keys(doc.accounts ?? {})
    return order.filter((id) => doc.accounts?.[id] !== undefined).map((id) => ({ id, ...doc.accounts[id] }))
  } catch {
    return []
  }
}

async function removeAccountFile(id) {
  const file = join(dshHome(), '.codearts-accounts.json')
  const doc = JSON.parse(await readFile(file, 'utf8'))
  delete doc.accounts?.[id]
  if (Array.isArray(doc.order)) doc.order = doc.order.filter((x) => x !== id)
  await writeFile(file, JSON.stringify(doc, null, 2), 'utf8')
  if (currentId === id) { currentId = ''; saveCurrentId('') }
  creditCache.at = 0
  lastCheckin.at = 0
}

function todayKey() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 账号名缓存：本地文档 userName/label 常为空，向上游查一次后记住。 */
const userNameCache = Object.create(null)

/** 取账号对应的真实用户名（华为云账号名如 hw018116243356249）。取不到返回 ''。 */
async function fetchUserName(accountId) {
  if (accountId === '' || accountId === undefined) return ''
  if (userNameCache[accountId] !== undefined) return userNameCache[accountId]
  try {
    const { mod, up } = await codearts()
    const Store = mod.t ?? mod.CodeArtsAccountStore
    const store = new Store((mod.i ?? mod.codeartsAccountsPath)(dshHome()), (mod.a ?? mod.codeartsAuthPath)(dshHome()))
    const cred = await store.resolve(accountId)
    if (cred === null || cred === undefined) return ''
    const who = await up.l(cred)
    const name = String(who?.userName ?? '')
    userNameCache[accountId] = name
    return name
  } catch {
    return ''
  }
}

async function readUsage() {
  try {
    const doc = JSON.parse(await readFile(join(dshHome(), '.codearts-usage.json'), 'utf8'))
    return doc.days?.[todayKey()] ?? {}
  } catch {
    return {}
  }
}

function clip(text, limit) {
  const str = String(text ?? '')
  return str.length <= limit ? str : `${str.slice(0, Math.max(0, limit - 1))}…`
}

// 面板里用的别名，跟 clip 同一实现。
const clipText = clip

/** 读本 entry（合并后就是 provider）的实时配置。 */
function readCodeartsConfig() {
  try {
    const svc = settingsRef
    if (svc?.describe === undefined) return {}
    const row = svc.describe().find((r) => r.ns === CODEARTS_PROVIDER_ENTRY)
    return row?.value ?? {}
  } catch {
    return {}
  }
}

// 模型列表短时缓存：面板每点一下都去问上游会很慢（表现为「转圈/卡住」）。
// 只缓存列表本身，不看凭据；60 秒内复用，切号或点「刷新」时清掉。
let __modelCache = { at: 0, key: '', list: [] }
const __MODEL_TTL = 60_000

async function fetchModelsCached(cred, force = false) {
  const key = cred === null || cred === void 0 ? '' : String(cred.accountId ?? cred.accessToken ?? 'default')
  const now = Date.now()
  if (!force && __modelCache.key === key && now - __modelCache.at < __MODEL_TTL && __modelCache.list.length > 0) {
    return __modelCache.list
  }
  let list = []
  if (cred !== null) {
    try {
      const read = await core.fetchModels(cred)
      list = read?.models ?? read ?? []
    } catch {}
  }
  if (!Array.isArray(list) || list.length === 0) list = core.FALLBACK_CODEARTS_MODELS ?? []
  __modelCache = { at: Date.now(), key, list }
  return list
}

/** 写本 entry 的一个顶层字段，立即生效（同 entry，不需要跨 entry 同步）。 */
/** 一次写多个字段：串行 mutate 会各自读一次 revision，既慢又容易冲突。 */
async function writeCodeartsConfigBatch(entries) {
  const svc = settingsRef
  if (svc?.mutate === undefined) throw new Error('settings unavailable')
  let rows = []
  try { rows = svc.describe() } catch (e) { throw new Error('describe failed: ' + String(e?.message ?? e)) }
  const row = rows.find((r) => r.ns === CODEARTS_PROVIDER_ENTRY)
  if (row === undefined) {
    console.error('[local-codearts] ns not found. want=' + CODEARTS_PROVIDER_ENTRY + ' have=' + rows.map((r) => r.ns).join(','))
    throw new Error('entry ' + CODEARTS_PROVIDER_ENTRY + ' not configurable')
  }
  const ops = entries.map(([field, value]) => ({ op: 'set', path: [field], value }))
  await svc.mutate(CODEARTS_PROVIDER_ENTRY, ops, row.revision)
  console.log('[local-codearts] wrote ' + entries.map(([f, v]) => f + '=' + JSON.stringify(v)).join(', ').slice(0, 120))
}

async function writeCodeartsConfig(field, value) {
  await writeCodeartsConfigBatch([[field, value]])
}

/** 取当前账号的凭据（会按需续期）。取不到返回 null。 */
async function resolveCredential() {
  try {
    const accounts = await readAccounts()
    if (accounts.length === 0) return null
    const acct = pickAccount(accounts)
    const { mod } = await codearts()
    const Store = mod.t ?? mod.CodeArtsAccountStore
    const store = new Store((mod.i ?? mod.codeartsAccountsPath)(dshHome()), (mod.a ?? mod.codeartsAuthPath)(dshHome()))
    return (await store.resolve(acct?.id)) ?? null
  } catch {
    return null
  }
}

function fmtTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

function expiryText(iso) {
  if (typeof iso !== 'string') return '未知'
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return '未知'
  const left = at - Date.now()
  if (left <= 0) return '已过期'
  const min = Math.round(left / 60_000)
  return min >= 90 ? `${Math.round(min / 60)} 小时后` : `${min} 分钟后`
}

let stripEmit = null
let stripLocale = 'zh'

async function pushStrip(force) {
  const emit = stripEmit
  if (typeof emit !== 'function') return
  const zh = !stripLocale.startsWith('en')
  const accounts = await readAccounts()
  if (accounts.length === 0) {
    emit({ text: zh ? '码道未登录' : 'CodeArts off', tone: 'warn' })
    return
  }
  const c = await fetchCredits(force === true, pickAccount(accounts)?.id)
  if (c.value !== null) {
    const text = zh ? `码道 余 ${fmtCredit(c.value.remain)} 积分` : `CodeArts ${fmtCredit(c.value.remain)} left`
    emit({ text: text.slice(0, 24), tone: c.value.remain <= 0 ? 'warn' : 'good' })
    return
  }
  const usage = await readUsage()
  const n = usage.requests ?? 0
  emit({ text: zh ? `码道 今日 ${n} 次` : `CodeArts ${n} today`, tone: 'good' })
}

let session = null

async function startLogin(zh) {
  if (session !== null) {
    return { link: session.url, toast: zh ? '授权页已经打开了，去浏览器登录' : 'The sign-in page is already open' }
  }
  const { mod } = await codearts()
  const start = mod.g ?? mod.startLogin
  const s = await start()
  session = s
  s.promise
    .then(async (token) => {
      const Store = mod.t ?? mod.CodeArtsAccountStore
      const accountsPath = (mod.i ?? mod.codeartsAccountsPath)(dshHome())
      const legacyPath = (mod.a ?? mod.codeartsAuthPath)(dshHome())
      const store = new Store(accountsPath, legacyPath)
      const newId = await store.upsertFromOAuth(token)
      // 刚登录/新增的号设为唯一置顶：否则旧号还 pinned 着，
      // provider 会继续用旧号，看起来像「登录了新号却还是旧号」。
      try {
        for (const id of await store.ids()) await store.setPinned(id, id === newId)
        currentId = newId
        saveCurrentId(newId)
      } catch (e) {
        console.warn('[local-codearts] pin new account failed:', String(e?.message ?? e))
      }
      session = null
      await pushStrip()
    })
    .catch(() => {
      session = null
    })
  return { link: s.url, toast: zh ? '在浏览器里登录后会自动记住' : 'Sign in, then it is saved' }
}

let lastCheckin = { at: 0, state: '', amount: 0 }

async function claimState(force, accountId) {
  const acct = accountId ?? pickAccount(await readAccounts())?.id
  if (!force && lastCheckin.account === acct && Date.now() - lastCheckin.at < 60_000) return lastCheckin
  const accounts = await readAccounts()
  if (accounts.length === 0) return { at: Date.now(), state: 'not-logged-in', amount: 0 }
  try {
    const { up } = await codearts()
    const Store = mod0().t
    const store = new Store((mod0().i)(dshHome()), (mod0().a)(dshHome()))
    const cred = await store.resolve(acct ?? accounts[0].id)
    const campaigns = await up.f(cred)
    const daily = up.j(campaigns)
    if (daily === undefined) return lastCheckin = { at: Date.now(), account: acct, state: 'unavailable', amount: 0 }
    const state = daily.claimable === true ? 'claimable' : (up.T(daily.status) ? 'already' : 'unavailable')
    return lastCheckin = { at: Date.now(), account: acct, state, amount: Number(daily.amount ?? 0) }
  } catch {
    return lastCheckin = { at: Date.now(), account: acct, state: 'error', amount: 0 }
  }
}

function mod0() {
  return modCache.mod
}

async function checkin(event) {
  const zh = !String(event?.locale ?? '').startsWith('en')
  const accounts = await readAccounts()
  if (accounts.length === 0) {
    return { open: 'panel:ca-main', toast: zh ? '还没登录码道，先进面板登录' : 'Sign in first' }
  }
  try {
    const acct = pickAccount(accounts)?.id
    const pre = await claimState(false, acct)
    if (pre.state === 'already') return { toast: zh ? '今天已经签过了' : 'Already checked in today' }
    if (pre.state === 'not-logged-in') return { open: 'panel:ca-main', toast: zh ? '还没登录码道' : 'Not signed in' }
    const { up } = await codearts()
    const Store = mod0().t
    const store = new Store((mod0().i)(dshHome()), (mod0().a)(dshHome()))
    const cred = await store.resolve(acct ?? accounts[0].id)
    const answer = await up.a(cred)
    if (answer.state === 'claimed') {
      lastCheckin = { at: Date.now(), account: acct, state: 'already', amount: 0 }
      await pushStrip(true)
      return { toast: zh ? `签到成功，+${Number(answer.amount ?? 0)} 积分` : `Checked in +${Number(answer.amount ?? 0)}` }
    }
    if (answer.state === 'already') {
      lastCheckin = { at: Date.now(), account: acct, state: 'already', amount: 0 }
      return { toast: zh ? '今天已经签过了' : 'Already checked in today' }
    }
    return { toast: zh ? `签到没成功：${String(answer.message || answer.state).slice(0, 16)}` : 'Check-in failed' }
  } catch (error) {
    return { toast: zh ? `签到失败：${String(error?.message ?? error).slice(0, 16)}` : 'Check-in failed' }
  }
}

// 自动签到开关：写在 DSH_HOME，默认开启（保持现在的行为）。
const AUTO_FILE = () => join(dshHome(), '.codearts-auto-checkin.json')
async function autoEnabled() {
  try {
    const doc = JSON.parse(await readFile(AUTO_FILE(), 'utf8'))
    return doc.enabled !== false
  } catch {
    return true
  }
}
async function setAutoEnabled(on) {
  try {
    await writeFile(AUTO_FILE(), JSON.stringify({ enabled: on }, null, 2), 'utf8')
  } catch {}
}

// 自动签到：引擎在线时每 30 分钟检查一次，遍历本机所有账号逐个签到（全账号）。
// 去重 key = 日期 + 账号，互不影响；服务端也按天去重，重载后重复检查不会重复领取。
const autoCheckinDays = new Set()
async function autoCheckin() {
  if (!(await autoEnabled())) return
  const d = new Date()
  const dayKey = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  const accounts = await readAccounts()
  if (accounts.length === 0) return
  for (const acc of accounts) {
    const acct = String(acc?.id ?? '')
    if (acct === '') continue
    const key = `${dayKey}-${acct}`
    if (autoCheckinDays.has(key)) continue
    try {
      const pre = await claimState(true, acct)
      if (pre.state === 'already') { autoCheckinDays.add(key); continue }
      if (pre.state !== 'claimable') continue
      const { up } = await codearts()
      const Store = mod0().t
      const store = new Store((mod0().i)(dshHome()), (mod0().a)(dshHome()))
      const cred = await store.resolve(acct)
      const answer = await up.a(cred)
      if (answer.state === 'claimed' || answer.state === 'already') {
        autoCheckinDays.add(key)
        await pushStrip(true)
      }
    } catch {}
  }
}

// 今日是否有调用记录：决定面板里画柱状图还是显示一句人话（无数据时 App 自己会画「暂无数据」）。
let hasHourData = false
let hasLoginExpired = false


// ── 原生设置界面 ──────────────────────────────────────────────────────────
// dsh-go-bridge（App 侧）只给「导出 Config 且 toJSON 可用」的 entry 画原生设置页
// （plugin-config.js 里 schema = entry.fiber.runtime.Config，拿不到就判 no-schema，
//  界面回退成「在网页版打开」）。这里提供扁平开关，App 读 schema 就能生成原生页面。
// 能力页的中文说明。App 的标题由字段名生成（改不了），但每项下面的说明
// 可以用 description() 覆盖成中文。
const ZH_DESC = {
  enabledModels: '模型选择器里出现的模型 id（留空表示全部）',
  contextWindowOverrides: '按模型覆盖上下文窗口（模型 id → tokens）',
  maxTokensOverrides: '按模型覆盖最大输出（模型 id → tokens）',
  maxConcurrentPerAccount: '每个账号的默认并发上限（默认 2）',
  maxConcurrentOverrides: '按账号覆盖并发上限（账号 id → 槽位）',
  retryPolicy: '这个 provider 的重试预算（默认 8 次）',
  showCreditDock: '在输入框下方显示剩余积分',
  showQueueDock: '在输入框下方显示上游排队位置',
  showSidebarPanel: '在 DSH 侧栏图标列显示码道入口',
  showSettingsEntry: '在 DSH 设置左侧导航显示码道入口',
  showModelDetailDock: '在输入框下方显示「模型 · 倍率」',
  autoClaim: '自动领取每个已登录账号的每日签到积分',
  keepAliveDaemon: '后台常驻进程刷新 OAuth 凭据，DSH 关闭也继续',
  queueWaitUntilReady: '上游返回排队时保持流连接，等到就绪再继续',
}

const upstreamZh = {}
for (const [key, schema] of Object.entries(core.Config.dict)) {
  upstreamZh[key] = ZH_DESC[key] !== undefined ? schema.description(ZH_DESC[key]) : schema
}

export const Config = Schema.object({
  // 上游 CodeArts 的全部字段（autoClaim / keepAliveDaemon 本来就在里面），
  // 同一个 entry，原生设置页与网页版设置卡读写同一份。
  ...upstreamZh,
}).description('这里放常用开关。模型目录、并发覆盖等详细参数也可以直接在网页版「设置 → 能力 → CodeArts」改，两边是同一份配置。')

export async function apply(ctx, rawConfig) {
  ctxRef = ctx
  // 上游 apply 是 async（和 WB 不同）：必须 await，否则 provider 注册的异常
  // 会被静默吞掉，entry 加载失败后 App 里整个插件就消失了。
  // 但也不能让它的异常中断本插件的原生面板：捕获后记日志，继续往下注册胶囊/面板。
  try {
    await core.apply(ctx, rawConfig)
  } catch (error) {
    console.error('[local-codearts] upstream apply failed:', String(error?.message ?? error))
    try { ctx.logger?.error?.('dsh-go-codearts: upstream apply failed', error) } catch {}
  }
  ctx.inject(['settings'], (sctx) => {
    settingsRef = sctx.settings ?? null
  })
  ctx.inject(['dshGo'], (ctx) => {
    const forceLogin = async (zh) => {
      try {
        return await startLogin(zh)
      } catch (error) {
        return { toast: zh ? `登录没起来：${String(error?.message ?? error).slice(0, 24)}` : 'Sign-in did not start' }
      }
    }
    const openCredits = async (zh) => {
      if ((await readAccounts()).length > 0) return { open: 'panel:ca-main', toast: zh ? '码道已登录，积分在这里' : 'Signed in; credits here' }
      try {
        return await startLogin(zh)
      } catch (error) {
        return { toast: zh ? `登录没起来：${String(error?.message ?? error).slice(0, 24)}` : 'Sign-in did not start' }
      }
    }
    ctx.dshGo.on('login', async (scope, event) => openCredits(!String(event.locale ?? '').startsWith('en')))

    ctx.dshGo.strip('ca-state', (scope, emit, caps) => {
      stripEmit = typeof emit === 'function' ? emit : null
      stripLocale = String(caps?.locale ?? 'zh')
      void pushStrip()
      void autoCheckin()
      const timer = setInterval(() => void pushStrip(), 60_000)
      const autoTimer = setInterval(() => void autoCheckin(), 30 * 60_000)
      return () => {
        clearInterval(timer)
        clearInterval(autoTimer)
        stripEmit = null
      }
    })

    ctx.dshGo.panel('ca-main', {
      view: (scope, caps) => {
        const zh = !String(caps?.locale ?? 'zh').startsWith('en')
        return {
          type: 'stack',
          title: zh ? '码道用量' : 'CodeArts usage',
          children: [
            { type: 'actions', items: [
              { label: zh ? '自动任务' : 'Automation', action: 'open-auto', icon: 'repeat' },
              { label: zh ? '模型' : 'Models', action: 'open-models', icon: 'model' },
            ] },
            { type: 'metric', label: zh ? '剩余积分' : 'Credits left', value: { $: 'data.creditText' }, tone: { $: 'data.creditTone' }, caption: { $: 'data.creditCaption' } },
            { type: 'progress', value: { $: 'data.usedPct' }, max: 100, label: zh ? '已用额度' : 'Used', caption: { $: 'data.usedCaption' } },
            { type: 'keyValue', items: [
              [zh ? '套餐' : 'Plan', { $: 'data.planText' }],
              [zh ? '积分总量' : 'Total', { $: 'data.totalText' }],
              [zh ? '已用' : 'Used', { $: 'data.usedText' }],
              [zh ? '即将过期' : 'Expiring', { $: 'data.expiringText' }],
              [zh ? '账号' : 'Account', { $: 'data.accountLabel' }],
              [zh ? '有效期' : 'Token expires', { $: 'data.expiryText' }],
              [zh ? '今日请求' : 'Requests today', { $: 'data.requestText' }],
              [zh ? '今日 tokens' : 'Tokens today', { $: 'data.tokenText' }],
              [zh ? '今日签到' : 'Check-in', { $: 'data.checkinText' }],
              [zh ? '今日获得' : 'Earned today', { $: 'data.todayEarnedText' }],
            ] },
            hasHourData
              ? { type: 'chart', kind: 'bar', categories: { $: 'data.hourCats' }, series: [{ values: { $: 'data.hourVals' } }], unit: 'tokens', caption: zh ? '今日按小时（本机账本）' : 'today by hour' }
              : { type: 'text', text: zh ? '今日无调用记录' : 'No calls today', tone: 'muted' },
            { type: 'text', text: { $: 'data.accountNote' }, tone: 'muted' },
            ...(hasLoginExpired ? [{ type: 'callout', text: { $: 'data.expiredText' }, tone: 'bad' }] : []),
            { type: 'list', items: { $: 'data.accountItems' } },
            { type: 'actions', items: [
              { label: zh ? '刷新' : 'Refresh', action: 'refresh', style: 'primary' },
              { label: zh ? '签到' : 'Check in', action: 'checkin' },
              { label: zh ? '加账号' : 'Add account', action: 'add' },
              { label: zh ? '退出账号' : 'Sign out', action: 'logout' },
            ] },
            { type: 'callout', text: zh ? '详细参数（诊断、SDK等）请回到 网页版「我的→设置→ 码道」修改——原生界面不支持该格式。' : 'Detailed settings (diagnostics, SDK) are available in the web app under Me → Settings → CodeArts.', tone: 'info' },
            { type: 'actions', items: [
              { label: { $: 'data.cheerLabel' }, action: 'cheer', style: 'plain' },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps?.locale ?? 'zh').startsWith('en')
        let stopped = false
        const tick = async () => {
          if (stopped) return
          try {
            const accounts = await readAccounts()
            const usageAll = await readUsage()
            const a = pickAccount(accounts)
            const c = await fetchCredits(false, a?.id)
            // 账本里每天的用量按账号分在 accounts[账号] 下，顶层没有 requests/totalTokens
            // （那是很早的旧结构）。读当前账号那一行，切号后数字才会跟着变。
            const usage = (a !== undefined && usageAll.accounts?.[a.id]) || usageAll
            // 账号自己的小时桶优先（切号后图表只看这个号）；老账本没有时退回当天顶层。
            const hours = usage.hours ?? usageAll.hours ?? {}
            const keys = Object.keys(hours).sort((x, y) => Number(x) - Number(y))
            hasHourData = keys.length > 0
            const v = c.value
            const ck = await claimState(false, a?.id)
            const checkinText = ck.state === 'already' ? (zh ? '已签' : 'done') : ck.state === 'claimable' ? (zh ? '可领' : 'ready') : ck.state === 'not-logged-in' ? '—' : '—'
            const usedPct = v !== null && v.total > 0 ? Math.min(100, Math.round((v.used / v.total) * 1000) / 10) : 0
            // 登录态失效判断：账号被标 stale（refresh token 被抢用/作废），或本机 token 已过期。
            // 和 WB 一样给出明确引导，别让用户只看到「— / 取不到」不知道要重新登录。
            const tokenExpired = a !== undefined && typeof a.expiration === 'string' && Date.parse(a.expiration) <= Date.now()
            const accountStale = a !== undefined && a.stale === true
            const loginExpired = accountStale || tokenExpired || (v === null && (c.error === 'not-signed-in' || /invalid|expired|401|400|stale|used/i.test(String(c.error ?? ''))))
            hasLoginExpired = loginExpired
            if (stopped) return
            emit({
              creditText: v !== null ? `${fmtCredit(v.remain)} ${zh ? '积分' : 'credits'}` : '—',
              creditTone: v === null ? 'warn' : v.remain <= 0 ? 'bad' : 'good',
              creditCaption: loginExpired
                ? (zh ? '登录已失效，请退出账号后重新登录' : 'Sign-in expired — sign out and add the account again')
                : v !== null ? (zh ? `共 ${fmtCredit(v.total)} 积分` : `of ${fmtCredit(v.total)}`) : (c.error === 'not-signed-in' ? (zh ? '未登录' : 'signed out') : (zh ? `取不到：${c.error}` : c.error)),
              usedPct,
              usedCaption: v !== null ? `${fmtCredit(v.used)} / ${fmtCredit(v.total)}` : '—',
              planText: v !== null && v.plan !== '' ? v.plan : '—',
              totalText: v !== null ? `${fmtCredit(v.total)} ${zh ? '积分' : 'credits'}` : '—',
              usedText: v !== null ? `${fmtCredit(v.used)} ${zh ? '积分' : 'credits'}` : '—',
              expiringText: v !== null ? `${fmtCredit(v.expiring)} ${zh ? '积分' : 'credits'}` : '—',
              // 签到奖励金额：上游 claimState 已返回 amount，今日领取就是今日获得。
              todayEarnedText: ck.state === 'already' && Number(ck.amount ?? 0) > 0 ? `${fmtCredit(Number(ck.amount))} ${zh ? '积分' : 'credits'}` : (ck.state === 'already' ? (zh ? '0 积分' : '0 credits') : '—'),
              accountLabel: a === undefined ? '—' : String((a.userName || a.label || '') || (await fetchUserName(a.id)) || a.id).slice(0, 24),
              expiryText: a === undefined ? '—' : expiryText(a.expiration),
              requestText: `${Number(usage.requests ?? 0)} ${zh ? '次' : 'req'}`,
              tokenText: `${fmtTokens(usage.totalTokens ?? 0)} tokens`,
              checkinText,
              hourCats: keys.map((k) => `${k}时`),
              hourVals: keys.map((k) => hours[k]?.totalTokens ?? 0),
              accountNote: accounts.length > 1
                ? (zh ? '点一行切换账号，积分和签到都跟着换。' : 'Tap a row to switch accounts.')
                : (zh ? `本机 ${accounts.length} 个账号；点「加账号」可再登一个。` : `${accounts.length} account(s). Tap "Add account" for another.`),
              accountItems: accounts.map((x) => {
                const on = String(x.id) === String(a?.id ?? '')
                return {
                  title: clip(String(x.userName || x.label || '') || userNameCache[x.id] || x.id, 24),
                  subtitle: on ? (zh ? '当前使用' : 'in use') : (zh ? '点一下切换' : 'tap to switch'),
                  trailing: on ? (zh ? '当前' : 'now') : (zh ? '切换' : 'switch'),
                  tone: on ? 'good' : 'muted',
                  action: { id: 'switch-account', args: { account: String(x.id) } },
                }
              }),
              expiredText: zh
                ? '这个账号的登录已失效（token 过期或凭据作废），请点「退出账号」后重新登录。保活只能在凭据有效时续期，已作废的必须重登。'
                : 'This account has expired (token invalid or credential revoked). Tap "Sign out" and sign in again.',
              cheerLabel: zh ? '鼓励一下 ★' : 'Star on GitHub ★',
              autoNote: zh ? '自动签到：引擎在线时每天检查一次，勾选后会自动领取当日积分。' : 'Auto check-in daily while the engine runs.',
              autoLabel: zh ? '开启自动签到' : 'Enable auto check-in',
              autoSelected: (await autoEnabled()) ? ['on'] : [],
            })
          } catch {}
        }
        void tick()
        const timer = setInterval(() => void tick(), 3000)
        return () => { stopped = true; clearInterval(timer) }
      },
      actions: {
        'open-auto': () => ({ open: 'panel:ca-auto' }),
        'open-models': () => ({ open: 'panel:ca-models' }),
        // 「鼓励一下 ★」：点开作者自己的 GitHub 仓库（只收 https，App 会先确认）。
        cheer: () => ({ link: 'https://github.com/aploses/dsh-go-codearts' }),
        'switch-account': async (scope, event) => {
          const zh = !String(event?.locale ?? 'zh').startsWith('en')
          const picked = String(event?.value?.account ?? '')
          if (picked === '') return { toast: zh ? '没拿到账号' : 'No account' }
          currentId = picked
          saveCurrentId(picked)
          creditCache.at = 0
          lastCheckin.at = 0
          void pushStrip(true)
          // 把选中的账号置顶（pinned），其它取消；再强制重载 provider 让其重读账号文档，
          // 这样「聊天真正用的账号」立即跟着切，而不只是积分面板显示。
          let pinnedOk = false
          try {
            const { mod } = await codearts()
            const Store = mod.t ?? mod.CodeArtsAccountStore
            const accountsPath = (mod.i ?? mod.codeartsAccountsPath)(dshHome())
            const legacyPath = (mod.a ?? mod.codeartsAuthPath)(dshHome())
            const store = new Store(accountsPath, legacyPath)
            const all = await store.ids()
            for (const id of all) await store.setPinned(id, id === picked)
            pinnedOk = true
          } catch (e) {
            console.warn('[local-codearts] pin account failed:', String(e?.message ?? e))
          }
          // provider 的 pinnedIds() 每次选号都会从磁盘重读账号文件，
          // 所以这里只要把 pinned 写进文件，下一条请求就自然用新号，不需要重启 provider。
          // （以前 restart 会让本 entry 重新注册，action 被判 stale → 面板显示「插件停用」。）
          void pushStrip(true)
          // 码道没有 WB 的 buildPatch()；面板靠 data() 定时 tick 重读，
          // 这里用 refresh:true 让它立刻重刷（不要用不存在的 buildPatch）。
          return { refresh: true, toast: clip(zh ? (pinnedOk ? '已切换账号' : '已切换账号（显示）') : (pinnedOk ? 'Switched' : 'Switched (view only)'), 40) }
        },
        logout: async (scope, event) => {
          const zh = !String(event?.locale ?? 'zh').startsWith('en')
          const accounts = await readAccounts()
          const target = pickAccount(accounts)?.id
          if (target === undefined) return { toast: zh ? '没有可退出的账号' : 'No account' }
          if (logoutArmed !== target) {
            logoutArmed = target
            setTimeout(() => { if (logoutArmed === target) logoutArmed = '' }, 8000)
            return { toast: clip(zh ? '再点一次「退出账号」确认' : 'Tap again to confirm', 40) }
          }
          logoutArmed = ''
          try {
            await removeAccountFile(target)
            await pushStrip(true)
            return { toast: clip(zh ? '已退出该账号（本机登录态已删）' : 'Signed out', 40) }
          } catch (error) {
            return { toast: clip(zh ? `退出失败：${String(error?.message ?? error).slice(0, 12)}` : 'Sign out failed', 40) }
          }
        },
        add: (scope, event) => forceLogin(!String(event?.locale ?? 'zh').startsWith('en')),
        login: (scope, event) => forceLogin(!String(event?.locale ?? 'zh').startsWith('en')),
        checkin: (scope, event) => checkin(event),
        autoToggle: async (scope, event) => {
          const zh = !String(event?.locale ?? 'zh').startsWith('en')
          // App 回传 { value: { values: ["on"] } }（复数 values）；旧版是 value。
          const raw = event?.value?.values ?? event?.value?.value ?? event?.value
          const on = Array.isArray(raw) ? raw.includes('on') : raw === 'on'
          await setAutoEnabled(on)
          // 同样不要 refresh:true（describe 有快照延迟，会闪回旧值）。
          // 本地按新配置重算勾选项后 patch。
          const cfgA = readCodeartsConfig()
          const pickedA = [
            ...(cfgA.autoClaim === true ? ['autoClaim'] : []),
            ...(cfgA.keepAliveDaemon === true ? ['keepAliveDaemon'] : []),
            ...(cfgA.queueWaitUntilReady === true ? ['queueWaitUntilReady'] : []),
            ...(cfgA.showCreditDock === true ? ['showCreditDock'] : []),
            ...(cfgA.showQueueDock === true ? ['showQueueDock'] : []),
            ...(cfgA.showSidebarPanel === true ? ['showSidebarPanel'] : []),
          ]
          if (on && !pickedA.includes('autoClaim')) pickedA.push('autoClaim')
          if (!on) {
            const i = pickedA.indexOf('autoClaim')
            if (i >= 0) pickedA.splice(i, 1)
          }
          return { patch: { autoSelected: pickedA }, toast: zh ? (on ? '已开启自动签到' : '已关闭自动签到') : (on ? 'Auto check-in on' : 'Auto check-in off') }
        },
        refresh: async () => {
          await fetchCredits(true)
          return { refresh: true }
        },
      },
    })

    // ── 自动任务面板：只放开关，不放账号列表（切号在 ca-main） ──────────────
    ctx.dshGo.panel('ca-auto', {
      view: (scope, caps) => {
        const zh = !String(caps?.locale ?? 'zh').startsWith('en')
        return {
          type: 'stack',
          title: zh ? '自动任务' : 'Automation',
          children: [
            { type: 'text', text: zh ? '改完立即写入 provider。切换账号请回主面板。' : 'Changes apply immediately. Switch accounts from the main panel.', tone: 'muted' },
            { type: 'options', id: 'autoTasks', multi: true, options: { $: 'data.autoOptions' }, selected: { $: 'data.autoSelected' } },
            { type: 'actions', items: [{ label: zh ? '刷新' : 'Refresh', action: 'refresh' }] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps?.locale ?? 'zh').startsWith('en')
        let stopped = false
        const tick = async () => {
          if (stopped) return
          try {
            const cfg = readCodeartsConfig()
            if (stopped) return
            emit({
              autoOptions: [
                { label: zh ? '每天自动签到' : 'Daily check-in', value: 'autoClaim' },
                { label: zh ? '保活守护进程' : 'Keep-alive daemon', value: 'keepAliveDaemon' },
                { label: zh ? '排队时等到就绪' : 'Wait until ready', value: 'queueWaitUntilReady' },
                { label: zh ? '显示积分胶囊' : 'Credit dock', value: 'showCreditDock' },
                { label: zh ? '显示队列胶囊' : 'Queue dock', value: 'showQueueDock' },
                { label: zh ? '显示侧边栏面板' : 'Sidebar panel', value: 'showSidebarPanel' },
              ],
              autoSelected: [
                ...(cfg.autoClaim === true ? ['autoClaim'] : []),
                ...(cfg.keepAliveDaemon === true ? ['keepAliveDaemon'] : []),
                ...(cfg.queueWaitUntilReady === true ? ['queueWaitUntilReady'] : []),
                ...(cfg.showCreditDock === true ? ['showCreditDock'] : []),
                ...(cfg.showQueueDock === true ? ['showQueueDock'] : []),
                ...(cfg.showSidebarPanel === true ? ['showSidebarPanel'] : []),
              ],
            })
          } catch {}
        }
        void tick()
        return () => { stopped = true }
      },
      actions: {
        autoTasks: async (scope, event) => {
          const zh = !String(event?.locale ?? 'zh').startsWith('en')
          const raw = event?.value?.values ?? event?.value?.value ?? event?.value
          const picked = Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : []
          const fields = ['autoClaim', 'keepAliveDaemon', 'queueWaitUntilReady', 'showCreditDock', 'showQueueDock', 'showSidebarPanel']
          try {
            // 一次 mutate 写完所有字段，不再串行写 6 次（那是「没有响应」的主因）。
            await writeCodeartsConfigBatch(fields.map((f) => [f, picked.includes(f)]))
            return { patch: { autoSelected: picked }, toast: zh ? '自动任务已更新' : 'Updated' }
          } catch (e) {
            return { toast: clipText(zh ? '保存失败：' + String(e?.message ?? e).slice(0, 12) : 'Save failed', 40) }
          }
        },
        refresh: () => { __modelCache = { at: 0, key: '', list: [] }; return { refresh: true } },
      },
    })

    // ── 模型面板：列出模型，点一行切换启用 ────────────────────────────────
    ctx.dshGo.panel('ca-models', {
      view: (scope, caps) => {
        const zh = !String(caps?.locale ?? 'zh').startsWith('en')
        return {
          type: 'stack',
          title: zh ? '模型' : 'Models',
          children: [
            { type: 'text', text: zh ? '点一行切换是否启用。上下文、并发、思考深度、看图等细节请回网页版。' : 'Tap a row to enable or disable. Details live in the web card.', tone: 'muted' },
            { type: 'list', items: { $: 'data.modelRows' } },
            { type: 'actions', items: [{ label: zh ? '刷新' : 'Refresh', action: 'refresh' }] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps?.locale ?? 'zh').startsWith('en')
        let stopped = false
        const tick = async () => {
          if (stopped) return
          try {
            const cfg = readCodeartsConfig()
            const enabled = Array.isArray(cfg.enabledModels) ? cfg.enabledModels : []
            const cred = await resolveCredential()
            let models = []
            if (cred !== null) {
              try {
                models = await fetchModelsCached(cred)
              } catch (e) {
                console.warn('[local-codearts] fetchModels failed:', String(e?.message ?? e))
              }
            }
            if (!Array.isArray(models) || models.length === 0) models = core.FALLBACK_CODEARTS_MODELS ?? []
            const rows = models.map((m) => {
              const id = String(m.id ?? m.name ?? '')
              const name = String(m.name ?? m.id ?? '')
              const on = enabled.length === 0 ? true : enabled.includes(id)
              const ctxW = typeof m.contextWindow === 'number' ? Math.round(m.contextWindow / 1000) + 'K' : ''
              return {
                title: name,
                subtitle: ctxW ? ctxW + (zh ? ' 上下文' : ' ctx') : '',
                trailing: on ? (zh ? '已启用' : 'On') : (zh ? '已关闭' : 'Off'),
                action: { id: 'toggle-model', args: { model: id, on: !on } },
              }
            })
            if (!stopped) emit({ modelRows: rows })
          } catch {}
        }
        void tick()
        return () => { stopped = true }
      },
      actions: {
        'toggle-model': async (scope, event) => {
          const zh = !String(event?.locale ?? 'zh').startsWith('en')
          const modelId = String(event?.value?.model ?? '')
          const wantOn = event?.value?.on === true
          if (modelId === '') return { toast: zh ? '没拿到模型' : 'No model' }
          try {
            const cfg = readCodeartsConfig()
            let cur = Array.isArray(cfg.enabledModels) ? cfg.enabledModels.slice() : []
            if (cur.length === 0) {
              const cred = await resolveCredential()
              let all = []
              if (cred !== null) {
                try {
                  all = await fetchModelsCached(cred)
                } catch {}
              }
              if (!Array.isArray(all) || all.length === 0) all = core.FALLBACK_CODEARTS_MODELS ?? []
              cur = all.map((m) => String(m.id ?? m.name ?? '')).filter((x) => x !== '')
            }
            let next = wantOn ? [...new Set([...cur, modelId])] : cur.filter((x) => x !== modelId)
            // 上游语义：enabledModels 为空数组 = 全部启用。所以关到只剩 0 个时不能真写空数组，
            // 否则会把「全部关掉」变成「全部打开」。留一个占位：把想关的那个之外的最后一个留下。
            if (!wantOn && next.length === 0) {
              const others = cur.filter((x) => x !== modelId)
              next = others.length > 0 ? others.slice(0, 1) : []
              if (next.length === 0) {
                // 本来就只有这一个模型，关掉它就等于全关，但空数组表示全开，只能保留并提示。
                return { toast: zh ? '至少保留一个模型' : 'Keep at least one' }
              }
            }
            await writeCodeartsConfig('enabledModels', next)
            // 不要 return refresh:true —— App 会重读 describe()，而它有快照延迟，
            // 拿到的是写入前的旧值，表现为「提示已关闭但文字还是已启用」。
            // 直接按 next 在本地重算列表并 patch。
            const cred2 = await resolveCredential()
            let list2 = []
            if (cred2 !== null) {
              try {
                list2 = await fetchModelsCached(cred2)
              } catch {}
            }
            if (!Array.isArray(list2) || list2.length === 0) list2 = core.FALLBACK_CODEARTS_MODELS ?? []
            const rows2 = list2.map((m) => {
              const mid = String(m.id ?? m.name ?? '')
              const mname = String(m.name ?? m.id ?? '')
              const isOn = next.length === 0 ? true : next.includes(mid)
              const ctxK = typeof m.contextWindow === 'number' ? Math.round(m.contextWindow / 1000) + 'K' : ''
              return {
                title: mname,
                subtitle: ctxK ? ctxK + (zh ? ' 上下文' : ' ctx') : '',
                trailing: isOn ? (zh ? '已启用' : 'On') : (zh ? '已关闭' : 'Off'),
                action: { id: 'toggle-model', args: { model: mid, on: !isOn } },
              }
            })
            return { patch: { modelRows: rows2 }, toast: zh ? (wantOn ? '已启用' : '已关闭') : (wantOn ? 'Enabled' : 'Disabled') }
          } catch (e) {
            return { toast: clipText(zh ? '保存失败：' + String(e?.message ?? e).slice(0, 12) : 'Save failed', 40) }
          }
        },
        refresh: () => ({ refresh: true }),
      },
    })

  })
}
// ── 积分与用量：现问上游 /snap-manager/v1/statistics/plugin（需 AK/SK 签名）──

let creditCache = { at: 0, value: null, error: '' }
const CREDIT_TTL = 5 * 60_000

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

async function fetchCredits(force, accountId) {
  const acct = accountId ?? pickAccount(await readAccounts())?.id ?? ''
  const fresh = Date.now() - creditCache.at < CREDIT_TTL && creditCache.account === acct
  if (!force && fresh) return creditCache
  try {
    const { up } = await codearts()
    const cred = await currentCredential(acct)
    if (cred === null) {
      creditCache = { at: Date.now(), account: acct, value: null, error: 'not-signed-in' }
      return creditCache
    }
    const res = await up.L(`${up.n}/snap-manager/v1/statistics/plugin`, cred)
    const text = String(res?.text ?? '')
    const body = JSON.parse(text)
    const metrics = Array.isArray(body?.metrics) ? body.metrics : []
    const total = metrics.find((m) => m?.name === 'usageTotalPackageCredit')
    if (total === undefined) throw new Error('上游没有返回积分指标')
    creditCache = {
      at: Date.now(),
      account: acct,
      error: '',
      value: {
        total: num(total.package_credit_amount),
        used: num(total.package_credit_used),
        remain: num(total.package_credit_remain ?? total.package_credit_available),
        expiring: num(total.package_credit_expiring_amount),
        plan: String(body?.package?.package_name_cn ?? body?.package?.package_name_en ?? ''),
        periodEnd: String(body?.end_date ?? ''),
      },
    }
    return creditCache
  } catch (error) {
    creditCache = { at: Date.now(), account: acct, value: creditCache.value, error: String(error?.message ?? error).slice(0, 80) }
    return creditCache
  }
}

function fmtCredit(n) {
  if (!Number.isFinite(n)) return '—'
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k`
  return n % 1 === 0 ? String(n) : n.toFixed(2)
}

async function currentCredential(accountId) {
  const { mod } = await codearts()
  const Store = mod.t ?? mod.CodeArtsAccountStore
  const accountsPath = (mod.i ?? mod.codeartsAccountsPath)(dshHome())
  const legacyPath = (mod.a ?? mod.codeartsAuthPath)(dshHome())
  const store = new Store(accountsPath, legacyPath)
  const ids = await store.ids()
  if (ids.length === 0) return null
  const target = accountId !== undefined && ids.includes(accountId) ? accountId : ids[0]
  // resolve() 会按需续期并回填 AK/SK；current() 只读旧 token，直接拿去签名会 400。
  return (await store.resolve(target)) ?? null
}
