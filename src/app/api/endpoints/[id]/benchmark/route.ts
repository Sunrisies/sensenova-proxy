import { NextRequest, NextResponse } from 'next/server';
import { addLog, getEndpoint } from '@/lib/db';
import { emitLog } from '@/lib/proxy';
import { getEndpointPlanModelIds } from '@/lib/quota';
import { isChatModelAvailable } from '@/lib/model-availability';
import {
  rankBenchmarkResults,
  summarizeBenchmarkModel,
  type BenchmarkModelSummary,
  type BenchmarkRoundResult,
} from '@/lib/benchmark';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const REQUEST_TIMEOUT = Number(process.env.BENCHMARK_REQUEST_TIMEOUT_MS || 30000);
const REQUEST_DELAY_MS = Number(process.env.BENCHMARK_REQUEST_DELAY_MS || 800);
const MAX_RATE_LIMIT_RETRIES = Number(process.env.BENCHMARK_RATE_LIMIT_RETRIES || 2);
const TEST_MESSAGE = 'Hi, reply with one sentence.';

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function failure(status: number | undefined, error: string, started: number, ttfb?: number): BenchmarkRoundResult {
  return { round: 0, success: false, duration_ms: Date.now() - started, ttfb_ms: ttfb, status, error };
}

function usageFields(usage: Record<string, unknown> | undefined) {
  const promptDetails = usage?.prompt_tokens_details as Record<string, unknown> | undefined;
  const completionDetails = usage?.completion_tokens_details as Record<string, unknown> | undefined;
  const numberValue = (direct: unknown, nested: unknown) =>
    typeof direct === 'number' ? direct : typeof nested === 'number' ? nested : undefined;
  return {
    prompt_tokens: numberValue(usage?.prompt_tokens, undefined),
    completion_tokens: numberValue(usage?.completion_tokens, undefined),
    total_tokens: numberValue(usage?.total_tokens, undefined),
    cached_tokens: numberValue(usage?.cached_tokens, promptDetails?.cached_tokens),
    reasoning_tokens: numberValue(usage?.reasoning_tokens, completionDetails?.reasoning_tokens),
    audio_tokens: numberValue(usage?.audio_tokens, promptDetails?.audio_tokens),
  };
}

async function runNonStreamRound(endpoint: { url: string; api_key: string }, model: string): Promise<Omit<BenchmarkRoundResult, 'round'>> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const response = await fetch(`${endpoint.url}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${endpoint.api_key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: TEST_MESSAGE }],
        max_tokens: 512,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return failure(response.status, `HTTP ${response.status}: ${text.slice(0, 300)}`, started);
    }
    const data = await response.json() as {
      choices?: { message?: { content?: string; reasoning_content?: string } }[];
      usage?: Record<string, unknown>;
    };
    const message = data.choices?.[0]?.message;
    const content = message?.content || message?.reasoning_content || '';
    const duration = Date.now() - started;
    return content.trim()
      ? { success: true, duration_ms: duration, status: response.status, ...usageFields(data.usage) }
      : { success: false, duration_ms: duration, status: response.status, error: 'Empty response content', ...usageFields(data.usage) };
  } catch (error) {
    return failure(undefined, error instanceof Error ? error.message : 'Request failed', started);
  } finally {
    clearTimeout(timer);
  }
}

async function runStreamRound(endpoint: { url: string; api_key: string }, model: string): Promise<Omit<BenchmarkRoundResult, 'round'>> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  let ttfb: number | undefined;
  try {
    const response = await fetch(`${endpoint.url}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${endpoint.api_key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: TEST_MESSAGE }],
        max_tokens: 512,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return failure(response.status, `HTTP ${response.status}: ${text.slice(0, 300)}`, started);
    }
    if (!response.body) return failure(response.status, 'Response has no body', started);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let finished = false;
    let usage: Record<string, unknown> | undefined;

    const consume = (line: string) => {
      if (!line.startsWith('data:')) return;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') {
        if (raw === '[DONE]') finished = true;
        return;
      }
      try {
        const event = JSON.parse(raw) as {
          choices?: { delta?: { content?: unknown; reasoning_content?: unknown } }[];
          usage?: Record<string, unknown>;
        };
        if (event.usage) usage = event.usage;
        const delta = event.choices?.[0]?.delta;
        const text = typeof delta?.content === 'string'
          ? delta.content
          : typeof delta?.reasoning_content === 'string'
            ? delta.reasoning_content
            : '';
        if (text) {
          if (ttfb === undefined) ttfb = Date.now() - started;
          content += text;
        }
      } catch {
        // Ignore partial/non-JSON SSE comments.
      }
    };

    while (!finished) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) consume(line);
    }
    buffer += decoder.decode();
    for (const line of buffer.split('\n')) consume(line);

    const duration = Date.now() - started;
    return content.trim()
      ? { success: true, duration_ms: duration, ttfb_ms: ttfb, status: response.status, ...usageFields(usage) }
      : { success: false, duration_ms: duration, ttfb_ms: ttfb, status: response.status, error: 'Empty response content', ...usageFields(usage) };
  } catch (error) {
    return failure(undefined, error instanceof Error ? error.message : 'Request failed', started, ttfb);
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runRoundWithRetry(
  endpoint: { url: string; api_key: string },
  model: string,
  stream: boolean,
): Promise<Omit<BenchmarkRoundResult, 'round'>> {
  let result = stream
    ? await runStreamRound(endpoint, model)
    : await runNonStreamRound(endpoint, model);

  for (let attempt = 0; attempt < MAX_RATE_LIMIT_RETRIES && result.status === 429; attempt += 1) {
    // 429 通常是 RPM/TPM 限流；退避后再试，避免把限流误判成模型不可用。
    await sleep(attempt === 0 ? 2000 : 5000);
    result = stream
      ? await runStreamRound(endpoint, model)
      : await runNonStreamRound(endpoint, model);
  }
  return result;
}

async function listEndpointModels(endpoint: { url: string; api_key: string }): Promise<string[]> {
  const response = await fetch(`${endpoint.url}/models`, {
    headers: { Authorization: `Bearer ${endpoint.api_key}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`读取模型列表失败：HTTP ${response.status}`);
  const payload = await response.json() as { data?: { id?: unknown; name?: unknown }[] } | { id?: unknown; name?: unknown }[];
  const list = Array.isArray(payload) ? payload : payload.data ?? [];
  return list
    .map((model) => (typeof model.id === 'string' ? model.id : typeof model.name === 'string' ? model.name : ''))
    .filter(Boolean);
}

async function saveBenchmarkLog(
  target: { id: string; name: string },
  model: string,
  stream: boolean,
  detail: BenchmarkRoundResult,
) {
  const log = {
    endpoint_id: target.id,
    endpoint_name: target.name,
    method: 'POST',
    path: 'benchmark',
    status: detail.status ?? 0,
    duration: Math.max(0, Math.round(detail.duration_ms)),
    success: detail.success,
    switched: false,
    error: detail.error?.slice(0, 2000),
    model,
    stream,
    first_byte_ms: detail.ttfb_ms,
    prompt_tokens: detail.prompt_tokens,
    completion_tokens: detail.completion_tokens,
    total_tokens: detail.total_tokens,
    cached_tokens: detail.cached_tokens,
    reasoning_tokens: detail.reasoning_tokens,
    audio_tokens: detail.audio_tokens,
    is_test: true,
  };
  try {
    await addLog(log as Parameters<typeof addLog>[0]);
    emitLog({ ...log, created_at: Math.floor(Date.now() / 1000) });
  } catch (error) {
    console.warn('[BENCHMARK] write log failed:', error);
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const endpoint = await getEndpoint(id);
  if (!endpoint) return NextResponse.json({ error: `Endpoint not found: ${id}` }, { status: 404 });
  const target = endpoint;

  const body = await request.json().catch(() => ({})) as {
    models?: unknown;
    rounds?: unknown;
    concurrency?: unknown;
    stream?: unknown;
  };
  const rounds = clampInt(body.rounds, 1, 1, 5);
  const concurrency = clampInt(body.concurrency, 1, 1, 5);
  const stream = body.stream === true;
  const accept = request.headers.get('accept') ?? '';
  const wantsStream = accept.includes('application/x-ndjson') || request.nextUrl.searchParams.get('stream') === '1';

  let models: string[];
  if (Array.isArray(body.models)) {
    models = body.models
      .filter((model): model is string => typeof model === 'string' && model.trim().length > 0)
      .map((model) => model.trim());
  } else {
    try {
      models = await listEndpointModels(target);
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : '读取模型列表失败' },
        { status: 502 },
      );
    }
  }

  const planModelIds = await getEndpointPlanModelIds(target);
  const unfilteredModels = [...new Set(models)].filter((model) => isChatModelAvailable(model));
  // 配额池过滤只作为“优先范围”；如果过滤后为空，回退到端点实际模型，
  // 否则会出现“单模型能测、一键却提示没有模型”的情况。
  const filteredModels = planModelIds
    ? unfilteredModels.filter((model) => planModelIds.includes(model))
    : unfilteredModels;
  models = (filteredModels.length > 0 ? filteredModels : unfilteredModels).slice(0, 50);

  if (models.length === 0) {
    return NextResponse.json(
      { error: '没有可测试的模型：模型列表为空，或都不可用' },
      { status: 400 },
    );
  }

  const details = new Map<string, BenchmarkRoundResult[]>(models.map((model) => [model, []]));
  let cursor = 0;
  let completed = 0;
  let nextRequestAt = 0;

  async function waitForRequestSlot() {
    const now = Date.now();
    const wait = Math.max(0, nextRequestAt - now);
    nextRequestAt = Math.max(now, nextRequestAt) + REQUEST_DELAY_MS;
    if (wait > 0) await sleep(wait);
  }

  async function runAll(
    onRound?: (event: { model: string; round: number; total_rounds: number; success: boolean; duration_ms: number; ttfb_ms?: number }) => void,
    onModel?: (event: { model: BenchmarkModelSummary; completed: number; total: number }) => void,
  ) {
    cursor = 0;
    completed = 0;
    async function worker() {
      while (true) {
        const index = cursor++;
        if (index >= models.length) return;
        const model = models[index];
        const modelDetails = details.get(model)!;
        for (let round = 1; round <= rounds; round += 1) {
          await waitForRequestSlot();
          const result = await runRoundWithRetry(target, model, stream);
          const detail = { ...result, round };
          modelDetails.push(detail);
          await saveBenchmarkLog(target, model, stream, detail);
          onRound?.({
            model,
            round,
            total_rounds: rounds,
            success: detail.success,
            duration_ms: detail.duration_ms,
            ttfb_ms: detail.ttfb_ms,
          });
        }
        completed += 1;
        onModel?.({
          model: summarizeBenchmarkModel(model, modelDetails),
          completed,
          total: models.length,
        });
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(concurrency, models.length) }, () => worker()),
    );
  }

  console.log(`[BENCHMARK] endpoint=${target.name} models=${models.length} rounds=${rounds} concurrency=${concurrency} stream=${stream} compat=${!wantsStream}`);

  if (!wantsStream) {
    await runAll();
    const results = rankBenchmarkResults(
      models.map((model) => summarizeBenchmarkModel(model, details.get(model) ?? [])),
    );
    const failed = results.filter((result) => result.success_rate < 1).length;
    console.log(`[BENCHMARK] done endpoint=${target.name} models=${models.length} failed=${failed}`);
    return NextResponse.json({
      endpoint_id: target.id,
      endpoint_name: target.name,
      rounds,
      concurrency,
      stream,
      model_count: models.length,
      models: results,
    });
  }

  const encoder = new TextEncoder();
  const startedAt = Date.now();
  let cancelled = false;

  const streamResponse = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: unknown) => {
        if (cancelled) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          cancelled = true;
        }
      };

      send({
        type: 'start',
        endpoint_id: target.id,
        endpoint_name: target.name,
        rounds,
        concurrency,
        stream,
        total: models.length,
      });

      try {
        await runAll(
          (event) => send({ type: 'round', ...event }),
          (event) => send({ type: 'model', ...event }),
        );
        if (cancelled) return;
        const results = rankBenchmarkResults(
          models.map((model) => summarizeBenchmarkModel(model, details.get(model) ?? [])),
        );
        const failed = results.filter((result) => result.success_rate < 1).length;
        console.log(`[BENCHMARK] done endpoint=${target.name} models=${models.length} failed=${failed}`);
        send({
          type: 'done',
          endpoint_id: target.id,
          endpoint_name: target.name,
          rounds,
          concurrency,
          stream,
          model_count: models.length,
          models: results,
          elapsed_ms: Date.now() - startedAt,
        });
      } catch (error) {
        send({ type: 'error', error: error instanceof Error ? error.message : '基准测试失败' });
      } finally {
        try {
          controller.close();
        } catch {
          // Client already closed the stream.
        }
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  return new Response(streamResponse, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
