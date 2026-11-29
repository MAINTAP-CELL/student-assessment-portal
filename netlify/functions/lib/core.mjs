// Student Assessment Portal — server core.
// All authentication, authorisation and data storage happens here. The browser never receives
// anything the signed-in person is not allowed to see, and every save is checked again on the server.
import crypto from 'node:crypto';

const MAX_FAILS = 5;                 // wrong passwords per username before lock
const IP_MAX_FAILS = 30;             // wrong passwords per network address before lock
const LOCK_MS = 15 * 60 * 1000;      // lock length
const TOKEN_TTL_S = 30 * 60;         // sign-in token life (renewed on every request)
const MIN_PASSWORD = 8;
const SCORE_CONTAINERS = ['scores', 'components', 'scoreMeta'];
const IMG_RE = /^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/;
const ALL_PRIVILEGES = ['Register Student', 'Capture Assessment Per Subject', 'Manage Students', 'Admin Panel', 'Transcript'];

/* ---------------------------------------------------------------- helpers */
export function clean(v, depth = 0) {
  if (depth > 14) return null;
  if (typeof v === 'string') {
    if (v.startsWith('data:')) return IMG_RE.test(v) ? v : '';
    return v.replace(/[<>]/g, '');
  }
  if (Array.isArray(v)) return v.map(x => clean(x, depth + 1));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      o[k.replace(/[<>]/g, '')] = clean(x, depth + 1);
    }
    return o;
  }
  return v;
}
function passwordProblem(pw) {
  const p = String(pw || '');
  if (p.length < MIN_PASSWORD || !/[A-Za-z]/.test(p) || !/\d/.test(p)) return `Use at least ${MIN_PASSWORD} characters with both letters and numbers.`;
  return '';
}
const err = (status, message, extra) => ({ status, body: { error: message, ...(extra || {}) } });
const ok = (body) => ({ status: 200, body });
const lc = (s) => String(s || '').trim().toLowerCase();

// Password hashing cost. Default is strong (16384). The Cloudflare FREE plan allows only ~10 ms of
// processor time per request, so the Worker may lower it with SCRYPT_N (never below 1024).
let SCRYPT_N = 16384;
export function setScryptCost(n) { n = Number(n); if (n >= 1024 && (n & (n - 1)) === 0) SCRYPT_N = n; }
function scrypt(password, salt, N) {
  return new Promise((res, rej) => crypto.scrypt(password, salt, 64, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => e ? rej(e) : res(k)));
}
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(password), salt, SCRYPT_N);
  return `scrypt$${SCRYPT_N}$${salt.toString('hex')}$${key.toString('hex')}`;
}
export async function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts[0] !== 'scrypt') return false;
    const [N, saltHex, keyHex] = parts.length === 4 ? [Number(parts[1]), parts[2], parts[3]] : [16384, parts[1], parts[2]]; // 3 parts = older hashes
    if (!(N >= 1024 && N <= 65536)) return false;
    const key = await scrypt(String(password), Buffer.from(saltHex, 'hex'), N);
    const want = Buffer.from(keyHex, 'hex');
    return want.length === key.length && crypto.timingSafeEqual(key, want);
  } catch (e) { return false; }
}
const dummyHash = () => `scrypt$${SCRYPT_N}$00000000000000000000000000000000$` + '00'.repeat(64);

const b64u = (b) => Buffer.from(b).toString('base64url');
export function signToken(payload, secret) {
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}
export function verifyToken(token, secret) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const want = crypto.createHmac('sha256', secret).update(body).digest();
    const got = Buffer.from(sig, 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!p.exp || p.exp < Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch (e) { return null; }
}

/* ---------------------------------------------------------------- storage helpers */
// db interface: read(key) -> {value, etag}; write(key, value, etag|null) -> boolean; list(prefix) -> [keys]
async function getJ(db, key, def) { const r = await db.read(key); return r.value ?? def; }
async function update(db, key, def, fn) {
  for (let i = 0; i < 12; i++) {
    const r = await db.read(key);
    const cur = r.value ?? JSON.parse(JSON.stringify(def));
    const next = await fn(cur);
    if (next === undefined) return cur;
    if (await db.write(key, next, r.etag ?? null)) return next;
    await new Promise(res => setTimeout(res, 15 + Math.random() * 40));
  }
  throw new Error('The server is busy. Please try again.');
}
const shardKey = (cls) => 'students/' + encodeURIComponent(String(cls || '_none')).slice(0, 120);

async function loadAllShards(db) {
  const keys = await db.list('students/');
  const out = await Promise.all(keys.map(async k => ({ key: k, list: await getJ(db, k, []) })));
  return out;
}
async function allStudents(db) { return (await loadAllShards(db)).flatMap(s => s.list); }

/* Parent sign-in needs one student by reference number. Reading every class just to find one student is slow and can
   exceed the free-plan limits, so a small index (reference -> class) is kept and the full scan is only a fallback. */
const REFIDX = 'refidx';
async function findByRef(db, ref) {
  const want = lc(ref);
  const idx = await getJ(db, REFIDX, {});
  if (idx[want]) {
    const st = (await getJ(db, idx[want], [])).find(x => lc(x.assRefId) === want);
    if (st) return st;
  }
  try {
    const shards = await loadAllShards(db);
    const index = {}; let found = null;
    for (const sh of shards) for (const x of sh.list) { if (x.assRefId) index[lc(x.assRefId)] = sh.key; if (lc(x.assRefId) === want) found = x; }
    await update(db, REFIDX, {}, () => index).catch(() => {});
    return found;
  } catch (e) { return null; } // too heavy to scan right now: treat as not found rather than failing the sign-in page
}
async function indexStudents(db, studs, key) {
  const add = studs.filter(x => x && x.assRefId);
  if (!add.length) return;
  await update(db, REFIDX, {}, idx => { let ch = false; for (const x of add) { if (idx[lc(x.assRefId)] !== key) { idx[lc(x.assRefId)] = key; ch = true; } } return ch ? idx : undefined; }).catch(() => {});
}

/* ---------------------------------------------------------------- bootstrap */
const inited = new WeakMap();
export function ensureInit(ctx) {
  if (!inited.has(ctx.db)) inited.set(ctx.db, init(ctx).catch(e => { inited.delete(ctx.db); throw e; }));
  return inited.get(ctx.db);
}
async function init(ctx) {
  const { db, env } = ctx;
  const adminUser = env.ADMIN_USERNAME || '0051606';
  const adminPass = env.ADMIN_PASSWORD || '';
  let users = await getJ(db, 'users', null);
  if (!users) {
    // first run
    const seed = ctx.seed || {};
    users = (seed.users || []).map(u => ({ ...clean(u) }));
    if (env.DEMO_PASSWORD) { const h = await hashPassword(env.DEMO_PASSWORD); users.forEach(u => { u.passwordHash = h; }); }
    if (!users.some(u => u.username === adminUser)) {
      users.unshift({ id: 'admin', username: adminUser, name: env.ADMIN_NAME || 'School Administrator', email: '', phone: '', designation: 'Admin', status: 'active', privileges: ALL_PRIVILEGES.slice(), assigned: [], mustChange: !env.DEMO_PASSWORD });
    }
    if (!(await db.write('users', users, null))) users = await getJ(db, 'users', users);
    const config = { school: clean(seed.school || { name: 'YOUR SCHOOL NAME', region: '', district: '', localGov: '', address: '', city: '', gps: '', phone: '', email: '', code: '' }),
      classes: clean(seed.classes || []), assessmentOveralls: clean(seed.assessmentOveralls || {}), classTermSettings: clean(seed.classTermSettings || {}) };
    await db.write('config', config, null);
    const byShard = {};
    for (const s of (seed.students || [])) (byShard[shardKey(s.class)] ||= []).push(clean(s));
    for (const [k, list] of Object.entries(byShard)) await db.write(k, list, null);
    await db.write('trace', (seed.loginTrace || []).map(t => clean(t)), null);
  }
  // ADMIN_PASSWORD is the *starting* password. It is applied on the very first run, and again only if the
  // setting itself is changed (recovery). The administrator must then choose their own password at first sign-in.
  const admin = users.find(u => u.username === adminUser);
  if (admin && adminPass) {
    const want = crypto.createHmac('sha256', ctx.secret || 'x').update('admin-env:' + adminPass).digest('hex');
    if (admin.pwFp !== want) {
      const h = await hashPassword(adminPass);
      await update(db, 'users', [], list => { const a = list.find(u => u.username === adminUser); if (a) { a.passwordHash = h; a.pwFp = want; a.tokenVersion = (a.tokenVersion || 0) + 1; a.mustChange = !env.DEMO_PASSWORD; } return list; });
    }
  }
  if (admin && !admin.passwordHash && !adminPass) throw new Error('ADMIN_PASSWORD is not set on the server.');
}

/* ---------------------------------------------------------------- trace + lockout */
function stamp() {
  const d = new Date(); const p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}
const cfgOnce = (ctx) => ctx._cfgP || (ctx._cfgP = getJ(ctx.db, 'config', { school: {}, classes: [], assessmentOveralls: {}, classTermSettings: {} }));
async function trace(ctx, user, role, status, device, ip) {
  try {
    const cfg = await cfgOnce(ctx); // read once per request: the config is large and parsing it is CPU time
    const host = [String(device || '').replace(/[<>]/g, '').slice(0, 60), ip || ''].filter(Boolean).join(' · ');
    const entry = { branch: (cfg.school && cfg.school.name) || '', when: stamp(), user: String(user || '(blank)').replace(/[<>]/g, '').slice(0, 80), role, host, status };
    ctx._trace = await update(ctx.db, 'trace', [], list => { list.push(entry); return list.slice(-300); });
  } catch (e) { /* tracing must never break sign-in */ }
}
async function registerFail(ctx, keys) {
  const now = Date.now();
  return update(ctx.db, 'lock', {}, map => {
    for (const [k, max] of keys) {
      const r = map[k] || { n: 0, until: 0, first: now };
      if (r.until && r.until <= now) { r.n = 0; r.until = 0; }
      if (now - (r.first || now) > LOCK_MS) { r.n = 0; r.first = now; }
      r.n++; if (!r.first) r.first = now;
      if (r.n >= max) { r.until = now + LOCK_MS; r.n = 0; }
      map[k] = r;
    }
    for (const k of Object.keys(map)) if (map[k].until && map[k].until < now - LOCK_MS) delete map[k];
    return map;
  });
}
async function clearFails(ctx, key) {
  await update(ctx.db, 'lock', {}, map => { if (!map[key]) return undefined; delete map[key]; return map; });
}

/* ---------------------------------------------------------------- data views */
const publicUser = (u) => { const { passwordHash, tokenVersion, pwFp, ...rest } = u; return rest; };
const assignedSet = (u) => new Set((u.assigned || []).flatMap(a => (a.classes || []).map(c => `${c}||${a.subject}`)));
const assignedClasses = (u) => new Set((u.assigned || []).flatMap(a => a.classes || []));
const isPrivileged = (u) => (u.privileges || []).some(p => p === 'Register Student' || p === 'Manage Students');
const canDelete = (u) => (u.privileges || []).includes('Manage Students');

// Replies are sent in pieces so a whole school never has to fit in one response:
// the sign-in/state reply carries settings plus a list of "shards" (one per class); the browser then
// asks for each class's students separately, and photos are fetched last in the background.
const lite = (st) => { const { photo, ...rest } = st; return { ...rest, photo: null, hasPhoto: !!photo }; };
async function visibleShardKeys(ctx, principal) {
  const all = await ctx.db.list('students/');
  if (principal.role === 'admin') return all;
  if (principal.role === 'teacher') {
    if (isPrivileged(principal.user)) return all;
    const mine = new Set([...assignedClasses(principal.user)].map(shardKey));
    return all.filter(k => mine.has(k));
  }
  return [];
}
async function buildData(ctx, principal) {
  const { db } = ctx;
  // independent reads run together: every one is a round trip to the database
  if (principal.role === 'admin') {
    const [cfg, usersRaw, tr, shards] = await Promise.all([cfgOnce(ctx), getJ(db, 'users', []), getJ(db, 'trace', []), visibleShardKeys(ctx, principal)]);
    return { school: cfg.school, classes: cfg.classes, assessmentOveralls: cfg.assessmentOveralls, classTermSettings: cfg.classTermSettings,
      users: usersRaw.map(publicUser), loginTrace: tr.slice(-200), students: [], shards };
  }
  const cfg = await cfgOnce(ctx);
  if (principal.role === 'teacher') {
    const me = principal.user;
    const users = (await getJ(db, 'users', [])).map(u => u.id === me.id ? publicUser(u)
      : { id: u.id, name: u.name, designation: u.designation, status: u.status, assigned: u.assigned || [], privileges: [], email: '', phone: '' });
    return { school: cfg.school, classes: cfg.classes, assessmentOveralls: cfg.assessmentOveralls, classTermSettings: cfg.classTermSettings, users, loginTrace: [], students: [], shards: await visibleShardKeys(ctx, principal) };
  }
  // parent: one child, sent inline (with photo)
  const st = principal.student;
  return { school: cfg.school, classes: cfg.classes.filter(c => c.name === st.class),
    assessmentOveralls: Object.fromEntries(Object.entries(cfg.assessmentOveralls || {}).filter(([k]) => k.startsWith(st.class + '||'))),
    classTermSettings: Object.fromEntries(Object.entries(cfg.classTermSettings || {}).filter(([k]) => k === st.class)),
    users: [], loginTrace: [], students: [st], shards: [],
    // The classmates' marks, with no names or ids, so the report can show the true Position and No. on Roll.
    classmates: (await getJ(db, shardKey(st.class), [])).filter(x => x.id !== st.id)
      .map((x, i) => ({ id: 'anon' + i, class: x.class, learningArea: x.learningArea, scores: x.scores || {} })) };
}
async function studentsForShards(ctx, principal, keys) {
  const allowed = new Set(await visibleShardKeys(ctx, principal));
  const out = [];
  for (const k of (Array.isArray(keys) ? keys : []).slice(0, 4)) {
    if (!allowed.has(k)) continue;
    (await getJ(ctx.db, k, [])).forEach(st => out.push(st));
  }
  return out;
}

/* ---------------------------------------------------------------- authentication */
function issue(ctx, principal) {
  const sub = principal.role === 'parent' ? principal.student.id : principal.user.id;
  const tv = principal.role === 'parent' ? 0 : (principal.user.tokenVersion || 0);
  return signToken({ sub, role: principal.role === 'parent' ? 'parent' : 'staff', tv, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_S }, ctx.secret);
}
async function authenticate(ctx, token) {
  const p = verifyToken(token, ctx.secret);
  if (!p) return null;
  if (p.role === 'parent') {
    const st = (await allStudents(ctx.db)).find(s => s.id === p.sub);
    if (!st || !(st.parentAccess && st.parentAccess.enabled)) return null;
    return { role: 'parent', student: st };
  }
  const u = (await getJ(ctx.db, 'users', [])).find(x => x.id === p.sub && x.status === 'active');
  if (!u || (u.tokenVersion || 0) !== (p.tv || 0)) return null;
  return { role: u.designation === 'Admin' ? 'admin' : 'teacher', user: u };
}
const sessionUser = (principal) => principal.role === 'parent'
  ? { name: principal.student.guardianName && principal.student.guardianName !== '—' ? principal.student.guardianName : 'Parent/Guardian', role: 'parent', studentId: principal.student.id }
  : { name: principal.user.name, role: principal.role, email: principal.user.email || principal.user.username, userId: principal.user.id, mustChange: !!principal.user.mustChange };

function dobMatches(input, iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ''); if (!m) return false;
  const [, y, mo, da] = m; const d = String(input || '').trim();
  return [`${da}/${mo}/${y}`, `${da}-${mo}-${y}`, `${da}.${mo}.${y}`, `${da}${mo}${y}`, `${y}-${mo}-${da}`, `${parseInt(da)}/${parseInt(mo)}/${y}`].includes(d);
}

async function login(ctx, body, ip) {
  const username = String(body.username || '').trim().slice(0, 120);
  const password = String(body.password || '').slice(0, 200);
  const device = body.device;
  if (!username) return err(400, 'Enter your username.');
  if (!password) return err(400, 'Enter your password.');
  const ukey = 'u:' + username.toLowerCase(), ikey = 'ip:' + ip;
  const [lock, users] = await Promise.all([getJ(ctx.db, 'lock', {}), getJ(ctx.db, 'users', [])]);
  const now = Date.now();
  for (const k of [ukey, ikey]) {
    if (lock[k] && lock[k].until > now) {
      const mins = Math.ceil((lock[k].until - now) / 60000);
      await trace(ctx, username, 'Staff', 'Blocked — locked', device, ip);
      return err(429, `Too many failed attempts. Try again in ${mins} minute(s).`);
    }
  }
  const staff = users.find(u => u.status === 'active' && ((u.username && lc(u.username) === lc(username)) || (u.email && lc(u.email) === lc(username))));
  let principal = null, reason = 'Failed — unknown username';
  if (staff) {
    const heavy = Number(String(staff.passwordHash || '').split('$')[1]) > SCRYPT_N;
    const adminEnv = ctx.env && ctx.env.ADMIN_PASSWORD ? String(ctx.env.ADMIN_PASSWORD) : '';
    if (heavy && staff.designation === 'Admin' && adminEnv && password.length === adminEnv.length && crypto.timingSafeEqual(Buffer.from(password), Buffer.from(adminEnv))) {
      // old, expensive hash can't be checked within the free-plan time limit: confirm against the server secret and upgrade it
      staff.passwordHash = await hashPassword(password);
      await update(ctx.db, 'users', [], list => { const u = list.find(x => x.id === staff.id); if (u) { u.passwordHash = staff.passwordHash; return list; } return undefined; });
      principal = { role: 'admin', user: staff };
    } else if (await verifyPassword(password, staff.passwordHash || dummyHash()) && staff.passwordHash) principal = { role: staff.designation === 'Admin' ? 'admin' : 'teacher', user: staff };
    else reason = 'Failed — wrong password';
  } else {
    const st = await findByRef(ctx.db, username);
    if (st) {
      if (!(st.parentAccess && st.parentAccess.enabled)) reason = 'Failed — parent access not enabled';
      else if (!dobMatches(password, st.dob)) reason = 'Failed — wrong date of birth';
      else principal = { role: 'parent', student: st };
    } else await verifyPassword(password, dummyHash()); // keep timing similar
  }
  const roleLabel = staff ? (staff.designation === 'Admin' ? 'Admin' : 'Teacher') : 'Parent';
  if (!principal) {
    const after = await registerFail(ctx, [[ukey, MAX_FAILS], [ikey, IP_MAX_FAILS]]);
    await trace(ctx, username, staff ? roleLabel : 'Staff', reason, device, ip);
    if (after[ukey] && after[ukey].until > Date.now()) return err(429, `Too many failed attempts. Try again in ${LOCK_MS / 60000} minutes.`);
    return err(401, 'Invalid username or password. If you are a parent, check that your child\'s access has been switched on.');
  }
  if (lock[ukey]) await clearFails(ctx, ukey);
  const label = principal.role === 'parent' ? `${principal.student.assRefId} (${sessionUser(principal).name})` : `${principal.user.name} (${principal.user.email || principal.user.username})`;
  const traced = trace(ctx, label, principal.role === 'parent' ? 'Parent' : roleLabel, 'Success', device, ip);
  if (ctx.waitUntil) ctx.waitUntil(traced); // the login record is written in the background so sign-in does not wait for it
  else await traced;
  if (principal.role !== 'parent' && principal.user.mustChange) return ok({ token: issue(ctx, principal), user: sessionUser(principal), data: null });
  return ok({ token: issue(ctx, principal), user: sessionUser(principal), data: await buildData(ctx, principal) });
}

/* ---------------------------------------------------------------- saving */
const NEVER_SET = new Set(['id', 'hasPhoto', ...SCORE_CONTAINERS, '__proto__']);

function applyStudentOp(existing, op, principal) {
  // returns {student, rejected}
  const admin = principal.role === 'admin';
  const me = principal.user;
  if (!existing) {
    if (!(admin || isPrivileged(me))) return { rejected: 'not allowed to add students' };
    const full = clean(op.full || {}); delete full.hasPhoto;
    if (!full.id || typeof full.id !== 'string') return { rejected: 'invalid student' };
    if (!admin) for (const c of SCORE_CONTAINERS) if (full[c]) full[c] = {};
    return { student: full };
  }
  const s = existing; // edited in place: the caller re-reads the shard fresh on every attempt, and a deep copy per student was the main CPU cost
  const aset = admin ? null : assignedSet(me);
  const okSubject = (subj) => admin || aset.has(`${s.class}||${subj}`);
  let changed = false, denied = 0;
  for (const [k, v] of Object.entries(op.set || {})) {
    if (NEVER_SET.has(k)) continue;
    if (!(admin || isPrivileged(me))) { denied++; continue; }
    s[k] = clean(v); changed = true;
  }
  for (const c of SCORE_CONTAINERS) {
    for (const [subj, v] of Object.entries((op.sub && op.sub[c]) || {})) {
      if (subj === '__proto__') continue;
      if (!okSubject(subj)) { denied++; continue; }
      s[c] = s[c] || {};
      if (v === null) delete s[c][subj]; else s[c][subj] = clean(v);
      changed = true;
    }
  }
  if (denied && !changed) return { rejected: 'not allowed' };
  return { student: s, partial: denied > 0 };
}

/* Semester locks are kept in the class term settings (config.classTermSettings[class].locks[sem]). While a semester is
   locked for a class, no score or component of that semester may change — for anyone, the admin included. */
const lockedSemsOf = (cfg, cls) => {
  const L = cfg && cfg.classTermSettings && cfg.classTermSettings[cls] && cfg.classTermSettings[cls].locks;
  return L ? Object.keys(L).filter(k => L[k] && L[k].on) : [];
};
function touchesLockedSem(oldStu, op, locked) {
  if (!locked.length || !op.sub) return false;
  for (const k of ['scores', 'components']) {
    const subs = op.sub[k] || {};
    for (const subj of Object.keys(subs)) {
      const nw = subs[subj] || {}, od = (oldStu[k] || {})[subj] || {};
      for (const y of new Set([...Object.keys(nw), ...Object.keys(od)])) {
        for (const sem of locked) if (JSON.stringify(nw[y] && nw[y][sem]) !== JSON.stringify(od[y] && od[y][sem])) return true;
      }
    }
  }
  return false;
}
async function saveStudents(ctx, principal, changes, rejected) {
  const db = ctx.db;
  const ops = (changes.upsert || []).filter(op => op && typeof op.id === 'string');
  // Reading every class (all students) on each save is slow. The browser says which class a student was
  // in (op.cls), so only that class is read; every class is loaded only when that hint is missing or wrong.
  const needAll = (changes.delete || []).length > 0 || ops.some(op => !op.full && typeof op.cls !== 'string');
  const where = new Map(); // id -> shard key
  if (needAll) (await loadAllShards(db)).forEach(sh => sh.list.forEach(s => where.set(s.id, sh.key)));
  // All changed students of one class are written with ONE read + ONE write of that class's shard
  // (an upload of a whole class used to rewrite the shard once per student, which is far too slow).
  const byShard = new Map(), fresh = [], hinted = new Set();
  for (const op of ops) {
    let k = where.get(op.id);
    if (!k && !op.full && typeof op.cls === 'string') { k = shardKey(op.cls); hinted.add(op.id); }
    if (k) { if (!byShard.has(k)) byShard.set(k, []); byShard.get(k).push(op); } else fresh.push(op);
  }
  const unfound = [];
  const arrivals = new Map(); // shard key -> students that must be added there (new, or moved to another class)
  const addArrival = (key, st) => { if (!arrivals.has(key)) arrivals.set(key, []); arrivals.get(key).push(st); };
  const note = (op, r) => {
    if (r && r.rejected) rejected.push({ id: op.id, reason: r.rejected });
    else if (r && r.partial) rejected.push({ id: op.id, reason: 'some changes were not allowed' });
  };
  const needLock = ops.some(op => op.sub && ((op.sub.scores && Object.keys(op.sub.scores).length) || (op.sub.components && Object.keys(op.sub.components).length)));
  const lockCfg = needLock ? await cfgOnce(ctx) : null;
  for (const [key, list0] of byShard) {
    let results = [], moved = [];
    await update(db, key, [], list => {
      results = []; moved = [];
      let changed = false;
      for (const op of list0) {
        const i = list.findIndex(s => s.id === op.id);
        if (i < 0) continue;
        if (lockCfg && touchesLockedSem(list[i], op, lockedSemsOf(lockCfg, list[i].class))) { results.push([op, { rejected: 'this semester is locked — the admin must unlock it first' }]); continue; }
        const r = applyStudentOp(list[i], op, principal);
        results.push([op, r]);
        if (!r.student) continue;
        if (shardKey(r.student.class) === key) { list[i] = r.student; changed = true; }
        else { moved.push(r.student); list.splice(i, 1); changed = true; }
      }
      return changed ? list : undefined;
    });
    results.forEach(([op, r]) => note(op, r));
    const seen = new Set(results.map(([op]) => op.id));
    list0.forEach(op => { if (!seen.has(op.id) && hinted.has(op.id)) unfound.push(op); });
    moved.forEach(st => addArrival(shardKey(st.class), st));
  }
  for (const op of fresh) {
    const r = applyStudentOp(null, op, principal);
    note(op, r);
    if (r.student) addArrival(shardKey(r.student.class), r.student);
  }
  for (const [key, studs] of arrivals) {
    await update(db, key, [], list => {
      let changed = false;
      for (const st of studs) {
        const j = list.findIndex(s => s.id === st.id);
        if (j >= 0) { if (!fresh.some(o => o.id === st.id)) { list[j] = st; changed = true; } }
        else { list.push(st); changed = true; }
      }
      return changed ? list : undefined;
    });
    await indexStudents(db, studs, key);
  }
  // a hint that turned out wrong: look these students up across all classes
  if (unfound.length) await saveStudents(ctx, principal, { upsert: unfound.map(op => { const o = { ...op }; delete o.cls; return o; }) }, rejected);
  for (const id of (changes.delete || [])) {
    if (!(principal.role === 'admin' || canDelete(principal.user))) { rejected.push({ id, reason: 'not allowed to delete students' }); continue; }
    const key = where.get(id); if (!key) continue;
    await update(db, key, [], list => { const i = list.findIndex(s => s.id === id); if (i < 0) return undefined; list.splice(i, 1); return list; });
  }
}

async function save(ctx, principal, body) {
  if (principal.role === 'parent') return err(403, 'Parents have view-only access.');
  const rejected = [];
  const admin = principal.role === 'admin';
  const cfgChanges = body.config || {};
  if (Object.keys(cfgChanges).length) {
    if (!admin) rejected.push({ id: 'config', reason: 'only the administrator can change school settings' });
    else {
      await update(ctx.db, 'config', {}, cfg => {
        if (cfgChanges.school && typeof cfgChanges.school === 'object') cfg.school = clean(cfgChanges.school);
        if (Array.isArray(cfgChanges.classes)) cfg.classes = clean(cfgChanges.classes);
        if (cfgChanges.classTermSettings && typeof cfgChanges.classTermSettings === 'object') cfg.classTermSettings = clean(cfgChanges.classTermSettings);
        return cfg;
      });
    }
  }
  if (body.overalls && typeof body.overalls === 'object' && Object.keys(body.overalls).length) {
    const aset = admin ? null : assignedSet(principal.user);
    await update(ctx.db, 'config', {}, cfg => {
      cfg.assessmentOveralls = cfg.assessmentOveralls || {};
      for (const [k, v] of Object.entries(body.overalls)) {
        const [cls, subj] = k.split('||');
        if (!admin && !aset.has(`${cls}||${subj}`)) { rejected.push({ id: k, reason: 'not your subject/class' }); continue; }
        if (v === null) delete cfg.assessmentOveralls[k]; else cfg.assessmentOveralls[k] = clean(v);
      }
      return cfg;
    });
  }
  if (Array.isArray(body.users)) {
    if (!admin) rejected.push({ id: 'users', reason: 'only the administrator can change staff' });
    else {
      const me = principal.user.id;
      await update(ctx.db, 'users', [], list => {
        const FIELDS = ['name', 'email', 'phone', 'designation', 'status', 'privileges', 'assigned'];
        for (const inc of body.users) {
          if (!inc || typeof inc.id !== 'string') continue;
          const cur = list.find(u => u.id === inc.id);
          if (cur) {
            for (const f of FIELDS) {
              if (inc[f] === undefined) continue;
              if (cur.id === me && (f === 'status' || f === 'designation')) continue; // cannot lock yourself out
              if (f === 'status' && inc.status !== cur.status) cur.tokenVersion = (cur.tokenVersion || 0) + 1;
              cur[f] = clean(inc[f]);
            }
          }
        }
        return list;
      });
    }
  }
  if (body.students && typeof body.students === 'object') await saveStudents(ctx, principal, body.students, rejected);
  return ok({ ok: true, rejected, token: issue(ctx, principal) });
}

/* ---------------------------------------------------------------- admin actions */
async function createUser(ctx, principal, b) {
  if (principal.role !== 'admin') return err(403, 'Only the administrator can add staff.');
  const name = clean(String(b.name || '')).trim(), email = clean(String(b.email || '')).trim();
  const designation = b.designation === 'Admin' ? 'Admin' : 'Subject Teacher';
  if (!name || !email) return err(400, 'Name and e-mail are required.');
  { const pr = passwordProblem(b.password); if (pr) return err(400, pr); }
  const hash = await hashPassword(b.password);
  let created = null, dup = false;
  await update(ctx.db, 'users', [], list => {
    if (list.some(u => lc(u.email) === lc(email) || lc(u.username) === lc(email))) { dup = true; return undefined; }
    created = { id: 'u' + Date.now() + crypto.randomBytes(2).toString('hex'), name, email, phone: clean(String(b.phone || '')), designation, status: 'active',
      privileges: Array.isArray(b.privileges) ? clean(b.privileges) : [], assigned: [], passwordHash: hash, mustChange: true };
    list.push(created); return list;
  });
  if (dup) return err(409, 'A user with that e-mail already exists.');
  return ok({ user: publicUser(created), token: issue(ctx, principal) });
}
async function setPassword(ctx, principal, b) {
  if (principal.role !== 'admin') return err(403, 'Only the administrator can reset passwords.');
  { const pr = passwordProblem(b.password); if (pr) return err(400, pr); }
  const hash = await hashPassword(b.password);
  let found = false;
  await update(ctx.db, 'users', [], list => { const u = list.find(x => x.id === b.userId); if (!u) return undefined; found = true; u.passwordHash = hash; u.tokenVersion = (u.tokenVersion || 0) + 1; u.mustChange = u.id !== principal.user.id; return list; });
  if (!found) return err(404, 'User not found.');
  // keep the acting admin signed in if they changed their own password
  const fresh = (await getJ(ctx.db, 'users', [])).find(u => u.id === principal.user.id);
  return ok({ ok: true, token: issue(ctx, { role: principal.role, user: fresh }) });
}
async function changeOwnPassword(ctx, principal, b) {
  if (principal.role === 'parent') return err(403, 'Parents sign in with the child\'s date of birth; there is no password to change.');
  const oldP = String(b.oldPassword || ''), np = String(b.newPassword || '');
  const key = 'chg:' + principal.user.id;
  const lock = await getJ(ctx.db, 'lock', {});
  if (lock[key] && lock[key].until > Date.now()) return err(429, `Too many wrong attempts. Try again in ${Math.ceil((lock[key].until - Date.now()) / 60000)} minute(s).`);
  { const pr = passwordProblem(np); if (pr) return err(400, 'New password: ' + pr); }
  if (np === oldP) return err(400, 'The new password must be different from the current one.');
  if (!(await verifyPassword(oldP, principal.user.passwordHash))) {
    await registerFail(ctx, [[key, MAX_FAILS]]);
    return err(400, 'The current password is not correct.');
  }
  const hash = await hashPassword(np);
  await update(ctx.db, 'users', [], list => { const u = list.find(x => x.id === principal.user.id); if (!u) return undefined; u.passwordHash = hash; u.mustChange = false; u.tokenVersion = (u.tokenVersion || 0) + 1; return list; });
  await clearFails(ctx, key);
  await trace(ctx, `${principal.user.name} (${principal.user.email || principal.user.username})`, principal.role === 'admin' ? 'Admin' : 'Teacher', 'Password changed', b.device, ctx.ip || '');
  const fresh = (await getJ(ctx.db, 'users', [])).find(u => u.id === principal.user.id);
  return ok({ ok: true, token: issue(ctx, { role: principal.role, user: fresh }) });
}
async function sendSms(ctx, principal, b) {
  if (principal.role !== 'admin') return err(403, 'Only the administrator can send messages.');
  const key = ctx.env.ARKESEL_API_KEY, sender = (ctx.env.ARKESEL_SENDER || '').slice(0, 11);
  if (!key || !sender) return err(503, 'SMS sending is not set up yet. Add ARKESEL_API_KEY and ARKESEL_SENDER in the server settings.');
  const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(0, 100);
  if (!msgs.length) return err(400, 'No messages to send.');
  const sent = []; const failed = [];
  const queue = msgs.slice();
  async function worker() {
    while (queue.length) {
      const m = queue.shift();
      const to = String(m.to || '').replace(/\D/g, ''); const text = String(m.text || '').slice(0, 480);
      if (!/^233\d{9}$/.test(to) || !text) { failed.push({ to, error: 'invalid number or empty message' }); continue; }
      try {
        const r = await ctx.fetch('https://sms.arkesel.com/api/v2/sms/send', { method: 'POST', headers: { 'api-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ sender, message: text, recipients: [to] }) });
        const j = await r.json().catch(() => ({}));
        if (r.ok && (j.status === 'success' || j.code === 'ok' || j.status === undefined)) sent.push(to); else failed.push({ to, error: String(j.message || r.status).slice(0, 120) });
      } catch (e) { failed.push({ to, error: 'network error' }); }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  await trace(ctx, principal.user.name, 'Admin', `Bulk SMS: ${sent.length} sent, ${failed.length} failed`, '', '');
  return ok({ sent: sent.length, failed, token: issue(ctx, principal) });
}

/* ---------------------------------------------------------------- WhatsApp (terminal report PDF to parents) */
// Uses the official WhatsApp Business Cloud API (Meta). Server settings:
//   WHATSAPP_TOKEN            permanent access token (System User token)
//   WHATSAPP_PHONE_ID         the "Phone number ID" of the school's WhatsApp Business number
//   WHATSAPP_TEMPLATE         (recommended) name of an approved template with a DOCUMENT header and 3 body
//                             variables: {{1}} parent, {{2}} term, {{3}} student. Without a template WhatsApp only
//                             delivers to parents who have messaged the school number in the last 24 hours.
//   WHATSAPP_TEMPLATE_LANG    template language code (default en)
const WA_VERSION = 'v21.0';
const waConfigured = (env) => !!(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID);
function waStatus(ctx, principal) {
  if (principal.role !== 'admin') return err(403, 'Only the administrator can send reports.');
  return ok({ configured: waConfigured(ctx.env), template: !!ctx.env.WHATSAPP_TEMPLATE, token: issue(ctx, principal) });
}
async function sendWhatsAppReport(ctx, principal, b) {
  if (principal.role !== 'admin') return err(403, 'Only the administrator can send reports.');
  const env = ctx.env;
  if (!waConfigured(env)) return err(503, 'Automatic WhatsApp sending is not set up yet. Add WHATSAPP_TOKEN and WHATSAPP_PHONE_ID in the server settings, or use "Share / Download + open chat" instead.');
  const to = String(b.to || '').replace(/\D/g, '');
  if (!/^\d{11,15}$/.test(to)) return err(400, 'The parent phone number is not valid.');
  const b64 = String(b.pdf || '');
  if (!b64 || b64.length > 4_000_000) return err(400, 'The report file is missing or too large.');
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length < 100 || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') return err(400, 'The report file is not a PDF.');
  const clean = (s, n) => String(s || '').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim().slice(0, n);
  const filename = (clean(b.filename, 120).replace(/[\\/:*?"<>|]/g, '-') || 'Terminal Report') .replace(/\.pdf$/i, '') + '.pdf';
  const parent = clean(b.parentName, 60) || 'Parent/Guardian', student = clean(b.studentName, 80) || 'your ward', term = clean(b.term, 60) || 'end-of-term';
  const caption = String(b.caption || '').slice(0, 1000);
  const base = `https://graph.facebook.com/${env.WHATSAPP_API_VERSION || WA_VERSION}/${env.WHATSAPP_PHONE_ID}`;
  const auth = { authorization: 'Bearer ' + env.WHATSAPP_TOKEN };
  const who = `${principal.user.name} (${principal.user.email || principal.user.username})`;
  const fail = async (msg) => { await trace(ctx, who, 'Admin', `WhatsApp report NOT sent to ${to} (${student}): ${msg}`.slice(0, 200), b.device || '', ctx.ip || ''); return err(502, msg); };
  const metaErr = (j, r) => String((j && j.error && (j.error.error_user_msg || j.error.message)) || ('WhatsApp error ' + r.status)).slice(0, 200);
  // 1) upload the PDF, 2) send it
  let mediaId;
  try {
    const fd = new FormData();
    fd.append('messaging_product', 'whatsapp');
    fd.append('type', 'application/pdf');
    fd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
    const r = await ctx.fetch(base + '/media', { method: 'POST', headers: auth, body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.id) return await fail('Upload failed — ' + metaErr(j, r));
    mediaId = j.id;
  } catch (e) { return await fail('Could not reach WhatsApp (upload).'); }
  const msg = env.WHATSAPP_TEMPLATE
    ? { messaging_product: 'whatsapp', to, type: 'template', template: { name: env.WHATSAPP_TEMPLATE, language: { code: env.WHATSAPP_TEMPLATE_LANG || 'en' }, components: [
        { type: 'header', parameters: [{ type: 'document', document: { id: mediaId, filename } }] },
        { type: 'body', parameters: [parent, term, student].map(text => ({ type: 'text', text })) },
      ] } }
    : { messaging_product: 'whatsapp', to, type: 'document', document: { id: mediaId, filename, caption } };
  try {
    const r = await ctx.fetch(base + '/messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(msg) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !(j.messages && j.messages[0])) return await fail(metaErr(j, r));
    await trace(ctx, who, 'Admin', `WhatsApp report sent to ${to} (${student}, ${term})`.slice(0, 200), b.device || '', ctx.ip || '');
    return ok({ ok: true, id: j.messages[0].id, token: issue(ctx, principal) });
  } catch (e) { return await fail('Could not reach WhatsApp (send).'); }
}

/* ---------------------------------------------------------------- backups */
// Backups are full copies of the school's data (users, settings, every class of students). They are kept in
// the same store under "backup/<id>"; a small list ("backup-index") holds one summary line per backup.
const KEEP_BACKUPS = 14;
async function snapshot(db) {
  const data = { users: await getJ(db, 'users', []), config: await getJ(db, 'config', {}) };
  for (const k of await db.list('students/')) data[k] = await getJ(db, k, []);
  return data;
}
function summarise(data) {
  const shards = Object.keys(data).filter(k => k.startsWith('students/'));
  return { students: shards.reduce((n, k) => n + (data[k] || []).length, 0), classes: (data.config.classes || []).length, users: (data.users || []).length };
}
async function makeBackup(ctx, kind, by) {
  const data = await snapshot(ctx.db);
  const now = new Date();
  const id = now.toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(2).toString('hex');
  const meta = { id, takenAt: now.toISOString(), kind, by: by || 'system', ...summarise(data) };
  if (!(await ctx.db.write('backup/' + id, { meta, data }, null))) throw new Error('Could not save the backup.');
  let drop = [];
  await update(ctx.db, 'backup-index', [], list => {
    const next = [meta, ...list].sort((x, y) => y.takenAt.localeCompare(x.takenAt));
    drop = next.slice(KEEP_BACKUPS);
    return next.slice(0, KEEP_BACKUPS);
  });
  for (const d of drop) { const r = await ctx.db.read('backup/' + d.id); if (r.etag) await ctx.db.write('backup/' + d.id, { pruned: true }, r.etag); }
  return meta;
}
// Called by the nightly schedule (Cloudflare cron). Skips if a backup was taken in the last 20 hours.
export async function autoBackup(ctx) {
  await ensureInit(ctx);
  const list = await getJ(ctx.db, 'backup-index', []);
  if (list[0] && Date.now() - Date.parse(list[0].takenAt) < 20 * 3600 * 1000) return null;
  return await makeBackup(ctx, 'auto', 'Nightly schedule');
}
async function readBackup(ctx, id) {
  if (!/^[0-9TZ-]+-[0-9a-f]{4}$/.test(String(id))) return null;
  const r = await ctx.db.read('backup/' + id);
  return r.value && r.value.data ? r.value : null;
}
async function restoreBackup(ctx, principal, id) {
  const b = await readBackup(ctx, id);
  if (!b) throw Object.assign(new Error('That backup was not found.'), { status: 404 });
  await makeBackup(ctx, 'before-restore', principal.user.name);   // safety copy of what is there now
  for (const k of ['users', 'config']) await update(ctx.db, k, k === 'users' ? [] : {}, () => b.data[k]);
  const have = await ctx.db.list('students/');
  for (const k of new Set([...have, ...Object.keys(b.data).filter(x => x.startsWith('students/'))])) await update(ctx.db, k, [], () => b.data[k] || []);
  await trace(ctx, `${principal.user.name} (${principal.user.email || principal.user.username})`, 'Admin', 'Restored backup ' + b.meta.takenAt, 'server', 'server');
  return b.meta;
}

/* ---------------------------------------------------------------- entry point */
export async function handle(ctx, req) {
  // req: { method, body (parsed JSON or null), ip, rawLength }
  if (req.method !== 'POST') return err(405, 'Method not allowed.');
  if (!ctx.secret || ctx.secret.length < 32) return err(500, 'Server is not configured: SESSION_SECRET (32+ characters) is missing.');
  if (req.rawLength > 4_500_000) return err(413, 'That request is too large.');
  const b = req.body;
  if (!b || typeof b !== 'object' || typeof b.action !== 'string') return err(400, 'Bad request.');
  try { await ensureInit(ctx); } catch (e) { return err(500, 'Server setup problem: ' + e.message); }
  try {
    if (b.action === 'login') return await login(ctx, b, req.ip || 'unknown');
    const principal = await authenticate(ctx, b.token);
    if (!principal) return err(401, 'Your session has ended. Please sign in again.');
    const mustChange = principal.role !== 'parent' && principal.user.mustChange;
    if (mustChange && !['changeOwnPassword', 'logout', 'state'].includes(b.action)) return err(403, 'You must set a new password before continuing.', { code: 'must_change' });
    switch (b.action) {
      case 'changeOwnPassword': return await changeOwnPassword(ctx, principal, b);
      case 'state': return ok({ user: sessionUser(principal), data: mustChange ? null : await buildData(ctx, principal), token: issue(ctx, principal) });
      case 'students': {
        if (principal.role === 'parent') return err(403, 'Not available.');
        return ok({ students: (await studentsForShards(ctx, principal, b.shards)).map(lite), token: issue(ctx, principal) });
      }
      case 'photos': {
        if (principal.role === 'parent') return err(403, 'Not available.');
        const want = new Set((Array.isArray(b.ids) ? b.ids : []).slice(0, 80).map(String));
        const keys = await visibleShardKeys(ctx, principal);
        const photos = {};
        for (const k of keys) for (const st of await getJ(ctx.db, k, [])) if (want.has(st.id) && st.photo) photos[st.id] = st.photo;
        return ok({ photos, token: issue(ctx, principal) });
      }
      case 'save': return await save(ctx, principal, b);
      case 'createUser': return await createUser(ctx, principal, b);
      case 'setPassword': return await setPassword(ctx, principal, b);
      case 'sendSms': return await sendSms(ctx, principal, b);
      case 'waStatus': return waStatus(ctx, principal);
      case 'sendWhatsAppReport': return await sendWhatsAppReport(ctx, principal, b);
      case 'trace':
        if (principal.role !== 'admin') return err(403, 'Only the administrator can view the login trace.');
        return ok({ loginTrace: (await getJ(ctx.db, 'trace', [])).slice(-200), token: issue(ctx, principal) });
      case 'listBackups': case 'backupNow': case 'downloadBackup': case 'restoreBackup': {
        if (principal.role !== 'admin') return err(403, 'Only the administrator can manage backups.');
        if (b.action === 'listBackups') return ok({ backups: await getJ(ctx.db, 'backup-index', []), token: issue(ctx, principal) });
        if (b.action === 'backupNow') return ok({ meta: await makeBackup(ctx, 'manual', principal.user.name), backups: await getJ(ctx.db, 'backup-index', []), token: issue(ctx, principal) });
        if (b.action === 'downloadBackup') {
          const data = b.id ? (await readBackup(ctx, b.id)) : { meta: { takenAt: new Date().toISOString(), kind: 'download' }, data: await snapshot(ctx.db) };
          if (!data) return err(404, 'That backup was not found.');
          return ok({ file: JSON.stringify(data), token: issue(ctx, principal) });
        }
        const meta = await restoreBackup(ctx, principal, b.id);
        return ok({ restored: meta, backups: await getJ(ctx.db, 'backup-index', []), token: issue(ctx, principal) });
      }
      case 'logout': {
        const who = principal.role === 'parent' ? `${principal.student.assRefId} (${sessionUser(principal).name})` : `${principal.user.name} (${principal.user.email || principal.user.username})`;
        await trace(ctx, who, principal.role === 'parent' ? 'Parent' : principal.role === 'admin' ? 'Admin' : 'Teacher', 'Logged out', b.device, req.ip);
        return ok({ ok: true });
      }
      default: return err(400, 'Unknown action.');
    }
  } catch (e) {
    if (e && e.status === 404) return err(404, e.message);
    return err(500, 'Something went wrong on the server. Please try again.');
  }
}
