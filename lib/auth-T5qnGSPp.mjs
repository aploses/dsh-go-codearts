import { createHash, createPrivateKey, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
//#region src/dpop.ts
/**
* DPoP（RFC 9449）证明 JWT：ES256 + P-256，供 oauth2/tokens 请求头使用。
* 翻译自 codearts2api 的 internal/upstream/dpop.go。
*
* 关键约束：refresh_token 与首次换取时的 DPoP 公钥绑定，刷新时必须复用同一
* 私钥，否则 STS 报 InvalidDPoPHeader。因此该私钥必须随 refresh_token 一起落盘。
*
* @module dsh-codearts/dpop
*/
const P256_ORDER = BigInt("0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551");
const P256_HALF = P256_ORDER >> 1n;
/** 生成新的 DPoP 私钥（JWK）。 */
function newDPoPPrivateJWK() {
	const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const jwk = privateKey.export({ format: "jwk" });
	return {
		kty: jwk.kty,
		crv: jwk.crv,
		x: jwk.x,
		y: jwk.y,
		d: jwk.d
	};
}
function privateKeyFromJWK(jwk) {
	return createPrivateKey({
		key: jwk,
		format: "jwk"
	});
}
function b64u(buf) {
	return Buffer.from(buf).toString("base64url");
}
/**
* 生成 DPoP proof JWT（htm=POST，htu=token 端点）。
* 低 S 归一化以兼容服务端校验。
*/
function signDpopProof(jwk, htu) {
	const key = privateKeyFromJWK(jwk);
	const header = {
		alg: "ES256",
		typ: "dpop+jwt",
		jwk: {
			kty: "EC",
			crv: "P-256",
			x: jwk.x,
			y: jwk.y
		}
	};
	const headerJSON = Buffer.from(JSON.stringify(header));
	const payload = {
		htm: "POST",
		htu,
		iat: Math.floor(Date.now() / 1e3),
		jti: randomBytes(16).toString("hex")
	};
	const payloadJSON = Buffer.from(JSON.stringify(payload));
	const input = `${b64u(headerJSON)}.${b64u(payloadJSON)}`;
	const sig = createSign("SHA256").update(input).sign({
		key,
		dsaEncoding: "ieee-p1363"
	});
	let s = sig.subarray(32, 64);
	let sBig = BigInt(`0x${s.toString("hex")}`);
	if (sBig > P256_HALF) {
		sBig = P256_ORDER - sBig;
		s = Buffer.from(sBig.toString(16).padStart(64, "0"), "hex");
	}
	return `${input}.${b64u(Buffer.concat([sig.subarray(0, 32), s]))}`;
}
//#endregion
//#region src/oauth.ts
/**
* CodeArts OAuth2（PKCE）登录 + 刷新，翻译自 codearts2api 的
* internal/server/oauth.go / cmd/login/main.go / internal/upstream/client.go。
*
* 登录：本地起 127.0.0.1 回调服务 → 浏览器跳 codearts.huaweicloud.com/authorize
* → 用户登录 → 华为回调带 code → 用 code + PKCE verifier + DPoP 私钥换
* security_token + 临时 AK/SK + refresh_token。
*
* 刷新：refresh_token 与 client_id、DPoP 私钥三者绑定，刷新时原样复用。
*
* @module dsh-codearts/oauth
*/
const CLIENT_ID = "codearts-agent";
const PLUGIN_NAME = "snap_AIIDE";
const PLUGIN_VERSION = "5.2.0";
const SNAP_HOST = "https://snap-access.cn-north-4.myhuaweicloud.com";
const STS_HOST = "https://sts.cn-north-4.myhuaweicloud.com";
const PORTAL = "https://codearts.huaweicloud.com/portal";
const REDIRECT_PATH = "/oauth/callback";
function defaultLoginConfig() {
	return {
		clientId: CLIENT_ID,
		snapHost: SNAP_HOST,
		stsHost: STS_HOST,
		portal: PORTAL
	};
}
function randomHex(n) {
	return randomBytes(n).toString("hex");
}
function pkce() {
	const verifier = base64url(randomBytes(64));
	return {
		verifier,
		challenge: createHash("sha256").update(verifier).digest("base64url"),
		method: "S256"
	};
}
function base64url(buf) {
	return buf.toString("base64url");
}
/** 构造华为授权页 URL（浏览器打开，用户登录后回调本机）。 */
function buildAuthorizeURL(cfg, ticketId, challenge, method, port) {
	const q = new URLSearchParams();
	q.set("theme", "2");
	q.set("locale", "zh-cn");
	q.set("uri_scheme", cfg.clientId);
	q.set("client_id", cfg.clientId);
	q.set("port", String(port));
	q.set("code_challenge", challenge);
	q.set("code_challenge_method", "SHA-256");
	q.set("ticket_id", ticketId);
	// 强制授权页重新走登录/选号流程：否则浏览器里留着华为云会话时，
	// 点「加账号」会被静默自动通过，直接登回旧号，看起来像换不了号。
	q.set("prompt", "login");
	q.set("plugin-name", PLUGIN_NAME);
	q.set("plugin-version", PLUGIN_VERSION);
	return `${cfg.portal}/authorize?${q.toString()}`;
}
/** 换 token 请求体：application/x-www-form-urlencoded（与华为 STS 一致）。 */
function buildTokenBody(cfg, params) {
	return new URLSearchParams({
		client_id: cfg.clientId,
		...params
	}).toString();
}
/**
* 华为 STS 的 token 端点错误。
*
* 必须把 HTTP 状态带出来：续期失败到底该不该把账号判死，全看这一层 —— 网络抖动 /
* 5xx / 429 是可以重试的，`invalid_grant`（refresh_token 真失效）才必须重新登录。
* 早先这里抛的是拼好的字符串，调用方只能整段 `catch {}`，于是任何一次抖动都会把
* 凭证永久写成 stale（issue #8）。
*/
var OAuthTokenError = class extends Error {
	status;
	body;
	constructor(action, status, body) {
		super(`${action === "refresh" ? "refresh token" : "exchange code"} failed: ${status} ${body}`);
		this.name = "OAuthTokenError";
		this.status = status;
		this.body = body;
	}
	/**
	* 凭证本身失效（只能重新登录），而不是这一趟请求/网络的问题。
	*
	* 4xx 里除了 408（超时）和 429（限流）都属于这一类：`invalid_grant` /
	* `invalid_request` / 401 / 403 重试多少次都是同一个结果。
	*/
	get permanent() {
		if (this.status === 408 || this.status === 429) return false;
		return this.status >= 400 && this.status < 500;
	}
	/**
	* refresh_token 已经被别处用掉（一次性令牌的轮换现象）。
	*
	* 这**不等于**凭证失效：守护进程（keeper）和插件各有一份同一账号的刷新权时，
	* 先刷的一方拿走了新令牌，后刷的一方必然撞上这个码。处理方式是重读磁盘拿新令牌
	* 再试，而不是把账号判死（2026-11-13 实测：判死的同时还把 keeper 刚写回来的新
	* refresh_token 覆盖成了旧的，只能重新登录）。
	*/
	get refreshTokenUsed() {
		if (this.status !== 400) return false;
		return this.body.includes("STS5.1806") || /has been used/i.test(this.body);
	}
};
/** 用授权 code 换 token。 */
async function exchangeCode(cfg, code, verifier, port, dpopJWK, abort) {
	const htu = `${cfg.stsHost}/v1/oauth2/tokens`;
	const dpop = signDpopProof(dpopJWK, htu);
	const body = buildTokenBody(cfg, {
		code,
		code_verifier: verifier,
		grant_type: "authorization_code",
		redirect_uri: `http://127.0.0.1:${port}${REDIRECT_PATH}`
	});
	const res = await fetch(`${htu}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			"DPoP": dpop,
			"plugin-name": PLUGIN_NAME,
			"plugin-version": PLUGIN_VERSION
		},
		body,
		signal: abort
	});
	if (!res.ok) {
		const text = await res.text();
		throw new OAuthTokenError("exchange", res.status, text);
	}
	return parseToken(await res.json(), dpopJWK, cfg.clientId);
}
/** 用 refresh_token 续期。 */
async function refreshToken(cfg, prev, abort) {
	const htu = `${cfg.stsHost}/v1/oauth2/tokens`;
	const dpop = signDpopProof(prev.dpopPrivateKey, htu);
	const body = buildTokenBody(cfg, {
		grant_type: "refresh_token",
		refresh_token: prev.refreshToken
	});
	const res = await fetch(`${htu}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			"DPoP": dpop,
			"plugin-name": PLUGIN_NAME,
			"plugin-version": PLUGIN_VERSION
		},
		body,
		signal: abort
	});
	if (!res.ok) {
		const text = await res.text();
		throw new OAuthTokenError("refresh", res.status, text);
	}
	return parseToken(await res.json(), prev.dpopPrivateKey, prev.clientId, prev);
}
function parseToken(json, dpopJWK, clientId, prev) {
	const cred = json.credentials ?? {};
	return {
		userId: json.user_id ?? prev?.userId ?? "",
		userName: json.user_name ?? prev?.userName ?? "",
		domainId: json.domain_id ?? prev?.domainId ?? "",
		securityToken: cred.security_token ?? cred.SecurityToken ?? "",
		accessKeyId: cred.access_key_id ?? cred.AccessKeyID ?? "",
		secretAccessKey: cred.secret_access_key ?? cred.SecretAccessKey ?? "",
		expiration: cred.expiration ?? cred.Expiration ?? "",
		refreshToken: json.refresh_token ?? json.RefreshToken ?? prev?.refreshToken ?? "",
		clientId,
		dpopPrivateKey: dpopJWK
	};
}
/**
* 华为登录后浏览器落回本机回调的落地页。
*
* 这一页本身没有任何后续逻辑：`code` 在响应发出的同一时刻就已交给等待队列
* （见 startLogin 里的 finish），token 交换完全在服务端做，页面关不关都不影响
* 登录结果。它只是 redirect_uri 必然要渲染的一个落点 —— 华为侧没有「登录成功」
* 页可停留，成功标志就是这一次 302 到 127.0.0.1。
*
* 卡片用 `window.open` 打开授权页，所以这个标签页能自己关掉；用户从卡片的
* 手动链接打开、或浏览器拦脚本关窗时 close 会失败，1.2s 后把提示换成「可关闭」。
*/
const CALLBACK_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CodeArts 登录</title>
<style>
  html,body{height:100%}
  body{margin:0;display:flex;align-items:center;justify-content:center;background:#fff;color:#1f2329;
    font:15px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
  p{margin:0;padding:24px;text-align:center}
</style>
</head>
<body>
<p id="msg">正在返回 DeepSeek Harness…</p>
<script>
  setTimeout(function () { try { window.close() } catch (e) {} }, 300)
  setTimeout(function () {
    var el = document.getElementById('msg')
    if (el) el.textContent = 'CodeArts 登录成功，本页可关闭，请回到 DeepSeek Harness。'
  }, 1200)
<\/script>
</body>
</html>`;
async function startLogin(cfg = defaultLoginConfig()) {
	const ticketId = randomHex(16);
	const { verifier, challenge, method } = pkce();
	const dpopJWK = newDPoPPrivateJWK();
	const codeCh = await new Promise((resolve) => {
		const server = http.createServer();
		const waiters = [];
		server.on("request", (req, res) => {
			const u = new URL(req.url ?? "/", "http://127.0.0.1");
			if (u.pathname !== REDIRECT_PATH) {
				res.writeHead(404).end();
				return;
			}
			const code = u.searchParams.get("code");
			const redirect = u.searchParams.get("redirect");
			if (!code && redirect) {
				res.writeHead(307, { Location: redirect }).end();
				return;
			}
			if (!code) {
				let body = "";
				req.on("data", (c) => body += c);
				req.on("end", () => {
					finish(new URLSearchParams(body).get("code"));
				});
				return;
			}
			finish(code);
			function finish(c) {
				res.writeHead(200, {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-store"
				});
				res.end(CALLBACK_HTML);
				if (c) for (const w of waiters.splice(0)) w(c);
			}
		});
		server.listen(0, "127.0.0.1", () => {
			const port = server.address().port;
			resolve({
				port,
				server,
				take: () => new Promise((r) => waiters.push(r))
			});
		});
	});
	const url = buildAuthorizeURL(cfg, ticketId, challenge, method, codeCh.port);
	const promise = (async () => {
		const timer = setTimeout(() => codeCh.server.close(), 3e5);
		try {
			return await exchangeCode(cfg, await codeCh.take(), verifier, codeCh.port, dpopJWK);
		} finally {
			clearTimeout(timer);
			codeCh.server.close();
		}
	})();
	return {
		url,
		port: codeCh.port,
		promise,
		close: () => codeCh.server.close()
	};
}
/** Windows 上探活要起一次 tasklist：超时按毫秒给足，卡住就按「活着」处理。 */
const PID_PROBE_TIMEOUT_MS = 5e3;
/** 抢锁的轮询间隔（带上少量抖动，避免两个进程同拍重试）。 */
const POLL_MS = 60;
/** 持锁期间的重申间隔：一次续期里超过这个时长没重申，别人就可以认定我们死了。 */
const RENEW_MS = 2e4;
/** 锁文件路径：与账号文档同目录，保证同一份凭证只有一个锁。 */
function refreshLockPath(home) {
	return join(home, ".codearts-refresh.lock");
}
const sleep$1 = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
* 判断某个 pid 是否还活着。
*
* **绝不能用 `process.kill(pid, 0)`**：这个技巧只在 POSIX 上成立。Windows 上 Node 的
* 实现不看信号值，直接用 `TerminateProcess` —— `kill(pid, 0)` 会把那个进程**直接杀掉**
* （实测：同步执行的两段代码互相探活，持锁那一段被当场干掉，锁一直留到 90 秒超时）。
* 续期锁要探的正是插件自己或守护进程，杀掉它们就是杀掉登录态本身。
*
* 这里改用 Windows 自带的 tasklist 查表；POSIX 上继续用 `kill(pid, 0)`。
*/
function pidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (process.platform !== "win32") try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
	if (pid === process.pid) return true;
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
		return /\b\d+/.test(out) && out.includes(String(pid));
	} catch {
		return true;
	}
}
/** 读锁文件；读不到/内容坏掉都返回 undefined（坏锁当成「可以清掉」）。 */
async function readLock(path) {
	try {
		const parsed = JSON.parse(await readFile(path, "utf8"));
		if (typeof parsed.pid === "number" && typeof parsed.at === "number") return {
			pid: parsed.pid,
			at: parsed.at
		};
	} catch {}
}
/**
* 这个锁还能不能算数。
*
* pid 复用是 Windows 上的真实风险：被 kill 的进程留下的 pid 很快会分给新进程，
* 只看 `pidAlive` 会把死锁当成活锁，永远抢不到。所以「pid 还活着」也要配上
* `at` 在合理范围内才算活着。
*/
function isStale(lock, now) {
	if (now - lock.at > 9e4) return true;
	return !pidAlive(lock.pid);
}
/**
* 清掉一个陈旧锁。
*
* 删之前重读一次内容、和刚才判定时逐字段比对：中间可能有人刚抢到新锁，
* 那就不许删（删了会让两个进程同时持锁，比不加锁更糟）。
*/
async function breakStale(path, seen) {
	const now = await readLock(path);
	if (now !== void 0 && seen !== void 0 && (now.pid !== seen.pid || now.at !== seen.at)) return;
	try {
		await unlink(path);
	} catch {}
}
/**
* 抢锁。拿到了返回释放函数，等不到返回 undefined。
*
* 调用方**必须**在 `finally` 里释放（或依赖它自己超时 —— 不释放只是让别人多等
* 一个 `REFRESH_LOCK_STALE_MS`，不会把锁永久卡死）。
*/
async function acquireRefreshLock(path, options = {}) {
	const now = options.now ?? Date.now;
	const deadline = now() + (options.waitMs ?? 2e4);
	for (;;) {
		const payload = {
			pid: process.pid,
			at: now()
		};
		let handle;
		try {
			handle = await open(path, "wx", 384);
			await handle.writeFile(JSON.stringify(payload));
			await handle.close();
			handle = void 0;
			return releaser(path, payload);
		} catch (error) {
			await handle?.close().catch(() => {});
			if (error?.code !== "EEXIST") return;
		}
		const held = await readLock(path);
		if (held === void 0 || isStale(held, now())) {
			await breakStale(path, held);
			continue;
		}
		if (now() >= deadline) return void 0;
		await sleep$1(POLL_MS + Math.floor(Math.random() * POLL_MS));
	}
}
function releaser(path, payload) {
	let released = false;
	const renew = setInterval(() => {
		if (released) return;
		payload.at = Date.now();
		writeFile(path, JSON.stringify(payload), { mode: 384 }).then(() => utimes(path, /* @__PURE__ */ new Date(), /* @__PURE__ */ new Date())).catch(() => {});
	}, RENEW_MS);
	renew.unref?.();
	return async () => {
		if (released) return;
		released = true;
		clearInterval(renew);
		const now_ = await readLock(path);
		if (now_ !== void 0 && now_.pid !== payload.pid) return;
		try {
			await unlink(path);
		} catch {}
	};
}
/**
* 拿着锁做一件事。
*
* 拿不到锁返回 `undefined` —— 调用方据此知道「这一轮没轮到我们，什么都不用做」，
* 而不是把「没刷成」当成「刷新失败」（后者会误判 stale）。
*/
async function withRefreshLock(path, fn, options = {}) {
	const release = await acquireRefreshLock(path, options);
	if (release === void 0) {
		options.onBusy?.();
		return;
	}
	try {
		return await fn();
	} finally {
		await release();
	}
}
//#endregion
//#region src/auth.ts
/**
* CodeArts credential store.
*
* 真实 CodeArts 桌面端聊天需要：STS `security_token` + 临时 AK/SK（HMAC 签名）
* + refresh_token（绑定 DPoP 私钥用于续期）。本模块持久化这全套 OAuth 凭证，
* 并提供自动续期。同时也保留"手动粘贴 security_token"的兜底（但无 AK/SK 时只能
* 作为降级态，聊天会被 APIG 拒）。
*
* @module dsh-codearts/auth
*/
/** 福利领取的上限；失败无所谓，卡住登录才是问题。 */
const CLAIM_TIMEOUT_MS = 15e3;
/** 两条凭证里较新的一条（`storedAt` 缺失视为最旧）。 */
function newerCredential(a, b) {
	const at = typeof a.storedAt === "number" ? a.storedAt : 0;
	return (typeof b.storedAt === "number" ? b.storedAt : 0) > at ? b : a;
}
/** 从 OAuthToken 落库。 */
function credentialFromOAuth(t, label) {
	return {
		token: t.securityToken,
		accessKeyId: t.accessKeyId,
		secretAccessKey: t.secretAccessKey,
		refreshToken: t.refreshToken,
		dpopPrivateKey: t.dpopPrivateKey,
		clientId: t.clientId,
		expiration: t.expiration,
		userId: t.userId,
		userName: t.userName,
		domainId: t.domainId,
		label: label ?? t.userName ?? t.userId,
		storedAt: Date.now()
	};
}
function codeartsAuthPath(home) {
	const base = home ?? process.env.DSH_HOME ?? join(homedir(), ".dsh");
	return join(base, ".codearts-auth.json");
}
async function loadCredential(path) {
	try {
		const raw = await readFile(path, "utf8");
		const parsed = JSON.parse(raw);
		if (typeof parsed.token !== "string" || parsed.token.length === 0) return void 0;
		return {
			...parsed,
			token: parsed.token
		};
	} catch {
		return;
	}
}
/** 原子写一个 JSON 文件（0600）。 */
async function writeJsonAtomic(path, value) {
	await mkdir(dirname(path), { recursive: true });
	const body = JSON.stringify(value, null, 2);
	const tmp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`;
	try {
		await writeFile(tmp, body, { mode: 384 });
		await chmod(tmp, 384).catch(() => {});
		await rename(tmp, path);
	} catch {
		await unlink(tmp).catch(() => {});
		await writeFile(path, body, { mode: 384 });
	}
}
async function saveCredential(path, cred) {
	await writeJsonAtomic(path, cred);
}
async function clearCredential(path) {
	try {
		await unlink(path);
	} catch {}
}
/**
* 领取限时福利（幂等）；无 AK/SK 时静默跳过。
*
* 必须带超时：领取失败不该拖住登录/续期。早先没传 signal，claimBenefit 的
* fetch 就没有任何超时 —— 福利接口一旦不响应，ensureFresh() 永远不返回，
* 跟着卡死的是整个聊天请求。
*/
async function claimIfPossible(cred) {
	if (!cred.accessKeyId || !cred.secretAccessKey) return;
	try {
		const { claimBenefit } = await import("./upstream-Cr5tUI75.mjs").then((n) => n.z);
		await claimBenefit({
			token: cred.token,
			accessKeyId: cred.accessKeyId,
			secretAccessKey: cred.secretAccessKey,
			securityToken: cred.token
		}, AbortSignal.timeout(CLAIM_TIMEOUT_MS));
	} catch {}
}
/**
* 续期判定：距过期不足这个时长就去刷。
*
* 上游签发的 token 有效期是**固定的 2 小时**（实测 2026-11-10：落库 09:44:01、
* 过期 11:44:00），不会因为「一直在用」而顺延。所以「能连续十几天不用登录」
* 的前提是**总有人在过期前把它续掉**，一旦长时间没有请求进来（比如晚上关了 DSH
* 超过两小时），第二天必然过期 —— 表现就是「隔天就要重新登录」。
*
* 原先这里是 5 分钟，等于只在最后一刻才补救：进程稍一停顿、或者那 5 分钟里恰好
* 没有请求，这次续期窗口就整个错过了。放宽到 30 分钟，配合后台保活定时器
* （见 index.ts 的 keepAliveLoop），只要 DSH 开着就几乎不可能真的到期。
*/
const REFRESH_SKEW_MS = 18e5;
/**
* 一次续期最多试几次。
*
* 只对「可能自己好」的失败（网络、超时、5xx、429）重试；`invalid_grant` 这类
* 试多少次都一样，第一趟就收工。issue #8 之前是「任何失败一次就落 stale」，
* 一次网络抖动 = 永久失效，只能重新登录。
*/
const REFRESH_MAX_ATTEMPTS = 3;
/** 重试退避基数（250ms → 750ms），总等待不到 1 秒，不给请求路径添负担。 */
const REFRESH_RETRY_BASE_MS = 250;
/**
* 瞬时失败用尽重试后，多久内不再碰 refresh_token。
*
* 不设这个闸门的话，token 已过期时每个请求都会再刷一遍 —— 上游抖动期间会把
* 一次性 refresh_token 反复烧掉，把「暂时失败」放大成「真的失效」。
*/
const REFRESH_TRANSIENT_BLOCK_MS = 6e4;
/**
* `STS5.1806`（refresh_token 已被用掉）连续撞上几次才判死。
*
* 这个码本身**不能**证明凭证坏了：另一个写入方（守护进程）恰好先用掉了同一个令牌，
* 撞上的这一方手里拿的就是旧值。绝大多数情况下下一轮重读磁盘就能拿到新令牌。
* 连续 3 次、每次之间隔一个瞬时冷却还都是这个结果，才算真的没救了 ——
* 早先一次就判死，2026-11-18 00:06 两个号同时被误杀（见 `refresh-lock.ts` 的说明）。
*/
const REFRESH_USED_MAX_STREAK = 3;
/** 失败是不是「凭证真的没了」；只有这一类才允许写 `stale`。 */
function isPermanentRefreshFailure(error) {
	return error instanceof OAuthTokenError && error.permanent;
}
/** 失败是不是「refresh_token 被别处用掉了」（一次性令牌轮换，可以重读磁盘恢复）。 */
function isRefreshTokenUsed(error) {
	return error instanceof OAuthTokenError && error.refreshTokenUsed;
}
/** 日志里只放原因与状态码，别把整段响应体抄进去（可能有账号信息）。 */
function describeRefreshFailure(error) {
	if (error instanceof OAuthTokenError) return `HTTP ${error.status} ${error.body.slice(0, 200)}`;
	return error instanceof Error ? error.message : String(error);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var CodeArtsCredentialStore = class {
	_current;
	_path;
	/** 正在进行的刷新。并发请求必须共用它，不能各刷一次。 */
	_inflight;
	/** 瞬时失败后的冷却：这之前不再拿 refresh_token 去撞上游。 */
	_refreshBlockedUntil = 0;
	/** 续期失败的落地日志（由宿主注入；测试里没有就是静默）。 */
	log;
	/**
	* 凭证代际。重登/清除会推进它，让还在飞的刷新发现自己过期，
	* 从而不把刷新结果写回去覆盖掉刚拿到的新凭证。
	*/
	_gen = 0;
	/** 作废在飞的刷新；任何直接写凭证的路径都要先调它。 */
	invalidateInflight() {
		this._gen += 1;
		this._inflight = void 0;
		this._refreshBlockedUntil = 0;
	}
	constructor(path, log) {
		this._path = path;
		this.log = log;
	}
	setPath(path) {
		this.invalidateInflight();
		this._current = void 0;
		this._path = path;
	}
	/** 给 shim 用：返回签名所需全套。 */
	async resolve() {
		const cred = await this.ensureFresh();
		if (cred === void 0) return void 0;
		return {
			token: cred.token,
			accessKeyId: cred.accessKeyId,
			secretAccessKey: cred.secretAccessKey,
			securityToken: cred.token
		};
	}
	async current() {
		return this._current ??= await loadCredential(this._path);
	}
	/** 从 OAuth 登录结果落库。 */
	async setFromOAuth(t, label) {
		this.invalidateInflight();
		const cred = credentialFromOAuth(t, label);
		await saveCredential(this._path, cred);
		this._current = cred;
		await this.claimIfPossible(cred);
	}
	/** 领取限时福利（幂等）；无 AK/SK 时静默跳过。 */
	async claimIfPossible(cred) {
		await claimIfPossible(cred);
	}
	/** 手动粘贴 security_token（降级态，无 AK/SK）。 */
	async set(token, label) {
		this.invalidateInflight();
		const cred = {
			token: token.trim(),
			label,
			storedAt: Date.now()
		};
		await saveCredential(this._path, cred);
		this._current = cred;
	}
	async clear() {
		this.invalidateInflight();
		this._current = void 0;
		await clearCredential(this._path);
	}
	async hasCredential() {
		return await this.current() !== void 0;
	}
	/**
	* 自动续期：若距过期不足 `REFRESH_SKEW_MS` 且具备 refresh 条件，则刷新并落库。
	* 返回当前（可能已刷新）凭证。
	*/
	async ensureFresh() {
		const gen = this._gen;
		const cred = this._current ?? await loadCredential(this._path);
		if (this._gen !== gen) return this._current;
		this._current = cred;
		if (!cred) return void 0;
		if (!cred.refreshToken || !cred.dpopPrivateKey || !cred.clientId) return cred;
		const exp = cred.expiration ? Date.parse(cred.expiration) : NaN;
		if (!(Number.isNaN(exp) ? false : exp - Date.now() < REFRESH_SKEW_MS)) return cred;
		if (Date.now() < this._refreshBlockedUntil) return cred;
		return (await this.runRefresh(cred)).cred;
	}
	/** 真正去刷一次；失败按错误类别决定「重试 / 冷却 / 落 stale」。 */
	async runRefresh(cred) {
		return this._inflight ??= this.refresh(cred, {
			refreshToken: cred.refreshToken ?? "",
			dpopPrivateKey: cred.dpopPrivateKey,
			clientId: cred.clientId ?? ""
		}).finally(() => {
			this._inflight = void 0;
		});
	}
	async refresh(cred, mat) {
		const gen = this._gen;
		/**
		* 这次刷新的结果还能不能往回写。光看代际号不够：重登是异步落库的，可能在
		* 本次刷新启动**之后**才把 _current 换掉，那时代际号已经来不及拦。所以还要
		* 确认「当前凭证仍然是这次刷新的那一份」。
		*/
		const stillCurrent = () => this._gen === gen && this._current === cred;
		let lastError;
		for (let attempt = 1; attempt <= REFRESH_MAX_ATTEMPTS; attempt += 1) try {
			const next = credentialFromOAuth(await refreshToken(defaultLoginConfig(), {
				userId: cred.userId ?? "",
				userName: cred.userName ?? "",
				domainId: "",
				securityToken: cred.token,
				accessKeyId: cred.accessKeyId ?? "",
				secretAccessKey: cred.secretAccessKey ?? "",
				expiration: cred.expiration ?? "",
				refreshToken: mat.refreshToken,
				clientId: mat.clientId,
				dpopPrivateKey: mat.dpopPrivateKey
			}), cred.label);
			this._refreshBlockedUntil = 0;
			if (!stillCurrent()) return {
				ok: true,
				cred: next
			};
			await saveCredential(this._path, next);
			this._current = next;
			await this.claimIfPossible(next);
			return {
				ok: true,
				cred: next
			};
		} catch (error) {
			lastError = error;
			if (isPermanentRefreshFailure(error)) break;
			this.log?.(`[dsh-codearts] refresh ${cred.label ?? "account"} attempt ${attempt}/${REFRESH_MAX_ATTEMPTS} failed (transient): ${describeRefreshFailure(error)}`);
			if (attempt < REFRESH_MAX_ATTEMPTS) await sleep(REFRESH_RETRY_BASE_MS * 2 ** (attempt - 1));
		}
		const used = isRefreshTokenUsed(lastError);
		const permanent = !used && isPermanentRefreshFailure(lastError);
		const reason = describeRefreshFailure(lastError);
		if (permanent) cred.stale = true;
		else if (used) this._refreshBlockedUntil = Date.now() + 1e4;
		else this._refreshBlockedUntil = Date.now() + REFRESH_TRANSIENT_BLOCK_MS;
		this.log?.(`[dsh-codearts] refresh ${cred.label ?? "account"} failed (${permanent ? "permanent, marked stale" : used ? "refresh token already used elsewhere, will reload" : `transient, retry in ${Math.round(REFRESH_TRANSIENT_BLOCK_MS / 1e3)}s`}): ${reason}`);
		if (!stillCurrent()) return {
			ok: false,
			cred: this._current,
			permanent,
			reason
		};
		this._current = cred;
		if (permanent) try {
			await saveCredential(this._path, cred);
		} catch {}
		return {
			ok: false,
			cred,
			permanent,
			reason
		};
	}
};
/**
* 手工粘贴 token 的降级账号固定用这个 id：再粘一次是**覆盖**，而不是又加一个。
*/
const MANUAL_ACCOUNT_ID = "manual";
function codeartsAccountsPath(home) {
	const base = home ?? process.env.DSH_HOME ?? join(homedir(), ".dsh");
	return join(base, ".codearts-accounts.json");
}
/**
* 续期失败的落地日志路径。
*
* 宿主对插件 `info`/`debug` 日志没有出口，`warn` 会弹系统通知，所以「续期为什么失败」
* 只能写插件自己的文件。只记原因、状态码和是否落 stale，不含任何 token。
*/
function codeartsRefreshLogPath(home) {
	const base = home ?? process.env.DSH_HOME ?? join(homedir(), ".dsh");
	return join(base, ".codearts-refresh.log");
}
/**
* 槽位取证日志路径（只有 `DSH_CODEARTS_DEBUG=1` 时才写）。
*
* 记 acquire/release 的时间点与在飞计数，用来证实或排除「本地槽位泄漏」
* （issue #8）。默认关闭：正常使用不需要这份噪音。
*/
function codeartsDebugLogPath(home) {
	const base = home ?? process.env.DSH_HOME ?? join(homedir(), ".dsh");
	return join(base, ".codearts-debug.log");
}
/**
* 账号的自然键，按稳定性依次退让：
*
* 1. `userId` —— 最理想，同一个人永远同一个键。
* 2. `userName`。
* 3. **DPoP 公钥**。实测上游的 token 响应里 `user_id` / `user_name` **都是空串**
*    （2026-09-30 用真实账号核对），所以前两级拿不到。DPoP 密钥由每次登录生成、
*    续期时原样复用，因此「同一次登录」内稳定、不同账号必然不同 —— 比拿 token
*    做键好，因为 token 每次续期都会轮换。
* 4. 最后才退回 token 哈希（手工粘贴的降级凭证没有 DPoP 密钥）。
*
* 已知代价：上游不给稳定身份，所以**对同一个账号重新登录**会被当成新账号，
* 旧条目会自己失效（凭据被拒 → 停用）并可在卡片上删掉。
*/
function accountIdOf(cred) {
	if (typeof cred.userId === "string" && cred.userId !== "") return cred.userId;
	if (typeof cred.userName === "string" && cred.userName !== "") return cred.userName;
	const jwk = cred.dpopPrivateKey;
	if (jwk !== void 0 && typeof jwk.x === "string" && typeof jwk.y === "string") return `k${createHash("sha256").update(`${jwk.x}.${jwk.y}`).digest("hex").slice(0, 15)}`;
	return `t${createHash("sha256").update(cred.token).digest("hex").slice(0, 15)}`;
}
function summarizeAccount(id, cred) {
	return {
		id,
		...cred.label === void 0 ? {} : { label: cred.label },
		...cred.userName === void 0 ? {} : { userName: cred.userName },
		...cred.expiration === void 0 ? {} : { expiration: cred.expiration },
		...cred.storedAt === void 0 ? {} : { storedAt: cred.storedAt },
		stale: cred.stale === true,
		signable: typeof cred.accessKeyId === "string" && cred.accessKeyId !== "" && typeof cred.secretAccessKey === "string" && cred.secretAccessKey !== "",
		paused: cred.paused === true,
		pinned: cred.pinned === true
	};
}
/**
* 单个账号的内存状态与续期。
*
* 每个账号一份、互不干扰。`refresh_token` 是一次性的，上游在刷新时会轮换它：
* 同一账号内并发刷新会烧掉它、并让失败的那次把 `stale` 盖在成功那次刚拿到的
* 凭证上，登录态就此写死（本机真实踩过一次）。所以这里保留单凭证时代验证过的
* 「单飞 + 代际」两条保护，只是作用域缩到单个账号。
*/
var AccountSlot = class {
	_cred;
	_inflight;
	_gen = 0;
	persist;
	log;
	/** 跨进程续期锁的路径（由 store 注入；单凭证时代用默认目录）。 */
	lockPath;
	/** 瞬时失败后的冷却：这之前不再拿 refresh_token 去撞上游。 */
	_refreshBlockedUntil = 0;
	/** 最近一次续期失败的类型，供 store 判断要不要「重读磁盘再试一次」。 */
	_lastFailure;
	/** `STS5.1806` 连续撞了几次（成功一次就清零）；见 `REFRESH_USED_MAX_STREAK`。 */
	_usedStreak = 0;
	constructor(cred, persist, log, lockPath) {
		this._cred = cred;
		this.persist = persist;
		this.log = log;
		this.lockPath = lockPath ?? refreshLockPath(dirname(codeartsAccountsPath()));
	}
	get credential() {
		return this._cred;
	}
	/** 最近一次续期失败的类型（只在失败后读；下一次成功会清空）。 */
	get lastFailure() {
		return this._lastFailure;
	}
	/**
	* 这一份凭证是不是真的完了。
	*
	* `_lastFailure === 'used'` 只代表「这一趟撞上了已用过的令牌」，还要看连续撞了几次：
	* 一两次是并发轮换的正常现象，重读磁盘就能恢复。
	*/
	get exhausted() {
		if (this._cred.stale === true) return true;
		if (this._lastFailure === "permanent") return true;
		return this._lastFailure === "used" && this._usedStreak >= REFRESH_USED_MAX_STREAK;
	}
	/** 把这份凭证标成 stale 并落库（store 在「令牌被别人用掉且磁盘也没有更新」时调）。 */
	async markStale() {
		if (this._cred.stale === true) return;
		this._cred = {
			...this._cred,
			stale: true
		};
		await this.persist(this._cred);
	}
	/** 账号被替换或删除：作废在飞的刷新，别让它回头写回旧值。 */
	invalidate() {
		this._gen += 1;
		this._inflight = void 0;
		this._refreshBlockedUntil = 0;
	}
	async ensureFresh() {
		const cred = this._cred;
		if (cred.stale === true) return cred;
		if (!cred.refreshToken || !cred.dpopPrivateKey || !cred.clientId) return cred;
		const exp = cred.expiration ? Date.parse(cred.expiration) : NaN;
		if (!(Number.isNaN(exp) ? false : exp - Date.now() < REFRESH_SKEW_MS)) return cred;
		if (Date.now() < this._refreshBlockedUntil) return cred;
		await this.runRefresh(cred);
		return this._cred;
	}
	/**
	* 不管还剩多久，立刻续期一次。
	*
	* 给上游回 `invalid_iam_token` 时用：token 可能被提前作废（另一个客户端续期、
	* 上游轮换），而 `expiration` 还写着几小时之后，`ensureFresh` 根本不会动。
	* 仍然走单飞，避免并发请求把一次性的 refresh_token 烧掉。
	*
	* **失败返回 undefined**：调用方拿它判断「要不要用同一个号重试」。以前失败也
	* 返回凭据（已 stale 的旧 token），`!== undefined` 恒成立 ⇒ 必然拿死 token 再打
	* 一次上游（issue #8 的第二个根因）。
	*/
	async forceRefresh() {
		const cred = this._cred;
		if (cred.stale === true) return void 0;
		if (!cred.refreshToken || !cred.dpopPrivateKey || !cred.clientId) return void 0;
		if (Date.now() < this._refreshBlockedUntil) return void 0;
		const outcome = await this.runRefresh(cred);
		return outcome.ok ? outcome.cred : void 0;
	}
	/**
	* 复验一个被判 stale 的账号：拿 refresh_token 再试一次。
	*
	* 只给后台保活循环用（20 分钟一轮）。为什么需要：1.3.0 及以前只要有**一次**续期
	* 失败就永久落 stale，网络抖动也会 —— 那些被误判的账号不该逼用户重新登录。
	* 真的 invalid_grant 会继续失败，一轮只多一个请求，代价可以忽略。
	*/
	async verifyStale() {
		const cred = this._cred;
		if (this._cred.stale === true) {
			if (!cred.refreshToken || !cred.dpopPrivateKey || !cred.clientId) return false;
			if (Date.now() < this._refreshBlockedUntil) return false;
			const outcome = await this.refresh(cred, {
				refreshToken: cred.refreshToken,
				dpopPrivateKey: cred.dpopPrivateKey,
				clientId: cred.clientId
			});
			if (outcome.ok) this._cred = outcome.cred;
			return outcome.ok;
		}
		if (!cred.refreshToken || !cred.dpopPrivateKey || !cred.clientId) return false;
		if (Date.now() < this._refreshBlockedUntil) return false;
		const outcome = await this.refresh(cred, {
			refreshToken: cred.refreshToken,
			dpopPrivateKey: cred.dpopPrivateKey,
			clientId: cred.clientId
		});
		if (outcome.ok) this._cred = outcome.cred;
		return outcome.ok;
	}
	/**
	* 单飞执行一次续期，**并在跨进程文件锁里做**。
	*
	* 单飞只挡得住同一进程内的并发；守护进程（`keeper-main.ts`）是另一个进程，
	* 它和我们各持一份同一个账号的 refresh_token，同时刷必然有一方撞上 `STS5.1806`。
	* 锁保证「同一时刻只有一个进程拿 refresh_token 去撞上游」。拿不到锁（对方正在刷）
	* 就当这一轮没轮到我们：不写 stale，只冷却一会儿等下一轮重读磁盘拿它写回的新令牌。
	*/
	async runRefresh(cred) {
		return this._inflight ??= this.refreshLocked(cred).finally(() => {
			this._inflight = void 0;
		});
	}
	async refreshLocked(cred) {
		const outcome = await withRefreshLock(this.lockPath, () => this.refresh(cred, {
			refreshToken: cred.refreshToken ?? "",
			dpopPrivateKey: cred.dpopPrivateKey,
			clientId: cred.clientId ?? ""
		}), { onBusy: () => {
			this._refreshBlockedUntil = Date.now() + REFRESH_TRANSIENT_BLOCK_MS;
			this.log?.(`[dsh-codearts] refresh ${cred.label ?? "account"} skipped: another process holds the refresh lock, will reload from disk`);
		} });
		if (outcome !== void 0) return outcome;
		this._refreshBlockedUntil = Date.now() + REFRESH_TRANSIENT_BLOCK_MS;
		return {
			ok: false,
			cred: this._cred,
			permanent: false,
			reason: "refresh lock busy"
		};
	}
	async refresh(cred, mat) {
		const gen = this._gen;
		const stillCurrent = () => this._gen === gen && this._cred === cred;
		let lastError;
		for (let attempt = 1; attempt <= REFRESH_MAX_ATTEMPTS; attempt += 1) try {
			const next = credentialFromOAuth(await refreshToken(defaultLoginConfig(), {
				userId: cred.userId ?? "",
				userName: cred.userName ?? "",
				domainId: "",
				securityToken: cred.token,
				accessKeyId: cred.accessKeyId ?? "",
				secretAccessKey: cred.secretAccessKey ?? "",
				expiration: cred.expiration ?? "",
				refreshToken: mat.refreshToken,
				clientId: mat.clientId,
				dpopPrivateKey: mat.dpopPrivateKey
			}), cred.label);
			this._refreshBlockedUntil = 0;
			this._lastFailure = void 0;
			this._usedStreak = 0;
			if (!stillCurrent()) return {
				ok: true,
				cred: next
			};
			await this.persist(next);
			this._cred = next;
			await claimIfPossible(next);
			return {
				ok: true,
				cred: next
			};
		} catch (error) {
			lastError = error;
			if (isPermanentRefreshFailure(error) || isRefreshTokenUsed(error)) break;
			this.log?.(`[dsh-codearts] refresh ${cred.label ?? "account"} attempt ${attempt}/${REFRESH_MAX_ATTEMPTS} failed (transient): ${describeRefreshFailure(error)}`);
			if (attempt < REFRESH_MAX_ATTEMPTS) await sleep(REFRESH_RETRY_BASE_MS * 2 ** (attempt - 1));
		}
		const used = isRefreshTokenUsed(lastError);
		const permanent = !used && isPermanentRefreshFailure(lastError);
		const reason = describeRefreshFailure(lastError);
		if (used) {
			this._usedStreak += 1;
			this._lastFailure = "used";
			this._refreshBlockedUntil = Date.now() + REFRESH_TRANSIENT_BLOCK_MS;
			this.log?.(`[dsh-codearts] refresh ${cred.label ?? "account"} hit a used refresh token (${this._usedStreak}/${REFRESH_USED_MAX_STREAK}), reloading from disk`);
			if (!stillCurrent()) return {
				ok: false,
				cred: this._cred,
				permanent: false,
				reason
			};
			this._cred = cred;
			return {
				ok: false,
				cred,
				permanent: false,
				reason
			};
		}
		this._usedStreak = 0;
		if (permanent) {
			this._lastFailure = "permanent";
			cred.stale = true;
		} else {
			this._lastFailure = "transient";
			this._refreshBlockedUntil = Date.now() + REFRESH_TRANSIENT_BLOCK_MS;
		}
		this.log?.(`[dsh-codearts] refresh ${cred.label ?? "account"} failed (${used ? "refresh token already used elsewhere, will reload from disk" : permanent ? "permanent, marked stale" : `transient, retry in ${Math.round(REFRESH_TRANSIENT_BLOCK_MS / 1e3)}s`}): ${reason}`);
		if (!stillCurrent()) return {
			ok: false,
			cred: this._cred,
			permanent,
			reason
		};
		this._cred = cred;
		if (permanent) try {
			await this.persist(cred);
		} catch {}
		return {
			ok: false,
			cred,
			permanent,
			reason
		};
	}
};
/**
* 读账号文档。
*
* 导出给守护进程（`keeper-main.ts`）用：它跑在 DSH 之外的独立进程里，只做「读文档 →
* 续期 → 写回」这一件事，不需要 `CodeArtsAccountStore` 那套槽位/冷却/单飞状态。
*/
async function readAccountDocument(path) {
	try {
		const parsed = JSON.parse(await readFile(path, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return void 0;
		const accounts = parsed.accounts ?? {};
		const order = Array.isArray(parsed.order) ? parsed.order.filter((id) => typeof id === "string") : [];
		for (const id of Object.keys(accounts)) if (!order.includes(id)) order.push(id);
		return {
			version: 1,
			order,
			accounts
		};
	} catch {
		return;
	}
}
/** 多账号凭证存储：一个账号一份槽位，共用一个文档文件。 */
var CodeArtsAccountStore = class {
	_doc;
	_slots = /* @__PURE__ */ new Map();
	_loading;
	/** 落库串行化：多个账号的续期可能同时想写同一个文档。 */
	_writeChain = Promise.resolve();
	path;
	/** 旧版单凭证文件；新文档不存在时把它收编成第一个账号。 */
	legacyPath;
	/** 续期失败的落地日志（由宿主注入；测试里没有就是静默）。 */
	log;
	constructor(path, legacyPath, options = {}) {
		this.path = path;
		this.legacyPath = legacyPath ?? join(dirname(path), ".codearts-auth.json");
		this.log = options.log;
	}
	/**
	* 所有槽位共用的跨进程续期锁（与守护进程同一个文件）。
	*
	* 注意是**整个文档一把锁**，不是每个账号一把：`AccountSlot` 是先刷后整份写回的，
	* 两个账号同时在刷会让后写的那次把前一个刚轮换出来的 refresh_token 覆盖掉。
	* 一把锁的代价只是多账号时串行几秒，换来的是不可能互相踩。
	*/
	slotLockPath() {
		return refreshLockPath(dirname(this.path));
	}
	async loaded() {
		this._loading ??= this.load();
		return this._loading;
	}
	async load() {
		const doc = await readAccountDocument(this.path);
		if (doc !== void 0) {
			this.adopt(doc);
			return;
		}
		const legacy = await loadCredential(this.legacyPath);
		const fresh = {
			version: 1,
			order: [],
			accounts: {}
		};
		if (legacy !== void 0) {
			const id = accountIdOf(legacy);
			fresh.order.push(id);
			fresh.accounts[id] = legacy;
		}
		this.adopt(fresh);
		if (legacy !== void 0) await this.persistDoc();
	}
	adopt(doc) {
		this._doc = doc;
		this._slots.clear();
		const lockPath = this.slotLockPath();
		for (const [id, cred] of Object.entries(doc.accounts)) this._slots.set(id, new AccountSlot(cred, this.persisterFor(id), this.log, lockPath));
	}
	persisterFor(id) {
		return async (cred) => {
			if (this._doc === void 0) return;
			this._doc.accounts[id] = cred;
			await this.persistDoc();
		};
	}
	persistDoc() {
		const snapshot = this._doc;
		const write = async () => {
			if (snapshot !== void 0) await writeJsonAtomic(this.path, snapshot);
		};
		this._writeChain = this._writeChain.then(write, write);
		return this._writeChain;
	}
	/** 按展示顺序返回账号摘要。 */
	async list() {
		await this.loaded();
		const doc = this._doc;
		return doc.order.filter((id) => doc.accounts[id] !== void 0).map((id) => summarizeAccount(id, doc.accounts[id]));
	}
	async ids() {
		await this.loaded();
		const doc = this._doc;
		return doc.order.filter((id) => doc.accounts[id] !== void 0);
	}
	async credential(id) {
		await this.loaded();
		return this._doc.accounts[id];
	}
	/** 首个账号——卡片顶部与 CLI 的「当前」。 */
	async current() {
		const ids = await this.ids();
		return ids.length === 0 ? void 0 : this._doc.accounts[ids[0]];
	}
	async hasCredential() {
		return (await this.ids()).length > 0;
	}
	/** 新增或更新一个账号，返回它的 id。 */
	async upsert(cred, id = accountIdOf(cred)) {
		await this.loaded();
		const doc = this._doc;
		this._slots.get(id)?.invalidate();
		doc.accounts[id] = cred;
		if (!doc.order.includes(id)) doc.order.push(id);
		this._slots.set(id, new AccountSlot(cred, this.persisterFor(id), this.log, this.slotLockPath()));
		await this.persistDoc();
		await claimIfPossible(cred);
		return id;
	}
	/**
	* 从一次 OAuth 登录结果新增/更新账号。
	*
	* 「再登录一次」天然就是「添加账号」：同一账号是更新，别的账号就是新增。
	*
	* 传了 `identity`（来自 `fetchCallerIdentity` 的稳定 user_id）就用它当账号键 ——
	* 这正是「对同一个账号重新登录会被当成新账号」的解药；拿不到身份时退回旧行为
	* （DPoP 公钥当键），也就是每次登录各自成一条。
	*/
	async upsertFromOAuth(t, label, identity) {
		const cred = credentialFromOAuth(t, label);
		if (identity !== void 0) {
			cred.userId = identity.userId;
			if (identity.userName !== "") cred.userName = identity.userName;
			if (identity.domainId !== "") cred.domainId = identity.domainId;
		}
		return this.upsert(cred);
	}
	/**
	* 把一条已有账号迁移到它的稳定身份键上（同键则合并）。
	*
	* 用在两处：登录后回填身份（老条目已经存在时合并掉），以及 `dsh-codearts identity --fix`
	* 清理历史遗留的重复条目。合并时保留 `storedAt` 较新的一份凭证，位置沿用目标键原有的顺序。
	*
	* @returns 迁移结果：`merged` 表示并入了已存在的那条，`moved` 表示只换了键，`noop` 表示键没变
	*/
	async adoptIdentity(id, identity) {
		await this.loaded();
		const doc = this._doc;
		const existing = doc.accounts[id];
		if (existing === void 0) return "noop";
		const targetKey = identity.userId;
		if (targetKey === "" || targetKey === id) {
			doc.accounts[id] = {
				...existing,
				userId: identity.userId === "" ? existing.userId : identity.userId,
				...identity.userName === "" ? {} : { userName: identity.userName },
				...identity.domainId === "" ? {} : { domainId: identity.domainId }
			};
			this._slots.get(id)?.invalidate();
			this._slots.set(id, new AccountSlot(doc.accounts[id], this.persisterFor(id), this.log, this.slotLockPath()));
			await this.persistDoc();
			return "noop";
		}
		const target = doc.accounts[targetKey];
		const keep = target === void 0 ? existing : newerCredential(target, existing);
		doc.accounts[targetKey] = {
			...keep,
			userId: identity.userId,
			...identity.userName === "" ? {} : { userName: identity.userName },
			...identity.domainId === "" ? {} : { domainId: identity.domainId }
		};
		delete doc.accounts[id];
		doc.order = doc.order.filter((existingId) => existingId !== id);
		if (!doc.order.includes(targetKey)) doc.order.push(targetKey);
		this._slots.get(id)?.invalidate();
		this._slots.delete(id);
		this._slots.get(targetKey)?.invalidate();
		this._slots.set(targetKey, new AccountSlot(doc.accounts[targetKey], this.persisterFor(targetKey), this.log, this.slotLockPath()));
		await this.persistDoc();
		return target === void 0 ? "moved" : "merged";
	}
	/** 手工粘贴 security_token（降级态，无 AK/SK）——固定覆盖同一个「手工」账号。 */
	async set(token, label) {
		await this.upsert({
			token: token.trim(),
			label,
			storedAt: Date.now()
		}, MANUAL_ACCOUNT_ID);
	}
	async remove(id) {
		await this.loaded();
		const doc = this._doc;
		this._slots.get(id)?.invalidate();
		this._slots.delete(id);
		delete doc.accounts[id];
		doc.order = doc.order.filter((existing) => existing !== id);
		await this.persistDoc();
	}
	/**
	* 暂停 / 恢复一个账号。
	*
	* 只改标记，不碰凭证：恢复时不需要重新登录。重新装配槽位是因为 AccountSlot
	* 缓存的 `_cred` 是旧对象，续期回写会把它盖回来 —— 换了对象，续期写到新文档里。
	*/
	async setPaused(id, paused) {
		await this.loaded();
		const doc = this._doc;
		const cred = doc.accounts[id];
		if (cred === void 0) return false;
		doc.accounts[id] = {
			...cred,
			paused
		};
		this._slots.get(id)?.invalidate();
		this._slots.set(id, new AccountSlot(doc.accounts[id], this.persisterFor(id), this.log, this.slotLockPath()));
		await this.persistDoc();
		return true;
	}
	/** 置顶 / 取消置顶：只改变轮转先后，不绕过冷却与并发上限。 */
	async setPinned(id, pinned) {
		await this.loaded();
		const doc = this._doc;
		const cred = doc.accounts[id];
		if (cred === void 0) return false;
		doc.accounts[id] = {
			...cred,
			pinned
		};
		this._slots.get(id)?.invalidate();
		this._slots.set(id, new AccountSlot(doc.accounts[id], this.persisterFor(id), this.log, this.slotLockPath()));
		await this.persistDoc();
		return true;
	}
	/** shim 用：参与轮转的账号 id（排除用户暂停的）。 */
	async dispatchIds() {
		const paused = new Set(await this.pausedIds());
		return (await this.ids()).filter((id) => !paused.has(id));
	}
	/** 被用户暂停的账号 id（账号池据此保留状态但不派活）。 */
	async pausedIds() {
		await this.loaded();
		const doc = this._doc;
		return (await this.ids()).filter((id) => doc.accounts[id]?.paused === true);
	}
	/** 置顶账号的 id 列表（给账号池排序用）。
	 *  每次读之前先从磁盘重载：面板/CLI 会在别的 Store 实例里改 pinned 并写文件，
	 *  本实例若一直用 loaded() 的缓存就看不到变化，切号要重启 provider 才生效。
	 *  reloadFromDisk() 只读本地文件、无网络，轻量，可以每次调用。 */
	async pinnedIds() {
		await this.reloadFromDisk();
		const doc = this._doc;
		return (await this.ids()).filter((id) => doc.accounts[id]?.pinned === true);
	}
	/** 清空全部账号（整体登出）。 */
	async clear() {
		await this.loaded();
		for (const slot of this._slots.values()) slot.invalidate();
		this._slots.clear();
		this._doc = {
			version: 1,
			order: [],
			accounts: {}
		};
		await this.persistDoc();
		await clearCredential(this.legacyPath);
	}
	/** 给 shim 用：解析某账号的签名材料（内部含续期）。 */
	async resolve(id) {
		await this.loaded();
		const first = this._slots.get(id);
		if (first === void 0) return void 0;
		let cred = await first.ensureFresh();
		if (first.lastFailure === "used") {
			if (await this.reloadIfPeerAdvanced(id)) {
				const retry = this._slots.get(id);
				if (retry !== void 0) cred = await retry.ensureFresh();
			}
			if (this._slots.get(id)?.exhausted === true) {
				await this.markStale(id);
				cred = this._slots.get(id)?.credential ?? cred;
			}
		}
		return {
			token: cred.token,
			accessKeyId: cred.accessKeyId,
			secretAccessKey: cred.secretAccessKey,
			securityToken: cred.token
		};
	}
	/**
	* 上游报 IAM token 无效时强制续期。
	*
	* `seenToken` 是这次请求实际用的 token：若别的请求已经换过凭证，就别再刷一次
	* （refresh_token 会轮换，白刷一次就多一次失败风险）。
	*/
	async forceRefresh(id, seenToken) {
		await this.loaded();
		let slot = this._slots.get(id);
		if (slot === void 0) return void 0;
		if (seenToken !== void 0 && slot.credential.token !== seenToken) return slot.credential.stale === true ? void 0 : slot.credential;
		let next = await slot.forceRefresh();
		if (next === void 0 && slot.lastFailure === "used") {
			if (await this.reloadIfPeerAdvanced(id)) {
				slot = this._slots.get(id);
				next = slot === void 0 ? void 0 : await slot.forceRefresh();
			}
			if (next === void 0 && this._slots.get(id)?.exhausted === true) await this.markStale(id);
		}
		return next;
	}
	/**
	* 磁盘上的 refresh_token 和内存里不一样了 → 说明另一个写入方（肯家是守护进程）
	* 已经续过：用磁盘那份重建槽位，返回 true。
	*
	* 只在续期失败后调用，重建会让在飞的刷新结果作废（代际号），这正是我们要的。
	*/
	async reloadIfPeerAdvanced(id) {
		const doc = await readAccountDocument(this.path);
		const next = doc?.accounts[id]?.refreshToken;
		if (doc === void 0 || next === void 0) return false;
		if (next === this._slots.get(id)?.credential.refreshToken) return false;
		for (const slot of this._slots.values()) slot.invalidate();
		this.adopt(doc);
		return true;
	}
	/**
	* 把账号标成 stale。
	*
	* 必须先重读磁盘再写：内存里的 `_doc` 可能是几小时前的快照，直接落库会把另一个
	* 账号（或本账号）刚被守护进程轮换出来的 refresh_token 覆盖回旧的 —— 2026-11-13
	* 真踩过，代价是必须重新登录。
	*/
	async markStale(id) {
		const doc = await readAccountDocument(this.path);
		if (doc !== void 0 && doc.accounts[id] !== void 0) {
			if (doc.accounts[id].stale === true) return;
			doc.accounts[id] = {
				...doc.accounts[id],
				stale: true
			};
			this.adopt(doc);
			try {
				await this.persistDoc();
			} catch {}
			return;
		}
		await this._slots.get(id)?.markStale().catch(() => {});
	}
	/**
	* 从磁盘重读账号文档，丢掉内存里的槽位缓存。
	*
	* 给「常驻守护进程」（`keeper-main.ts`）用：它在 DSH 之外续期并写回同一个文档，
	* 所以插件这边必须定期重读，否则会一直用启动时那份快照 —— 表现为「守护进程明明
	* 续上了，卡片还显示快过期」，更糟的是插件下一次落库会把守护进程刚写的新
	* refresh_token 覆盖回旧的，那个号就再也续不上了。
	*
	* 只在**没有**在飞的续期时调用（`keepAliveLoop` 里与 `keepAlive` 互斥）；
	* 重读会把所有槽位重建，正在跑的刷新结果会被代际号拦下，不会写回。
	*/
	async reloadFromDisk() {
		const doc = await readAccountDocument(this.path);
		if (doc === void 0) return false;
		for (const slot of this._slots.values()) slot.invalidate();
		this.adopt(doc);
		return true;
	}
	/**
	* 后台保活：把所有**还能续**的账号过一遍 `ensureFresh`。
	*
	* 为什么需要它：`ensureFresh` 只会被「有请求进来」这条路径触发，而凭证有效期是
	* 固定的 2 小时。用户开着 DSH 但不聊天时，没有任何请求 → 凭证裸奔到过期 → 下一次
	* 发消息前必须先重新登录。定时调这里，只要 DSH 活着凭证就一直被续上。
	*
	* 只刷「距过期不足 `REFRESH_SKEW_MS`」的那些，刚从上游拿到的号不会被白刷一次：
	* `refresh_token` 是一次性的，多余的刷新只会多一份失败风险。
	*
	* `stale` 的号会做一次**低成本复验**：1.3.0 及以前任何一次续期失败（含网络抖动）
	* 都会永久落 stale，那些被误判的账号不该逼用户重新登录。真失效的话一轮只多一个
	* 请求（20 分钟一次），代价可以忽略；复验成功即自动复活。
	*/
	async keepAlive() {
		await this.loaded();
		const needsLogin = [];
		let refreshed = 0;
		let checked = 0;
		for (const [id, slot] of this._slots) {
			const before = slot.credential;
			if (before.stale === true) {
				checked += 1;
				if (await slot.verifyStale().catch(() => false)) {
					refreshed += 1;
					continue;
				}
				needsLogin.push(id);
				continue;
			}
			if (!before.refreshToken || !before.dpopPrivateKey || !before.clientId) continue;
			const exp = before.expiration ? Date.parse(before.expiration) : NaN;
			if (Number.isNaN(exp)) continue;
			if (exp - Date.now() >= REFRESH_SKEW_MS) continue;
			checked += 1;
			let after = await slot.ensureFresh().catch(() => before);
			// 跨进程竞争：keeper-main 可能已经用掉这份 refresh_token 并把新 token 写回磁盘。
			// 和 resolve()/forceRefresh() 一样，撞上 "used" 时重读磁盘再试一次，
			// 否则 engine 内的保活会一直拿旧 token 撞上游，最终把号误判成 stale。
			if (slot.lastFailure === "used" && await this.reloadIfPeerAdvanced(id)) {
				const retrySlot = this._slots.get(id);
				if (retrySlot !== void 0) {
					after = await retrySlot.ensureFresh().catch(() => after);
					if (retrySlot.exhausted === true) await this.markStale(id);
				}
			}
			if (after.token !== before.token) refreshed += 1;
			if (after.stale === true) needsLogin.push(id);
		}
		return {
			checked,
			refreshed,
			needsLogin
		};
	}
};
//#endregion
export { codeartsAuthPath as a, credentialFromOAuth as c, refreshLockPath as d, withRefreshLock as f, startLogin as g, refreshToken as h, codeartsAccountsPath as i, readAccountDocument as l, defaultLoginConfig as m, CodeArtsCredentialStore as n, codeartsDebugLogPath as o, OAuthTokenError as p, MANUAL_ACCOUNT_ID as r, codeartsRefreshLogPath as s, CodeArtsAccountStore as t, writeJsonAtomic as u };
