// js/discord_transport.js — Adattatore di rete WebSocket per Discord Activity (SOLO quando ?vtt_transport=discord)
// - Sul Web normale (senza ?vtt_transport=discord) esce IMMEDIATAMENTE alla riga 7: 0 ms, 0 modifiche, 100% invisibile.
// - Non modifica il file protetto js/network.js: applica il trasporto WebSocket a NetworkManager.prototype solo in sessione Discord.
// - Supporta mappe grandi (chunking automatico 48 KB), sussurri/handout mirati per peerId, lista PG (queryRoomCharacters),
//   kickPlayer, heartbeat e riconnessione automatica.

(function () {
    'use strict';

    if (typeof window === 'undefined' || !window.location || !window.location.search.includes('vtt_transport=discord')) {
        return;
    }
    if (typeof NetworkManager === 'undefined' || !NetworkManager.prototype) {
        console.error('[DiscordTransport] NetworkManager non trovato.');
        return;
    }

    const params = new URLSearchParams(window.location.search);
    const DISCORD_ROOM = (params.get('room') || 'DISCORDROOM').toUpperCase().replace(/[^A-Z0-9-]/g, '');
    const DISCORD_NAME = (params.get('name') || '').trim();
    const DISCORD_WS_BASE = (params.get('ws') || '').trim();
    const DISCORD_CH_NAME = (params.get('chname') || DISCORD_ROOM).trim();

    window.VTT_DISCORD_MODE = {
        active: true,
        room: DISCORD_ROOM,
        name: DISCORD_NAME,
        wsBase: DISCORD_WS_BASE,
        channelName: DISCORD_CH_NAME
    };

    const CHUNK_SIZE = 48000;
    const proto = NetworkManager.prototype;

    function buildWsUrl(roomKey, role, name, peerId) {
        let base = DISCORD_WS_BASE;
        if (!base) {
            const p = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            base = `${p}//${window.location.host}/discord-api/ws`;
        }
        const sep = base.includes('?') ? '&' : '?';
        return `${base}${sep}room=${encodeURIComponent(roomKey)}&role=${encodeURIComponent(role)}&name=${encodeURIComponent(name || '')}&peerId=${encodeURIComponent(peerId || '')}`;
    }

    function sendWsEnvelope(ws, envelope) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return false;
        try {
            ws.send(JSON.stringify(envelope));
            return true;
        } catch (e) {
            console.warn('[DiscordTransport] Errore ws.send:', e);
            return false;
        }
    }

    function sendPayloadViaRelay(nm, ws, data, targetPeerId) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return false;
        let jsonStr = '';
        try {
            jsonStr = JSON.stringify(data);
        } catch (e) {
            return false;
        }
        if (jsonStr.length > CHUNK_SIZE) {
            const cid = `dc_${Date.now()}_${++nm._chunkSeq}`;
            const total = Math.ceil(jsonStr.length / CHUNK_SIZE);
            for (let i = 0; i < total; i++) {
                const chunkPayload = {
                    __chunked: true,
                    id: cid,
                    idx: i,
                    total,
                    chunk: jsonStr.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE)
                };
                sendWsEnvelope(ws, {
                    t: 'MSG',
                    to: targetPeerId || null,
                    d: chunkPayload
                });
            }
            return true;
        }
        return sendWsEnvelope(ws, {
            t: 'MSG',
            to: targetPeerId || null,
            d: data
        });
    }

    // ==================== DM HOST OVER WEBSOCKET RELAY ====================
    proto.hostRoom = async function (code = null, opts = {}) {
        const roomDisplay = (typeof vttRoomCode !== 'undefined')
            ? vttRoomCode.display(DISCORD_ROOM || code || 'DISCORDROOM')
            : (DISCORD_ROOM || 'DISCORDROOM');
        const roomKey = (typeof vttRoomCode !== 'undefined') ? vttRoomCode.key(roomDisplay) : roomDisplay;

        this.roomId = roomDisplay;
        this.roomLabel = (opts && opts.label) ? String(opts.label).slice(0, 60) : DISCORD_CH_NAME;
        this.mode = 'host';
        this.connections = {};
        this._noRetry = false;

        if (this._dcWs) {
            try { this._dcWs.close(); } catch (e) {}
            this._dcWs = null;
        }
        if (this._heartbeatTimer) {
            clearInterval(this._heartbeatTimer);
            this._heartbeatTimer = null;
        }

        const wsUrl = buildWsUrl(roomKey, 'dm', DISCORD_NAME || 'Master', 'dm');

        return new Promise((resolve, reject) => {
            let settled = false;
            const ws = new WebSocket(wsUrl);
            this._dcWs = ws;

            const timeout = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    try { ws.close(); } catch (e) {}
                    reject(new Error('Timeout connessione al relay WebSocket Discord.'));
                }
            }, 12000);

            ws.onopen = () => {
                clearTimeout(timeout);
                if (!settled) {
                    settled = true;
                    resolve(roomDisplay);
                }
                if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
                this._heartbeatTimer = setInterval(() => {
                    if (this._dcWs && this._dcWs.readyState === WebSocket.OPEN) {
                        sendWsEnvelope(this._dcWs, { t: 'PING' });
                    }
                }, 15000);
            };

            ws.onerror = () => {
                if (!settled) {
                    clearTimeout(timeout);
                    settled = true;
                    reject(new Error('Impossibile connettersi al relay WebSocket Discord.'));
                }
            };

            ws.onmessage = (ev) => {
                let msg;
                try { msg = JSON.parse(ev.data); } catch (e) { return; }
                if (!msg || !msg.t) return;

                if (msg.t === 'PEER_JOIN') {
                    const pid = msg.peerId;
                    const pname = String(msg.name || 'Giocatore').trim();
                    const isReconnect = !!this.connections[pid];
                    this.connections[pid] = {
                        conn: {
                            open: true,
                            peer: pid,
                            send: (payload) => sendPayloadViaRelay(this, ws, payload, pid),
                            close: () => sendWsEnvelope(ws, { t: 'KICK', to: pid })
                        },
                        name: pname,
                        chunkQueue: [],
                        pumping: false
                    };
                    if (this.onConnectCallback) this.onConnectCallback(pname, pid, isReconnect);
                } else if (msg.t === 'PEER_LEAVE') {
                    const pid = msg.peerId;
                    const entry = this.connections[pid];
                    if (entry) {
                        const leftName = entry.name;
                        delete this.connections[pid];
                        if (this.onDisconnectCallback) this.onDisconnectCallback(leftName, pid);
                    }
                } else if (msg.t === 'QUERY_CHARS') {
                    const qid = msg.qid;
                    const list = (typeof this.onGetCharactersCallback === 'function')
                        ? (this.onGetCharactersCallback() || [])
                        : [];
                    sendWsEnvelope(ws, {
                        t: 'QUERY_CHARS_RESULT',
                        qid,
                        to: msg.from,
                        chars: list,
                        roomLabel: this.roomLabel || DISCORD_CH_NAME
                    });
                } else if (msg.t === 'MSG') {
                    this._handleRawData(msg.d, msg.from || 'player');
                }
            };

            ws.onclose = () => {
                if (this._heartbeatTimer) {
                    clearInterval(this._heartbeatTimer);
                    this._heartbeatTimer = null;
                }
                if (this._dcWs === ws) this._dcWs = null;
            };
        });
    };

    // ==================== PLAYER CLIENT OVER WEBSOCKET RELAY ====================
    proto.joinRoom = async function (roomId, playerName, opts = {}) {
        const roomDisplay = (typeof vttRoomCode !== 'undefined')
            ? vttRoomCode.display(roomId || DISCORD_ROOM)
            : (roomId || DISCORD_ROOM);
        const roomKey = (typeof vttRoomCode !== 'undefined') ? vttRoomCode.key(roomDisplay) : roomDisplay;

        this.roomId = roomDisplay;
        this.playerName = String(playerName || DISCORD_NAME || 'Giocatore').trim();
        this.playerId = this.playerId || ('dc_p_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
        this.mode = 'client';
        this._noRetry = false;

        if (this._dcWs) {
            try { this._dcWs.close(); } catch (e) {}
            this._dcWs = null;
        }
        if (this._heartbeatTimer) {
            clearInterval(this._heartbeatTimer);
            this._heartbeatTimer = null;
        }

        const wsUrl = buildWsUrl(roomKey, 'player', this.playerName, this.playerId);

        return new Promise((resolve, reject) => {
            let settled = false;
            const ws = new WebSocket(wsUrl);
            this._dcWs = ws;

            const timeout = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    try { ws.close(); } catch (e) {}
                    reject(new Error('Timeout connessione al Master su Discord.'));
                }
            }, 12000);

            ws.onopen = () => {
                this.hostConn = {
                    open: true,
                    send: (payload) => sendPayloadViaRelay(this, ws, payload, 'dm'),
                    close: () => { try { ws.close(); } catch (e) {} }
                };
            };

            ws.onerror = () => {
                if (!settled) {
                    clearTimeout(timeout);
                    settled = true;
                    reject(new Error('Impossibile raggiungere il relay WebSocket Discord.'));
                }
            };

            ws.onmessage = (ev) => {
                let msg;
                try { msg = JSON.parse(ev.data); } catch (e) { return; }
                if (!msg || !msg.t) return;

                if (msg.t === 'WELCOME') {
                    if (!settled) {
                        clearTimeout(timeout);
                        settled = true;
                        if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
                        this._heartbeatTimer = setInterval(() => {
                            if (this._dcWs && this._dcWs.readyState === WebSocket.OPEN) {
                                sendWsEnvelope(this._dcWs, { t: 'PING' });
                            }
                        }, 15000);
                        if (this.onConnectCallback) this.onConnectCallback(this.playerName, this.playerId, false);
                        resolve(true);
                    }
                } else if (msg.t === 'ERROR') {
                    if (!settled) {
                        clearTimeout(timeout);
                        settled = true;
                        try { ws.close(); } catch (e) {}
                        reject(new Error(msg.message || 'Il Master non ha ancora avviato la stanza in questo canale Discord.'));
                    }
                } else if (msg.t === 'KICKED') {
                    this._noRetry = true;
                    this._emitReconnectState({ state: 'closed', reason: 'kicked' });
                    try { ws.close(); } catch (e) {}
                } else if (msg.t === 'HOST_CLOSED') {
                    this._noRetry = true;
                    this._emitReconnectState({ state: 'closed', reason: 'host-closed' });
                    try { ws.close(); } catch (e) {}
                } else if (msg.t === 'MSG') {
                    this._handleRawData(msg.d, 'host');
                }
            };

            ws.onclose = () => {
                if (this._heartbeatTimer) {
                    clearInterval(this._heartbeatTimer);
                    this._heartbeatTimer = null;
                }
                if (this.hostConn) this.hostConn.open = false;
                if (!settled) {
                    clearTimeout(timeout);
                    settled = true;
                    reject(new Error('Connessione chiusa dal relay Discord.'));
                } else if (!this._noRetry && this.mode === 'client') {
                    this._emitReconnectState({ state: 'lost', reason: 'ws-closed' });
                }
            };
        });
    };

    // ==================== QUERY PERSONAGGI DISPONIBILI ====================
    proto.queryRoomCharacters = async function (roomId) {
        const roomDisplay = (typeof vttRoomCode !== 'undefined')
            ? vttRoomCode.display(roomId || DISCORD_ROOM)
            : (roomId || DISCORD_ROOM);
        const roomKey = (typeof vttRoomCode !== 'undefined') ? vttRoomCode.key(roomDisplay) : roomDisplay;
        const qid = 'q_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
        const wsUrl = buildWsUrl(roomKey, 'query', '', qid);

        return new Promise((resolve) => {
            let done = false;
            const ws = new WebSocket(wsUrl);
            const finish = (val) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                try { ws.close(); } catch (e) {}
                resolve(Array.isArray(val) ? val : []);
            };
            const timer = setTimeout(() => finish([]), 5000);

            ws.onopen = () => {
                sendWsEnvelope(ws, { t: 'QUERY_CHARS', qid });
            };
            ws.onmessage = (ev) => {
                try {
                    const msg = JSON.parse(ev.data);
                    if (msg && msg.t === 'QUERY_CHARS_RESULT') {
                        finish(Array.isArray(msg.chars) ? msg.chars : []);
                    } else if (msg && msg.t === 'ERROR') {
                        finish([]);
                    }
                } catch (e) {}
            };
            ws.onerror = () => finish([]);
        });
    };

    // ==================== INVIO / BROADCAST / CHIUSURA / KICK ====================
    proto.send = function (data, targetPeerId = null) {
        if (!data) return;
        if (this.mode === 'host') {
            if (!this._dcWs || this._dcWs.readyState !== WebSocket.OPEN) return;
            if (targetPeerId && targetPeerId !== 'local') {
                if (!this.connections[targetPeerId] || !this.connections[targetPeerId].conn || !this.connections[targetPeerId].conn.open) {
                    return;
                }
                sendPayloadViaRelay(this, this._dcWs, data, targetPeerId);
                return;
            }
            if (targetPeerId === 'local') return;
            sendPayloadViaRelay(this, this._dcWs, data, null);
        } else if (this.mode === 'client') {
            if (!this._dcWs || this._dcWs.readyState !== WebSocket.OPEN) return;
            sendPayloadViaRelay(this, this._dcWs, data, 'dm');
        }
    };

    proto.broadcast = function (data, targetPeerId = null) {
        return this.send(data, targetPeerId);
    };

    proto.closeRoom = function () {
        this._noRetry = true;
        if (this._heartbeatTimer) {
            clearInterval(this._heartbeatTimer);
            this._heartbeatTimer = null;
        }
        if (this._dcWs) {
            if (this.mode === 'host') {
                sendWsEnvelope(this._dcWs, { t: 'HOST_CLOSE' });
            }
            try { this._dcWs.close(); } catch (e) {}
            this._dcWs = null;
        }
        this.connections = {};
        if (this.hostConn) this.hostConn.open = false;
        this.mode = 'offline';
    };

    proto.kickPlayer = function (identifier) {
        if (this.mode !== 'host' || !this._dcWs) return false;
        let pid = this.connections[identifier] ? identifier : null;
        if (!pid) {
            const low = String(identifier || '').trim().toLowerCase();
            for (const k of Object.keys(this.connections)) {
                if (String(this.connections[k].name || '').trim().toLowerCase() === low) {
                    pid = k;
                    break;
                }
            }
        }
        if (!pid) return false;
        sendWsEnvelope(this._dcWs, { t: 'KICK', to: pid });
        const leftName = this.connections[pid].name;
        delete this.connections[pid];
        if (this.onDisconnectCallback) this.onDisconnectCallback(leftName, pid);
        return true;
    };

    proto.retryNow = function () {
        if (this.mode === 'client' && this.roomId && this.playerName) {
            return this.joinRoom(this.roomId, this.playerName).catch(() => {});
        }
    };

    // ==================== BRIDGE CSP-SAFE PER HANDLER INLINE (7TH SEA / INIZIATIVA DENTRO DISCORD) ====================
    // Discord (*.discordsays.com) applica una CSP che può bloccare gli attributi inline onclick/onchange/oninput/onmouseenter/onmouseleave
    // (usati intensivamente dalla Scheda Eroe 7th Sea e dal Tracker Iniziativa).
    // Questo bridge (attivo SOLO dentro Discord, zero eval, zero new Function, zero modifiche ai file protetti):
    // 1. Sposta gli attributi on* su data-vtt-dc-on* e rimuove l'attributo nativo (evita doppie esecuzioni e warning CSP);
    // 2. Esegue in modo sicuro chiamate di funzione su window (es. rollRisk(), toggleLock(), switchTab('details'), updateParticipantHPMath(0, this.value); this.value='').
    const INLINE_EVENTS = ['click', 'change', 'input', 'mouseenter', 'mouseleave'];

    function splitOutsideQuotes(str, sep) {
        const parts = [];
        let cur = '';
        let quote = null;
        let depth = 0;
        for (let i = 0; i < str.length; i++) {
            const ch = str[i];
            if (quote) {
                cur += ch;
                if (ch === '\\' && i + 1 < str.length) {
                    cur += str[++i];
                } else if (ch === quote) {
                    quote = null;
                }
                continue;
            }
            if (ch === "'" || ch === '"') {
                quote = ch;
                cur += ch;
                continue;
            }
            if (ch === '(') depth++;
            else if (ch === ')' && depth > 0) depth--;

            if (depth === 0 && str.slice(i, i + sep.length) === sep) {
                parts.push(cur);
                cur = '';
                i += sep.length - 1;
                continue;
            }
            cur += ch;
        }
        if (cur.trim() !== '' || parts.length > 0) parts.push(cur);
        return parts;
    }

    function evalSimpleArg(rawTok, el, ev) {
        const tok = String(rawTok || '').trim();
        if (!tok) return undefined;
        if ((tok.startsWith("'") && tok.endsWith("'")) || (tok.startsWith('"') && tok.endsWith('"'))) {
            const inner = tok.slice(1, -1);
            return inner.replace(/\\(['"\\nrt])/g, (_, c) => {
                if (c === 'n') return '\n';
                if (c === 'r') return '\r';
                if (c === 't') return '\t';
                return c;
            });
        }
        if (tok === 'true') return true;
        if (tok === 'false') return false;
        if (tok === 'null') return null;
        if (tok === 'undefined') return undefined;
        if (tok === 'event') return ev;
        if (tok === 'this') return el;
        if (tok === 'this.value') return el ? el.value : '';
        if (tok === 'this.checked') return el ? !!el.checked : false;
        if (/^-?\d+(?:\.\d+)?$/.test(tok)) return Number(tok);
        return tok;
    }

    function resolveWindowPath(pathStr) {
        const clean = String(pathStr || '').trim().replace(/^window\./, '');
        if (!clean) return { parent: window, value: undefined };
        const segs = clean.split('.');
        let parent = window;
        let cur = window;
        for (let i = 0; i < segs.length; i++) {
            if (cur == null) return { parent: null, value: undefined };
            parent = cur;
            cur = cur[segs[i]];
        }
        return { parent, value: cur };
    }

    function executeSingleStatement(stmt, el, ev, stopState) {
        const s = String(stmt || '').trim();
        if (!s) return;

        if (/^event\.stopPropagation\s*\(\s*\)$/.test(s)) {
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
            if (stopState) stopState.stopped = true;
            return;
        }

        const assignMatch = s.match(/^this\.([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/);
        if (assignMatch && el) {
            el[assignMatch[1]] = evalSimpleArg(assignMatch[2], el, ev);
            return;
        }

        // Gestisce eventuali guardie && (es. window.seventhSeaCompendium && window.seventhSeaCompendium.openCustomEditor('...'))
        const andParts = splitOutsideQuotes(s, '&&').map(p => p.trim()).filter(Boolean);
        if (andParts.length > 1) {
            for (let i = 0; i < andParts.length - 1; i++) {
                const { value } = resolveWindowPath(andParts[i]);
                if (!value) return;
            }
            executeSingleStatement(andParts[andParts.length - 1], el, ev, stopState);
            return;
        }

        const callMatch = s.match(/^([A-Za-z_$][\w$.]*)\s*\(([\s\S]*)\)$/);
        if (!callMatch) return;
        const { parent, value: fn } = resolveWindowPath(callMatch[1]);
        if (typeof fn !== 'function') return;

        const argsRaw = callMatch[2].trim();
        const args = argsRaw
            ? splitOutsideQuotes(argsRaw, ',').map(tok => evalSimpleArg(tok, el, ev))
            : [];
        fn.apply(parent || window, args);
    }

    function runInlineExpr(expr, el, ev, stopState) {
        if (!expr) return;
        const stmts = splitOutsideQuotes(String(expr), ';');
        for (let i = 0; i < stmts.length; i++) {
            try {
                executeSingleStatement(stmts[i], el, ev, stopState);
            } catch (err) {
                console.warn('[DiscordTransport CSP Bridge] Errore esecuzione handler:', stmts[i], err);
            }
        }
    }

    function bindMouseEventsIfNeeded(el) {
        if (!el || el.nodeType !== 1) return;
        for (let i = 0; i < 2; i++) {
            const evName = i === 0 ? 'mouseenter' : 'mouseleave';
            const dataAttr = 'data-vtt-dc-on' + evName;
            if (el.hasAttribute(dataAttr) && !el['_vttDcBound_' + evName]) {
                el['_vttDcBound_' + evName] = true;
                el.addEventListener(evName, (ev) => {
                    runInlineExpr(el.getAttribute(dataAttr), el, ev, null);
                });
            }
        }
    }

    function migrateInlineElement(el) {
        if (!el || el.nodeType !== 1) return;
        for (let i = 0; i < INLINE_EVENTS.length; i++) {
            const evName = INLINE_EVENTS[i];
            const attr = 'on' + evName;
            if (!el.hasAttribute(attr)) continue;
            const expr = el.getAttribute(attr);
            const dataAttr = 'data-vtt-dc-on' + evName;
            el.setAttribute(dataAttr, expr);
            el.removeAttribute(attr);
        }
        bindMouseEventsIfNeeded(el);
    }

    function migrateInlineSubtree(root) {
        if (!root || root.nodeType !== 1) return;
        migrateInlineElement(root);
        const sel = INLINE_EVENTS.map(e => '[on' + e + ']').join(',') + ',[data-vtt-dc-onmouseenter],[data-vtt-dc-onmouseleave]';
        const list = root.querySelectorAll(sel);
        for (let i = 0; i < list.length; i++) {
            migrateInlineElement(list[i]);
        }
    }

    function rewriteInlineHtmlForCsp(html) {
        if (typeof html !== 'string' || !/\bon(?:click|change|input|mouseenter|mouseleave)\s*=/i.test(html)) {
            return html;
        }
        return html.replace(/([\s<])on(click|change|input|mouseenter|mouseleave)(\s*=\s*["'])/gi, (_, pre, ev, eq) => {
            return pre + 'data-vtt-dc-on' + ev.toLowerCase() + eq;
        });
    }

    let cspBridgeInstalled = false;
    function installDiscordCspInlineBridge() {
        if (cspBridgeInstalled || typeof document === 'undefined') return;
        cspBridgeInstalled = true;

        // Pre-riscrittura su innerHTML (solo dentro Discord): evita anche gli avvisi CSP in console
        try {
            const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
            if (desc && typeof desc.set === 'function' && typeof desc.get === 'function') {
                Object.defineProperty(Element.prototype, 'innerHTML', {
                    configurable: true,
                    enumerable: desc.enumerable,
                    get: desc.get,
                    set: function (val) {
                        desc.set.call(this, rewriteInlineHtmlForCsp(val));
                    }
                });
            }
        } catch (e) {}

        migrateInlineSubtree(document.documentElement);

        ['click', 'change', 'input'].forEach((evName) => {
            const dataAttr = 'data-vtt-dc-on' + evName;
            const rawAttr = 'on' + evName;
            document.addEventListener(evName, (ev) => {
                const stopState = { stopped: false };
                let cur = ev.target;
                while (cur && cur.nodeType === 1) {
                    if (cur.hasAttribute(rawAttr)) migrateInlineElement(cur);
                    if (cur.hasAttribute(dataAttr)) {
                        if (!cur.disabled) {
                            runInlineExpr(cur.getAttribute(dataAttr), cur, ev, stopState);
                        }
                        if (stopState.stopped) break;
                    }
                    cur = cur.parentElement;
                }
            });
        });

        if (typeof MutationObserver === 'function' && document.documentElement) {
            const mo = new MutationObserver((mutations) => {
                for (let i = 0; i < mutations.length; i++) {
                    const m = mutations[i];
                    if (m.type === 'attributes') {
                        migrateInlineElement(m.target);
                    } else if (m.type === 'childList' && m.addedNodes) {
                        for (let j = 0; j < m.addedNodes.length; j++) {
                            const n = m.addedNodes[j];
                            if (n && n.nodeType === 1) migrateInlineSubtree(n);
                        }
                    }
                }
            });
            mo.observe(document.documentElement, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: INLINE_EVENTS.map(e => 'on' + e)
            });
        }
    }

    // Attiva subito il bridge CSP (prima ancora che gli script dei moduli come 7thsea/sheet.js creino DOM)
    installDiscordCspInlineBridge();

    // ==================== ADATTAMENTO UX LEGGERO DENTRO DISCORD ====================
    document.addEventListener('DOMContentLoaded', () => {
        installDiscordCspInlineBridge();
        const isDmPage = !!document.getElementById('dm-floating-tools');

        if (isDmPage) {
            // Nasconde i pulsanti popout 2° schermo/TV non usati dentro iframe Discord
            const btnTv = document.getElementById('btn-open-player');
            const btnOpenOnline = document.getElementById('btn-open-player-online');
            if (btnTv) btnTv.style.display = 'none';
            if (btnOpenOnline) btnOpenOnline.style.display = 'none';

            // Precompila e blocca visivamente il codice stanza sul canale Discord corrente
            const codeInp = document.getElementById('campaign-room-code');
            const randBtn = document.getElementById('btn-room-code-random');
            if (codeInp) {
                codeInp.value = DISCORD_ROOM;
                codeInp.title = `Canale Discord: ${DISCORD_CH_NAME}`;
            }
            if (randBtn) randBtn.style.display = 'none';

            const statusEl = document.getElementById('online-status');
            if (statusEl) {
                statusEl.innerHTML = `<span style="color:#a5b4fc; font-weight:bold;">🟣 Discord: ${DISCORD_CH_NAME}</span><br><span style="font-size:11px; color:#aaa;">Seleziona una campagna e premi «Avvia Stanza»</span>`;
            }
        } else {
            // Lato Giocatore dentro Discord: precompila stanza + nome Discord e interroga subito i PG disponibili
            const roomInp = document.getElementById('login-room');
            const nameInp = document.getElementById('login-name');
            const offlineBtn = document.getElementById('btn-login-offline');
            if (offlineBtn) offlineBtn.style.display = 'none';

            if (roomInp) {
                roomInp.value = DISCORD_ROOM;
                roomInp.readOnly = true;
                roomInp.style.borderColor = '#5865f2';
                roomInp.style.color = '#c7d2fe';
                roomInp.title = `Canale Vocale Discord: ${DISCORD_CH_NAME}`;
            }
            if (nameInp && DISCORD_NAME) {
                nameInp.value = DISCORD_NAME;
            }
            // Avvia la ricerca automatica dei PG della campagna dopo il setup di player.js
            setTimeout(() => {
                if (roomInp) {
                    roomInp.dispatchEvent(new Event('input', { bubbles: true }));
                }
            }, 350);
        }
    });
})();
