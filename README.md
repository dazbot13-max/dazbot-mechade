# DazBot — édition Mechade

Bot WhatsApp orienté statuts (réactions auto, view-only, anti-delete, blocklist),
prêt pour Render Free + Supabase. Multi-instance via `BOT_ID`.

## Fonctionnalités principales

- 👁️ **View-Only** : marque les statuts comme vus sans les liker (toggle).
- ❤️ **Auto-Like** : réagit automatiquement aux statuts avec un emoji
  aléatoire ou fixé (`?dazemoji 🔥`).
- 🚫 **Blocklist persistante** : bloque des numéros (le bot ignore leurs statuts).
  Les bloqués survivent aux redémarrages — stockés dans Supabase.
- ❌ **Anti-Delete séparé** : deux toggles indépendants
  - `?antidelete on|off` — messages classiques (privé/groupe).
  - `?antidelete statut on|off` — statuts WhatsApp.
- 💾 **Persistance des toggles** : auto-like / view-only / anti-delete / blocklist
  sont sauvegardés dans Supabase et rechargés au démarrage. Plus besoin de
  les ré-activer après un redéploiement.
- 🔗 **Page /pair** : pairing dans le navigateur (QR ou Pairing Code 8 chiffres),
  protégée par mot de passe.
- 🚀 **Multi-instance via `BOT_ID`** : plusieurs bots partagent le même projet
  Supabase sans collision de session/keys.

## Architecture multi-instance (important)

Cette base de code est conçue pour faire tourner **plusieurs bots WhatsApp
simultanément** sur le même projet Supabase. Chaque instance a un `BOT_ID`
unique (ex: `mechade`, `jean`, `marie`) et **toutes ses clés Supabase sont
préfixées** par ce `BOT_ID`. Concrètement, dans la table `whatsapp_auth` :

| BOT_ID    | Clés écrites dans Supabase                                  |
| --------- | ----------------------------------------------------------- |
| `mechade` | `mechade:creds`, `mechade:pre-key-1`, `mechade:_dazbot_state` |
| `jean`    | `jean:creds`, `jean:pre-key-1`, `jean:_dazbot_state`        |

Pas de collision possible. Pour ajouter un nouveau bot : nouveau service
Render, nouvel `OWNER_*` et **nouveau `BOT_ID`** — c'est tout.

## Déploiement Render Free

### 1. Préparer Supabase

Crée un projet (ou réutilise un existant). Dans le SQL Editor :

```sql
CREATE TABLE IF NOT EXISTS whatsapp_auth (
  id   text PRIMARY KEY,
  data jsonb
);
```

Récupère ton `Project URL` et ta `service_role` key (Settings > API).

### 2. Fork ce repo

Sur GitHub, clique **Fork** sur ce repo (`dazbot13-max/dazbot-mechade`)
vers ton compte (ex: `prudencia753-hue`). Le fork est nécessaire pour
que Render puisse déployer depuis ton compte.

### 3. Créer le service Render

- Render → **New +** → **Web Service** → connecte ton fork.
- **Region** : Frankfurt (proche du serveur WhatsApp européen).
- **Branch** : `main`.
- **Runtime** : Docker (le `Dockerfile` est déjà fourni).
- **Instance Type** : **Free**.

### 4. Configurer les variables d'environnement

Dans Render > **Environment**, ajoute (cf. `.env.example` pour la liste complète) :

| Variable             | Exemple                                    | Notes |
| -------------------- | ------------------------------------------ | ----- |
| `PHONE_NUMBER`       | `22955724800`                              | Numéro WhatsApp à appairer (sans +) |
| `OWNER_NUMBER`       | `22955724800`                              | Owner pour les commandes |
| `OWNER_NAME`         | `Mechade`                                  | Affiché dans menu/banner |
| `BOT_ID`             | `mechade`                                  | **DIFFÉRENT** pour chaque instance ! |
| `BOT_BRANDING`       | `DAZBOT`                                   | Nom dans /pair et menu |
| `SUPABASE_URL`       | `https://xxx.supabase.co`                  | Project URL |
| `SUPABASE_KEY`       | `eyJ...`                                   | service_role key |
| `PAIR_PASSWORD`      | (random hex)                               | Mot de passe page /pair |
| `RENDER_URL`         | `https://dazbot-mechade.onrender.com`      | URL du service (auto-ping) |
| `USE_PAIRING_CODE`   | `true`                                     | Pairing code par défaut |

Génère un `PAIR_PASSWORD` aléatoire :
```bash
openssl rand -hex 12
```

### 5. Déployer + appairer

- Save → Render build et démarre le service (~2 min).
- Une fois `Your service is live` :
  ```
  https://dazbot-mechade.onrender.com/pair?key=<PAIR_PASSWORD>
  ```
- Choisis **Pairing Code** (plus simple) ou **QR Code**.
- Sur WhatsApp du téléphone à appairer : ⋮ → Appareils liés → Lier un appareil
  → **Lier avec un numéro** → entre le code 8 chiffres.
- Le code expire en 60 sec — refresh la page si besoin.

### 6. Keep-alive (UptimeRobot)

Render Free met le service en sommeil après 15 min d'inactivité. Pour éviter
ça, le bot s'auto-ping toutes les 5 min (cf `RENDER_URL`). Mais si le service
est en sleep au moment du ping, ça ne sert à rien — d'où l'intérêt d'un
ping externe :

- [UptimeRobot](https://uptimerobot.com) → New monitor → HTTP(s)
- URL : `https://dazbot-mechade.onrender.com`
- Interval : 5 min

## Commandes (préfixe par défaut `?`)

### Statuts
- `?dazstatus on|off` — auto-like ON/OFF (persiste après restart).
- `?dazview on|off|status` — view-only (vu sans liker).
- `?dazemoji <emoji>` — fixe l'emoji de réaction. `?dazemoji random` pour réseau aléatoire.

### Blocklist (persistée dans Supabase)
- `?dazblock <numéro>` — bloquer un numéro (statuts ignorés).
- `?dazblock list` — afficher les bloqués.
- `?dazblock remove <numéro>` — débloquer.
- `?dazblock clear` — tout vider.

### Anti-delete
- `?antidelete on|off` — messages classiques.
- `?antidelete statut on|off` — **séparé** : statuts WhatsApp.
- `?antidelete status` — voir l'état des deux.

### Système
- `?menu` — menu interactif par catégories (`?menu 3` pour la blocklist, etc.).
- `?ping` `?host` `?clear` — utilitaires.
- `?fb <url>` `?tiktok <url>` `?yt <recherche>` — downloaders.
- `?vv` `?vv2` `?nice` — décoder les vues uniques (répondre au message).
- `?tagall` — mentionner tous les membres d'un groupe.

## Local dev

```bash
git clone https://github.com/dazbot13-max/dazbot-mechade.git
cd dazbot-mechade
npm install
cp .env.example .env
# édite .env avec tes valeurs
node index.js
```

Le serveur écoute sur `http://localhost:3000/pair?key=<PAIR_PASSWORD>`.

## Crédits

Fork modifié de `JosiHackBot2` (par Josi). Réécriture multi-instance,
persistance Supabase, blocklist dynamique, anti-delete séparé, page /pair :
DazBot (`dazbot13-max`).
