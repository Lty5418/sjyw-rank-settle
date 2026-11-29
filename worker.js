/**
 * 时空跃动 · 排位结算权威服务器（Cloudflare Worker）
 * github.com/Lty5418 版权所有
 *
 * 职责边界（务必遵守）：
 *   ✅ 只服务【排位赛】：开局登记、结尾收数据、异常检测、胜负判定、反作弊处罚、写库
 *   ❌ 绝不介入普通多人联机（Coop 房间）与聊天——那些继续走 MQTT P2P，每一帧都不经过本 Worker
 *
 * 密钥（SERVICE_ROLE_KEY / SETTLE_SECRET）只存在于 Worker 环境变量，永不下发客户端。
 */

// ======================= 基础工具 =======================
const JSON_H = { 'content-type': 'application/json; charset=utf-8' };

function json(body, status, req) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      ...JSON_H,
      'access-control-allow-origin': (req && req.headers.get('origin')) || '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'cache-control': 'no-store',
    },
  });
}

function readCfg(env) {
  return {
    url: (env.SUPABASE_URL || '').replace(/\/$/, ''),
    anon: env.SUPABASE_ANON_KEY || '',
    service: env.SUPABASE_SERVICE_ROLE_KEY || '',
    secret: env.SETTLE_SECRET || '',
  };
}

// ======================= HMAC Token（身份凭证）=======================
// token = base64url(payload) + "." + base64url(HMAC-SHA256(payload, secret))
// payload = { uid, exp }；exp 为毫秒时间戳
function b64urlEncode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
}
async function signToken(c, uid, ttlMs) {
  const payload = JSON.stringify({ uid: Number(uid), exp: Date.now() + (ttlMs || 30 * 60 * 1000) });
  const p = b64urlEncode(new TextEncoder().encode(payload));
  const key = await hmacKey(c.secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(p));
  return p + '.' + b64urlEncode(new Uint8Array(sig));
}
async function verifyToken(c, token) {
  try {
    if (typeof token !== 'string' || token.indexOf('.') < 0) return null;
    const parts = token.split('.');
    const p = parts[0], sig = parts[1];
    const key = await hmacKey(c.secret);
    const expect = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(p));
    if (b64urlEncode(new Uint8Array(expect)) !== sig) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
    if (!payload || !payload.exp || payload.exp < Date.now()) return null;
    return { uid: Number(payload.uid) };
  } catch (e) { return null; }
}

// ======================= Supabase RPC =======================
async function rpc(c, fn, args, useService) {
  const key = useService ? c.service : c.anon;
  const res = await fetch(c.url + '/rest/v1/rpc/' + fn, {
    method: 'POST',
    headers: {
      ...JSON_H,
      apikey: key,
      Authorization: 'Bearer ' + key,
    },
    body: JSON.stringify(args || {}),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  if (!res.ok) {
    const err = new Error('rpc ' + fn + ' HTTP ' + res.status + ' ' + String(text).slice(0, 200));
    err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

// ======================= 判定规则（可经环境变量覆盖）=======================
// minClearMs：该地图理论最短通关时间（地图长度÷角色最大速度，留余量）
// maxKills：该地图内可击杀目标上限
const DEFAULT_RULES = {
  minClearMs: 10000,
  maxKills: 40,
  finishToleranceMs: 3000, // finishMs 允许比服务器在线时长多出的余量
  minOnlineMs: 8000,       // 整局在线时长下限，低于此判为瞬移/快进作弊
};
const MAP_RULES = {
  'RK-1V1-A': { minClearMs: 12000, maxKills: 30 },
  'RK-1V1-B': { minClearMs: 13000, maxKills: 30 },
  'RK-2V2-A': { minClearMs: 15000, maxKills: 45 },
  'RK-2V2-B': { minClearMs: 16000, maxKills: 45 },
};
function rulesFor(mapId) {
  return { ...DEFAULT_RULES, ...(MAP_RULES[mapId] || {}) };
}

// ======================= 纯函数：异常检测 =======================
// 返回 { fatal:[码], invalid:[码], cheating:boolean, valid:boolean }
// fatal = 需要封禁的严重作弊；invalid = 仅本条作废
const FATAL_CODES = {
  not_participant: '不在本局参赛名单',
  team_mismatch: '队伍与名单不符',
  time_impossible: '通关时间短于理论最短',
  finish_future: '通关时间超过服务器在线时长',
  suspicious_fast: '整局时长异常短',
  kills_over_cap: '击杀数超过地图上限',
};
function detectAnomalies(entry, match, rules) {
  const fatal = [], invalid = [];
  const roster = {}; // uid(string) -> team
  (match.teamA || []).forEach(function (u) { roster[String(u)] = 0; });
  (match.teamB || []).forEach(function (u) { roster[String(u)] = 1; });

  const uid = String(entry.uid);
  if (!(uid in roster)) fatal.push('not_participant');
  else if (Number(entry.team) !== roster[uid]) fatal.push('team_mismatch');

  const finishMs = Number(entry.finishMs);
  const progress = Number(entry.progress || 0);
  const kills = Number(entry.kills || 0);
  const submitMs = Number(entry.submitMs || Date.now());
  const startMs = Number(match.startMs || submitMs);

  if (isFinite(finishMs) && finishMs >= 0) {
    if (finishMs < rules.minClearMs) fatal.push('time_impossible');
    if (finishMs > (submitMs - startMs) + rules.finishToleranceMs) fatal.push('finish_future');
    if (progress < 100) invalid.push('progress_incomplete');
  }
  if (kills > rules.maxKills) fatal.push('kills_over_cap');
  if (submitMs - startMs < rules.minOnlineMs) fatal.push('suspicious_fast');

  const cheating = fatal.length > 0;
  return {
    fatal: fatal,
    invalid: invalid,
    cheating: cheating,
    valid: !cheating && invalid.indexOf('progress_incomplete') < 0,
    fatalText: fatal.map(function (c) { return FATAL_CODES[c] || c; }).join('、'),
  };
}

// ======================= 纯函数：胜负判定 =======================
// 规则：先到终点者队胜 → 超时按进度 → 仍平按击杀 → 全平则判平局(draw)
function judgeMatch(match, submissions) {
  const valid = (submissions || []).filter(function (s) { return s.valid !== false; });
  if (!valid.length) return { winnerTeam: null, draw: true, reason: 'no_valid_submission' };

  const finished = valid
    .filter(function (s) { return Number(s.progress) >= 100 && typeof s.finishMs === 'number' && isFinite(s.finishMs); })
    .sort(function (a, b) { return a.finishMs - b.finishMs; });
  if (finished.length) {
    return {
      winnerTeam: Number(finished[0].team),
      draw: false, reason: 'first_finish',
      winnerUid: finished[0].uid, finishMs: finished[0].finishMs,
    };
  }

  const byProg = valid.slice().sort(function (a, b) { return (Number(b.progress) || 0) - (Number(a.progress) || 0); });
  if ((Number(byProg[0].progress) || 0) !== (Number(byProg[1] && byProg[1].progress) || 0)) {
    return { winnerTeam: Number(byProg[0].team), draw: false, reason: 'progress' };
  }

  const byKill = byProg.slice().sort(function (a, b) { return (Number(b.kills) || 0) - (Number(a.kills) || 0); });
  if ((Number(byKill[0].kills) || 0) !== (Number(byKill[1] && byKill[1].kills) || 0)) {
    return { winnerTeam: Number(byKill[0].team), draw: false, reason: 'kills' };
  }

  return { winnerTeam: null, draw: true, reason: 'tie' };
}

// ======================= KV 存取 =======================
function kvGet(env, key) { return env.SETTLE_KV.get(key, 'json'); }
function kvPut(env, key, val, ttl) { return env.SETTLE_KV.put(key, JSON.stringify(val), { expirationTtl: ttl || 7200 }); }

// ======================= 处罚与写库 =======================
async function punish(c, match, uid, reason) {
  const season = match.season || 'R1';
  const res = await rpc(c, 'rpc_apply_ban', {
    p_uid: Number(uid),
    p_reason: String(reason || '作弊').slice(0, 120),
    p_season: season,
    p_penalty_mmr: 50,
  }, true);
  return res;
}
async function settle(c, match, verdict) {
  const ranked = verdict.draw ? false : (match.ranked !== false);
  const winner = verdict.winnerTeam == null ? 0 : verdict.winnerTeam;
  return rpc(c, 'rpc_rank_settle', {
    p_mode: match.mode || '1v1',
    p_team_a: match.teamA || [],
    p_team_b: match.teamB || [],
    p_winner_team: Number(winner),
    p_ranked: ranked,
    p_map_id: match.mapId || '',
    p_duration_sec: Math.max(1, Math.round((Date.now() - Number(match.startMs || Date.now())) / 1000)),
    p_season_id: match.season || 'R1',
  }, true);
}

// ======================= 结算收尾（收齐或超时）=======================
async function maybeFinalize(c, env, matchId) {
  const key = 'match:' + matchId;
  const match = await kvGet(env, key);
  if (!match || match.status !== 'open') return null;
  const subs = match.submissions || [];
  const expected = Number(match.expectedHumans || ((match.teamA || []).length + (match.teamB || []).length));
  const timeout = Date.now() - Number(match.startMs || Date.now()) > 25 * 60 * 1000;
  if (subs.length < expected && !timeout) return null;

  const verdict = judgeMatch(match, subs);
  let battleId = null;
  try { battleId = await settle(c, match, verdict); } catch (e) { verdict.settleError = String(e.message || e); }
  match.status = 'settled';
  match.verdict = verdict;
  match.battleId = battleId;
  match.settledAt = Date.now();
  await kvPut(env, key, match, 7200);
  await kvPut(env, 'result:' + matchId, { verdict: verdict, battleId: battleId, settledAt: match.settledAt }, 86400);
  return { verdict: verdict, battleId: battleId };
}

// ======================= 路由 =======================
async function handle(req, env) {
  const c = readCfg(env);
  const url = new URL(req.url);
  const path = url.pathname;

  // 健康检查
  if (path === '/health' && req.method === 'GET') {
    return json({ ok: true, service: 'sjyw-rank-settle', ts: Date.now() }, 200, req);
  }

  // 身份兑换：username + passwordHash(sha256) -> token
  if (path === '/auth' && req.method === 'POST') {
    const b = await req.json();
    if (!b.username || !b.passwordHash) return json({ error: '缺少 username / passwordHash' }, 400, req);
    let uid;
    try {
      uid = await rpc(c, 'rpc_login', { p_username: String(b.username), p_password_hash: String(b.passwordHash) }, false);
    } catch (e) { return json({ error: '身份校验失败' }, 401, req); }
    if (!uid) return json({ error: '账号或密码错误' }, 401, req);
    const token = await signToken(c, uid, 30 * 60 * 1000);
    return json({ ok: true, uid: Number(uid), token: token, expiresInSec: 1800 }, 200, req);
  }

  // 开局登记（房主调用，需 token）
  if (path === '/match/start' && req.method === 'POST') {
    const auth = await verifyToken(c, (await req.json()).token);
    if (!auth) return json({ error: 'token 无效或过期' }, 401, req);
    const b = await req.json();
    const matchId = String(b.matchId || '');
    if (!matchId) return json({ error: '缺少 matchId' }, 400, req);
    const match = {
      matchId: matchId,
      season: String(b.season || 'R1'),
      mode: String(b.mode || '1v1'),
      mapId: String(b.mapId || ''),
      ranked: b.ranked !== false,
      teamA: (b.teamA || []).map(Number),
      teamB: (b.teamB || []).map(Number),
      expectedHumans: Number(b.expectedHumans || 0) || ((b.teamA || []).length + (b.teamB || []).length),
      hostUid: auth.uid,
      startMs: Date.now(),
      status: 'open',
      submissions: [],
    };
    await kvPut(env, 'match:' + matchId, match, 7200);
    return json({ ok: true, matchId: matchId, serverStartMs: match.startMs }, 200, req);
  }

  // 结尾提交（每个玩家各自提交，需 token）
  if (path === '/match/submit' && req.method === 'POST') {
    const body = await req.json();
    const auth = await verifyToken(c, body.token);
    if (!auth) return json({ error: 'token 无效或过期' }, 401, req);
    const matchId = String(body.matchId || '');
    const key = 'match:' + matchId;
    const match = await kvGet(env, key);
    if (!match || match.status !== 'open') return json({ error: '对局不存在或已结算' }, 404, req);

    // 防重复提交
    const dup = (match.submissions || []).filter(function (s) { return Number(s.uid) === auth.uid; })[0];
    if (dup) return json({ ok: true, duplicate: true, message: '已提交，忽略重复' }, 200, req);

    const entry = {
      uid: auth.uid,
      team: Number(body.team),
      finishMs: body.finishMs == null ? null : Number(body.finishMs),
      progress: Number(body.progress || 0),
      kills: Number(body.kills || 0),
      submitMs: Date.now(),
      clientTs: body.ts || null,
    };
    const rules = rulesFor(match.mapId);
    const chk = detectAnomalies(entry, match, rules);

    if (chk.cheating) {
      // 阶梯式处置：直接判作弊、扣段位分、累加禁玩，并终止其对局
      let banInfo = null;
      try { banInfo = await punish(c, match, auth.uid, chk.fatalText); } catch (e) { banInfo = { error: '处罚写入失败', detail: String(e.message || e) }; }
      entry.valid = false;
      entry.cheating = true;
      match.submissions.push(entry);
      await kvPut(env, key, match, 7200);
      return json({
        ok: false, banned: true,
        title: '检测到作弊行为',
        message: '系统检测到异常数据：' + chk.fatalText + '。已扣除段位分，并按犯规次数限制游玩。',
        ban: banInfo,
      }, 200, req);
    }

    entry.valid = chk.valid;
    match.submissions.push(entry);
    await kvPut(env, key, match, 7200);

    const fin = await maybeFinalize(c, env, matchId);
    if (fin) {
      return json({ ok: true, settled: true, verdict: fin.verdict, battleId: fin.battleId }, 200, req);
    }
    return json({
      ok: true, settled: false,
      received: match.submissions.length, expected: match.expectedHumans,
      message: '数据已收取，等待其他玩家',
    }, 200, req);
  }

  // 查判定结果（客户端轮询）
  if (path === '/match/result' && req.method === 'GET') {
    const matchId = String(url.searchParams.get('matchId') || '');
    const res = await env.SETTLE_KV.get('result:' + matchId, 'json');
    if (!res) {
      // 未结算时尝试按超时收尾
      await maybeFinalize(c, env, matchId);
      const again = await env.SETTLE_KV.get('result:' + matchId, 'json');
      return json(again ? { ok: true, settled: true, ...again } : { ok: true, settled: false }, 200, req);
    }
    return json({ ok: true, settled: true, ...res }, 200, req);
  }

  // 查封禁状态（进排位前调用；按 uid 查，公开状态）
  if (path === '/ban/check' && req.method === 'GET') {
    const uid = Number(url.searchParams.get('uid') || 0);
    if (!uid) return json({ error: '缺少 uid' }, 400, req);
    let res = null;
    try { res = await rpc(c, 'rpc_check_ban', { p_uid: uid }, false); } catch (e) { return json({ error: '查询失败' }, 500, req); }
    const banned = !!(res && res.banned && new Date(res.banned_until).getTime() > Date.now());
    return json({
      ok: true, banned: banned,
      bannedUntil: banned ? res.banned_until : null,
      violations: (res && res.violations) || 0,
      message: banned ? '账号处于封禁期，暂不可参与排位' : '正常',
    }, 200, req);
  }

  return json({ error: 'not found', path: path }, 404, req);
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': req.headers.get('origin') || '*',
          'access-control-allow-headers': 'content-type',
          'access-control-allow-methods': 'GET,POST,OPTIONS',
        },
      });
    }
    try { return await handle(req, env); }
    catch (e) { return json({ error: '服务器内部错误', detail: String(e && e.message || e) }, 500, req); }
  },
};

// 导出纯函数供单元测试
export { detectAnomalies, judgeMatch, verifyToken, signToken, rulesFor };
