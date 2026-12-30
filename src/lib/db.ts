import mysql from 'mysql2/promise';
import { v4 as uuidv4 } from 'uuid';
import { encryptSecret, decryptSecret } from './crypto';
import { hashProxyKey } from './proxy-access';
import { BODY_CAPTURE_LIMIT_BYTES, parseCaptureEnv } from './capture';
import { estimateCredits, setCalibratedCreditRates, type CreditRates } from './credits';

let pool: mysql.Pool | null = null;
let initPromise: Promise<void> | null = null;

const LOG_RETENTION_DAYS = Number(process.env.LOG_RETENTION_DAYS || 30);
const BODY_RETENTION_DAYS = Number(process.env.BODY_RETENTION_DAYS || 7);
const LOG_CLEANUP_INTERVAL_MS = Number(process.env.LOG_CLEANUP_INTERVAL_MS || 6 * 60 * 60 * 1000);
const CAPTURE_CACHE_MS = 5000;
let captureCache: { enabled: boolean; source: CaptureSource; at: number } | null = null;

export type CaptureSource = 'env' | 'app_meta';
export interface CaptureConfig { enabled: boolean; source: CaptureSource }

async function cleanupOldLogs(): Promise<void> {
  if (!pool) return;
  try {
    // 先把已完成的自然日聚合进 usage_daily, 再清理原始日志, 保证历史统计不丢
    await rollupUsage();
    const cutoff = Math.floor(Date.now() / 1000) - LOG_RETENTION_DAYS * 86400;
    const bodyCutoff = Math.floor(Date.now() / 1000) - BODY_RETENTION_DAYS * 86400;
    // 正文保留期更短：先清正文，日志行仍按 LOG_RETENTION_DAYS 保留
    const [bodies] = await pool.query('DELETE FROM request_bodies WHERE created_at < ?', [bodyCutoff]);
    const [logs] = await pool.query('DELETE FROM request_logs WHERE created_at < ?', [cutoff]);
    const [attempts] = await pool.query('DELETE FROM request_attempts WHERE created_at < ?', [cutoff]);
    const [logins] = await pool.query('DELETE FROM login_attempts WHERE updated_at < ?', [cutoff]);
    const affected = Number((bodies as mysql.ResultSetHeader).affectedRows) + Number((logs as mysql.ResultSetHeader).affectedRows) + Number((attempts as mysql.ResultSetHeader).affectedRows) + Number((logins as mysql.ResultSetHeader).affectedRows);
    if (affected > 0) console.log(`[DB] retention cleanup: removed ${affected} old rows (cutoff ${cutoff})`);
  } catch (e) {
    console.warn('[DB] retention cleanup failed:', e);
  }
}

// --- 按日用量聚合 (供"全部历史"统计, 永不清理) ---
function tzOffsetSec(): number { return -new Date().getTimezoneOffset() * 60; }
function localDayOf(ts: number): number { return Math.floor((ts + tzOffsetSec()) / 86400); }
function localDayStartUtc(day: number): number { return day * 86400 - tzOffsetSec(); }

async function getMeta(key: string): Promise<string | null> {
  const [rows] = await poolQuery('SELECT meta_value FROM app_meta WHERE meta_key = ?', [key]);
  return (rows[0]?.meta_value as string | undefined) ?? null;
}
async function setMeta(key: string, value: string): Promise<void> {
  const db = await getDb();
  await db.query(
    'INSERT INTO app_meta (meta_key, meta_value, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE meta_value = VALUES(meta_value), updated_at = VALUES(updated_at)',
    [key, value, Math.floor(Date.now() / 1000)]
  );
}

export async function saveCreditRateCalibration(rates: Record<string, CreditRates>, calibratedAt: number): Promise<void> {
  await setMeta('credit_rates', JSON.stringify(rates));
  await setMeta('credit_rates_calibrated_at', String(calibratedAt));
  setCalibratedCreditRates(rates);
}

export async function getCreditRateCalibration(): Promise<{ rates: Record<string, CreditRates>; calibratedAt: number | null }> {
  const [ratesRaw, atRaw] = await Promise.all([getMeta('credit_rates'), getMeta('credit_rates_calibrated_at')]);
  let rates: Record<string, CreditRates> = {};
  if (ratesRaw) {
    try { rates = JSON.parse(ratesRaw) as Record<string, CreditRates>; } catch { rates = {}; }
  }
  const calibratedAt = atRaw ? Number(atRaw) : NaN;
  return { rates, calibratedAt: Number.isFinite(calibratedAt) ? calibratedAt : null };
}

/** 正文采集开关：env 显式设置优先；否则读 app_meta，并做 5 秒缓存。 */
export async function getCaptureConfig(force = false): Promise<CaptureConfig> {
  const envValue = parseCaptureEnv(process.env.LOG_CAPTURE_BODY);
  if (envValue !== null) return { enabled: envValue, source: 'env' };

  const now = Date.now();
  if (!force && captureCache && now - captureCache.at < CAPTURE_CACHE_MS) {
    return { enabled: captureCache.enabled, source: captureCache.source };
  }

  try {
    const value = await getMeta('capture_request_body');
    const enabled = value === '1';
    captureCache = { enabled, source: 'app_meta', at: now };
    return { enabled, source: 'app_meta' };
  } catch {
    return { enabled: false, source: 'app_meta' };
  }
}

export async function setCaptureEnabled(enabled: boolean): Promise<void> {
  await setMeta('capture_request_body', enabled ? '1' : '0');
  captureCache = null;
}

async function rollupUsage(): Promise<void> {
  if (!pool) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const today = localDayOf(nowSec);
  const tz = tzOffsetSec();
  const rawLast = await getMeta('usage_rollup_day');
  let lastDay: number;
  if (rawLast) {
    lastDay = Number(rawLast);
    if (!Number.isFinite(lastDay) || lastDay < 0) lastDay = 0;
  } else {
    // 首次运行: 从 request_logs 最早数据那天开始聚合, 避免从 1970 空转到今天
    const [minRows] = await pool.query('SELECT MIN(created_at) AS m FROM request_logs');
    const minTs = (minRows as Record<string, unknown>[])[0]?.m;
    lastDay = (minTs ? localDayOf(Number(minTs)) : today - 1) - 1;
  }
  let rolled = 0;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (let day = lastDay + 1; day < today; day++) {
      const dayStart = day * 86400 - tz;
      const dayEnd = dayStart + 86400;
      // 先删后插: 幂等替换该日聚合, 兼容所有 MySQL/MariaDB 版本, 不依赖 VALUES()
      await conn.query('DELETE FROM usage_daily WHERE day = ?', [day]);
      await conn.query(`
        INSERT INTO usage_daily (id, day, endpoint_id, model, requests, successful_requests, failed_requests, prompt_tokens, cached_tokens, completion_tokens, total_tokens, credits)
        SELECT UUID(), ?, endpoint_id, COALESCE(NULLIF(model, ''), '未知模型'),
          COUNT(*),
          SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END),
          SUM(CASE WHEN success = 1 THEN 0 ELSE 1 END),
          SUM(prompt_tokens), SUM(cached_tokens), SUM(completion_tokens), SUM(total_tokens), SUM(credits)
        FROM request_logs
        WHERE is_test = 0 AND created_at >= ? AND created_at < ?
        GROUP BY endpoint_id, COALESCE(NULLIF(model, ''), '未知模型')
      `, [day, dayStart, dayEnd]);
      rolled++;
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  if (today - 1 > lastDay) await setMeta('usage_rollup_day', String(today - 1));
  if (rolled > 0) console.log(`[DB] usage rollup: aggregated ${rolled} day(s)`);
}

function getPoolOptions(): mysql.PoolOptions {
  const options: mysql.PoolOptions = {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'sensenova_proxy',
    waitForConnections: true,
    connectionLimit: Number(process.env.MYSQL_POOL_SIZE || 10),
    queueLimit: Number(process.env.MYSQL_QUEUE_LIMIT || 100),
    maxIdle: Math.min(Number(process.env.MYSQL_MAX_IDLE || 10), Number(process.env.MYSQL_POOL_SIZE || 10)),
    idleTimeout: Number(process.env.MYSQL_IDLE_TIMEOUT_MS || 60000),
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
    charset: 'utf8mb4',
  };
  if (process.env.MYSQL_SSL === 'true') {
    options.ssl = { rejectUnauthorized: false };
  }
  return options;
}

async function getPool(): Promise<mysql.Pool> {
  if (pool) return pool;
  if (!initPromise) {
    initPromise = initializePool().catch((err) => {
      initPromise = null;
      pool = null;
      throw err;
    });
  }
  await initPromise;
  return pool!;
}

type DbPool = {
  query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>;
};

async function getDb(): Promise<DbPool> {
  return (await getPool()) as unknown as DbPool;
}

async function poolQuery(sql: string, values: unknown[] = []): Promise<[Record<string, unknown>[], mysql.ResultSetHeader]> {
  const [rows, fields] = await (await getDb()).query(sql, values);
  return [rows as Record<string, unknown>[], fields as mysql.ResultSetHeader];
}

async function createIndexSafe(p: DbPool, sql: string): Promise<void> {
  try {
    await p.query(sql);
  } catch (e) {
    const err = e as mysql.QueryError;
    if (err.errno !== 1061 && err.errno !== 1062) throw e;
  }
}

async function addColumnSafe(p: DbPool, sql: string): Promise<void> {
  try {
    await p.query(sql);
  } catch (e) {
    const err = e as mysql.QueryError;
    if (err.errno !== 1060) throw e;
  }
}

async function initializePool(): Promise<void> {
  const dbName = process.env.MYSQL_DATABASE || 'sensenova_proxy';
  const adminOptions: mysql.PoolOptions = {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    waitForConnections: true,
    connectionLimit: 1,
    queueLimit: 0,
    charset: 'utf8mb4',
  };
  if (process.env.MYSQL_SSL === 'true') {
    adminOptions.ssl = { rejectUnauthorized: false };
  }

  const adminPool = mysql.createPool(adminOptions);
  try {
    await adminPool.query(
      `CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
  } catch (e) {
    console.warn('[DB] CREATE DATABASE warning:', e);
  } finally {
    await adminPool.end();
  }

  pool = mysql.createPool(getPoolOptions());

  const p = pool as unknown as DbPool;

  await p.query(`
    CREATE TABLE IF NOT EXISTS endpoints (
      id VARCHAR(36) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      url VARCHAR(512) NOT NULL,
      api_key TEXT NOT NULL,
      priority INT DEFAULT 0,
      weight INT DEFAULT 1,
      enabled TINYINT(1) DEFAULT 1,
      healthy TINYINT(1) DEFAULT 1,
      last_check INT DEFAULT 0,
      error_count INT DEFAULT 0,
      cooldown_until INT DEFAULT 0,
      sensenova_account_id VARCHAR(255),
      console_access_token TEXT,
      console_access_expires_at INT,
      console_refresh_token TEXT,
      created_at INT NOT NULL,
      updated_at INT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS request_logs (
      id VARCHAR(36) PRIMARY KEY,
      request_id VARCHAR(36),
      endpoint_id VARCHAR(36) NOT NULL,
      endpoint_name VARCHAR(255) NOT NULL,
      proxy_key_id VARCHAR(36) NULL,
      proxy_key_name VARCHAR(255) NULL,
      endpoint_group VARCHAR(100) NULL,
      method VARCHAR(10) NOT NULL,
      path VARCHAR(1024) NOT NULL,
      status INT NOT NULL,
      duration INT NOT NULL,
      success TINYINT(1) NOT NULL,
      switched TINYINT(1) DEFAULT 0,
      error TEXT,
      model VARCHAR(255),
      stream TINYINT(1) DEFAULT 0,
      client_ip VARCHAR(45),
      user_agent VARCHAR(512) NULL,
      referer VARCHAR(512) NULL,
      origin VARCHAR(255) NULL,
      first_byte_ms INT,
      prompt_tokens INT,
      completion_tokens INT,
      total_tokens INT,
      cached_tokens INT,
      reasoning_tokens INT,
      audio_tokens INT,
      token_estimated TINYINT(1) DEFAULT 0,
      credits DOUBLE NULL,
      cost DOUBLE,
      switch_chain TEXT,
      is_test TINYINT(1) DEFAULT 0,
      created_at INT NOT NULL,
      FOREIGN KEY (endpoint_id) REFERENCES endpoints(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS request_bodies (
      log_id VARCHAR(36) PRIMARY KEY,
      request_body MEDIUMTEXT NULL,
      request_bytes INT NULL,
      request_truncated TINYINT(1) DEFAULT 0,
      response_body MEDIUMTEXT NULL,
      response_bytes INT NULL,
      response_truncated TINYINT(1) DEFAULT 0,
      created_at INT NOT NULL,
      KEY idx_request_bodies_created_at (created_at),
      FOREIGN KEY (log_id) REFERENCES request_logs(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS request_attempts (
      id VARCHAR(36) PRIMARY KEY,
      request_id VARCHAR(36),
      endpoint_id VARCHAR(36) NOT NULL,
      endpoint_name VARCHAR(255) NOT NULL,
      method VARCHAR(10) NOT NULL,
      path VARCHAR(1024) NOT NULL,
      status INT NOT NULL,
      duration INT NOT NULL,
      success TINYINT(1) NOT NULL,
      error TEXT,
      model VARCHAR(255),
      created_at INT NOT NULL,
      FOREIGN KEY (endpoint_id) REFERENCES endpoints(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS proxy_keys (
      id VARCHAR(36) PRIMARY KEY,
      name VARCHAR(100) NOT NULL UNIQUE,
      key_hash CHAR(64) NOT NULL UNIQUE,
      secret_key TEXT,
      key_display VARCHAR(255) DEFAULT '',
      allowed_models TEXT,
      endpoint_group VARCHAR(100) NOT NULL DEFAULT 'default',
      max_concurrent INT NOT NULL DEFAULT 1,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      created_at INT NOT NULL,
      updated_at INT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS login_attempts (
      login_key VARCHAR(512) PRIMARY KEY,
      failures INT NOT NULL DEFAULT 0,
      locked_until INT NOT NULL DEFAULT 0,
      updated_at INT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // 按日用量聚合表: 永不清理, 供"全部历史"统计使用, 与 30 天原始日志解耦
  await p.query(`
    CREATE TABLE IF NOT EXISTS usage_daily (
      id VARCHAR(36) PRIMARY KEY,
      day INT NOT NULL,
      endpoint_id VARCHAR(36) NOT NULL,
      model VARCHAR(255) NOT NULL DEFAULT '',
      requests INT NOT NULL DEFAULT 0,
      successful_requests INT NOT NULL DEFAULT 0,
      failed_requests INT NOT NULL DEFAULT 0,
      prompt_tokens BIGINT,
      cached_tokens BIGINT,
      completion_tokens BIGINT,
      total_tokens BIGINT,
      credits DOUBLE NULL,
      UNIQUE KEY uk_usage_day_ep_model (day, endpoint_id, model),
      KEY idx_usage_day (day),
      KEY idx_usage_model (model)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // 轻量 key/value 表: 记录 usage rollup 进度
  await p.query(`
    CREATE TABLE IF NOT EXISTS app_meta (
      meta_key VARCHAR(100) PRIMARY KEY,
      meta_value TEXT NOT NULL,
      updated_at INT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // 旧库 meta_value 为 VARCHAR(255), 存不下多模型费率 JSON; 统一扩为 TEXT
  await p.query('ALTER TABLE app_meta MODIFY COLUMN meta_value TEXT NOT NULL');

  await addColumnSafe(p, "ALTER TABLE endpoints ADD COLUMN endpoint_group VARCHAR(100) NOT NULL DEFAULT 'default' AFTER weight");
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN cached_tokens INT NULL AFTER total_tokens');
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN reasoning_tokens INT NULL AFTER cached_tokens');
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN audio_tokens INT NULL AFTER reasoning_tokens');
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN token_estimated TINYINT(1) DEFAULT 0 AFTER audio_tokens');
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN credits DOUBLE NULL AFTER token_estimated');
  await addColumnSafe(p, 'ALTER TABLE usage_daily ADD COLUMN credits DOUBLE NULL AFTER total_tokens');
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN proxy_key_id VARCHAR(36) NULL AFTER endpoint_name');
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN proxy_key_name VARCHAR(255) NULL AFTER proxy_key_id');
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN endpoint_group VARCHAR(100) NULL AFTER proxy_key_name');
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN user_agent VARCHAR(512) NULL AFTER client_ip');
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN referer VARCHAR(512) NULL AFTER user_agent');
  await addColumnSafe(p, 'ALTER TABLE request_logs ADD COLUMN origin VARCHAR(255) NULL AFTER referer');
  await addColumnSafe(p, "ALTER TABLE proxy_keys ADD COLUMN secret_key TEXT AFTER key_hash");
  await addColumnSafe(p, "ALTER TABLE proxy_keys ADD COLUMN key_display VARCHAR(255) DEFAULT '' AFTER secret_key");
  await createIndexSafe(p, 'CREATE INDEX idx_request_logs_created_at ON request_logs(created_at DESC)');
  await createIndexSafe(p, 'CREATE INDEX idx_endpoints_priority ON endpoints(priority ASC, weight DESC)');
  await createIndexSafe(p, 'CREATE INDEX idx_request_logs_request_id ON request_logs(request_id)');
  await createIndexSafe(p, 'CREATE INDEX idx_request_attempts_request_id ON request_attempts(request_id)');

  // 载入上次自动校准的模型积分费率（credit_rates 为 JSON）到内存
  try {
    const [rateRows] = await p.query("SELECT meta_value FROM app_meta WHERE meta_key = 'credit_rates'");
    const rawRates = (rateRows as Record<string, unknown>[])[0]?.meta_value;
    if (rawRates) setCalibratedCreditRates(JSON.parse(String(rawRates)) as Record<string, CreditRates>);
  } catch (error) {
    console.warn('[CREDIT] failed to load calibrated rates:', error);
  }

  const cleanupTimer = setInterval(() => { void cleanupOldLogs(); }, LOG_CLEANUP_INTERVAL_MS);
  cleanupTimer.unref?.();
  setTimeout(() => { void cleanupOldLogs(); }, 60_000).unref?.();

  // 定时从商汤账单自动校准各模型积分费率（延迟启动，避免与首请求抢资源）
  const calibrationInterval = Number(process.env.CREDIT_CALIBRATION_INTERVAL_MS || 6 * 60 * 60 * 1000);
  const runCalibration = () => {
    void import('./credit-calibration')
      .then((mod) => mod.calibrateCreditRates())
      .catch((error) => console.warn('[CREDIT] calibration failed:', error));
  };
  setTimeout(runCalibration, 20_000).unref?.();
  const calibrationTimer = setInterval(runCalibration, Math.max(60_000, calibrationInterval));
  calibrationTimer.unref?.();
}

export interface Endpoint {
  id: string;
  name: string;
  url: string;
  api_key: string;
  priority: number;
  weight: number;
  endpoint_group: string;
  enabled: boolean;
  healthy: boolean;
  last_check: number;
  error_count: number;
  cooldown_until?: number;
  created_at: number;
  updated_at: number;
  sensenova_account_id?: string;
  console_access_token?: string;
  console_access_expires_at?: number;
  console_refresh_token?: string;
}

export interface CreateEndpointInput {
  name: string;
  url: string;
  api_key: string;
  priority?: number;
  weight?: number;
  endpoint_group?: string;
  enabled?: boolean;
  sensenova_account_id?: string;
  console_access_token?: string;
  console_access_expires_at?: number;
  console_refresh_token?: string;
}

export interface UpdateEndpointInput {
  name?: string;
  url?: string;
  api_key?: string;
  priority?: number;
  weight?: number;
  endpoint_group?: string;
  enabled?: boolean;
  sensenova_account_id?: string;
  console_access_token?: string;
  console_access_expires_at?: number;
  console_refresh_token?: string;
}

export interface ProxyKey {
  id: string;
  name: string;
  key_hash: string;
  masked_key_display: string;
  secret_key?: string;
  secret_available: boolean;
  allowed_models: string[];
  endpoint_group: string;
  max_concurrent: number;
  enabled: boolean;
  created_at: number;
  updated_at: number;
}

export interface CreateProxyKeyInput {
  name: string;
  key_hash: string;
  secret?: string;
  allowed_models?: string[];
  endpoint_group?: string;
  max_concurrent?: number;
}

export interface UpdateProxyKeyInput {
  name?: string;
  allowed_models?: string[];
  endpoint_group?: string;
  max_concurrent?: number;
  enabled?: boolean;
}

function redactProxyKey(hash: string): string {
  return `${hash.slice(0, 8)}…`;
}

function formatProxyKeyDisplay(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 18) return `${secret.slice(0, 8)}…${secret.slice(-4)}`;
  return `${secret.slice(0, 12)}…${secret.slice(-6)}`;
}

function normalizeProxyKey(row: Record<string, unknown>, includeSecret = false): ProxyKey {
  let allowed_models: string[] = [];
  try { allowed_models = row.allowed_models ? JSON.parse(String(row.allowed_models)) : []; } catch { /* legacy malformed configuration */ }
  const keyHash = String(row.key_hash);
  const hasStoredSecret = Boolean(row.secret_key);
  let secretKey = '';
  if (includeSecret && hasStoredSecret) {
    try { secretKey = decryptSecret(String(row.secret_key)); } catch { secretKey = ''; }
  }
  return {
    id: String(row.id),
    name: String(row.name),
    key_hash: redactProxyKey(keyHash),
    masked_key_display: String(row.key_display || (secretKey ? formatProxyKeyDisplay(secretKey) : `sk-snp-${keyHash.slice(0, 12)}…${keyHash.slice(-4)}`)),
    secret_key: secretKey || undefined,
    secret_available: includeSecret ? Boolean(secretKey) : hasStoredSecret,
    allowed_models,
    endpoint_group: String(row.endpoint_group || 'default'),
    max_concurrent: Number(row.max_concurrent),
    enabled: Boolean(row.enabled),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

export async function getProxyKeys(includeSecret = false): Promise<ProxyKey[]> {
  const [rows] = await poolQuery('SELECT * FROM proxy_keys ORDER BY created_at DESC');
  return (rows as Record<string, unknown>[]).map(row => normalizeProxyKey(row, includeSecret));
}

export async function getProxyKeyById(id: string, includeSecret = false): Promise<ProxyKey | null> {
  const [rows] = await poolQuery('SELECT * FROM proxy_keys WHERE id = ?', [id]);
  const row = (rows as Record<string, unknown>[])[0];
  return row ? normalizeProxyKey(row, includeSecret) : null;
}

export async function getProxyKeyByHash(keyHash: string): Promise<ProxyKey | null> {
  const [rows] = await poolQuery('SELECT * FROM proxy_keys WHERE key_hash = ? AND enabled = 1', [keyHash]);
  const row = (rows as Record<string, unknown>[])[0];
  return row ? normalizeProxyKey(row) : null;
}

export async function createProxyKey(input: CreateProxyKeyInput): Promise<ProxyKey> {
  const db = await getDb();
  const id = uuidv4(); const now = Math.floor(Date.now() / 1000);
  const secretKey = input.secret ? encryptSecret(input.secret) : '';
  const keyDisplay = input.secret ? formatProxyKeyDisplay(input.secret) : '';
  await db.query('INSERT INTO proxy_keys (id, name, key_hash, secret_key, key_display, allowed_models, endpoint_group, max_concurrent, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)', [id, input.name, input.key_hash, secretKey, keyDisplay, JSON.stringify(input.allowed_models ?? []), input.endpoint_group?.trim() || 'default', Math.max(1, input.max_concurrent ?? 1), now, now]);
  const [rows] = await db.query('SELECT * FROM proxy_keys WHERE id = ?', [id]);
  const row = (rows as Record<string, unknown>[])[0];
  if (!row) throw new Error('Created proxy key could not be loaded');
  return normalizeProxyKey(row, true);
}

export async function updateProxyKey(id: string, input: UpdateProxyKeyInput): Promise<ProxyKey | null> {
  const db = await getDb();
  const existing = await getProxyKeyById(id);
  if (!existing) return null;
  const now = Math.floor(Date.now() / 1000);
  const updates: string[] = [];
  const values: unknown[] = [];
  if (input.name !== undefined) { updates.push('name = ?'); values.push(input.name.trim()); }
  if (input.allowed_models !== undefined) { updates.push('allowed_models = ?'); values.push(JSON.stringify(input.allowed_models.filter(Boolean))); }
  if (input.endpoint_group !== undefined) { updates.push('endpoint_group = ?'); values.push(input.endpoint_group.trim() || 'default'); }
  if (input.max_concurrent !== undefined) { updates.push('max_concurrent = ?'); values.push(Math.max(1, input.max_concurrent)); }
  if (input.enabled !== undefined) { updates.push('enabled = ?'); values.push(input.enabled ? 1 : 0); }
  if (updates.length === 0) return existing;
  updates.push('updated_at = ?');
  values.push(now);
  values.push(id);
  await db.query(`UPDATE proxy_keys SET ${updates.join(', ')} WHERE id = ?`, values);
  return getProxyKeyById(id);
}

export async function rotateProxyKeySecret(id: string, newSecret: string): Promise<ProxyKey | null> {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  const [result] = await db.query('UPDATE proxy_keys SET key_hash = ?, secret_key = ?, key_display = ?, updated_at = ? WHERE id = ?', [hashProxyKey(newSecret), encryptSecret(newSecret), formatProxyKeyDisplay(newSecret), now, id]);
  if (!(result as { affectedRows: number }).affectedRows) return null;
  return getProxyKeyById(id, true);
}

export async function deleteProxyKey(id: string): Promise<boolean> {
  const db = await getDb();
  const [result] = await db.query('DELETE FROM proxy_keys WHERE id = ?', [id]);
  return (result as { affectedRows: number }).affectedRows > 0;
}

export interface RequestLog {
  id: string;
  request_id?: string;
  endpoint_id: string;
  endpoint_name: string;
  proxy_key_id?: string;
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
  cost?: number;
  switch_chain?: string;
  is_test?: boolean;
  has_request_body?: boolean;
  created_at: number;
}

export type RequestBodyCapture = {
  request_body?: string | null;
  request_bytes?: number | null;
  request_truncated?: boolean;
};

export interface RequestBodyDetail {
  request_body: string;
  request_bytes?: number;
  request_truncated: boolean;
  limit_bytes: number;
}

export interface RequestAttempt {
  id: string;
  request_id?: string;
  endpoint_id: string;
  endpoint_name: string;
  method: string;
  path: string;
  status: number;
  duration: number;
  success: boolean;
  error?: string;
  model?: string;
  created_at: number;
}

export interface LoginAttempt {
  failures: number;
  locked_until: number;
}

function normalizeEndpoint(row: Record<string, unknown>): Endpoint {
  return {
    id: String(row.id),
    name: String(row.name),
    url: String(row.url),
    api_key: String(row.api_key),
    priority: Number(row.priority),
    weight: Number(row.weight),
    endpoint_group: row.endpoint_group ? String(row.endpoint_group) : 'default',
    enabled: Boolean(row.enabled),
    healthy: Boolean(row.healthy),
    last_check: Number(row.last_check),
    error_count: Number(row.error_count),
    cooldown_until: row.cooldown_until ? Number(row.cooldown_until) : undefined,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    sensenova_account_id: row.sensenova_account_id ? String(row.sensenova_account_id) : undefined,
    console_access_token: row.console_access_token ? String(row.console_access_token) : undefined,
    console_access_expires_at: row.console_access_expires_at ? Number(row.console_access_expires_at) : undefined,
    console_refresh_token: row.console_refresh_token ? String(row.console_refresh_token) : undefined,
  };
}

export async function pingDatabase(): Promise<boolean> {
  try {
    const db = await getDb();
    await db.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export async function getAllEndpoints(): Promise<Endpoint[]> {
  const [rows] = await poolQuery(
    'SELECT * FROM endpoints ORDER BY priority ASC, weight DESC'
  );
  return (rows as Record<string, unknown>[]).map(normalizeEndpoint);
}

export async function getEnabledEndpoints(): Promise<Endpoint[]> {
  const [rows] = await poolQuery(
    'SELECT * FROM endpoints WHERE enabled = 1 ORDER BY priority ASC, weight DESC'
  );
  return (rows as Record<string, unknown>[]).map(normalizeEndpoint);
}

export async function getAvailableEndpoints(endpointGroup?: string): Promise<Endpoint[]> {
  const groupCondition = endpointGroup ? ' AND endpoint_group = ?' : '';
  const [rows] = await poolQuery(
    `SELECT * FROM endpoints WHERE enabled = 1 AND (cooldown_until IS NULL OR cooldown_until <= UNIX_TIMESTAMP())${groupCondition} ORDER BY priority ASC, weight DESC`,
    endpointGroup ? [endpointGroup] : [],
  );
  return (rows as Record<string, unknown>[]).map(normalizeEndpoint);
}

export async function getHealthyEndpoints(endpointGroup?: string): Promise<Endpoint[]> {
  const groupCondition = endpointGroup ? ' AND endpoint_group = ?' : '';
  const [rows] = await poolQuery(
    `SELECT * FROM endpoints WHERE enabled = 1 AND healthy = 1 AND (cooldown_until IS NULL OR cooldown_until <= UNIX_TIMESTAMP())${groupCondition} ORDER BY priority ASC, weight DESC`,
    endpointGroup ? [endpointGroup] : [],
  );
  return (rows as Record<string, unknown>[]).map(normalizeEndpoint);
}

export async function getEndpoint(id: string): Promise<Endpoint | null> {
  const [rows] = await poolQuery(
    'SELECT * FROM endpoints WHERE id = ?',
    [id]
  );
  const row = (rows as Record<string, unknown>[])[0];
  return row ? normalizeEndpoint(row) : null;
}

export async function createEndpoint(input: CreateEndpointInput): Promise<Endpoint> {
  const db = await getDb();
  const id = uuidv4();
  const now = Math.floor(Date.now() / 1000);

  await db.query(
    `INSERT INTO endpoints (id, name, url, api_key, priority, weight, endpoint_group, enabled, healthy, sensenova_account_id, console_access_token, console_access_expires_at, console_refresh_token, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name,
      input.url.replace(/\/$/, ''),
      input.api_key,
      input.priority ?? 0,
      input.weight ?? 1,
      input.endpoint_group?.trim() || 'default',
      input.enabled ? 1 : 0,
      input.sensenova_account_id ?? null,
      input.console_access_token ?? null,
      input.console_access_expires_at ?? null,
      input.console_refresh_token ?? null,
      now,
      now,
    ]
  );

  return (await getEndpoint(id))!;
}

export async function updateEndpoint(id: string, input: UpdateEndpointInput): Promise<Endpoint | null> {
  const db = await getDb();
  const existing = await getEndpoint(id);
  if (!existing) return null;

  const now = Math.floor(Date.now() / 1000);
  const updates: string[] = [];
  const values: unknown[] = [];

  if (input.name !== undefined) { updates.push('name = ?'); values.push(input.name); }
  if (input.url !== undefined) { updates.push('url = ?'); values.push(input.url.replace(/\/$/, '')); }
  if (input.api_key !== undefined) { updates.push('api_key = ?'); values.push(input.api_key); }
  if (input.priority !== undefined) { updates.push('priority = ?'); values.push(input.priority); }
  if (input.weight !== undefined) { updates.push('weight = ?'); values.push(input.weight); }
  if (input.endpoint_group !== undefined) { updates.push('endpoint_group = ?'); values.push(input.endpoint_group.trim() || 'default'); }
  if (input.enabled !== undefined) { updates.push('enabled = ?'); values.push(input.enabled ? 1 : 0); }
  if (input.sensenova_account_id !== undefined) { updates.push('sensenova_account_id = ?'); values.push(input.sensenova_account_id || null); }
  if (input.console_access_token !== undefined) { updates.push('console_access_token = ?'); values.push(input.console_access_token || null); }
  if (input.console_access_expires_at !== undefined) { updates.push('console_access_expires_at = ?'); values.push(input.console_access_expires_at || null); }
  if (input.console_refresh_token !== undefined) { updates.push('console_refresh_token = ?'); values.push(input.console_refresh_token || null); }

  if (updates.length === 0) return existing;

  updates.push('updated_at = ?');
  values.push(now);
  values.push(id);

  await db.query(`UPDATE endpoints SET ${updates.join(', ')} WHERE id = ?`, values);
  return (await getEndpoint(id))!;
}

export async function updateEndpointQuotaTokens(id: string, accessToken: string, expiresAt: number, refreshToken?: string): Promise<void> {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  if (refreshToken) {
    await db.query(
      'UPDATE endpoints SET console_access_token = ?, console_access_expires_at = ?, console_refresh_token = ?, updated_at = ? WHERE id = ?',
      [accessToken, expiresAt, refreshToken, now, id]
    );
    return;
  }
  await db.query(
    'UPDATE endpoints SET console_access_token = ?, console_access_expires_at = ?, updated_at = ? WHERE id = ?',
    [accessToken, expiresAt, now, id]
  );
}

export async function deleteEndpoint(id: string): Promise<boolean> {
  const db = await getDb();
  const [result] = await db.query('DELETE FROM endpoints WHERE id = ?', [id]);
  return (result as mysql.ResultSetHeader).affectedRows > 0;
}

export async function markHealthy(id: string): Promise<void> {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  await db.query(
    'UPDATE endpoints SET healthy = 1, error_count = 0, cooldown_until = 0, last_check = ?, updated_at = ? WHERE id = ?',
    [now, now, id]
  );
}

export async function markRateLimited(id: string, cooldownSeconds = 60): Promise<void> {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  await db.query(
    'UPDATE endpoints SET cooldown_until = ?, last_check = ?, updated_at = ? WHERE id = ?',
    [now + cooldownSeconds, now, now, id]
  );
}

export async function markUnhealthy(id: string): Promise<void> {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  await db.query(
    'UPDATE endpoints SET healthy = 0, error_count = error_count + 1, last_check = ?, updated_at = ? WHERE id = ?',
    [now, now, id]
  );
}

export async function addLog(log: Omit<RequestLog, 'id' | 'created_at'> & RequestBodyCapture): Promise<string> {
  const db = await getDb();
  const id = uuidv4();
  const now = Math.floor(Date.now() / 1000);
  const clip = (value: string | undefined, max: number) => (value ? value.slice(0, max) : null);
  const credits = log.credits ?? estimateCredits(log.model, log.prompt_tokens, log.cached_tokens, log.completion_tokens);

  await db.query(
    `INSERT INTO request_logs (id, request_id, endpoint_id, endpoint_name, proxy_key_id, proxy_key_name, endpoint_group, method, path, status, duration, success, switched, error, model, stream, client_ip, user_agent, referer, origin, first_byte_ms, prompt_tokens, completion_tokens, total_tokens, cached_tokens, reasoning_tokens, audio_tokens, token_estimated, credits, cost, switch_chain, is_test, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id, log.request_id ?? null, log.endpoint_id, log.endpoint_name, log.proxy_key_id ?? null, log.proxy_key_name ?? null, log.endpoint_group ?? null,
      log.method, log.path, log.status,
      log.duration, log.success ? 1 : 0, log.switched ? 1 : 0, log.error ?? null,
      log.model ?? null, log.stream ? 1 : 0, log.client_ip ?? null,
      clip(log.user_agent, 512), clip(log.referer, 512), clip(log.origin, 255),
      log.first_byte_ms ?? null, log.prompt_tokens ?? null,
      log.completion_tokens ?? null, log.total_tokens ?? null,
      log.cached_tokens ?? null, log.reasoning_tokens ?? null, log.audio_tokens ?? null,
      log.token_estimated ? 1 : 0,
      credits ?? null,
      log.cost ?? null, log.switch_chain ?? null, log.is_test ? 1 : 0, now,
    ]
  );

  if (log.request_body != null || log.request_bytes != null) {
    try {
      await db.query(
        `INSERT INTO request_bodies (log_id, request_body, request_bytes, request_truncated, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE request_body = VALUES(request_body), request_bytes = VALUES(request_bytes), request_truncated = VALUES(request_truncated)`,
        [id, log.request_body ?? null, log.request_bytes ?? null, log.request_truncated ? 1 : 0, now]
      );
    } catch (error) {
      console.warn('[DB] request body capture failed:', error);
    }
  }

  return id;
}

export async function addRequestAttempt(attempt: Omit<RequestAttempt, 'id' | 'created_at'>): Promise<string> {
  const db = await getDb();
  const id = uuidv4();
  await db.query(
    `INSERT INTO request_attempts (id, request_id, endpoint_id, endpoint_name, method, path, status, duration, success, error, model, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id, attempt.request_id ?? null, attempt.endpoint_id, attempt.endpoint_name,
      attempt.method, attempt.path, attempt.status, attempt.duration, attempt.success ? 1 : 0,
      attempt.error ?? null, attempt.model ?? null, Math.floor(Date.now() / 1000),
    ]
  );
  return id;
}

export async function updateRequestAttempt(id: string, update: { status: number; success: boolean; error?: string; duration: number }): Promise<void> {
  const db = await getDb();
  await db.query(
    'UPDATE request_attempts SET status = ?, success = ?, error = ?, duration = ? WHERE id = ?',
    [update.status, update.success ? 1 : 0, update.error ?? null, update.duration, id]
  );
}

export async function getAttemptsForRequest(requestId: string): Promise<RequestAttempt[]> {
  const [rows] = await poolQuery(
    'SELECT * FROM request_attempts WHERE request_id = ? ORDER BY created_at ASC',
    [requestId]
  );
  return (rows as Record<string, unknown>[]).map(row => ({
    id: String(row.id),
    request_id: row.request_id ? String(row.request_id) : undefined,
    endpoint_id: String(row.endpoint_id),
    endpoint_name: String(row.endpoint_name),
    method: String(row.method),
    path: String(row.path),
    status: Number(row.status),
    duration: Number(row.duration),
    success: Boolean(row.success),
    error: row.error ? String(row.error) : undefined,
    model: row.model ? String(row.model) : undefined,
    created_at: Number(row.created_at),
  })) as RequestAttempt[];
}

export async function getLoginAttempt(loginKey: string): Promise<LoginAttempt | null> {
  const [rows] = await poolQuery(
    'SELECT failures, locked_until FROM login_attempts WHERE login_key = ?',
    [loginKey]
  );
  const row = (rows as Record<string, unknown>[])[0];
  if (!row) return null;
  return {
    failures: Number(row.failures),
    locked_until: Number(row.locked_until),
  };
}

export async function recordLoginFailure(loginKey: string, maxFailures: number, lockSeconds: number): Promise<LoginAttempt> {
  const db = await getDb();
  const current = await getLoginAttempt(loginKey);
  const now = Math.floor(Date.now() / 1000);
  const failures = current && current.locked_until <= now ? current.failures + 1 : (current?.failures ?? 0) + 1;
  const lockedUntil = failures >= maxFailures ? now + lockSeconds : 0;

  if (current) {
    await db.query(
      'UPDATE login_attempts SET failures = ?, locked_until = ?, updated_at = ? WHERE login_key = ?',
      [failures, lockedUntil, now, loginKey]
    );
  } else {
    await db.query(
      'INSERT INTO login_attempts (login_key, failures, locked_until, updated_at) VALUES (?, ?, ?, ?)',
      [loginKey, failures, lockedUntil, now]
    );
  }
  return { failures, locked_until: lockedUntil };
}

export async function clearLoginAttempt(loginKey: string): Promise<void> {
  const db = await getDb();
  await db.query('DELETE FROM login_attempts WHERE login_key = ?', [loginKey]);
}

export async function getLogs(page: number, pageSize: number): Promise<{ logs: RequestLog[]; total: number }> {
  const db = await getDb();
  const [countRows] = await db.query('SELECT COUNT(*) AS count FROM request_logs');
  const total = Number((countRows as Record<string, unknown>[])[0].count);
  const [rows] = await db.query(
    `SELECT r.*, (rb.request_body IS NOT NULL) AS has_request_body
     FROM request_logs r
     LEFT JOIN request_bodies rb ON rb.log_id = r.id
     ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`,
    [pageSize, (page - 1) * pageSize]
  );
  const logs = (rows as Record<string, unknown>[]).map(r => ({
    id: String(r.id),
    request_id: r.request_id ? String(r.request_id) : undefined,
    endpoint_id: String(r.endpoint_id),
    endpoint_name: String(r.endpoint_name),
    proxy_key_id: r.proxy_key_id ? String(r.proxy_key_id) : undefined,
    proxy_key_name: r.proxy_key_name ? String(r.proxy_key_name) : undefined,
    endpoint_group: r.endpoint_group ? String(r.endpoint_group) : undefined,
    method: String(r.method),
    path: String(r.path),
    status: Number(r.status),
    duration: Number(r.duration),
    success: Boolean(r.success),
    switched: Boolean(r.switched),
    error: r.error ? String(r.error) : undefined,
    model: r.model ? String(r.model) : undefined,
    stream: Boolean(r.stream),
    client_ip: r.client_ip ? String(r.client_ip) : undefined,
    user_agent: r.user_agent ? String(r.user_agent) : undefined,
    referer: r.referer ? String(r.referer) : undefined,
    origin: r.origin ? String(r.origin) : undefined,
    first_byte_ms: r.first_byte_ms ? Number(r.first_byte_ms) : undefined,
    prompt_tokens: r.prompt_tokens ? Number(r.prompt_tokens) : undefined,
    completion_tokens: r.completion_tokens ? Number(r.completion_tokens) : undefined,
    total_tokens: r.total_tokens !== null ? Number(r.total_tokens) : undefined,
    cached_tokens: r.cached_tokens !== null ? Number(r.cached_tokens) : undefined,
    reasoning_tokens: r.reasoning_tokens !== null ? Number(r.reasoning_tokens) : undefined,
    audio_tokens: r.audio_tokens !== null ? Number(r.audio_tokens) : undefined,
    token_estimated: Boolean(r.token_estimated),
    credits: r.credits !== null && r.credits !== undefined ? Number(r.credits) : undefined,
    cost: r.cost ? Number(r.cost) : undefined,
    switch_chain: r.switch_chain ? String(r.switch_chain) : undefined,
    is_test: Boolean(r.is_test),
    has_request_body: Boolean(r.has_request_body),
    created_at: Number(r.created_at),
  }));
  return { logs, total };
}

export async function getRequestBody(logId: string): Promise<RequestBodyDetail | null> {
  const db = await getDb();
  const [rows] = await db.query(
    'SELECT request_body, request_bytes, request_truncated FROM request_bodies WHERE log_id = ?',
    [logId]
  );
  const row = (rows as Record<string, unknown>[])[0];
  if (!row || row.request_body == null) return null;
  return {
    request_body: String(row.request_body),
    request_bytes: row.request_bytes != null ? Number(row.request_bytes) : undefined,
    request_truncated: Boolean(row.request_truncated),
    limit_bytes: BODY_CAPTURE_LIMIT_BYTES,
  };
}

export interface UsageStatsFilters {
  since?: number;
  endpointId?: string;
  model?: string;
}

function cacheHitRate(cached: number | null, prompt: number | null): number | null {
  if (cached === null || prompt === null || prompt <= 0) return null;
  return cached / prompt;
}

export interface UsageStats {
  total_requests: number;
  successful_requests: number;
  failed_requests: number;
  prompt_tokens: number | null;
  cached_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  credits: number | null;
  cache_hit_rate: number | null;
  by_model: Array<{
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
  }>;
}

export async function getUsageStats(filters: UsageStatsFilters = {}): Promise<UsageStats> {
  const db = await getDb();

  // request_logs 条件(非"全部历史"直接用原始表; "全部历史"仅取今日未聚合部分)
  const rlConditions = ['is_test = 0'];
  const rlValues: unknown[] = [];
  if (filters.since !== undefined) { rlConditions.push('created_at >= ?'); rlValues.push(filters.since); }
  if (filters.endpointId) { rlConditions.push('endpoint_id = ?'); rlValues.push(filters.endpointId); }
  if (filters.model) {
    if (filters.model === '未知模型') rlConditions.push("(model IS NULL OR model = '')");
    else { rlConditions.push('model = ?'); rlValues.push(filters.model); }
  }
  const rlWhere = rlConditions.join(' AND ');

  // usage_daily 条件(按日聚合表, model 已归一化为 '未知模型')
  const udConditions: string[] = [];
  const udValues: unknown[] = [];
  if (filters.endpointId) { udConditions.push('endpoint_id = ?'); udValues.push(filters.endpointId); }
  if (filters.model) {
    if (filters.model === '未知模型') udConditions.push("model = '未知模型'");
    else { udConditions.push('model = ?'); udValues.push(filters.model); }
  }
  const udWhere = udConditions.length ? `WHERE ${udConditions.join(' AND ')}` : '';

  let summary: Record<string, number | null> = {};
  let byModelRows: Record<string, unknown>[] = [];

  if (filters.since === undefined) {
    // 全部历史: 已完成的自然日来自 usage_daily(永不清理), 今日来自 request_logs
    const today = localDayOf(Math.floor(Date.now() / 1000));
    const todayStart = localDayStartUtc(today);
    const todayConditions = [...rlConditions, 'created_at >= ?'];
    const todayValues = [...rlValues, todayStart];
    const todayWhere = todayConditions.join(' AND ');

    const [summaryRows] = await db.query(`
      SELECT
        COALESCE(SUM(requests), 0) AS total_requests,
        COALESCE(SUM(successful_requests), 0) AS successful_requests,
        COALESCE(SUM(failed_requests), 0) AS failed_requests,
        SUM(prompt_tokens) AS prompt_tokens,
        SUM(cached_tokens) AS cached_tokens,
        SUM(completion_tokens) AS completion_tokens,
        SUM(total_tokens) AS total_tokens,
        SUM(credits) AS credits
      FROM (
        SELECT requests, successful_requests, failed_requests, prompt_tokens, cached_tokens, completion_tokens, total_tokens, credits
        FROM usage_daily ${udWhere}
        UNION ALL
        SELECT COUNT(*) AS requests,
          SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS successful_requests,
          SUM(CASE WHEN success = 1 THEN 0 ELSE 1 END) AS failed_requests,
          SUM(prompt_tokens) AS prompt_tokens,
          SUM(cached_tokens) AS cached_tokens,
          SUM(completion_tokens) AS completion_tokens,
          SUM(total_tokens) AS total_tokens,
          SUM(credits) AS credits
        FROM request_logs WHERE ${todayWhere}
      ) t
    `, [...udValues, ...todayValues]);
    const summaryRow = (summaryRows as Record<string, unknown>[])[0];
    summary = {};
    for (const key of Object.keys(summaryRow)) summary[key] = summaryRow[key] !== null ? Number(summaryRow[key]) : null;

    const [modelRows] = await db.query(`
      SELECT model,
        SUM(requests) AS requests,
        SUM(successful_requests) AS successful_requests,
        SUM(failed_requests) AS failed_requests,
        SUM(prompt_tokens) AS prompt_tokens,
        SUM(cached_tokens) AS cached_tokens,
        SUM(completion_tokens) AS completion_tokens,
        SUM(total_tokens) AS total_tokens,
        SUM(credits) AS credits
      FROM (
        SELECT model, requests, successful_requests, failed_requests, prompt_tokens, cached_tokens, completion_tokens, total_tokens, credits
        FROM usage_daily ${udWhere}
        UNION ALL
        SELECT COALESCE(NULLIF(model, ''), '未知模型') AS model,
          COUNT(*) AS requests,
          SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS successful_requests,
          SUM(CASE WHEN success = 1 THEN 0 ELSE 1 END) AS failed_requests,
          SUM(prompt_tokens) AS prompt_tokens,
          SUM(cached_tokens) AS cached_tokens,
          SUM(completion_tokens) AS completion_tokens,
          SUM(total_tokens) AS total_tokens,
          SUM(credits) AS credits
        FROM request_logs WHERE ${todayWhere}
        GROUP BY COALESCE(NULLIF(model, ''), '未知模型')
      ) t
      GROUP BY model ORDER BY requests DESC
    `, [...udValues, ...todayValues]);
    byModelRows = modelRows as Record<string, unknown>[];
  } else {
    const [summaryRows] = await db.query(`
      SELECT COUNT(*) AS total_requests,
        SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS successful_requests,
        SUM(CASE WHEN success = 1 THEN 0 ELSE 1 END) AS failed_requests,
        SUM(prompt_tokens) AS prompt_tokens,
        SUM(cached_tokens) AS cached_tokens,
        SUM(completion_tokens) AS completion_tokens,
        SUM(total_tokens) AS total_tokens,
        SUM(credits) AS credits
      FROM request_logs WHERE ${rlWhere}
    `, rlValues);
    const summaryRow = (summaryRows as Record<string, unknown>[])[0];
    summary = {};
    for (const key of Object.keys(summaryRow)) summary[key] = summaryRow[key] !== null ? Number(summaryRow[key]) : null;

    const [modelRows] = await db.query(`
      SELECT COALESCE(NULLIF(model, ''), '未知模型') AS model,
        COUNT(*) AS requests,
        SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS successful_requests,
        SUM(CASE WHEN success = 1 THEN 0 ELSE 1 END) AS failed_requests,
        SUM(prompt_tokens) AS prompt_tokens,
        SUM(cached_tokens) AS cached_tokens,
        SUM(completion_tokens) AS completion_tokens,
        SUM(total_tokens) AS total_tokens,
        SUM(credits) AS credits
      FROM request_logs WHERE ${rlWhere}
      GROUP BY COALESCE(NULLIF(model, ''), '未知模型') ORDER BY requests DESC
    `, rlValues);
    byModelRows = modelRows as Record<string, unknown>[];
  }

  const by_model = byModelRows.map(row => {
    const promptTokens = row.prompt_tokens !== null ? Number(row.prompt_tokens) : null;
    const cachedTokens = row.cached_tokens !== null ? Number(row.cached_tokens) : null;
    return {
      model: String(row.model),
      requests: Number(row.requests),
      successful_requests: Number(row.successful_requests),
      failed_requests: Number(row.failed_requests),
      prompt_tokens: promptTokens,
      cached_tokens: cachedTokens,
      completion_tokens: row.completion_tokens !== null ? Number(row.completion_tokens) : null,
      total_tokens: row.total_tokens !== null ? Number(row.total_tokens) : null,
      credits: row.credits !== null && row.credits !== undefined ? Number(row.credits) : null,
      cache_hit_rate: cacheHitRate(cachedTokens, promptTokens),
    };
  });

  return {
    total_requests: summary.total_requests ?? 0,
    successful_requests: summary.successful_requests ?? 0,
    failed_requests: summary.failed_requests ?? 0,
    prompt_tokens: summary.prompt_tokens ?? null,
    cached_tokens: summary.cached_tokens ?? null,
    completion_tokens: summary.completion_tokens ?? null,
    total_tokens: summary.total_tokens ?? null,
    credits: summary.credits ?? null,
    cache_hit_rate: cacheHitRate(summary.cached_tokens ?? null, summary.prompt_tokens ?? null),
    by_model,
  };
}

export async function getLoggedModels(): Promise<string[]> {
  const [rows] = await poolQuery(`
    SELECT model FROM (
      SELECT COALESCE(NULLIF(model, ''), '未知模型') AS model FROM usage_daily
      UNION
      SELECT COALESCE(NULLIF(model, ''), '未知模型') AS model FROM request_logs WHERE is_test = 0
    ) t ORDER BY model
  `);
  return (rows as { model: string }[]).map(row => row.model);
}

export interface UsageTrendPoint {
  bucket: number;
  model: string;
  requests: number;
  total_tokens: number;
  prompt_tokens: number;
  cached_tokens: number;
}

export async function getUsageTrends(since: number, bucketSeconds: number): Promise<UsageTrendPoint[]> {
  const [rows] = await poolQuery(`
    SELECT FLOOR(created_at / ?) * ? AS bucket,
      COALESCE(NULLIF(model, ''), '未知模型') AS model,
      COUNT(*) AS requests,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
      COALESCE(SUM(cached_tokens), 0) AS cached_tokens
    FROM request_logs
    WHERE is_test = 0 AND created_at >= ?
    GROUP BY FLOOR(created_at / ?) * ?, COALESCE(NULLIF(model, ''), '未知模型')
    ORDER BY bucket ASC, model ASC
  `, [bucketSeconds, bucketSeconds, since, bucketSeconds, bucketSeconds]);
  return (rows as Record<string, unknown>[]).map(row => ({
    bucket: Number(row.bucket), model: String(row.model), requests: Number(row.requests), total_tokens: Number(row.total_tokens),
    prompt_tokens: Number(row.prompt_tokens), cached_tokens: Number(row.cached_tokens),
  }));
}
