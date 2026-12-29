import { getHealthyEndpoints, getAvailableEndpoints, getProxyKeyByHash, markUnhealthy, markHealthy, markRateLimited, addLog, addRequestAttempt, updateRequestAttempt, getCaptureConfig } from './db';
import { v4 as uuidv4 } from 'uuid';
import { estimatePromptTokens, usageWithFallback } from './tokens';
import { estimateCredits } from './credits';
import { acquireConcurrency, hashProxyKey } from './proxy-access';
import { getEndpointPlanModelIds } from './quota';
import { captureRequestBody } from './capture';
import { createHash } from 'node:crypto';

const REQUEST_TIMEOUT = Number(process.env.PROXY_REQUEST_TIMEOUT_MS || 120000);
const STREAM_IDLE_TIMEOUT = Number(process.env.PROXY_STREAM_IDLE_TIMEOUT_MS || 120000);
const MAX_OUTPUT_TEXT = 1024 * 1024; // 1MiB: 超出后仅计数不存内容, 防超长流内存膨胀

function hostOf(url: string): string {
  try { return new URL(url).host.toLowerCase(); } catch { return ''; }
}

/** Node 的 fetch 只抛 "fetch failed", 真正原因在 cause 里; 提取出来写日志便于排查 */
function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts = [error.message];
  let cause: unknown = (error as Error & { cause?: unknown }).cause;
  for (let depth = 0; cause && depth < 3; depth++) {
    if (cause instanceof Error) {
      const code = (cause as Error & { code?: string }).code;
      const detail = code || cause.message;
      if (detail && !parts.includes(detail)) parts.push(detail);
      cause = (cause as Error & { cause?: unknown }).cause;
    } else {
      if (!parts.includes(String(cause))) parts.push(String(cause));
      break;
    }
  }
  return parts.join(': ');
}

/** 按 weight 加权随机排序：用于同优先级端点间分摊流量。 */
function weightedShuffle<T extends { weight?: number }>(items: T[]): T[] {
  const remaining = [...items];
  const result: T[] = [];
  while (remaining.length > 0) {
    const weights = remaining.map((item) => Math.max(1, Number(item.weight) || 1));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let pick = Math.random() * total;
    let index = remaining.length - 1;
    for (let i = 0; i < remaining.length; i++) {
      pick -= weights[i];
      if (pick <= 0) { index = i; break; }
    }
    result.push(remaining.splice(index, 1)[0]);
  }
  return result;
}

/** 同优先级按 weight 加权随机排序，优先级升序分组。 */
function orderEndpointsByWeight<T extends { priority: number; weight?: number }>(items: T[]): T[] {
  const groups = new Map<number, T[]>();
  for (const item of items) {
    const list = groups.get(item.priority);
    if (list) list.push(item);
    else groups.set(item.priority, [item]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([, group]) => weightedShuffle(group));
}

// --- 会话亲和（粘性）路由: 同一会话/前缀固定到同一账号以吃满该账号的隐式前缀缓存 ---
const AFFINITY_TTL_MS = Number(process.env.PROXY_AFFINITY_TTL_MS || 30 * 60 * 1000);
const AFFINITY_MAX_ENTRIES = Number(process.env.PROXY_AFFINITY_MAX_ENTRIES || 5000);
const affinityStore = new Map<string, { endpointId: string; at: number }>();

function deriveAffinityKey(request: Request, parsedBody: Record<string, unknown> | undefined, model?: string): string {
  const body = parsedBody ?? {};
  const headerKey = request.headers.get("x-affinity-key") ?? request.headers.get("x-session-id") ?? request.headers.get("x-conversation-id");
  const cacheKey = typeof body.prompt_cache_key === "string" && body.prompt_cache_key.trim() ? `pc:${body.prompt_cache_key.trim()}` : undefined;
  const userKey = typeof body.user === "string" && body.user.trim() ? `user:${body.user.trim()}` : undefined;
  const explicit = cacheKey ?? (headerKey?.trim() ? `h:${headerKey.trim()}` : undefined) ?? userKey;
  if (explicit) return `${model ?? ""}:${explicit}`;
  const messages = Array.isArray(body.messages) ? body.messages : undefined;
  if (!messages || messages.length === 0) return "";
  const firstMessages = messages.slice(0, 2).map((message) => {
    if (!message || typeof message !== "object") return String(message ?? "");
    const record = message as Record<string, unknown>;
    const role = typeof record.role === "string" ? record.role : "";
    const content = typeof record.content === "string" ? record.content : JSON.stringify(record.content ?? "");
    return `${role}:${content.slice(0, 16000)}`;
  }).join("\n");
  return `${model ?? ""}:${createHash("sha1").update(firstMessages).digest("hex").slice(0, 16)}`;
}

function getAffinityEndpoint(key: string): string | undefined {
  if (!key) return undefined;
  const entry = affinityStore.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.at > AFFINITY_TTL_MS) {
    affinityStore.delete(key);
    return undefined;
  }
  return entry.endpointId;
}

function rememberAffinity(key: string, endpointId: string): void {
  if (!key) return;
  const now = Date.now();
  if (affinityStore.size >= AFFINITY_MAX_ENTRIES) {
    for (const [mapKey, entry] of affinityStore) {
      if (now - entry.at > AFFINITY_TTL_MS) affinityStore.delete(mapKey);
    }
    while (affinityStore.size >= AFFINITY_MAX_ENTRIES) {
      const oldest = affinityStore.keys().next().value;
      if (oldest === undefined) break;
      affinityStore.delete(oldest);
    }
  }
  affinityStore.delete(key);
  affinityStore.set(key, { endpointId, at: now });
}

function debugLog(msg: string) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}
async function safeAddRequestAttempt(attempt: Parameters<typeof addRequestAttempt>[0]): Promise<string | undefined> {
  try {
    return await addRequestAttempt(attempt);
  } catch (e) {
    debugLog(`[PROXY] addRequestAttempt failed: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

function captureFields(captured: ReturnType<typeof captureRequestBody> | null) {
  if (!captured) return {};
  return {
    request_body: captured.request_body,
    request_bytes: captured.request_bytes,
    request_truncated: captured.request_truncated,
  };
}

/** 正文只落库，不进入 emitLog/实时日志流。 */
function stripCapture<T extends { request_body?: unknown; request_bytes?: unknown; request_truncated?: unknown }>(
  log: T,
): Omit<T, 'request_body' | 'request_bytes' | 'request_truncated'> {
  const copy = { ...log };
  delete copy.request_body;
  delete copy.request_bytes;
  delete copy.request_truncated;
  return copy;
}

type LogListener = (log: unknown) => void;
const logListeners: Set<LogListener> = new Set();

export function onLog(listener: LogListener) {
  logListeners.add(listener);
  return () => logListeners.delete(listener);
}

export function emitLog(log: unknown) {
  logListeners.forEach(listener => listener(log));
}

function readUsage(payload: unknown): {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  reasoning_tokens?: number;
  audio_tokens?: number;
} {
  const usage = (payload as { usage?: unknown } | null)?.usage;
  if (!usage || typeof usage !== 'object') return {};
  const value = usage as Record<string, unknown>;
  const promptDetails = value.prompt_tokens_details as Record<string, unknown> | undefined;
  const completionDetails = value.completion_tokens_details as Record<string, unknown> | undefined;
  const numberValue = (direct: unknown, nested: unknown) =>
    typeof direct === 'number' ? direct : typeof nested === 'number' ? nested : undefined;
  return {
    prompt_tokens: typeof value.prompt_tokens === 'number' ? value.prompt_tokens : undefined,
    completion_tokens: typeof value.completion_tokens === 'number' ? value.completion_tokens : undefined,
    total_tokens: typeof value.total_tokens === 'number' ? value.total_tokens : undefined,
    cached_tokens: numberValue(value.cached_tokens, promptDetails?.cached_tokens),
    reasoning_tokens: numberValue(value.reasoning_tokens, completionDetails?.reasoning_tokens),
    audio_tokens: numberValue(value.audio_tokens, promptDetails?.audio_tokens),
  };
}

export async function proxyRequest(
  request: Request,
  path: string
): Promise<Response> {
  const method = request.method;
  const startTime = Date.now();
  const requestId = uuidv4();
  const clientIp = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    ?? request.headers.get('x-real-ip')
    ?? 'unknown';
  const userAgent = request.headers.get('user-agent') ?? undefined;
  const referer = request.headers.get('referer') ?? undefined;
  const origin = request.headers.get('origin') ?? undefined;

  let body: ArrayBuffer | null = null;
  if (method !== 'GET' && method !== 'HEAD') {
    body = await request.arrayBuffer();
    const declaredLength = Number(request.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > 0 && body.byteLength !== declaredLength) {
      // 请求体不完整（客户端中断或上游中间层截断）: 直接 400，不转发上游，也不影响端点健康状态
      console.warn(`[PROXY] request body length mismatch: declared=${declaredLength} received=${body.byteLength}`);
      return Response.json({ error: 'Request body incomplete or truncated' }, { status: 400 });
    }
  }

  let capturedRequest: ReturnType<typeof captureRequestBody> | null = null;
  if (body) {
    const captureConfig = await getCaptureConfig();
    if (captureConfig.enabled) {
      capturedRequest = captureRequestBody(body, request.headers.get('content-type'));
    }
  }

  const headers = new Headers();
  // 不转发请求体长度/逐跳相关头: 由 undici 按实际 body 自动计算 content-length,
  // 避免请求体被截断或改写后出现 content-length 不匹配
  const skippedHeaders = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'expect', 'keep-alive']);
  request.headers.forEach((value, key) => {
    if (!skippedHeaders.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });

  let requestInfo: { model?: string; stream?: boolean } = {};
  let parsedBody: Record<string, unknown> | undefined;
  let upstreamBody = body ? Buffer.from(body) : undefined;
  if (body) {
    try {
      parsedBody = JSON.parse(Buffer.from(body).toString('utf8')) as Record<string, unknown>;
      requestInfo = {
        model: typeof parsedBody.model === 'string' ? parsedBody.model : undefined,
        stream: parsedBody.stream === true,
      };
      if (requestInfo.stream) {
        // 无论客户端是否传 stream_options, 都强制 include_usage: true。
        // 否则商汤不返回 usage, 代理会 fallback 到估算值, 导致日志 token 与实际不符。
        const streamOptions = parsedBody.stream_options && typeof parsedBody.stream_options === 'object'
          ? { ...(parsedBody.stream_options as Record<string, unknown>), include_usage: true }
          : { include_usage: true };
        upstreamBody = Buffer.from(JSON.stringify({ ...parsedBody, stream_options: streamOptions }));
        headers.delete('content-length');
      }
    } catch {
    }
  }
  const promptTextTokens = estimatePromptTokens(parsedBody?.messages);

  const bearer = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!bearer) return Response.json({ error: 'Missing proxy API key' }, { status: 401 });
  const virtualKey = await getProxyKeyByHash(hashProxyKey(bearer));
  const legacyKeys = process.env.PROXY_API_KEYS?.split(',').map(value => value.trim()).filter(Boolean) ?? [];
  if (!virtualKey && !legacyKeys.includes(bearer)) return Response.json({ error: 'Invalid proxy API key' }, { status: 401 });
  if (virtualKey && requestInfo.model && virtualKey.allowed_models.length > 0 && !virtualKey.allowed_models.includes(requestInfo.model)) {
    return Response.json({ error: `Model not allowed for this proxy key: ${requestInfo.model}` }, { status: 403 });
  }
  const releaseConcurrency = virtualKey && requestInfo.model ? acquireConcurrency(virtualKey.id, requestInfo.model, virtualKey.max_concurrent) : undefined;
  if (virtualKey && requestInfo.model && !releaseConcurrency) {
    return Response.json({ error: `Concurrency limit reached for ${requestInfo.model}`, max_concurrent: virtualKey.max_concurrent }, { status: 429, headers: { 'Retry-After': '5' } });
  }

  const healthyEndpoints = await getHealthyEndpoints(virtualKey?.endpoint_group);
  const availableEndpoints = await getAvailableEndpoints(virtualKey?.endpoint_group);
  // 健康端点优先（同优先级按 weight 加权随机分摊流量）；其余 enabled 端点作为兜底
  const healthyIds = new Set(healthyEndpoints.map((endpoint) => endpoint.id));
  const candidateEndpoints = [
    ...orderEndpointsByWeight(healthyEndpoints),
    ...orderEndpointsByWeight(availableEndpoints.filter((endpoint) => !healthyIds.has(endpoint.id))),
  ];
  const planModelIds = requestInfo.model
    ? await Promise.all(candidateEndpoints.map(async endpoint => ({ endpoint, modelIds: await getEndpointPlanModelIds(endpoint) })))
    : candidateEndpoints.map(endpoint => ({ endpoint, modelIds: null }));
  const baseEndpoints = requestInfo.model
    ? planModelIds.filter(({ modelIds }) => !modelIds || modelIds.includes(requestInfo.model!)).map(({ endpoint }) => endpoint)
    : candidateEndpoints;
  // 会话亲和: 该会话/前缀之前落在某个端点且该端点仍可用时，优先继续走它以命中前缀缓存
  const affinityKey = deriveAffinityKey(request, parsedBody, requestInfo.model);
  const stickyEndpointId = affinityKey ? getAffinityEndpoint(affinityKey) : undefined;
  const stickyIndex = stickyEndpointId ? baseEndpoints.findIndex((endpoint) => endpoint.id === stickyEndpointId) : -1;
  const endpoints = stickyIndex > 0
    ? [baseEndpoints[stickyIndex], ...baseEndpoints.filter((_, index) => index !== stickyIndex)]
    : baseEndpoints;
  debugLog(`[PROXY] method=${method} path=${path} healthyEndpoints=${healthyEndpoints.length} availableEndpoints=${availableEndpoints.length} model=${requestInfo.model ?? 'none'} routedEndpoints=${endpoints.length} affinity=${stickyIndex >= 0 ? endpoints[0]?.name : 'new'}`);

  if (requestInfo.model && endpoints.length === 0) {
    releaseConcurrency?.();
    return Response.json({
      error: {
        message: `The model '${requestInfo.model}' is not available in the current token plan`,
        type: 'permission_denied_error',
        code: '7',
      },
    }, { status: 403 });
  }

  if (endpoints.length === 0) {
    releaseConcurrency?.();
    debugLog('[PROXY] No enabled endpoints configured');
    return new Response(JSON.stringify({ error: virtualKey ? `No endpoints available in group: ${virtualKey.endpoint_group}` : 'No enabled endpoints available' }), {
      status: 503, headers: { 'Content-Type': 'application/json' },
    });
  }

  endpoints.forEach((ep, i) => {
    debugLog(`[PROXY] endpoint[${i}] id=${ep.id} name=${ep.name} url=${ep.url} healthy=${ep.healthy}`);
  });

  // 聚合所有健康端点的模型列表（GET /v1/models）
  if (path === 'models' && method === 'GET') {
    debugLog('[PROXY] Aggregating models from all healthy endpoints');
    const results = await Promise.allSettled(
      endpoints.map(async (ep) => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);
        try {
          const res = await fetch(`${ep.url}/models`, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${ep.api_key}` },
            signal: controller.signal,
          });
          clearTimeout(timeoutId);
          if (!res.ok) return [] as { id: string;[k: string]: unknown }[];
          const data = await res.json() as { data?: { id: string;[k: string]: unknown }[] };
          return (data.data ?? []).map(m => ({ ...m }));
        } catch {
          clearTimeout(timeoutId);
          return [] as { id: string;[k: string]: unknown }[];
        }
      })
    );

    const seen = new Map<string, { id: string;[k: string]: unknown }>();
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      for (const m of r.value) {
        if (!seen.has(m.id)) seen.set(m.id, m);
      }
    }
    const upstreamModels = [...seen.values()];
    const planModelSets = await Promise.all(endpoints.map(getEndpointPlanModelIds));
    const allowedByPlan = new Set(planModelSets.flatMap(modelIds => modelIds ?? []));
    const hasPlanModelData = planModelSets.some(modelIds => modelIds !== null);
    const models = upstreamModels.filter(model =>
      (!hasPlanModelData || allowedByPlan.has(model.id)) &&
      (!virtualKey || virtualKey.allowed_models.length === 0 || virtualKey.allowed_models.includes(model.id))
    );
    return new Response(JSON.stringify({ data: models, object: 'list' }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  let lastError: string | undefined;
  let switched = false;
  let attempted = 0;
  let rateLimitedOnly = true;
  const switchChain: string[] = [];
  // 同一域名的端点共享网络链路: 一次网络级失败后不再对同域名端点重复等待
  const failedHosts = new Set<string>();

  for (let attempt = 0; attempt < endpoints.length; attempt++) {
    const endpoint = endpoints[attempt % endpoints.length];
    const endpointHost = hostOf(endpoint.url);
    if (endpointHost && failedHosts.has(endpointHost)) {
      switchChain.push(`${endpoint.name} (同域名已失败,跳过)`);
      continue;
    }
    const cleanPath = path.replace(/^v1\//, '');
    const query = new URL(request.url).search;
    const targetUrl = `${endpoint.url}/${cleanPath}${query}`;

    debugLog(`[PROXY] attempt=${attempt} targetUrl=${targetUrl}`);

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);

      const requestHeaders = new Headers(headers);
      requestHeaders.set('Authorization', `Bearer ${endpoint.api_key}`);

      debugLog(`[PROXY] fetching...`);
      const response = await fetch(targetUrl, {
        method,
        headers: requestHeaders,
        body: upstreamBody,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
      attempted += 1;
      debugLog(`[PROXY] response status=${response.status}`);
      switchChain.push(`${endpoint.name} (${response.status})`);

      if (response.status === 429 || response.status === 500) {
        const errorText = await response.text().catch(() => 'Unknown error');
        if (response.status === 500) {
          rateLimitedOnly = false;
          await markUnhealthy(endpoint.id);
        } else {
          await markRateLimited(endpoint.id);
        }
        lastError = `HTTP ${response.status}: ${errorText}`;
        await safeAddRequestAttempt({ request_id: requestId, endpoint_id: endpoint.id, endpoint_name: endpoint.name, method, path, status: response.status, duration: Date.now() - startTime, success: false, error: lastError, model: requestInfo.model });
        debugLog(`[PROXY] retryable status=${response.status}; switching endpoint`);
        switched = true;
        continue;
      }

      const attemptId = await safeAddRequestAttempt({ request_id: requestId, endpoint_id: endpoint.id, endpoint_name: endpoint.name, method, path, status: response.status, duration: Date.now() - startTime, success: response.status < 400, model: requestInfo.model });

      const duration = Date.now() - startTime;
      await markHealthy(endpoint.id);
      if (affinityKey) rememberAffinity(affinityKey, endpoint.id);

      const baseLog = {
        endpoint_id: endpoint.id,
        request_id: requestId,
        endpoint_name: endpoint.name,
        method,
        path,
        status: response.status,
        duration,
        success: response.status < 400,
        switched,
        error: lastError,
        switch_chain: switchChain.join(' -> '),
        model: requestInfo.model,
        stream: requestInfo.stream,
        client_ip: clientIp,
        user_agent: userAgent,
        referer,
        origin,
        ...captureFields(capturedRequest),
      };

      const responseHeaders = new Headers(response.headers);
      responseHeaders.set('Access-Control-Allow-Origin', '*');
      responseHeaders.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      responseHeaders.set('Access-Control-Allow-Headers', '*');

      if (requestInfo.stream && response.body) {
        const decoder = new TextDecoder();
        let firstByteMs: number | undefined;
        let buffer = '';
        let promptTokens: number | undefined;
        let completionTokens: number | undefined;
        let totalTokens: number | undefined;
        let cachedTokens: number | undefined;
        let reasoningTokens: number | undefined;
        let audioTokens: number | undefined;
        let outputText = '';
        let finalized = false;
        let downstreamCancelled = false;
        let controllerClosed = false;
        let streamIdleTimer: ReturnType<typeof setTimeout> | undefined;
        function clearStreamIdle() {
          if (streamIdleTimer) { clearTimeout(streamIdleTimer); streamIdleTimer = undefined; }
        }
        function armStreamIdle() {
          clearStreamIdle();
          streamIdleTimer = setTimeout(() => {
            debugLog('[PROXY] stream idle timeout, aborting upstream');
            try { controller.abort(); } catch { }
            // 空闲超时=上游卡住, 立即 finalize 释放并发槽并摘除端点(不依赖后续 pull, 避免槽位泄漏)
            void finalize(`SSE stream idle timeout after ${STREAM_IDLE_TIMEOUT}ms`, 504, true);
          }, STREAM_IDLE_TIMEOUT);
        }

        function parseSseLine(line: string) {
          if (!line.startsWith('data:')) return;
          const value = line.slice(5).trim();
          if (!value || value === '[DONE]') return;
          try {
            const event = JSON.parse(value) as Record<string, unknown>;
            const delta = (event.choices as { delta?: { content?: unknown } }[] | undefined)?.[0]?.delta?.content;
            if (typeof delta === 'string') {
              if (outputText.length < MAX_OUTPUT_TEXT) outputText += delta;
            }
            const usage = event.usage as Record<string, unknown> | undefined;
            if (usage) {
              const parsedUsage = readUsage({ usage });
              if (parsedUsage.prompt_tokens !== undefined) promptTokens = parsedUsage.prompt_tokens;
              if (parsedUsage.completion_tokens !== undefined) completionTokens = parsedUsage.completion_tokens;
              if (parsedUsage.total_tokens !== undefined) totalTokens = parsedUsage.total_tokens;
              if (parsedUsage.cached_tokens !== undefined) cachedTokens = parsedUsage.cached_tokens;
              if (parsedUsage.reasoning_tokens !== undefined) reasoningTokens = parsedUsage.reasoning_tokens;
              if (parsedUsage.audio_tokens !== undefined) audioTokens = parsedUsage.audio_tokens;
            }
          } catch {
          }
        }

        async function finalize(error?: string, status = error ? 502 : baseLog.status, failEndpoint = false) {
          if (finalized) return;
          finalized = true;
          clearStreamIdle();
          releaseConcurrency?.();
          const usage = usageWithFallback({
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: totalTokens,
            cached_tokens: cachedTokens,
            reasoning_tokens: reasoningTokens,
            audio_tokens: audioTokens,
          }, promptTextTokens, outputText);
          const completed = {
            ...baseLog,
            status,
            success: !error && baseLog.success,
            duration: Date.now() - startTime,
            error: error ?? baseLog.error,
            first_byte_ms: firstByteMs,
            ...usage,
            credits: estimateCredits(baseLog.model, usage.prompt_tokens, usage.cached_tokens, usage.completion_tokens),
          };
          try {
            await addLog(completed);
          } catch (logError) {
            debugLog(`[PROXY] addLog failed: ${logError instanceof Error ? logError.message : String(logError)}`);
          }
          emitLog({ ...stripCapture(completed), created_at: Math.floor(Date.now() / 1000) });
          if (error && attemptId) {
            try {
              await updateRequestAttempt(attemptId, { status, success: false, error, duration: completed.duration });
            } catch (attemptError) {
              debugLog(`[PROXY] updateRequestAttempt failed: ${attemptError instanceof Error ? attemptError.message : String(attemptError)}`);
            }
          }
          // 流式上游故障(读错误/空闲超时)时摘除端点触发故障转移; 客户端断开(false)不摘除
          if (failEndpoint) {
            try {
              await markUnhealthy(endpoint.id);
              debugLog(`[PROXY] endpoint ${endpoint.name} marked unhealthy (stream failure)`);
            } catch (unhealthyError) {
              debugLog(`[PROXY] markUnhealthy failed: ${unhealthyError instanceof Error ? unhealthyError.message : String(unhealthyError)}`);
            }
          }
        }

        const reader = response.body.getReader();
        armStreamIdle();
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                const finalText = decoder.decode();
                buffer += finalText;
                for (const line of buffer.split('\n')) parseSseLine(line);
                await finalize(downstreamCancelled ? 'SSE stream cancelled: client disconnected' : undefined, downstreamCancelled ? 499 : baseLog.status, false);
                if (!controllerClosed) {
                  controllerClosed = true;
                  controller.close();
                }
                return;
              }
              const text = decoder.decode(value, { stream: true });
              if (firstByteMs === undefined && text.trim()) firstByteMs = Date.now() - startTime;
              buffer += text;
              const lines = buffer.split('\n');
              buffer = lines.pop() ?? '';
              for (const line of lines) parseSseLine(line);
              if (!downstreamCancelled && !controllerClosed) controller.enqueue(value);
              armStreamIdle();
            } catch (error) {
              if (downstreamCancelled) {
                await finalize('SSE stream cancelled: client disconnected', 499, false);
                return;
              }
              await finalize(`SSE stream failed: ${error instanceof Error ? error.message : String(error)}`, 502, true);
              if (!controllerClosed) {
                controllerClosed = true;
                controller.error(error);
              }
            }
          },
          async cancel(reason) {
            downstreamCancelled = true;
            try { controller.abort(); } catch { }
            await finalize(`SSE stream cancelled: ${String(reason ?? 'client disconnected')}`, 499, false);
          },
        });

        return new Response(stream, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
        });
      }

      let usage: ReturnType<typeof readUsage> = {};
      if (response.status < 400 && typeof response.clone === 'function') {
        try {
          usage = readUsage(await response.clone().json());
        } catch {
        }
      }
      const logEntry = { ...baseLog, ...usage, credits: estimateCredits(baseLog.model, usage.prompt_tokens, usage.cached_tokens, usage.completion_tokens) };
      try {
        await addLog(logEntry);
      } catch (logError) {
        debugLog(`[PROXY] addLog failed: ${logError instanceof Error ? logError.message : String(logError)}`);
      }
      emitLog({ ...stripCapture(logEntry), created_at: Math.floor(Date.now() / 1000) });
      releaseConcurrency?.();

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    } catch (error: unknown) {
      attempted += 1;
      rateLimitedOnly = false;
      const errorMessage = describeFetchError(error);
      debugLog(`[PROXY] error: ${errorMessage}`);
      switchChain.push(`${endpoint.name} (network error)`);
      if (endpointHost) failedHosts.add(endpointHost);
      await markUnhealthy(endpoint.id);
      await safeAddRequestAttempt({ request_id: requestId, endpoint_id: endpoint.id, endpoint_name: endpoint.name, method, path, status: 0, duration: Date.now() - startTime, success: false, error: errorMessage, model: requestInfo.model });
      lastError = errorMessage;
      switched = true;
      continue;
    }
  }

  releaseConcurrency?.();
  const allRateLimited = attempted > 0 && rateLimitedOnly;
  const finalStatus = allRateLimited ? 429 : 503;
  const duration = Date.now() - startTime;
  const logEntry = {
    endpoint_id: endpoints[0].id,
    request_id: requestId,
    endpoint_name: endpoints[0].name,
    method,
    path,
    status: finalStatus,
    duration,
    success: false,
    switched,
    error: `All endpoints failed: ${lastError}`,
    switch_chain: switchChain.join(' -> '),
    model: requestInfo.model,
    stream: requestInfo.stream,
    client_ip: clientIp,
    user_agent: userAgent,
    referer,
    origin,
    ...captureFields(capturedRequest),
  };
  try {
    await addLog(logEntry);
  } catch (logError) {
    debugLog(`[PROXY] addLog failed: ${logError instanceof Error ? logError.message : String(logError)}`);
  }
  emitLog({ ...stripCapture(logEntry), created_at: Math.floor(Date.now() / 1000) });

  const finalHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
  if (allRateLimited) finalHeaders['Retry-After'] = '60';
  return new Response(JSON.stringify({ error: allRateLimited ? 'All endpoints rate limited' : 'All endpoints failed' }), {
    status: finalStatus,
    headers: finalHeaders,
  });
}

export function handleCORS(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Max-Age': '86400',
    },
  });
}
