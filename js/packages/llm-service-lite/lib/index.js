import { IMAGE_OFFLOAD_REQUIRED_CODE, LlmAdapter, LlmError, ReasoningEffortId, RetryPolicySchema, ToolCallId, attributionHeaders, isContextWindowExceededError, isQuotaExceededError, offloadedImageText, requiredImageOffload, resolveRetryPolicy, textOnlyImageText } from "@deepseek-ai/dsh-llm";
import { launchEnvironmentOf } from "@deepseek-ai/dsh-launch-environment";
import { deepEqualJson, isJsonValue } from "@deepseek-ai/dsh-util-values";
import { MAX_TIMER_DELAY_MS, idleWatchdog, timeoutOf } from "@deepseek-ai/dsh-timeout";
import { longEdgeDimensions, requestImageDimensions } from "@deepseek-ai/dsh-attachment";
import { createLLM, isLLMError } from "@snnh/llm-api";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { readFileSync, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import z from "@deepseek-ai/schemastery";
/** Long-edge ceiling for one request image; a larger source is scaled down, never up. */
const IMAGE_MAX_DIMENSION = 4096;
/**
* Pixel budget a model declaring `imagePixelBudget: 'low'` selects. Both the
* value and the name come from the official adapter's published low-detail
* grid, so a profile imported from OWC keeps meaning the same request.
*/
const LOW_DETAIL_IMAGE_PIXEL_BUDGET = 262144;
/**
* The deterministic request version one model route asks the attachment
* provider for: the model's pixel budget when it declares one, the source
* dimensions otherwise, always capped at {@link IMAGE_MAX_DIMENSION} on the
* long edge, with the model's encoded-byte target.
* @param model - the route's declared facts for this model.
* @param source - intrinsic dimensions of the normalized attachment.
* @returns target dimensions and encoded-byte ceiling.
*/
function requestImageTarget(model, source) {
	const budget = model.imagePixelBudget;
	const projected = budget === void 0 ? {
		width: source.width,
		height: source.height
	} : requestImageDimensions(source.width, source.height, budget);
	const capped = Math.max(projected.width, projected.height) > 4096 ? longEdgeDimensions(source.width, source.height, IMAGE_MAX_DIMENSION) : projected;
	const target = model.imageMaxBytes ?? 2097152;
	return {
		...capped,
		maxImageBytes: target,
		imageTargetBytes: target
	};
}
/** Visit every image block of one request, in conversation order. */
function visitImageBlocks(messages, visit) {
	for (const message of messages) for (const block of message.content) if (block.type === "image") visit(block);
}
/**
* The text one offloaded occurrence contributes: the placeholder the durable
* offload decision left for it, naming the attachment and the read-only path a
* model tool can open instead of the bytes.
* @param block - an occurrence already marked offloaded.
* @returns deterministic placeholder text.
*/
function offloadedImageText$1(block) {
	return offloadedImageText(block.attachment);
}
/**
* Read one request version per retained attachment id.
* @param model - the route's declared facts for this model.
* @param messages - complete request inputs.
* @param attachments - mounted attachment provider; absence is a configuration error, not an omission.
* @param budget - route budgets the accumulated request must fit.
* @param signal - optional cancellation for provider reads.
* @returns request versions keyed by durable attachment id.
* @throws LlmError `INVALID_CONFIG` when no attachment provider is mounted, or
*   `IMAGE_OFFLOAD_REQUIRED` when the request exceeds the route budget.
*/
async function prepareRequestImages(model, messages, attachments, budget, signal) {
	const versions = /* @__PURE__ */ new Map();
	const references = [];
	visitImageBlocks(messages, (block) => {
		if (block.offloaded === true) return;
		references.push(block);
	});
	if (references.length === 0) return versions;
	if (attachments === void 0) throw new LlmError("llm-service-lite: this model declares image input, but no attachment provider is mounted", "INVALID_CONFIG");
	const bytesById = /* @__PURE__ */ new Map();
	const reads = /* @__PURE__ */ new Map();
	const readOf = (block) => {
		const ref = block.attachment;
		let work = reads.get(ref.attachmentId);
		if (work === void 0) {
			work = attachments.readImageRequest(ref, requestImageTarget(model, ref), signal);
			reads.set(ref.attachmentId, work);
		}
		return work;
	};
	await Promise.all(references.map(async (block) => {
		const version = await readOf(block);
		versions.set(block.attachment.attachmentId, version);
		bytesById.set(block.attachment.attachmentId, version.bytes);
	}));
	const overBudget = requiredImageOffload(messages, budget, (block) => bytesById.get(block.attachment.attachmentId));
	if (overBudget > 0) throw new LlmError(`llm-service-lite: provider image request exceeds the route budget; ${String(overBudget)} more oldest occurrence(s) must be offloaded.`, IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages: overBudget });
	return versions;
}
/**
* The visual tokens one request image of these dimensions costs under a
* declared accounting. Both spellings are published provider accountings rather
* than inventions: `area` charges a flat pixel grid (Claude bills one token per
* 750 pixels), and `tiles` charges a base plus one price per square tile the
* image covers, which is how the OpenAI vision documentation describes an
* image at full detail. A declaration the profile omitted prices nothing here —
* the token meter then keeps its own structural heuristic rather than a number
* this adapter guessed.
* @param accounting - the route's declared accounting.
* @param width - request-image width in pixels.
* @param height - request-image height in pixels.
* @returns provider visual tokens for one occurrence.
*/
function imageTokens(accounting, width, height) {
	if (accounting.kind === "area") return Math.ceil(width * height / accounting.per);
	return accounting.base + accounting.perTile * Math.ceil(width / accounting.tile) * Math.ceil(height / accounting.tile);
}
/**
* Price every surface image occurrence the way this route's request carries it.
*
* The token meter asks for one price per occurrence of the session surface, in
* model-visible order, and adds the returned text under its own text estimator.
* A retained occurrence is therefore priced at the very dimensions
* {@link requestImageTarget} will ask the attachment provider for — the one
* number that decides the endpoint's own charge — and contributes no text,
* because this adapter sends none beside the bytes. An offloaded occurrence
* contributes exactly the placeholder the request will carry, and a route
* without the image modality prices the deterministic substitution text the
* runtime puts in the image's place.
*
* @param model - the route's declared facts for this model.
* @returns synchronous per-occurrence pricing, or undefined when a route that
*   carries images declared no visual-token accounting.
*/
function imageRequestPricing(model) {
	if (!model.modalities.includes("image")) return { priceImages: (images) => images.map((block) => ({
		visualTokens: 0,
		text: textOnlyImageText(block.attachment)
	})) };
	const accounting = model.imageTokens;
	if (accounting === void 0) return void 0;
	return { priceImages: (images) => images.map((block) => {
		if (block.offloaded === true) return {
			visualTokens: 0,
			text: offloadedImageText$1(block)
		};
		const target = requestImageTarget(model, block.attachment);
		return {
			visualTokens: imageTokens(accounting, target.width, target.height),
			text: ""
		};
	}) };
}
//#endregion
//#region lib/types/failure.js
/**
* Translation of `@snnh/llm-api` failures into the harness taxonomy.
*
* The library classifies a failure at the provider boundary — it knows the HTTP
* status, the retry hint, and whether the wire or the request was at fault —
* while the harness routes on its own stable codes and lets the agent's
* recovery layer decide what to repeat. The two vocabularies overlap, but they
* are not the same one, and two of the differences decide behaviour:
*
* - the library folds a provider rate limit into `QUOTA`, while the harness
*   separates a retryable `RATE_LIMIT` from a terminal `QUOTA`; and
* - the library recognises an oversized prompt only by a narrow set of
*   wordings, while the harness's `CONTEXT_WINDOW_EXCEEDED` is what makes
*   compaction run and retry instead of the turn failing for good.
*
* This module therefore classifies from the facts the library exposes (status,
* code, and message) rather than trusting its code alone, and it keeps the
* provider's own retry hint beside the result.
*
* @module dsh-llm-service-lite/failure
*/
/**
* Provider wordings the shared harness classifiers do not cover.
*
* The harness's `isContextWindowExceededError` deliberately matches the
* provider-neutral phrasings ("maximum context length", "too long for this
* model/context"). Anthropic spells the same condition as
* `prompt is too long: 208310 tokens > 200000 maximum` and its request
* byte-size limit as `request_too_large`; neither contains the word "context".
* Missing them would leave the compaction recovery path unreachable on a
* Messages route.
*/
const PROVIDER_CONTEXT_OVERFLOW = /prompt (?:is )?too long|request_too_large|input is too long for (?:the )?requested model/iu;
/** Anthropic spells an exhausted account balance this way; the shared quota patterns do not. */
const PROVIDER_QUOTA_EXHAUSTED = /credit balance is too low/iu;
/**
* DSH-Android (patch 17): exhausted-balance wordings the shared patterns miss: Zhipu 1113 欠费,
* SiliconFlow 余额不足 / "balance is insufficient", Volcano Ark `AccountOverdueError`, DashScope `Arrearage`, Moonshot
* `exceeded_current_quota_error` (the shared `\bquota\b` does not match inside an identifier).
*/
// DSH-Android: DashScope answers an overdue account with a 400 "Access denied, please make sure your
// account is in good standing."; @snnh/llm-api 0.4.1 drops the body's Arrearage code, so keep the phrase.
const PROVIDER_QUOTA_EXHAUSTED_EXTRA = /欠费|余额不足|额度不足|额度已用(?:完|尽)|AccountOverdue|Arrearage|exceeded_current_quota|balance (?:is )?insufficient|account is in good standing/iu;
/** DSH-Android (patch 18). The account has not enabled the model, or may not use it. Not retried. */
const MODEL_NOT_AVAILABLE_CODE = "MODEL_NOT_AVAILABLE";
/** The model must be switched on first: Ark `ModelNotOpen`, 未开通. */
const MODEL_NOT_ACTIVATED = /not (?:been )?activated|has not activated|activate the model|ModelNotOpen|model is not enabled|not subscribed to (?:this|the) model|未开通|请开通|需要开通|开通后/iu;
/** The account / project / key may not use it: DashScope `Model.AccessDenied`, Zhipu 1220, SiliconFlow 30011, OpenAI project access. */
const MODEL_ACCESS_DENIED = /\bno access\b|\b(?:do|does|did)(?:n't| not) have access\b|access (?:is )?denied|AccessDenied|permission denied|no permission|insufficient permissions?|not authori[sz]ed to (?:use|access)|not available (?:for|to) (?:your|this) (?:account|organization|project|key)|无权限|无权访问|没有权限|没有访问权限|无访问权限|暂未开放|未授权访问/iu;
/** "Does not exist" wording: a typo'd model id, which a 404 / 400 means first (OpenAI's 404 says "does not exist or you do not have access"). */
const MODEL_MISSING = /does not exist|not exist|no such model|not found|unknown model|模型不存在|找不到模型/iu;
/** Key complaints and region blocks keep their own codes. */
const NOT_MODEL_ACCESS = /invalid[ _-]?api[ _-]?key|incorrect api key|api key (?:is )?(?:not valid|invalid)|invalid (?:authentication|token)|authentication fails|令牌已过期|鉴权失败|密钥无效|api key 无效|unsupported_country|country|region|territory|地区/iu;
/**
* DSH-Android (patch 18). An HTTP 4xx (not 401 / 402 / 429) whose text says the model is not
* activated for the account, or (on a 403, or without "does not exist" wording) that access is
* denied. Before this, a 403 of that kind was AUTH and the user was told the key was wrong.
*/
function isModelUnavailable(detail, status) {
	if (status === void 0 || status < 400 || status >= 500 || status === 401 || status === 402 || status === 429) return false;
	if (NOT_MODEL_ACCESS.test(detail)) return false;
	if (MODEL_NOT_ACTIVATED.test(detail)) return true;
	if (!MODEL_ACCESS_DENIED.test(detail)) return false;
	return status === 403 || !MODEL_MISSING.test(detail);
}
/** DSH-Android (patch 18). `llm-service-lite: model "<id>" is not available to this account: <server text>`. */
function modelUnavailableMessage(model, serverMessage) {
	const own = redactUrls(String(serverMessage)).replace(/\s+/gu, " ").trim().slice(0, 500);
	const who = typeof model === "string" && model !== "" ? `model "${model}"` : "the model";
	return `llm-service-lite: ${who} is not available to this account: ${own}`;
}
/** DSH-Android (patch 18). An RFC 9110 field name. */
function isHeaderName(name) {
	return typeof name === "string" && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name);
}
/**
* DSH-Android (patch 18). The opaque value of a route's session header: the first 32 hex digits of
* sha256 over a fixed tag, the route and the harness session id (stable for one session, unlinkable
* to the session id, different per route); a fresh random id when the request belongs to no session.
*/
function sessionToken(route, sessionId) {
	if (sessionId === void 0 || sessionId === null || String(sessionId) === "") return randomUUID().replaceAll("-", "");
	return createHash("sha256").update(`dsh-android/session-header/v1\0${route}\0${String(sessionId)}`).digest("hex").slice(0, 32);
}
/**
* DSH-Android (patch 18). Final request headers of one model call: the route's headers (lower-cased;
* a declared header replaces the harness default of the same name, case-insensitively), the route's
* secret headers (never replacing the credential's own authorization / x-api-key), the route's
* User-Agent product token in front of the harness one (unless a header declares its own), and the
* session header.
*/
function routeHeaders(headers, profile, sessionId, secretHeaders = {}) {
	const out = {};
	for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = value;
	let declaredAgent = Object.keys(profile.headers ?? {}).some((name) => name.toLowerCase() === "user-agent");
	for (const [name, value] of Object.entries(secretHeaders)) {
		const key = name.toLowerCase();
		if ((key === "authorization" || key === "x-api-key") && out[key] !== void 0) continue;
		if (key === "user-agent") declaredAgent = true;
		out[key] = value;
	}
	if (!declaredAgent && profile.userAgent !== void 0) out["user-agent"] = `${profile.userAgent} ${out["user-agent"] ?? ""}`.trim();
	if (profile.sessionHeader !== void 0) out[profile.sessionHeader.toLowerCase()] = sessionToken(profile.provider, sessionId);
	return out;
}
/**
* DSH-Android (patch 16). A 404 names its status and, when the base URL is a bare origin, the
* missing version segment: `https://integrate.api.nvidia.com` + `/chat/completions` is a 404,
* `http://…/v1/chat/completions` is the endpoint. The model request itself keeps the configured base.
*/
function notFoundMessage(original, baseURL) {
	const url = typeof baseURL === "string" ? URL.parse(baseURL) : null;
	const origin = url === null ? "" : url.origin;
	const own = original === "llm-service-lite: provider request failed (404)" || /^HTTP 404(?: Not Found)?$/u.test(original.trim()) || original.trim() === "" ? "" : `: ${redactUrls(original).replace(/\s+/gu, " ").trim().slice(0, 300)}`;
	const bare = url !== null && url.pathname.replace(/\/+$/u, "") === "";
	const hint = bare ? `; the base URL has no path, and OpenAI-compatible APIs usually live under /v1: try ${origin}/v1` : "; check the base URL and the model id";
	return `llm-service-lite: HTTP 404 Not Found from ${origin === "" ? "the provider" : origin}${own}${hint}`;
}
/**
* DSH-Android (patch 16). A failure of the fetch itself: undici's `TypeError('fetch failed')`
* (connect, DNS, TLS, redirect refusal; the cause says which), or a TypeError whose cause chain
* carries a coded network error (e.g. `terminated` <- `UND_ERR_SOCKET` while reading a body).
*/
function isNetworkFailure(error) {
	if (!(error instanceof TypeError)) return false;
	if (error.message === "fetch failed") return true;
	const root = transportRootCause(error);
	return root !== void 0 && root !== error && typeof root.code === "string" && root.code !== "";
}
/** DSH-Android (patch 16). An uncoded language error: a programming / protocol mismatch, not I/O. */
function isParseFailure(error) {
	if (!(error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError)) return false;
	return !(typeof error.code === "string" && error.code !== "");
}
/** DSH-Android (patch 16). `Name: message` of a thrown value, one line, URLs reduced to their origin. */
function errorText(error) {
	const name = typeof error?.name === "string" && error.name !== "" ? error.name : typeof error;
	const message = typeof error?.message === "string" ? redactUrls(error.message).replace(/\s+/gu, " ").trim().slice(0, 200) : String(error).slice(0, 200);
	return message === "" ? name : `${name}: ${message}`;
}
/**
* DSH-Android (patch 14). Codes a bare (non-TypeError) throw may carry and still count as a
* transient network failure. ENOTFOUND and certificate errors are deliberately absent: they do not
* heal by repeating the request. (undici wraps every fetch failure in a TypeError, which stays
* TRANSPORT whatever its cause.)
*/
const TRANSPORT_RETRYABLE_CODES = [
	"ECONNRESET",
	"ECONNREFUSED",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENETDOWN",
	"EPIPE",
	"ECONNABORTED",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT"
];
/** Short English gloss per root-cause code (the app maps the code itself to a localized hint). */
const TRANSPORT_CAUSE_TEXT = {
	ECONNREFUSED: "connection refused",
	ECONNRESET: "connection reset",
	ECONNABORTED: "connection aborted",
	EPIPE: "connection closed",
	ETIMEDOUT: "connect timed out",
	UND_ERR_CONNECT_TIMEOUT: "connect timed out",
	UND_ERR_HEADERS_TIMEOUT: "no response headers in time",
	UND_ERR_BODY_TIMEOUT: "response body stalled",
	UND_ERR_SOCKET: "socket closed",
	EHOSTUNREACH: "host unreachable",
	ENETUNREACH: "network unreachable",
	ENETDOWN: "network down",
	ENOTFOUND: "DNS lookup failed",
	EAI_AGAIN: "DNS lookup timed out",
	EAI_NODATA: "DNS lookup failed",
	EAI_NONAME: "DNS lookup failed"
};
const TLS_CAUSE = /^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH|ERR_OSSL_)/u;
/**
* The innermost coded error of a transport failure: undici nests `TypeError('fetch failed')` ->
* `cause` (an `Error` with `code`, `address`, `port`; or an `AggregateError` of per-address
* attempts). Falls back to the innermost error with a message.
*/
function transportRootCause(error) {
	let coded;
	let last;
	const seen = /* @__PURE__ */ new Set();
	const visit = (value, depth) => {
		if (typeof value !== "object" || value === null || seen.has(value) || depth > 8) return;
		seen.add(value);
		if (depth > 0 && typeof value.message === "string" && value.message !== "") last = value;
		if (typeof value.code === "string" && value.code !== "" && !value.code.startsWith("ERR_INVALID_ARG")) coded = value;
		if (Array.isArray(value.errors)) for (const inner of value.errors) {
			const before = coded;
			visit(inner, depth + 1);
			if (coded !== before) break;
		}
		visit(value.cause, depth + 1);
	};
	visit(error, 0);
	return coded ?? last;
}
/** Paths, queries and credentials never leave the adapter: URLs in a cause message become their origin. */
function redactUrls(text) {
	return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/giu, (url) => URL.parse(url)?.origin ?? "<url>");
}
/**
* One-line root cause of a transport failure plus the target `host:port`, e.g.
* `ECONNREFUSED 192.168.1.5:8080 (connection refused)`. Never the API key or full URL.
*
* @param error - the thrown value.
* @param baseURL - the route's endpoint, for the target when the cause carries no address.
* @returns the description, or "" when nothing useful is known.
*/
function describeTransportCause(error, baseURL) {
	const root = transportRootCause(error);
	const code = typeof root?.code === "string" ? root.code : "";
	let target = "";
	const url = typeof baseURL === "string" ? URL.parse(baseURL) : null;
	if (url !== null && url.hostname !== "") target = `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
	else if (typeof root?.address === "string") target = `${root.address.includes(":") ? `[${root.address}]` : root.address}${root.port === void 0 ? "" : `:${root.port}`}`;
	// DSH-Android (patch 24): the address actually refused when it is not the endpoint's own, e.g. the
	// proxy every request goes through, so "ollama.com:443" is not blamed for a dead local proxy.
	if (url !== null && url.hostname !== "" && typeof root?.address === "string" && root.port !== void 0 && root.address !== url.hostname.replace(/^\[|\]$/gu, "")) {
		const at = `${root.address.includes(":") ? `[${root.address}]` : root.address}:${root.port}`;
		const targetHost = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
		const isLoopback = targetHost === "localhost" || targetHost === "::1" || targetHost.startsWith("127.");
		const proxy = URL.parse((url.protocol === "http:" ? process.env.HTTP_PROXY ?? process.env.http_proxy : process.env.HTTPS_PROXY ?? process.env.https_proxy) ?? "");
		const proxyHost = proxy?.hostname.replace(/^\[|\]$/gu, "") ?? "";
		const proxyIsIp = proxyHost.includes(":") || /^[\d.]+$/u.test(proxyHost);
		const viaProxy = !isLoopback && proxy !== null && String(root.port) === (proxy.port || (proxy.protocol === "https:" ? "443" : "80")) && (proxyHost === root.address || !proxyIsIp);
		target += viaProxy ? ` via proxy ${at}` : ` at ${at}`;
	}
	const own = typeof root?.message === "string" ? redactUrls(root.message).replace(/\s+/gu, " ").trim().slice(0, 200) : "";
	// DSH-Android (patch 16): a failure with no coded or described cause still names itself
	// (`TypeError: fetch failed`), so the user never gets a bare host:port and nothing else.
	const fallback = root === void 0 && typeof error === "object" && error !== null ? errorText(error) : "";
	const text = TRANSPORT_CAUSE_TEXT[code] ?? (TLS_CAUSE.test(code) ? `TLS certificate rejected: ${own}` : own || fallback);
	return [code, target, text === "" || text === code ? "" : `(${text})`].filter((part) => part !== "").join(" ");
}
/**
* DSH-Android (patches 14/16/24): classify a transport-level throw that never produced an HTTP
* status, naming the root cause and target. Kept as an exported helper for tests and for
* translateFailure, which delegates llm-api's TRANSPORT failures here.
*/
function classifyTransport(error, aborted, baseURL) {
	if (error instanceof LlmError) return error;
	if (aborted) return new LlmError("llm-service-lite: request aborted", "ABORTED", { cause: error });
	const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
	const detail = describeTransportCause(error, baseURL);
	const suffix = detail === "" ? "" : `: ${detail}`;
	// DSH-Android (patch 16): only a fetch-level failure is a network error. Any other TypeError
	// (or RangeError / SyntaxError) was thrown while translating a response that did arrive, i.e.
	// the provider sent a shape this adapter does not handle; retrying cannot help.
	if (isNetworkFailure(error) || TRANSPORT_RETRYABLE_CODES.includes(code)) return new LlmError(`llm-service-lite: provider transport failed${suffix}`, "TRANSPORT", { cause: error });
	if (isParseFailure(error)) return new LlmError(`llm-service-lite: could not parse the provider's response: ${errorText(error)}`, "MALFORMED_RESPONSE", { cause: error });
	return new LlmError(`llm-service-lite: provider request failed${suffix}`, "UNKNOWN", { cause: error });
}
/**
* Classify one failure by the status, code, and message the library reported.
* @param status - HTTP status the provider returned, when the failure carried one.
* @param code - the library's own code.
* @param detail - the library's message, which usually contains the provider's own.
* @returns the harness code.
*/
function codeOf(status, code, detail) {
	switch (code) {
		case "RATE_LIMITED": return "RATE_LIMIT";
		case "QUOTA_EXHAUSTED": return "QUOTA";
		case "INVALID_TOOL_ARGUMENTS": return "INVALID_TOOL_ARGUMENTS";
	}
	if (isQuotaExceededError(detail) || PROVIDER_QUOTA_EXHAUSTED.test(detail) || PROVIDER_QUOTA_EXHAUSTED_EXTRA.test(detail) || status === 402) return "QUOTA";
	if (isModelUnavailable(detail, status)) return MODEL_NOT_AVAILABLE_CODE;
	if (status === 401 || status === 403) return "AUTH";
	if (isContextWindowExceededError(detail) || PROVIDER_CONTEXT_OVERFLOW.test(detail)) return "CONTEXT_WINDOW_EXCEEDED";
	// DSH-Android: mid-stream provider error events arrive without an HTTP status; keep the old
	// SERVER classification (retryable/upstream failure) for these recognizable gateway messages.
	if (status === void 0 && /CUDA out of memory|Provider disconnected unexpectedly|provider disconnected|network_error|overloaded/iu.test(detail)) return "SERVER";
	if (status === 408 || status === 502 || status === 504) return "TRANSPORT";
	if (status === 429) return "RATE_LIMIT";
	if (status !== void 0 && status >= 500) return "SERVER";
	if (status === 400 || status === 404 || status === 409 || status === 413 || status === 422) return "INVALID_REQUEST";
	if (status !== void 0) return `HTTP_${status}`;
	switch (code) {
		case "ABORTED": return "ABORTED";
		case "MISSING_CREDENTIAL": return "MISSING_CREDENTIAL";
		case "INVALID_CONFIG": return "INVALID_CONFIG";
		case "UNKNOWN_MODEL": return "UNKNOWN_MODEL";
		case "EMPTY_RESPONSE": return "EMPTY_RESPONSE";
		case "UNSUPPORTED_FEATURE": return "UNSUPPORTED_OPTION";
		case "QUOTA": return "QUOTA";
		case "CONTEXT_WINDOW_EXCEEDED": return "CONTEXT_WINDOW_EXCEEDED";
		case "TRANSPORT": return "TRANSPORT";
	}
	if (/rate[_-]?limit|too many requests/iu.test(detail)) return "RATE_LIMIT";
	if (/authentication|permission|unauthor/iu.test(detail)) return "AUTH";
	if (/invalid[_-]?request|bad request/iu.test(detail)) return "INVALID_REQUEST";
	return code === "INVALID_REQUEST" ? "INVALID_REQUEST" : "UNKNOWN";
}
/**
* Redact credential-shaped spans from one diagnostic before it leaves the
* plugin: an upstream error body sometimes echoes the request headers or a
* token fragment, and a failure message is logged and shown in the UI.
* @param message - the raw diagnostic.
* @returns the diagnostic with token-shaped spans replaced.
*/
function redactSecrets(message) {
	return message.replace(/\b(authorization|x-api-key|api[_-]?key|x-goog-api-key)\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?[^\s,;]+/giu, "$1: [redacted]").replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [redacted]").replace(/[A-Za-z0-9+/]{40,}={0,2}/gu, "[redacted]");
}
/**
* Rewrite one failure in the harness vocabulary.
*
* A cause that is already an `LlmError` passes through unchanged: the harness
* raised it (a missing credential, an image budget refusal) and re-wrapping it
* would replace a routed code with a guess. Everything else is rebuilt with the
* provider's status and retry hint carried across, so a recovery policy can
* still honour them.
*
* @param error - whatever a call or stream raised.
* @param provider - route name, prefixed to the message when the library did not name one.
* @param aborted - whether the caller's own signal was aborted.
* @returns the failure as the harness sees it.
*/
function translateFailure(error, provider, aborted = false, baseURL) {
	if (error instanceof LlmError) return error;
	if (aborted) return new LlmError(`llm-service-lite: request to provider "${provider ?? "unknown"}" was aborted`, "ABORTED", { cause: error });
	if (isLLMError(error)) {
		const options = { cause: error };
		if (error.status !== void 0) options.status = error.status;
		if (error.retryAfterMs !== void 0) options.providerRetryAfterMs = error.retryAfterMs;
		const route = error.provider ?? provider ?? "unknown";
		// DSH-Android (patches 14/16/24): a fetch-level failure names its root cause and target.
		if (error.code === "TRANSPORT" && error.cause !== void 0 && (error.cause instanceof TypeError || typeof error.cause?.code === "string" && error.cause.code !== "")) {
			const legacy = classifyTransport(error.cause, false, baseURL);
			if (legacy.code === "TRANSPORT" || legacy.code === "UNKNOWN" || legacy.code === "MALFORMED_RESPONSE") return legacy;
		}
		// DSH-Android (patch 17): LM Studio answers a wrong endpoint with HTTP 200 + {"error":"Unexpected endpoint
		// or method..."}; llm-api surfaces that as a status-less transport failure. Name it as the 404 the
		// user can act on (the /v1 hint comes from notFoundMessage for a bare-origin base URL).
		if (/Unexpected endpoint or method/iu.test(error.message)) {
			return new LlmError(notFoundMessage(error.message, baseURL), "INVALID_REQUEST", { ...options, status: 404 });
		}
		// DSH-Android (patch 18): the key is fine, the account may not use this model (未开通 / no access).
		if (isModelUnavailable(error.message, error.status) && !(isQuotaExceededError(error.message) || PROVIDER_QUOTA_EXHAUSTED_EXTRA.test(error.message))) return new LlmError(modelUnavailableMessage(error.model, error.message), MODEL_NOT_AVAILABLE_CODE, options);
		// DSH-Android (patch 16): a 404 names its status and, for a bare-origin base URL, the missing /v1.
		if (error.status === 404) return new LlmError(notFoundMessage(error.message, baseURL), codeOf(error.status, error.code, error.message), options);
		return new LlmError(`llm-service-lite: provider "${route}": ${redactSecrets(error.message)}`, codeOf(error.status, error.code, error.message), options);
	}
	return new LlmError(`llm-service-lite: provider "${provider ?? "unknown"}" failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`, "UNKNOWN", { cause: error });
}
/**
* One failure the library reported in-band, as the harness reads it.
*
* A stream that ends on an `error` event did not throw, so the failure is the
* event's own object; this is the same translation the thrown path uses.
*
* @param error - the failure carried by the event.
* @param provider - route name, prefixed to the message.
* @returns the failure as the harness sees it.
*/
function failureOf(error, provider, baseURL) {
	return translateFailure(error, provider, false, baseURL);
}
//#endregion
//#region lib/types/model-defaults.generated.js
/** The preset this table was read from, for the note a configuration surface shows. */
const LIBRARY_PRESET_SOURCE = "@snnh/llm-api/presets/mainstream-2026-12.config.yaml";
/** The date the preset says its own facts were checked against the vendors. */
const LIBRARY_PRESET_CHECKED = "2026-12-12";
/** Every family the preset declares, in preset order. */
const LIBRARY_FAMILY_DEFAULTS = [
	{
		family: "deepseek-v4",
		match: ["deepseek-v4"],
		contextWindow: 1e6,
		maxTokens: 384e3,
		modalities: ["text"]
	},
	{
		family: "deepseek-responses",
		match: ["deepseek-flash"],
		contextWindow: 1e6,
		maxTokens: 384e3,
		modalities: ["text", "image"]
	},
	{
		family: "deepseek-anthropic",
		match: ["deepseek-flash-anthropic", "deepseek-v4-pro-anthropic"],
		contextWindow: 1e6,
		maxTokens: 384e3,
		modalities: ["text", "image"]
	},
	{
		family: "deepseek-reasoner",
		match: ["deepseek-reasoner"],
		contextWindow: 128e3,
		maxTokens: 65536
	},
	{
		family: "qwen3.8",
		match: ["qwen3.8", "qwen-flash"],
		contextWindow: 1e6,
		maxTokens: 65536,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "qwen3.7",
		match: ["qwen3.7"],
		contextWindow: 1e6,
		maxTokens: 65536,
		modalities: ["text", "image"]
	},
	{
		family: "qwen-coder",
		match: ["qwen3-coder"],
		contextWindow: 1e6,
		maxTokens: 65536
	},
	{
		family: "glm-5.3",
		match: ["glm-5.3"],
		contextWindow: 1e6,
		maxTokens: 128e3
	},
	{
		family: "glm-5.2",
		match: ["glm-5.2"],
		contextWindow: 1e6,
		maxTokens: 128e3
	},
	{
		family: "glm-5",
		match: ["glm-5", "glm-4"],
		contextWindow: 1e6,
		maxTokens: 128e3
	},
	{
		family: "kimi-k3",
		match: ["kimi-k3"],
		contextWindow: 1e6,
		maxTokens: 128e3,
		modalities: ["text", "image"]
	},
	{
		family: "kimi-k2.7",
		match: ["kimi-k2.7"],
		contextWindow: 256e3,
		maxTokens: 65536,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "kimi-k2.6",
		match: ["kimi-k2.6"],
		contextWindow: 256e3,
		maxTokens: 65536,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "kimi-for-coding",
		match: ["kimi-for-coding"],
		contextWindow: 256e3,
		maxTokens: 65536
	},
	{
		family: "minimax-m3.1",
		match: ["MiniMax-M3.1"],
		contextWindow: 1e6,
		maxTokens: 128e3,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "minimax-m3",
		match: ["MiniMax-M3"],
		contextWindow: 1e6,
		maxTokens: 128e3,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "minimax-m2",
		match: ["MiniMax-M2"],
		contextWindow: 256e3,
		maxTokens: 65536,
		modalities: ["text", "image"]
	},
	{
		family: "minimax-m4",
		match: ["MiniMax-M4"],
		contextWindow: 1e6,
		maxTokens: 262144,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "minimax-m4-openai",
		match: ["MiniMax-M4-openai"],
		contextWindow: 1e6,
		maxTokens: 262144,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "minimax-m4-responses",
		match: ["MiniMax-M4-responses"],
		contextWindow: 1e6,
		maxTokens: 262144,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "ernie-5.5",
		match: ["ernie-5.5-flash-preview", "ernie-5.5"],
		contextWindow: 1e6,
		maxTokens: 1e6,
		modalities: ["text"]
	},
	{
		family: "ernie-light-dt",
		match: ["ernie-light-dt"],
		contextWindow: 1e6,
		maxTokens: 131072,
		modalities: ["text"]
	},
	{
		family: "ernie-4.5-vl",
		match: ["ernie-4.5"],
		contextWindow: 256e3,
		maxTokens: 65536,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "hunyuan",
		match: [
			"hy3",
			"hy4",
			"hunyuan"
		],
		contextWindow: 256e3,
		maxTokens: 65536,
		modalities: ["text", "image"]
	},
	{
		family: "doubao",
		match: [
			"doubao-seed-2-1",
			"doubao-seed-2-0-lite-260428",
			"doubao-seed-2-0-mini-260428",
			"doubao-seed-character",
			"doubao-seed-evolving"
		],
		contextWindow: 256e3,
		maxTokens: 65536,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "stepfun",
		match: ["step-"],
		contextWindow: 256e3,
		maxTokens: 65536
	},
	{
		family: "gpt-6.3",
		match: ["gpt-6.3"],
		contextWindow: 105e4,
		maxTokens: 128e3,
		modalities: ["text", "image"]
	},
	{
		family: "gpt-6",
		match: ["gpt-6"],
		contextWindow: 105e4,
		maxTokens: 128e3,
		modalities: ["text", "image"]
	},
	{
		family: "gpt-6.2",
		match: ["gpt-6.2"],
		contextWindow: 105e4,
		maxTokens: 128e3,
		modalities: ["text", "image"]
	},
	{
		family: "gpt-5",
		match: [
			"^gpt-5\\.2(?:-pro)?$",
			"^gpt-5\\.4(?:-(?:mini|pro))?$",
			"^gpt-5\\.5(?:-pro)?$",
			"^gpt-5\\.6(?:-(?:luna|sol|terra))?$"
		],
		contextWindow: 4e5,
		maxTokens: 128e3,
		modalities: ["text", "image"]
	},
	{
		family: "claude-5",
		match: [
			"claude-opus-5",
			"claude-sonnet-5",
			"claude-haiku-5",
			"claude-fable-5",
			"claude-mythos-5",
			"claude-opus-4-8",
			"claude-opus-4-7",
			"claude-opus-4-6",
			"claude-sonnet-4-6",
			"claude-haiku-4-5"
		],
		contextWindow: 1e6,
		maxTokens: 128e3,
		modalities: ["text", "image"]
	},
	{
		family: "gemini-4",
		match: ["gemini-4"],
		contextWindow: 1048576,
		maxTokens: 65536,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "gemini-3.8",
		match: ["gemini-3.8"],
		contextWindow: 1e6,
		maxTokens: 65536,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "grok",
		match: ["grok-"],
		contextWindow: 5e5,
		maxTokens: 65536,
		modalities: ["text", "image"]
	},
	{
		family: "mistral",
		match: ["mistral-", "magistral-"],
		contextWindow: 1e6,
		maxTokens: 65536,
		modalities: ["text", "image"]
	},
	{
		family: "or-anthropic",
		match: ["anthropic/"],
		contextWindow: 1e6,
		maxTokens: 128e3,
		modalities: ["text", "image"]
	},
	{
		family: "or-openai",
		match: ["openai/"],
		contextWindow: 4e5,
		maxTokens: 128e3,
		modalities: ["text", "image"]
	},
	{
		family: "or-google",
		match: ["google/"],
		contextWindow: 1048576,
		maxTokens: 65536,
		modalities: [
			"text",
			"image",
			"video"
		]
	},
	{
		family: "or-chinese",
		match: [
			"deepseek/",
			"qwen/",
			"moonshotai/",
			"z-ai/",
			"minimax/"
		],
		contextWindow: 256e3,
		maxTokens: 65536,
		modalities: ["text", "image"]
	},
	{
		family: "ollama-local",
		match: ["ollama/"],
		contextWindow: 131072,
		maxTokens: 8192
	}
];
//#endregion
//#region lib/types/model-defaults.js
/**
* Per-family model defaults.
*
* A profile that names a model the user adopted by hand — no catalog to read
* — otherwise gets an adapter's most conservative guess about what that
* endpoint accepts. This table fills the gap with researched facts about the
* mainstream families, so a bare `models: [{ id: deepseek-v4-flash }]` is
* usable without restating what the family already implies.
*
* Four rules govern every entry:
*
* 1. **A profile always wins.** These are defaults, not capabilities: a
*    profile field that states an answer keeps it, and the table only fills
*    what the profile left open. Editing this file never changes a model the
*    user described.
* 2. **Nothing is invented.** Every entry records where it came from — the
*    model owner's own API documentation, or the official catalog snapshot of
*    2026-10-10 that the harness ships. A family whose wire spelling is
*    unconfirmed carries no entry rather than a guess.
* 3. **Only the owner's deployment counts.** An open-weight model's parameters
*    are the ones the model's own platform documents; what a reseller,
*    aggregator, or gateway requires of the same model id is never a source,
*    and a family whose owner documents nothing is left without an entry.
* 4. **Sampling is never defaulted.** `temperature` / `top_p` / `top_k` stay
*    unset: vendors disagree about their reachable ranges under thinking, and
*    an invented value is worse than the endpoint's own default.
*
* Editing: append or reorder {@link MODEL_DEFAULT_RULES}. Rules are matched
* top-down against the lowercased model id and the first hit wins, so a
* specific rule must precede the general rule of its family.
*
* Below the hand-written table sits the library's own one. `@snnh/llm-api`
* ships a preset describing the mainstream families it is configured with, and
* `build/generate-family-defaults.mjs` reduces it into
* {@link LIBRARY_FAMILY_DEFAULTS} — a committed, regenerable table rather than
* a second copy that drifts. That layer answers only for what this file has no
* entry for, and carries only protocol-neutral facts (context, output, input
* modalities): the preset spells thinking knobs for the wire its provider
* speaks, and lists the same model under several.
*
* @module dsh-llm-service-lite/model-defaults
*/
/**
* Output cap sent on the Anthropic Messages wire for a model no rule matches.
* The protocol requires the field, so silence is not an option; 64k is the
* largest value every current Anthropic-compatible endpoint accepts.
*/
const ANTHROPIC_FALLBACK_MAX_TOKENS = 65536;
/**
* The researched family table. Order matters: the first rule whose pattern
* matches the lowercased model id wins, so keep specific rules above the
* general rule of the same family.
*/
const MODEL_DEFAULT_RULES = [
	{
		family: "claude-5-reasoning",
		match: [/^claude-(fable-5|sonnet-5)/],
		contextWindow: 1e6,
		maxTokens: 128e3,
		modalities: ["text", "image"],
		effort: [
			"low",
			"medium",
			"high",
			"xhigh",
			"max"
		],
		effortDefault: "high",
		anthropicMaxTokens: 131072,
		note: "Anthropic models overview: Fable 5.1 / Sonnet 5 adaptive thinking with effort high, max output 128K, read 2026-10-10"
	},
	{
		family: "claude-opus-5",
		match: [/^claude-opus-5/],
		contextWindow: 1e6,
		maxTokens: 128e3,
		modalities: ["text", "image"],
		effort: [
			"low",
			"medium",
			"high",
			"xhigh",
			"max"
		],
		effortDefault: "medium",
		anthropicMaxTokens: 131072,
		note: "Anthropic models overview: Opus 5.5 adaptive thinking with effort medium, max output 128K, read 2026-10-10"
	},
	{
		family: "claude-5",
		match: [/^claude-(opus-5|sonnet-5|haiku-5|fable-5)/],
		contextWindow: 1e6,
		maxTokens: 128e3,
		modalities: ["text", "image"],
		effort: [
			"low",
			"medium",
			"high",
			"xhigh",
			"max"
		],
		anthropicMaxTokens: 131072,
		note: "Official catalog (models.dev anthropic: output 128000, effort low..max), read 2026-10-10"
	},
	{
		family: "claude-128k",
		match: [/^claude-(opus-4-[678]|sonnet-4-6)/],
		contextWindow: 1e6,
		maxTokens: 128e3,
		modalities: ["text", "image"],
		effort: [
			"low",
			"medium",
			"high",
			"xhigh",
			"max"
		],
		anthropicMaxTokens: 131072,
		note: "Official catalog (pi-ai 1.0.2: max output 128000), no vendor doc read, 2026-10-10"
	},
	{
		family: "claude-64k",
		match: [/^claude-(opus-4-5|sonnet-4-5|haiku-4-5)/],
		contextWindow: 2e5,
		maxTokens: 64e3,
		modalities: ["text", "image"],
		anthropicMaxTokens: 65536,
		note: "Anthropic models overview (Haiku 4.5 max output 64K) + official catalog, read 2026-10-10"
	},
	{
		family: "claude-other",
		match: [/^claude-/],
		modalities: ["text", "image"],
		anthropicMaxTokens: 65536,
		note: "Conservative Claude default, pi-ai catalog 1.0.2, read 2026-10-10"
	},
	{
		family: "kimi-coding-k3",
		match: [/^k3(-256k)?$/],
		contextWindow: 1048576,
		maxTokens: 131072,
		modalities: ["text", "image"],
		effort: [
			"low",
			"high",
			"max"
		],
		effortDefault: "max",
		anthropicMaxTokens: 131072,
		note: "Moonshot K3 docs (default effort max) + models.dev kimi-code-plan-cn output 131072, read 2026-10-10"
	},
	{
		family: "kimi-coding",
		match: [/^kimi-for-coding/],
		contextWindow: 1048576,
		maxTokens: 32768,
		modalities: ["text", "image"],
		effort: [
			"low",
			"high",
			"max"
		],
		effortDefault: "max",
		anthropicMaxTokens: 32768,
		note: "Kimi Code docs: `kimi-for-coding` now serves K2.8 Preview with effort low/high/max default max over 1M context; official catalog records output 32768, read 2026-10-10"
	},
	{
		family: "minimax-m3.1",
		match: [/^minimax-m3\.1/],
		contextWindow: 1e6,
		maxTokens: 512e3,
		modalities: ["text", "image"],
		effort: [
			"low",
			"medium",
			"high",
			"xhigh",
			"max"
		],
		effortDefault: "max",
		anthropicMaxTokens: 524288,
		note: "MiniMax Anthropic API docs: M3.1-Flash-Preview output_config.effort low..max, default max, read 2026-10-10"
	},
	{
		family: "minimax-m3",
		match: [/^minimax-m3/],
		contextWindow: 1e6,
		maxTokens: 512e3,
		modalities: ["text", "image"],
		thinking: ["adaptive", "disabled"],
		anthropicMaxTokens: 524288,
		note: "MiniMax docs: M3 thinking off by default, adaptive enables it; models.dev output 512000, read 2026-10-10"
	},
	{
		family: "minimax-m2",
		match: [/^minimax-m2/],
		contextWindow: 204800,
		maxTokens: 131072,
		modalities: ["text"],
		anthropicMaxTokens: 131072,
		note: "MiniMax Anthropic API docs + models.dev: output 131072, read 2026-10-10"
	},
	{
		family: "deepseek-v4-vision",
		match: [/^deepseek-(v4-flash|v4\.1|flash)/],
		contextWindow: 1e6,
		maxTokens: 393216,
		modalities: ["text", "image"],
		reasoningContent: true,
		replayReasoning: true,
		replayRequired: true,
		thinkingStyle: "thinking",
		effort: [
			"low",
			"high",
			"max"
		],
		effortDefault: "high",
		note: "DeepSeek thinking-mode docs: effort low/high/max, default high (minimal→low, medium/xhigh→high, ultra→max); reasoning_content must be replayed, read 2026-10-10"
	},
	{
		family: "deepseek-v4",
		match: [/^deepseek-v4/],
		contextWindow: 1e6,
		maxTokens: 393216,
		modalities: ["text"],
		reasoningContent: true,
		replayReasoning: true,
		replayRequired: true,
		thinkingStyle: "thinking",
		effort: [
			"low",
			"high",
			"max"
		],
		effortDefault: "high",
		note: "DeepSeek thinking-mode docs: effort low/high/max, default high; thinking defaults enabled, read 2026-10-10"
	},
	{
		family: "deepseek",
		match: [/^deepseek-/],
		reasoningContent: true,
		thinkingStyle: "thinking",
		note: "DeepSeek family default, read 2026-10-10"
	},
	{
		family: "kimi-k3",
		match: [/^kimi-k3/],
		contextWindow: 1048576,
		maxTokens: 1048576,
		modalities: ["text", "image"],
		reasoningContent: true,
		replayReasoning: true,
		replayRequired: true,
		thinkingStyle: "effort_only",
		effort: [
			"low",
			"high",
			"max"
		],
		effortDefault: "max",
		note: "Moonshot K3 docs (top-level reasoning_effort, default max; assistant message must be replayed intact), read 2026-10-10"
	},
	{
		family: "kimi-k2.7",
		match: [/^kimi-k2\.7/],
		contextWindow: 262144,
		maxTokens: 262144,
		modalities: ["text", "image"],
		reasoningContent: true,
		replayReasoning: true,
		replayRequired: true,
		thinking: ["enabled"],
		note: "Moonshot docs: kimi-k2.7-code cannot disable thinking, preserved thinking always on, read 2026-10-10"
	},
	{
		family: "kimi-k2.6",
		match: [/^kimi-k2\.6/],
		contextWindow: 262144,
		maxTokens: 262144,
		modalities: ["text", "image"],
		reasoningContent: true,
		thinking: ["enabled", "disabled"],
		note: "Moonshot docs: kimi-k2.6 toggle + optional thinking.keep, read 2026-10-10"
	},
	{
		family: "kimi",
		match: [/^kimi-/, /^moonshot/],
		modalities: ["text", "image"],
		reasoningContent: true,
		note: "Moonshot family default, read 2026-10-10"
	},
	{
		family: "glm-5.3-vision",
		match: [/^glm-5\.3-flash/],
		contextWindow: 1e6,
		maxTokens: 131072,
		modalities: ["text", "image"],
		reasoningContent: true,
		thinkingStyle: "thinking",
		thinking: ["enabled"],
		effort: [
			"low",
			"high",
			"max"
		],
		effortDefault: "max",
		anthropicMaxTokens: 131072,
		note: "Zhipu docs: GLM-5.3-Flash forces thinking (only enabled), effort low/high/max default max, 1M context / 128K output, image+video input, read 2026-10-10"
	},
	{
		family: "glm-vision",
		match: [/^glm-5v/, /^glm-4\.6v/],
		contextWindow: 2e5,
		maxTokens: 131072,
		modalities: ["text", "image"],
		reasoningContent: true,
		thinkingStyle: "thinking",
		note: "Zhipu docs: glm-5v-turbo / glm-4.6v accept images and choose thinking dynamically, read 2026-10-10"
	},
	{
		family: "glm-5.3",
		match: [/^glm-5\.3/],
		contextWindow: 1e6,
		maxTokens: 131072,
		reasoningContent: true,
		thinkingStyle: "thinking",
		thinking: ["enabled"],
		effort: [
			"low",
			"high",
			"max"
		],
		effortDefault: "max",
		anthropicMaxTokens: 131072,
		note: "Zhipu docs: glm-5.3 cannot disable thinking, effort low/high/max default max, 1M context / 128K output, read 2026-10-10"
	},
	{
		family: "glm-5.2",
		match: [/^glm-5\.2/],
		contextWindow: 1e6,
		maxTokens: 131072,
		reasoningContent: true,
		thinkingStyle: "thinking",
		effort: ["high", "max"],
		effortDefault: "max",
		note: "Zhipu docs: glm-5.2 effort high/max with max as the default, read 2026-10-10"
	},
	{
		family: "glm",
		match: [/^glm-/],
		reasoningContent: true,
		thinkingStyle: "thinking",
		note: "Zhipu family default: thinking {type, clear_thinking}, read 2026-10-10"
	},
	{
		family: "qwen3.8-max",
		match: [/^qwen3\.8-max/],
		contextWindow: 1e6,
		maxTokens: 131072,
		modalities: ["text", "image"],
		reasoningContent: true,
		replayReasoning: true,
		replayRequired: true,
		thinkingStyle: "enable_thinking",
		thinking: ["enabled", "disabled"],
		effort: [
			"low",
			"medium",
			"xhigh"
		],
		effortDefault: "xhigh",
		note: "Alibaba Model Studio: qwen3.8-max effort low/medium/xhigh, default xhigh (cannot combine with thinking_budget); preserve_thinking defaults true, read 2026-10-10"
	},
	{
		family: "qwen3.8",
		match: [/^qwen3\.8/],
		contextWindow: 1e6,
		maxTokens: 131072,
		modalities: ["text", "image"],
		reasoningContent: true,
		thinkingStyle: "enable_thinking",
		thinking: ["enabled", "disabled"],
		effort: [
			"low",
			"medium",
			"xhigh"
		],
		effortDefault: "xhigh",
		note: "Qwen AI platform API reference: Qwen3.8 series effort low/medium/xhigh, default xhigh, read 2026-10-10"
	},
	{
		family: "qwen3.7-max",
		match: [/^qwen3\.7-max/],
		contextWindow: 1e6,
		maxTokens: 131072,
		modalities: ["text"],
		reasoningContent: true,
		thinkingStyle: "enable_thinking",
		thinking: ["enabled", "disabled"],
		note: "Alibaba Model Studio: qwen3.7-max text-only, read 2026-10-10"
	},
	{
		family: "qwen3.5+",
		match: [/^qwen3\.[5-8]/],
		contextWindow: 1e6,
		maxTokens: 65536,
		modalities: ["text", "image"],
		reasoningContent: true,
		thinkingStyle: "enable_thinking",
		thinking: ["enabled", "disabled"],
		note: "Alibaba Model Studio deep-thinking docs (enable_thinking, default on for 3.5+), read 2026-10-10"
	},
	{
		family: "qwen",
		match: [
			/^qwen/,
			/^qwq/,
			/^qvq/
		],
		reasoningContent: true,
		thinkingStyle: "enable_thinking",
		note: "Qwen family default (Qwen AI platform ignores reasoning_effort), read 2026-10-10"
	},
	{
		family: "doubao-seed-2.0",
		match: [/^doubao-seed-2-0/, /^doubao-seed-character/],
		contextWindow: 256e3,
		maxTokens: 128e3,
		modalities: ["text", "image"],
		reasoningContent: true,
		thinkingStyle: "thinking",
		effort: [
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max"
		],
		effortDefault: "medium",
		note: "Volcengine Ark deep-thinking docs: seed-2.0/character default effort medium (minimal disables thinking), read 2026-10-10"
	},
	{
		family: "doubao-seed",
		match: [
			/^doubao-/,
			/^seed-/,
			/\/seed-/
		],
		contextWindow: 256e3,
		maxTokens: 256e3,
		modalities: ["text", "image"],
		reasoningContent: true,
		thinkingStyle: "thinking",
		effort: [
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max"
		],
		effortDefault: "high",
		note: "Volcengine Ark deep-thinking docs (thinking.type enabled/disabled/auto; seed-2.1/evolving default effort high), read 2026-10-10"
	},
	{
		family: "hunyuan-hy4",
		match: [/^hy4/, /^hunyuan-4/],
		contextWindow: 1024e3,
		maxTokens: 64e3,
		reasoningContent: true,
		thinkingStyle: "thinking",
		effort: [
			"low",
			"medium",
			"high"
		],
		effortDefault: "high",
		note: "Tencent Hunyuan docs: hy4-preview/hy3 default reasoning_effort high; low maps to high when tools are present, read 2026-10-10"
	},
	{
		family: "hunyuan",
		match: [/^hy\d/, /^hunyuan/],
		contextWindow: 256e3,
		maxTokens: 128e3,
		reasoningContent: true,
		thinkingStyle: "thinking",
		effort: [
			"low",
			"medium",
			"high"
		],
		effortDefault: "high",
		note: "Tencent Hunyuan deep-thinking docs: thinking {type} plus reasoning_effort, default high, read 2026-10-10"
	},
	{
		family: "ernie-5.0",
		match: [/^ernie-5\.0/],
		contextWindow: 131072,
		maxTokens: 65536,
		modalities: ["text", "image"],
		reasoningContent: true,
		thinkingStyle: "enable_thinking",
		thinking: ["enabled", "disabled"],
		note: "Baidu Qianfan model list (ERNIE 5.0 listed under 视觉理解) + deep-thinking docs, read 2026-10-10"
	},
	{
		family: "ernie-5.1",
		match: [/^ernie-5\.1/],
		contextWindow: 131072,
		maxTokens: 65536,
		modalities: ["text"],
		reasoningContent: true,
		thinkingStyle: "enable_thinking",
		thinking: ["enabled", "disabled"],
		note: "Baidu Qianfan model list (text only; thinking_budget supported) + enable_thinking family spelling, read 2026-10-10"
	},
	{
		family: "ernie-x1",
		match: [/^ernie-x1/],
		contextWindow: 65536,
		maxTokens: 65536,
		reasoningContent: true,
		thinking: ["enabled"],
		note: "Baidu Qianfan deep-thinking docs: ERNIE X1 is thinking-only, read 2026-10-10"
	},
	{
		family: "ernie-vl",
		match: [/^ernie-.*-vl/],
		contextWindow: 131072,
		maxTokens: 16384,
		modalities: ["text", "image"],
		note: "Baidu Qianfan vision model list (ernie-4.5-turbo-vl, ernie-4.5-vl-28b-a3b), read 2026-10-10"
	},
	{
		family: "step-5",
		match: [/^step-5/],
		contextWindow: 1e6,
		maxTokens: 65536,
		modalities: ["text", "image"],
		effort: [
			"low",
			"medium",
			"high"
		],
		effortDefault: "medium",
		note: "StepFun docs: step-5-preview carries a 1M context; reasoning_effort low/medium/high, medium recommended, read 2026-10-10"
	},
	{
		family: "step",
		match: [/^step-\d/],
		contextWindow: 256e3,
		maxTokens: 256e3,
		modalities: ["text", "image"],
		effort: [
			"low",
			"medium",
			"high"
		],
		effortDefault: "medium",
		note: "StepFun reasoning docs: reasoning_effort low/medium/high with medium the recommended default; reasoning arrives in a `reasoning` field, read 2026-10-10"
	},
	{
		family: "mimo",
		match: [/^mimo-/],
		contextWindow: 1048576,
		maxTokens: 131072,
		modalities: ["text", "image"],
		reasoningContent: true,
		replayReasoning: true,
		replayRequired: true,
		thinkingStyle: "thinking",
		thinking: ["enabled", "disabled"],
		note: "Xiaomi MiMo docs (thinking default on; reasoning_content must be replayed with tool calls, else 400), read 2026-10-10"
	},
	{
		family: "sensenova",
		match: [/^sensenova-/],
		contextWindow: 262144,
		maxTokens: 65536,
		modalities: ["text", "image"],
		effort: [
			"low",
			"medium",
			"high",
			"max"
		],
		effortDefault: "high",
		note: "SenseNova platform docs: thinking on by default, reasoning_effort low/medium/high/max default high, `reasoning` field not replayed, read 2026-10-10"
	},
	{
		family: "longcat",
		match: [/^longcat/],
		contextWindow: 1e6,
		maxTokens: 131072,
		modalities: ["text"],
		thinkingStyle: "thinking",
		thinking: ["enabled", "disabled"],
		anthropicMaxTokens: 131072,
		note: "LongCat API docs: thinking {type: enabled|disabled}; LongCat-2.5-Preview/2.0 max output 131072 over 1M context on both OpenAI and Anthropic endpoints, read 2026-10-10"
	},
	{
		family: "openai-reasoning-nodefault",
		match: [/^gpt-5\.1/],
		contextWindow: 4e5,
		maxTokens: 128e3,
		modalities: ["text", "image"],
		replayReasoning: false,
		effort: [
			"low",
			"medium",
			"high"
		],
		note: "OpenAI docs: gpt-5.1 defaults reasoning_effort to none, read 2026-10-10"
	},
	{
		family: "openai-reasoning",
		match: [
			/^gpt-5/,
			/^gpt-6/,
			/^o[1-4]/
		],
		contextWindow: 4e5,
		maxTokens: 128e3,
		modalities: ["text", "image"],
		replayReasoning: false,
		effort: [
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max"
		],
		effortDefault: "medium",
		note: "OpenAI reasoning docs: reasoning_effort defaults to medium (gpt-5.5/5.6/6.x), encrypted replay only, read 2026-10-10"
	}
];
/**
* Every spelling of one model id a rule may be written against.
*
* Providers name their models in more than one shape: the vendor's own id
* (`claude-haiku-5.5`), a gateway's namespaced form
* (`anthropic/claude-haiku-5.5`), and the router form that marks a normalized
* id with a leading `~` (`~anthropic/claude-opus-latest`). A rule is written
* once against the model's own name, and every spelling is offered to it, so a
* namespaced id resolves to the same family as the bare one.
* @param modelId - the model id as the profile spells it.
* @returns the lowercased id and every suffix after a leading `vendor/` or `~`.
*/
function idSpellingsOf(modelId) {
	const id = modelId.toLowerCase();
	const spellings = [id];
	let rest = id.startsWith("~") ? id.slice(1) : id;
	spellings.push(rest);
	while (rest.includes("/")) {
		rest = rest.slice(rest.indexOf("/") + 1);
		spellings.push(rest);
	}
	return spellings;
}
/** What one generated entry says, in the note a configuration surface shows. */
const LIBRARY_NOTE = `${LIBRARY_PRESET_SOURCE} (checked ${LIBRARY_PRESET_CHECKED}); context, output, and input modalities only`;
/** `RegExp` metacharacters, so a prefix pattern is read as the literal id prefix it is. */
const REGEXP_METACHARACTERS = /[.*+?^${}()|[\]\\]/gu;
/**
* One pattern of the library's preset, as the rule table's own spelling.
*
* The library's reading is the one this reproduces: a pattern that starts with
* `^` or ends with `$` is a regular expression, and every other pattern is a
* model-id prefix. Model ids are compared lowercased, so the prefix is too.
* @param pattern - one `match` entry of the preset.
* @returns the pattern as a rule matcher.
*/
function matcherOf(pattern) {
	return pattern.startsWith("^") || pattern.endsWith("$") ? new RegExp(pattern, "iu") : new RegExp(`^${pattern.toLowerCase().replaceAll(REGEXP_METACHARACTERS, "\\$&")}`, "u");
}
/**
* The library's preset as rules, reduced to the facts this adapter carries.
*
* Nothing wire-specific crosses over: the preset states thinking knobs for the
* provider it declares, not for this adapter's route, and those declarations
* stay with the hand-written table.
*/
const LIBRARY_RULES = LIBRARY_FAMILY_DEFAULTS.map((entry) => ({
	family: entry.family,
	match: entry.match.map(matcherOf),
	...entry.contextWindow === void 0 ? {} : { contextWindow: entry.contextWindow },
	...entry.maxTokens === void 0 ? {} : { maxTokens: entry.maxTokens },
	...entry.modalities === void 0 || entry.modalities.length === 0 ? {} : { modalities: entry.modalities },
	note: LIBRARY_NOTE
}));
/**
* Both layers in the order they are consulted: what this repository researched
* first, then what the library's preset publishes for everything else.
*/
const RULES = [...MODEL_DEFAULT_RULES, ...LIBRARY_RULES];
/**
* Memo of resolved rules: every request resolves a model id through the rule
* table, and a route serving ids it never enumerated would otherwise re-scan
* every pattern per call. Bounded so an endless stream of distinct ids cannot
* grow it without limit; clearing drops the cache rather than slowing lookups.
*/
const RULE_CACHE = /* @__PURE__ */ new Map();
const RULE_CACHE_LIMIT = 512;
/**
* The rule that speaks for one model, or nothing when no family matches.
* @param modelId - the model id as the profile spells it, in any provider naming.
* @returns the first matching rule: this repository's research, then the library's preset.
*/
function modelDefaultRuleOf(modelId) {
	if (RULE_CACHE.has(modelId)) return RULE_CACHE.get(modelId);
	const spellings = idSpellingsOf(modelId);
	const rule = RULES.find((entry) => entry.match.some((pattern) => spellings.some((id) => pattern.test(id))));
	if (RULE_CACHE.size >= RULE_CACHE_LIMIT) RULE_CACHE.clear();
	RULE_CACHE.set(modelId, rule);
	return rule;
}
/**
* One model's researched defaults, spelled as a profile would state them.
*
* This is what a configuration surface writes into a document when a user asks
* to see the defaults rather than inherit them: every field is the same
* vocabulary the profile schema accepts, so the reply can be written through
* unchanged and edited afterwards like anything else the user typed.
* @param modelId - the model id as the profile spells it.
* @param interfaceType - the route's protocol, which decides whether a cap is stated.
* @returns the declarations, or nothing when no family speaks for this id.
*/
function declaredDefaultsOf(modelId, interfaceType) {
	const rule = modelDefaultRuleOf(modelId);
	if (rule === void 0) return void 0;
	const capabilities = {};
	if (rule.modalities !== void 0) capabilities["modalities"] = [...rule.modalities];
	if (rule.effort !== void 0) capabilities["effort"] = [...rule.effort];
	if (rule.thinking !== void 0) capabilities["thinking"] = [...rule.thinking];
	if (rule.thinkingStyle !== void 0) capabilities["thinkingStyle"] = rule.thinkingStyle;
	if (rule.reasoningContent !== void 0) capabilities["reasoningContent"] = rule.reasoningContent;
	if (rule.replayReasoning !== void 0) capabilities["replayReasoning"] = rule.replayReasoning;
	const defaults = interfaceType === "anthropic-messages" && rule.anthropicMaxTokens !== void 0 ? { maxTokens: rule.anthropicMaxTokens } : {};
	return {
		id: modelId,
		...rule.contextWindow === void 0 ? {} : { contextWindow: rule.contextWindow },
		...rule.maxTokens === void 0 ? {} : { maxTokens: rule.maxTokens },
		capabilities,
		defaults,
		note: rule.note
	};
}
/**
* The output cap an Anthropic Messages request declares for one model, absent
* a profile or caller override.
* @param modelId - the model id as the profile spells it.
* @returns the family's cap, else {@link ANTHROPIC_FALLBACK_MAX_TOKENS}.
*/
function anthropicMaxTokensOf(modelId) {
	return modelDefaultRuleOf(modelId)?.anthropicMaxTokens ?? 65536;
}
//#endregion
//#region lib/types/config.js
/**
* Configuration schema and provider-profile vocabulary for the OWC-style
* adapter.
*
* The shape follows OpenWebCode's model-provider layer rather than pi-ai's
* catalog: a profile is a self-contained endpoint declaration — protocol,
* endpoint, credential, and the models it serves — and the `providers` dict
* key is the route a request selects. Nothing here assumes an installed
* catalog knows the provider, so a gateway reaches the same code path as a
* first-party endpoint.
*
* One deliberate departure: a credential may be named as a harness reference
* (`apiKeyEnv`) instead of being written into the configuration, which is how
* a deployment keeps secrets out of a file that may be committed. An inline
* `apiKey` remains available for a profile imported verbatim from OWC.
*
* @module dsh-llm-service-lite/config
*/
/**
* Wire protocols a provider profile may name, spelled the way OWC spells
* them. `openai-chat-completions` is the broadest by far: DeepSeek, Qwen,
* GLM, Kimi, and every self-hosted vLLM or SGLang server speak it, which is
* why it is the default a configuration surface should offer first.
*
* `google-generative-ai` is Gemini's own `generateContent` wire, spelled the
* way the harness names it on its Models page so one vocabulary covers both
* surfaces. It is not the vendor's OpenAI-compatible mount: that endpoint is
* an `openai-chat-completions` route, and this protocol is the native one that
* carries thought signatures, thinking levels, and video parts.
*/
const INTERFACE_TYPES = [
	"openai-chat-completions",
	"anthropic-messages",
	"openai-responses",
	"google-generative-ai"
];
/**
* The name `@snnh/llm-api` uses for each protocol this adapter serves.
*
* The two vocabularies differ in exactly one place: the library calls Gemini's
* wire `gemini-generate-content`, while this adapter spells it the way the
* harness does. The mapping lives beside the vocabulary so a request path and a
* discovery draft translate a protocol the same way.
*/
const LIBRARY_INTERFACE_TYPES = {
	"openai-chat-completions": "openai-chat-completions",
	"anthropic-messages": "anthropic-messages",
	"openai-responses": "openai-responses",
	"google-generative-ai": "gemini-generate-content"
};
/**
* Reasoning-effort levels a model may offer, ordered least to most expensive.
*
* The list is closed. A level id is also its wire spelling for
* `openai-chat-completions`, and the harness's selector offers exactly what a
* model declares, so a profile names the subset its endpoint accepts — in the
* order that endpoint escalates — from these seven and no more: a spelling
* outside the list is refused where the profile is written, not resolved to
* nothing at request time. A gateway whose vocabulary differs states that wire
* field through `extraBody`; a level worth publishing for every route is added
* here, where the type system then asks the browser mirror and the copy for it.
*
* A Gemini model declares the five levels its `thinkingLevel` accepts —
* `minimal` through `xhigh` — and nothing wider: the endpoint refuses a level
* outside that ladder.
*/
const EFFORT_LEVELS = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra"
];
/**
* Thinking modes a model may accept. `disabled` is a capability that means
* the endpoint can be told to stop thinking; a model offering only that mode
* publishes no selectable reasoning levels.
*/
const THINKING_MODES = [
	"adaptive",
	"enabled",
	"disabled"
];
/**
* How a chat-completions endpoint spells the thinking switch, mirroring OWC's
* `thinkingStyle`: `thinking` and `fixed` send `thinking: { type }`,
* `enable_thinking` sends a top-level boolean, and `effort_only` — like an
* unset style — sends only the effort level. The explicit spelling of "no
* switch" exists so an OWC-format document carries over without editing: it
* declares the same behaviour the omitted style already gives.
*
* A Gemini model declares `adaptive`, which is what carries an effort as the
* wire's `thinkingLevel` and asks for thought summaries; `fixed` sends the
* request without an effort and keeps thoughts on, and `effort_only` sends the
* level with no switch at all, which is what a model that always thinks wants.
*/
const THINKING_STYLES = [
	"thinking",
	"fixed",
	"enable_thinking",
	"effort_only"
];
/**
* How a model applies a system prompt that changes mid-conversation, spelled
* exactly as the harness spells it. `in-history` declares that the endpoint
* reads a `system`-role message at any position of the conversation as the
* complete effective prompt, so a changed prompt follows the cached history
* instead of rewriting the first message — the same declaration the first-party
* DeepSeek catalog makes, and one only a Messages endpoint can be asked for.
*/
const SYSTEM_PROMPT_UPDATES = ["in-history"];
/**
* How a model accepts tool declarations that change mid-conversation.
* `addition-only` declares that the endpoint activates a deferred tool when a
* later `system` message names it, so an added tool follows the cached history
* instead of rewriting the declaration list; `in-history` adds that a removed
* tool keeps its declaration and is deactivated the same way. Omission means
* every request declares the complete current list.
*/
const TOOL_UPDATES = ["addition-only", "in-history"];
/**
* Which published visual-token accounting an endpoint charges for one request
* image. The vocabulary exists because the number decides how much of the
* context window an image occupies, and the token meter can only price an image
* against the accounting of the route that will carry it: `area` charges a flat
* pixel grid (Claude bills one token per 750 pixels) and `tiles` charges a base
* plus a price per square tile covered (the OpenAI vision documentation). A
* route that declares neither keeps the meter's own structural heuristic.
*/
const IMAGE_TOKEN_KINDS = ["area", "tiles"];
/**
* Input modalities a model accepts; text is the assumption when none is
* declared. The vocabulary mirrors OWC's; `image` is carried as an inline
* base64 `image_url` part, and `video` is carried as a file handle until the
* harness has a video content block for a native part.
*/
const MODALITIES = [
	"text",
	"image",
	"video"
];
/**
* Default maximum idle interval between two stream events, in milliseconds.
* A gateway that stalls mid-response without closing the socket would
* otherwise hold a turn open forever.
*/
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 3e5;
/**
* Context capacity assumed for a model the profile does not size. The guess
* is deliberately generous rather than conservative: an oversized window costs
* a compaction that would have been unnecessary, while an undersized one
* refuses a request the endpoint would have accepted.
*/
const DEFAULT_CONTEXT_WINDOW = 256e3;
/**
* Output capacity a model the profile sizes nowhere falls back to, and the
* number a blank capacity field shows as inherited. It is the same constant
* the Anthropic Messages wire falls back to for a model no family speaks for
* (`ANTHROPIC_FALLBACK_MAX_TOKENS`), so the displayed default and the sent one
* cannot drift apart.
*/
const DEFAULT_MAX_TOKENS = ANTHROPIC_FALLBACK_MAX_TOKENS;
/**
* Accumulated base64 image payload one request may carry. The default matches
* the official adapter's inline ceiling: beyond it a gateway that accepts the
* request at all tends to answer slowly or truncate, and the caller can do
* better by offloading the oldest occurrence.
*/
const DEFAULT_IMAGE_REQUEST_MAX_BYTES = 20971520;
/** Payload removed as one deterministic offload step. */
const DEFAULT_IMAGE_OFFLOAD_BYTE_QUANTUM = 10485760;
const capabilities = z.object({
	/** Accepted input modalities; omission means text only. */
	modalities: z.array(z.union(MODALITIES)),
	/** Accepted reasoning-effort levels. */
	effort: z.array(z.union(EFFORT_LEVELS)),
	/** Accepted thinking modes. */
	thinking: z.array(z.union(THINKING_MODES)),
	/** How this model's endpoint spells the thinking switch. */
	thinkingStyle: z.union(THINKING_STYLES),
	/** Whether prior reasoning may be replayed through `reasoning_content`. */
	reasoningContent: z.boolean(),
	/** Whether prior reasoning is sent back; absent defers to the model's family. */
	replayReasoning: z.boolean(),
	/** Whether tool declarations may be sent to this model. */
	tools: z.boolean(),
	/** Whether the endpoint replays signed reasoning as its own encrypted item; the Responses wire requests and returns it verbatim. */
	responsesEncryptedReplay: z.boolean(),
	/** Whether the endpoint reads a mid-conversation system message as the effective prompt. */
	systemPromptUpdate: z.union(SYSTEM_PROMPT_UPDATES),
	/** Whether the endpoint activates and deactivates tools through mid-history messages. */
	toolUpdate: z.union(TOOL_UPDATES)
});
const modelDefaults = z.object({
	/** Sampling temperature written when the caller names none. */
	temperature: z.number().min(0).max(2),
	/** Nucleus cutoff written when the caller names none. */
	topP: z.number().min(0).max(1),
	/** Top-k cutoff written when the caller names none. */
	topK: z.number().step(1).min(1),
	/** Output cap asked for when the caller states none. */
	maxTokens: z.number().step(1).min(1)
});
const modelProfile = z.object({
	/** Exact model id sent on the wire. */
	id: z.string().required(),
	/** Display name for selection surfaces; defaults to the id. */
	name: z.string(),
	/** Context capacity in tokens; defaults to the route's `defaultContextWindow`. */
	contextWindow: z.number().step(1).min(1),
	/** Per-request output cap in tokens; defaults to the route's `defaultMaxTokens`. */
	maxTokens: z.number().step(1).min(1),
	/** Declared endpoint capabilities. */
	capabilities,
	/** Pixel budget request images are projected into; `low` selects the low-detail grid. */
	imagePixelBudget: z.union([z.number().step(1).min(1), z.const("low")]),
	/** Encoded-byte target for one request image. */
	imageMaxBytes: z.number().step(1).min(1),
	/**
	* Visual-token accounting this endpoint charges. The single-branch union is
	* what keeps the field absent when a profile omits it: a bare nested object
	* is materialized as `{}` and would then fail its own required `kind`.
	*/
	imageTokens: z.union([z.object({
		kind: z.union(IMAGE_TOKEN_KINDS).required(),
		per: z.number(),
		tile: z.number(),
		base: z.number(),
		perTile: z.number()
	})]),
	/** Request parameters this model sends when the caller states none. */
	defaults: modelDefaults
});
const providerProfile = z.object({
	/** Label shown by selection surfaces; defaults to the route key. */
	displayName: z.string(),
	/** Whether the route registers at all. */
	enabled: z.boolean().default(true),
	/** Wire protocol every model on this route speaks. */
	interfaceType: z.union(INTERFACE_TYPES),
	/** Official-format model configuration this route starts from. */
	catalog: z.union([z.string(), z.dict(z.any())]),
	/** Endpoint of every model on the route. */
	baseURL: z.string(),
	/** Credential reference resolved per request through the harness credential seam. */
	apiKeyEnv: z.string().role("credential-ref"),
	/** Inline credential; prefer `apiKeyEnv` on a managed deployment. */
	apiKey: z.string().role("secret"),
	/** Static request headers. */
	headers: z.dict(z.string()),
	/**
	* DSH-Android (patch 18). Request headers whose values are secrets: header name -> credential
	* reference, resolved per request like `apiKeyEnv`, so the value never sits in configuration.
	*/
	headerEnv: z.dict(z.string()),
	/**
	* DSH-Android (patch 18). A header carrying an opaque per-session id on every model request
	* (e.g. OpenCode Go's `x-opencode-session`): a one-way hash of the harness session id and the
	* route, stable across the turns of one session and different across sessions; a request with
	* no session (model listing) gets a fresh random id.
	*/
	sessionHeader: z.string(),
	/** DSH-Android (patch 18). Product token prepended to the harness User-Agent, e.g. `DSH-Android/0.2.6`. */
	userAgent: z.string(),
	/** Whether the route may use prompt caching. */
	promptCaching: z.boolean(),
	/** Whether a chat-completions request asks the endpoint to report usage in the stream. */
	includeUsage: z.boolean(),
	/** Extra top-level request-body fields. */
	extraBody: z.dict(z.any()),
	/** Concurrent requests this route serves before calls queue. */
	maxConcurrent: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(3),
	/** Maximum idle interval between two stream events for this route, in milliseconds. */
	streamIdleTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
	/** Provider-owned retry policy executed by the agent's recovery layer. */
	retryPolicy: RetryPolicySchema,
	/** Models this route serves. */
	models: z.array(modelProfile),
	/** Context capacity for a route model that declares none. */
	defaultContextWindow: z.number().step(1).min(1).default(DEFAULT_CONTEXT_WINDOW),
	/** Output capability for a route model that declares none. */
	defaultMaxTokens: z.number().step(1).min(1).default(DEFAULT_MAX_TOKENS),
	/** Accumulated base64 image payload one request carries before the oldest occurrences offload. */
	imageRequestMaxBytes: z.number().step(1).min(1),
	/** Image occurrences one request carries. */
	imageRequestMaxImages: z.number().step(1).min(1),
	/** Payload removed as one deterministic offload step. */
	imageOffloadByteQuantum: z.number().step(1).min(1),
	/** Occurrences removed as one deterministic offload step. */
	imageOffloadCountQuantum: z.number().step(1).min(1)
});
/**
* Runtime schema for {@link Options}: the provider routes this instance owns.
* The `providers` dict is volatile because a configuration surface may rewrite
* it live, which is what lets a stored profile change reach the next request
* without a remount.
*/
const Config = z.object({ 
/** Provider profiles keyed by the route name a request selects. */
providers: z.dict(providerProfile).default({}).volatile() });
//#endregion
//#region lib/types/official-catalog.js
/**
* Conversion of an official model-configuration file into this adapter's own
* profile vocabulary.
*
* An official file — the catalog an official deployment ships as
* `providers/data/<provider>.json` — groups its entries by API and keys each
* model by `<type>:<id>`; this adapter serves one protocol per route and names
* every model by its bare id. The conversion therefore materializes a route
* profile: the API becomes `interfaceType`, `baseUrl` becomes `baseURL`, each
* chat entry becomes a model with its capacities, input modalities, and
* thinking levels, and a model's sampling parameters become its request
* defaults. A field this adapter has no counterpart for is reported one by
* one instead of guessed, so a converted profile states exactly what the
* official file stated and nothing more.
*
* @module dsh-llm-service-lite/official-catalog
*/
/** Official API names this adapter serves, and the protocol each becomes. */
const OFFICIAL_APIS = {
	"openai-completions": "openai-chat-completions",
	"openai-responses": "openai-responses",
	"anthropic-messages": "anthropic-messages",
	"google-generative-ai": "google-generative-ai"
};
/** Official model types this adapter serves; every other type is reported. */
const OFFICIAL_CHAT_TYPE = "chat";
/** Effort levels an official thinking map may name, in this adapter's escalation order. */
const LEVELS_FROM_OFFICIAL = EFFORT_LEVELS;
/** Sampling parameters that become request defaults, and the field each feeds. */
const SAMPLING_DEFAULTS = {
	temperature: "temperature",
	top_p: "topP",
	top_k: "topK"
};
/** Official compat flags that state a mid-history capability this adapter declares. */
const COMPAT_CAPABILITIES = {
	supportsMidConvoSystemMessages: "systemPromptUpdate",
	supportsMidConvoToolAdditions: "toolUpdate"
};
/** Entry fields the conversion reads; every other field is reported as not carried. */
const KNOWN_ENTRY_FIELDS = /* @__PURE__ */ new Set([
	"id",
	"name",
	"api",
	"provider",
	"baseUrl",
	"type",
	"input",
	"reasoning",
	"thinkingLevelMap",
	"contextWindow",
	"maxTokens",
	"headers",
	"samplingParams",
	"compat"
]);
/** Whether a value is a plain object, which is what every official node must be. */
function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Read one string field of an official entry, or undefined when it states none. */
function officialString(entry, field) {
	const value = entry[field];
	return typeof value === "string" ? value : void 0;
}
/** Read one finite number field of an official entry, or undefined when it states none. */
function officialNumber(entry, field) {
	const value = entry[field];
	return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
/**
* The input modalities one official entry declares, with every value this
* adapter does not carry reported by name.
* @param entry - official entry.
* @param report - diagnostic sink.
* @returns declared modalities, empty when the entry states none this adapter carries.
*/
function officialModalities(entry, report) {
	const declared = entry["input"];
	if (declared === void 0) return [];
	if (!Array.isArray(declared)) return [];
	const modalities = [];
	for (const value of declared) {
		if (value === "text" || value === "image") {
			if (!modalities.includes(value)) modalities.push(value);
			continue;
		}
		report(`input modality "${String(value)}" is not carried`);
	}
	return modalities;
}
/**
* The reasoning selector one official entry declares: the levels its thinking
* map spells, and whether its endpoint can turn thinking off.
* @param entry - official entry.
* @param report - diagnostic sink, for a level this adapter's vocabulary lacks.
* @returns declared effort levels and accepted thinking modes.
*/
function officialThinking(entry, report) {
	if (entry["reasoning"] !== true) return {
		effort: [],
		thinking: []
	};
	const map = entry["thinkingLevelMap"];
	const levels = isPlainObject(map) ? map : {};
	for (const [level, value] of Object.entries(levels)) {
		if (level === "off" || value === null || value === void 0) continue;
		if (LEVELS_FROM_OFFICIAL.includes(level)) continue;
		report(`thinking level "${level}" is not carried; this adapter publishes ${LEVELS_FROM_OFFICIAL.join(", ")}`);
	}
	return {
		effort: LEVELS_FROM_OFFICIAL.filter((level) => typeof levels[level] === "string"),
		thinking: levels["off"] === null ? ["enabled"] : ["enabled", "disabled"]
	};
}
/**
* The request defaults one official entry declares, from the sampling
* parameters the two OpenAI-compatible protocols merge into their body.
* @param entry - official entry.
* @param report - diagnostic sink.
* @returns declared defaults, absent fields omitted.
*/
function officialDefaults(entry, report) {
	const sampling = entry["samplingParams"];
	if (sampling === void 0) return void 0;
	if (!isPlainObject(sampling)) return void 0;
	const defaults = {};
	for (const [key, value] of Object.entries(sampling)) {
		const field = SAMPLING_DEFAULTS[key];
		if (field === void 0 || typeof value !== "number" || !Number.isFinite(value)) {
			report(`sampling parameter "${key}" is not carried; only temperature, top_p, and top_k map onto a model's defaults`);
			continue;
		}
		defaults[field] = value;
	}
	return Object.keys(defaults).length === 0 ? void 0 : defaults;
}
/**
* One official chat entry as this adapter's model profile.
* @param entry - official entry.
* @param id - model id, from the entry or its catalog key.
* @param interfaceType - protocol the converted route speaks.
* @param report - diagnostic sink.
* @returns the model profile the entry converts into.
* @throws Error when the entry names no usable model id.
*/
function officialModel(entry, id, interfaceType, report) {
	if (id.length === 0) throw new Error("an official chat entry names no model id");
	const anthropic = interfaceType === "anthropic-messages";
	const { effort, thinking } = officialThinking(entry, report);
	const modalities = officialModalities(entry, report);
	const defaults = anthropic ? void 0 : officialDefaults(entry, report);
	if (anthropic && entry["samplingParams"] !== void 0) report("sampling parameters are not carried on anthropic-messages; that protocol ignores them");
	const compat = entry["compat"];
	let systemPromptUpdate;
	let toolUpdate;
	if (isPlainObject(compat)) for (const [flag, value] of Object.entries(compat)) {
		const capability = COMPAT_CAPABILITIES[flag];
		if (capability === void 0) {
			if (value === false || value === void 0) continue;
			report(`compat flag "${flag}" is not carried; declare the capability on the profile`);
			continue;
		}
		if (value !== true) continue;
		if (!anthropic) {
			report(`compat flag "${flag}" is not carried; declare the capability on the profile`);
			continue;
		}
		if (capability === "systemPromptUpdate") systemPromptUpdate = "in-history";
		if (capability === "toolUpdate") toolUpdate = "addition-only";
	}
	const name = officialString(entry, "name");
	const contextWindow = officialNumber(entry, "contextWindow");
	const maxTokens = officialNumber(entry, "maxTokens");
	const capabilities = {
		...modalities.length === 0 ? {} : { modalities },
		...effort.length === 0 ? {} : { effort },
		...thinking.length === 0 ? {} : { thinking },
		...systemPromptUpdate === void 0 ? {} : { systemPromptUpdate },
		...toolUpdate === void 0 ? {} : { toolUpdate }
	};
	return {
		id,
		...name === void 0 ? {} : { name },
		...contextWindow === void 0 ? {} : { contextWindow },
		...maxTokens === void 0 ? {} : { maxTokens },
		...Object.keys(capabilities).length === 0 ? {} : { capabilities },
		...defaults === void 0 ? {} : { defaults }
	};
}
/**
* Convert one official provider file into this adapter's own profile facts.
*
* The conversion is total for the fields it understands and explicit about
* the rest: it returns the profile plus one diagnostic line per official
* field it could not carry, and it throws only when the file describes
* something no single route can be — an unknown protocol, entries that
* disagree about the protocol or the endpoint, or no chat model at all.
*
* @param source - parsed official file content, one provider's catalog.
* @param route - route name the profile will serve under, for diagnostics.
* @returns the converted profile facts and the conversion's diagnostics.
* @throws Error when the file cannot become one route profile.
*/
function convertOfficialProvider(source, route) {
	const prefix = `llm-service-lite: provider "${route}" catalog`;
	if (!isPlainObject(source)) throw new Error(`${prefix} is not an object; an official provider file is one API-keyed map`);
	const counted = /* @__PURE__ */ new Map();
	const report = (message) => {
		counted.set(message, (counted.get(message) ?? 0) + 1);
	};
	const models = [];
	const apis = /* @__PURE__ */ new Set();
	const baseURLs = /* @__PURE__ */ new Set();
	let carriedHeaders;
	let headersConflict = false;
	for (const [api, group] of Object.entries(source)) {
		if (!isPlainObject(group)) throw new Error(`${prefix} group "${api}" is not an object`);
		for (const [key, raw] of Object.entries(group)) {
			if (!isPlainObject(raw)) throw new Error(`${prefix} entry "${key}" is not an object`);
			const entry = raw;
			const type = officialString(entry, "type") ?? key.split(":", 1)[0];
			if (type !== OFFICIAL_CHAT_TYPE) {
				report(`entry "${key}" is a ${type} model, which this adapter does not serve`);
				continue;
			}
			const officialApi = officialString(entry, "api") ?? api;
			if (OFFICIAL_APIS[officialApi] === void 0) throw new Error(`${prefix} names api "${officialApi}", which this adapter does not serve; it serves ${Object.keys(OFFICIAL_APIS).join(", ")}`);
			apis.add(officialApi);
			const baseUrl = officialString(entry, "baseUrl");
			if (baseUrl !== void 0) baseURLs.add(baseUrl);
			const declaredHeaders = entry["headers"];
			if (isPlainObject(declaredHeaders)) {
				if (carriedHeaders === void 0) carriedHeaders = declaredHeaders;
				else if (!deepEqualJson(declaredHeaders, carriedHeaders)) headersConflict = true;
			}
			for (const field of Object.keys(entry)) if (!KNOWN_ENTRY_FIELDS.has(field)) report(`field "${field}" is not carried`);
			const id = officialString(entry, "id") ?? key.slice(key.indexOf(":") + 1);
			models.push(officialModel(entry, id, OFFICIAL_APIS[officialApi], report));
		}
	}
	if (apis.size > 1) throw new Error(`${prefix} mixes apis ${[...apis].sort().join(" and ")}; one route serves one protocol, so convert it into one profile per protocol`);
	const [onlyApi] = [...apis];
	if (onlyApi === void 0 || models.length === 0) throw new Error(`${prefix} carries no chat model this adapter serves`);
	if (baseURLs.size > 1) throw new Error(`${prefix} names ${baseURLs.size} endpoints across its models; one route serves one baseURL`);
	if (headersConflict) report("models declare different headers, which one route cannot carry");
	return {
		profile: {
			interfaceType: OFFICIAL_APIS[onlyApi],
			...baseURLs.size === 0 ? {} : { baseURL: [...baseURLs][0] },
			...carriedHeaders === void 0 || headersConflict ? {} : { headers: carriedHeaders },
			models
		},
		diagnostics: [...counted].map(([message, count]) => count === 1 ? `${prefix} ${message}` : `${prefix} ${message} (${count} models)`)
	};
}
//#endregion
//#region lib/types/profiles.js
/**
* Validation and resolution of configured provider profiles.
*
* Resolution is the one place that turns declarative profiles into the facts
* a request needs, so every default a deployment did not state is materialized
* here and nowhere else. Two validation modes exist because the two callers
* want opposite things from a bad profile: a write must be refused where it is
* written, while a stored read must keep serving the routes that still work —
* so a deferred resolution records a diagnostic on the offending route instead
* of throwing.
*
* @module dsh-llm-service-lite/profiles
*/
/** Protocol defaults OWC applies when a profile names no endpoint. */
const ENDPOINT_DEFAULTS = {
	"openai-chat-completions": "https://api.openai.com/v1",
	"anthropic-messages": "https://api.anthropic.com/v1",
	"openai-responses": "https://api.openai.com/v1",
	"google-generative-ai": "https://generativelanguage.googleapis.com/v1beta"
};
/**
* Request-body keys a profile may not set through `extraBody`. The adapter
* owns each of them for a semantic reason — the conversation, the streaming
* contract, the tool declarations, the usage report, or the request mode the
* library sets itself — so a configured knob would look applied while the
* adapter's value won.
*
* The list mirrors the library's own protected set, wire spelling included:
* `store`, `background`, `previous_response_id`, `reasoning` and `service_tier`
* joined it when the library grew a background Responses lifecycle, and a
* route that declared one through `extraBody` would otherwise be refused later
* by the library's diagnostic, in its own vocabulary, instead of here.
*/
const RESERVED_BODY_KEYS = [
	"model",
	"messages",
	"stream",
	"stream_options",
	"tools",
	"system",
	"input",
	"contents",
	"systemInstruction",
	"reasoning",
	"service_tier",
	"background",
	"background_options",
	"previous_response_id",
	"store"
];
/**
* Keys no plain configuration object may carry: assigning one through a spread
* or `Object.assign` merge would reach an object's prototype instead of a
* field, so a profile that spells one in `extraBody` or `headers` is refused
* before the library ever merges it.
*/
const PROTOTYPE_KEYS = [
	"__proto__",
	"constructor",
	"prototype"
];
/**
* Materialize one declared visual-token accounting, refusing a declaration
* that does not state the whole of the accounting it named.
* @param provider - route name, for the diagnostic.
* @param model - model id, for the diagnostic.
* @param declared - the accounting the profile states.
* @returns the accounting in the form the pricing path reads.
* @throws Error naming the route, the model, and the field that is missing.
*/
function resolveImageTokens(provider, model, declared) {
	const at = `llm-service-lite: provider "${provider}" model "${model}" imageTokens`;
	if (!IMAGE_TOKEN_KINDS.includes(declared.kind)) throw new Error(`${at} names unknown kind "${declared.kind}"`);
	const positive = (value) => value !== void 0 && Number.isSafeInteger(value) && value >= 1;
	if (declared.kind === "area") {
		if (declared.tile !== void 0 || declared.base !== void 0 || declared.perTile !== void 0) throw new Error(`${at} of kind "area" also states the fields of "tiles"`);
		if (!positive(declared.per)) throw new Error(`${at} of kind "area" needs a positive integer "per"`);
		return {
			kind: "area",
			per: declared.per
		};
	}
	if (declared.per !== void 0) throw new Error(`${at} of kind "tiles" also states the field of "area"`);
	if (declared.base !== void 0 && !(Number.isSafeInteger(declared.base) && declared.base >= 0)) throw new Error(`${at} of kind "tiles" needs "base" to be a non-negative integer`);
	if (!positive(declared.perTile)) throw new Error(`${at} of kind "tiles" needs a positive integer "perTile"`);
	if (!positive(declared.tile)) throw new Error(`${at} of kind "tiles" needs a positive integer "tile"`);
	return {
		kind: "tiles",
		tile: declared.tile,
		base: declared.base ?? 0,
		perTile: declared.perTile
	};
}
/**
* Route names the first-party DeepSeek channel owns, and the package that owns
* each. DeepSeek keeps its official modules: the API-key and account routes are
* registered by `@deepseek-ai/dsh-llm-deepseek-*`, they authenticate through
* credentials this adapter has no part in, and they serve a request shape of
* their own. A profile that claimed one of these names could never serve it —
* registering a route another adapter already owns fails plugin loading — so
* the name is refused where it is written, with the owner named, instead of
* surfacing later as a registration failure that reads like a bug in this
* plugin. Any other route name remains available: a deployment that reaches a
* DeepSeek-compatible endpoint through this adapter names its own route and
* declares that endpoint's own capabilities.
*/
const RESERVED_ROUTE_OWNERS = {
	"deepseek-official": "@deepseek-ai/dsh-llm-deepseek-api-key",
	"deepseek-account": "@deepseek-ai/dsh-llm-deepseek-account"
};
/**
* Reject a route name the first-party channel owns.
* @param provider - route name a profile claimed.
* @throws Error naming the owner of the route.
*/
function assertRouteName(provider) {
	const owner = RESERVED_ROUTE_OWNERS[provider];
	if (owner === void 0) return;
	throw new Error(`llm-service-lite: provider route "${provider}" belongs to ${owner}; DeepSeek keeps the first-party channel, so describe another endpoint under a route name of your own`);
}
/**
* Reject a profile that names neither a usable protocol nor a usable endpoint.
* @param provider - route name, for the diagnostic.
* @param source - configured profile.
* @returns the protocol this adapter serves for the profile.
* @throws Error naming the route and the field that cannot be served.
*/
function assertAddressable(provider, source) {
	assertRouteName(provider);
	if (source.interfaceType === void 0) throw new Error(`llm-service-lite: provider "${provider}" names no interfaceType; state one of ${INTERFACE_TYPES.join(", ")} or point "catalog" at an official provider file`);
	if (!INTERFACE_TYPES.includes(source.interfaceType)) throw new Error(`llm-service-lite: provider "${provider}" names interfaceType "${source.interfaceType}", which is not one of ${INTERFACE_TYPES.join(", ")}`);
	if (source.baseURL !== void 0) {
		if (source.baseURL.length === 0) throw new Error(`llm-service-lite: provider "${provider}" has an empty baseURL`);
		let parsed;
		try {
			parsed = new URL(source.baseURL);
		} catch (_invalidUrl) {
			throw new Error(`llm-service-lite: provider "${provider}" baseURL is not a URL`);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`llm-service-lite: provider "${provider}" baseURL must use http or https`);
	}
	if (source.displayName !== void 0 && source.displayName.length === 0) throw new Error(`llm-service-lite: provider "${provider}" has an empty displayName`);
	if (source.apiKeyEnv !== void 0 && source.apiKey !== void 0) throw new Error(`llm-service-lite: provider "${provider}" sets both apiKeyEnv and apiKey; name the credential once so the request cannot authenticate with an unintended one`);
	assertRouteCapabilities(provider, source);
	assertExtraBody(provider, source.extraBody);
	for (const [header, value] of Object.entries(source.headers ?? {})) {
		if (PROTOTYPE_KEYS.includes(header.toLowerCase())) throw new Error(`llm-service-lite: provider "${provider}" header "${header}" is not a plain header name`);
		try {
			new Headers([[header, value]]);
		} catch (_invalidHeader) {
			throw new Error(`llm-service-lite: provider "${provider}" header "${header}" is not valid for Fetch; use a valid HTTP field name and a single-line value representable as bytes`);
		}
	}
	// DSH-Android (patch 18): secret headers, the session header and the User-Agent token.
	for (const [header, ref] of Object.entries(source.headerEnv ?? {})) {
		if (PROTOTYPE_KEYS.includes(header.toLowerCase()) || !isHeaderName(header)) throw new Error(`llm-service-lite: provider "${provider}" headerEnv names "${header}", which is not a valid HTTP field name`);
		if (typeof ref !== "string" || ref.length === 0) throw new Error(`llm-service-lite: provider "${provider}" headerEnv "${header}" names no credential`);
	}
	if (source.sessionHeader !== void 0 && !isHeaderName(source.sessionHeader)) throw new Error(`llm-service-lite: provider "${provider}" sessionHeader "${source.sessionHeader}" is not a valid HTTP field name`);
	if (source.userAgent !== void 0) try {
		new Headers([["user-agent", source.userAgent]]);
	} catch (_invalidUserAgent) {
		throw new Error(`llm-service-lite: provider "${provider}" userAgent is not a valid single-line header value`);
	}
	return source.interfaceType;
}
/** Reject route-level capability switches the named protocol cannot carry. */
function assertRouteCapabilities(provider, source) {
	if (source.promptCaching === true && source.interfaceType !== "anthropic-messages") throw new Error(`llm-service-lite: provider "${provider}" sets promptCaching on interfaceType "${source.interfaceType}"; only anthropic-messages marks cache breakpoints through the request body`);
	if (source.includeUsage === true && source.interfaceType !== "openai-chat-completions") throw new Error(`llm-service-lite: provider "${provider}" sets includeUsage on interfaceType "${source.interfaceType}"; only openai-chat-completions reports usage through stream_options`);
}
/** Reject extra body fields that are not JSON, or that the adapter owns. */
function assertExtraBody(provider, extraBody) {
	for (const [key, value] of Object.entries(extraBody ?? {})) {
		if (PROTOTYPE_KEYS.includes(key)) throw new Error(`llm-service-lite: provider "${provider}" extraBody field "${key}" is not a plain JSON field`);
		if (RESERVED_BODY_KEYS.includes(key)) throw new Error(`llm-service-lite: provider "${provider}" extraBody sets reserved field "${key}"; the adapter owns ${RESERVED_BODY_KEYS.join(", ")}`);
		if (!isJsonValue(value)) throw new Error(`llm-service-lite: provider "${provider}" extraBody field "${key}" is not a JSON value`);
	}
}
/** The request parameters a model may declare a default for. */
const DEFAULT_PARAM_FIELDS = [
	"temperature",
	"topP",
	"topK",
	"maxTokens"
];
/**
* Validate one model's declared request parameters against the protocol that
* would carry them. Ranges are the schema's work; this refuses what a raw
* profile could still state — a value no request can send, and a knob the
* named protocol has no field for.
* @param provider - route name, for the diagnostic.
* @param modelId - model id, for the diagnostic.
* @param declared - configured request defaults, if any.
* @param interfaceType - protocol every request on this route speaks.
* @returns the defaults the request path writes, each absent unless declared.
* @throws Error naming the field a request could not carry.
*/
function resolveModelDefaults(provider, modelId, declared, interfaceType) {
	const source = declared ?? {};
	if (source.topK !== void 0 && interfaceType === "openai-responses") throw new Error(`llm-service-lite: provider "${provider}" model "${modelId}" declares defaults.topK on interfaceType "openai-responses"; that protocol has no top-k field`);
	for (const field of DEFAULT_PARAM_FIELDS) {
		const value = source[field];
		if (value === void 0 || Number.isFinite(value)) continue;
		throw new Error(`llm-service-lite: provider "${provider}" model "${modelId}" declares defaults.${field} "${String(value)}"; a request parameter must be a finite number`);
	}
	return {
		temperature: source.temperature,
		topP: source.topP,
		topK: source.topK,
		maxTokens: source.maxTokens
	};
}
/**
* Materialize one declared model's capacities and capabilities.
* @param provider - route name, for the diagnostic.
* @param model - configured model entry.
* @param fallbackContextWindow - route context capacity for an unsized model.
* @param fallbackMaxTokens - route output capability for an unsized model.
* @returns the model as the request path reads it.
*/
function resolveModel(provider, model, interfaceType, fallbackContextWindow, fallbackMaxTokens) {
	if (model.id.length === 0) throw new Error(`llm-service-lite: provider "${provider}" has a model with an empty id`);
	if (model.name !== void 0 && model.name.length === 0) throw new Error(`llm-service-lite: provider "${provider}" model "${model.id}" has an empty name`);
	const capabilities = model.capabilities ?? {};
	const modalities = capabilities.modalities ?? [];
	const maxTokens = model.maxTokens ?? fallbackMaxTokens;
	for (const modality of modalities) if (!MODALITIES.includes(modality)) throw new Error(`llm-service-lite: provider "${provider}" model "${model.id}" declares unknown modality "${modality}"`);
	const carriesImages = modalities.includes("image");
	if (model.imagePixelBudget !== void 0 && !carriesImages) throw new Error(`llm-service-lite: provider "${provider}" model "${model.id}" sets imagePixelBudget without declaring image input`);
	if (model.imageMaxBytes !== void 0 && !carriesImages) throw new Error(`llm-service-lite: provider "${provider}" model "${model.id}" sets imageMaxBytes without declaring image input`);
	if (model.imageTokens !== void 0 && !carriesImages) throw new Error(`llm-service-lite: provider "${provider}" model "${model.id}" sets imageTokens without declaring image input`);
	if (capabilities.systemPromptUpdate !== void 0 || capabilities.toolUpdate !== void 0) {
		const declared = capabilities.systemPromptUpdate !== void 0 ? "systemPromptUpdate" : "toolUpdate";
		if (interfaceType !== "anthropic-messages") throw new Error(`llm-service-lite: provider "${provider}" model "${model.id}" declares ${declared} on interfaceType "${interfaceType}"; only anthropic-messages carries a mid-history system message`);
		if (capabilities.systemPromptUpdate !== void 0 && !SYSTEM_PROMPT_UPDATES.includes(capabilities.systemPromptUpdate)) throw new Error(`llm-service-lite: provider "${provider}" model "${model.id}" declares unknown systemPromptUpdate "${capabilities.systemPromptUpdate}"`);
		if (capabilities.toolUpdate !== void 0 && !TOOL_UPDATES.includes(capabilities.toolUpdate)) throw new Error(`llm-service-lite: provider "${provider}" model "${model.id}" declares unknown toolUpdate "${capabilities.toolUpdate}"`);
	}
	const family = familyFactsOf(model.id);
	if (family.replayRequired && capabilities.replayReasoning === false) throw new Error(`llm-service-lite: provider "${provider}" model "${model.id}" turns off reasoning replay, but family "${family.family}" requires it on every follow-up turn`);
	const replayReasoning = family.replayRequired ? true : capabilities.replayReasoning ?? capabilities.reasoningContent ?? family.replayReasoning;
	// DSH-Android (patch 22): a profile that declares effort levels, thinking modes or a thinking style
	// states the model's whole reasoning control, so an id the family table misreads or does not know
	// can be given its real levels, a thinking switch, or none (a style with no levels); the family's
	// levels and default level apply only when it declares none of the three. Upstream each list fell
	// back to the family's on its own (the schema materializes an absent list as []), and the family's
	// effort levels win over declared modes, so neither a switch nor "no control" could be declared.
	const declaresReasoning = (capabilities.effort?.length ?? 0) > 0 || (capabilities.thinking?.length ?? 0) > 0 || capabilities.thinkingStyle !== void 0;
	const effort = declaresReasoning ? [...capabilities.effort ?? []] : [...family.effort];
	const thinking = declaresReasoning ? [...capabilities.thinking ?? []] : [...family.thinking];
	// DSH-Android (patch 22/23): @snnh/llm-api refuses any effort on a model without a thinkingStyle,
	// and upstream's openai-reasoning* families declare effort but no style. An effort-only chat route
	// (what the old wire sent: `reasoning_effort`, no switch) and a Responses route (effort only) each
	// get the style that spells just that.
	let thinkingStyle = capabilities.thinkingStyle ?? family.thinkingStyle;
	if (thinkingStyle === void 0 && effort.length > 0) {
		if (interfaceType === "openai-responses") thinkingStyle = "extended";
		else if (interfaceType === "openai-chat-completions") thinkingStyle = "effort_only";
	}
	return {
		id: model.id,
		name: model.name ?? model.id,
		contextWindow: model.contextWindow ?? fallbackContextWindow,
		maxTokens,
		defaults: resolveModelDefaults(provider, model.id, model.defaults, interfaceType),
		family: family.family,
		modalities: modalities.length === 0 ? [...family.modalities] : [...modalities],
		effort,
		effortDefault: declaresReasoning ? void 0 : family.effortDefault,
		thinking,
		thinkingStyle,
		reasoningContent: capabilities.reasoningContent ?? family.reasoningContent,
		replayReasoning,
		// DSH-Android (patch 17): distinguish an explicit replayReasoning:false (no echo, even on tool turns)
		// from a family that simply does not declare replay (tool-call turns still echo the field received).
		replayExplicitOff: capabilities.replayReasoning === false,
		replayRequired: family.replayRequired,
		// DSH-Android (patch 23): OpenAI reasoning models on the Responses wire replay their reasoning
		// encrypted by default (#84): the API refuses a follow-up whose `fc_` item lost its `rs_` item.
		encryptedReplay: capabilities.responsesEncryptedReplay ?? (interfaceType === "openai-responses" && family.family?.startsWith("openai-reasoning") === true),
		systemPromptUpdate: capabilities.systemPromptUpdate,
		toolUpdate: capabilities.toolUpdate,
		tools: capabilities.tools ?? true,
		imagePixelBudget: model.imagePixelBudget === "low" ? LOW_DETAIL_IMAGE_PIXEL_BUDGET : model.imagePixelBudget,
		imageMaxBytes: model.imageMaxBytes,
		imageTokens: model.imageTokens === void 0 ? void 0 : resolveImageTokens(provider, model.id, model.imageTokens)
	};
}
/**
* Resolve every configured profile into the facts the adapter serves.
*
* A disabled profile resolves like any other and is reported with
* `enabled: false`: the route does not register, but configuration surfaces
* still address it by name, which is what lets a deployment switch a provider
* off without losing what it had configured.
*
* @param providers - configured profiles keyed by route name.
* @param validation - `strict` refuses an unserviceable profile; `deferred` keeps it with a diagnostic.
* @returns resolved profiles in configuration order, keyed by route name.
* @throws Error in `strict` mode naming the route and field that cannot be served.
*/
function resolveProfiles(providers, validation = "strict") {
	if (Array.isArray(providers)) throw new Error("llm-service-lite: providers is a dict keyed by provider route, not an array of profiles");
	const resolved = /* @__PURE__ */ new Map();
	for (const [provider, rawSource] of Object.entries(providers ?? {})) {
		if (provider.length === 0) throw new Error("llm-service-lite: provider route names must be non-empty");
		let source;
		let catalogDiagnostics;
		try {
			({profile: source, diagnostics: catalogDiagnostics} = materializeCatalog(provider, rawSource));
		} catch (error) {
			if (validation === "strict") throw error;
			resolved.set(provider, unserviceable(provider, rawSource, error));
			continue;
		}
		let interfaceType;
		try {
			interfaceType = assertAddressable(provider, source);
		} catch (error) {
			if (validation === "strict") throw error;
			resolved.set(provider, unserviceable(provider, source, error));
			continue;
		}
		const defaultContextWindow = source.defaultContextWindow ?? 256e3;
		const defaultMaxTokens = source.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
		let models;
		try {
			models = (source.models ?? []).map((model) => resolveModel(provider, model, interfaceType, defaultContextWindow, defaultMaxTokens));
			const ids = /* @__PURE__ */ new Set();
			for (const model of models) {
				if (ids.has(model.id)) throw new Error(`llm-service-lite: provider "${provider}" declares model "${model.id}" twice`);
				ids.add(model.id);
			}
		} catch (error) {
			if (validation === "strict") throw error;
			resolved.set(provider, unserviceable(provider, source, error));
			continue;
		}
		resolved.set(provider, {
			provider,
			displayName: source.displayName ?? provider,
			enabled: source.enabled ?? true,
			interfaceType,
			baseURL: source.baseURL ?? ENDPOINT_DEFAULTS[interfaceType],
			apiKeyEnv: source.apiKeyEnv === void 0 ? void 0 : credentialRef(source.apiKeyEnv),
			apiKey: source.apiKey,
			headers: { ...source.headers },
			// DSH-Android (patch 18): secret headers resolved per request, session header, User-Agent token.
			headerEnv: Object.fromEntries(Object.entries(source.headerEnv ?? {}).map(([header, ref]) => [header, credentialRef(ref)])),
			...source.sessionHeader === void 0 || source.sessionHeader === "" ? {} : { sessionHeader: source.sessionHeader },
			...source.userAgent === void 0 || source.userAgent === "" ? {} : { userAgent: source.userAgent },
			promptCaching: source.promptCaching ?? false,
			includeUsage: source.includeUsage ?? false,
			extraBody: { ...source.extraBody },
			maxConcurrent: source.maxConcurrent ?? 3,
			streamIdleTimeoutMs: source.streamIdleTimeoutMs ?? 3e5,
			retryPolicy: resolveRetryPolicy(source.retryPolicy, `llm-service-lite: provider "${provider}" retryPolicy`),
			models,
			defaultContextWindow,
			defaultMaxTokens,
			imageRequestBudget: {
				representation: "base64",
				maxBytes: source.imageRequestMaxBytes ?? 20971520,
				maxImages: source.imageRequestMaxImages ?? 600,
				byteQuantum: source.imageOffloadByteQuantum ?? 10485760,
				countQuantum: source.imageOffloadCountQuantum ?? 20
			},
			diagnostic: void 0,
			catalogDiagnostics
		});
	}
	return resolved;
}
/** Whether one converted capacity is what the harness's model-info contract accepts. */
function isPositiveSafeInteger(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
/**
* The schema's own bounds for one request-parameter default. A converted
* profile never meets the schema, so the same rules are applied to its values.
*/
const CONVERTED_DEFAULT_BOUNDS = {
	temperature: (value) => value >= 0 && value <= 2,
	topP: (value) => value >= 0 && value <= 1,
	topK: (value) => Number.isSafeInteger(value) && value >= 1,
	maxTokens: (value) => Number.isSafeInteger(value) && value >= 1
};
/**
* Sanitize the facts one official catalog conversion produced, dropping values
* the Config schema would have policed had they been declared directly.
*
* The conversion reads a user-supplied file, so its output has never been
* through this package's schema. A capacity the harness later rejects would
* take down `resolveModelInfo`/`prepareCall` for the whole route
* (`INVALID_MODEL_CONTEXT` / `INVALID_MODEL_MAX_TOKENS`), and a non-string
* header would throw a raw `TypeError` when a request builds its headers. Each
* dropped value is reported once, beside the conversion's own diagnostics, so
* the route still serves with everything the file did state validly.
* @param provider - route name, for diagnostics.
* @param profile - the converted profile, before the configured fields layer on top.
* @param interfaceType - protocol the materialized route will actually speak, which
*   may be the profile's own override rather than the converted one.
* @returns the profile without values no request could carry, and one diagnostic per drop.
*/
function validateConvertedCatalog(provider, profile, interfaceType) {
	const prefix = `llm-service-lite: provider "${provider}" catalog`;
	const diagnostics = [];
	const report = (message) => {
		diagnostics.push(`${prefix} ${message}`);
	};
	const { headers: declaredHeaders, models: declaredModels, ...route } = profile;
	let headers = declaredHeaders;
	if (headers !== void 0) {
		const unusable = Object.entries(headers).filter(([, value]) => typeof value !== "string");
		if (unusable.length > 0) {
			report(`${unusable.map(([name]) => `header "${name}"`).join(", ")} ${unusable.length === 1 ? "is" : "are"} not a string; the route declares no catalog headers`);
			headers = void 0;
		}
	}
	const models = declaredModels.map((model) => {
		const { contextWindow: declaredContextWindow, maxTokens: declaredMaxTokens, defaults: declaredDefaults, ...rest } = model;
		let contextWindow = declaredContextWindow;
		if (declaredContextWindow !== void 0 && !isPositiveSafeInteger(declaredContextWindow)) {
			report(`model "${model.id}" contextWindow "${String(declaredContextWindow)}" is not a positive integer; the capacity is not carried`);
			contextWindow = void 0;
		}
		let maxTokens = declaredMaxTokens;
		if (declaredMaxTokens !== void 0 && !isPositiveSafeInteger(declaredMaxTokens)) {
			report(`model "${model.id}" maxTokens "${String(declaredMaxTokens)}" is not a positive integer; the capacity is not carried`);
			maxTokens = void 0;
		}
		let defaults;
		if (declaredDefaults !== void 0) {
			const kept = {};
			for (const field of [
				"temperature",
				"topP",
				"topK",
				"maxTokens"
			]) {
				const value = declaredDefaults[field];
				if (value === void 0) continue;
				if (field === "topK" && interfaceType === "openai-responses") {
					report(`model "${model.id}" defaults.topK is not carried on interfaceType "openai-responses"; that protocol has no top-k field`);
					continue;
				}
				if (!CONVERTED_DEFAULT_BOUNDS[field](value)) {
					report(`model "${model.id}" defaults.${field} "${String(value)}" is outside the range the profile schema accepts; the default is not carried`);
					continue;
				}
				kept[field] = value;
			}
			if (Object.keys(kept).length > 0) defaults = kept;
		}
		return {
			...rest,
			...contextWindow === void 0 ? {} : { contextWindow },
			...maxTokens === void 0 ? {} : { maxTokens },
			...defaults === void 0 ? {} : { defaults }
		};
	});
	return {
		profile: {
			...route,
			...headers === void 0 ? {} : { headers },
			models
		},
		diagnostics
	};
}
/** Largest catalog file the resolver will read: an operator file, not an unbounded stream. */
const MAX_CATALOG_BYTES = 16777216;
/**
* Materialize one profile's official-format catalog, when it names one.
*
* The conversion supplies the profile's protocol, endpoint, headers, and
* models; every field the profile states itself wins over the converted value,
* which is what lets one file describe a route while the deployment overrides
* its credential, its endpoint, or its model list. The catalog field itself is
* spent: what the route serves is the converted facts.
*
* @param provider - route name, for diagnostics.
* @param source - configured profile.
* @returns the profile the request path reads, and the conversion's diagnostics.
* @throws Error when the catalog cannot be read or cannot become one route profile.
*/
function materializeCatalog(provider, source) {
	const catalog = source.catalog;
	if (catalog === void 0) return {
		profile: source,
		diagnostics: []
	};
	let content;
	if (typeof catalog === "string") try {
		const info = statSync(catalog);
		if (!info.isFile()) throw new Error("the path is not a regular file");
		if (info.size > MAX_CATALOG_BYTES) throw new Error(`the file is larger than ${String(MAX_CATALOG_BYTES / 1048576)} MiB`);
		content = JSON.parse(readFileSync(catalog, "utf8"));
	} catch (error) {
		const detail = error instanceof SyntaxError ? "the file is not valid JSON" : error instanceof Error ? error.message : String(error);
		throw new Error(`llm-service-lite: provider "${provider}" catalog "${catalog}" cannot be read: ${detail}`);
	}
	else content = catalog;
	const converted = convertOfficialProvider(content, provider);
	const validated = validateConvertedCatalog(provider, converted.profile, source.interfaceType ?? converted.profile.interfaceType);
	const declaredModels = source.models ?? [];
	return {
		profile: {
			...validated.profile,
			...source,
			interfaceType: source.interfaceType ?? validated.profile.interfaceType,
			models: declaredModels.length === 0 ? validated.profile.models : declaredModels
		},
		diagnostics: [...converted.diagnostics, ...validated.diagnostics]
	};
}
/**
* One profile that cannot serve, kept addressable by configuration surfaces.
* @param provider - route name.
* @param source - configured profile.
* @param error - the failure that made it unserviceable.
* @returns a resolved profile carrying the diagnostic and safe placeholder facts.
*/
function unserviceable(provider, source, error) {
	const message = error instanceof Error ? error.message : String(error);
	return {
		provider,
		displayName: source.displayName ?? provider,
		enabled: source.enabled ?? true,
		interfaceType: INTERFACE_TYPES.includes(source.interfaceType ?? "") ? source.interfaceType : "openai-chat-completions",
		baseURL: source.baseURL ?? ENDPOINT_DEFAULTS["openai-chat-completions"],
		apiKeyEnv: void 0,
		apiKey: void 0,
		headers: {},
		promptCaching: false,
		includeUsage: false,
		extraBody: {},
		maxConcurrent: 3,
		streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
		retryPolicy: resolveRetryPolicy(void 0, "llm-service-lite: unserviceable provider"),
		models: [],
		defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
		defaultMaxTokens: DEFAULT_MAX_TOKENS,
		imageRequestBudget: {
			representation: "base64",
			maxBytes: DEFAULT_IMAGE_REQUEST_MAX_BYTES,
			maxImages: 600,
			byteQuantum: DEFAULT_IMAGE_OFFLOAD_BYTE_QUANTUM,
			countQuantum: 20
		},
		diagnostic: message,
		catalogDiagnostics: []
	};
}
/**
* The facts the LLM registry captures when a route is registered, in a form
* that compares by value: a change here must re-register, and merely reordering
* the configuration must not.
*
* Only registry-captured state belongs here. Concurrency is deliberately
* absent: the registration captures the route's display metadata and retry
* policy, while the admission limiter is re-tuned in place on the next request,
* so editing `maxConcurrent` needs no route replacement.
* @param profiles - resolved profiles.
* @returns route facts sorted by route name.
*/
function registrationFacts(profiles) {
	return [...profiles.values()].filter((profile) => profile.enabled && profile.diagnostic === void 0).map((profile) => ({
		provider: profile.provider,
		displayName: profile.displayName,
		retryPolicy: profile.retryPolicy
	})).sort((left, right) => left.provider.localeCompare(right.provider));
}
/**
* The routes a resolution should register: enabled profiles that can serve.
* @param profiles - resolved profiles.
* @returns route names in configuration order.
*/
function serviceableRoutes(profiles) {
	return [...profiles.values()].filter((profile) => profile.enabled && profile.diagnostic === void 0).map((profile) => profile.provider);
}
/**
* The declared model, or the route's own defaults for an id it does not list.
* Core routing accepts any model id, so an unlisted one is served from the
* route's declared capacities rather than refused.
* @param profile - resolved route.
* @param model - exact model id from the request.
* @returns the model facts a request uses.
*/
function modelOf(profile, model) {
	const listed = profile.models.find((entry) => entry.id === model);
	if (listed !== void 0) return listed;
	const family = familyFactsOf(model);
	return {
		id: model,
		name: model,
		contextWindow: profile.defaultContextWindow,
		maxTokens: profile.defaultMaxTokens,
		defaults: {
			temperature: void 0,
			topP: void 0,
			topK: void 0,
			maxTokens: void 0
		},
		...family,
		modalities: [...family.modalities],
		effort: [...family.effort],
		thinking: [...family.thinking],
		imagePixelBudget: void 0,
		imageMaxBytes: void 0,
		imageTokens: void 0,
		encryptedReplay: false,
		systemPromptUpdate: void 0,
		toolUpdate: void 0,
		tools: true
	};
}
/**
* The facts one model id's family supplies, or the empty answer when no family
* speaks for it. Both entry points read them the same way, so a listed model
* and an id the route never enumerated cannot drift apart.
* @param model - exact model id from the request.
* @returns family-derived facts, already in resolved form.
*/
function familyFactsOf(model) {
	const rule = modelDefaultRuleOf(model);
	const replayRequired = rule?.replayRequired === true;
	return {
		family: rule?.family,
		modalities: rule?.modalities ?? ["text"],
		effort: rule?.effort ?? [],
		effortDefault: rule?.effortDefault,
		thinking: rule?.thinking ?? [],
		thinkingStyle: rule?.thinkingStyle,
		reasoningContent: rule?.reasoningContent ?? false,
		replayReasoning: replayRequired || (rule?.replayReasoning ?? rule?.reasoningContent ?? false),
		replayRequired
	};
}
/**
* Reject profiles that cannot be served, while letting an unchanged stored
* profile through: a configuration that already worked must stay editable
* after this adapter's own rules tighten, and only the entries an operation
* actually touches are re-validated.
* @param config - the resolved section to check.
* @param previous - the section already in force; omission checks every provider.
* @throws Error naming the route and field that cannot be served.
*/
function assertServiceable(config, previous) {
	const providers = config.providers ?? {};
	const previousProviders = previous?.providers;
	const changed = Object.entries(providers).filter(([provider, profile]) => previousProviders?.[provider] === void 0 || !deepEqualJson(profile, previousProviders[provider]));
	const enforced = {};
	for (const [provider, profile] of changed) if (profile.enabled === false) resolveProfiles({ [provider]: profile }, "deferred");
	else enforced[provider] = profile;
	resolveProfiles(enforced);
}
//#endregion
//#region lib/types/models.js
/**
* Projection of resolved profiles onto the LLM seam's model vocabulary.
*
* OWC describes a model's thinking in two independent knobs — a mode
* (`adaptive` / `enabled` / `disabled`) and a reasoning-effort level — while
* the harness exposes one selector, `GenerateOptions.reasoningEffort`. The
* mapping keeps both knobs reachable without inventing a second selector: a
* model that declares effort levels offers those levels, and a model that
* declares only thinking modes offers the modes themselves. A request then
* carries whatever the chosen level means on that endpoint, which is exactly
* what {@link reasoningLevelOf} answers.
*
* @module dsh-llm-service-lite/models
*/
/** Human-readable labels for the levels the adapter offers. */
const LEVEL_LABELS = {
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
	ultra: "Ultra",
	adaptive: "Adaptive",
	enabled: "Enabled",
	disabled: "Disabled"
};
/**
* Reasoning levels one model offers, in declaration order.
*
* Effort levels win when both are declared: they are the finer control, and a
* model that publishes them almost always accepts the mode toggle implicitly
* (an effort is sent for a thinking request, nothing is sent for a plain one).
* @param model - resolved model facts.
* @returns selectable levels, empty when the model exposes no reasoning control.
*/
function reasoningLevels(model) {
	if (model.effort.length > 0) return model.effort;
	return model.thinking;
}
/**
* The wire meaning of one selected level.
*
* @param model - resolved model facts.
* @param level - the selected level, or undefined when the caller named none.
* @returns the effort spelling for `reasoning_effort`, the thinking mode the
* request should declare, and whether thinking is on; every field is omitted
* when the level means "send nothing".
*/
function reasoningLevelOf(model, level) {
	if (level === void 0) return {};
	if (model.effort.includes(level)) return {
		effort: level,
		thinking: true
	};
	if (model.thinking.includes(level)) return level === "disabled" ? {
		mode: "disabled",
		thinking: false
	} : {
		mode: level,
		thinking: true
	};
	return {};
}
/**
* The reasoning level one request should act on: the caller's own when it
* named one, else the level the model's family applies by default.
* @param model - resolved route.
* @param requested - the level the caller named, when any.
* @returns the level to interpret, or undefined to send nothing.
*/
function reasoningLevelFor(model, requested) {
	return requested ?? model.effortDefault;
}
/**
* The modalities one model's answers may carry.
*
* Every route this plugin serves answers in text: the wires are carried by
* `@snnh/llm-api`, whose unified event stream models text, thinking, and tool
* calls, and a provider that also returns pictures reaches the session through
* the harness's own image-capable adapter rather than through a claim this
* plugin cannot keep. Declaring it explicitly (rather than leaving it unknown)
* is what makes an image block from one of these routes a failure a caller can
* see.
* @returns the one output modality every route here declares.
*/
function outputModalitiesOf() {
	return ["text"];
}
/**
* The modalities one model's answers may carry. A model that declared image
* output answers with text and images; every other model is declared text-only
* rather than left unknown, so an image block from a route that never claimed
* one is a failure a caller can see.
* @param profile - resolved route.
* @param model - resolved model facts.
* @returns the seam's model info.
*/
function catalogInfo(profile, model) {
	return {
		provider: profile.provider,
		id: model.id,
		name: model.name,
		inputModalities: [...model.modalities],
		outputModalities: [...outputModalitiesOf()]
	};
}
/**
* Every model a route advertises, in configuration order.
* @param profile - resolved route.
* @returns catalog entries for the route's declared models.
*/
function catalogModels(profile) {
	return profile.models.map((model) => catalogInfo(profile, model));
}
/**
* Complete metadata for one exact model, including the capacities and the
* reasoning selector the request path reads before a call is prepared.
* @param profile - resolved route.
* @param model - exact model id from the request.
* @returns the seam's resolved model info.
*/
function resolvedModelInfo(profile, model) {
	const facts = modelOf(profile, model);
	const levels = reasoningLevels(facts);
	return {
		provider: profile.provider,
		id: facts.id,
		name: facts.name,
		inputModalities: [...facts.modalities],
		outputModalities: [...outputModalitiesOf()],
		context: { contextWindow: facts.contextWindow },
		...facts.defaults.maxTokens === void 0 ? {} : { defaultMaxTokens: facts.defaults.maxTokens },
		...facts.systemPromptUpdate === void 0 ? {} : { systemPromptUpdate: facts.systemPromptUpdate },
		...facts.toolUpdate === void 0 ? {} : { toolUpdate: facts.toolUpdate },
		...levels.length === 0 ? {} : { reasoning: {
			efforts: levels.map((level) => ({
				id: ReasoningEffortId(level),
				name: LEVEL_LABELS[level] ?? level
			})),
			...facts.effortDefault === void 0 ? {} : { defaultEffort: ReasoningEffortId(facts.effortDefault) }
		} }
	};
}
//#endregion
//#region lib/types/replay.js
/**
* Adapter-private replay metadata.
*
* A durable assistant message stores text and reasoning as plain text, but a
* provider can require more than text to continue a turn: Anthropic refuses a
* thinking block whose signature is gone, the Responses protocol replays its
* own reasoning item, and Gemini binds a *thought signature* to an answer or a
* tool call that must come back verbatim on the next request. The harness
* reserves exactly one place for that — the `replayState` an adapter attaches to
* its terminal `finish` chunk, which comes back on the assistant message's
* source — so this module defines what this adapter puts there.
*
* The envelope holds one entry per emitted block, in first-seen stream order,
* which is the same order the harness assembler gives the assembled blocks. An
* entry is `null` when the block has nothing to replay, and otherwise states
* what its block type can carry:
*
* - `reasoning` holds the library's thinking value verbatim, so a replay is
*   byte-identical to what the endpoint issued;
* - `text` holds a Gemini thought signature for one answer; and
* - `tool-call` holds the signature and provider-issued call id Gemini reuses
*   on the response that pairs with the call.
*
* Version 1 wrote bare `{ thinking }` entries; a stored turn from that version
* still replays, because a reader that finds no `kind` reads the entry the only
* way v1 could have meant it.
*
* @module dsh-llm-service-lite/replay
*/
/**
* Discriminator of this adapter's replay metadata.
*
* The name is historical: it was written when the envelope carried reasoning
* alone, and it is the one field every stored turn already holds, so it stays
* even though version 2 also carries answer and tool-call signatures.
*/
const REPLAY_KIND = "llm-service-lite-reasoning";
/** Schema version of this adapter's replay metadata. */
const REPLAY_VERSION = 2;
/**
* Build the terminal chunk's replay metadata.
* @param entries - one entry per emitted block, in block order.
* @returns the envelope to attach to the `finish` chunk.
*/
function replayEnvelope(entries, baseURL) {
	return {
		response: {
			kind: REPLAY_KIND,
			version: 2,
			// DSH-Android (patch 17): bind replayed thinking to the endpoint that issued it. The
			// provider name alone is not enough: a moved route keeps its name but changes baseURL.
			...baseURL === void 0 ? {} : { baseURL }
		},
		blocks: entries
	};
}
/** Whether one unknown value is this adapter's response half, of either schema. */
function isReplayResponse(value) {
	if (value === null || typeof value !== "object") return false;
	const candidate = value;
	return candidate.kind === "llm-service-lite-reasoning" && (candidate.version === 2 || candidate.version === 1);
}
/**
* Read one stored entry under the schema its envelope was written with.
*
* A version-1 entry is a bare `{ thinking }`, which is the only shape that
* version wrote; a version-2 entry states its own kind, and an entry whose kind
* this version does not know reads as nothing to replay rather than as an
* error — a newer adapter may have written it.
*
* @param entry - one block's stored metadata.
* @param version - schema version of the envelope it came from.
* @returns the entry, or null when there is nothing to replay.
*/
function entryOf(entry, version) {
	if (entry === null || typeof entry !== "object") return null;
	const stored = entry;
	if (version === 1) {
		const thinking = stored.thinking;
		if (thinking === null || typeof thinking !== "object") return null;
		return {
			kind: "reasoning",
			thinking
		};
	}
	switch (stored.kind) {
		case "reasoning":
			if (stored.thinking === null || typeof stored.thinking !== "object") return null;
			return {
				kind: "reasoning",
				thinking: stored.thinking
			};
		case "text": return typeof stored.signature === "string" && stored.signature.length > 0 ? {
			kind: "text",
			signature: stored.signature
		} : null;
		case "tool-call": {
			const signature = typeof stored.signature === "string" && stored.signature.length > 0 ? stored.signature : void 0;
			const providerId = typeof stored.providerId === "string" && stored.providerId.length > 0 ? stored.providerId : void 0;
			// DSH-Android (patch 17): Gemini-compatible gateways attach extra_content (thought signature) per call.
			const extraContent = stored.extraContent !== null && typeof stored.extraContent === "object" ? stored.extraContent : void 0;
			if (signature === void 0 && providerId === void 0 && extraContent === void 0) return null;
			return {
				kind: "tool-call",
				...signature === void 0 ? {} : { signature },
				...providerId === void 0 ? {} : { providerId },
				...extraContent === void 0 ? {} : { extraContent }
			};
		}
		default: return null;
	}
}
/**
* Read the per-block replay entries of one assistant message.
*
* Anything this adapter did not write — another adapter's envelope, an older
* schema, a value that is not an envelope at all — reads as "nothing to
* replay", which degrades to the text-only behaviour instead of failing a turn
* whose history predates this version.
*
* @param state - the assistant message source's `replayState`.
* @returns entries by assembled block position, or undefined when unusable.
*/
function replayEntriesOf(state) {
	if (state === null || typeof state !== "object") return void 0;
	const envelope = state;
	if (!isReplayResponse(envelope.response)) return void 0;
	if (!Array.isArray(envelope.blocks)) return void 0;
	const version = envelope.response.version;
	return envelope.blocks.map((entry) => entryOf(entry, version));
}
/**
* Combine the replayed reasoning of several blocks into the single value the
* library's assistant message carries.
*
* The durable text always wins over the replayed text: the assembled content is
* what the session shows and what compaction rewrites, while the replay half
* contributes only what text cannot carry — signatures, redacted blocks, and
* the provider's own reasoning item.
*
* @param texts - reasoning text of the message's reasoning blocks, in order.
* @param entries - the replay facts of those same blocks, in order.
* @returns the library's thinking value, or undefined when nothing may be replayed.
*/
function combineReasoning(texts, entries) {
	if (entries.length === 0) return void 0;
	const blocks = [];
	for (const [index, entry] of entries.entries()) {
		const text = texts[index] ?? entry.text;
		if (entry.blocks !== void 0 && entry.blocks.length > 0) {
			blocks.push(...entry.blocks);
			continue;
		}
		if (entry.redacted !== void 0) {
			blocks.push({
				type: "redacted_thinking",
				data: entry.redacted
			});
			continue;
		}
		blocks.push({
			type: "thinking",
			text,
			...entry.signature === void 0 ? {} : { signature: entry.signature }
		});
	}
	const last = entries[entries.length - 1];
	return {
		text: texts.join("\n"),
		...limitBlocks(blocks) ? { blocks } : {},
		...last.signature === void 0 ? {} : { signature: last.signature },
		...last.redacted === void 0 ? {} : { redacted: last.redacted },
		...last.encrypted === void 0 ? {} : { encrypted: last.encrypted },
		...last.item === void 0 ? {} : { item: last.item }
	};
}
/**
* Whether a replayed block list is worth carrying beside the plain text.
* A single unsigned thinking block restates the text and nothing more.
* @param blocks - the blocks assembled from replay entries.
* @returns true when at least one block carries more than its text.
*/
function limitBlocks(blocks) {
	return blocks.some((block) => block.type === "redacted_thinking" || block.signature !== void 0 && block.signature.length > 0);
}
//#endregion
//#region lib/types/request.js
/**
* Durable history to `@snnh/llm-api` request vocabulary.
*
* The library speaks one unified message model for every wire, so this module
* carries the harness's durable blocks into it and nothing else: no provider
* spelling, no request body, no field the endpoint owns. What it does own is
* the repair a durable log needs before any provider reads it —
*
* - a call whose result never landed is answered with the placeholder the
*   endpoint requires, and a result whose call is gone is dropped;
* - a call id repeated inside one turn collapses to its first occurrence, and
*   an id a later turn reuses gets a distinct outgoing id so every wire keeps
*   both calls; and
* - reasoning is replayed only for the provider that produced it, with the
*   signature that provider issued.
*
* Three further projections are the harness's own: a leading `system` message
* becomes the request's system prompt (the slot every wire hoists it into), a
* mid-history `system` or `developer` message keeps its position as a system
* turn so a changed instruction follows the cached prefix, and tool changes
* travel as the library's `toolChanges` reference list.
*
* @module dsh-llm-service-lite/request
*/
/**
* What one unanswered call is answered with, so a history cut off by an
* interrupted turn still pairs every call with a result.
*/
const MISSING_RESULT_TEXT = "Tool result missing: this call did not complete.";
/**
* What one assistant turn states when nothing else survives translation — a
* turn whose reasoning lost its signature and whose calls were all declared by
* an earlier turn.
*
* The Messages protocol refuses an empty turn and reads the history as
* alternating roles, so such a turn has to be said to exist; the marker states
* the omission rather than inventing a sentence for the model. The two
* OpenAI wires take an empty turn, so they drop it instead.
*/
const TRIMMED_TURN_TEXT = "[context trimmed]";
/** The text one message contributes, in block order. */
function textOf(message) {
	return message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
}
/** The reasoning text one message contributes, in block order. */
function reasoningTextOf(message) {
	return message.content.flatMap((block) => block.type === "reasoning" ? [block.text] : []).join("\n");
}
/**
* The content of one request turn: a plain string when it carries text only,
* because a parts array of one text part buys nothing and some gateways reject
* the array outright.
*
* @param blocks - the turn's blocks.
* @param versions - prepared request images, keyed by durable attachment id.
* @param encoded - base64 payloads already encoded in this request, by attachment id.
* @returns the library's content value, or undefined when nothing survives.
* @throws LlmError `INVALID_CONFIG` when a retained occurrence has no prepared version.
*/
function contentOf(blocks, versions, encoded) {
	const parts = [];
	for (const block of blocks) {
		if (block.type === "text") {
			if (block.text.length > 0) parts.push({
				type: "text",
				text: block.text
			});
			continue;
		}
		if (block.type !== "image") continue;
		parts.push(imagePartOf(block, versions, encoded));
	}
	if (parts.length === 0) return void 0;
	return parts.every((part) => part.type === "text") ? parts.map((part) => part.type === "text" ? part.text : "").join("") : parts;
}
/**
* One image occurrence as the library carries it: bytes and their media type,
* or the placeholder an offloaded occurrence states instead.
*
* The base64 payload is encoded once per attachment per request and reused by
* every later occurrence of the same image.
*
* @param block - the occurrence.
* @param versions - prepared request images, keyed by durable attachment id.
* @param encoded - base64 payloads already encoded in this request, by attachment id.
* @returns the content part.
* @throws LlmError `INVALID_CONFIG` when a retained occurrence has no prepared version.
*/
function imagePartOf(block, versions, encoded) {
	if (block.offloaded === true) return {
		type: "text",
		text: offloadedImageText$1(block)
	};
	const id = block.attachment.attachmentId;
	const version = versions.get(id);
	if (version === void 0) throw new LlmError("llm-service-lite: a retained image occurrence reached the request without a prepared version", "INVALID_CONFIG");
	let data = encoded.get(id);
	if (data === void 0) {
		data = Buffer.from(version.data).toString("base64");
		encoded.set(id, data);
	}
	return {
		type: "image",
		data,
		mediaType: version.mediaType
	};
}
/**
* Pair every tool result with the turn whose call it answers.
*
* A result belongs to the nearest preceding turn that asked for its call id
* and has no result for it yet — the turn the durable log places it after. A
* result with no such turn is an orphan and dropped, and a second result for a
* call already answered is ignored. Call ids are collected per turn: a
* repeated id inside one turn collapses to its first occurrence, while the
* same id on a later turn is that turn's own call, because a provider that
* numbers calls per response (Gemini's fallback ids) reuses `call_1` on every
* turn.
*
* @param messages - complete request inputs.
* @param versions - prepared request images, keyed by durable attachment id.
* @param encoded - base64 payloads already encoded in this request, by attachment id.
* @returns the results each assistant turn is answered with, by message index.
*/
function turnsOf(messages, versions, encoded) {
	const turns = /* @__PURE__ */ new Map();
	const askedBy = /* @__PURE__ */ new Map();
	for (const [index, message] of messages.entries()) {
		if (message.role === "assistant") {
			const ids = /* @__PURE__ */ new Set();
			for (const block of message.content) if (block.type === "tool-call") ids.add(String(block.id));
			if (ids.size === 0) continue;
			const turn = { results: /* @__PURE__ */ new Map() };
			turns.set(index, turn.results);
			for (const id of ids) {
				const asked = askedBy.get(id);
				if (asked === void 0) askedBy.set(id, [turn]);
				else asked.push(turn);
			}
			continue;
		}
		if (message.role !== "tool") continue;
		const id = String(message.toolCallId);
		const asked = askedBy.get(id);
		if (asked === void 0) continue;
		for (let position = asked.length - 1; position >= 0; position -= 1) {
			const turn = asked[position];
			if (turn.results.has(id)) continue;
			const content = contentOf(message.content, versions, encoded);
			turn.results.set(id, {
				content: content ?? "",
				isError: message.isError === true
			});
			break;
		}
	}
	return turns;
}
/**
* One outgoing call id no earlier turn in this request used.
*
* The wires read a reused call id as the same call — the Messages wire drops
* every occurrence after the first together with its result — so a call a
* later turn shares with an earlier one is given a suffixed id for this
* request alone. The durable block and the replay metadata keep the id the
* provider issued.
*
* @param id - the durable call id.
* @param used - outgoing ids already handed out; the chosen one is added.
* @returns the outgoing id.
*/
function outgoingCallId(id, used) {
	if (!used.has(id)) {
		used.add(id);
		return id;
	}
	let suffix = 2;
	while (used.has(`${id}_${suffix}`)) suffix += 1;
	const unique = `${id}_${suffix}`;
	used.add(unique);
	return unique;
}
/**
* The system message one durable turn states, when it states one this plugin
* carries: its prompt text and, for a route that declared mid-history tool
* updates, the references that activate or deactivate a declared tool.
*
* @param message - a `system` or `developer` turn.
* @returns the library's system message, or undefined when the turn carries nothing.
* @throws LlmError `UNSUPPORTED_CONTENT` when the turn carries a block a system role cannot.
*/
function systemMessageOf(message) {
	const text = textOf(message);
	const add = [];
	const remove = [];
	for (const block of message.content) if (block.type === "tool-addition") add.push(block.toolName);
	else if (block.type === "tool-removal") remove.push(block.toolName);
	else if (block.type !== "text" && block.type !== "reasoning") throw new LlmError(`llm-service-lite: a ${message.role} message carries a ${block.type} block, which a system role cannot carry`, "UNSUPPORTED_CONTENT");
	if (text.length === 0 && add.length === 0 && remove.length === 0) return void 0;
	return {
		role: "system",
		...text.length === 0 ? {} : { content: text },
		...add.length === 0 && remove.length === 0 ? {} : { toolChanges: {
			add,
			remove
		} }
	};
}
/**
* The reasoning one assistant turn replays, when it may be replayed at all.
*
* A turn from another provider keeps its text in the history but sends no
* reasoning: the signature it carries is bound to the provider that issued it,
* and a foreign signature is refused rather than ignored. An Anthropic turn is
* additionally refused when nothing signed survives, because that protocol
* rejects a thinking block without its signature.
*
* @param message - the assistant turn.
* @param profile - the route the request is sent on.
* @param model - the route's declared facts for this model.
* @param replayed - replay entries by block position, when the turn has any.
* @returns the library's reasoning value, or undefined to send none.
*/
function reasoningOf(message, profile, model, replayed) {
	if (model.replayExplicitOff === true) return void 0;
	if (message.source.provider !== profile.provider) return void 0;
	const replayBaseURL = message.source.replayState?.response?.baseURL;
	if (replayBaseURL !== void 0 && !sameEndpoint(replayBaseURL, profile.baseURL)) return void 0;
	const hasToolCalls = message.content.some((block) => block.type === "tool-call");
	const texts = [];
	const signedTexts = [];
	const entries = [];
	for (const [position, block] of message.content.entries()) {
		if (block.type !== "reasoning") continue;
		texts.push(block.text);
		const entry = replayed?.[position];
		if (entry?.kind !== "reasoning") continue;
		signedTexts.push(block.text);
		entries.push(entry.thinking);
	}
	if (texts.length === 0) return void 0;
	const combined = combineReasoning(signedTexts, entries);
	if (combined !== void 0) {
		// DSH-Android (patch 17): tool-call turns always echo the reasoning field that arrived; a turn
		// with no tool call echoes only when the route declares replay. Explicit replayReasoning:false
		// was handled above. The recorded field/shape travels with the value for the wire serializer.
		if (!hasToolCalls && model.replayReasoning !== true) return void 0;
		const recorded = entries.find((entry) => Array.isArray(entry?.fields) || Array.isArray(entry?.details));
		const value = {
			...combined,
			...signedTexts.length === texts.length ? {} : { text: texts.join("\n") },
			...recorded?.fields === void 0 ? {} : { fields: recorded.fields },
			...recorded?.details === void 0 ? {} : { details: recorded.details }
		};
		if (profile.interfaceType !== "anthropic-messages") return value;
		return value.blocks?.some((block) => block.type === "redacted_thinking" || block.type === "thinking" && block.signature !== void 0 && block.signature.length > 0) === true ? value : void 0;
	}
	return hasToolCalls && model.replayReasoning !== true ? void 0 : model.replayReasoning && profile.interfaceType !== "anthropic-messages" ? { text: reasoningTextOf(message) } : void 0;
}
/**
* The content of one assistant turn, carrying the signatures a wire asked to
* see again.
*
* Text joins into one string — a parts array of plain text buys nothing — until
* a replayed signature appears, at which point every text block travels as its
* own part, in block order, so each signature stays with the words it signed.
* A block whose signature this adapter never stored is still carried as a part;
* only the signed ones are marked.
*
* @param message - the assistant turn.
* @param replayed - replay entries by block position, when the turn has any.
* @returns the library's content value, or undefined when the turn has no text.
*/
function assistantTextOf(message, replayed) {
	const parts = [];
	let plain = "";
	let signed = false;
	for (const [position, block] of message.content.entries()) {
		if (block.type !== "text" || block.text.length === 0) continue;
		const entry = replayed?.[position];
		const signature = entry?.kind === "text" ? entry.signature : void 0;
		if (signature !== void 0) signed = true;
		parts.push({
			type: "text",
			text: block.text,
			...signature === void 0 ? {} : { signature }
		});
		plain += block.text;
	}
	if (parts.length === 0) return void 0;
	return signed ? parts : plain;
}
/**
* Translate the durable history into the library's message list.
*
* @param options - the assembled request.
* @param profile - the route the request is sent on.
* @param model - the route's declared facts for this model.
* @param versions - prepared request images, keyed by durable attachment id.
* @returns conversation messages in order, and the leading system prompt when the
*   request's first turn carried it.
*/
function toMessages(options, profile, model, versions, echoDisabled = false) {
	const encoded = /* @__PURE__ */ new Map();
	const turns = turnsOf(options.messages, versions, encoded);
	const usedIds = /* @__PURE__ */ new Set();
	const out = [];
	let system = options.system;
	for (const [index, message] of options.messages.entries()) switch (message.role) {
		case "system": {
			if (index === 0) {
				system = textOf(message);
				break;
			}
			const stated = systemMessageOf(message);
			if (stated !== void 0) out.push(stated);
			break;
		}
		case "developer": {
			const stated = systemMessageOf(message);
			if (stated !== void 0) out.push(stated);
			break;
		}
		case "user": {
			const content = contentOf(message.content, versions, encoded);
			if (content !== void 0) out.push({
				role: "user",
				content
			});
			break;
		}
		case "assistant": {
			const replayed = replayEntriesOf(message.source.replayState);
			// DSH-Android (patch 17): per-call extra_content is bound to the route and endpoint that issued it,
			// like reasoning: never send a gateway's thought signature to a moved base URL or another provider.
			const replayBaseURL = message.source.replayState?.response?.baseURL;
			const sameReplayRoute = message.source.provider === profile.provider && (replayBaseURL === void 0 || sameEndpoint(replayBaseURL, profile.baseURL));
			const text = assistantTextOf(message, replayed);
			const seen = /* @__PURE__ */ new Set();
			const calls = message.content.flatMap((block, position) => {
				if (block.type !== "tool-call") return [];
				const durable = String(block.id);
				if (seen.has(durable)) return [];
				seen.add(durable);
				const entry = replayed?.[position];
				return [{
					block,
					durable,
					id: outgoingCallId(durable, usedIds),
					replay: entry?.kind === "tool-call" ? entry : void 0
				}];
			});
			const reasoning = echoDisabled ? void 0 : reasoningOf(message, profile, model, replayed);
			// DSH-Android (patch 23): a Responses function_call item keeps its provider id (`fc_...`) only
			// when the turn's reasoning item is replayed verbatim; otherwise old history is sent without
			// provider item ids (pairing by call_id is unchanged) so OpenAI cannot refuse it.
			const keepItemIds = profile.interfaceType !== "openai-responses" || reasoning !== void 0;
			if (text !== void 0 || calls.length > 0 || reasoning !== void 0) out.push({
				role: "assistant",
				...text === void 0 ? {} : { content: text },
				...calls.length === 0 ? {} : { toolCalls: calls.map((call) => ({
					id: call.id,
					name: call.block.name,
					input: toolInputOf(call.block.arguments),
					...call.replay?.signature === void 0 ? {} : { signature: call.replay.signature },
					// DSH-Android (patch 23): Responses reads `itemId` for the function_call's `id`, Gemini reads
					// `providerId`; carry both for the replayed server id.
					...call.replay?.providerId === void 0 || !keepItemIds ? {} : {
						providerId: call.replay.providerId,
						...(profile.interfaceType === "openai-responses" ? { itemId: call.replay.providerId } : {})
					},
					// DSH-Android (patch 17): echo per-call extra_content (Gemini thought signature) on the chat wire.
					...call.replay?.extraContent === void 0 || profile.interfaceType !== "openai-chat-completions" || !sameReplayRoute ? {} : { extraContent: call.replay.extraContent }
				})) },
				...reasoning === void 0 ? {} : { reasoning }
			});
			else if (profile.interfaceType === "anthropic-messages") out.push({
				role: "assistant",
				content: TRIMMED_TURN_TEXT
			});
			const results = turns.get(index);
			for (const call of calls) {
				const result = results?.get(call.durable);
				out.push({
					role: "tool",
					toolCallId: call.id,
					name: call.block.name,
					content: result?.content ?? "Tool result missing: this call did not complete.",
					...result?.isError === true ? { isError: true } : {}
				});
			}
			break;
		}
	}
	return {
		system: system === void 0 || system.length === 0 ? void 0 : system,
		messages: out
	};
}
/**
* The argument object one durable call states.
*
* The durable block holds the raw JSON string the provider streamed, which is
* usually complete but is empty for a call whose arguments never streamed.
* An unparseable string becomes `{}` rather than a failed request: the call
* still reaches the endpoint as a call, and a model tool that requires an
* argument reports it.
*
* @param argumentsJson - raw JSON string.
* @returns the parsed argument object.
*/
function toolInputOf(argumentsJson) {
	if (argumentsJson.trim().length === 0) return {};
	try {
		const parsed = JSON.parse(argumentsJson);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch (_invalidJson) {
		return {};
	}
}
/**
* Assemble the library request for one call.
*
* @param options - the assembled request.
* @param profile - the route the request is sent on.
* @param model - the route's declared facts for this model.
* @param versions - prepared request images, keyed by durable attachment id.
* @param signal - cancellation for the whole call.
* @returns the library request.
*/
function chatRequestOf(options, profile, model, versions, signal, echoDisabled = false) {
	const { system, messages } = toMessages(options, profile, model, versions, echoDisabled);
	const level = reasoningLevelOf(model, reasoningLevelFor(model, options.reasoningEffort));
	const tools = model.tools && options.tools !== void 0 && options.tools.length > 0 ? options.tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		...tool.deferLoading === true ? { deferLoading: true } : {}
	})) : void 0;
	const deferredTools = tools?.flatMap((tool) => tool.deferLoading === true ? [tool.name] : []);
	return {
		model: model.id,
		provider: profile.provider,
		...system === void 0 ? {} : { system },
		messages,
		...tools === void 0 ? {} : { tools },
		...deferredTools === void 0 || deferredTools.length === 0 ? {} : { deferredTools },
		...level.effort === void 0 ? {} : { effort: level.effort },
		// DSH-Android (patch 22/23): the Responses wire takes only `reasoning.effort`; `request.thinking`
		// is refused by @snnh/llm-api there. Chat/Messages keep the switch rule.
		...profile.interfaceType === "openai-responses" || level.thinking === void 0 || level.effort !== void 0 && model.thinkingStyle === "effort_only" ? {} : { thinking: level.mode === "disabled" ? "disabled" : level.mode ?? "enabled" },
		...options.maxTokens === void 0 ? {} : { maxTokens: options.maxTokens },
		...options.temperature === void 0 ? {} : { temperature: options.temperature },
		...options.stop === void 0 || options.stop.length === 0 ? {} : { stop: [...options.stop] },
		signal
	};
}
//#endregion
//#region lib/types/reuse.js
/**
* The prefix reuse of one turn.
* @param usage - the token accounting the turn reported.
* @param previousPromptTokens - the prompt tokens the previous turn on the same
*   route and model sent; omitted on a first turn.
* @returns the split, its share, and the reuse rate when a prefix preceded it.
*/
function prefixReuseOf(usage, previousPromptTokens) {
	const cachedTokens = usage.cacheReadTokens ?? 0;
	const freshTokens = usage.inputTokens;
	const promptTokens = cachedTokens + freshTokens;
	return {
		cachedTokens,
		freshTokens,
		promptTokens,
		...previousPromptTokens !== void 0 && previousPromptTokens > 0 ? {
			reusableTokens: previousPromptTokens,
			rate: cachedTokens / previousPromptTokens,
			difference: cachedTokens - previousPromptTokens
		} : {},
		share: promptTokens === 0 ? 0 : cachedTokens / promptTokens
	};
}
/**
* Every turn this adapter has streamed, per route and model.
*
* Reuse is measured per model: a prefix cache answers for one model's tokenizer
* and weights, so a route that switched models has no prefix to carry over.
* Route names are unique on the harness registry, so one ledger describes every
* route a process serves, whichever plugin instance mounted it.
*/
var PrefixReuseLedger = class {
	/** Totals by route, then by model. */
	routes = /* @__PURE__ */ new Map();
	/** Arrival counter that orders `lastRate` across models. */
	arrivals = 0;
	/**
	* Count one turn.
	* @param provider - the route that served it.
	* @param model - the model id the turn ran on.
	* The previous prompt is the last turn recorded for this route and model, not
	* the caller's previous turn in a conversation: the harness hands an adapter
	* no session identity, so two conversations interleaved on one route and model
	* share the slot.
	* @param usage - the token accounting the turn reported.
	* @returns this turn's own reuse, measured against the same model's last turn.
	*/
	record(provider, model, usage) {
		let models = this.routes.get(provider);
		if (models === void 0) {
			models = /* @__PURE__ */ new Map();
			this.routes.set(provider, models);
		}
		let totals = models.get(model);
		if (totals === void 0) {
			totals = {
				turns: 0,
				promptTokens: 0,
				cachedTokens: 0,
				freshTokens: 0,
				measuredCachedTokens: 0,
				measuredReusableTokens: 0,
				lastShare: 0,
				lastArrival: -1
			};
			models.set(model, totals);
		}
		const reuse = prefixReuseOf(usage, totals.previousPromptTokens);
		this.arrivals += 1;
		totals.turns += 1;
		totals.promptTokens += reuse.promptTokens;
		totals.cachedTokens += reuse.cachedTokens;
		totals.freshTokens += reuse.freshTokens;
		totals.lastShare = reuse.share;
		totals.lastArrival = this.arrivals;
		if (reuse.reusableTokens !== void 0 && reuse.rate !== void 0) {
			totals.measuredCachedTokens += reuse.cachedTokens;
			totals.measuredReusableTokens += reuse.reusableTokens;
			totals.lastRate = reuse.rate;
		}
		totals.previousPromptTokens = reuse.promptTokens;
		return reuse;
	}
	/**
	* The figures of one route, or of one model on it.
	* @param provider - the route to read.
	* @param model - the model to read; omitted folds every model of the route.
	* @returns the snapshot, or undefined when nothing was recorded yet.
	*/
	of(provider, model) {
		const models = this.routes.get(provider);
		if (models === void 0) return void 0;
		if (model !== void 0) {
			const totals = models.get(model);
			return totals === void 0 ? void 0 : snapshotOf(provider, model, totals);
		}
		const all = [...models.values()];
		if (all.length === 0) return void 0;
		return snapshotOf(provider, void 0, all.reduce((sum, totals) => ({
			turns: sum.turns + totals.turns,
			promptTokens: sum.promptTokens + totals.promptTokens,
			cachedTokens: sum.cachedTokens + totals.cachedTokens,
			freshTokens: sum.freshTokens + totals.freshTokens,
			measuredCachedTokens: sum.measuredCachedTokens + totals.measuredCachedTokens,
			measuredReusableTokens: sum.measuredReusableTokens + totals.measuredReusableTokens,
			...totals.lastRate !== void 0 && totals.lastArrival > sum.lastArrival ? { lastRate: totals.lastRate } : {},
			lastShare: totals.lastArrival > sum.lastArrival ? totals.lastShare : sum.lastShare,
			lastArrival: Math.max(sum.lastArrival, totals.lastArrival)
		}), {
			turns: 0,
			promptTokens: 0,
			cachedTokens: 0,
			freshTokens: 0,
			measuredCachedTokens: 0,
			measuredReusableTokens: 0,
			lastShare: 0,
			lastArrival: -1
		}));
	}
	/**
	* Every route's total, then every model's, in a stable order — the shape a
	* table or a status line renders directly.
	* @returns one row per route and one per model, providers and models sorted.
	*/
	snapshot() {
		const rows = [];
		for (const provider of [...this.routes.keys()].sort()) {
			const route = this.of(provider);
			if (route !== void 0) rows.push(route);
			for (const model of [...this.routes.get(provider)?.keys() ?? []].sort()) {
				const row = this.of(provider, model);
				if (row !== void 0) rows.push(row);
			}
		}
		return rows;
	}
	/**
	* Forget every figure.
	* @param provider - the route to forget; omitted clears all of them.
	*/
	clear(provider) {
		if (provider === void 0) this.routes.clear();
		else this.routes.delete(provider);
	}
};
/**
* One set of totals as a display surface reads it.
* @param provider - the route.
* @param model - the model, or undefined for the route's total.
* @param totals - the accumulated figures.
* @returns the snapshot.
*/
function snapshotOf(provider, model, totals) {
	const measurable = totals.measuredReusableTokens > 0;
	return {
		provider,
		...model === void 0 ? {} : { model },
		turns: totals.turns,
		promptTokens: totals.promptTokens,
		cachedTokens: totals.cachedTokens,
		freshTokens: totals.freshTokens,
		reusableTokens: totals.measuredReusableTokens,
		...measurable ? {
			rate: totals.measuredCachedTokens / totals.measuredReusableTokens,
			difference: totals.measuredCachedTokens - totals.measuredReusableTokens
		} : {},
		...totals.lastRate === void 0 ? {} : { lastRate: totals.lastRate },
		share: totals.promptTokens === 0 ? 0 : totals.cachedTokens / totals.promptTokens,
		lastShare: totals.lastShare
	};
}
//#endregion
//#region lib/types/stream.js
/**
* The library's unified event stream, carried onto the harness chunk protocol.
*
* The library reports deltas without block structure — text, thinking, and tool
* arguments arrive as deltas, and each stream ends with whole-value events —
* while the harness consumes explicitly opened, closed, and indexed blocks. This
* module owns that reconstruction and nothing else: it never inspects a provider
* payload, never decides what a wire is, and never retries.
*
* Three of its decisions are worth stating:
*
* - **Block order.** An index is allocated the first time a block produces
*   output, which is the order the harness assembler preserves, so a stream that
*   reports its whole text after its tool calls still assembles text first.
* - **Token accounting.** The harness counts disjoint tokens (uncached input
*   beside cached input); the chat-completions and Responses wires fold cache
*   hits into their prompt total while the Messages wire reports it separately,
*   so the subtraction happens only where the wire's own total includes it.
* - **Replay metadata.** Each reasoning block's provider value is kept as
*   adapter-private metadata on the terminal `finish`, which is the only place
*   the harness hands back to the request path; so are the thought signatures
*   Gemini binds to an answer and to a tool call, and the call id it reuses.
*
* @module dsh-llm-service-lite/stream
*/
/** A failure that is a malformed provider report rather than a transport problem. */
function malformed(detail) {
	return new LlmError(`llm-service-lite: provider returned ${detail}`, "MALFORMED_RESPONSE");
}
/**
* Validate and translate one usage report.
*
* The harness contract counts tokens, so an unusable count is a malformed
* report rather than a number to pass on to the session's accounting.
*
* @param usage - the library's usage report.
* @param cacheInclusiveInput - whether the wire's `inputTokens` already includes cache reads.
* @returns the harness's accounting.
* @throws LlmError `MALFORMED_RESPONSE` when a counter is not a non-negative safe integer.
*/
function tokenUsageOf(usage, cacheInclusiveInput) {
	if ([
		usage.inputTokens,
		usage.outputTokens,
		usage.cacheRead,
		usage.cacheWrite
	].some((value) => !Number.isSafeInteger(value) || value < 0)) throw malformed("invalid token usage");
	if (usage.cacheRead > usage.inputTokens && cacheInclusiveInput) throw malformed("invalid cached token usage");
	const cacheRead = usage.cacheRead;
	const inputTokens = cacheInclusiveInput ? usage.inputTokens - cacheRead : usage.inputTokens;
	return {
		inputTokens,
		outputTokens: usage.outputTokens,
		totalTokens: inputTokens + cacheRead + usage.cacheWrite + usage.outputTokens,
		// DSH-Android (patch 16): the harness usage shape always carries both cache counters (0 when unused);
		// upstream 0.5.1 omitted a zero counter, which dropped cacheWriteTokens: 0 from the event stream.
		cacheReadTokens: cacheRead,
		cacheWriteTokens: usage.cacheWrite
	};
}
/**
* The harness finish reason one library stop reason becomes.
* @param stopReason - the library's terminal reason.
* @returns the harness reason.
* @throws LlmError `TRANSPORT` when the library reported an incomplete stream.
*/
function finishReasonOf(stopReason) {
	switch (stopReason) {
		case "end_turn": return { kind: "stop" };
		case "tool_use": return { kind: "tool-calls" };
		case "max_tokens": return { kind: "max-tokens" };
		case "refusal": return { kind: "stop" };
		default: throw new LlmError("llm-service-lite: the provider stream ended before a terminal event", "TRANSPORT");
	}
}
/**
* The replay half of one thinking event.
* @param event - a library `thinking_end` event.
* @returns the provider value to replay, verbatim.
*/
function thinkingOf(event) {
	// DSH-Android (patch 23): a reasoning item is replayed verbatim only when it carries an encrypted
	// payload; an item without `encrypted_content` is refused by OpenAI Responses with `store: false`.
	const encrypted = typeof event.encrypted === "string" && event.encrypted.length > 0 ? event.encrypted : void 0;
	return {
		text: event.text,
		...event.signature === void 0 ? {} : { signature: event.signature },
		...event.redacted === void 0 ? {} : { redacted: event.redacted },
		...encrypted === void 0 ? {} : { encrypted },
		...event.block === void 0 ? {} : { blocks: [event.block] },
		...encrypted === void 0 || event.item === void 0 ? {} : { item: event.item },
		// DSH-Android (patch 17): remember the wire field(s)/shape the reasoning arrived in for echo.
		...Array.isArray(event.fields) && event.fields.length > 0 ? { fields: event.fields } : {},
		...Array.isArray(event.details) && event.details.length > 0 ? { details: event.details } : {}
	};
}
/**
* Translate one library event stream into harness chunks.
*
* @param events - the library's events, in arrival order.
* @param context - the route being translated for.
* @returns the chunk stream, ending with exactly one terminal `finish`.
* @throws LlmError when the stream carries a failure, ends without a terminal
*   event, or returns no content at all.
*/
async function* translateStream(events, context) {
	const entries = [];
	let nextIndex = 0;
	let text;
	let reasoning;
	const tools = /* @__PURE__ */ new Map();
	let usage;
	let finish;
	let stopReason;
	let sawOutput = false;
	const openBlock = () => {
		const block = {
			index: nextIndex,
			parts: []
		};
		nextIndex += 1;
		entries.push(null);
		return block;
	};
	/**
	* Parse one stop reason at the end of the translation, where every block is
	* already closed; keeping it here means a failed stream surfaces its failure
	* instead of a finish.
	*/
	for await (const event of events) switch (event.type) {
		case "text_delta":
			if (event.text.length === 0) break;
			sawOutput = true;
			if (text === void 0) {
				text = openBlock();
				yield {
					type: "block-start",
					index: text.index,
					blockType: "text"
				};
			}
			text.parts.push(event.text);
			yield {
				type: "text-delta",
				index: text.index,
				text: event.text
			};
			break;
		case "text_end":
			if (text === void 0) {
				if (event.text.length === 0) break;
				text = openBlock();
				text.parts.push(event.text);
				yield {
					type: "block-start",
					index: text.index,
					blockType: "text"
				};
			}
			sawOutput = true;
			yield {
				type: "block-end",
				index: text.index,
				block: {
					type: "text",
					text: text.parts.join("")
				}
			};
			if (event.signature !== void 0 && event.signature.length > 0) entries[text.index] = {
				kind: "text",
				signature: event.signature
			};
			text = void 0;
			break;
		case "thinking_delta":
			if (event.text.length === 0) break;
			sawOutput = true;
			if (reasoning === void 0) {
				reasoning = openBlock();
				yield {
					type: "block-start",
					index: reasoning.index,
					blockType: "reasoning"
				};
			}
			reasoning.parts.push(event.text);
			yield {
				type: "reasoning-delta",
				index: reasoning.index,
				text: event.text
			};
			break;
		case "thinking_end": {
			if (reasoning === void 0) {
				// DSH-Android (patch 23): an encrypted reasoning item whose summary is empty is still kept
				// as an empty reasoning block, so its payload reaches the replay metadata and the next
				// request can replay it; upstream dropped it here.
				const carriesEncrypted = typeof event.encrypted === "string" && event.encrypted.length > 0;
				if (event.text.length === 0 && event.redacted === void 0 && !carriesEncrypted) break;
				reasoning = openBlock();
				reasoning.parts.push(event.text);
				yield {
					type: "block-start",
					index: reasoning.index,
					blockType: "reasoning"
				};
			}
			sawOutput = true;
			const thinking = reasoning.parts.join("");
			yield {
				type: "block-end",
				index: reasoning.index,
				block: {
					type: "reasoning",
					text: thinking.length === 0 ? event.text : thinking
				}
			};
			entries[reasoning.index] = {
				kind: "reasoning",
				thinking: thinkingOf(event)
			};
			reasoning = void 0;
			break;
		}
		case "tool_call_delta": {
			sawOutput = true;
			let call = tools.get(event.id);
			if (call === void 0) {
				call = {
					index: nextIndex,
					id: event.id,
					name: event.name ?? "",
					argumentParts: []
				};
				nextIndex += 1;
				entries.push(null);
				tools.set(event.id, call);
				yield {
					type: "block-start",
					index: call.index,
					blockType: "tool-call"
				};
			}
			if (event.name !== void 0 && event.name.length > 0) call.name = event.name;
			call.argumentParts.push(event.argumentsDelta);
			yield {
				type: "tool-call-delta",
				index: call.index,
				id: ToolCallId(event.id),
				...call.name.length === 0 ? {} : { name: call.name },
				argumentsDelta: event.argumentsDelta
			};
			break;
		}
		case "tool_call": {
			sawOutput = true;
			let call = tools.get(event.id);
			if (call === void 0) {
				call = {
					index: nextIndex,
					id: event.id,
					name: event.name,
					argumentParts: []
				};
				nextIndex += 1;
				entries.push(null);
				tools.set(event.id, call);
				yield {
					type: "block-start",
					index: call.index,
					blockType: "tool-call"
				};
			}
			tools.delete(event.id);
			yield {
				type: "block-end",
				index: call.index,
				block: {
					type: "tool-call",
					id: ToolCallId(event.id),
					name: event.name.length === 0 ? call.name : event.name,
					arguments: JSON.stringify(event.input)
				}
			};
			// DSH-Android (patch 23): `@snnh/llm-api` reports a Responses function_call's server item id
			// (`fc_...`) as `itemId`; keep it so the call replays with its id beside the reasoning item.
			const providerId = event.providerId ?? event.itemId;
			const extraContent = event.extraContent !== null && typeof event.extraContent === "object" ? event.extraContent : void 0;
			if (event.signature !== void 0 && event.signature.length > 0 || providerId !== void 0 && providerId.length > 0 || extraContent !== void 0) entries[call.index] = {
				kind: "tool-call",
				...event.signature === void 0 || event.signature.length === 0 ? {} : { signature: event.signature },
				...providerId === void 0 || providerId.length === 0 ? {} : { providerId },
				...extraContent === void 0 ? {} : { extraContent }
			};
			break;
		}
		case "usage":
			usage = tokenUsageOf(event, context.interfaceType !== "anthropic-messages");
			break;
		case "done":
			stopReason = event.stopReason;
			break;
		case "error": throw failureOf(event.error, context.provider, context.baseURL);
	}
	if (text !== void 0) {
		yield {
			type: "block-end",
			index: text.index,
			block: {
				type: "text",
				text: text.parts.join("")
			}
		};
		text = void 0;
	}
	if (reasoning !== void 0) {
		yield {
			type: "block-end",
			index: reasoning.index,
			block: {
				type: "reasoning",
				text: reasoning.parts.join("")
			}
		};
		reasoning = void 0;
	}
	for (const call of [...tools.values()].sort((left, right) => left.index - right.index)) {
		const argumentsText = call.argumentParts.join("");
		yield {
			type: "block-end",
			index: call.index,
			block: {
				type: "tool-call",
				id: ToolCallId(call.id),
				name: call.name,
				arguments: argumentsText.trim().length === 0 ? "{}" : argumentsText
			}
		};
	}
	tools.clear();
	if (stopReason !== void 0) finish = finishReasonOf(stopReason);
	if (finish === void 0) throw new LlmError("llm-service-lite: the provider stream ended before a terminal event", "TRANSPORT");
	if (!sawOutput) throw new LlmError(`llm-service-lite: provider "${context.provider}" returned a response with no content`, "EMPTY_RESPONSE");
	// DSH-Android (patch 16): cache counters are always present now, so test their values (not their
	// presence) to keep a zero-only usage report from becoming a usage chunk.
	if (usage !== void 0 && (usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cacheReadTokens > 0 || usage.cacheWriteTokens > 0)) yield {
		type: "usage",
		usage
	};
	yield {
		type: "finish",
		reason: finish,
		replayState: replayEnvelope(entries, context.baseURL)
	};
}
//#endregion
//#region lib/types/adapter.js
/**
* The harness adapter: one instance serving every configured route.
*
* The wires themselves belong to `@snnh/llm-api`; this class owns what the
* harness seam asks of an adapter and what a durable session needs around a
* call:
*
* - **Route facts** — display metadata, the catalog the profile declares, the
*   provider's retry policy, and the image projection the request will apply.
* - **Admission** — one abortable queue per route, so a swarm queues instead of
*   discovering the endpoint's limit as a wave of 429s.
* - **Time** — an idle watchdog that reports `TIMEOUT` in the harness
*   vocabulary and stops pulsing on frames the endpoint actually sends.
* - **Freezing** — a call captures its route before its first await, so a
*   configuration change mid-call cannot swap the endpoint or the capabilities
*   under a request that already started.
*
* @module dsh-llm-service-lite/adapter
*/
var __addDisposableResource = function(env, value, async) {
	if (value !== null && value !== void 0) {
		if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
		var dispose, inner;
		if (async) {
			if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
			dispose = value[Symbol.asyncDispose];
		}
		if (dispose === void 0) {
			if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
			dispose = value[Symbol.dispose];
			if (async) inner = dispose;
		}
		if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
		if (inner) dispose = function() {
			try {
				inner.call(this);
			} catch (e) {
				return Promise.reject(e);
			}
		};
		env.stack.push({
			value,
			dispose,
			async
		});
	} else if (async) env.stack.push({ async: true });
	return value;
};
var __disposeResources = (function(SuppressedError) {
	return function(env) {
		function fail(e) {
			env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
			env.hasError = true;
		}
		var r, s = 0;
		function next() {
			while (r = env.stack.pop()) try {
				if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
				if (r.dispose) {
					var result = r.dispose.call(r.value);
					if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) {
						fail(e);
						return next();
					});
				} else s |= 1;
			} catch (e) {
				fail(e);
			}
			if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
			if (env.hasError) throw env.error;
		}
		return next();
	};
})(typeof SuppressedError === "function" ? SuppressedError : function(error, suppressed, message) {
	var e = new Error(message);
	return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
/** Timeout code stamped on this adapter's idle watchdog. */
const IDLE_CODE = "LLM_SERVICE_LITE_STREAM_IDLE";
/** One route's facts, or a refusal naming the route a configuration no longer declares. */
function requireProfile(profiles, provider) {
	const profile = profiles.get(provider);
	if (profile === void 0) throw new LlmError(`llm-service-lite: provider route "${provider}" is not configured`, "INVALID_CONFIG");
	return profile;
}
/** One adapter instance for every configured provider route. */
var OwcProfilesAdapter = class extends LlmAdapter {
	dependencies;
	/**
	* @param dependencies - live profile, limiter, credential, and runtime resolution.
	*/
	constructor(dependencies) {
		super();
		this.dependencies = dependencies;
		this.reuse = dependencies.reuse ?? new PrefixReuseLedger();
		// DSH-Android: an adapter constructed outside `apply` (tests, embedders) still gets a
		// runtime; 0.5.1 requires one to be injected.
		this.runtime = dependencies.runtime ?? new LlmApiRuntime();
		// DSH-Android (patch 17): base URLs that refused an echoed reasoning field once (HTTP 400 naming it).
		this.refusedEcho = new Set();
	}
	/**
	* Prefix reuse of every turn this adapter has streamed, per route and model.
	* A caller reads `of()` for one route or `snapshot()` for all of them.
	*/
	reuse;
	/**
	* The route's display facts. A route the configuration no longer declares
	* still names itself, so a selection surface holding a stale name reads a
	* usable entry rather than nothing.
	*/
	providerInfo(provider) {
		return {
			id: provider,
			name: this.dependencies.profiles().get(provider)?.displayName ?? provider
		};
	}
	/** The retry policy the route's profile declared, executed by the recovery layer. */
	providerRetryPolicy(provider) {
		return this.dependencies.profiles().get(provider)?.retryPolicy;
	}
	/** The models the route declares, in configuration order; a removed route serves none. */
	listModels(provider) {
		const profile = this.dependencies.profiles().get(provider);
		return Promise.resolve(profile === void 0 ? [] : catalogModels(profile));
	}
	/**
	* Price one model's surface images the way its endpoint charges for them.
	*
	* The token meter asks synchronously, so this reads only the resolved profile
	* and the request target the adapter would ask the attachment provider for.
	* A route that declared no accounting answers `undefined`, which keeps the
	* meter's structural heuristic: a price this adapter made up would be worse
	* than an estimate the meter already labels as one.
	*/
	imageRequestPricing(provider, model) {
		const profile = this.dependencies.profiles().get(provider);
		if (profile === void 0) return void 0;
		return imageRequestPricing(modelOf(profile, model));
	}
	/**
	* Report the exact request-image projection this adapter serializes: the
	* route's declared pixel budget, the adapter's long-edge cap, and the model's
	* encoded-byte target.
	*
	* The seam asks synchronously and without I/O, and its consumers include the
	* CUA screenshot pipeline, which derives the coordinate space it maps model
	* input back into from this answer. Reporting the normalized image instead
	* (the base-class default) would describe a projection the endpoint never
	* receives, so the dimensions a model reasons about and the dimensions it is
	* sent would disagree.
	*/
	imageRequestTarget(provider, model, image) {
		return requestImageTarget(modelOf(requireProfile(this.dependencies.profiles(), provider), model), image);
	}
	resolveModel(provider, model, _signal) {
		return Promise.resolve().then(() => resolvedModelInfo(requireProfile(this.dependencies.profiles(), provider), model));
	}
	prepareCall(provider, model, _signal) {
		return Promise.resolve().then(() => {
			const profile = requireProfile(this.dependencies.profiles(), provider);
			return {
				model: resolvedModelInfo(profile, model),
				stream: (options) => this.generate(options, profile)
			};
		});
	}
	/**
	* Stream one call. The generator resolves the route when it is first
	* iterated, so an unconfigured route surfaces as a stream failure the
	* harness normalizes rather than as a synchronous throw here.
	*/
	stream(options) {
		return this.generate(options);
	}
	/**
	* Run one request under its route's admission slot and idle watchdog.
	* The route resolution happens inside the generator, so an unconfigured
	* route surfaces as a stream failure the runtime normalizes rather than as
	* a synchronous throw from `stream()`.
	*/
	async *generate(options, captured) {
		const env_1 = {
			stack: [],
			error: void 0,
			hasError: false
		};
		try {
			const profile = captured ?? requireProfile(this.dependencies.profiles(), options.provider);
			const consumer = new AbortController();
			const signal = options.signal === void 0 ? consumer.signal : AbortSignal.any([consumer.signal, options.signal]);
			const watchdog = __addDisposableResource(env_1, idleWatchdog(signal, profile.streamIdleTimeoutMs, IDLE_CODE), false);
			let iterator;
			let lease;
			try {
				lease = await this.dependencies.limiter(profile.provider, profile.maxConcurrent).acquire(signal);
				iterator = this.request(options, profile, watchdog.signal, () => {
					watchdog.pulse();
				});
				const chunks = iterator[Symbol.asyncIterator]();
				while (true) {
					const next = await watchdog.next(chunks);
					if (next.done) return;
					yield next.value;
				}
			} catch (error) {
				if (timeoutOf(watchdog.signal, IDLE_CODE) !== void 0) throw new LlmError(`llm-service-lite: provider "${profile.provider}" stream idle timeout`, "TIMEOUT", { cause: error });
				throw failureFor(error, profile, options);
			} finally {
				consumer.abort();
				if (iterator !== void 0) iterator[Symbol.asyncIterator]().return?.(void 0)?.catch(() => {});
				lease?.release();
			}
		} catch (e_1) {
			env_1.error = e_1;
			env_1.hasError = true;
		} finally {
			__disposeResources(env_1);
		}
	}
	/** Resolve the route, prepare its images, and carry the library's stream. */
	async *request(options, profile, signal, activity) {
		signal.throwIfAborted();
		const model = modelOf(profile, options.model);
		const apiKey = await this.dependencies.resolveApiKey(profile);
		// DSH-Android (patch 18): secret headers resolve per request, like the key.
		const secretHeaders = await (this.dependencies.resolveHeaders?.(profile) ?? {});
		const versions = await prepareRequestImages(model, options.messages, this.dependencies.resolveAttachments?.(), profile.imageRequestBudget, signal);
		signal.throwIfAborted();
		// DSH-Android (patch 18): the route's User-Agent token and per-session header travel with the call.
		const llm = this.runtime.instanceFor(profile, apiKey, model, secretHeaders, options.sessionId);
		// DSH-Android (patch 17): an endpoint may refuse the echoed reasoning field with HTTP 400 naming it
		// ("property 'reasoning' is unsupported"). Retry that turn once without the echo, and remember the
		// refusal for this endpoint so later turns do not send it again.
		const echoKey = `${profile.provider}\0${profile.baseURL ?? ""}`;
		let echoDisabled = this.refusedEcho.has(echoKey);
		for (let attempt = 0; ; attempt += 1) {
			const request = chatRequestOf(options, profile, model, versions, signal, echoDisabled);
			const hadEcho = request.messages.some((message) => message.role === "assistant" && message.reasoning !== void 0);
			// DSH-Android (patch 16): @snnh/llm-api silently skips a chat-completions SSE frame that is not
			// JSON. Validate the raw frames here so a malformed response is a terminal MALFORMED_RESPONSE,
			// not a truncated-but-successful turn.
			let malformed;
			const events = llm.chatStream(request, {
				signal,
				onRawEvent: (raw) => {
					activity();
					if (profile.interfaceType !== "openai-chat-completions" || malformed !== void 0) return;
					if (typeof raw !== "string" || raw.trim() === "" || raw.trim() === "[DONE]") return;
					try {
						JSON.parse(raw);
					} catch (error) {
						malformed = error;
					}
				}
			});
			try {
				for await (const chunk of translateStream(events, {
					provider: profile.provider,
					interfaceType: profile.interfaceType,
					baseURL: profile.baseURL
				})) {
					if (chunk.type === "usage") this.reuse.record(profile.provider, model.id, chunk.usage);
					yield chunk;
				}
				if (malformed !== void 0) throw new LlmError(`llm-service-lite: could not parse the provider's response: ${errorText(malformed)}`, "MALFORMED_RESPONSE", { cause: malformed });
				return;
			} catch (error) {
				const refusedEcho = /property ['"]reasoning['"] is unsupported|messages\.\d+.*reasoning.*unsupported/iu.test(causeText(error));
				if (attempt === 0 && hadEcho && !echoDisabled && refusedEcho) {
					this.refusedEcho.add(echoKey);
					echoDisabled = true;
					continue;
				}
				throw error;
			}
		}
	}
};
/**
* The harness failure one thrown value becomes, with the caller's own abort
* reported as itself rather than as a provider fault.
*/
function failureFor(error, profile, options) {
	return translateFailure(error, profile.provider, options.signal?.aborted === true, profile.baseURL);
}
/** Concatenated messages down an error cause chain, used only to recognize a refused echoed field. */
function causeText(error) {
	const parts = [];
	for (let current = error, depth = 0; current !== void 0 && current !== null && depth < 5; depth += 1, current = current.cause) {
		if (typeof current.message === "string" && current.message.length > 0) parts.push(current.message);
	}
	return parts.join(" | ");
}
//#endregion
//#region lib/types/api-key.js
/**
* The one definition of a usable provider credential for this plugin.
*
* The harness no longer exports `assertUsableApiKey` from `@deepseek-ai/dsh-llm`
* (the `./api-key` module is gone), so the diagnosis lives here. The rule it
* encodes is a transport invariant rather than one provider's policy: a key
* reaches an HTTP header, `fetch` refuses a value outside printable ASCII, and
* a padded key has one unambiguous reading.
* Trimming is therefore silent while every other defect is reported, and the
* key itself never enters the message — echoing any part of a secret into a log
* or a UI is the failure this diagnosis exists to avoid.
*
* @module dsh-llm-service-lite/api-key
*/
/**
* Characters an HTTP header value carries verbatim and every known provider
* key uses: printable ASCII, space excluded. Latin-1 is excluded deliberately:
* a header could carry it, but no provider issues it, and admitting it trades a
* locally explained refusal for an opaque 401.
*/
const LEGAL_API_KEY = /^[\x21-\x7E]+$/u;
/**
* Judge one *supplied* API key, trimming surrounding whitespace first.
* @param raw - the key exactly as configured, stored, or typed.
* @returns the trimmed key, or why it cannot be used.
*/
function normalizeApiKey(raw) {
	const value = raw.trim();
	if (value.length === 0) return {
		ok: false,
		reason: "empty"
	};
	if (!LEGAL_API_KEY.test(value)) return {
		ok: false,
		reason: "illegalCharacters"
	};
	return {
		ok: true,
		value
	};
}
/**
* Accept one supplied credential, or refuse it as unusable.
* @param raw - the credential exactly as supplied.
* @param pkg - the refusing package name, prefixed to the diagnostic.
* @param ref - the credential reference the value resolved through.
* @returns the trimmed, usable key.
* @throws LlmError `INVALID_CREDENTIAL` naming the setting to fix, never the value.
*/
function assertUsableApiKey(raw, pkg, ref) {
	const checked = normalizeApiKey(raw);
	if (checked.ok) return checked.value;
	throw new LlmError(checked.reason === "empty" ? `${pkg}: the API key resolved from ${ref} is blank; set ${ref} to the raw key (the web Models page writes it) or export it in the launching environment` : `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry; set ${ref} to the raw key alone (the web Models page writes it)`, "INVALID_CREDENTIAL");
}
//#endregion
//#region lib/types/runtime.js
/**
* One `@snnh/llm-api` runtime per provider route.
*
* The library owns the wires: request bodies, authentication, retries, SSE
* framing, error classification, and model discovery. This module owns the
* translation of one resolved profile into the library's configuration and the
* lifetime of the instance that configuration produces, so the adapter above it
* only ever speaks two vocabularies — the harness message vocabulary and the
* library's unified event stream.
*
* Two deliberate choices are visible here:
*
* - **Admission is not duplicated.** The library can queue per provider, but its
*   queue is not abortable; this plugin holds each route to `maxConcurrent` with
*   its own limiter, which is, so the library is told to admit every call.
* - **Retries are not duplicated.** A provider retry policy belongs to the
*   harness recovery layer (`providerRetryPolicy`), which repeats the whole
*   stream. The library's own retry loop would repeat a request under a caller
*   that already knows how, so it is capped at one attempt.
*
* @module dsh-llm-service-lite/runtime
*/
/**
* The library's capabilities for one model, from the profile's declaration.
*
* `reasoningContent` is the library's switch for *replaying* `reasoning_content`,
* which is what this plugin's `replayReasoning` states after the family
* defaults are applied; the profile's own `reasoningContent` states the weaker
* fact that the endpoint returns it, which the library has no separate field
* for.
*
* @param profile - the route the model belongs to.
* @param model - one resolved model.
* @returns the library's capability declaration.
*/
function capabilitiesOf(profile, model) {
	// DSH-Android (patch 22/23): the Responses wire takes only `effort` (no `thinking` switch), and
	// @snnh/llm-api requires a thinkingStyle whenever an effort is declared. Upstream 0.5.1 leaves
	// openai-reasoning* families without one and passes a declared thinking switch through, so every
	// effort-bearing Responses call was refused before leaving the adapter.
	const isResponses = profile.interfaceType === "openai-responses";
	const thinkingStyle = model.thinkingStyle ?? (isResponses && model.effort.length > 0 ? "extended" : void 0);
	return {
		modalities: [...model.modalities],
		tools: model.tools,
		effort: [...model.effort],
		...model.thinking.length === 0 || isResponses ? {} : { thinking: [...model.thinking] },
		...thinkingStyle === void 0 ? {} : { thinkingStyle },
		reasoningContent: model.replayReasoning,
		responsesEncryptedReplay: model.encryptedReplay,
		...model.toolUpdate === void 0 ? {} : { deferLoading: true },
		...profile.interfaceType === "anthropic-messages" && model.effort.length > 0 ? { outputConfigEffort: true } : {}
	};
}
/**
* The one family every route declares, and every model of it binds to.
*
* A family groups models that share a wire, an endpoint, and a set of defaults.
* A route here already is that group — the provider states the wire and the
* endpoint, and each model states its own capacities — so the family itself
* declares nothing and nothing is inherited from it.
*
* Binding every model to it says which group the route is in, and keeps the
* library from reporting a model that resolves through its provider alone —
* a warning rather than an error since 0.3.1, but one a route that knows its own
* shape has no reason to produce.
*/
const LLM_API_FAMILY = "default";
/**
* One model as the library declares it.
*
* The output cap the library sends when a caller states none is whatever the
* profile declared, else the number the wire itself requires: the family's
* documented cap on Messages, the model's declared capacity on Responses. A
* chat-completions request that asked for no cap still sends none, so an
* endpoint that defaults its own ceiling keeps it.
*
* @param profile - the route the model belongs to.
* @param model - one resolved model.
* @returns the library's model entry.
*/
function modelConfigOf(profile, model) {
	const defaultMaxTokens = model.defaults.maxTokens ?? (profile.interfaceType === "anthropic-messages" ? anthropicMaxTokensOf(model.id) : profile.interfaceType === "openai-responses" ? model.maxTokens : void 0);
	return {
		id: model.id,
		upstream: model.id,
		family: LLM_API_FAMILY,
		contextWindow: model.contextWindow,
		maxOutput: model.maxTokens,
		defaults: {
			apply: true,
			...model.defaults.temperature === void 0 ? {} : { temperature: model.defaults.temperature },
			...model.defaults.topP === void 0 ? {} : { topP: model.defaults.topP },
			...model.defaults.topK === void 0 ? {} : { topK: model.defaults.topK },
			...defaultMaxTokens === void 0 ? {} : { maxTokens: defaultMaxTokens }
		},
		capabilities: capabilitiesOf(profile, model)
	};
}
/**
* The static headers every request of one route carries: the harness's own
* attribution, then the profile's, then the Bearer spelling of a Messages
* credential.
*
* A Messages endpoint authenticates with `x-api-key`, which the library writes
* itself, while an Anthropic-compatible gateway may look for
* `Authorization: Bearer` instead; both spellings travel so either endpoint
* resolves the same credential. The profile's own headers come first so a
* deployment that states one of them keeps it.
*
* @param profile - the route being described.
* @param apiKey - the credential resolved for this instance, when it has one.
* @returns headers for the library's provider entry.
*/
function headersOf(profile, apiKey, secretHeaders = {}, sessionId) {
	return routeHeaders({
		...attributionHeaders(),
		...profile.headers,
		...profile.interfaceType === "anthropic-messages" && apiKey !== void 0 && apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}
	}, profile, sessionId, secretHeaders);
}
/**
* The library configuration for one route.
*
* `streamIdleTimeoutMs: 0` disables the library's own idle watchdog: the adapter
* wraps every stream in the harness watchdog instead, which reports `TIMEOUT`
* in the harness vocabulary and stops pulsing on data frames only.
*
* @param profile - the route being described.
* @param apiKey - the credential resolved for this instance, when it has one.
* @returns a complete, valid library configuration.
*/
function llmApiConfigOf(profile, apiKey, secretHeaders = {}, sessionId) {
	return {
		version: 1,
		providers: [{
			id: profile.provider,
			interfaceType: LIBRARY_INTERFACE_TYPES[profile.interfaceType],
			displayName: profile.displayName,
			baseUrl: profile.baseURL,
			headers: headersOf(profile, apiKey, secretHeaders, sessionId),
			...apiKey === void 0 || apiKey.length === 0 ? {} : { apiKey },
			caching: profile.promptCaching ? "explicit" : "auto",
			includeUsage: profile.includeUsage,
			...Object.keys(profile.extraBody).length === 0 ? {} : { extraBody: { ...profile.extraBody } },
			streamIdleTimeoutMs: 0,
			connectTimeoutMs: Math.max(1, Math.ceil(profile.streamIdleTimeoutMs)),
			retry: { maxAttempts: 1 }
		}],
		families: [{ id: LLM_API_FAMILY }],
		models: profile.models.map((model) => modelConfigOf(profile, model))
	};
}
/**
* On-demand model declarations one live route instance may accumulate beyond
* the models its profile lists. A profile may leave its list empty and serve
* any id a session names, but each new id rewrites the library configuration
* and stays for the instance's lifetime, so an unbounded stream of ids would
* grow without limit; past this cap the id must be declared in the profile.
*/
const MAX_DECLARED_MODELS = 128;
/**
* Declare one resolved model on a live instance, once.
* @param instance - the route instance to extend.
* @param profile - the route the model belongs to.
* @param model - the model this call resolved.
* @throws LlmError `INVALID_CONFIG` when the library refuses the extended configuration.
*/
function declare(instance, profile, model) {
	if (instance.declared.has(model.id)) return;
	if (instance.declared.size >= profile.models.length + MAX_DECLARED_MODELS) throw new LlmError(`llm-service-lite: provider "${profile.provider}" has already declared ${String(MAX_DECLARED_MODELS)} on-demand models; list model "${model.id}" in the profile to serve it`, "INVALID_CONFIG");
	const config = {
		...instance.config,
		models: [...instance.config.models ?? [], modelConfigOf(profile, model)]
	};
	const result = instance.llm.apply(config);
	if (!result.ok) throw new LlmError(`llm-service-lite: provider "${profile.provider}" cannot serve model "${model.id}": ` + result.diagnostics.map((diagnostic) => `${diagnostic.path}: ${diagnostic.message}`).join("; "), "INVALID_CONFIG");
	instance.config = config;
	instance.declared.add(model.id);
}
/**
* The live library instances, one per route and credential.
*
* A profile object is already memoized by the plugin's configuration layer, so
* its identity answers "did the route change?" without re-serializing it; the
* resolved credential is compared by value because a profile keeps its
* reference while the stored secret behind it rotates.
*/
var LlmApiRuntime = class {
	options;
	/** The instance last built for each resolved profile, with the route facts it carries. */
	instances = /* @__PURE__ */ new WeakMap();
	/** @param options - transport override for every instance this runtime builds. */
	constructor(options = {}) {
		this.options = options;
	}
	/**
	* The library instance serving one route under one credential.
	*
	* A profile may leave its model list empty — a deployment describes an
	* endpoint and lets the family table answer for whatever id a session names.
	* The library has no such fallback of its own, so the model this call resolved
	* is declared before the call: the same facts this adapter reports through
	* `resolveModel`, so the library's capability checks and request defaults act
	* on exactly what the harness advertised.
	*
	* @param profile - resolved route.
	* @param apiKey - credential resolved for this call, when the route authenticates.
	* @param model - the model this call resolved, declared on demand when the profile omits it.
	* @returns a live instance, built once per profile-and-credential pair.
	* @throws LlmError `INVALID_CONFIG` when the library refuses the declared model.
	*/
	instanceFor(profile, apiKey, model, secretHeaders = {}, sessionId) {
		const current = this.instances.get(profile);
		const instance = current !== void 0 && current.apiKey === apiKey ? current : this.build(profile, apiKey, secretHeaders, sessionId);
		// DSH-Android (patch 18): the session header and the per-request secret headers are not known
		// when the route is first built; refresh the provider entry in place when they change. The
		// library keeps its instance and re-reads the new configuration on the next call.
		if (instance !== current) return this.finishDeclare(instance, profile, model);
		const headers = headersOf(profile, apiKey, secretHeaders, sessionId);
		if (!deepEqualJson(headers, instance.config.providers[0].headers)) {
			const config = {
				...instance.config,
				providers: [{
					...instance.config.providers[0],
					headers
				}]
			};
			const result = instance.llm.apply(config);
			if (!result.ok) throw new LlmError(`llm-service-lite: provider "${profile.provider}" refused the route headers: ` + result.diagnostics.map((diagnostic) => `${diagnostic.path}: ${diagnostic.message}`).join("; "), "INVALID_CONFIG");
			instance.config = config;
		}
		return this.finishDeclare(instance, profile, model);
	}
	/** Declare the resolved model (when the profile omitted it) and return the live library. */
	finishDeclare(instance, profile, model) {
		if (model !== void 0) declare(instance, profile, model);
		return instance.llm;
	}
	/** Build and remember one route instance. */
	build(profile, apiKey, secretHeaders = {}, sessionId) {
		const config = llmApiConfigOf(profile, apiKey, secretHeaders, sessionId);
		const instance = {
			apiKey,
			llm: createLLM(config, this.createOptions()),
			config,
			declared: new Set((config.models ?? []).map((entry) => entry.id))
		};
		this.instances.set(profile, instance);
		return instance;
	}
	/** The library options every instance of this runtime is built with. */
	createOptions() {
		return this.options.fetch === void 0 ? {} : { fetch: this.options.fetch };
	}
};
//#endregion
//#region lib/types/discovery.js
/**
* Endpoint interrogation for configuration surfaces.
*
* Asking a provider what it serves is a configuration-time action over a
* draft, so the answer is advisory: nothing is stored and nothing is
* registered — the profile a user saves decides what a route serves.
*
* The listing itself belongs to `@snnh/llm-api`, which is protocol-aware in the
* same way the harness's own discovery seam is: an OpenAI-compatible endpoint
* lists at `{baseUrl}/models` with a bearer token, an Anthropic Messages
* endpoint at `{baseUrl}/models` with `x-api-key` and `anthropic-version`. The
* draft is therefore built into a throwaway library configuration and asked,
* rather than hand-rolled here — a second copy of that logic is a second place
* for a dialect to be wrong.
*
* @module dsh-llm-service-lite/discovery
*/
/** Provider id the throwaway configuration uses; it never reaches a stored route. */
const DRAFT_PROVIDER = "discovery-draft";
/** Model id the throwaway configuration resolves the provider through. */
const DRAFT_MODEL = "discovery-draft";
/** The served protocol a draft names, refusing one this plugin does not carry. */
function interfaceTypeOf(api) {
	if (api === void 0) return "openai-chat-completions";
	const served = INTERFACE_TYPES.find((type) => type === api);
	if (served === void 0) throw new LlmError(`llm-service-lite: model discovery was asked for protocol "${api}", which is not one of ${INTERFACE_TYPES.join(", ")}`, "INVALID_CONFIG");
	return served;
}
/**
* Ask one endpoint which models it serves.
*
* @param baseURL - endpoint the draft names.
* @param apiKey - one-shot credential the draft was tried with, when any.
* @param signal - caller cancellation.
* @param options - protocol and static headers of the draft.
* @returns the advertised models in endpoint order.
* @throws LlmError when the endpoint answers with a failure or an unusable body.
*/
async function discoverEndpointModels(baseURL, apiKey, signal, options = {}) {
	const interfaceType = interfaceTypeOf(options.api);
	const libraryInterfaceType = LIBRARY_INTERFACE_TYPES[interfaceType];
	// DSH-Android (patch 18): the draft carries the route's User-Agent token, a fresh session id (a
	// listing belongs to no session) and its secret headers, like a model request.
	const listingBaseHeaders = {
		...attributionHeaders(),
		...options.headers
	};
	const listingHeaders = options.route === void 0 ? listingBaseHeaders : routeHeaders(listingBaseHeaders, options.route, void 0, options.secretHeaders ?? {});
	let llm;
	try {
		llm = createLLM({
			version: 1,
			providers: [{
				id: DRAFT_PROVIDER,
				interfaceType: libraryInterfaceType,
				baseUrl: baseURL,
				headers: listingHeaders,
				...apiKey === void 0 || apiKey.length === 0 ? {} : { apiKey }
			}],
			families: [{ id: LLM_API_FAMILY }],
			models: [{
				id: DRAFT_MODEL,
				provider: DRAFT_PROVIDER,
				family: LLM_API_FAMILY
			}]
		});
	} catch (error) {
		throw translateFailure(error, DRAFT_PROVIDER);
	}
	try {
		return (await raceAbort(llm.discover(DRAFT_PROVIDER), signal)).map((candidate) => ({
			id: candidate.id,
			...candidate.name === void 0 ? {} : { name: candidate.name },
			...candidate.contextWindow === void 0 ? {} : { contextWindow: candidate.contextWindow },
			...candidate.maxOutput === void 0 ? {} : { maxTokens: candidate.maxOutput }
		}));
	} catch (error) {
		throw unreadableListing(translateFailure(error, DRAFT_PROVIDER));
	}
}
/**
* Codes that mean the endpoint answered with something unreadable rather than
* with a refusal the operator can act on.
*
* The library reports an unparseable body as `TRANSPORT` and an unreachable
* endpoint the same way, while the harness names this operation's own failure
* `DISCOVERY_FAILED`; keeping the specific code is what lets a settings surface
* say "the endpoint could not be read" instead of "the transport failed".
* A failure that carries a status is the endpoint's own answer and keeps the
* code it earned.
*/
const UNREADABLE_LISTING = [
	"TRANSPORT",
	"UNKNOWN",
	"INVALID_REQUEST"
];
/**
* Restate an unreadable listing as the harness's discovery failure.
* @param failure - the translated failure.
* @returns the failure, or its `DISCOVERY_FAILED` restatement.
*/
function unreadableListing(failure) {
	if (failure.failure.status !== void 0) return failure;
	if (!UNREADABLE_LISTING.includes(failure.code)) return failure;
	return new LlmError(`llm-service-lite: the model listing could not be read: ${failure.message}`, "DISCOVERY_FAILED", { cause: failure });
}
/** How long one interrogation may take before the caller is told it timed out. */
const DISCOVERY_TIMEOUT_MS = 15e3;
/**
* Settle one library promise, or fail as soon as the caller cancels or the
* interrogation runs past its ceiling.
*
* The library's discovery call takes no signal, so cancellation is observed
* here: the caller's turn must not wait on an endpoint it already abandoned,
* and an endpoint that never answers is given up on instead of holding the
* caller forever. The underlying request still settles in the background and
* its outcome is observed rather than left as an unhandled rejection.
*
* @param work - the library call.
* @param signal - caller cancellation.
* @returns the call's result.
* @throws LlmError `ABORTED` when the caller cancelled first, `TIMEOUT` when the ceiling passed.
*/
function raceAbort(work, signal) {
	return new Promise((resolve, reject) => {
		let settled = false;
		let timer;
		const finish = (settle) => {
			if (settled) return;
			settled = true;
			if (timer !== void 0) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			settle();
		};
		const onAbort = () => {
			finish(() => {
				reject(new LlmError("llm-service-lite: model discovery was cancelled", "ABORTED"));
			});
		};
		if (signal?.aborted === true) onAbort();
		else {
			signal?.addEventListener("abort", onAbort, { once: true });
			timer = setTimeout(() => {
				finish(() => {
					reject(new LlmError(`llm-service-lite: model discovery timed out after ${String(DISCOVERY_TIMEOUT_MS)} ms`, "TIMEOUT"));
				});
			}, DISCOVERY_TIMEOUT_MS);
			timer.unref();
		}
		work.then((value) => {
			finish(() => {
				resolve(value);
			});
		}, (error) => {
			finish(() => {
				reject(error);
			});
		});
	});
}
/** One endpoint spelled the way a comparison wants it: parsed and unslashed. */
function endpointKey(value) {
	const trimmed = value.trim();
	const parse = (text) => text.endsWith("/") ? text.slice(0, -1) : text;
	try {
		return parse(new URL(trimmed).href);
	} catch (_invalidUrl) {
		return parse(trimmed);
	}
}
/**
* Whether two endpoint spellings name the same address.
*
* This is what decides whose facts a discovery draft may use. A configuration
* surface interrogates the endpoint the user is editing, which may be a host
* this deployment never described; the route's stored headers and its
* credential belong to the endpoint the route *declares*, and sending them
* elsewhere would let an edit redirect a secret the route never vouched for.
* @param left - one endpoint, as a profile or a draft spells it.
* @param right - the other endpoint.
* @returns true when both name the same endpoint.
*/
function sameEndpoint(left, right) {
	return endpointKey(left) === endpointKey(right);
}
//#endregion
//#region lib/types/limiter.js
/**
* Per-route admission control.
*
* OWC holds each provider to three concurrent requests, and the reason is
* worth preserving in a different runtime: a provider is a rate-limited shared
* resource, so a swarm that fans out twenty subagents must queue behind the
* provider rather than discover the limit as a wave of 429s. Waiting is
* abortable, because a cancelled turn must not keep its place in line.
*
* @module dsh-llm-service-lite/limiter
*/
/** The cancellation failure every abandoned wait reports. */
function abortedWhileQueueing() {
	return new LlmError("llm-service-lite: request aborted while queueing", "ABORTED");
}
/** Validate one admission ceiling. */
function assertLimit(maxConcurrent) {
	if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new Error(`ConcurrencyLimiter maxConcurrent must be a positive safe integer, received ${String(maxConcurrent)}`);
}
/**
* A FIFO admission queue with a tunable number of slots.
*
* A released slot is handed to the next waiter rather than returned to a pool,
* so a request that arrives between a release and the handoff cannot overtake
* one that has been waiting. The ceiling is tunable in place: a configuration
* edit that changes a route's concurrency must keep this one queue, both so
* waiting requests are never split between two limiter instances and so the
* new ceiling is the only ceiling admission can use from then on. Requests
* already running are never preempted.
*/
var ConcurrencyLimiter = class {
	active = 0;
	limit;
	waiters = [];
	/**
	* @param maxConcurrent - slots this limiter grants before queueing.
	*/
	constructor(maxConcurrent) {
		assertLimit(maxConcurrent);
		this.limit = maxConcurrent;
	}
	/** Requests currently holding a slot. */
	get running() {
		return this.active;
	}
	/** Requests currently waiting for a slot. */
	get queued() {
		return this.waiters.length;
	}
	/** Slots this limiter currently grants before queueing. */
	get maxConcurrent() {
		return this.limit;
	}
	/**
	* Re-tune the admission ceiling in place.
	*
	* A raised ceiling admits queued requests immediately; a lowered one stops
	* further admissions until running requests drop below it, without
	* interrupting any request that already holds a slot.
	* @param maxConcurrent - the next positive number of slots.
	*/
	setMaxConcurrent(maxConcurrent) {
		assertLimit(maxConcurrent);
		if (maxConcurrent === this.limit) return;
		this.limit = maxConcurrent;
		this.pump();
	}
	/**
	* Acquire one slot, waiting in FIFO order when all are held.
	* @param signal - cancellation for the wait; an already-aborted signal never queues.
	* @returns the lease whose `release()` frees the slot.
	*/
	acquire(signal) {
		if (signal?.aborted === true) return Promise.reject(abortedWhileQueueing());
		if (this.active < this.limit && this.waiters.length === 0) {
			this.active += 1;
			return Promise.resolve(this.lease());
		}
		return new Promise((resolve, reject) => {
			const waiter = {
				signal,
				settle: resolve,
				fail: reject,
				onAbort: () => {
					const index = this.waiters.indexOf(waiter);
					if (index >= 0) this.waiters.splice(index, 1);
					reject(abortedWhileQueueing());
				}
			};
			signal?.addEventListener("abort", waiter.onAbort, { once: true });
			this.waiters.push(waiter);
		});
	}
	/** Build the lease that eventually frees its slot. */
	lease() {
		let released = false;
		return { release: () => {
			if (released) return;
			released = true;
			this.active = Math.max(0, this.active - 1);
			this.pump();
		} };
	}
	/** Admit queued requests while slots remain, skipping ones that were cancelled. */
	pump() {
		while (this.active < this.limit && this.waiters.length > 0) {
			const waiter = this.waiters.shift();
			if (waiter === void 0) return;
			waiter.signal?.removeEventListener("abort", waiter.onAbort);
			if (waiter.signal?.aborted === true) {
				waiter.fail(abortedWhileQueueing());
				continue;
			}
			this.active += 1;
			waiter.settle(this.lease());
		}
	}
};
//#endregion
//#region lib/types/index.js
/**
* OWC-style provider profiles for the DeepSeek Harness LLM seam.
*
* One plugin instance owns a dict of provider profiles; every enabled profile
* registers one route on `ctx.llm`, and the route serves the models its
* profile declares. This is the shape OpenWebCode gives a provider — a
* self-contained endpoint plus the catalog it serves — carried onto the
* harness seam, so a deployment configures providers once, in one place, and a
* gateway reaches the same code path as a first-party endpoint.
*
* The protocol wires themselves are not implemented here: they come from
* `@snnh/llm-api`, which owns request bodies, authentication, retries, SSE
* framing, error classification, and model listing. This plugin resolves the
* profiles, registers the routes, and carries the harness seam across to that
* library.
*
* The package is also its own bundle: `cordis.patch.yml` inserts the plugin row
* below, so installing it into a profile mounts it without a hand-written
* entry. A composition that mounts the row itself — as this example does —
* declares no bundle layer and uses the row's own `id` and `name`.
*
* ```yaml
* - id: llm-service-lite
*   name: '@snnh/dsh-llm-service-lite'
*   config:
*     providers:
*       deepseek-direct:
*         displayName: DeepSeek
*         interfaceType: openai-chat-completions
*         baseURL: https://api.deepseek.com/v1
*         apiKeyEnv: DEEPSEEK_API_KEY
*         includeUsage: true
*         models:
*           - id: deepseek-chat
*             contextWindow: 131072
*             maxTokens: 8192
*             capabilities:
*               modalities: [text]
*           - id: deepseek-reasoner
*             contextWindow: 131072
*             maxTokens: 65536
*             capabilities:
*               modalities: [text]
*               effort: [low, medium, high]
*               thinking: [enabled, disabled]
*               reasoningContent: true
* ```
*
* @module @snnh/dsh-llm-service-lite
*/
/**
* Plugin name, and the settings namespace this instance owns when its mounting
* row declares the same id — which `cordis.patch.yml` does.
*/
const name = "llm-service-lite";
/** The LLM service this plugin registers provider routes on. */
const inject = ["llm"];
const NS = "llm-service-lite";
/**
* The context service other plugins read prefix reuse through. One ledger
* describes the whole process: route names are unique on the harness registry,
* so a row is never ambiguous no matter which instance mounted the route.
*
* It is provided once, by the first instance that mounts; a second instance
* borrows that ledger, and the service's lifetime is the provider's fiber, so
* destroying the first instance withdraws the service even while the second
* still records into its ledger.
*/
const REUSE_SERVICE = "llmServiceLiteReuse";
/**
* This context's reuse ledger, providing it when no other instance already has.
* @param ctx - the plugin lifetime that provides or borrows the service.
* @returns the ledger every route of this process records into.
*/
function reuseLedgerOf(ctx) {
	const provided = ctx.get(REUSE_SERVICE);
	if (provided !== void 0) return provided;
	const ledger = new PrefixReuseLedger();
	ctx.provide(REUSE_SERVICE, ledger);
	return ledger;
}
/**
* Register every configured provider profile as a route on the LLM service.
* @param ctx - plugin lifetime with the LLM registry injected.
* @param config - the `providers` dict of profiles.
*/
function apply(ctx, config) {
	ctx.inject(["settings"], (child) => {
		child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
	});
	const settingsNs = ctx.fiber.entry?.options.id ?? NS;
	let lastRaw;
	let memoized;
	/** Resolved profiles for the current configuration, memoized by raw snapshot identity. */
	const profiles = () => {
		const raw = config.providers.get();
		if (raw === lastRaw && memoized !== void 0) return memoized;
		const next = resolveProfiles(structuredClone(raw), "deferred");
		lastRaw = raw;
		memoized = next;
		return next;
	};
	profiles();
	/** Route names this instance currently owns, tracked across registration swaps. */
	const ownRoutes = /* @__PURE__ */ new Set();
	/**
	* Provider names another mounted adapter family currently owns, mapped to a
	* label for the owner. A route or directory entry belongs to another family
	* when it comes from a different settings namespace, or when it is registered
	* by an adapter other than this one: both registries are keyed globally by
	* the route name, so a second claim on one name is refused.
	*/
	const foreignClaims = () => {
		const claims = /* @__PURE__ */ new Map();
		for (const entry of ctx.llm.listConfigurableProviders()) {
			if (entry.settingsNs === settingsNs) continue;
			claims.set(entry.provider, `the "${entry.settingsNs}" configuration namespace`);
		}
		for (const provider of ctx.llm.listProviders()) {
			if (claims.has(provider.id) || ownRoutes.has(provider.id)) continue;
			claims.set(provider.id, "another mounted adapter");
		}
		return claims;
	};
	/**
	* A stable signature of the foreign claims: the topology listener compares it
	* against the last reconciled snapshot so this instance's own commits (which
	* fire the same event) cannot re-enter the reconcile in a loop.
	*/
	const claimSignature = (claims) => [...claims].map(([provider, owner]) => `${provider}\u0000${owner}`).sort().join("");
	ctx.on("internal/config", (fiber, next) => {
		const raw = next();
		if (fiber !== ctx.fiber) return raw;
		const candidate = Config(raw);
		const previousProviders = config.providers.get();
		const candidateProviders = candidate.providers.get();
		assertServiceable({ providers: candidateProviders }, { providers: previousProviders });
		const claims = foreignClaims();
		const existing = new Set(Object.keys(previousProviders));
		for (const provider of Object.keys(candidateProviders)) {
			if (existing.has(provider)) continue;
			const owner = claims.get(provider);
			if (owner !== void 0) throw new Error(`llm-service-lite: provider route "${provider}" is already declared by ${owner}; choose a different route name`);
		}
		return raw;
	});
	/**
	* Resolve one route's credential. A profile that names no credential at all
	* is deliberately unauthenticated — some gateways in front of a local model
	* want no key — while a named reference that resolves to nothing fails the
	* request, because silently sending it unauthenticated would bill or blame
	* the wrong tenant. An inline `apiKey` is judged by the same rule as a
	* resolved one: a blank value would send the request unauthenticated, and a
	* padded or non-header value is refused with the setting named, never the
	* value.
	*/
	const resolveApiKey = async (profile) => {
		const ref = profile.apiKeyEnv;
		if (ref === void 0) {
			if (profile.apiKey === void 0) return void 0;
			const checked = normalizeApiKey(profile.apiKey);
			if (checked.ok) return checked.value;
			throw new LlmError(checked.reason === "empty" ? `llm-service-lite: provider route "${profile.provider}" sets a blank inline apiKey; set providers.${profile.provider}.apiKey to the raw key or replace it with apiKeyEnv` : `llm-service-lite: provider route "${profile.provider}" sets an inline apiKey with characters no HTTP header can carry; set providers.${profile.provider}.apiKey to the raw key alone`, "INVALID_CREDENTIAL");
		}
		const credentials = ctx.get("credentials");
		const hit = credentials !== void 0 ? (await credentials.resolve(ref))?.value : launchEnvironmentOf(ctx).get(ref)?.value;
		if (hit !== void 0 && hit.length > 0) return assertUsableApiKey(hit, name, ref);
		throw new LlmError(`llm-service-lite: no credential for provider route "${profile.provider}"; its profile resolves ${ref}, which is not set — store ${ref} through the credentials service or export it`, "MISSING_CREDENTIAL");
	};
	/**
	* DSH-Android (patch 18). A route's secret headers (`headerEnv`), resolved like its key; a
	* named reference that resolves to nothing fails the request rather than sending it without.
	*/
	const resolveHeaders = async (profile) => {
		const out = {};
		for (const [header, ref] of Object.entries(profile.headerEnv ?? {})) {
			const credentials = ctx.get("credentials");
			const hit = credentials !== void 0 ? (await credentials.resolve(ref))?.value : launchEnvironmentOf(ctx).get(ref)?.value;
			if (hit === void 0 || hit.length === 0) throw new LlmError(`llm-service-lite: no value for header "${header}" of provider route "${profile.provider}"; its profile resolves ${ref}, which is not set`, "MISSING_CREDENTIAL");
			out[header] = hit;
		}
		return out;
	};
	/**
	* One admission limiter per route. The limiter is re-tuned in place rather
	* than replaced: it carries the FIFO queue of requests already waiting, so
	* rebuilding it would split that queue across two instances and let the old
	* and new ceilings admit at the same time.
	*/
	const limiters = /* @__PURE__ */ new Map();
	const limiterFor = (provider, maxConcurrent) => {
		const current = limiters.get(provider);
		if (current !== void 0) {
			current.setMaxConcurrent(maxConcurrent);
			return current;
		}
		const limiter = new ConcurrencyLimiter(maxConcurrent);
		limiters.set(provider, limiter);
		return limiter;
	};
	const runtime = new LlmApiRuntime();
	const adapter = new OwcProfilesAdapter({
		profiles,
		limiter: limiterFor,
		resolveApiKey,
		resolveHeaders,
		reuse: reuseLedgerOf(ctx),
		resolveAttachments: () => ctx.get("attachments"),
		runtime
	});
	let directory;
	let registeredDirectory;
	let reportedCatalogDiagnostics;
	let reportedConflicts;
	/**
	* Report what a catalog conversion could not carry, once per distinct set.
	* The route still serves; these lines are what keeps a lossy conversion from
	* looking whole.
	*/
	const reportCatalogDiagnostics = () => {
		const notes = [...profiles().values()].flatMap((profile) => profile.catalogDiagnostics);
		if (deepEqualJson(notes, reportedCatalogDiagnostics)) return;
		reportedCatalogDiagnostics = notes;
		for (const note of notes) ctx.logger.warn(note);
	};
	/**
	* Report one actionable warning per route name another adapter family owns,
	* once per distinct conflict set. The profile is skipped, not mounted: one
	* collision must not abort the whole mount, because a stock upstream profile
	* always mounts `llm-pi-ai`, whose shipped catalog declares common route
	* names such as `deepseek` and `openai`. Renaming the route is the fix, and a
	* later topology change re-attempts the profile (see the listener below).
	*/
	const reportConflicts = (claims) => {
		const conflicts = [...profiles().values()].filter((profile) => claims.has(profile.provider)).map((profile) => ({
			provider: profile.provider,
			owner: claims.get(profile.provider)
		})).sort((left, right) => left.provider.localeCompare(right.provider));
		if (deepEqualJson(conflicts, reportedConflicts)) return;
		reportedConflicts = conflicts;
		for (const conflict of conflicts) ctx.logger.warn(`llm-service-lite: provider route "${conflict.provider}" is already declared by ${conflict.owner}; this profile is skipped — rename its route to mount it`);
	};
	const ensureDirectory = (claims) => {
		const entries = [...profiles().values()].filter((profile) => !claims.has(profile.provider)).map((profile) => ({
			provider: profile.provider,
			displayName: profile.displayName,
			settingsNs,
			settingsPath: ["providers", profile.provider],
			declared: true,
			...profile.diagnostic === void 0 ? {} : { error: profile.diagnostic }
		}));
		if (deepEqualJson(entries, registeredDirectory)) return;
		if (entries.length === 0) {
			directory?.();
			directory = void 0;
			registeredDirectory = entries;
			return;
		}
		if (directory === void 0) directory = ctx.llm.registerConfigurableProviders(entries);
		else directory.replace(entries);
		registeredDirectory = entries;
	};
	const disposeDefaults = ctx.llm.registerModelDefaults?.(settingsNs, (request) => Promise.resolve(request.models.flatMap((id) => {
		const declared = declaredDefaultsOf(id, request.api);
		return declared === void 0 ? [] : [declared];
	})));
	if (disposeDefaults !== void 0) ctx.effect(() => disposeDefaults);
	ctx.llm.registerModelDiscovery(settingsNs, async (request, signal) => {
		const stored = request.provider === void 0 ? void 0 : profiles().get(request.provider);
		const baseURL = request.baseURL ?? stored?.baseURL;
		if (baseURL === void 0) throw new LlmError("llm-service-lite: model discovery needs a baseURL", "INVALID_CONFIG");
		const sameRoute = stored !== void 0 && (request.baseURL === void 0 || sameEndpoint(request.baseURL, stored.baseURL));
		const api = request.api ?? stored?.interfaceType;
		const options = {
			...api === void 0 ? {} : { api },
			...stored === void 0 || !sameRoute ? {} : { headers: stored.headers }
		};
		// DSH-Android (patch 18): the listing carries the route's secret headers, User-Agent token and a
		// fresh session id, but only when the draft still names the stored route's own endpoint.
		const route = stored === void 0 || !sameRoute ? void 0 : {
			provider: stored.provider,
			headers: stored.headers,
			...stored.userAgent === void 0 ? {} : { userAgent: stored.userAgent },
			...stored.sessionHeader === void 0 ? {} : { sessionHeader: stored.sessionHeader }
		};
		const discover = (apiKey) => (stored === void 0 || route === void 0 ? Promise.resolve({}) : resolveHeaders(stored)).then((secret) => discoverEndpointModels(baseURL, apiKey, signal, {
			...options,
			...route === void 0 ? {} : { route, secretHeaders: secret }
		}));
		if (request.apiKey !== void 0) return discover(assertUsableApiKey(request.apiKey, name, "request.apiKey"));
		if (stored === void 0 || !sameRoute) return discover(void 0);
		return resolveApiKey(stored).then(discover);
	});
	/**
	* Forget the admission limiter of a route the configuration dropped. The
	* limiter of a route that still exists is never rebuilt — it carries the FIFO
	* queue of requests already waiting — so only a route that is gone is
	* released, and a route re-added later starts with an idle queue. A dropped
	* route's limiter with a request still holding or waiting for a slot stays
	* in place: deleting it would let a re-added route admit past the old one
	* while that request still runs. It is released on a later topology change
	* once idle.
	*/
	const pruneLimiters = () => {
		const current = profiles();
		for (const [provider, limiter] of [...limiters.entries()]) if (!current.has(provider) && limiter.running === 0 && limiter.queued === 0) limiters.delete(provider);
	};
	let registration;
	let registeredFacts;
	const ensureRegistration = (claims) => {
		const routes = serviceableRoutes(profiles()).filter((provider) => !claims.has(provider));
		const mounted = /* @__PURE__ */ new Map();
		for (const provider of routes) {
			const profile = profiles().get(provider);
			if (profile !== void 0) mounted.set(provider, profile);
		}
		const facts = {
			routes: [...routes].sort(),
			registration: registrationFacts(mounted)
		};
		if (deepEqualJson(facts, registeredFacts)) return;
		const previousOwnRoutes = new Set(ownRoutes);
		ownRoutes.clear();
		for (const provider of routes) ownRoutes.add(provider);
		try {
			if (registration === void 0) {
				if (routes.length === 0) {
					registeredFacts = facts;
					return;
				}
				registration = ctx.llm.registerAdapter(routes, adapter);
			} else registration.replace(routes);
		} catch (error) {
			ownRoutes.clear();
			for (const provider of previousOwnRoutes) ownRoutes.add(provider);
			throw error;
		}
		registeredFacts = facts;
	};
	/** A registry refusal that a foreign adapter claiming a name after the claims snapshot explains. */
	const isRegistrationConflict = (error) => error instanceof LlmError && (error.code === "DUPLICATE_DIRECTORY" || error.code === "DUPLICATE_ADAPTER");
	/** The foreign-claims snapshot the last reconcile observed; '' until the first pass. */
	let observedClaims = "";
	/**
	* Reconcile the configurable-provider directory and this instance's routes
	* with the current configuration and with the names other mounted adapters
	* own. Idempotent: a pass that changes nothing commits nothing.
	*/
	const reconcile = () => {
		let retried = false;
		for (;;) {
			const claims = foreignClaims();
			observedClaims = claimSignature(claims);
			try {
				reportCatalogDiagnostics();
				reportConflicts(claims);
				pruneLimiters();
				ensureDirectory(claims);
				ensureRegistration(claims);
				return;
			} catch (error) {
				if (retried || !isRegistrationConflict(error)) throw error;
				retried = true;
			}
		}
	};
	let syncing = false;
	let resyncQueued = false;
	/** Run a full reconcile, coalescing a request that arrives while one is in flight. */
	const sync = () => {
		if (syncing) {
			resyncQueued = true;
			return;
		}
		syncing = true;
		try {
			let passes = 0;
			do {
				resyncQueued = false;
				reconcile();
				passes += 1;
			} while (resyncQueued && passes < 4);
		} finally {
			syncing = false;
		}
	};
	sync();
	ctx.on("llm/adapters-updated", () => {
		try {
			if (claimSignature(foreignClaims()) === observedClaims) return;
			sync();
		} catch (error) {
			ctx.logger.error("llm-service-lite: reconciling with the provider registry failed");
			ctx.logger.error(error);
		}
	});
	ctx.on("loader/volatile-update", () => {
		try {
			sync();
		} catch (error) {
			ctx.logger.error("llm-service-lite: configuration conflicts with an existing provider route");
			ctx.logger.error(error);
		}
	});
}
//#endregion
export { ConcurrencyLimiter, Config, LlmApiRuntime, MISSING_RESULT_TEXT, MODEL_NOT_AVAILABLE_CODE, OwcProfilesAdapter, PrefixReuseLedger, REPLAY_KIND, REPLAY_VERSION, REUSE_SERVICE, TRIMMED_TURN_TEXT, apply, assertUsableApiKey, chatRequestOf, classifyTransport, combineReasoning, convertOfficialProvider, describeTransportCause, discoverEndpointModels, inject, isModelUnavailable, llmApiConfigOf, modelOf, name, normalizeApiKey, notFoundMessage, prefixReuseOf, replayEntriesOf, replayEnvelope, resolveProfiles, routeHeaders, sameEndpoint, sessionToken, toMessages, tokenUsageOf, translateFailure, translateStream };
