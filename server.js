const express = require('express');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { MongoClient } = require('mongodb');

const { MONGODB_URI, ADMIN_USER, ADMIN_PASS, JWT_SECRET } = process.env;
if (!MONGODB_URI || !ADMIN_USER || !ADMIN_PASS) {
  console.error('MONGODB_URI, ADMIN_USER va ADMIN_PASS o\'zgaruvchilari kiritilishi shart.');
  process.exit(1);
}
if (!JWT_SECRET || Buffer.byteLength(JWT_SECRET, 'utf8') < 32) {
  console.error('JWT_SECRET alohida, kamida 32 baytli tasodifiy kalit bo‘lishi shart.');
  process.exit(1);
}
const SECRET = JWT_SECRET;

const app = express();
let users, animes, comments, genres, reactions, notifs, promos, tariffs, pendingRegs, pendingRecoveries, telegramLinks, tests, community, certificates, testAttempts, lessonProgress, aiHistory;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_BOT_USERNAME = 'verification_zverbot';
const ADMIN_TELEGRAM_ID = String(process.env.ADMIN_TELEGRAM_ID || '').trim();
const WEBHOOK_ENABLED = !!(process.env.TELEGRAM_WEBHOOK_URL && process.env.TELEGRAM_WEBHOOK_SECRET && Buffer.byteLength(process.env.TELEGRAM_WEBHOOK_SECRET, 'utf8') >= 32);
let botReplies, payments, botSettings, telegramAdmins, blockedUsers, adminLogs, database, telegramWebhookQueue;

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use(express.json({ limit: '7mb', strict: true }));

// Per-IP va endpoint bo‘yicha so‘rovlar limiti (Render bitta instance uchun).
const rateBuckets = new Map();
function rateLimit({ windowMs = 60_000, max = 20, key = 'default' } = {}) {
  return (req, res, next) => {
    const now = Date.now();
    const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
    const bucketKey = key + ':' + ip;
    let bucket = rateBuckets.get(bucketKey);
    if (!bucket || bucket.until <= now) bucket = { count: 0, until: now + windowMs };
    bucket.count++;
    rateBuckets.set(bucketKey, bucket);
    if (rateBuckets.size > 5000) for (const [k, v] of rateBuckets) if (v.until <= now) rateBuckets.delete(k);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
    if (bucket.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.until - now) / 1000)));
      return res.status(429).json({ error: 'Juda ko‘p so‘rov yuborildi. Biroz kutib qayta urinib ko‘ring.' });
    }
    next();
  };
}
const authRateLimit = rateLimit({ windowMs: 15 * 60_000, max: 12, key: 'auth' });
const actionRateLimit = rateLimit({ windowMs: 60_000, max: 12, key: 'action' });
const commentRateLimit = rateLimit({ windowMs: 10 * 60_000, max: 8, key: 'comment' });
const testRateLimit = rateLimit({ windowMs: 60_000, max: 8, key: 'test' });

app.get('/styles.css', (req, res) => res.sendFile(path.join(__dirname, 'styles.css')));
app.get('/app.js', (req, res) => res.sendFile(path.join(__dirname, 'app.js')));
app.get('/logo-mark.png', (req, res) => res.sendFile(path.join(__dirname, 'logo-mark.png')));
app.get('/favicon-32.png', (req, res) => res.sendFile(path.join(__dirname, 'favicon-32.png')));
app.get('/favicon-64.png', (req, res) => res.sendFile(path.join(__dirname, 'favicon-64.png')));
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, 'favicon.ico')));
app.get('/apple-touch-icon.png', (req, res) => res.sendFile(path.join(__dirname, 'apple-touch-icon.png')));
// V6 imzo route lari pastda, wrap aniqlangandan keyin (yuqorida bo'lsa server ishga tushmaydi)
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const wrap = (fn) => (req, res) => fn(req, res).catch(e => {
  console.error(e); res.status(500).json({ error: 'Server xatosi' });
});
const aiWrap = (fn) => (req, res) => fn(req, res).catch(e => {
  console.error('Gemini AI xatosi:', e);
  const message = String(e?.message || 'Gemini AI bilan ishlashda xatolik yuz berdi.');
  res.status(502).json({ error: message.slice(0, 400) });
});
// V6 XAVFSIZLIK: imzo endi GitHub da ham, ochiq URL da ham YO'Q.
// Sababi: repo public bo'lsa, /certificate-signature.png ni har kim GitHub dan to'g'ridan-to'g'ri yuklab oladi -
// serverda qanday himoya qilsak ham foydasiz. Shuning uchun imzo faqat Render ENV da saqlanadi.
// Render -> Environment -> CERT_SIGNATURE_BASE64 = imzo PNG ning base64 matni (data:image/png;base64, siz)
// Eski ochiq route ni ataylab O'CHIRDIK - endi /certificate-signature.png 404 qaytaradi, bu normal.
app.get('/certificate-signature.png', (req, res) => res.status(404).json({ error: 'Imzo ochiq URL da berilmaydi' }));
// Faqat o'z sertifikatini ochayotgan, tizimga kirgan foydalanuvchiga 60 soniyalik bir martalik token beriladi.
app.post('/api/signature-token', auth, wrap(async (req, res) => {
  const certId = String(req.body.certId || '');
  const cert = (certId && certificates) ? await certificates.findOne({ id: certId, userId: req.user.id }) : null;
  if (!cert) return res.status(403).json({ error: 'Bu sertifikat sizniki emas' });
  const exp = Math.floor(Date.now()/1000) + 60;
  const token = crypto.createHmac('sha256', SECRET).update(req.user.id + ':' + certId + ':' + exp).digest('hex');
  res.json({ token, exp, certId, userId: req.user.id });
}));
// Token bilan, faqat 60 soniya, faqat shu sertifikat uchun imzo beriladi. Token siz boshqa hech kim ololmaydi.
app.get('/api/signature', wrap(async (req, res) => {
  const { token='', exp='', certId='', userId='' } = req.query;
  if (!token || !exp || !certId || !userId) return res.status(400).json({ error: 'Token kerak' });
  if (Number(exp) < Math.floor(Date.now()/1000)) return res.status(403).json({ error: 'Token eskirgan' });
  const expect = crypto.createHmac('sha256', SECRET).update(String(userId) + ':' + String(certId) + ':' + String(exp)).digest('hex');
  if (String(token).length !== expect.length || String(token) !== expect) return res.status(403).json({ error: 'Token noto\u2019g\u2019ri' });
  const b64 = String(process.env.CERT_SIGNATURE_BASE64 || '').trim();
  if (!b64) return res.status(503).json({ error: 'Imzo serverda sozlanmagan (Render ENV: CERT_SIGNATURE_BASE64)' });
  const buf = Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ''), 'base64');
  res.setHeader('Cache-Control', 'no-store, no-cache, private');
  res.setHeader('Content-Type', 'image/png');
  res.send(buf);
}));

const sign = (u) => jwt.sign({ id: u.id, username: u.username, role: u.role, ver: Number(u.tokenVersion || 0) }, SECRET, { algorithm: 'HS256', expiresIn: '7d' });
const badLoginWords = ['fuck','shit','bitch','asshole','сука','бляд','хуй','пизд','еба','ахмок','ахмоқ','каллакесар','хароми','haromi','iflos','ahmoq','axmoq','suka','blyad','xuy','pizd','ebla'];
const isCleanLogin = (value) => { const v = String(value || '').toLowerCase().replace(/[_0-9]/g, ''); return !badLoginWords.some(w => v.includes(w)); };
const isCleanNickname = (value) => { const v = String(value || '').toLocaleLowerCase().replace(/[\s._'’\-0-9]/gu, ''); return !badLoginWords.some(w => v.includes(w)); };


function auth(req, res, next) {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer ([A-Za-z0-9._-]+)$/);
  if (!match) return res.status(401).json({ error: 'Avval tizimga kiring' });
  let p;
  try { p = jwt.verify(match[1], SECRET, { algorithms: ['HS256'] }); } catch { return res.status(401).json({ error: 'Avval tizimga kiring' }); }
  users.findOne({ id: p.id }).then(u => {
    if (!u || Number(p.ver || 0) !== Number(u.tokenVersion || 0)) return res.status(401).json({ error: 'Sessiya eskirgan. Qayta tizimga kiring.' });
    req.user = { id: u.id, username: u.username, role: u.role, adminLevel: u.adminLevel || null, owner: u.lower === ADMIN_USER.toLowerCase(), pro: (u.proUntil || 0) > Date.now() };
    next();
  }).catch(() => res.status(500).json({ error: 'Server xatosi' }));
}
const ownerOnly = (req, res, next) =>
  req.user.owner ? next() : res.status(403).json({ error: 'Bu amal faqat bosh admin uchun' });
const mainAdminOnly = (req, res, next) =>
  (req.user.owner || (req.user.role === 'admin' && req.user.adminLevel === 'main')) ? next() : res.status(403).json({ error: 'Bu amal faqat Owner yoki Main Admin uchun' });
const staffOnly = (req, res, next) =>
  (req.user.owner || req.user.role === 'admin') ? next() : res.status(403).json({ error: 'Faqat admin uchun' });
const notify = (text, to = null) => notifs.insertOne({ id: crypto.randomUUID(), text, to, created: Date.now() });
const admin = (req, res, next) =>
  req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Faqat admin uchun' });

// Ro'yxatdan o'tish: Telegram bot orqali 6 xonali tasdiqlash kodi.
app.post('/api/register/start', authRateLimit, wrap(async (req, res) => {
  if (!TELEGRAM_BOT_TOKEN) return res.status(503).json({ error: 'Telegram bot tokeni Render Environment bo‘limiga kiritilmagan.' });
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username))
    return res.status(400).json({ error: "Login 3-20 ta harf, raqam yoki _ bo'lishi kerak" });
  if (!isCleanLogin(username)) return res.status(400).json({ error: 'Bu login odob-axloq qoidalariga mos emas. Boshqa login tanlang.' });
  if (password.length < 8) return res.status(400).json({ error: "Parol kamida 8 ta belgidan iborat bo‘lishi kerak" });
  if (await users.findOne({ lower: username.toLowerCase() })) return res.status(409).json({ error: 'Bu login band' });
  const nonce = crypto.randomBytes(18).toString('hex');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await pendingRegs.deleteMany({ $or: [{ lower: username.toLowerCase() }, { expires: { $lte: Date.now() } }] });
  await pendingRegs.insertOne({ nonce, username, lower: username.toLowerCase(), hash: bcrypt.hashSync(password, 10),
    codeHash: crypto.createHash('sha256').update(code).digest('hex'), codeForBot: code, chatId: null, attempts: 0, created: Date.now(), expires: Date.now() + 10 * 60 * 1000 });
  res.json({ ok: true, botUrl: `https://t.me/${TELEGRAM_BOT_USERNAME}?start=${nonce}` });
}));

app.post('/api/register/verify', authRateLimit, wrap(async (req, res) => {
  const nonce = String(req.body.nonce || '');
  const code = String(req.body.code || '').trim();
  if (!/^[a-f0-9]{36}$/.test(nonce) || !/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Tasdiqlash kodi yoki havola noto‘g‘ri.' });
  const pending = await pendingRegs.findOne({ nonce, expires: { $gt: Date.now() }, chatId: { $ne: null } });
  if (!pending) return res.status(400).json({ error: 'Avval botdagi havolani ochib Start bosing. Kod 10 daqiqa amal qiladi.' });
  const digest = crypto.createHash('sha256').update(code).digest('hex');
  if (digest !== pending.codeHash) {
    const attempts = Number(pending.attempts || 0) + 1;
    if (attempts >= 5) await pendingRegs.deleteOne({ nonce });
    else await pendingRegs.updateOne({ nonce }, { $set: { attempts } });
    return res.status(400).json({ error: attempts >= 5 ? 'Kod 5 marta noto‘g‘ri kiritildi. Qayta ro‘yxatdan o‘ting.' : `Tasdiqlash kodi noto‘g‘ri. Qolgan urinish: ${5 - attempts}.` });
  }
  // Oddiy foydalanuvchi uchun: bitta Telegram akkaunti faqat bitta sayt akkauntiga.
  // Owner (ADMIN_USER) ushbu cheklovdan mustasno.
  const telegramUserId = String(pending.telegramUserId || pending.chatId);
  const telegramChatId = String(pending.chatId);
  const isOwnerRegistration = pending.lower === ADMIN_USER.toLowerCase();

  if (!isOwnerRegistration) {
    const linkedAccount = await users.findOne({
      lower: { $ne: ADMIN_USER.toLowerCase() },
      $or: [{ telegramUserId }, { telegramChatId }]
    }, { projection: { id: 1, username: 1 } });
    if (linkedAccount) {
      await pendingRegs.deleteOne({ nonce });
      return res.status(409).json({
        error: `Bu Telegram akkaunti allaqachon “${linkedAccount.username}” sayt akkauntiga ulangan. Yangi akkaunt ochish o‘rniga avvalgi akkauntingizga kiring yoki parolni tiklang.`
      });
    }
  }

  const user = { id: crypto.randomUUID(), username: pending.username, lower: pending.lower, hash: pending.hash, role: 'user', created: Date.now(), telegramChatId, telegramUserId, telegramUsername: pending.telegramUsername || null, telegramFirstName: pending.telegramFirstName || null };
  // Owner uchun Telegram ID bo'yicha yagona claim qo'yilmaydi.
  if (!isOwnerRegistration) {
    try {
      await telegramLinks.insertOne({ telegramUserId, userId: user.id, created: Date.now() });
    } catch (e) {
      if (e.code === 11000) {
        await pendingRegs.deleteOne({ nonce });
        return res.status(409).json({ error: 'Bu Telegram akkaunti bilan sayt akkaunti avval yaratilgan. Avvalgi akkauntingizga kiring yoki parolni tiklang.' });
      }
      throw e;
    }
  }
  try {
    await users.insertOne(user);
  } catch (e) {
    if (!isOwnerRegistration) await telegramLinks.deleteOne({ telegramUserId, userId: user.id });
    if (e.code === 11000) return res.status(409).json({ error: 'Bu login band' });
    throw e;
  }
  await pendingRegs.deleteOne({ nonce });
  if (TELEGRAM_BOT_TOKEN && ADMIN_TELEGRAM_ID) {
    telegramSend(ADMIN_TELEGRAM_ID, `🆕 Yangi foydalanuvchi ro‘yxatdan o‘tdi\nLogin: ${user.username}\nJami foydalanuvchilar: ${await users.countDocuments({ role: 'user' })}`).catch(e => console.error('Admin xabari yuborilmadi:', e.message));
  }
  res.json({ token: sign(user), user: { username: user.username, role: 'user' } });
}));

app.post('/api/login', authRateLimit, wrap(async (req, res) => {
  const name = String(req.body.username || '').toLowerCase();
  const user = await users.findOne({ lower: name });
  if (!user || !bcrypt.compareSync(String(req.body.password || ''), user.hash))
    return res.status(401).json({ error: "Login yoki parol noto'g'ri" });
  res.json({ token: sign(user), user: { username: user.username, role: user.role, adminLevel: user.adminLevel || null } });
}));

app.get('/api/me', auth, wrap(async (req, res) => {
  const u = await users.findOne({ id: req.user.id });
  if (!u) return res.status(401).json({ error: 'Avval tizimga kiring' });
  const savedCertificates = certificates ? await certificates.find({ userId: u.id }, { projection: { _id: 0, userId: 0, testId: 0 } }).sort({ created: -1 }).toArray() : (u.certificates || []);
  const watched = lessonProgress ? await lessonProgress.find({ userId: u.id, watchedSeconds: { $gt: 0 } }, { projection: { courseId: 1, episodeId: 1 } }).toArray() : [];
  const watchedEpisodes = [...new Set([...(u.watchedEpisodes || []), ...watched.map(p => p.courseId + ':' + p.episodeId)])];
  res.json({ id: u.id, username: u.username, role: u.role, adminLevel: u.adminLevel || null, favs: u.favs || [], owner: u.lower === ADMIN_USER.toLowerCase(), proUntil: u.proUntil || null, pro: (u.proUntil || 0) > Date.now(), profileName: u.profileName || '', profileNameEditUsed: !!u.profileNameEditUsed, badge: u.badge || 'none', recent: u.recent || [], certificates: savedCertificates, xp: u.xp || 0, watchedEpisodes, testResults: u.testResults || [] });
}));

app.get('/api/anime', auth, wrap(async (req, res) => {
  const full = req.user.owner || req.user.role === 'admin' || req.user.pro;
  const all = await animes.find({}, { projection: { _id: 0 } }).sort({ created: -1 }).toArray();
  res.json(all.map(a => {
    return { ...a,
      video: full && !a.videoPro ? a.video : (a.videoPro && !full ? '' : a.video),
      episodes: (a.episodes || []).map(e => {
        const proLocked = !!e.pro && !full;
        return { ...e, video: proLocked ? '' : e.video, locked: proLocked, sequenceLocked: false };
      })
    };
  }));
}));

const isUrl = (s) => /^https?:\/\//i.test(s);
const isVideoRef = (s) => isUrl(s) || /^bunny:[a-f0-9-]{30,40}$/i.test(String(s || ''));
const bunnyConfig = () => ({
  apiKey: process.env.BUNNY_STREAM_API_KEY,
  libraryId: process.env.BUNNY_STREAM_LIBRARY_ID,
  tokenKey: process.env.BUNNY_STREAM_TOKEN_KEY,
});

// Admin videoni Bunny Stream'ga to'g'ridan-to'g'ri yuklashi uchun vaqtinchalik TUS ruxsati.
app.post('/api/videos/upload-init', auth, mainAdminOnly, wrap(async (req, res) => {
  const { apiKey, libraryId } = bunnyConfig();
  if (!apiKey || !libraryId) return res.status(503).json({ error: 'Video xotirasi sozlanmagan. Bunny Stream kalitlarini serverga kiriting.' });
  const title = String(req.body.title || 'Yangi dars').trim().slice(0, 160);
  const created = await fetch(`https://video.bunnycdn.com/library/${libraryId}/videos`, {
    method: 'POST',
    headers: { AccessKey: apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  const video = await created.json().catch(() => ({}));
  if (!created.ok || !video.guid) {
    console.error('Bunny video create failed:', video);
    return res.status(502).json({ error: 'Bunny Stream video yaratolmadi. API kaliti va Library ID ni tekshiring.' });
  }
  const expirationTime = Math.floor(Date.now() / 1000) + 86400;
  const signature = crypto.createHash('sha256')
    .update(`${libraryId}${apiKey}${expirationTime}${video.guid}`).digest('hex');
  res.json({ videoId: video.guid, libraryId, expirationTime, signature });
}));

// Faqat tizimga kirgan, shu darsni ko'rishga huquqi bor foydalanuvchiga qisqa muddatli player tokeni.
app.get('/api/videos/:videoId/play', auth, wrap(async (req, res) => {
  const { libraryId, tokenKey } = bunnyConfig();
  if (!libraryId || !tokenKey) return res.status(503).json({ error: 'Himoyalangan video ko‘rish sozlanmagan.' });
  const videoId = String(req.params.videoId || '');
  if (!/^[a-f0-9-]{30,40}$/i.test(videoId)) return res.status(400).json({ error: 'Video ID noto‘g‘ri.' });
  const marker = 'bunny:' + videoId;
  const course = await animes.findOne({ $or: [{ video: marker }, { 'episodes.video': marker }] });
  if (!course) return res.status(404).json({ error: 'Video kursga biriktirilmagan yoki topilmadi.' });
  const episode = (course.episodes || []).find(e => e.video === marker);
  // Har bir qism mustaqil ochiq: oldingi qism testi talab qilinmaydi.

  const needsPro = episode ? !!episode.pro : !!course.videoPro;
  if (needsPro && !req.user.owner && req.user.role !== 'admin' && !req.user.pro)
    return res.status(403).json({ error: 'Bu dars faqat Pro obunachilar uchun.' });
  const expires = Math.floor(Date.now() / 1000) + 300;
  const token = crypto.createHash('sha256').update(`${tokenKey}${videoId}${expires}`).digest('hex');
  res.json({ url: `https://player.mediadelivery.net/embed/${libraryId}/${videoId}?token=${token}&expires=${expires}` });
}));
app.post('/api/anime', auth, mainAdminOnly, wrap(async (req, res) => {
  const b = req.body;
  const a = {
    id: crypto.randomUUID(), created: Date.now(),
    title: String(b.title || '').trim().slice(0, 120),
    description: String(b.description || '').trim().slice(0, 2000),
    genre: String(b.genre || '').trim().slice(0, 80),
    year: parseInt(b.year) || null,
    poster: String(b.poster || '').trim(),
    video: String(b.video || '').trim(),
  };
  a.videoPro = false;
  if (!a.title) return res.status(400).json({ error: 'Nomini kiriting' });
  if (a.poster && !isUrl(a.poster)) return res.status(400).json({ error: 'Poster havolasi http(s) bilan boshlanishi kerak' });
  if (a.video && !isVideoRef(a.video)) return res.status(400).json({ error: 'YouTube video havolasini tekshiring' });
  // Kurs yaratilishida kiritilgan asosiy video avtomatik 1-qism bo'ladi.
  a.episodes = a.video ? [{ id: crypto.randomUUID(), title: '1-qism', video: a.video, order: 1, pro: !!b.videoPro, durationSeconds: 0, views: 0 }] : [];
  await animes.insertOne(a);
  await notify("Yangi kurs qo'shildi: " + a.title);
  res.json({ ok: true });
}));

app.delete('/api/anime/:id', auth, mainAdminOnly, wrap(async (req, res) => {
  await animes.deleteOne({ id: req.params.id });
  await comments.deleteMany({ animeId: req.params.id });
  res.json({ ok: true });
}));

// Qismlar (admin)
function cleanEp(b) {
  const title = String(b.title || '').trim().slice(0, 120);
  const video = String(b.video || '').trim();
  if (!title || !isVideoRef(video)) return { error: 'Dars nomi va video havolasi yoki yuklangan video kerak' };
  const order = parseInt(b.order);
  const durationSeconds = parseInt(b.durationSeconds);
  if (!Number.isInteger(durationSeconds) || durationSeconds < 60 || durationSeconds > 86400) return { error: 'Video davomiyligini sekundda kiriting (60–86400).' };
  return { v: { title, video, order: Number.isFinite(order) ? order : null, pro: !!b.pro, durationSeconds } };
}
app.post('/api/anime/:id/episodes', auth, mainAdminOnly, wrap(async (req, res) => {
  const ep = cleanEp(req.body);
  if (ep.error) return res.status(400).json({ error: ep.error });
  const a = await animes.findOneAndUpdate({ id: req.params.id }, { $push: { episodes: { id: crypto.randomUUID(), views: 0, ...ep.v } } });
  if (a) await notify('"' + a.title + '" kursiga yangi dars: ' + ep.v.title);
  res.json({ ok: true });
}));
app.put('/api/anime/:id/episodes/:eid', auth, mainAdminOnly, wrap(async (req, res) => {
  const ep = cleanEp(req.body);
  if (ep.error) return res.status(400).json({ error: ep.error });
  await animes.updateOne({ id: req.params.id, 'episodes.id': req.params.eid },
    { $set: { 'episodes.$.title': ep.v.title, 'episodes.$.video': ep.v.video, 'episodes.$.order': ep.v.order, 'episodes.$.pro': ep.v.pro, 'episodes.$.durationSeconds': ep.v.durationSeconds } });
  res.json({ ok: true });
}));
app.post('/api/anime/:id/episodes/:eid/view', auth, actionRateLimit, wrap(async (req, res) => {
  const result = await animes.updateOne({ id: req.params.id, 'episodes.id': req.params.eid }, { $inc: { 'episodes.$.views': 1 } });
  if (!result.matchedCount) return res.status(404).json({ error: 'Dars topilmadi.' });
  // XP bu endpointdan berilmaydi: oddiy POST orqali XP yig‘ishning oldi olindi.
  res.json({ ok: true, xpEarned: 0 });
}));
app.delete('/api/anime/:id/episodes/:eid', auth, mainAdminOnly, wrap(async (req, res) => {
  await animes.updateOne({ id: req.params.id }, { $pull: { episodes: { id: req.params.eid } } });
  res.json({ ok: true });
}));

// Sevimlilar
app.post('/api/anime/:id/fav', auth, wrap(async (req, res) => {
  const u = await users.findOne({ id: req.user.id });
  const has = (u.favs || []).includes(req.params.id);
  await users.updateOne({ id: req.user.id }, has ? { $pull: { favs: req.params.id } } : { $addToSet: { favs: req.params.id } });
  res.json({ favs: (await users.findOne({ id: req.user.id })).favs || [] });
}));

// Izohlar
app.get('/api/anime/:id/comments', auth, wrap(async (req, res) => {
  res.json(await comments.find({ animeId: req.params.id }, { projection: { _id: 0 } }).sort({ created: -1 }).limit(100).toArray());
}));
app.post('/api/anime/:id/comments', auth, commentRateLimit, wrap(async (req, res) => {
  const text = String(req.body.text || '').trim().slice(0, 500);
  if (!text) return res.status(400).json({ error: "Izoh bo'sh bo'lmasin" });
  await comments.insertOne({ id: crypto.randomUUID(), animeId: req.params.id, userId: req.user.id, username: req.user.username, text, created: Date.now() });
  res.json({ ok: true });
}));
app.delete('/api/comments/:cid', auth, wrap(async (req, res) => {
  const c = await comments.findOne({ id: req.params.cid });
  if (!c) return res.json({ ok: true });
  if (c.userId !== req.user.id && !req.user.owner) return res.status(403).json({ error: "Ruxsat yo'q" });
  await comments.deleteOne({ id: c.id });
  res.json({ ok: true });
}));

// Ko'rishlar soni va tahrirlash
app.post('/api/anime/:id/view', auth, wrap(async (req, res) => {
  await animes.updateOne({ id: req.params.id }, { $inc: { views: 1 } });
  await users.updateOne({ id: req.user.id }, { $pull: { recent: { id: req.params.id } } });
  await users.updateOne({ id: req.user.id }, { $push: { recent: { $each: [{ id: req.params.id, at: Date.now() }], $position: 0, $slice: 5 } } });
  res.json({ ok: true });
}));

// Profil: nik istalgan vaqtda tahrirlanadi; odob-axloq filtri va PRO bezagi.
app.put('/api/profile', auth, actionRateLimit, wrap(async (req, res) => {
  const profileName = String(req.body.profileName || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const badge = String(req.body.badge || 'none');
  const allowed = ['none','crown','star','fire','diamond','code'];
  if (profileName && (profileName.length < 2 || profileName.length > 80)) return res.status(400).json({ error: 'Ism-familiya 2–80 belgidan iborat bo‘lishi kerak.' });
  if (profileName && !/^[\p{L}\p{M} .\-'’]{2,80}$/u.test(profileName)) return res.status(400).json({ error: 'Ism-familiyada faqat harflar, bo‘sh joy va oddiy tire/apostrof ishlating.' });
  if (profileName && !isCleanNickname(profileName)) return res.status(400).json({ error: 'Bu nik odob-axloq qoidalariga mos emas. Iltimos, boshqa nik tanlang.' });
  if (!allowed.includes(badge)) return res.status(400).json({ error: 'Belgi noto‘g‘ri.' });
  const u = await users.findOne({ id: req.user.id });
  if (badge !== 'none' && (u.proUntil || 0) <= Date.now()) return res.status(403).json({ error: 'Profil bezaklari faqat faol Pro obunachilar uchun.' });
  const oldName = String(u.profileName || '').trim();
  const nameChanged = profileName !== oldName;
  if (oldName && !profileName) return res.status(400).json({ error: 'Ism-familiyani bo‘sh qoldirib bo‘lmaydi.' });
  if (nameChanged && !bcrypt.compareSync(String(req.body.currentPassword || ''), u.hash)) return res.status(401).json({ error: 'Ismni o‘zgartirish uchun joriy parolingizni to‘g‘ri kiriting.' });
  const set = { badge, profileName };
  // Sertifikatdagi ism berilgan paytdagi snapshot bo‘lib qoladi.
  await users.updateOne({ id: req.user.id }, { $set: set, $unset: { profileNameEditUsed: '' } });
  res.json({ ok: true, profileName: set.profileName, badge, profileNameEditUsed: false });
}));

// Login/parolni o‘zgartirish: tasdiqlash kodi faqat foydalanuvchining ulangan Telegram chatiga yuboriladi.
app.post('/api/account/change/start', auth, actionRateLimit, wrap(async (req, res) => {
  if (!TELEGRAM_BOT_TOKEN) return res.status(503).json({ error: 'Telegram bot hozircha sozlanmagan.' });
  const user = await users.findOne({ id: req.user.id });
  if (!user?.telegramChatId) return res.status(400).json({ error: 'Telegram hisobingiz ulanmagan. Avval bot orqali ro‘yxatdan o‘tgan hisobdan foydalaning.' });
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!username && !password) return res.status(400).json({ error: 'Yangi login yoki yangi parol kiriting.' });
  if (username && !/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'Login 3–20 ta harf, raqam yoki _ dan iborat bo‘lishi kerak.' });
  if (username && !isCleanLogin(username)) return res.status(400).json({ error: 'Bu login odob-axloq qoidalariga mos emas. Boshqa login tanlang.' });
  if (password && password.length < 8) return res.status(400).json({ error: 'Yangi parol kamida 8 ta belgidan iborat bo‘lsin.' });
  if (username && username.toLowerCase() !== user.lower && await users.findOne({ lower: username.toLowerCase() })) return res.status(409).json({ error: 'Bu login band.' });
  if (user.pendingAccountChange?.created > Date.now() - 60 * 1000) return res.status(429).json({ error: 'Yangi kod so‘rashdan oldin 1 daqiqa kuting.' });
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const pending = { username: username || null, hash: password ? bcrypt.hashSync(password, 10) : null, codeHash: crypto.createHash('sha256').update(code).digest('hex'), created: Date.now(), expires: Date.now() + 10 * 60 * 1000, attempts: 0 };
  await users.updateOne({ id: user.id }, { $set: { pendingAccountChange: pending } });
  try { await telegramSend(user.telegramChatId, `🔐 Akaunt ma’lumotlarini o‘zgartirish kodi: ${code}\n\nKod 10 daqiqa amal qiladi. Agar bu so‘rov sizniki bo‘lmasa, xabarni e’tiborsiz qoldiring.`); }
  catch (e) { await users.updateOne({ id: user.id }, { $unset: { pendingAccountChange: '' } }); return res.status(502).json({ error: 'Telegramga kod yuborilmadi. Botni ochib /start bosing va qayta urinib ko‘ring.' }); }
  res.json({ ok: true, message: 'Tasdiqlash kodi Telegram botingizga yuborildi.', botUrl: `https://t.me/${TELEGRAM_BOT_USERNAME}` });
}));
app.post('/api/account/change/verify', auth, actionRateLimit, wrap(async (req, res) => {
  const code = String(req.body.code || '').trim();
  if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: '6 xonali kodni kiriting.' });
  const user = await users.findOne({ id: req.user.id });
  const pending = user?.pendingAccountChange;
  if (!pending || pending.expires <= Date.now()) { await users.updateOne({ id: req.user.id }, { $unset: { pendingAccountChange: '' } }); return res.status(400).json({ error: 'Kod muddati tugagan. Yangi kod so‘rang.' }); }
  const digest = crypto.createHash('sha256').update(code).digest('hex');
  if (digest !== pending.codeHash) {
    const attempts = Number(pending.attempts || 0) + 1;
    await users.updateOne({ id: req.user.id }, attempts >= 5 ? { $unset: { pendingAccountChange: '' } } : { $set: { 'pendingAccountChange.attempts': attempts } });
    return res.status(400).json({ error: attempts >= 5 ? 'Kod 5 marta noto‘g‘ri kiritildi. Yangi kod so‘rang.' : `Kod noto‘g‘ri. Qolgan urinish: ${5 - attempts}.` });
  }
  const set = {};
  if (pending.username && pending.username.toLowerCase() !== user.lower && await users.findOne({ lower: pending.username.toLowerCase() })) return res.status(409).json({ error: 'Bu login boshqa foydalanuvchi tomonidan band qilindi. Yangi login bilan qayta urinib ko‘ring.' });
  if (pending.username) { set.username = pending.username; set.lower = pending.username.toLowerCase(); }
  if (pending.hash) set.hash = pending.hash;
  set.tokenVersion = Number(user.tokenVersion || 0) + 1;
  await users.updateOne({ id: user.id }, { $set: set, $unset: { pendingAccountChange: '' } });
  res.json({ ok: true, token: sign({ ...user, ...set }), username: set.username || user.username, message: 'Akaunt ma’lumotlari muvaffaqiyatli yangilandi.' });
}));

// Akkauntni tiklash: Telegram orqali bog‘langan akkauntni aniqlash va 6 xonali kod.
app.post('/api/recovery/start', authRateLimit, wrap(async (req, res) => {
  if (!TELEGRAM_BOT_TOKEN) return res.status(503).json({ error: 'Telegram bot hozircha sozlanmagan.' });
  const nonce = crypto.randomBytes(18).toString('hex');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await pendingRecoveries.deleteMany({ expires: { $lte: Date.now() } });
  await pendingRecoveries.insertOne({ nonce, codeHash: crypto.createHash('sha256').update(code).digest('hex'), codeForBot: code, chatId: null, created: Date.now(), expires: Date.now()+10*60*1000, attempts: 0 });
  res.json({ ok: true, botUrl: `https://t.me/${TELEGRAM_BOT_USERNAME}?start=recover_${nonce}`, nonce });
}));
app.post('/api/recovery/verify', authRateLimit, wrap(async (req, res) => {
  const nonce=String(req.body.nonce||''); const code=String(req.body.code||'').trim();
  if (!/^[a-f0-9]{36}$/.test(nonce) || !/^\d{6}$/.test(code)) return res.status(400).json({error:'Havola yoki 6 xonali kod noto‘g‘ri.'});
  const pending=await pendingRecoveries.findOne({nonce,expires:{$gt:Date.now()},chatId:{$ne:null},attempts:{$lt:5}});
  if(!pending) return res.status(400).json({error:'Botda Start bosilmagan yoki kod muddati tugagan.'});
  if(crypto.createHash('sha256').update(code).digest('hex')!==pending.codeHash){const n=(pending.attempts||0)+1;await pendingRecoveries.updateOne({nonce}, n>=5?{$set:{attempts:n},$unset:{codeForBot:''}}:{$set:{attempts:n}});return res.status(400).json({error:'Kod noto‘g‘ri yoki urinishlar tugadi.'});}
  const linked=await users.find({$or:[{telegramChatId:String(pending.chatId)},{telegramUserId:String(pending.telegramUserId||'')}] }).toArray();
  const eligible=linked.filter(u=>u.role!=='admin');
  if(eligible.length!==1) return res.status(400).json({error:eligible.length?'Bu Telegramga bir nechta akkaunt ulangan. Admin bilan bog‘laning.':'Bu Telegramga ulangan sayt akkaunti topilmadi.'});
  await pendingRecoveries.deleteOne({nonce});
  res.json({ok:true,recoveryToken:jwt.sign({id:eligible[0].id,purpose:'account-recovery'},SECRET,{expiresIn:'10m'}),username:eligible[0].username});
}));
app.post('/api/recovery/complete', authRateLimit, wrap(async(req,res)=>{
  let payload;try{payload=jwt.verify(String(req.body.recoveryToken||''),SECRET);}catch{return res.status(401).json({error:'Tiklash sessiyasi eskirgan. Qayta urinib ko‘ring.'});}
  if(payload.purpose!=='account-recovery') return res.status(401).json({error:'Tiklash ruxsati noto‘g‘ri.'});
  const username=String(req.body.username||'').trim(); const password=String(req.body.password||'');
  if(!username&&!password) return res.status(400).json({error:'Yangi login yoki parol kiriting.'});
  if(username&&(!/^[a-zA-Z0-9_]{3,20}$/.test(username)||!isCleanLogin(username))) return res.status(400).json({error:'Login 3–20 belgidan iborat bo‘lsin va odob qoidalariga mos bo‘lsin.'});
  if(password&&password.length<8) return res.status(400).json({error:'Parol kamida 8 ta belgidan iborat bo‘lsin.'});
  const user=await users.findOne({id:payload.id});if(!user)return res.status(404).json({error:'Akkaunt topilmadi.'});
  if(username&&username.toLowerCase()!==user.lower&&await users.findOne({lower:username.toLowerCase()}))return res.status(409).json({error:'Bu login band.'});
  const set={tokenVersion:Number(user.tokenVersion||0)+1};if(username){set.username=username;set.lower=username.toLowerCase();}if(password)set.hash=bcrypt.hashSync(password,10);
  await users.updateOne({id:user.id},{$set:set});
  res.json({ok:true,token:sign({...user,...set}),user:{username:set.username||user.username,role:user.role}});
}));


// Dars progressi va Gemini AI tomonidan bir marta yaratiladigan dars testi.
async function parseGeminiJson(prompt, maxOutputTokens = 2400) {
  const raw = await geminiText(prompt, maxOutputTokens);
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/,'').trim();
  try { return JSON.parse(cleaned); }
  catch { throw new Error('Gemini javobini JSON formatida o‘qib bo‘lmadi. Qayta urinib ko‘ring.'); }
}
function validateAiQuestions(parsed, count) {
  const questions = Array.isArray(parsed?.questions) ? parsed.questions.slice(0, count) : [];
  if (questions.length !== count || questions.some(q => !String(q.text || '').trim() ||
    !Array.isArray(q.options) || q.options.length !== 4 || q.options.some(x => !String(x).trim()) ||
    !Number.isInteger(q.correct) || q.correct < 0 || q.correct > 3)) {
    throw new Error('AI test savollarini tekshirishdan o‘tkaza olmadi. Qayta yaratib ko‘ring.');
  }
  return questions.map(q => ({ id: crypto.randomUUID(), text: String(q.text).slice(0,500),
    options: q.options.map(x=>String(x).slice(0,200)), correct:q.correct,
    explanation:String(q.explanation||'').slice(0,500) }));
}
async function generateLessonQuestions(course, episode, excludedQuestions = []) {
  const prompt = `Sen dasturlash kursi uchun pedagogik test tuzuvchisan.
Kurs: ${course.title}
Dars mavzusi: ${episode.title}
Dars tavsifi: ${String(episode.description || course.description || '').slice(0,1800)}
Aynan shu mavzuga mos 10 ta yangi savol tuz. Har bir savolda 4 ta javob varianti bo‘lsin.
Avval o‘chirilgan test savollarini takrorlama: ${JSON.stringify(excludedQuestions).slice(0,3000)}
Faqat JSON qaytar: {"questions":[{"text":"...","options":["...","...","...","..."],"correct":0,"explanation":"..."}]}
correct 0 dan 3 gacha indeks. Savollar aniq va takrorlanmagan bo‘lsin.`;
  return validateAiQuestions(await parseGeminiJson(prompt, 3000), 10);
}
async function generateFinalQuestions(course, excludedQuestions = []) {
  const topics=(course.episodes||[]).slice().sort((a,b)=>(a.order??1e9)-(b.order??1e9))
    .map((e,i)=>`${i+1}. ${e.title}: ${String(e.description||'').slice(0,700)}`).join('\n');
  const prompt=`Sen Dasturlash Kursi uchun yakuniy imtihon tuzuvchisan.
Kurs: ${course.title}
Barcha mavzular:
${topics}
Barcha mavzularni qamrab oladigan, oson-o‘rta-qiyin darajalari aralashgan 15 ta yangi savol tuz.
Quyidagi o‘chirilgan savollarni takrorlama: ${JSON.stringify(excludedQuestions).slice(0,3000)}
Har savolda 4 ta javob varianti bo‘lsin. Faqat JSON qaytar:
{"questions":[{"text":"...","options":["...","...","...","..."],"correct":0,"explanation":"..."}]}
correct 0 dan 3 gacha indeks.`;
  return validateAiQuestions(await parseGeminiJson(prompt, 4200), 15);
}

function mergeWatchRanges(existingRanges, start, end) {
  const ranges = [...(Array.isArray(existingRanges) ? existingRanges : []), [Math.max(0, start), Math.max(0, end)]]
    .filter(r => Array.isArray(r) && Number.isFinite(Number(r[0])) && Number.isFinite(Number(r[1])) && Number(r[1]) > Number(r[0]))
    .map(r => [Number(r[0]), Number(r[1])]).sort((a,b) => a[0] - b[0]);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (!last || range[0] > last[1] + 0.25) merged.push(range);
    else last[1] = Math.max(last[1], range[1]);
  }
  return merged;
}
app.post('/api/lessons/:courseId/:episodeId/watch', auth, actionRateLimit, wrap(async (req, res) => {
  const { courseId, episodeId } = req.params;
  const course = await animes.findOne({ id: courseId });
  const episode = (course?.episodes || []).find(e => e.id === episodeId);
  if (!course || !episode) return res.status(404).json({ error: 'Kurs yoki dars topilmadi.' });
  if (episode.pro && !req.user.owner && req.user.role !== 'admin' && !req.user.pro) return res.status(403).json({ error: 'Bu dars faqat Pro obunachilar uchun.' });
  const now = Date.now();
  const key = { userId: req.user.id, courseId, episodeId };
  const existing = await lessonProgress.findOne(key);
  const duration = Number(episode.durationSeconds) || 0;
  if (duration < 60) return res.status(409).json({ error: 'Bu dars videosining davomiyligi admin tomonidan sekundlarda sozlanishi kerak.' });
  const mediaTime = Number(req.body.currentTime);
  const safeMediaTime = Number.isFinite(mediaTime) && mediaTime >= 0 ? Math.min(mediaTime, duration) : null;
  if (req.body.action === 'start' || !existing?.lastPingAt) {
    await lessonProgress.updateOne(key, {
      $set: { lastPingAt: now, lastMediaTime: safeMediaTime ?? Number(existing?.lastMediaTime || 0) },
      $setOnInsert: { watchedSeconds: 0, watchedRanges: [], passed: false, created: now }
    }, { upsert: true });
  } else {
    const last = Number(existing.lastPingAt || 0);
    const elapsed = (now - last) / 1000;
    const previousMedia = Number(existing.lastMediaTime || 0);
    const delta = safeMediaTime === null ? 0 : safeMediaTime - previousMedia;
    const canCount = elapsed >= 10 && elapsed <= 45 && req.body.playing === true &&
      delta > 0 && delta <= elapsed * 2 + 3;
    const update = { $set: { lastPingAt: now, ...(safeMediaTime === null ? {} : { lastMediaTime: safeMediaTime }) } };
    if (canCount) {
      const ranges = mergeWatchRanges(existing.watchedRanges, previousMedia, safeMediaTime);
      const watchedSeconds = Math.min(duration, ranges.reduce((sum, r) => sum + (r[1] - r[0]), 0));
      update.$set.watchedRanges = ranges;
      update.$set.watchedSeconds = watchedSeconds;
    }
    await lessonProgress.updateOne({ ...key, lastPingAt: last }, update);
  }
  const state = await lessonProgress.findOne(key);
  const watchedSeconds = Number(state?.watchedSeconds || 0);
  // Video ko‘rish foizi testga kirish sharti emas; progress faqat statistik ma’lumot uchun saqlanadi.
  res.json({ watchedSeconds, ready: true, passed: !!state?.passed });
}));
app.get('/api/lessons/:courseId/:episodeId/test', auth, testRateLimit, wrap(async (req, res) => {
  const { courseId, episodeId } = req.params;
  const course = await animes.findOne({ id: courseId });
  const episodes = (course?.episodes || []).slice().sort((a,b) => (a.order ?? 1e9) - (b.order ?? 1e9));
  const index = episodes.findIndex(e => e.id === episodeId);
  if (!course || index < 0) return res.status(404).json({ error: 'Kurs yoki dars topilmadi.' });
  const episode = episodes[index];
  if (episode.pro && !req.user.owner && req.user.role !== 'admin' && !req.user.pro) return res.status(403).json({ error: 'Bu dars faqat Pro obunachilar uchun.' });
  // Har bir dars testi darhol ochiladi: video ko‘rish foizi yoki davomiyligi talab qilinmaydi.
  let test = await tests.findOne({ lessonCourseId: courseId, lessonId: episodeId });
  if (!test || test.deleted) {
    let questions;
    try { questions = await generateLessonQuestions(course, episode, test?.retiredQuestions || []); }
    catch (e) {
      // Avval yaratilgan testlar AI ishlamasa ham bazadan beriladi; birinchi yaratish uchun API kaliti kerak.
      return res.status(503).json({ error: e.message });
    }
    if (test?.deleted) {
      await tests.updateOne({ id: test.id, deleted: true }, { $set: { id: crypto.randomUUID(), questions, active: true, deleted: false, created: Date.now(), regeneratedAt: Date.now(), version: Number(test.version || 1)+1 }, $unset: { deletedAt: '' } });
      test = await tests.findOne({ lessonCourseId: courseId, lessonId: episodeId });
    } else {
      const doc = { id: crypto.randomUUID(), title: `${course.title} — ${episode.title}`, courseId, courseTitle: course.title, lessonCourseId: courseId, lessonId: episodeId, questions, passPercent: 80, active: true, created: Date.now(), generatedBy: 'gemini', version: 1 };
      try { await tests.insertOne(doc); test = doc; }
      catch (e) { if (e.code === 11000) test = await tests.findOne({ lessonCourseId: courseId, lessonId: episodeId }); else throw e; }
    }
  }
  if (!test) return res.status(503).json({ error: 'Dars testi tayyorlanmadi. Keyinroq urinib ko‘ring.' });
  res.json({ id: test.id, title: test.title, courseId, courseTitle: course.title, lessonId: episodeId, questions: (test.questions || []).map(q => ({ id: q.id, text: q.text, options: q.options })) });
}));

// Barcha mavzu testlari topshirilgach, AI yakuniy imtihonni yaratadi.
app.get('/api/courses/:courseId/final-test', auth, testRateLimit, wrap(async (req, res) => {
  const course=await animes.findOne({id:req.params.courseId});
  if(!course)return res.status(404).json({error:'Kurs topilmadi.'});
  const ids=(course.episodes||[]).map(e=>e.id);
  const done=await lessonProgress.countDocuments({userId:req.user.id,courseId:course.id,episodeId:{$in:ids},passed:true});
  if(!ids.length||done!==ids.length)return res.status(403).json({error:`Yakuniy test uchun barcha ${ids.length} ta mavzu testidan o‘ting (${done}/${ids.length}).`});
  let test=await tests.findOne({finalTestCourseId:course.id});
  if(!test||test.deleted){
    let questions;
    try{questions=await generateFinalQuestions(course,test?.retiredQuestions||[]);}catch(e){return res.status(503).json({error:e.message||'AI yakuniy testini yaratib bo‘lmadi.'});}
    if(test?.deleted){
      await tests.updateOne({id:test.id,deleted:true},{$set:{id:crypto.randomUUID(),questions,active:true,deleted:false,created:Date.now(),regeneratedAt:Date.now(),version:Number(test.version||1)+1,passPercent:80},$unset:{deletedAt:''}});
      test=await tests.findOne({finalTestCourseId:course.id});
    }else{
      test={id:crypto.randomUUID(),title:course.title+' — Yakuniy imtihon',courseId:course.id,courseTitle:course.title,finalTestCourseId:course.id,questions,passPercent:80,active:true,created:Date.now(),generatedBy:'gemini_final',version:1};
      try{await tests.insertOne(test);}catch(e){if(e.code===11000)test=await tests.findOne({finalTestCourseId:course.id});else throw e;}
    }
  }
  res.json({id:test.id,title:test.title,courseId:course.id,courseTitle:course.title,questions:(test.questions||[]).map(q=>({id:q.id,text:q.text,options:q.options}))});
}));

// Testlar: foydalanuvchilar faqat faol testlarni ko‘radi.
app.get('/api/tests', auth, wrap(async (req, res) => {
  const rows = await tests.find({ active: true, lessonId: { $exists: false } }, { projection: { _id: 0, questions: 0 } }).sort({ created: -1 }).toArray();
  res.json(rows);
}));
app.get('/api/tests/:id', auth, testRateLimit, wrap(async (req, res) => {
  const t = await tests.findOne({ id: req.params.id, active: true, deleted: { $ne: true } });
  if (!t) return res.status(404).json({ error: 'Test topilmadi.' });
  if (t.finalTestCourseId) {
    const course = await animes.findOne({ id: t.finalTestCourseId });
    const ids = (course?.episodes || []).map(e=>e.id);
    const done = await lessonProgress.countDocuments({ userId: req.user.id, courseId: t.finalTestCourseId, episodeId: { $in: ids }, passed: true });
    if (!ids.length || done !== ids.length) return res.status(403).json({ error: 'Yakuniy testdan oldin barcha mavzu testlaridan o‘ting.' });
  }
  // Mavzu testlari videoni ko‘rish foizidan qat’i nazar ochiq; har bir dars mustaqil.
  res.json({ id: t.id, title: t.title, courseId: t.courseId, courseTitle: t.courseTitle, lessonId: t.lessonId || null, questions: (t.questions || []).map(q => ({ id: q.id, text: q.text, options: q.options })) });
}));
app.post('/api/tests/:id/submit', auth, testRateLimit, wrap(async (req, res) => {
  const t = await tests.findOne({ id: req.params.id, active: true, deleted: { $ne: true } });
  if (!t) return res.status(404).json({ error: 'Test topilmadi.' });
  if (t.finalTestCourseId) {
    const course = await animes.findOne({ id: t.finalTestCourseId });
    const ids = (course?.episodes || []).map(e=>e.id);
    const done = await lessonProgress.countDocuments({ userId: req.user.id, courseId: t.finalTestCourseId, episodeId: { $in: ids }, passed: true });
    if (!ids.length || done !== ids.length) return res.status(403).json({ error: 'Yakuniy testdan oldin barcha mavzu testlaridan o‘ting.' });
  }
  const questions = Array.isArray(t.questions) ? t.questions : [];
  const answers = req.body.answers && typeof req.body.answers === 'object' && !Array.isArray(req.body.answers) ? req.body.answers : {};
  const total = questions.length;
  if (!total) return res.status(400).json({ error: 'Test savollari mavjud emas.' });

  // Dars testini topshirish uchun videoni oldindan ko‘rish shart emas.

  if(t.finalTestCourseId){
    const course=await animes.findOne({id:t.finalTestCourseId});
    const ids=(course?.episodes||[]).map(e=>e.id);
    const done=await lessonProgress.countDocuments({userId:req.user.id,courseId:t.finalTestCourseId,episodeId:{$in:ids},passed:true});
    if(!ids.length||done!==ids.length)return res.status(403).json({error:'Yakuniy test uchun barcha mavzu testlaridan o‘tish shart.'});
  }
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const attemptNo = await testAttempts.countDocuments({ userId: req.user.id, testId: t.id, day });
  if (attemptNo >= 5) return res.status(429).json({ error: 'Bu test uchun bugungi 5 ta urinishdan foydalandingiz. Ertaga qayta urinib ko‘ring.' });
  try {
    await testAttempts.insertOne({ id: crypto.randomUUID(), userId: req.user.id, testId: t.id, day, attemptNo: attemptNo + 1, created: new Date() });
  } catch (e) {
    if (e.code === 11000) return res.status(429).json({ error: 'Test urinish limiti tugadi. Birozdan keyin qayta urinib ko‘ring.' });
    throw e;
  }

  let correct = 0;
  for (const q of questions) {
    const answer = answers[q.id];
    const validAnswer = Number.isInteger(answer) || (typeof answer === 'string' && /^(0|1|2|3)$/.test(answer));
    if (validAnswer && Number(answer) === Number(q.correct)) correct++;
  }
  const percent = Math.round(correct / total * 100);
  const required = (t.lessonCourseId || t.finalTestCourseId) ? 80 : (t.passPercent || 70);
  const passed = percent >= required;
  const now = Date.now();
  await users.updateOne({ id: req.user.id }, { $push: { testResults: { $each: [{ testId: t.id, percent, passed, at: now }], $slice: -50 } } });

  let xpEarned = 0;
  if (passed) {
    const award = await users.updateOne(
      { id: req.user.id, xpAwards: { $ne: 'test:' + t.id } },
      { $inc: { xp: 30 }, $addToSet: { xpAwards: 'test:' + t.id } }
    );
    if (award.modifiedCount) xpEarned = 30;
  }
  let courseCompleted = false;
  if (t.lessonCourseId && t.lessonId) {
    await lessonProgress.updateOne(
      { userId: req.user.id, courseId: t.lessonCourseId, episodeId: t.lessonId },
      { $set: { passed, lastPercent: percent, testedAt: now }, $setOnInsert: { watchedSeconds: 0, created: now } },
      { upsert: true }
    );
    const course = await animes.findOne({ id: t.lessonCourseId });
    const lessonIds = (course?.episodes || []).map(e => e.id);
    const passedCount = await lessonProgress.countDocuments({ userId: req.user.id, courseId: t.lessonCourseId, episodeId: { $in: lessonIds }, passed: true });
    courseCompleted = lessonIds.length > 0 && passedCount === lessonIds.length;
  }
  if(t.finalTestCourseId && passed) courseCompleted=true;
  res.json({ correct, total, percent, passed, xpEarned, testId: t.id, courseId: t.finalTestCourseId || t.courseId, courseTitle: t.courseTitle, required, courseCompleted, finalTest: !!t.finalTestCourseId, attemptsLeft: Math.max(0, 5 - attemptNo - 1) });
}));
app.get('/api/admin/tests', auth, mainAdminOnly, wrap(async (req, res) => {
  res.json(await tests.find({}, { projection: { _id: 0 } }).sort({ created: -1 }).toArray());
}));
app.post('/api/admin/tests', auth, mainAdminOnly, wrap(async (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 100);
  const courseId = String(req.body.courseId || '');
  const course = await animes.findOne({ id: courseId });
  const questions = Array.isArray(req.body.questions) ? req.body.questions.slice(0, 50) : [];
  if (!title || !course || !questions.length) return res.status(400).json({ error: 'Test nomi, kurs va savollarni kiriting.' });
  const clean = questions.map(q => ({ id: crypto.randomUUID(), text: String(q.text || '').trim().slice(0, 500), options: (q.options || []).slice(0, 6).map(x => String(x).slice(0, 200)), correct: Number(q.correct) }));
  if (clean.some(q => !q.text || q.options.length < 2 || !Number.isInteger(q.correct) || q.correct < 0 || q.correct >= q.options.length)) return res.status(400).json({ error: 'Savol yoki javob variantlarini tekshiring.' });
  const doc = { id: crypto.randomUUID(), title, courseId, courseTitle: course.title, questions: clean, passPercent: Math.max(50, Math.min(100, Number(req.body.passPercent) || 70)), active: req.body.active !== false, created: Date.now() };
  await tests.insertOne(doc); res.json({ ok: true, id: doc.id });
}));
app.put('/api/admin/tests/:id', auth, mainAdminOnly, wrap(async (req, res) => {
  const t = await tests.findOne({ id: req.params.id }); if (!t) return res.status(404).json({ error: 'Test topilmadi.' });
  const active = req.body.active !== false;
  const title = req.body.title === undefined ? t.title : String(req.body.title).trim().slice(0,100);
  const set = { title, active, passPercent: Math.max(50, Math.min(100, Number(req.body.passPercent) || t.passPercent || 70)) };
  if (Array.isArray(req.body.questions)) { const clean = req.body.questions.slice(0,50).map(q => ({ id: q.id || crypto.randomUUID(), text: String(q.text || '').trim().slice(0,500), options: (q.options || []).slice(0,6).map(x => String(x).slice(0,200)), correct: Number(q.correct) })); if (!clean.length || clean.some(q => !q.text || q.options.length < 2 || !Number.isInteger(q.correct) || q.correct < 0 || q.correct >= q.options.length)) return res.status(400).json({ error: 'Savol va javob variantlarini tekshiring.' }); set.questions = clean; }
  await tests.updateOne({ id: t.id }, { $set: set });
  res.json({ ok: true });
}));
app.delete('/api/admin/tests/:id', auth, mainAdminOnly, wrap(async (req, res) => {
  const t=await tests.findOne({id:req.params.id});
  if(!t)return res.status(404).json({error:'Test topilmadi.'});
  if((t.generatedBy==='gemini'||t.generatedBy==='gemini_final') && !t.deleted){
    await tests.updateOne({id:t.id},{$set:{active:false,deleted:true,deletedAt:Date.now(),retiredQuestions:(t.questions||[]).map(q=>q.text).slice(0,25)}});
  }else await tests.deleteOne({id:req.params.id});
  res.json({ok:true,regeneratedOnNextRequest:t.generatedBy==='gemini'||t.generatedBy==='gemini_final'});
}));
app.get('/api/certificates/verify/:id', wrap(async (req, res) => {
  const id = String(req.params.id || '').toUpperCase();
  if (!/^(?:SM[A-F0-9]{12}|SM-[A-F0-9]{12}|DK-[A-F0-9]{10})$/.test(id)) return res.status(400).json({ valid: false, error: 'Sertifikat raqami formati noto‘g‘ri.' });
  const cert = await certificates.findOne({ id }, { projection: { _id: 0, userId: 0 } });
  if (!cert) return res.status(404).json({ valid: false, error: 'Bunday sertifikat topilmadi.' });
  res.json({ valid: true, certificate: cert });
}));
app.get('/verify/:id', wrap(async (req, res) => {
  const id = String(req.params.id || '').toUpperCase();
  const cert = await certificates.findOne({ id }, { projection: { _id: 0, userId: 0, testId: 0 } });
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  if (!cert) return res.status(404).type('html').send(`<!doctype html><meta charset="utf-8"><title>Sertifikat tekshiruvi</title><h1>Sertifikat topilmadi</h1><p>${esc(id)}</p>`);
  res.type('html').send(`<!doctype html><html lang="uz"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sertifikat ${esc(cert.id)}</title><style>body{font:16px system-ui;background:#0b1220;color:#eef4ff;display:grid;place-items:center;min-height:100vh;margin:0}.card{max-width:620px;margin:24px;padding:32px;border:1px solid #45618b;border-radius:20px;background:#142139}h1{color:#79d6a7}.id{font:700 22px monospace;color:#8ec5ff}</style><main class="card"><h1>✓ Sertifikat haqiqiy</h1><p class="id">${esc(cert.id)}</p><h2>${esc(cert.fullName)}</h2><p>Kurs: <b>${esc(cert.courseTitle)}</b></p><p>Natija: ${esc(cert.percent)}%</p><p>Berilgan sana: ${esc(new Date(cert.created).toLocaleDateString('uz-UZ'))}</p><p>Created by Sobirov · Dasturlash Kursi</p></main></html>`);
}));

app.post('/api/certificates', auth, actionRateLimit, wrap(async (req, res) => {
  const user = await users.findOne({ id: req.user.id });
  if (!user) return res.status(404).json({ error: 'Foydalanuvchi topilmadi.' });
  const fullName = String(user.profileName || '').trim();
  if (!fullName || !/^[\p{L}\p{M} .\-\u0027\u2018\u2019\u02BB\u02BC]{2,80}$/u.test(fullName)) {
    return res.status(400).json({ error: 'Sertifikat uchun profilingizda haqiqiy ism-familiyangizni saqlang.' });
  }
  let testId = String(req.body.testId || '');
  let courseTitle = '';
  let percent = 100;
  if (req.body.courseId) {
    const course = await animes.findOne({ id: String(req.body.courseId) });
    if (!course) return res.status(404).json({ error: 'Kurs topilmadi.' });
    const ids = (course.episodes || []).map(e => e.id);
    if (!ids.length) return res.status(400).json({ error: 'Kursda yakunlanadigan darslar mavjud emas.' });
    const done = await lessonProgress.countDocuments({ userId: user.id, courseId: course.id, episodeId: { $in: ids }, passed: true });
    if (done !== ids.length) return res.status(403).json({ error: 'Sertifikat olish uchun kursdagi barcha mavzu testlaridan o‘ting.' });
    const finalTest=await tests.findOne({finalTestCourseId:course.id,active:true,deleted:{$ne:true}});
    const finalAttempt=finalTest&&(user.testResults||[]).filter(x=>x.testId===finalTest.id&&x.passed&&x.percent>=(finalTest.passPercent||80)).sort((a,b)=>b.at-a.at)[0];
    if(!finalTest||!finalAttempt)return res.status(403).json({error:'Sertifikat uchun AI yakuniy testidan ham muvaffaqiyatli o‘tishingiz kerak.'});
    testId='course:'+course.id+':final:'+finalTest.id;
    courseTitle=course.title;
    percent=finalAttempt.percent;
  } else {
    const t = await tests.findOne({ id: testId, active: true, lessonId: { $exists: false } });
    const attempt = (user.testResults || []).filter(x => x.testId === testId && x.passed && x.percent >= (t?.passPercent || 70)).sort((a,b) => b.at - a.at)[0];
    if (!t || !attempt) return res.status(400).json({ error: 'Sertifikat uchun testdan muvaffaqiyatli o‘tgan bo‘lishingiz kerak.' });
    courseTitle = t.courseTitle || 'Dasturlash kursi';
    percent = attempt.percent;
  }
  const existing = await certificates.findOne({ userId: user.id, testId });
  if (existing) return res.json({ ...existing, _id: undefined, userId: undefined });
  const certId = 'SM' + crypto.randomBytes(6).toString('hex').toUpperCase();
  const publicBase = String(process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const cert = {
    id: certId, userId: user.id, testId, fullName, courseTitle,
    issuer: 'Sobirov Muhammadumar', percent,
    created: Date.now(), verified: true,
    verifyUrl: `${publicBase}/verify/${certId}`
  };
  try { await certificates.insertOne(cert); }
  catch (e) {
    if (e.code === 11000) {
      const duplicate = await certificates.findOne({ userId: user.id, testId });
      if (duplicate) return res.json({ ...duplicate, _id: undefined, userId: undefined });
    }
    throw e;
  }
  // Eski frontend va eksportlar bilan moslik uchun nusxa; rasmiy manba certificates kolleksiyasi.
  await users.updateOne({ id: user.id }, { $addToSet: { certificates: { id: cert.id, fullName: cert.fullName, courseTitle: cert.courseTitle, issuer: cert.issuer, percent: cert.percent, created: cert.created } } });
  const { userId, testId: ignored, ...publicCert } = cert;
  res.json(publicCert);
}));
app.put('/api/anime/:id', auth, mainAdminOnly, wrap(async (req, res) => {
  const b = req.body;
  const set = {
    title: String(b.title || '').trim().slice(0, 120),
    description: String(b.description || '').trim().slice(0, 2000),
    genre: String(b.genre || '').trim().slice(0, 80),
    year: parseInt(b.year) || null,
    poster: String(b.poster || '').trim(),
    video: String(b.video || '').trim(),
  };
  set.videoPro = false;
  if (!set.title) return res.status(400).json({ error: 'Nomini kiriting' });
  if (set.poster && !isUrl(set.poster)) return res.status(400).json({ error: 'Poster havolasi http(s) bilan boshlanishi kerak' });
  if (set.video && !isVideoRef(set.video)) return res.status(400).json({ error: 'YouTube video havolasini tekshiring' });
  const existing = await animes.findOne({ id: req.params.id });
  if (!existing) return res.status(404).json({ error: 'Kurs topilmadi' });
  const eps = existing.episodes || [];
  if (set.video) {
    if (eps.length) {
      eps[0].video = set.video;
      eps[0].pro = !!b.videoPro;
      if (!eps[0].title) eps[0].title = '1-qism';
      if (eps[0].order == null) eps[0].order = 1;
    } else {
      eps.push({ id: crypto.randomUUID(), title: '1-qism', video: set.video, order: 1, pro: !!b.videoPro, durationSeconds: 0, views: 0 });
    }
  } else if (eps.length && eps[0].title === '1-qism') {
    eps.shift();
  }
  set.episodes = eps;
  await animes.updateOne({ id: req.params.id }, { $set: set });
  res.json({ ok: true });
}));

// Admin panel
app.get('/api/admin/stats', auth, staffOnly, wrap(async (req, res) => {
  const [u, a, c] = await Promise.all([users.countDocuments(), animes.countDocuments(), comments.countDocuments()]);
  const pro = await users.countDocuments({ proUntil: { $gt: Date.now() } });
  const all = await animes.find({}, { projection: { _id: 0 } }).toArray();
  const rx = {};
  for (const r of await reactions.find({}).toArray()) { const k = r.animeId + ':' + r.ep; (rx[k] = rx[k] || { l: 0, d: 0 })[r.v > 0 ? 'l' : 'd']++; }
  const views = all.reduce((n, x) => n + (x.views || 0), 0);
  const courses = all.sort((x, y) => (y.views || 0) - (x.views || 0)).map(x => ({ id: x.id, title: x.title, views: x.views || 0,
    lessons: (x.episodes || []).map(e => { const r = rx[x.id + ':' + e.id] || {}; return { title: e.title, views: e.views || 0, pro: !!e.pro, likes: r.l || 0, dislikes: r.d || 0 }; }) }));
  res.json({ users: u, anime: a, comments: c, views, pro, courses });
}));
app.get('/api/admin/users', auth, mainAdminOnly, wrap(async (req, res) => {
  const list = await users.find({}, { projection: { _id: 0 } }).sort({ created: -1 }).toArray();
  res.json(list.map(u => ({ id: u.id, username: u.username, role: u.role, adminLevel: u.adminLevel || null, created: u.created || null, favs: (u.favs || []).length, owner: u.lower === ADMIN_USER.toLowerCase(), proUntil: u.proUntil || null, telegramChatId: u.telegramChatId || null, telegramUserId: u.telegramUserId || u.telegramChatId || null, telegramUsername: u.telegramUsername || null, telegramFirstName: u.telegramFirstName || null })));
}));
app.post('/api/admin/users', auth, ownerOnly, wrap(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: "Login 3-20 ta harf, raqam yoki _ bo'lishi kerak" });
  if (!isCleanLogin(username)) return res.status(400).json({ error: 'Bu login odob-axloq qoidalariga mos emas. Boshqa login tanlang.' });
  if (password.length < 8) return res.status(400).json({ error: "Admin paroli kamida 8 ta belgi bo'lsin" });
  try {
    await users.insertOne({ id: crypto.randomUUID(), username, lower: username.toLowerCase(),
      hash: bcrypt.hashSync(password, 10), role: 'admin', adminLevel: 'ordinary', created: Date.now() });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ error: 'Bu login band' });
    throw e;
  }
  res.json({ ok: true });
}));
app.post('/api/admin/users/:id/role', auth, ownerOnly, wrap(async (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: "O'zingizning huquqingizni o'zgartira olmaysiz" });
  const target = await users.findOne({ id: req.params.id });
  if (!target) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
  if (target.lower === ADMIN_USER.toLowerCase()) return res.status(403).json({ error: 'Bosh adminning huquqini o‘zgartirib bo‘lmaydi' });
  if (req.body.role === 'admin') {
    const adminLevel = req.body.adminLevel === 'main' ? 'main' : 'ordinary';
    await users.updateOne({ id: req.params.id }, { $set: { role: 'admin', adminLevel } });
  } else {
    await users.updateOne({ id: req.params.id }, { $set: { role: 'user' }, $unset: { adminLevel: '' } });
  }
  res.json({ ok: true });
}));
app.delete('/api/admin/users/:id', auth, mainAdminOnly, wrap(async (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: "O'zingizni o'chira olmaysiz" });
  const target = await users.findOne({ id: req.params.id });
  if (!target) return res.json({ ok: true });
  if (target.lower === ADMIN_USER.toLowerCase()) return res.status(403).json({ error: "Bosh adminni o'chirib bo'lmaydi" });
  if (target.role === 'admin' && !req.user.owner) return res.status(403).json({ error: "Adminlarni faqat bosh admin o'chira oladi" });
  await users.deleteOne({ id: req.params.id });
  await comments.deleteMany({ userId: req.params.id });
  res.json({ ok: true });
}));
app.get('/api/admin/comments', auth, mainAdminOnly, wrap(async (req, res) => {
  const cs = await comments.find({}, { projection: { _id: 0 } }).sort({ created: -1 }).limit(100).toArray();
  const titles = Object.fromEntries((await animes.find({}, { projection: { _id: 0, id: 1, title: 1 } }).toArray()).map(a => [a.id, a.title]));
  res.json(cs.map(c => ({ ...c, anime: titles[c.animeId] || '(o\'chirilgan)' })));
}));

// Janrlar
app.get('/api/genres', auth, wrap(async (req, res) => {
  res.json(await genres.find({}, { projection: { _id: 0, lower: 0 } }).sort({ name: 1 }).toArray());
}));
app.post('/api/genres', auth, mainAdminOnly, wrap(async (req, res) => {
  const name = String(req.body.name || '').replace(/,/g, ' ').trim().slice(0, 30);
  if (!name) return res.status(400).json({ error: 'Janr nomini kiriting' });
  try { await genres.insertOne({ id: crypto.randomUUID(), name, lower: name.toLowerCase() }); }
  catch (e) { if (e.code === 11000) return res.status(409).json({ error: 'Bu janr allaqachon bor' }); throw e; }
  res.json({ ok: true });
}));
app.delete('/api/genres/:id', auth, mainAdminOnly, wrap(async (req, res) => {
  await genres.deleteOne({ id: req.params.id });
  res.json({ ok: true });
}));

// Yoqdi / yoqmadi
app.get('/api/anime/:id/reactions', auth, wrap(async (req, res) => {
  const out = {};
  for (const r of await reactions.find({ animeId: req.params.id }).toArray()) {
    const o = out[r.ep] || (out[r.ep] = { like: 0, dislike: 0, mine: 0 });
    if (r.v > 0) o.like++; else o.dislike++;
    if (r.userId === req.user.id) o.mine = r.v;
  }
  res.json(out);
}));
app.post('/api/anime/:id/react', auth, actionRateLimit, wrap(async (req, res) => {
  const v = Math.sign(Number(req.body.v)) || 0;
  const f = { animeId: req.params.id, ep: String(req.body.ep || 'main'), userId: req.user.id };
  if (v === 0) await reactions.deleteOne(f); else await reactions.updateOne(f, { $set: { v } }, { upsert: true });
  res.json({ ok: true });
}));

// Bildirishnomalar
app.get('/api/notifications', auth, wrap(async (req, res) => {
  const u = await users.findOne({ id: req.user.id });
  const seen = u.notifSeen || 0;
  const items = await notifs.find({ $or: [{ to: null }, { to: req.user.id }], created: { $gte: u.created || 0 } }, { projection: { _id: 0 } })
    .sort({ created: -1 }).limit(30).toArray();
  res.json({ items: items.map(n => ({ ...n, unread: n.created > seen })), unread: items.filter(n => n.created > seen).length });
}));
app.post('/api/notifications/seen', auth, wrap(async (req, res) => {
  await users.updateOne({ id: req.user.id }, { $set: { notifSeen: Date.now() } });
  res.json({ ok: true });
}));

// O'quvchilar reytingi, hamjamiyat va o'quv yo'l xaritasi
app.get('/api/leaderboard', auth, wrap(async (req, res) => {
  const rows = await users.find({}, { projection: { _id: 0, username: 1, profileName: 1, xp: 1, badge: 1 } }).sort({ xp: -1, username: 1 }).limit(50).toArray();
  res.json(rows.map((u, i) => ({ rank: i + 1, username: u.username, name: u.profileName || u.username, xp: u.xp || 0, badge: u.badge || 'none' })));
}));
app.get('/api/community', auth, wrap(async (req, res) => {
  const rows = await community.find({}, { projection: { _id: 0 } }).sort({ created: -1 }).limit(60).toArray();
  res.json(rows);
}));
app.post('/api/community', auth, commentRateLimit, wrap(async (req, res) => {
  const body = String(req.body.text || '').trim().slice(0, 1200);
  if (body.length < 3) return res.status(400).json({ error: 'Xabar kamida 3 ta belgidan iborat bo‘lsin.' });
  const post = { id: crypto.randomUUID(), userId: req.user.id, username: req.user.username, name: String((await users.findOne({ id: req.user.id }))?.profileName || req.user.username), text: body, created: Date.now() };
  await community.insertOne(post);
  res.json({ ok: true, post: { ...post, _id: undefined } });
}));
app.delete('/api/community/:id', auth, wrap(async (req, res) => {
  const p = await community.findOne({ id: req.params.id });
  if (!p) return res.json({ ok: true });
  if (p.userId !== req.user.id && !req.user.owner && req.user.role !== 'admin') return res.status(403).json({ error: 'Bu xabarni o‘chirishga ruxsat yo‘q.' });
  await community.deleteOne({ id: p.id }); res.json({ ok: true });
}));
app.get('/api/roadmap', auth, wrap(async (req, res) => {
  const courses = await animes.find({}, { projection: { _id: 0, id: 1, title: 1, genre: 1, description: 1, episodes: 1 } }).sort({ created: 1 }).toArray();
  const done = new Set((await lessonProgress.find({ userId: req.user.id, passed: true }).toArray()).map(p => p.courseId + ':' + p.episodeId));
  res.json(courses.map((c, i) => ({ id: c.id, title: c.title, genre: c.genre || '', description: c.description || '', order: i + 1, lessons: (c.episodes || []).map(e => ({ id: e.id, title: e.title, done: done.has(c.id + ':' + e.id) })) })));
}));


// Gemini AI: kundalik topshiriq, kod tahlili va foydalanuvchi tarixi.
async function geminiInteraction(input, previousInteractionId = null, maxOutputTokens = 2200) {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) throw new Error('Gemini AI sozlanmagan: Render → Environment bo‘limiga GEMINI_API_KEY kiriting.');

  // Asosiy model band bo‘lsa, avtomatik ravishda barqaror zaxira modellarga o‘tadi.
  const primaryModel = String(process.env.GEMINI_MODEL || 'gemini-3.8-flash').trim();
  const fallbackModels = String(process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.7-flash,gemini-3.6-flash,gemini-3.5-flash-lite')
    .split(',').map(x => x.trim()).filter(Boolean);
  const models = [...new Set([primaryModel, ...fallbackModels])];
  const bodyBase = {
    input,
    generation_config: {
      max_output_tokens: Math.max(512, Math.min(8192, Number(maxOutputTokens) || 2200)),
      thinking_level: 'low'
    }
  };
  if (previousInteractionId && /^v[0-9]_[A-Za-z0-9_-]+$/.test(String(previousInteractionId))) {
    bodyBase.previous_interaction_id = String(previousInteractionId);
  }

  let lastMessage = '';
  let lastStatus = 0;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const body = { ...bodyBase, model };
    // Birinchi urinish muvaffaqiyatsiz bo‘lsa, vaqtinchalik server bandligida bitta qisqa qayta urinish.
    for (let attempt = 0; attempt < 2; attempt++) {
      let response;
      try {
        response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, 'Api-Revision': '2026-05-20' },
          signal: AbortSignal.timeout(45000),
          body: JSON.stringify(body)
        });
      } catch (e) {
        if (e.name === 'TimeoutError' || e.name === 'AbortError') {
          lastMessage = 'Gemini AI javobi 45 soniyada kelmadi.';
          lastStatus = 504;
        } else {
          throw new Error('Gemini AI serveriga ulanib bo‘lmadi. Render serverining internet ulanishini tekshiring.');
        }
        break;
      }

      const data = await response.json().catch(() => ({}));
      if (response.ok) {
        const outputText = String(data.output_text || (data.steps || [])
          .filter(x => x.type === 'model_output').flatMap(x => x.content || [])
          .filter(x => x.type === 'text').map(x => x.text || '').join('\n') || '').trim();
        if (!outputText) throw new Error('Gemini AI bo‘sh javob qaytardi.');
        return { text: outputText, id: String(data.id || ''), model };
      }

      lastStatus = response.status;
      lastMessage = data.error?.message || `Gemini API xatosi (${response.status}).`;
      // Faqat vaqtinchalik bandlik/server xatolarida boshqa modelga o‘tamiz.
      const temporary = [408, 429, 500, 502, 503, 504].includes(response.status);
      if (!temporary) throw new Error(lastMessage);
      if (attempt === 0 && [429, 500, 502, 503, 504].includes(response.status)) {
        await new Promise(resolve => setTimeout(resolve, 900));
        continue;
      }
      break;
    }
  }

  if (lastStatus === 429 || lastStatus === 503 || lastStatus === 504 || lastStatus === 500 || lastStatus === 502) {
    throw new Error('Gemini modellari hozir juda band. Bir necha daqiqadan keyin qayta urinib ko‘ring. Oxirgi xabar: ' + lastMessage);
  }
  throw new Error(lastMessage || 'Gemini AI bilan bog‘lanib bo‘lmadi.');
}
async function geminiText(prompt, maxOutputTokens = 1800) {
  const result = await geminiInteraction([{ type: 'text', text: String(prompt) }], null, maxOutputTokens);
  return result.text;
}

app.get('/api/ai/history', auth, wrap(async (req, res) => {
  const rows = await aiHistory.find({ userId: req.user.id }, { projection: { _id: 0, userId: 0 } }).sort({ created: -1 }).limit(30).toArray();
  res.json(rows);
}));
app.post('/api/ai/daily-task', auth, testRateLimit, aiWrap(async (req, res) => {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const existing = await aiHistory.findOne({ userId: req.user.id, type: 'daily_task', day });
  if (existing) return res.json({ id: existing.id, day, task: existing.task, completed: !!existing.completed, evaluation: existing.evaluation || null, cached: true });
  const user = await users.findOne({ id: req.user.id });
  const prompt = `O‘zbek tilida dasturlashni o‘rganuvchi uchun bitta kundalik amaliy topshiriq tuz.
Foydalanuvchi profili: ${user?.profileName || user?.username || 'O‘quvchi'}.
Qisqa, bajariladigan va tushunarli bo‘lsin. Faqat JSON: {"title":"...","description":"...","language":"JavaScript","starterCode":"...","criteria":["...","..."]}`;
  const raw = await geminiText(prompt, 1200);
  let task;
  try { task = JSON.parse(raw.replace(/^```(?:json)?/i,'').replace(/```$/,'').trim()); }
  catch { throw new Error('AI topshiriq formatini tekshirib bo‘lmadi. Qayta urinib ko‘ring.'); }
  if (!task.title || !task.description) throw new Error('AI topshiriq ma’lumoti to‘liq emas.');
  const doc = { id: crypto.randomUUID(), userId: req.user.id, type: 'daily_task', day, task, created: Date.now() };
  try { await aiHistory.insertOne(doc); }
  catch (e) {
    if (e.code === 11000) {
      const concurrent = await aiHistory.findOne({ userId: req.user.id, type: 'daily_task', day });
      if (concurrent) return res.json({ id: concurrent.id, day, task: concurrent.task, cached: true });
    }
    throw e;
  }
  res.json({ id: doc.id, day, task, completed: false, cached: false });
}));
app.post('/api/ai/daily-task/submit', auth, testRateLimit, aiWrap(async (req, res) => {
  const id = String(req.body.id || '');
  const answer = String(req.body.answer || '').slice(0,12000);
  if (!id || answer.trim().length < 10) return res.status(400).json({ error: 'Topshiriq javobini to‘liq yuboring.' });
  const task = await aiHistory.findOne({ id, userId: req.user.id, type: 'daily_task' });
  if (!task) return res.status(404).json({ error: 'Bugungi topshiriq topilmadi.' });
  if (task.completed) {
    const recoveredAward = await users.updateOne({ id: req.user.id, aiDailyAwards: { $ne: task.day } }, { $inc: { xp: 20 }, $addToSet: { aiDailyAwards: task.day } });
    return res.json({ completed: true, evaluation: task.evaluation, xpEarned: recoveredAward.modifiedCount ? 20 : 0 });
  }
  const evaluationText = await geminiText(`Quyidagi dasturlash topshirig‘ini bahola. Foydalanuvchi yechimi talabga mos, ishlashga yaroqli va mazmunan to‘g‘rimi? Faqat JSON qaytar: {"passed":true/false,"score":0-100,"feedback":"o‘zbekcha izoh"}.
TOPSHIRIQ: ${JSON.stringify(task.task)}
YECHIM:
${answer}`, 1000);
  let evaluation;
  try { evaluation = JSON.parse(evaluationText.replace(/^```(?:json)?/i,'').replace(/```$/,'').trim()); }
  catch { throw new Error('AI tekshiruv natijasini o‘qib bo‘lmadi. Qayta urinib ko‘ring.'); }
  const passed = evaluation.passed === true && Number(evaluation.score) >= 70;
  await aiHistory.updateOne({ id, userId: req.user.id, completed: { $ne: true } }, { $set: { completed: passed, evaluation: { passed, score: Number(evaluation.score) || 0, feedback: String(evaluation.feedback || '').slice(0,1200) }, submittedAt: Date.now() } });
  let xpEarned = 0;
  if (passed) {
    const award = await users.updateOne({ id: req.user.id, aiDailyAwards: { $ne: task.day } }, { $inc: { xp: 20 }, $addToSet: { aiDailyAwards: task.day } });
    if (award.modifiedCount) xpEarned = 20;
  }
  res.json({ completed: passed, evaluation, xpEarned });
}));

app.post('/api/ai/chat', auth, testRateLimit, aiWrap(async (req, res) => {
  const message = String(req.body.message || '').trim().slice(0, 12000);
  const attachment = req.body.attachment && typeof req.body.attachment === 'object' ? req.body.attachment : null;
  if (!message && !attachment) return res.status(400).json({ error: 'Savolingizni yozing yoki rasm/kod biriktiring.' });
  const input = [{ type: 'text', text: `Sen Dasturlash Kursi platformasidagi o‘zbek tilida javob beradigan shaxsiy dasturlash ustozisan. Faqat chat vazifasini bajar: savollarga javob ber, kod yoz, kodni batafsil tahlil qil, xatolarni tushuntir va foydalanuvchi yuborgan rasm yoki ekran tasviridagi matn/kodni ko‘rib izohla. Kodni hech qachon bajarilgan deb da'vo qilma. Javoblaring tushunarli, aniq, kerak bo‘lsa bosqichma-bosqich va kod bloklari bilan bo‘lsin. Foydalanuvchi savoli: ${message || 'Biriktirilgan materialni tahlil qil.'}` }];
  let attachmentName = '';
  if (attachment) {
    const mimeType = String(attachment.mimeType || '').toLowerCase();
    const data = String(attachment.data || '').replace(/^data:[^,]+,/, '');
    if (!['image/jpeg','image/png','image/webp','image/gif'].includes(mimeType) || !/^[-A-Za-z0-9+/=]+$/.test(data) || data.length > 6_500_000) return res.status(400).json({ error: 'Rasm formati yoki hajmi noto‘g‘ri. 5 MB gacha JPG, PNG yoki WEBP yuboring.' });
    input.push({ type: 'image', mime_type: mimeType, data });
    attachmentName = mimeType.split('/')[1].toUpperCase() + ' rasm';
  }
  const previous = String(req.body.previousInteractionId || '');
  const last = req.body.newConversation === true ? null : previous ? await aiHistory.findOne({ userId: req.user.id, type: 'chat', interactionId: previous }) : await aiHistory.find({ userId: req.user.id, type: 'chat', interactionId: { $exists: true } }).sort({ created: -1 }).limit(1).next();
  const previousId = last?.interactionId || null;
  const result = await geminiInteraction(input, previousId, 3000);
  const doc = { id: crypto.randomUUID(), userId: req.user.id, type: 'chat', message: message || '[Rasm/ekran tahlili]', answer: result.text, interactionId: result.id, attachmentName, created: Date.now() };
  await aiHistory.insertOne(doc);
  res.json({ id: doc.id, answer: result.text, interactionId: result.id });
}));

app.post('/api/ai/code-review', auth, testRateLimit, aiWrap(async (req, res) => {
  const language = String(req.body.language || 'JavaScript').slice(0,40);
  const code = String(req.body.code || '').slice(0,12000);
  if (!code.trim()) return res.status(400).json({ error: 'Tekshirish uchun kod kiriting.' });
  const review = await geminiText(`Sen tajribali dasturlash ustozisan. Quyidagi ${language} kodni o‘zbek tilida tahlil qil: xatolar, xavfsizlik muammolari, ishlash sifati va aniq yaxshilash tavsiyalari. Kodni o‘zingcha bajarilgan deb ko‘rsatma. Kod:\n${code}`, 2200);
  const doc = { id: crypto.randomUUID(), userId: req.user.id, type: 'code_review', language, code, review, created: Date.now() };
  await aiHistory.insertOne(doc);
  res.json({ id: doc.id, review });
}));

// Pro obuna (faqat bosh admin beradi) va promo kodlar
const DAY = 86400000;
app.post('/api/admin/users/:id/pro', auth, mainAdminOnly, wrap(async (req, res) => {
  const days = Math.max(0, Math.min(3650, parseInt(req.body.days) || 0));
  const u = await users.findOne({ id: req.params.id });
  if (!u) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
  const until = days ? Math.max(Date.now(), u.proUntil || 0) + days * DAY : null;
  await users.updateOne({ id: u.id }, { $set: { proUntil: until } });
  await notify(days ? 'Sizga Pro obuna berildi: ' + new Date(until).toISOString().slice(0, 10) + ' gacha' : 'Pro obunangiz bekor qilindi', u.id);
  res.json({ ok: true });
}));
app.get('/api/admin/promos', auth, mainAdminOnly, wrap(async (req, res) => {
  res.json(await promos.find({}, { projection: { _id: 0, usedBy: 0 } }).sort({ created: -1 }).toArray());
}));
app.post('/api/admin/promos', auth, mainAdminOnly, wrap(async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 30)
    || crypto.randomBytes(4).toString('hex').toUpperCase();
  const days = Math.max(1, Math.min(3650, parseInt(req.body.days) || 30));
  const maxUses = Math.max(1, Math.min(100000, parseInt(req.body.maxUses) || 1));
  try { await promos.insertOne({ id: crypto.randomUUID(), code, days, maxUses, used: 0, usedBy: [], created: Date.now() }); }
  catch (e) { if (e.code === 11000) return res.status(409).json({ error: 'Bu promo kod allaqachon bor' }); throw e; }
  res.json({ ok: true, code });
}));
app.delete('/api/admin/promos/:id', auth, mainAdminOnly, wrap(async (req, res) => {
  await promos.deleteOne({ id: req.params.id });
  res.json({ ok: true });
}));
app.post('/api/promo/redeem', auth, actionRateLimit, wrap(async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const p = await promos.findOneAndUpdate(
    { code, usedBy: { $ne: req.user.id }, $expr: { $lt: ['$used', '$maxUses'] } },
    { $inc: { used: 1 }, $push: { usedBy: req.user.id } });
  if (!p) return res.status(400).json({ error: "Promo kod noto'g'ri, ishlatilgan yoki tugagan" });
  const u = await users.findOne({ id: req.user.id });
  const until = Math.max(Date.now(), u.proUntil || 0) + p.days * DAY;
  await users.updateOne({ id: u.id }, { $set: { proUntil: until } });
  res.json({ ok: true, proUntil: until, days: p.days });
}));

// Hamma foydalanuvchiga xabar yuborish (admin va bosh admin)
app.post('/api/notifications', auth, mainAdminOnly, wrap(async (req, res) => {
  const text = String(req.body.text || '').trim().slice(0, 300);
  if (!text) return res.status(400).json({ error: 'Xabar matnini yozing' });
  await notifs.insertOne({ id: crypto.randomUUID(), text, to: null, by: req.user.username, created: Date.now() });
  res.json({ ok: true });
}));
app.delete('/api/notifications/:id', auth, mainAdminOnly, wrap(async (req, res) => {
  const n = await notifs.findOne({ id: req.params.id });
  if (!n) return res.json({ ok: true });
  if (!req.user.owner && n.by !== req.user.username) return res.status(403).json({ error: "Faqat o'zingiz yuborgan xabarni o'chira olasiz" });
  await notifs.deleteOne({ id: n.id });
  res.json({ ok: true });
}));

// Pro tariflar (bosh admin qo'shadi)
app.get('/api/plans', auth, wrap(async (req, res) => {
  res.json(await tariffs.find({}, { projection: { _id: 0 } }).sort({ days: 1 }).toArray());
}));
app.post('/api/admin/plans', auth, mainAdminOnly, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 40);
  const price = String(req.body.price || '').trim().slice(0, 40);
  const days = Math.min(3650, parseInt(req.body.days) || 0);
  if (!name || !price || days < 1) return res.status(400).json({ error: 'Tarif nomi, narxi va muddatini (kun) kiriting' });
  await tariffs.insertOne({ id: crypto.randomUUID(), name, price, days, desc: String(req.body.desc || '').trim().slice(0, 200), created: Date.now() });
  res.json({ ok: true });
}));
app.delete('/api/admin/plans/:id', auth, mainAdminOnly, wrap(async (req, res) => {
  await tariffs.deleteOne({ id: req.params.id });
  res.json({ ok: true });
}));

// To'lov so'rovlari bot orqali ko'rib chiqiladi; promo kod faqat admin tasdiqlagach beriladi.


app.post('/api/admin/backup', auth, ownerOnly, actionRateLimit, wrap(async (req, res) => {
  const backupUri = process.env.BACKUP_MONGODB_URI;
  if (!backupUri) return res.status(503).json({ error: 'Zaxira nusxa uchun BACKUP_MONGODB_URI Render Environment bo‘limiga kiritilishi kerak.' });
  const backupClient = new MongoClient(backupUri);
  const backupId = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    await backupClient.connect();
    const target = backupClient.db('animexona_backup');
    const names = (await database.listCollections({}, { nameOnly: true }).toArray()).map(x => x.name);
    let total = 0;
    for (const name of names) {
      const source = database.collection(name);
      const destination = target.collection('snapshot_' + name);
      await destination.deleteMany({ backupId });
      const cursor = source.find({}).batchSize(250);
      let batch = [];
      for await (const doc of cursor) {
        batch.push({ backupId, document: doc });
        if (batch.length >= 250) {
          await destination.insertMany(batch, { ordered: false });
          total += batch.length; batch = [];
        }
      }
      if (batch.length) { await destination.insertMany(batch, { ordered: false }); total += batch.length; }
    }
    await target.collection('backupRuns').insertOne({ backupId, created: Date.now(), collections: names, documents: total, by: req.user.id });
    const oldRuns = await target.collection('backupRuns').find({}).sort({ created: -1 }).skip(7).toArray();
    for (const old of oldRuns) {
      for (const name of old.collections || []) await target.collection('snapshot_' + name).deleteMany({ backupId: old.backupId });
      await target.collection('backupRuns').deleteOne({ backupId: old.backupId });
    }
    res.json({ ok: true, backupId, collections: names.length, documents: total });
  } finally {
    await backupClient.close().catch(() => {});
  }
}));

// Telegram bot: uch darajali admin, Pro to'lovlari va anonim murojaatlar.
let telegramOffset = 0;
let telegramPolling = false;
let telegramWebhookActive = false;
// Adminlar botga odatiy foydalanuvchi sifatida kiradi; /adminpanel bilan admin rejimini yoqadi.
// Bu holat xotirada saqlanadi va server qayta ishga tushganda xavfsizlik uchun o'chadi.
const adminPanelChats = new Set();
const USER_MENU = { keyboard: [[{ text: '💎 Pro obuna olish' }], [{ text: '📩 Adminga murojaat' }, { text: '❓ Yordam' }]], resize_keyboard: true };
const OWNER_MENU = { keyboard: [[{ text: '📊 Statistika' }, { text: '👥 Foydalanuvchilar' }], [{ text: '💳 To‘lov sozlamalari' }, { text: '💎 Tariflar' }], [{ text: '📢 E’lon yuborish' }, { text: '🛡 Adminlar' }], [{ text: '🚫 Bloklash' }], [{ text: '💎 Pro obuna olish' }, { text: '📩 Adminga murojaat' }]], resize_keyboard: true };
const MAIN_MENU = { keyboard: [[{ text: '📊 Statistika' }, { text: '👥 Foydalanuvchilar' }], [{ text: '💳 To‘lov sozlamalari' }, { text: '💎 Tariflar' }], [{ text: '📢 E’lon yuborish' }], [{ text: '💎 Pro obuna olish' }, { text: '📩 Adminga murojaat' }]], resize_keyboard: true };
const ORDINARY_MENU = { keyboard: [[{ text: '📊 Statistika' }], [{ text: '💎 Pro obuna olish' }, { text: '📩 Adminga murojaat' }], [{ text: '❓ Yordam' }]], resize_keyboard: true };
async function telegramApi(method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.ok) throw new Error(`Telegram ${method} xatosi: ${data.description || r.status}`);
  return data.result;
}
async function telegramSend(chatId, text, extra = {}) { return telegramApi('sendMessage', { chat_id: chatId, text, ...extra }); }

app.post('/api/telegram/webhook', wrap(async (req, res) => {
  if (!WEBHOOK_ENABLED) return res.status(503).json({ error: 'Telegram webhook sozlanmagan.' });
  const supplied = Buffer.from(String(req.get('X-Telegram-Bot-Api-Secret-Token') || ''), 'utf8');
  const expected = Buffer.from(process.env.TELEGRAM_WEBHOOK_SECRET, 'utf8');
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return res.status(403).json({ error: 'Webhook secret noto‘g‘ri.' });
  }
  const updateId = Number(req.body?.update_id);
  if (!Number.isSafeInteger(updateId) || updateId < 0) return res.status(400).json({ error: 'Telegram update formati noto‘g‘ri.' });
  await telegramWebhookQueue.updateOne(
    { updateId },
    { $setOnInsert: { updateId, update: req.body, status: 'queued', created: new Date() } },
    { upsert: true }
  );
  res.status(200).json({ ok: true });
}));

function displayTelegramUser(from) { return from.username ? '@' + from.username : (from.first_name || 'Telegram foydalanuvchisi'); }
async function adminInfo(chatId) {
  if (ADMIN_TELEGRAM_ID && String(chatId) === ADMIN_TELEGRAM_ID) return { level: 'owner', label: 'Owner' };
  return telegramAdmins.findOne({ chatId: String(chatId), active: true });
}
function menuFor(role) { return role?.level === 'owner' ? OWNER_MENU : role?.level === 'main' ? MAIN_MENU : role?.level === 'ordinary' ? ORDINARY_MENU : USER_MENU; }
async function logAdmin(chatId, action, details = '') { await adminLogs.insertOne({ chatId: String(chatId), action, details: String(details).slice(0, 500), created: Date.now() }); }
async function activeAdmins(includeOrdinary = true) {
  const ids = ADMIN_TELEGRAM_ID ? [ADMIN_TELEGRAM_ID] : [];
  const levels = includeOrdinary ? ['main', 'ordinary'] : ['main'];
  const rows = await telegramAdmins.find({ active: true, level: { $in: levels } }).toArray();
  for (const a of rows) if (!ids.includes(a.chatId)) ids.push(a.chatId);
  return ids;
}
async function showBotPlans(chatId, selectedUserId = null) {
  const linked = await users.find({ telegramChatId: String(chatId), role: 'user' }).sort({ created: -1 }).toArray();
  if (!linked.length) return telegramSend(chatId, 'Pro obuna olish uchun avval saytda ro‘yxatdan o‘ting va Telegram hisobingizni bot orqali tasdiqlang.', { reply_markup: USER_MENU });

  let selected = null;
  if (selectedUserId) selected = linked.find(u => u.id === selectedUserId) || null;
  if (!selected && linked.length === 1) selected = linked[0];
  if (!selected) {
    const buttons = linked.map(u => [{
      text: `${u.username}${(u.proUntil || 0) > Date.now() ? ' — Pro faol' : ''} · ID ${String(u.id).slice(0, 8)}`,
      callback_data: `selectacct:${u.id}`
    }]);
    return telegramSend(chatId, `Qaysi sayt akkauntingiz uchun Pro obuna olmoqchisiz?\n\nQuyidan kerakli akkauntni tanlang:`, { reply_markup: { inline_keyboard: buttons } });
  }

  await botSettings.updateOne({ key: 'selectedProAccount', chatId: String(chatId) },
    { $set: { userId: selected.id, username: selected.username, updated: Date.now() } }, { upsert: true });
  const list = await tariffs.find({}).sort({ days: 1 }).toArray();
  if (!list.length) return telegramSend(chatId, `Tanlangan sayt akkaunti: ${selected.username}\nSayt ID: ${selected.id}\n\nHozircha obuna tariflari mavjud emas.`, { reply_markup: USER_MENU });
  await telegramApi('sendMessage', {
    chat_id: chatId,
    text: `Tanlangan sayt akkaunti: ${selected.username}\nSayt ID: ${selected.id}\n\n💎 Endi shu akkaunt uchun Pro tarifini tanlang:`,
    reply_markup: { inline_keyboard: list.map(p => [{ text: `${p.name} — ${p.price}`, callback_data: `buyplan:${p.id}` }]) }
  });
}
async function showStats(chatId) {
  const total = await users.countDocuments({ role: 'user' });
  const admins = await telegramAdmins.countDocuments({ active: true }) + (ADMIN_TELEGRAM_ID ? 1 : 0);
  const pending = await pendingRegs.countDocuments({ expires: { $gt: Date.now() } });
  const paymentsPending = await payments.countDocuments({ status: 'pending' });
  await telegramSend(chatId, `📊 Bot statistikasi\n\n👥 Foydalanuvchilar: ${total}\n🛡 Adminlar: ${admins}\n⏳ Tasdiqlash kutilmoqda: ${pending}\n🧾 Tekshiriladigan to‘lovlar: ${paymentsPending}`);
}
async function processTelegramUpdates(updates) {
  for (const update of updates) {
      telegramOffset = update.update_id + 1;
      if (update.callback_query) {
        const q = update.callback_query, chatId = String(q.message?.chat?.id || ''), role = await adminInfo(chatId);
        if (/^(payok|payno):/.test(q.data || '')) {
          if (!role || !['owner', 'main'].includes(role.level)) { await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Bu amal uchun ruxsat yo‘q.' }); continue; }
          const [action, paymentId] = q.data.split(':');
          const payment = await payments.findOne({ id: paymentId, status: { $in: ['pending', 'activation_error'] } });
          if (!payment) { await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: 'To‘lov allaqachon ko‘rib chiqilgan.' }); continue; }
          if (action === 'payok') {
            const days = Number(payment.days || (await tariffs.findOne({ id: payment.planId }))?.days || 0);
            if (!days) { await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Tarif muddati topilmadi.' }); continue; }
            // Avval to'lov aynan qaysi sayt akkauntiga tegishli ekanini topamiz.
            // Yangi yozuvlarda userId/siteUserId ishlatiladi; eski yozuvlarda username + Telegram chat orqali
            // faqat bitta mos akkaunt topilsagina xavfsiz fallback qilinadi.
            let paidUser = null;
            const exactUserId = payment.userId || payment.siteUserId;
            if (exactUserId) paidUser = await users.findOne({ id: exactUserId, role: 'user' });
            if (!paidUser && payment.username && payment.chatId) {
              const matches = await users.find({
                username: payment.username,
                telegramChatId: String(payment.chatId),
                role: 'user'
              }).limit(2).toArray();
              if (matches.length === 1) paidUser = matches[0];
            }
            if (!paidUser) {
              await payments.updateOne({ id: paymentId }, { $set: { status: 'activation_error', activationError: 'site_user_not_found_or_ambiguous', reviewed: Date.now(), reviewedBy: chatId } });
              await telegramSend(chatId, 'To‘lov tasdiqlandi, ammo to‘lov bog‘langan sayt akkaunti aniq topilmadi. Obunani boshqa akkauntga bermaslik uchun faollashtirish to‘xtatildi. To‘lov ID: ' + paymentId + '. Adminga murojaat qiling.');
              continue;
            }
            const result = await payments.updateOne({ id: paymentId, status: { $in: ['pending', 'activation_error'] } }, { $set: { status: 'activating', reviewed: Date.now(), reviewedBy: chatId, userId: paidUser.id, siteUserId: paidUser.id, username: paidUser.username } });
            if (!result.modifiedCount) { await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Boshqa admin avval ko‘rib chiqdi.' }); continue; }
            const startFrom = Math.max(Date.now(), Number(paidUser.proUntil || 0));
            const proposedUntil = startFrom + days * 24 * 60 * 60 * 1000;
            const applied = await users.updateOne(
              { id: paidUser.id, processedPayments: { $ne: paymentId } },
              { $set: { proUntil: proposedUntil }, $addToSet: { processedPayments: paymentId } }
            );
            // Server qayta ishga tushib, payment activation_error bo‘lsa, Pro muddati ikkinchi marta qo‘shilmaydi.
            const refreshedUser = await users.findOne({ id: paidUser.id });
            const proUntil = applied.modifiedCount ? proposedUntil : Number(refreshedUser?.proUntil || proposedUntil);
            await payments.updateOne({ id: paymentId, status: 'activating' }, { $set: { status: 'approved', proActivated: true, proUntil } });
            await telegramSend(payment.chatId, `✅ To‘lovingiz tasdiqlandi va Pro obuna faollashtirildi!\n\nSayt akkaunti: ${paidUser.username}\nSayt ID: ${paidUser.id}\nTarif: ${payment.planName}\nMuddat: ${days} kun\nAmal qilish muddati: ${new Date(proUntil).toLocaleDateString('uz-UZ')}\n\nSaytga aynan ${paidUser.username} akkaunti orqali kiring va sahifani yangilang.`, { reply_markup: USER_MENU });
            await logAdmin(chatId, 'payment_approved', paymentId);
          } else {
            const result = await payments.updateOne({ id: paymentId, status: 'pending' }, { $set: { status: 'rejected', reviewed: Date.now(), reviewedBy: chatId } });
            if (!result.modifiedCount) { await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Boshqa admin avval ko‘rib chiqdi.' }); continue; }
            await telegramSend(payment.chatId, '❌ To‘lov chekingiz rad etildi. Chek va summani tekshirib, qayta yuboring yoki adminga murojaat qiling.', { reply_markup: USER_MENU });
            await logAdmin(chatId, 'payment_rejected', paymentId);
          }
          await telegramApi('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
          await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: action === 'payok' ? 'Tasdiqlandi.' : 'Rad etildi.' });
          continue;
        }
        const [kind, itemId] = String(q.data || '').split(':');
        if (kind === 'selectacct') {
          const account = await users.findOne({ id: itemId, telegramChatId: chatId, role: 'user' });
          if (!account) { await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Akkaunt topilmadi yoki Telegramga ulanmagan.' }); continue; }
          await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: `${account.username} tanlandi.` });
          try { await telegramApi('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }); } catch {}
          await showBotPlans(chatId, account.id);
          continue;
        }
        if (kind === 'buyplan') {
          const selected = await botSettings.findOne({ key: 'selectedProAccount', chatId });
          const user = selected?.userId ? await users.findOne({ id: selected.userId, telegramChatId: chatId, role: 'user' }) : null;
          const plan = await tariffs.findOne({ id: itemId });
          if (!user) {
            await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Avval sayt akkauntingizni tanlang.' });
            await showBotPlans(chatId);
            continue;
          }
          if (!plan) { await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Tarif topilmadi.' }); continue; }
          const existing = await payments.findOne({ chatId, status: 'waiting_receipt' });
          if (existing) {
            await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Avval oldingi to‘lov chekingizni yuboring.' });
            await telegramSend(chatId, `Sizda hali chek kutilayotgan to‘lov bor.\nSayt akkaunti: ${existing.username}\nTarif: ${existing.planName}\nAvval shu to‘lov chekini yuboring.`, { reply_markup: USER_MENU });
            continue;
          }
          const setting = await botSettings.findOne({ key: 'paymentDetails' });
          const payment = {
            id: crypto.randomUUID(), userId: user.id, username: user.username, siteUserId: user.id,
            telegramUsername: user.telegramUsername || null, telegramUserId: user.telegramUserId || chatId,
            chatId, planId: plan.id, planName: plan.name, price: plan.price, days: plan.days,
            status: 'waiting_receipt', created: Date.now()
          };
          await payments.insertOne(payment);
          await botSettings.deleteOne({ key: 'selectedProAccount', chatId });
          await telegramSend(chatId, `📦 Sayt akkaunti: ${user.username}\nSayt ID: ${user.id}\n\nTarif: ${plan.name}\n💰 Narxi: ${plan.price}\n⏳ Muddati: ${plan.days} kun\n\n💳 To‘lov ma’lumotlari:\n${setting?.value || 'To‘lov rekvizitlari hali sozlanmagan. Adminga murojaat qiling.'}\n\nTo‘lovdan so‘ng chek rasmini shu chatga yuboring. Chek aynan ${user.username} akkaunti uchun rasmiylashtiriladi.`, { reply_markup: USER_MENU });
          await telegramApi('answerCallbackQuery', { callback_query_id: q.id, text: `${user.username} uchun tarif tanlandi.` });
        }
        continue;
      }
      const msg = update.message; if (!msg?.chat) continue;
      const chatId = String(msg.chat.id), text = String(msg.text || msg.caption || '').trim();
      const tgFrom = msg.from || {};
      await users.updateMany({ telegramChatId: chatId }, { $set: { telegramUserId: String(tgFrom.id || chatId), telegramUsername: tgFrom.username || null, telegramFirstName: tgFrom.first_name || null } });
      const actualRole = await adminInfo(chatId);
      const blocked = await blockedUsers.findOne({ chatId, active: true });
      if (blocked && actualRole?.level !== 'owner') { await telegramSend(chatId, '⛔ Botdan foydalanishingiz cheklangan.'); continue; }

      // Admin rejimini faqat admin huquqi bor Telegram akkaunt yoqa oladi.
      if (text === '/adminpanel' || text === '/panel') {
        if (!actualRole) { await telegramSend(chatId, '⛔ Sizda admin panelga kirish huquqi yo‘q.', { reply_markup: USER_MENU }); continue; }
        adminPanelChats.add(chatId);
        await telegramSend(chatId, `🛡 Admin panel yoqildi. Darajangiz: ${actualRole.level === 'owner' ? 'Owner' : actualRole.level === 'main' ? 'Main Admin' : 'Oddiy Admin'}.\n\nOddiy foydalanuvchi rejimiga qaytish uchun /exit buyrug‘ini yuboring.`, { reply_markup: menuFor(actualRole) });
        continue;
      }
      if (text === '/exit') {
        adminPanelChats.delete(chatId);
        await telegramSend(chatId, '✅ Oddiy foydalanuvchi rejimiga qaytdingiz. Admin huquqlaringiz saqlanadi. Qayta kirish uchun /adminpanel yuboring.', { reply_markup: USER_MENU });
        continue;
      }

      const role = actualRole && adminPanelChats.has(chatId) ? actualRole : null;
      const isAdmin = !!role, owner = role?.level === 'owner', manager = ['owner', 'main'].includes(role?.level);

      // Admin murojaatiga javob: barcha admin darajalari uchun.
      if (isAdmin && msg.reply_to_message) {
        const link = await botReplies.findOne({ adminMessageId: msg.reply_to_message.message_id });
        if (link && text) { await telegramSend(link.userChatId, `💬 Adminning javobi:\n\n${text}`, { reply_markup: USER_MENU }); await telegramSend(chatId, '✅ Javob anonim tarzda yuborildi.'); await logAdmin(chatId, 'contact_reply', link.userChatId); continue; }
      }
      if (text === '/id') { await telegramSend(chatId, `Telegram ID raqamingiz: ${chatId}`); continue; }

      // Owner-only boshqaruv buyruqlari.
      if (owner && text.startsWith('/addmain ')) { const id = text.split(/\s+/)[1]; if (!/^\d+$/.test(id) || id === ADMIN_TELEGRAM_ID) { await telegramSend(chatId, 'ID noto‘g‘ri.'); continue; } await telegramAdmins.updateOne({ chatId: id }, { $set: { chatId: id, level: 'main', active: true, addedBy: chatId, updated: Date.now() } }, { upsert: true }); await logAdmin(chatId, 'add_main_admin', id); await telegramSend(chatId, `✅ ${id} Main Admin qilindi.`); continue; }
      if (owner && text.startsWith('/addadmin ')) { const id = text.split(/\s+/)[1]; if (!/^\d+$/.test(id) || id === ADMIN_TELEGRAM_ID) { await telegramSend(chatId, 'ID noto‘g‘ri.'); continue; } await telegramAdmins.updateOne({ chatId: id }, { $set: { chatId: id, level: 'ordinary', active: true, addedBy: chatId, updated: Date.now() } }, { upsert: true }); await logAdmin(chatId, 'add_ordinary_admin', id); await telegramSend(chatId, `✅ ${id} Oddiy Admin qilindi.`); continue; }
      if (owner && text.startsWith('/removeadmin ')) { const id = text.split(/\s+/)[1]; if (id === ADMIN_TELEGRAM_ID) { await telegramSend(chatId, 'Owner huquqini bu buyruq bilan olib bo‘lmaydi.'); continue; } await telegramAdmins.updateOne({ chatId: id }, { $set: { active: false, updated: Date.now() } }); await logAdmin(chatId, 'remove_admin', id); await telegramSend(chatId, `✅ ${id} adminlikdan olindi.`); continue; }
      if (owner && text.startsWith('/block ')) { const id = text.split(/\s+/)[1]; if (!/^\d+$/.test(id) || id === ADMIN_TELEGRAM_ID) { await telegramSend(chatId, 'ID noto‘g‘ri yoki Owner bloklanmaydi.'); continue; } await blockedUsers.updateOne({ chatId: id }, { $set: { chatId: id, active: true, blockedBy: chatId, created: Date.now() } }, { upsert: true }); await logAdmin(chatId, 'block_user', id); await telegramSend(chatId, `🚫 ${id} bloklandi.`); continue; }
      if (owner && text.startsWith('/unblock ')) { const id = text.split(/\s+/)[1]; await blockedUsers.updateOne({ chatId: id }, { $set: { active: false } }); await logAdmin(chatId, 'unblock_user', id); await telegramSend(chatId, `✅ ${id} blokdan chiqarildi.`); continue; }

      // Bot ichidan to'lov rekvizitlari, tariflar va e'lonlarni boshqarish.
      if (manager && (text === '💳 To‘lov sozlamalari' || text === '/setpayment')) { await botSettings.updateOne({ key: 'waitingPaymentDetails', ownerChatId: chatId }, { $set: { value: true, ownerChatId: chatId } }, { upsert: true }); await telegramSend(chatId, 'Yangi to‘lov rekvizitlarini bitta xabar qilib yuboring.'); continue; }
      const waitingPay = manager ? await botSettings.findOne({ key: 'waitingPaymentDetails', value: true, ownerChatId: chatId }) : null;
      if (waitingPay && text) { await botSettings.updateOne({ key: 'paymentDetails' }, { $set: { value: text, updated: Date.now() } }, { upsert: true }); await botSettings.updateOne({ key: 'waitingPaymentDetails', ownerChatId: chatId }, { $set: { value: false } }); await logAdmin(chatId, 'update_payment_details'); await telegramSend(chatId, '✅ To‘lov rekvizitlari saqlandi.'); continue; }
      if (manager && (text === '💎 Tariflar' || text === '/plansadmin')) { const list = await tariffs.find({}).sort({ days: 1 }).toArray(); await telegramSend(chatId, `Tariflar:\n${list.map(p => `${p.name} — ${p.price} — ${p.days} kun (ID: ${p.id})`).join('\n') || 'Hozircha tarif yo‘q'}\n\nYangi tarif: /addplan Nomi | Narxi | Kun\nTahrirlash: /editplan ID | Yangi nom | Yangi narx | Kun\nO‘chirish: /delplan ID`); continue; }
      if (manager && text.startsWith('/addplan ')) { const parts = text.slice(9).split('|').map(x => x.trim()); const days = Number(parts[2]); if (parts.length < 3 || !parts[0] || !parts[1] || !Number.isInteger(days) || days < 1 || days > 3650) { await telegramSend(chatId, 'Format: /addplan Nomi | Narxi | Kun'); continue; } const p = { id: crypto.randomUUID(), name: parts[0].slice(0, 40), price: parts[1].slice(0, 40), days, created: Date.now() }; await tariffs.insertOne(p); await logAdmin(chatId, 'add_plan', `${p.name};${p.price};${days}`); await telegramSend(chatId, '✅ Tarif qo‘shildi.'); continue; }
      if (manager && text.startsWith('/delplan ')) { const id = text.slice(9).trim(); await tariffs.deleteOne({ id }); await logAdmin(chatId, 'delete_plan', id); await telegramSend(chatId, '✅ Tarif o‘chirildi.'); continue; }
      if (manager && text.startsWith('/editplan ')) { const parts = text.slice(10).split('|').map(x => x.trim()); const days = Number(parts[3]); if (parts.length < 4 || !parts[0] || !parts[1] || !parts[2] || !Number.isInteger(days) || days < 1 || days > 3650) { await telegramSend(chatId, 'Format: /editplan ID | Yangi nom | Yangi narx | Kun'); continue; } const result = await tariffs.updateOne({ id: parts[0] }, { $set: { name: parts[1].slice(0, 40), price: parts[2].slice(0, 40), days, updated: Date.now() } }); if (result.matchedCount) { await logAdmin(chatId, 'edit_plan', parts.join('|')); await telegramSend(chatId, '✅ Tarif yangilandi.'); } else await telegramSend(chatId, 'Bunday tarif ID topilmadi.'); continue; }
      if (manager && (text === '📢 E’lon yuborish' || text === '/announce')) { await botSettings.updateOne({ key: 'waitingAnnouncement', ownerChatId: chatId }, { $set: { value: true } }, { upsert: true }); await telegramSend(chatId, 'Barcha foydalanuvchilarga yuboriladigan e’lon matnini yuboring.'); continue; }
      const waitingAnn = manager ? await botSettings.findOne({ key: 'waitingAnnouncement', ownerChatId: chatId, value: true }) : null;
      if (waitingAnn && text) { const targets = await users.find({ telegramChatId: { $exists: true, $ne: null } }, { projection: { telegramChatId: 1 } }).toArray(); let sent = 0; for (const u of targets) { try { await telegramSend(u.telegramChatId, `📢 E’LON\n\n${text}`); sent++; } catch (e) { console.error('E’lon yuborilmadi:', e.message); } } await botSettings.updateOne({ key: 'waitingAnnouncement', ownerChatId: chatId }, { $set: { value: false } }); await logAdmin(chatId, 'announcement', `sent:${sent}`); await telegramSend(chatId, `✅ E’lon ${sent} ta foydalanuvchiga yuborildi.`); continue; }

      if (owner && text === '🛡 Adminlar') { const rows = await telegramAdmins.find({ active: true }).toArray(); await telegramSend(chatId, `Adminlar:\n${rows.map(a => `${a.level === 'main' ? 'Main Admin' : 'Oddiy Admin'}: ${a.chatId}`).join('\n') || 'Qo‘shimcha admin yo‘q'}\n\nQo‘shish: /addmain ID yoki /addadmin ID\nO‘chirish: /removeadmin ID`); continue; }
      if (manager && (text === '👥 Foydalanuvchilar' || text === '/users')) { let rows = await users.find({ role: 'user' }).sort({ created: -1 }).limit(10).toArray(); const chatIds = [...new Set(rows.map(u => u.telegramChatId).filter(Boolean).map(String))]; for (const linkedChatId of chatIds) { try { const tg = await telegramApi('getChat', { chat_id: linkedChatId }); await users.updateMany({ telegramChatId: linkedChatId }, { $set: { telegramUserId: String(tg.id || linkedChatId), telegramUsername: tg.username || null, telegramFirstName: tg.first_name || null } }); } catch (e) { console.error('Telegram profilini olishda xato:', linkedChatId, e.message); } } rows = await users.find({ role: 'user' }).sort({ created: -1 }).limit(10).toArray(); const lines = rows.map((u, i) => `${i + 1}. ${u.username}\nSayt ID: ${u.id}\nTelegram username: ${u.telegramUsername ? '@' + u.telegramUsername : 'Username mavjud emas'}\nTelegram ID: ${u.telegramUserId || u.telegramChatId || 'Telegram ulanmagan'}\nHolat: ${u.telegramChatId ? 'Ulangan' : 'Telegram ulanmagan'}`); await telegramSend(chatId, `Oxirgi ${rows.length} foydalanuvchi:\n\n${lines.join('\n\n') || 'Foydalanuvchi yo‘q'}`); continue; }
      if (owner && text === '🚫 Bloklash') { await telegramSend(chatId, 'Bloklash: /block TELEGRAM_ID\nBlokdan chiqarish: /unblock TELEGRAM_ID'); continue; }

      // To'lov cheki rasmini Owner va Main Adminlarga uzatish.
      if (!isAdmin && ((msg.photo?.length) || (msg.document && String(msg.document.mime_type || '').startsWith('image/')))) {
        const pendingPayment = await payments.findOne({ chatId, status: 'waiting_receipt' }, { sort: { created: -1 } });
        if (pendingPayment) { const reviewers = await activeAdmins(false); if (!reviewers.length) { await telegramSend(chatId, 'Admin sozlanmagan. Keyinroq urinib ko‘ring.'); continue; }
          const caption = `🧾 PRO OBUNA TO‘LOVI\nSayt akkaunti: ${pendingPayment.username}\nSayt akkaunt ID: ${pendingPayment.siteUserId || pendingPayment.userId}\nTelegram username: ${pendingPayment.telegramUsername ? '@' + pendingPayment.telegramUsername : 'Username mavjud emas'}\nTelegram ID: ${pendingPayment.telegramUserId || pendingPayment.chatId}\nTarif: ${pendingPayment.planName}\nNarx: ${pendingPayment.price}\nMuddat: ${pendingPayment.days} kun\nTo‘lov ID: ${pendingPayment.id}`;
          await payments.updateOne({ id: pendingPayment.id }, { $set: { status: 'pending', receiptAt: Date.now() } });
          for (const reviewer of reviewers) { try { const copied = await telegramApi('copyMessage', { chat_id: reviewer, from_chat_id: chatId, message_id: msg.message_id, caption, reply_markup: { inline_keyboard: [[{ text: '✅ Tasdiqlash', callback_data: `payok:${pendingPayment.id}` }, { text: '❌ Rad etish', callback_data: `payno:${pendingPayment.id}` }]] } }); await payments.updateOne({ id: pendingPayment.id }, { $addToSet: { reviewerMessageIds: { chatId: reviewer, messageId: copied.message_id } } }); } catch (e) { console.error('Chek adminlarga yuborilmadi:', e.message); } }
          await telegramSend(chatId, '✅ Chekingiz adminlarga yuborildi. Tekshirilgach, natija shu botga keladi.', { reply_markup: USER_MENU });
        } else await telegramSend(chatId, 'Avval 💎 Pro obuna olish bo‘limidan tarif tanlang.');
        continue;
      }

      if (text.startsWith('/start')) {
        const recoverMatch = text.match(/^\/start\s+recover_([a-f0-9]{36})$/i);
        if (recoverMatch) { const pending=await pendingRecoveries.findOne({nonce:recoverMatch[1],expires:{$gt:Date.now()}}); if(!pending?.codeForBot){await telegramSend(chatId,'Tiklash havolasi eskirgan. Saytda qaytadan urinib ko‘ring.');continue;} await pendingRecoveries.updateOne({nonce:pending.nonce},{$set:{chatId:String(chatId),telegramUserId:String((msg.from||{}).id||chatId)}}); await telegramSend(chatId,`🔐 Akkauntni tiklash kodingiz: ${pending.codeForBot}\n\nBu kod 10 daqiqa amal qiladi. Uni faqat saytning tiklash oynasiga kiriting.`); continue; }
        const match = text.match(/^\/start\s+([a-f0-9]{36})$/i);
        if (match) { const pending = await pendingRegs.findOne({ nonce: match[1], expires: { $gt: Date.now() } }); if (!pending?.codeForBot) { await telegramSend(chatId, 'Tasdiqlash havolasi eskirgan. Saytda qaytadan ro‘yxatdan o‘tishni boshlang.', { reply_markup: USER_MENU }); continue; } await pendingRegs.updateOne({ nonce: pending.nonce }, { $set: { chatId, telegramUserId: String((msg.from || {}).id || chatId), telegramUsername: (msg.from || {}).username || null, telegramFirstName: (msg.from || {}).first_name || null } }); await telegramSend(chatId, `Assalomu alaykum! 👋\n\nTelegram foydalanuvchisi: ${displayTelegramUser(msg.from || {})}\n\nSaytingiz uchun tasdiqlash kodingiz: ${pending.codeForBot}`, { reply_markup: menuFor(role) }); continue; }
        if (/^\/start\s+pro$/i.test(text)) { await showBotPlans(chatId); continue; }
        await telegramSend(chatId, 'Assalomu alaykum! 👋\nVerification botiga xush kelibsiz.', { reply_markup: menuFor(role) }); continue;
      }
      if ((text === '📊 Statistika' || text === '/stats') && isAdmin) { await showStats(chatId); continue; }
      if ((text === '📊 Statistika' || text === '/stats') && !isAdmin) { await telegramSend(chatId, 'Bu bo‘lim faqat adminlar uchun.', { reply_markup: USER_MENU }); continue; }
      if (text === '💎 Pro obuna olish' || text === '/plans') { await showBotPlans(chatId); continue; }
      if (text === '❓ Yordam' || text === '/help') { await telegramSend(chatId, '❓ Yordam\n\n• Saytda ro‘yxatdan o‘tish uchun Telegram havolasini oching.\n• Bot yuborgan 6 xonali kodni saytga kiriting.\n• Pro obuna uchun “💎 Pro obuna olish” tugmasini bosing.\n• Muammo bo‘lsa “📩 Adminga murojaat” bo‘limidan yozing.', { reply_markup: menuFor(role) }); continue; }
      if (text === '📩 Adminga murojaat' || text === '/contact') { await botReplies.updateOne({ userChatId: chatId }, { $set: { waitingForMessage: true, updated: Date.now() } }, { upsert: true }); await telegramSend(chatId, '✉️ Xabaringizni shu yerga yozing. U adminlarga anonim tarzda yetkaziladi.', { reply_markup: menuFor(role) }); continue; }
      const contactState = await botReplies.findOne({ userChatId: chatId, waitingForMessage: true });
      if (contactState && !isAdmin) { const reviewers = await activeAdmins(true); if (!reviewers.length) { await telegramSend(chatId, 'Hozircha admin manzili sozlanmagan.'); continue; } let sent = 0; for (const reviewer of reviewers) { try { const f = await telegramSend(reviewer, `📩 Yangi anonim murojaat\nFoydalanuvchi: ${displayTelegramUser(msg.from || {})}\nChat ID: ${chatId}\n\nXabar:\n${text}\n\nJavob berish uchun shu xabarga Reply qiling.`); await botReplies.insertOne({ adminMessageId: f.message_id, userChatId: chatId, created: Date.now() }); sent++; } catch (e) { console.error('Murojaat yuborilmadi:', e.message); } } await botReplies.updateOne({ userChatId: chatId }, { $set: { waitingForMessage: false, updated: Date.now() } }); await telegramSend(chatId, `✅ Xabaringiz ${sent} ta admin chatiga yuborildi. Javob shu bot orqali keladi.`, { reply_markup: USER_MENU }); continue; }
      if (isAdmin) await telegramSend(chatId, `Sizning darajangiz: ${role.level === 'owner' ? 'Owner' : role.level === 'main' ? 'Main Admin' : 'Oddiy Admin'}. Menyudan bo‘lim tanlang.`, { reply_markup: menuFor(role) });
      else await telegramSend(chatId, 'Menyudan kerakli bo‘limni tanlang.', { reply_markup: USER_MENU });
  }
}

async function pollTelegram() {
  if (!TELEGRAM_BOT_TOKEN || telegramPolling) return;
  telegramPolling = true;
  try {
    if (telegramWebhookActive) {
      const queued = await telegramWebhookQueue.findOneAndUpdate(
        { status: 'queued' },
        { $set: { status: 'processing', started: Date.now() } },
        { sort: { created: 1 }, returnDocument: 'after' }
      );
      if (queued) {
        try {
          await processTelegramUpdates([queued.update]);
          await telegramWebhookQueue.updateOne({ updateId: queued.updateId, status: 'processing' }, { $set: { status: 'processed', processedAt: Date.now() } });
        } catch (error) {
          await telegramWebhookQueue.updateOne({ updateId: queued.updateId }, { $set: { status: 'queued', lastError: String(error.message || error).slice(0,300) } });
          throw error;
        }
      }
    } else {
      const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?timeout=25&offset=${telegramOffset}`);
      const data = await r.json();
      if (data.ok && Array.isArray(data.result)) await processTelegramUpdates(data.result);
    }
  } catch (e) { console.error('Telegram bot:', e.message); }
  finally { telegramPolling = false; setTimeout(pollTelegram, 1000); }
}


(async () => {
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db('animexona');
  database = db;
  users = db.collection('users');
  animes = db.collection('anime');
  comments = db.collection('comments');
  genres = db.collection('genres');
  reactions = db.collection('reactions');
  notifs = db.collection('notifs');
  promos = db.collection('promos');
  tariffs = db.collection('tariffs');
  pendingRegs = db.collection('pendingRegs');
  pendingRecoveries = db.collection('pendingRecoveries');
  telegramLinks = db.collection('telegramLinks');
  await telegramLinks.createIndex({ telegramUserId: 1 }, { unique: true });
  await pendingRecoveries.createIndex({ nonce: 1 }, { unique: true });
  await pendingRecoveries.createIndex({ expires: 1 }, { expireAfterSeconds: 0 });
  tests = db.collection('tests');
  certificates = db.collection('certificates');
  testAttempts = db.collection('testAttempts');
  lessonProgress = db.collection('lessonProgress');
  aiHistory = db.collection('aiHistory');
  community = db.collection('community');
  await community.createIndex({ created: -1 });
  await community.createIndex({ id: 1 }, { unique: true });
  await certificates.createIndex({ id: 1 }, { unique: true });
  await certificates.createIndex({ userId: 1, testId: 1 }, { unique: true });
  await certificates.createIndex({ created: -1 });
  await testAttempts.createIndex({ userId: 1, testId: 1, day: 1, attemptNo: 1 }, { unique: true });
  await testAttempts.createIndex({ created: -1 });
  await testAttempts.createIndex({ created: 1 }, { expireAfterSeconds: 60 * 24 * 60 * 60 });
  await lessonProgress.createIndex({ userId: 1, courseId: 1, episodeId: 1 }, { unique: true });
  await aiHistory.createIndex({ userId: 1, created: -1 });
  await aiHistory.createIndex({ userId: 1, type: 1, day: 1 }, { unique: true, partialFilterExpression: { type: 'daily_task' } });
  await tests.createIndex({ lessonCourseId: 1, lessonId: 1 }, { unique: true, sparse: true });
   await tests.createIndex({ finalTestCourseId: 1 }, { unique: true, sparse: true });
  botReplies = db.collection('botReplies');
  payments = db.collection('payments');
  botSettings = db.collection('botSettings');
  telegramAdmins = db.collection('telegramAdmins');
  blockedUsers = db.collection('blockedUsers');
  adminLogs = db.collection('adminLogs');
  telegramWebhookQueue = db.collection('telegramWebhookQueue');
  await pendingRegs.createIndex({ nonce: 1 }, { unique: true });
  await botReplies.createIndex({ adminMessageId: 1 });
  await botReplies.createIndex({ userChatId: 1 });
  await payments.createIndex({ id: 1 }, { unique: true });
  await telegramAdmins.createIndex({ chatId: 1 }, { unique: true });
  await blockedUsers.createIndex({ chatId: 1 }, { unique: true });
  await adminLogs.createIndex({ created: -1 });
  await telegramWebhookQueue.createIndex({ updateId: 1 }, { unique: true });
  await telegramWebhookQueue.createIndex({ status: 1, created: 1 });
  await telegramWebhookQueue.createIndex({ created: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });
  await telegramWebhookQueue.updateMany({ status: 'processing' }, { $set: { status: 'queued' } });
  await payments.createIndex({ chatId: 1, status:  1, created: -1 });
  await promos.createIndex({ code: 1 }, { unique: true });
  await genres.createIndex({ lower: 1 }, { unique: true });
  const meta = db.collection('meta');
  if (!(await meta.findOne({ k: 'genres' }))) {   // boshlang'ich janrlar bir marta qo'shiladi
    await meta.insertOne({ k: 'genres' });
    for (const n of ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Romance', 'Sci-Fi', 'Samuray'])
      await genres.updateOne({ lower: n.toLowerCase() }, { $setOnInsert: { id: crypto.randomUUID(), name: n, lower: n.toLowerCase() } }, { upsert: true });
  }
  if (!(await meta.findOne({ k: 'cats-v2' }))) {   // dasturlash yo'nalishlari bir marta qo'shiladi
    await meta.insertOne({ k: 'cats-v2' });
    await genres.deleteMany({ lower: { $in: ['action', 'adventure', 'comedy', 'drama', 'fantasy', 'romance', 'sci-fi', 'samuray'] } });
    for (const n of ['Python', 'JavaScript', 'Web dasturlash', 'Mobil ilovalar', "Ma'lumotlar bazasi", 'Algoritmlar', "Sun'iy intellekt", "Boshlang'ich"])
      await genres.updateOne({ lower: n.toLowerCase() }, { $setOnInsert: { id: crypto.randomUUID(), name: n, lower: n.toLowerCase() } }, { upsert: true });
  }
  await users.createIndex({ lower: 1 }, { unique: true });
  // Eski formatdagi asosiy videosi bor, lekin episodes massivi bo‘lmagan kurslarni 1-dars sifatida moslaymiz.
  const legacyCourses = await animes.find({ video: { $type: 'string', $ne: '' } }).toArray();
  for (const course of legacyCourses) {
    if (!Array.isArray(course.episodes) || !course.episodes.length) {
      await animes.updateOne({ id: course.id, $or: [{ episodes: { $exists: false } }, { episodes: { $size: 0 } }] }, {
        $set: { episodes: [{ id: crypto.randomUUID(), title: '1-qism', video: course.video, order: 1, pro: !!course.videoPro, durationSeconds: 0, views: 0 }] }
      });
    }
  }
  // Eski user ichidagi sertifikatlarni alohida kolleksiyaga ko‘chiramiz; eski hujjatlar o‘chirilmaydi.
  const legacyUsers = await users.find({ certificates: { $exists: true, $ne: [] } }, { projection: { id: 1, certificates: 1 } }).toArray();
  for (const u of legacyUsers) for (const c of (u.certificates || [])) {
    if (!c?.id) continue;
    try { await certificates.updateOne({ id: c.id }, { $setOnInsert: { ...c, userId: u.id, testId: 'legacy:' + c.id, verified: true } }, { upsert: true }); }
    catch (e) { if (e.code !== 11000) throw e; }
  }
  // Server to‘xtab qolgan paytda activating holatidagi to‘lovlar admin qayta ko‘rib chiqishi uchun ochiladi.
  await payments.updateMany({ status: 'activating' }, { $set: { status: 'activation_error', activationError: 'server_restart_during_activation' } });
  // Owner paroli faqat o‘zgargan bo‘lsa yangilanadi; deploy har safar sessiyalarni bekor qilmaydi.
  const ownerAccount = await users.findOne({ lower: ADMIN_USER.toLowerCase() });
  const ownerSet = { username: ADMIN_USER, role: 'admin' };
  if (!ownerAccount || !ownerAccount.hash || !bcrypt.compareSync(ADMIN_PASS, ownerAccount.hash)) {
    ownerSet.hash = bcrypt.hashSync(ADMIN_PASS, 10);
    ownerSet.tokenVersion = Number(ownerAccount?.tokenVersion || 0) + 1;
  }
  await users.updateOne(
    { lower: ADMIN_USER.toLowerCase() },
    { $set: ownerSet, $setOnInsert: { id: crypto.randomUUID(), lower: ADMIN_USER.toLowerCase() } },
    { upsert: true }
  );
  if (TELEGRAM_BOT_TOKEN && WEBHOOK_ENABLED) {
    const base = String(process.env.TELEGRAM_WEBHOOK_URL).replace(/\/$/, '');
    try {
      await telegramApi('setWebhook', { url: base + '/api/telegram/webhook', secret_token: process.env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'] });
      telegramWebhookActive = true;
    } catch (e) {
      console.error('Webhook o‘rnatilmadi, long polling ishlatiladi:', e.message);
      await telegramApi('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
    }
  } else if (TELEGRAM_BOT_TOKEN) {
    await telegramApi('deleteWebhook', { drop_pending_updates: false }).catch(e => console.warn('Webhookni o‘chirish:', e.message));
  }
  app.listen(process.env.PORT || 3000, () => { console.log('Sayt ishga tushdi'); if (TELEGRAM_BOT_TOKEN) { if (!ADMIN_TELEGRAM_ID) console.warn('ADMIN_TELEGRAM_ID kiritilmagan: admin xabarlari va anonim murojaatlar ishlamaydi.'); if (!WEBHOOK_ENABLED) console.warn('Telegram webhook sozlanmagan: long polling fallback ishlatiladi.'); pollTelegram(); } else console.warn('TELEGRAM_BOT_TOKEN kiritilmagan: Telegram tasdiqlash o‘chiq.'); });
})().catch(e => { console.error('Bazaga ulanib bo\'lmadi:', e.message); process.exit(1); });
