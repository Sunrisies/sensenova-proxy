#!/usr/bin/env node

import { createHash, createDecipheriv } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

const CDP_PORT = Number(process.env.SENSENOVA_CDP_PORT || 9222);
const STORAGE_KEY = 'NOVA_AUTH:nova:login';
const PROFILE_DIR = `${process.env.LOCALAPPDATA || process.cwd()}\\SenseNova-Token-Importer\\ChromeProfile`;

function findChrome() {
  const candidates = [
    process.env.PROGRAMFILES && `${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
    process.env['PROGRAMFILES(X86)'] && `${process.env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  ].filter(Boolean);
  return candidates.find((path) => existsSync(path));
}

async function waitForChrome() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (response.ok) return response.json();
    } catch {}
    await sleep(500);
  }
  throw new Error(`Chrome remote debugging did not start on port ${CDP_PORT}`);
}

async function listTargets() {
  const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  if (!response.ok) throw new Error('Could not query Chrome tabs');
  return response.json();
}

async function waitForTarget(predicate, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const targets = await listTargets();
    const match = targets.find((target) => target.type === 'page' && predicate(target));
    if (match) return match;
    await sleep(500);
  }
  throw new Error('Timed out waiting for the required browser tab');
}

class CdpConnection {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', reject, { once: true });
    });
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || 'Browser evaluation failed');
    }
    return result.result?.value;
  }

  close() {
    this.socket.close();
  }
}

function decryptCryptoJsPassphrase(ciphertext, passphrase) {
  const raw = Buffer.from(ciphertext, 'base64');
  if (raw.subarray(0, 8).toString('ascii') !== 'Salted__') {
    throw new Error('Unexpected SenseNova credential storage format');
  }
  const salt = raw.subarray(8, 16);
  const encrypted = raw.subarray(16);
  let derived = Buffer.alloc(0);
  let previous = Buffer.alloc(0);
  while (derived.length < 48) {
    previous = createHash('md5').update(Buffer.concat([previous, Buffer.from(passphrase), salt])).digest();
    derived = Buffer.concat([derived, previous]);
  }
  const decipher = createDecipheriv('aes-256-cbc', derived.subarray(0, 32), derived.subarray(32, 48));
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

function decodeJwtPayload(token) {
  try {
    const payload = token.split('.')[1];
    return payload ? JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) : {};
  } catch {
    return {};
  }
}

async function readCredentials(consoleTab) {
  const cdp = new CdpConnection(consoleTab.webSocketDebuggerUrl);
  try {
    await cdp.send('Runtime.enable');
    const encrypted = await cdp.evaluate(`localStorage.getItem(${JSON.stringify(STORAGE_KEY)})`);
    if (!encrypted) return null;
    const account = JSON.parse(decryptCryptoJsPassphrase(encrypted, 'nova'));
    if (typeof account.token !== 'string' || typeof account.refreshToken !== 'string') return null;
    const claims = decodeJwtPayload(account.idToken || account.token);
    const accountId = account.accountId || account.account_id || claims.account_id || account.userId || claims.user_id || claims.sub;
    return {
      accountId: typeof accountId === 'string' ? accountId : '',
      accessToken: account.token,
      refreshToken: account.refreshToken,
      username: account.username || '',
    };
  } finally {
    cdp.close();
  }
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This first version is for Windows');

  let version;
  try {
    const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
    if (response.ok) version = await response.json();
  } catch {}

  if (!version) {
    const chrome = findChrome();
    if (!chrome) throw new Error('Chrome was not found. Install Google Chrome first.');
    spawn(chrome, [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE_DIR}`,
      '--no-first-run',
      '--new-window',
      'https://platform.sensenova.cn/console',
    ], { detached: true, stdio: 'ignore' }).unref();
    await waitForChrome();
  }

  const consoleTab = await waitForTarget((target) => new URL(target.url).hostname === 'platform.sensenova.cn');
  output.write('\nChrome is open. Sign in to the SenseNova console; the script will detect the login automatically.\n');
  output.write('Waiting for the current account authorization…\n');

  let credentials;
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline && !credentials) {
    try {
      credentials = await readCredentials(consoleTab);
    } catch {}
    if (!credentials) await sleep(1500);
  }
  if (!credentials) throw new Error('Timed out waiting for a signed-in SenseNova account');

  if (!credentials.accountId) {
    const rl = createInterface({ input, output });
    try {
      credentials.accountId = (await rl.question('Account ID was not present in the browser session. Enter it: ')).trim();
    } finally {
      rl.close();
    }
  }
  if (!credentials.accountId) throw new Error('Account ID is required');

  output.write('\nCopy these values into the matching endpoint authorization fields. Treat the tokens as passwords.\n\n');
  output.write(`${JSON.stringify({
    sensenova_account_id: credentials.accountId,
    console_access_token: credentials.accessToken,
    console_refresh_token: credentials.refreshToken,
  }, null, 2)}\n`);
}

main().catch((error) => {
  console.error(`Import failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
});
