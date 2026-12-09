# Queen Dada
Create by Mr Dracula Dev

Site de publication d'animes : fiches, épisodes vidéo, téléchargement, recherche par genre,
commentaires, notes, comptage des visiteurs, gestion des membres (promotion / bannissement)
et sauvegarde GitHub.

## Lancer en local
```bash
npm install
ADMIN_USER=dracula ADMIN_PASS=unMotDePasseSolide SESSION_SECRET=unePhrase node server.js
```
Puis ouvre http://localhost:3000

## Variables d'environnement (Render)
| Clé | Rôle |
|---|---|
| `ADMIN_USER` / `ADMIN_PASS` | compte propriétaire créé au premier démarrage |
| `SESSION_SECRET` | phrase secrète des sessions |
| `DATA_DIR` | `/data` (disque persistant Render) |
| `GITHUB_TOKEN` | token fine-grained, Contents : Read and write, uniquement sur le dépôt de sauvegarde |
| `GITHUB_BACKUP_REPO` | `TON_PSEUDO/otaku-backup` (dépôt PRIVÉ) |
| `BACKUP_INTERVAL_HOURS` | fréquence de la sauvegarde de sécurité (défaut 6) |
| `ANIME_MAX_VIDEO_MB` | taille max d'une vidéo envoyée depuis la galerie (défaut 2048) |
| `ANIME_MAX_IMAGE_MB` | taille max d'une photo envoyée depuis la galerie (défaut 25) |

Ne mets jamais le token ni les mots de passe dans le code ou sur GitHub.

## Sauvegarde GitHub
Fichier `data.json` dans le dépôt privé : membres, fiches d'animes, commentaires, notes.
Mise à jour à chaque changement (regroupée sur 15 s) et toutes les 6 h.
Si la base est vide au démarrage (disque perdu), tout est restauré automatiquement.
Les fichiers envoyés (vidéos, couvertures, photos, avatars, médias de la Communauté) sont sauvegardés à part,
en arrière-plan, comme fichiers joints des Releases (`media-1`, `media-2`…) du même dépôt privé : 2 Go max par fichier,
les nouveaux fichiers seulement, rien n'est supprimé. Si le disque est perdu, ils sont récupérés automatiquement au démarrage
(ou avec le bouton « Restaurer les fichiers » dans l'admin). Un fichier de plus de 2 Go ne peut pas être sauvegardé : garde ton MP4 d'origine.

## Vidéos
MP4 uniquement (H.264 + AAC), 2 Go max, pour la compatibilité Android et iPhone.
```bash
ffmpeg -i episode.mkv -c:v libx264 -c:a aac -movflags +faststart episode.mp4
```

## Envoyer depuis la galerie (admin)
- **Couverture** : formulaire de l'anime → choisir une image dans la galerie (ou coller un lien).
- **Épisode** : page « Épisodes & photos » → choisir une vidéo dans la galerie (mp4, webm, mov, m4v) ou coller un lien.
- **Photos** : même page → autant de photos que tu veux, plusieurs d'un coup, depuis la galerie et/ou par liens.
Les fichiers sont rangés dans `DATA_DIR/uploads/animemedia`.
