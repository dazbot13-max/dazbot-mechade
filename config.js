// config.js
//
// Toutes les valeurs sont surchargeables via variables d'environnement.
// Sur Render : Dashboard > ton service > Environment > Add Environment Variable.
// En local : crée un fichier .env (cf .env.example) et lance `node index.js`.

require('dotenv').config();

const env = (k, def = '') => (process.env[k] !== undefined ? process.env[k] : def);
const envBool = (k, def) => {
    const v = String(env(k, '')).toLowerCase().trim();
    if (v === '') return def;
    return ['1', 'true', 'yes', 'on', 'oui'].includes(v);
};
const envCsv = (k, def = []) => {
    const v = env(k, '');
    if (!v) return def;
    return v.split(',').map(s => s.trim()).filter(Boolean);
};

const phoneNumber = env('PHONE_NUMBER', '').replace(/\D/g, '');
const ownerNumber = env('OWNER_NUMBER', phoneNumber).replace(/\D/g, '');
const ownerName = env('OWNER_NAME', 'Owner');
const ownersExtra = envCsv('OWNERS', []).map(s => s.replace(/\D/g, ''));

const defaultEmojis = ["🩷", "❤️", "💙", "🖤", "🔥", "🤍", "💞", "💕", "💓", "💝", "🫶", "🌚", "🙂", "👀", "🥺", "😎", "🤩"];

module.exports = {
    // Préfixe par défaut des commandes (?ping, ?menu, etc.)
    prefix: env('PREFIX', '?'),

    // Liste des owners autorisés à exécuter les commandes (numéros sans +).
    owners: [...new Set([ownerNumber, ...ownersExtra].filter(Boolean))],
    ownerName,

    // Emojis utilisés pour réagir aux statuts (mode aléatoire).
    reactionEmojis: defaultEmojis,

    // Message auto envoyé en privé après réaction à un statut. Vide = désactivé.
    autoReplyMessage: env('AUTO_REPLY_MESSAGE', ''),

    // Liker mes propres statuts ?
    likeMyOwnStatus: envBool('LIKE_MY_OWN_STATUS', true),

    // Whitelist statique (CSV de numéros). Si non vide, on like UNIQUEMENT ceux-là.
    whitelist: envCsv('STATIC_WHITELIST', []).map(n => n.replace(/\D/g, '') + '@s.whatsapp.net'),
    // Blacklist statique (CSV de numéros). Numéros à ignorer définitivement.
    // Note : il existe AUSSI une blocklist DYNAMIQUE persistée dans Supabase
    // gérée par les commandes `?dazblock`. Les deux fusionnent au runtime.
    blacklist: envCsv('STATIC_BLACKLIST', []).map(n => n.replace(/\D/g, '') + '@s.whatsapp.net'),

    // Pairing Code (true) ou QR (false) au premier démarrage.
    usePairingCode: envBool('USE_PAIRING_CODE', true),

    // Numéro WhatsApp de l'appareil à appairer (sans +).
    phoneNumber,

    // Supabase (auth state cloud — REQUIS sur Render Free, FS éphémère).
    supabaseUrl: env('SUPABASE_URL', ''),
    supabaseKey: env('SUPABASE_KEY', ''),

    // BOT_ID = préfixe unique pour TOUTES les clés Supabase de cette instance.
    // Permet de faire tourner plusieurs bots (mechade, jean, etc.) sur le MÊME
    // projet Supabase sans qu'ils s'écrasent les sessions/keys/state.
    // Change cette valeur si tu déploies une nouvelle instance !
    botId: env('BOT_ID', 'dazbot').replace(/[^a-zA-Z0-9_-]/g, '_'),

    // Mot de passe protégeant la page web /pair (laisser vide = accès libre,
    // déconseillé en prod).
    pairPassword: env('PAIR_PASSWORD', ''),

    // URL publique de l'instance (ex Render). Active l'auto-ping anti-sleep.
    renderUrl: env('RENDER_URL', ''),

    // Envoyer un message « connecté ✅ » dans son propre chat au démarrage ?
    sendWelcomeMessage: envBool('SEND_WELCOME_MESSAGE', true),

    // Chat où envoyer les messages supprimés (anti-delete). Vide = chat avec soi-même.
    antiDeleteChat: env('ANTIDELETE_CHAT', '') || (phoneNumber ? `${phoneNumber}@s.whatsapp.net` : ''),

    // Branding affiché dans le menu, le banner et la page /pair.
    botBranding: env('BOT_BRANDING', 'DAZBOT'),
};
