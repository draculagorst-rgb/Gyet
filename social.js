// Communauté : publications (texte / image / vidéo), likes, abonnés, coins, outils admin.
// Les fichiers sont stockés sur le serveur : data/uploads/social/<id du membre>/
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function createSocial({ router, db, loginReturn, requireAdmin, scheduleBackup, dataDir, getAvatar = () => null }) {
  const ROOT = path.join(dataDir, 'uploads', 'social');
  fs.mkdirSync(ROOT, { recursive: true });

  const MAX_IMG = (parseFloat(process.env.SOCIAL_MAX_IMG_MB) || 8) * 1048576;
  const MAX_VID = (parseFloat(process.env.SOCIAL_MAX_VIDEO_MB) || 50) * 1048576;
  const MAX_VIDEO_SEC = parseInt(process.env.SOCIAL_MAX_VIDEO_SEC, 10) || 60;
  const MAX_TEXT = 500;
  const MAX_POSTS_DAY = 20;
  const PER_PAGE = 12;
  const MAX_COMMENT = 300;
  const MAX_COMMENTS_HOUR = 30;

  const IMG = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
  const VID = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };
  const MIME = { ...IMG, ...VID };
  const FILE_RE = /^[a-f0-9]{16}\.[a-z0-9]{2,4}$/;

  // ---------- Outils ----------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtN = (n) => {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + ' M';
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + ' k';
    return String(n);
  };
  const ago = (s) => {
    const t = new Date(String(s).replace(' ', 'T') + 'Z').getTime();
    const m = Math.floor((Date.now() - t) / 60000);
    if (!(m >= 0)) return 'à l\'instant';
    if (m < 1) return 'à l\'instant';
    if (m < 60) return 'il y a ' + m + ' min';
    if (m < 1440) return 'il y a ' + Math.floor(m / 60) + ' h';
    if (m < 43200) return 'il y a ' + Math.floor(m / 1440) + ' j';
    return String(s).slice(0, 10);
  };
  const json = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  // Boost : réservé au propriétaire, sauf si il l'ouvre aux autres admins (Paramètres)
  const canBoost = (u) => {
    if (!u) return false;
    if (u.role === 'owner') return true;
    if (u.role !== 'admin') return false;
    const r = db.prepare("SELECT value FROM settings WHERE key = 'boost_admins'").get();
    return Boolean(r) && r.value === '1';
  };
  const isAdminUser = (u) => Boolean(u) && ['admin', 'owner'].includes(u.role);
  const meOf = (req) => req.session && req.session.user ? req.session.user : null;

  // Connexion obligatoire pour les actions (réponse JSON) et protection CSRF (en-tête personnalisé)
  const needLogin = (req, res, next) => {
    if (!meOf(req)) return json(res, 401, { error: 'Connecte-toi' });
    if (req.headers['x-req'] !== '1') return json(res, 400, { error: 'Requête invalide' });
    next();
  };

  // ---------- Icônes et avatars (style Instagram) ----------
  const ICON = {
    home: '<svg viewBox="0 0 24 24"><path d="M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>',
    search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="5"/><path d="M12 8v8M8 12h8"/></svg>',
    user: '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>',
    wa: '<svg viewBox="0 0 24 24"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"/></svg>',
    anime: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9.5 5 2.5-5 2.5z"/></svg>',
    comment: '<svg viewBox="0 0 24 24"><path d="M20.5 11.5a8 8 0 0 1-11.7 7L3.5 20l1.5-4.6a8 8 0 1 1 15.5-3.9z"/></svg>',
    heart: '<svg viewBox="0 0 24 24"><path d="M12 20.5S3.5 15.4 3.5 9.2A4.7 4.7 0 0 1 12 6.6a4.7 4.7 0 0 1 8.5 2.6c0 6.2-8.5 11.3-8.5 11.3z"/></svg>'
  };
  const GRADS = [['#feda75', '#d62976'], ['#4f5bd5', '#962fbf'], ['#00c6ff', '#0072ff'],
    ['#f7971e', '#ff3040'], ['#11998e', '#38ef7d'], ['#ee0979', '#ff6a00']];
  const hash = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) >>> 0; return h; };
  const grad = (n) => { const g = GRADS[n % GRADS.length]; return 'linear-gradient(135deg,' + g[0] + ',' + g[1] + ')'; };
  const avatar = (name, size) => {
    const src = getAvatar(name);
    const cls = 'soc-av' + (size ? ' ' + size : '');
    return src
      ? `<span class="${cls}"><img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer"></span>`
      : `<span class="${cls}" style="background:${grad(hash(name))}">${esc(Array.from(String(name))[0] || '?').toUpperCase()}</span>`;
  };
  const userLink = (name) => '/c/u/' + encodeURIComponent(name);

  const bottomBar = (me, active, loc) => {
    const item = (key, href, icon, label) =>
      `<a href="${href}" class="${active === key ? 'on' : ''}" aria-label="${label}">${ICON[icon]}</a>`;
    return `<nav class="soc-bar">${item('home', '/c', 'home', 'Accueil')}${item('explore', '/c/explore', 'search', 'Explorer')}` +
      `${item('new', '/c/new', 'plus', 'Publier')}${item('me', me ? userLink(me.username) : '/login', 'user', 'Profil')}` +
      `${item('anime', '/', 'anime', (loc && loc.spaces && loc.spaces.anime) || 'Vidéos')}` +
      `${loc && loc.waChannel ? `<a href="${esc(loc.waChannel)}" class="wa" target="_blank" rel="noopener" aria-label="Chaîne WhatsApp">${ICON.wa}</a>` : ''}</nav>`;
  };

  const page = (req, res, title, body, active) => {
    const me = meOf(req);
    res.app.render('partials/header', { ...res.locals, user: me, title }, (e1, head) => {
      if (e1) { console.error(e1); return res.status(500).send('Erreur'); }
      res.app.render('partials/footer', { ...res.locals, user: me }, (e2, foot) => {
        if (e2) { console.error(e2); return res.status(500).send('Erreur'); }
        res.send(head + '<div class="soc">' + body + '</div><div class="soc-pad"></div>' +
          bottomBar(me, active, res.locals) + SCRIPT + foot);
      });
    });
  };

  // Vérifie le vrai contenu du fichier (pas seulement son extension)
  const sniff = (file, ext) => {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(16);
    fs.readSync(fd, b, 0, 16, 0);
    fs.closeSync(fd);
    if (ext === 'jpg' || ext === 'jpeg') return b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF;
    if (ext === 'png') return b.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47]));
    if (ext === 'gif') return b.slice(0, 3).toString() === 'GIF';
    if (ext === 'webp') return b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP';
    if (ext === 'mp4' || ext === 'mov') return b.slice(4, 8).toString() === 'ftyp';
    if (ext === 'webm') return b.slice(0, 4).equals(Buffer.from([0x1A, 0x45, 0xDF, 0xA3]));
    return false;
  };

  // ---------- Requêtes ----------
  const POST_SELECT = `
    SELECT p.id, p.user_id, p.text, p.media, p.media_type, p.created_at, u.username,
      (SELECT COUNT(*) FROM post_likes l WHERE l.post_id = p.id) + p.bonus_likes AS likes,
      (SELECT COUNT(*) FROM post_views v WHERE v.post_id = p.id) + p.bonus_views AS views,
      (SELECT COUNT(*) FROM post_comments c JOIN users cu ON cu.id = c.user_id AND cu.banned = 0 WHERE c.post_id = p.id) AS comments,
      EXISTS(SELECT 1 FROM post_likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked
    FROM posts p JOIN users u ON u.id = p.user_id AND u.banned = 0`;
  const FOLLOWERS = `((SELECT COUNT(*) FROM follows f WHERE f.followed_id = u.id) + u.bonus_followers)`;

  const removeMediaFile = (media) => {
    if (!media) return;
    const [uid, file] = String(media).split('/');
    if (/^\d+$/.test(uid) && FILE_RE.test(file)) fs.unlink(path.join(ROOT, uid, file), () => {});
  };

  // ---------- Vues : une personne = une vue par publication (hors l'auteur) ----------
  const viewerKey = (req) => {
    const me = meOf(req);
    if (me) return 'u' + me.id;
    const m = (req.headers.cookie || '').match(/(?:^|; )vid=([^;]*)/);
    return m ? 'g' + m[1].slice(0, 40) : null;
  };
  const recordViews = (req, posts) => {
    const key = viewerKey(req), me = meOf(req);
    if (!key) return;
    const ins = db.prepare('INSERT OR IGNORE INTO post_views (post_id, viewer) VALUES (?, ?)');
    for (const p of posts) {
      if (me && me.id === p.user_id) continue;
      try { if (ins.run(p.id, key).changes) p.views += 1; } catch (e) {}
    }
  };

  // ---------- Affichage ----------
  // Une publication, comme sur Instagram : avatar, média pleine largeur, cœur, J'aime, légende
  const card = (p, me, detail) => {
    const admin = isAdminUser(me);
    const own = me && me.id === p.user_id;
    let media;
    if (p.media && p.media_type === 'video')
      media = `<video class="soc-media" src="/c/media/${esc(p.media)}" controls preload="metadata" playsinline></video>`;
    else if (p.media)
      media = `<img class="soc-media" src="/c/media/${esc(p.media)}" loading="lazy" alt="">`;
    else
      media = `<div class="soc-textpost" style="background:${grad(p.id)}"><span>${esc(p.text)}</span></div>`;
    const caption = p.media && p.text
      ? `<p class="soc-cap"><a href="${userLink(p.username)}"><strong>${esc(p.username)}</strong></a> ${esc(p.text)}</p>` : '';
    const items = (me && !own ? `<button data-act="report" data-id="${p.id}">Signaler</button>` : '') +
      (canBoost(me) ? `<button data-act="boost" data-id="${p.id}">🚀 Booster</button>` : '') +
      (own || admin ? `<button class="danger" data-act="delete" data-id="${p.id}">Supprimer</button>` : '');
    const menu = items ? `<details class="soc-menu"><summary>⋯</summary><div>${items}</div></details>` : '';
    return `<article class="soc-post" id="p${p.id}">
  <header class="soc-head">
    <a class="soc-user" href="${userLink(p.username)}">${avatar(p.username, 'sm')}<strong>${esc(p.username)}</strong></a>
    <span class="soc-time">${esc(ago(p.created_at))}${admin ? ' · #' + p.id : ''}</span>
    ${menu}
  </header>
  ${media}
  <div class="soc-actions">
    <button class="soc-ic soc-heart${p.liked ? ' on' : ''}" data-act="like" data-id="${p.id}" aria-label="J'aime">${ICON.heart}</button>
    <a class="soc-ic" href="/c/p/${p.id}#comments" aria-label="Commentaires">${ICON.comment}</a>
  </div>
  <div class="soc-likes"><strong class="n">${fmtN(p.likes)}</strong> J'aime · 👁 <strong class="vn">${fmtN(p.views)}</strong> vue${p.views > 1 ? 's' : ''}</div>
  ${caption}
  ${!detail && p.comments > 0 ? `<a class="soc-viewc" href="/c/p/${p.id}#comments">Voir les ${fmtN(p.comments)} commentaire${p.comments > 1 ? 's' : ''}</a>` : ''}
</article>`;
  };

  const commentHtml = (c, me, postOwnerId) => {
    const canDel = me && (me.id === c.user_id || me.id === postOwnerId || isAdminUser(me));
    return `<div class="soc-comment" id="c${c.id}">${avatar(c.username, 'sm')}
  <div class="cb"><p><a href="${userLink(c.username)}"><strong>${esc(c.username)}</strong></a> ${esc(c.text)}</p><span class="soc-time">${esc(ago(c.created_at))}</span></div>
  ${canDel ? `<button class="soc-cdel" data-act="cdelete" data-id="${c.id}" aria-label="Supprimer">✕</button>` : ''}</div>`;
  };

  // Miniature carrée (grilles du profil et d'Explorer)
  const tile = (p) => {
    let inner;
    if (p.media && p.media_type === 'video')
      inner = `<video src="/c/media/${esc(p.media)}#t=0.1" preload="metadata" muted playsinline></video><span class="soc-badge">▶</span>`;
    else if (p.media) inner = `<img src="/c/media/${esc(p.media)}" loading="lazy" alt="">`;
    else inner = `<span class="soc-tiletext" style="background:${grad(p.id)}">${esc(String(p.text).slice(0, 80))}</span>`;
    return `<a class="soc-tile" href="/c/p/${p.id}">${inner}<span class="soc-tilelikes">♥ ${fmtN(p.likes)} · 👁 ${fmtN(p.views)}${p.comments > 0 ? ' · 💬 ' + fmtN(p.comments) : ''}</span></a>`;
  };

  const SCRIPT = `<script>
(function(){
  function post(url){ return fetch(url,{method:'POST',headers:{'x-req':'1'}}); }
  var cf = document.getElementById('cform');
  if (cf) cf.addEventListener('submit', async function(e){
    e.preventDefault();
    var t = document.getElementById('ctext'), v = t.value.trim(); if (!v) return;
    try {
      var r = await fetch('/c/comment/'+cf.dataset.id, { method: 'POST',
        headers: { 'x-req': '1', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'text=' + encodeURIComponent(v) });
      if (r.status === 401) { location.href = '/login'; return; }
      var j = await r.json(); if (!r.ok) { alert(j.error || 'Erreur'); return; }
      document.getElementById('clist').insertAdjacentHTML('beforeend', j.html);
      t.value = ''; var em = document.getElementById('cempty'); if (em) em.remove();
    } catch (err) { alert('Erreur de connexion'); }
  });
  document.addEventListener('dblclick', function(e){
    var m = e.target.closest('.soc-media,.soc-textpost'); if(!m) return;
    var h = m.closest('.soc-post').querySelector('.soc-heart');
    if (h && !h.classList.contains('on')) h.click();
  });
  document.addEventListener('click', async function(e){
    var b = e.target.closest('button[data-act]'); if(!b) return;
    var act = b.dataset.act, id = b.dataset.id;
    try {
      if (act === 'like') {
        var r = await post('/c/like/'+id); if (r.status === 401) { location.href = '/login'; return; }
        var j = await r.json(); b.classList.toggle('on', j.liked);
        var n = b.closest('.soc-post').querySelector('.soc-likes .n'); if (n) n.textContent = j.likesText;
      } else if (act === 'follow') {
        var r2 = await post('/c/follow/'+id); if (r2.status === 401) { location.href = '/login'; return; }
        var j2 = await r2.json(); b.textContent = j2.following ? 'Abonné ✔' : 'Suivre';
        b.classList.toggle('on', j2.following);
        var el = document.getElementById('followers'); if (el) el.textContent = j2.followersText;
      } else if (act === 'delete') {
        if (!confirm('Supprimer cette publication ?')) return;
        var r3 = await post('/c/delete/'+id); if (r3.ok) { var a = document.getElementById('p'+id); if (a) a.remove(); }
      } else if (act === 'cdelete') {
        if (!confirm('Supprimer ce commentaire ?')) return;
        var r5 = await post('/c/comment-delete/'+id); if (r5.ok) { var c = document.getElementById('c'+id); if (c) c.remove(); }
      } else if (act === 'boost') {
        var bv = prompt('Vues à ajouter (ex. 500) :', '500'); if (bv === null) return;
        var bl = prompt('Likes à ajouter (0 = aucun) :', '0'); if (bl === null) return;
        var r6 = await fetch('/c/boost/'+id, { method: 'POST', headers: { 'x-req': '1', 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'views=' + encodeURIComponent(bv) + '&likes=' + encodeURIComponent(bl) });
        var j6 = await r6.json(); if (!r6.ok) { alert(j6.error || 'Erreur'); return; }
        var pp = document.getElementById('p'+id);
        if (pp) {
          var ln = pp.querySelector('.soc-likes .n'); if (ln) ln.textContent = j6.likesText;
          var vn = pp.querySelector('.soc-likes .vn'); if (vn) vn.textContent = j6.viewsText;
        }
        var dm = b.closest('details'); if (dm) dm.removeAttribute('open');
      } else if (act === 'report') {
        if (!confirm('Signaler cette publication aux admins ?')) return;
        var r4 = await post('/c/report/'+id); if (r4.ok) { b.textContent = 'Signalé ✔'; b.disabled = true; }
      }
    } catch (err) { alert('Erreur de connexion'); }
  });
})();
</script>`;

  // ---------- Pages ----------
  // Accueil : fil des publications (« Pour toi » = tout le monde, « Abonnements » = les comptes suivis)
  router.get('/', (req, res) => {
    const me = meOf(req);
    const tab = req.query.tab === 'following' ? 'following' : 'recent';
    if (tab === 'following' && !me) return loginReturn(req, res, () => {});
    const pageNo = Math.max(1, parseInt(req.query.page, 10) || 1);
    const offset = (pageNo - 1) * PER_PAGE;
    const myId = me ? me.id : 0;
    let sql = POST_SELECT, params = [myId];
    if (tab === 'following') { sql += ' WHERE p.user_id IN (SELECT followed_id FROM follows WHERE follower_id = ?)'; params.push(myId); }
    sql += ' ORDER BY p.id DESC LIMIT ? OFFSET ?';
    const rows = db.prepare(sql).all(...params, PER_PAGE + 1, offset);
    const more = rows.length > PER_PAGE;
    let body = `<div class="soc-top"><strong class="soc-brand">${esc(res.locals.spaces.community)}</strong>
  <div class="soc-switch"><a href="/c"${tab === 'recent' ? ' class="on"' : ''}>Pour toi</a><a href="/c?tab=following"${tab === 'following' ? ' class="on"' : ''}>Abonnements</a></div></div>`;
    const shown = rows.slice(0, PER_PAGE);
    recordViews(req, shown);
    body += shown.map((p) => card(p, me)).join('') ||
      `<p class="muted soc-empty">${tab === 'following'
        ? 'Abonne-toi à des comptes depuis Explorer pour voir leurs publications ici.' : 'Rien à afficher pour le moment.'}</p>`;
    if (more) body += `<p class="soc-more"><a class="btn" href="/c?tab=${tab}&page=${pageNo + 1}">Voir plus</a></p>`;
    page(req, res, res.locals.spaces.community, body, 'home');
  });

  // Explorer : recherche de comptes, comptes populaires et publications virales (les plus aimées)
  router.get('/explore', (req, res) => {
    const me = meOf(req);
    const q = String(req.query.q || '').trim().slice(0, 40);
    let body = `<form class="soc-search" action="/c/explore" method="get"><input name="q" value="${esc(q)}" placeholder="Rechercher un compte" autocomplete="off"></form>`;
    if (q) {
      const rows = db.prepare(`SELECT u.id, u.username, ${FOLLOWERS} AS followers FROM users u
        WHERE u.banned = 0 AND instr(lower(u.username), lower(?)) > 0
        ORDER BY followers DESC, u.username LIMIT 30`).all(q);
      body += rows.map((u) => `<a class="soc-acc" href="${userLink(u.username)}">${avatar(u.username)}
        <div><strong>${esc(u.username)}</strong><span class="muted">${fmtN(u.followers)} abonnés</span></div></a>`).join('') ||
        '<p class="muted soc-empty">Aucun compte trouvé.</p>';
      return page(req, res, 'Explorer', body, 'explore');
    }
    const top = db.prepare(`SELECT u.id, u.username, ${FOLLOWERS} AS followers FROM users u
      WHERE u.banned = 0 ORDER BY followers DESC, u.id ASC LIMIT 12`).all();
    body += `<div class="soc-stories">${top.map((u) =>
      `<a href="${userLink(u.username)}">${avatar(u.username)}<span class="nm">${esc(u.username)}</span></a>`).join('')}</div>`;
    const rows = db.prepare(POST_SELECT + ' ORDER BY likes DESC, p.id DESC LIMIT 36').all(me ? me.id : 0);
    body += rows.length ? `<div class="soc-grid">${rows.map(tile).join('')}</div>`
      : '<p class="muted soc-empty">Aucune publication pour le moment.</p>';
    page(req, res, 'Explorer', body, 'explore');
  });

  // Une seule publication
  router.get('/p/:id', (req, res) => {
    const me = meOf(req);
    const p = db.prepare(POST_SELECT + ' WHERE p.id = ?').get(me ? me.id : 0, parseInt(req.params.id, 10) || 0);
    if (!p) return res.status(404).send('Publication introuvable');
    recordViews(req, [p]);
    const comments = db.prepare(`SELECT c.id, c.user_id, c.text, c.created_at, u.username FROM post_comments c
      JOIN users u ON u.id = c.user_id AND u.banned = 0 WHERE c.post_id = ? ORDER BY c.id ASC LIMIT 300`).all(p.id);
    const body = `<div class="soc-top"><strong class="soc-brand">Publication</strong></div>` + card(p, me, true) +
      `<section id="comments" class="soc-comments"><div id="clist">${comments.map((c) => commentHtml(c, me, p.user_id)).join('') ||
        '<p class="muted soc-empty" id="cempty">Aucun commentaire. Sois le premier !</p>'}</div>
  ${me ? `<form class="soc-cform" id="cform" data-id="${p.id}"><input id="ctext" maxlength="${MAX_COMMENT}" placeholder="Ajouter un commentaire…" autocomplete="off"><button type="submit">Publier</button></form>`
       : '<p class="muted soc-empty"><a href="/login">Connecte-toi</a> pour commenter.</p>'}</section>`;
    page(req, res, 'Publication', body, 'home');
  });

  router.get('/new', loginReturn, (req, res) => {
    const body = `<div class="soc-top"><strong class="soc-brand">Nouvelle publication</strong></div>
<div class="soc-form">
  <textarea id="txt" maxlength="${MAX_TEXT}" rows="4" placeholder="Écris quelque chose… (facultatif si tu ajoutes un fichier)"></textarea>
  <input id="file" type="file" accept="image/*,video/*">
  <div id="prev"></div>
  <small class="muted">Image jusqu'à ${Math.round(MAX_IMG / 1048576)} Mo, vidéo jusqu'à ${Math.round(MAX_VID / 1048576)} Mo et ${MAX_VIDEO_SEC} secondes.</small>
  <progress id="bar" value="0" max="100" hidden></progress>
  <div id="msg" class="soc-msg"></div>
  <button id="send" class="btn">Publier</button>
</div>
<script>
(function(){
  var MAXI=${MAX_IMG}, MAXV=${MAX_VID}, MAXS=${MAX_VIDEO_SEC};
  var $=function(i){return document.getElementById(i)};
  function msg(t){ $('msg').textContent=t; }
  function send(f){
    var x=new XMLHttpRequest(); x.open('POST','/c/post');
    x.setRequestHeader('x-req','1'); x.setRequestHeader('x-text',encodeURIComponent($('txt').value.trim()));
    if(f) x.setRequestHeader('x-filename',encodeURIComponent(f.name));
    $('bar').hidden=!f; x.upload.onprogress=function(e){ if(e.lengthComputable) $('bar').value=e.loaded/e.total*100; };
    x.onload=function(){ var r={}; try{r=JSON.parse(x.responseText)}catch(e){}
      if(x.status===200){ location.href='/c'; } else { msg(r.error||'Erreur'); $('send').disabled=false; } };
    x.onerror=function(){ msg('Connexion impossible'); $('send').disabled=false; };
    x.send(f||null);
  }
  $('file').onchange=function(){
    var f=this.files[0], p=$('prev'); p.innerHTML=''; if(!f) return;
    var el=document.createElement(/^video\\//.test(f.type)?'video':'img'); el.src=URL.createObjectURL(f);
    if(el.tagName==='VIDEO'){ el.controls=true; el.muted=true; el.setAttribute('playsinline',''); }
    el.className='soc-media'; p.appendChild(el);
  };
  $('send').onclick=function(){
    var f=$('file').files[0]; msg('');
    if(!f && !$('txt').value.trim()) return msg('Écris un texte ou choisis un fichier.');
    $('send').disabled=true;
    if(!f) return send(null);
    var isVid=/^video\\//.test(f.type);
    if(!isVid && !/^image\\//.test(f.type)){ $('send').disabled=false; return msg('Choisis une image ou une vidéo.'); }
    if(f.size>(isVid?MAXV:MAXI)){ $('send').disabled=false; return msg('Fichier trop gros.'); }
    if(!isVid) return send(f);
    var v=document.createElement('video'); v.preload='metadata';
    v.onloadedmetadata=function(){ URL.revokeObjectURL(v.src);
      if(v.duration>MAXS){ $('send').disabled=false; return msg('Vidéo trop longue (max '+MAXS+' secondes).'); } send(f); };
    v.onerror=function(){ send(f); };
    v.src=URL.createObjectURL(f);
  };
})();
</script>`;
    page(req, res, 'Publier', body, 'new');
  });

  router.get('/u/:username', (req, res) => {
    const me = meOf(req);
    const u = db.prepare(`SELECT u.id, u.username, u.bio, u.whatsapp, u.coins, u.created_at, ${FOLLOWERS} AS followers,
        (SELECT COUNT(*) FROM follows f WHERE f.follower_id = u.id) AS following,
        (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id) AS posts
      FROM users u WHERE u.username = ? AND u.banned = 0`).get(req.params.username);
    if (!u) return res.status(404).send('Compte introuvable');
    const own = me && me.id === u.id;
    const iFollow = me ? Boolean(db.prepare('SELECT 1 FROM follows WHERE follower_id = ? AND followed_id = ?').get(me.id, u.id)) : false;
    const rows = db.prepare(POST_SELECT + ' WHERE p.user_id = ? ORDER BY p.id DESC LIMIT 60').all(me ? me.id : 0, u.id);
    const body = `<section class="soc-profile">
  <div class="soc-pr-top">${avatar(u.username, 'lg')}
    <div class="soc-stats">
      <div><strong>${fmtN(u.posts)}</strong><span>publications</span></div>
      <div><strong id="followers">${fmtN(u.followers)}</strong><span>abonnés</span></div>
      <div><strong>${fmtN(u.following)}</strong><span>abonnements</span></div>
    </div></div>
  <h1 class="soc-name">${esc(u.username)}</h1>
  ${u.bio ? `<p class="soc-bio">${esc(u.bio)}</p>` : ''}
  ${own || isAdminUser(me) ? `<p class="soc-coins">🪙 <strong>${fmtN(u.coins)}</strong> coins</p>` : ''}
  ${u.whatsapp && /^\d{8,15}$/.test(u.whatsapp) ? `<a class="soc-cta wa" href="https://wa.me/${u.whatsapp}" target="_blank" rel="noopener">💬 WhatsApp</a>` : ''}
  ${own ? '<a class="soc-cta" href="/profil">✏️ Modifier mon profil</a><a class="soc-cta" href="/c/new">Publier</a>'
        : `<button class="soc-cta follow${iFollow ? ' on' : ''}" data-act="follow" data-id="${u.id}">${iFollow ? 'Abonné ✔' : 'Suivre'}</button>`}
</section>` + (rows.length ? `<div class="soc-grid">${rows.map(tile).join('')}</div>`
        : '<p class="muted soc-empty">Aucune publication.</p>');
    page(req, res, u.username, body, own ? 'me' : 'explore');
  });

  // ---------- Publier (le fichier est envoyé tel quel dans le corps de la requête) ----------
  router.post('/post', needLogin, (req, res) => {
    const me = meOf(req);
    try {
      let text = '';
      try { text = decodeURIComponent(req.headers['x-text'] || ''); } catch (e) {}
      text = text.replace(/\r/g, '').trim().slice(0, MAX_TEXT);
      let orig = '';
      try { orig = decodeURIComponent(req.headers['x-filename'] || ''); } catch (e) {}
      const ext = path.extname(orig).slice(1).toLowerCase();
      const len = parseInt(req.headers['content-length'] || '0', 10);

      if (!isAdminUser(me)) {
        const n = db.prepare("SELECT COUNT(*) c FROM posts WHERE user_id = ? AND created_at > datetime('now', '-1 day')").get(me.id).c;
        if (n >= MAX_POSTS_DAY) { req.resume(); return json(res, 429, { error: 'Limite de ' + MAX_POSTS_DAY + ' publications par jour atteinte' }); }
      }

      if (!(len > 0)) {
        req.resume();
        if (!text) return json(res, 400, { error: 'Écris un texte ou choisis un fichier' });
        const r = db.prepare('INSERT INTO posts (user_id, text) VALUES (?, ?)').run(me.id, text);
        scheduleBackup();
        return json(res, 200, { id: Number(r.lastInsertRowid) });
      }

      const isImg = Boolean(IMG[ext]), isVid = Boolean(VID[ext]);
      if (!isImg && !isVid) { req.resume(); return json(res, 400, { error: 'Type de fichier non autorisé' }); }
      const max = isImg ? MAX_IMG : MAX_VID;
      if (len > max) { req.resume(); return json(res, 413, { error: 'Fichier trop gros (max ' + Math.round(max / 1048576) + ' Mo)' }); }

      const dir = path.join(ROOT, String(me.id));
      fs.mkdirSync(dir, { recursive: true });
      const fname = crypto.randomBytes(8).toString('hex') + '.' + ext;
      const file = path.join(dir, fname);
      const out = fs.createWriteStream(file);
      let size = 0, done = false;
      const fail = (code, error) => {
        if (done) return; done = true;
        out.destroy(); fs.unlink(file, () => {});
        json(res, code, { error });
      };
      req.on('data', (c) => { size += c.length; if (size > max) { fail(413, 'Fichier trop gros'); req.destroy(); } });
      req.on('aborted', () => { done = true; out.destroy(); fs.unlink(file, () => {}); });
      req.pipe(out);
      out.on('error', () => fail(500, 'Erreur disque'));
      out.on('finish', () => {
        if (done) return; done = true;
        let ok = false;
        try { ok = sniff(file, ext); } catch (e) {}
        if (!ok) { fs.unlink(file, () => {}); return json(res, 400, { error: 'Fichier invalide ou corrompu' }); }
        const r = db.prepare('INSERT INTO posts (user_id, text, media, media_type) VALUES (?, ?, ?, ?)')
          .run(me.id, text, me.id + '/' + fname, isImg ? 'image' : 'video');
        scheduleBackup();
        json(res, 200, { id: Number(r.lastInsertRowid) });
      });
    } catch (e) {
      console.error('Erreur publication:', e);
      if (!res.headersSent) json(res, 500, { error: 'Erreur serveur' });
    }
  });

  // ---------- Lecture des fichiers (avec lecture vidéo par morceaux) ----------
  router.get('/media/:uid/:file', (req, res) => {
    const { uid, file } = req.params;
    if (!/^\d+$/.test(uid) || !FILE_RE.test(file)) return res.status(404).send('Introuvable');
    const full = path.join(ROOT, uid, file);
    fs.stat(full, (err, st) => {
      if (err) return res.status(404).send('Introuvable');
      const h = {
        'Content-Type': MIME[file.split('.').pop()] || 'application/octet-stream',
        'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff'
      };
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      let start = 0, end = st.size - 1, code = 200;
      if (m && (m[1] || m[2])) {
        if (m[1] === '') start = Math.max(0, st.size - parseInt(m[2], 10));
        else { start = parseInt(m[1], 10); if (m[2]) end = Math.min(parseInt(m[2], 10), end); }
        if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
        code = 206; h['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
      }
      h['Content-Length'] = end - start + 1;
      res.writeHead(code, h);
      const rs = fs.createReadStream(full, { start, end });
      rs.on('error', () => res.destroy());
      res.on('close', () => rs.destroy());
      rs.pipe(res);
    });
  });

  // ---------- Actions : like, abonnement, suppression, signalement ----------
  router.post('/like/:id', needLogin, (req, res) => {
    const me = meOf(req);
    const p = db.prepare('SELECT id FROM posts WHERE id = ?').get(req.params.id);
    if (!p) return json(res, 404, { error: 'Introuvable' });
    const had = db.prepare('SELECT 1 FROM post_likes WHERE post_id = ? AND user_id = ?').get(p.id, me.id);
    if (had) db.prepare('DELETE FROM post_likes WHERE post_id = ? AND user_id = ?').run(p.id, me.id);
    else db.prepare('INSERT OR IGNORE INTO post_likes (post_id, user_id) VALUES (?, ?)').run(p.id, me.id);
    const likes = db.prepare('SELECT (SELECT COUNT(*) FROM post_likes WHERE post_id = ?) + bonus_likes AS n FROM posts WHERE id = ?').get(p.id, p.id).n;
    scheduleBackup();
    json(res, 200, { liked: !had, likes, likesText: fmtN(likes) });
  });

  router.post('/follow/:id', needLogin, (req, res) => {
    const me = meOf(req);
    const t = db.prepare('SELECT id FROM users WHERE id = ? AND banned = 0').get(req.params.id);
    if (!t) return json(res, 404, { error: 'Introuvable' });
    if (t.id === me.id) return json(res, 400, { error: 'Tu ne peux pas t\'abonner à toi-même' });
    const had = db.prepare('SELECT 1 FROM follows WHERE follower_id = ? AND followed_id = ?').get(me.id, t.id);
    if (had) db.prepare('DELETE FROM follows WHERE follower_id = ? AND followed_id = ?').run(me.id, t.id);
    else db.prepare('INSERT OR IGNORE INTO follows (follower_id, followed_id) VALUES (?, ?)').run(me.id, t.id);
    const followers = db.prepare(`SELECT ${FOLLOWERS} AS n FROM users u WHERE u.id = ?`).get(t.id).n;
    scheduleBackup();
    json(res, 200, { following: !had, followers, followersText: fmtN(followers) });
  });

  router.post('/delete/:id', needLogin, (req, res) => {
    const me = meOf(req);
    const p = db.prepare('SELECT id, user_id, media FROM posts WHERE id = ?').get(req.params.id);
    if (!p) return json(res, 404, { error: 'Introuvable' });
    if (p.user_id !== me.id && !isAdminUser(me)) return json(res, 403, { error: 'Interdit' });
    db.prepare('DELETE FROM posts WHERE id = ?').run(p.id);
    removeMediaFile(p.media);
    scheduleBackup();
    json(res, 200, { ok: true });
  });

  router.post('/report/:id', needLogin, (req, res) => {
    const me = meOf(req);
    const p = db.prepare('SELECT id FROM posts WHERE id = ?').get(req.params.id);
    if (!p) return json(res, 404, { error: 'Introuvable' });
    db.prepare('INSERT OR IGNORE INTO reports (post_id, user_id) VALUES (?, ?)').run(p.id, me.id);
    json(res, 200, { ok: true });
  });

  router.post('/comment/:id', needLogin, (req, res) => {
    const me = meOf(req);
    const p = db.prepare('SELECT id, user_id FROM posts WHERE id = ?').get(req.params.id);
    if (!p) return json(res, 404, { error: 'Introuvable' });
    const text = String((req.body && req.body.text) || '').replace(/\s+/g, ' ').trim().slice(0, MAX_COMMENT);
    if (!text) return json(res, 400, { error: 'Écris un commentaire' });
    if (!isAdminUser(me)) {
      const n = db.prepare("SELECT COUNT(*) c FROM post_comments WHERE user_id = ? AND created_at > datetime('now', '-1 hour')").get(me.id).c;
      if (n >= MAX_COMMENTS_HOUR) return json(res, 429, { error: 'Trop de commentaires, réessaie plus tard' });
    }
    const r = db.prepare('INSERT INTO post_comments (post_id, user_id, text) VALUES (?, ?, ?)').run(p.id, me.id, text);
    const c = db.prepare('SELECT c.id, c.user_id, c.text, c.created_at, u.username FROM post_comments c JOIN users u ON u.id = c.user_id WHERE c.id = ?').get(r.lastInsertRowid);
    scheduleBackup();
    json(res, 200, { id: c.id, html: commentHtml(c, me, p.user_id) });
  });

  router.post('/comment-delete/:id', needLogin, (req, res) => {
    const me = meOf(req);
    const c = db.prepare('SELECT c.id, c.user_id, p.user_id AS owner FROM post_comments c JOIN posts p ON p.id = c.post_id WHERE c.id = ?').get(req.params.id);
    if (!c) return json(res, 404, { error: 'Introuvable' });
    if (c.user_id !== me.id && c.owner !== me.id && !isAdminUser(me)) return json(res, 403, { error: 'Interdit' });
    db.prepare('DELETE FROM post_comments WHERE id = ?').run(c.id);
    scheduleBackup();
    json(res, 200, { ok: true });
  });

  // ---------- Outils admin ----------
  const adminRedirect = (res, m) => res.redirect('/c/admin?msg=' + encodeURIComponent(m));
  const readAmount = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n !== 0 && Math.abs(n) <= 1e9 ? n : null;
  };

  router.get('/admin', requireAdmin, (req, res) => {
    const me = meOf(req);
    const reports = db.prepare(`
      SELECT p.id, p.text, p.media, u.username, COUNT(r.user_id) AS n
      FROM reports r JOIN posts p ON p.id = r.post_id JOIN users u ON u.id = p.user_id
      GROUP BY p.id ORDER BY n DESC, p.id DESC LIMIT 50`).all();
    const form = (action, fields, label) => `<form method="post" action="/c/admin/${action}" class="soc-form">
      ${fields}<button class="btn">${label}</button></form>`;
    const body = `<h1>Communauté — Admin</h1>
${req.query.msg ? `<p class="soc-msg">${esc(req.query.msg)}</p>` : ''}
<p class="muted">Un nombre négatif retire des abonnés, des likes ou des coins. Aucune limite pour les admins.</p>
<h2>Donner des abonnés</h2>
${form('followers', '<input name="username" placeholder="Pseudo du compte" required><input name="amount" type="number" placeholder="Nombre (ex. 1000)" required>', 'Envoyer')}
<h2>Donner des likes à une publication</h2>
${form('likes', '<input name="post_id" type="number" placeholder="N° de la publication (#12)" required><input name="amount" type="number" placeholder="Nombre de likes" required>', 'Envoyer')}
${canBoost(me) ? `<h2>🚀 Booster une publication</h2>
${form('boost', '<input name="post_id" type="number" placeholder="N° de la publication (#12)" required><input name="views" type="number" placeholder="Vues à ajouter (ex. 500)"><input name="likes" type="number" placeholder="Likes à ajouter (facultatif)">', 'Booster')}
<p class="muted">Astuce : sur n'importe quelle publication, ouvre le menu ⋯ puis « 🚀 Booster ».</p>` : ''}
<h2>Donner des coins</h2>
${form('coins', '<input name="username" placeholder="Pseudo du compte" required><input name="amount" type="number" placeholder="Nombre de coins" required>', 'Envoyer')}
<h2>Signalements (${reports.length})</h2>
${reports.map((r) => `<div class="soc-post"><p><strong>#${r.id}</strong> par ${esc(r.username)} — ${r.n} signalement(s)</p>
  ${r.text ? `<p class="soc-text">${esc(r.text)}</p>` : ''}${r.media ? `<p><a href="/c/media/${esc(r.media)}" target="_blank">Voir le fichier</a></p>` : ''}
  <form method="post" action="/c/admin/post/${r.id}/delete" class="soc-inline"><button class="soc-btn danger">Supprimer la publication</button></form>
  <form method="post" action="/c/admin/report/${r.id}/dismiss" class="soc-inline"><button class="soc-btn">Ignorer</button></form></div>`).join('') || '<p class="muted">Aucun signalement.</p>'}`;
    page(req, res, 'Admin Communauté', body);
  });

  router.post('/admin/followers', requireAdmin, (req, res) => {
    const n = readAmount(req.body.amount);
    const u = db.prepare('SELECT id FROM users WHERE username = ?').get(String(req.body.username || '').trim());
    if (!u) return adminRedirect(res, 'Compte introuvable');
    if (n === null) return adminRedirect(res, 'Nombre invalide');
    db.prepare('UPDATE users SET bonus_followers = MAX(0, bonus_followers + ?) WHERE id = ?').run(n, u.id);
    scheduleBackup();
    adminRedirect(res, 'Abonnés mis à jour (' + (n > 0 ? '+' : '') + n + ')');
  });

  router.post('/admin/likes', requireAdmin, (req, res) => {
    const n = readAmount(req.body.amount);
    const p = db.prepare('SELECT id FROM posts WHERE id = ?').get(parseInt(req.body.post_id, 10) || 0);
    if (!p) return adminRedirect(res, 'Publication introuvable');
    if (n === null) return adminRedirect(res, 'Nombre invalide');
    db.prepare('UPDATE posts SET bonus_likes = MAX(0, bonus_likes + ?) WHERE id = ?').run(n, p.id);
    scheduleBackup();
    adminRedirect(res, 'Likes mis à jour (' + (n > 0 ? '+' : '') + n + ')');
  });

  // Booster une publication : ajoute des vues et/ou des likes (négatif = retire)
  const amt = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && Math.abs(n) <= 1e9 ? n : 0; };
  const boost = (postId, v, l) => {
    db.prepare('UPDATE posts SET bonus_views = MAX(0, bonus_views + ?), bonus_likes = MAX(0, bonus_likes + ?) WHERE id = ?').run(v, l, postId);
    scheduleBackup();
  };

  router.post('/boost/:id', needLogin, (req, res) => {
    const me = meOf(req);
    if (!canBoost(me)) return json(res, 403, { error: 'Interdit' });
    const p = db.prepare('SELECT id FROM posts WHERE id = ?').get(req.params.id);
    if (!p) return json(res, 404, { error: 'Introuvable' });
    const v = amt(req.body && req.body.views), l = amt(req.body && req.body.likes);
    if (!v && !l) return json(res, 400, { error: 'Nombre invalide' });
    boost(p.id, v, l);
    const r = db.prepare(POST_SELECT + ' WHERE p.id = ?').get(me.id, p.id);
    json(res, 200, { likesText: fmtN(r.likes), viewsText: fmtN(r.views) });
  });

  router.post('/admin/boost', requireAdmin, (req, res) => {
    if (!canBoost(meOf(req))) return adminRedirect(res, 'Interdit');
    const p = db.prepare('SELECT id FROM posts WHERE id = ?').get(parseInt(req.body.post_id, 10) || 0);
    if (!p) return adminRedirect(res, 'Publication introuvable');
    const v = amt(req.body.views), l = amt(req.body.likes);
    if (!v && !l) return adminRedirect(res, 'Nombre invalide');
    boost(p.id, v, l);
    adminRedirect(res, 'Publication boostée (vues ' + (v > 0 ? '+' : '') + v + ', likes ' + (l > 0 ? '+' : '') + l + ')');
  });

  router.post('/admin/coins', requireAdmin, (req, res) => {
    const n = readAmount(req.body.amount);
    const u = db.prepare('SELECT id FROM users WHERE username = ?').get(String(req.body.username || '').trim());
    if (!u) return adminRedirect(res, 'Compte introuvable');
    if (n === null) return adminRedirect(res, 'Nombre invalide');
    db.prepare('UPDATE users SET coins = MAX(0, coins + ?) WHERE id = ?').run(n, u.id);
    scheduleBackup();
    adminRedirect(res, 'Coins mis à jour (' + (n > 0 ? '+' : '') + n + ')');
  });

  router.post('/admin/post/:id/delete', requireAdmin, (req, res) => {
    const p = db.prepare('SELECT id, media FROM posts WHERE id = ?').get(req.params.id);
    if (p) { db.prepare('DELETE FROM posts WHERE id = ?').run(p.id); removeMediaFile(p.media); scheduleBackup(); }
    adminRedirect(res, 'Publication supprimée');
  });

  router.post('/admin/report/:id/dismiss', requireAdmin, (req, res) => {
    db.prepare('DELETE FROM reports WHERE post_id = ?').run(req.params.id);
    adminRedirect(res, 'Signalements ignorés');
  });

  return router;
};
