import { decryptSecret, encryptSecret, getJwtExpiry } from "./crypto";
import { updateEndpointQuotaTokens, type Endpoint } from "./db";

const REFRESH_WINDOW_SECONDS = 600;
const TIMEOUT_MS = 10000;
const refreshLocks = new Map<string, Promise<string>>();

type RefreshResponse = { access_token?: unknown; refresh_token?: unknown };

async function getOAuthError(response: Response): Promise<string> {
  const body = await response.text().catch(() => "");
  if (!body) return response.statusText || `HTTP ${response.status}`;

  try {
    const payload = JSON.parse(body) as Record<string, unknown>;
    const detail = [
      payload.error,
      payload.error_description,
      payload.message,
      payload.code,
    ].find((value) => typeof value === "string" && value.trim());
    if (typeof detail === "string") return detail.slice(0, 300);
  } catch {
    // Do not echo raw OAuth responses into the dashboard; they may contain credentials.
  }

  return response.statusText || `HTTP ${response.status}`;
}

function authorizationConfigured(endpoint: Endpoint): boolean {
  return Boolean(
    endpoint.sensenova_account_id &&
    endpoint.console_access_token,
  );
}

async function refreshAccessToken(endpoint: Endpoint): Promise<string> {
  const existing = refreshLocks.get(endpoint.id);
  if (existing) return existing;
  const refresh = refreshAccessTokenUnlocked(endpoint);
  refreshLocks.set(endpoint.id, refresh);
  try {
    return await refresh;
  } finally {
    refreshLocks.delete(endpoint.id);
  }
}

async function refreshAccessTokenUnlocked(endpoint: Endpoint): Promise<string> {
  if (!endpoint.console_refresh_token)
    throw new Error("Quota refresh token is not configured");
  const refreshToken = decryptSecret(endpoint.console_refresh_token);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: "nova",
    refresh_token: refreshToken,
  });
  const response = await fetch("https://platform.sensenova.cn/oauth2/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
  });
  if (!response.ok) {
    const detail = await getOAuthError(response);
    throw new Error(`OAuth refresh failed (${response.status}): ${detail}`);
  }
  const data = (await response.json()) as RefreshResponse;
  if (typeof data.access_token !== "string")
    throw new Error("OAuth refresh response has no access token");
  const nextRefresh =
    typeof data.refresh_token === "string"
      ? encryptSecret(data.refresh_token)
      : undefined;
  await updateEndpointQuotaTokens(
    endpoint.id,
    encryptSecret(data.access_token),
    getJwtExpiry(data.access_token),
    nextRefresh,
  );
  return data.access_token;
}

async function getAccessToken(
  endpoint: Endpoint,
  forceRefresh = false,
): Promise<{ token: string; expiresAt: number }> {
  if (!authorizationConfigured(endpoint))
    throw new Error("Quota authorization is not configured");
  const expiresAt = endpoint.console_access_expires_at ?? 0;
  const now = Math.floor(Date.now() / 1000);
  const current = decryptSecret(endpoint.console_access_token!);
  if (
    forceRefresh ||
    expiresAt - now <= REFRESH_WINDOW_SECONDS
  ) {
    try {
      const token = await refreshAccessToken(endpoint);
      return { token, expiresAt: getJwtExpiry(token) };
    } catch {
      // 商汤新版 refresh_token 已失效; 只要现有 access_token 未真正过期就降级使用,
      // 避免无谓的 "OAuth refresh failed" 报错; 真正过期才提示重新注入。
      if (expiresAt > now) return { token: current, expiresAt };
      throw new Error(
        "Quota authorization expired, please re-import the access token",
      );
    }
  }
  return { token: current, expiresAt };
}

export interface PoolWindow {
  limit: number;
  used: number;
  remaining: number;
  reset_at: number;
}

export interface QuotaPool {
  id: string;
  name: string;
  model_ids: string[];
  window_5h: PoolWindow;
  window_7d: PoolWindow;
  pool_type: string;
}

interface PoolUsageResponse {
  plan?: { id?: string; name?: string };
  pools?: Array<{
    id?: string;
    name?: string;
    model_ids?: string[];
    window_5h?: {
      limit?: string;
      used?: string;
      remaining?: string;
      reset_at?: string;
    };
    window_7d?: {
      limit?: string;
      used?: string;
      remaining?: string;
      reset_at?: string;
    };
    pool_type?: string;
  }>;
}

function parseWindow(window?: {
  limit?: string;
  used?: string;
  remaining?: string;
  reset_at?: string;
}): PoolWindow {
  return {
    limit: Number(window?.limit ?? 0),
    used: Number(window?.used ?? 0),
    remaining: Number(window?.remaining ?? 0),
    reset_at: Number(window?.reset_at ?? 0),
  };
}

async function requestPoolUsage(token: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(
      `https://platform.sensenova.cn/lite/console/v1/tokenplan/pool-usage`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        signal: controller.signal,
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

export interface UsageRecord {
  request_time?: string;
  api_key_id?: string;
  model_id?: string;
  input_tokens?: string;
  output_tokens?: string;
  cache_read_tokens?: string;
  cache_write_tokens?: string;
  total_tokens?: string;
  total_credits?: string;
}

const USAGE_RECORDS_URL = "https://platform.sensenova.cn/lite/console/v1/tokenplan/usage-records";

/** 拉取指定账号在时间窗口内的逐笔积分账单（分页；分页参数为 page_token）。 */
export async function fetchEndpointUsageRecords(
  endpoint: Endpoint,
  startTime: number,
  endTime: number,
  maxRecords = 1000,
): Promise<UsageRecord[]> {
  if (!authorizationConfigured(endpoint))
    throw new Error("Quota authorization is not configured");
  let { token } = await getAccessToken(endpoint);

  const fetchPage = async (pageToken?: string): Promise<Response> => {
    const params = new URLSearchParams({
      start_time: String(startTime),
      end_time: String(endTime),
      page_size: "200",
    });
    if (pageToken) params.set("page_token", pageToken);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      return await fetch(`${USAGE_RECORDS_URL}?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  let response = await fetchPage();
  if (response.status === 401) {
    ({ token } = await getAccessToken(endpoint, true));
    response = await fetchPage();
  }

  const records: UsageRecord[] = [];
  while (true) {
    if (!response.ok)
      throw new Error(`Usage records request failed (${response.status})`);
    const payload = (await response.json()) as {
      records?: UsageRecord[];
      next_page_token?: string;
    };
    records.push(...(payload.records ?? []));
    const next = payload.next_page_token;
    if (!next || records.length >= maxRecords) break;
    response = await fetchPage(next);
    if (response.status === 401) {
      ({ token } = await getAccessToken(endpoint, true));
      response = await fetchPage(next);
    }
  }
  return records;
}

export async function getEndpointQuota(endpoint: Endpoint) {
  if (!authorizationConfigured(endpoint))
    return {
      id: endpoint.id,
      name: endpoint.name,
      authorization: "not_configured" as const,
    };
  try {
    let { token, expiresAt } = await getAccessToken(endpoint);
    let response = await requestPoolUsage(token);
    if (response.status === 401) {
      ({ token, expiresAt } = await getAccessToken(endpoint, true));
      response = await requestPoolUsage(token);
    }
    if (!response.ok)
      throw new Error(`Quota request failed (${response.status})`);
    const payload = (await response.json()) as PoolUsageResponse;
    const pools: QuotaPool[] = (payload.pools ?? []).map((pool) => ({
      id: pool.id ?? "",
      name: pool.name ?? "未命名积分池",
      model_ids: pool.model_ids ?? [],
      window_5h: parseWindow(pool.window_5h),
      window_7d: parseWindow(pool.window_7d),
      pool_type: pool.pool_type ?? "default",
    }));
    return {
      id: endpoint.id,
      name: endpoint.name,
      authorization: "valid" as const,
      expires_at: expiresAt,
      plan: payload.plan?.name ?? null,
      pools,
    };
  } catch (error) {
    return {
      id: endpoint.id,
      name: endpoint.name,
      authorization: "invalid" as const,
      error: error instanceof Error ? error.message : "Quota request failed",
    };
  }
}

export function encryptQuotaInput(input: {
  sensenova_account_id?: string;
  console_access_token?: string;
  console_refresh_token?: string;
}) {
  const hasCredentials =
    input.sensenova_account_id ||
    input.console_access_token ||
    input.console_refresh_token;
  if (!hasCredentials) return input;
  if (!input.sensenova_account_id || !input.console_access_token) {
    throw new Error(
      "Account ID and access token must be provided together",
    );
  }
  return {
    sensenova_account_id: input.sensenova_account_id,
    console_access_token: encryptSecret(input.console_access_token),
    console_access_expires_at: getJwtExpiry(input.console_access_token),
    ...(input.console_refresh_token
      ? { console_refresh_token: encryptSecret(input.console_refresh_token) }
      : {}),
  };
}

export async function getEndpointPlanModelIds(
  endpoint: Endpoint,
): Promise<string[] | null> {
  const quota = await getEndpointQuota(endpoint);
  if (quota.authorization !== "valid") return null;
  const modelIds = new Set<string>();
  for (const pool of quota.pools) {
    for (const modelId of pool.model_ids) {
      if (modelId) modelIds.add(modelId);
    }
  }
  return modelIds.size > 0 ? [...modelIds] : null;
}

export function getQuotaAuthorization(endpoint: Endpoint) {
  if (!authorizationConfigured(endpoint))
    return { quota_authorization: "not_configured" as const };
  return {
    quota_authorization: "valid" as const,
    quota_expires_at: endpoint.console_access_expires_at,
  };
}
