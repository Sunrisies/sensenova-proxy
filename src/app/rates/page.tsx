"use client";

import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { getModelCreditRates, type CreditRates } from "@/lib/credits";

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

const BASE_MODEL = "sensenova-6.9-flash";
const numberFormat = new Intl.NumberFormat("zh-CN");

interface RateRow {
  model: string;
  rates: CreditRates;
  calibrated: boolean;
  relative: number;
  actualRatio: number | null;
}

export default function RatesPage() {
  const [models, setModels] = useState<string[]>([]);
  const [byModel, setByModel] = useState<ModelStats[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch("/api/stats?range=30d").then((res) => (res.ok ? res.json() as Promise<StatsResponse> : null)).catch(() => null),
      fetch("/api/usages").then((res) => (res.ok ? res.json() as Promise<UsageResponse> : null)).catch(() => null),
    ]).then(([stats, usage]) => {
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
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  const baseRates = getModelCreditRates(BASE_MODEL).rates;
  const rows = useMemo<RateRow[]>(() => models.map((model) => {
    const { rates, calibrated } = getModelCreditRates(model);
    const stat = byModel.find((item) => item.model === model);
    const actualRatio = stat && stat.credits != null && stat.credits > 0 && stat.total_tokens != null
      ? Math.round(stat.total_tokens / stat.credits)
      : null;
    return { model, rates, calibrated, relative: rates.input / baseRates.input, actualRatio };
  }).sort((a, b) => {
    if (a.calibrated !== b.calibrated) return a.calibrated ? -1 : 1;
    if (a.relative !== b.relative) return b.relative - a.relative;
    return a.model.localeCompare(b.model);
  }), [models, byModel, baseRates]);

  const calibratedCount = rows.filter((row) => row.calibrated).length;

  return (
    <div className="space-y-4">
      <div>
        <div className="text-xs uppercase tracking-[0.18em] text-sky-600 dark:text-sky-400">Analytics / Credit Rates</div>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">模型积分比</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          各模型积分费率（积分/token）与换算对比；积分比以 {BASE_MODEL} 的未缓存输入费率为 1.00×，越小越省积分。
        </p>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle>积分费率与换算</CardTitle>
          <span className="text-xs text-muted-foreground">
            共 {rows.length} 个模型 · 实测校准 {calibratedCount} 个
          </span>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1060px] text-sm">
              <thead>
                <tr className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                  <th className="px-5 py-3">模型</th>
                  <th className="px-3 py-3">积分比（相对基准）</th>
                  <th className="px-3 py-3">未缓存输入（积分/token）</th>
                  <th className="px-3 py-3">缓存命中（积分/token）</th>
                  <th className="px-3 py-3">输出（积分/token）</th>
                  <th className="px-3 py-3">1 积分 ≈ Token（输入 / 缓存 / 输出）</th>
                  <th className="px-3 py-3">近 30 天实际 Token/积分</th>
                  <th className="px-5 py-3">来源</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.model} className="border-b last:border-0">
                    <td className="px-5 py-4 font-medium">{row.model}</td>
                    <td className={`px-3 py-4 font-medium tabular-nums ${row.calibrated ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"}`}>
                      {row.relative.toFixed(2)}×
                    </td>
                    <td className="px-3 py-4 tabular-nums">{row.rates.input}</td>
                    <td className="px-3 py-4 tabular-nums">{row.rates.cacheRead}</td>
                    <td className="px-3 py-4 tabular-nums">{row.rates.output}</td>
                    <td className="px-3 py-4 tabular-nums">
                      {numberFormat.format(Math.round(1 / row.rates.input))} / {numberFormat.format(Math.round(1 / row.rates.cacheRead))} / {numberFormat.format(Math.round(1 / row.rates.output))}
                    </td>
                    <td className="px-3 py-4 tabular-nums">{row.actualRatio != null ? numberFormat.format(row.actualRatio) : "-"}</td>
                    <td className="px-5 py-4">
                      {row.calibrated
                        ? <Badge variant="outline" title="按商汤 Token Plan 账单实测反推的固定费率" className="border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">实测</Badge>
                        : <Badge variant="outline" title={`暂按 ${BASE_MODEL} 费率估算，以商汤账单为准`}>估算</Badge>}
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

      <Card>
        <CardContent className="space-y-1.5 p-4 text-xs text-muted-foreground">
          <p>积分公式：积分 =（输入 Token − 缓存 Token）× 未缓存输入费率 + 缓存 Token × 缓存命中费率 + 输出 Token × 输出费率。</p>
          <p>「积分比」= 该模型未缓存输入费率 ÷ {BASE_MODEL} 未缓存输入费率（1.00× 为基准）；「1 积分 ≈ Token」按单一费率换算，不含缓存混合。</p>
          <p>「近 30 天实际 Token/积分」为该模型实际总 Token ÷ 总积分，受缓存命中与输入/输出比例影响，与理论换算会有差异。</p>
          <p>实测费率为按商汤 Token Plan 账单（tokenplan/usage-records）反推的标定常量（写在程序中的固定费率，非每次实时拉取）；模型列表来自当前端点配额与日志，近 30 天实际值为数据库实时统计。</p>
          <p>标注「估算」的模型暂无商汤账单实测费率，暂按 {BASE_MODEL} 费率计算，以商汤账单为准。</p>
        </CardContent>
      </Card>
    </div>
  );
}
