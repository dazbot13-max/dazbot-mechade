// state.js
//
// Persiste les toggles et la blocklist DYNAMIQUE dans Supabase, dans la même
// table que les sessions (whatsapp_auth) sous une clé spéciale `{botId}:_dazbot_state`.
//
// Ce fichier est nécessaire car sur Render Free le filesystem est éphémère :
// si on stockait l'état dans un fichier local, il serait wipé à chaque
// redémarrage du conteneur. Comme on a déjà Supabase pour l'auth, on réutilise.

const { createClient } = require('@supabase/supabase-js');

const DEFAULT_STATE = {
    autoLike: false,                  // Auto-Like ON/OFF
    viewOnly: true,                   // View-Only ON par défaut (voir sans liker)
    fixedEmoji: null,                 // Emoji fixé (sinon aléatoire)
    antiDeleteEnabled: true,          // Anti-delete messages classiques (privé/groupe)
    antiDeleteStatusEnabled: false,   // Anti-delete des STATUTS WhatsApp (séparé !)
    sendWelcomeMessage: null,         // Override config.sendWelcomeMessage si défini
    blockedNumbers: [],               // Numéros à ignorer pour les statuts (sans +)
};

let _state = null;
let _supabase = null;
let _stateKey = null;
let _saveTimer = null;
let _savePromise = null;

async function init(supabaseUrl, supabaseKey, botId, tableName = 'whatsapp_auth') {
    if (!supabaseUrl || !supabaseKey) {
        console.error('[STATE] Supabase non configurée — state non persisté.');
        _state = { ...DEFAULT_STATE };
        return _state;
    }
    _supabase = createClient(supabaseUrl, supabaseKey);
    _stateKey = `${botId}:_dazbot_state`;
    try {
        const { data, error } = await _supabase.from(tableName)
            .select('data').eq('id', _stateKey).maybeSingle();
        if (error) {
            console.error('[STATE] Load error:', error.message);
            _state = { ...DEFAULT_STATE };
        } else if (data && data.data) {
            _state = { ...DEFAULT_STATE, ...data.data };
            console.log('[STATE] Chargé depuis Supabase :', JSON.stringify({
                autoLike: _state.autoLike,
                viewOnly: _state.viewOnly,
                antiDeleteEnabled: _state.antiDeleteEnabled,
                antiDeleteStatusEnabled: _state.antiDeleteStatusEnabled,
                blockedCount: (_state.blockedNumbers || []).length,
            }));
        } else {
            _state = { ...DEFAULT_STATE };
            console.log('[STATE] Aucun state existant, valeurs par défaut.');
        }
    } catch (e) {
        console.error('[STATE] Load exception:', e.message);
        _state = { ...DEFAULT_STATE };
    }
    return _state;
}

// Sauvegarde immédiate (await)
async function save() {
    if (!_supabase || !_stateKey || !_state) return;
    try {
        const { error } = await _supabase.from('whatsapp_auth')
            .upsert({ id: _stateKey, data: _state }, { onConflict: 'id' });
        if (error) console.error('[STATE] Save error:', error.message);
    } catch (e) {
        console.error('[STATE] Save exception:', e.message);
    }
}

// Sauvegarde debounced (regroupe les writes rapprochés)
function saveDebounced() {
    if (_saveTimer) clearTimeout(_saveTimer);
    _saveTimer = setTimeout(() => {
        _saveTimer = null;
        _savePromise = save();
    }, 200);
}

function get() {
    if (!_state) _state = { ...DEFAULT_STATE };
    return _state;
}

async function patch(p) {
    if (!_state) _state = { ...DEFAULT_STATE };
    Object.assign(_state, p);
    await save();
}

// Blocklist helpers : on stocke les numéros NU (sans @s.whatsapp.net) pour
// pouvoir matcher des LID/PN équivalents.
function isBlocked(jidOrNumber) {
    if (!_state || !Array.isArray(_state.blockedNumbers)) return false;
    if (!jidOrNumber) return false;
    const num = String(jidOrNumber).split('@')[0].split(':')[0].replace(/\D/g, '');
    if (!num) return false;
    return _state.blockedNumbers.some(b => num.endsWith(b) || b.endsWith(num));
}

async function blockAdd(number) {
    const num = String(number).replace(/\D/g, '');
    if (!num) return false;
    if (!_state) _state = { ...DEFAULT_STATE };
    if (!Array.isArray(_state.blockedNumbers)) _state.blockedNumbers = [];
    if (_state.blockedNumbers.includes(num)) return false;
    _state.blockedNumbers.push(num);
    await save();
    return true;
}

async function blockRemove(number) {
    const num = String(number).replace(/\D/g, '');
    if (!num || !_state || !Array.isArray(_state.blockedNumbers)) return false;
    const idx = _state.blockedNumbers.indexOf(num);
    if (idx === -1) return false;
    _state.blockedNumbers.splice(idx, 1);
    await save();
    return true;
}

function blockList() {
    if (!_state || !Array.isArray(_state.blockedNumbers)) return [];
    return [..._state.blockedNumbers];
}

async function blockClear() {
    if (!_state) return 0;
    const n = (_state.blockedNumbers || []).length;
    _state.blockedNumbers = [];
    await save();
    return n;
}

module.exports = {
    init, save, saveDebounced, get, patch,
    isBlocked, blockAdd, blockRemove, blockList, blockClear,
    DEFAULT_STATE,
};
