import { a as codeartsAuthPath, c as credentialFromOAuth, g as startLogin, i as codeartsAccountsPath, n as CodeArtsCredentialStore, o as codeartsDebugLogPath, r as MANUAL_ACCOUNT_ID, s as codeartsRefreshLogPath, t as CodeArtsAccountStore } from "./auth-T5qnGSPp.mjs";
import { A as overrideValueFor, B as CodeArtsCatalog, C as isQueueableRate, D as learnedContextWindowFor, E as learnContextWindow, F as setMaxTokenOverride, G as filterEnabledModels, I as setMaxTokenOverrides, J as isBenefitModel, K as forgetModelUnavailable, L as signedGet, M as prepareChatBody, N as queueFrame, O as maxTokensCeilingFor, P as rateLimitFrame, Q as modelUnavailableReason, R as upstreamErrorMessage, S as isQueueRejectText, T as isWelfareClaimedStatus, U as clearBenefitBlocked, V as FALLBACK_CODEARTS_MODELS, W as creditRatioLabel, Y as markModelUnavailable, _ as isIamTokenError, a as claimDailyWelfare, b as isParamInvalidFrame, c as degradeTokenCeiling, d as fetchQueueStatus, et as withContextWindowOverride, f as fetchWelfareCampaigns, g as isCreditExhausted, h as isContextOverflowText, i as chatStream, j as pickDailyWelfareCampaign, k as modelUnavailableReasonText, l as fetchCallerIdentity, m as isConcurrencyCap, n as SNAP_HOST, o as clearQueueStatus, p as firstFrameError, q as isBenefitBlocked, r as canonicalModel, s as contextWindowOverrideFor, t as MAX_TOKENS_FLOOR, tt as withMaxTokensOverride, u as fetchModels, v as isModelNotAccessible, w as isTpmLimit, x as isQueueReject, y as isNotMultimodal } from "./upstream-Cr5tUI75.mjs";
import { a as refreshCatalog, i as discoverModels, n as CodeArtsUsageTracker, r as codeartsUsagePath, t as CODEARTS_VERSION } from "./version-Bienp51v.mjs";
import { i as lazyApi, r as createProvider } from "./models-CgKCibpk.mjs";
import { c as keeperLogPath, f as keeperStats, i as clearKeeperHandoff, l as keeperNextPassAt, m as stopKeeper, n as KEEPER_STALE_MS, p as spawnKeeper, s as keeperHandoffRecent, u as keeperScriptPath } from "./keeper-BWHQDFAh.mjs";
import { appendFileSync, statSync, writeFileSync } from "node:fs";
import z from "@deepseek-ai/schemastery";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import * as settingsModule from "@deepseek-ai/dsh-settings";
/**
* 撞到上游并发上限后，多久内优先不选这个账号。
*
* 这不是冷却：账号本身没坏，只是它的会话槽位暂时满了（约 52 秒才释放）。
* 所以只是一个「倾向」——池里还有别的账号就先换一个；全都这样时照样会选它，
* 因为排队等它总比直接失败强。
*
* 这里只是**默认值**：每个号的真实释放时长不一样（52 秒是实测均值，不是常数），
* 一旦量到过就不再用它 —— 见 `noteCapRelease` 与 `capHintFor`。以前固定 30 秒比
* 实测短 20 多秒，窗口一过这个号又变成优先候选，于是白打一次上游、再记一次 cap，
* 而每次 cap 又把窗口重置成同样的 30 秒，永远学不到真实时长。
*/
const CAPPED_HINT_MS = 3e4;
/** 实测样本的下界：比这还短说明量的不是槽位释放（比如立刻就成功了）。 */
const CAP_SAMPLE_MIN_MS = 5e3;
/**
* 实测样本的上界：比这还长说明样本不来自「同一请求内排队等槽位」。
* 脏样本（用户隔几分钟才再问一次）会把避让窗口拉到几分钟，卡片会长时间显示「避让中」，
* 比固定 30 秒更糟 —— 所以宁可丢掉。
*/
const CAP_SAMPLE_MAX_MS = 12e4;
/** 参与中位数的最近样本数。 */
const CAP_SAMPLE_KEEP = 5;
/** 睡到解冻时刻后再多醒一点，防止定时器抖动导致醒来时 `coolUntil` 还差几毫秒。 */
const COOLDOWN_WAKE_EPSILON_MS = 250;
/**
* 这个号的「优先避开」窗口：量到过就用实测中位数，没量过用默认提示。
*
* 取中位数而不是均值：一次被打断的请求可能让某个样本偏长，中位数不会被单点带跑。
*/
function capHintFor(account) {
	const samples = account.capSamples;
	if (samples.length === 0) return CAPPED_HINT_MS;
	const sorted = [...samples].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid] ?? 3e4 : Math.round(((sorted[mid - 1] ?? 3e4) + (sorted[mid] ?? 3e4)) / 2);
}
var CodeArtsAccountPool = class {
	accounts = /* @__PURE__ */ new Map();
	/** 用户手动暂停的账号：运行时状态留着（卡片还看得见槽位），但不参与轮转。 */
	paused = /* @__PURE__ */ new Set();
	/** 用户置顶的账号：选号时排在最前面，不再按「最久未用」轮它。 */
	preferred = /* @__PURE__ */ new Set();
	maxConcurrent;
	/**
	* 按账号的上限覆盖（账号 id → 并发数，issue #16 后续）。
	*
	* 上游配额按账号算：一个号可能个人档（3 个会话）、另一个企业档（5 个）。
	* 没有覆盖的号用 `maxConcurrent` 这个默认值。
	*/
	accountCaps = /* @__PURE__ */ new Map();
	now;
	/** 等槽位的唤醒器：槽位释放 / 池里新增账号 / 账号复活时逐个唤醒。 */
	waiters = /* @__PURE__ */ new Set();
	constructor(ids, options = {}) {
		this.maxConcurrent = options.maxConcurrent ?? 2;
		this.now = options.now ?? (() => Date.now());
		this.sync(ids);
	}
	/** 让池与账号文档对齐：新增的进来，删掉的出去。已有账号的运行时状态保留。 */
	sync(ids) {
		const wanted = new Set(ids);
		const before = this.accounts.size;
		for (const id of [...this.accounts.keys()]) if (!wanted.has(id)) {
			this.accounts.delete(id);
			this.accountCaps.delete(id);
		}
		for (const id of ids) {
			if (this.accounts.has(id)) continue;
			this.accounts.set(id, {
				id,
				activeConcurrent: 0,
				maxConcurrent: this.accountCaps.get(id) ?? this.maxConcurrent,
				coolUntil: 0,
				cappedUntil: 0,
				lastCapAt: 0,
				capSamples: [],
				disabled: false,
				lastUsed: 0,
				errorCount: 0
			});
		}
		if (this.accounts.size !== before) this.notifyWaiters();
	}
	/**
	* 调整「没有单独设置」的号的默认上限（issue #16）。
	*
	* 直接改运行时对象而不重建池：冷却、避让窗口、槽位计数都是本进程里学出来的，
	* 重建会把它们全丢掉。调大时要唤醒等槽位的请求，否则它们会睡到下一次释放。
	* 单独设过上限的号不动。
	*/
	setMaxConcurrent(value) {
		if (!Number.isFinite(value)) return;
		const next = Math.max(1, Math.floor(value));
		if (next === this.maxConcurrent) return;
		this.maxConcurrent = next;
		this.applyCaps();
		this.notifyWaiters();
	}
	/**
	* 一次性替换「按账号覆盖」表（设置变更时从配置整表灌进来）。
	*
	* 表里没有的号退回默认上限；和 `setMaxConcurrent` 一样保持运行时状态不动。
	*/
	setAccountCaps(caps) {
		const next = /* @__PURE__ */ new Map();
		for (const [id, value] of Object.entries(caps)) {
			const key = id.trim();
			if (key === "" || !Number.isFinite(value)) continue;
			next.set(key, Math.max(1, Math.floor(value)));
		}
		this.accountCaps = next;
		this.applyCaps();
		this.notifyWaiters();
	}
	/** 单个账号设/清上限（`null` = 回到默认）。卡片上每张账号卡各有一枚加减器。 */
	setAccountCap(id, value) {
		const key = id.trim();
		if (key === "") return;
		if (value === null) this.accountCaps.delete(key);
		else if (Number.isFinite(value)) this.accountCaps.set(key, Math.max(1, Math.floor(value)));
		else return;
		this.applyCaps();
		this.notifyWaiters();
	}
	/** 当前按账号覆盖表的副本（状态接口给卡片按号显示）。 */
	accountCapOverrides() {
		return Object.fromEntries(this.accountCaps);
	}
	applyCaps() {
		for (const account of this.accounts.values()) account.maxConcurrent = this.accountCaps.get(account.id) ?? this.maxConcurrent;
	}
	list() {
		return [...this.accounts.values()];
	}
	get(id) {
		return this.accounts.get(id);
	}
	/** 账号本身可用（没被禁用、不在冷却中）。 */
	healthy(id) {
		const account = this.accounts.get(id);
		if (account === void 0) return false;
		return !account.disabled && this.now() >= account.coolUntil;
	}
	/** 现在就能接活的账号（健康 + 未暂停 + 本地还有空槽位），置顶的优先，其余按「最久未用」。 */
	available(exclude) {
		const now = this.now();
		return this.list().filter((a) => !a.disabled && !this.paused.has(a.id) && now >= a.coolUntil && !exclude.has(a.id) && a.activeConcurrent < a.maxConcurrent).sort((a, b) => {
			const pinned = Number(this.preferred.has(b.id)) - Number(this.preferred.has(a.id));
			return pinned !== 0 ? pinned : a.lastUsed - b.lastUsed;
		});
	}
	/** 设置暂停集合（账号 id）。与账号文档同步时调用。 */
	setPaused(ids) {
		this.paused.clear();
		for (const id of ids) this.paused.add(id);
		this.notifyWaiters();
	}
	/** 当前被用户暂停的账号 id（报错文案要把「暂停」与「槽位满」分开说）。 */
	pausedIds() {
		return [...this.paused];
	}
	/** 设置置顶集合（账号 id）。置顶只在「同时可用」时改变先后，不会绕过冷却/上限。 */
	setPreferred(ids) {
		this.preferred.clear();
		for (const id of ids) this.preferred.add(id);
	}
	/**
	* 选一个账号。
	*
	* 优先挑没人撞上限的（`cappedUntil` 已过的）；如果全都撞了，就退回其中任意
	* 一个 —— 排它的队总比直接失败强。都没得选（全禁用/全在冷却）时返回 undefined。
	*/
	pick(exclude = /* @__PURE__ */ new Set()) {
		const candidates = this.available(exclude);
		if (candidates.length === 0) return void 0;
		const now = this.now();
		const notCapped = candidates.filter((a) => now >= a.cappedUntil);
		return (notCapped.length > 0 ? notCapped[0] : candidates[0]).id;
	}
	/** 占一个本地槽位。占用失败（已满/不存在）返回 false。 */
	acquire(id) {
		const account = this.accounts.get(id);
		if (account === void 0) return false;
		if (account.activeConcurrent >= account.maxConcurrent) return false;
		account.activeConcurrent += 1;
		account.lastUsed = this.now();
		return true;
	}
	/** 释放槽位；重复释放不会把计数压到负数。 */
	release(id) {
		const account = this.accounts.get(id);
		if (account === void 0) return;
		if (account.activeConcurrent > 0) account.activeConcurrent -= 1;
		this.notifyWaiters();
	}
	notifyWaiters() {
		for (const waiter of [...this.waiters]) try {
			waiter();
		} catch {}
	}
	/** 现在是否有一个真正能接活的空槽位（禁用/暂停/冷却中的号不算）。 */
	hasFreeSlot() {
		const now = this.now();
		return this.list().some((a) => !a.disabled && !this.paused.has(a.id) && now >= a.coolUntil && a.activeConcurrent < a.maxConcurrent);
	}
	/**
	* 有没有「健康、但本地槽位被占满」的号。
	*
	* 只有这一种情况值得等一会儿：禁用要重新登录、暂停是用户自己停的、冷却有明确
	* 截止时间 —— 等它们都不会在预算内自己好。
	*/
	hasBusyWaitable() {
		const now = this.now();
		return this.list().some((a) => !a.disabled && !this.paused.has(a.id) && now >= a.coolUntil && a.activeConcurrent >= a.maxConcurrent);
	}
	/**
	* 等一个本地槽位空出来，最多 `maxWaitMs`。
	*
	* 返回 true = 等到了；false = 超时、被中止，或者池里根本没有「等一会儿就会空」的号。
	* issue #8：本地槽位满以前是立刻回 429「没有可用账号」，并发场景下（一次派 5 个
	* subagent）必然误伤；现在与上游排队对齐 —— 先短时等待，等不到再报错。
	*/
	waitForFreeSlot(maxWaitMs, signal) {
		if (this.hasFreeSlot()) return Promise.resolve(true);
		if (!this.hasBusyWaitable() || maxWaitMs <= 0) return Promise.resolve(false);
		if (signal?.aborted === true) return Promise.resolve(false);
		return new Promise((resolve) => {
			let settled = false;
			const finish = (value) => {
				if (settled) return;
				settled = true;
				this.waiters.delete(check);
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(value);
			};
			const check = () => {
				if (this.hasFreeSlot()) finish(true);
			};
			const onAbort = () => finish(false);
			const timer = setTimeout(() => finish(false), maxWaitMs);
			timer.unref?.();
			this.waiters.add(check);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}
	/**
	* 最近一个冷却账号的解冻时刻（epoch ms）；没有冷却中的号返回 undefined。
	*
	* 与「槽位满」不同：解冻时刻是池子自己记的倒计时，精确已知 —— 值得内联等到
	* 那一刻再发，而不是立刻回 429 让宿主在冷却窗里盲退避（issue #22）。禁用/暂停
	* 的号不会自己恢复，不参与。
	*/
	earliestCooldownEnd() {
		const now = this.now();
		let soonest;
		for (const account of this.accounts.values()) {
			if (account.disabled || this.paused.has(account.id) || account.coolUntil <= now) continue;
			if (soonest === void 0 || account.coolUntil < soonest) soonest = account.coolUntil;
		}
		return soonest;
	}
	/**
	* 睡到最近一个冷却账号解冻，最多 `maxWaitMs`。
	*
	* 返回 true = 已经醒了（可能刚好到解冻时刻）；false = 没有冷却中的号、预算不够
	* 或等待被中止。调用方醒后要重新走一遍选号：解冻的号可能又发了新请求。
	*/
	waitForCooldownEnd(maxWaitMs, signal) {
		const thawAt = this.earliestCooldownEnd();
		if (thawAt === void 0 || maxWaitMs <= 0) return Promise.resolve(false);
		if (signal?.aborted === true) return Promise.resolve(false);
		const waitMs = Math.min(maxWaitMs, Math.max(0, thawAt - this.now()));
		return new Promise((resolve) => {
			let settled = false;
			const finish = (value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(value);
			};
			const onAbort = () => finish(false);
			const timer = setTimeout(() => finish(true), waitMs + COOLDOWN_WAKE_EPSILON_MS);
			timer.unref?.();
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}
	/**
	* 撞到上游并发上限。
	*
	* **不冷却账号** —— 账号没坏，只是会话槽位暂时满了（约 52 秒释放）。冷却会
	* 让它在一分钟内彻底不可用，反而把后续请求也一起误伤（Go 参考里也是这么
	* 处理的）。这里只记一个「优先避开」的提示，好让并发的请求先去用别的账号。
	*/
	noteConcurrencyCap(id) {
		const account = this.accounts.get(id);
		if (account === void 0) return;
		account.lastCapAt = this.now();
		account.cappedUntil = this.now() + capHintFor(account);
	}
	/**
	* 撞过上限、又在**同一个请求里**排队等到成功 —— 这就是这个号槽位释放的实测时长。
	*
	* 只在兜底排队那条路上调用：主循环里普通成功不能当样本，那样量到的是「用户下一次
	* 提问隔了多久」（常常是几分钟），窗口会被拉到几分钟，比固定 30 秒更糟。
	*/
	noteCapRelease(id) {
		const account = this.accounts.get(id);
		if (account === void 0) return;
		const cappedAt = account.lastCapAt;
		account.lastCapAt = 0;
		if (cappedAt === 0) return;
		const sample = this.now() - cappedAt;
		if (sample < CAP_SAMPLE_MIN_MS || sample > CAP_SAMPLE_MAX_MS) return;
		account.capSamples.push(sample);
		if (account.capSamples.length > CAP_SAMPLE_KEEP) account.capSamples.shift();
	}
	/** 凭据失效等硬错误：直接停用，等用户重新登录。 */
	disable(id, reason) {
		const account = this.accounts.get(id);
		if (account === void 0) return;
		account.disabled = true;
		account.lastError = reason;
	}
	/**
	* 用户重新登录（凭据已换新）后调用：把账号从禁用/冷却里捞出来。
	*
	* `sync()` 只对齐成员、特意保留运行时状态（account-pool 不读凭据文档），所以
	* 「同一账号重新登录」不会自动清掉 disabled —— 以前只能靠重启（见 issue #1）。
	* 登录成功的语义就是「这个号现在该能用了」，由登录路径显式调这里复位。
	*/
	revive(id) {
		const account = this.accounts.get(id);
		if (account === void 0) return;
		account.disabled = false;
		account.coolUntil = 0;
		account.cappedUntil = 0;
		account.lastCapAt = 0;
		account.errorCount = 0;
		account.lastError = void 0;
		this.notifyWaiters();
	}
	/** 上游 5xx / 软限流：短时冷却。 */
	cooldown(id, ms, reason) {
		const account = this.accounts.get(id);
		if (account === void 0) return;
		account.coolUntil = this.now() + ms;
		account.lastError = reason;
	}
	/** 累计错误；达到阈值就冷却。 */
	noteError(id, threshold, cooldownMs, reason) {
		const account = this.accounts.get(id);
		if (account === void 0) return;
		account.errorCount += 1;
		account.lastError = reason;
		if (threshold > 0 && account.errorCount >= threshold) account.coolUntil = this.now() + cooldownMs;
	}
	/** 一次成功：清掉错误计数与冷却。 */
	noteSuccess(id) {
		const account = this.accounts.get(id);
		if (account === void 0) return;
		account.errorCount = 0;
		account.coolUntil = 0;
		account.lastError = void 0;
		account.cappedUntil = 0;
		account.lastCapAt = 0;
	}
	/** 有没有任何账号可用（含被撞上限提示的）。 */
	hasUsable() {
		const now = this.now();
		return this.list().some((a) => !a.disabled && now >= a.coolUntil);
	}
};
//#endregion
//#region src/queue.ts
/**
* 上游排队的「闸门」。
*
* 26.10.0 起上游有 `GET /api/v1/queue/status`，但它**不是只读查询**：GET 本身会把
* 这个 task 挂进队列、返回队尾位置，`DELETE` 才把它清掉（2026-10-21 实测）。真正
* 的 chat 请求并不看这个号 —— 拿着一张第 535 位的票去 POST，942ms 就开流了。
* 官方客户端的做法是：只对 `enable_queue` 的模型，先轮询排队接口，等状态变成
* `working` 才发聊天请求（见 vscode-codebot 的 `startQueuePolling`）。
*
* 这张票的定位是**提示，不是门禁**（issue #10）：真正的 chat 请求并不校验它，
* 所以 `wait()` 只做一次短探（`maxWaitMs`，默认 5 秒），结果交给 shim ——
* 没轮到也照发请求，底部积分条在这几秒里显示「排队第 N 位」。以前等满 20 秒
* 就直接回 400，用户看到的失败其实是插件自己造出来的。
*
* 宿主也等不起：流空闲超时只有 90 秒（等待期间一个字节都发不出去，SSE 注释帧
* 也不算事件），而 flash 高峰期队尾有 500+ 号、要等二十几分钟。真正值得等的位置
* 在 POST 被上游明确拒绝之后（还没写任何字节，重发安全），由 shim 退避重试。
*
* 收尾（轮到/超时/取消/失败）都会 DELETE 清号，别把幽灵排队留在上游撑大队列。
*
* @module dsh-codearts/queue
*/
const CLEAR_TIMEOUT_MS = 5e3;
var CodeArtsQueueGate = class {
	entries = /* @__PURE__ */ new Map();
	controllers = /* @__PURE__ */ new Set();
	intervalMs;
	maxWaitMs;
	maxErrors;
	query;
	clear;
	now;
	constructor(options = {}) {
		this.intervalMs = options.intervalMs ?? 5e3;
		this.maxWaitMs = options.maxWaitMs ?? 5e3;
		this.maxErrors = options.maxErrors ?? 3;
		this.query = options.fetchStatus ?? fetchQueueStatus;
		this.clear = options.clearStatus ?? ((credential, chatId, model) => clearQueueStatus(credential, chatId, model, AbortSignal.timeout(CLEAR_TIMEOUT_MS)));
		this.now = options.now ?? Date.now;
	}
	/**
	* 占号并**最多探 `maxWaitMs`**。调用方只拿结果做提示：`working` 表示正好轮到，
	* 其余结果照发 chat 请求（这张票不拦请求，见模块注释）。
	*/
	async wait(credential, chatId, model, signal, budgetMs = this.maxWaitMs) {
		if (chatId === "") return { kind: "working" };
		if (signal?.aborted === true) return { kind: "aborted" };
		const controller = new AbortController();
		const onAbort = () => controller.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		this.controllers.add(controller);
		const entry = {
			id: chatId,
			model,
			position: 0,
			length: 0,
			status: "",
			updatedAt: this.now()
		};
		this.entries.set(chatId, entry);
		let errors = 0;
		const deadlineAt = this.now() + budgetMs;
		try {
			for (;;) {
				if (controller.signal.aborted) return { kind: "aborted" };
				let status;
				try {
					status = await this.query(credential, chatId, model, controller.signal);
					errors = 0;
				} catch (error) {
					if (controller.signal.aborted) return { kind: "aborted" };
					errors += 1;
					if (errors >= this.maxErrors) return {
						kind: "error",
						message: `查询上游排队状态连续失败 ${errors} 次：${errorText(error)}`
					};
					await this.pause(controller.signal);
					continue;
				}
				entry.status = status.status;
				entry.position = status.queuePosition;
				entry.length = status.queueLength;
				entry.message = status.message;
				entry.updatedAt = this.now();
				const verdict = verdictOf(status);
				if (verdict !== void 0) return verdict;
				if (this.now() >= deadlineAt) return {
					kind: "queued",
					position: status.queuePosition,
					length: status.queueLength,
					message: status.message
				};
				await this.pause(controller.signal, Math.min(this.intervalMs, deadlineAt - this.now()));
			}
		} finally {
			this.controllers.delete(controller);
			signal?.removeEventListener("abort", onAbort);
			if (this.entries.get(chatId) === entry) this.entries.delete(chatId);
			await this.clear(credential, chatId, model).catch(() => {});
		}
	}
	/** 正在排队的条目（给底部条）。 */
	snapshot() {
		return [...this.entries.values()].filter((entry) => entry.position > 0 || entry.status !== "" && entry.status !== "working").map((entry) => ({
			id: entry.id,
			model: entry.model,
			position: entry.position,
			length: entry.length,
			status: entry.status,
			...entry.message === "" ? {} : { message: entry.message },
			updatedAt: entry.updatedAt
		}));
	}
	dispose() {
		for (const controller of [...this.controllers]) controller.abort();
	}
	pause(signal, delay = this.intervalMs) {
		return new Promise((resolve) => {
			const timer = setTimeout(finish, Math.max(0, delay));
			timer.unref?.();
			function finish() {
				clearTimeout(timer);
				signal.removeEventListener("abort", finish);
				resolve();
			}
			signal.addEventListener("abort", finish, { once: true });
		});
	}
};
/**
* 这个状态还要不要继续等。
*
* `working` = 轮到；`queue_full` = 队列已满，上游建议换模型；其余（waiting 等）继续。
* 空状态且位置为 0 说明这个模型根本没排队（如 GLM），直接放行。
*/
function verdictOf(status) {
	const text = status.status.trim().toLowerCase();
	if (text === "working") return { kind: "working" };
	if (text === "queue_full") return {
		kind: "queue_full",
		message: status.message
	};
	if (text === "" && status.queuePosition === 0 && status.queueLength === 0) return { kind: "working" };
}
function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}
//#endregion
//#region src/credits.ts
/**
* CodeArts 积分与额度。
*
* 老结论「CodeArts 没有额度接口」是**错的**。2026-10-10 从官方 CodeArts Agent
* 客户端（`<安装目录>/resources/app/extensions/vscode-codebot/out/extension.js`）
* 里挖出它自己的接口清单，并逐条实测通过：
*
*   GET {SNAP_HOST}/snap-manager/v1/statistics/plugin
*       积分体系：套餐名/状态、总量、已用、剩余、即将过期、额度周期（重置日）
*   GET https://opengw.developer.huaweicloud.com/api/v1/user/tokens/balance
*       日/月 token 额度与余额
*
* 鉴权必须带 AK/SK 签名（SDK-HMAC-SHA256）。官方客户端那里只写了 `x-auth-token`，
* 是因为它走 IDE 内部的请求通道；我们直连时只带 `x-auth-token` 会被 APIG 拒掉：
* `401 APIG.0301 decrypt token fail`（实测三种组合，只有签名那一路 200）。
*
* 卡片每次刷新都会问一次状态，所以这里带 TTL 缓存 + 单飞：命中缓存不打上游，
* 失败也缓存一小段，免得上游抽风时每次刷新都要等一次超时。
*
* @module dsh-codearts/credits
*/
/** 福利网关：token 余额接口在这里（与 benefit/claim、gateway/config 同一个 host）。 */
const BENEFIT_GATEWAY_HOST = "https://opengw.developer.huaweicloud.com";
const EP_STATISTICS_PLUGIN = "/snap-manager/v1/statistics/plugin";
const EP_TOKEN_BALANCE = "/api/v1/user/tokens/balance";
function asRecord(value) {
	return typeof value === "object" && value !== null ? value : {};
}
function asArray(value) {
	return Array.isArray(value) ? value : [];
}
function firstString(...values) {
	for (const value of values) if (typeof value === "string" && value.trim() !== "") return value.trim();
	return "";
}
/**
* 取一个非负数字。
*
* 上游用 `-1` 表示「这个指标不适用」（例如模型维度的 usage_token / model_quota_num），
* 所以负数一律当「没有」而不是当 0 —— 否则界面会把「不适用」显示成「已用 0」。
*/
function nonNegative(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : void 0;
}
function numberOrZero(value) {
	return nonNegative(value) ?? 0;
}
/** 按 name 找一条 metrics（上游的 metrics 是一个带 name 的数组）。 */
function metricNamed(raw, name) {
	for (const item of asArray(raw)) {
		const metric = asRecord(item);
		if (firstString(metric.name) === name) return metric;
	}
}
function categoryOf(metric) {
	if (metric === void 0) return void 0;
	const total = nonNegative(metric.package_credit_amount);
	const used = nonNegative(metric.package_credit_used);
	const remain = nonNegative(metric.package_credit_remain);
	if (total === void 0 && used === void 0 && remain === void 0) return void 0;
	return {
		total: numberOrZero(total),
		used: numberOrZero(used),
		remain: numberOrZero(remain),
		expiring: numberOrZero(metric.package_credit_expiring_amount)
	};
}
/** 套餐状态映射：与官方客户端 CreditPackageService.mapPackageStatus 一致。 */
function mapPlanStatus(raw) {
	if (raw === "normal") return "active";
	if (raw === "closed") return "expired";
	if (raw === "freeze") return "frozen";
	return "unknown";
}
/**
* 解析 `GET /snap-manager/v1/statistics/plugin` 的响应。
*
* 返回 undefined 表示这不是一份能用的积分文档（上游改了形状/账号没有积分体系）——
* 调用方据此报「积分不可用」，而不是显示一排 0 假装是真的。
*/
function parseCreditStatistics(raw) {
	const body = asRecord(raw);
	const metrics = body.metrics;
	if (!Array.isArray(metrics)) return void 0;
	const total = categoryOf(metricNamed(metrics, "usageTotalPackageCredit"));
	if (total === void 0) return void 0;
	const pkg = asRecord(body.package);
	const planNameCn = firstString(pkg.package_name_cn);
	const planNameEn = firstString(pkg.package_name_en);
	const packageUrl = firstString(pkg.package_url);
	const periodStart = firstString(body.start_date);
	const periodEnd = firstString(body.end_date);
	return {
		planName: planNameCn !== "" ? planNameCn : planNameEn,
		planNameEn,
		specCode: firstString(pkg.spec_code),
		planStatus: mapPlanStatus(firstString(pkg.status)),
		isCreditPackage: pkg.is_credit_package === true,
		...packageUrl === "" ? {} : { packageUrl },
		...periodStart === "" ? {} : { periodStart },
		...periodEnd === "" ? {} : { periodEnd },
		total,
		...pick("bonus", categoryOf(metricNamed(metrics, "usageBonusPackageCredit"))),
		...pick("basic", categoryOf(metricNamed(metrics, "usageBasicPackageCredit"))),
		...pick("onDemand", categoryOf(metricNamed(metrics, "usageOnDemandPackageCredit"))),
		fetchedAt: Date.now()
	};
}
function pick(key, value) {
	return value === void 0 ? {} : { [key]: value };
}
/** 解析 `GET /api/v1/user/tokens/balance` 的响应（`result` 里是额度口径）。 */
function parseTokenBalance(raw) {
	const result = asRecord(asRecord(raw).result);
	const balance = nonNegative(result.total_balance);
	const quota = nonNegative(result.total_quota);
	if (balance === void 0 && quota === void 0) return void 0;
	return {
		dailyLimit: numberOrZero(result.daily_token_limit),
		dailyUsed: numberOrZero(result.daily_tokens_used),
		monthlyLimit: numberOrZero(result.monthly_token_limit),
		monthlyUsed: numberOrZero(result.monthly_tokens_used),
		balance: numberOrZero(balance),
		quota: numberOrZero(quota)
	};
}
function errorOf(action, result) {
	return new Error(`${action} HTTP ${result.status} ${result.message}`.trim().slice(0, 300));
}
/**
* 拉一次积分与 token 额度。
*
* 积分是主口径：它失败就整体失败（卡片要能看见原因）。token 额度是附带的，
* 它失败只让 `tokens` 缺席 —— 别让一个次要接口把主数字一起拖没。
*/
async function fetchCredits(credential, signal) {
	const [statistics, balance, welfare] = await Promise.all([
		signedGet(`${SNAP_HOST}${EP_STATISTICS_PLUGIN}`, credential, void 0, signal),
		signedGet(`${BENEFIT_GATEWAY_HOST}${EP_TOKEN_BALANCE}`, credential, void 0, signal).catch(() => ({
			ok: false,
			status: 0,
			message: "request failed"
		})),
		fetchWelfareCampaigns(credential, signal).then((campaigns) => {
			const daily = pickDailyWelfareCampaign(campaigns);
			if (daily === void 0) return void 0;
			return {
				claimable: daily.claimable,
				claimedToday: !daily.claimable && isWelfareClaimedStatus(daily.status),
				amount: daily.amount
			};
		}).catch(() => void 0)
	]);
	if (!statistics.ok) throw errorOf("statistics", statistics);
	const credits = parseCreditStatistics(safeJson(statistics.text));
	if (credits === void 0) throw new Error("statistics response carries no credit metrics");
	const tokens = balance.ok ? parseTokenBalance(safeJson(balance.text)) : void 0;
	return {
		credits,
		...tokens === void 0 ? {} : { tokens },
		...welfare === void 0 ? {} : { welfare }
	};
}
function safeJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return;
	}
}
/**
* 积分缓存（TTL + 单飞）。
*
* 单飞很重要：卡片刷新、对话底部的轮询可能同时打进来，没有它就会并发问上游好几次；
* 而上游对同一账号的并发是有成本/风险的。
*/
var CodeArtsCreditCache = class {
	/** 按账号分槽：多账号下每个号有自己的余额，不能共用一个快照。 */
	states = /* @__PURE__ */ new Map();
	inflights = /* @__PURE__ */ new Map();
	ttlMs;
	failureTtlMs;
	load;
	now;
	constructor(options = {}) {
		this.ttlMs = options.ttlMs ?? 6e4;
		this.failureTtlMs = options.failureTtlMs ?? 15e3;
		this.load = options.load ?? fetchCredits;
		this.now = options.now ?? (() => Date.now());
	}
	/** 某账号的缓存内容（不触发请求），供只想读快照的场景使用。 */
	peek(accountId) {
		return this.states.get(accountId);
	}
	/** 丢掉缓存，下次 get 会重新拉（重新登录/添加账号后调用）。省略账号则清空全部。 */
	invalidate(accountId) {
		if (accountId === void 0) {
			this.states.clear();
			this.inflights.clear();
			return;
		}
		this.states.delete(accountId);
		this.inflights.delete(accountId);
	}
	/**
	* 取一次某账号的积分。命中缓存直接返回；否则合并成一次上游请求。
	* **不抛异常**：失败以 `phase: 'error'` 返回，调用方（状态路由）照样能渲染。
	*/
	async get(accountId, credential, signal) {
		const cached = this.states.get(accountId);
		if (cached !== void 0) {
			const ttl = cached.phase === "ok" ? this.ttlMs : this.failureTtlMs;
			if (this.now() - cached.at < ttl) return cached;
		}
		const existing = this.inflights.get(accountId);
		if (existing !== void 0) return existing;
		const inflight = this.run(accountId, credential, signal).finally(() => {
			this.inflights.delete(accountId);
		});
		this.inflights.set(accountId, inflight);
		return inflight;
	}
	async run(accountId, credential, signal) {
		try {
			const state = {
				phase: "ok",
				value: await this.load(credential, signal),
				at: this.now()
			};
			this.states.set(accountId, state);
			return state;
		} catch (error) {
			const state = {
				phase: "error",
				message: error instanceof Error ? error.message : String(error),
				at: this.now()
			};
			this.states.set(accountId, state);
			return state;
		}
	}
};
//#endregion
//#region node_modules/.pnpm/@earendil-works+pi-ai@1.3.0_@aws-sdk+credential-provider-node@3.972.84_@smithy+signature-v4@5.7.4_ws@8.22.0_zod@4.6.5/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.lazy.js
const openAICompletionsApi = () => lazyApi(() => import("./openai-completions-Cn5ZQvOO.mjs"));
//#endregion
//#region src/adapter.ts
/**
* The `codearts` pi-ai provider.
*
* One loopback-backed adapter registered into the Harness LLM seam, assembled
* from the same public `dsh-llm-pi-ai` extension points dsh-codebuddy-cli uses.
* The shim does the CodeArts wire translation; this file only describes the
* models and points pi-ai at the shim's OpenAI-compatible endpoint.
*
* MVP simplifications vs dsh-codebuddy-cli:
*   - only the default-slot credit multiplier goes into the model name (`(x0.18)`);
*     per-request cost is not modelled (subscription quota, cost reported as zero)
*   - reasoning levels are surfaced only where upstream's thinking-variants names
*     them (`GLM-5.2` → high/max); everything else stays a plain chat model
*
* @module dsh-codearts/adapter
*/
/** Provider route this bundle owns. Keep in sync with cordis.patch.yml. */
const CODEARTS_PROVIDER = "codearts";
/**
* Provider idle ceiling while one stream read is outstanding.
*
* 90s 而不是常见的 300s：华为免费推理后端实测会流中途停摆（吐几个 token 后
* 长时间静默），300s 意味着用户要在"等待"里干等 5 分钟才进入自动重试。
* 90s 足够容忍首 token 冷启动与推理间隙，又能让 DSH 的重试策略（TIMEOUT
* 可重试）更快接管。
*/
const CODEARTS_STREAM_IDLE_TIMEOUT_MS = 9e4;
const DEFAULT_CODEARTS_INITIAL_DELAY_MS = 500;
const DEFAULT_CODEARTS_MAX_DELAY_MS = 1e4;
/**
* 重试码 = 宿主默认五项 + MALFORMED_RESPONSE。
*
* 模型偶尔把 tool_call 参数写成非法 JSON（未转义引号、流内 JSON 损坏），
* pi-ai 在**派发工具之前**就判整轮失败 —— 用户看到的是一轮报错、选项全无。
* 重发一次让模型重新生成，多数自愈。宿主的默认集合不含这个码，而
* `retryableCodes` 是替换语义（不是并入），所以五项默认值必须显式列全。
*/
const RETRYABLE_CODES = [
	"EMPTY_RESPONSE",
	"RATE_LIMIT",
	"SERVER",
	"TIMEOUT",
	"TRANSPORT",
	"MALFORMED_RESPONSE"
];
/** 只认有限正整数；非法值忽略而不是抛错（值来自用户写的配置文件）。 */
function positiveInt(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : void 0;
}
/** 把插件配置解析成宿主快照用的重试策略；缺省值按上面注释对齐冷却窗。 */
function resolveCodeArtsRetryPolicy(config) {
	const resolved = {
		mode: "normal",
		maxRetries: positiveInt(config?.maxRetries) ?? 8,
		retryableCodes: [...RETRYABLE_CODES],
		backoff: {
			initialDelayMs: positiveInt(config?.initialDelayMs) ?? DEFAULT_CODEARTS_INITIAL_DELAY_MS,
			maxDelayMs: positiveInt(config?.maxDelayMs) ?? DEFAULT_CODEARTS_MAX_DELAY_MS
		}
	};
	const policy = resolveRetryPolicy(resolved, "dsh-codearts retryPolicy");
	if (policy.mode !== "normal") throw new Error("dsh-codearts retry policy must be normal");
	return policy;
}
/** No per-token pricing is knowable for a subscription quota; report zero. */
const NO_COST = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0
};
/**
* 6 MiB 而不是 20 MiB：上游网关对**整个请求体**约 10 MB 就拒（issue #18 实测
* 9.71 MB 过、10.41 MB 拒，且纯文本 1 MB 能过 ⇒ 是字节而非 token）。20 MiB 的
* 预算会让图片总量 10 MB 左右的请求直接发给上游，撞 InferHub.001001005.400，
* 再被误判成上下文超限。压到 6 MiB 后，宿主会把最老的图片换成占位文本
* （`read_image` 按需重读），给文本与工具定义留出约 4 MB 余量。
*/
const REQUEST_IMAGE_BUDGETS = {
	maxRequestImageBytes: 6291456,
	requestImagePixelBudget: 4194304,
	/**
	* 单图上限。这个字段在宿主里有两个拼写：0.2.2 及以前读 `requestImageMaxBytes`，
	* 0.2.3 起 resolved profile 改叫 `maxImageBytes`（配置里的旧名由 resolveProfiles
	* 映射过去）。本插件是手搓 profile、不走 resolveProfiles，两处都得写，各自忽略
	* 不认识的那一个。
	*/
	requestImageMaxBytes: 1048576,
	maxImageBytes: 1048576,
	/**
	* 0.2.3 起宿主要求的字节预算除数（issue #21）：
	*   allocated = floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3
	*   cap       = min(allocated, maxImageBytes)
	* 漏掉它时分母是 undefined ⇒ NaN，`NaN < 1` 为 false 绕过宿主自检，带图请求
	* 必然在附件层抛 INVALID_ATTACHMENT_REF。
	*
	* 取 4 而不是宿主默认的 20：allocated 只是 min() 的候选，除数必须让商仍盖过
	* 1 MiB 单图上限，否则没人选的更小数字会悄悄顶替单图上限（6 MiB 时
	* 20 → 235,929 字节，4 → 1,179,648）。5 已差一点（943,716），所以是 4。
	*/
	requestImageBudgetCount: 4,
	/**
	* 0.2.2-rc.1 起 resolved profile 的必填项（宿主默认 50 / 10）。
	* 不写等于「数量不设限」，在带图长会话里会先撞上游请求体上限才轮到宿主 offload。
	*/
	maxRequestImages: 50,
	imageOffloadCountQuantum: 10
};
/** Inert pi-ai auth plane: the codearts route authenticates only via the shim secret. */
const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() {
			return [];
		},
		async modify() {
			throw new Error("dsh-codearts: the codearts route has no pi-ai credential lifecycle");
		},
		async delete() {}
	},
	authContext: {
		async env() {},
		async fileExists() {
			return false;
		}
	}
};
/** pi-ai's selectable levels, in escalation order. */
const REASONING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/**
* Turn upstream's thinking strengths into pi-ai reasoning metadata.
*
* Every level upstream does not declare is pinned to `null`: pi-ai treats a
* missing entry as supported, so leaving them out would offer Off/Minimal/Low/
* Medium for a model that only knows high/max. `off` is pinned as well — the
* gateway's default is already high, and claiming Off would send no effort
* field and still think.
*/
function thinkingFields(strengths) {
	const offered = new Set(strengths ?? []);
	if (!REASONING_LEVELS.some((level) => level !== "off" && offered.has(level))) return { reasoning: false };
	const map = {};
	for (const level of REASONING_LEVELS) map[level] = offered.has(level) ? level : null;
	return {
		reasoning: true,
		thinkingLevelMap: map
	};
}
/** Build one pi-ai model descriptor pointing at the loopback shim. */
function toPiModel(info, baseUrl) {
	const thinking = thinkingFields(info.thinking?.strengths);
	return {
		id: info.id,
		name: info.name,
		api: "openai-completions",
		provider: CODEARTS_PROVIDER,
		baseUrl,
		input: info.supportsImages === true ? ["text", "image"] : ["text"],
		reasoning: thinking.reasoning,
		...thinking.thinkingLevelMap === void 0 ? {} : { thinkingLevelMap: thinking.thinkingLevelMap },
		cost: NO_COST,
		contextWindow: info.contextWindow,
		maxTokens: info.maxTokens
	};
}
function createCodeArtsAdapter(options) {
	const { shim, catalog, enabledModels, resolveAttachments } = options;
	const buildModels = () => {
		const baseUrl = `${shim.baseUrl()}/v1`;
		return catalog.current().map((info) => toPiModel(info, baseUrl));
	};
	const provider = {
		...createProvider({
			id: CODEARTS_PROVIDER,
			name: "CodeArts",
			auth: { apiKey: {
				name: "CodeArts token",
				async resolve({ credential }) {
					const apiKey = credential?.key;
					return apiKey === void 0 || apiKey.length === 0 ? void 0 : {
						auth: { apiKey },
						source: "CodeArts"
					};
				}
			} },
			models: buildModels(),
			api: openAICompletionsApi()
		}),
		getModels: () => buildModels()
	};
	const profile = {
		provider: CODEARTS_PROVIDER,
		displayName: "CodeArts",
		streamIdleTimeoutMs: CODEARTS_STREAM_IDLE_TIMEOUT_MS,
		retryPolicy: resolveCodeArtsRetryPolicy(options.retryPolicy),
		configuredMaxTokens: /* @__PURE__ */ new Map(),
		modelErrors: /* @__PURE__ */ new Map(),
		...REQUEST_IMAGE_BUDGETS,
		piProvider: provider
	};
	let profiles = /* @__PURE__ */ new Map([[CODEARTS_PROVIDER, profile]]);
	return {
		adapter: new CodeArtsPiAiAdapter(catalog, enabledModels, {
			profiles: () => profiles,
			auth: INERT_AUTH,
			resolveApiKey: async () => shim.token(),
			...resolveAttachments === void 0 ? {} : { resolveAttachments }
		}),
		invalidate: () => {
			profiles = /* @__PURE__ */ new Map([[CODEARTS_PROVIDER, profile]]);
		}
	};
}
/**
* Adapter that narrows the *offered* model surface to the enabled allowlist
* (dispatch stays whole). Mirrors dsh-codebuddy-cli's CodeBuddyPiAiAdapter.
*/
var CodeArtsPiAiAdapter = class extends PiAiAdapter {
	catalog;
	enabledModels;
	constructor(catalog, enabledModels, options) {
		super(options);
		this.catalog = catalog;
		this.enabledModels = enabledModels;
	}
	async listModels(provider) {
		const models = await super.listModels(provider);
		const allowed = filterEnabledModels(this.catalog.current(), this.enabledModels?.());
		const catalogIds = new Set(this.catalog.current().map((entry) => entry.id));
		const allowedIds = new Set(allowed.map((entry) => entry.id));
		return models.filter((model) => !catalogIds.has(model.id) || allowedIds.has(model.id));
	}
	async resolveModel(provider, model, signal) {
		return super.resolveModel(provider, model, signal);
	}
};
//#endregion
//#region src/pi-ai-compat.ts
/**
* `@earendil-works/pi-ai` 运行时自检。
*
* 本插件编译时对齐的是 1.3.0，而宿主（`dsh-llm-pi-ai` 0.2.1-rc.2 起）会先把系统提示
* 折叠成一条 `role:"system"`、`content` 为**字符串**的消息，再交给 provider。1.3.0 之前
* 的 `estimateMessageTokens` 没有 system 分支：字符串内容被按字符遍历，每个"块"是单个
* 字符，`block.name` 为 undefined，于是每条消息都死在
* `Cannot read properties of undefined (reading 'length')` 上 —— 而且是在出网之前，
* 用户只看得到一句「本轮运行失败」。
*
* 什么时候会拿到旧的那份：profile 顶层被别的插件 hoist 了一个低版本，而本插件的依赖
* 没落地到自己的 `node_modules`。1.1.4 起 pi-ai 直接打包进 `lib/`（不再经 npm 解析），
* 版本漂移在结构上不可能了；这里仍探测一次，把「产物损坏/不兼容」明说，而不是让
* 每条消息各自崩在一个看不懂的 TypeError 上。
*
* 探测用能力而不是版本号：不依赖 package.json 能不能读到，也对未来的版本漂移免疫。
*
* @module dsh-codearts/pi-ai-compat
*/
/** 折叠后的系统消息要能被估token；从这一版起才支持。 */
const MIN_PI_AI_VERSION = "1.3.0";
let probe;
/** 不兼容时的说明；兼容时 undefined。结果只算一次（模块加载后版本不会再变）。 */
function probePiAiCompat() {
	probe ??= runProbe();
	return probe;
}
async function runProbe() {
	const hint = `需要 @earendil-works/pi-ai >= ${MIN_PI_AI_VERSION} 的行为；1.1.4 起它已打进插件产物，探测失败说明产物损坏或被改动，请重装 dsh-codearts`;
	let estimate;
	try {
		({estimateMessageTokens: estimate} = await import("./estimate-BePoD-Np.mjs").then((n) => n.n));
	} catch (error) {
		return `pi-ai 不兼容：读不到 @earendil-works/pi-ai/utils/estimate（${messageOf(error)}）。${hint}`;
	}
	if (typeof estimate !== "function") return `pi-ai 不兼容：这份 @earendil-works/pi-ai 没有 estimateMessageTokens。${hint}`;
	try {
		estimate({
			role: "system",
			content: "probe"
		});
	} catch (error) {
		return `pi-ai 不兼容：这份 @earendil-works/pi-ai 处理不了宿主折叠出的 system 消息（${messageOf(error)}），每条请求都会在出网前失败。${hint}`;
	}
}
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}
//#endregion
//#region src/loopback.ts
/**
* Shared loopback gates for the plugin's local HTTP surfaces: the loopback
* shim and the same-origin web-status route. Both are only ever meant to be
* addressed through the machine's loopback interface.
*
* The 127.0.0.1 bind alone is not a trust boundary (any local process or a
* DNS-rebinding page can reach 127.0.0.1), so both surfaces also check the
* Host and Origin headers.
*
* @module dsh-codearts/loopback
*/
/**
* Loopback hostnames a local plugin surface may be addressed by.
*
* `0.0.0.0` and `::` are deliberately absent: they are wildcard *bind*
* addresses, not loopback identities, and accepting them in a Host header
* would let a request that never went through the loopback interface pass.
*/
const LOOPBACK_HOSTS = /* @__PURE__ */ new Set([
	"127.0.0.1",
	"localhost",
	"[::1]"
]);
/** Strip the optional :port from a Host header value, IPv6-bracket aware. */
function hostnameOfHost(host) {
	let hostname = host.trim().toLowerCase();
	if (hostname.startsWith("[")) {
		const end = hostname.indexOf("]");
		return end === -1 ? hostname : hostname.slice(0, end + 1);
	}
	const colon = hostname.lastIndexOf(":");
	if (colon !== -1 && !hostname.slice(0, colon).includes(":") && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon);
	return hostname;
}
/**
* The request's Host header must name the loopback interface. A DNS-rebinding
* page (attacker domain re-resolved to 127.0.0.1) sends its own domain in
* Host, so this check drops those before any routing happens.
*/
function hostIsLoopback(host) {
	if (host === void 0 || host.trim() === "") return false;
	return LOOPBACK_HOSTS.has(hostnameOfHost(host));
}
/** 归一化地址用于比较：去方括号、去 zone、IPv4-mapped IPv6 还原成 IPv4。 */
function addressKey(value) {
	let address = value.trim().toLowerCase();
	if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
	const zone = address.indexOf("%");
	if (zone !== -1) address = address.slice(0, zone);
	if (address.startsWith("::ffff:") && address.slice(7).includes(".")) address = address.slice(7);
	return address;
}
/**
* Host 是否就是这条连接实际落到的本机地址（`socket.localAddress`）。
*
* DSH webserver 绑定局域网 IP 时（`--host <内网IP>`，没监听回环），浏览器发的
* Host 只能是那个 IP，以前的「只认回环 Host」把整组路由拦成 403（issue #25）。
* 信任连接的本机地址不是放宽成「信任任意 Host」：DNS-rebinding 页面发的是自己的
* 域名，永远对不上连接实际落到的地址。
*/
function hostMatchesLocalAddress(host, localAddress) {
	if (host === void 0 || host.trim() === "") return false;
	if (localAddress === void 0 || localAddress.trim() === "") return false;
	return addressKey(hostnameOfHost(host)) === addressKey(localAddress);
}
/** 回环或连接本机地址都算可信 Host（web-status 路由用）。 */
function hostIsTrusted(host, localAddress) {
	return hostIsLoopback(host) || hostMatchesLocalAddress(host, localAddress);
}
/**
* A browser-sent Origin (present header) must be loopback. Non-browser
* clients (the plugin's own fetch calls) send no Origin at all and pass.
*/
function originIsLoopback(origin) {
	if (origin === void 0 || origin.trim() === "") return true;
	try {
		const { hostname } = new URL(origin);
		return LOOPBACK_HOSTS.has(hostname) || hostname === "::1";
	} catch {
		return false;
	}
}
/**
* 浏览器 Origin 必须是回环或**与连接本机地址同源**（web-status 路由用）。
* 缺 Origin 的非浏览器客户端照旧放行；跨站页面的 Origin 对不上本机地址，
* 依旧被拦下。
*/
function originIsTrusted(origin, localAddress) {
	if (origin === void 0 || origin.trim() === "") return true;
	if (localAddress === void 0 || localAddress.trim() === "") return originIsLoopback(origin);
	try {
		const { hostname } = new URL(origin);
		return LOOPBACK_HOSTS.has(hostname) || hostname === "::1" || hostMatchesLocalAddress(hostname, localAddress);
	} catch {
		return false;
	}
}
//#endregion
//#region src/shim.ts
/**
* Loopback OpenAI-compatible endpoint for CodeArts.
*
* DSH's pi-ai provider points here. The shim validates the loopback + shared
* secret, resolves the pasted `cloud_dragon_token`, and forwards the request
* to CodeArts' `/api/v2/chat/completions` — whose SSE chunk shape is already
* OpenAI-compatible, so we pipe the upstream stream straight through.
*
* Inbound hardening (copied from dsh-codebuddy-cli): bind 127.0.0.1 only,
* require a loopback Host header, a loopback Origin, and the per-process
* shared secret as `Authorization: Bearer`. Any local attacker hitting the
* port still cannot forge the secret.
*
* @module dsh-codearts/shim
*/
const REQUEST_BODY_LIMIT = 67108864;
const KIND_STATUS = {
	hard_credit: 402,
	soft_rate: 429,
	gate_rate: 429,
	session_dead: 401,
	iam_stale: 401,
	not_found: 502,
	server: 502,
	client: 400
};
function isJsonContentType(req) {
	const type = req.headers["content-type"];
	return typeof type === "string" && type.trim().toLowerCase().startsWith("application/json");
}
function writeJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
function writeOpenAIError(res, status, kind, message) {
	writeJson(res, status, { error: {
		message,
		type: kind,
		code: kind
	} });
}
/**
* 「一个账号都选不出来」时的报错：把真实原因说清 —— 是禁用（附最后错误）、冷却
* （附剩余秒数），还是本地槽位全满。以前三种都回同一句「没有可用账号」，禁用那
* 种还把真因（比如 billion-context 本地拒签的 403）整个吞掉（issue #1）。
*
* 全部被禁用时回 401（宿主只自动重试 429，401 一次就把「去重新登录」说清）；
* 只要还有会自己恢复的（冷却/槽位满）就回 429，让宿主重试接住。默认重试预算
* 已对齐 30s 冷却窗（8 次指数退避 ≈45.5s，见 `adapter.ts`），冷却前段也跨得过。
*/
function noAccountError(accounts, pausedIds = []) {
	const now = Date.now();
	const paused = new Set(pausedIds);
	const disabled = accounts.filter((a) => a.disabled);
	const cooling = accounts.filter((a) => !a.disabled && now < a.coolUntil);
	const idleButPaused = accounts.filter((a) => !a.disabled && now >= a.coolUntil && paused.has(a.id));
	const busy = accounts.filter((a) => !a.disabled && now >= a.coolUntil && !paused.has(a.id));
	const parts = [];
	if (disabled.length > 0) {
		const reasons = disabled.map((a) => a.lastError === void 0 ? a.id : `${a.id}（${a.lastError.slice(0, 120)}）`).join("、");
		parts.push(`${disabled.length} 个被禁用：${reasons}——请到设置卡片重新登录（若在用 billion-context，先检查它的 resign 配置）`);
	}
	if (cooling.length > 0) {
		const secs = Math.max(1, Math.ceil((Math.min(...cooling.map((a) => a.coolUntil)) - now) / 1e3));
		parts.push(`${cooling.length} 个在短时冷却中（约 ${secs} 秒后恢复）`);
	}
	if (idleButPaused.length > 0) parts.push(`${idleButPaused.length} 个已被暂停（在卡片上取消暂停即可恢复）`);
	if (busy.length > 0) parts.push(`${busy.length} 个的本地并发槽位已满（每账号最多 ${busy[0]?.maxConcurrent ?? 2} 个在飞请求）`);
	const message = disabled.length === 0 && cooling.length === 0 && idleButPaused.length === 0 && busy.length > 0 ? `codearts 账号忙：${parts.join("；")}，已等待仍没有空位，请稍后重试` : `codearts 当前没有可用账号：${parts.join("；")}`;
	return disabled.length === accounts.length ? {
		status: 401,
		kind: "session_dead",
		message
	} : {
		status: 429,
		kind: "soft_rate",
		message
	};
}
function readBody$1(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > REQUEST_BODY_LIMIT) {
				reject(/* @__PURE__ */ new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}
/**
* 一次请求最多把 max_tokens 降几档（65536 → 32768 → 16384 → 8192）。
*
* 到地板后还会再进循环一次 —— 那一次不再重发，而是把「其实是上下文装不下」
* 报出来并学习窗口上界（见 `openWithCeilingHeal`）。
*/
const MAX_CEILING_HEALS = 3;
/**
* 一次请求最多试几个账号：clamp(可用账号数, ROTATE_MIN_ATTEMPTS, ROTATE_MAX_ATTEMPTS)。
*
* 原来固定试 3 个（与 Go 参考的 MaxRotate 一致）。多号才是这个插件的核心场景：
* 5 个号时前 3 个在这一轮里都新报了并发上限，第 4 个明明空着也轮不到，只能落到
* 下面那根「原地排队等 52 秒」的稻草上 —— 那 52 秒本来是可以绕开的。
*
* 上界 6 只是次数天花板，真正的刹车是 CAP_WAIT_LIMIT 那个共用截止点：每次尝试都要
* 挂号 + 开一次流，号再多也不能无限试下去。
*/
const ROTATE_MIN_ATTEMPTS = 3;
const ROTATE_MAX_ATTEMPTS = 6;
/**
* 轮换最多跑几轮：每轮重新按账号试一遍。轮间要么等本地槽位释放（槽满），
* 要么等冷却到点解冻（全在冷却）—— 两种都会让时间往前走，所以是有限的。
*/
const ROTATE_MAX_ROUNDS = 3;
/** 开始下一次尝试前必须留下的预算：一次挂号短探（默认 5 秒）再加一次开流。 */
const ATTEMPT_RESERVE_MS = 2e4;
/**
* 一次请求在「换号轮换 + 回落到同一账号原地重发」上总共能花的墙上时间，从进入
* 轮换起算，两段共用一个截止点。
*
* 2026-09-30 实测：一个上游会话要 ~52s 才被释放，而且**中途打断并不减免** ——
* 只跑了 98ms 就中止的请求，同样占满一个名额 52s。所以用户「打断 → 马上重问」
* 时等的就是这个 52s。池里有别的账号时下面会直接换号（不用等）；这条是最后一根
* 稻草，必须盖过 52s，否则用户看到的不是「稍等一下」而是直接失败。
*
* 上限受 pi-ai 的 90s idle 超时约束：等待期间我们发不出任何内容，超过 90s 用户
* 看到的就是超时。75s 给 52s 留了余量，也还在 90s 之内。以前这个预算只归兜底那一段
* 自己，轮换花掉的时间是额外加的，多号最坏能顶穿 90s —— 所以现在是共用截止点。
*/
const CAP_WAIT_LIMIT = 75e3;
const CAP_RETRY_GAP = 3e3;
/** 上游回「排队」拒绝后的首次退避，之后翻倍（5s → 10s → 20s → 30s）。 */
const QUEUE_RETRY_GAP = 5e3;
/**
* 「排队时一直等到轮到」开关打开后替用户挂多久。
*
* 默认关（卡片「显示」页）：这一段会提前打开 SSE 并每 20 秒发一个空帧保活，
* 等待期间界面上已经开始「回复」了 —— 属于用户应当主动选择的行为。
*/
const QUEUE_WAIT_LIMIT_MS = 9e5;
/** 空帧间隔：宿主按「可解析的流事件」算 90 秒空闲，20 秒留足余量。 */
const QUEUE_HEARTBEAT_MS = 2e4;
/**
* 软限流的冷却：上游实测真的会拒约 30 秒、且无 Retry-After 头（issue #22）。
* 这是上游的罚站时长，不动。
*/
const SERVER_COOLDOWN_MS = 3e4;
/**
* 上游 5xx 的首次冷却：5xx 多为瞬时抖动，几秒即恢复。借用软限流的 30 秒属于
* 保守误伤 —— 内联等待落地后，冷却时长就是用户实打实的等待（issue #22）。
* 连续 5xx 按倍数递增、封顶到 SERVER_COOLDOWN_MS，避免持续故障被短冷却连打。
*/
const SERVER_5XX_COOLDOWN_MS = 4e3;
/**
* API 网关限流（APIG.0308）的冷却：官方窗口是 1 分钟，必须长于它才能让下次请求
* 落在窗口外。65 秒留出边界抖动余量（issue #22 后续，纯本地退避）。
*/
const GATEWAY_COOLDOWN_MS = 65e3;
/** 零散错误累计到阈值后冷却该账号。 */
const ERROR_COOLDOWN_MS = 6e4;
/**
* 积分耗尽后的冷却。积分是账号级的，不会在几十秒内回来（要等套餐周期刷新或
* 领取活动积分），30 秒的短冷却只会让它被反复选中、反复失败一遍。30 分钟是
* 「不反复白撞」与「用户中途领到积分后还能恢复」之间的折中；用户也可以在
* 卡片上暂停这个号。
*/
const CREDIT_COOLDOWN_MS = 18e5;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const recentShapes = [];
/** 最近的请求形状，最新在前。 */
function recentRequestShapes() {
	return [...recentShapes].reverse();
}
const recentUsages = [];
/** 探针只留最近 5 帧：够看形状，又不至于把内存堆成日志。 */
const USAGE_PROBE_LIMIT = 5;
/** 最近的 usage 原帧，最新在前。 */
function recentUsageShapes() {
	return [...recentUsages].reverse();
}
function noteRequestShape(raw, model) {
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return;
	}
	if (parsed === null || typeof parsed !== "object") return;
	const list = Array.isArray(parsed.messages) ? parsed.messages : [];
	const roles = list.map((message) => {
		if (message === null || typeof message !== "object") return "";
		const role = message.role;
		return typeof role === "string" ? role : "";
	});
	recentShapes.push({
		at: Date.now(),
		model,
		messages: list.length,
		roles,
		emptyRoleAt: roles.map((role, index) => role === "" ? index : -1).filter((index) => index >= 0),
		tools: Array.isArray(parsed.tools) ? parsed.tools.length : 0
	});
	if (recentShapes.length > 8) recentShapes.shift();
}
function createCodeArtsShim(options) {
	const { store, catalog } = options;
	const logger = options.logger;
	const usage = options.usage;
	const queue = options.queue;
	const debug = options.debug;
	const localSlotWaitBudgetMs = options.localSlotWaitMs ?? 3e4;
	const queueRetryGapMs = options.queueRetryGapMs ?? QUEUE_RETRY_GAP;
	const pool = options.pool ?? new CodeArtsAccountPool([]);
	/**
	* 连续 5xx 次数（按账号）：5xx 冷却按 4s 起翻倍递增、封顶 30s（issue #22 辅建议）。
	* 跨请求保留，任何非 5xx 结果（成功、软限流、客户端错误）清零。
	*/
	const serverStreaks = /* @__PURE__ */ new Map();
	const SHARED_SECRET = randomBytes(32).toString("base64url");
	function bearerOk(req) {
		const header = req.headers.authorization;
		if (typeof header !== "string") return false;
		const match = /^Bearer\s+(.+)$/i.exec(header.trim());
		if (match === null) return false;
		const presented = match[1];
		const a = Buffer.from(presented);
		const b = Buffer.from(SHARED_SECRET);
		if (a.length !== b.length) return false;
		return timingSafeEqual(a, b);
	}
	const server = createServer((req, res) => {
		handle(req, res);
	});
	const ready = new Promise((resolve, reject) => {
		server.once("listening", () => resolve());
		server.once("error", reject);
	});
	server.listen(0, "127.0.0.1");
	const baseUrl = () => {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("codearts shim has no listening address");
		return `http://127.0.0.1:${address.port}`;
	};
	async function handle(req, res) {
		try {
			if (!hostIsLoopback(req.headers.host)) {
				writeOpenAIError(res, 403, "host_not_allowed", "Host header must name the loopback interface");
				return;
			}
			if (!originIsLoopback(req.headers.origin)) {
				writeOpenAIError(res, 403, "origin_not_allowed", "Origin must be a loopback origin");
				return;
			}
			if (!bearerOk(req)) {
				writeOpenAIError(res, 401, "unauthorized", "missing or invalid Authorization bearer");
				return;
			}
			const url = req.url ?? "/";
			if (req.method === "GET" && (url === "/healthz" || url === "/healthz/")) {
				writeJson(res, 200, { ok: true });
				return;
			}
			if (req.method === "GET" && (url === "/v1/models" || url === "/v1/models/")) {
				writeJson(res, 200, {
					object: "list",
					data: catalog.current().map((model) => ({
						id: model.id,
						object: "model",
						created: 0,
						owned_by: "codearts"
					}))
				});
				return;
			}
			if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/v1/chat/completions/")) {
				await chatCompletions(req, res);
				return;
			}
			writeOpenAIError(res, 404, "not_found", `no such route: ${req.method} ${url}`);
		} catch (error) {
			if (!res.headersSent) writeOpenAIError(res, 500, "internal", String(error));
			else res.end();
		}
	}
	/**
	* 该模型当前应使用的上下文窗口：用户覆盖优先于目录值，再被进程内学到的上界往下钳。
	*
	* 学到的上界来自「max_tokens 已到地板仍被判参数非法」的实测（issue #9）。必须在这里
	* 生效 —— 只改目录不够，目录要等下一轮发现，而用户下一句话马上就来。
	* 返回 0 表示查不到该模型，不做超长预判。
	*/
	function contextWindowFor(id) {
		const lower = id.trim().toLowerCase();
		let discovered = 0;
		for (const model of catalog.current()) if (model.id.toLowerCase() === lower) {
			discovered = model.contextWindow;
			break;
		}
		const base = contextWindowOverrideFor(options.contextWindowOverrides?.(), lower) ?? discovered;
		const learned = learnedContextWindowFor(lower);
		const window = learned === void 0 ? base : Math.min(base, learned);
		return window > 0 ? window : 0;
	}
	/**
	* 打开上游流；撞到「参数非法」就把该模型的 max_tokens 上限折半降一档再开一次。
	*
	* 上游的 max_tokens 上限由服务端控制、会漂（GLM-5.2 标称 131072，2026-10-10 起
	* 直接被拒），手工实测表必然滞后。而这类错误是**流内**帧（HTTP 仍 200），只能在
	* 第一帧判 —— 此时还没有任何内容产出，重发是安全的。降档结果记在 upstream 的
	* 进程内表里，该模型后续请求直接从新上限起步，不必每轮再白撞一次。
	*/
	async function openWithCeilingHeal(credential, raw, contextWindow, signal) {
		for (let heal = 0;; heal += 1) {
			const prepared = prepareChatBody(raw, contextWindow);
			if (prepared.error !== void 0) return {
				prepared,
				result: {
					ok: false,
					kind: "client",
					status: 400,
					message: prepared.error
				}
			};
			const result = await chatStream(credential, prepared, signal);
			if (!result.ok) return {
				prepared,
				result
			};
			const reader = result.stream.getReader();
			const first = await reader.read();
			const head = first.done ? void 0 : first.value;
			const headText = head === void 0 ? void 0 : new TextDecoder().decode(head);
			const rate = headText === void 0 ? void 0 : rateLimitFrame(headText);
			if (rate !== void 0) {
				reader.releaseLock();
				await result.stream.cancel().catch(() => {});
				logger?.warn(`dsh-codearts: ${prepared.model} 首帧被判限流（${rate.code}），进入本地排队`);
				return {
					prepared,
					result: {
						ok: false,
						kind: "soft_rate",
						status: 429,
						message: `${rate.code}: ${rate.message}`
					}
				};
			}
			const queued = headText === void 0 ? void 0 : queueFrame(headText);
			if (queued !== void 0) {
				reader.releaseLock();
				await result.stream.cancel().catch(() => {});
				logger?.warn(`dsh-codearts: ${prepared.model} 首帧被判排队，本地退避重发`);
				return {
					prepared,
					result: {
						ok: false,
						kind: "client",
						status: 400,
						message: `queued: ${queued.message}`
					}
				};
			}
			const upstreamError = headText === void 0 ? void 0 : firstFrameError(headText);
			if (upstreamError !== void 0) {
				const detail = `${upstreamError.code}: ${upstreamError.message}`.replace(/^: /, "");
				if (isIamTokenError(detail) || isModelNotAccessible(detail) || isNotMultimodal(detail) || isCreditExhausted(detail)) {
					reader.releaseLock();
					await result.stream.cancel().catch(() => {});
					logger?.warn(`dsh-codearts: ${prepared.model} 首帧报上游错误（${detail.slice(0, 160)}）`);
					if (isModelNotAccessible(detail)) markModelUnavailable(prepared.model, modelUnavailableReasonText(detail));
					const kind = isIamTokenError(detail) ? "iam_stale" : isModelNotAccessible(detail) ? "not_found" : isCreditExhausted(detail) ? "hard_credit" : "client";
					return {
						prepared,
						result: {
							ok: false,
							kind,
							status: KIND_STATUS[kind],
							message: detail
						}
					};
				}
			}
			const atFloor = maxTokensCeilingFor(prepared.model) <= MAX_TOKENS_FLOOR;
			const shouldHeal = prepared.promptTokens > 0 && headText !== void 0 && isParamInvalidFrame(headText) && (heal < MAX_CEILING_HEALS || atFloor);
			reader.releaseLock();
			if (!shouldHeal) return {
				prepared,
				result,
				head
			};
			await result.stream.cancel().catch(() => {});
			if (degradeTokenCeiling(prepared.model) === 0) {
				const overflow = isContextOverflowText(headText ?? "");
				if (overflow && prepared.promptTokens > 0) {
					const learned = learnContextWindow(prepared.model, prepared.promptTokens);
					logger?.warn(`dsh-codearts: ${prepared.model} 上游明确报超窗，按本次 prompt 估算 ${prepared.promptTokens} tokens 学习窗口上界 ${learned}`);
				}
				if (overflow) {
					const estimate = prepared.promptTokens > 0 ? `本次 prompt 估算约 ${prepared.promptTokens} tokens，` : "";
					return {
						prepared,
						result: {
							ok: false,
							kind: "client",
							status: 400,
							message: `${prepared.model}: 上下文放不下 —— ${estimate}max_tokens 已降到 ${MAX_TOKENS_FLOOR} 仍被上游判参数非法。请压缩上下文（/compact）或新建会话；如果目录里的窗口值不准，可在设置里覆盖该模型的 contextWindow。`
						}
					};
				}
				logger?.warn(`dsh-codearts: ${prepared.model} 在 max_tokens 地板仍被判参数非法，但文案不是超窗 —— 按请求体过大处理，不学习窗口上界`);
				return {
					prepared,
					result: {
						ok: false,
						kind: "client",
						status: 400,
						message: `${prepared.model}: 上游判定参数非法，但 max_tokens 已降到 ${MAX_TOKENS_FLOOR}，报错里也没有超窗口文案 —— 多半是请求体过大（内联图片/附件过多，上游约 10 MB 就拒）。请减少图片或附件后重试；这不是上下文窗口问题，本次没有记录窗口上界。`
					}
				};
			}
			logger?.warn(`dsh-codearts: ${prepared.model} 被判参数非法，max_tokens 降档到 ${maxTokensCeilingFor(prepared.model)} 后重发`);
		}
	}
	/**
	* 在**同一个账号**上重发，直到不再被限流或预算耗尽。
	*
	* `untilAt` 由调用方给：它和前面的换号轮换是同一个截止点，不是这段自己重新起算，
	* 否则两段各自 75s 会顶穿宿主的 90s 流空闲超时。
	*
	* 并发槽位是账号级的：有别的号就该换号，等 52s 是最后手段。
	* TPM 是模型级配额：换号只是换个账号撞同一堵墙，只能原地等窗口滑过去 ——
	* 间隔逐次翻倍（3s → 6s → 12s → 24s，封顶 30s），避免在配额已经满的时候
	* 把重试本身也打成一波流量。
	*
	* 「排队」拒绝（issue #10）同理：上游让等一会儿再来，从 5 秒起翻倍重发；
	* 这段等待发生在 POST 被拒之后 —— 还没写给宿主任何字节，重发安全。
	*
	* 命中限流不甩给 pi-ai：429 会被重试 5 次，每次再撞一次限流，越试越满。
	*/
	async function openStream(credential, raw, contextWindow, signal, untilAt) {
		const started = Date.now();
		let gap = CAP_RETRY_GAP;
		let queueGap = queueRetryGapMs;
		for (;;) {
			const opened = await openWithCeilingHeal(credential, raw, contextWindow, signal);
			const waitedMs = Date.now() - started;
			if (opened.result.ok || signal.aborted) return {
				...opened,
				waitedMs
			};
			if (!isQueueableRate(opened.result)) return {
				...opened,
				waitedMs
			};
			if (isTpmLimit(opened.result)) gap = Math.min(gap * 2, 3e4);
			if (isQueueReject(opened.result)) {
				gap = queueGap;
				queueGap = Math.min(queueGap * 2, 3e4);
			}
			if (Date.now() + gap > untilAt) return {
				...opened,
				waitedMs
			};
			await sleep(gap);
		}
	}
	/** 先交回降档判定读过的那一帧（它是流的开头，丢了就少一段），再接着读剩下的。 */
	async function* drainFrames(reader, head) {
		if (head !== void 0) yield head;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			if (value !== void 0) yield value;
		}
	}
	async function chatCompletions(req, res) {
		/** 首字延迟的起点：从读完请求头就开始算，排队与换号的时间都算「用户等了多久」。 */
		const requestStartedAt = Date.now();
		if (!isJsonContentType(req)) {
			usage?.noteFailure("media_type");
			writeOpenAIError(res, 415, "unsupported_media_type", "Content-Type must be application/json");
			return;
		}
		const raw = (await readBody$1(req)).toString("utf8");
		let contextWindow = 0;
		try {
			const inbound = JSON.parse(raw);
			if (typeof inbound.model === "string") contextWindow = contextWindowFor(canonicalModel(inbound.model));
		} catch {}
		const checked = prepareChatBody(raw, contextWindow);
		noteRequestShape(raw, checked.model);
		if (checked.error !== void 0) {
			usage?.noteFailure("context_overflow");
			writeOpenAIError(res, 400, "context_overflow", checked.error);
			return;
		}
		const controller = new AbortController();
		res.on("close", () => {
			if (!res.writableEnded) controller.abort();
		});
		let ids;
		try {
			const all = await store.ids();
			const paused = new Set(await store.pausedIds());
			pool.sync(all);
			pool.setPaused([...paused]);
			pool.setPreferred(await store.pinnedIds());
			ids = all.filter((id) => !paused.has(id));
		} catch (error) {
			usage?.noteFailure("not_signed_in");
			writeOpenAIError(res, 401, "not_signed_in", String(error));
			return;
		}
		if (ids.length === 0) {
			usage?.noteFailure("not_signed_in");
			writeOpenAIError(res, 401, "not_signed_in", "no CodeArts account stored; sign in from the CodeArts settings card");
			return;
		}
		pool.sync(ids);
		const tried = /* @__PURE__ */ new Set();
		/** 已经为它强制续期过一次的账号：同一个号只重试一次，避免把 refresh_token 连烧。 */
		const refreshed = /* @__PURE__ */ new Set();
		let cappedAccount;
		let tpmAccount;
		let queuedAccount;
		let queueWaitedMs = 0;
		let localSlotWaitedMs = 0;
		let cooldownWaitedMs = 0;
		/** 冷却等待时已经先开了 SSE（空帧保活）：之后的失败只能走流内错误帧。 */
		let streamStarted = false;
		let lastKind;
		let lastAccountId;
		let lastStatus = 0;
		let lastMessage = "";
		const rotateDeadline = Date.now() + CAP_WAIT_LIMIT;
		const attempts = Math.min(Math.max(ids.length, ROTATE_MIN_ATTEMPTS), ROTATE_MAX_ATTEMPTS);
		/** 日志里区分并发请求；没开调试时不生成。 */
		const requestTag = debug === void 0 ? "" : randomBytes(3).toString("hex");
		/**
		* 两轮：第一轮按账号轮换；如果全被「本地槽位满」挡住，就等一个槽位空出来
		* 再跑第二轮。以前这里直接落到「没有可用账号」的 429，并发派发（一次 5 个
		* subagent）必然误伤（issue #8）。
		*/
		for (let round = 0; round < ROTATE_MAX_ROUNDS; round += 1) {
			tried.clear();
			for (let attempt = 0; attempt < attempts; attempt += 1) {
				if (Date.now() + ATTEMPT_RESERVE_MS > rotateDeadline) break;
				const id = pool.pick(tried);
				if (id === void 0) break;
				tried.add(id);
				if (!pool.acquire(id)) {
					debug?.(`acquire miss req=${requestTag} ${id} active=${pool.get(id)?.activeConcurrent ?? "?"}/${pool.get(id)?.maxConcurrent ?? "?"}`);
					continue;
				}
				debug?.(`acquire ok req=${requestTag} ${id} active=${pool.get(id)?.activeConcurrent ?? "?"}/${pool.get(id)?.maxConcurrent ?? "?"}`);
				try {
					const credential = await store.resolve(id);
					if (credential === void 0) {
						pool.disable(id, "no credential");
						continue;
					}
					if (queue !== void 0) {
						const gate = await queue.wait(credential, checked.chatId, checked.model, controller.signal);
						if (controller.signal.aborted) return;
						if (gate.kind !== "working") debug?.(`queue ${gate.kind} req=${requestTag} ${id}`);
					}
					const opened = await openWithCeilingHeal(credential, raw, contextWindow, controller.signal);
					const { prepared, result } = opened;
					if (controller.signal.aborted) {
						if (result.ok) await result.stream.cancel().catch(() => {});
						return;
					}
					if (result.ok) {
						pool.noteSuccess(id);
						serverStreaks.delete(id);
						await pipeToResponse(res, result.stream, controller.signal, {
							accountId: id,
							model: prepared.model,
							startedAt: requestStartedAt
						}, opened.head);
						return;
					}
					lastKind = result.kind;
					lastAccountId = id;
					lastStatus = result.status;
					lastMessage = result.message;
					if (result.kind !== "server") serverStreaks.delete(id);
					if (isConcurrencyCap(result)) {
						pool.noteConcurrencyCap(id);
						cappedAccount = id;
						continue;
					}
					if (isTpmLimit(result)) {
						tpmAccount = id;
						break;
					}
					if (isQueueReject(result)) {
						queuedAccount = id;
						break;
					}
					if (result.kind === "iam_stale") {
						if (!refreshed.has(id)) {
							refreshed.add(id);
							logger?.warn(`dsh-codearts: ${id} 的 IAM token 被判失效，强制续期后重试`);
							if (await store.forceRefresh(id, credential.token) !== void 0) {
								tried.delete(id);
								continue;
							}
						}
						pool.cooldown(id, SERVER_COOLDOWN_MS, result.message);
						continue;
					}
					if (result.kind === "session_dead") {
						pool.disable(id, result.message);
						continue;
					}
					if (result.kind === "hard_credit") {
						pool.cooldown(id, CREDIT_COOLDOWN_MS, "该账号积分已耗尽（TM.00001050），额度刷新或领取积分后恢复");
						continue;
					}
					if (result.kind === "server") {
						const streak = (serverStreaks.get(id) ?? 0) + 1;
						serverStreaks.set(id, streak);
						const cooldownMs = Math.min(SERVER_COOLDOWN_MS, SERVER_5XX_COOLDOWN_MS * 2 ** Math.min(streak - 1, 10));
						pool.cooldown(id, cooldownMs, result.message);
						debug?.(`server 5xx cooldown account=${id} streak=${streak} ms=${cooldownMs}`);
						break;
					}
					if (result.kind === "gate_rate") {
						pool.cooldown(id, GATEWAY_COOLDOWN_MS, result.message);
						break;
					}
					if (result.kind === "soft_rate") {
						pool.cooldown(id, SERVER_COOLDOWN_MS, result.message);
						break;
					}
					pool.noteError(id, 3, ERROR_COOLDOWN_MS, result.message);
					break;
				} finally {
					pool.release(id);
					debug?.(`release req=${requestTag} ${id} active=${pool.get(id)?.activeConcurrent ?? "?"}/${pool.get(id)?.maxConcurrent ?? "?"}`);
				}
			}
			if (lastKind !== void 0 || controller.signal.aborted) break;
			if (!pool.hasBusyWaitable()) {
				const thawAt = pool.earliestCooldownEnd();
				const thawBudget = rotateDeadline - ATTEMPT_RESERVE_MS - Date.now();
				if (thawAt === void 0 || thawBudget <= 0) break;
				if (thawAt - Date.now() > thawBudget) break;
				const heartbeat = startHeartbeat(checked.model);
				streamStarted = true;
				const coolingSince = Date.now();
				debug?.(`cooldown wait start req=${requestTag} thawIn=${thawAt - coolingSince}ms`);
				const thawed = await pool.waitForCooldownEnd(thawBudget, controller.signal);
				cooldownWaitedMs += Date.now() - coolingSince;
				heartbeat.stop();
				debug?.(`cooldown wait ${thawed ? "done" : "timeout"} req=${requestTag} waited=${Date.now() - coolingSince}ms`);
				if (!thawed) break;
				continue;
			}
			const waitBudget = Math.min(localSlotWaitBudgetMs, rotateDeadline - ATTEMPT_RESERVE_MS - Date.now());
			if (waitBudget <= 0) break;
			const waitingSince = Date.now();
			debug?.(`slot wait start req=${requestTag} budget=${waitBudget}ms pool=${pool.list().map((a) => `${a.id}:${a.activeConcurrent}/${a.maxConcurrent}`).join(",")}`);
			const got = await pool.waitForFreeSlot(waitBudget, controller.signal);
			localSlotWaitedMs += Date.now() - waitingSince;
			debug?.(`slot wait ${got ? "done" : "timeout"} req=${requestTag} waited=${Date.now() - waitingSince}ms`);
			if (!got) break;
		}
		if (controller.signal.aborted) return;
		if (queuedAccount !== void 0 && options.waitInQueue?.() === true) {
			await waitForQueueTurn(queuedAccount);
			return;
		}
		const queueAccount = cappedAccount ?? tpmAccount ?? queuedAccount;
		if (queueAccount !== void 0) {
			if (pool.acquire(queueAccount)) try {
				const credential = await store.resolve(queueAccount);
				if (credential !== void 0) {
					const opened = await openStream(credential, raw, contextWindow, controller.signal, rotateDeadline);
					const { result } = opened;
					queueWaitedMs = opened.waitedMs;
					if (controller.signal.aborted) {
						if (result.ok) await result.stream.cancel().catch(() => {});
						return;
					}
					if (result.ok) {
						pool.noteCapRelease(queueAccount);
						pool.noteSuccess(queueAccount);
						serverStreaks.delete(queueAccount);
						await pipeToResponse(res, result.stream, controller.signal, {
							accountId: queueAccount,
							model: opened.prepared.model,
							startedAt: requestStartedAt
						}, opened.head);
						return;
					}
					lastKind = result.kind;
					lastAccountId = queueAccount;
					lastStatus = result.status;
					lastMessage = result.message;
				}
			} finally {
				pool.release(queueAccount);
			}
		}
		if (lastKind === void 0) {
			const none = noAccountError(pool.list(), pool.pausedIds());
			usage?.noteFailure(none.kind);
			if (streamStarted) failStream(res, none.message, none.kind);
			else writeOpenAIError(res, none.status, none.kind, none.message);
			return;
		}
		const explanation = upstreamErrorMessage(lastMessage, lastStatus);
		const waits = [];
		if (queueWaitedMs >= 1e3) waits.push(`排队重试 ${Math.round(queueWaitedMs / 1e3)} 秒`);
		if (localSlotWaitedMs >= 1e3) waits.push(`等本地槽位 ${Math.round(localSlotWaitedMs / 1e3)} 秒`);
		if (cooldownWaitedMs >= 1e3) waits.push(`等冷却解冻 ${Math.round(cooldownWaitedMs / 1e3)} 秒`);
		const waited = waits.length > 0 ? `（本地已${waits.join("、")}）` : "";
		const failedKind = isQueueRejectText(lastMessage) ? "queued" : lastKind;
		usage?.noteFailure(failedKind, lastAccountId);
		if (streamStarted) failStream(res, `${explanation}${waited}`, failedKind);
		else writeOpenAIError(res, KIND_STATUS[lastKind], failedKind, `${explanation}${waited}`);
		/**
		* 「一直等到轮到」：提前开流保住宿主连接，轮询这张票直到 working，再发请求。
		*
		* 和上面的兜底通道有一个本质区别：响应头已经发出去了，后面任何失败都**不能再
		* 换号、也不能回 HTTP 状态码**，只能以流内错误帧交代。所以只有上游明确回排队
		* 拒绝时才会走到这里 —— 那时换别的号去撞同一张票也没有意义。
		*/
		async function waitForQueueTurn(id) {
			const gate = queue;
			if (gate === void 0) return;
			const credential = await store.resolve(id);
			if (credential === void 0) return;
			const waitStartedAt = Date.now();
			const heartbeat = startHeartbeat(checked.model);
			try {
				const verdict = await gate.wait(credential, checked.chatId, checked.model, controller.signal, QUEUE_WAIT_LIMIT_MS);
				if (controller.signal.aborted || verdict.kind === "aborted") return;
				if (verdict.kind !== "working") {
					usage?.noteFailure(verdict.kind === "error" ? "queued" : verdict.kind, id);
					failStream(res, verdict.kind === "queued" ? `等了 ${Math.round(QUEUE_WAIT_LIMIT_MS / 6e4)} 分钟仍未轮到（第 ${verdict.position} 位，共 ${verdict.length} 条）。请稍后重试，或临时切换模型。` : verdict.message);
					return;
				}
				let acquired = pool.acquire(id);
				if (!acquired) acquired = await pool.waitForFreeSlot(1e4, controller.signal) && pool.acquire(id);
				if (!acquired) {
					failStream(res, "轮到排队后本地账号槽位仍被占用，请稍后重试。");
					return;
				}
				try {
					const opened = await openStream(credential, raw, contextWindow, controller.signal, Date.now() + 6e4);
					queueWaitedMs = opened.waitedMs;
					if (controller.signal.aborted) {
						if (opened.result.ok) await opened.result.stream.cancel().catch(() => {});
						return;
					}
					if (opened.result.ok) {
						pool.noteSuccess(id);
						serverStreaks.delete(id);
						await pipeToResponse(res, opened.result.stream, controller.signal, {
							accountId: id,
							model: opened.prepared.model,
							startedAt: requestStartedAt
						}, opened.head);
						return;
					}
					usage?.noteFailure(isQueueReject(opened.result) ? "queued" : opened.result.kind, id);
					const waitedSec = Math.round((Date.now() - waitStartedAt) / 1e3);
					const suffix = waitedSec >= 1 ? `（本地已排队 ${waitedSec} 秒）` : "";
					failStream(res, `${upstreamErrorMessage(opened.result.message, opened.result.status)}${suffix}`);
				} finally {
					pool.release(id);
				}
			} finally {
				heartbeat.stop();
			}
		}
		/**
		* 等待期间的空帧：宿主只看「可解析的流事件」续空闲计时（SSE 注释不算），
		* 空 delta 不产生任何可见文字，但足以让连接活着。
		*/
		function startHeartbeat(model) {
			if (!res.headersSent) res.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				"Connection": "keep-alive",
				"X-Accel-Buffering": "no"
			});
			const beat = () => {
				if (!res.writable || res.writableEnded) return;
				res.write(`data: ${JSON.stringify({
					id: "codearts-queue",
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1e3),
					model,
					choices: [{
						index: 0,
						delta: {},
						finish_reason: null
					}]
				})}\n\n`);
			};
			beat();
			const timer = setInterval(beat, QUEUE_HEARTBEAT_MS);
			timer.unref?.();
			return { stop: () => clearInterval(timer) };
		}
		/** 响应头已经发出之后的失败：只能作为流内错误帧交代，不能再改状态码。 */
		function failStream(response, message, code = "queued") {
			if (!response.writable || response.writableEnded) return;
			response.write(`data: ${JSON.stringify({
				choices: [{
					index: 0,
					delta: { content: "" },
					finish_reason: "stop"
				}],
				error: {
					code,
					message
				}
			})}\n\n`);
			response.end("data: [DONE]\n\n");
		}
	}
	/**
	* 记下一帧里的上游流内错误。判据宽松（帧文本含 "error" 才解析），解析不出来就忽略 ——
	* 诊断不能影响转发。
	*/
	function logInStreamError(frame, model) {
		try {
			const payload = frame.startsWith("data:") ? frame.slice(5).trim() : frame;
			const ev = JSON.parse(payload);
			if (ev.error === void 0) return;
			const code = String(ev.error.code ?? "");
			const message = String(ev.error.message ?? "").slice(0, 200);
			logger?.error(`dsh-codearts: 上游流内报错 model=${model} 错误码 ${code} msg=${message}`);
		} catch {}
	}
	/** 把上游 SSE 按事件边界转发给 DSH，直到流结束或被中止。 */
	async function pipeToResponse(res, stream, signal, attribution, head) {
		if (!res.headersSent) res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			"Connection": "keep-alive",
			"X-Accel-Buffering": "no"
		});
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		if (usage !== void 0 && attribution !== void 0) usage.noteRequest(attribution.accountId, attribution.model);
		let sawDone = false;
		/** 首个真正写出的帧记一次 TTFT；之后不再记。 */
		let firstFrame = true;
		const finish = () => {
			if (!res.writable || res.writableEnded) return;
			res.end(sawDone ? void 0 : "data: [DONE]\n\n");
		};
		try {
			for await (const value of drainFrames(reader, head)) {
				buf += decoder.decode(value, { stream: true });
				let idx;
				while ((idx = buf.indexOf("\n\n")) >= 0) {
					const frame = buf.slice(0, idx);
					buf = buf.slice(idx + 2);
					if (!frame) continue;
					if (frame.trim() === "data: [DONE]") sawDone = true;
					if (frame.includes("\"error\"")) logInStreamError(frame, attribution?.model ?? "");
					if (usage !== void 0 && attribution !== void 0 && frame.includes("\"usage\"")) recordFrameUsage(frame, attribution);
					if (res.writable) {
						if (firstFrame) {
							firstFrame = false;
							if (usage !== void 0 && attribution?.startedAt !== void 0) usage.noteLatency(Date.now() - attribution.startedAt);
						}
						res.write(frame + "\n\n");
					}
				}
			}
			finish();
		} catch (error) {
			if (!signal.aborted) logger?.warn("dsh-codearts: upstream stream failed mid-flight", error);
			finish();
		}
	}
	/** 从一帧 SSE 文本里取 usage 计入账本（解析失败就算了，不能影响转发）。 */
	function recordFrameUsage(frame, attribution) {
		if (usage === void 0) return;
		for (const line of frame.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("data:")) continue;
			const payload = trimmed.slice(5).trim();
			if (payload === "" || payload === "[DONE]") continue;
			try {
				const parsed = JSON.parse(payload);
				if (parsed.usage !== void 0 && parsed.usage !== null) {
					usage.noteUsage(attribution.accountId, attribution.model, parsed.usage);
					recentUsages.push({
						at: Date.now(),
						accountId: attribution.accountId,
						model: attribution.model,
						usage: parsed.usage
					});
					while (recentUsages.length > USAGE_PROBE_LIMIT) recentUsages.shift();
				}
			} catch {}
		}
	}
	return {
		ready,
		baseUrl,
		token: () => SHARED_SECRET,
		close: () => new Promise((resolve, reject) => {
			server.close(() => resolve());
			server.closeAllConnections();
			server.once("error", reject);
		})
	};
}
//#endregion
//#region src/web-status.ts
/** 登录后问身份的超时：它是「顺手做对」，不能拖住登录落库。 */
const IDENTITY_TIMEOUT_MS = 8e3;
/** Route paths (same-origin under the DSH web origin). */
const CODEARTS_STATUS_PATH = "/api/codearts/status";
const CODEARTS_MODELS_PATH = "/api/codearts/models";
const CODEARTS_MODELS_SELECTION_PATH = "/api/codearts/enabled-models";
/**
* POST /api/codearts/context-window — 按模型设置/清除上下文窗口覆盖（issue #9）。
* `{ id, window }`，`window: null` 表示删除覆盖、回到跟随上游。
*/
const CODEARTS_CONTEXT_WINDOW_PATH = "/api/codearts/context-window";
/**
* POST /api/codearts/max-tokens — 按模型设置/清除输出上限覆盖（issue #15）。
* `{ id, tokens }`，`tokens: null` 表示删除覆盖、回到跟随上游。
*/
const CODEARTS_MAX_TOKENS_PATH = "/api/codearts/max-tokens";
/**
* GET/POST /api/codearts/concurrency — 每账号本地并发上限（issue #16）。
* GET 回 `{ value, writable }`；POST 收 `{ value: number }`，改完立即生效。
*/
const CODEARTS_CONCURRENCY_PATH = "/api/codearts/concurrency";
const CODEARTS_TOKEN_PATH = "/api/codearts/token";
const CODEARTS_LOGIN_PATH = "/api/codearts/login";
const CODEARTS_LOGIN_STATUS_PATH = "/api/codearts/login/status";
/** 删除某个账号：DELETE /api/codearts/accounts?id=<accountId> */
const CODEARTS_ACCOUNTS_PATH = "/api/codearts/accounts";
/** POST /api/codearts/claim — 领一次福利中心的每日签到积分（幂等由上游按天去重）。 */
const CODEARTS_CLAIM_PATH = "/api/codearts/claim";
/** POST /api/codearts/refresh-models — 立刻重拉一次模型目录，并清掉「福利今日不可用」标记。 */
const CODEARTS_REFRESH_MODELS_PATH = "/api/codearts/refresh-models";
/**
* POST /api/codearts/test-model — 用最小请求实测某个模型能不能调通。
*
* 存在理由：上游的模型清单会列出调不动的模型（`InferHub.ModelArts.81003.401`），
* 刷新救不了；只有真发一次请求才知道。成功会清掉该模型的「异常」标记。
*/
const CODEARTS_TEST_MODEL_PATH = "/api/codearts/test-model";
/** GET /api/codearts/queue — 上游排队位置（只在等开流期间有值，底部积分条旁边展示）。 */
const CODEARTS_QUEUE_PATH = "/api/codearts/queue";
/**
* GET/POST /api/codearts/dock — 对话底部那一行的显隐开关。
* GET 给当前值与 writable，POST 收 `{credits?, queue?}` 写进 settings。
*/
const CODEARTS_DOCK_PATH = "/api/codearts/dock";
/**
* POST /api/codearts/keeper/stop — 结束常驻守护进程，并把开关**同时**关掉。
*
* 为什么必须在服务端把开关一起关：进程被 kill 之后，「开关开着但没进程」是个自相
* 矛盾的状态。若只杀进程不改开关，用户下次打开 DSH 会看到开关还是开的、PID 却是空
* 的，以为功能坏了；而且插件会按「开关是开的」去重起它 —— 用户刚 kill 掉的东西自己
* 又回来了。所以这两件事必须原子地一起做。
*/
const CODEARTS_KEEPER_STOP_PATH = "/api/codearts/keeper/stop";
/** 最近出站请求的**形状**摘要（只有 role 名与计数，不含内容），排障用。 */
const CODEARTS_DEBUG_PATH = "/api/codearts/debug";
/**
* GET /api/codearts/doctor — 把 CLI `doctor` 的静态体检搬进卡片。
*
* 只做本机可判定的检查（版本、账号、凭证有效期、目录、账本、pi-ai 兼容），
* 不额外打上游 —— 卡片本来就每 60 秒刷一次状态，不该因为点了体检再等超时。
*/
const CODEARTS_DOCTOR_PATH = "/api/codearts/doctor";
/**
* 由完整目录 + 已存 enabled 计算 selection。
* - enabled 为空/未存 => 全部勾选（restricted=false）
* - enabled 为非空列表 => 仅勾选其中的（restricted=true），缺的按未勾选
* 福利模型用 catalog 的 benefit 标记（这里靠 model.benefit 字段，由调用方注入）。
*/
function selectionOf(models, enabled, writable) {
	const allowed = new Set(enabled ?? []);
	const restricted = enabled !== void 0 && enabled.length > 0;
	return {
		choices: models.map((m) => ({
			id: m.id,
			name: m.name,
			benefit: m.benefit,
			blocked: m.blocked,
			ratio: m.ratio,
			supportsImages: m.supportsImages,
			contextWindow: m.contextWindow,
			contextWindowDiscovered: m.contextWindowDiscovered,
			contextWindowOverride: m.contextWindowOverride,
			maxTokens: m.maxTokens,
			maxTokensDiscovered: m.maxTokensDiscovered,
			maxTokensOverride: m.maxTokensOverride,
			...m.error === void 0 ? {} : { error: m.error },
			enabled: restricted ? allowed.has(m.id) : true
		})),
		restricted,
		writable
	};
}
/** 目录 -> 勾选 UI 的选项（福利标记、今日不可用标记与倍率都在这里算）。 */
function choicesOf(deps) {
	const overrides = deps.contextWindowOverrides?.();
	const maxOverrides = deps.maxTokensOverrides?.();
	return deps.models().map((m) => {
		const benefit = isBenefitModel(m.id);
		const ratio = creditRatioLabel(m.ratio, benefit);
		const error = modelUnavailableReason(m.id);
		const override = contextWindowOverrideFor(overrides, m.id);
		const maxOverride = overrideValueFor(maxOverrides, m.id);
		return {
			id: m.id,
			name: m.name,
			benefit,
			blocked: isBenefitBlocked(m.id),
			...ratio === void 0 ? {} : { ratio },
			...m.supportsImages === true ? { supportsImages: true } : {},
			...m.contextWindowKnown === true ? { contextWindow: m.contextWindow } : {},
			...m.contextWindowDiscovered === void 0 ? {} : { contextWindowDiscovered: m.contextWindowDiscovered },
			...override === void 0 ? {} : { contextWindowOverride: override },
			...m.maxTokens > 0 ? { maxTokens: m.maxTokens } : {},
			...m.maxTokensDiscovered === void 0 ? {} : { maxTokensDiscovered: m.maxTokensDiscovered },
			...maxOverride === void 0 ? {} : { maxTokensOverride: maxOverride },
			...error === void 0 ? {} : { error }
		};
	});
}
/**
* 目录 -> 底栏/卡片用的模型徽章。
*
* 倍率在这里就算好（`creditRatioLabel`：福利恒为 `x0.00`），客户端拿到的是可以直接
* 印出来的字符串 —— 底栏那一行要把它作为独立的一段，所以不能只给带尾巴的名字。
*/
function modelBadgesOf(models) {
	return models.map((m) => {
		const ratio = creditRatioLabel(m.ratio, isBenefitModel(m.id));
		return {
			id: m.id,
			name: m.name,
			...ratio === void 0 ? {} : { ratio }
		};
	});
}
/**
* 开关的默认值：没有 settings provider（或老配置没这两个键）时保持原有行为 ——
* 底部两行都显示；侧边栏相反，缺省不开（那一格是所有插件共用的全局座位）。
* `modelDetail` 缺省开（保持老版本的样子），`autoClaim` 缺省关。
*/
const DEFAULT_DOCK_FLAGS = {
	credits: true,
	queue: true,
	sidebar: false,
	settingsEntry: true,
	modelDetail: true,
	autoClaim: false,
	keepAliveDaemon: false,
	queueWait: false
};
/**
* 把逐账号的领取结果汇总成一条：HTTP 层只看 ok，卡片看 results 逐号展示。
* 有一个号失败就算整批 ok=false，但别的号领到的结果照样在 results 里。
*/
function summarizeClaims(results) {
	const failed = results.find((result) => result.state === "failed");
	const claimed = results.filter((result) => result.claimed);
	const messages = [...new Set(results.map((result) => result.message).filter((message) => message !== ""))];
	return {
		ok: results.length > 0 && failed === void 0,
		claimed: claimed.length > 0,
		state: claimed.length > 0 ? "claimed" : failed?.state ?? results[0]?.state ?? "failed",
		amount: claimed.reduce((sum, result) => sum + result.amount, 0),
		message: results.length === 1 ? results[0].message : messages.join("; ").slice(0, 300),
		results
	};
}
function json(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
function loopbackRequest(req) {
	const localAddress = req.socket?.localAddress;
	return hostIsTrusted(req.headers.host, localAddress) && originIsTrusted(req.headers.origin, localAddress);
}
function safeMessage(error) {
	return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}
function readBody(req, limit = 1 << 20) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(/* @__PURE__ */ new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}
/** Build the status document (no token material crosses to the browser). */
/**
* 登录后立刻问一次身份（有超时，失败返回 null）。
*
* 这一步是「尽量做对」而不是必须：拿不到身份也要能把账号存下来，只是会退回
* 「每次登录各自成一条」的旧行为。
*/
async function probeIdentity(token) {
	const credential = {
		token: token.securityToken,
		accessKeyId: token.accessKeyId,
		secretAccessKey: token.secretAccessKey,
		securityToken: token.securityToken
	};
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), IDENTITY_TIMEOUT_MS);
	timer.unref?.();
	try {
		return await fetchCallerIdentity(credential, controller.signal);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}
/**
* 落一次 OAuth 登录的凭证。
*
* 不带 `targetId` 是「添加账号」：同一账号更新，别的账号新增。
*
* 带 `targetId` 是「重新登录这个账号」：凭证写回原条目（保留 id、展示顺序和
* 备注），而不是又长出一条 —— 以前卡片上只有「删除」，用户遇到凭证过期只能
* 先把账号删掉再加回来，顺序和备注都丢。
*
* 上游只在 `fetchCallerIdentity` 成功时才给稳定 `userId`，拿不到身份就判断不了
* 「是不是同一个人」。此时按用户意图替换（他点的就是这个账号的重登），并沿用
* 旧条目的身份字段；只有两边 `userId` 都非空且不同，才判为登了另一个账号，
* 退回「新增」，原账号原样不动。
*/
async function settleLogin(deps, token, targetId) {
	const identity = await probeIdentity(token);
	const target = targetId === void 0 ? void 0 : await deps.store.credential(targetId);
	if (targetId !== void 0 && target !== void 0) {
		const known = typeof target.userId === "string" && target.userId !== "";
		if (!(identity !== null && known && target.userId !== identity.userId)) {
			const cred = credentialFromOAuth(token, target.label);
			cred.userId = cred.userId || target.userId;
			cred.userName = cred.userName || target.userName;
			cred.domainId = cred.domainId || target.domainId;
			const id = await deps.store.upsert(cred, targetId);
			deps.reviveAccount?.(id);
			if (identity !== null && identity.userId !== "") {
				if (identity.userId !== id) await deps.store.adoptIdentity(id, identity);
				deps.reviveAccount?.(identity.userId);
				return {
					id: identity.userId,
					replaced: true,
					conflict: false
				};
			}
			return {
				id,
				replaced: true,
				conflict: false
			};
		}
	}
	const id = await deps.store.upsertFromOAuth(token, void 0, identity ?? void 0);
	if (identity !== null && id !== identity.userId) await deps.store.adoptIdentity(id, identity);
	deps.reviveAccount?.(id);
	if (identity !== null && identity.userId !== id) deps.reviveAccount?.(identity.userId);
	return {
		id: identity?.userId ?? id,
		replaced: false,
		conflict: target !== void 0
	};
}
/** 账号还能用吗（没被标 stale、也没过期）。 */
function accountUsable(summary) {
	if (summary.stale) return false;
	if (typeof summary.expiration !== "string") return true;
	const at = Date.parse(summary.expiration);
	return !Number.isFinite(at) || at > Date.now();
}
/** 池状态 -> 卡片能直接渲染的槽位信息。 */
function slotsOf(deps) {
	const runtime = deps.pool?.() ?? [];
	const now = Date.now();
	return runtime.map((account) => {
		const state = account.disabled ? "disabled" : now < account.coolUntil ? "cooling" : now < account.cappedUntil ? "capped" : "ok";
		const detail = state === "capped" ? `upstream session cap hit; avoiding it for ~${Math.ceil((account.cappedUntil - now) / 1e3)}s` : state === "cooling" ? `cooling down for ~${Math.ceil((account.coolUntil - now) / 1e3)}s` : state === "disabled" ? account.lastError ?? "disabled" : void 0;
		return {
			id: account.id,
			active: account.activeConcurrent,
			max: account.maxConcurrent,
			state,
			...detail === void 0 ? {} : { detail }
		};
	});
}
/** 用量账本 -> 卡片文档；没有账本（未注入）时给一份空壳，卡片就不会瞎显示。 */
function usageOf(deps) {
	const snapshot = deps.usage?.();
	const noTotals = {
		requests: 0,
		promptTokens: 0,
		completionTokens: 0,
		totalTokens: 0,
		cachedTokens: 0,
		reasoningTokens: 0
	};
	return {
		today: snapshot?.today ?? noTotals,
		allTime: snapshot?.allTime ?? noTotals,
		last30: snapshot?.last30 ?? noTotals,
		byModelToday: snapshot?.byModelToday ?? [],
		byAccountToday: snapshot?.byAccountToday ?? {},
		days: snapshot?.days ?? 0,
		recentDays: snapshot?.recentDays ?? [],
		todayByHour: snapshot?.todayByHour ?? [],
		failuresToday: snapshot?.failuresToday ?? {
			total: 0,
			byKind: {}
		},
		failuresByAccountToday: snapshot?.failuresByAccountToday ?? {},
		latencyToday: snapshot?.latencyToday ?? {
			samples: 0,
			overflow: false
		},
		...snapshot?.lastAt === void 0 ? {} : { lastAt: snapshot.lastAt },
		slots: slotsOf(deps)
	};
}
/**
* 积分区块。
*
* 积分是「锦上添花」：拉不到也绝不能把状态接口本身拖垮，所以失败一律降级成
* `creditsError` 交给卡片显示原因（超时由注入方在自己的闭包里保证）。
*
* `force` 是给对话底部弹层那个「刷新积分」按钮用的：不强制的话它会命中 60 秒缓存，
* 按钮点了数字不动 —— 那还不如不给这个按钮。
*/
async function creditsOf(deps, force) {
	const load = force ? deps.refreshCredits ?? deps.credits : deps.credits;
	if (load === void 0) return {};
	try {
		const entries = await load();
		const primary = entries.find((entry) => entry.credits !== void 0) ?? entries[0];
		return {
			...primary?.credits === void 0 ? {} : { credits: primary.credits },
			...primary?.credits === void 0 && primary?.creditsError !== void 0 ? { creditsError: primary.creditsError } : {},
			...entries.length === 0 ? {} : { creditsByAccount: entries }
		};
	} catch (error) {
		return { creditsError: safeMessage(error) };
	}
}
async function buildStatus(deps, force = false) {
	const models = modelBadgesOf(deps.models());
	const accounts = await deps.store.list();
	const cred = await deps.store.current();
	const usage = usageOf(deps);
	const dock = deps.dock === void 0 ? {} : { dock: deps.dock() };
	const keeperView = deps.keeper === void 0 ? {} : { keeper: await deps.keeper() };
	const piAi = await probePiAiCompat();
	const compat = piAi === void 0 ? {} : { piAiError: piAi };
	if (accounts.length === 0 || cred === void 0) return {
		status: "signed-out",
		models,
		accounts,
		usage,
		...dock,
		...keeperView,
		...compat
	};
	const usable = accounts.some(accountUsable);
	const identity = {
		...cred.label === void 0 ? {} : { label: cred.label },
		...cred.storedAt === void 0 ? {} : { storedAt: cred.storedAt },
		models,
		accounts,
		usage,
		...dock,
		...keeperView
	};
	if (!usable) return {
		status: "expired",
		...identity,
		...compat
	};
	return {
		status: "signed-in",
		...identity,
		...compat,
		...await creditsOf(deps, force)
	};
}
/** GET /api/codearts/status */
function statusHandler(deps) {
	return async (req, res) => {
		if (req.method !== "GET") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		try {
			json(res, 200, await buildStatus(deps, new URL(req.url ?? "", "http://localhost").searchParams.get("force") === "1"));
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/**
* 本机体检：与 CLI 的 `doctor` 同一份判据，但只做不联网的检查。
*
* 这里的每一项都能在 1ms 内判定；需要网络的（凭证能不能续期、上游目录是否正常）
* 已经在 /status 与 /refresh-models 里体现，重复做只会让「体检」按钮转圈。
*/
async function doctorReport(deps) {
	const accounts = await deps.store.list();
	const models = deps.models();
	const checks = [];
	const hints = /* @__PURE__ */ new Set();
	checks.push({
		id: "runtime",
		ok: true,
		detail: `dsh-codearts ${CODEARTS_VERSION} · node ${process.version} · ${process.platform}`
	});
	checks.push({
		id: "accounts",
		ok: accounts.length > 0,
		detail: `${accounts.length}`
	});
	if (accounts.length === 0) hints.add("no-account");
	for (const account of accounts) {
		const problems = [];
		if (account.stale) problems.push("stale");
		if (!account.signable) problems.push("no-key");
		if (account.expiration !== void 0) {
			const expiresAt = Date.parse(account.expiration);
			if (!Number.isNaN(expiresAt) && expiresAt <= Date.now()) problems.push("expired");
		}
		checks.push({
			id: `account:${account.id}`,
			ok: problems.length === 0,
			detail: problems.length > 0 ? problems.join(",") : account.label ?? account.userName ?? account.expiration ?? "ok"
		});
		for (const problem of problems) hints.add(`account-${problem}`);
	}
	checks.push({
		id: "models",
		ok: models.length > 0,
		detail: `${models.length}`
	});
	if (models.length === 0) hints.add("empty-catalog");
	const provider = deps.providerStatus?.();
	if (provider !== void 0) {
		checks.push({
			id: "provider",
			ok: provider.registered,
			detail: provider.registered ? `registered (stage=${provider.stage})` : `not registered (stage=${provider.stage}${provider.error === void 0 ? "" : `; ${provider.error}`})`
		});
		if (!provider.registered) hints.add("provider-not-registered");
	}
	checks.push({
		id: "usage",
		ok: deps.usage !== void 0,
		detail: deps.usage === void 0 ? "tracker not wired" : "local ledger"
	});
	if (deps.usage === void 0) hints.add("usage-missing");
	if (process.env.DSH_HOME === void 0) hints.add("dsh-home-missing");
	const piAi = await probePiAiCompat();
	checks.push({
		id: "pi-ai",
		ok: piAi === void 0,
		...piAi === void 0 ? {} : { detail: piAi }
	});
	if (piAi !== void 0) hints.add("pi-ai");
	return {
		ok: checks.every((check) => check.ok),
		version: CODEARTS_VERSION,
		node: process.version,
		checks,
		hints: [...hints]
	};
}
/** GET /api/codearts/doctor */
function doctorHandler(deps) {
	return async (req, res) => {
		if (req.method !== "GET") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		try {
			json(res, 200, await doctorReport(deps));
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/**
* GET/POST /api/codearts/dock — 对话底部那一行的显隐开关读写。
*
* 和 enabled-models 同一套规矩：GET 给当前值 + writable，POST 只收布尔、
* 没接 settings provider 时回 403 让卡片把勾选框置灰。
*/
function dockHandler(deps) {
	return async (req, res) => {
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		const current = deps.dock?.() ?? DEFAULT_DOCK_FLAGS;
		if (req.method === "GET") {
			json(res, 200, {
				dock: current,
				writable: deps.setDock !== void 0
			});
			return;
		}
		if (req.method === "POST") {
			if (deps.setDock === void 0) {
				json(res, 403, { error: "dock-not-writable" });
				return;
			}
			const type = req.headers["content-type"];
			if (typeof type !== "string" || !type.trim().toLowerCase().startsWith("application/json")) {
				json(res, 415, { error: "content-type must be application/json" });
				return;
			}
			try {
				const body = JSON.parse(await readBody(req));
				const touched = [
					"credits",
					"queue",
					"sidebar",
					"settingsEntry",
					"modelDetail",
					"autoClaim",
					"keepAliveDaemon",
					"queueWait"
				].filter((key) => body[key] !== void 0);
				if (touched.length === 0 || touched.some((key) => typeof body[key] !== "boolean")) {
					json(res, 400, { error: "expected {\"credits\"?: boolean, \"queue\"?: boolean, \"sidebar\"?: boolean, \"settingsEntry\"?: boolean, \"modelDetail\"?: boolean, \"autoClaim\"?: boolean, \"keepAliveDaemon\"?: boolean, \"queueWait\"?: boolean}" });
					return;
				}
				if (!await deps.setDock(Object.fromEntries(touched.map((key) => [key, body[key]])))) {
					json(res, 403, { error: "dock-not-writable" });
					return;
				}
				json(res, 200, {
					dock: deps.dock?.() ?? DEFAULT_DOCK_FLAGS,
					writable: true
				});
			} catch (error) {
				json(res, 500, { error: safeMessage(error) });
			}
			return;
		}
		json(res, 405, { error: "method not allowed" });
	};
}
/**
* POST /api/codearts/keeper/stop — 结束守护进程，并把开关一起关掉。
*
* 顺序不能反：先杀进程、再写开关。反过来的话，写开关的那一瞬间如果正好触发了插件的
* 重排（`armKeepAliveDaemon`），它会按「开关是开的」再起一个 —— 用户点一次结束，
* 结果又冒出来一个新 pid。杀完再写，重排看到的是 false，自然什么都不做。
*/
function keeperStopHandler(deps) {
	return async (req, res) => {
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		if (req.method !== "POST") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (deps.stopKeeper === void 0) {
			json(res, 503, { error: "keeper-control-unavailable" });
			return;
		}
		try {
			const outcome = await deps.stopKeeper();
			const writable = deps.setDock === void 0 ? false : await deps.setDock({ keepAliveDaemon: false }).catch(() => false);
			json(res, outcome.ok ? 200 : 500, {
				ok: outcome.ok,
				...outcome.pid === void 0 ? {} : { pid: outcome.pid },
				...outcome.reason === void 0 ? {} : { reason: outcome.reason },
				writable,
				dock: deps.dock?.() ?? DEFAULT_DOCK_FLAGS
			});
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/** GET /api/codearts/models — currently offered model ids (honours allowlist). */
function modelsHandler(deps) {
	return async (req, res) => {
		if (req.method !== "GET") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		json(res, 200, { models: modelBadgesOf(filterEnabledModels(deps.models(), deps.enabledModels?.())) });
	};
}
/**
* GET/POST /api/codearts/enabled-models — 模型勾选的读写。
* GET 返回 selection（choices + restricted + writable）；POST 接收 {enabledModels}
* 写入 settings（全选时传空数组表示"全部"）。与 codebuddy 的 /plugins/<id>/enabled-models 对齐。
*/
function modelsSelectionHandler(deps) {
	return async (req, res) => {
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		if (req.method === "GET") {
			const all = choicesOf(deps);
			const writable = deps.setEnabledModels !== void 0;
			json(res, 200, { selection: selectionOf(all, deps.enabledModels?.(), writable) });
			return;
		}
		if (req.method === "POST") {
			if (!deps.setEnabledModels) {
				json(res, 403, { error: "selection-not-writable" });
				return;
			}
			const type = req.headers["content-type"];
			if (typeof type !== "string" || !type.trim().toLowerCase().startsWith("application/json")) {
				json(res, 415, { error: "content-type must be application/json" });
				return;
			}
			try {
				const body = JSON.parse(await readBody(req));
				if (!Array.isArray(body.enabledModels) || !body.enabledModels.every((x) => typeof x === "string")) {
					json(res, 400, { error: "expected {\"enabledModels\": string[]}" });
					return;
				}
				if (!await deps.setEnabledModels(body.enabledModels)) {
					json(res, 403, { error: "selection-not-writable" });
					return;
				}
				json(res, 200, { selection: selectionOf(choicesOf(deps), deps.enabledModels?.(), true) });
			} catch (error) {
				json(res, 500, { error: safeMessage(error) });
			}
			return;
		}
		json(res, 405, { error: "method not allowed" });
	};
}
/**
* POST /api/codearts/context-window { id, window } — 按模型覆盖上下文窗口。
*
* 存在的理由（issue #9）：目录给的是上游标称窗口，免费档实际能装下的往往差一半，
* 而超限时上游只回一句「参数非法」、不指名参数。`window: null` 删除覆盖、回到跟随上游。
*/
function contextWindowHandler(deps) {
	return async (req, res) => {
		if (req.method !== "POST") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		if (deps.setContextWindowOverride === void 0) {
			json(res, 403, { error: "context-window-not-writable" });
			return;
		}
		const type = req.headers["content-type"];
		if (typeof type !== "string" || !type.trim().toLowerCase().startsWith("application/json")) {
			json(res, 415, { error: "content-type must be application/json" });
			return;
		}
		try {
			const body = JSON.parse(await readBody(req));
			const id = typeof body.id === "string" ? body.id.trim() : "";
			if (id === "") {
				json(res, 400, { error: "expected {\"id\": string, \"window\": number|null}" });
				return;
			}
			let window = null;
			if (body.window !== null && body.window !== void 0) {
				if (typeof body.window !== "number" || !Number.isFinite(body.window) || body.window <= 0) {
					json(res, 400, { error: "window must be a positive number or null" });
					return;
				}
				window = Math.floor(body.window);
			}
			if (!await deps.setContextWindowOverride(id, window)) {
				json(res, 403, { error: "context-window-not-writable" });
				return;
			}
			json(res, 200, { selection: selectionOf(choicesOf(deps), deps.enabledModels?.(), true) });
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/**
* POST /api/codearts/max-tokens { id, tokens } — 按模型覆盖输出上限（issue #15）。
*
* 存在的理由：企业自定义模型实测能到 128K，而插件全局天花板是 65536（对福利模型
* 实测的保守值），两道 `min` 把覆盖值压回去，手动设置就没意义。`tokens: null`
* 删除覆盖、回到跟随上游（目录声明值）。
*/
function maxTokensHandler(deps) {
	return async (req, res) => {
		if (req.method !== "POST") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		if (deps.setMaxTokensOverride === void 0) {
			json(res, 403, { error: "max-tokens-not-writable" });
			return;
		}
		const type = req.headers["content-type"];
		if (typeof type !== "string" || !type.trim().toLowerCase().startsWith("application/json")) {
			json(res, 415, { error: "content-type must be application/json" });
			return;
		}
		try {
			const body = JSON.parse(await readBody(req));
			const id = typeof body.id === "string" ? body.id.trim() : "";
			if (id === "") {
				json(res, 400, { error: "expected {\"id\": string, \"tokens\": number|null}" });
				return;
			}
			let tokens = null;
			if (body.tokens !== null && body.tokens !== void 0) {
				if (typeof body.tokens !== "number" || !Number.isFinite(body.tokens) || body.tokens <= 0) {
					json(res, 400, { error: "tokens must be a positive number or null" });
					return;
				}
				tokens = Math.floor(body.tokens);
			}
			if (!await deps.setMaxTokensOverride(id, tokens)) {
				json(res, 403, { error: "max-tokens-not-writable" });
				return;
			}
			json(res, 200, { selection: selectionOf(choicesOf(deps), deps.enabledModels?.(), true) });
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/**
* GET/POST /api/codearts/concurrency — 每个账号各自的并发上限（issue #16）。
*
* 上游会话槽位按账号算（个人 3 / 企业 5），所以上限也按账号设：`caps` 里的号用自己的，
* 其余用 `default`。POST 只收 `{ id, value }`，`value: null` = 删掉覆盖、回到默认。
* 真正的钳制与热更新在 `index.ts`（池逐账号改上限并唤醒等槽请求）。
*/
function concurrencyHandler(deps) {
	const snapshot = () => deps.concurrency?.() ?? {
		default: 2,
		caps: {}
	};
	return async (req, res) => {
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		if (req.method === "GET") {
			const current = snapshot();
			json(res, 200, {
				default: current.default,
				caps: current.caps,
				writable: deps.setAccountConcurrency !== void 0
			});
			return;
		}
		if (req.method === "POST") {
			if (deps.setAccountConcurrency === void 0) {
				json(res, 403, { error: "concurrency-not-writable" });
				return;
			}
			const type = req.headers["content-type"];
			if (typeof type !== "string" || !type.trim().toLowerCase().startsWith("application/json")) {
				json(res, 415, { error: "content-type must be application/json" });
				return;
			}
			try {
				const body = JSON.parse(await readBody(req));
				const id = typeof body.id === "string" ? body.id.trim() : "";
				if (id === "") {
					json(res, 400, { error: "expected {\"id\": string, \"value\": number|null}" });
					return;
				}
				let value = null;
				if (body.value !== null && body.value !== void 0) {
					if (typeof body.value !== "number" || !Number.isInteger(body.value) || body.value < 1 || body.value > 16) {
						json(res, 400, { error: "value must be an integer between 1 and 16, or null" });
						return;
					}
					value = body.value;
				}
				if (!await deps.setAccountConcurrency(id, value)) {
					json(res, 403, { error: "concurrency-not-writable" });
					return;
				}
				const current = snapshot();
				json(res, 200, {
					default: current.default,
					caps: current.caps,
					writable: true
				});
			} catch (error) {
				json(res, 500, { error: safeMessage(error) });
			}
			return;
		}
		json(res, 405, { error: "method not allowed" });
	};
}
/** POST /api/codearts/token { token, label? } — store a pasted token. */
function tokenPostHandler(deps) {
	return async (req, res) => {
		if (req.method !== "POST") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		const type = req.headers["content-type"];
		if (typeof type !== "string" || !type.trim().toLowerCase().startsWith("application/json")) {
			json(res, 415, { error: "content-type must be application/json" });
			return;
		}
		try {
			const body = JSON.parse(await readBody(req));
			const token = typeof body?.token === "string" ? body.token.trim() : "";
			if (token === "") {
				json(res, 400, { error: "expected {\"token\": string}" });
				return;
			}
			const label = typeof body?.label === "string" && body.label.trim() !== "" ? body.label.trim() : void 0;
			await deps.store.set(token, label);
			deps.reviveAccount?.(MANUAL_ACCOUNT_ID);
			json(res, 200, await buildStatus(deps));
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/** DELETE /api/codearts/token — forget the stored token. */
function tokenDeleteHandler(deps) {
	return async (req, res) => {
		if (req.method !== "DELETE") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		try {
			await deps.store.clear();
			json(res, 200, await buildStatus(deps));
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/**
* DELETE /api/codearts/accounts?id=<accountId> — 删掉一个账号。
* POST /api/codearts/accounts — 改账号标记：`{ id, paused?, pinned? }`。
*
* id 必须显式给：多账号下「删掉当前那个」是歧义的。改状态的路由，所以和
* /token 一样走 Host + Origin 双校验。
*/
function accountsHandler(deps) {
	return async (req, res) => {
		if (req.method !== "DELETE" && req.method !== "POST") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		const url = new URL(req.url ?? "", "http://localhost");
		try {
			if (req.method === "POST") {
				const type = req.headers["content-type"];
				if (typeof type !== "string" || !type.trim().toLowerCase().startsWith("application/json")) {
					json(res, 415, { error: "content-type must be application/json" });
					return;
				}
				const body = JSON.parse(await readBody(req));
				const id = typeof body.id === "string" ? body.id.trim() : "";
				if (id === "") {
					json(res, 400, { error: "expected {\"id\": string}" });
					return;
				}
				let changed = false;
				if (typeof body.paused === "boolean") {
					if (!await deps.store.setPaused(id, body.paused)) {
						json(res, 404, { error: "unknown account" });
						return;
					}
					changed = true;
				}
				if (typeof body.pinned === "boolean") {
					if (!await deps.store.setPinned(id, body.pinned)) {
						json(res, 404, { error: "unknown account" });
						return;
					}
					changed = true;
				}
				if (!changed) {
					json(res, 400, { error: "expected paused and/or pinned boolean" });
					return;
				}
				json(res, 200, await buildStatus(deps));
				return;
			}
			const id = (url.searchParams.get("id") ?? "").trim();
			if (id === "") {
				json(res, 400, { error: "expected ?id=<accountId>" });
				return;
			}
			await deps.store.remove(id);
			json(res, 200, await buildStatus(deps));
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/** POST /api/codearts/claim — 领一次每日签到积分；未领到也回 200（看 claimed/state）。 */
function claimHandler(deps) {
	return async (req, res) => {
		if (req.method !== "POST") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (deps.claim === void 0) {
			json(res, 404, { error: "claim not available" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		let accountId;
		const type = req.headers["content-type"];
		if (typeof type === "string" && type.trim().toLowerCase().startsWith("application/json")) try {
			const body = JSON.parse(await readBody(req));
			if (typeof body?.id === "string" && body.id.trim() !== "") accountId = body.id.trim();
		} catch {
			json(res, 400, { error: "expected {\"id\"?: string}" });
			return;
		}
		try {
			const result = await deps.claim(accountId);
			json(res, result.ok ? 200 : 500, result);
		} catch (error) {
			json(res, 500, {
				ok: false,
				claimed: false,
				state: "failed",
				amount: 0,
				message: safeMessage(error)
			});
		}
	};
}
/**
* POST /api/codearts/refresh-models — 立刻重拉目录，并清掉「福利今日不可用」标记。
*
* 清标记放在拉目录**之前**：福利回来时这是唯一的自救出口，不能让用户等到明天。
* 代价是「今天确实领完了」的那种缺失也会被一并清掉，再点一次就重新记上。
*/
function refreshModelsHandler(deps) {
	return async (req, res) => {
		if (req.method !== "POST") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		if (deps.refreshModels === void 0) {
			json(res, 404, { error: "refresh not available" });
			return;
		}
		try {
			clearBenefitBlocked();
			const counted = await deps.refreshModels();
			const selection = selectionOf(choicesOf(deps), deps.enabledModels?.(), deps.setEnabledModels !== void 0);
			json(res, 200, {
				ok: true,
				...counted,
				selection
			});
		} catch (error) {
			json(res, 500, {
				ok: false,
				message: safeMessage(error)
			});
		}
	};
}
/**
* 逐账号发一次最小聊天，验证模型**真的能调用**（清单里有 ≠ 能调）。
*
* 只发一句 ping、max_tokens 16：目的是让上游过一遍权限与路由检查，不是拿内容。
* 必须逐账号试 —— 池里的正常请求也是这么轮的；只测第一个号会把「这个号没权限」
* 误报成「模型不可用」。
*/
async function probeModel(deps, id, signal) {
	const ids = await deps.store.ids();
	if (ids.length === 0) return {
		ok: false,
		message: "没有已登录的账号，请先在设置卡片登录。"
	};
	const raw = JSON.stringify({
		model: id,
		stream: true,
		max_tokens: 16,
		messages: [{
			role: "user",
			content: "ping"
		}]
	});
	let last = "没有可用的账号";
	for (const accountId of ids.slice(0, 3)) {
		if (signal.aborted) break;
		const credential = await deps.store.resolve(accountId);
		if (credential === void 0) {
			last = "凭据不可用，请重新登录";
			continue;
		}
		const result = await chatStream(credential, prepareChatBody(raw), signal);
		if (!result.ok) {
			last = upstreamErrorMessage(result.message, result.status);
			if (result.kind === "iam_stale") await deps.store.forceRefresh(accountId, credential.token).catch(() => void 0);
			continue;
		}
		const reader = result.stream.getReader();
		try {
			for (let frame = 0; frame < 6; frame += 1) {
				const next = await reader.read();
				if (next.done) return {
					ok: true,
					message: "上游已响应",
					accountId
				};
				const text = new TextDecoder().decode(next.value);
				const error = firstFrameError(text);
				if (error !== void 0) {
					const detail = `${error.code}: ${error.message}`.replace(/^: /, "");
					if (isModelNotAccessible(detail)) markModelUnavailable(id, modelUnavailableReasonText(detail));
					return {
						ok: false,
						message: upstreamErrorMessage(detail),
						accountId
					};
				}
				if (text.includes("\"choices\"")) return {
					ok: true,
					message: "上游正常响应",
					accountId
				};
			}
			return {
				ok: true,
				message: "上游已开流",
				accountId
			};
		} finally {
			await reader.cancel().catch(() => void 0);
		}
	}
	return {
		ok: false,
		message: last
	};
}
/**
* POST /api/codearts/test-model — 实测一个模型现在能不能调用。
*
* 成功会清掉它的「异常」标记（测试就是重新验证一次）；`81003.401` 会重新记上。
* 失败也可能只是撞了并发上限/限流，所以除模型级错误外不动标记。
*/
function testModelHandler(deps) {
	return async (req, res) => {
		if (req.method !== "POST") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		let id = "";
		try {
			const body = JSON.parse(await readBody(req));
			if (typeof body.id === "string") id = body.id.trim();
		} catch {
			json(res, 400, { error: "expected {\"id\": string}" });
			return;
		}
		if (id === "") {
			json(res, 400, { error: "expected {\"id\": string}" });
			return;
		}
		if (!deps.models().some((model) => model.id === id)) {
			json(res, 404, { error: `unknown model: ${id}` });
			return;
		}
		const started = Date.now();
		try {
			const result = await probeModel(deps, id, AbortSignal.timeout(45e3));
			if (result.ok) forgetModelUnavailable(id);
			json(res, 200, {
				...result,
				ms: Date.now() - started
			});
		} catch (error) {
			json(res, 200, {
				ok: false,
				message: safeMessage(error),
				ms: Date.now() - started
			});
		}
	};
}
/** GET /api/codearts/queue — 排队位置快照（无跟踪器/无排队时给空数组）。 */
function queueHandler(deps) {
	return async (req, res) => {
		if (req.method !== "GET") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		json(res, 200, { queue: deps.queue?.() ?? [] });
	};
}
/** GET /api/codearts/debug — 最近出站请求的形状摘要（只有 role 名与计数）。 */
function debugHandler(deps) {
	return async (req, res) => {
		if (req.method !== "GET") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		json(res, 200, {
			requests: deps.recentRequests?.() ?? [],
			usages: deps.recentUsages?.() ?? []
		});
	};
}
/** Mount the status / models / token routes. */
function registerCodeArtsStatusRoute(ctx, deps) {
	ctx.effect(() => {
		const activeLogins = /* @__PURE__ */ new Map();
		/** 已结束登录的终态，供迟到的轮询读取。被读一次即删。 */
		const recentLogins = /* @__PURE__ */ new Map();
		/** 本次登录是「重新登录」时，授权 URL → 目标账号 id。终态落库后即删。 */
		const reloginTargets = /* @__PURE__ */ new Map();
		const disposeStatus = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_STATUS_PATH,
			handler: statusHandler(deps)
		});
		const disposeModels = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_MODELS_PATH,
			handler: modelsHandler(deps)
		});
		const disposeModelsSelection = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_MODELS_SELECTION_PATH,
			handler: modelsSelectionHandler(deps)
		});
		const disposeContextWindow = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_CONTEXT_WINDOW_PATH,
			handler: contextWindowHandler(deps)
		});
		const disposeMaxTokens = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_MAX_TOKENS_PATH,
			handler: maxTokensHandler(deps)
		});
		const disposeConcurrency = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_CONCURRENCY_PATH,
			handler: concurrencyHandler(deps)
		});
		const disposeToken = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_TOKEN_PATH,
			handler: tokenHandler(deps)
		});
		const disposeLoginStart = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_LOGIN_PATH,
			handler: loginStartHandler(deps, activeLogins, recentLogins, reloginTargets)
		});
		const disposeLoginStatus = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_LOGIN_STATUS_PATH,
			handler: loginPollHandler(deps, activeLogins, recentLogins)
		});
		const disposeAccounts = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_ACCOUNTS_PATH,
			handler: accountsHandler(deps)
		});
		const disposeClaim = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_CLAIM_PATH,
			handler: claimHandler(deps)
		});
		const disposeRefresh = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_REFRESH_MODELS_PATH,
			handler: refreshModelsHandler(deps)
		});
		const disposeTestModel = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_TEST_MODEL_PATH,
			handler: testModelHandler(deps)
		});
		const disposeQueue = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_QUEUE_PATH,
			handler: queueHandler(deps)
		});
		const disposeDock = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_DOCK_PATH,
			handler: dockHandler(deps)
		});
		const disposeKeeperStop = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_KEEPER_STOP_PATH,
			handler: keeperStopHandler(deps)
		});
		const disposeDebug = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_DEBUG_PATH,
			handler: debugHandler(deps)
		});
		const disposeDoctor = ctx.webServer.register({
			kind: "exact",
			path: CODEARTS_DOCTOR_PATH,
			handler: doctorHandler(deps)
		});
		return () => {
			disposeStatus();
			disposeModels();
			disposeModelsSelection();
			disposeContextWindow();
			disposeMaxTokens();
			disposeConcurrency();
			disposeToken();
			disposeLoginStart();
			disposeLoginStatus();
			disposeAccounts();
			disposeClaim();
			disposeRefresh();
			disposeTestModel();
			disposeQueue();
			disposeDock();
			disposeKeeperStop();
			disposeDebug();
			disposeDoctor();
			for (const s of activeLogins.values()) s.close();
			activeLogins.clear();
			reloginTargets.clear();
		};
	}, "dsh-codearts: Web status route");
}
/** /api/codearts/token — 一个席位按方法分派（POST 写入，DELETE 清除）。 */
function tokenHandler(deps) {
	const post = tokenPostHandler(deps);
	const remove = tokenDeleteHandler(deps);
	return (req, res) => req.method === "DELETE" ? remove(req, res) : post(req, res);
}
/** 记一次登录终态；超出容量就丢最旧的，别让这个表无限长。 */
function recordLoginOutcome(recent, url, outcome) {
	if (recent.size >= 20 && !recent.has(url)) {
		const oldest = recent.keys().next().value;
		if (oldest !== void 0) recent.delete(oldest);
	}
	recent.set(url, outcome);
}
/**
* POST /api/codearts/login — 启动本地 OAuth 回调，返回授权 URL。
*
* `?account=<id>` 表示「重新登录这个账号」（见 settleLogin）；省略就是添加账号。
*/
function loginStartHandler(deps, active, recent, targets) {
	return async (req, res) => {
		if (req.method !== "POST") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		const targetId = (new URL(req.url ?? "", "http://localhost").searchParams.get("account") ?? "").trim();
		try {
			const session = await startLogin();
			active.set(session.url, session);
			if (targetId !== "") targets.set(session.url, targetId);
			session.promise.then(async (token) => {
				active.delete(session.url);
				const reloginId = targets.get(session.url);
				targets.delete(session.url);
				try {
					const result = await settleLogin(deps, token, reloginId);
					recordLoginOutcome(recent, session.url, {
						status: "done",
						...result
					});
				} catch {
					recordLoginOutcome(recent, session.url, { status: "error" });
				}
			}, () => {
				active.delete(session.url);
				targets.delete(session.url);
				recordLoginOutcome(recent, session.url, { status: "error" });
			});
			const timer = setTimeout(() => {
				session.close();
				targets.delete(session.url);
				if (active.delete(session.url)) recordLoginOutcome(recent, session.url, { status: "error" });
			}, 3e5);
			session.promise.finally(() => clearTimeout(timer)).catch(() => {});
			json(res, 200, {
				url: session.url,
				port: session.port
			});
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/** GET /api/codearts/login/status — 轮询登录结果。 */
function loginPollHandler(_deps, active, recent) {
	return async (req, res) => {
		if (req.method !== "GET") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		const key = new URL(req.url ?? "", "http://localhost").searchParams.get("url") ?? "";
		if (active.has(key)) {
			json(res, 200, { status: "pending" });
			return;
		}
		const outcome = recent.get(key);
		if (outcome !== void 0) {
			recent.delete(key);
			json(res, 200, { ...outcome });
			return;
		}
		json(res, 200, { status: "idle" });
	};
}
//#endregion
//#region src/settings-compat.ts
const compatModule = settingsModule;
function plainSettingsSchema(schema) {
	const clone = structuredClone(schema.toJSON());
	for (const node of Object.values(clone.refs ?? {})) if (node !== null && typeof node === "object" && node.meta !== void 0) delete node.meta.volatile;
	return z(clone);
}
function entryNamespaceOf(ctx) {
	const compat = ctx;
	const entry = compat.fiber?.entry;
	const candidates = [
		entry?.options?.id,
		entry?.id,
		compat.loader?.locate?.(compat.fiber)
	];
	for (const candidate of candidates) if (typeof candidate === "string" && candidate !== "") return candidate;
}
/**
* 从 settings 的某个 dict 字段里删键，并可顺带写入一个键（issue #17）。
*
* `update` 是**深合并**：传一份「过滤掉目标键的整表」删不掉那个键 —— 它还留在
* `cordis.patch.yml` 里，重启后覆盖照常生效，用户以为清了其实没清。真正能删键的是
* `mutate` + `unset`。老宿主没有这个方法时退回 `update`：只能设新值、删不掉，
* 与 1.4.8 行为相同，至少设置路径不炸。
*/
async function writeSettingsDictKey(settings, ns, field, remove, put) {
	if (settings.mutate !== void 0) {
		const ops = remove.map((key) => ({
			op: "unset",
			path: [field, key]
		}));
		if (put !== void 0) ops.push({
			op: "set",
			path: [field, put.key],
			value: put.value
		});
		if (ops.length > 0) await settings.mutate(ns, ops);
		return;
	}
	if (put !== void 0) await settings.update(ns, { [field]: { [put.key]: put.value } });
}
function resolveSettingsNamespaceCompat(ctx, provider, fallback) {
	if (compatModule.installSettingsSection !== void 0) return fallback;
	const candidate = provider;
	if (candidate.installSection !== void 0) return fallback;
	if (candidate.configure !== void 0) return entryNamespaceOf(ctx) ?? fallback;
	return fallback;
}
function installSettingsSectionCompat(ctx, ns, schema, entry, hooks) {
	const legacyInstaller = compatModule.installSettingsSection;
	if (legacyInstaller !== void 0) {
		legacyInstaller(ctx, ns, plainSettingsSchema(schema), entry, hooks);
		return;
	}
	ctx.inject(["settings"], (sctx) => {
		const provider = sctx.get("settings");
		if (provider === void 0) return;
		if (provider.installSection !== void 0) {
			provider.installSection(ctx, ns, plainSettingsSchema(schema), entry, hooks);
			return;
		}
		if (provider.configure === void 0) throw new TypeError("dsh-settings exposes neither installSection nor configure");
		sctx.effect(() => {
			const dispose = provider.configure?.({ auto: false }, ctx.fiber);
			return typeof dispose === "function" ? dispose : () => {};
		});
		const namespace = entryNamespaceOf(ctx);
		if (namespace !== void 0) {
			const refresh = () => {
				const descriptor = provider.describe?.().find((entry) => String(entry.ns) === namespace);
				if (descriptor?.value !== void 0) hooks.setSource?.(() => descriptor.value);
				hooks.onChange();
			};
			const settingsEvents = sctx;
			sctx.effect(() => settingsEvents.on("settings/document-updated", (updated) => {
				if (String(updated) === namespace) refresh();
			}));
		}
	});
}
//#endregion
//#region src/index.ts
/** Stable Cordis plugin name. */
const name = "llm-codearts";
/** The llm service is required before the provider can register. */
const inject = ["llm"];
/** Settings namespace owning the configuration card. */
const CODEARTS_SETTINGS_NS = "codearts";
function unwrapVolatileValue(value) {
	if (typeof value === "object" && value !== null && typeof value.get === "function") return value.get();
	return value;
}
function unwrapConfig(value) {
	if (typeof value !== "object" || value === null) return {};
	const out = {};
	for (const [key, field] of Object.entries(value)) out[key] = unwrapVolatileValue(field);
	return out;
}
const Config = z.object({
	enabledModels: z.array(z.string()).description("Model ids offered in the model pickers (empty means every model)").volatile(),
	contextWindowOverrides: z.dict(z.natural()).description("Per-model contextWindow overrides (model id → tokens). Discovery reports the nominal server window, which the free tier may not actually serve (issue #9); an override wins over it, and the in-process learned upper bound still clamps it.").volatile(),
	maxTokensOverrides: z.dict(z.natural()).description("Per-model max output tokens (model id → tokens, issue #15). The override becomes that model's ceiling and may exceed the 65536 global cap; rejected values still self-heal by halving the ceiling.").volatile(),
	maxConcurrentPerAccount: z.natural().default(2).description("Default per-account in-flight request cap (default 2). Upstream session slots depend on the plan: measured 3 on the free tier and 5 on enterprise (issue #16); leave one spare for the CodeArts web console. Applies immediately.").volatile(),
	maxConcurrentOverrides: z.dict(z.natural()).description("Per-account overrides of the concurrency cap (account id → slots, issue #16). Accounts listed here ignore maxConcurrentPerAccount; the card stepper on each account writes this map.").volatile(),
	retryPolicy: z.object({
		maxRetries: z.natural(),
		initialDelayMs: z.natural(),
		maxDelayMs: z.natural()
	}).description("Host retry budget for this provider (issue #14). Defaults to 8 retries (≈45.5s of backoff) so it outlasts the 30s account cooldown; changes apply after the plugin reloads.").volatile(),
	showCreditDock: z.boolean().default(true).description("Show the remaining-credits line under the chat input box").volatile(),
	showQueueDock: z.boolean().default(true).description("Show the upstream queue position under the chat input box").volatile(),
	showSidebarPanel: z.boolean().default(false).description("Show a CodeArts icon in the DSH sidebar icon column, opening this page in the middle column").volatile(),
	showSettingsEntry: z.boolean().default(true).description("Show a CodeArts entry in the left navigation of DSH Settings (default: shown)").volatile(),
	showModelDetailDock: z.boolean().default(true).description("Show \"Model … · x ratio\" on the line under the chat input box (Provider CodeArts always shows)").volatile(),
	autoClaim: z.boolean().default(false).description("Automatically claim the daily sign-in credits for every signed-in account").volatile(),
	keepAliveDaemon: z.boolean().default(false).description("Keep a detached background process that refreshes the OAuth credential while DSH is closed").volatile(),
	queueWaitUntilReady: z.boolean().default(false).description("When upstream rejects with \"queued\", keep the stream alive and wait up to 15 minutes for a turn instead of failing (issue #10)").volatile()
});
function settingsCompatNamespace(ctx) {
	return resolveSettingsNamespaceCompat(ctx, ctx.get("settings"), CODEARTS_SETTINGS_NS);
}
/**
* 每账号并发上限的兜底解析：坏值（0 / 负数 / NaN）回默认，别把池子锁成 0 槽。
* 上限 16 是拍得住的宽松值 —— 真实套餐最多也就个位数，再大只说明用户乱填。
*/
function concurrencyCap(value) {
	const n = value === void 0 ? 2 : Math.floor(value);
	return Number.isFinite(n) && n >= 1 ? Math.min(n, 16) : 2;
}
/** 按账号覆盖表：坏值丢掉、逐项钳制（值来自用户写的配置）。 */
function concurrencyCaps(value) {
	const out = {};
	for (const [key, cap] of Object.entries(value ?? {})) {
		const id = key.trim();
		if (id === "") continue;
		if (typeof cap !== "number" || !Number.isFinite(cap)) continue;
		out[id] = Math.min(Math.max(1, Math.floor(cap)), 16);
	}
	return out;
}
async function apply(ctx, rawConfig) {
	const config = unwrapConfig(rawConfig);
	setMaxTokenOverrides(config.maxTokensOverrides);
	const accountsPath = codeartsAccountsPath();
	/**
	* 续期失败日志。
	*
	* 宿主对插件的 `info`/`debug` 没有任何出口，`warn` 会变成系统通知 —— 一次网络抖动
	* 就弹一次窗口显然不行。所以失败原因写插件自己的文件（issue #8 里 03:22 那次续期
	* 失败就是因为零日志而永远无法取证）。1MB 截断重来，避免长期运行无限增长。
	*/
	const appendRefreshLog = (message) => {
		try {
			const path = codeartsRefreshLogPath();
			try {
				if (statSync(path).size > 1e6) writeFileSync(path, "");
			} catch {}
			appendFileSync(path, `${(/* @__PURE__ */ new Date()).toISOString()} ${message}\n`, { mode: 384 });
		} catch {}
	};
	const store = new CodeArtsAccountStore(accountsPath, void 0, { log: appendRefreshLog });
	const pool = new CodeArtsAccountPool([], { maxConcurrent: concurrencyCap(config.maxConcurrentPerAccount) });
	/** 卡片按号显示的「默认并发 + 按账号覆盖」（配置可能因旧宿主不刷新，所以单独记一份）。 */
	let concurrencyNow = concurrencyCap(config.maxConcurrentPerAccount);
	let concurrencyCapsNow = concurrencyCaps(config.maxConcurrentOverrides);
	pool.setAccountCaps(concurrencyCapsNow);
	const catalog = new CodeArtsCatalog();
	const usage = new CodeArtsUsageTracker({ path: codeartsUsagePath() });
	const queue = new CodeArtsQueueGate();
	const credits = new CodeArtsCreditCache();
	/** /status 是卡片与对话底部都会轮询的接口，积分慢请求不能把它拖成转圈。 */
	const CREDIT_TIMEOUT_MS = 8e3;
	/**
	* 领取签到积分的单号预算。福利中心偶尔很慢（要拉活动列表再认领），给足 20 秒，
	* 但必须有个上限：自动领取是在后台跑的，卡死的请求会把这个号的后续重试全堵住。
	*/
	const CLAIM_TIMEOUT_MS = 2e4;
	/**
	* 拉一次积分（每个账号各自一份）。
	*
	* 积分是**账号级**属性：多账号下每个号的余额、到期、签到状态都不同，所以逐号
	* 并发拉、逐号缓存（缓存键就是账号 id）。一个号失败只影响它自己那一份。
	*/
	const loadCredits = async (signal) => {
		const ids = await store.ids();
		if (ids.length === 0) return [];
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), CREDIT_TIMEOUT_MS);
		timer.unref?.();
		signal?.addEventListener("abort", () => controller.abort(), { once: true });
		try {
			return await Promise.all(ids.map(async (id) => {
				const stored = await store.credential(id);
				if (stored === void 0) return {
					id,
					creditsError: "account no longer stored"
				};
				if (stored.stale === true) return {
					id,
					creditsError: "account needs sign-in"
				};
				try {
					const resolved = await store.resolve(id);
					if (resolved === void 0) return {
						id,
						creditsError: "no usable credential"
					};
					const state = await credits.get(id, resolved, controller.signal);
					return state.phase === "ok" ? {
						id,
						credits: state.value
					} : {
						id,
						creditsError: state.message
					};
				} catch (error) {
					return {
						id,
						creditsError: error instanceof Error ? error.message : String(error)
					};
				}
			}));
		} finally {
			clearTimeout(timer);
		}
	};
	let current = () => config;
	const enabledModels = () => current().enabledModels;
	/**
	* 把「改了立即生效」的配置推给运行时（issue #15 #16）。
	*
	* 走设置变更而不是重建组件：并发上限在池里逐账号生效，重建会把冷却/避让/槽位
	* 计数这些本进程学出来的状态全丢掉。
	*/
	const applyLiveConfig = () => {
		setMaxTokenOverrides(current().maxTokensOverrides);
		concurrencyNow = concurrencyCap(current().maxConcurrentPerAccount);
		concurrencyCapsNow = concurrencyCaps(current().maxConcurrentOverrides);
		pool.setMaxConcurrent(concurrencyNow);
		pool.setAccountCaps(concurrencyCapsNow);
	};
	/**
	* 卡片上某个账号的并发加减器（issue #16）。写配置 + 立刻改组运行中的池。
	*
	* `value: null` = 删掉这个号的覆盖、回到默认值。不需要重启也不用等设置事件：
	* 用户点一下就要看到槽位变化。
	*/
	const setAccountConcurrency = async (accountId, value) => {
		const settings = ctx.get("settings");
		if (settings === void 0) return false;
		const id = accountId.trim();
		if (id === "") return false;
		const lower = id.toLowerCase();
		const stored = Object.keys(current().maxConcurrentOverrides ?? {}).filter((key) => key.trim().toLowerCase() === lower);
		const cap = value === null ? null : concurrencyCap(value);
		await writeDictKey(settings, "maxConcurrentOverrides", value === null ? stored : stored.filter((key) => key !== id), cap === null ? void 0 : {
			key: id,
			value: cap
		});
		const next = { ...concurrencyCapsNow };
		for (const key of stored) delete next[key];
		if (cap === null) delete next[id];
		else next[id] = cap;
		concurrencyCapsNow = next;
		pool.setAccountCap(id, cap);
		return true;
	};
	/** 设置里 dict 字段的删键/写入（issue #17 的落地，见 `writeSettingsDictKey`）。 */
	const writeDictKey = async (settings, field, remove, put) => {
		await writeSettingsDictKey(settings, settingsCompatNamespace(ctx), field, remove, put);
	};
	const setEnabledModels = async (ids) => {
		const settings = ctx.get("settings");
		if (settings === void 0) return false;
		await settings.update(settingsCompatNamespace(ctx), { enabledModels: [...ids] });
		return true;
	};
	/**
	* 写/清某个模型的窗口覆盖（issue #9）。
	*
	* 除了落 settings，还**当场**把目录里那条改成新值：卡片保存后会立刻重拉 selection，
	* 目录不跟着变的话输入框会弹回旧数字，用户会以为没存上。
	* `window: null` = 删除覆盖，生效值退回上游标称值（`contextWindowDiscovered`）。
	*/
	const setContextWindowOverride = async (id, window) => {
		const settings = ctx.get("settings");
		if (settings === void 0) return false;
		const lower = id.trim().toLowerCase();
		const stored = Object.keys(current().contextWindowOverrides ?? {}).filter((key) => key.trim().toLowerCase() === lower);
		await writeDictKey(settings, "contextWindowOverrides", window === null ? stored : stored.filter((key) => key !== id.trim()), window === null ? void 0 : {
			key: id.trim(),
			value: window
		});
		if (window === null && stored.length === 0) return true;
		catalog.set(withContextWindowOverride(catalog.current(), id, window));
		return true;
	};
	/**
	* 写/清某个模型的输出上限覆盖（issue #15），语义与窗口覆盖一致。
	*
	* 生效值是模块级状态（`upstream.maxTokensCeilingFor`），必须同时更新它，否则
	* 卡片显示改了、下一条请求仍按旧天花板钳制。
	*/
	const setMaxTokensOverride = async (id, tokens) => {
		const settings = ctx.get("settings");
		if (settings === void 0) return false;
		const lower = id.trim().toLowerCase();
		const stored = Object.keys(current().maxTokensOverrides ?? {}).filter((key) => key.trim().toLowerCase() === lower);
		await writeDictKey(settings, "maxTokensOverrides", tokens === null ? stored : stored.filter((key) => key !== id.trim()), tokens === null ? void 0 : {
			key: id.trim(),
			value: tokens
		});
		if (tokens === null && stored.length === 0) return true;
		catalog.set(withMaxTokensOverride(catalog.current(), id, tokens));
		setMaxTokenOverride(id, tokens);
		return true;
	};
	const dock = () => ({
		credits: current().showCreditDock !== false,
		queue: current().showQueueDock !== false,
		sidebar: current().showSidebarPanel === true,
		settingsEntry: current().showSettingsEntry !== false,
		modelDetail: current().showModelDetailDock !== false,
		autoClaim: current().autoClaim === true,
		keepAliveDaemon: current().keepAliveDaemon === true,
		queueWait: current().queueWaitUntilReady === true
	});
	const setDock = async (patch) => {
		const settings = ctx.get("settings");
		if (settings === void 0) return false;
		await settings.update(settingsCompatNamespace(ctx), {
			...patch.credits === void 0 ? {} : { showCreditDock: patch.credits },
			...patch.queue === void 0 ? {} : { showQueueDock: patch.queue },
			...patch.sidebar === void 0 ? {} : { showSidebarPanel: patch.sidebar },
			...patch.settingsEntry === void 0 ? {} : { showSettingsEntry: patch.settingsEntry },
			...patch.modelDetail === void 0 ? {} : { showModelDetailDock: patch.modelDetail },
			...patch.autoClaim === void 0 ? {} : { autoClaim: patch.autoClaim },
			...patch.keepAliveDaemon === void 0 ? {} : { keepAliveDaemon: patch.keepAliveDaemon },
			...patch.queueWait === void 0 ? {} : { queueWaitUntilReady: patch.queueWait }
		});
		return true;
	};
	/** 手动「刷新模型列表」的预算：三路来源各打一次，比每小时的后台刷新更该给足时间。 */
	const MANUAL_REFRESH_MS = 6e4;
	/**
	* 守护进程：当前活着吗。
	*
	* 「活着」= 状态文件里心跳新鲜 **且** 那个 pid 真能探到（`keeper.ts` 里两个条件都查）。
	* 只看心跳会把刚被 kill 的进程当成活的 —— 心跳是它死前 30 秒内写的，不会自己消失。
	*/
	const keeperRunning = () => keeperStats().alive;
	/**
	* 刚点开开关、守护进程还没写出状态文件的那段时间。
	*
	* 秒级的进程启动 + 首次 `writeKeeperState` 之间确实有一段「探不到活」的窗口。
	* 不区分的话，卡片刚被勾上就会因为「没探到进程」而自己把开关关掉 —— 用户看到的是
	* 勾了一下马上弹回去。这段时间里 `alive` 仍是 false（它确实还没活），但带 `starting`。
	*/
	const KEEPER_START_GRACE_MS = KEEPER_STALE_MS;
	const keeperView = async () => {
		const logPath = keeperLogPath();
		const stats = keeperStats();
		if (stats.alive && stats.state !== void 0) {
			keeperLastError = void 0;
			return {
				alive: true,
				pid: stats.state.pid,
				startedAt: stats.state.startedAt,
				heartbeatAt: stats.state.heartbeatAt,
				...stats.state.lastPass === void 0 ? {} : { lastPass: stats.state.lastPass },
				logPath
			};
		}
		if (!(current().keepAliveDaemon === true)) return {
			alive: false,
			logPath
		};
		if (Date.now() - keeperSpawnedAt < KEEPER_START_GRACE_MS) return {
			alive: false,
			starting: true,
			...keeperLastError === void 0 ? {} : { error: keeperLastError },
			logPath
		};
		if (keeperHandoffRecent()) return {
			alive: false,
			error: "守护进程为更新安装让路，重启后会自动恢复",
			logPath
		};
		try {
			await setDock({ keepAliveDaemon: false });
		} catch {}
		return {
			alive: false,
			error: keeperLastError ?? "守护进程已退出，已自动关闭保活开关",
			logPath
		};
	};
	/**
	* 常驻守护进程：在 DSH 之外续 refresh_token。
	*
	* 与上面 `keepAliveLoop` 的分工：那个只在 DSH 活着时有用，关掉 DSH 就没了；这个起的是
	* 一个 detached 进程，DSH 退出后它还在，20 分钟续一次，把 30 天有效期的 refresh_token
	* 一直续下去 —— 这才是「十几天不用重新登录」的正解。
	*
	* refresh_token 是一次性的：两边同时刷会让后刷的一方拿着作废的 token 失败。所以开关
	* 打开时 `keepAliveLoop` 会主动让路（只从磁盘重读），刷新权独占在守护进程手里。
	*/
	const KEEPER_ENSURE_MS = 6e4;
	let keeperSpawnedAt = 0;
	let keeperLastError;
	let keeperTimer;
	/**
	* 按开关状态把守护进程拉起来。
	*
	* 只在「开关刚被打开」时调用（`armKeepAliveDaemon`）。**不做定时重起**：用户明确要求
	* 「被 kill 了开关就关掉」，而不是「被 kill 了自己又冒出来」—— 后者正是用户按了结束
	* 却看到进程又活了的那种体验。
	*/
	const ensureKeeper = () => {
		if (stopped) return;
		if (current().keepAliveDaemon !== true) return;
		if (keeperRunning()) return;
		const outcome = spawnKeeper({
			scriptPath: keeperScriptPath(),
			pluginVersion: CODEARTS_VERSION
		});
		keeperSpawnedAt = Date.now();
		if (outcome.ok) {
			keeperLastError = void 0;
			clearKeeperHandoff();
			ctx.logger.debug(`dsh-codearts: credential keeper running (pid ${outcome.pid ?? "?"})`);
		} else {
			keeperLastError = outcome.reason ?? "spawn failed";
			ctx.logger.debug(`dsh-codearts: credential keeper failed to start: ${keeperLastError}`);
		}
	};
	/**
	* 守护巡检：只在旁边看着，不重起。
	*
	* 三种结局：开关被关掉 → 收工；进程还活着 → 继续看；进程没了（超出启动宽限期）→
	* 把开关关掉并收工。判死必须在服务端做，不能只靠卡片轮询 —— 卡片没打开时也得让
	* 那个「开着却空转」的开关自己消失。
	*/
	const keeperLoop = async () => {
		if (stopped) return;
		if (current().keepAliveDaemon !== true) {
			keeperTimer = void 0;
			return;
		}
		if (!keeperRunning() && Date.now() - keeperSpawnedAt >= KEEPER_START_GRACE_MS) {
			keeperTimer = void 0;
			keeperSpawnedAt = 0;
			if (keeperHandoffRecent()) return;
			await setDock({ keepAliveDaemon: false }).catch(() => false);
			return;
		}
		keeperTimer = setTimeout(() => void keeperLoop(), KEEPER_ENSURE_MS);
		keeperTimer.unref?.();
	};
	/** 开关变化时立刻响应：打开就马上起，关掉就撤掉巡检（进程本身留给「结束」按钮）。 */
	const armKeepAliveDaemon = () => {
		if (stopped) return;
		if (current().keepAliveDaemon !== true) {
			if (keeperTimer !== void 0) clearTimeout(keeperTimer);
			keeperTimer = void 0;
			keeperSpawnedAt = 0;
			return;
		}
		if (keeperTimer !== void 0) return;
		ensureKeeper();
		keeperTimer = setTimeout(() => void keeperLoop(), KEEPER_ENSURE_MS);
		keeperTimer.unref?.();
	};
	/**
	* 逐号领取每日签到积分。
	*
	* 手动「领取」按钮和后台自动领取走的是**同一条**路径，只是入口不同：领的是什么、
	* 失败怎么归类、什么时候作废缓存，两处必须完全一致，否则「手动能领到、自动领不到」
	* 这种差异排查起来极其费劲。
	*/
	const claimAll = async (accountId) => {
		const ids = accountId === void 0 ? await store.ids() : [accountId];
		if (ids.length === 0) return {
			ok: false,
			claimed: false,
			state: "failed",
			amount: 0,
			message: "no usable credential"
		};
		const results = [];
		for (const id of ids) try {
			const stored = await store.credential(id);
			if (stored === void 0 || stored.stale === true) {
				results.push({
					id,
					ok: false,
					claimed: false,
					state: "failed",
					amount: 0,
					message: stored === void 0 ? "account not found" : "account needs sign-in"
				});
				continue;
			}
			const resolved = await store.resolve(id);
			if (resolved === void 0) {
				results.push({
					id,
					ok: false,
					claimed: false,
					state: "failed",
					amount: 0,
					message: "no usable credential"
				});
				continue;
			}
			const outcome = await claimDailyWelfare(resolved, AbortSignal.timeout(CLAIM_TIMEOUT_MS));
			if (outcome.state === "claimed") credits.invalidate(id);
			results.push({
				id,
				ok: outcome.state !== "failed",
				claimed: outcome.state === "claimed",
				state: outcome.state,
				amount: outcome.amount,
				message: outcome.message
			});
		} catch (error) {
			results.push({
				id,
				ok: false,
				claimed: false,
				state: "failed",
				amount: 0,
				message: error instanceof Error ? error.message : String(error)
			});
		}
		return summarizeClaims(results);
	};
	/**
	* 启动引导的进度（issue #19）。
	*
	* 「插件 HTTP 面全活、模型选择器里却没有 CodeArts」是宿主上真实出现过的分裂状态；
	* 那一刻唯一能区分「shim 没起来 / 注册被首轮发现拖住 / 注册抛错」的证据就在这里，
	* 由 /api/codearts/doctor 的 `provider` 一项读出去。
	*/
	const startup = {
		stage: "shim",
		registered: false
	};
	ctx.inject(["webServer"], (webCtx) => registerCodeArtsStatusRoute(webCtx, {
		store,
		models: () => catalog.current(),
		providerStatus: () => ({
			registered: startup.registered,
			stage: startup.stage,
			...startup.error === void 0 ? {} : { error: startup.error }
		}),
		enabledModels,
		setEnabledModels,
		contextWindowOverrides: () => current().contextWindowOverrides,
		setContextWindowOverride,
		maxTokensOverrides: () => current().maxTokensOverrides,
		setMaxTokensOverride,
		concurrency: () => ({
			default: concurrencyNow,
			caps: { ...concurrencyCapsNow }
		}),
		setAccountConcurrency,
		pool: () => pool.list(),
		reviveAccount: (id) => pool.revive(id),
		usage: () => usage.snapshot(),
		queue: () => queue.snapshot(),
		recentRequests: () => recentRequestShapes(),
		recentUsages: () => recentUsageShapes(),
		credits: (signal) => loadCredits(signal),
		refreshCredits: (signal) => {
			credits.invalidate();
			return loadCredits(signal);
		},
		dock,
		setDock,
		keeper: keeperView,
		stopKeeper: async () => {
			const outcome = await stopKeeper();
			keeperSpawnedAt = 0;
			return outcome;
		},
		claim: claimAll,
		autoClaim: async () => {
			const outcome = await claimAll();
			outcome.claimed, outcome.state, outcome.amount, outcome.message;
			return outcome;
		},
		refreshModels: async () => {
			const outcome = await refreshCatalog(store, catalog, AbortSignal.timeout(MANUAL_REFRESH_MS), current().contextWindowOverrides);
			const models = catalog.current();
			return {
				models: models.length,
				benefit: models.filter((model) => isBenefitModel(model.id)).length,
				refreshed: outcome?.anySucceeded === true
			};
		}
	}));
	installSettingsSectionCompat(ctx, CODEARTS_SETTINGS_NS, Config, config, {
		setSource(source) {
			current = () => unwrapConfig(source());
			applyLiveConfig();
			armAutoClaim();
			armKeepAliveDaemon();
		},
		onChange() {
			applyLiveConfig();
			armAutoClaim();
			armKeepAliveDaemon();
		}
	});
	let stopped = false;
	ctx.effect(() => () => {
		stopped = true;
		queue.dispose();
		usage.flush().catch(() => {});
		shim.close().catch(() => {});
	});
	const CATALOG_REFRESH_MS = 36e5;
	const CATALOG_EMPTY_RETRY_MS = 6e4;
	const CATALOG_EMPTY_RETRY_MAX_MS = 3e5;
	/**
	* 启动首轮发现的预算（issue #13）。
	*
	* 一次性宿主（`--list-models`、`dsh headless`、Multica 的本机运行时）在 profile
	* 加载完就列模型 / 解析模型，等不到后台的任何一轮重试 —— 目录空就是定论。所以
	* 首轮发现要挡在注册之前、并让 `apply` 等它。但上游挂住时不能把启动一起拖死：
	* 超时按空目录继续注册，循环随后照常补。手动刷新那条路是 60s，启动不能照抄。
	*/
	const STARTUP_DISCOVERY_MS = 1e4;
	/** 启动引导的总预算：发现另有 10s 自己的预算，这里防的是 shim 启动 / probe 卡住。 */
	const STARTUP_WAIT_MS = 15e3;
	const abort = new AbortController();
	const discover = async (signal = abort.signal) => {
		if (stopped) return;
		try {
			const outcome = await refreshCatalog(store, catalog, signal, current().contextWindowOverrides);
			if (outcome === void 0 || stopped) return;
			if (outcome.anySucceeded) {
				const free = outcome.models.filter((model) => model.benefit === true).length;
				ctx.logger.debug(`dsh-codearts: model discovery refreshed the catalog (${outcome.models.length} models, ${free} benefit)`);
			} else ctx.logger.warn("dsh-codearts: model discovery found nothing usable; keeping the current catalog", outcome.accounts.flatMap((account) => account.errors));
		} catch (error) {
			ctx.logger.debug("dsh-codearts: model discovery failed; keeping the current catalog", error);
		}
	};
	let discoveryTimer;
	/** 连续多少轮目录是空的（用来算退避）；一旦有货就归零。 */
	let emptyStreak = 0;
	/** 下一轮发现该隔多久：目录为空时退避（60s → 5min 封顶），有货后回到每小时。 */
	const nextDiscoveryDelay = () => {
		if (catalog.current().length === 0) {
			const delay = Math.min(CATALOG_EMPTY_RETRY_MS * 2 ** emptyStreak, CATALOG_EMPTY_RETRY_MAX_MS);
			emptyStreak += 1;
			return delay;
		}
		emptyStreak = 0;
		return CATALOG_REFRESH_MS;
	};
	const scheduleDiscovery = (delay) => {
		discoveryTimer = setTimeout(() => void discoverLoop(), delay);
		discoveryTimer.unref?.();
	};
	/** 自我重排的发现循环：首轮由启动引导跑完后从这里接棒，不再立刻多打一轮上游。 */
	const discoverLoop = async () => {
		await discover();
		if (stopped) return;
		scheduleDiscovery(nextDiscoveryDelay());
	};
	ctx.effect(() => () => {
		abort.abort();
		if (discoveryTimer !== void 0) clearTimeout(discoveryTimer);
	});
	/**
	* 凭证保活：每 20 分钟把所有「快过期」的账号提前续掉。
	*
	* 为什么必须有这个循环：上游签发的 token 有效期是固定的 2 小时（实测，见
	* `auth.ts` 的 `REFRESH_SKEW_MS` 注释），而 `ensureFresh` 只在「有请求进来」时才被
	* 触发。用户开着 DSH 却不聊天时没有任何请求，凭证就一路裸奔到过期 —— 表现就是
	* 「隔天就要重新登录」。有了这个循环，只要 DSH 活着，凭证就不会真的到期。
	*
	* 间隔 20 分钟 + 续期阈值 30 分钟 = 剩 30 分钟以内一定会被扫到至少一次。
	* 关掉 DSH 就无从保活（插件不在进程里），那部分只能靠下次启动时重新登录，
	* 这是纯客户端方案的硬边界，卡片文案里必须讲明白。
	*/
	const KEEP_ALIVE_INTERVAL_MS = 12e5;
	let keepAliveTimer;
	/**
	* 这一轮该不该把续期让给守护进程。
	*
	* 原来只看 `keeperRunning()`（心跳新鲜 + pid 活着）。问题是那个条件在 keeper 的
	* **两轮 tick 之间（20 分钟空窗）同样成立**，于是插件整段时间完全不刷；万一 keeper
	* 那一轮撞上锁忙跳过了，两边就一起不刷，凭证一路裸奔到过期（2026-11-18 凌晨
	* 06:46–08:06 缺 4 轮 tick 时就是这样，见 `keeper-main.ts` 的睡眠补偿注释）。
	*
	* 现在改成「keeper 活着 **且** 它马上要来」才让路：只有当下一轮 tick 已到最后
	* 一个心跳周期的窗口里（或者已经过点了），才把续期权交给它。其余时间插件自己刷，
	* 反正跨进程锁会把两边串起来。
	*/
	const shouldDeferToKeeper = () => {
		const stats = keeperStats();
		if (!stats.alive) return false;
		return Date.now() >= keeperNextPassAt(stats.state) - KEEPER_STALE_MS;
	};
	const keepAliveLoop = async () => {
		if (stopped) return;
		if (shouldDeferToKeeper()) await store.reloadFromDisk().catch(() => {});
		else try {
			const outcome = await store.keepAlive();
			if (outcome.refreshed > 0) ctx.logger.debug(`dsh-codearts: refreshed ${outcome.refreshed} credential(s) in the background`);
			if (outcome.needsLogin.length > 0) ctx.logger.debug(`dsh-codearts: ${outcome.needsLogin.length} account(s) need a fresh sign-in`);
		} catch (error) {
			ctx.logger.debug("dsh-codearts: credential keep-alive failed; will retry", error);
		}
		if (stopped) return;
		keepAliveTimer = setTimeout(() => void keepAliveLoop(), KEEP_ALIVE_INTERVAL_MS);
		keepAliveTimer.unref?.();
	};
	/**
	* 自动领取每日签到积分。
	*
	* 节奏的取舍：上游按天去重（重复领返回 40001 → already），所以多领不会出事；
	* 但也正因为幂等，**没必要**高频轮询 —— 单号一天只值 200 分，每 10 秒刷一次的
	* 上行成本和风控风险都远大于收益。取「启动后 30 秒试一次 + 失败才退避重试
	* （30 分钟一次、最多 3 次）」：装了就领到，领不到也不无限缠着上游。
	*
	* 终止条件：任意一轮里「有号真领到」或「所有号都是 already/unavailable」就停。
	* 只有 genuinely 失败（网络、凭据异常）才值得再试。
	*/
	const AUTO_CLAIM_FIRST_DELAY_MS = 3e4;
	const AUTO_CLAIM_RETRY_MS = 18e5;
	const AUTO_CLAIM_MAX_TRIES = 3;
	let autoClaimTimer;
	let autoClaimTries = 0;
	/** 自我重排的自动领取循环；开关关掉时直接不排下一轮，下次打开才重新开始。 */
	const autoClaimLoop = async () => {
		if (stopped) return;
		if (!dock().autoClaim) {
			autoClaimTimer = void 0;
			return;
		}
		autoClaimTries += 1;
		let retry = false;
		try {
			const outcome = await claimAll();
			outcome.claimed, outcome.state, outcome.amount, outcome.message;
			if (outcome.claimed) ctx.logger.debug(`dsh-codearts: auto-claimed daily credits (${outcome.amount})`);
			else if (outcome.state === "failed") retry = true;
		} catch (error) {
			retry = true;
			ctx.logger.debug("dsh-codearts: auto-claim failed; will retry", error);
		}
		if (stopped) return;
		if (!retry || autoClaimTries >= AUTO_CLAIM_MAX_TRIES) {
			autoClaimTimer = void 0;
			return;
		}
		autoClaimTimer = setTimeout(() => void autoClaimLoop(), AUTO_CLAIM_RETRY_MS);
		autoClaimTimer.unref?.();
	};
	/** 按当前开关状态（重新）拉起自动领取；开关关掉时把在等的定时器撤掉。 */
	const armAutoClaim = () => {
		if (stopped) return;
		if (!dock().autoClaim) {
			if (autoClaimTimer !== void 0) clearTimeout(autoClaimTimer);
			autoClaimTimer = void 0;
			autoClaimTries = 0;
			return;
		}
		if (autoClaimTimer !== void 0) return;
		autoClaimTries = 0;
		autoClaimTimer = setTimeout(() => void autoClaimLoop(), AUTO_CLAIM_FIRST_DELAY_MS);
		autoClaimTimer.unref?.();
	};
	ctx.effect(() => () => {
		if (keepAliveTimer !== void 0) clearTimeout(keepAliveTimer);
		if (autoClaimTimer !== void 0) clearTimeout(autoClaimTimer);
		if (keeperTimer !== void 0) clearTimeout(keeperTimer);
	});
	/**
	* 槽位取证日志：acquire/release 的时间点与在飞计数。
	*
	* 默认关闭（只有 `DSH_CODEARTS_DEBUG=1` 时写）。issue #8 里「只剩一个在飞请求，
	* 但所有 acquire 都失败」的怀疑，只能靠这份日志证实或排除。
	*/
	const writeDebugLog = process.env.DSH_CODEARTS_DEBUG === "1" ? (message) => {
		try {
			const path = codeartsDebugLogPath();
			try {
				if (statSync(path).size > 2e6) writeFileSync(path, "");
			} catch {}
			appendFileSync(path, `${(/* @__PURE__ */ new Date()).toISOString()} ${message}\n`, { mode: 384 });
		} catch {}
	} : void 0;
	const shim = createCodeArtsShim({
		store,
		catalog,
		pool,
		usage,
		queue,
		logger: ctx.logger,
		debug: writeDebugLog,
		contextWindowOverrides: () => current().contextWindowOverrides,
		waitInQueue: () => current().queueWaitUntilReady === true
	});
	usage.load().catch(() => {});
	const settled = shim.ready.then(async () => {
		if (stopped) return;
		keepAliveLoop();
		armAutoClaim();
		armKeepAliveDaemon();
		startup.stage = "register";
		const incompatible = await probePiAiCompat();
		if (incompatible !== void 0) ctx.logger.error(`dsh-codearts: ${incompatible}`);
		writeDebugLog?.(`bootstrap: shim ready, registering provider (catalog=${catalog.current().length})`);
		const codearts = createCodeArtsAdapter({
			shim,
			catalog,
			enabledModels,
			retryPolicy: current().retryPolicy,
			resolveAttachments: () => ctx.get("attachments")
		});
		let releaseAdapter;
		let releaseDirectory;
		try {
			releaseAdapter = ctx.llm.registerAdapter([CODEARTS_PROVIDER], codearts.adapter);
			releaseDirectory = ctx.llm.registerConfigurableProviders([{
				provider: CODEARTS_PROVIDER,
				displayName: "CodeArts",
				settingsNs: settingsCompatNamespace(ctx),
				settingsPath: [],
				declared: false
			}]);
			startup.registered = true;
			writeDebugLog?.("bootstrap: provider registered");
		} catch (error) {
			startup.error = error instanceof Error ? error.message : String(error);
			throw error;
		} finally {
			if (releaseAdapter === void 0 || releaseDirectory === void 0) {
				releaseAdapter?.();
				releaseDirectory?.();
			}
		}
		try {
			ctx.effect(() => () => {
				releaseAdapter?.();
				releaseDirectory?.();
			});
		} catch {
			releaseAdapter?.();
			releaseDirectory?.();
		}
		startup.stage = "discovery";
		await discover(AbortSignal.any([abort.signal, AbortSignal.timeout(STARTUP_DISCOVERY_MS)]));
		if (stopped) return;
		if (catalog.current().length === 0) ctx.logger.warn("dsh-codearts: CodeArts provider registered with an empty model catalog; models stay unavailable until discovery succeeds");
		startup.stage = "ready";
		writeDebugLog?.(`bootstrap: ready (catalog=${catalog.current().length})`);
		if (!stopped) scheduleDiscovery(nextDiscoveryDelay());
	}).catch((error) => {
		startup.error = error instanceof Error ? error.message : String(error);
		ctx.logger.error("dsh-codearts: loopback shim failed to start; provider not registered", error);
	});
	let startupTimedOut = false;
	await Promise.race([settled, new Promise((resolve) => {
		setTimeout(() => {
			startupTimedOut = true;
			resolve();
		}, STARTUP_WAIT_MS).unref?.();
	})]);
	if (startupTimedOut) ctx.logger.warn(`dsh-codearts: 启动等待超时（阶段 ${startup.stage}，provider ${startup.registered ? "已注册" : "尚未注册"}），引导链继续在后台执行；可打开设置卡片查看体检，或读取 /api/codearts/doctor 自查`);
}
//#endregion
export { BENEFIT_GATEWAY_HOST, CODEARTS_PROVIDER, CODEARTS_SETTINGS_NS, CodeArtsAccountPool, CodeArtsAccountStore, CodeArtsCatalog, CodeArtsCredentialStore, CodeArtsCreditCache, CodeArtsUsageTracker, Config, FALLBACK_CODEARTS_MODELS, SNAP_HOST, apply, canonicalModel, chatStream, codeartsAccountsPath, codeartsAuthPath, codeartsUsagePath, createCodeArtsAdapter, createCodeArtsShim, discoverModels, fetchCredits, fetchModels, filterEnabledModels, inject, maxTokensCeilingFor, name, parseCreditStatistics, parseTokenBalance, prepareChatBody, refreshCatalog };
