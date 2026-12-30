"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Check, Copy, ScrollText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationButton,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";

interface LogEntry {
  id: string;
  endpoint_id: string;
  endpoint_name: string;
  proxy_key_name?: string;
  endpoint_group?: string;
  method: string;
  path: string;
  status: number;
  duration: number;
  success: boolean;
  switched: boolean;
  error?: string;
  model?: string;
  stream?: boolean;
  client_ip?: string;
  user_agent?: string;
  referer?: string;
  origin?: string;
  first_byte_ms?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  reasoning_tokens?: number;
  audio_tokens?: number;
  token_estimated?: boolean;
  credits?: number;
  switch_chain?: string;
  created_at: number;
  attempts?: { endpoint_name: string; status: number; success: boolean; error?: string }[];
  is_test?: boolean;
  has_request_body?: boolean;
}

interface RequestBodyDetail {
  request_body: string;
  request_bytes?: number;
  request_truncated: boolean;
  limit_bytes?: number;
}

interface LogsResponse {
  logs: LogEntry[];
  total: number;
  page: number;
  pageSize: number;
}

export default function LogsPage() {
  return (
    <Suspense fallback={<div className="text-center py-8 text-muted-foreground">加载中...</div>}>
      <LogsView />
    </Suspense>
  );
}

function LogsView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [connected, setConnected] = useState(false);
  const [total, setTotal] = useState(0);
  const [captureEnabled, setCaptureEnabled] = useState<boolean | null>(null);
  const [captureSource, setCaptureSource] = useState<"env" | "app_meta" | null>(null);
  const [captureSaving, setCaptureSaving] = useState(false);
  const pageSize = 20;

  // 页码由 URL 驱动，刷新/分享后保留
  const rawPage = Number(searchParams.get("page"));
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  function setPage(target: number) {
    router.replace(`/logs?page=${target}`, { scroll: false });
  }

  async function fetchLogs(targetPage: number) {
    try {
      const res = await fetch(`/api/logs?page=${targetPage}&pageSize=${pageSize}`);
      const data: LogsResponse = await res.json();
      setLogs(data.logs);
      setTotal(data.total);
      if (data.page !== targetPage) {
        router.replace(`/logs?page=${data.page}`, { scroll: false });
      }
    } catch {
      console.error("Failed to fetch logs");
    }
  }

  const pageRef = useRef(page);
  useEffect(() => {
    pageRef.current = page;
  }, [page]);

  useEffect(() => {
    fetch("/api/settings/capture")
      .then((res) => res.json())
      .then((data) => {
        setCaptureEnabled(Boolean(data.enabled));
        setCaptureSource(data.source === "env" ? "env" : "app_meta");
      })
      .catch(() => setCaptureEnabled(null));
  }, []);

  async function toggleCapture(enabled: boolean) {
    setCaptureSaving(true);
    try {
      const res = await fetch("/api/settings/capture", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "保存失败");
      setCaptureEnabled(Boolean(data.enabled));
      setCaptureSource(data.source === "env" ? "env" : "app_meta");
      toast.success(enabled ? "已开启请求正文采集" : "已关闭请求正文采集");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存失败");
    } finally {
      setCaptureSaving(false);
    }
  }

  // 页码变化时拉取对应页数据
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchLogs(page);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);

  // SSE 连接只建立一次，不随翻页重建
  useEffect(() => {
    const eventSource = new EventSource("/api/logs/stream");

    eventSource.onopen = () => setConnected(true);
    eventSource.onerror = () => setConnected(false);

    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === "connected") return;
        // 只有停留在第一页时才实时插入新日志
        if (pageRef.current === 1) {
          setLogs((prev) => [data, ...prev.filter((log) => log.id !== data.id)].slice(0, pageSize));
          setTotal((value) => value + 1);
        }
      } catch {
        // Ignore parse errors
      }
    };

    return () => {
      eventSource.close();
      setConnected(false);
    };
  }, []);

  return (
    <div className="space-y-4">
      <PageHeader
        icon={<ScrollText className="size-[18px]" />}
        title="实时日志"
        description="实时查看代理请求、故障切换链路与错误详情"
        actions={
          <div className="flex flex-wrap items-center gap-2 sm:gap-4">
            <label
              className="flex items-center gap-2 text-xs text-muted-foreground"
              title={
                captureSource === "env"
                  ? "由环境变量 LOG_CAPTURE_BODY 控制"
                  : "开启后会保存请求正文，可能包含用户数据；默认关闭"
              }
            >
              <Switch
                checked={captureEnabled ?? false}
                disabled={captureEnabled === null || captureSaving || captureSource === "env"}
                onCheckedChange={toggleCapture}
                aria-label="采集请求正文"
              />
              采集请求正文
            </label>
            <Badge variant="outline" className={connected ? "border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300"}>
              {connected ? "已连接" : "未连接"}
            </Badge>
            <span className="text-sm text-muted-foreground">共 {total} 条，最新在前</span>
          </div>
        }
      />

      <Card className="shadow-sm">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <ScrollText className="h-4 w-4 text-muted-foreground" />
            请求日志
          </CardTitle>
        </CardHeader>
        <CardContent className="px-2">
          {logs.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground">
              暂无日志，等待请求...
            </div>
          ) : (
            <div className="max-h-[calc(100vh-19rem)] min-h-40 overflow-y-auto">
              <Table>
                <TableHeader className="sticky top-0 z-10 bg-card shadow-[0_1px_0_0_var(--border)]">
                  <TableRow>
                    <TableHead className="px-2">状态</TableHead>
                    <TableHead className="px-2">模型</TableHead>
                    <TableHead className="hidden px-2 2xl:table-cell">入站</TableHead>
                    <TableHead className="px-2">端点</TableHead>
                    <TableHead className="px-2">调用者</TableHead>
                    <TableHead className="px-2">类型</TableHead>
                    <TableHead className="px-2">正文</TableHead>
                    <TableHead className="px-2">Token</TableHead>
                    <TableHead className="px-2">积分</TableHead>
                    <TableHead className="px-2">延迟</TableHead>
                    <TableHead className="px-2 text-right">时间</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {logs.map((log) => (
                    <LogRow key={log.id} log={log} />
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
      <div className="grid items-center gap-3 sm:grid-cols-[1fr_auto_1fr]">
        <span className="text-sm text-muted-foreground text-center sm:text-left">第 {page} / {totalPages} 页</span>
        <LogPagination page={page} totalPages={totalPages} onPageChange={setPage} />
        <span className="hidden sm:block" />
      </div>
    </div>
  );
}

function formatTime(ts: number) {
  return new Date(ts * 1000).toLocaleString("zh-CN", { hour12: false });
}

function formatTimeShort(ts: number) {
  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function shortenIp(ip?: string) {
  if (!ip) return "未知";
  const mapped = ip.replace(/^::ffff:/i, "");
  if (!mapped.includes(":")) return mapped;
  const parts = mapped.split(":");
  if (parts.length < 5) return mapped;
  return `${parts[0] || "::"}:…:${parts[parts.length - 1]}`;
}

function shortenUa(ua?: string) {
  if (!ua) return "";
  const value = ua.trim();
  const rules: Array<[RegExp, (m: RegExpMatchArray) => string]> = [
    [/^curl\/([\d.]+)/i, m => `curl/${m[1]}`],
    [/^python-requests\/([\d.]+)/i, m => `requests/${m[1]}`],
    [/^httpx\/([\d.]+)/i, m => `httpx/${m[1]}`],
    [/^aiohttp\/([\d.]+)/i, m => `aiohttp/${m[1]}`],
    [/^OpenAI\/Python\/([\d.]+)/i, m => `OpenAI-Py/${m[1]}`],
    [/^openai-node\/([\d.]+)/i, m => `openai-js/${m[1]}`],
    [/okhttp\/([\d.]+)/i, m => `okhttp/${m[1]}`],
    [/^node-fetch\/([\d.]+)/i, m => `node-fetch/${m[1]}`],
    [/(?:Edg|Edge)\/([\d.]+)/i, m => `Edge ${m[1].split(".")[0]}`],
    [/Chrome\/([\d.]+)/i, m => `Chrome ${m[1].split(".")[0]}`],
    [/Firefox\/([\d.]+)/i, m => `Firefox ${m[1].split(".")[0]}`],
    [/Version\/([\d.]+).*Safari/i, m => `Safari ${m[1].split(".")[0]}`],
    [/^Go-http-client\/([\d.]+)/i, m => `Go/${m[1]}`],
  ];
  for (const [pattern, format] of rules) {
    const match = value.match(pattern);
    if (match) return format(match);
  }
  const head = value.split(/[ (]/)[0];
  return head.length > 24 ? `${head.slice(0, 23)}…` : head || "未知";
}

function formatCompactNumber(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(value);
}

function formatTokensShort(log: LogEntry) {
  if (log.total_tokens == null) return "-";
  const parts = [
    `入${log.prompt_tokens != null ? formatCompactNumber(log.prompt_tokens) : "-"}`,
    `出${log.completion_tokens != null ? formatCompactNumber(log.completion_tokens) : "-"}`,
  ];
  if (log.cached_tokens) parts.push(`缓${formatCompactNumber(log.cached_tokens)}`);
  if (log.reasoning_tokens) parts.push(`推${formatCompactNumber(log.reasoning_tokens)}`);
  if (log.audio_tokens) parts.push(`音${formatCompactNumber(log.audio_tokens)}`);
  return `${log.token_estimated ? "≈" : ""}${formatCompactNumber(log.total_tokens)}（${parts.join(" ")}）`;
}

function formatLatencyShort(log: LogEntry) {
  const total = `${(log.duration / 1000).toFixed(2)}s`;
  if (log.first_byte_ms == null) return total;
  return `${(log.first_byte_ms / 1000).toFixed(2)} / ${total}`;
}

function formatCredits(log: LogEntry) {
  if (log.credits == null) return "-";
  if (log.credits >= 100) return log.credits.toFixed(1);
  if (log.credits >= 1) return log.credits.toFixed(2);
  return log.credits.toFixed(3);
}

function shortenPath(path: string) {
  return path.replace(/^\/v1\//, "/");
}

function callerTitle(log: LogEntry) {
  return [
    `IP: ${log.client_ip || "未知"}`,
    log.user_agent ? `UA: ${log.user_agent}` : "",
    log.referer ? `Referer: ${log.referer}` : "",
    log.origin ? `Origin: ${log.origin}` : "",
  ].filter(Boolean).join("\n");
}

function StatusPill({ status, success }: { status: number; success: boolean }) {
  if (!status) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-rose-50 dark:bg-rose-500/10 px-1.5 py-0.5 text-[11px] font-medium text-rose-600 dark:text-rose-400 ring-1 ring-rose-200 dark:ring-rose-500/30">
        <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
        错误
      </span>
    );
  }
  const tone = success
    ? "bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-emerald-200 dark:ring-emerald-500/30"
    : status >= 500
      ? "bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 ring-rose-200 dark:ring-rose-500/30"
      : status >= 400
        ? "bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-300 ring-amber-200 dark:ring-amber-500/30"
        : "bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-emerald-200 dark:ring-emerald-500/30";
  return (
    <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ring-1 ${tone}`}>
      {status}
    </span>
  );
}

function formatTokens(log: LogEntry) {
  if (log.total_tokens == null) return "-";
  const details = [`入 ${log.prompt_tokens?.toLocaleString() ?? "-"}`];
  if (log.cached_tokens != null) details.push(`缓存 ${log.cached_tokens.toLocaleString()}`);
  if (log.reasoning_tokens != null) details.push(`推理 ${log.reasoning_tokens.toLocaleString()}`);
  if (log.audio_tokens != null) details.push(`音频 ${log.audio_tokens.toLocaleString()}`);
  details.push(`出 ${log.completion_tokens?.toLocaleString() ?? "-"}`);
  return `${log.total_tokens.toLocaleString()}（${details.join(" / ")}）${log.token_estimated ? " · 估算" : ""}`;
}

function formatLatency(log: LogEntry) {
  const total = `${(log.duration / 1000).toFixed(2)}s`;
  if (log.first_byte_ms == null) return total;
  return `首字 ${(log.first_byte_ms / 1000).toFixed(2)}s / 总 ${total}`;
}

function cacheHitRate(log: LogEntry): number | null {
  if (log.cached_tokens == null || log.prompt_tokens == null || log.prompt_tokens <= 0) return null;
  return log.cached_tokens / log.prompt_tokens;
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function formatBytes(value?: number) {
  if (value == null) return "-";
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(value % (1024 * 1024) === 0 ? 0 : 1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}

function LogRow({ log }: { log: LogEntry }) {
  const [bodyOpen, setBodyOpen] = useState(false);
  const [body, setBody] = useState<RequestBodyDetail | null>(null);
  const [bodyLoading, setBodyLoading] = useState(false);
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const hasDetail = Boolean(log.error || (log.attempts && log.attempts.length > 1));
  const hitRate = cacheHitRate(log);

  async function openBody() {
    setBodyOpen(true);
    if (body || bodyLoading) return;
    setBodyLoading(true);
    setBodyError(null);
    try {
      const res = await fetch(`/api/logs/${log.id}/body`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "读取正文失败");
      setBody(data as RequestBodyDetail);
    } catch (error) {
      setBodyError(error instanceof Error ? error.message : "读取正文失败");
    } finally {
      setBodyLoading(false);
    }
  }

  async function copyBody() {
    if (!body) return;
    try {
      await navigator.clipboard.writeText(body.request_body);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
      toast.success("已复制请求正文");
    } catch {
      toast.error("复制失败");
    }
  }

  return (
    <>
      <TableRow>
        <TableCell className="px-2">
          <StatusPill status={log.status} success={log.success} />
        </TableCell>
        <TableCell className="px-2 font-mono font-medium">{log.model || "未知模型"}</TableCell>
        <TableCell className="hidden px-2 2xl:table-cell" title={`${log.method} ${log.path}`}>
          <code className="text-xs">{log.method} {shortenPath(log.path)}</code>
        </TableCell>
        <TableCell className="px-2">
          <div className="max-w-[130px] truncate" title={log.endpoint_name}>{log.endpoint_name}</div>
          {(log.proxy_key_name || log.endpoint_group) && (
            <div
              className="max-w-[130px] truncate text-xs text-muted-foreground"
              title={[log.proxy_key_name && `Key: ${log.proxy_key_name}`, log.endpoint_group && `组: ${log.endpoint_group}`].filter(Boolean).join(" · ")}
            >
              {log.proxy_key_name && <span>Key: {log.proxy_key_name}</span>}
              {log.proxy_key_name && log.endpoint_group && " · "}
              {log.endpoint_group && <span>组: {log.endpoint_group}</span>}
            </div>
          )}
          {log.switched && log.switch_chain && (
            <div className="max-w-[130px] truncate text-xs text-muted-foreground" title={log.switch_chain}>链路: {log.switch_chain}</div>
          )}
        </TableCell>
        <TableCell className="px-2 text-muted-foreground" title={callerTitle(log)}>
          <div>{shortenIp(log.client_ip)}</div>
          {log.user_agent && <div className="max-w-[110px] truncate text-[11px] text-muted-foreground/80">{shortenUa(log.user_agent)}</div>}
        </TableCell>
        <TableCell className="px-2">
          <div className="flex items-center gap-1">
            <Badge variant="outline">{log.stream ? "流式" : "非流式"}</Badge>
            {log.switched && <Badge variant="outline" className="text-orange-500">已切换</Badge>}
            {log.is_test && <Badge variant="outline" className="border-sky-200 dark:border-sky-500/30 text-sky-600 dark:text-sky-400">测试</Badge>}
          </div>
        </TableCell>
        <TableCell className="px-2">
          {log.has_request_body ? (
            <button
              type="button"
              onClick={openBody}
              className="inline-flex items-center gap-1 text-xs text-sky-600 hover:underline dark:text-sky-400"
            >
              查看正文
            </button>
          ) : (
            <span className="text-xs text-muted-foreground">-</span>
          )}
        </TableCell>
        <TableCell className="px-2 text-muted-foreground" title={formatTokens(log)}>
          <div>{formatTokensShort(log)}</div>
          {hitRate != null && (
            <div className="text-[11px] text-sky-600 dark:text-sky-400" title="cached_tokens / prompt_tokens">
              命中 {formatPercent(hitRate)}
            </div>
          )}
        </TableCell>
        <TableCell className="px-2 tabular-nums text-muted-foreground" title={log.credits != null ? `${log.credits} 积分` : undefined}>{formatCredits(log)}</TableCell>
        <TableCell className="px-2 text-muted-foreground" title={formatLatency(log)}>{formatLatencyShort(log)}</TableCell>
        <TableCell className="px-2 text-right text-muted-foreground" title={formatTime(log.created_at)}>{formatTimeShort(log.created_at)}</TableCell>
      </TableRow>
      {hasDetail && (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={11} className="whitespace-normal pt-0 text-xs">
            {log.error && (
              <div className="text-destructive" title={log.error}>{log.error}</div>
            )}
            {log.attempts && log.attempts.length > 1 && (
              <div className="text-muted-foreground">
                尝试明细：{log.attempts.map((attempt, index) => (
                  <span key={`${attempt.endpoint_name}-${index}`} className={attempt.success ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"}>
                    {index > 0 ? " → " : ""}{attempt.endpoint_name} ({attempt.status || "网络错误"})
                  </span>
                ))}
              </div>
            )}
          </TableCell>
        </TableRow>
      )}
      <Dialog
        open={bodyOpen}
        onOpenChange={(open) => {
          setBodyOpen(open);
          if (!open) setCopied(false);
        }}
      >
        <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
          <DialogHeader className="shrink-0 border-b border-border px-5 py-4">
            <div className="flex flex-wrap items-start justify-between gap-3 pr-8">
              <div className="min-w-0">
                <DialogTitle className="text-base">请求正文</DialogTitle>
                <DialogDescription className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                  {log.model && (
                    <Badge variant="outline" className="font-mono text-[11px]">
                      {log.model}
                    </Badge>
                  )}
                  {body?.request_bytes != null && <span>{formatBytes(body.request_bytes)}</span>}
                  {body?.request_truncated && (
                    <Badge variant="outline" className="border-amber-300 text-amber-700 dark:border-amber-500/30 dark:text-amber-300">
                      已截断 · 上限 {formatBytes(body.limit_bytes ?? 4 * 1024 * 1024)}
                    </Badge>
                  )}
                </DialogDescription>
              </div>
              <Button size="sm" variant="outline" onClick={copyBody} disabled={!body}>
                {copied ? <Check className="text-emerald-600 dark:text-emerald-400" /> : <Copy />}
                {copied ? "已复制" : "复制正文"}
              </Button>
            </div>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-auto bg-muted/30 p-4">
            {bodyLoading && (
              <div className="space-y-3" aria-live="polite">
                <div className="h-4 w-1/3 animate-pulse rounded bg-muted" />
                <div className="h-48 w-full animate-pulse rounded-lg bg-muted" />
              </div>
            )}
            {bodyError && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
                {bodyError}
              </div>
            )}
            {body && (
              <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5 text-foreground">
                {body.request_body}
              </pre>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** 生成页码序列，如 [1, '…', 4, 5, 6, '…', 20] */
function getPageItems(current: number, total: number): (number | "ellipsis")[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);

  const pages = new Set<number>([1, total, current - 1, current, current + 1]);
  const sorted = [...pages].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);

  const items: (number | "ellipsis")[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) items.push("ellipsis");
    items.push(sorted[i]);
  }
  return items;
}

function LogPagination({
  page,
  totalPages,
  onPageChange,
}: {
  page: number;
  totalPages: number;
  onPageChange: (page: number) => void;
}) {
  const items = getPageItems(page, totalPages);

  return (
    <Pagination className="mx-auto">
      <PaginationContent>
        <PaginationItem>
          <PaginationPrevious
            disabled={page <= 1}
            onClick={() => onPageChange(page - 1)}
          />
        </PaginationItem>
        {items.map((item, index) =>
          item === "ellipsis" ? (
            <PaginationItem key={`ellipsis-${index}`}>
              <PaginationEllipsis />
            </PaginationItem>
          ) : (
            <PaginationItem key={item}>
              <PaginationButton
                isActive={item === page}
                onClick={() => onPageChange(item)}
              >
                {item}
              </PaginationButton>
            </PaginationItem>
          )
        )}
        <PaginationItem>
          <PaginationNext
            disabled={page >= totalPages}
            onClick={() => onPageChange(page + 1)}
          />
        </PaginationItem>
      </PaginationContent>
    </Pagination>
  );
}
