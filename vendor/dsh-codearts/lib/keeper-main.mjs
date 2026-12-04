import { d as refreshLockPath, f as withRefreshLock, h as refreshToken, i as codeartsAccountsPath, l as readAccountDocument, m as defaultLoginConfig, p as OAuthTokenError, u as writeJsonAtomic } from "./auth-T5qnGSPp.mjs";
import { _ as writeKeeperState, a as clearKeeperState, c as keeperLogPath, d as keeperStatePath, f as keeperStats, g as writeKeeperHandoff, h as stopRequested, i as clearKeeperHandoff, o as isDshInstallerTempDir, r as KEEPER_TICK_MS, t as KEEPER_HEARTBEAT_MS } from "./keeper-BWHQDFAh.mjs";
import { appendFileSync, existsSync, unlinkSync, watch } from "node:fs";
import { dirname, join } from "node:path";
//#region src/keeper-main.ts
/**
* dsh-codearts 凭证守护进程（独立入口，由 DSH 用 `ELECTRON_RUN_AS_NODE=1` 拉起）。
*
* 它只做一件事：**在 DSH 关掉之后，继续把 refresh_token 续下去**，这样第二天打开
* DSH 不必重新登录。DSH 开着的时候它同样活着，但续期的**独占权**在它手里
* （见 `keeper.ts` 的模块注释：refresh_token 一次性，两边同时刷会把号刷成 stale）。
*
* 进程形态上的三条硬要求，缺一条这个功能就不成立：
*
*  1. `detached: true` —— 不跟着 DSH 的进程组一起被回收；
*  2. `child.unref()` —— 父进程的事件循环不为它续命；
*  3. `stdio: 'ignore'` —— 父进程退出后管道断了，子孙进程写 stdout 会 EPIPE。
*
* 三条都在 `keeper.ts` 的 `spawnKeeper` 里。本文件只被当作独立入口跑，
* **不要从插件主流程 import 它**（import 会顺手执行监听逻辑）。
*
* @module dsh-codearts/keeper-main
*/
/** 距过期不足这么久就续（与服务端插件保持一致）。 */
const REFRESH_SKEW_MS = 18e5;
/**
* `STS5.1806` 连续撞上几次才判死（与 `auth.ts` 的 `REFRESH_USED_MAX_STREAK` 对齐）。
*
* 这个码只说明「这个 refresh_token 已经被用掉了」，最常见的原因是插件刚刚先刷了
* 一次。磁盘上若已经有新令牌，重读就行；磁盘还没更新（对方正在写）时也会撞上，
* 那更不能判死 —— 下一轮就恢复正常了。
*/
const USED_MAX_STREAK = 3;
/** 睡眠看门狗的检查间隔：机器醒过来最多 30 秒就会补跑一轮。 */
const SLEEP_WATCHDOG_MS = 3e4;
function parseHomeArg(argv) {
	const at = argv.indexOf("--home");
	if (at >= 0 && at + 1 < argv.length) return argv[at + 1];
}
const home = parseHomeArg(process.argv.slice(2));
const logPath = keeperLogPath(home);
/** 只往日志里写人能看懂的一行；绝不写 token/refresh_token/私钥。 */
function log(message) {
	try {
		appendFileSync(logPath, `${(/* @__PURE__ */ new Date()).toISOString()} ${message}\n`, { mode: 384 });
	} catch {}
}
/**
* 只有一份守护进程。
*
* 从卡片连点两次、或同时开两个 DSH 窗口时，第二次 spawn 必须让路 —— 两个进程同时
* 刷 refresh_token 就是上面说的那个翻车场景。
*
* 判据用 `keeperStats`（心跳 + pid 都算），不能只看 pid：上一份 keeper 被强杀后
* 状态文件会留在盘上，而 Windows 很快就把那个 pid 发给别的进程 —— 只探 pid 会
* 把一个正常的新进程当成「已有 keeper」，于是每次启动都立刻退出（2026-11-16 实测）。
*/
function alreadyRunning() {
	const stats = keeperStats(home);
	if (!stats.alive || stats.state === void 0) return void 0;
	if (stats.state.pid === process.pid) return void 0;
	return stats.state.pid;
}
/**
* 一轮续期：读文档 → 逐个续 → 写回。
*
* 每轮都重新读盘，而不是启动时读一次：DSH 在运行期间会登录新账号、删账号、写新
* 凭证，守护进程必须看见这些变化，否则会把一份过期的内存快照写回去，把刚登录的
* 号覆盖掉。
*/
/** 每个账号连续撞上「令牌已被用掉」的次数；成功续上一次就清零。 */
const usedStreak = /* @__PURE__ */ new Map();
async function tick(state) {
	const accountsPath = codeartsAccountsPath(home);
	const doc = await readAccountDocument(accountsPath);
	if (doc === void 0) {
		state.lastPass = {
			at: Date.now(),
			checked: 0,
			refreshed: 0,
			needsLogin: []
		};
		return;
	}
	const needsLogin = [];
	let refreshed = 0;
	let checked = 0;
	let dirty = false;
	for (const id of doc.order) {
		const cred = doc.accounts[id];
		if (cred === void 0) continue;
		if (cred.stale === true) {
			needsLogin.push(id);
			continue;
		}
		if (!cred.refreshToken || !cred.dpopPrivateKey || !cred.clientId) continue;
		const exp = cred.expiration ? Date.parse(cred.expiration) : NaN;
		if (Number.isNaN(exp)) continue;
		if (exp - Date.now() >= REFRESH_SKEW_MS) continue;
		checked += 1;
		const refreshTokenValue = cred.refreshToken;
		const clientIdValue = cred.clientId;
		const dpopPrivateKeyValue = cred.dpopPrivateKey;
		if (refreshTokenValue === void 0 || clientIdValue === void 0 || dpopPrivateKeyValue === void 0) continue;
		const locked = await withRefreshLock(refreshLockPath(dirname(accountsPath)), () => refreshToken(defaultLoginConfig(), {
			userId: cred.userId ?? "",
			userName: cred.userName ?? "",
			domainId: "",
			securityToken: cred.token,
			accessKeyId: cred.accessKeyId ?? "",
			secretAccessKey: cred.secretAccessKey ?? "",
			expiration: cred.expiration ?? "",
			refreshToken: refreshTokenValue,
			clientId: clientIdValue,
			dpopPrivateKey: dpopPrivateKeyValue
		}), { onBusy: () => log(`refresh SKIPPED ${id.slice(0, 12)} (plugin holds the refresh lock)`) });
		if (locked === void 0) continue;
		try {
			const next = locked;
			usedStreak.delete(id);
			doc.accounts[id] = {
				...cred,
				token: next.securityToken,
				accessKeyId: next.accessKeyId,
				secretAccessKey: next.secretAccessKey,
				refreshToken: next.refreshToken === "" ? cred.refreshToken : next.refreshToken,
				dpopPrivateKey: next.dpopPrivateKey,
				clientId: next.clientId,
				expiration: next.expiration,
				storedAt: Date.now(),
				stale: false
			};
			dirty = true;
			refreshed += 1;
			log(`refreshed ${id.slice(0, 12)} → expires ${next.expiration}`);
		} catch (error) {
			const used = error instanceof OAuthTokenError && error.refreshTokenUsed;
			let markStale = false;
			if (used) {
				const fresh = await readAccountDocument(accountsPath);
				const advanced = fresh !== void 0 && fresh.accounts[id]?.refreshToken !== void 0 && fresh.accounts[id]?.refreshToken !== cred.refreshToken;
				const streak = (usedStreak.get(id) ?? 0) + 1;
				usedStreak.set(id, streak);
				markStale = !advanced && streak >= USED_MAX_STREAK;
				log(`refresh SKIPPED ${id.slice(0, 12)} (refresh token already used${advanced ? ", newer token on disk" : ""}, streak ${streak}/${USED_MAX_STREAK})`);
			} else {
				usedStreak.delete(id);
				markStale = error instanceof OAuthTokenError && error.permanent;
			}
			if (markStale) {
				doc.accounts[id] = {
					...cred,
					stale: true
				};
				dirty = true;
				needsLogin.push(id);
			}
			const reason = error instanceof OAuthTokenError ? `HTTP ${error.status} ${error.body.slice(0, 200)}` : error instanceof Error ? error.message : String(error);
			log(`refresh FAILED ${id.slice(0, 12)} (${markStale ? "permanent, marked stale" : "transient, retry next pass"}): ${reason}`);
		}
	}
	if (dirty) await writeJsonAtomic(accountsPath, doc);
	state.lastPass = {
		at: Date.now(),
		checked,
		refreshed,
		needsLogin
	};
	if (refreshed > 0 || needsLogin.length > 0) log(`pass done: checked=${checked} refreshed=${refreshed} needsLogin=${needsLogin.length}`);
}
/**
* 更新安装器一出现就通知调用方让路。
*
* 为什么需要：安装器启动后会枚举进程判断「应用是否已关闭」，keeper 只要还在跑就
* 可能被当成应用本身，更新在十秒左右中止、也不把应用拉回来（`keeper.ts` 的
* `bundledNodeExecutable` 注释里有完整现场）。换 node.exe 是主路，这里是双保险 —
* 安装器就算按安装路径匹配也挡不住。
*
* 实现上用 `fs.watch` 盯 `%TEMP%`（事件驱动，不轮询）：只有新出现的 `ns*.tmp`
* 目录里真有安装器的 `window-frame.dll` 才算数，用户装别的软件不会误伤。
*/
function watchForUpdateInstaller(onSeen) {
	if (process.platform !== "win32") return;
	const root = process.env.TEMP ?? process.env.TMP;
	if (root === void 0 || root === "") return;
	const confirm = (name, attempt) => {
		if (!name.toLowerCase().startsWith("ns")) return;
		const dir = join(root, name);
		if (isDshInstallerTempDir(dir)) {
			onSeen();
			return;
		}
		if (attempt < 2) setTimeout(() => confirm(name, attempt + 1), 500);
	};
	try {
		watch(root, (_event, filename) => {
			if (filename === null) return;
			confirm(String(filename), 0);
		});
	} catch (error) {
		log(`installer watch unavailable: ${error instanceof Error ? error.message : String(error)}`);
	}
}
async function main() {
	const other = alreadyRunning();
	if (other !== void 0) {
		log(`another keeper is already running (pid ${other}); exiting`);
		process.exit(0);
	}
	const state = {
		version: 1,
		pid: process.pid,
		startedAt: Date.now(),
		heartbeatAt: Date.now(),
		...process.env.DSH_CODEARTS_PLUGIN_VERSION === void 0 ? {} : { pluginVersion: process.env.DSH_CODEARTS_PLUGIN_VERSION }
	};
	writeKeeperState(state, home);
	log(`keeper started pid=${process.pid}`);
	let stopped = false;
	const shutdown = (reason) => {
		if (stopped) return;
		stopped = true;
		log(`keeper stopping: ${reason}`);
		clearKeeperState(home);
		process.exit(0);
	};
	clearKeeperHandoff(home);
	/**
	* 为更新安装让路。
	*
	* 和 `shutdown` 的区别只有一条：留一个「让路」标记。插件看到它会知道这是预期内
	* 的退出，不把「常驻保活」开关关掉 —— 新版应用起来后开关还开着，keeper 会照常被
	* 拉起，用户不会发现自己"被关了保活"。
	*/
	const stepAside = (reason) => {
		if (stopped) return;
		log(`keeper stepping aside: ${reason}`);
		writeKeeperHandoff(reason, home);
		clearKeeperState(home);
		stopped = true;
		process.exit(0);
	};
	watchForUpdateInstaller(() => stepAside("update installer detected"));
	for (const signal of [
		"SIGINT",
		"SIGTERM",
		"SIGHUP"
	]) process.on(signal, () => shutdown(`signal ${signal}`));
	process.on("exit", () => {
		if (!stopped) clearKeeperState(home);
	});
	/** 心跳：卡片据此判断「这个 pid 还活着」，也是插件判断能不能让路的依据。 */
	setInterval(() => {
		state.heartbeatAt = Date.now();
		writeKeeperState(state, home);
		if (stopRequested(home)) shutdown("stop requested by plugin");
	}, KEEPER_HEARTBEAT_MS);
	let timer;
	let lastPassAt = 0;
	const loop = async () => {
		if (stopped) return;
		if (stopRequested(home)) {
			shutdown("stop requested by plugin");
			return;
		}
		try {
			await tick(state);
		} catch (error) {
			log(`pass failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		lastPassAt = Date.now();
		state.heartbeatAt = lastPassAt;
		writeKeeperState(state, home);
		if (stopped) return;
		timer = setTimeout(() => void loop(), KEEPER_TICK_MS);
	};
	/**
	* 睡眠/休眠补偿：setTimeout 只保证「不早于」，机器睡过去的那段时间它是停摆的。
	*
	* 2026-11-18 的现场：守护进程 pid 全程活着，日志却在 06:46–08:06 之间缺了 4 轮
	* tick —— 机器睡了，定时器跟着停。而插件那边看到心跳文件在、pid 也活，就按
	* `keeperRunning()` 让路，于是两边一起不刷，等醒过来凭证已经过期。
	*
	* 这里每 30 秒对一次表：超过一个 tick 周期没跑过一轮就立刻补一轮。补跑会重排
	* 定时器，所以睡醒后不会连撞两次。
	*/
	setInterval(() => {
		if (stopped || timer === void 0) return;
		if (Date.now() - lastPassAt < 15e5) return;
		clearTimeout(timer);
		log(`wake-from-sleep: no pass for ${Math.round((Date.now() - lastPassAt) / 1e3)}s, running one now`);
		loop();
	}, SLEEP_WATCHDOG_MS);
	loop();
}
main().catch((error) => {
	log(`keeper fatal: ${error instanceof Error ? error.message : String(error)}`);
	try {
		if (existsSync(keeperStatePath(home))) unlinkSync(keeperStatePath(home));
	} catch {}
	process.exit(1);
});
//#endregion
export {};
