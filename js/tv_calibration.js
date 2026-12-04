// js/tv_calibration.js — Calibrazione «1 Pollice Reale» per TV Orizzontale e Miniature Fisiche (Scaletta 2.4 — Opzione C)
// - Agisce ESCLUSIVAMENTE in Modalità TV (?mode=tv oppure "Nascondi Barra Giocatori (Modalità TV)").
// - In gioco classico non applica alcun blocco zoom, rotazione, filtro token o sagoma.
// - Funziona sia con TV collegata come 2° schermo locale (BroadcastChannel) sia via web (tablet + HDMI / PeerJS).
// - Rotazione mappa TV a passi di 90° (0° / 90° / 180° / 270°) con riempimento 100% senza bande nere.
// - Riquadro "Inquadratura TV" (Solo DM) come singolo overlay DOM (#dm-tv-frame-overlay): zero scie/ghost su ui-layer.
// - 0% CPU (nessun loop continuo), 0 byte aggiunti a STATE_SYNC, 0 file protetti toccati.

(function () {
    'use strict';

    const STORAGE_KEY_STATE = 'vtt_tv_calib_state_v1';
    const STORAGE_KEY_PRESETS = 'vtt_tv_calib_presets_v1';
    const IS_DM = !!document.getElementById('dm-floating-tools');
    const URL_IS_TV = (() => {
        try { return new URLSearchParams(window.location.search).get('mode') === 'tv'; } catch (e) { return false; }
    })();

    const DEFAULT_STATE = {
        enabled: false,         // 🔒 Blocca Scala 1:1 sulla TV
        pxPerInch: 52.0,        // px CSS per 1 pollice reale (25,4 mm) sullo schermo TV
        targetMm: 25.4,         // misura 1 quadretto in mm (25.4 | 25 | 28 | 30)
        showGuide: false,       // mostra sagoma fisica sulla TV
        guideType: 'card',      // 'card' | 'ruler' | 'base'
        rotationDeg: 0,         // 🔄 Rotazione mappa TV: 0 | 90 | 180 | 270
        hidePcTokens: false,    // 👻 Nascondi Token PG su TV
        tvDiagonal: 43,         // diagonale TV in pollici (per calcolo rapido)
        showFrameOnDm: true     // 🟦 Riquadro Inquadratura TV (Solo DM)
    };

    const CLIENT_ID = 'tvc_' + Math.random().toString(36).slice(2, 9);
    let state = Object.assign({}, DEFAULT_STATE);
    let savedPresets = [];
    const tvClients = new Map(); // clientId -> viewport info (solo peer realmente in Modalità TV)
    let tvViewport = null;      // ultimo viewport TV attivo
    let wasReportedAsTv = false;
    let lastTvSyncCenter = null; // { centerX, centerY } ricevuto da VIEW_SYNC o TV_CENTER_AT
    let guideOverlayEl = null;
    let guideCanvasEl = null;
    let tvBadgeEl = null;
    let dmFrameEl = null;
    let dmFrameLabelEl = null;
    let lastViewportReportAt = 0;
    let viewportReportTimer = null;

    function tr(key) {
        return (typeof window.t === 'function') ? window.t(key) : key;
    }

    function clamp(val, min, max, fallback) {
        const n = Number(val);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, n));
    }

    function normalizeRotation(rawDeg, legacyRot180) {
        if (rawDeg !== undefined && rawDeg !== null) {
            const n = ((Math.round(Number(rawDeg) / 90) * 90) % 360 + 360) % 360;
            if ([0, 90, 180, 270].includes(n)) return n;
        }
        return legacyRot180 ? 180 : 0;
    }

    function sanitizeState(raw) {
        const r = raw || {};
        const s = Object.assign({}, DEFAULT_STATE, r);
        s.enabled = !!s.enabled;
        s.pxPerInch = Math.round(clamp(s.pxPerInch, 18, 260, DEFAULT_STATE.pxPerInch) * 10) / 10;
        const mm = Number(s.targetMm);
        s.targetMm = [25.4, 25, 28, 30].includes(mm) ? mm : 25.4;
        s.showGuide = !!s.showGuide;
        s.guideType = ['card', 'ruler', 'base'].includes(s.guideType) ? s.guideType : 'card';
        s.rotationDeg = normalizeRotation(r.rotationDeg, r.rotate180);
        delete s.rotate180;
        s.hidePcTokens = !!s.hidePcTokens;
        s.tvDiagonal = clamp(s.tvDiagonal, 10, 120, 43);
        s.showFrameOnDm = s.showFrameOnDm !== false;
        return s;
    }

    function loadDmStorage() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY_STATE);
            if (raw) {
                const parsed = JSON.parse(raw);
                // All'avvio non lasciare la sagoma fisica accesa sulla TV per sbaglio
                state = sanitizeState(Object.assign({}, parsed, { showGuide: false }));
            }
        } catch (e) {}
        try {
            const rawP = localStorage.getItem(STORAGE_KEY_PRESETS);
            if (rawP) {
                const arr = JSON.parse(rawP);
                if (Array.isArray(arr)) savedPresets = arr.filter(p => p && p.name && Number.isFinite(Number(p.pxPerInch)));
            }
        } catch (e) {}
    }

    function saveDmStorage() {
        if (!IS_DM) return;
        try {
            localStorage.setItem(STORAGE_KEY_STATE, JSON.stringify(state));
        } catch (e) {}
    }

    function saveDmPresets() {
        if (!IS_DM) return;
        try {
            localStorage.setItem(STORAGE_KEY_PRESETS, JSON.stringify(savedPresets));
        } catch (e) {}
    }

    function buildSyncPayload() {
        return {
            enabled: !!state.enabled,
            pxPerInch: state.pxPerInch,
            targetMm: state.targetMm,
            showGuide: !!state.showGuide,
            guideType: state.guideType,
            rotationDeg: state.rotationDeg,
            hidePcTokens: !!state.hidePcTokens,
            tvDiagonal: state.tvDiagonal
        };
    }

    // ==================== CONTESTO TV ====================
    function isTvContext() {
        if (IS_DM) {
            const hideCb = document.getElementById('hide-toolbar-toggle');
            return !!(hideCb && hideCb.checked) || !!(tvViewport && tvViewport.isTv);
        }
        return URL_IS_TV || !!window._vttTvHiddenByDm;
    }

    function getTargetScale() {
        const eng = window.engine;
        const gridSize = (eng && eng.grid && eng.grid.size > 0) ? eng.grid.size : 50;
        const cellPx = state.pxPerInch * (state.targetMm / 25.4);
        return Math.max(0.05, Math.min(12, cellPx / gridSize));
    }

    function isScaleLocked() {
        return !IS_DM && isTvContext() && !!state.enabled;
    }

    function getRotationDeg() {
        return (!IS_DM && isTvContext()) ? state.rotationDeg : 0;
    }

    function isRotated180() {
        return getRotationDeg() === 180;
    }

    // Converte coordinate schermo (clientX, clientY) nelle coordinate locali del container mappa ruotato (0/90/180/270)
    function mapScreenPoint(clientX, clientY, rect) {
        const rot = getRotationDeg();
        if (rot === 0) {
            return { x: clientX - rect.left, y: clientY - rect.top };
        }
        const vw = window.innerWidth || rect.width || 1;
        const vh = window.innerHeight || rect.height || 1;
        if (rot === 180) {
            return { x: vw - clientX, y: vh - clientY };
        }
        if (rot === 90) {
            // Container width = vh, height = vw, ruotato +90° CW attorno al centro
            return { x: clientY, y: vw - clientX };
        }
        if (rot === 270) {
            // Container width = vh, height = vw, ruotato +270° (-90° CCW) attorno al centro
            return { x: vh - clientY, y: clientX };
        }
        return { x: clientX - rect.left, y: clientY - rect.top };
    }

    function isHidePcTokensActive() {
        return !IS_DM && isTvContext() && !!state.hidePcTokens;
    }

    function isPcToken(t) {
        if (!t || t.isEvocation) return false;
        return t.category === 'personaggi' || !!(t.pcSheet || t.hasPcSheet);
    }

    // ==================== STILI CSS CONDIVISI ====================
    function injectStyles() {
        if (document.getElementById('vtt-tv-calib-styles')) return;
        const style = document.createElement('style');
        style.id = 'vtt-tv-calib-styles';
        style.textContent = `
            #main-canvas-container.vtt-tv-rot-90 {
                position: fixed !important;
                left: 50% !important;
                top: 50% !important;
                right: auto !important;
                bottom: auto !important;
                width: 100vh !important;
                height: 100vw !important;
                transform: translate(-50%, -50%) rotate(90deg) !important;
                transform-origin: center center !important;
            }
            #main-canvas-container.vtt-tv-rot-180 {
                position: fixed !important;
                left: 0 !important;
                top: 0 !important;
                width: 100vw !important;
                height: 100vh !important;
                transform: rotate(180deg) !important;
                transform-origin: center center !important;
            }
            #main-canvas-container.vtt-tv-rot-270 {
                position: fixed !important;
                left: 50% !important;
                top: 50% !important;
                right: auto !important;
                bottom: auto !important;
                width: 100vh !important;
                height: 100vw !important;
                transform: translate(-50%, -50%) rotate(270deg) !important;
                transform-origin: center center !important;
            }
            #dm-tv-frame-overlay {
                position: absolute;
                z-index: 9;
                pointer-events: none;
                display: none;
                box-sizing: border-box;
                border: 2.5px dashed #38bdf8;
                background: rgba(56, 189, 248, 0.08);
                box-shadow: 0 0 0 1px rgba(2, 132, 199, 0.35);
            }
            #dm-tv-frame-label {
                position: absolute;
                left: -2px;
                top: -22px;
                background: rgba(2, 132, 199, 0.94);
                color: #ffffff;
                font-family: sans-serif;
                font-size: 11px;
                font-weight: bold;
                padding: 2px 7px;
                border-radius: 4px 4px 0 0;
                white-space: nowrap;
                box-shadow: 0 2px 6px rgba(0,0,0,0.45);
            }
            #tv-calibration-guide-overlay {
                position: fixed;
                inset: 0;
                z-index: 1055;
                pointer-events: none;
                display: none;
            }
            #tv-calibration-guide-overlay canvas {
                width: 100%;
                height: 100%;
                display: block;
            }
            #tv-calibration-status-badge {
                position: fixed;
                top: 10px;
                left: 50%;
                transform: translateX(-50%);
                z-index: 1056;
                background: rgba(14, 18, 28, 0.9);
                border: 1px solid #38bdf8;
                color: #e0f2fe;
                padding: 4px 11px;
                border-radius: 99px;
                font-size: 11px;
                font-weight: 700;
                font-family: sans-serif;
                pointer-events: none;
                display: none;
                box-shadow: 0 4px 12px rgba(0,0,0,0.55);
                white-space: nowrap;
            }
            .dm-tv-calib-diag-btn,
            .dm-tv-calib-rot-btn {
                flex: 1;
                min-width: 0;
                padding: 3px 2px;
                font-size: 10.5px;
                font-weight: bold;
                background: #1a1e28;
                color: #cbd5e1;
                border: 1px solid #3c465e;
                border-radius: 4px;
                cursor: pointer;
                margin: 0;
            }
            .dm-tv-calib-diag-btn.active {
                background: #0c4a6e;
                color: #fff;
                border-color: #38bdf8;
            }
            .dm-tv-calib-rot-btn.active {
                background: #581c87;
                color: #fff;
                border-color: #c084fc;
            }
            .dm-tv-calib-guide-btn {
                flex: 1;
                min-width: 0;
                padding: 4px 2px;
                font-size: 10.5px;
                font-weight: bold;
                background: #1d212c;
                color: #fde68a;
                border: 1px solid #4a4534;
                border-radius: 4px;
                cursor: pointer;
                margin: 0;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .dm-tv-calib-guide-btn.active {
                background: #78350f;
                color: #fff;
                border-color: #fbbf24;
            }
        `;
        document.head.appendChild(style);
    }

    // ==================== LATO TV / GIOCATORE ====================
    function ensureGuideOverlay() {
        if (IS_DM) return null;
        if (!guideOverlayEl) {
            guideOverlayEl = document.createElement('div');
            guideOverlayEl.id = 'tv-calibration-guide-overlay';
            guideCanvasEl = document.createElement('canvas');
            guideCanvasEl.id = 'tv-calibration-guide-canvas';
            guideOverlayEl.appendChild(guideCanvasEl);
            document.body.appendChild(guideOverlayEl);
        }
        if (!tvBadgeEl) {
            tvBadgeEl = document.createElement('div');
            tvBadgeEl.id = 'tv-calibration-status-badge';
            document.body.appendChild(tvBadgeEl);
        }
        return guideOverlayEl;
    }

    function renderGuideOverlay() {
        if (IS_DM) return;
        ensureGuideOverlay();
        const active = isTvContext() && !!state.showGuide;
        if (!active) {
            guideOverlayEl.style.display = 'none';
            tvBadgeEl.style.display = 'none';
            return;
        }

        guideOverlayEl.style.display = 'block';
        const w = window.innerWidth || 800;
        const h = window.innerHeight || 600;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        guideCanvasEl.width = Math.round(w * dpr);
        guideCanvasEl.height = Math.round(h * dpr);
        const ctx = guideCanvasEl.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const pxPerMm = state.pxPerInch / 25.4;
        const cx = w / 2;
        const cy = h / 2;

        ctx.fillStyle = 'rgba(8, 12, 20, 0.32)';
        ctx.fillRect(0, 0, w, h);

        ctx.save();
        if (state.guideType === 'card') {
            const cw = 85.6 * pxPerMm;
            const ch = 53.98 * pxPerMm;
            const x = cx - cw / 2;
            const y = cy - ch / 2;

            ctx.fillStyle = 'rgba(2, 132, 199, 0.28)';
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 2.5;
            ctx.beginPath();
            if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, cw, ch, 8);
            else ctx.rect(x, y, cw, ch);
            ctx.fill();
            ctx.stroke();

            ctx.fillStyle = 'rgba(251, 191, 36, 0.65)';
            ctx.fillRect(x + cw * 0.12, y + ch * 0.34, cw * 0.16, ch * 0.24);

            ctx.strokeStyle = 'rgba(125, 211, 252, 0.5)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(cx - 8, cy); ctx.lineTo(cx + 8, cy);
            ctx.moveTo(cx, cy - 8); ctx.lineTo(cx, cy + 8);
            ctx.stroke();

            ctx.fillStyle = '#fff';
            ctx.font = 'bold 13px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(tr('💳 Appoggia una Carta di Credito / Tessera qui'), cx, y + ch + 22);
            ctx.fillStyle = '#7dd3fc';
            ctx.font = 'bold 12px monospace';
            ctx.fillText('85,6 × 54,0 mm (ISO ID-1)', cx, y - 10);
        } else if (state.guideType === 'ruler') {
            const rw = 100 * pxPerMm;
            const rh = 46;
            const x = cx - rw / 2;
            const y = cy - rh / 2;

            ctx.fillStyle = 'rgba(245, 158, 11, 0.28)';
            ctx.strokeStyle = '#fbbf24';
            ctx.lineWidth = 2.5;
            ctx.fillRect(x, y, rw, rh);
            ctx.strokeRect(x, y, rw, rh);

            ctx.strokeStyle = '#fef3c7';
            ctx.fillStyle = '#fef3c7';
            ctx.font = 'bold 11px monospace';
            ctx.textAlign = 'center';
            for (let mm = 0; mm <= 100; mm += 5) {
                const tx = x + mm * pxPerMm;
                const isCm = (mm % 10 === 0);
                const is5Cm = (mm % 50 === 0);
                const tickH = is5Cm ? 20 : (isCm ? 14 : 8);
                ctx.lineWidth = isCm ? 1.6 : 1;
                ctx.beginPath();
                ctx.moveTo(tx, y);
                ctx.lineTo(tx, y + tickH);
                ctx.stroke();
                if (isCm) {
                    ctx.fillText(String(mm / 10), tx, y + 34);
                }
            }
            ctx.fillStyle = '#fbbf24';
            ctx.font = 'bold 13px sans-serif';
            ctx.fillText(tr('📏 Righello reale: 10 cm (100 mm)'), cx, y - 12);
        } else {
            const cell = state.targetMm * pxPerMm;
            const x = cx - cell;
            const y = cy - cell;

            ctx.fillStyle = 'rgba(251, 191, 36, 0.18)';
            ctx.strokeStyle = '#fbbf24';
            ctx.lineWidth = 2.5;
            ctx.fillRect(x, y, cell * 2, cell * 2);
            ctx.strokeRect(x, y, cell * 2, cell * 2);
            ctx.beginPath();
            ctx.moveTo(cx, y); ctx.lineTo(cx, y + cell * 2);
            ctx.moveTo(x, cy); ctx.lineTo(x + cell * 2, cy);
            ctx.stroke();

            ctx.strokeStyle = '#4ade80';
            ctx.lineWidth = 2;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.arc(x + cell / 2, y + cell / 2, (25 * pxPerMm) / 2, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);

            ctx.fillStyle = '#fef3c7';
            ctx.font = 'bold 13px sans-serif';
            ctx.textAlign = 'center';
            const mmTxt = String(state.targetMm).replace('.', ',');
            ctx.fillText(`♟️ 2×2 (${mmTxt} mm) + Ø 25 mm`, cx, y - 12);
        }
        ctx.restore();

        tvBadgeEl.style.display = 'block';
        tvBadgeEl.textContent = `📐 ${tr('Calibrazione TV')}: ${state.pxPerInch.toFixed(1)} px/in · 1 cella = ${String(state.targetMm).replace('.', ',')} mm`;
    }

    function applyRotationToTv() {
        if (IS_DM) return;
        const container = document.getElementById('main-canvas-container');
        if (!container) return;
        const rot = getRotationDeg();
        const prevRot = Number(container.dataset.vttTvRot || 0);

        // Salva il centro mondo corrente prima di cambiare le dimensioni del container (es. 0° <-> 90°)
        const eng = window.engine;
        let savedCenter = null;
        if (prevRot !== rot && eng && eng.container && eng.scale > 0) {
            const oldW = eng.container.clientWidth || window.innerWidth || 1;
            const oldH = eng.container.clientHeight || window.innerHeight || 1;
            savedCenter = {
                centerX: (oldW / 2 - eng.offsetX) / eng.scale,
                centerY: (oldH / 2 - eng.offsetY) / eng.scale
            };
        }

        container.classList.remove('vtt-tv-rot-90', 'vtt-tv-rot-180', 'vtt-tv-rot-270');
        if (rot === 90) container.classList.add('vtt-tv-rot-90');
        else if (rot === 180) container.classList.add('vtt-tv-rot-180');
        else if (rot === 270) container.classList.add('vtt-tv-rot-270');
        container.dataset.vttTvRot = String(rot);

        if (prevRot !== rot && eng) {
            if (typeof eng.resizeUI === 'function') eng.resizeUI();
            if (savedCenter && eng.container && eng.scale > 0) {
                const newW = eng.container.clientWidth || window.innerWidth || 1;
                const newH = eng.container.clientHeight || window.innerHeight || 1;
                eng.offsetX = newW / 2 - savedCenter.centerX * eng.scale;
                eng.offsetY = newH / 2 - savedCenter.centerY * eng.scale;
                eng.renderViewport();
            }
        }
    }

    function filterTokensVisibility(tokens) {
        if (IS_DM || !Array.isArray(tokens)) return false;
        const hidePcs = isHidePcTokensActive();
        let changed = false;
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (!t) continue;
            if (hidePcs && isPcToken(t)) {
                if (t._tvOrigVisible === undefined) {
                    t._tvOrigVisible = (t.visible !== false);
                }
                if (t.visible !== false) {
                    t.visible = false;
                    changed = true;
                }
            } else if (t._tvOrigVisible !== undefined) {
                const orig = !!t._tvOrigVisible;
                delete t._tvOrigVisible;
                if (t.visible !== orig) {
                    t.visible = orig;
                    changed = true;
                }
            }
        }
        return changed;
    }

    function enforceScale(centerOverride) {
        if (IS_DM) return false;
        const eng = window.engine;
        if (!eng || !eng.container || !eng.mapImage) return false;
        if (!isScaleLocked()) return false;

        const w = eng.container.clientWidth || window.innerWidth || 1;
        const h = eng.container.clientHeight || window.innerHeight || 1;
        const oldScale = eng.scale > 0 ? eng.scale : 1;

        let cx, cy;
        if (centerOverride && Number.isFinite(centerOverride.centerX) && Number.isFinite(centerOverride.centerY)) {
            cx = centerOverride.centerX;
            cy = centerOverride.centerY;
            lastTvSyncCenter = { centerX: cx, centerY: cy };
        } else if (lastTvSyncCenter && Number.isFinite(lastTvSyncCenter.centerX)) {
            cx = lastTvSyncCenter.centerX;
            cy = lastTvSyncCenter.centerY;
        } else {
            cx = (w / 2 - eng.offsetX) / oldScale;
            cy = (h / 2 - eng.offsetY) / oldScale;
        }

        const targetScale = getTargetScale();
        eng.scale = targetScale;
        eng.offsetX = w / 2 - cx * eng.scale;
        eng.offsetY = h / 2 - cy * eng.scale;
        eng.renderViewport();
        scheduleViewportReport();
        return true;
    }

    function reportViewportToDm(force) {
        if (IS_DM) return;
        const eng = window.engine;
        const net = window.network;
        if (!eng || !eng.container || !net || typeof net.send !== 'function') return;
        const tvNow = isTvContext();
        // Un giocatore classico che non è mai stato TV non invia nulla al Master
        if (!tvNow && !wasReportedAsTv) return;
        const now = Date.now();
        if (!force && tvNow && now - lastViewportReportAt < 180) return;
        lastViewportReportAt = now;
        wasReportedAsTv = tvNow;

        const w = eng.container.clientWidth || window.innerWidth || 0;
        const h = eng.container.clientHeight || window.innerHeight || 0;
        const sc = eng.scale > 0 ? eng.scale : 1;
        const cx = (w / 2 - eng.offsetX) / sc;
        const cy = (h / 2 - eng.offsetY) / sc;

        net.send({
            type: 'TV_VIEWPORT_INFO',
            payload: {
                clientId: CLIENT_ID,
                isTv: tvNow,
                width: Math.round(w),
                height: Math.round(h),
                screenW: (window.screen && window.screen.width) ? Math.round(window.screen.width) : Math.round(window.innerWidth || w),
                screenH: (window.screen && window.screen.height) ? Math.round(window.screen.height) : Math.round(window.innerHeight || h),
                dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100,
                rotationDeg: getRotationDeg(),
                centerX: Math.round(cx * 10) / 10,
                centerY: Math.round(cy * 10) / 10,
                scale: Math.round(sc * 10000) / 10000
            }
        });
    }

    function scheduleViewportReport(force) {
        if (IS_DM) return;
        if (viewportReportTimer) clearTimeout(viewportReportTimer);
        viewportReportTimer = setTimeout(() => {
            viewportReportTimer = null;
            reportViewportToDm(!!force);
        }, force ? 20 : 120);
    }

    function applyAllTvEffects() {
        if (IS_DM) return;
        applyRotationToTv();
        renderGuideOverlay();

        const eng = window.engine;
        if (eng) {
            const visChanged = filterTokensVisibility(eng.tokens);
            if (visChanged && eng.mapImage) {
                if (typeof eng.renderTokensLayer === 'function') eng.renderTokensLayer();
                else if (typeof eng.renderAll === 'function') eng.renderAll();
            }
            if (isScaleLocked()) {
                enforceScale();
            }
        }
        scheduleViewportReport(true);
    }

    function applyRemoteState(payload) {
        if (IS_DM || !payload) return;
        state = sanitizeState(payload);
        applyAllTvEffects();
    }

    function applyRemoteCenter(payload) {
        if (IS_DM || !payload || !isTvContext()) return;
        const eng = window.engine;
        if (!eng || !eng.container) return;
        const cx = Number(payload.centerX);
        const cy = Number(payload.centerY);
        if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;
        lastTvSyncCenter = { centerX: cx, centerY: cy };
        if (isScaleLocked()) {
            enforceScale({ centerX: cx, centerY: cy });
        } else {
            const w = eng.container.clientWidth || window.innerWidth || 1;
            const h = eng.container.clientHeight || window.innerHeight || 1;
            eng.offsetX = w / 2 - cx * eng.scale;
            eng.offsetY = h / 2 - cy * eng.scale;
            eng.renderViewport();
            scheduleViewportReport(true);
        }
    }

    function onTvContextChanged() {
        if (IS_DM) {
            updateDmUi();
            updateDmFrameOverlay();
            return;
        }
        if (!isTvContext()) {
            lastTvSyncCenter = null;
            applyRotationToTv();
            renderGuideOverlay();
            const eng = window.engine;
            if (eng) {
                const changed = filterTokensVisibility(eng.tokens);
                if (changed && eng.mapImage && typeof eng.renderTokensLayer === 'function') {
                    eng.renderTokensLayer();
                }
            }
            reportViewportToDm(true);
        } else {
            applyAllTvEffects();
        }
    }

    function onLocalPan() {
        if (IS_DM) return;
        lastTvSyncCenter = null;
        if (isTvContext()) {
            scheduleViewportReport(false);
        }
    }

    function hookPlayerEngine() {
        const eng = window.engine;
        if (!eng || eng._vttTvCalibHooked) return;
        eng._vttTvCalibHooked = true;

        const origFit = eng.fitToScreen.bind(eng);
        eng.fitToScreen = function () {
            origFit();
            if (isScaleLocked()) {
                if (eng.mapImage) {
                    const center = lastTvSyncCenter || { centerX: eng.mapImage.width / 2, centerY: eng.mapImage.height / 2 };
                    enforceScale(center);
                } else {
                    enforceScale();
                }
            } else if (isTvContext()) {
                scheduleViewportReport();
            }
        };

        window.addEventListener('resize', () => {
            if (isTvContext()) {
                renderGuideOverlay();
                if (isScaleLocked()) enforceScale();
                scheduleViewportReport();
            }
        });

        // Scorciatoia rapida sulla TV: tasto C apre/chiude la sagoma di calibrazione in Modalità TV
        window.addEventListener('keydown', (e) => {
            if (!isTvContext()) return;
            const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
            if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
            if (e.key === 'c' || e.key === 'C') {
                if (e.ctrlKey || e.metaKey || e.altKey) return;
                state.showGuide = !state.showGuide;
                renderGuideOverlay();
            }
        });
    }

    // ==================== LATO MASTER ====================
    function sendToTv(peerId) {
        if (!IS_DM || !window.network || typeof window.network.send !== 'function') return;
        const msg = { type: 'TV_CALIBRATION_SYNC', payload: buildSyncPayload() };
        if (peerId) {
            if (window.network.connections && window.network.connections[peerId] && window.network.connections[peerId].conn && window.network.connections[peerId].conn.open) {
                window.network.send(msg, peerId);
            } else if (peerId === 'local') {
                window.network.send(msg);
            }
            return;
        }
        window.network.send(msg);
    }

    function sendCenterTvHere() {
        if (!IS_DM || !window.engine || !window.engine.container || !window.network) return;
        const eng = window.engine;
        const sc = eng.scale > 0 ? eng.scale : 1;
        const cx = (eng.container.clientWidth / 2 - eng.offsetX) / sc;
        const cy = (eng.container.clientHeight / 2 - eng.offsetY) / sc;
        if (tvViewport) {
            tvViewport.centerX = cx;
            tvViewport.centerY = cy;
        }
        window.network.send({
            type: 'TV_CENTER_AT',
            payload: { centerX: Math.round(cx * 10) / 10, centerY: Math.round(cy * 10) / 10 }
        });
        updateDmFrameOverlay();
    }

    function refreshActiveTvViewport() {
        let best = null;
        tvClients.forEach((info) => {
            if (!best || (info.updatedAt || 0) >= (best.updatedAt || 0)) best = info;
        });
        tvViewport = best;
    }

    function handleViewportInfoFromTv(payload) {
        if (!IS_DM || !payload) return;
        const cid = payload.clientId || '_default_tv';
        if (!payload.isTv) {
            if (tvClients.delete(cid)) {
                refreshActiveTvViewport();
                updateDmUi();
                updateDmFrameOverlay();
            }
            return;
        }
        tvClients.set(cid, {
            clientId: cid,
            isTv: true,
            width: Math.max(100, Number(payload.width) || 1920),
            height: Math.max(100, Number(payload.height) || 1080),
            screenW: Math.max(100, Number(payload.screenW) || Number(payload.width) || 1920),
            screenH: Math.max(100, Number(payload.screenH) || Number(payload.height) || 1080),
            dpr: Number(payload.dpr) || 1,
            rotationDeg: normalizeRotation(payload.rotationDeg, false),
            centerX: Number(payload.centerX),
            centerY: Number(payload.centerY),
            scale: Number(payload.scale) || 1,
            updatedAt: Date.now()
        });
        refreshActiveTvViewport();
        updateDmUi();
        updateDmFrameOverlay();
    }

    function computePxPerInchFromDiagonal(diagInches) {
        const diag = clamp(diagInches, 10, 120, 43);
        const w = (tvViewport && tvViewport.screenW > 100) ? tvViewport.screenW : 1920;
        const h = (tvViewport && tvViewport.screenH > 100) ? tvViewport.screenH : 1080;
        const pxDiag = Math.hypot(w, h);
        return Math.round((pxDiag / diag) * 10) / 10;
    }

    // Singolo overlay DOM dentro #main-canvas-container del Master: zero scie/ghost su ui-layer!
    function ensureDmFrameOverlay() {
        if (!IS_DM) return null;
        if (dmFrameEl && dmFrameEl.isConnected) return dmFrameEl;
        const container = document.getElementById('main-canvas-container');
        if (!container) return null;
        dmFrameEl = document.createElement('div');
        dmFrameEl.id = 'dm-tv-frame-overlay';
        dmFrameLabelEl = document.createElement('span');
        dmFrameLabelEl.id = 'dm-tv-frame-label';
        dmFrameEl.appendChild(dmFrameLabelEl);
        container.appendChild(dmFrameEl);
        return dmFrameEl;
    }

    function updateDmFrameOverlay() {
        if (!IS_DM) return;
        const el = ensureDmFrameOverlay();
        if (!el) return;
        const eng = window.engine;
        const visible = !!(eng && eng.mapImage && state.enabled && state.showFrameOnDm && isTvContext());
        if (!visible) {
            el.style.display = 'none';
            return;
        }

        const targetScale = getTargetScale();
        if (!(targetScale > 0)) {
            el.style.display = 'none';
            return;
        }

        // Dimensioni viewport della TV: se la TV non ha ancora risposto al nuovo angolo, scambia subito w/h localmente
        let tvW = (tvViewport && tvViewport.width > 100) ? tvViewport.width : 1920;
        let tvH = (tvViewport && tvViewport.height > 100) ? tvViewport.height : 1080;
        const wantSwapped = (state.rotationDeg === 90 || state.rotationDeg === 270);
        const vpSwapped = tvViewport ? (tvViewport.rotationDeg === 90 || tvViewport.rotationDeg === 270) : false;
        if (wantSwapped !== vpSwapped) {
            const tmp = tvW; tvW = tvH; tvH = tmp;
        }

        const worldW = tvW / targetScale;
        const worldH = tvH / targetScale;

        const syncCb = document.getElementById('sync-view-toggle');
        let cx, cy;
        if (syncCb && syncCb.checked && eng.container && eng.scale > 0) {
            cx = (eng.container.clientWidth / 2 - eng.offsetX) / eng.scale;
            cy = (eng.container.clientHeight / 2 - eng.offsetY) / eng.scale;
        } else if (tvViewport && Number.isFinite(tvViewport.centerX) && Number.isFinite(tvViewport.centerY)) {
            cx = tvViewport.centerX;
            cy = tvViewport.centerY;
        } else {
            cx = eng.mapImage.width / 2;
            cy = eng.mapImage.height / 2;
        }

        const left = (cx - worldW / 2) * eng.scale + eng.offsetX;
        const top = (cy - worldH / 2) * eng.scale + eng.offsetY;
        const rw = worldW * eng.scale;
        const rh = worldH * eng.scale;

        el.style.display = 'block';
        el.style.left = `${left.toFixed(1)}px`;
        el.style.top = `${top.toFixed(1)}px`;
        el.style.width = `${Math.max(10, rw).toFixed(1)}px`;
        el.style.height = `${Math.max(10, rh).toFixed(1)}px`;

        const gridSize = (eng.grid && eng.grid.size > 0) ? eng.grid.size : 50;
        const cellsW = (worldW / gridSize).toFixed(1);
        const cellsH = (worldH / gridSize).toFixed(1);
        const rotTag = state.rotationDeg ? ` · 🔄${state.rotationDeg}°` : '';
        if (dmFrameLabelEl) {
            dmFrameLabelEl.textContent = `📺 TV 1:1 (${cellsW} × ${cellsH} ${tr('celle')})${rotTag}`;
            dmFrameLabelEl.style.top = top < 26 ? '2px' : '-22px';
        }
    }

    function hookDmEngine() {
        const eng = window.engine;
        if (!eng || eng._vttTvCalibDmHooked) return;
        eng._vttTvCalibDmHooked = true;

        const origUpdateTransform = eng.updateWorkspaceTransform.bind(eng);
        eng.updateWorkspaceTransform = function () {
            const res = origUpdateTransform.apply(this, arguments);
            updateDmFrameOverlay();
            return res;
        };

        const origRenderUI = eng.renderUI.bind(eng);
        eng.renderUI = function () {
            const res = origRenderUI.apply(this, arguments);
            updateDmFrameOverlay();
            return res;
        };

        window.addEventListener('resize', () => updateDmFrameOverlay());
    }

    function renderPresetsSelect() {
        const sel = document.getElementById('dm-tv-calib-preset-select');
        const delBtn = document.getElementById('btn-tv-calib-delete-preset');
        if (!sel) return;
        const prev = sel.value;
        sel.innerHTML = `<option value="">-- ${tr('Preset TV salvati')} --</option>`;
        savedPresets.forEach((p, idx) => {
            const opt = document.createElement('option');
            opt.value = String(idx);
            opt.textContent = `${p.name} (${Number(p.pxPerInch).toFixed(1)} px/in)`;
            sel.appendChild(opt);
        });
        if (prev !== '' && savedPresets[Number(prev)]) sel.value = prev;
        if (delBtn) delBtn.style.display = sel.value !== '' ? 'inline-block' : 'none';
    }

    function updateDmUi() {
        if (!IS_DM) return;
        const detailsEl = document.getElementById('dm-tv-calib-details');
        const statusEl = document.getElementById('dm-tv-calib-status');
        const lockBtn = document.getElementById('btn-tv-calib-lock');
        const rangeEl = document.getElementById('dm-tv-calib-px-range');
        const valEl = document.getElementById('dm-tv-calib-px-val');
        const mmSel = document.getElementById('dm-tv-calib-mm-select');
        const guideChk = document.getElementById('dm-tv-calib-show-guide');
        const frameChk = document.getElementById('dm-tv-calib-show-frame');
        const hidePcChk = document.getElementById('dm-tv-calib-hide-pc');

        const tvActive = isTvContext();
        if (statusEl) {
            if (tvViewport && tvViewport.isTv) {
                statusEl.textContent = `🟢 TV: ${tvViewport.width}×${tvViewport.height}px`;
                statusEl.style.color = '#4ade80';
            } else if (tvActive) {
                statusEl.textContent = tr('🟡 Modalità TV attiva (in attesa TV)');
                statusEl.style.color = '#fde68a';
            } else {
                statusEl.textContent = tr('⚪ Attivo solo in Modalità TV');
                statusEl.style.color = '#94a3b8';
            }
        }
        if (lockBtn) {
            lockBtn.textContent = state.enabled
                ? tr('🔒 Scala 1:1 BLOCCATA su TV')
                : tr('🔓 Blocca Scala 1:1 su TV');
            lockBtn.style.background = state.enabled ? '#d97706' : '#2e7d32';
            lockBtn.style.borderColor = state.enabled ? '#fbbf24' : '#4caf50';
        }
        if (rangeEl) rangeEl.value = String(state.pxPerInch);
        if (valEl) valEl.textContent = `${state.pxPerInch.toFixed(1)} px/in`;
        if (mmSel) mmSel.value = String(state.targetMm);
        if (guideChk) guideChk.checked = !!state.showGuide;
        if (frameChk) frameChk.checked = !!state.showFrameOnDm;
        if (hidePcChk) hidePcChk.checked = !!state.hidePcTokens;

        document.querySelectorAll('.dm-tv-calib-diag-btn').forEach(b => {
            b.classList.toggle('active', Number(b.dataset.diag) === Number(state.tvDiagonal));
        });
        document.querySelectorAll('.dm-tv-calib-guide-btn').forEach(b => {
            b.classList.toggle('active', state.showGuide && b.dataset.guide === state.guideType);
        });
        document.querySelectorAll('.dm-tv-calib-rot-btn').forEach(b => {
            b.classList.toggle('active', Number(b.dataset.rot) === state.rotationDeg);
        });
        renderPresetsSelect();
    }

    function commitDmChange() {
        saveDmStorage();
        updateDmUi();
        sendToTv();
        updateDmFrameOverlay();
    }

    function bindDmControls() {
        if (!IS_DM) return;
        const detailsEl = document.getElementById('dm-tv-calib-details');
        if (!detailsEl || detailsEl._bound) return;
        detailsEl._bound = true;

        detailsEl.addEventListener('toggle', () => {
            detailsEl.dataset.userToggled = '1';
        });

        document.querySelectorAll('.dm-tv-calib-diag-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const diag = Number(btn.dataset.diag);
                state.tvDiagonal = diag;
                state.pxPerInch = computePxPerInchFromDiagonal(diag);
                commitDmChange();
            });
        });

        document.querySelectorAll('.dm-tv-calib-guide-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const g = btn.dataset.guide;
                if (state.showGuide && state.guideType === g) {
                    state.showGuide = false;
                } else {
                    state.guideType = g;
                    state.showGuide = true;
                }
                commitDmChange();
            });
        });

        document.querySelectorAll('.dm-tv-calib-rot-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                state.rotationDeg = normalizeRotation(btn.dataset.rot, false);
                commitDmChange();
            });
        });

        const guideChk = document.getElementById('dm-tv-calib-show-guide');
        if (guideChk) {
            guideChk.addEventListener('change', (e) => {
                state.showGuide = !!e.target.checked;
                commitDmChange();
            });
        }

        const rangeEl = document.getElementById('dm-tv-calib-px-range');
        if (rangeEl) {
            rangeEl.addEventListener('input', (e) => {
                state.pxPerInch = Math.round(clamp(e.target.value, 18, 260, state.pxPerInch) * 10) / 10;
                commitDmChange();
            });
        }
        const btnMin = document.getElementById('btn-tv-calib-px-minus');
        const btnPls = document.getElementById('btn-tv-calib-px-plus');
        if (btnMin) {
            btnMin.addEventListener('click', () => {
                state.pxPerInch = Math.round(clamp(state.pxPerInch - 0.5, 18, 260, state.pxPerInch) * 10) / 10;
                commitDmChange();
            });
        }
        if (btnPls) {
            btnPls.addEventListener('click', () => {
                state.pxPerInch = Math.round(clamp(state.pxPerInch + 0.5, 18, 260, state.pxPerInch) * 10) / 10;
                commitDmChange();
            });
        }

        const mmSel = document.getElementById('dm-tv-calib-mm-select');
        if (mmSel) {
            mmSel.addEventListener('change', (e) => {
                state.targetMm = Number(e.target.value) || 25.4;
                commitDmChange();
            });
        }

        const lockBtn = document.getElementById('btn-tv-calib-lock');
        if (lockBtn) {
            lockBtn.addEventListener('click', () => {
                state.enabled = !state.enabled;
                commitDmChange();
            });
        }

        const frameChk = document.getElementById('dm-tv-calib-show-frame');
        if (frameChk) {
            frameChk.addEventListener('change', (e) => {
                state.showFrameOnDm = !!e.target.checked;
                commitDmChange();
            });
        }
        const hidePcChk = document.getElementById('dm-tv-calib-hide-pc');
        if (hidePcChk) {
            hidePcChk.addEventListener('change', (e) => {
                state.hidePcTokens = !!e.target.checked;
                commitDmChange();
            });
        }

        const centerBtn = document.getElementById('btn-tv-calib-center');
        if (centerBtn) {
            centerBtn.addEventListener('click', sendCenterTvHere);
        }

        const presetSel = document.getElementById('dm-tv-calib-preset-select');
        const savePresetBtn = document.getElementById('btn-tv-calib-save-preset');
        const delPresetBtn = document.getElementById('btn-tv-calib-delete-preset');

        if (presetSel) {
            presetSel.addEventListener('change', () => {
                const idx = Number(presetSel.value);
                if (presetSel.value !== '' && savedPresets[idx]) {
                    const p = savedPresets[idx];
                    state.pxPerInch = clamp(p.pxPerInch, 18, 260, state.pxPerInch);
                    state.targetMm = p.targetMm || 25.4;
                    state.tvDiagonal = p.tvDiagonal || 43;
                    state.rotationDeg = normalizeRotation(p.rotationDeg, p.rotate180);
                    commitDmChange();
                } else {
                    updateDmUi();
                }
            });
        }
        if (savePresetBtn) {
            savePresetBtn.addEventListener('click', async () => {
                const defName = `TV ${state.tvDiagonal}"`;
                let name = defName;
                if (typeof window.vttPrompt === 'function') {
                    name = await window.vttPrompt(tr('Nome del preset TV (es. TV Salotto 43"):'), defName);
                }
                if (!name || !String(name).trim()) return;
                const clean = String(name).trim().slice(0, 40);
                const existingIdx = savedPresets.findIndex(p => p.name.toLowerCase() === clean.toLowerCase());
                const entry = {
                    name: clean,
                    pxPerInch: state.pxPerInch,
                    targetMm: state.targetMm,
                    tvDiagonal: state.tvDiagonal,
                    rotationDeg: state.rotationDeg
                };
                if (existingIdx >= 0) savedPresets[existingIdx] = entry;
                else savedPresets.push(entry);
                saveDmPresets();
                renderPresetsSelect();
                if (presetSel) presetSel.value = String(existingIdx >= 0 ? existingIdx : savedPresets.length - 1);
                updateDmUi();
            });
        }
        if (delPresetBtn) {
            delPresetBtn.addEventListener('click', () => {
                if (!presetSel || presetSel.value === '') return;
                const idx = Number(presetSel.value);
                if (savedPresets[idx]) {
                    savedPresets.splice(idx, 1);
                    saveDmPresets();
                    presetSel.value = '';
                    updateDmUi();
                }
            });
        }

        const hideTb = document.getElementById('hide-toolbar-toggle');
        if (hideTb) {
            hideTb.addEventListener('change', () => {
                updateDmUi();
                sendToTv();
                updateDmFrameOverlay();
            });
        }

        const syncTb = document.getElementById('sync-view-toggle');
        if (syncTb) {
            syncTb.addEventListener('change', () => updateDmFrameOverlay());
        }

        updateDmUi();
        updateDmFrameOverlay();
    }

    // ==================== INIT ====================
    function init() {
        injectStyles();
        if (IS_DM) {
            loadDmStorage();
            hookDmEngine();
            bindDmControls();
        } else {
            hookPlayerEngine();
            if (isTvContext()) {
                scheduleViewportReport(true);
            }
        }
    }

    window.vttTvCalibration = {
        isTvContext,
        isScaleLocked,
        getRotationDeg,
        isRotated180,
        mapScreenPoint,
        isHidePcTokensActive,
        getTargetScale,
        getState: () => Object.assign({}, state),
        getTvViewport: () => tvViewport ? Object.assign({}, tvViewport) : null,
        // Master API
        syncToPeer: (peerId) => sendToTv(peerId),
        broadcast: () => sendToTv(),
        handleViewportInfo: handleViewportInfoFromTv,
        centerTvHere: sendCenterTvHere,
        updateDmFrameOverlay,
        // Player / TV API
        applyRemoteState,
        applyRemoteCenter,
        enforceScale,
        filterTokensVisibility,
        onTvContextChanged,
        onLocalPan,
        reportViewport: () => scheduleViewportReport(false),
        refreshUi: () => IS_DM ? (updateDmUi(), updateDmFrameOverlay()) : renderGuideOverlay()
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
