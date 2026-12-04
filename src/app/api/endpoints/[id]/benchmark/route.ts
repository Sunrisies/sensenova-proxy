import { NextRequest, NextResponse } from 'next/server';
import { getEndpoint } from '@/lib/db';
import { getEndpointPlanModelIds } from '@/lib/quota';
import {
  rankBenchmarkResults,
  summarizeBenchmarkModel,
  type BenchmarkRoundResult,
} from '@/lib/benchmark';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const REQUEST_TIMEOUT = Number(process.env.BENCHMARK_REQUEST_TIMEOUT_MS || 20000);
const TEST_MESSAGE = 'Reply with exactly: ok';
const SKIP_MODELS = new Set(['sensenova-6.7-flash-lite']);

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function failure(status: number | undefined, error: string, started: number, ttfb?: number): BenchmarkRoundResult {
  return { round: 0, success: false, duration_ms: Date.now() - started, ttfb_ms: ttfb, status, error };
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
        max_tokens: 16,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return failure(response.status, `HTTP ${response.status}: ${text.slice(0, 300)}`, started);
    }
    const data = await response.json() as { choices?: { message?: { content?: string } }[] };
    const content = data.choices?.[0]?.message?.content ?? '';
    const duration = Date.now() - started;
    return content.trim()
      ? { success: true, duration_ms: duration, status: response.status }
      : { success: false, duration_ms: duration, status: response.status, error: 'Empty response content' };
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
        max_tokens: 16,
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

    const consume = (line: string) => {
      if (!line.startsWith('data:')) return;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') {
        if (raw === '[DONE]') finished = true;
        return;
      }
      try {
        const event = JSON.parse(raw) as { choices?: { delta?: { content?: unknown } }[] };
        const delta = event.choices?.[0]?.delta?.content;
        if (typeof delta === 'string') {
          if (ttfb === undefined) ttfb = Date.now() - started;
          content += delta;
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
      ? { success: true, duration_ms: duration, ttfb_ms: ttfb, status: response.status }
      : { success: false, duration_ms: duration, ttfb_ms: ttfb, status: response.status, error: 'Empty response content' };
  } catch (error) {
    return failure(undefined, error instanceof Error ? error.message : 'Request failed', started, ttfb);
  } finally {
    clearTimeout(timer);
  }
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
  const concurrency = clampInt(body.concurrency, 3, 1, 5);
  const stream = body.stream === true;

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
  models = [...new Set(models)].filter((model) => !SKIP_MODELS.has(model));
  if (planModelIds) models = models.filter((model) => planModelIds.includes(model));
  models = models.slice(0, 50);

  if (models.length === 0) {
    return NextResponse.json(
      { error: '没有可测试的模型：模型列表为空，或都被配额池/跳过列表过滤' },
      { status: 400 },
    );
  }

  const encoder = new TextEncoder();
  const startedAt = Date.now();
  let cancelled = false;

  const streamResponse = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: unknown) => {
        if (cancelled) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}
`));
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

      const details = new Map<string, BenchmarkRoundResult[]>(models.map((model) => [model, []]));
      let cursor = 0;
      let completed = 0;

      async function worker() {
        while (true) {
          const index = cursor++;
          if (index >= models.length || cancelled) return;
          const model = models[index];
          const modelDetails = details.get(model)!;
          for (let round = 1; round <= rounds; round += 1) {
            if (cancelled) return;
            const result = stream
              ? await runStreamRound(target, model)
              : await runNonStreamRound(target, model);
            const detail = { ...result, round };
            modelDetails.push(detail);
            send({
              type: 'round',
              model,
              round,
              total_rounds: rounds,
              success: detail.success,
              duration_ms: detail.duration_ms,
              ttfb_ms: detail.ttfb_ms,
            });
          }
          if (cancelled) return;
          completed += 1;
          send({
            type: 'model',
            model: summarizeBenchmarkModel(model, modelDetails),
            completed,
            total: models.length,
          });
        }
      }

      try {
        await Promise.all(
          Array.from({ length: Math.min(concurrency, models.length) }, () => worker()),
        );
        if (cancelled) return;
        const results = rankBenchmarkResults(
          models.map((model) => summarizeBenchmarkModel(model, details.get(model) ?? [])),
        );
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
