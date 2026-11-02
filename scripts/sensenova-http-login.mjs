// 商汤账号密码纯 HTTP 登录 → OAuth access_token → 按 tenant_id 写回 DB。
// 完全复现前端: JWE(RSA-OAEP SHA1 + A256GCM) 加密密码 + OAuth2 PKCE 授权码流程。不依赖浏览器。
// 前提: .env 设置 SENSENOVA_ACCOUNTS_JSON=[{"username":"..","password":".."},...]
// 用法: node --env-file=.env scripts/sensenova-http-login.mjs
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import mysql from 'mysql2/promise';

const REDIRECT = 'https://platform.sensenova.cn';
const CLIENT_ID = 'nova';
const SCOPE = 'openid offline offline_access';
const ACCOUNTS = JSON.parse(process.env.SENSENOVA_ACCOUNTS_JSON || '[]');

// ---- JWE compact: alg=RSA-OAEP(SHA-1), enc=A256GCM (与前端一致) ----
const b64u = (buf) => Buffer.from(buf).toString('base64url').replace(/=+$/, '');
const b64uStr = (s) => b64u(Buffer.from(s, 'utf8'));
function jweEncrypt(plain, publicKey) {
  const header = b64uStr(JSON.stringify({ alg: 'RSA-OAEP', enc: 'A256GCM' }));
  const cek = crypto.randomBytes(32);
  const ek = crypto.publicEncrypt({ key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, cek);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', cek, iv);
  c.setAAD(Buffer.from(header, 'utf8'));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [header, b64u(ek), b64u(iv), b64u(ct), b64u(c.getAuthTag())].join('.');
}

// ---- 简易 cookie jar ----
const jar = new Map();
function storeCookies(res) {
  let set = [];
  try { set = res.headers.getSetCookie ? res.headers.getSetCookie() : []; } catch { /* ignore */ }
  if (set.length === 0) { const raw = res.headers.get('set-cookie'); if (raw) set = [raw]; }
  for (const c of set) {
    const pair = c.split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}
const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
async function get(url) {
  const res = await fetch(url, { redirect: 'manual', headers: { cookie: cookieHeader() } });
  storeCookies(res);
  return res;
}
async function postJson(url, body) {
  const res = await fetch(url, { method: 'POST', redirect: 'manual', headers: { cookie: cookieHeader(), 'content-type': 'application/json' }, body: JSON.stringify(body) });
  storeCookies(res);
  return res;
}
const loc = (res) => res.headers.get('location') || '';

// ---- 纯 HTTP 登录流程 (OAuth2 PKCE) ----
export async function login(account) {
  jar.clear(); // 每次登录用独立 cookie 环境, 避免上一账号残留污染
  const jwks = await (await fetch('https://signin.sensecore.cn/.well-known/jwks.json')).json();
  const jwk = jwks.keys.find((k) => k.kid === 'public:hydra.openid.id-token');
  if (!jwk) throw new Error('no enc public key in jwks');
  const publicKey = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });

  const codeVerifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = b64u(crypto.createHash('sha256').update(codeVerifier).digest());
  const state = crypto.randomBytes(12).toString('base64url');
  const qs = `client_id=${CLIENT_ID}&response_type=code&code_challenge=${codeChallenge}&code_challenge_method=S256&redirect_uri=${encodeURIComponent(REDIRECT)}&state=${state}&scope=${encodeURIComponent(SCOPE)}`;

  let res = await get(`https://platform.sensenova.cn/oauth2/auth?${qs}`);
  const loginChallenge = (loc(res).match(/login_challenge=([^&]+)/) || [])[1];
  if (!loginChallenge) throw new Error('no login_challenge, status=' + res.status + ' loc=' + loc(res));

  // 访问登录页建立 session/CSRF cookie, 否则后续 consent 可能报 request_forbidden(CSRF)
  await get(`https://platform.sensenova.cn/login?login_challenge=${loginChallenge}`);
  await get(`https://iam.sensecoreapi.cn/iam/authn/v1/auth/checkChallenge?challenge=${loginChallenge}`);

  const password = jweEncrypt(account.password, publicKey);
  res = await postJson('https://iam.sensecoreapi.cn/iam/authn/v1/auth/nova/login', {
    username: account.username, password, challenge: loginChallenge, is_encrypt: true,
  });
  let next = '';
  if (res.status >= 300 && res.status < 400) next = loc(res);
  else {
    const text = await res.text();
    try { const j = JSON.parse(text); next = j.redirect || j.url || j.redirect_url || j.location || ''; } catch { next = text; }
  }
  if (!next) throw new Error('login resp no redirect: status=' + res.status);

  res = await get(next.startsWith('http') ? next : `https://platform.sensenova.cn${next}`);
  const consentChallenge = (loc(res).match(/consent_challenge=([^&]+)/) || [])[1];
  if (!consentChallenge) throw new Error('no consent_challenge, status=' + res.status + ' loc=' + loc(res));
  res = await get(`https://iam.sensecoreapi.cn/iam/authn/v1/auth/consent?consent_challenge=${consentChallenge}`);
  const consentNext = loc(res);
  if (!consentNext) throw new Error('consent no redirect, status=' + res.status);

  res = await get(consentNext);
  const code = (loc(res).match(/[?&]code=([^&]+)/) || [])[1];
  if (!code) throw new Error('no code, status=' + res.status + ' loc=' + loc(res));

  const body = new URLSearchParams({ code, redirect_uri: REDIRECT, code_verifier: codeVerifier, state, client_id: CLIENT_ID, grant_type: 'authorization_code' });
  res = await fetch('https://platform.sensenova.cn/oauth2/token', { method: 'POST', redirect: 'manual', headers: { cookie: cookieHeader(), 'content-type': 'application/x-www-form-urlencoded' }, body });
  const tok = await res.json();
  if (!tok.access_token) throw new Error('no access_token: ' + JSON.stringify(tok).slice(0, 300));
  return { access_token: tok.access_token, refresh_token: tok.refresh_token || '' };
}

// ---- 复刻 src/lib/crypto.ts: AES-256-GCM 加密存储 ----
const tokenEncKey = process.env.TOKEN_ENCRYPTION_KEY;
if (!tokenEncKey || tokenEncKey.length < 16) {
  throw new Error('TOKEN_ENCRYPTION_KEY 未设置或少于 16 字符, 无法加密积分池凭据');
}
const encKey = crypto.createHash('sha256').update(tokenEncKey).digest();
function encryptSecret(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const enc = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), enc.toString('base64url')].join('.');
}
function decodeJwt(token) {
  const p = token.split('.')[1];
  return JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/') + (p.length % 4 ? '='.repeat(4 - p.length % 4) : ''), 'base64').toString('utf8'));
}

async function main() {
  if (ACCOUNTS.length === 0) throw new Error('未配置 SENSENOVA_ACCOUNTS_JSON');
  const pool = mysql.createPool({
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'sensenova_proxy',
    charset: 'utf8mb4',
    ssl: process.env.MYSQL_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  });

  const testIndex = process.env.SENSENOVA_TEST_INDEX;
  const list = testIndex !== undefined ? [ACCOUNTS[Number(testIndex)]] : ACCOUNTS;
  for (const acc of list) {
    const { username } = acc;
    console.log(`登录账号: ${username}`);
    try {
      const { access_token: token } = await login(acc);
      const claims = decodeJwt(token);
      const tenantId = claims.ext?.tenant_id || claims.tenant_id || claims.sub;
      const remaining = Math.floor((claims.exp - Date.now() / 1000) / 60);
      console.log(`  [${username}] OK tenant=${tenantId} 剩余 ${remaining} 分钟`);
      const [rows] = await pool.query('SELECT id, name FROM endpoints WHERE sensenova_account_id = ?', [tenantId]);
      if (rows.length === 0) { console.log(`  [${username}] 无匹配端点(tenant=${tenantId}), 未更新`); continue; }
      for (const r of rows) {
        await pool.query(
          'UPDATE endpoints SET console_access_token = ?, console_access_expires_at = ?, updated_at = ? WHERE id = ?',
          [encryptSecret(token), claims.exp, Math.floor(Date.now() / 1000), r.id],
        );
        console.log(`  [${username}] 已更新端点 [${r.id}] ${r.name}`);
      }
    } catch (e) {
      console.log(`  [${username}] 失败: ${e instanceof Error ? e.message : e}`);
    }
  }
  await pool.end();
  console.log('完成。');
}

// 仅直接运行时执行(被 import 时不触发), 便于其他脚本复用 login()
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error('脚本失败:', e.message); process.exitCode = 1; });
}
