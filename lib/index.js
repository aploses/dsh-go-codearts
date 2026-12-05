// 手机端的 CodeArts 登录入口：dsh-codearts 的设置卡片是 web 组件，Flutter 界面里看不到，
// 这里把登录、账号状态、今日用量搬到原生胶囊和面板里。
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'

export const name = 'local-codearts'

function dshHome() {
  const env = process.env.DSH_HOME
  return env !== undefined && env !== '' ? env : join(homedir(), '.dsh')
}

let modCache = null
let ctxRef = null   // 引擎根 ctx：用于写 pinned 后强制重载 provider，让切号即时生效
const CODEARTS_PROVIDER_ENTRY = 'llm-codearts'   // profile patch 里 provider 的 entry id
/** 优先用插件自带的 vendor 副本（解压即用），没有再退回宿主 profile 里装的。 */
async function codearts() {
  if (modCache !== null) return modCache
  const candidates = [join(dirname(dirname(fileURLToPath(import.meta.url))), 'vendor', 'dsh-codearts', 'lib')]
  const profilesDir = join(dshHome(), 'profiles')
  let profiles = []
  try {
    profiles = await readdir(profilesDir)
  } catch {}
  for (const profile of profiles) candidates.push(join(profilesDir, profile, 'node_modules', 'dsh-codearts', 'lib'))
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
  throw new Error('插件自带的 dsh-codearts 副本损坏')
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
      await store.upsertFromOAuth(token)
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

export function apply(ctx) {
  ctxRef = ctx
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
            ] },
            hasHourData
              ? { type: 'chart', kind: 'bar', categories: { $: 'data.hourCats' }, series: [{ values: { $: 'data.hourVals' } }], unit: 'tokens', caption: zh ? '今日按小时（本机账本）' : 'today by hour' }
              : { type: 'text', text: zh ? '今日无调用记录' : 'No calls today', tone: 'muted' },
            { type: 'text', text: { $: 'data.accountNote' }, tone: 'muted' },
            { type: 'list', items: { $: 'data.accountItems' } },
            { type: 'actions', items: [
              { label: zh ? '刷新' : 'Refresh', action: 'refresh', style: 'primary' },
              { label: zh ? '签到' : 'Check in', action: 'checkin' },
              { label: zh ? '加账号' : 'Add account', action: 'add' },
              { label: zh ? '退出账号' : 'Sign out', action: 'logout' },
            ] },
            { type: 'text', text: { $: 'data.autoNote' }, tone: 'muted' },
            { type: 'options', id: 'autoToggle', multi: true, options: [{ label: { $: 'data.autoLabel' }, value: 'on' }], selected: { $: 'data.autoSelected' } },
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
            const usage = await readUsage()
            const a = pickAccount(accounts)
            const c = await fetchCredits(false, a?.id)
            const hours = usage.hours ?? {}
            const keys = Object.keys(hours).sort((x, y) => Number(x) - Number(y))
            hasHourData = keys.length > 0
            const v = c.value
            const ck = await claimState(false, a?.id)
            const checkinText = ck.state === 'already' ? (zh ? '已签' : 'done') : ck.state === 'claimable' ? (zh ? '可领' : 'ready') : ck.state === 'not-logged-in' ? '—' : '—'
            const usedPct = v !== null && v.total > 0 ? Math.min(100, Math.round((v.used / v.total) * 1000) / 10) : 0
            if (stopped) return
            emit({
              creditText: v !== null ? fmtCredit(v.remain) : '—',
              creditTone: v === null ? 'warn' : v.remain <= 0 ? 'bad' : 'good',
              creditCaption: v !== null ? (zh ? `共 ${fmtCredit(v.total)} 积分` : `of ${fmtCredit(v.total)}`) : (c.error === 'not-signed-in' ? (zh ? '未登录' : 'signed out') : (zh ? `取不到：${c.error}` : c.error)),
              usedPct,
              usedCaption: v !== null ? `${fmtCredit(v.used)} / ${fmtCredit(v.total)}` : '—',
              planText: v !== null && v.plan !== '' ? v.plan : '—',
              totalText: v !== null ? fmtCredit(v.total) : '—',
              usedText: v !== null ? fmtCredit(v.used) : '—',
              expiringText: v !== null ? fmtCredit(v.expiring) : '—',
              accountLabel: a === undefined ? '—' : String((a.userName || a.label || a.id) ?? '').slice(0, 16),
              expiryText: a === undefined ? '—' : expiryText(a.expiration),
              requestText: String(usage.requests ?? 0),
              tokenText: fmtTokens(usage.totalTokens ?? 0),
              checkinText,
              hourCats: keys.map((k) => `${k}时`),
              hourVals: keys.map((k) => hours[k]?.totalTokens ?? 0),
              accountNote: accounts.length > 1
                ? (zh ? '点一行切换账号，积分和签到都跟着换。' : 'Tap a row to switch accounts.')
                : (zh ? `本机 ${accounts.length} 个账号；点「加账号」可再登一个。` : `${accounts.length} account(s). Tap "Add account" for another.`),
              accountItems: accounts.map((x) => {
                const on = String(x.id) === String(a?.id ?? '')
                return {
                  title: clip(String(x.userName || x.label || x.id), 24),
                  subtitle: on ? (zh ? '当前使用' : 'in use') : (zh ? '点一下切换' : 'tap to switch'),
                  trailing: on ? (zh ? '当前' : 'now') : (zh ? '切换' : 'switch'),
                  tone: on ? 'good' : 'muted',
                  action: { id: 'switch-account', args: { account: String(x.id) } },
                }
              }),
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
          // 强制重载 provider entry：新 store 实例会重读账号文档，置顶立即生效
          let reloaded = false
          try {
            const loader = ctxRef?.loader
            if (loader) {
              for (const entry of loader.entries()) {
                if (entry.options?.id === CODEARTS_PROVIDER_ENTRY) {
                  // fiber.restart() = dispose + 用当前配置立即重载；新 store 会重读账号文档。
                  await entry.fiber?.restart()
                  reloaded = true
                  break
                }
              }
            }
          } catch (e) {
            console.warn('[local-codearts] provider reload failed:', String(e?.message ?? e))
          }
          return { toast: clip(zh ? (pinnedOk && reloaded ? '已切换账号，聊天也用这个号' : pinnedOk ? '已切换账号，正在更新' : '已切换账号（显示）') : (pinnedOk && reloaded ? 'Switched chat account' : 'Switched'), 40) }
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
          const raw = event?.value?.value
          const on = Array.isArray(raw) ? raw.includes('on') : raw === 'on'
          await setAutoEnabled(on)
          return { refresh: true, toast: zh ? (on ? '已开启自动签到' : '已关闭自动签到') : (on ? 'Auto check-in on' : 'Auto check-in off') }
        },
        refresh: async () => {
          await fetchCredits(true)
          return { refresh: true }
        },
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
