// Hessa backend core. No dependencies. Runs on Node 18+ (server.js) and Cloudflare Workers (worker.js).
// Storage interface: store.get(key)->value|null, store.put(key,value), store.list(prefix)->[{key,value}]

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function b64urlBytes(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const b64url = (s) => b64urlBytes(new TextEncoder().encode(s));
const randomBytes = (n) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return a; };
const randomHex = (n) => Array.from(randomBytes(n)).map((b) => b.toString(16).padStart(2, "0")).join("");
const randomId = (n = 12) => Array.from(randomBytes(n)).map((b) => ALPHABET[b % ALPHABET.length]).join("");

async function hmacSha256(secret, data) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return b64urlBytes(new Uint8Array(sig));
}

async function pbkdf2(password, saltHex) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const salt = new Uint8Array(saltHex.match(/.{2}/g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
  return b64urlBytes(new Uint8Array(bits));
}

export async function livekitToken({ apiKey, apiSecret, identity, name, room, ttlSeconds = 7200 }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: apiKey, sub: identity, name,
    nbf: nowSec - 10, exp: nowSec + ttlSeconds,
    video: { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true },
  };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  return h + "." + p + "." + (await hmacSha256(apiSecret, h + "." + p));
}

function wallParts(ms, tz) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz || "UTC", hour12: false, year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const out = {};
  for (const part of fmt.formatToParts(new Date(ms))) out[part.type] = part.value;
  return { y: +out.year, m: +out.month, d: +out.day, H: +out.hour % 24, M: +out.minute, S: +out.second };
}

function tzOffsetMs(ms, tz) {
  const p = wallParts(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.H, p.M, p.S) - Math.floor(ms / 1000) * 1000;
}

function zonedToUtc(y, m, d, H, M, tz) {
  let guess = Date.UTC(y, m - 1, d, H, M);
  for (let i = 0; i < 3; i++) guess = Date.UTC(y, m - 1, d, H, M) - tzOffsetMs(guess, tz);
  return guess;
}

function nextOccurrence(slot, tz, nowMs) {
  const [H, M] = String(slot.time || "18:00").split(":").map(Number);
  const p = wallParts(nowMs, tz);
  const baseWall = Date.UTC(p.y, p.m - 1, p.d);
  for (let k = 0; k < 9; k++) {
    const probe = new Date(baseWall + k * 86400000);
    if (probe.getUTCDay() !== Number(slot.day)) continue;
    const start = zonedToUtc(probe.getUTCFullYear(), probe.getUTCMonth() + 1, probe.getUTCDate(), H, M, tz);
    const durationMin = Number(slot.durationMin) || 60;
    if (start + durationMin * 60000 + 15 * 60000 >= nowMs) return { start, durationMin };
  }
  return null;
}

export function nextSessionFor(group, nowMs) {
  let best = null;
  for (const slot of group.slots || []) {
    const cand = nextOccurrence(slot, group.timezone, nowMs);
    if (cand && (!best || cand.start < best.start)) best = cand;
  }
  if (!best) return null;
  const startsAt = best.start;
  const endsAt = startsAt + best.durationMin * 60000;
  return { sessionKey: String(startsAt), startsAt, endsAt, joinable: nowMs >= startsAt - 15 * 60000 && nowMs <= endsAt + 15 * 60000 };
}

export function createApp({ store, config, now = () => Date.now() }) {
  const lk = {
    url: String(config.LIVEKIT_URL || "").trim(),
    apiKey: String(config.LIVEKIT_API_KEY || "").trim(),
    apiSecret: String(config.LIVEKIT_API_SECRET || "").trim(),
  };
  const json = (status, body) => ({ status, body });

  async function sessionUser(token) {
    if (!token) return null;
    const rec = await store.get("sess:" + token);
    if (!rec || rec.expiresAt < now()) return null;
    return await store.get("user:" + rec.userId);
  }
  async function newSession(userId) {
    const token = randomHex(24);
    await store.put("sess:" + token, { userId, createdAt: now(), expiresAt: now() + 60 * 86400000 });
    return token;
  }
  const loadGroup = (id) => store.get("group:" + id);
  const isMember = async (gid, uid) => !!(await store.get("member:" + gid + ":" + uid));
  const membersOf = async (gid) => (await store.list("member:" + gid + ":")).map((r) => r.value);

  function groupView(group, role, members, next) {
    return {
      id: group.id, name: group.name, subject: group.subject || "", role,
      inviteCode: role === "owner" ? group.inviteCode : null,
      slots: group.slots || [], timezone: group.timezone, members, nextSession: next,
    };
  }

  async function register(_m, _t, body) {
    const role = body.role === "teacher" ? "teacher" : "student";
    const name = String(body.name || "").trim();
    const phone = String(body.phone || "").replace(/[^\d+]/g, "");
    const password = String(body.password || "");
    if (name.length < 2) return json(400, { error: "invalid_name" });
    if (phone.length < 8) return json(400, { error: "invalid_phone" });
    if (password.length < 6) return json(400, { error: "weak_password" });
    if (await store.get("phone:" + phone)) return json(409, { error: "phone_taken" });
    const id = randomId(12);
    const salt = randomHex(16);
    await store.put("user:" + id, { id, role, name, phone, salt, passHash: await pbkdf2(password, salt), createdAt: now() });
    await store.put("phone:" + phone, id);
    return json(200, { token: await newSession(id), user: { id, role, name } });
  }

  async function login(_m, _t, body) {
    const phone = String(body.phone || "").replace(/[^\d+]/g, "");
    const userId = await store.get("phone:" + phone);
    if (!userId) return json(401, { error: "invalid_credentials" });
    const user = await store.get("user:" + userId);
    if (!user) return json(401, { error: "invalid_credentials" });
    if ((await pbkdf2(String(body.password || ""), user.salt)) !== user.passHash) return json(401, { error: "invalid_credentials" });
    return json(200, { token: await newSession(user.id), user: { id: user.id, role: user.role, name: user.name } });
  }

  async function listGroups(_m, token) {
    const user = await sessionUser(token);
    if (!user) return json(401, { error: "unauthorized" });
    const mine = (await store.list("member:")).filter((r) => r.value.userId === user.id);
    const groups = [];
    for (const row of mine) {
      const g = await loadGroup(row.value.groupId);
      if (!g) continue;
      groups.push({
        id: g.id, name: g.name, subject: g.subject || "", role: row.value.role,
        memberCount: (await membersOf(g.id)).length, nextSession: nextSessionFor(g, now()),
      });
    }
    groups.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return json(200, { groups });
  }

  async function createGroup(_m, token, body) {
    const user = await sessionUser(token);
    if (!user) return json(401, { error: "unauthorized" });
    if (user.role !== "teacher") return json(403, { error: "teacher_only" });
    const name = String(body.name || "").trim();
    if (name.length < 2) return json(400, { error: "invalid_name" });
    const slots = [];
    for (const s of Array.isArray(body.slots) ? body.slots : []) {
      const day = Number(s.day);
      const time = String(s.time || "");
      const durationMin = Number(s.durationMin) || 60;
      if (!(day >= 0 && day <= 6) || !/^\d{2}:\d{2}$/.test(time)) continue;
      slots.push({ day, time, durationMin: Math.min(240, Math.max(15, durationMin)) });
    }
    if (!slots.length) return json(400, { error: "no_slots" });
    let code = randomId(6);
    while (await store.get("code:" + code)) code = randomId(6);
    const group = {
      id: randomId(10), name, subject: String(body.subject || "").trim(), ownerId: user.id,
      inviteCode: code, timezone: String(body.timezone || "Africa/Cairo"), slots, createdAt: now(),
    };
    await store.put("group:" + group.id, group);
    await store.put("code:" + code, group.id);
    await store.put("member:" + group.id + ":" + user.id, {
      groupId: group.id, userId: user.id, name: user.name, role: "owner", joinedAt: now(),
    });
    return json(200, { group: groupView(group, "owner", await membersOf(group.id), nextSessionFor(group, now())) });
  }

  async function joinGroup(_m, token, body) {
    const user = await sessionUser(token);
    if (!user) return json(401, { error: "unauthorized" });
    const code = String(body.code || "").trim().toUpperCase();
    const groupId = await store.get("code:" + code);
    if (!groupId) return json(404, { error: "invalid_code" });
    const group = await loadGroup(groupId);
    if (!group) return json(404, { error: "invalid_code" });
    if (!(await isMember(group.id, user.id))) {
      await store.put("member:" + group.id + ":" + user.id, {
        groupId: group.id, userId: user.id, name: user.name, role: "student", joinedAt: now(),
      });
    }
    const role = group.ownerId === user.id ? "owner" : "student";
    return json(200, { group: groupView(group, role, await membersOf(group.id), nextSessionFor(group, now())) });
  }

  async function groupDetail(match, token) {
    const user = await sessionUser(token);
    if (!user) return json(401, { error: "unauthorized" });
    const group = await loadGroup(match[1]);
    if (!group) return json(404, { error: "group_not_found" });
    if (!(await isMember(group.id, user.id))) return json(403, { error: "not_a_member" });
    const role = group.ownerId === user.id ? "owner" : "student";
    return json(200, { group: groupView(group, role, await membersOf(group.id), nextSessionFor(group, now())) });
  }

  async function roomToken(match, token, body) {
    const user = await sessionUser(token);
    if (!user) return json(401, { error: "unauthorized" });
    const group = await loadGroup(match[1]);
    if (!group) return json(404, { error: "group_not_found" });
    if (!(await isMember(group.id, user.id))) return json(403, { error: "not_a_member" });
    if (!lk.url || !lk.apiKey || !lk.apiSecret) return json(503, { error: "livekit_not_configured" });
    const isOwner = group.ownerId === user.id;
    const asked = body.sessionKey ? String(body.sessionKey) : null;
    let room, sessionKeyOut;
    if (asked === "test") {
      if (!isOwner) return json(403, { error: "teacher_only" });
      room = "hessa_test_" + group.id;
      sessionKeyOut = "test";
    } else {
      const next = nextSessionFor(group, now());
      if (!next) return json(400, { error: "no_session" });
      if (!next.joinable && !isOwner) return json(403, { error: "not_open" });
      room = "hessa_" + group.id + "_" + next.sessionKey;
      sessionKeyOut = next.sessionKey;
    }
    const jwt = await livekitToken({ apiKey: lk.apiKey, apiSecret: lk.apiSecret, identity: user.id, name: user.name, room });
    return json(200, { url: lk.url, token: jwt, room, sessionKey: sessionKeyOut });
  }

  async function markAttendance(match, token, body) {
    const user = await sessionUser(token);
    if (!user) return json(401, { error: "unauthorized" });
    const group = await loadGroup(match[1]);
    if (!group) return json(404, { error: "group_not_found" });
    if (!(await isMember(group.id, user.id))) return json(403, { error: "not_a_member" });
    const sessionKey = String(body.sessionKey || "");
    if (!/^(test|\d{10,16})$/.test(sessionKey)) return json(400, { error: "bad_session" });
    const key = "att:" + group.id + ":" + sessionKey + ":" + user.id;
    const rec = (await store.get(key)) || { groupId: group.id, sessionKey, userId: user.id, name: user.name, joinedAt: null, leftAt: null };
    if (body.action === "leave") { if (rec.joinedAt) rec.leftAt = now(); }
    else { if (!rec.joinedAt) rec.joinedAt = now(); rec.leftAt = null; }
    await store.put(key, rec);
    return json(200, { ok: true, row: rec });
  }

  async function attendanceReport(match, token) {
    const user = await sessionUser(token);
    if (!user) return json(401, { error: "unauthorized" });
    const group = await loadGroup(match[1]);
    if (!group) return json(404, { error: "group_not_found" });
    if (group.ownerId !== user.id) return json(403, { error: "owner_only" });
    const rows = await store.list("att:" + group.id + ":");
    const bySession = new Map();
    for (const r of rows) {
      const rec = r.value;
      if (!bySession.has(rec.sessionKey)) bySession.set(rec.sessionKey, []);
      bySession.get(rec.sessionKey).push({
        name: rec.name, joinedAt: rec.joinedAt, leftAt: rec.leftAt,
        seconds: rec.joinedAt ? Math.max(0, Math.round(((rec.leftAt || now()) - rec.joinedAt) / 1000)) : 0,
      });
    }
    const sessions = Array.from(bySession.entries()).map(([sessionKey, list]) => ({
      sessionKey, startsAt: /^\d+$/.test(sessionKey) ? Number(sessionKey) : 0,
      rows: list.sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0)),
    })).sort((a, b) => b.startsAt - a.startsAt);
    return json(200, { sessions });
  }

  async function rotateCode(match, token) {
    const user = await sessionUser(token);
    if (!user) return json(401, { error: "unauthorized" });
    const group = await loadGroup(match[1]);
    if (!group) return json(404, { error: "group_not_found" });
    if (group.ownerId !== user.id) return json(403, { error: "owner_only" });
    await store.put("code:" + group.inviteCode, null);
    let code = randomId(6);
    while (await store.get("code:" + code)) code = randomId(6);
    group.inviteCode = code;
    await store.put("group:" + group.id, group);
    await store.put("code:" + code, group.id);
    return json(200, { inviteCode: code });
  }

  const routes = [
    ["GET", /^\/healthz$/, async () => json(200, { ok: true, livekit: !!lk.url })],
    ["POST", /^\/api\/register$/, register],
    ["POST", /^\/api\/login$/, login],
    ["GET", /^\/api\/groups$/, listGroups],
    ["POST", /^\/api\/groups$/, createGroup],
    ["POST", /^\/api\/groups\/join$/, joinGroup],
    ["GET", /^\/api\/groups\/([^/]+)$/, groupDetail],
    ["POST", /^\/api\/groups\/([^/]+)\/token$/, roomToken],
    ["POST", /^\/api\/groups\/([^/]+)\/attendance$/, markAttendance],
    ["GET", /^\/api\/groups\/([^/]+)\/attendance$/, attendanceReport],
    ["POST", /^\/api\/groups\/([^/]+)\/rotate$/, rotateCode],
  ];

  async function handle({ method, path, token, body }) {
    try {
      for (const [m, re, fn] of routes) {
        if (m !== method) continue;
        const match = re.exec(path);
        if (match) return await fn(match, token, body || {});
      }
      return json(404, { error: "not_found" });
    } catch (e) {
      return json(500, { error: "server_error", message: String((e && e.message) || e) });
    }
  }

  return { handle };
}
