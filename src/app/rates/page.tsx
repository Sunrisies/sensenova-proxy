"use client";

import { useEffect, useMemo, useState } from "react";
import { Coins } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import type { CreditRates } from "@/lib/credits";

interface UsageResponse {
  endpoints?: Array<{
    authorization?: string;
    pools?: Array<{ model_ids?: string[] }>;
  }>;
}

interface ModelStats {
  model: string;
  requests: number;
  total_tokens: number | null;
  credits: number | null;
}

interface StatsResponse {
  models: string[];
  stats: { by_model: ModelStats[] };
}

type RateSource = "auto" | "builtin" | "estimated";

interface RateInfo extends CreditRates {
  calibrated: boolean;
  source: RateSource;
}

interface RatesResponse {
  calibrated_at: number | null;
  base_model: string;
  base: CreditRates;
  rates: Record<string, RateInfo>;
}

const BASE_MODEL = "sensenova-6.9-flash";
const numberFormat = new Intl.NumberFormat("zh-CN");
const DEFAULT_BASE: CreditRates = { input: 0.0052, cacheRead: 0.000104, output: 0.0104 };

interface RateRow {
  model: string;
  rates: CreditRates;
  source: RateSource;
  calibrated: boolean;
  relative: number;
  actualRatio: number | null;
}

export default function RatesPage() {
  const [models, setModels] = useState<string[]>([]);
  const [byModel, setByModel] = useState<ModelStats[]>([]);
  const [rateInfo, setRateInfo] = useState<RatesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [calibrating, setCalibrating] = useState(false);

  async function loadRates(): Promise<RatesResponse | null> {
    try {
      const res = await fetch("/api/rates");
      return res.ok ? await res.json() as RatesResponse : null;
    } catch {
      return null;
    }
  }

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch("/api/stats?range=30d").then((res) => (res.ok ? res.json() as Promise<StatsResponse> : null)).catch(() => null),
      fetch("/api/usages").then((res) => (res.ok ? res.json() as Promise<UsageResponse> : null)).catch(() => null),
      loadRates(),
    ]).then(([stats, usage, rates]) => {
      if (cancelled) return;
      const set = new Set<string>();
      for (const endpoint of usage?.endpoints ?? []) {
        for (const pool of endpoint.pools ?? []) {
          for (const id of pool.model_ids ?? []) if (id) set.add(id);
        }
      }
      for (const model of stats?.models ?? []) if (model && model !== "未知模型") set.add(model);
      setModels([...set]);
      setByModel(stats?.stats.by_model ?? []);
      setRateInfo(rates);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  async function calibrate() {
    setCalibrating(true);
    try {
      const res = await fetch("/api/rates/calibrate", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "校准失败");
      const updated: string[] = data.updated ?? [];
      toast.success(updated.length > 0 ? `校准完成，已更新：${updated.join("、")}` : "校准完成：暂无可校准的新数据");
      setRateInfo(await loadRates());
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "校准失败");
    } finally {
      setCalibrating(false);
    }
  }

  const rows = useMemo<RateRow[]>(() => {
    const baseRates = rateInfo?.base ?? DEFAULT_BASE;
    return models.map((model) => {
      const info = rateInfo?.rates?.[model];
      const rates: CreditRates = info ?? { ...baseRates };
      const source: RateSource = info?.source ?? "estimated";
      const calibrated = info?.calibrated ?? false;
      const stat = byModel.find((item) => item.model === model);
      const actualRatio = stat && stat.credits != null && stat.credits > 0 && stat.total_tokens != null
        ? Math.round(stat.total_tokens / stat.credits)
        : null;
      return { model, rates, source, calibrated, relative: rates.input / baseRates.input, actualRatio };
    }).sort((a, b) => {
      if (a.calibrated !== b.calibrated) return a.calibrated ? -1 : 1;
      if (a.relative !== b.relative) return b.relative - a.relative;
      return a.model.localeCompare(b.model);
    });
  }, [models, byModel, rateInfo]);

  const calibratedCount = rows.filter((row) => row.calibrated).length;

  return (
    <div className="flex h-[calc(100vh-5.5rem)] min-h-0 flex-col gap-3 overflow-hidden">
      <div className="shrink-0">
        <PageHeader
          icon={<Coins className="size-[18px]" />}
          title="模型积分比"
          description={<>各模型积分费率与换算对比，以 {BASE_MODEL} 未缓存输入费率为 1.00×</>}
        />
      </div>

      <Card className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <CardHeader className="flex shrink-0 flex-row flex-wrap items-center justify-between gap-2 pb-2">
          <CardTitle>积分费率与换算</CardTitle>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>共 {rows.length} 个模型 · 实测 {calibratedCount} 个</span>
            <span>
              {rateInfo?.calibrated_at
                ? `自动校准：${new Date(rateInfo.calibrated_at * 1000).toLocaleString("zh-CN", { hour12: false })}`
                : "尚未自动校准（使用内置实测费率）"}
            </span>
            <Button variant="outline" size="sm" onClick={calibrate} disabled={calibrating}>
              {calibrating ? "校准中..." : "立即校准"}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="min-h-0 flex-1 p-0">
          <div className="h-full min-h-16 overflow-auto">
            <table className="w-full min-w-[980px] text-[13px]">
              <thead>
                <tr className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                  <th className="px-4 py-2">模型</th>
                  <th className="px-3 py-2">积分比（相对基准）</th>
                  <th className="px-3 py-2">未缓存输入（积分/token）</th>
                  <th className="px-3 py-2">缓存命中（积分/token）</th>
                  <th className="px-3 py-2">输出（积分/token）</th>
                  <th className="px-3 py-2">1 积分 ≈ Token（输入 / 缓存 / 输出）</th>
                  <th className="px-3 py-2">近 30 天实际 Token/积分</th>
                  <th className="px-4 py-2">来源</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.model} className="border-b last:border-0">
                    <td className="px-4 py-1.5 font-medium">{row.model}</td>
                    <td className={`px-3 py-1.5 font-medium tabular-nums ${row.calibrated ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"}`}>
                      {row.relative.toFixed(2)}×
                    </td>
                    <td className="px-3 py-1.5 tabular-nums">{row.rates.input}</td>
                    <td className="px-3 py-1.5 tabular-nums">{row.rates.cacheRead}</td>
                    <td className="px-3 py-1.5 tabular-nums">{row.rates.output}</td>
                    <td className="px-3 py-1.5 tabular-nums">
                      {numberFormat.format(Math.round(1 / row.rates.input))} / {numberFormat.format(Math.round(1 / row.rates.cacheRead))} / {numberFormat.format(Math.round(1 / row.rates.output))}
                    </td>
                    <td className="px-3 py-1.5 tabular-nums">{row.actualRatio != null ? numberFormat.format(row.actualRatio) : "-"}</td>
                    <td className="px-4 py-1.5">
                      {row.source === "estimated" && (
                        <Badge variant="outline" title={`暂按 ${BASE_MODEL} 费率估算，以商汤账单为准`}>估算</Badge>
                      )}
                      {row.source === "auto" && (
                        <Badge variant="outline" title="后台从商汤账单自动校准得到的费率" className="border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">自动校准</Badge>
                      )}
                      {row.source === "builtin" && (
                        <Badge variant="outline" title="按商汤 Token Plan 账单实测反推的内置费率" className="border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">实测</Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!loading && rows.length === 0 && (
              <div className="py-12 text-center text-sm text-muted-foreground">暂无可用模型数据</div>
            )}
            {loading && (
              <div className="py-12 text-center text-sm text-muted-foreground">加载中...</div>
            )}
          </div>
        </CardContent>
      </Card>

      <Card className="shrink-0">
        <CardContent className="space-y-1 p-3 text-[11px] leading-relaxed text-muted-foreground">
          <p>积分公式：积分 =（输入 Token − 缓存 Token）× 未缓存输入费率 + 缓存 Token × 缓存命中费率 + 输出 Token × 输出费率。</p>
          <p>「积分比」= 未缓存输入费率 ÷ {BASE_MODEL} 未缓存输入费率（1.00× 为基准）；「1 积分 ≈ Token」按单一费率换算，不含缓存混合；「近 30 天实际 Token/积分」为实际总 Token ÷ 总积分，受缓存与输入/输出比例影响，与理论换算会有差异。</p>
          <p>费率由后台每 6 小时从商汤 Token Plan 账单自动反推校准，也可点「立即校准」手动触发；标注「估算」的模型样本不足，暂按 {BASE_MODEL} 费率估算，以商汤账单为准。</p>
        </CardContent>
      </Card>
    </div>
  );
}
