import { getEnabledEndpoints, markHealthy, markUnhealthy } from './db';

const HEALTH_CHECK_INTERVAL = 30000;
const COOLDOWN_PERIOD = 60000;
const CHECK_TIMEOUT = 10000;

let healthCheckTimer: ReturnType<typeof setInterval> | null = null;

async function checkEndpointHealth(endpoint: { id: string; url: string; api_key: string; last_check: number }): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CHECK_TIMEOUT);

    const response = await fetch(`${endpoint.url}/models`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${endpoint.api_key}`,
      },
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    // 2xx 视为健康；429 说明密钥有效只是限流，仍按可达处理；401/403/404/5xx 等视为不健康
    return response.ok || response.status === 429;
  } catch {
    return false;
  }
}

async function runHealthCheck() {
  try {
    const endpoints = await getEnabledEndpoints();
    const now = Date.now();

    for (const endpoint of endpoints) {
      if (!endpoint.healthy && (now - endpoint.last_check * 1000) < COOLDOWN_PERIOD) {
        continue;
      }

      const isHealthy = await checkEndpointHealth(endpoint);

      try {
        if (isHealthy) {
          await markHealthy(endpoint.id);
        } else {
          await markUnhealthy(endpoint.id);
        }
      } catch (writeError) {
        // 单端点 DB 写失败: 不中断本轮, 避免一次故障影响全部端点
        console.error('[HealthCheck] Failed to persist health state:', writeError);
      }
    }
  } catch (readError) {
    // DB 读失败(如连接短暂断开): 记日志, 不抛出。
    // 若抛出, setInterval 回调的 rejection 无人捕获, Node 15+ 默认会导致进程崩溃。
    console.error('[HealthCheck] Health check run failed:', readError);
  }
}

export function startHealthCheck() {
  if (healthCheckTimer) return;

  console.log('[HealthCheck] Starting health check service');
  setTimeout(runHealthCheck, 5000);
  healthCheckTimer = setInterval(runHealthCheck, HEALTH_CHECK_INTERVAL);
}

export function stopHealthCheck() {
  if (healthCheckTimer) {
    clearInterval(healthCheckTimer);
    healthCheckTimer = null;
    console.log('[HealthCheck] Stopped health check service');
  }
}

if (typeof window === 'undefined') {
  startHealthCheck();
}
