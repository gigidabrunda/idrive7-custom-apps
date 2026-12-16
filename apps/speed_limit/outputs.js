'use strict';
/**
 * outputs.js - the sign on the head-up display and on the instrument cluster, through cluster-render. Node 8.
 *
 *   const out = new Outputs('speed_limit', log, settings).start();
 *   out.update({ limit, inferred, over } | { limit: null, unknown: true } | null, now);   out.tick(now);   out.stop()
 *
 * Setting "show": cluster | hud | both | off (as Maps on cluster's Show on).
 * Cluster: the map target (1088 x 480, the centre under the dials), only while another app (Maps on cluster) shows
 * its picture there: cluster-render's status lists every client's layers ("layer 3 video of <app> on map, content
 * z 0: shown"); asked every 3 s while the sign is on the map, else every 10 s and at once on a map target event. The
 * sign never makes the map target wanted by itself (never takes the centre from the stock map). (Not the panel
 * target, beside the speed: it is the slot BMW's own trip and board computer content uses, one content at a time,
 * so the sign there hid it.)
 * A view with camera: '350 m' (a speed camera ahead) adds the camera pill to the sign's right (sign.js).
 * HUD (800 x 480): beside BMW's own speed (transparent pixels are see-through); it gives way to BMW's pop-ups on the
 * HUD (yield 1), unless setting "hudKeep" keeps it over them (yield 0).
 * Each place has its size and offset settings: hudSize/X/Y, clusterSize/X/Y (the map). A view
 * { limit: null, unknown: true } shows the "---" sign (setting "noLimit"). A layer with nothing to show is hidden
 * (visible 0): the display is given back after cluster-render's linger (3 s). stop() drops the layers and closes the
 * connection: cluster-render releases the surfaces at once.
 */
const { ClusterRender } = require('./crclient');
const { drawSign, signWidth } = require('./sign');

const TARGETS = {
    hud: { w: 800, h: 480, cx: 175, cy: 290, size: 'hudSize', x: 'hudX', y: 'hudY', def: 88, z: 20 },
    // the bottom of the phone map, left of the car's arrow (bottom centre): the area narrows towards the bottom
    // between the dials, and its corners sit behind them
    map: { w: 1088, h: 480, cx: 400, cy: 405, size: 'clusterSize', x: 'clusterX', y: 'clusterY', def: 110, pillLeft: true, z: 20 },
    // Cockpit+ FullView (1920x720 on panel 0x203): clear of speed (x<=630), below_speed (x<=606), eta_pill (y>=628),
    // guidance_turn_card (y<=114), right_widget (x>=1244) and the centred car arrow (x=960)
    panel: { w: 1920, h: 720, cx: 760, cy: 530, size: 'clusterSize', x: 'clusterX', y: 'clusterY', def: 110, pillLeft: true, z: 30 },
};
const LAYER_RX = /^layer \d+ (\S+) of (.+) on (\w+), (\w+) z -?\d+[^:]*: (\w+)/;
const HOST_RX = /^(.+?)\s+hosts\s+map\s+.*\bon\s+(\w+)\b.*;\s*live\b/;
const STATUS_MS = 3000;          // while the sign is on the cluster's map: notice soon that the phone map went
const STATUS_IDLE_MS = 10000;    // otherwise (a map target event asks at once)

class Outputs {
    /** opts.cr: options for the cluster-render client ({ path, check }: tests) */
    constructor(appId, log, settings, opts) {
        this.appId = appId;
        this.crOpts = (opts && opts.cr) || undefined;
        this.log = log || { info() {}, warn() {} };
        this.settings = settings;
        this.cr = null;
        this.layers = {};           // hud | map | panel -> { ref, size, W, x, y, key, visible, yld }
        this.mapBusy = false;       // another app shows a picture on the map target
        this.mapBusyBy = '';
        this.panelBusy = false;     // another app shows a layer on the panel target
        this.panelBusyBy = '';
        this.panelVideo = false;    // another app plays a video directly on the panel target
        this.panelVideoBy = '';
        this.hostEvInto = '';       // from cluster-render 'host' events for target 'map'
        this.hostEvShown = false;
        this.statusHostInto = '';   // from cluster-render 'status' "... hosts map on <target>; live"
        this.statusHostBy = '';
        this.lastStatus = 0;
        this.statusAt = 0;
        this.targets = {};          // target -> { state, holder, reason }
        this.layerStates = {};      // ref -> state
        this.view = null;
        this.refused = '';
    }

    _resetCluster() {
        this.mapBusy = false;
        this.mapBusyBy = '';
        this.panelBusy = false;
        this.panelBusyBy = '';
        this.panelVideo = false;
        this.panelVideoBy = '';
        this.hostEvInto = '';
        this.hostEvShown = false;
        this.statusHostInto = '';
        this.statusHostBy = '';
    }

    start() {
        if (this.cr) return this;
        const cr = this.cr = new ClusterRender(this.appId, this.log, this.crOpts).start();
        cr.on('ready', () => { this.layers = {}; this.hostEvInto = ''; this.hostEvShown = false; this._apply(Date.now()); });
        cr.on('down', () => { this.layers = {}; this._resetCluster(); });
        cr.on('status', (text) => this._status(text));
        cr.on('host', (m) => this._host(m));
        cr.on('target', (m) => {
            const was = this.targets[m.target];
            this.targets[m.target] = { state: m.state, holder: m.holder || '', reason: m.reason || '' };
            if ((m.target === 'map' || m.target === 'panel') && (!was || was.state !== m.state)) this.lastStatus = 0;     // the cluster target changed: ask now
        });
        cr.on('layer', (m) => { this.layerStates[m.ref] = m.state + (m.reason ? ' (' + m.reason + ')' : ''); });
        cr.on('refused', (m) => { this.refused = (m.op || '') + ': ' + (m.reason || ''); this.log.warn('cluster-render refused ' + this.refused); });
        return this;
    }

    stop() {
        if (!this.cr) return;
        const cr = this.cr;
        this.cr = null;
        Object.keys(this.layers).forEach((k) => { try { cr.drop(this.layers[k].ref); } catch (e) { /* gone */ } });
        this.layers = {};
        this._resetCluster();
        try { cr.close(); } catch (e) { /* gone */ }
    }

    /** Where the picture goes: the sign centred on its place, a camera pill (width W) running on to its right, or on
     * the phone map to its left (clear of the car's arrow, TARGETS pillLeft). */
    _where(t, camera) {
        const s = this.settings, T = TARGETS[t];
        const size = Number(s.get(T.size)) || T.def, W = signWidth(size, camera);
        const dx = Number(s.get(T.x)) || 0, dy = Number(s.get(T.y)) || 0;
        const left = T.pillLeft ? W - size : 0;
        const x = Math.max(0, Math.min(T.w - W, Math.round(T.cx + dx - size / 2 - left)));
        const y = Math.max(0, Math.min(T.h - size, Math.round(T.cy + dy - size / 2)));
        return { size, W, x, y };
    }

    _panelHosted() {
        return Boolean((this.hostEvInto === 'panel' && this.hostEvShown) || this.statusHostInto === 'panel');
    }

    _host(m) {
        if (!m || m.target !== 'map') return;
        const was = this._panelHosted();
        this.hostEvInto = String(m.into || '');
        this.hostEvShown = Boolean(m.into && m.shown !== 0 && m.shown !== false);
        if (!this.hostEvInto || !this.hostEvShown) {
            this.statusHostInto = '';
            this.statusHostBy = '';
        }
        this.lastStatus = 0;
        const now = Date.now();
        if (this._panelHosted() && !this.statusAt) this.statusAt = Math.max(now, this.lastStatus);
        const hosted = this._panelHosted();
        if (hosted !== was) this.log.info(hosted ? 'cluster map hosted on panel: the sign joins panel' : 'cluster map host ended: the sign leaves panel');
        this._apply(now);
    }

    _clusterTarget() {
        const mode = this.settings.get('clusterTarget') || 'auto';
        if (mode === 'map') return this.mapBusy ? 'map' : null;
        if (mode === 'panel') return (this.panelBusy || this._panelHosted()) ? 'panel' : null;
        if (this._panelHosted() || this.panelVideo) return 'panel';
        if (this.mapBusy) return 'map';
        return null;
    }

    _wanted(t) {
        const show = this.settings.get('show');
        if (t === 'hud') return show === 'hud' || show === 'both';
        return (show === 'cluster' || show === 'both') && this._clusterTarget() === t;
    }

    /** Show this (or nothing). */
    update(view, now) {
        this.view = view;
        this._apply(now || Date.now());
    }

    _apply() {
        const cr = this.cr;
        if (!cr || !cr.ready) return;
        ['hud', 'map', 'panel'].forEach((t) => {
            let L = this.layers[t];
            const show = !!(this.view && (this.view.limit || this.view.unknown) && this._wanted(t));
            if (!show) {
                if (L && L.visible) { cr.set(L.ref, { visible: 0 }); L.visible = false; }
                return;
            }
            const cam = this.view.camera || '', w = this._where(t, cam);
            // the pixels only when the picture changes (limit, size, default, over, the camera's distance step): not
            // on every tick
            const key = [this.view.limit, w.size, !!this.view.inferred, !!this.view.over, cam].join(':');
            const sign = L && L.size === w.size && L.W === w.W && L.key === key ? null
                : drawSign(this.view.limit, { size: w.size, inferred: this.view.inferred, over: this.view.over, camera: cam, pillLeft: !!TARGETS[t].pillLeft });
            if (L && (L.size !== w.size || L.W !== w.W)) { cr.drop(L.ref); L = null; }      // (a camera came or went)
            const yld = t === 'hud' && this.settings.get('hudKeep') ? 0 : 1;
            if (!L) {
                const spec = { target: t, class: 'overlay', z: TARGETS[t].z || 20, x: w.x, y: w.y, w: w.W, h: w.size, iw: w.W, ih: w.size, fps: 4, visible: 1, yield: yld };
                if (t === 'panel') spec.contend = 0;
                const ref = cr.image(spec);
                L = this.layers[t] = { ref, size: w.size, W: w.W, x: w.x, y: w.y, key: '', visible: true, yld };
            } else {
                if (L.x !== w.x || L.y !== w.y) { cr.set(L.ref, { x: w.x, y: w.y }); L.x = w.x; L.y = w.y; }
                if (L.yld !== yld) { cr.set(L.ref, { yield: yld }); L.yld = yld; }
                if (!L.visible) { cr.set(L.ref, { visible: 1 }); L.visible = true; }
            }
            if (sign && L.key !== sign.key) { cr.pixels(L.ref, sign.px); L.key = sign.key; }
        });
    }

    /** Now and then: ask cluster-render who draws on the map/panel target (only while there is a limit to show, or
     * a cluster target is busy: nothing to ask otherwise). */
    tick(now) {
        const busy = this.mapBusy || this.panelBusy || this._panelHosted();
        if (!this.view && !busy) return;
        const cr = this.cr;
        const show = this.settings.get('show');
        if (!cr || !cr.ready || (show !== 'cluster' && show !== 'both')) return;
        if (now - this.lastStatus < (busy ? STATUS_MS : STATUS_IDLE_MS)) return;
        this.lastStatus = now;
        cr.status();
        // no answer for two rounds: assume the cluster map/panel is not shown (never hold the cluster on a guess)
        if (busy && this.statusAt > 0 && now - this.statusAt > 2 * STATUS_MS + 1000) {
            this._resetCluster();
            this._apply(now);
        }
    }

    _status(text) {
        this.statusAt = Math.max(Date.now(), this.lastStatus);
        let mapBusy = false, mapBusyBy = '';
        let panelBusy = false, panelBusyBy = '';
        let panelVideo = false, panelVideoBy = '';
        let statusHostInto = '', statusHostBy = '';
        String(text || '').split('\n').forEach((line) => {
            const trimmed = line.trim();
            const m = LAYER_RX.exec(trimmed);
            if (m && m[2] !== this.appId && m[5] === 'shown' && m[1] !== 'effect' && m[1] !== 'mesh') {
                if (m[3] === 'map') { mapBusy = true; mapBusyBy = m[2]; }
                else if (m[3] === 'panel') {
                    panelBusy = true; panelBusyBy = m[2];
                    if (m[1] === 'video') { panelVideo = true; panelVideoBy = m[2]; }
                }
            }
            const hm = HOST_RX.exec(trimmed);
            if (hm && trimmed.indexOf('not shown') < 0) {
                statusHostBy = hm[1];
                statusHostInto = hm[2];
            }
        });
        if (mapBusy !== this.mapBusy) this.log.info('cluster map ' + (mapBusy ? 'shown by ' + mapBusyBy : 'not shown') + ': the sign ' + (mapBusy ? 'joins it' : 'leaves it'));
        if (panelVideo !== this.panelVideo) this.log.info('cluster panel video ' + (panelVideo ? 'shown by ' + panelVideoBy : 'not shown'));
        if (statusHostInto !== this.statusHostInto) this.log.info('cluster map host ' + (statusHostInto ? 'on ' + statusHostInto + ' by ' + statusHostBy : 'ended'));
        this.mapBusy = mapBusy;
        this.mapBusyBy = mapBusyBy;
        this.panelBusy = panelBusy;
        this.panelBusyBy = panelBusyBy;
        this.panelVideo = panelVideo;
        this.panelVideoBy = panelVideoBy;
        this.statusHostInto = statusHostInto;
        this.statusHostBy = statusHostBy;
        this._apply(Date.now());
    }

    diag() {
        const cr = this.cr, L = this.layers;
        const st = (t) => (L[t] ? (L[t].visible ? this.layerStates[L[t].ref] || 'sent' : 'hidden') : 'none');
        const ct = this._clusterTarget();
        return {
            connected: !!(cr && cr.ready), unsupported: cr ? cr.unsupported : '', targetsOffered: cr ? cr.targets : '',
            hud: st('hud'), map: st('map'), panel: st('panel'),
            cluster: ct ? st(ct) : (st('panel') !== 'none' ? st('panel') : st('map')),
            clusterTarget: ct || '',
            mapBusy: this.mapBusy, mapBusyBy: this.mapBusyBy,
            panelBusy: this.panelBusy, panelBusyBy: this.panelBusyBy,
            panelHosted: this._panelHosted(),
            targets: this.targets, refused: this.refused,
        };
    }
}

module.exports = { Outputs, LAYER_RX, HOST_RX, TARGETS };
