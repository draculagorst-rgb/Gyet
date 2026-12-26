// --- Lecture du fichier .env (sans dépendance) ---
try {
  require('fs').readFileSync(require('path').join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(l => {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !l.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  });
} catch (e) { /* pas de .env : on utilise les variables du panel */ }
// --- Le site ne s'arrête pas sur une erreur imprévue ---
process.on('uncaughtException', e => console.error('Erreur:', e));
process.on('unhandledRejection', e => console.error('Erreur:', e));

const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { db, DATA_DIR } = require('./db');
const backup = require('./backup');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  secret: process.env.SESSION_SECRET || 'change-moi-en-production',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 * 7 }
}));

// Comptage des visiteurs + vérification des bannis
const COOKIE_MAX = 60 * 60 * 24 * 365;
const getCookie = (req, name) => {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : null;
};

app.use((req, res, next) => {
  if (req.session.user) {
    const fresh = db.prepare('SELECT id, role, banned FROM users WHERE id = ?').get(req.session.user.id);
    if (!fresh || fresh.banned) {
      return req.session.destroy(() => res.status(403).send('Ton compte a été banni.'));
    }
    req.session.user.role = fresh.role;
  }
  res.locals.user = req.session.user || null;

  // Compter chaque visiteur une fois par jour (pages uniquement, pas les fichiers)
  const isPage = req.method === 'GET' && !/\.\w+$/.test(req.path);
  if (isPage) {
    let vid = getCookie(req, 'vid');
    if (!vid) {
      vid = crypto.randomBytes(12).toString('hex');
      res.setHeader('Set-Cookie', `vid=${vid}; Max-Age=${COOKIE_MAX}; Path=/; HttpOnly; SameSite=Lax`);
    }
    const day = new Date().toISOString().slice(0, 10);
    db.prepare(`INSERT INTO visits (visitor_id, day) VALUES (?, ?)
                ON CONFLICT(visitor_id, day) DO UPDATE SET hits = hits + 1`).run(vid, day);
  }
  next();
});

// ---------- Porte d'entrée : il faut se connecter (ou s'inscrire) pour entrer sur le site ----------
const OPEN_PATHS = ['/login', '/register', '/logout'];
app.use((req, res, next) => {
  if (req.session.user || OPEN_PATHS.includes(req.path)) return next();
  if (req.method === 'GET' && !/\.\w+$/.test(req.path)) req.session.returnTo = req.originalUrl;
  res.redirect('/login');
});

// ---------- Liens vidéo / image ----------
const isUrl = (v) => /^https?:\/\/[^\s]+$/i.test((v || '').trim());
const clean = (v) => (v || '').trim();

// Détecte la source d'un lien vidéo et prépare le lecteur + le lien de téléchargement.
// Si un lien de téléchargement dédié est donné, il est utilisé à la place de celui déduit de la vidéo.
const videoInfo = (url, dlOverride) => {
  const u = clean(url);
  const custom = isUrl(dlOverride) ? clean(dlOverride) : null;
  let m, info;
  if ((m = u.match(/drive\.google\.com\/file\/d\/([\w-]+)/)) || (m = u.match(/drive\.google\.com\/open\?id=([\w-]+)/)))
    info = { type: 'iframe', src: `https://drive.google.com/file/d/${m[1]}/preview`, download: `https://drive.google.com/uc?export=download&id=${m[1]}`, source: 'Google Drive' };
  else if ((m = u.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([\w-]{6,})/)))
    info = { type: 'iframe', src: `https://www.youtube.com/embed/${m[1]}`, download: null, source: 'YouTube' };
  else if ((m = u.match(/streamable\.com\/(?:e\/)?(\w+)/)))
    info = { type: 'iframe', src: `https://streamable.com/e/${m[1]}`, download: null, source: 'Streamable' };
  else if ((m = u.match(/dailymotion\.com\/video\/(\w+)/)))
    info = { type: 'iframe', src: `https://www.dailymotion.com/embed/video/${m[1]}`, download: null, source: 'Dailymotion' };
  else
    info = { type: 'video', src: u, download: u, source: /catbox\.moe/i.test(u) ? 'Catbox' : 'Lien direct' };
  if (custom) info.download = custom;
  info.hasCustomDownload = Boolean(custom);
  return info;
};
app.use((req, res, next) => { res.locals.videoInfo = videoInfo; next(); });

// ---------- Fichiers envoyés depuis la galerie du téléphone (couvertures, épisodes, photos) ----------
const MEDIA_DIR = path.join(DATA_DIR, 'uploads', 'animemedia');
fs.mkdirSync(MEDIA_DIR, { recursive: true });
const MAX_VIDEO_MB = parseFloat(process.env.ANIME_MAX_VIDEO_MB) || 2048;
const MAX_IMAGE_MB = parseFloat(process.env.ANIME_MAX_IMAGE_MB) || 25;
const IMG_EXT = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
const VID_EXT = ['mp4', 'webm', 'mov', 'm4v'];
const extOf = (n) => path.extname(String(n || '').split(/[?#]/)[0]).slice(1).toLowerCase();
const FILE_RE = /^[a-f0-9]{16}\.[a-z0-9]{2,4}$/;
const mediaUrl = (file) => '/media/' + file;
const dropMedia = (file) => { if (file && FILE_RE.test(path.basename(file))) fs.unlink(path.join(MEDIA_DIR, path.basename(file)), () => {}); };
// Une couverture envoyée est stockée sous la forme « /media/xxxx.jpg »
const dropCover = (cover) => { if (cover && cover.startsWith('/media/')) dropMedia(cover.slice(7)); };
const makeUpload = (exts, maxMb) => multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, MEDIA_DIR),
    filename: (req, file, cb) => cb(null, crypto.randomBytes(8).toString('hex') + '.' + extOf(file.originalname))
  }),
  limits: { fileSize: maxMb * 1048576 },   // pas de limite sur le nombre de fichiers
  fileFilter: (req, file, cb) => cb(null, exts.includes(extOf(file.originalname)))
});
const uploadImage = makeUpload(IMG_EXT, MAX_IMAGE_MB);
const uploadVideo = makeUpload(VID_EXT, MAX_VIDEO_MB);
const uploadMixed = makeUpload(IMG_EXT.concat(VID_EXT), MAX_VIDEO_MB);   // épisode : vidéo (facultative) + photos (facultatives)
const uploadError = (err, max) => err.code === 'LIMIT_FILE_SIZE' ? 'Fichier trop gros (max ' + max + ' Mo)' : "Erreur pendant l'envoi";

// Les fichiers envoyés sont publics (comme les liens Catbox) ; lecture avec avance rapide possible
app.get('/media/:file', (req, res) => {
  if (!FILE_RE.test(req.params.file)) return res.status(404).send('Introuvable');
  const full = path.join(MEDIA_DIR, req.params.file);
  if (!fs.existsSync(full)) return res.status(404).send('Fichier indisponible');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  if (req.query.dl) {
    const ep = db.prepare('SELECT e.number, e.title, a.title AS atitle FROM episodes e JOIN animes a ON a.id = e.anime_id WHERE e.file = ?').get(req.params.file);
    if (ep) {
      const name = ((ep.atitle + ' - Ep ' + ep.number).replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 100) || 'episode') + path.extname(req.params.file);
      return res.download(full, name);
    }
  }
  res.sendFile(full);
});

// Infos de lecture d'un épisode : fichier envoyé OU lien (Drive, YouTube, Catbox...)
const epInfo = (e) => !e.file && !clean(e.video) ? null : e.file
  ? { type: 'video', src: mediaUrl(e.file), download: mediaUrl(e.file) + '?dl=1', source: 'Fichier envoyé', hasCustomDownload: false }
  : videoInfo(e.video, e.download_url);
app.use((req, res, next) => { res.locals.epInfo = epInfo; next(); });

// Affichage compact des nombres : 1 200 -> 1.2 k
const fmt = (n) => {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + ' M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + ' k';
  return String(n);
};
app.use((req, res, next) => { res.locals.fmt = fmt; next(); });

// Noms des 2 espaces (modifiables par l'admin dans Paramètres)
const SPACE_DEFAULTS = { anime: 'Vidéos', community: 'Communauté' };
// Anciens noms par défaut : ils laissent la place au nouveau (« Vidéos »)
const OLD_ANIME_NAMES = ['anime', 'animes'];
const getSpaces = () => {
  const out = { ...SPACE_DEFAULTS };
  for (const r of db.prepare("SELECT key, value FROM settings WHERE key LIKE 'space_%'").all()) {
    const k = r.key.slice(6);
    if (k in out && r.value) {
      if (k === 'anime' && OLD_ANIME_NAMES.includes(r.value.trim().toLowerCase())) continue;
      out[k] = r.value;
    }
  }
  return out;
};
// Lien de la chaîne WhatsApp (réglé par l'admin dans Paramètres) : seulement un lien https
const getWaChannel = () => {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'whatsapp_channel'").get();
  return r && /^https:\/\//i.test(r.value) ? r.value : '';
};
app.use((req, res, next) => {
  res.locals.spaces = getSpaces();
  res.locals.waChannel = getWaChannel();
  const sn = db.prepare("SELECT value FROM settings WHERE key = 'site_name'").get();
  res.locals.siteName = (sn && sn.value) || '+18 info';
  res.locals.curPath = req.originalUrl.split('?')[0];
  next();
});

// Lit et nettoie les champs d'un formulaire d'anime (jamais de valeur null)
const readAnimeForm = (body) => {
  const year = parseInt(body.year, 10);
  return {
    title: clean(body.title),
    synopsis: clean(body.synopsis),
    genres: clean(body.genres),
    year: year >= 1900 && year <= 2100 ? year : null,
    status: ['En cours', 'Terminé'].includes(body.status) ? body.status : 'En cours',
    cover: clean(body.cover)
  };
};

// ---------- Middlewares ----------
const requireLogin = (req, res, next) =>
  req.session.user ? next() : res.redirect('/login');
// Pour les pages (GET) : après connexion, on revient là où on voulait aller
const loginReturn = (req, res, next) => {
  if (req.session.user) return next();
  req.session.returnTo = req.originalUrl;
  res.redirect('/login');
};
const goAfterLogin = (req, res) => {
  const to = req.session.returnTo || '/';
  delete req.session.returnTo;
  res.redirect(to);
};
// Après un avis : on ne redirige que vers un épisode du site (ou la fiche de l'anime)
const safeNext = (n, animeId) => (/^\/watch\/\d+$/.test(n || '') ? n : '/anime/' + animeId);
const requireAdmin = (req, res, next) =>
  req.session.user && ['admin', 'owner'].includes(req.session.user.role)
    ? next() : res.status(403).send('Accès refusé');

// ---------- Création du premier admin (appelée au démarrage, après restauration) ----------
const ensureOwner = () => {
  if (!process.env.ADMIN_USER || !process.env.ADMIN_PASS) return;
  const existing = db.prepare('SELECT id, role, password FROM users WHERE username = ?').get(process.env.ADMIN_USER);
  if (!existing) {
    db.prepare('INSERT INTO users (username, password, role) VALUES (?, ?, ?)')
      .run(process.env.ADMIN_USER, bcrypt.hashSync(process.env.ADMIN_PASS, 10), 'owner');
    console.log('Compte propriétaire créé :', process.env.ADMIN_USER);
    backup.scheduleBackup();
  } else {
    // Si tu changes ADMIN_PASS dans .env, le mot de passe du propriétaire est mis à jour au démarrage
    let same = false;
    try { same = bcrypt.compareSync(process.env.ADMIN_PASS, existing.password); } catch (e) {}
    if (!same || existing.role !== 'owner') {
      db.prepare("UPDATE users SET password = ?, role = 'owner', banned = 0 WHERE id = ?")
        .run(bcrypt.hashSync(process.env.ADMIN_PASS, 10), existing.id);
      console.log('Compte propriétaire mis à jour :', process.env.ADMIN_USER);
      backup.scheduleBackup();
    }
  }
};

// ---------- Pages publiques ----------
// Une seule requête donne à chaque anime : note, nombre de personnes qui l'ont regardé, épisodes
const ANIME_SELECT = `
  SELECT a.*,
    (SELECT ROUND(AVG(score), 1) FROM ratings r WHERE r.anime_id = a.id) AS avg_score,
    (SELECT COUNT(*) FROM ratings r WHERE r.anime_id = a.id) AS votes,
    (SELECT COUNT(DISTINCT user_id) FROM watch_log w WHERE w.anime_id = a.id) AS views,
    (SELECT COUNT(*) FROM episodes e WHERE e.anime_id = a.id) AS ep_count,
    (SELECT MAX(created_at) FROM episodes e WHERE e.anime_id = a.id) AS last_ep_at,
    (SELECT MAX(number) FROM episodes e WHERE e.anime_id = a.id) AS last_ep_number
  FROM animes a`;

const tsOf = (d) => Date.parse(String(d || '').replace(' ', 'T') + 'Z') || 0;
// Thèmes : « Combat, Magie » ou « #isekai #magie » ; Isekai / isekai / #isekai = même rangée
const splitGenres = (g) => (g || '').split(/[,;]|\s+(?=#)/).map(x => x.replace(/^#+/, '').trim()).filter(Boolean);
const genreKey = (g) => g.toLowerCase();
const genreLabel = (g) => g.charAt(0).toUpperCase() + g.slice(1);
const hasGenre = (a, genre) => splitGenres(a.genres).some(g => genreKey(g) === genreKey(genre));
const NEW_DAYS = 7;

app.get('/', (req, res) => {
  const q = (req.query.q || '').trim();
  const genre = (req.query.genre || '').trim();
  const all = db.prepare(ANIME_SELECT).all()
    .map(a => ({
      ...a,
      isNew: Date.now() - tsOf(a.created_at) < NEW_DAYS * 864e5,
      hasNewEp: Boolean(a.last_ep_at) && Date.now() - tsOf(a.last_ep_at) < NEW_DAYS * 864e5
    }));

  const genreCount = {}, labels = {};
  for (const a of all)
    for (const k of new Set(splitGenres(a.genres).map(genreKey))) {
      genreCount[k] = (genreCount[k] || 0) + 1;
      if (!labels[k]) labels[k] = genreLabel(splitGenres(a.genres).find(g => genreKey(g) === k));
    }
  const genres = Object.keys(genreCount).map(k => labels[k]).sort((x, y) => x.localeCompare(y));

  // Recherche ou genre choisi : une grille de résultats
  if (q || genre) {
    const ql = q.toLowerCase();
    const results = all
      .filter(a => (!q || a.title.toLowerCase().includes(ql)) && (!genre || hasGenre(a, genre)))
      .sort((a, b) => tsOf(b.created_at) - tsOf(a.created_at));
    return res.render('index', { hasFilter: true, results, rows: [], hero: null, genres, q, genre, total: all.length });
  }

  // Accueil : des catégories qui défilent à l'horizontale
  const sorted = (list, fn) => [...list].sort(fn);
  const byRecent = (a, b) => tsOf(b.created_at) - tsOf(a.created_at);
  const recentRow = { icon: '🆕', title: 'Ajoutés récemment', items: sorted(all, byRecent).slice(0, 20) };
  const popularRow = { icon: '🔥', title: 'Les plus regardés', rank: true,
    items: sorted(all.filter(a => a.views > 0), (a, b) => b.views - a.views || byRecent(a, b)).slice(0, 10) };
  // Une rangée par thème (Combat, Magie, Isekai…) : les animes du même thème sont regroupés
  const themeRows = Object.keys(genreCount)
    .sort((a, b) => genreCount[b] - genreCount[a] || labels[a].localeCompare(labels[b]))
    .slice(0, 30)
    .map(k => ({ icon: '🏷️', title: labels[k], theme: true,
      items: sorted(all.filter(a => hasGenre(a, k)), byRecent).slice(0, 30) }));
  const otherRows = [
    { icon: '⭐', title: 'Les mieux notés',
      items: sorted(all.filter(a => a.votes > 0), (a, b) => b.avg_score - a.avg_score || b.votes - a.votes).slice(0, 20) },
    { icon: '📡', title: 'En cours', items: sorted(all.filter(a => a.status === 'En cours'), byRecent).slice(0, 20) },
    { icon: '✅', title: 'Terminés', items: sorted(all.filter(a => a.status === 'Terminé'), byRecent).slice(0, 20) },
    { icon: '🏯', title: 'Les plus anciens',
      items: sorted(all.filter(a => a.year), (a, b) => a.year - b.year || tsOf(a.created_at) - tsOf(b.created_at)).slice(0, 20) }
  ];
  const newEpRow = { icon: '🎬', title: 'Nouveaux épisodes',
    items: sorted(all.filter(a => a.last_ep_at), (a, b) => tsOf(b.last_ep_at) - tsOf(a.last_ep_at)).slice(0, 20) };
  const rows = [newEpRow, recentRow, popularRow, ...themeRows, ...otherRows];

  const recent = recentRow.items;
  res.render('index', {
    hasFilter: false, results: [], rows: rows.filter(r => r.items.length),
    hero: recent[0] || null, genres, q, genre, total: all.length
  });
});

app.get('/anime/:id', (req, res) => {
  const anime = db.prepare(ANIME_SELECT + ' WHERE a.id = ?').get(req.params.id);
  if (!anime) return res.status(404).send('Vidéo introuvable');

  const episodes = db.prepare('SELECT * FROM episodes WHERE anime_id = ? ORDER BY number').all(anime.id);
  const comments = db.prepare(`
    SELECT c.*, u.username FROM comments c JOIN users u ON u.id = c.user_id
    WHERE c.anime_id = ? ORDER BY c.created_at DESC`).all(anime.id);

  let myRating = null, watchedIds = [];
  if (req.session.user) {
    const uid = req.session.user.id;
    myRating = (db.prepare('SELECT score FROM ratings WHERE anime_id = ? AND user_id = ?').get(anime.id, uid) || {}).score || null;
    watchedIds = db.prepare('SELECT episode_id FROM watch_log WHERE user_id = ? AND anime_id = ?').all(uid, anime.id).map(r => r.episode_id);
  }
  // Pas d'avis après un premier visionnage : la suite reste verrouillée
  const needsReview = Boolean(req.session.user) && !myRating && watchedIds.length > 0;

  const photos = db.prepare('SELECT * FROM anime_media WHERE anime_id = ? AND episode_id IS NULL ORDER BY id').all(anime.id)
    .map(m => ({ ...m, src: m.file ? mediaUrl(m.file) : m.url }));
  const epPhotoCount = {};
  for (const r of db.prepare('SELECT episode_id, COUNT(*) AS n FROM anime_media WHERE anime_id = ? AND episode_id IS NOT NULL GROUP BY episode_id').all(anime.id))
    epPhotoCount[r.episode_id] = r.n;

  res.render('anime', { anime, episodes, comments, myRating, watchedIds, needsReview, photos, epPhotoCount });
});

app.get('/watch/:id', loginReturn, (req, res) => {
  const episode = db.prepare('SELECT * FROM episodes WHERE id = ?').get(req.params.id);
  if (!episode) return res.status(404).send('Épisode introuvable');
  const anime = db.prepare('SELECT * FROM animes WHERE id = ?').get(episode.anime_id);
  const uid = req.session.user.id;

  // « Pas d'avis, pas de suite » : un seul épisode avant le premier avis
  const rated = Boolean(db.prepare('SELECT 1 FROM ratings WHERE anime_id = ? AND user_id = ?').get(anime.id, uid));
  const watchedOther = db.prepare('SELECT 1 FROM watch_log WHERE user_id = ? AND anime_id = ? AND episode_id != ?')
    .get(uid, anime.id, episode.id);
  if (!rated && watchedOther)
    return res.redirect(`/anime/${anime.id}/avis?next=` + encodeURIComponent('/watch/' + episode.id));

  // Compte une personne (une seule fois par épisode, même si elle revient)
  db.prepare(`INSERT INTO watch_log (user_id, episode_id, anime_id) VALUES (?, ?, ?)
              ON CONFLICT(user_id, episode_id) DO UPDATE SET count = count + 1, last_at = CURRENT_TIMESTAMP`)
    .run(uid, episode.id, anime.id);

  const episodes = db.prepare('SELECT * FROM episodes WHERE anime_id = ? ORDER BY number').all(anime.id);
  const nextEp = episodes[episodes.findIndex(e => e.id === episode.id) + 1] || null;
  const epViews = db.prepare('SELECT COUNT(DISTINCT user_id) c FROM watch_log WHERE episode_id = ?').get(episode.id).c;
  const animeViews = db.prepare('SELECT COUNT(DISTINCT user_id) c FROM watch_log WHERE anime_id = ?').get(anime.id).c;
  const epPhotos = db.prepare('SELECT * FROM anime_media WHERE episode_id = ? ORDER BY id').all(episode.id)
    .map(m => ({ ...m, src: m.file ? mediaUrl(m.file) : m.url }));
  res.render('watch', { episode, anime, episodes, rated, nextEp, epViews, animeViews, epPhotos });
});

// ---------- Avis (obligatoire après le premier épisode) ----------
app.get('/anime/:id/avis', loginReturn, (req, res) => {
  const anime = db.prepare('SELECT * FROM animes WHERE id = ?').get(req.params.id);
  if (!anime) return res.status(404).send('Vidéo introuvable');
  const next = safeNext(req.query.next, anime.id);
  const mine = db.prepare('SELECT 1 FROM ratings WHERE anime_id = ? AND user_id = ?').get(anime.id, req.session.user.id);
  if (mine) return res.redirect(next);
  res.render('avis', { anime, next, error: null });
});

app.post('/anime/:id/avis', requireLogin, (req, res) => {
  const anime = db.prepare('SELECT * FROM animes WHERE id = ?').get(req.params.id);
  if (!anime) return res.status(404).send('Vidéo introuvable');
  const next = safeNext(req.body.next, anime.id);
  const score = parseInt(req.body.score, 10);
  if (!(score >= 1 && score <= 5))
    return res.render('avis', { anime, next, error: 'Choisis une note de 1 à 5 étoiles pour continuer.' });
  const content = (req.body.content || '').trim().slice(0, 1000);
  db.transaction(() => {
    db.prepare(`INSERT INTO ratings (anime_id, user_id, score) VALUES (?, ?, ?)
                ON CONFLICT(anime_id, user_id) DO UPDATE SET score = excluded.score`)
      .run(anime.id, req.session.user.id, score);
    if (content)
      db.prepare('INSERT INTO comments (anime_id, user_id, content) VALUES (?, ?, ?)')
        .run(anime.id, req.session.user.id, content);
  })();
  backup.scheduleBackup();
  res.redirect(next);
});

// ---------- Auth ----------
app.get('/login', (req, res) => res.render('login', { error: null }));
app.post('/login', (req, res) => {
  const username = String((req.body && req.body.username) || '').trim();
  const password = String((req.body && req.body.password) || '');
  const u = db.prepare('SELECT * FROM users WHERE username = ? OR email = ?')
    .get(username, username.toLowerCase());
  if (!u || !bcrypt.compareSync(password || '', u.password))
    return res.render('login', { error: 'Nom ou code incorrect' });
  if (u.banned) return res.render('login', { error: 'Ce compte a été banni.' });
  db.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?').run(u.id);
  req.session.user = { id: u.id, username: u.username, role: u.role };
  goAfterLogin(req, res);
});

app.get('/register', (req, res) => res.render('register', { error: null }));
app.post('/register', (req, res) => {
  const username = (req.body.username || '').trim();
  const password = req.body.password || '';
  if (username.length < 3 || password.length < 4)
    return res.render('register', { error: 'Nom (3 lettres minimum) et code (4 caractères minimum) requis' });
  try {
    const info = db.prepare('INSERT INTO users (username, password, last_login) VALUES (?, ?, CURRENT_TIMESTAMP)')
      .run(username, bcrypt.hashSync(password, 10));
    backup.scheduleBackup();
    req.session.user = { id: info.lastInsertRowid, username, role: 'user' };
    goAfterLogin(req, res);
  } catch {
    res.render('register', { error: 'Ce nom est déjà utilisé' });
  }
});
app.get('/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

// ---------- Commentaires & notes ----------
app.post('/anime/:id/comment', requireLogin, (req, res) => {
  const content = (req.body.content || '').trim().slice(0, 1000);
  if (content)
    db.prepare('INSERT INTO comments (anime_id, user_id, content) VALUES (?, ?, ?)')
      .run(req.params.id, req.session.user.id, content);
  backup.scheduleBackup();
  res.redirect('/anime/' + req.params.id);
});

app.post('/anime/:id/rate', requireLogin, (req, res) => {
  const score = parseInt(req.body.score, 10);
  if (score >= 1 && score <= 5)
    db.prepare(`INSERT INTO ratings (anime_id, user_id, score) VALUES (?, ?, ?)
                ON CONFLICT(anime_id, user_id) DO UPDATE SET score = excluded.score`)
      .run(req.params.id, req.session.user.id, score);
  backup.scheduleBackup();
  res.redirect('/anime/' + req.params.id);
});

app.post('/comment/:id/delete', requireAdmin, (req, res) => {
  const c = db.prepare('SELECT anime_id FROM comments WHERE id = ?').get(req.params.id);
  db.prepare('DELETE FROM comments WHERE id = ?').run(req.params.id);
  backup.scheduleBackup();
  res.redirect(c ? '/anime/' + c.anime_id : '/');
});

// ---------- Admin ----------
app.get('/admin', requireAdmin, (req, res) => {
  const animes = db.prepare('SELECT * FROM animes ORDER BY created_at DESC').all();
  const today = new Date().toISOString().slice(0, 10);
  const stats = {
    today: db.prepare('SELECT COUNT(*) c FROM visits WHERE day = ?').get(today).c,
    total: db.prepare('SELECT COUNT(DISTINCT visitor_id) c FROM visits').get().c,
    week: db.prepare("SELECT COUNT(DISTINCT visitor_id) c FROM visits WHERE day >= date('now','-6 days')").get().c,
    users: db.prepare('SELECT COUNT(*) c FROM users').get().c,
    banned: db.prepare('SELECT COUNT(*) c FROM users WHERE banned = 1').get().c
  };
  res.render('admin', { animes, stats, ok: req.query.ok || null });
});

// Espace membres : liste, recherche, promotion, bannissement
app.get('/admin/users', requireAdmin, (req, res) => {
  const q = (req.query.q || '').trim();
  let sql = 'SELECT id, username, email, role, banned, created_at, last_login FROM users';
  const params = [];
  if (q) { sql += ' WHERE username LIKE ? OR email LIKE ?'; params.push(`%${q}%`, `%${q}%`); }
  sql += ' ORDER BY created_at DESC';
  res.render('admin-users', { users: db.prepare(sql).all(...params), q, msg: req.query.msg || null });
});

app.post('/admin/users/:id/role', requireAdmin, (req, res) => {
  if (req.session.user.role !== 'owner') return res.status(403).send('Réservé au propriétaire');
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  db.prepare("UPDATE users SET role = ? WHERE id = ? AND role != 'owner'").run(role, req.params.id);
  backup.scheduleBackup();
  res.redirect('/admin/users?msg=' + encodeURIComponent('Rôle mis à jour'));
});

app.post('/admin/users/:id/ban', requireAdmin, (req, res) => {
  const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.params.id);
  if (!target || target.role === 'owner' || target.id === req.session.user.id)
    return res.redirect('/admin/users?msg=' + encodeURIComponent('Action impossible'));
  if (target.role === 'admin' && req.session.user.role !== 'owner')
    return res.redirect('/admin/users?msg=' + encodeURIComponent('Seul le propriétaire peut bannir un admin'));
  const banned = req.body.banned === '1' ? 1 : 0;
  db.prepare('UPDATE users SET banned = ? WHERE id = ?').run(banned, target.id);
  backup.scheduleBackup();
  res.redirect('/admin/users?msg=' + encodeURIComponent(banned ? 'Utilisateur banni' : 'Utilisateur débanni'));
});

// Paramètres : noms des espaces
app.get('/admin/settings', requireAdmin, (req, res) => {
    const r = db.prepare("SELECT value FROM settings WHERE key = 'boost_admins'").get();
    res.render('admin-settings', { defaults: SPACE_DEFAULTS, ok: req.query.ok || null, boostAdmins: Boolean(r) && r.value === '1' });
  });

app.post('/admin/settings', requireAdmin, (req, res) => {
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const k of Object.keys(SPACE_DEFAULTS)) {
    const val = String((req.body && req.body['space_' + k]) || '').trim().slice(0, 40);
    up.run('space_' + k, val || SPACE_DEFAULTS[k]);
  }
  // Réservé au propriétaire : ouvrir (ou non) une fonction aux autres admins
  const wa = String((req.body && req.body.wa_channel) || '').trim().slice(0, 300);
  up.run('whatsapp_channel', /^https:\/\//i.test(wa) ? wa : '');
  if (req.session.user.role === 'owner') up.run('boost_admins', req.body && req.body.boost_admins === '1' ? '1' : '0');
  backup.scheduleBackup();
  up.run('site_name', String(req.body.site_name || '').trim().slice(0, 40));
  res.redirect('/admin/settings?ok=' + encodeURIComponent('Enregistré'));
});

// Sauvegarde GitHub (propriétaire uniquement)
app.get('/admin/backup', requireAdmin, (req, res) => {
  if (req.session.user.role !== 'owner') return res.status(403).send('Réservé au propriétaire');
  res.render('admin-backup', { enabled: backup.enabled(), last: backup.getLast(), media: backup.getMedia(), msg: req.query.msg || null });
});

app.post('/admin/backup/run', requireAdmin, async (req, res) => {
  if (req.session.user.role !== 'owner') return res.status(403).send('Réservé au propriétaire');
  const r = await backup.runBackup();
  res.redirect('/admin/backup?msg=' + encodeURIComponent(
    r.ok ? `Sauvegarde réussie : ${r.users} membres, ${r.animes} vidéos, ${r.episodes} épisodes, ${r.comments} commentaires, ${r.ratings} notes` : 'Échec : ' + r.error));
});

app.post('/admin/backup/media', requireAdmin, (req, res) => {
  if (req.session.user.role !== 'owner') return res.status(403).send('Réservé au propriétaire');
  backup.runMediaBackup();
  res.redirect('/admin/backup?msg=' + encodeURIComponent('Sauvegarde des fichiers lancée en arrière-plan (les grosses vidéos prennent du temps).'));
});

app.post('/admin/backup/media-restore', requireAdmin, (req, res) => {
  if (req.session.user.role !== 'owner') return res.status(403).send('Réservé au propriétaire');
  backup.runMediaRestore();
  res.redirect('/admin/backup?msg=' + encodeURIComponent('Restauration des fichiers lancée en arrière-plan.'));
});

app.post('/admin/backup/restore', requireAdmin, async (req, res) => {
  if (req.session.user.role !== 'owner') return res.status(403).send('Réservé au propriétaire');
  try {
    const r = await backup.restore();
    res.redirect('/admin/backup?msg=' + encodeURIComponent(
      `Restauré : ${r.users} membres, ${r.animes} vidéos, ${r.episodes} épisodes, ${r.comments} commentaires, ${r.ratings} notes`));
  } catch (e) {
    res.redirect('/admin/backup?msg=' + encodeURIComponent('Échec : ' + e.message));
  }
});

app.get('/admin/anime/new', requireAdmin, (req, res) =>
  res.render('admin-anime-form', { anime: null, error: null }));

// Création : la couverture = une image choisie dans la galerie OU un lien d'image (Catbox...)
app.post('/admin/anime', requireAdmin, (req, res) => {
  uploadImage.single('coverfile')(req, res, (err) => {
    const file = req.file;
    const f = readAnimeForm(req.body || {});
    const fail = (msg) => { if (file) dropMedia(file.filename); res.render('admin-anime-form', { anime: { ...f, id: null }, error: msg }); };
    if (err) return fail(uploadError(err, MAX_IMAGE_MB));
    if (!f.title) return fail('Le titre est obligatoire');
    if (!file && f.cover && !isUrl(f.cover)) return fail('Le lien de la couverture doit commencer par http:// ou https://');
    const cover = file ? mediaUrl(file.filename) : (f.cover || null);
    try {
      const info = db.prepare(`INSERT INTO animes (title, synopsis, genres, year, status, cover)
                               VALUES (?, ?, ?, ?, ?, ?)`)
        .run(f.title, f.synopsis, f.genres, f.year, f.status, cover);
      backup.scheduleBackup();
      res.redirect('/admin/anime/' + info.lastInsertRowid + '/episodes?ok=' + encodeURIComponent('Vidéo enregistrée. Ajoute maintenant ses épisodes et ses photos.'));
    } catch (e) {
      console.error('Création anime échouée :', e.message);
      fail('Enregistrement impossible : ' + e.message);
    }
  });
});

app.get('/admin/anime/:id/edit', requireAdmin, (req, res) => {
  const anime = db.prepare('SELECT * FROM animes WHERE id = ?').get(req.params.id);
  if (!anime) return res.status(404).send('Introuvable');
  res.render('admin-anime-form', { anime, error: null });
});

app.post('/admin/anime/:id', requireAdmin, (req, res) => {
  uploadImage.single('coverfile')(req, res, (err) => {
    const file = req.file;
    const f = readAnimeForm(req.body || {});
    const fail = (msg) => { if (file) dropMedia(file.filename); res.render('admin-anime-form', { anime: { ...f, id: req.params.id }, error: msg }); };
    if (err) return fail(uploadError(err, MAX_IMAGE_MB));
    const old = db.prepare('SELECT cover FROM animes WHERE id = ?').get(req.params.id);
    if (!old) { if (file) dropMedia(file.filename); return res.status(404).send('Introuvable'); }
    if (!f.title) return fail('Le titre est obligatoire');
    if (!file && f.cover && !isUrl(f.cover)) return fail('Le lien de la couverture doit commencer par http:// ou https://');
    // Image choisie > lien collé > image actuelle conservée (case cochée) > aucune
    let cover = f.cover || null;
    if (file) cover = mediaUrl(file.filename);
    else if (!f.cover && req.body.keep_cover === '1') cover = old.cover;
    try {
      db.prepare(`UPDATE animes SET title=?, synopsis=?, genres=?, year=?, status=?, cover=? WHERE id=?`)
        .run(f.title, f.synopsis, f.genres, f.year, f.status, cover, req.params.id);
      if (old.cover !== cover) dropCover(old.cover);
      backup.scheduleBackup();
      res.redirect('/admin?ok=' + encodeURIComponent('Vidéo modifiée'));
    } catch (e) {
      console.error('Modification anime échouée :', e.message);
      fail('Enregistrement impossible : ' + e.message);
    }
  });
});

app.post('/admin/anime/:id/delete', requireAdmin, (req, res) => {
  const a = db.prepare('SELECT cover FROM animes WHERE id = ?').get(req.params.id);
  const files = db.prepare(`SELECT file FROM episodes WHERE anime_id = ? AND file IS NOT NULL
                            UNION ALL SELECT file FROM anime_media WHERE anime_id = ? AND file IS NOT NULL`).all(req.params.id, req.params.id);
  db.prepare('DELETE FROM animes WHERE id = ?').run(req.params.id);
  if (a) dropCover(a.cover);
  files.forEach(x => dropMedia(x.file));
  backup.scheduleBackup();
  res.redirect('/admin');
});

app.get('/admin/anime/:id/episodes', requireAdmin, (req, res) => {
  const anime = db.prepare('SELECT * FROM animes WHERE id = ?').get(req.params.id);
  if (!anime) return res.status(404).send('Introuvable');
  const episodes = db.prepare('SELECT * FROM episodes WHERE anime_id = ? ORDER BY number').all(anime.id);
  const all = db.prepare('SELECT * FROM anime_media WHERE anime_id = ? ORDER BY id').all(anime.id)
    .map(m => ({ ...m, src: m.file ? mediaUrl(m.file) : m.url }));
  const photos = all.filter(m => !m.episode_id);
  const epPhotos = {};
  all.filter(m => m.episode_id).forEach(m => (epPhotos[m.episode_id] = epPhotos[m.episode_id] || []).push(m));
  res.render('admin-episodes', { anime, episodes, photos, epPhotos, maxVideoMb: MAX_VIDEO_MB, maxImageMb: MAX_IMAGE_MB,
    error: req.query.error || null, ok: req.query.ok || null });
});

// Ajout d'un épisode : la vidéo est FACULTATIVE (fichier de la galerie OU lien) et tu peux y joindre
// autant de photos que tu veux (galerie et/ou liens). Il faut au moins une vidéo ou une photo.
app.post('/admin/anime/:id/episodes', requireAdmin, (req, res) => {
  const back = '/admin/anime/' + parseInt(req.params.id, 10) + '/episodes';
  const go = (kind, msg) => res.redirect(back + '?' + kind + '=' + encodeURIComponent(msg));
  uploadMixed.fields([{ name: 'file', maxCount: 1 }, { name: 'photos' }])(req, res, (err) => {
    const vids = (req.files && req.files.file) || [];
    const imgs = (req.files && req.files.photos) || [];
    const all = vids.concat(imgs);
    const dropAll = () => all.forEach(f => dropMedia(f.filename));
    if (err) { dropAll(); return go('error', uploadError(err, MAX_VIDEO_MB)); }
    if (!db.prepare('SELECT id FROM animes WHERE id = ?').get(req.params.id)) { dropAll(); return res.redirect('/admin'); }
    if (vids.some(f => !VID_EXT.includes(extOf(f.originalname)))) { dropAll(); return go('error', 'Le champ vidéo doit contenir une vidéo (' + VID_EXT.join(', ') + ')'); }
    if (imgs.some(f => !IMG_EXT.includes(extOf(f.originalname)))) { dropAll(); return go('error', 'Les photos doivent être des images (' + IMG_EXT.join(', ') + ')'); }
    if (imgs.some(f => f.size > MAX_IMAGE_MB * 1048576)) { dropAll(); return go('error', 'Photo trop grosse (max ' + MAX_IMAGE_MB + ' Mo)'); }
    const f = vids[0] || null;
    const video = clean(req.body.video);
    const links = String(req.body.links || '').split(/\r?\n/).map(clean).filter(Boolean);
    const number = parseInt(req.body.number, 10);
    const dl = clean(req.body.download_url);
    if (!number || number < 1) { dropAll(); return go('error', "Numéro d'épisode invalide"); }
    if (video && !isUrl(video)) { dropAll(); return go('error', 'Le lien de la vidéo doit commencer par http:// ou https://'); }
    if (links.some(l => !isUrl(l))) { dropAll(); return go('error', "Un des liens de photos n'est pas valide (un lien par ligne, en https://)"); }
    if (dl && !isUrl(dl)) { dropAll(); return go('error', 'Le lien de téléchargement doit commencer par http:// ou https://'); }
    if (!f && !video && !imgs.length && !links.length) return go('error', 'Ajoute au moins une vidéo (galerie ou lien) ou une photo');
    db.transaction(() => {
      const info = db.prepare('INSERT INTO episodes (anime_id, number, title, video, download_url, file) VALUES (?, ?, ?, ?, ?, ?)')
        .run(req.params.id, number, clean(req.body.title), f ? '' : video, f ? null : (video ? (dl || null) : null), f ? f.filename : null);
      const ins = db.prepare('INSERT INTO anime_media (anime_id, episode_id, url, file) VALUES (?, ?, ?, ?)');
      for (const p of imgs) ins.run(req.params.id, info.lastInsertRowid, null, p.filename);
      for (const l of links) ins.run(req.params.id, info.lastInsertRowid, l, null);
    })();
    backup.scheduleBackup();
    go('ok', 'Épisode ' + number + ' ajouté');
  });
});

// Ajouter d'autres photos à un épisode existant
app.post('/admin/episode/:id/photos', requireAdmin, (req, res) => {
  const ep = db.prepare('SELECT id, anime_id FROM episodes WHERE id = ?').get(req.params.id);
  if (!ep) return res.redirect('/admin');
  const back = '/admin/anime/' + ep.anime_id + '/episodes';
  const go = (kind, msg) => res.redirect(back + '?' + kind + '=' + encodeURIComponent(msg));
  uploadImage.array('files')(req, res, (err) => {
    const files = req.files || [];
    const dropAll = () => files.forEach(f => dropMedia(f.filename));
    if (err) { dropAll(); return go('error', uploadError(err, MAX_IMAGE_MB)); }
    const links = String((req.body && req.body.links) || '').split(/\r?\n/).map(clean).filter(Boolean);
    if (links.some(l => !isUrl(l))) { dropAll(); return go('error', "Un des liens n'est pas valide (un lien par ligne, en https://)"); }
    if (!files.length && !links.length) return go('error', 'Choisis des photos dans ta galerie ou colle des liens');
    const ins = db.prepare('INSERT INTO anime_media (anime_id, episode_id, url, file) VALUES (?, ?, ?, ?)');
    db.transaction(() => {
      for (const f of files) ins.run(ep.anime_id, ep.id, null, f.filename);
      for (const l of links) ins.run(ep.anime_id, ep.id, l, null);
    })();
    backup.scheduleBackup();
    go('ok', (files.length + links.length) + ' photo(s) ajoutée(s) à l\'épisode');
  });
});

// Photos de la fiche : autant que tu veux, depuis la galerie (plusieurs d'un coup) et/ou par liens (un par ligne)
app.post('/admin/anime/:id/photos', requireAdmin, (req, res) => {
  const back = '/admin/anime/' + parseInt(req.params.id, 10) + '/episodes';
  const go = (kind, msg) => res.redirect(back + '?' + kind + '=' + encodeURIComponent(msg));
  uploadImage.array('files')(req, res, (err) => {
    const files = req.files || [];
    const dropAll = () => files.forEach(f => dropMedia(f.filename));
    if (err) { dropAll(); return go('error', uploadError(err, MAX_IMAGE_MB)); }
    if (!db.prepare('SELECT id FROM animes WHERE id = ?').get(req.params.id)) { dropAll(); return res.redirect('/admin'); }
    const links = String((req.body && req.body.links) || '').split(/\r?\n/).map(clean).filter(Boolean);
    if (links.some(l => !isUrl(l))) { dropAll(); return go('error', "Un des liens n'est pas valide (un lien par ligne, en https://)"); }
    if (!files.length && !links.length) return go('error', 'Choisis des photos dans ta galerie ou colle des liens');
    const ins = db.prepare('INSERT INTO anime_media (anime_id, url, file) VALUES (?, ?, ?)');
    db.transaction(() => {
      for (const f of files) ins.run(req.params.id, null, f.filename);
      for (const l of links) ins.run(req.params.id, l, null);
    })();
    backup.scheduleBackup();
    go('ok', (files.length + links.length) + ' photo(s) ajoutée(s)');
  });
});

app.post('/admin/photo/:id/delete', requireAdmin, (req, res) => {
  const m = db.prepare('SELECT id, anime_id, file FROM anime_media WHERE id = ?').get(req.params.id);
  if (!m) return res.redirect('/admin');
  db.prepare('DELETE FROM anime_media WHERE id = ?').run(m.id);
  dropMedia(m.file);
  backup.scheduleBackup();
  res.redirect('/admin/anime/' + m.anime_id + '/episodes?ok=' + encodeURIComponent('Photo supprimée'));
});

app.post('/admin/episode/:id/download', requireAdmin, (req, res) => {
  const ep = db.prepare('SELECT id, anime_id FROM episodes WHERE id = ?').get(req.params.id);
  if (!ep) return res.redirect('/admin');
  const back = '/admin/anime/' + ep.anime_id + '/episodes';
  const dl = clean(req.body.download_url);
  if (dl && !isUrl(dl))
    return res.redirect(back + '?error=' + encodeURIComponent('Le lien de téléchargement doit commencer par http:// ou https://'));
  db.prepare('UPDATE episodes SET download_url = ? WHERE id = ?').run(dl || null, ep.id);
  backup.scheduleBackup();
  res.redirect(back);
});

app.post('/admin/episode/:id/delete', requireAdmin, (req, res) => {
  const ep = db.prepare('SELECT * FROM episodes WHERE id = ?').get(req.params.id);
  if (ep) {
    const pics = db.prepare('SELECT file FROM anime_media WHERE episode_id = ? AND file IS NOT NULL').all(ep.id);
    db.prepare('DELETE FROM anime_media WHERE episode_id = ?').run(ep.id);
    db.prepare('DELETE FROM episodes WHERE id = ?').run(ep.id);
    dropMedia(ep.file);
    pics.forEach(x => dropMedia(x.file));
    backup.scheduleBackup();
    return res.redirect('/admin/anime/' + ep.anime_id + '/episodes');
  }
  res.redirect('/admin');
});

// ---------- Communauté (/c) : publications, likes, abonnés, coins ----------
// ---------- Profil des membres (/profil) : photo, pseudo, description, WhatsApp ----------
const profile = require('./profile')({
  app, db, requireLogin, loginReturn, dataDir: DATA_DIR,
  scheduleBackup: () => backup.scheduleBackup()
});

app.use('/c', require('./social')({
  router: express.Router(), db, loginReturn, requireAdmin, dataDir: DATA_DIR,
  scheduleBackup: () => backup.scheduleBackup(), getAvatar: profile.avatarFor
}));

(async () => {
  await backup.start();   // restaure les données depuis GitHub si la base est vide
  ensureOwner();          // crée le propriétaire seulement s'il n'existe pas après restauration
  app.listen(PORT, () => console.log('Queen Dada lancé sur le port ' + PORT));
})();
