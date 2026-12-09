const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(path.join(DATA_DIR, 'uploads', 'covers'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads', 'videos'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads', 'animemedia'), { recursive: true });

// Utilise better-sqlite3 s'il est installé ; sinon SQLite intégré à Node (node:sqlite, sans installation)
let db;
const dbFile = path.join(DATA_DIR, 'otaku.db');
try {
  const Database = require('better-sqlite3');
  db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  console.log('Base de données : better-sqlite3');
} catch (e) {
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.transaction = (fn) => () => {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (err) { db.exec('ROLLBACK'); throw err; }
  };
  // node:sqlite refuse "undefined" : on le remplace par null (comme better-sqlite3 le tolère)
  const rawPrepare = db.prepare.bind(db);
  const fix = (a) => a.map(v => (v === undefined ? null : v));
  db.prepare = (sql) => {
    const st = rawPrepare(sql);
    return {
      get: (...a) => st.get(...fix(a)),
      all: (...a) => st.all(...fix(a)),
      run: (...a) => st.run(...fix(a))
    };
  };
  console.log('Base de données : SQLite intégré à Node (node:sqlite)');
}

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  email TEXT,
  password TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  banned INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_login DATETIME
);
CREATE TABLE IF NOT EXISTS animes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  synopsis TEXT,
  genres TEXT DEFAULT '',
  year INTEGER,
  status TEXT DEFAULT 'En cours',
  cover TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  anime_id INTEGER NOT NULL REFERENCES animes(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  title TEXT,
  video TEXT NOT NULL,
  download_url TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  anime_id INTEGER NOT NULL REFERENCES animes(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS ratings (
  anime_id INTEGER NOT NULL REFERENCES animes(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  score INTEGER NOT NULL CHECK(score BETWEEN 1 AND 5),
  PRIMARY KEY (anime_id, user_id)
);
CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  visitor_id TEXT NOT NULL,
  day TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  UNIQUE (visitor_id, day)
);
CREATE INDEX IF NOT EXISTS idx_visits_day ON visits(day);
CREATE TABLE IF NOT EXISTS watch_log (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  anime_id INTEGER NOT NULL REFERENCES animes(id) ON DELETE CASCADE,
  count INTEGER NOT NULL DEFAULT 1,
  first_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, episode_id)
);
CREATE INDEX IF NOT EXISTS idx_watch_anime ON watch_log(anime_id);
`);

// Migrations : met à jour une ancienne base sans rien perdre
const cols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
if (!cols.includes('email')) db.exec("ALTER TABLE users ADD COLUMN email TEXT");
if (!cols.includes('banned')) db.exec("ALTER TABLE users ADD COLUMN banned INTEGER NOT NULL DEFAULT 0");
if (!cols.includes('last_login')) db.exec("ALTER TABLE users ADD COLUMN last_login DATETIME");
const epCols = db.prepare("PRAGMA table_info(episodes)").all().map(c => c.name);
if (!epCols.includes('download_url')) db.exec("ALTER TABLE episodes ADD COLUMN download_url TEXT");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL");

// Réparation : les anciens animes avec des champs vides (NULL) ne doivent plus faire planter le site
db.exec(`
  UPDATE animes SET genres = '' WHERE genres IS NULL;
  UPDATE animes SET synopsis = '' WHERE synopsis IS NULL;
  UPDATE animes SET status = 'En cours' WHERE status IS NULL;
`);

// ---------- Communauté (publications, likes, abonnés, coins) ----------
const hasCol = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some(r => r.name === c);
if (!hasCol('users', 'coins')) db.exec('ALTER TABLE users ADD COLUMN coins INTEGER NOT NULL DEFAULT 0');
if (!hasCol('users', 'bonus_followers')) db.exec('ALTER TABLE users ADD COLUMN bonus_followers INTEGER NOT NULL DEFAULT 0');
db.exec(`
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL DEFAULT '',
  media TEXT,
  media_type TEXT,
  bonus_likes INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id);
CREATE TABLE IF NOT EXISTS post_likes (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, user_id)
);
CREATE TABLE IF NOT EXISTS post_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_pcomments_post ON post_comments(post_id);
CREATE TABLE IF NOT EXISTS follows (
  follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followed_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (follower_id, followed_id)
);
CREATE INDEX IF NOT EXISTS idx_follows_followed ON follows(followed_id);
CREATE TABLE IF NOT EXISTS reports (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (post_id, user_id)
);
`);

// ---------- Paramètres (noms des espaces...) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

// Vues des publications de la Communauté
if (!hasCol('posts', 'bonus_views')) db.exec('ALTER TABLE posts ADD COLUMN bonus_views INTEGER NOT NULL DEFAULT 0');
db.exec(`
CREATE TABLE IF NOT EXISTS post_views (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  viewer TEXT NOT NULL,
  PRIMARY KEY (post_id, viewer)
);
`);

// Profil des membres (photo, description, WhatsApp)
if (!hasCol('users', 'avatar')) db.exec('ALTER TABLE users ADD COLUMN avatar TEXT');
if (!hasCol('users', 'bio')) db.exec("ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT ''");
if (!hasCol('users', 'whatsapp')) db.exec('ALTER TABLE users ADD COLUMN whatsapp TEXT');

// Espace Anime : épisodes envoyés depuis la galerie du téléphone + photos des fiches (en nombre illimité)
if (!hasCol('episodes', 'file')) db.exec('ALTER TABLE episodes ADD COLUMN file TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS anime_media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  anime_id INTEGER NOT NULL REFERENCES animes(id) ON DELETE CASCADE,
  url TEXT,
  file TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_amedia_anime ON anime_media(anime_id);
`);
// Photos d'un épisode (un épisode peut avoir plusieurs images, avec ou sans vidéo)
if (!hasCol('anime_media', 'episode_id')) db.exec('ALTER TABLE anime_media ADD COLUMN episode_id INTEGER REFERENCES episodes(id) ON DELETE CASCADE');

module.exports = { db, DATA_DIR };
