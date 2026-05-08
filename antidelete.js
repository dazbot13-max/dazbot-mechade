const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const config = require('./config.js');
const pino = require('pino');

// On réduit la limite : on ne stocke plus les buffers médias donc moins de RAM nécessaire
let messageCache = new Map();
const CACHE_LIMIT = 2000;

// Helper : true si le toggle pertinent est activé selon le type de chat.
// - statuts WhatsApp (status@broadcast)        → state.antiDeleteStatusEnabled
// - messages classiques (privé/groupe)         → state.antiDeleteEnabled
function isAntiDeleteOnFor(chatJid, dazState) {
    const s = dazState && typeof dazState.get === 'function' ? dazState.get() : null;
    const isStatus = chatJid === 'status@broadcast';
    if (s) {
        return isStatus ? Boolean(s.antiDeleteStatusEnabled) : Boolean(s.antiDeleteEnabled);
    }
    // Fallback config si state non fourni (legacy).
    return Boolean(config.antiDeleteEnabled);
}

/**
 * Fonction interne pour signaler une suppression.
 * On ne stocke plus les buffers médias en RAM — on re-télécharge à la demande.
 */
const reportRevocation = async (sock, deletedId, dazState) => {
    const cached = messageCache.get(deletedId);
    if (!cached) return;

    // Toggle séparé : status vs message classique.
    if (!isAntiDeleteOnFor(cached.chat, dazState)) return;

    try {
        const botJid = sock.user.id.split(':')[0] + '@s.whatsapp.net';
        const destination = config.antiDeleteChat || botJid;
        const sender = cached.from.split('@')[0];
        const senderName = cached.pushName || sender;
        const chatName = cached.chat.endsWith('@g.us') ? "Groupe" : (cached.chat === 'status@broadcast' ? "Statut" : "Privé");
        const time = new Date(cached.timestamp * 1000).toLocaleString('fr-FR');

        const infoText = `━━━━❪ ❌ *MESSAGE SUPPRIMÉ* ❫━━━━\n` +
                       `📸 *Type:* ${chatName} supprimé\n` +
                       `👤 *Auteur:* ${senderName} (+${sender})\n` +
                       `📍 *Source:* ${chatName === 'Statut' ? 'Statut de ' + senderName : chatName} (+${sender})\n` +
                       `⏰ *Heure:* ${time}\n` +
                       `━━━━━━━━━━━━━━━━━━━━`;

        if (cached.mediaType && cached.fullMessage) {
            try {
                const buffer = await downloadMediaMessage(
                    cached.fullMessage,
                    'buffer', {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );
                const messageOptions = { caption: infoText };
                if (cached.mediaType === 'image') {
                    messageOptions.image = buffer;
                } else if (cached.mediaType === 'video') {
                    messageOptions.video = buffer;
                } else if (cached.mediaType === 'audio') {
                    messageOptions.audio = buffer;
                    messageOptions.mimetype = 'audio/mpeg';
                    messageOptions.ptt = true;
                } else {
                    await sock.sendMessage(destination, { text: infoText + `\n💬 *Contenu:* ${cached.content}` });
                    return;
                }
                await sock.sendMessage(destination, messageOptions);
            } catch (_) {
                await sock.sendMessage(destination, { text: infoText + `\n💬 *Contenu:* ${cached.content}` });
            }
        } else {
            await sock.sendMessage(destination, { text: infoText + `\n💬 *Contenu:* ${cached.content}` });
        }

        console.log(`[ANTIDELETE] Rapport envoyé pour ${deletedId} (${chatName})`);
    } catch (e) {
        console.error("[ANTIDELETE] Send error:", e);
    }
};

/**
 * Stocke les messages entrants dans le cache.
 *
 * Optimisation : si AUCUN des deux toggles n'est activé (messages OFF et statuts OFF),
 * on ne cache RIEN — économie de RAM et zéro overhead inutile.
 * Sinon on cache, et on filtre au moment du report.
 */
const handleUpsert = async (sock, m, dazState) => {
    try {
        const msg = m.messages[0];
        if (!msg || !msg.message) return;

        // Détection de suppression directe (ProtocolMessage)
        const protocolMsg = msg.message.protocolMessage;
        if (protocolMsg) {
            if (protocolMsg.type === 3 || protocolMsg.type === 0) {
                const deletedId = protocolMsg.key.id;
                console.log(`[ANTIDELETE] Suppression détectée: ${deletedId}`);
                await reportRevocation(sock, deletedId, dazState);
                return;
            }
        }

        // On ignore les messages du bot lui-même pour éviter de saturer le cache.
        if (msg.key.fromMe) return;

        const id = msg.key.id;
        const from = msg.key.remoteJid;
        const participant = msg.key.participant || from;

        // Si les DEUX toggles sont OFF → on ne cache rien.
        const s = dazState && typeof dazState.get === 'function' ? dazState.get() : null;
        if (s) {
            const isStatus = from === 'status@broadcast';
            if (isStatus && !s.antiDeleteStatusEnabled) return;
            if (!isStatus && !s.antiDeleteEnabled) return;
        }

        let content = "";
        let mediaType = null;

        // Ignore les clés techniques qui peuvent précéder le vrai contenu.
        const technicalKeys = new Set(['senderKeyDistributionMessage', 'messageContextInfo']);
        let type = Object.keys(msg.message).find(k => !technicalKeys.has(k)) || Object.keys(msg.message)[0];

        // Déballe les wrappers éphémères et vue-unique pour accéder au vrai contenu.
        if (type === 'ephemeralMessage') {
            msg.message = msg.message.ephemeralMessage.message;
            type = Object.keys(msg.message).find(k => !technicalKeys.has(k)) || Object.keys(msg.message)[0];
        }
        if (type === 'viewOnceMessage' || type === 'viewOnceMessageV2' || type === 'viewOnceMessageV2Extension') {
            msg.message = msg.message[type].message;
            type = Object.keys(msg.message).find(k => !technicalKeys.has(k)) || Object.keys(msg.message)[0];
        }

        if (type === 'conversation') {
            content = msg.message.conversation;
        } else if (type === 'extendedTextMessage') {
            content = msg.message.extendedTextMessage.text;
        } else if (type === 'imageMessage') {
            content = msg.message.imageMessage.caption ? `[Image] ${msg.message.imageMessage.caption}` : "[Image]";
            mediaType = 'image';
        } else if (type === 'videoMessage') {
            content = msg.message.videoMessage.caption ? `[Vidéo] ${msg.message.videoMessage.caption}` : "[Vidéo]";
            mediaType = 'video';
        } else if (type === 'audioMessage') {
            content = "[Audio/Vocal]";
            mediaType = 'audio';
        } else if (type === 'stickerMessage') {
            content = "[Sticker]";
            mediaType = 'sticker';
        } else if (type === 'documentMessage') {
            content = `[Document] ${msg.message.documentMessage.fileName || ""}`;
            mediaType = 'document';
        } else {
            content = `[${type}]`;
        }

        messageCache.set(id, {
            from: participant,
            pushName: msg.pushName || "",
            chat: from,
            content: content,
            timestamp: msg.messageTimestamp,
            id: id,
            fullMessage: msg,
            mediaType: mediaType
        });

        if (messageCache.size > CACHE_LIMIT) {
            const oldestKey = messageCache.keys().next().value;
            messageCache.delete(oldestKey);
        }
    } catch (e) {
        console.error("[ANTIDELETE] Cache error:", e);
    }
};

/**
 * Détecte les messages supprimés dans l'event update.
 */
const handleUpdate = async (sock, updates, dazState) => {
    for (const update of updates) {
        const protocolMsg = update.update?.message?.protocolMessage || update.message?.protocolMessage;
        const isRevoke = (protocolMsg && (protocolMsg.type === 3 || protocolMsg.type === 0)) ||
                         update.update?.messageStubType === 68 ||
                         update.update?.messageStubType === 69;

        if (isRevoke) {
            const deletedId = protocolMsg ? protocolMsg.key.id : update.key.id;
            await reportRevocation(sock, deletedId, dazState);
        }
    }
};

module.exports = {
    handleUpsert,
    handleUpdate
};
