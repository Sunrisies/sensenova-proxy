"use client";

import { useEffect, useMemo, useState } from "react";
import { ChartColumnBig } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getKnownCreditRates, type CreditRates } from "@/lib/credits";

interface ModelStats {
  model: string;
  requests: number;
  successful_requests: number;
  failed_requests: number;
  prompt_tokens: number | null;
  cached_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  credits: number | null;
  cache_hit_rate: number | null;
}
interface StatsResponse {
  endpoints: { id: string; name: string; api_key: string }[];
  models: string[];
  stats: {
    total_requests: number;
    successful_requests: number;
    failed_requests: number;
    prompt_tokens: number | null;
    cached_tokens: number | null;
    completion_tokens: number | null;
    total_tokens: number | null;
    credits: number | null;
    cache_hit_rate: number | null;
    by_model: ModelStats[];
  };
}

const ranges: [string, string][] = [
  ["24h", "最近 24 小时"],
  ["today", "今天"],
  ["7d", "最近 7 天"],
  ["30d", "最近 30 天"],
  ["all", "全部历史"],
];

function number(value: number): string { return new Intl.NumberFormat("zh-CN").format(value || 0); }
function displayToken(value: number | null, compact: boolean): string { return value === null ? "不可用" : compact ? compactNumber(value) : number(value); }
function formatRate(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "-" : `${(value * 100).toFixed(1)}%`;
}

function compactNumber(value: number): string {
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2).replace(/\.00$/, "")}B`;
  if (absolute >= 1_000_000) return `${(value / 1_000_000).toFixed(2).replace(/\.00$/, "")}M`;
  if (absolute >= 1_000) return `${(value / 1_000).toFixed(2).replace(/\.00$/, "")}K`;
  return number(value);
}

function formatCredits(value: number | null, compact: boolean): string {
  if (value === null) return "不可用";
  if (!compact) return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(value);
  return Math.abs(value) >= 1_000 ? compactNumber(value) : new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 }).format(value);
}

function formatTokensPerCredit(tokens: number | null, credits: number | null): string {
  if (tokens == null || credits == null || credits <= 0) return "-";
  return compactNumber(Math.round(tokens / credits));
}

const TONE_CLASSES: Record<"slate" | "emerald" | "rose" | "indigo" | "sky" | "amber", { text: string; dot: string }> = {
  slate: { text: "text-foreground", dot: "bg-muted-foreground" },
  emerald: { text: "text-emerald-600 dark:text-emerald-400", dot: "bg-emerald-500" },
  rose: { text: "text-rose-600 dark:text-rose-400", dot: "bg-rose-500" },
  indigo: { text: "text-primary", dot: "bg-indigo-500" },
  sky: { text: "text-sky-600 dark:text-sky-400", dot: "bg-sky-500" },
  amber: { text: "text-amber-600 dark:text-amber-400", dot: "bg-amber-500" },
};

export default function StatsPage() {
  const [range, setRange] = useState("24h");
  const [endpointId, setEndpointId] = useState("all");
  const [model, setModel] = useState("all");
  const [compact, setCompact] = useState(true);
  const [data, setData] = useState<StatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [creditRates, setCreditRates] = useState<Record<string, CreditRates>>(() => getKnownCreditRates());
  const formatNumber = (value: number) => compact ? compactNumber(value) : number(value);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/rates")
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (cancelled || !payload?.rates) return;
        const calibrated: Record<string, CreditRates> = {};
        for (const [name, info] of Object.entries(payload.rates as Record<string, CreditRates & { calibrated?: boolean }>)) {
          if (info?.calibrated) calibrated[name] = { input: info.input, cacheRead: info.cacheRead, output: info.output };
        }
        if (Object.keys(calibrated).length > 0) setCreditRates(calibrated);
      })
      .catch(() => { /* 保留内置费率 */ });
    return () => { cancelled = true; };
  }, []);

  const rangeItems = useMemo(() => Object.fromEntries(ranges), []);
  const endpointItems = useMemo(() => {
    const items: Record<string, string> = { all: "全部端点 Key" };
    (data?.endpoints ?? []).forEach((e) => { items[e.id] = `${e.name} · ${e.api_key}`; });
    return items;
  }, [data?.endpoints]);
  const modelItems = useMemo(() => {
    const items: Record<string, string> = { all: "全部模型" };
    (data?.models ?? []).forEach((m) => { items[m] = m; });
    return items;
  }, [data?.models]);

  useEffect(() => {
    const query = new URLSearchParams({ range });
    if (endpointId !== "all") query.set("endpoint_id", endpointId);
    if (model !== "all") query.set("model", model);
    const serialized = query.toString();

    // 首次请求切换筛选时整页提示加载；定时轮询静默刷新，避免闪屏
    const run = (showLoading: boolean) => {
      if (showLoading) setLoading(true);
      fetch(`/api/stats?${serialized}`)
        .then(async (response) => {
          if (!response.ok) throw new Error("统计数据获取失败");
          setData(await response.json());
        })
        .catch(() => { /* 保留上一次数据，等下一轮轮询重试 */ })
        .finally(() => { if (showLoading) setLoading(false); });
    };

    const initialTimer = setTimeout(() => run(true), 0);
    // 与首页一致：每 60 秒按当前筛选条件自动刷新一次
    const interval = setInterval(() => run(false), 60000);

    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
    };
  }, [range, endpointId, model]);

  return (
    <div className="flex h-[calc(100vh-5.5rem)] min-h-0 flex-col gap-3 overflow-hidden">
      <div className="shrink-0">
        <PageHeader
          icon={<ChartColumnBig className="size-[18px]" />}
          title="用量统计"
          description="按时间、Key、模型查看调用、成功率、Token 与积分"
        />
      </div>

      <Card className="shrink-0">
        <CardContent className="flex flex-col gap-2 p-3 sm:flex-row">
          <Select items={rangeItems} value={range} onValueChange={(value) => setRange(value ?? "24h")}>
            <SelectTrigger className="w-full sm:w-[180px]">
              <SelectValue placeholder="时间范围">{(value: string) => rangeItems[value] ?? "时间范围"}</SelectValue>
            </SelectTrigger>
            <SelectContent>{ranges.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
          </Select>
          <Select items={endpointItems} value={endpointId} onValueChange={(value) => setEndpointId(value ?? "all")}>
            <SelectTrigger className="w-full sm:w-[260px]">
              <SelectValue placeholder="按 Key 筛选">{(value: string) => endpointItems[value] ?? "按 Key 筛选"}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部端点 Key</SelectItem>
              {data?.endpoints.map((endpoint) => <SelectItem key={endpoint.id} value={endpoint.id}>{endpoint.name} · {endpoint.api_key}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select items={modelItems} value={model} onValueChange={(value) => setModel(value ?? "all")}>
            <SelectTrigger className="w-full sm:w-[260px]">
              <SelectValue placeholder="按模型筛选">{(value: string) => modelItems[value] ?? "按模型筛选"}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部模型</SelectItem>
              {data?.models.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}
            </SelectContent>
          </Select>
          <button
            type="button"
            onClick={() => setCompact((value) => !value)}
            className="inline-flex h-9 items-center justify-center rounded-md border border-input bg-background px-3 text-sm font-medium transition-colors hover:bg-accent hover:text-accent-foreground"
          >
            {compact ? "简洁数字" : "精确数字"}
          </button>
        </CardContent>
      </Card>

      {loading && <div className="py-10 text-center text-sm text-muted-foreground">加载统计数据...</div>}
      {!loading && data && (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="grid shrink-0 grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5 2xl:grid-cols-10">
            {(
              [
                { label: "总调用", value: data.stats.total_requests, tone: "slate", isToken: false },
                { label: "成功", value: data.stats.successful_requests, tone: "emerald", isToken: false },
                { label: "失败", value: data.stats.failed_requests, tone: "rose", isToken: false, zeroIsSuccess: true },
                { label: "总 Token", value: data.stats.total_tokens, tone: "indigo", isToken: true },
                { label: "总积分", value: data.stats.credits, tone: "amber", isToken: false, isCredits: true },
                { label: "每积分 Token", value: null, tone: "sky", isToken: false, isRatio: true },
                { label: "输入 Token", value: data.stats.prompt_tokens, tone: "slate", isToken: true },
                { label: "缓存 Token", value: data.stats.cached_tokens, tone: "sky", isToken: true },
                { label: "缓存命中率", value: data.stats.cache_hit_rate, tone: "sky", isToken: false, isRate: true },
                { label: "输出 Token", value: data.stats.completion_tokens, tone: "slate", isToken: true },
              ] as {
                label: string;
                value: number | null;
                tone: "slate" | "emerald" | "rose" | "indigo" | "sky" | "amber";
                isToken: boolean;
                isRate?: boolean;
                isCredits?: boolean;
                isRatio?: boolean;
                zeroIsSuccess?: boolean;
              }[]
            ).map((m) => {
              const value = m.value as number | null;
              const text = m.isRate ? formatRate(value)
                : m.isCredits ? formatCredits(value, compact)
                : m.isRatio ? formatTokensPerCredit(data.stats.total_tokens, data.stats.credits)
                : m.isToken ? displayToken(value, compact)
                : formatNumber(Number(value));
              const effectiveTone: "slate" | "emerald" | "rose" | "indigo" | "sky" | "amber" =
                m.zeroIsSuccess && Number(value) === 0 ? "slate" : m.tone;
              const toneClass = TONE_CLASSES[effectiveTone];
              return (
                <Card key={m.label} title={m.isRatio ? "所有模型合计：总 Token ÷ 总积分（混合加权平均）；各模型单独的换算见下方模型明细与积分费率说明" : undefined} className="overflow-hidden">
                  <CardContent className="flex items-center justify-between gap-2 p-2">
                    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${toneClass.dot}`} />
                      <span className="truncate">{m.label}</span>
                    </div>
                    <div className={`shrink-0 text-lg font-semibold tracking-tight tabular-nums ${toneClass.text}`}>
                      {text}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>

          <Card className="flex min-h-0 shrink-0 flex-col overflow-hidden">
            <CardHeader className="shrink-0 pb-2"><CardTitle>模型调用明细</CardTitle></CardHeader>
            <CardContent className="p-0">
              <div className="max-h-[38vh] min-h-16 overflow-auto">
                <table className="w-full min-w-[1080px] text-[13px]">
                  <thead><tr className="border-b bg-muted/40 text-left text-xs text-muted-foreground"><th className="px-4 py-2">模型</th><th className="px-3 py-2">调用次数</th><th className="px-3 py-2">成功</th><th className="px-3 py-2">失败</th><th className="px-3 py-2">成功率</th><th className="px-3 py-2">输入 Token</th><th className="px-3 py-2">缓存 Token</th><th className="px-3 py-2">缓存命中率</th><th className="px-3 py-2">输出 Token</th><th className="px-3 py-2">总 Token</th><th className="px-3 py-2">积分</th><th className="px-4 py-2">每积分 Token</th></tr></thead>
                  <tbody>{data.stats.by_model.map((item) => <tr key={item.model} className="border-b last:border-0"><td className="px-4 py-1.5 font-medium">{item.model}</td><td className="px-3 py-1.5">{formatNumber(item.requests)}</td><td className="px-3 py-1.5 text-emerald-600 dark:text-emerald-400">{formatNumber(item.successful_requests)}</td><td className="px-3 py-1.5 text-rose-600 dark:text-rose-400">{formatNumber(item.failed_requests)}</td><td className="px-3 py-1.5">{item.requests ? `${Math.round(item.successful_requests / item.requests * 1000) / 10}%` : "-"}</td><td className="px-3 py-1.5">{displayToken(item.prompt_tokens, compact)}</td><td className="px-3 py-1.5 text-sky-600 dark:text-sky-400">{displayToken(item.cached_tokens, compact)}</td><td className="px-3 py-1.5 text-sky-600 dark:text-sky-400">{formatRate(item.cache_hit_rate)}</td><td className="px-3 py-1.5">{displayToken(item.completion_tokens, compact)}</td><td className="px-3 py-1.5 font-medium">{displayToken(item.total_tokens, compact)}</td><td className="px-3 py-1.5 font-medium text-amber-600 dark:text-amber-400">{formatCredits(item.credits, compact)}</td><td className="px-4 py-1.5">{formatTokensPerCredit(item.total_tokens, item.credits)}</td></tr>)}</tbody>
                </table>
                {data.stats.by_model.length === 0 && <div className="py-12 text-center text-sm text-muted-foreground">当前筛选条件下暂无调用记录</div>}
              </div>
            </CardContent>
          </Card>

          <Card className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <CardHeader className="shrink-0 pb-2"><CardTitle>积分费率说明</CardTitle></CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col gap-2">
              <div className="min-h-0 flex-1 overflow-auto">
                <table className="w-full min-w-[640px] text-[13px]">
                  <thead><tr className="border-b text-left text-xs text-muted-foreground"><th className="py-1.5 pr-4">模型</th><th className="py-1.5 pr-4">未缓存输入（积分/token）</th><th className="py-1.5 pr-4">缓存命中（积分/token）</th><th className="py-1.5 pr-4">输出（积分/token）</th><th className="py-1.5">1 积分 ≈ Token（未缓存输入 / 缓存命中 / 输出）</th></tr></thead>
                  <tbody>
                    {Object.entries(creditRates).map(([model, rate]) => (
                      <tr key={model} className="border-b last:border-0">
                        <td className="py-1 pr-4 font-medium">{model}</td>
                        <td className="py-1 pr-4 tabular-nums">{rate.input}</td>
                        <td className="py-1 pr-4 tabular-nums">{rate.cacheRead}</td>
                        <td className="py-1 pr-4 tabular-nums">{rate.output}</td>
                        <td className="py-1 tabular-nums">{compactNumber(Math.round(1 / rate.input))} / {compactNumber(Math.round(1 / rate.cacheRead))} / {compactNumber(Math.round(1 / rate.output))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-[11px] text-muted-foreground">不同模型的积分费率不同，「1 积分对应多少 Token」也不同；模型明细里的「每积分 Token」为实际 Token ÷ 积分（受缓存命中率影响）。其他模型暂按 sensenova-6.9-flash 费率估算，以商汤账单为准。</p>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
