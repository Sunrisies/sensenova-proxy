import { getCalibratedCreditRates, type CreditRates } from './credits';
import { getEnabledEndpoints, saveCreditRateCalibration } from './db';
import { fetchEndpointUsageRecords, type UsageRecord } from './quota';

const LOOKBACK_SECONDS = 14 * 24 * 60 * 60;
const MAX_RECORDS_PER_ENDPOINT = Number(process.env.CREDIT_CALIBRATION_MAX_RECORDS || 1200);

interface Sample {
  x1: number; // 未缓存输入
  x2: number; // 缓存命中
  x3: number; // 输出
  y: number; // 积分
}

function toSample(record: UsageRecord): Sample | null {
  const input = Number(record.input_tokens ?? 0);
  const cacheRead = Math.max(0, Number(record.cache_read_tokens ?? 0));
  const output = Math.max(0, Number(record.output_tokens ?? 0));
  const credits = Number(record.total_credits ?? 0);
  if (![input, cacheRead, output, credits].every(Number.isFinite)) return null;
  if (credits <= 0 || input + cacheRead + output <= 0) return null;
  const boundedCache = Math.min(cacheRead, input);
  return { x1: Math.max(0, input - boundedCache), x2: boundedCache, x3: output, y: credits };
}

function solve3x3(matrix: number[][], vector: number[]): number[] | null {
  const m = matrix.map((row, index) => [...row, vector[index]]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let row = col + 1; row < 3; row++) {
      if (Math.abs(m[row][col]) > Math.abs(m[pivot][col])) pivot = row;
    }
    if (Math.abs(m[pivot][col]) < 1e-12) return null;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const diag = m[col][col];
    for (let k = col; k < 4; k++) m[col][k] /= diag;
    for (let row = 0; row < 3; row++) {
      if (row === col) continue;
      const factor = m[row][col];
      if (factor === 0) continue;
      for (let k = col; k < 4; k++) m[row][k] -= factor * m[col][k];
    }
  }
  return [m[0][3], m[1][3], m[2][3]];
}

/** 用逐笔账单最小二乘拟合：credits = 未缓存输入*input + 缓存命中*cacheRead + 输出*output */
function fitRates(records: UsageRecord[]): CreditRates | null {
  const samples = records.map(toSample).filter((sample): sample is Sample => sample !== null);
  if (samples.length < 4) return null;
  const matrix = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const vector = [0, 0, 0];
  for (const { x1, x2, x3, y } of samples) {
    const x = [x1, x2, x3];
    for (let i = 0; i < 3; i++) {
      vector[i] += x[i] * y;
      for (let j = 0; j < 3; j++) matrix[i][j] += x[i] * x[j];
    }
  }
  // 三个维度都必须有变化，否则无法区分费率（例如全是无缓存样本时拟合不出缓存费率）
  if (!(matrix[0][0] > 0 && matrix[1][1] > 0 && matrix[2][2] > 0)) return null;
  const solution = solve3x3(matrix, vector);
  if (!solution) return null;
  const [input, cacheRead, output] = solution;
  if (![input, cacheRead, output].every((rate) => Number.isFinite(rate) && rate > 0 && rate <= 1)) return null;
  let maxError = 0;
  let maxY = 0;
  for (const { x1, x2, x3, y } of samples) {
    const predicted = x1 * input + x2 * cacheRead + x3 * output;
    maxError = Math.max(maxError, Math.abs(predicted - y));
    maxY = Math.max(maxY, y);
  }
  if (maxError > Math.max(1e-4, maxY * 1e-4)) return null;
  return {
    input: Number(input.toPrecision(6)),
    cacheRead: Number(cacheRead.toPrecision(6)),
    output: Number(output.toPrecision(6)),
  };
}

/** 从商汤逐笔账单反推并保存各模型积分费率；只更新能成功拟合的模型。 */
export async function calibrateCreditRates(): Promise<{ updated: string[]; totalRecords: number }> {
  const endpoints = await getEnabledEndpoints();
  const end = Math.floor(Date.now() / 1000);
  const start = end - LOOKBACK_SECONDS;
  const records: UsageRecord[] = [];
  for (const endpoint of endpoints) {
    if (!endpoint.sensenova_account_id || !endpoint.console_access_token) continue;
    try {
      const list = await fetchEndpointUsageRecords(endpoint, start, end, MAX_RECORDS_PER_ENDPOINT);
      records.push(...list);
    } catch (error) {
      console.warn(`[CREDIT] calibration fetch failed for ${endpoint.name}:`, error instanceof Error ? error.message : error);
    }
  }
  if (records.length === 0) {
    console.log('[CREDIT] calibration skipped: no usage records');
    return { updated: [], totalRecords: 0 };
  }

  const groups = new Map<string, UsageRecord[]>();
  for (const record of records) {
    const model = record.model_id;
    if (!model) continue;
    const list = groups.get(model);
    if (list) list.push(record); else groups.set(model, [record]);
  }

  const next: Record<string, CreditRates> = { ...getCalibratedCreditRates() };
  const updated: string[] = [];
  for (const [model, list] of groups) {
    const fitted = fitRates(list);
    if (!fitted) continue;
    next[model] = fitted;
    updated.push(model);
  }
  if (updated.length === 0) {
    console.log('[CREDIT] calibration produced no updates');
    return { updated, totalRecords: records.length };
  }
  await saveCreditRateCalibration(next, Math.floor(Date.now() / 1000));
  console.log(`[CREDIT] calibrated rates updated: ${updated.join(', ')} (records=${records.length})`);
  return { updated, totalRecords: records.length };
}
