import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
//#region src/keeper.ts
/**
* 凭证守护进程：把 refresh_token 交给一个**常驻子进程**去续期。
*
* ## 为什么需要它
*
* CodeArts 签发的 STS token 有效期是**固定的 2 小时**（实测，见 `auth.ts` 的
* `REFRESH_SKEW_MS` 注释），而 refresh_token 有 30 天。插件自己的 `keepAliveLoop`
* 只在 DSH 运行时能跑 —— 用户晚上关掉 DSH，凭证两小时后就过期，第二天打开又要重新
* 登录。要跨过「DSH 没开」这段时间，续期动作必须发生在 DSH 之外，所以这里起一个
* 独立的常驻进程。
*
* ## 进程形态
*
* DSH Desktop 是 Electron，宿主 exe 可以直接当 Node 用：设置
* `ELECTRON_RUN_AS_NODE=1` 后启动它就是 node 24.21.0（已实测）。但**优先用宿主自带的
* 真 node.exe**（`resources/runtime/<runtime>/dependencies/node/bin/node.exe`）—— 宿主 exe 的
* 进程名是 `DeepSeek Harness.exe`，会被更新安装器当成「应用还在跑」而挡住更新
* （见 `bundledNodeExecutable`）。两者都不依赖用户装没装 node，也不引入任何原生依赖。
* 启动后 `detached` + `unref` + `stdio:'ignore'`，DSH 退出它不跟着退出（同样已实测）。
*
* ## 谁有权续期（重要）
*
* refresh_token 是**一次性的**：刷一次就轮换，另一份旧的就作废。如果守护进程和 DSH
* 插件同时续期，后刷的那次会拿着已作废的 token 失败，并把账号写成 `stale` —— 正是
* 「隔天就要重新登录」这个症状的成因之一。所以两者**互斥**：
*
* - 守护进程活着且心跳新鲜时，**由它独占续期**，插件自己不再刷，只从磁盘重读它写回
*   的结果；
* - 守护进程不在（被 kill、崩溃、从未开启）时，插件恢复自己刷。
*
* 判据就是心跳文件 `~/.dsh/.codearts-keeper.json` 的 `heartbeatAt` 与那个 `pid` 是否
* 还在 —— 光看文件不够，进程被 kill 时来不及写任何东西，文件会留成「看起来很新鲜」。
*
* @module dsh-codearts/keeper
*/
/** 心跳超过这么久没更新，就认为守护进程已经不在（它每 30 秒写一次）。 */
const KEEPER_STALE_MS = 9e4;
/** Windows 上探活要起一次 tasklist：给足超时，卡住就按「活着」处理。 */
const PID_PROBE_TIMEOUT_MS = 5e3;
/** 心跳写入间隔。 */
const KEEPER_HEARTBEAT_MS = 3e4;
/** 守护进程的续期节奏：每 20 分钟过一遍，与插件里的 `KEEP_ALIVE_INTERVAL_MS` 对齐。 */
const KEEPER_TICK_MS = 12e5;
function dshHome() {
	return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}
/** 心跳/状态文件：`~/.dsh/.codearts-keeper.json`。 */
function keeperStatePath(home) {
	return join(home ?? dshHome(), ".codearts-keeper.json");
}
/** 守护进程自己的日志（stdout 被 ignore 了，出问题只能看这里）。 */
function keeperLogPath(home) {
	return join(home ?? dshHome(), ".codearts-keeper.log");
}
/** 读状态文件；读不到/格式不对都返回 undefined（不抛）。 */
function readKeeperState(home) {
	try {
		const parsed = JSON.parse(readFileSync(keeperStatePath(home), "utf8"));
		if (typeof parsed.pid !== "number" || typeof parsed.heartbeatAt !== "number") return void 0;
		return {
			version: 1,
			pid: parsed.pid,
			startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : parsed.heartbeatAt,
			heartbeatAt: parsed.heartbeatAt,
			...parsed.pluginVersion === void 0 ? {} : { pluginVersion: parsed.pluginVersion },
			...parsed.lastPass === void 0 ? {} : { lastPass: parsed.lastPass }
		};
	} catch {
		return;
	}
}
function writeKeeperState(state, home) {
	try {
		writeFileSync(keeperStatePath(home), JSON.stringify(state, null, 2), { mode: 384 });
	} catch {}
}
/** 进程还在吗。信号 0 只探活，不真的发信号（Windows 上同样适用）。 */
/**
* 某个 pid 是否还活着。
*
* **不能用 `process.kill(pid, 0)`**：那个「发信号 0 只是探活」的约定只在 POSIX 上
* 成立。Windows 上 Node 的实现不看信号值，直接 `TerminateProcess` —— 探活会把目标
* 进程**当场杀掉**。这里的调用方是 `keeperStats()`，探的正是守护进程本身，用错实现
* 就成了「插件每查一次状态就杀一次 keeper」，而 keeper 一死插件就再也不自己续期。
*/
function pidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return true;
	if (process.platform !== "win32") try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
	try {
		const out = execFileSync("tasklist", [
			"/FI",
			`PID eq ${pid}`,
			"/NH"
		], {
			encoding: "utf8",
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			timeout: PID_PROBE_TIMEOUT_MS,
			windowsHide: true
		});
		return new RegExp(`\\b${pid}\\b`).test(out);
	} catch {
		return true;
	}
}
/** 状态文件的 mtime（用来判断账号文档是不是被守护进程改过）。 */
function keeperStats(home) {
	const state = readKeeperState(home);
	if (state === void 0) return { alive: false };
	return {
		alive: Date.now() - state.heartbeatAt <= 9e4 && pidAlive(state.pid),
		state
	};
}
/**
* 下一个 tick 最晚会在什么时候发生。
*
* 守护进程每 `KEEPER_TICK_MS` 跑一轮，但那一刻没在跑不代表它死了 —— 两轮之间就是
* 20 分钟的空窗。插件要判断「这一轮的续期该由谁来负责」，必须看这个时间点，而不是
* 只看 `alive`。
*
* 补了一点余量（`KEEPER_STALE_MS`）：tick 本身要读文档、逐号发请求，慢的时候能拖上
* 几十秒，卡在边界上会让插件抢在 keeper 落库前就把号刷了 —— 那正是要避免的双刷。
*/
function keeperNextPassAt(state) {
	if (state === void 0) return 0;
	return (state.lastPass?.at ?? state.startedAt) + KEEPER_TICK_MS + KEEPER_STALE_MS;
}
/** 守护进程的脚本路径：和当前 bundle 同目录的 `keeper-main.mjs`（tsdown 入口名）。 */
function keeperScriptPath() {
	return fileURLToPath(new URL("./keeper-main.mjs", import.meta.url));
}
/**
* 宿主自带的 node（`resources/runtime/<runtime>/dependencies/node/bin/node.exe`）。
*
* 为什么不直接用 `process.execPath`：那是宿主 exe，keeper 的进程名就成了
* `DeepSeek Harness.exe`。DSH 的更新安装器会枚举同名进程判断「应用是否已关闭」，
* 看到 keeper 就认为应用还在跑 —— 更新在十秒左右中止，而且安装器不会把应用拉回来
* （2026-11-16 实测：装 0.2.2-rc.3 时两次都是被这个挡住的）。
*
* 运行时目录名会随版本变（`primary-runtime` / `dsh-primary-runtime`），所以按目录枚举，
* 不把某一版的名字写死。拿不到就返回 undefined，由调用方退回宿主 exe。
*/
function bundledNodeExecutable() {
	const name = process.platform === "win32" ? "node.exe" : "node";
	const roots = [];
	const resources = process.resourcesPath;
	if (typeof resources === "string" && resources !== "") roots.push(resources);
	roots.push(join(dirname(process.execPath), "resources"));
	for (const root of roots) {
		const runtime = join(root, "runtime");
		let runtimes;
		try {
			runtimes = readdirSync(runtime);
		} catch {
			continue;
		}
		for (const runtimeName of runtimes) {
			const candidate = join(runtime, runtimeName, "dependencies", "node", "bin", name);
			if (existsSync(candidate)) return candidate;
		}
	}
}
/**
* 拿 `ELECTRON_RUN_AS_NODE` 这条路启动 node 所需的 exe。
*
* 优先级：宿主自己给的 `DSH_DESKTOP_NODE_EXECUTABLE`（Desktop 注入，最准）→
* 宿主自带的 node.exe（见 `bundledNodeExecutable`，进程名不会撞 DSH）→
* `process.execPath`（Electron 自己或普通 node 都适用）。
*/
function nodeLauncher() {
	const desktop = process.env.DSH_DESKTOP_NODE_EXECUTABLE;
	if (desktop !== void 0 && desktop !== "" && existsSync(desktop)) return {
		command: desktop,
		env: {
			...process.env,
			ELECTRON_RUN_AS_NODE: "1"
		}
	};
	const bundled = bundledNodeExecutable();
	if (bundled !== void 0) return {
		command: bundled,
		env: { ...process.env }
	};
	return {
		command: process.execPath,
		env: {
			...process.env,
			ELECTRON_RUN_AS_NODE: "1"
		}
	};
}
/**
* 这是 DSH 更新安装器在 `%TEMP%` 里建的插件目录吗。
*
* 安装器（NSIS）一启动就把自己签名的 `window-frame.dll` 解到 `%TEMP%\ns*.tmp\`。
* 用「目录名 + 那个 dll」两条一起判，用户装别的软件留下同名目录也不会误伤。
*/
function isDshInstallerTempDir(path) {
	if (!/^ns[\w.-]{2,}\.tmp$/i.test(basename(path))) return false;
	return existsSync(join(path, "window-frame.dll"));
}
/** 「让路」标记：keeper 为更新安装器主动退出时写，插件据此不把开关关掉。 */
function keeperHandoffPath(home) {
	return join(home ?? dshHome(), ".codearts-keeper.handoff");
}
function writeKeeperHandoff(reason, home) {
	try {
		writeFileSync(keeperHandoffPath(home), JSON.stringify({
			at: Date.now(),
			reason
		}), { mode: 384 });
	} catch {}
}
/** 最近发生过一次「为更新让路」的退出吗（默认 15 分钟内）。 */
function keeperHandoffRecent(home, maxAgeMs = 9e5) {
	try {
		const parsed = JSON.parse(readFileSync(keeperHandoffPath(home), "utf8"));
		return typeof parsed.at === "number" && Date.now() - parsed.at <= maxAgeMs;
	} catch {
		return false;
	}
}
function clearKeeperHandoff(home) {
	try {
		if (existsSync(keeperHandoffPath(home))) unlinkSync(keeperHandoffPath(home));
	} catch {}
}
/**
* 起一个守护进程。已经在跑就返回现有的那个（幂等，不重复起）。
*
* `detached` + `unref` + `stdio:'ignore'` 三件套缺一不可：少了任何一个，DSH 退出时
* 子进程会被一起带走（Windows 上尤其明显），守护也就没有意义了。
*/
function spawnKeeper(options) {
	if (!existsSync(options.scriptPath)) return {
		ok: false,
		reason: `keeper script missing: ${options.scriptPath}`
	};
	const running = keeperStats();
	if (running.alive && running.state !== void 0) return {
		ok: true,
		pid: running.state.pid
	};
	const { command, env } = nodeLauncher();
	try {
		const child = spawn(command, [
			options.scriptPath,
			"--home",
			dshHome()
		], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
			env: {
				...env,
				...options.pluginVersion === void 0 ? {} : { DSH_CODEARTS_PLUGIN_VERSION: options.pluginVersion }
			}
		});
		child.unref();
		if (child.pid === void 0) return {
			ok: false,
			reason: "spawn produced no pid"
		};
		return {
			ok: true,
			pid: child.pid
		};
	} catch (error) {
		return {
			ok: false,
			reason: error instanceof Error ? error.message : String(error)
		};
	}
}
/**
* 停掉守护进程。
*
* 先礼后兵：先请它自己退（它能顺手把状态文件标成已停），等一小会儿还在就直杀。
* 不管走哪条路，最后都把状态文件删掉 —— 留着它只会让下一次启动以为「已经在跑」。
*/
async function stopKeeper(home) {
	const state = readKeeperState(home);
	if (state === void 0 || !pidAlive(state.pid)) {
		clearKeeperState(home);
		return { ok: true };
	}
	try {
		writeFileSync(join(home ?? dshHome(), ".codearts-keeper.stop"), String(Date.now()), { mode: 384 });
	} catch {}
	const deadline = Date.now() + 3e3;
	while (Date.now() < deadline && pidAlive(state.pid)) await new Promise((resolve) => setTimeout(resolve, 100));
	if (pidAlive(state.pid)) try {
		process.kill(state.pid);
	} catch (error) {
		if (error?.code !== "ESRCH") return {
			ok: false,
			pid: state.pid,
			reason: error instanceof Error ? error.message : String(error)
		};
	}
	clearKeeperState(home);
	return {
		ok: true,
		pid: state.pid
	};
}
/** 删掉状态文件与停止标记。 */
function clearKeeperState(home) {
	for (const path of [keeperStatePath(home), join(home ?? dshHome(), ".codearts-keeper.stop")]) try {
		if (existsSync(path)) unlinkSync(path);
	} catch {}
}
/** 停止标记存在吗（守护进程每轮自查）。 */
function stopRequested(home) {
	return existsSync(join(home ?? dshHome(), ".codearts-keeper.stop"));
}
//#endregion
export { writeKeeperState as _, clearKeeperState as a, keeperLogPath as c, keeperStatePath as d, keeperStats as f, writeKeeperHandoff as g, stopRequested as h, clearKeeperHandoff as i, keeperNextPassAt as l, stopKeeper as m, KEEPER_STALE_MS as n, isDshInstallerTempDir as o, spawnKeeper as p, KEEPER_TICK_MS as r, keeperHandoffRecent as s, KEEPER_HEARTBEAT_MS as t, keeperScriptPath as u };
