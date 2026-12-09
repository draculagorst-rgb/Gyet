// Profil des membres : photo, pseudo, description, bouton WhatsApp (facultatif).
// Page : /profil · Photos envoyées : /avatar/<fichier> · Affiché sur le profil de la Communauté.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');

module.exports = function createProfile({ app, db, requireLogin, loginReturn, scheduleBackup, dataDir }) {
  const DIR = path.join(dataDir, 'uploads', 'avatars');
  fs.mkdirSync(DIR, { recursive: true });

  const EXT = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
  const FILE_RE = /^[a-f0-9]{16}\.[a-z0-9]{2,4}$/;
  const MAX_BIO = 300;
  const extOf = (n) => path.extname(String(n || '')).slice(1).toLowerCase();
  const clean = (v) => String(v || '').trim();
  const isUrl = (v) => /^https?:\/\/[^\s]+$/i.test(clean(v));
  const dropFile = (src) => {
    if (src && src.startsWith('/avatar/') && FILE_RE.test(path.basename(src)))
      fs.unlink(path.join(DIR, path.basename(src)), () => {});
  };

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, DIR),
      filename: (req, file, cb) => cb(null, crypto.randomBytes(8).toString('hex') + '.' + extOf(file.originalname))
    }),
    limits: { fileSize: 3 * 1048576, files: 1 },
    fileFilter: (req, file, cb) => cb(null, EXT.includes(extOf(file.originalname)))
  });

  // Photo d'un membre (mise en cache : appelée pour chaque avatar affiché dans la Communauté)
  const cache = new Map();
  const avatarFor = (username) => {
    if (cache.has(username)) return cache.get(username);
    const r = db.prepare('SELECT avatar FROM users WHERE username = ?').get(username);
    const v = (r && r.avatar) || null;
    cache.set(username, v);
    return v;
  };

  app.get('/avatar/:file', (req, res) => {
    if (!FILE_RE.test(req.params.file)) return res.status(404).send('Introuvable');
    const full = path.join(DIR, req.params.file);
    if (!fs.existsSync(full)) return res.status(404).send('Introuvable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(full);
  });

  const row = (id) => db.prepare('SELECT id, username, role, avatar, bio, whatsapp FROM users WHERE id = ?').get(id);

  app.get('/profil', loginReturn, (req, res) => {
    const p = row(req.session.user.id);
    res.render('profil', { p, ok: req.query.ok || null, error: null });
  });

  app.post('/profil', requireLogin, (req, res) => {
    upload.single('avatar_file')(req, res, (err) => {
      const f = req.file;
      const me = row(req.session.user.id);
      const typed = {
        ...me,
        username: clean(req.body.username) || me.username,
        bio: clean(req.body.bio).slice(0, MAX_BIO),
        whatsapp: clean(req.body.whatsapp)
      };
      const fail = (msg) => {
        if (f) fs.unlink(f.path, () => {});
        res.render('profil', { p: typed, ok: null, error: msg });
      };
      if (err) return fail(err.code === 'LIMIT_FILE_SIZE' ? 'Photo trop lourde (3 Mo maximum)' : "Erreur pendant l'envoi de la photo");

      // Pseudo
      const name = typed.username;
      if (name !== me.username) {
        if (me.role === 'owner') return fail('Le pseudo du propriétaire ne peut pas être changé ici (il est fixé par ADMIN_USER).');
        if (!/^[\p{L}\p{N}._-]{3,30}$/u.test(name)) return fail('Pseudo : 3 à 30 caractères (lettres, chiffres, point, tiret, underscore).');
        const taken = db.prepare('SELECT id FROM users WHERE lower(username) = lower(?) AND id != ?').get(name, me.id);
        if (taken) return fail('Ce pseudo est déjà utilisé.');
      }

      // WhatsApp (facultatif) : on garde seulement les chiffres
      let wa = typed.whatsapp.replace(/[\s().+-]/g, '');
      if (wa && !/^\d{8,15}$/.test(wa)) return fail('Numéro WhatsApp invalide : indique-le avec l\'indicatif du pays (ex. 50937000000).');

      // Photo : fichier envoyé > lien > on garde l'actuelle ; case « retirer »
      let avatar = me.avatar;
      const link = clean(req.body.avatar_url);
      if (f) avatar = '/avatar/' + f.filename;
      else if (req.body.remove_avatar === '1') avatar = null;
      else if (link) {
        if (!isUrl(link)) return fail('Le lien de la photo n\'est pas valide (https://...).');
        avatar = link;
      }

      try {
        db.prepare('UPDATE users SET username = ?, bio = ?, whatsapp = ?, avatar = ? WHERE id = ?')
          .run(name, typed.bio, wa || null, avatar, me.id);
      } catch (e) {
        return fail('Ce pseudo est déjà utilisé.');
      }
      if (avatar !== me.avatar) dropFile(me.avatar);
      req.session.user.username = name;
      cache.clear();
      scheduleBackup();
      res.redirect('/profil?ok=' + encodeURIComponent('Profil enregistré'));
    });
  });

  return { avatarFor };
};
