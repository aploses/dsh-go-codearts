// 手机端的 CodeArts 登录入口：dsh-codearts 的设置卡片是 web 组件，Flutter 界面里看不到，
// 这里把登录、账号状态、今日用量搬到原生胶囊和面板里。
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'

export const name = 'local-codearts'

function dshHome() {
  const env = process.env.DSH_HOME
  return env !== undefined && env !== '' ? env : join(homedir(), '.dsh')
}

let modCache = null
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

async function readAccounts() {
  try {
    const doc = JSON.parse(await readFile(join(dshHome(), '.codearts-accounts.json'), 'utf8'))
    const order = Array.isArray(doc.order) ? doc.order : Object.keys(doc.accounts ?? {})
    return order.filter((id) => doc.accounts?.[id] !== undefined).map((id) => ({ id, ...doc.accounts[id] }))
  } catch {
    return []
  }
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
  const c = await fetchCredits(force === true)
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

async function claimState(force) {
  if (!force && Date.now() - lastCheckin.at < 60_000) return lastCheckin
  const accounts = await readAccounts()
  if (accounts.length === 0) return { at: Date.now(), state: 'not-logged-in', amount: 0 }
  try {
    const { up } = await codearts()
    const Store = mod0().t
    const store = new Store((mod0().i)(dshHome()), (mod0().a)(dshHome()))
    const cred = await store.resolve(accounts[0].id)
    const campaigns = await up.f(cred)
    const daily = up.j(campaigns)
    if (daily === undefined) return lastCheckin = { at: Date.now(), state: 'unavailable', amount: 0 }
    const state = daily.claimable === true ? 'claimable' : (up.T(daily.status) ? 'already' : 'unavailable')
    return lastCheckin = { at: Date.now(), state, amount: Number(daily.amount ?? 0) }
  } catch {
    return lastCheckin = { at: Date.now(), state: 'error', amount: 0 }
  }
}

function mod0() {
  return modCache.mod
}

async function checkin(event) {
  const zh = !String(event?.locale ?? '').startsWith('en')
  const accounts = await readAccounts()
  if (accounts.length === 0) {
    return { open: 'panel:main', toast: zh ? '还没登录码道，先进面板登录' : 'Sign in first' }
  }
  try {
    const pre = await claimState(false)
    if (pre.state === 'already') return { toast: zh ? '今天已经签过了' : 'Already checked in today' }
    if (pre.state === 'not-logged-in') return { open: 'panel:main', toast: zh ? '还没登录码道' : 'Not signed in' }
    const { up } = await codearts()
    const Store = mod0().t
    const store = new Store((mod0().i)(dshHome()), (mod0().a)(dshHome()))
    const cred = await store.resolve(accounts[0].id)
    const answer = await up.a(cred)
    if (answer.state === 'claimed') {
      lastCheckin = { at: Date.now(), state: 'already', amount: 0 }
      await pushStrip(true)
      return { toast: zh ? `签到成功，+${Number(answer.amount ?? 0)} 积分` : `Checked in +${Number(answer.amount ?? 0)}` }
    }
    if (answer.state === 'already') {
      lastCheckin = { at: Date.now(), state: 'already', amount: 0 }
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

// 自动签到：引擎在线时每 30 分钟检查一次，按本机日期去重；静默领取，只写自己账号。
let autoCheckinDay = ''
async function autoCheckin() {
  if (!(await autoEnabled())) return
  const d = new Date()
  const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  if (key === autoCheckinDay) return
  const accounts = await readAccounts()
  if (accounts.length === 0) return
  try {
    const pre = await claimState(true)
    if (pre.state === 'already') {
      autoCheckinDay = key
      return
    }
    if (pre.state !== 'claimable') return
    const { up } = await codearts()
    const Store = mod0().t
    const store = new Store((mod0().i)(dshHome()), (mod0().a)(dshHome()))
    const cred = await store.resolve(accounts[0].id)
    const answer = await up.a(cred)
    if (answer.state === 'claimed' || answer.state === 'already') {
      autoCheckinDay = key
      await pushStrip(true)
    }
  } catch {}
}

// 今日是否有调用记录：决定面板里画柱状图还是显示一句人话（无数据时 App 自己会画「暂无数据」）。
let hasHourData = false

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const forceLogin = async (zh) => {
      try {
        return await startLogin(zh)
      } catch (error) {
        return { toast: zh ? `登录没起来：${String(error?.message ?? error).slice(0, 24)}` : 'Sign-in did not start' }
      }
    }
    const openCredits = async (zh) => {
      if ((await readAccounts()).length > 0) return { open: 'panel:main', toast: zh ? '码道已登录，积分在这里' : 'Signed in; credits here' }
      try {
        return await startLogin(zh)
      } catch (error) {
        return { toast: zh ? `登录没起来：${String(error?.message ?? error).slice(0, 24)}` : 'Sign-in did not start' }
      }
    }
    ctx.dshGo.on('login', async (scope, event) => openCredits(!String(event.locale ?? '').startsWith('en')))

    ctx.dshGo.strip('state', (scope, emit, caps) => {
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

    ctx.dshGo.panel('main', {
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
            { type: 'actions', items: [
              { label: zh ? '刷新' : 'Refresh', action: 'refresh', style: 'primary' },
              { label: zh ? '签到' : 'Check in', action: 'checkin' },
              { label: zh ? '登录 / 重登' : 'Sign in', action: 'login' },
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
            const c = await fetchCredits(false)
            const a = accounts[0]
            const hours = usage.hours ?? {}
            const keys = Object.keys(hours).sort((x, y) => Number(x) - Number(y))
            hasHourData = keys.length > 0
            const v = c.value
            const ck = await claimState(false)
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

async function fetchCredits(force) {
  const fresh = Date.now() - creditCache.at < CREDIT_TTL
  if (!force && fresh) return creditCache
  try {
    const { up } = await codearts()
    const cred = await currentCredential()
    if (cred === null) {
      creditCache = { at: Date.now(), value: null, error: 'not-signed-in' }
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
    creditCache = { at: Date.now(), value: creditCache.value, error: String(error?.message ?? error).slice(0, 80) }
    return creditCache
  }
}

function fmtCredit(n) {
  if (!Number.isFinite(n)) return '—'
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k`
  return n % 1 === 0 ? String(n) : n.toFixed(2)
}

async function currentCredential() {
  const { mod } = await codearts()
  const Store = mod.t ?? mod.CodeArtsAccountStore
  const accountsPath = (mod.i ?? mod.codeartsAccountsPath)(dshHome())
  const legacyPath = (mod.a ?? mod.codeartsAuthPath)(dshHome())
  const store = new Store(accountsPath, legacyPath)
  const ids = await store.ids()
  if (ids.length === 0) return null
  // resolve() 会按需续期并回填 AK/SK；current() 只读旧 token，直接拿去签名会 400。
  return (await store.resolve(ids[0])) ?? null
}
