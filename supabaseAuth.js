const { BufferJSON, initAuthCreds, proto } = require('@whiskeysockets/baileys');

// Auth state Baileys → Supabase, AVEC préfixe botId.
//
// Pourquoi le préfixe :
// Si plusieurs instances du bot tournent sur le MÊME projet Supabase (cas
// classique : un bot par ami), elles partagent la table `whatsapp_auth`.
// Sans préfixe, leurs clés `creds`, `pre-key-1`, etc. s'écrasent les unes
// les autres → corruption garantie. Avec un préfixe `botId:` chaque instance
// a son namespace isolé (`mechade:creds`, `daziano:creds`, ...).

module.exports = async (supabase, botId, tableName = 'whatsapp_auth') => {
    if (!botId || typeof botId !== 'string') {
        throw new Error('[Supabase Auth] botId requis (ex: "mechade")');
    }
    const prefix = `${botId}:`;
    const k = (id) => `${prefix}${id}`;

    const writeData = async (data, id) => {
        try {
            const jsonStr = JSON.stringify(data, BufferJSON.replacer);
            const parsedData = JSON.parse(jsonStr);
            const { error } = await supabase
                .from(tableName)
                .upsert({ id: k(id), data: parsedData }, { onConflict: 'id' });
            if (error) console.error('[Supabase Auth] Save error', k(id), error.message);
        } catch (e) {
            console.error('[Supabase Auth] Except', e);
        }
    };

    const readData = async (id) => {
        try {
            const { data, error } = await supabase
                .from(tableName)
                .select('data')
                .eq('id', k(id))
                .maybeSingle();
            if (error || !data) return null;
            const jsonStr = JSON.stringify(data.data);
            return JSON.parse(jsonStr, BufferJSON.reviver);
        } catch (e) {
            return null;
        }
    };

    const removeData = async (id) => {
        try {
            await supabase.from(tableName).delete().eq('id', k(id));
        } catch (e) {
            console.error('[Supabase Auth] Delete Error', e);
        }
    };

    let creds = await readData('creds');
    if (!creds) {
        creds = initAuthCreds();
        await writeData(creds, 'creds');
    }

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    await Promise.all(
                        ids.map(async (id) => {
                            let value = await readData(`${type}-${id}`);
                            if (type === 'app-state-sync-key' && value) {
                                value = proto.Message.AppStateSyncKeyData.fromObject(value);
                            }
                            data[id] = value;
                        })
                    );
                    return data;
                },
                set: async (data) => {
                    const tasks = [];
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id];
                            const key = `${category}-${id}`;
                            if (value) tasks.push(writeData(value, key));
                            else tasks.push(removeData(key));
                        }
                    }
                    await Promise.all(tasks);
                }
            }
        },
        saveCreds: () => writeData(creds, 'creds'),
    };
};
