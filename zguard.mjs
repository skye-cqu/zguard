#!/usr/bin/env node
// zguard — ZCode 额度监控 / 异常恢复 / 任务自动续跑(独立组件,零依赖,Node>=22.13,用到内置 node:sqlite)
//
// 设计约束(对应调查报告):
//   - 只调用 ZCode 官方 CLI 与客户端已在用的查询接口;不修改 ZCode 客户端源码。
//   - 重置卡:绝不自动使用;必须经人工交互确认;带冷却与幂等键持久化,防止误用/重复使用。
//   - 错误处理按类型分流:网络/超时→指数退避+抖动;429→尊重 Retry-After;5xx→有限重试后安全停止;
//     401/403→立即安全停止(不重试,避免锁死账号);业务码 3301→按 next_try_at 等待。
//   - 防重复执行:监视器单例锁 + 每会话续跑锁 + 每会话/每事件尝试上限与冷却时间。
//   - 凭证仅内存解密,任何日志/审计/状态文件不落盘任何令牌。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

// ---------- 常量 ----------
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '0.2.0';
const ORIGIN = (process.env.ZGUARD_ORIGIN || 'https://zcode.z.ai').replace(/\/+$/, '');
const ZCODE_CLI = resolveZcodeCli();
// CLI 路径:环境变量优先,其次按平台常见安装位置探测(跨机器可用);找不到返回 null,用到 CLI 的功能会给出明确提示
function resolveZcodeCli() {
  if (process.env.ZGUARD_ZCODE_CLI) return process.env.ZGUARD_ZCODE_CLI;
  const cands = process.platform === 'win32' ? [
    ...['C', 'D', 'E'].map(d => `${d}:\\ZCode\\resources\\glm\\zcode.cjs`),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs') : null,
    'C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs',
  ] : process.platform === 'darwin' ? [
    '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    path.join(os.homedir(), 'Applications', 'ZCode.app', 'Contents', 'Resources', 'glm', 'zcode.cjs'),
  ] : [
    '/opt/ZCode/resources/glm/zcode.cjs',
    '/usr/lib/zcode/resources/glm/zcode.cjs',
    '/usr/local/lib/zcode/resources/glm/zcode.cjs',
  ];
  for (const p of cands) { if (p) { try { if (fs.existsSync(p)) return p; } catch { /* 忽略不可读路径 */ } } }
  return null;
}
const CREDENTIALS_PATH = process.env.ZGUARD_CREDENTIALS || path.join(os.homedir(), '.zcode', 'v2', 'credentials.json');
const QUOTA_URL_OVERRIDE = process.env.ZGUARD_QUOTA_URL || '';
const WEBHOOK_URL = process.env.ZGUARD_WEBHOOK_URL || '';
const RESET_COOLDOWN_MS = 6 * 3600 * 1000;      // 手动用卡:同类型两次成功使用之间的最小间隔
const AUTO_RESET_COOLDOWN_MS = intEnv('ZGUARD_AUTO_RESET_COOLDOWN_MS', 30 * 60 * 1000); // 预授权自动用卡的最小间隔(卡总量有限,防连环误用)
const RESUME_MAX_ATTEMPTS = intEnv('ZGUARD_MAX_RESUME_ATTEMPTS', 3);   // 每会话 24h 内续跑上限
const RESUME_COOLDOWN_MS = 5 * 60 * 1000;       // 两次续跑之间的最小间隔
const RESUME_FAIL_COOLDOWN_MS = 30 * 60 * 1000; // 失败后的冷却
const RESUME_TIMEOUT_MS = intEnv('ZGUARD_RESUME_TIMEOUT_MS', 30 * 60 * 1000);
const EXPIRY_GUARD_MS = intEnv('ZGUARD_EXPIRY_GUARD_MS', 5 * 60 * 1000);              // 卡距过期不足此值→立即用掉(防过期浪费;无视阈值/策略/冷却)
const RESET_STATUS_FLOOR_MS = intEnv('ZGUARD_RESET_STATUS_FLOOR_MS', 5 * 60 * 1000);  // 无可用卡时 reset-status 的最小查询间隔(避免空转打接口)

// 模型侧额度错误特征(来自客户端错误码映射:insufficient_quota / 1316-1321 / 2056 / 20097 等)
const QUOTA_ERROR_RE = /insufficient_quota|credit_balance_exhausted|usage_limit(?:_exceeded)?|quota_exceeded|exceeded_current_quota|spend_limit_exceeded|organization_usage_limit|额度已用完|可用额度已用完|额度不足|额度耗尽|今日额度已用完|\b131[6-9]\b|\b132[01]\b|\b2056\b|\b20097\b/i;
const RATE_LIMIT_RE = /\brate.?limit|\b429\b|too many requests|请求过于频繁/i;

function intEnv(name, dflt) { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : dflt; }

// ---------- 日志(不打印任何凭证) ----------
const NO_COLOR = process.env.ZGUARD_NO_COLOR === '1' || !process.stdout.isTTY;
function c(code, s) { return NO_COLOR ? s : `\x1b[${code}m${s}\x1b[0m`; }
function ts() { return new Date().toISOString(); }
export function log(level, msg, extra) {
  const tag = { info: c('36', 'INFO'), warn: c('33', 'WARN'), error: c('31', 'ERR '), ok: c('32', 'OK  '), debug: c('90', 'DBG ') }[level] || 'LOG ';
  const line = `${ts()} ${tag} ${msg}${extra !== undefined ? ' ' + safeJson(extra) : ''}`;
  process.stdout.write(line + '\n');
  return line;
}
function safeJson(v) {
  try { return JSON.stringify(v); } catch { return '[unserializable]'; }
}
function fmtUnixSec(s) { return s ? new Date(s * 1000).toLocaleString() : '—'; }
function fmtEpochMs(ms) { return ms ? new Date(ms).toLocaleString() : '—'; }
// 距某时间点的可读倒计时:"33小时后" / "5天后" / "已过期3小时"
function fmtUntil(ms) {
  if (!ms) return '—';
  const d = ms - Date.now();
  const abs = Math.abs(d);
  const h = abs / 3600_000;
  const text = abs < 3600_000 ? `${Math.max(1, Math.round(abs / 60_000))}分钟`
    : abs < 48 * 3600_000 ? `${Math.round(h)}小时`
    : `${Math.round(h / 24)}天`;
  return d >= 0 ? `${text}后` : `已过${text}`;
}
// 卡数组(按过期时间升序)
function sortedCards(resetData, type) {
  const key = type === 'FIVE_HOUR' ? 'available_five_hour_resets' : 'available_week_resets';
  return [...(resetData?.[key] ?? [])].sort((a, b) => a.expire_at - b.expire_at);
}
// 解析到期窗口:"2026-10-29"(当天末尾)/ "2026-10-29 14:00" / "48"(小时)/ "48h"
function parseExpiringBefore(v) {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Date.now() + Number(s) * 3600_000;
  const hm = s.match(/^(\d+)h$/i);
  if (hm) return Date.now() + Number(hm[1]) * 3600_000;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? s + 'T23:59:59' : s.replace(' ', 'T');
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) throw new Error(`无法解析到期窗口 "${v}"(支持 "2026-10-29" / "2026-10-29 14:00" / "48" 小时)`);
  return t;
}
function fmtMs(ms) {
  if (ms == null) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), ss = s % 60;
  return d > 0 ? `${d}d${h}h` : h > 0 ? `${h}h${m}m` : m > 0 ? `${m}m${ss}s` : `${ss}s`;
}

// ---------- 凭证保险库(复用 ZCode CLI 自身的 enc:v1 方案,仅内存) ----------
const ENC_PREFIX = 'enc:v1:';
function deriveCipherKey() {
  const envSecret = process.env.ZCODE_CREDENTIAL_SECRET?.trim();
  const seed = envSecret || `zcode-credential-fallback:${os.platform()}:${os.homedir()}:${os.userInfo().username}`;
  return { key: crypto.createHash('sha256').update(seed).digest(), source: envSecret ? 'env:ZCODE_CREDENTIAL_SECRET' : 'fallback-seed' };
}
function decryptCredentialValue(value, key) {
  if (!value.startsWith(ENC_PREFIX)) return value; // 明文值原样返回
  const parts = value.slice(ENC_PREFIX.length).split('.');
  if (parts.length !== 3) throw new Error('invalid ciphertext format');
  const iv = Buffer.from(parts[0], 'base64url');
  const tag = Buffer.from(parts[1], 'base64url');
  const ct = Buffer.from(parts[2], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('invalid iv/tag length');
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf-8');
}
function jwtMeta(jwt) {
  const parts = String(jwt).split('.');
  const out = { parts: parts.length, claims: {} };
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
      for (const k of ['iss', 'iat', 'exp', 'user_type', 'user_channel']) if (payload[k] !== undefined) out.claims[k] = payload[k];
      out.claims.hasSub = payload.sub !== undefined || payload.user_id !== undefined;
    } catch { /* keep shape only */ }
  }
  return out;
}
export function loadCredentials({ want = ['zcodeJwt', 'maasJwt', 'apiKeys', 'activeProvider'] } = {}) {
  if (!fs.existsSync(CREDENTIALS_PATH)) throw new Error(`credentials file not found: ${CREDENTIALS_PATH}`);
  const raw = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf-8'));
  const { key, source } = deriveCipherKey();
  const creds = { source };
  if (want.includes('activeProvider')) creds.activeProvider = decryptCredentialValue(raw['oauth:active_provider'] ?? '', key) || null;
  if (want.includes('zcodeJwt')) creds.zcodeJwt = raw['zcodejwttoken'] ? decryptCredentialValue(raw['zcodejwttoken'], key) : null;
  if (want.includes('maasJwt')) {
    const k = `oauth:${creds.activeProvider === 'zai' ? 'zai' : 'bigmodel'}:access_token`;
    creds.maasJwt = raw[k] ? decryptCredentialValue(raw[k], key) : null;
    creds.maasJwtKey = k;
  }
  if (want.includes('apiKeys')) {
    creds.apiKeys = {};
    for (const [k, v] of Object.entries(raw)) {
      const m = k.match(/^account-provider:coding-plan:(account:.+):api-key$/);
      if (m) creds.apiKeys[m[1]] = decryptCredentialValue(v, key);
    }
  }
  return creds;
}
function maskTokenShape(jwt) {
  if (!jwt) return 'null';
  const m = jwtMeta(jwt);
  return `JWT(parts=${m.parts}${m.claims.iss ? `,iss=${m.claims.iss}` : ''}${m.claims.iat ? `,iat=${m.claims.iat}` : ''}${m.claims.exp ? `,exp=${m.claims.exp}` : ',exp=none'},len=${jwt.length})`;
}

// ---------- HTTP 客户端与错误分类 ----------
export class ApiError extends Error {
  constructor(kind, message, { status, businessCode, retryAfterMs, cause, url } = {}) {
    super(message, { cause });
    this.name = 'ApiError'; this.kind = kind; this.status = status ?? null;
    this.businessCode = businessCode ?? null; this.retryAfterMs = retryAfterMs ?? null; this.url = url ?? null;
  }
}
function classifyNetworkError(err) {
  const codes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'EPIPE']);
  let e = err, depth = 0;
  while (e && depth < 4) {
    const msg = String(e.message || e.code || '');
    if (e.code && codes.has(e.code)) return 'network';
    if (/timeout|timed?\s?out|socket hang up|fetch failed|network|ECONN|EAI_AGAIN|ENOTFOUND/i.test(msg)) return 'network';
    e = e.cause; depth += 1;
  }
  return 'network'; // fetch 层抛出的非 HTTP 异常按网络处理
}
export async function apiFetch(url, { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('client timeout')), timeoutMs);
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: ac.signal });
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || /timeout/i.test(String(err?.message));
    throw new ApiError('network', isTimeout ? `timeout after ${timeoutMs}ms` : `fetch failed: ${err?.message ?? err}`, { cause: err, url });
  } finally { clearTimeout(timer); }

  if (!res.ok) {
    const ra = res.headers.get('retry-after');
    const retryAfterMs = ra ? (Number.isFinite(Number(ra)) ? Number(ra) * 1000 : (Date.parse(ra) - Date.now() || null)) : null;
    const kind = res.status === 429 ? 'rate_limited' : res.status >= 500 ? 'server' : (res.status === 401 || res.status === 403) ? 'auth' : 'http';
    let snippet = '';
    try { snippet = (await res.text()).slice(0, 200); } catch { /* ignore */ }
    throw new ApiError(kind, `HTTP ${res.status} ${res.statusText}${snippet ? ` :: ${snippet}` : ''}`, { status: res.status, retryAfterMs, url });
  }
  let envelope;
  try { envelope = await res.json(); } catch (err) { throw new ApiError('http', 'response is not JSON', { url, cause: err }); }
  if (envelope && typeof envelope === 'object' && 'code' in envelope) {
    // zcode.z.ai 系信封成功码为 0;open.bigmodel.cn 监控 API 成功码为 200
    const OK_CODES = new Set([0, 200]);
    if (!OK_CODES.has(envelope.code)) {
      throw new ApiError('business', `business code ${envelope.code}: ${envelope.msg ?? ''}`, { businessCode: envelope.code, url });
    }
  }
  return envelope?.data !== undefined ? envelope.data : envelope;
}

// ---------- 退避策略(p-retry/AWS 风格:指数 + 全抖动,类型化上限) ----------
export const POLICY = {
  network:      { base: 2000, factor: 2, max: 60_000,   maxAttempts: 8, incident: 'wait' },   // 断网:退避到上限后进入长轮询等待恢复
  timeout:      { base: 2000, factor: 2, max: 60_000,   maxAttempts: 8, incident: 'wait' },
  rate_limited: { base: 5000, factor: 2, max: 600_000,  maxAttempts: 5, incident: 'wait', honorRetryAfter: true },
  server:       { base: 5000, factor: 2, max: 120_000,  maxAttempts: 5, incident: 'stop' },   // 5xx:有限重试后安全停止
  auth:         { base: 0,    factor: 1, max: 0,        maxAttempts: 0, incident: 'stop' },   // 401/403:立即安全停止
  business:     { base: 5000, factor: 2, max: 60_000,   maxAttempts: 3, incident: 'stop' },
  http:         { base: 5000, factor: 2, max: 60_000,   maxAttempts: 3, incident: 'stop' },
};
export function backoffDelay(kind, attempt, retryAfterMs) {
  const p = POLICY[kind] ?? POLICY.http;
  if (kind === 'rate_limited' && retryAfterMs) return Math.min(retryAfterMs, p.max);
  const raw = Math.min(p.base * Math.pow(p.factor, Math.max(0, attempt - 1)), p.max);
  return Math.max(250, Math.floor(Math.random() * raw)); // full jitter
}

// ---------- 状态与审计(不含任何凭证) ----------
function stateDir() {
  return process.env.ZGUARD_STATE_DIR
    ? path.resolve(process.env.ZGUARD_STATE_DIR)
    : path.join(SCRIPT_DIR, '.zguard');
}
function stateFile() { return path.join(stateDir(), 'state.json'); }
function auditFile() { return path.join(stateDir(), 'audit.log'); }
export function loadState() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf-8')); } catch { return emptyState(); }
}
function emptyState() {
  return {
    version: 1,
    createdAt: Date.now(),
    tracked: [],                 // {sessionId,cwd,prompt,addedAt,attempts:[{at,result}],lastAttemptAt,lastResult,blockedReason}
    quotaUrl: null,              // 已验证可用的额度查询 URL
    authProfile: null,           // 已验证可用的鉴权组合(billing 接口)
    resetLastUsed: {},           // {FIVE_HOUR: ts, WEEK: ts}
    pendingUse: {},              // {TYPE:{key,startedAt}} 未决的使用尝试(网络失败后复用同一幂等键)
    monitor: { consecutiveErrors: 0, lastOkAt: null, lastPollAt: null, outageMode: false, pendingResetConfirm: null },
  };
}
export function saveState(st) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const tmp = stateFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 1));
  fs.renameSync(tmp, stateFile());
}
export function audit(event, fields = {}) {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.appendFileSync(auditFile(), JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n');
}
export function auditTail(n = 20) {
  try { return fs.readFileSync(auditFile(), 'utf-8').trimEnd().split('\n').slice(-n); } catch { return []; }
}

// ---------- 锁(防重复执行) ----------
export function acquireLock(name, { staleMs = 2 * 3600 * 1000 } = {}) {
  const file = path.join(stateDir(), `${name}.lock`);
  fs.mkdirSync(stateDir(), { recursive: true });
  // 读取现存锁(损坏/不存在视为无锁)
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { prev = null; }
  // 持有者存活判定:pid 无效=死;kill(pid,0) 成功=活;EPERM=进程存在但无权发信号(也算活)
  let alive = false;
  if (prev && Number.isInteger(prev.pid) && prev.pid > 0) {
    try { process.kill(prev.pid, 0); alive = true; }
    catch (e) { alive = e?.code === 'EPERM'; }
  }
  if (alive && Date.now() - prev.at < staleMs) return { ok: false, holder: prev };
  // 无锁 / 持有者已死(如被强杀、Ctrl+C)/ 超时 → 先删旧锁文件,否则下方 'wx' 必因 EEXIST 失败
  try { fs.unlinkSync(file); } catch (e) {
    if (e && e.code !== 'ENOENT') return { ok: false, holder: { error: `陈旧锁删除失败: ${e?.message ?? e}` } };
  }
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), name }));
    fs.closeSync(fd);
    return { ok: true, file, release: () => { try { fs.unlinkSync(file); } catch { /* ignore */ } } };
  } catch (err) {
    return { ok: false, holder: { error: String(err?.message ?? err) } };
  }
}

// ---------- API 封装 ----------
function codingPlanHeaders(creds, { targetType = 'PERSONAL' } = {}) {
  return {
    'Authorization': `Bearer ${creds.zcodeJwt}`,
    'X-Bigmodel-Authorization': creds.maasJwt,
    'Bigmodel-Target-Type': targetType,
  };
}
export async function getMcpUsage(creds) {
  return apiFetch(`${ORIGIN}/api/v1/mcp/usage`, { headers: codingPlanHeaders(creds) });
}
export async function getResetStatus(creds) {
  return apiFetch(`${ORIGIN}/api/v1/coding-plan/reset/status`, { headers: codingPlanHeaders(creds) });
}
export async function postResetUse(creds, { idempotencyKey, resetType }) {
  return apiFetch(`${ORIGIN}/api/v1/coding-plan/reset/use`, {
    method: 'POST', headers: { ...codingPlanHeaders(creds), 'content-type': 'application/json' },
    body: JSON.stringify({ idempotency_key: idempotencyKey, reset_type: resetType }),
  });
}
export async function getQuotaLimit(creds, url, headers) {
  return apiFetch(url, { headers: headers ?? codingPlanHeaders(creds) });
}
// quota/limit 鉴权组合(客户端 Pl 头为小写 authorization=账户 api-key;另有 JWT 双头方案)
export function quotaAuthVariants(creds) {
  const variants = [{ name: 'jwt-double', headers: codingPlanHeaders(creds) }];
  const keys = Object.entries(creds.apiKeys ?? {});
  const apiKey = (keys.find(([k]) => k.includes('individual')) ?? keys[0])?.[1];
  if (apiKey) {
    variants.push({ name: 'api-key', headers: { authorization: apiKey } });
    variants.push({ name: 'api-key-bearer', headers: { authorization: `Bearer ${apiKey}` } });
    variants.push({ name: 'api-key+maas', headers: { authorization: apiKey, 'X-Bigmodel-Authorization': creds.maasJwt, 'Bigmodel-Target-Type': 'PERSONAL' } });
  }
  return variants;
}
// 探测可用的 (域名 × 鉴权) 组合;任一组合失败(401/404/网络)都继续尝试下一个,全部失败返回 null
export async function probeQuotaLimit(creds) {
  const errors = [];
  for (const url of quotaLimitCandidates()) {
    for (const v of quotaAuthVariants(creds)) {
      try {
        const data = await getQuotaLimit(creds, url, v.headers);
        return { url, authName: v.name, headers: v.headers, data };
      } catch (err) {
        errors.push({ url, auth: v.name, kind: err.kind, detail: String(err.message).slice(0, 120) });
      }
    }
  }
  const e = new ApiError('http', `quota probe failed on all candidates: ${JSON.stringify(errors)}`);
  e.probeErrors = errors;
  throw e;
}
export function quotaLimitCandidates() {
  const list = [];
  if (QUOTA_URL_OVERRIDE) list.push(QUOTA_URL_OVERRIDE);
  else list.push(`${ORIGIN}/api/monitor/usage/quota/limit`, 'https://zcode.chatglm.site/api/monitor/usage/quota/limit', 'https://open.bigmodel.cn/api/monitor/usage/quota/limit');
  return [...new Set(list)];
}
// 从 quota/limit 响应提取 5 小时/周池(与客户端 jL 一致:TOKENS_LIMIT 与 CREDIT_LIMIT 等价)
export function extractPools(data) {
  const limits = data?.limits ?? [];
  const FLEX = new Set(['TOKENS_LIMIT', 'CREDIT_LIMIT']);
  const typeEq = (a, b) => a === b || (FLEX.has(a) && FLEX.has(b));
  const find = (type, unit, number) => limits.find(l => typeEq(l.type, type) && l.unit === unit && (number == null || l.number === number)) ?? null;
  return {
    fiveHour: find('TOKENS_LIMIT', 3, 5) ?? find('TOKENS_LIMIT', 3, null),
    week: find('TOKENS_LIMIT', 6, null),
    mcpTime: find('TIME_LIMIT', 5, 1),
    limits,
  };
}
// 纯函数:5 小时池是否耗尽(供 monitor 与自测使用)
export function isExhausted(pools) {
  const l = pools?.fiveHour;
  if (!l) return false;
  if (l.remaining != null) return Number(l.remaining) <= 0;
  if (l.percentage != null) return Number(l.percentage) >= 100; // percentage 是"已用百分比"(实测:remaining=0 时 percentage=100)
  return false;
}
// 剩余百分比:优先 remaining/usage,否则 100-已用percentage(实测:percentage 为已用口径)
export function remainingPercent(l) {
  if (!l) return null;
  if (l.remaining != null && Number(l.usage) > 0) return (Number(l.remaining) / Number(l.usage)) * 100;
  if (l.percentage != null) return 100 - Number(l.percentage);
  if (l.remaining != null) return Number(l.remaining) > 0 ? null : 0;
  return null;
}
// 是否到达自动重置阈值(remainingPct 与阈值同口径:剩余百分比);poolName='fiveHour'|'week'
export function shouldAutoReset(pools, thresholdPct) {
  return shouldAutoResetPool(pools, 'fiveHour', thresholdPct);
}
export function shouldAutoResetPool(pools, poolName, thresholdPct) {
  if (thresholdPct == null) return false;
  const pct = remainingPercent(pools?.[poolName]);
  if (pct == null) return isExhausted({ fiveHour: pools?.[poolName] });
  return pct <= thresholdPct;
}

// ---------- 通知 ----------
async function notify(text, fields) {
  log('warn', text, fields);
  if (!WEBHOOK_URL) return;
  try {
    await apiFetch(WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, at: ts(), ...fields }), timeoutMs: 10_000 });
  } catch (err) { log('warn', `webhook notify failed: ${err.message}`); }
}

// ---------- 会话解析(node:sqlite 只读,按目录锁定会话;避免盲目 -c 续错会话) ----------
const ACTIVE_RUN_WINDOW_MS = 3 * 60 * 1000; // session_target.active_run_last_seen_at 视为"仍在运行"
function normalizeDir(p) { return String(p).replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase(); }
export async function resolveLatestSession(cwd) {
  const dbPath = process.env.ZGUARD_SESSION_DB || path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite');
  if (!fs.existsSync(dbPath)) throw new Error(`session db not found: ${dbPath}`);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, directory, title, time_updated, time_archived FROM session ORDER BY time_updated DESC LIMIT 500").all();
    const target = normalizeDir(cwd);
    const hit = rows.find(r => !r.time_archived && !String(r.id).includes('subagent') && normalizeDir(r.directory) === target);
    if (!hit) return null;
    // 活跃运行检测:桌面端仍在跑的会话不应被重复续跑
    let running = false;
    try {
      const t = db.prepare("SELECT active_run_last_seen_at FROM session_target WHERE session_id = ? ORDER BY time_updated DESC LIMIT 1").get(hit.id);
      running = !!(t?.active_run_last_seen_at && Date.now() - Number(t.active_run_last_seen_at) < ACTIVE_RUN_WINDOW_MS);
    } catch { /* 表为空或结构变化时视为不活跃 */ }
    return { id: hit.id, title: hit.title ?? '', timeUpdated: hit.time_updated, running };
  } finally { db.close(); }
}

// ---------- CLI 会话续跑 ----------
const BRIDGE_PROVIDER_ID = '7a1c9e02-3b4d-4e5f-8a6b-9c0d1e2f3a4b'; // provider_config.json 中的 ZGuard Coding Plan Bridge(编码计划池端点)
const BRIDGE_MODEL_ID = 'GLM-5.3';

// 桌面会话续接:ZCode Protocol(app-server)resume + 注入提示词(如"请继续"),经桥接 provider 跑在编码计划池上
export async function continueDesktopSession(cwd, { prompt = '请继续', timeoutMs = RESUME_TIMEOUT_MS } = {}) {
  const hit = await resolveLatestSession(cwd);
  if (!hit) throw new Error(`该目录没有可续接的会话: ${cwd}`);
  if (!ZCODE_CLI) { log('error', '未找到 ZCode CLI(continue 需要):请安装 ZCode 桌面版并登录,或设环境变量 ZGUARD_ZCODE_CLI 指向 zcode.cjs。'); audit('continue', { result: 'no-cli', cwd }); return { result: 'no-cli', session: hit }; }
  if (hit.running) { log('info', `会话仍在运行(${hit.title}),跳过续接。`); return { result: 'skipped-active', session: hit }; }
  log('info', `续接桌面会话 ${hit.id} 「${hit.title}」,注入: ${JSON.stringify(prompt)}`);
  audit('continue-start', { sessionId: hit.id, cwd });
  const child = spawn(process.execPath, [ZCODE_CLI, 'app-server', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const modelSelection = { providerId: BRIDGE_PROVIDER_ID, modelId: BRIDGE_MODEL_ID, options: { reasoningLevel: 'max' } };
  let buf = ''; const pending = new Map(); let nextId = 1000;
  let lastEvent = null;
  child.stdout.on('data', d => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id && pending.has(m.id)) { const { resolve } = pending.get(m.id); pending.delete(m.id); resolve(m); }
      else if (m.method && m.id != null) {
        const reply = m.method === 'session/requestRuntimePreferences' ? { nativeSearchEnhancementsEnabled: false } : {};
        try { child.stdin.write(JSON.stringify({ id: m.id, result: reply }) + '\n'); } catch { /* 进程可能已退出 */ }
      } else if (m.method === 'session/event') {
        const k = String(m.params?.kind ?? m.params?.type ?? '');
        if (/turn\./.test(k)) lastEvent = { kind: k, payload: m.params };
      }
    }
  });
  child.stderr.on('data', () => { /* 忽略 stderr 噪音 */ });
  const req = (method, params, timeoutMs2 = 45000) => new Promise(res => {
    const id = nextId++; pending.set(id, { resolve: res });
    try { child.stdin.write(JSON.stringify({ id, method, params }) + '\n'); } catch { res({ timeout: true }); }
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); res({ timeout: true }); } }, timeoutMs2);
  });
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const finish = (result, detail) => {
    try { child.kill(); } catch { /* ignore */ }
    audit('continue', { sessionId: hit.id, result, ...(detail ?? {}) });
    return { result, session: hit, ...(detail ?? {}) };
  };
  try {
    await wait(2500);
    const resume = await req('session/resume', { sessionId: hit.id }, 45000);
    if (resume.error) { log('error', `resume 失败: ${JSON.stringify(resume.error).slice(0, 200)}`); return finish('resume-failed'); }
    await req('session/subscribe', { sessionId: hit.id, deliveryKind: 'desktop-continuous', afterSeq: 0 }, 10000);
    const send = await req('session/send', { sessionId: hit.id, modelSelection, content: prompt }, 30000);
    if (send.error) { log('error', `注入失败: ${JSON.stringify(send.error).slice(0, 200)}`); return finish('send-failed'); }
    log('ok', '已注入,等待任务推进(最长 ' + fmtMs(timeoutMs) + ')…');
    const deadline = Date.now() + timeoutMs;
    let lastStatus = '', idle = 0;
    while (Date.now() < deadline) {
      await wait(10000);
      const lst = await req('session/list', {}, 10000);
      const me = (lst.result?.sessions ?? []).find(x => x.sessionId === hit.id);
      if (me && me.status !== lastStatus) { lastStatus = me.status; log('info', `任务状态: ${lastStatus}`); }
      if (lastStatus === 'idle') { idle++; if (idle >= 2) break; } else idle = 0;
    }
    const usage = lastEvent?.payload?.usage;
    log(usage ? 'ok' : 'info', `续接结束 status=${lastStatus}${usage ? `,tokens=${usage.totalTokens ?? '?'}` : ''}${lastEvent?.payload?.error ? `,error=${JSON.stringify(lastEvent.payload.error).slice(0, 200)}` : ''}`);
    if (lastEvent?.payload?.error) return finish('turn-failed', { error: lastEvent.payload.error });
    return finish('ok', { status: lastStatus });
  } catch (err) {
    log('error', `续接异常: ${err.message}`);
    return finish('error', { error: err.message });
  }
}

// ---------- CLI 会话续跑 ----------
// 跨平台杀进程树(Windows taskkill;POSIX SIGKILL)
function killTree(pid) {
  if (process.platform === 'win32') { try { spawn('taskkill', ['/PID', String(pid), '/T', '/F']); } catch { /* ignore */ } }
  else { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
}
function spawnCli(args, { timeoutMs = RESUME_TIMEOUT_MS } = {}) {
  if (!ZCODE_CLI) return Promise.resolve({ code: -1, timedOut: false, stdout: '', stderr: 'ZCode CLI not found (install ZCode desktop or set ZGUARD_ZCODE_CLI)' });
  return new Promise(resolve => {
    const child = spawn(process.execPath, [ZCODE_CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', done = false, timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    child.stdout.on('data', d => { stdout += d; if (stdout.length > 400_000) stdout = stdout.slice(-200_000); });
    child.stderr.on('data', d => { stderr += d; if (stderr.length > 100_000) stderr = stderr.slice(-50_000); });
    const finish = code => {
      if (done) return; done = true; clearTimeout(timer);
      resolve({ code, timedOut, stdout, stderr });
    };
    child.on('error', err => finish(-1));
    child.on('close', code => finish(code ?? -1));
  });
}
export function classifyCliOutput(text) {
  if (QUOTA_ERROR_RE.test(text)) return 'quota';
  if (RATE_LIMIT_RE.test(text)) return 'rate_limited';
  return null;
}
export async function resumeSessionOnce(tracked, { promptOverride, timeoutMs } = {}) {
  const key = tracked.key ?? tracked.sessionId;
  const lock = acquireLock(`resume-${String(key).replace(/[^a-zA-Z0-9_-]/g, '_')}`);
  if (!lock.ok) return { result: 'skipped-locked', detail: `already running (pid ${lock.holder?.pid})` };

  try {
    const st = loadState();
    const now = Date.now();
    const attempts = st.tracked.find(t => (t.key ?? t.sessionId) === key)?.attempts ?? [];
    const last = attempts[attempts.length - 1];
    if (last && now - last.at < (last.result === 'ok' ? RESUME_COOLDOWN_MS : RESUME_FAIL_COOLDOWN_MS)) {
      return { result: 'skipped-cooldown', detail: `last attempt ${fmtMs(now - last.at)} ago` };
    }
    const dayAgo = now - 24 * 3600 * 1000;
    const recent = attempts.filter(a => a.at > dayAgo).length;
    if (recent >= RESUME_MAX_ATTEMPTS) {
      return { result: 'skipped-cap', detail: `${recent} attempts in 24h >= cap ${RESUME_MAX_ATTEMPTS}` };
    }

    const cwd = tracked.cwd || process.cwd();
    const prompt = promptOverride ?? tracked.prompt ?? '继续之前的任务。如果上次因额度或网络中断,从中断处继续,不要重复已完成的工作。';
    if (!tracked.sessionId) return { result: 'failed', detail: 'tracked entry has no sessionId' };
    // 活跃运行防护:桌面端若正在跑同一会话,跳过以免双开
    if (tracked.cwd) {
      try {
        const latest = await resolveLatestSession(tracked.cwd);
        if (latest?.running) return { result: 'skipped-active', detail: 'session has an active run (桌面端可能正在运行)' };
      } catch { /* 会话库不可用时跳过该防护 */ }
    }
    log('info', `resuming session ${tracked.sessionId} in ${cwd} …`);
    const args = ['--resume', tracked.sessionId, '-p', prompt, '--cwd', cwd, '--json'];
    const r = await spawnCli(args, { timeoutMs });
    const quotaHit = classifyCliOutput(r.stdout + r.stderr);
    const result = r.timedOut ? 'timeout' : r.code === 0 ? 'ok' : quotaHit === 'quota' ? 'blocked-quota' : quotaHit === 'rate_limited' ? 'rate-limited' : 'failed';
    recordAttempt(key, { at: Date.now(), result, exitCode: r.code, timedOut: r.timedOut });
    audit('resume', { key, result, exitCode: r.code, timedOut: r.timedOut, quotaHit });
    return { result, exitCode: r.code, outputTail: (r.stdout + r.stderr).slice(-500) };
  } finally { lock.release(); }
}
function recordAttempt(key, attempt) {
  const st = loadState();
  let t = st.tracked.find(x => (x.key ?? x.sessionId) === key);
  if (!t) { t = { key, sessionId: key, attempts: [] }; st.tracked.push(t); }
  t.attempts = (t.attempts ?? []).concat(attempt).slice(-50);
  t.lastAttemptAt = attempt.at; t.lastResult = attempt.result;
  saveState(st);
}

// ---------- 重置卡网关(必须人工确认) ----------
async function askConfirm(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise(res => rl.question(question, res));
  rl.close();
  return answer.trim();
}
export async function resetCardList(creds) {
  const data = await getResetStatus(creds);
  const rows = [];
  for (const [type, arr] of [['FIVE_HOUR', data.available_five_hour_resets ?? []], ['WEEK', data.available_week_resets ?? []]]) {
    for (const item of arr) rows.push({ type, expireAt: item.expire_at });
  }
  return { data, rows };
}
// 用卡核心:核对可用卡 → 到期窗口策略 → 幂等键 → POST use → 核对消耗了哪张(手动/自动两种模式共用)
// useExpiringBefore: 到期窗口策略(epoch ms)。接口不收卡 ID、服务端按最早过期优先消耗;
// 策略含义:仅当该类型最早过期的卡早于 cutoff 时才允许消耗——以此"指定用哪几张"(如明天到期那张),长寿卡保留。
async function performResetUse(creds, { type, mode, useExpiringBefore = null }) {
  const st = loadState();
  const now = Date.now();
  const { rows } = await resetCardList(creds);
  const usable = rows.filter(r => r.type === type && r.expireAt > now);
  if (usable.length === 0) { log('error', `no usable ${type} reset card (available=${rows.length}); 未消耗任何卡。`); return { used: false, reason: 'no-card' } }

  // 到期窗口策略
  if (useExpiringBefore != null) {
    const earliest = Math.min(...usable.map(r => r.expireAt));
    if (earliest > useExpiringBefore) {
      log('warn', `策略拦截(--use-expiring-before):该类型最早过期的卡 ${fmtEpochMs(earliest)}(${fmtUntil(earliest)}过期)晚于允许窗口 ${fmtEpochMs(useExpiringBefore)},未消耗任何卡(保留长寿卡)。`);
      audit('policy-blocked', { type, earliest, useExpiringBefore, mode });
      return { used: false, reason: 'policy' };
    }
  }

  // 幂等键:网络失败后重试复用同一 key(服务端幂等去重)
  const pending = st.pendingUse?.[type];
  const idempotencyKey = pending?.key ?? crypto.randomUUID();
  if (!pending) { st.pendingUse = { ...st.pendingUse, [type]: { key: idempotencyKey, startedAt: now } }; saveState(st); }

  try {
    await postResetUse(creds, { idempotencyKey, resetType: type });
    const s2 = loadState();
    s2.resetLastUsed[type] = Date.now();
    delete s2.pendingUse[type];
    saveState(s2);
    audit('reset-card-used', { type, idempotencyKey, mode });
    log('ok', `重置卡已使用(type=${type}, mode=${mode})。下一轮轮询将确认额度恢复并自动续跑被跟踪会话。`);
    // 核对实际消耗的是哪张(前后差集;服务端应消耗最早过期那张)
    try {
      const after = await resetCardList(creds);
      const beforeSet = [...new Set(rows.filter(r => r.type === type).map(r => r.expireAt))];
      const afterSet = new Set(after.rows.filter(r => r.type === type).map(r => r.expireAt));
      const consumed = beforeSet.filter(x => !afterSet.has(x) && x <= Date.now() + 365 * 24 * 3600_000);
      const remaining = [...afterSet].sort((a, b) => a - b);
      const expectedEarliest = Math.min(...beforeSet);
      const matched = consumed.length > 0 && Math.min(...consumed) === expectedEarliest;
      audit('card-consumed-verify', { type, consumedExpiredAt: consumed, remainingCount: remaining.length, remainingEarliest: remaining[0] ?? null, matchedEarliestFirst: matched });
      if (consumed.length === 0) log('info', '消耗核对:状态未变化(可能服务端异步记账),稍后轮询确认。');
      else if (matched) log('ok', `消耗核对:用的是最早过期那张(${fmtEpochMs(expectedEarliest)})。剩余 ${remaining.length} 张${remaining.length ? `,最早 ${fmtEpochMs(remaining[0])}(${fmtUntil(remaining[0])}过期)` : ''}。`);
      else log('warn', `消耗核对:服务端消耗的不是最早过期的卡(消耗了 ${consumed.map(x => fmtEpochMs(x)).join(', ')})!注意观察剩余卡,必要时人工调整策略。`);
    } catch { /* 核对失败不影响用卡结果 */ }
    return { used: true };
  } catch (err) {
    const keepKey = err.kind === 'network' || err.kind === 'server' || err.kind === 'timeout';
    if (!keepKey) { const s2 = loadState(); delete s2.pendingUse?.[type]; saveState(s2); }
    audit('reset-card-use-failed', { type, kind: err.kind, businessCode: err.businessCode, status: err.status, mode, keyRetained: keepKey });
    throw err;
  }
}

// 手动用卡(交互确认网关)
export async function resetCardUse(creds, { type, yes = false, force = false, useExpiringBefore = null } = {}) {
  if (!['FIVE_HOUR', 'WEEK'].includes(type)) throw new Error('--type must be FIVE_HOUR or WEEK');
  const st = loadState();
  const now = Date.now();

  // 冷却防误用
  if (!force && st.resetLastUsed[type] && now - st.resetLastUsed[type] < RESET_COOLDOWN_MS) {
    log('error', `reset card ${type} was used ${fmtMs(now - st.resetLastUsed[type])} ago (< ${fmtMs(RESET_COOLDOWN_MS)} cooldown). 用 --force 可越过(将写入审计)。`);
    return { used: false, reason: 'cooldown' };
  }

  // 实时核对可用卡(必须真的有卡,且未过期)
  const { rows } = await resetCardList(creds);
  const usable = rows.filter(r => r.type === type && r.expireAt > now);
  if (usable.length === 0) { log('error', `no usable ${type} reset card (available=${rows.length}); 未消耗任何卡。`); return { used: false, reason: 'no-card' }; }

  // 幂等键:网络失败后重试复用同一 key(服务端幂等去重)
  const pending = st.pendingUse?.[type];
  const idempotencyKey = pending?.key ?? crypto.randomUUID();
  if (!pending) { st.pendingUse = { ...st.pendingUse, [type]: { key: idempotencyKey, startedAt: now } }; saveState(st); }

  // 人工确认(不可跳过;--yes 仅用于无人值守显式声明,仍打印完整上下文)
  log('warn', `即将使用 1 张 ${type === 'WEEK' ? '周' : '5 小时'}额度重置卡(idempotency_key=${idempotencyKey}, ${usable.length} 张可用,最早 ${fmtEpochMs(Math.min(...usable.map(r => r.expireAt)))} 过期)。此操作消耗权益、不可撤销。`);
  if (!yes) {
    const answer = await askConfirm(`确认使用 ${type} 重置卡?输入 YES 继续,其它任意键取消: `);
    if (answer !== 'YES') {
      const s3 = loadState(); delete s3.pendingUse?.[type]; saveState(s3); // 取消则丢弃未决幂等键
      log('info', '已取消,未消耗任何卡。');
      return { used: false, reason: 'cancelled' };
    }
  }
  return performResetUse(creds, { type, mode: yes ? 'flag(--yes)' : 'interactive-YES', useExpiringBefore: force ? null : useExpiringBefore });
}

// 预授权自动用卡(monitor --auto-reset-at 专用):无交互确认,自带独立冷却与审计
export async function autoUseResetCard(creds, { type = 'FIVE_HOUR', useExpiringBefore = null } = {}) {
  const st = loadState();
  if (st.resetLastUsed[type] && Date.now() - st.resetLastUsed[type] < AUTO_RESET_COOLDOWN_MS) {
    const waitMs = AUTO_RESET_COOLDOWN_MS - (Date.now() - st.resetLastUsed[type]);
    log('info', `自动重置冷却中(${fmtMs(waitMs)} 后可用),跳过本次。`);
    return { used: false, reason: 'cooldown', waitMs };
  }
  return performResetUse(creds, { type, mode: 'auto(pre-authorized)', useExpiringBefore });
}

// 故障注入(仅用于演练/自测):ZGUARD_CHAOS=all-network|all-429|all-500|all-auth
function chaosKind() {
  const mode = process.env.ZGUARD_CHAOS;
  return mode && /^all-(network|429|500|auth)$/.test(mode)
    ? { 'all-network': 'network', 'all-429': 'rate_limited', 'all-500': 'server', 'all-auth': 'auth' }[mode]
    : null;
}
function maybeChaos(source) {
  const kind = chaosKind();
  if (!kind) return;
  audit('chaos-injection', { source, kind });
  throw new ApiError(kind === 'network' ? 'network' : kind === '429' ? 'rate_limited' : kind === '500' ? 'server' : 'auth', `chaos injection (${kind}) @${source}`);
}

// ---------- 单次轮询(status / monitor 共用) ----------
export async function pollOnce(creds, { verbose = false, resetStatusMinIntervalMs = 0 } = {}) {
  const st = loadState();
  const out = { mcp: null, quota: null, reset: null, resetSkipped: false, errors: [] };

  try {
    maybeChaos('mcp');
    out.mcp = await getMcpUsage(creds);
  } catch (err) { out.errors.push({ source: 'mcp', ...errProps(err) }); }

  // 额度池:优先用已验证的 (URL×鉴权) 组合,失效则重新探测并记住
  if (st.quotaUrl && st.authProfile) {
    const v = quotaAuthVariants(creds).find(x => x.name === st.authProfile);
    try {
      maybeChaos('quota');
      out.quota = { url: st.quotaUrl, data: await getQuotaLimit(creds, st.quotaUrl, v?.headers) };
    } catch (err) {
      out.errors.push({ source: 'quota', url: st.quotaUrl, ...errProps(err) });
    }
  }
  if (!out.quota) {
    try {
      maybeChaos('quota-probe');
      const found = await probeQuotaLimit(creds);
      if (found) {
        out.quota = { url: found.url, data: found.data };
        st.quotaUrl = found.url; st.authProfile = found.authName; saveState(st);
      } else {
        out.errors.push({ source: 'quota', kind: 'http', detail: 'no working (origin × auth) combination' });
      }
    } catch (err) {
      out.errors.push({ source: 'quota', ...errProps(err) });
    }
  }

  // reset-status 降频:距上次"尝试"不足 floor 时跳过(无可用卡时避免空转打接口;额度池查询不受影响)
  // 按尝试时间而非成功时间降频:服务端 500 等持续故障期间不会形成紧密重试
  const sinceLast = st.lastResetStatusAt ? Date.now() - st.lastResetStatusAt : Infinity;
  if (resetStatusMinIntervalMs > 0 && sinceLast < resetStatusMinIntervalMs) {
    out.resetSkipped = true;
  } else {
    st.lastResetStatusAt = Date.now();
    try {
      maybeChaos('reset-status');
      out.reset = await getResetStatus(creds);
    } catch (err) { out.errors.push({ source: 'reset-status', ...errProps(err) }); }
  }

  st.monitor.lastPollAt = Date.now();
  const httpFailures = out.errors.filter(e => e.source !== 'quota' || !String(e.detail || '').includes('HTTP 404'));
  if (out.errors.length >= 2 && (!out.mcp && !out.quota && !out.reset && !out.resetSkipped)) {
    st.monitor.consecutiveErrors += 1;
    st.monitor.outageMode = st.monitor.consecutiveErrors >= 3;
  } else {
    st.monitor.consecutiveErrors = 0; st.monitor.outageMode = false; st.monitor.lastOkAt = Date.now();
  }
  saveState(st);

  if (verbose) {
    if (out.mcp) {
      const u = out.mcp.total_usage;
      log('ok', `MCP 额度(level=${out.mcp.level}): used=${u?.used} limit=${u?.limit} remaining=${u?.remaining}, 下次刷新 ${fmtUnixSec(out.mcp.next_refresh_at)}`);
    }
    if (out.quota) {
      const pools = extractPools(out.quota.data);
      const fmt = l => l ? `剩余=${l.remaining ?? l.currentValue ?? '?'}(已用 ${l.percentage ?? '?'}%) nextReset=${l.nextResetTime ? fmtEpochMs(l.nextResetTime) : '—'}` : '未返回';
      log('ok', `额度池[${out.quota.url}]: 5小时池 ${fmt(pools.fiveHour)} | 周池 ${fmt(pools.week)}`);
    }
    if (out.reset) {
      const f = out.reset.available_five_hour_resets?.length ?? 0;
      const w = out.reset.available_week_resets?.length ?? 0;
      log('ok', `重置卡: 5小时卡×${f} 周卡×${w}${out.reset.latest_five_hour_reset_history ? `, 最近5h卡使用 ${fmtEpochMs(out.reset.latest_five_hour_reset_history.used_at)}` : ''}${out.reset.latest_week_reset_history ? `, 最近周卡使用 ${fmtEpochMs(out.reset.latest_week_reset_history.used_at)}` : ''}`);
    }
    if (out.resetSkipped) log('debug', `reset-status 已降频跳过(距上次查询 ${fmtMs(Date.now() - (st.lastResetStatusAt ?? Date.now()))}),卡数用缓存。`);
    for (const e of out.errors) log('warn', `查询失败[${e.source}] kind=${e.kind} ${e.detail ?? ''}`);
  }
  return out;
}
function errProps(err) {
  return { kind: err.kind ?? 'unknown', status: err.status, businessCode: err.businessCode, retryAfterMs: err.retryAfterMs, detail: String(err.message).slice(0, 200) };
}

// ---------- 监视循环 ----------
export async function monitorLoop({ intervalMs = 300_000, maxPolls = 0, autoResetAt = null, autoResetAtWeek = null, useExpiringBefore = null, dryRun = false } = {}) {
  const lock = acquireLock('monitor');
  if (!lock.ok) { log('error', `另一个 monitor 正在运行(holder: ${lock.holder?.pid ?? lock.holder?.error ?? '未知'}),退出。防重复执行锁生效。`); process.exitCode = 1; return; }
  const creds = loadCredentials();
  log('info', `zguard monitor 启动 interval=${fmtMs(intervalMs)} maxPolls=${maxPolls || '∞'} origin=${ORIGIN} autoReset=${autoResetAt != null ? `5h池≤${autoResetAt}%用5h卡` : ''}${autoResetAtWeek != null ? ` 周池≤${autoResetAtWeek}%用周卡` : ''}${autoResetAt == null && autoResetAtWeek == null ? '关闭(仅人工确认)' : ''}${dryRun ? '(dry-run)' : ''} 卡策略=${useExpiringBefore != null ? `只允许消耗 ${fmtEpochMs(useExpiringBefore)} 前到期的卡` : '无限制'} 到期保护=<${fmtMs(EXPIRY_GUARD_MS)}内过期的卡立即用掉`);

  let polls = 0;
  let consecutiveFailures = 0;
  try {
    while (maxPolls === 0 || polls < maxPolls) {
      polls += 1;
      // reset-status 降频:缓存里无可用卡时,该接口最小查询间隔 RESET_STATUS_FLOOR_MS(卡数>0 不限;额度池查询永不受限)
      const st0 = loadState();
      const cachedTotal = st0.monitor.cardCache ? (st0.monitor.cardCache.five + st0.monitor.cardCache.week) : 0;
      let snap;
      try {
        snap = await pollOnce(creds, { verbose: true, resetStatusMinIntervalMs: cachedTotal > 0 ? 0 : RESET_STATUS_FLOOR_MS });
        consecutiveFailures = 0;
      } catch (err) {
        consecutiveFailures += 1;
        log('error', `poll failed: ${err.message}`);
      }

      // 安全停止:所有来源均鉴权失败(401/403)时不重试,避免锁定账号
      if (snap && snap.errors.length > 0 && snap.errors.every(e => e.kind === 'auth')) {
        audit('safe-stop-auth', { sources: snap.errors.map(e => e.source) });
        await notify('zguard 安全停止:所有查询均 401/403,凭证疑似失效。请重新登录后重启监视器。');
        log('error', '所有查询均鉴权失败 → 安全停止(不自动重试)。');
        process.exitCode = 4;
        break;
      }

      // 卡数与最早过期时间:本轮查到了用新数据并写缓存;被降频跳过时用缓存
      let st = loadState();
      let fiveCards = 0, weekCards = 0, earliestFive = null, earliestWeek = null;
      if (snap?.reset) {
        const f = sortedCards(snap.reset, 'FIVE_HOUR'), w = sortedCards(snap.reset, 'WEEK');
        fiveCards = f.length; weekCards = w.length;
        earliestFive = f[0]?.expire_at ?? null; earliestWeek = w[0]?.expire_at ?? null;
        st.monitor.cardCache = { at: Date.now(), five: fiveCards, week: weekCards, earliestFive, earliestWeek };
        saveState(st);
      } else {
        const c = st.monitor.cardCache;
        fiveCards = c?.five ?? 0; weekCards = c?.week ?? 0;
        earliestFive = c?.earliestFive ?? null; earliestWeek = c?.earliestWeek ?? null;
      }

      // 到期保护:任一张卡 5 分钟内要过期 → 立即用掉(无视阈值/用户选择/策略/冷却;反正是要作废的卡,用了就是净赚)
      // 接口不收卡 ID,服务端按最早过期优先消耗——即将过期的卡必然就是最早那张,不会误伤长寿卡
      const expiringSoon = pickExpiringCard(earliestFive, earliestWeek);
      if (expiringSoon) {
        const lastTry = st.expiryGuardLastTry?.[expiringSoon.type] ?? 0;
        if (dryRun) {
          log('warn', `[dry-run] 到期保护将触发: ${expiringSoon.type === 'WEEK' ? '周' : '5小时'}卡 ${fmtUntil(expiringSoon.at)}过期,未实际调用。`);
          audit('expiry-rescue-dryrun', { type: expiringSoon.type, expireAt: expiringSoon.at });
        } else if (Date.now() - lastTry > 60_000) { // 失败重试节流,防紧密重试
          const s2 = loadState(); s2.expiryGuardLastTry = { ...s2.expiryGuardLastTry, [expiringSoon.type]: Date.now() }; saveState(s2);
          log('warn', `到期保护触发: ${expiringSoon.type === 'WEEK' ? '周' : '5小时'}卡 ${fmtUntil(expiringSoon.at)}过期,立即使用(防过期浪费)。`);
          try {
            const r = await performResetUse(creds, { type: expiringSoon.type, mode: 'auto(expiry-guard)', useExpiringBefore: null });
            if (r.used) {
              audit('expiry-rescue', { type: expiringSoon.type, expireAt: expiringSoon.at });
              await notify(`zguard 到期保护:已自动使用 1 张 ${fmtUntil(expiringSoon.at)}过期的${expiringSoon.type === 'WEEK' ? '周' : '5小时'}重置卡(防过期浪费)。`);
            }
          } catch (err) {
            log('error', `到期保护用卡失败 kind=${err.kind ?? '?'}: ${err.message}`);
            audit('expiry-rescue-failed', { type: expiringSoon.type, kind: err.kind, businessCode: err.businessCode, status: err.status });
          }
        }
      }

      // 额度判定与自动重置(预授权模式;双阈值:5h 池 autoResetAt,周池 autoResetAtWeek)
      st = loadState();
      const pools = snap.quota ? extractPools(snap.quota.data) : null;
      const exhausted = isExhausted(pools);
      const remainingPct = remainingPercent(pools?.fiveHour);
      const remainingPctWeek = remainingPercent(pools?.week);
      const cardsAvailable = fiveCards + weekCards;
      const triggered = autoResetAt != null && shouldAutoReset(pools, autoResetAt);
      const triggeredWeek = autoResetAtWeek != null && shouldAutoResetPool(pools, 'week', autoResetAtWeek);
      st.monitor.lowPctStreak = triggered ? (st.monitor.lowPctStreak ?? 0) + 1 : 0;
      st.monitor.lowPctStreakWeek = triggeredWeek ? (st.monitor.lowPctStreakWeek ?? 0) + 1 : 0;
      saveState(st);

      // 连续 2 轮都触发才动手(防瞬时误读),且受各类型独立冷却约束
      // 5h 池到阈值只配 5h 卡;5h 卡用尽不回退周卡(周卡重置周池,救不了 5h 限制,纯浪费)
      const cooldownOk = t => !st.resetLastUsed[t] || Date.now() - st.resetLastUsed[t] > AUTO_RESET_COOLDOWN_MS;
      let cardType = null;
      if (triggered && (st.monitor.lowPctStreak ?? 0) >= 2 && fiveCards > 0 && cooldownOk('FIVE_HOUR')) {
        cardType = 'FIVE_HOUR';
      } else if (triggeredWeek && (st.monitor.lowPctStreakWeek ?? 0) >= 2 && weekCards > 0 && cooldownOk('WEEK')) {
        cardType = 'WEEK';
      }
      const autoGateOpen = cardType != null;

      if (autoGateOpen && dryRun) {
        log('warn', `[dry-run] 满足自动重置条件(5h剩余≈${remainingPct?.toFixed(1)}%/周剩余≈${remainingPctWeek?.toFixed(1)}%,用${cardType === 'FIVE_HOUR' ? `5h卡×${fiveCards}` : `周卡×${weekCards}`}),未实际调用接口。`);
        audit('auto-reset-dryrun', { remainingPct, remainingPctWeek, fiveCards, weekCards, threshold: autoResetAt, thresholdWeek: autoResetAtWeek });
      } else if (autoGateOpen) {
        try {
          const r = await autoUseResetCard(creds, { type: cardType, useExpiringBefore });
          if (r.used) {
            audit('auto-reset', { threshold: autoResetAt, thresholdWeek: autoResetAtWeek, remainingPct, remainingPctWeek, cardType, fiveCardsBefore: fiveCards, weekCardsBefore: weekCards });
            await notify(`zguard 已自动使用 1 张${cardType === 'FIVE_HOUR' ? '5小时' : '周'}重置卡(触发时 5h 剩余≈${remainingPct?.toFixed(1)}%,周剩余≈${remainingPctWeek?.toFixed(1)}%)。`);
          }
        } catch (err) {
          log('error', `自动重置失败 kind=${err.kind ?? '?'}: ${err.message}`);
          audit('auto-reset-failed', { kind: err.kind, businessCode: err.businessCode, status: err.status });
        }
      }

      // 通知与恢复状态机
      st = loadState();
      if ((exhausted || triggered) && !st.monitor.pendingResetConfirm) {
        st.monitor.pendingResetConfirm = { at: Date.now(), remainingPct, cardsAvailable, mode: autoResetAt != null ? 'auto' : 'manual' };
        saveState(st);
        audit('quota-low-detected', { exhausted, triggered, remainingPct, cardsAvailable, mode: autoResetAt != null ? 'auto' : 'manual' });
        if (autoResetAt == null) {
          await notify(`ZCode 额度到达阈值(剩余≈${remainingPct == null ? '?' : remainingPct.toFixed(1)}%,exhausted=${exhausted}),可用重置卡 ${cardsAvailable} 张。自动重置未开启——请人工执行: node zguard.mjs reset-card use --type FIVE_HOUR`, { cardsAvailable });
        } else if (fiveCards === 0) {
          await notify(`ZCode 额度到达阈值但无可用 5 小时重置卡(其余卡 ${cardsAvailable} 张)。任务可能中断,请人工介入。`);
        }
      } else if (!exhausted && !triggered && st.monitor.pendingResetConfirm) {
        st.monitor.pendingResetConfirm = null; saveState(st);
        audit('quota-recovered', { remainingPct });
        log('ok', `额度已恢复(剩余≈${remainingPct?.toFixed(1)}%),开始自动续跑被跟踪的会话…`);
        for (const t of loadState().tracked) {
          const r = await resumeSessionOnce(t);
          log('info', `resume ${t.key ?? t.sessionId} → ${r.result} ${r.detail ?? ''}`);
        }
      } else if (exhausted && autoResetAt == null) {
        log('info', `额度仍耗尽,等待人工使用重置卡或自然重置(已提醒过,不重复通知)。`);
      }

      // 退避调度:全部失败→网络退避;快速轮询仅在"有实际意义"时启用:
      // ① 阈值已触发且有对应类型的可用卡(才可能动手);② 有卡临近过期(到期保护需要及时出手)
      // 触发但没卡、或纯手动模式 → 保持常规间隔,不做无谓的快速轮询
      const allFailed = !snap.mcp && !snap.quota && !snap.reset && !snap.resetSkipped;
      let wait = allFailed
        ? Math.min(backoffDelay('network', Math.min(consecutiveFailures, 8), null), intervalMs * 4)
        : intervalMs + Math.floor(Math.random() * Math.min(30_000, intervalMs * 0.1));
      const watchPct = Math.max(Math.min(autoResetAt ?? 100, autoResetAtWeek ?? 100) * 3, 15);
      const nearThreshold = (remainingPct != null && remainingPct <= watchPct) || (remainingPctWeek != null && remainingPctWeek <= watchPct);
      const couldAct = (triggered && fiveCards > 0) || (triggeredWeek && weekCards > 0);
      const expiryNear = [earliestFive, earliestWeek].some(x => x != null && x - Date.now() < EXPIRY_GUARD_MS * 6);
      const watchable = !allFailed && ((nearThreshold && couldAct) || expiryNear);
      if (watchable) wait = Math.min(wait, 15_000 + Math.floor(Math.random() * 2000));
      if (maxPolls === 0 || polls < maxPolls) log('debug', `next poll in ${fmtMs(wait)}${watchable ? ' (快速轮询)' : ''}`);
      await sleep(wait);
    }
  } finally { lock.release(); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 到期保护判定(纯函数):两类卡的最早过期时间,谁最先过期且落在窗口内 → 返回 {type, at},否则 null
export function pickExpiringCard(earliestFive, earliestWeek, { now = Date.now(), windowMs = EXPIRY_GUARD_MS } = {}) {
  const cands = [earliestFive != null ? { type: 'FIVE_HOUR', at: earliestFive } : null, earliestWeek != null ? { type: 'WEEK', at: earliestWeek } : null]
    .filter(Boolean).sort((a, b) => a.at - b.at);
  const c = cands[0];
  return c && c.at - now < windowMs ? c : null;
}

// ---------- 自测(离线,不出网) ----------
export async function selfTest() {
  const results = [];
  const t = (name, fn) => results.push({ name, pass: !!fn(), detail: fn.detail ?? '' });
  const eq = (a, b) => a === b;

  // 1. 错误分类
  t('classify: 429→rate_limited', () => eq(new ApiError('rate_limited', 'x').kind, 'rate_limited'));
  t('classify: ECONNREFUSED→network', () => eq(classifyNetworkError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), 'network'));
  t('classify: timeout text→network', () => eq(classifyNetworkError(new Error('Connection timed out')), 'network'));
  t('classify: quota text', () => eq(classifyCliOutput('... code 1316 insufficient_quota ...'), 'quota'));
  t('classify: rate text', () => eq(classifyCliOutput('rate limit reached_error'), 'rate_limited'));
  t('classify: normal text→null', () => eq(classifyCliOutput('all good'), null));

  // 2. 退避边界
  t('backoff: 429 尊重 Retry-After', () => eq(backoffDelay('rate_limited', 1, 12345), 12345));
  t('backoff: 5xx 上限 120s', () => { let ok = true; for (let i = 0; i < 30; i++) ok = ok && backoffDelay('server', i, null) <= 120_000; return ok; });
  t('backoff: network 上限 60s', () => { let ok = true; for (let i = 0; i < 30; i++) ok = ok && backoffDelay('network', i, null) <= 60_000; return ok; });
  t('backoff: auth 不重试(maxAttempts=0)', () => eq(POLICY.auth.maxAttempts, 0));

  // 3. 凭证方案:加密/解密回环 + 真实文件脱敏验证
  {
    const { key } = deriveCipherKey();
    const iv = crypto.randomBytes(12);
    const ci = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([ci.update('round-trip-secret', 'utf-8'), ci.final()]);
    const enc = ENC_PREFIX + iv.toString('base64url') + '.' + ci.getAuthTag().toString('base64url') + '.' + ct.toString('base64url');
    t('vault: enc:v1 回环解密', () => eq(decryptCredentialValue(enc, key), 'round-trip-secret'));
  }
  try {
    const creds = loadCredentials();
    t('vault: 真实凭证可解密(仅形状)', () => eq(/JWT\(parts=3/.test(maskTokenShape(creds.zcodeJwt)), true));
    t('vault: activeProvider 存在', () => eq(typeof creds.activeProvider, 'string'));
  } catch (err) { t('vault: 真实凭证可解密(仅形状)', () => false); results[results.length - 1].detail = err.message; }

  // 4. 锁:互斥 + 释放 + 陈旧检测 + 死持有者抢占
  {
    const l1 = acquireLock('selftest-lock');
    const l2 = acquireLock('selftest-lock');
    t('lock: 互斥', () => eq(l1.ok, true) && eq(l2.ok, false));
    l1.release();
    const l3 = acquireLock('selftest-lock');
    t('lock: 释放后可再获取', () => eq(l3.ok, true));
    l3.release();
    // 模拟被强杀进程留下的锁:pid 无效 → 必须能抢占(回归:陈旧锁曾永久卡死)
    const lockFile = path.join(stateDir(), 'selftest-dead.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: null, at: Date.now(), name: 'selftest-dead' }));
    const l4 = acquireLock('selftest-dead');
    t('lock: 持有者已死可抢占', () => eq(l4.ok, true));
    l4.release?.();
    // 持有者存活但超过 staleMs → 可抢占
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() - 3 * 3600 * 1000, name: 'selftest-dead' }));
    const l5 = acquireLock('selftest-dead', { staleMs: 2 * 3600 * 1000 });
    t('lock: 超时陈旧锁可抢占', () => eq(l5.ok, true));
    l5.release?.();
  }

  // 5. extractPools / isExhausted
  t('pools: CREDIT_LIMIT 等价匹配', () => {
    const p = extractPools({ limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, remaining: 1 }, { type: 'CREDIT_LIMIT', unit: 6, number: 1, remaining: 2 }] });
    return eq(p.fiveHour.remaining, 1) && eq(p.week.remaining, 2);
  });
  t('exhausted: remaining=0 → true', () => eq(isExhausted({ fiveHour: { remaining: 0 } }), true));
  t('exhausted: remaining>0 → false', () => eq(isExhausted({ fiveHour: { remaining: 788 } }), false));
  t('exhausted: percentage=100(已用100%)→ true', () => eq(isExhausted({ fiveHour: { percentage: 100 } }), true));
  t('exhausted: percentage=0(已用0%)→ false', () => eq(isExhausted({ fiveHour: { percentage: 0 } }), false));
  t('exhausted: 空池 → false', () => eq(isExhausted(null), false));
  t('remainingPercent: 788/2000 → 39.4', () => Math.abs(remainingPercent({ remaining: 788, usage: 2000 }) - 39.4) < 0.01);
  t('remainingPercent: 仅 percentage=60(已用)→ 40', () => Math.abs(remainingPercent({ percentage: 60 }) - 40) < 0.01);
  t('remainingPercent: remaining=0 → 0', () => eq(remainingPercent({ remaining: 0, usage: 2000 }), 0));
  t('autoReset: 阈值1,剩余0.9% → 触发', () => eq(shouldAutoReset({ fiveHour: { remaining: 18, usage: 2000 } }, 1), true));
  t('autoReset: 阈值1,剩余5% → 不触发', () => eq(shouldAutoReset({ fiveHour: { remaining: 100, usage: 2000 } }, 1), false));
  t('autoReset: 阈值未开启 → 永不触发', () => eq(shouldAutoReset({ fiveHour: { remaining: 0, usage: 2000 } }, null), false));

  // 到期保护判定
  t('expiryGuard: 5h卡4分钟后过期 → FIVE_HOUR', () => eq(pickExpiringCard(Date.now() + 4 * 60_000, Date.now() + 30 * 24 * 3600_000)?.type, 'FIVE_HOUR'));
  t('expiryGuard: 周卡更早(2分钟)→ WEEK', () => eq(pickExpiringCard(Date.now() + 4 * 60_000, Date.now() + 2 * 60_000)?.type, 'WEEK'));
  t('expiryGuard: 都远期 → null', () => eq(pickExpiringCard(Date.now() + 24 * 3600_000, Date.now() + 30 * 24 * 3600_000), null));
  t('expiryGuard: 恰好等于窗口边界 → null(< 严格小于)', () => eq(pickExpiringCard(Date.now() + 5 * 60_000, null), null));
  t('expiryGuard: 无任何卡 → null', () => eq(pickExpiringCard(null, null), null));

  let pass = 0;
  for (const r of results) { log(r.pass ? 'ok' : 'error', `${r.pass ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ` :: ${r.detail}` : ''}`); if (r.pass) pass++; }
  log('info', `self-test: ${pass}/${results.length} passed`);
  process.exitCode = pass === results.length ? 0 : 1;
}

// ---------- 在线只读验证(不调用 use/opportunity) ----------
export async function verify() {
  const report = [];
  const row = (name, ok, detail) => { report.push({ name, ok, detail }); log(ok ? 'ok' : 'error', `${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); };

  // 1. 凭证
  let creds;
  try { creds = loadCredentials(); row('凭证解密(仅形状,不显示)', true, `zcodeJwt=${maskTokenShape(creds.zcodeJwt)} maasJwt=${maskTokenShape(creds.maasJwt)} provider=${creds.activeProvider} apiKeys=${Object.keys(creds.apiKeys ?? {}).length}`); }
  catch (err) { row('凭证解密', false, err.message); return finish(); }

  // 2. MCP 额度(实测过的接口)
  try { const d = await getMcpUsage(creds); const u = d.total_usage; row('额度查询 /api/v1/mcp/usage', true, `level=${d.level} used=${u?.used}/${u?.limit} remaining=${u?.remaining}`); }
  catch (err) { row('额度查询 /api/v1/mcp/usage', false, `${err.kind}: ${err.message}`); }

  // 3. 额度池((域名×鉴权)探测,GET 只读;客户端实际使用小写 authorization=账户 api-key)
  try {
    const found = await probeQuotaLimit(creds);
    if (found) {
      const p = extractPools(found.data);
      row(`额度池查询 ${found.url}`, true, `auth=${found.authName} 5h池=${p.fiveHour ? `remaining=${p.fiveHour.remaining ?? p.fiveHour.percentage}` : '无'} 周池=${p.week ? `remaining=${p.week.remaining ?? p.week.percentage}` : '无'}`);
    } else {
      row('额度池查询(候选域名×鉴权)', false, '无可用组合');
    }
  } catch (err) {
    row('额度池查询', false, `${err.kind}: ${String(err.message).slice(0, 120)}`);
  }

  // 4. 重置卡状态(GET status,只读;明确不调用 use/opportunity)
  try {
    const { rows } = await resetCardList(creds);
    const f = rows.filter(r => r.type === 'FIVE_HOUR').length, w = rows.filter(r => r.type === 'WEEK').length;
    row('重置卡状态 /reset/status(GET)', true, `5小时卡×${f} 周卡×${w}${rows.length ? ', 最早过期 ' + fmtEpochMs(Math.min(...rows.map(r => r.expireAt))) : ''} (未调用 use/opportunity)`);
  } catch (err) { row('重置卡状态 /reset/status(GET)', false, `${err.kind}: ${err.message}`); }

  // 5. CLI 会话恢复能力(仅探测参数存在与版本,不实际起会话)
  try {
    const v = await spawnCli(['--version'], { timeoutMs: 30_000 });
    row('官方 CLI 可执行', v.code === 0, `exit=${v.code} version=${(v.stdout || '').trim().slice(0, 40)}`);
    const h = await spawnCli(['--help'], { timeoutMs: 30_000 });
    const hasResume = /--resume <sessionId>/.test(h.stdout) && /-c, --continue/.test(h.stdout) && /-p, --prompt/.test(h.stdout);
    row('CLI 支持 --resume/-c/-p', hasResume, hasResume ? 'headless 恢复链路可用' : 'help 中未见预期参数');
  } catch (err) { row('官方 CLI', false, String(err.message)); }

  return finish();
  function finish() {
    const ok = report.filter(r => r.ok).length;
    log('info', `verify: ${ok}/${report.length} passed`);
    process.exitCode = ok === report.length ? 0 : 1;
    return { report, ok };
  }
}

// ---------- CLI 参数解析 ----------
function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes') args.yes = true;
    else if (a === '--force') args.force = true;
    else if (a === '--verbose') args.verbose = true;
    else if (a === '--json') args.json = true;
    else if (a === '--type') args.type = argv[++i];
    else if (a === '--session') args.session = argv[++i];
    else if (a === '--cwd') args.cwd = argv[++i];
    else if (a === '--prompt' || a === '-p') args.prompt = argv[++i];
    else if (a === '--interval') args.interval = Number(argv[++i]) * 1000;
    else if (a === '--max-polls') args.maxPolls = Number(argv[++i]);
    else if (a === '--auto-reset-at') args.autoResetAt = Number(argv[++i]);
    else if (a === '--auto-reset-at-week') args.autoResetAtWeek = Number(argv[++i]);
    else if (a === '--use-expiring-before') args.useExpiringBefore = argv[++i];
    else if (a === '--timeout') args.timeout = Number(argv[++i]) * 1000;
    else if (a === '--dry-run') args.dryRun = true;
    else args._.push(a);
  }
  return args;
}
// ---------- 只读查询(status 命令与菜单共用) ----------
export async function cmdStatus() {
  const creds = loadCredentials();
  const snap = await pollOnce(creds, { verbose: true });
  const pools = snap.quota ? extractPools(snap.quota.data) : null;
  const five = pools?.fiveHour ? (pools.fiveHour.remaining ?? pools.fiveHour.percentage) : null;
  const st = loadState();
  if (snap.errors.length >= 2 && !snap.mcp && !snap.quota && !snap.reset) process.exitCode = 3;
  else if (five != null && Number(five) <= 0) { log('warn', '额度已耗尽:如需立即恢复,运行 reset-card use --type FIVE_HOUR(需人工确认),或等待自然重置。'); process.exitCode = 2; }
  // 自然重置倒计时
  const nr = p => p?.nextResetTime ? `自然重置 ${fmtEpochMs(Number(p.nextResetTime))}(${fmtUntil(Number(p.nextResetTime))})` : '';
  if (pools?.fiveHour || pools?.week) {
    log('info', `自然重置: 5小时池 ${nr(pools?.fiveHour) || '—'} | 周池 ${nr(pools?.week) || '—'}`);
  }
  // 重置卡(带倒计时;服务端优先消耗最早过期的)
  if (snap.reset) {
    for (const type of ['FIVE_HOUR', 'WEEK']) {
      const cards = sortedCards(snap.reset, type);
      if (!cards.length) { log('info', `${type === 'WEEK' ? '周卡' : '5小时卡'}: 无`); continue; }
      log('info', `${type === 'WEEK' ? '周卡' : '5小时卡'} × ${cards.length}: ` + cards.map((c, i) => `${fmtEpochMs(c.expire_at)}(${fmtUntil(c.expire_at)}过期)${i === 0 ? '←优先消耗' : ''}`).join(' | '));
    }
  }
  if (st.monitor.pendingResetConfirm) log('warn', `监视器状态: 额度告警待处理(自 ${new Date(st.monitor.pendingResetConfirm.at).toLocaleString()}, mode=${st.monitor.pendingResetConfirm.mode ?? 'manual'})`);
  // goal 任务(桌面端原生自动续跑机制)
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const dbPath = process.env.ZGUARD_SESSION_DB || path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const goals = db.prepare("SELECT t.session_id, t.status, t.objective, s.title, s.time_updated FROM session_target t JOIN session s ON s.id = t.session_id WHERE t.status IN ('active','budget_limited') AND s.time_archived IS NULL ORDER BY s.time_updated DESC LIMIT 10").all();
    if (goals.length) {
      log('info', `goal 任务 ${goals.length} 个(额度恢复后由 ZCode 原生自动续跑):`);
      for (const g of goals) {
        const age = Math.max(0, Math.round((Date.now() - g.time_updated) / 1000));
        log('info', `  [${g.status}] 「${String(g.title).slice(0, 30)}」${age < 180 ? ' ● 运行中' : ` 停止于 ${age < 3600 ? Math.round(age / 60) + '分钟' : Math.round(age / 3600) + '小时'}前`}`);
      }
    }
    db.close();
  } catch { /* 会话库不可读时跳过 goal 段 */ }
  const tracked = loadState().tracked;
  if (tracked.length) { log('info', `待续跑任务 ${tracked.length} 个:`); for (const t of tracked) log('info', `  ${t.key ?? t.sessionId} last=${t.lastResult ?? '—'} attempts=${t.attempts?.length ?? 0}`); }
}

// 重置卡明细(逐张列出;菜单与 reset-card list 共用)
function printCardRows(rows) {
  if (!rows.length) { log('info', '当前无可用重置卡'); return; }
  for (const type of ['FIVE_HOUR', 'WEEK']) {
    const cards = rows.filter(r => r.type === type).sort((a, b) => a.expireAt - b.expireAt);
    if (!cards.length) continue;
    log('info', `${type === 'WEEK' ? '周卡' : '5小时卡'} × ${cards.length}:`);
    cards.forEach((r, i) => log('info', `  ${i + 1}. ${fmtEpochMs(r.expireAt)} 过期(${fmtUntil(r.expireAt)})${i === 0 ? ' ← 服务端优先消耗这张' : ''}`));
  }
}

// ---------- 交互式启动菜单(node zguard.mjs 不带命令时) ----------
async function launchMenu() {
  const creds = loadCredentials();
  for (;;) {
    process.stdout.write(`\nzguard v${VERSION} — ZCode 额度守护 / 任务续跑\n`);
    process.stdout.write('  1) 自动重置守护(先展示重置卡详情,再启动监控)\n');
    process.stdout.write('  2) 查询额度 / 重置卡 / 任务\n');
    process.stdout.write('  3) 重置卡详情\n');
    process.stdout.write('  4) 使用重置卡(人工确认)\n');
    process.stdout.write('  5) 续接桌面会话(注入「请继续」)\n');
    process.stdout.write('  0) 退出\n');
    const choice = await askConfirm('选择: ');
    try {
      if (choice === '0' || choice === '') return;
      if (choice === '1') {
        const { rows } = await resetCardList(creds);
        printCardRows(rows);
        const st = loadState();
        const prev = st.lastMonitor ?? {};
        const askNum = async (label, dflt) => {
          const raw = await askConfirm(`${label}(回车=${dflt}): `);
          if (String(raw).trim() === '') return dflt;
          const n = Number(raw);
          return Number.isFinite(n) && n >= 0 && n <= 100 ? n : dflt;
        };
        const t5 = await askNum('5h池阈值%(剩余≤该值自动用5h卡)', prev.autoResetAt ?? 3);
        const tw = await askNum('周池阈值%(剩余≤该值自动用周卡)', prev.autoResetAtWeek ?? 1);
        const polRaw = await askConfirm(`卡策略 --use-expiring-before(只消耗该日期前到期的卡,回车=${prev.useExpiringBefore ?? '不限'}): `);
        let pol = prev.useExpiringBefore ?? null;
        if (String(polRaw).trim() !== '') pol = polRaw;
        let expiringBefore = null;
        try { expiringBefore = parseExpiringBefore(pol); }
        catch (e) { log('error', `${e.message};本次以"不限"启动。`); }
        const st2 = loadState();
        st2.lastMonitor = { autoResetAt: t5, autoResetAtWeek: tw, useExpiringBefore: pol }; saveState(st2);
        log('info', '启动监控(下次启动回车即用同样参数)。Ctrl+C 停止。');
        await monitorLoop({ intervalMs: 300_000, maxPolls: 0, autoResetAt: t5, autoResetAtWeek: tw, useExpiringBefore: expiringBefore, dryRun: false });
      } else if (choice === '2') {
        await cmdStatus();
      } else if (choice === '3') {
        const { rows } = await resetCardList(creds);
        printCardRows(rows);
        log('info', '(只读查询,未调用 use/opportunity)');
      } else if (choice === '4') {
        const t = (await askConfirm('卡类型 FIVE_HOUR/WEEK(回车=FIVE_HOUR): ')).toUpperCase() || 'FIVE_HOUR';
        const polRaw = await askConfirm('卡策略 --use-expiring-before(回车=不限): ');
        let expiringBefore = null;
        try { expiringBefore = parseExpiringBefore(polRaw); }
        catch (e) { log('error', e.message); continue; }
        await resetCardUse(creds, { type: t, useExpiringBefore: expiringBefore });
      } else if (choice === '5') {
        const st = loadState();
        const cwdRaw = await askConfirm(`会话所在目录(回车=${st.lastContinueCwd ?? process.cwd()}): `);
        const cwd = String(cwdRaw).trim() || st.lastContinueCwd || process.cwd();
        const pRaw = await askConfirm('注入提示词(回车=请继续): ');
        const st2 = loadState(); st2.lastContinueCwd = cwd; saveState(st2);
        const r = await continueDesktopSession(cwd, { prompt: String(pRaw).trim() || '请继续' });
        log(r.result === 'ok' ? 'ok' : 'warn', `续接结果: ${r.result}`);
      } else {
        process.stdout.write('无效选择。\n');
      }
    } catch (err) {
      if (err instanceof ApiError) log('error', `API ${err.kind}${err.status ? ` HTTP ${err.status}` : ''}: ${err.message}`);
      else log('error', String(err?.stack ?? err));
    }
  }
}

const HELP = `zguard v${VERSION} — ZCode 额度监控 / 异常恢复 / 任务自动续跑(只读查询 + 人工确认用卡)

用法: node zguard.mjs <command> [options]
不带命令直接运行 = 交互式菜单(选自动重置/查询/用卡/续接会话)。

命令:
  status                 单次查询额度 + 重置卡状态(只读)并打印;退出码 0正常/2额度耗尽/3查询异常
  verify                 在线只读验证(凭证、额度查询、重置卡状态 GET、CLI 探测);不调用 use/opportunity
  monitor                守护轮询(--interval 秒,默认300;--max-polls 0=∞)
                         预授权自动重置: --auto-reset-at <N> (5h池) --auto-reset-at-week <N> (周池)
                         到达阈值自动用对应类型的卡(无交互,30min 冷却+连续2轮确认;--dry-run 只演练)。
                         卡消耗策略: --use-expiring-before <日期|小时> 只允许消耗该时间前到期的卡
                         (如 --use-expiring-before 2026-10-29 = 只用明天前过期的,长寿卡保留)。
                         到期保护: 任一张卡距过期 <5min(ZGUARD_EXPIRY_GUARD_MS)立即自动用掉,
                         无视阈值/策略/冷却,防卡过期作废(审计事件 expiry-rescue)。
                         轮询降频: 无可用卡时 reset-status 最小查询间隔 5min;无卡可用的快速轮询自动停用。
  continue --cwd <目录> [--prompt 请继续] [--timeout 秒]
                         续接该目录最近的桌面会话:经 ZCode Protocol 注入提示词
                         (默认"请继续"),走桥接 provider 计费到编码计划池。
  track                  --list | --remove <key> | (--session <id> | --cwd <目录>) [--prompt text]
                         --cwd 自动从会话库解析并锁定该目录最新会话(需该目录跑过任务);恢复时带活跃运行防护
  resume --session <id> [--prompt text]   立即续跑指定会话(受锁/冷却/上限约束)
  reset-card list        查询可用重置卡(只读,带过期倒计时;服务端优先消耗最早过期的)
  reset-card use --type FIVE_HOUR|WEEK [--yes] [--use-expiring-before <日期|小时>] [--force]
                         使用重置卡(人工确认;6h 冷却;幂等键持久化;用后自动核对消耗了哪张)
  self-test              离线自测(分类器/退避/凭证回环/锁/阈值判定)
环境变量: ZGUARD_ORIGIN  ZGUARD_ZCODE_CLI  ZGUARD_CREDENTIALS  ZGUARD_QUOTA_URL  ZGUARD_WEBHOOK_URL
          ZGUARD_AUTO_RESET_AT(等价 --auto-reset-at)  ZGUARD_AUTO_RESET_COOLDOWN_MS
          ZGUARD_EXPIRY_GUARD_MS  ZGUARD_RESET_STATUS_FLOOR_MS
          ZCODE_CREDENTIAL_SECRET  ZGUARD_MAX_RESUME_ATTEMPTS  ZGUARD_RESUME_TIMEOUT_MS  ZGUARD_NO_COLOR=1
安全设计: 凭证仅内存解密;日志/审计/状态不含任何令牌;不开启 --auto-reset-at 时仅"到期保护"会自动用卡。
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  try {
    {
      const [maj, min] = process.versions.node.split('.').map(Number);
      if (maj < 22 || (maj === 22 && min < 5)) {
        log('error', `zguard 需要 Node ≥ 22.5(内置 node:sqlite;建议 22.13+ 免实验开关)。当前 ${process.versions.node}。`);
        process.exitCode = 1; return;
      }
    }
    switch (cmd) {
      case 'self-test': return await selfTest();
      case 'verify': return await verify();
      case 'status': return await cmdStatus();
      case 'monitor': {
        let threshold = args.autoResetAt;
        if (threshold === undefined) { const envV = Number(process.env.ZGUARD_AUTO_RESET_AT); threshold = Number.isFinite(envV) && envV > 0 ? envV : null; }
        let thresholdWeek = args.autoResetAtWeek;
        if (thresholdWeek === undefined) { const envV = Number(process.env.ZGUARD_AUTO_RESET_AT_WEEK); thresholdWeek = Number.isFinite(envV) && envV > 0 ? envV : null; }
        for (const [name, v] of [['--auto-reset-at', threshold], ['--auto-reset-at-week', thresholdWeek]]) {
          if (v != null && (!Number.isFinite(v) || v < 0 || v > 100)) {
            log('error', `${name} 必须是 0-100 之间的数字(剩余百分比阈值)`);
            process.exitCode = 1; return;
          }
        }
        let expiringBefore = null;
        try { expiringBefore = parseExpiringBefore(args.useExpiringBefore); }
        catch (e) { log('error', e.message); process.exitCode = 1; return; }
        return await monitorLoop({ intervalMs: args.interval ?? 300_000, maxPolls: args.maxPolls ?? 0, autoResetAt: threshold, autoResetAtWeek: thresholdWeek, useExpiringBefore: expiringBefore, dryRun: !!args.dryRun });
      }
      case 'track': {
        const st = loadState();
        if (args._[1] === '--list' || (!args.session && !args.cwd && !args._[1])) {
          if (!st.tracked.length) return log('info', '无被跟踪任务');
          for (const t of st.tracked) log('info', `${t.key ?? t.sessionId} cwd=${t.cwd ?? '-'} last=${t.lastResult ?? '—'} attempts=${t.attempts?.length ?? 0}`);
          return;
        }
        if (args._[1] === '--remove') {
          st.tracked = st.tracked.filter(t => (t.key ?? t.sessionId) !== args._[2]); saveState(st);
          return log('info', `已移除 ${args._[2]}`);
        }
        if (!args.session && !args.cwd) { log('error', 'track 需要 --session <sessionId> 或 --cwd <目录>(自动解析该目录最新会话)'); process.exitCode = 1; return; }
        const prev = args.session ? st.tracked.find(t => (t.key ?? t.sessionId) === args.session) : null;
        let entry;
        if (args.session) {
          entry = { key: args.session, sessionId: args.session, cwd: args.cwd ?? prev?.cwd ?? process.cwd(), prompt: args.prompt ?? prev?.prompt, addedAt: prev?.addedAt ?? Date.now(), attempts: prev?.attempts ?? [] };
        } else {
          const found = await resolveLatestSession(args.cwd);
          if (!found) { log('error', `目录 ${args.cwd} 下没有找到历史会话;请先在该目录跑过一次任务,或用 --session 显式指定。`); process.exitCode = 1; return; }
          log('info', `已解析该目录最新会话: ${found.id} 「${(found.title || '').slice(0, 40)}」 更新于 ${new Date(found.timeUpdated).toLocaleString()}${found.running ? ' [注意:该会话当前似乎正在运行,恢复时将自动跳过]' : ''}`);
          const prevSame = st.tracked.find(t => (t.key ?? t.sessionId) === found.id);
          entry = { key: found.id, sessionId: found.id, cwd: args.cwd, prompt: args.prompt ?? prevSame?.prompt, addedAt: prevSame?.addedAt ?? Date.now(), attempts: prevSame?.attempts ?? [], title: found.title };
        }
        st.tracked = st.tracked.filter(t => (t.key ?? t.sessionId) !== entry.key);
        st.tracked.push(entry);
        saveState(st); audit('tracked', { key: entry.key, sessionId: entry.sessionId, cwd: entry.cwd });
        return log('ok', `已跟踪 ${entry.key}(额度恢复后将自动续跑)`);
      }
      case 'resume': {
        if (!args.session && !args.cwd) { log('error', 'resume 需要 --session <sessionId> 或 --cwd <目录>'); process.exitCode = 1; return; }
        let tracked;
        if (args.session) {
          tracked = { sessionId: args.session, cwd: args.cwd, prompt: args.prompt };
        } else {
          const found = await resolveLatestSession(args.cwd);
          if (!found) { log('error', `目录 ${args.cwd} 下没有找到历史会话;请先在该目录跑过一次任务,或用 --session 显式指定。`); process.exitCode = 1; return; }
          log('info', `已解析该目录最新会话: ${found.id} 「${(found.title || '').slice(0, 40)}」`);
          tracked = { sessionId: found.id, cwd: args.cwd, prompt: args.prompt };
        }
        const r = await resumeSessionOnce(tracked, { promptOverride: args.prompt });
        log('info', `resume 结果: ${safeJson({ ...r, outputTail: r.outputTail ? r.outputTail.slice(0, 300) : undefined })}`);
        if (r.result === 'blocked-quota') { log('warn', 'CLI 返回额度类错误。若确认要用重置卡,运行 reset-card use --type FIVE_HOUR(人工确认)。'); process.exitCode = 2; }
        else if (r.result !== 'ok') process.exitCode = 3;
        return;
      }
      case 'reset-card': {
        const creds = loadCredentials();
        if (args._[1] === 'use') {
          let expiringBefore = null;
          try { expiringBefore = parseExpiringBefore(args.useExpiringBefore); }
          catch (e) { log('error', e.message); process.exitCode = 1; return; }
          return await resetCardUse(creds, { type: args.type, yes: args.yes, force: args.force, useExpiringBefore: expiringBefore });
        }
        if (args._[1] === 'list' || !args._[1]) {
          const { rows } = await resetCardList(creds);
          printCardRows(rows);
          log('info', '(只读查询,未调用 use/opportunity)');
          return;
        }
        log('error', '未知子命令'); process.exitCode = 1; return;
      }
      case 'continue': {
        const cwd = args.cwd ?? process.cwd();
        const r = await continueDesktopSession(cwd, { prompt: args.prompt ?? '请继续', timeoutMs: args.timeout });
        if (r.result === 'ok') log('ok', `续接完成 status=${r.status}`);
        else if (r.result === 'skipped-active') log('info', '会话正在运行,无需续接。');
        else process.exitCode = 3;
        return;
      }
      default:
        if (!cmd && process.stdin.isTTY) return await launchMenu();
        process.stdout.write(HELP);
        process.exitCode = cmd ? 1 : 0;
    }
  } catch (err) {
    if (err instanceof ApiError) {
      log('error', `API ${err.kind}${err.status ? ` HTTP ${err.status}` : ''}${err.businessCode ? ` code=${err.businessCode}` : ''}: ${err.message}`);
      if (err.kind === 'auth') { log('error', '鉴权失败已安全停止(不重试)。请检查登录状态或重新 zcode login。'); process.exitCode = 4; }
      else if (err.kind === 'rate_limited') { log('warn', `被限流。建议等待 ${fmtMs(err.retryAfterMs ?? backoffDelay('rate_limited', 1, null))} 后重试。`); process.exitCode = 3; }
      else process.exitCode = 3;
    } else { log('error', String(err?.stack ?? err)); process.exitCode = 1; }
  }
}
const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) await main();
