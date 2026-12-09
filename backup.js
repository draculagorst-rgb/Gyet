// Sauvegarde sur GitHub (dépôt privé) : données (data.json) + fichiers envoyés (vidéos, couvertures, photos, avatars).
// Restauration automatique au démarrage si la base est vide (plan gratuit Render).
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { db, DATA_DIR } = require('./db');

const TOKEN = process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_BACKUP_REPO;
const API = 'https://api.github.com';
const FILE = 'data.json';

const enabled = () => Boolean(TOKEN && REPO);

const gh = async (method, url, body) => {
  const res = await fetch(API + url, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'otaku-family-backup',
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (res.status === 404) return null;
  if (res.status === 204) return {};
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
};

const readRepoFile = async (name) => {
  const file = await gh('GET', `/repos/${REPO}/contents/${name}`);
  if (!file) return null;
  let b64 = file.content;
  if (!b64 || file.encoding === 'none') {
    const blob = await gh('GET', `/repos/${REPO}/git/blobs/${file.sha}`);
    b64 = blob.content;
  }
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
};

// Toutes les tables, avec leurs ids : les liens entre tables restent intacts.
const exportAll = () => ({
  users: db.prepare('SELECT id, username, email, password, role, banned, created_at, last_login, coins, bonus_followers, avatar, bio, whatsapp FROM users').all(),
  animes: db.prepare('SELECT id, title, synopsis, genres, year, status, cover, created_at FROM animes').all(),
  episodes: db.prepare('SELECT id, anime_id, number, title, video, download_url, file, created_at FROM episodes').all(),
  anime_media: db.prepare('SELECT id, anime_id, episode_id, url, file, created_at FROM anime_media').all(),
  comments: db.prepare('SELECT id, anime_id, user_id, content, created_at FROM comments').all(),
  ratings: db.prepare('SELECT anime_id, user_id, score FROM ratings').all(),
  views: db.prepare('SELECT user_id, episode_id, anime_id, count, first_at, last_at FROM watch_log').all(),
  posts: db.prepare('SELECT id, user_id, text, media, media_type, bonus_likes, bonus_views, created_at FROM posts').all(),
  post_likes: db.prepare('SELECT post_id, user_id FROM post_likes').all(),
  post_comments: db.prepare('SELECT id, post_id, user_id, text, created_at FROM post_comments').all(),
  follows: db.prepare('SELECT follower_id, followed_id FROM follows').all(),
  settings: db.prepare('SELECT key, value FROM settings').all(),
  post_views: db.prepare('SELECT post_id, viewer FROM post_views').all()
});

const counts = (d) => ({
  users: d.users.length, animes: d.animes.length, episodes: d.episodes.length,
  comments: d.comments.length, ratings: d.ratings.length
});

const backup = async () => {
  if (!enabled()) throw new Error('Sauvegarde non configurée (GITHUB_TOKEN / GITHUB_BACKUP_REPO)');
  const data = exportAll();
  const date = new Date().toISOString();
  const c = counts(data);
  const content = Buffer.from(JSON.stringify({ date, version: 3, ...data }, null, 2));
  if (content.length > 90 * 1024 * 1024) throw new Error('La sauvegarde dépasse 90 Mo');

  const url = `/repos/${REPO}/contents/${FILE}`;
  const existing = await gh('GET', url);
  await gh('PUT', url, {
    message: `Sauvegarde : ${c.users} membres, ${c.animes} animes, ${c.episodes} épisodes, ${c.comments} commentaires`,
    content: content.toString('base64'),
    sha: existing ? existing.sha : undefined
  });
  return { date, ...c };
};

// Restaure sans jamais dupliquer ni écraser l'existant (ids conservés)
const restore = async () => {
  if (!enabled()) throw new Error('Sauvegarde non configurée');
  const data = await readRepoFile(FILE);
  if (!data) throw new Error('Aucune sauvegarde trouvée sur GitHub');

  const res = { users: 0, animes: 0, episodes: 0, comments: 0, ratings: 0 };
  db.transaction(() => {
    const insUser = db.prepare(`INSERT OR IGNORE INTO users (id, username, email, password, role, banned, created_at, last_login, coins, bonus_followers, avatar, bio, whatsapp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const u of data.users || [])
      res.users += insUser.run(u.id, u.username, u.email, u.password, u.role || 'user', u.banned ? 1 : 0, u.created_at, u.last_login, u.coins || 0, u.bonus_followers || 0, u.avatar || null, u.bio || '', u.whatsapp || null).changes;

    const insAnime = db.prepare(`INSERT OR IGNORE INTO animes (id, title, synopsis, genres, year, status, cover, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const a of data.animes || [])
      res.animes += insAnime.run(a.id, a.title, a.synopsis, a.genres || '', a.year, a.status || 'En cours', a.cover, a.created_at).changes;

    const insEp = db.prepare(`INSERT OR IGNORE INTO episodes (id, anime_id, number, title, video, download_url, file, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const e of data.episodes || [])
      res.episodes += insEp.run(e.id, e.anime_id, e.number, e.title, e.video || '', e.download_url || null, e.file || null, e.created_at).changes;

    const insCom = db.prepare(`INSERT OR IGNORE INTO comments (id, anime_id, user_id, content, created_at) VALUES (?, ?, ?, ?, ?)`);
    for (const c of data.comments || [])
      res.comments += insCom.run(c.id, c.anime_id, c.user_id, c.content, c.created_at).changes;

    const insRat = db.prepare(`INSERT OR IGNORE INTO ratings (anime_id, user_id, score) VALUES (?, ?, ?)`);
    for (const r of data.ratings || [])
      res.ratings += insRat.run(r.anime_id, r.user_id, r.score).changes;

    const insView = db.prepare(`INSERT OR IGNORE INTO watch_log (user_id, episode_id, anime_id, count, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const w of data.views || [])
      insView.run(w.user_id, w.episode_id, w.anime_id, w.count || 1, w.first_at, w.last_at);

    // Communauté (les fichiers images/vidéos ne sont pas dans la sauvegarde GitHub)
    const insPost = db.prepare(`INSERT OR IGNORE INTO posts (id, user_id, text, media, media_type, bonus_likes, bonus_views, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const p of data.posts || [])
      insPost.run(p.id, p.user_id, p.text || '', p.media || null, p.media_type || null, p.bonus_likes || 0, p.bonus_views || 0, p.created_at);
    const insLike = db.prepare(`INSERT OR IGNORE INTO post_likes (post_id, user_id) VALUES (?, ?)`);
    for (const l of data.post_likes || []) insLike.run(l.post_id, l.user_id);
    const insPC = db.prepare(`INSERT OR IGNORE INTO post_comments (id, post_id, user_id, text, created_at) VALUES (?, ?, ?, ?, ?)`);
    for (const c of data.post_comments || []) insPC.run(c.id, c.post_id, c.user_id, c.text, c.created_at);
    const insFollow = db.prepare(`INSERT OR IGNORE INTO follows (follower_id, followed_id) VALUES (?, ?)`);
    for (const f of data.follows || []) insFollow.run(f.follower_id, f.followed_id);

    // Paramètres + photos des fiches anime (les fichiers envoyés ne sont pas dans la sauvegarde GitHub)
    const insSet = db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`);
    for (const x of data.settings || []) insSet.run(x.key, x.value);
    const insAM = db.prepare(`INSERT OR IGNORE INTO anime_media (id, anime_id, episode_id, url, file, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const m of data.anime_media || []) insAM.run(m.id, m.anime_id, m.episode_id || null, m.url || null, m.file || null, m.created_at);
    const insPV = db.prepare(`INSERT OR IGNORE INTO post_views (post_id, viewer) VALUES (?, ?)`);
    for (const w of data.post_views || []) insPV.run(w.post_id, w.viewer);
  })();
  return res;
};


// ---------- Sauvegarde des fichiers (vidéos, couvertures, photos, avatars) ----------
// Stockés comme « assets » de Releases GitHub dans le même dépôt privé (2 Go max par fichier,
// le dépôt reste léger). Un fichier déjà envoyé n'est jamais renvoyé, rien n'est jamais supprimé.
const UP = path.join(DATA_DIR, 'uploads');
const MEDIA_TAG = 'media-';
const MAX_ASSETS = 900;                          // GitHub : 1000 assets max par release
const MAX_FILE = 2 * 1024 ** 3 - 1024 * 1024;    // sous la limite GitHub de 2 Gio
const SETTLE_MS = 2 * 60 * 1000;                 // ignore les fichiers en cours d'envoi
const NAME = '[a-f0-9]{16}\\.[a-z0-9]{2,4}';
const NAME_RE = new RegExp('^' + NAME + '$');

const listLocalMedia = () => {
  const out = new Map();
  const add = (dir, prefix) => {
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const it of items) {
      if (!it.isFile() || !NAME_RE.test(it.name)) continue;
      const full = path.join(dir, it.name);
      try { const st = fs.statSync(full); out.set(prefix + it.name, { full, size: st.size, mtime: st.mtimeMs }); } catch (e) {}
    }
  };
  add(path.join(UP, 'animemedia'), 'animemedia__');
  add(path.join(UP, 'avatars'), 'avatars__');
  let users = [];
  try { users = fs.readdirSync(path.join(UP, 'social'), { withFileTypes: true }); } catch (e) {}
  for (const u of users)
    if (u.isDirectory() && /^\d+$/.test(u.name)) add(path.join(UP, 'social', u.name), `social__${u.name}__`);
  return out;
};

const localPathFor = (name) => {
  let m;
  if ((m = new RegExp('^animemedia__(' + NAME + ')$').exec(name))) return path.join(UP, 'animemedia', m[1]);
  if ((m = new RegExp('^avatars__(' + NAME + ')$').exec(name))) return path.join(UP, 'avatars', m[1]);
  if ((m = new RegExp('^social__(\\d+)__(' + NAME + ')$').exec(name))) return path.join(UP, 'social', m[1], m[2]);
  return null;
};

const listAll = async (url) => {
  const all = [];
  for (let p = 1; p < 100; p++) {
    const page = await gh('GET', `${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${p}`);
    if (!page || !page.length) break;
    all.push(...page);
    if (page.length < 100) break;
  }
  return all;
};

const relNum = (r) => parseInt(r.tag_name.slice(MEDIA_TAG.length), 10) || 0;

const mediaReleases = async () => {
  const rels = (await listAll(`/repos/${REPO}/releases`)).filter(r => r.tag_name.startsWith(MEDIA_TAG));
  rels.sort((a, b) => relNum(a) - relNum(b));
  const assets = new Map();
  for (const r of rels) {
    r._count = 0;
    for (const a of await listAll(`/repos/${REPO}/releases/${r.id}/assets`)) {
      if (a.state !== 'uploaded') {   // envoi interrompu : on le supprime pour pouvoir le refaire
        await gh('DELETE', `/repos/${REPO}/releases/assets/${a.id}`).catch(() => {});
        continue;
      }
      assets.set(a.name, { id: a.id, size: a.size });
      r._count++;
    }
  }
  return { rels, assets };
};

const newRelease = async (n) => {
  const r = await gh('POST', `/repos/${REPO}/releases`, {
    tag_name: MEDIA_TAG + n, name: `Médias ${n}`, draft: false, prerelease: false,
    body: 'Fichiers sauvegardés automatiquement (vidéos, couvertures, photos, avatars).'
  });
  if (!r) throw new Error('Impossible de créer la release GitHub');
  r._count = 0;
  return r;
};

const uploadAsset = async (rel, name, f) => {
  const res = await fetch(`https://uploads.github.com/repos/${REPO}/releases/${rel.id}/assets?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'otaku-family-backup',
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(f.size)
    },
    body: Readable.toWeb(fs.createReadStream(f.full)),
    duplex: 'half'
  });
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
};

const downloadAsset = async (id, dest) => {
  const res = await fetch(`${API}/repos/${REPO}/releases/assets/${id}`, {
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/octet-stream', 'User-Agent': 'otaku-family-backup' },
    redirect: 'follow'
  });
  if (!res.ok || !res.body) throw new Error(`GitHub ${res.status}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
    fs.renameSync(tmp, dest);
  } catch (e) {
    fs.unlink(tmp, () => {});
    throw e;
  }
};

const syncMedia = async () => {
  const local = listLocalMedia();
  const { rels, assets } = await mediaReleases();
  const res = { total: local.size, uploaded: 0, waiting: 0, tooBig: 0, failed: 0, bytes: 0, error: null };
  let cur = rels.length ? rels[rels.length - 1] : null;
  for (const [name, f] of local) {
    if (assets.has(name) || f.size === 0) continue;
    if (f.size > MAX_FILE) { res.tooBig++; continue; }
    if (Date.now() - f.mtime < SETTLE_MS) { res.waiting++; continue; }
    try {
      if (!cur || cur._count >= MAX_ASSETS) {
        cur = await newRelease(cur ? relNum(cur) + 1 : 1);
        rels.push(cur);
      }
      await uploadAsset(cur, name, f);
      cur._count++;
      res.uploaded++;
      res.bytes += f.size;
    } catch (e) {
      res.failed++;
      res.error = res.error || e.message;
    }
  }
  return res;
};

const restoreMedia = async () => {
  const { assets } = await mediaReleases();
  const res = { total: assets.size, restored: 0, present: 0, failed: 0, error: null };
  for (const [name, a] of assets) {
    const dest = localPathFor(name);
    if (!dest) continue;
    if (fs.existsSync(dest)) { res.present++; continue; }
    try { await downloadAsset(a.id, dest); res.restored++; }
    catch (e) { res.failed++; res.error = res.error || e.message; }
  }
  return res;
};

let mediaLast = null;
let mediaBusy = null;      // 'backup' | 'restore' | null
let mediaAgain = false;

const runMedia = async (kind) => {
  if (!enabled()) return;
  if (mediaBusy) { if (kind === 'backup') mediaAgain = true; return; }
  mediaBusy = kind;
  const date = new Date().toISOString();
  try {
    const r = kind === 'backup' ? await syncMedia() : await restoreMedia();
    mediaLast = { kind, date, ok: !r.failed && !r.error, ...r };
    console.log(kind === 'backup'
      ? `Fichiers sauvegardés : ${r.uploaded} envoyés, ${r.total} au total${r.failed ? ', ' + r.failed + ' échecs' : ''}`
      : `Fichiers restaurés : ${r.restored} récupérés, ${r.present} déjà présents${r.failed ? ', ' + r.failed + ' échecs' : ''}`);
  } catch (e) {
    mediaLast = { kind, date, ok: false, error: e.message };
    console.error('Fichiers (' + kind + ') échoué :', e.message);
  }
  mediaBusy = null;
  if (mediaAgain) { mediaAgain = false; setTimeout(() => runMedia('backup'), 5000); }
};
const runMediaBackup = () => runMedia('backup');
const runMediaRestore = () => runMedia('restore');

let lastResult = null;
let timer = null;
let running = false;

const runBackup = async () => {
  if (running) return lastResult;
  running = true;
  try {
    lastResult = { ok: true, ...(await backup()) };
    console.log(`Sauvegarde OK : ${lastResult.users} membres, ${lastResult.animes} animes, ${lastResult.episodes} épisodes, ${lastResult.comments} commentaires, ${lastResult.ratings} notes`);
    runMediaBackup();   // fichiers en arrière-plan : ne ralentit pas la sauvegarde des données
  } catch (e) {
    lastResult = { ok: false, error: e.message, date: new Date().toISOString() };
    console.error('Sauvegarde échouée :', e.message);
  }
  running = false;
  return lastResult;
};

// À chaque changement : regroupe les envois sur 10 secondes
const scheduleBackup = () => {
  if (!enabled()) return;
  clearTimeout(timer);
  timer = setTimeout(runBackup, 10 * 1000);
};

const start = async () => {
  if (!enabled()) return console.log('Sauvegarde GitHub désactivée (variables manquantes)');

  const empty = db.prepare('SELECT COUNT(*) c FROM users').get().c === 0 &&
                db.prepare('SELECT COUNT(*) c FROM animes').get().c === 0;
  if (empty) {
    try {
      const r = await restore();
      console.log(`Restauré depuis GitHub : ${r.users} membres, ${r.animes} animes, ${r.episodes} épisodes, ${r.comments} commentaires, ${r.ratings} notes`);
      runMediaRestore();   // récupère aussi les fichiers, en arrière-plan
    } catch (e) {
      console.log('Pas de restauration :', e.message);
    }
  }

  const hours = parseFloat(process.env.BACKUP_INTERVAL_HOURS || '6');
  setTimeout(runBackup, 60 * 1000);
  setInterval(runBackup, hours * 60 * 60 * 1000);
  console.log(`Sauvegarde GitHub activée (à chaque changement + toutes les ${hours} h)`);
};

module.exports = {
  enabled, runBackup, restore, scheduleBackup, start, getLast: () => lastResult,
  runMediaBackup, runMediaRestore, getMedia: () => ({ last: mediaLast, busy: mediaBusy })
};
