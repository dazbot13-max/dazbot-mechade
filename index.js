const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    downloadMediaMessage,
    generateForwardMessageContent,
    prepareWAMessageMedia,
    generateWAMessageFromContent
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const config = require('./config.js');
const NodeCache = require('node-cache');
const { createClient } = require('@supabase/supabase-js');
const useSupabaseAuthState = require('./supabaseAuth');
const dazState = require('./state.js');
const QRCode = require('qrcode');
const express = require('express');
const antiDelete = require('./antidelete.js');
const tagAll = require('./tagall.js');
const screenshot = require('./screenshot.js');
const facebook = require('./facebook.js');
const hostCmd = require('./host.js');
const youtube = require('./youtube.js');
const pingCmd = require('./ping.js');
const tiktok = require('./tiktok.js');



// --- HIDE LIBSIGNAL NOISE ---
const originalLog = console.log;
const originalError = console.error;
const noiseWords = [
    'Session error', 'Bad MAC', 'Closing session', 'prekey bundle', 'Failed to decrypt',
    'Decrypted message with closed session', 'Closing open session', 'Removing old closed session',
    '_chains', 'registrationId', 'currentRatchet', 'indexInfo', 'ephemeralKeyPair',
    'lastRemoteEphemeralKey', 'previousCounter', 'rootKey', 'baseKey', 'remoteIdentityKey',
    'SessionEntry', 'pendingPreKey', 'preKeyId', 'signedKeyId'
];
function isNoise(args) {
    try {
        const str = args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
        return noiseWords.some(w => str.includes(w));
    } catch (e) { return false; }
}
console.log = function (...args) { if (isNoise(args)) return; originalLog.apply(console, args); };
console.error = function (...args) { if (isNoise(args)) return; originalError.apply(console, args); };

// Setup memory cache to avoid performance/duplicate issues internally for Baileys
const msgRetryCounterCache = new NodeCache();

// --- STATE & CACHE ---
const reactedStatusCache = new Set();
const CACHE_MAX_SIZE = 1000;
let botStartTime = Math.floor(Date.now() / 1000);

let activeSocket = null;

// État pour la page web /pair (cf serveur Express plus bas).
const pairState = {
    connected: false,
    qr: null,
    qrAt: 0,
    pairingCode: null,
    pairingCodeAt: 0,
    pairingCodePhone: null,
    error: null,
};

// Cache des messages envoyés par le bot (pour la commande ?clear)
const botMessageCache = new Map();
const BOT_MSG_CACHE_LIMIT = 200;

function trackBotMessage(remoteJid, msgId) {
    if (!botMessageCache.has(remoteJid)) botMessageCache.set(remoteJid, []);
    const list = botMessageCache.get(remoteJid);
    list.push(msgId);
    if (list.length > BOT_MSG_CACHE_LIMIT) list.shift();
}

// Helper to check if a number is allowed based on whitelist and blacklist
// (statique config.* + dynamique blocklist persistée via state.js).
function isAllowed(jid) {
    if (config.blacklist && config.blacklist.length > 0) {
        if (config.blacklist.includes(jid)) return false;
    }
    if (dazState.isBlocked(jid)) return false;
    if (config.whitelist && config.whitelist.length > 0) {
        return config.whitelist.includes(jid);
    }
    return true;
}

async function connectToWhatsApp() {
    if (!config.supabaseUrl || !config.supabaseKey) {
        console.error('[FATAL] SUPABASE_URL et SUPABASE_KEY sont requis. Configure-les dans Render > Environment.');
        process.exit(1);
    }
    if (!config.botId) {
        console.error('[FATAL] BOT_ID est requis (ex: BOT_ID=mechade).');
        process.exit(1);
    }

    const supabase = createClient(config.supabaseUrl, config.supabaseKey);

    console.log(`[INFO] Loading WhatsApp Session from Supabase Cloud... [BOT_ID=${config.botId}]`);
    const { state, saveCreds } = await useSupabaseAuthState(supabase, config.botId, 'whatsapp_auth');

    // Charger l'état persistant (toggles, blocklist) avant la 1ère connexion.
    await dazState.init(config.supabaseUrl, config.supabaseKey, config.botId, 'whatsapp_auth');

    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`[INFO] Using WhatsApp v${version.join('.')}, isLatest: ${isLatest}`);

    const logger = pino({ level: 'silent' });

    const socket = makeWASocket({
        version,
        logger,
        // printQRInTerminal est déprécié + coûteux côté Render Free. On utilise /pair.
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        msgRetryCounterCache,
        // Désactivé : génère des previews HTTP coûteux sur 0.1 vCPU.
        generateHighQualityLinkPreview: false,
        markOnlineOnConnect: false,
        // Sync history initial désactivé → bot prêt plus vite après pairing
        // et pas de gros traitement crypto au boot.
        syncFullHistory: false,
        keepAliveIntervalMs: 25_000,
        connectTimeoutMs: 120_000,
        retryRequestDelayMs: 2000,
        maxMsgRetryCount: 5
    });

    activeSocket = socket;

    socket.ev.on('creds.update', saveCreds);

    // --- ANTI-DELETE LOGIC ---
    // On passe l'objet state pour que antidelete.js puisse séparer
    // anti-delete messages classiques vs anti-delete des STATUTS.
    socket.ev.on('messages.update', (update) => {
        antiDelete.handleUpdate(socket, update, dazState);
    });

    // Handle pairing code (premier démarrage uniquement)
    if (config.usePairingCode && !state.creds.me) {
        if (!config.phoneNumber) {
            console.error('[ERROR] PHONE_NUMBER requis dans .env / Render Environment.');
            process.exit(1);
        }

        setTimeout(async () => {
            try {
                const code = await socket.requestPairingCode(config.phoneNumber);
                pairState.pairingCode = code;
                pairState.pairingCodeAt = Date.now();
                pairState.pairingCodePhone = config.phoneNumber;
                console.log(`\n========================================`);
                console.log(`[ACTION REQUIRED] Your Pairing Code: ${code}`);
                console.log(`========================================\n`);
            } catch (err) {
                console.error('[ERROR] Failed to request pairing code:', err);
            }
        }, 3000);
    }

    let reconnectAttempts = 0;

    socket.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            pairState.qr = qr;
            pairState.qrAt = Date.now();
            console.log('[QR-CODE] Un nouveau QR Code est disponible (valide ~20s). Voir /pair.');
        }

        if (connection === 'close') {
            const statusCode = (lastDisconnect?.error)?.output?.statusCode;
            const isLoggedOut = statusCode === DisconnectReason.loggedOut;
            const isConflict = statusCode === 440;
            const is401 = statusCode === 401;
            const shouldReconnect = !isLoggedOut;

            pairState.connected = false;

            console.log('[INFO] Connection closed, code:', statusCode, '| Reconnecting:', shouldReconnect);

            if (shouldReconnect) {
                reconnectAttempts++;
                let baseDelay = 10_000;
                if (isConflict) baseDelay = 30_000;
                if (is401) baseDelay = 5_000;
                const backoff = Math.min(baseDelay * Math.pow(1.5, reconnectAttempts - 1), 120_000);
                const reason = isConflict ? ' (conflit)' : is401 ? ' (invalide, retry)' : '';
                console.log(`[INFO] Reconnexion dans ${Math.round(backoff / 1000)}s (tentative #${reconnectAttempts})${reason}...`);
                setTimeout(() => connectToWhatsApp(), backoff);
            } else {
                console.log('[INFO] Session déconnectée (loggedOut). Nettoyez Supabase.');
            }
        } else if (connection === 'open') {
            reconnectAttempts = 0;
            botStartTime = Math.floor(Date.now() / 1000);
            pairState.connected = true;
            pairState.qr = null;
            pairState.pairingCode = null;
            pairState.error = null;
            console.log('[INFO] Successfully connected to WhatsApp!');

            const s = dazState.get();
            const botJid = socket.user.id.split(':')[0] + '@s.whatsapp.net';
            const welcomeMsg = `╭───〔 🤖 *${config.botBranding}* 〕───⬣\n` +
                `│ ߷ *Etat*       ➜ Connecté ✅\n` +
                `│ ߷ *Auto-Like*  ➜ ${s.autoLike ? 'ON' : 'OFF'}\n` +
                `│ ߷ *View-Only*  ➜ ${s.viewOnly ? 'ON' : 'OFF'}\n` +
                `│ ߷ *AntiDelete* ➜ msg:${s.antiDeleteEnabled ? 'ON' : 'OFF'} statut:${s.antiDeleteStatusEnabled ? 'ON' : 'OFF'}\n` +
                `│ ߷ *Bloqués*    ➜ ${(s.blockedNumbers || []).length} numéro(s)\n` +
                `╰──────────────⬣`;
            console.log(welcomeMsg);
            try {
                if (config.sendWelcomeMessage) {
                    await socket.sendMessage(botJid, { text: welcomeMsg });
                    console.log('[INFO] Système synchronisé.');
                }
            } catch (e) { }
        }
    });

    socket.ev.on('messages.upsert', async (m) => {
        try {
            // Tracker uniquement les vrais messages texte/média envoyés par le bot.
            // On évite Object.keys() qui est cher : on regarde juste si une clé connue est présente.
            const TRACKED_TYPES = ['conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage'];
            for (const msg of m.messages) {
                if (!msg.key.fromMe || !msg.key.remoteJid || !msg.key.id || !msg.message) continue;
                for (const t of TRACKED_TYPES) {
                    if (msg.message[t]) { trackBotMessage(msg.key.remoteJid, msg.key.id); break; }
                }
            }

            // Capturer pour l'Anti-Delete : fire-and-forget (pas await) — le caching n'a
            // pas besoin de bloquer le traitement des commandes ni des statuts.
            antiDelete.handleUpsert(socket, m, dazState).catch(() => {});

            const msg = m.messages[0];
            if (!msg || !msg.message) return;

            const remoteJid = msg.key.remoteJid;
            const participantJid = msg.key.participant;

            // --- ANTI VUE UNIQUE ---
            let isViewOnce = false;
            let messageTypeStr = "Media";
            const viewOnceKey = Object.keys(msg.message || {}).find(k => k.toLowerCase().includes('viewonce'));
            if (viewOnceKey) {
                isViewOnce = true;
                const actualInnerMsg = msg.message[viewOnceKey]?.message;
                if (actualInnerMsg) messageTypeStr = Object.keys(actualInnerMsg)[0];
            } else {
                for (const key of ['imageMessage', 'videoMessage', 'audioMessage']) {
                    if (msg.message?.[key]?.viewOnce) {
                        isViewOnce = true;
                        messageTypeStr = key;
                        break;
                    }
                }
            }

            if (isViewOnce) {
                try {
                    const senderPhoneNumber = (participantJid || remoteJid).split('@')[0];
                    const ownerJid = socket.user.id.split(':')[0] + '@s.whatsapp.net';
                    const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: socket.updateMediaMessage });
                    const caption = `👁️ *VUE UNIQUE DÉTECTÉE*\n👤 +${senderPhoneNumber}`;
                    if (messageTypeStr.includes('image')) await socket.sendMessage(ownerJid, { image: buffer, caption });
                    else if (messageTypeStr.includes('video')) await socket.sendMessage(ownerJid, { video: buffer, caption });
                    else if (messageTypeStr.includes('audio')) await socket.sendMessage(ownerJid, { audio: buffer, mimetype: 'audio/mpeg', ptt: true });
                } catch (e) { console.error("[ERROR] Anti-View-Once failed"); }
            }

            // --- FILTERS ---
            const isStatus = remoteJid === 'status@broadcast';

            // --- GRACE PERIOD FOR STATUSES (OFFLINE CATCH-UP) ---
            if (msg.messageTimestamp) {
                const msgTime = typeof msg.messageTimestamp === 'object' && msg.messageTimestamp.toNumber ? msg.messageTimestamp.toNumber() : Number(msg.messageTimestamp);

                if (isStatus) {
                    const thirtyMinutes = 30 * 60;
                    if (msgTime < (botStartTime - thirtyMinutes)) return;
                } else {
                    const fiveMinutes = 5 * 60;
                    if (msgTime < (botStartTime - fiveMinutes)) return;
                }
            }

            if (!isStatus && m.type !== 'notify' && m.type !== 'append') return;

            const textContent = msg.message.conversation ||
                msg.message.extendedTextMessage?.text ||
                msg.message.imageMessage?.caption ||
                msg.message.videoMessage?.caption ||
                msg.message.documentMessage?.caption ||
                "";
            const textLower = textContent.trim().toLowerCase();
            const currentPrefix = config.prefix || "?";
            const isCmd = textLower.startsWith(currentPrefix);
            const cmd = isCmd ? textLower.slice(currentPrefix.length).split(/\s+/)[0] : '';
            const textArgs = isCmd ? textContent.slice(textContent.toLowerCase().indexOf(cmd) + cmd.length).trim() : '';

            // --- COMMANDS ---
            const senderJid = participantJid || remoteJid;
            const isOwner = msg.key.fromMe || (config.owners && config.owners.some(o => senderJid.includes(o)));

            if (isCmd) {
                console.log(`[DEBUG] Command detected: "${textContent}" from ${senderJid} (isOwner: ${isOwner})`);
                if (!isOwner) console.log(`[SECURITY] Command denied for ${senderJid}`);
            }

            if (isOwner && isCmd) {
                const targetChat = (isStatus || msg.key.fromMe) ? (socket.user.id.split(':')[0] + '@s.whatsapp.net') : remoteJid;
                const s = dazState.get();

                if (cmd === 'josistatus' || cmd === 'dazstatus') {
                    const arg = textLower.split(/\s+/)[1];
                    if (arg === 'on') { await dazState.patch({ autoLike: true, viewOnly: false }); }
                    else if (arg === 'off') { await dazState.patch({ autoLike: false }); }

                    const ns = dazState.get();
                    const statusText = `📊 *STATUS BOT*\n` +
                        `- Auto-Like  : ${ns.autoLike ? "ON ✅" : "OFF ❌"}\n` +
                        `- View-Only  : ${ns.viewOnly ? "ON 👁️" : "OFF ❌"}\n` +
                        `- Emoji Fixé : ${ns.fixedEmoji || "Aléatoire 🎲"}\n` +
                        `- Bloqués    : ${(ns.blockedNumbers || []).length}`;

                    await socket.sendMessage(targetChat, { text: statusText }, { quoted: msg });
                } else if (cmd === 'josiview' || cmd === 'dazview') {
                    const arg = textLower.split(/\s+/)[1];
                    if (arg === 'on') {
                        await dazState.patch({ viewOnly: true, autoLike: false });
                        await socket.sendMessage(targetChat, { text: `[SYSTEM] View-Only : ON ✅` }, { quoted: msg });
                    } else if (arg === 'off') {
                        await dazState.patch({ viewOnly: false });
                        await socket.sendMessage(targetChat, { text: `[SYSTEM] View-Only : OFF ❌` }, { quoted: msg });
                    } else if (arg === 'status') {
                        await socket.sendMessage(targetChat, { text: `📊 Status View-Only: ${s.viewOnly ? "ON ✅" : "OFF ❌"}` }, { quoted: msg });
                    } else {
                        const newVal = !s.viewOnly;
                        await dazState.patch({ viewOnly: newVal, ...(newVal ? { autoLike: false } : {}) });
                        await socket.sendMessage(targetChat, { text: `[SYSTEM] View-Only : ${newVal ? "ON ✅" : "OFF ❌"}` }, { quoted: msg });
                    }
                } else if (cmd === 'josistatusuni' || cmd === 'dazemoji') {
                    const arg = textLower.split(/\s+/)[1];
                    if (!arg) {
                        await socket.sendMessage(targetChat, { text: `${currentPrefix}dazemoji <emoji> ou random` }, { quoted: msg });
                    } else if (arg === 'random') {
                        await dazState.patch({ fixedEmoji: null });
                        await socket.sendMessage(targetChat, { text: `✅ Mode Aléatoire 🎲` }, { quoted: msg });
                    } else {
                        const emoji = textContent.split(/\s+/)[1];
                        await dazState.patch({ fixedEmoji: emoji, autoLike: true, viewOnly: false });
                        await socket.sendMessage(targetChat, { text: `✅ Emoji fixé : ${emoji}` }, { quoted: msg });
                    }
                } else if (cmd === 'josiconnect' || cmd === 'dazconnect') {
                    const arg = textLower.split(/\s+/)[1];
                    if (arg === 'on') {
                        config.sendWelcomeMessage = true;
                        await socket.sendMessage(targetChat, { text: `✅ Message de connexion activé.` }, { quoted: msg });
                    } else if (arg === 'off') {
                        config.sendWelcomeMessage = false;
                        await socket.sendMessage(targetChat, { text: `❌ Message de connexion désactivé.` }, { quoted: msg });
                    }
                } else if (cmd === 'setprefix') {
                    const newPrefix = textArgs.split(/\s+/)[0];
                    if (newPrefix) {
                        config.prefix = newPrefix;
                        await socket.sendMessage(targetChat, { text: `✅ Préfixe changé pour '${newPrefix}' (à conserver via env var PREFIX dans Render).` }, { quoted: msg });
                    } else {
                        await socket.sendMessage(targetChat, { text: `❌ Spécifiez un préfixe, ex: ${currentPrefix}setprefix !` }, { quoted: msg });
                    }
                } else if (cmd === 'tagall') {
                    await tagAll.executeTagAll(socket, msg);
                } else if (cmd === 'ss') {
                    await screenshot.executeScreenshot(socket, msg);
                } else if (cmd === 'fb' || cmd === 'facebook' || cmd === 'fbdl') {
                    await facebook.executeFacebook(socket, msg);
                } else if (cmd === 'yt' || cmd === 'play' || cmd === 'song') {
                    await youtube.executeYouTube(socket, msg, 'audio');
                } else if (cmd === 'playvid' || cmd === 'ytv' || cmd === 'video') {
                    await youtube.executeYouTube(socket, msg, 'video');
                } else if (cmd === 'host') {
                    await hostCmd.executeHost(socket, msg, config);
                } else if (cmd === 'ping') {
                    await pingCmd.executePing(socket, msg);
                } else if (cmd === 'tiktok' || cmd === 'tk' || cmd === 'tt') {
                    await tiktok.executeTikTok(socket, msg);
                } else if (cmd === 'clear') {
                    const list = botMessageCache.get(targetChat) || [];
                    if (list.length === 0) {
                        await socket.sendMessage(targetChat, { text: "🧹 Aucun message du bot à supprimer." }, { quoted: msg });
                    } else {
                        let deleted = 0;
                        for (const msgId of list) {
                            try {
                                await socket.sendMessage(targetChat, {
                                    delete: { remoteJid: targetChat, id: msgId, fromMe: true }
                                });
                                deleted++;
                                await new Promise(r => setTimeout(r, 300));
                            } catch (e) { /* déjà supprimé ou expiré */ }
                        }
                        botMessageCache.set(targetChat, []);
                        await socket.sendMessage(targetChat, { text: `🧹 ${deleted} message(s) du bot supprimé(s).` }, { quoted: msg });
                    }
                } else if (cmd === 'antidelete') {
                    // ?antidelete on/off          → messages classiques (privé/groupe)
                    // ?antidelete statut on/off   → STATUTS WhatsApp (séparé)
                    // ?antidelete status          → afficher l'état (les deux)
                    const parts = textLower.split(/\s+/);
                    const sub = parts[1];
                    const sub2 = parts[2];

                    if (sub === 'statut' || sub === 'status' && (sub2 === 'on' || sub2 === 'off')) {
                        if (sub2 === 'on') {
                            await dazState.patch({ antiDeleteStatusEnabled: true });
                            await socket.sendMessage(targetChat, { text: `✅ Anti-Delete *des statuts* activé.` }, { quoted: msg });
                        } else if (sub2 === 'off') {
                            await dazState.patch({ antiDeleteStatusEnabled: false });
                            await socket.sendMessage(targetChat, { text: `❌ Anti-Delete *des statuts* désactivé.` }, { quoted: msg });
                        } else {
                            await socket.sendMessage(targetChat, { text: `Usage : ${currentPrefix}antidelete statut on|off` }, { quoted: msg });
                        }
                    } else if (sub === 'on') {
                        await dazState.patch({ antiDeleteEnabled: true });
                        await socket.sendMessage(targetChat, { text: `✅ Anti-Delete *messages* activé.` }, { quoted: msg });
                    } else if (sub === 'off') {
                        await dazState.patch({ antiDeleteEnabled: false });
                        await socket.sendMessage(targetChat, { text: `❌ Anti-Delete *messages* désactivé.` }, { quoted: msg });
                    } else if (sub === 'status' || sub === undefined) {
                        const ns = dazState.get();
                        await socket.sendMessage(targetChat, {
                            text: `📊 *Anti-Delete*\n` +
                                  `- Messages : ${ns.antiDeleteEnabled ? "ON ✅" : "OFF ❌"}\n` +
                                  `- Statuts  : ${ns.antiDeleteStatusEnabled ? "ON ✅" : "OFF ❌"}\n\n` +
                                  `Usage :\n` +
                                  `${currentPrefix}antidelete on|off            → messages classiques\n` +
                                  `${currentPrefix}antidelete statut on|off     → statuts WhatsApp`
                        }, { quoted: msg });
                    }
                } else if (cmd === 'dazblock' || cmd === 'block' || cmd === 'josiblock') {
                    // ?dazblock <numéro>
                    // ?dazblock list
                    // ?dazblock remove <numéro>
                    // ?dazblock clear
                    const parts = textArgs.split(/\s+/).filter(Boolean);
                    const sub = (parts[0] || '').toLowerCase();

                    if (!sub) {
                        await socket.sendMessage(targetChat, {
                            text: `📵 *Blocklist statuts*\n\n` +
                                  `Usage :\n` +
                                  `${currentPrefix}dazblock <numéro>          → bloquer (ne plus regarder ses statuts)\n` +
                                  `${currentPrefix}dazblock list              → afficher les bloqués\n` +
                                  `${currentPrefix}dazblock remove <numéro>   → débloquer\n` +
                                  `${currentPrefix}dazblock clear             → tout vider`
                        }, { quoted: msg });
                    } else if (sub === 'list') {
                        const list = dazState.blockList();
                        if (!list.length) {
                            await socket.sendMessage(targetChat, { text: `📵 Aucun numéro bloqué.` }, { quoted: msg });
                        } else {
                            const txt = `📵 *Numéros bloqués (${list.length})*\n` +
                                list.map((n, i) => `${i + 1}. +${n}`).join('\n');
                            await socket.sendMessage(targetChat, { text: txt }, { quoted: msg });
                        }
                    } else if (sub === 'remove' || sub === 'rm' || sub === 'unblock') {
                        const num = (parts[1] || '').replace(/\D/g, '');
                        if (!num) {
                            await socket.sendMessage(targetChat, { text: `❌ Spécifie un numéro. Ex: ${currentPrefix}dazblock remove 22912345678` }, { quoted: msg });
                        } else {
                            const ok = await dazState.blockRemove(num);
                            await socket.sendMessage(targetChat, { text: ok ? `✅ +${num} débloqué.` : `❌ +${num} n'était pas bloqué.` }, { quoted: msg });
                        }
                    } else if (sub === 'clear' || sub === 'reset') {
                        const n = await dazState.blockClear();
                        await socket.sendMessage(targetChat, { text: `🧹 ${n} numéro(s) débloqué(s).` }, { quoted: msg });
                    } else {
                        const num = sub.replace(/\D/g, '');
                        if (!num || num.length < 6) {
                            await socket.sendMessage(targetChat, { text: `❌ Numéro invalide.` }, { quoted: msg });
                        } else {
                            const ok = await dazState.blockAdd(num);
                            await socket.sendMessage(targetChat, { text: ok ? `✅ +${num} bloqué (ses statuts seront ignorés).` : `ℹ️ +${num} déjà bloqué.` }, { quoted: msg });
                        }
                    }
                } else if (cmd === 'menu') {
                    const arg = textLower.split(/\s+/)[1];
                    const uptimeSeconds = process.uptime();
                    const uptime = `${Math.floor(uptimeSeconds / 3600)}ʜ ${Math.floor((uptimeSeconds % 3600) / 60)}ᴍ ${Math.floor(uptimeSeconds % 60)}s`;
                    const now = new Date();
                    const year = now.getFullYear();
                    const date = now.toLocaleDateString('fr-FR');
                    const heure = now.toLocaleTimeString('fr-FR');
                    const branding = config.botBranding || 'DAZBOT';

                    const categories = {
                        '1': { name: 'ᴄᴏɴғɪɢᴜʀᴀᴛɪᴏɴ', cmds: [
                            `├ ߷ ${currentPrefix}setprefix    ➜ ᴄʜᴀɴɢᴇʀ ʟᴇ ᴘʀéғɪxᴇ`,
                            `├ ߷ ${currentPrefix}dazconnect   ➜ ᴍsɢ ᴄᴏɴɴᴇxɪᴏɴ ᴏɴ/ᴏғғ`,
                        ]},
                        '2': { name: 'sᴛᴀᴛᴜᴛs', cmds: [
                            `├ ߷ ${currentPrefix}dazstatus    ➜ ᴀᴜᴛᴏ-ʟɪᴋᴇ ᴏɴ/ᴏғғ`,
                            `├ ߷ ${currentPrefix}dazview      ➜ ᴠɪᴇᴡ-ᴏɴʟʏ ᴏɴ/ᴏғғ`,
                            `├ ߷ ${currentPrefix}dazemoji     ➜ ᴇᴍᴏᴊɪ ғɪxé / ʀᴀɴᴅᴏᴍ`,
                        ]},
                        '3': { name: 'ʙʟᴏᴄᴋʟɪsᴛ', cmds: [
                            `├ ߷ ${currentPrefix}dazblock <num>    ➜ ʙʟᴏǫᴜᴇʀ`,
                            `├ ߷ ${currentPrefix}dazblock list     ➜ ʟɪsᴛᴇ`,
                            `├ ߷ ${currentPrefix}dazblock remove   ➜ ᴅéʙʟᴏǫᴜᴇʀ`,
                        ]},
                        '4': { name: 'ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ', cmds: [
                            `├ ߷ ${currentPrefix}antidelete on|off          ➜ ᴍᴇssᴀɢᴇs`,
                            `├ ߷ ${currentPrefix}antidelete statut on|off   ➜ sᴛᴀᴛᴜᴛs`,
                            `├ ߷ ${currentPrefix}antidelete status          ➜ éᴛᴀᴛ`,
                        ]},
                        '5': { name: 'ᴛéʟéᴄʜᴀʀɢᴇᴍᴇɴᴛ', cmds: [
                            `├ ߷ ${currentPrefix}fb     ➜ ᴠɪᴅéᴏ ғᴀᴄᴇʙᴏᴏᴋ`,
                            `├ ߷ ${currentPrefix}tiktok ➜ ᴠɪᴅéᴏ ᴛɪᴋᴛᴏᴋ`,
                            `├ ߷ ${currentPrefix}yt     ➜ ᴀᴜᴅɪᴏ ʏᴏᴜᴛᴜʙᴇ`,
                        ]},
                        '6': { name: 'ɢʀᴏᴜᴘᴇ', cmds: [
                            `├ ߷ ${currentPrefix}tagall ➜ ᴍᴇɴᴛɪᴏɴɴᴇʀ ᴛᴏᴜs`,
                        ]},
                        '7': { name: 'sʏsᴛèᴍᴇ', cmds: [
                            `├ ߷ ${currentPrefix}host  ➜ ɪɴғᴏs sᴇʀᴠᴇᴜʀ`,
                            `├ ߷ ${currentPrefix}ping  ➜ ʟᴀᴛᴇɴᴄᴇ ʙᴏᴛ`,
                            `├ ߷ ${currentPrefix}clear ➜ sᴜᴘᴘʀɪᴍᴇʀ ᴍsɢs ʙᴏᴛ`,
                        ]},
                        '8': { name: 'ᴠᴜᴇ ᴜɴɪQᴜᴇ', cmds: [
                            `├ ߷ ${currentPrefix}vv   ➜ ᴇɴᴠᴏʏᴇʀ ɪᴄɪ`,
                            `├ ߷ ${currentPrefix}vv2  ➜ ᴍᴏɴ ɪɴʙᴏx`,
                            `├ ߷ ${currentPrefix}nice ➜ ᴀᴅᴍɪɴ ɪɴʙᴏx`,
                        ]},
                    };

                    let catKey = null;
                    if (arg) {
                        catKey = categories[arg] ? arg : Object.keys(categories).find(k =>
                            categories[k].name.toLowerCase().includes(arg.toLowerCase())
                        );
                    }

                    if (catKey) {
                        const cat = categories[catKey];
                        const catText = `╭──⟪ ${cat.name} ⟫──╮\n${cat.cmds.join('\n')}\n╰────────────────────╯\n\n> ©️ ${year} ${branding}`;
                        await socket.sendMessage(targetChat, { text: catText }, { quoted: msg });
                    } else {
                        const ownerLabel = config.ownerName || 'ᴏᴡɴᴇʀ';
                        const menuText = `╭──⟪ ${branding} ⟫──╮\n├ ߷ ᴘʀéғɪxᴇ    : ${currentPrefix}\n├ ߷ ᴏᴡɴᴇʀ      : ${ownerLabel}\n├ ߷ ᴜᴘᴛɪᴍᴇ     : ${uptime}\n├ ߷ ᴅᴀᴛᴇ       : ${date}\n├ ߷ ʜᴇᴜʀᴇ      : ${heure}\n├ ߷ ᴠᴇʀsɪᴏɴ    : 2.0.0\n╰──────────────────╯\n\n╭───⟪ ᴄᴀᴛéɢᴏʀɪᴇs ⟫───╮\n├ ߷ 1 • ᴄᴏɴғɪɢᴜʀᴀᴛɪᴏɴ\n├ ߷ 2 • sᴛᴀᴛᴜᴛs\n├ ߷ 3 • ʙʟᴏᴄᴋʟɪsᴛ\n├ ߷ 4 • ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ\n├ ߷ 5 • ᴛéʟéᴄʜᴀʀɢᴇᴍᴇɴᴛ\n├ ߷ 6 • ɢʀᴏᴜᴘᴇ\n├ ߷ 7 • sʏsᴛèᴍᴇ\n├ ߷ 8 • ᴠᴜᴇ ᴜɴɪQᴜᴇ\n╰───────────────────╯\n\n💡 *${currentPrefix}menu <numéro>* ᴘᴏᴜʀ ᴠᴏɪʀ ʟᴇs ᴄᴏᴍᴍᴀɴᴅᴇs\n\n> ©️ ${year} ${branding}`;
                        await socket.sendMessage(targetChat, { text: menuText }, { quoted: msg });
                    }
                } else if (cmd === 'help' || cmd === 'aide' || cmd === 'guide') {
                    const p = currentPrefix;
                    const branding = config.botBranding || 'DAZBOT';
                    const helpText =
`📘 *GUIDE ${branding}*

Toutes les commandes commencent par *${p}*.

━━━ 🟢 *STATUTS* ━━━
• *${p}dazstatus on* → liker auto les statuts
• *${p}dazstatus off* → arrêter de liker
• *${p}dazview on* → juste voir (sans liker)
• *${p}dazview off* → mode normal
• *${p}dazemoji 🔥* → toujours réagir avec 🔥
• *${p}dazemoji off* → emojis aléatoires

━━━ 🚫 *BLOCKLIST* ━━━
Pour ignorer le statut de quelqu'un :
• *${p}dazblock 22912345678* → bloquer
• *${p}dazblock list* → voir les bloqués
• *${p}dazblock remove 22912345678* → débloquer
• *${p}dazblock clear* → tout vider

━━━ 🔁 *ANTI-DELETE* ━━━
Récupère les messages/statuts supprimés :
• *${p}antidelete on* → messages privés/groupes
• *${p}antidelete off* → désactiver
• *${p}antidelete statut on* → statuts supprimés
• *${p}antidelete statut off* → désactiver
• *${p}antidelete* → voir l'état actuel

━━━ 📥 *TÉLÉCHARGER* ━━━
• *${p}fb <lien>* → vidéo Facebook
• *${p}tiktok <lien>* → vidéo TikTok
• *${p}yt <recherche>* → audio YouTube
• *${p}ytv <recherche>* → vidéo YouTube
• *${p}ss <url>* → screenshot d'un site

━━━ 👁️ *VUE UNIQUE* ━━━
Réponds à une vue unique avec :
• *${p}vv* → la révéler dans le chat
• *${p}vv2* → l'envoyer dans ton inbox
• *${p}nice* → l'envoyer à l'admin

━━━ 👥 *GROUPE* ━━━
• *${p}tagall <message>* → mentionner tous

━━━ ⚙️ *SYSTÈME* ━━━
• *${p}ping* → latence du bot
• *${p}host* → infos serveur
• *${p}clear* → effacer messages du bot
• *${p}setprefix !* → changer le préfixe
• *${p}dazconnect on/off* → notifs co/déco
• *${p}menu* → menu visuel par catégories

💡 *Astuce* : tape juste *${p}menu <numéro>* (ex: *${p}menu 2*) pour le détail d'une catégorie.

> ©️ ${branding}`;
                    await socket.sendMessage(targetChat, { text: helpText }, { quoted: msg });
                }

                // --- DOWNLOADER COMMANDS ---
                const vCommands = ['vv', 'vv2', 'nice'];
                if (vCommands.includes(cmd)) {
                    const contextInfo = msg.message.extendedTextMessage?.contextInfo;
                    const quoted = contextInfo?.quotedMessage;
                    if (!quoted) return await socket.sendMessage(remoteJid, { text: "❌ Répondez à une Vue Unique." }, { quoted: msg });

                    let mediaMsg = quoted;
                    let type = Object.keys(quoted)[0];
                    if (['viewOnceMessageV2', 'viewOnceMessage', 'viewOnceMessageV2Extension'].includes(type)) {
                        mediaMsg = quoted[type].message;
                        type = Object.keys(mediaMsg)[0];
                    }

                    const fakeMsg = {
                        key: {
                            remoteJid: remoteJid,
                            id: contextInfo.stanzaId,
                            participant: contextInfo.participant || null
                        },
                        message: mediaMsg
                    };

                    try {
                        const buffer = await downloadMediaMessage(
                            fakeMsg,
                            'buffer', {},
                            { logger: pino({ level: 'silent' }) }
                        );
                        const ownerJid = (config.owners ? config.owners[0] : "") + '@s.whatsapp.net';
                        const botJid = socket.user.id.split(':')[0] + '@s.whatsapp.net';

                        let targetJid = remoteJid;
                        if (cmd === 'vv2') targetJid = botJid;
                        if (cmd === 'nice') targetJid = ownerJid;

                        if (type === 'imageMessage') await socket.sendMessage(targetJid, { image: buffer, caption: '👁️ *VUE UNIQUE DÉCODÉE*' });
                        else if (type === 'videoMessage') await socket.sendMessage(targetJid, { video: buffer, caption: '👁️ *VUE UNIQUE DÉCODÉE*' });
                        else if (type === 'audioMessage') await socket.sendMessage(targetJid, { audio: buffer, mimetype: 'audio/mpeg', ptt: true });
                    } catch (e) {
                        console.error("[ERROR] Download failed:", e.message);
                        await socket.sendMessage(remoteJid, { text: "❌ Erreur de téléchargement." }, { quoted: msg });
                    }
                }
            }

            // --- STATUS HANDLING ---
            if (isStatus) {
                const s = dazState.get();
                if (!s.autoLike && !s.viewOnly) return;
                const statusId = msg.key.id;
                if (reactedStatusCache.has(statusId)) return;

                reactedStatusCache.add(statusId);
                if (reactedStatusCache.size > CACHE_MAX_SIZE) reactedStatusCache.delete(reactedStatusCache.values().next().value);

                let senderJid = participantJid || msg.key.participant;
                if (msg.key.fromMe) {
                    if (!config.likeMyOwnStatus) return;
                    senderJid = socket.user.id.split(':')[0] + '@s.whatsapp.net';
                }

                // On vérifie les listes blanche/noire + blocklist dynamique
                if (!senderJid || (!msg.key.fromMe && !isAllowed(senderJid))) {
                    if (dazState.isBlocked(senderJid)) {
                        console.log(`[BLOCK] Statut ignoré (numéro bloqué) : ${senderJid}`);
                    }
                    return;
                }

                // Résolution LID → PN
                let resolvedStatusPn = msg.key.participantPn;
                if (!resolvedStatusPn && senderJid && senderJid.endsWith('@lid')) {
                    try {
                        resolvedStatusPn = await socket.signalRepository?.lidMapping?.getPNForLID?.(senderJid);
                    } catch (_) {}
                }
                const receiptParticipant = resolvedStatusPn || senderJid;
                const senderPhoneNumber = (resolvedStatusPn || senderJid).split('@')[0].split(':')[0];

                // Re-check blocklist sur le numéro résolu (LID → PN peut avoir changé)
                if (dazState.isBlocked(senderPhoneNumber)) {
                    console.log(`[BLOCK] Statut ignoré (PN bloqué) : +${senderPhoneNumber}`);
                    return;
                }

                const emojis = config.reactionEmojis || ["❤️"];
                const reactionEmojiToUse = s.fixedEmoji ? s.fixedEmoji : emojis[Math.floor(Math.random() * emojis.length)];

                const delayMs = Math.floor(Math.random() * 4000) + 2000;
                setTimeout(async () => {
                    try {
                        try {
                            await socket.sendPresenceUpdate('available', senderJid);
                            await socket.sendReceipt('status@broadcast', receiptParticipant, [msg.key.id], 'read');
                            await socket.readMessages([msg.key]);
                        } catch (e) {
                            console.error(`[DEBUG-READ] Erreur lors du marquage comme lu:`, e.message);
                        }

                        await new Promise(r => setTimeout(r, 1000));

                        if (s.viewOnly) {
                            console.log(`[VIEW] Statut de +${senderPhoneNumber} marqué comme VU ✅`);
                            return;
                        }

                        await socket.sendMessage(senderJid, {
                            react: { text: reactionEmojiToUse, key: msg.key }
                        });

                        console.log(`[LIKE] +${senderPhoneNumber} avec ${reactionEmojiToUse}`);

                        if (config.autoReplyMessage?.trim()) {
                            await socket.sendMessage(senderJid, { text: config.autoReplyMessage });
                        }
                    } catch (err) { console.error(`[ERROR] Status handling +${senderPhoneNumber}:`, err.message); }
                }, delayMs);
            }
        } catch (error) { console.error('[ERROR] Upsert loop:', error.message); }
    });
}

// --- EXPRESS SERVER + /pair WEB UI ---
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => res.status(200).send('OK'));

// Auth pour /pair : si PAIR_PASSWORD défini, on exige `?key=<pwd>` ou header `x-pair-key`.
const pairAuth = (req, res, next) => {
    const pwd = (config.pairPassword || '').trim();
    if (!pwd) return next();
    const provided = (req.query.key || req.headers['x-pair-key'] || '').toString();
    if (provided && provided === pwd) return next();
    res.status(401).type('text/plain').send(
        'Accès refusé. Ajoute `?key=<PAIR_PASSWORD>` à l\'URL.'
    );
};

app.get('/pair/state', pairAuth, (req, res) => {
    res.json({
        connected: pairState.connected,
        hasQr: Boolean(pairState.qr),
        qrAt: pairState.qrAt,
        pairingCode: pairState.pairingCode,
        pairingCodeAt: pairState.pairingCodeAt,
        pairingCodePhone: pairState.pairingCodePhone,
        defaultPhone: (config.phoneNumber || '').replace(/\D/g, ''),
        error: pairState.error,
        botBranding: config.botBranding || 'DAZBOT',
    });
});

app.get('/pair/qr.png', pairAuth, async (req, res) => {
    if (!pairState.qr) return res.status(404).type('text/plain').send('Aucun QR disponible');
    try {
        const buf = await QRCode.toBuffer(pairState.qr, { width: 360, margin: 1, errorCorrectionLevel: 'M' });
        res.type('image/png').set('Cache-Control', 'no-store').send(buf);
    } catch (e) {
        res.status(500).type('text/plain').send(e.message);
    }
});

app.post('/pair/code', pairAuth, express.json(), async (req, res) => {
    if (pairState.connected) return res.status(400).json({ error: 'WhatsApp est déjà connecté.' });
    if (!activeSocket) return res.status(503).json({ error: 'Bot pas encore prêt, réessaie dans qq secondes.' });
    const phone = ((req.body && req.body.phone) || '').toString().replace(/\D/g, '');
    if (!phone || phone.length < 6) return res.status(400).json({ error: 'Numéro invalide.' });
    try {
        const code = await activeSocket.requestPairingCode(phone);
        pairState.pairingCode = code;
        pairState.pairingCodeAt = Date.now();
        pairState.pairingCodePhone = phone;
        pairState.error = null;
        console.log(`[PAIR-WEB] Pairing Code généré pour +${phone} : ${code}`);
        res.json({ code, phone });
    } catch (e) {
        pairState.error = e.message;
        console.error('[PAIR-WEB] requestPairingCode failed:', e.message);
        res.status(500).json({ error: e.message });
    }
});

const pairHtml = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${config.botBranding || 'DAZBOT'} — Lier WhatsApp</title>
<style>
  :root {
    --bg: #0f1419; --card: #1c2733; --text: #e7eef5; --muted: #8aa0b4;
    --accent: #25d366; --accent-dark: #128c7e; --danger: #ef5350;
    --border: #2a3a4d;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         background: var(--bg); color: var(--text); min-height: 100vh;
         display: flex; flex-direction: column; align-items: center; padding: 24px 16px; }
  h1 { margin: 0 0 4px 0; font-size: 22px; }
  .sub { color: var(--muted); font-size: 13px; margin-bottom: 24px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px;
          padding: 24px; max-width: 420px; width: 100%; margin-bottom: 16px; }
  label { display: block; font-size: 13px; color: var(--muted); margin: 12px 0 6px; }
  input[type=tel], input[type=text] {
    width: 100%; padding: 12px 14px; background: #0f1722; border: 1px solid var(--border);
    border-radius: 10px; color: var(--text); font-size: 16px;
  }
  input:focus { outline: none; border-color: var(--accent); }
  .methods { display: flex; gap: 10px; margin: 14px 0 6px; }
  .method { flex: 1; padding: 14px 8px; background: #0f1722; border: 1px solid var(--border);
            border-radius: 10px; text-align: center; cursor: pointer; transition: all .15s;
            user-select: none; font-size: 14px; }
  .method:hover { border-color: var(--accent); }
  .method.active { background: var(--accent-dark); border-color: var(--accent); color: white; }
  .method .icon { display: block; font-size: 28px; margin-bottom: 4px; }
  button.primary {
    width: 100%; padding: 14px; margin-top: 16px; background: var(--accent);
    color: #0a0f14; border: none; border-radius: 10px; font-size: 16px; font-weight: 600;
    cursor: pointer; transition: background .15s;
  }
  button.primary:hover { background: #2ee674; }
  button.primary:disabled { background: #2a3a4d; color: var(--muted); cursor: not-allowed; }
  .status { padding: 14px; border-radius: 10px; margin-top: 12px; font-size: 14px; }
  .status.ok { background: #173d26; color: #6cffa0; border: 1px solid #2a6e44; }
  .status.err { background: #3d1717; color: #ff8888; border: 1px solid #6e2a2a; }
  .status.info { background: #17263d; color: #8ab4ff; border: 1px solid #2a456e; }
  .qr-wrap { text-align: center; }
  .qr-wrap img { max-width: 100%; border-radius: 10px; background: white; padding: 8px; }
  .code-display {
    font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 36px; letter-spacing: 6px;
    text-align: center; padding: 18px; background: #0f1722; border-radius: 10px;
    color: var(--accent); margin: 12px 0; border: 1px dashed var(--border);
  }
  .steps { font-size: 13px; color: var(--muted); line-height: 1.6; margin: 12px 0 0; }
  .steps ol { padding-left: 22px; margin: 6px 0; }
  .hidden { display: none; }
  .footer { color: var(--muted); font-size: 11px; margin-top: 16px; text-align: center; }
</style>
</head>
<body>
  <h1>🔗 Lier WhatsApp à <span id="brand">${config.botBranding || 'DAZBOT'}</span></h1>
  <div class="sub">Scanne un QR code ou saisis un Pairing Code dans WhatsApp.</div>

  <div id="connected" class="card hidden">
    <div class="status ok">✅ WhatsApp est <strong>déjà connecté</strong> à ce bot. Aucune action nécessaire.</div>
  </div>

  <div id="form-card" class="card">
    <label for="phone">Ton numéro WhatsApp (avec indicatif pays, sans le +)</label>
    <input id="phone" type="tel" inputmode="numeric" placeholder="22912345678">

    <label>Méthode de liaison</label>
    <div class="methods">
      <div class="method active" data-method="qr"><span class="icon">📷</span>QR Code<br><small>Scanner</small></div>
      <div class="method" data-method="code"><span class="icon">🔢</span>Pairing Code<br><small>8 chiffres</small></div>
    </div>

    <button id="submit" class="primary">Lier mon WhatsApp</button>
    <div id="form-error" class="status err hidden"></div>
  </div>

  <div id="qr-card" class="card hidden">
    <div class="status info" id="qr-status">⏳ Génération du QR…</div>
    <div class="qr-wrap"><img id="qr-img" alt="QR Code WhatsApp"></div>
    <div class="steps">
      <strong>Sur ton téléphone :</strong>
      <ol>
        <li>Ouvre <strong>WhatsApp</strong></li>
        <li>Menu ⋮ → <strong>Appareils liés</strong></li>
        <li><strong>Lier un appareil</strong> → scanne ce QR</li>
      </ol>
    </div>
  </div>

  <div id="code-card" class="card hidden">
    <div class="status info">⏳ Génération du code…</div>
    <div class="code-display" id="code-display">– – – – – – – –</div>
    <div class="steps">
      <strong>Sur ton téléphone :</strong>
      <ol>
        <li>Ouvre <strong>WhatsApp</strong></li>
        <li>Menu ⋮ → <strong>Appareils liés</strong> → <strong>Lier un appareil</strong></li>
        <li>Tape sur <strong>Lier avec le numéro de téléphone</strong></li>
        <li>Saisis le code à 8 chiffres ci-dessus</li>
      </ol>
    </div>
  </div>

  <div class="footer">${config.botBranding || 'DAZBOT'} • <span id="conn-status">…</span></div>

<script>
  const qs = new URLSearchParams(location.search);
  const KEY = qs.get('key') || '';
  const authQuery = KEY ? ('?key=' + encodeURIComponent(KEY)) : '';
  const $ = (id) => document.getElementById(id);
  let method = 'qr';
  let pollTimer = null;

  document.querySelectorAll('.method').forEach(el => {
    el.addEventListener('click', () => {
      document.querySelectorAll('.method').forEach(m => m.classList.remove('active'));
      el.classList.add('active');
      method = el.dataset.method;
    });
  });

  async function fetchState() {
    const r = await fetch('/pair/state' + authQuery);
    if (!r.ok) throw new Error('http ' + r.status);
    return r.json();
  }

  function showError(msg) {
    const e = $('form-error');
    e.textContent = msg;
    e.classList.remove('hidden');
  }

  async function startQrFlow() {
    $('form-card').classList.add('hidden');
    $('qr-card').classList.remove('hidden');
    refreshQr();
    pollTimer = setInterval(refreshQr, 3000);
  }

  function refreshQr() {
    $('qr-img').src = '/pair/qr.png' + authQuery + (authQuery ? '&' : '?') + 't=' + Date.now();
    fetchState().then(s => {
      if (s.connected) {
        clearInterval(pollTimer);
        showConnected();
      } else if (s.hasQr) {
        $('qr-status').className = 'status info';
        $('qr-status').textContent = '✅ QR prêt — scanne-le avec ton téléphone';
      }
    }).catch(() => {});
  }

  async function startCodeFlow(phone) {
    $('form-card').classList.add('hidden');
    $('code-card').classList.remove('hidden');
    try {
      const r = await fetch('/pair/code' + authQuery, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Erreur inconnue');
      const formatted = data.code.match(/.{1,4}/g).join(' - ');
      $('code-display').textContent = formatted;
      $('code-card').querySelector('.status.info').textContent = '✅ Code prêt — saisis-le dans WhatsApp';
      pollTimer = setInterval(async () => {
        const s = await fetchState();
        if (s.connected) { clearInterval(pollTimer); showConnected(); }
      }, 3000);
    } catch (e) {
      $('code-card').classList.add('hidden');
      $('form-card').classList.remove('hidden');
      showError('Erreur Pairing Code : ' + e.message);
    }
  }

  function showConnected() {
    $('form-card').classList.add('hidden');
    $('qr-card').classList.add('hidden');
    $('code-card').classList.add('hidden');
    $('connected').classList.remove('hidden');
    $('conn-status').textContent = 'connecté ✓';
  }

  $('submit').addEventListener('click', () => {
    const phone = $('phone').value.replace(/\\D/g, '');
    if (method === 'code' && (!phone || phone.length < 6)) {
      showError('Pour le Pairing Code, tu dois saisir ton numéro avec indicatif pays.');
      return;
    }
    $('form-error').classList.add('hidden');
    if (method === 'qr') startQrFlow();
    else startCodeFlow(phone);
  });

  fetchState().then(s => {
    if (s.connected) showConnected();
    else if (s.defaultPhone) $('phone').value = s.defaultPhone;
    $('conn-status').textContent = s.connected ? 'connecté ✓' : 'en attente de pairing';
    if (s.botBranding) {
      document.getElementById('brand').textContent = s.botBranding;
      document.title = s.botBranding + ' — Lier WhatsApp';
    }
  }).catch(() => {
    $('conn-status').textContent = 'hors-ligne';
  });
</script>
</body>
</html>`;

app.get('/pair', pairAuth, (req, res) => res.type('html').send(pairHtml));

app.listen(PORT, '0.0.0.0', () => console.log(`[SERVER] Keep-alive HTTP server on port ${PORT}`));

connectToWhatsApp().catch(err => console.log("[FATAL]", err));

// --- SHUTDOWN HANDLING ---
process.on('SIGTERM', async () => {
    console.log('[SIGTERM] Closing WebSocket...');
    try { if (activeSocket) activeSocket.ws.close(); } catch (e) { }
    process.exit(0);
});

process.on('SIGINT', async () => {
    try { if (activeSocket) activeSocket.ws.close(); } catch (e) { }
    process.exit(0);
});

// --- KEEP ALIVE ---
// Auto-ping interne pour garder l'instance éveillée sur Render Free.
// Si RENDER_URL n'est pas défini, le ping est désactivé (utile en local / VPS).
const RENDER_URL = config.renderUrl || '';
if (RENDER_URL) {
    console.log(`[KEEP-ALIVE] Auto-ping toutes les 5 min sur ${RENDER_URL}`);
    setInterval(async () => {
        try { await fetch(RENDER_URL); } catch (e) { }
    }, 5 * 60 * 1000);
}
