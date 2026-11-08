/**
 * DeepSeek 用量扩展 —— 本地服务
 *
 * 职责：
 *  1. 只读打开本机 OpenCode 的 opencode.db，聚合所有 DeepSeek 消息的 token / cost
 *     - OpenCode 2.x：读 session_v2 + session_message（新表）
 *     - OpenCode 1.x：读 session + message（旧表，兜底）
 *  2. 按官方峰谷时段重算费用（峰时 = 周一至周五 01:00-04:00、06:00-10:00 UTC）
 *  3. 读取本机 DeepSeek API key（env / secrets 文件 / opencode.db credential / auth.json），
 *     查询官方余额接口
 *     - OpenCode 2.x 把凭据从 auth.json 迁移进 opencode.db 的 credential 表，auth.json 不再更新
 *
 * 运行方式：由 OpenChamber host 以 Electron-as-Node 启动，
 * 端口与鉴权 token 来自 OPENCHAMBER_SERVICE_PORT / OPENCHAMBER_SERVICE_TOKEN。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { GuestStatusRow, GuestStatusView } from '@openchamber/sdk';

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT || 0);
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN || '';

/** 缓存保活窗口：期间请求直接复用（面板 60s 刷新一次，正好每次做一次增量） */
const USAGE_TTL_MS = 60_000;
/** 无请求多久后释放缓存 */
const USAGE_IDLE_RELEASE_MS = 10 * 60_000;
/** 增量刷新向前重叠的窗口：覆盖还在流式/刚落盘的消息 */
const REFRESH_OVERLAP_MS = 2 * 3_600_000;

// ---------------------------------------------------------------- 价目与时段

type Tier = 'flash' | 'pro';

interface TierPrice {
  hitOff: number;
  hitPeak: number;
  missOff: number;
  missPeak: number;
  outOff: number;
  outPeak: number;
}

/** 元 / 1M tokens，来自 DeepSeek 官方中文价目（2026-09） */
const PRICING: Record<Tier, TierPrice> = {
  flash: { hitOff: 0.02, hitPeak: 0.04, missOff: 1, missPeak: 2, outOff: 4, outPeak: 8 },
  pro: { hitOff: 0.15, hitPeak: 0.3, missOff: 4.5, missPeak: 9, outOff: 13.5, outPeak: 27 },
};

const PEAK_WINDOW_UTC = '周一至周五 01:00–04:00、06:00–10:00 UTC';
const PEAK_WINDOW_LOCAL = '北京时间 09:00–12:00、14:00–18:00';

function tierOf(model: string): Tier | null {
  const m = model.toLowerCase();
  if (!m.startsWith('deepseek')) return null;
  return m.includes('pro') ? 'pro' : 'flash';
}

/** 是否付费 DeepSeek 接口的调用：同族模型若走别的通道（如 opencode 免费额度 deepseek-v4.1-flash-free）不计费 */
function isBilledProvider(provider: string | null): boolean {
  return !provider || provider.toLowerCase().startsWith('deep');
}

function isPeak(date: Date): boolean {
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;
  const h = date.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

function nextChange(fromMs: number): { at: number; phase: 'peak' | 'offpeak' } {
  const current = isPeak(new Date(fromMs));
  let t = Math.ceil(fromMs / 60_000) * 60_000;
  for (let i = 0; i < 8 * 24 * 60; i += 1) {
    t += 60_000;
    const phase = isPeak(new Date(t));
    if (phase !== current) return { at: t, phase: phase ? 'peak' : 'offpeak' };
  }
  return { at: fromMs, phase: current ? 'peak' : 'offpeak' };
}

// ---------------------------------------------------------------- 工具函数

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function localDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function totalTokens(t: Tokens): number {
  return t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
}

function fmtTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtCny(n: number): string {
  if (n >= 100) return `¥${n.toFixed(1)}`;
  if (n >= 1) return `¥${n.toFixed(2)}`;
  return `¥${n.toFixed(3)}`;
}

const fmtInt = (n: number): string => Math.round(n).toLocaleString('en-US');

interface Tokens {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

function emptyTokens(): Tokens {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

function addTokens(a: Tokens, b: Tokens): Tokens {
  a.input += b.input;
  a.output += b.output;
  a.reasoning += b.reasoning;
  a.cacheRead += b.cacheRead;
  a.cacheWrite += b.cacheWrite;
  return a;
}

function messageOfficialCost(tokens: Tokens, tier: Tier | null, peak: boolean): number {
  if (!tier) return 0;
  const p = PRICING[tier];
  const hit = peak ? p.hitPeak : p.hitOff;
  const miss = peak ? p.missPeak : p.missOff;
  const out = peak ? p.outPeak : p.outOff;
  return (tokens.input * miss + tokens.cacheRead * hit + (tokens.output + tokens.reasoning) * out) / 1e6;
}

// ---------------------------------------------------------------- 数据源定位

function findDb(): string | null {
  const candidates = [
    process.env.OPENCODE_DB,
    join(homedir(), '.local', 'share', 'opencode', 'opencode.db'),
  ].filter((x): x is string => Boolean(x));
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

/** DeepSeek 凭据在 credential.value 中的形状：{ type:'key', key } 或 { type:'oauth', access, refresh } */
function credentialKey(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const candidate of [parsed.key, parsed.access, parsed.access_token]) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
  } catch {
    /* not JSON — fall through */
  }
  return null;
}

/**
 * OpenCode 2.x 自己持有凭据：启动时把 auth.json 导入一次，之后只写 opencode.db 的
 * credential 表（对应服务端 `/api/credential`）。这里直接只读该表，取 deepseek 的 key。
 */
function credentialFromDb(dbPath: string): { key: string; source: string } | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = db
      .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='credential'`)
      .get();
    if (!hasTable) return null;
    const rows = db
      .prepare(
        `SELECT value
           FROM credential
          WHERE integration_id = 'deepseek'
            AND (active IS NULL OR active = 1)
          ORDER BY time_updated DESC`,
      )
      .all() as Array<{ value?: string }>;
    for (const row of rows) {
      const key = credentialKey(row.value);
      if (key) return { key, source: 'opencode.db' };
    }
  } catch {
    /* ignore */
  } finally {
    db?.close();
  }
  return null;
}

function resolveApiKey(): { key: string | null; source: string | null } {
  const env = (process.env.DEEPSEEK_API_KEY || '').trim();
  if (env) return { key: env, source: 'env' };

  const secretFile = join(homedir(), '.config', 'opencode', 'secrets', 'deepseek-api-key');
  try {
    const v = readFileSync(secretFile, 'utf8').trim();
    if (v) return { key: v, source: 'secrets/deepseek-api-key' };
  } catch {
    /* ignore */
  }

  const dbPath = findDb();
  if (dbPath) {
    const stored = credentialFromDb(dbPath);
    if (stored) return stored;
  }

  const authFile = join(homedir(), '.local', 'share', 'opencode', 'auth.json');
  try {
    const auth = JSON.parse(readFileSync(authFile, 'utf8')) as Record<string, { key?: string }>;
    const entry = auth.deepseek;
    if (entry && typeof entry.key === 'string' && entry.key.trim()) {
      return { key: entry.key.trim(), source: 'auth.json' };
    }
  } catch {
    /* ignore */
  }

  return { key: null, source: null };
}

// ---------------------------------------------------------------- 用量数据层（v2 优先，v1 兜底）

type SchemaKind = 'v2' | 'v1';

interface UsageRow {
  id: string;
  sid: string;
  ts: number;
  model: string;
  provider: string | null;
  tokens: Tokens;
  cost: number;
}

interface SessionMetaRow {
  parentId: string | null;
  title: string;
  created: number;
  directory: string;
  viewed: number;
}

interface UsageData {
  schema: SchemaKind;
  dbPath: string;
  generatedAt: number;
  rows: UsageRow[];
  byId: Map<string, UsageRow>;
  meta: Map<string, SessionMetaRow>;
  children: Map<string, string[]>;
}

function detectSchema(db: DatabaseSync): SchemaKind {
  try {
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_v2','session_message')`)
      .all() as Array<{ name?: string }>;
    if (tables.length === 2) {
      const count = db.prepare('SELECT COUNT(*) AS n FROM session_message').get() as { n?: number } | undefined;
      if (num(count?.n) > 0) return 'v2';
    }
  } catch {
    /* fall through to v1 */
  }
  return 'v1';
}

function rowToUsage(row: Record<string, unknown>): UsageRow {
  const ts = num(row.ts);
  const tokens: Tokens = {
    input: num(row.input),
    output: num(row.output),
    reasoning: num(row.reasoning),
    cacheRead: num(row.cache_read),
    cacheWrite: num(row.cache_write),
  };
  const model = row.model ? String(row.model) : '';
  return {
    id: String(row.id ?? ''),
    sid: String(row.sid ?? ''),
    ts,
    model,
    provider: row.provider ? String(row.provider) : null,
    tokens,
    cost: num(row.cost),
  };
}

function openDb(dbPath: string): DatabaseSync {
  return new DatabaseSync(dbPath, { readOnly: true });
}

const ROW_SELECT_V2 = `SELECT id,
        session_id AS sid,
        time_created AS ts,
        json_extract(data,'$.model.id') AS model,
        json_extract(data,'$.model.providerID') AS provider,
        json_extract(data,'$.tokens.input') AS input,
        json_extract(data,'$.tokens.output') AS output,
        json_extract(data,'$.tokens.reasoning') AS reasoning,
        json_extract(data,'$.tokens.cache.read') AS cache_read,
        json_extract(data,'$.tokens.cache.write') AS cache_write,
        json_extract(data,'$.cost') AS cost
 FROM session_message
 WHERE type = 'assistant'
   AND json_extract(data,'$.model.id') LIKE 'deepseek%'
   -- 只统计付费 DeepSeek 接口的调用：同族模型走别的通道（opencode 免费额度 deepseek-v4.1-flash-free）不计费，也不进面板
   AND COALESCE(json_extract(data,'$.model.providerID'), 'deepseek') LIKE 'deep%'`;

const ROW_SELECT_V1 = `SELECT id,
        session_id AS sid,
        time_created AS ts,
        json_extract(data,'$.modelID') AS model,
        json_extract(data,'$.providerID') AS provider,
        json_extract(data,'$.tokens.input') AS input,
        json_extract(data,'$.tokens.output') AS output,
        json_extract(data,'$.tokens.reasoning') AS reasoning,
        json_extract(data,'$.tokens.cache.read') AS cache_read,
        json_extract(data,'$.tokens.cache.write') AS cache_write,
        json_extract(data,'$.cost') AS cost
 FROM message
 WHERE json_extract(data,'$.role') = 'assistant'
   AND json_extract(data,'$.modelID') LIKE 'deepseek%'
   -- 同上：免费额度模型同族但不计费
   AND COALESCE(json_extract(data,'$.providerID'), 'deepseek') LIKE 'deep%'`;

/** 读取 DeepSeek 助手消息；sinceMs 走 time_created 索引只取新窗口 */
function loadRows(db: DatabaseSync, schema: SchemaKind, sinceMs?: number): UsageRow[] {
  const base = schema === 'v2' ? ROW_SELECT_V2 : ROW_SELECT_V1;
  const useSince = typeof sinceMs === 'number' && sinceMs > 0;
  const stmt = db.prepare(useSince ? `${base} AND time_created >= ?` : base);
  const raw = (useSince ? stmt.all(sinceMs) : stmt.all()) as Array<Record<string, unknown>>;
  const rows: UsageRow[] = [];
  for (const r of raw) {
    const row = rowToUsage(r);
    if (!row.id || !row.model) continue;
    rows.push(row);
  }
  return rows;
}

function loadMeta(
  db: DatabaseSync,
  schema: SchemaKind,
): { meta: Map<string, SessionMetaRow>; children: Map<string, string[]> } {
  const meta = new Map<string, SessionMetaRow>();
  const children = new Map<string, string[]>();
  const sessions = db
    .prepare(
      schema === 'v2'
        ? 'SELECT id, parent_id AS parentId, title, time_created AS created, directory, time_viewed AS viewed FROM session_v2'
        : 'SELECT id, parent_id AS parentId, title, time_created AS created, directory, 0 AS viewed FROM session',
    )
    .all() as Array<Record<string, unknown>>;
  for (const s of sessions) {
    meta.set(String(s.id), {
      parentId: s.parentId ? String(s.parentId) : null,
      title: String(s.title ?? ''),
      created: num(s.created),
      directory: String(s.directory ?? ''),
      viewed: num(s.viewed),
    });
  }
  for (const [id, m] of meta) {
    if (!m.parentId) continue;
    const list = children.get(m.parentId);
    if (list) list.push(id);
    else children.set(m.parentId, [id]);
  }
  return { meta, children };
}

function loadUsage(dbPath: string): UsageData {
  const db = openDb(dbPath);
  try {
    const schema = detectSchema(db);
    const rows = loadRows(db, schema);
    const { meta, children } = loadMeta(db, schema);
    return {
      schema,
      dbPath,
      generatedAt: Date.now(),
      rows,
      byId: new Map(rows.map((r) => [r.id, r])),
      meta,
      children,
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------- 聚合

interface DayAgg {
  date: string;
  requests: number;
  tokens: Tokens;
  cost: number; // OpenCode 记账（USD）
  official: number; // 按官方峰谷价重算（元）
  peakOfficial: number;
  offOfficial: number;
}

interface ModelAgg {
  model: string;
  tier: Tier | null;
  requests: number;
  tokens: Tokens;
  cost: number;
  official: number;
  peakOfficial: number;
  offOfficial: number;
}

interface UsageSnapshot {
  generatedAt: number;
  schema: SchemaKind;
  dbPath: string;
  messageTotal: number;
  firstTs: number | null;
  lastTs: number | null;
  totals: {
    requests: number;
    tokens: Tokens;
    cost: number;
    official: number;
    peakOfficial: number;
    offOfficial: number;
  };
  days: Map<string, DayAgg>;
  models: Map<string, ModelAgg>;
}

function emptyDay(date: string): DayAgg {
  return { date, requests: 0, tokens: emptyTokens(), cost: 0, official: 0, peakOfficial: 0, offOfficial: 0 };
}

function emptyModel(model: string, tier: Tier | null): ModelAgg {
  return { model, tier, requests: 0, tokens: emptyTokens(), cost: 0, official: 0, peakOfficial: 0, offOfficial: 0 };
}

/** 增量把一行加入（sign=1）或撤销（sign=-1）快照 */
function applySnapshotDelta(snapshot: UsageSnapshot, row: UsageRow, sign: 1 | -1): void {
  const ts = row.ts;
  if (!ts) return;
  const peak = isPeak(new Date(ts));
  const official = messageOfficialCost(row.tokens, tierOf(row.model), peak) * sign;
  const signedTokens = {
    input: row.tokens.input * sign,
    output: row.tokens.output * sign,
    reasoning: row.tokens.reasoning * sign,
    cacheRead: row.tokens.cacheRead * sign,
    cacheWrite: row.tokens.cacheWrite * sign,
  };

  const totals = snapshot.totals;
  totals.requests += sign;
  addTokens(totals.tokens, signedTokens);
  totals.cost += row.cost * sign;
  totals.official += official;
  if (peak) totals.peakOfficial += official;
  else totals.offOfficial += official;

  snapshot.messageTotal += sign;
  if (sign > 0) {
    if (snapshot.firstTs === null || ts < snapshot.firstTs) snapshot.firstTs = ts;
    if (snapshot.lastTs === null || ts > snapshot.lastTs) snapshot.lastTs = ts;
  }

  const dk = localDate(ts);
  let day = snapshot.days.get(dk);
  if (!day) {
    day = emptyDay(dk);
    snapshot.days.set(dk, day);
  }
  day.requests += sign;
  addTokens(day.tokens, signedTokens);
  day.cost += row.cost * sign;
  day.official += official;
  if (peak) day.peakOfficial += official;
  else day.offOfficial += official;

  let agg = snapshot.models.get(row.model);
  if (!agg) {
    agg = emptyModel(row.model, tierOf(row.model));
    snapshot.models.set(row.model, agg);
  }
  agg.requests += sign;
  addTokens(agg.tokens, signedTokens);
  agg.cost += row.cost * sign;
  agg.official += official;
  if (peak) agg.peakOfficial += official;
  else agg.offOfficial += official;
}

function buildSnapshot(data: UsageData): UsageSnapshot {
  const snapshot: UsageSnapshot = {
    generatedAt: data.generatedAt,
    schema: data.schema,
    dbPath: data.dbPath,
    messageTotal: data.rows.length,
    firstTs: null,
    lastTs: null,
    totals: { requests: 0, tokens: emptyTokens(), cost: 0, official: 0, peakOfficial: 0, offOfficial: 0 },
    days: new Map(),
    models: new Map(),
  };
  // 全量构建走内联快路径（比逐行 applySnapshotDelta 少一层函数调用与临时对象）
  for (const row of data.rows) {
    const ts = row.ts;
    if (!ts) continue;
    const tokens = row.tokens;
    const cost = row.cost;
    const peak = isPeak(new Date(ts));
    const official = messageOfficialCost(tokens, tierOf(row.model), peak);

    if (snapshot.firstTs === null || ts < snapshot.firstTs) snapshot.firstTs = ts;
    if (snapshot.lastTs === null || ts > snapshot.lastTs) snapshot.lastTs = ts;

    const totals = snapshot.totals;
    totals.requests += 1;
    addTokens(totals.tokens, tokens);
    totals.cost += cost;
    totals.official += official;
    if (peak) totals.peakOfficial += official;
    else totals.offOfficial += official;

    const dk = localDate(ts);
    let day = snapshot.days.get(dk);
    if (!day) {
      day = emptyDay(dk);
      snapshot.days.set(dk, day);
    }
    day.requests += 1;
    addTokens(day.tokens, tokens);
    day.cost += cost;
    day.official += official;
    if (peak) day.peakOfficial += official;
    else day.offOfficial += official;

    let agg = snapshot.models.get(row.model);
    if (!agg) {
      agg = emptyModel(row.model, tierOf(row.model));
      snapshot.models.set(row.model, agg);
    }
    agg.requests += 1;
    addTokens(agg.tokens, tokens);
    agg.cost += cost;
    agg.official += official;
    if (peak) agg.peakOfficial += official;
    else agg.offOfficial += official;
  }
  return snapshot;
}

/** 同一行数据是否完全一致（用于跳过无用重算） */
function sameRow(a: UsageRow, b: UsageRow): boolean {
  return (
    a.ts === b.ts &&
    a.sid === b.sid &&
    a.model === b.model &&
    a.provider === b.provider &&
    a.cost === b.cost &&
    a.tokens.input === b.tokens.input &&
    a.tokens.output === b.tokens.output &&
    a.tokens.reasoning === b.tokens.reasoning &&
    a.tokens.cacheRead === b.tokens.cacheRead &&
    a.tokens.cacheWrite === b.tokens.cacheWrite
  );
}

// ---------------------------------------------------------------- 单会话聚合（含子代理）

interface SessionSide {
  requests: number;
  tokens: Tokens;
  official: number;
  cost: number;
}

interface SessionAgg extends SessionSide {
  id: string;
  startedAt: number;
  lastMessageAt: number | null;
  peakOfficial: number;
  offOfficial: number;
  main: SessionSide;
  children: SessionSide;
}

function emptySide(): SessionSide {
  return { requests: 0, tokens: emptyTokens(), official: 0, cost: 0 };
}

function subtreeIds(data: UsageData, sessionId: string): Set<string> {
  const ids = new Set<string>([sessionId]);
  const queue = [sessionId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const child of data.children.get(current) ?? []) {
      if (!ids.has(child)) {
        ids.add(child);
        queue.push(child);
      }
    }
  }
  return ids;
}

function aggregateSession(data: UsageData, sessionId: string): SessionAgg | null {
  const meta = data.meta.get(sessionId);
  if (!meta) return null;

  const ids = subtreeIds(data, sessionId);
  const agg: SessionAgg = {
    id: sessionId,
    startedAt: meta.created,
    lastMessageAt: null,
    ...emptySide(),
    peakOfficial: 0,
    offOfficial: 0,
    main: emptySide(),
    children: emptySide(),
  };

  for (const row of data.rows) {
    if (!ids.has(row.sid)) continue;
    const peak = row.ts ? isPeak(new Date(row.ts)) : false;
    const official = messageOfficialCost(row.tokens, tierOf(row.model), peak);
    const side = row.sid === sessionId ? agg.main : agg.children;

    agg.requests += 1;
    addTokens(agg.tokens, row.tokens);
    agg.cost += row.cost;
    agg.official += official;
    if (peak) agg.peakOfficial += official;
    else agg.offOfficial += official;

    if (row.ts && (agg.lastMessageAt === null || row.ts > agg.lastMessageAt)) agg.lastMessageAt = row.ts;

    side.requests += 1;
    addTokens(side.tokens, row.tokens);
    side.official += official;
    side.cost += row.cost;
  }

  return agg;
}

function sessionToCny(agg: SessionAgg, fxRate: number): Record<string, unknown> {
  return {
    ...agg,
    cost: agg.cost * fxRate,
    main: { ...agg.main, cost: agg.main.cost * fxRate },
    children: { ...agg.children, cost: agg.children.cost * fxRate },
  };
}

// ---------------------------------------------------------------- 会话排行（按根会话归并子代理）

interface SessionRankRow {
  id: string;
  title: string;
  official: number;
  cost: number;
  requests: number;
  tokens: Tokens;
  startedAt: number;
  lastMessageAt: number;
}

function rankSessions(data: UsageData, sinceMs: number, untilMs: number, limit: number): { sessions: SessionRankRow[] } {
  const roots = new Map<string, SessionRankRow>();

  for (const row of data.rows) {
    if (row.ts < sinceMs || row.ts > untilMs) continue;

    let sid = row.sid;
    let parent = data.meta.get(sid)?.parentId ?? null;
    let guard = 0;
    while (parent && guard < 64) {
      sid = parent;
      parent = data.meta.get(sid)?.parentId ?? null;
      guard += 1;
    }

    const meta = data.meta.get(sid);
    const peak = isPeak(new Date(row.ts));
    const official = messageOfficialCost(row.tokens, tierOf(row.model), peak);

    let agg = roots.get(sid);
    if (!agg) {
      agg = {
        id: sid,
        title: meta?.title || sid,
        official: 0,
        cost: 0,
        requests: 0,
        tokens: emptyTokens(),
        startedAt: meta?.created ?? row.ts,
        lastMessageAt: 0,
      };
      roots.set(sid, agg);
    }
    agg.requests += 1;
    addTokens(agg.tokens, row.tokens);
    agg.official += official;
    agg.cost += row.cost;
    if (row.ts > agg.lastMessageAt) agg.lastMessageAt = row.ts;
  }

  const sessions = [...roots.values()].sort((a, b) => b.official - a.official).slice(0, limit);
  return { sessions };
}

// ---------------------------------------------------------------- 缓存

interface UsageCache {
  at: number;
  lastUsedAt: number;
  data: UsageData;
  snapshot: UsageSnapshot;
}

let usageCache: UsageCache | null = null;

/** 只重扫最近窗口并合并；返回 false 表示存储结构变了，需要全量重建 */
function refreshUsage(cache: UsageCache, dbPath: string): boolean {
  const db = openDb(dbPath);
  try {
    const schema = detectSchema(db);
    if (schema !== cache.data.schema) return false;

    const cursor = cache.snapshot.lastTs ?? 0;
    const since = Math.max(0, cursor - REFRESH_OVERLAP_MS);
    const fresh = loadRows(db, schema, since);
    const { meta, children } = loadMeta(db, schema);

    cache.data.meta = meta;
    cache.data.children = children;
    cache.data.generatedAt = Date.now();

    for (const row of fresh) {
      const existing = cache.data.byId.get(row.id);
      if (existing) {
        if (sameRow(existing, row)) continue;
        applySnapshotDelta(cache.snapshot, existing, -1);
        existing.sid = row.sid;
        existing.ts = row.ts;
        existing.model = row.model;
        existing.provider = row.provider;
        existing.tokens = row.tokens;
        existing.cost = row.cost;
        applySnapshotDelta(cache.snapshot, existing, 1);
      } else {
        cache.data.byId.set(row.id, row);
        cache.data.rows.push(row);
        applySnapshotDelta(cache.snapshot, row, 1);
      }
    }

    cache.snapshot.generatedAt = cache.data.generatedAt;
    return true;
  } finally {
    db.close();
  }
}

function getUsage(): { data: UsageData; snapshot: UsageSnapshot } | { error: string } {
  const dbPath = findDb();
  if (!dbPath) return { error: 'opencode.db not found' };
  const now = Date.now();

  if (usageCache && usageCache.data.dbPath === dbPath) {
    usageCache.lastUsedAt = now;
    if (now - usageCache.at < USAGE_TTL_MS) return usageCache;

    try {
      if (refreshUsage(usageCache, dbPath)) {
        usageCache.at = now;
        return usageCache;
      }
      // schema 变了 → 落到下面全量重建
    } catch {
      // 刷新失败（例如库被锁）：先用旧数据，10 秒后再试
      usageCache.at = now - USAGE_TTL_MS + 10_000;
      return usageCache;
    }
  }

  const data = loadUsage(dbPath);
  const snapshot = buildSnapshot(data);
  usageCache = { at: now, lastUsedAt: now, data, snapshot };
  return usageCache;
}

// 空闲释放：长时间没人请求就把整块缓存丢掉（内存还给系统）
setInterval(() => {
  if (usageCache && Date.now() - usageCache.lastUsedAt > USAGE_IDLE_RELEASE_MS) {
    usageCache = null;
  }
}, 60_000).unref();

// ---------------------------------------------------------------- 单条消息查询（绕过缓存）

function findMessageOnce(dbPath: string, id: string): UsageRow | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const schema = detectSchema(db);
    if (schema === 'v2') {
      const row = db
        .prepare(
          `SELECT id,
                  session_id AS sid,
                  time_created AS ts,
                  json_extract(data,'$.model.id') AS model,
                  json_extract(data,'$.model.providerID') AS provider,
                  json_extract(data,'$.tokens.input') AS input,
                  json_extract(data,'$.tokens.output') AS output,
                  json_extract(data,'$.tokens.reasoning') AS reasoning,
                  json_extract(data,'$.tokens.cache.read') AS cache_read,
                  json_extract(data,'$.tokens.cache.write') AS cache_write,
                  json_extract(data,'$.cost') AS cost
           FROM session_message
           WHERE id = ? AND type = 'assistant'`,
        )
        .get(id) as Record<string, unknown> | undefined;
      if (!row) return null;
      const parsed = rowToUsage(row);
      return parsed.model && isBilledProvider(parsed.provider) ? parsed : null;
    }
    const row = db
      .prepare(
        `SELECT id,
                session_id AS sid,
                time_created AS ts,
                json_extract(data,'$.modelID') AS model,
                json_extract(data,'$.providerID') AS provider,
                json_extract(data,'$.tokens.input') AS input,
                json_extract(data,'$.tokens.output') AS output,
                json_extract(data,'$.tokens.reasoning') AS reasoning,
                json_extract(data,'$.tokens.cache.read') AS cache_read,
                json_extract(data,'$.tokens.cache.write') AS cache_write,
                json_extract(data,'$.cost') AS cost
         FROM message
         WHERE id = ? AND json_extract(data,'$.role') = 'assistant'`,
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const parsed = rowToUsage(row);
    return parsed.model && isBilledProvider(parsed.provider) ? parsed : null;
  } finally {
    db.close();
  }
}

function messageExists(dbPath: string, id: string): boolean {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const schema = detectSchema(db);
    const table = schema === 'v2' ? 'session_message' : 'message';
    const row = db.prepare(`SELECT 1 AS ok FROM ${table} WHERE id = ?`).get(id);
    return Boolean(row);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------- 余额与汇率

interface BalanceResult {
  ok: boolean;
  source?: string | null;
  isAvailable?: boolean;
  currency?: string | null;
  total?: string | null;
  granted?: string | null;
  toppedUp?: string | null;
  at?: number;
  reason?: string;
  message?: string;
}

let balanceCache: { at: number; data: BalanceResult } | null = null;
const BALANCE_TTL_MS = 60_000;

const FX_FALLBACK = 6.72;
let fxCache: { at: number; rate: number; source: string } | null = null;

async function getFxRate(): Promise<{ at: number; rate: number; source: string }> {
  if (fxCache && Date.now() - fxCache.at < (fxCache.source === 'fallback' ? 3_600_000 : 12 * 3_600_000)) {
    return fxCache;
  }
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(10_000) });
    const body = (await res.json()) as { rates?: Record<string, unknown> };
    const rate = Number(body?.rates?.CNY);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error('bad rates');
    fxCache = { at: Date.now(), rate, source: 'open.er-api.com' };
  } catch {
    fxCache = { at: Date.now(), rate: FX_FALLBACK, source: 'fallback' };
  }
  return fxCache;
}

async function getBalance(): Promise<BalanceResult> {
  const now = Date.now();
  if (balanceCache && now - balanceCache.at < BALANCE_TTL_MS) return balanceCache.data;

  const { key, source } = resolveApiKey();
  if (!key) {
    const data: BalanceResult = { ok: false, reason: 'no-key' };
    balanceCache = { at: now, data };
    return data;
  }
  try {
    const res = await fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as {
      is_available?: boolean;
      balance_infos?: Array<Record<string, unknown>>;
    };
    const info = Array.isArray(body.balance_infos) && body.balance_infos.length > 0 ? body.balance_infos[0] : null;
    const data: BalanceResult = {
      ok: true,
      source,
      isAvailable: Boolean(body.is_available),
      currency: info ? String(info.currency ?? '') : null,
      total: info ? String(info.total_balance ?? '') : null,
      granted: info ? String(info.granted_balance ?? '') : null,
      toppedUp: info ? String(info.topped_up_balance ?? '') : null,
      at: now,
    };
    balanceCache = { at: now, data };
    return data;
  } catch (error) {
    const data: BalanceResult = {
      ok: false,
      reason: 'request-failed',
      message: error instanceof Error ? error.message : String(error),
      at: now,
    };
    balanceCache = { at: now, data };
    return data;
  }
}

// ---------------------------------------------------------------- 响应组装

function serializeDays(snapshot: UsageSnapshot, days: number, fxRate: number): unknown[] {
  const out: unknown[] = [];
  const today = new Date();
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const agg = snapshot.days.get(key);
    out.push(
      agg
        ? { ...agg, cost: agg.cost * fxRate }
        : { date: key, requests: 0, tokens: emptyTokens(), cost: 0, official: 0, peakOfficial: 0, offOfficial: 0 },
    );
  }
  return out;
}

async function buildSummary(days: number, sessionId?: string | null): Promise<Record<string, unknown>> {
  const usage = getUsage();
  const now = Date.now();
  const phase: 'peak' | 'offpeak' = isPeak(new Date(now)) ? 'peak' : 'offpeak';
  const change = nextChange(now);
  const balance = await getBalance();
  const fx = await getFxRate();
  const fxInfo = { usdCny: Number(fx.rate.toFixed(4)), source: fx.source, at: fx.at };

  if ('error' in usage) {
    return {
      ok: false,
      generatedAt: now,
      error: usage.error,
      balance,
      fx: fxInfo,
      now: {
        utc: new Date(now).toISOString(),
        isPeak: phase === 'peak',
        phase,
        nextChangeAt: change.at,
        nextPhase: change.phase,
      },
      window: { utc: PEAK_WINDOW_UTC, local: PEAK_WINDOW_LOCAL },
      pricing: PRICING,
    };
  }

  const { data, snapshot } = usage;
  const todayAgg = snapshot.days.get(localDate(now)) ?? null;
  const sessionAgg = sessionId ? aggregateSession(data, sessionId) : null;

  return {
    ok: true,
    generatedAt: now,
    now: {
      utc: new Date(now).toISOString(),
      local: new Date(now).toLocaleString('zh-CN', { hour12: false }),
      isPeak: phase === 'peak',
      phase,
      nextChangeAt: change.at,
      nextPhase: change.phase,
    },
    window: { utc: PEAK_WINDOW_UTC, local: PEAK_WINDOW_LOCAL },
    pricing: PRICING,
    balance,
    fx: fxInfo,
    session: sessionAgg ? sessionToCny(sessionAgg, fx.rate) : null,
    db: {
      path: snapshot.dbPath,
      schema: snapshot.schema,
      messages: snapshot.messageTotal,
      firstTs: snapshot.firstTs,
      lastTs: snapshot.lastTs,
      cachedAt: snapshot.generatedAt,
    },
    totals: { ...snapshot.totals, cost: snapshot.totals.cost * fx.rate },
    today: todayAgg ? { ...todayAgg, cost: todayAgg.cost * fx.rate } : null,
    models: [...snapshot.models.values()]
      .sort((a, b) => b.official - a.official || b.requests - a.requests)
      .map((m) => ({ ...m, cost: m.cost * fx.rate })),
    days: serializeDays(snapshot, days, fx.rate),
    notes: ['官方价按人民币价目与峰谷时段逐条重算；缓存不计写入费；OpenCode 记账按 USD→CNY 折算'],
  };
}

// ---------------------------------------------------------------- Work Status 区块（source 模式）

function normalizeDir(value: string | null | undefined): string {
  return (value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function countdownShort(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const STATUS_TEXT = {
  zh: {
    session: '本会话',
    sessionTip: (main: string, children: string, calls: string) => `主 ${main} · 子代理 ${children} · ${calls} 次`,
    today: '今日',
    todayTip: (calls: string, tokens: string) => `${calls} 次 · ${tokens} tokens`,
    balance: '余额',
    balanceTip: (top: string, granted: string) => `充值 ${top} · 赠送 ${granted}`,
    noKey: '未找到本机 DeepSeek key',
    balanceUnavailable: '余额不可用',
    phase: '峰谷',
    peak: '峰时',
    offpeak: '谷时',
    switchesIn: (time: string) => `距切换 ${time}`,
    note: '官方价按人民币价目与峰谷时段重算',
    refresh: '刷新',
  },
  en: {
    session: 'Session',
    sessionTip: (main: string, children: string, calls: string) => `main ${main} · subagents ${children} · ${calls} calls`,
    today: 'Today',
    todayTip: (calls: string, tokens: string) => `${calls} calls · ${tokens} tokens`,
    balance: 'Balance',
    balanceTip: (top: string, granted: string) => `topped-up ${top} · granted ${granted}`,
    noKey: 'No local DeepSeek key',
    balanceUnavailable: 'Balance unavailable',
    phase: 'Peak',
    peak: 'peak',
    offpeak: 'off-peak',
    switchesIn: (time: string) => `switches in ${time}`,
    note: 'Official cost recomputed with the CNY price list and peak windows',
    refresh: 'Refresh',
  },
} as const;

function rootOfSession(data: UsageData, sessionId: string): string {
  let sid = sessionId;
  let parent = data.meta.get(sid)?.parentId ?? null;
  let guard = 0;
  while (parent && guard < 64) {
    sid = parent;
    parent = data.meta.get(sid)?.parentId ?? null;
    guard += 1;
  }
  return sid;
}

/** source 模式拿不到 session id；用「最近查看时间」优先，回退到目录内最近消息活动 */
function latestSessionInDirectory(
  data: UsageData,
  directory: string,
): { agg: SessionAgg; title: string } | null {
  const dir = normalizeDir(directory);
  if (!dir) return null;

  const lastByRoot = new Map<string, number>();
  for (const row of data.rows) {
    const root = rootOfSession(data, row.sid);
    const prev = lastByRoot.get(root) ?? 0;
    if (row.ts > prev) lastByRoot.set(root, row.ts);
  }

  let bestId: string | null = null;
  let bestScore = -1;
  for (const [id, meta] of data.meta) {
    if (meta.parentId) continue;
    if (normalizeDir(meta.directory) !== dir) continue;
    const score = Math.max(meta.viewed, lastByRoot.get(id) ?? 0);
    if (score > bestScore) {
      bestScore = score;
      bestId = id;
    }
  }
  if (!bestId) return null;

  const agg = aggregateSession(data, bestId);
  if (!agg) return null;
  return { agg, title: data.meta.get(bestId)?.title ?? bestId };
}

async function buildStatusView(locale: string | null, directory: string | null): Promise<GuestStatusView> {
  const zh = String(locale ?? '').toLowerCase().startsWith('zh');
  const text = STATUS_TEXT[zh ? 'zh' : 'en'];
  const usage = getUsage();
  const now = Date.now();
  const peak = isPeak(new Date(now));
  const change = nextChange(now);

  if ('error' in usage) {
    return { rows: [{ kind: 'note', id: 'error', text: usage.error, tone: 'error' }], controls: [] };
  }

  const { data, snapshot } = usage;
  const today = snapshot.days.get(localDate(now)) ?? null;
  const session = directory ? latestSessionInDirectory(data, directory) : null;
  const balance = await getBalance();
  const sym = balance.currency === 'CNY' ? '¥' : balance.currency ? `${balance.currency} ` : '';

  const rows: GuestStatusRow[] = [];

  if (session) {
    rows.push({
      kind: 'line',
      id: 'session',
      label: text.session,
      icon: 'chat-3',
      value: fmtCny(session.agg.official),
      tooltip: `${text.sessionTip(
        fmtCny(session.agg.main.official),
        fmtCny(session.agg.children.official),
        fmtInt(session.agg.requests),
      )}${session.title ? ` · ${session.title}` : ''}`,
    });
  }

  rows.push({
    kind: 'line',
    id: 'today',
    label: text.today,
    icon: 'calendar',
    value: fmtCny(today?.official ?? 0),
    tooltip: text.todayTip(fmtInt(today?.requests ?? 0), fmtTokens(today ? totalTokens(today.tokens) : 0)),
  });

  rows.push({
    kind: 'line',
    id: 'balance',
    label: text.balance,
    icon: 'wallet-3',
    value: balance.ok ? `${sym}${balance.total ?? '—'}` : '—',
    valueTone: balance.ok && balance.isAvailable === false ? 'warning' : 'default',
    tooltip: balance.ok
      ? text.balanceTip(`${sym}${balance.toppedUp ?? '—'}`, `${sym}${balance.granted ?? '—'}`)
      : balance.reason === 'no-key'
        ? text.noKey
        : text.balanceUnavailable,
  });

  rows.push({
    kind: 'line',
    id: 'phase',
    label: text.phase,
    icon: 'time',
    dot: peak ? 'warning' : 'success',
    value: `${peak ? text.peak : text.offpeak} · ${text.switchesIn(countdownShort(change.at - now))}`,
  });

  rows.push({ kind: 'note', id: 'note', text: text.note, tone: 'muted' });

  return {
    rows,
    controls: [{ kind: 'button', id: 'refresh', label: text.refresh }],
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- HTTP 服务

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

const server = createServer((req, res) => {
  const auth = req.headers.authorization || '';
  if (TOKEN && auth !== `Bearer ${TOKEN}`) {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('unauthorized');
    return;
  }

  const url = new URL(req.url || '/', 'http://127.0.0.1');

  void (async () => {
    try {
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        return;
      }

      if (url.pathname === '/summary') {
        const days = Math.min(Math.max(Number(url.searchParams.get('days') || 30) || 30, 1), 365);
        const sessionRaw = url.searchParams.get('session') || '';
        const sessionId = /^[A-Za-z0-9_-]{1,80}$/.test(sessionRaw) ? sessionRaw : null;
        sendJson(res, 200, await buildSummary(days, sessionId));
        return;
      }

      if (url.pathname === '/message') {
        const id = (url.searchParams.get('id') || '').trim();
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
          sendJson(res, 400, { ok: false, error: 'bad-id' });
          return;
        }
        const dbPath = findDb();
        if (!dbPath) {
          sendJson(res, 404, { ok: false, error: 'db-not-found' });
          return;
        }
        const row = findMessageOnce(dbPath, id);
        if (!row) {
          sendJson(res, 404, { ok: false, error: messageExists(dbPath, id) ? 'not-deepseek' : 'not-found' });
          return;
        }
        const peak = row.ts ? isPeak(new Date(row.ts)) : false;
        const tier = tierOf(row.model);
        const official = messageOfficialCost(row.tokens, tier, peak);
        const fx = await getFxRate();
        sendJson(res, 200, {
          ok: true,
          id,
          sessionId: row.sid,
          ts: row.ts,
          model: row.model,
          provider: row.provider,
          tier,
          peak,
          tokens: row.tokens,
          official,
          cost: row.cost * fx.rate,
          fx: { usdCny: Number(fx.rate.toFixed(4)), source: fx.source },
        });
        return;
      }

      if (url.pathname === '/sessions') {
        const daysParam = Math.min(Math.max(Number(url.searchParams.get('days') || 30) || 30, 1), 365);
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 20) || 20, 1), 100);
        const usage = getUsage();
        if ('error' in usage) {
          sendJson(res, 404, { ok: false, error: usage.error });
          return;
        }
        const now = Date.now();
        const sinceRaw = Number(url.searchParams.get('since') || '');
        const untilRaw = Number(url.searchParams.get('until') || '');
        const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : now - daysParam * 86_400_000;
        const until = Number.isFinite(untilRaw) && untilRaw > since ? untilRaw : now;
        const { sessions } = rankSessions(usage.data, since, until, limit);
        const fx = await getFxRate();
        sendJson(res, 200, {
          ok: true,
          days: daysParam,
          since,
          until,
          sessions: sessions.map((s) => ({ ...s, cost: s.cost * fx.rate })),
          fx: { usdCny: Number(fx.rate.toFixed(4)), source: fx.source },
        });
        return;
      }

      if (url.pathname === '/quota') {
        const body = await readJsonBody(req);
        if (!body || body.method !== 'usage.read') {
          sendJson(res, 200, { ok: false, error: { message: 'unsupported-method' } });
          return;
        }
        const usage = getUsage();
        if ('error' in usage) {
          sendJson(res, 200, {
            ok: true,
            data: { ok: false, configured: true, error: usage.error, usage: null },
          });
          return;
        }
        const now = Date.now();
        const { snapshot } = usage;
        const today = snapshot.days.get(localDate(now)) ?? null;
        const yesterdayDate = new Date(now);
        yesterdayDate.setDate(yesterdayDate.getDate() - 1);
        const yesterday = snapshot.days.get(localDate(yesterdayDate.getTime())) ?? null;
        let last7 = 0;
        for (let i = 0; i < 7; i += 1) {
          const d = new Date(now);
          d.setDate(d.getDate() - i);
          last7 += snapshot.days.get(localDate(d.getTime()))?.official ?? 0;
        }
        const endOfDay = new Date();
        endOfDay.setHours(24, 0, 0, 0);
        sendJson(res, 200, {
          ok: true,
          data: {
            ok: true,
            configured: true,
            planLabel: '官方价',
            usage: {
              windows: {
                今日: {
                  usedPercent: null,
                  windowSeconds: 86400,
                  resetAt: endOfDay.getTime(),
                  valueLabel: fmtCny(today?.official ?? 0),
                },
                昨日: {
                  usedPercent: null,
                  windowSeconds: 86400,
                  valueLabel: fmtCny(yesterday?.official ?? 0),
                },
                近7天: {
                  usedPercent: null,
                  windowSeconds: 604800,
                  valueLabel: fmtCny(last7),
                },
              },
            },
          },
        });
        return;
      }

      if (url.pathname === '/status') {
        const locale = url.searchParams.get('locale');
        const directory = url.searchParams.get('directory');
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (body?.id === 'refresh' && usageCache) usageCache.at = 0;
        }
        sendJson(res, 200, await buildStatusView(locale, directory));
        return;
      }

      if (url.pathname === '/balance') {
        sendJson(res, 200, await getBalance());
        return;
      }

      sendJson(res, 404, { error: 'not-found' });
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  })();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[deepseek-usage] service listening on 127.0.0.1:${PORT}`);
});
