const axios = require('axios');

/**
 * Commande TikTok : Télécharge une vidéo TikTok sans watermark.
 *
 * @param {object} sock - Le socket Baileys.
 * @param {object} msg  - Le message reçu.
 */
const executeTikTok = async (sock, msg) => {
    const remoteJid = msg.key.remoteJid;
    const textContent = msg.message?.conversation || msg.message?.extendedTextMessage?.text || "";
    const url = textContent.trim().split(/\s+/).slice(1).join(' ');

    if (!url || !url.startsWith('http')) {
        return await sock.sendMessage(
            remoteJid,
            { text: "❌ Veuillez fournir un lien TikTok valide.\nExemple : *?tiktok https://vm.tiktok.com/...*" },
            { quoted: msg }
        );
    }

    try {
        try { await sock.sendMessage(remoteJid, { react: { text: "⏳", key: msg.key } }); } catch (e) {}

        const videoUrl = await fetchTikTokVideo(url);

        if (!videoUrl) {
            try { await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } }); } catch (e) {}
            return await sock.sendMessage(
                remoteJid,
                { text: "❌ Impossible de télécharger cette vidéo. Le lien est peut-être privé ou invalide." },
                { quoted: msg }
            );
        }

        await sock.sendMessage(
            remoteJid,
            {
                video: { url: videoUrl },
                caption: `╭───────◇\n│ 🤖 *JOSIHACK TK-DL* 🤖\n╰───────◇\n\n> © JosiHack Bot BOY`,
                mimetype: 'video/mp4'
            },
            { quoted: msg }
        );

        try { await sock.sendMessage(remoteJid, { react: { text: "✅", key: msg.key } }); } catch (e) {}

    } catch (error) {
        console.error('[TIKTOK] Error:', error.message);
        try { await sock.sendMessage(remoteJid, { react: { text: "❌", key: msg.key } }); } catch (e) {}
        await sock.sendMessage(
            remoteJid,
            { text: "❌ Erreur lors du téléchargement TikTok." },
            { quoted: msg }
        );
    }
};

/**
 * Récupère l'URL de la vidéo TikTok sans watermark via l'API tikwm.com.
 */
async function fetchTikTokVideo(url) {
    try {
        const response = await axios.post(
            'https://www.tikwm.com/api/',
            new URLSearchParams({ url, hd: '1' }),
            {
                timeout: 20000,
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
            }
        );

        const data = response.data;
        if (data?.code === 0 && data?.data) {
            // HD en priorité, sinon SD, sinon version avec watermark en dernier recours
            return data.data.hdplay || data.data.play || data.data.wmplay || null;
        }
        return null;
    } catch (e) {
        return null;
    }
}

module.exports = { executeTikTok };
