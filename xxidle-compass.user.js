// ==UserScript==
// @name         修仙界 · 收益监控
// @namespace    https://xxidle.com/
// @version      1.10.0
// @description  修为圆满倒计时 / 坊市利润与流速 / 百艺采集净收益 / 狩猎效率。只读嗅探页面自身数据，不代替你操作。
// @author       小备
// @match        https://xxidle.com/*
// @match        https://*.xxidle.com/*
// @match        https://18734898441.github.io/xxidle-compass/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @updateURL    https://raw.githubusercontent.com/18734898441/xxidle-compass/main/xxidle-compass.user.js
// @downloadURL  https://raw.githubusercontent.com/18734898441/xxidle-compass/main/xxidle-compass.user.js
// @supportURL   https://github.com/18734898441/xxidle-compass
// ==/UserScript==

(function () {
  'use strict';
  /* 沙箱环境：装了 @grant 后油猴会把脚本放进沙箱，window 是代理，
     真正要改页面（WebSocket / Notification / 全局调试对象）必须走 unsafeWindow。 */
  const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
  if (W.__XL_COMPASS__) return;
  W.__XL_COMPASS__ = true;

  const IS_GAME = /(^|\.)xxidle\.com$/i.test(location.hostname);
  const IS_SITE = /^18734898441\.github\.io$/i.test(location.hostname) && location.pathname.indexOf('/xxidle-compass') === 0;
  const GMSTORE = {
    get: typeof GM_getValue === 'function' ? GM_getValue : null,
    set: typeof GM_setValue === 'function' ? GM_setValue : null,
    watch: typeof GM_addValueChangeListener === 'function' ? GM_addValueChangeListener : null,
  };
  const BRIDGE_KEY = 'compass-snapshot-v1';

  /* ============================================================
   * 更新机制
   * 脚本托管在公网静态页，头部带 @updateURL / @downloadURL，
   * 油猴会自己定期拉取比对 @version —— 你不需要复制粘贴任何东西。
   *   · 改了脚本 → 递增上面 @version + 下面的 SCRIPT_VER → 重新发布一次
   *   · 面板头部「更新」按钮 = 立刻打开安装页，油猴接管覆盖安装
   *   · 面板还会自己比对 version.json，发现新版本会亮起提示
   * ============================================================ */
  const SCRIPT_VER = '1.10.0';
  const INSTALL_URL = 'https://raw.githubusercontent.com/18734898441/xxidle-compass/main/xxidle-compass.user.js';
  const VER_URL = 'https://raw.githubusercontent.com/18734898441/xxidle-compass/main/version.json';
  const HOME_URL = 'https://github.com/18734898441/xxidle-compass';


  /* ============================================================
   * 0. 工具
   * ============================================================ */
  const TAX = 0.03;              // 坊市成交税 3%
  const SAMPLE_HALFLIFE = 5 * 60000;

  const nf = (v, d = 0) => (v == null || !isFinite(v)) ? '—' : Number(v).toLocaleString('zh-CN', { maximumFractionDigits: d, minimumFractionDigits: 0 });
  const gold = (v) => { const x = Number(v); if (!isFinite(x)) return '—'; if (Math.abs(x) >= 1e8) return (x / 1e8).toFixed(2) + '亿'; if (Math.abs(x) >= 1e4) return (x / 1e4).toFixed(2) + '万'; return nf(x, 0); };
  const pct = (v, d = 1) => (v == null || !isFinite(v)) ? '—' : (v * 100).toFixed(d) + '%';
  function dur(ms) {
    if (ms == null || !isFinite(ms) || ms < 0) return '—';
    if (ms < 1000) return '<1秒';
    const s = Math.round(ms / 1000);
    if (s < 60) return s + '秒';
    const m = s / 60; if (m < 60) return (m < 10 ? m.toFixed(1) : Math.round(m)) + '分';
    const h = m / 60; if (h < 24) return (h < 10 ? h.toFixed(1) : Math.round(h)) + '小时';
    const d = h / 24; return (d < 10 ? d.toFixed(1) : Math.round(d)) + '天';
  }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  /* 作业结束原因（服务端下发的英文枚举） */
  const STOP_CN = {
    supplies: '补给耗尽', time: '时限到', full: '储物袋满', storage: '仓库满',
    died: '阵亡', killed: '被击杀', manual: '手动停止', stop: '已停手',
    low: '状态过低', noitem: '材料不足', idle: '闲置',
  };

  /* ============================================================
   * 1. 网络桥：劫持页面自身 WebSocket（只读 + 只发行情查询）
   * ============================================================ */
  const DICT_KEYS = ['storage', 'inventory', 'carried', 'skills', 'gearInstances', 'gearWear',
    'bestiary', 'fishLog', 'marketEscrow', 'marketBuyReservations'];

  const S = {
    game: null,           // 当前完整存档
    market: {},           // itemId -> {ask,bid,recent,previous}
    marketFull: false,
    marketAt: 0,
    online: null,
    limits: null,
    bossGrounds: { grounds: [], last: [] },
    town: null,
    socket: null,
    helloAt: 0,
    content: null,        // {works, items}
    contentAt: 0,
    latestVer: null,      // 远端最新版本号（来自 version.json）
    verCheckedAt: 0,
  };

  const hooks = { game: [], market: [] };

  function applyPatch(game, patch) {
    const n = Object.assign({}, game, patch.set || {});
    const m = patch.merge || {};
    for (const k of DICT_KEYS) {
      const d = m[k];
      if (!d) continue;
      const base = Object.assign({}, game[k] || {});
      for (const kk of Object.keys(d)) { if (d[kk] === null) delete base[kk]; else base[kk] = d[kk]; }
      n[k] = base;
    }
    if (m.collection) {
      const o = game.collection || {};
      const c = m.collection;
      n.collection = {
        startedAt: c.startedAt != null ? c.startedAt : (o.startedAt || 0),
        counts: c.counts ? Object.assign({}, o.counts || {}, c.counts) : (o.counts || {}),
        spent: c.spent != null ? c.spent : (o.spent || 0),
        revision: c.revision != null ? c.revision : (o.revision || 0),
      };
    }
    for (const k of patch.drop || []) delete n[k];
    return n;
  }

  function onMessage(raw) {
    if (typeof raw !== 'string' || raw.charCodeAt(0) !== 123) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'hello': S.helloAt = Date.now(); break;
      case 'welcome':
        if (m.self) S.selfName = m.self.name;
        break;
      case 'game':
        if (m.save) { S.game = m.save; checkTpFee(); for (const f of hooks.game) f(S.game, 'full'); }
        break;
      case 'game_patch':
        if (S.game) { S.game = applyPatch(S.game, m); checkTpFee(); for (const f of hooks.game) f(S.game, 'patch'); }
        break;
      case 'market_summary': {
        if (m.full) S.market = {};
        const rows = m.rows || [];
        for (const r of rows) { if (r && r.itemId) S.market[r.itemId] = r; }
        if (m.full) S.marketFull = true;
        S.marketAt = Date.now();
        for (const f of hooks.market) f(S.market);
        break;
      }
      case 'market_depth':
        if (m.itemId) {
          const cur = S.market[m.itemId] || { itemId: m.itemId };
          cur.book = m.book;
          S.market[m.itemId] = cur;
          for (const f of hooks.market) f(S.market);
        }
        break;
      case 'stats': S.online = m.online; break;
      case 'limits': S.limits = m.limits; break;
      case 'boss_grounds': S.bossGrounds = { grounds: m.grounds || [], last: m.last || [] }; break;
      case 'notice': handleNotice(m); break;
      case 'town': S.town = m.view; break;
    }
  }

  /* 出手方向的嗅探：只认 task 里的「传送」与「遁行符」，用来统计这一趟跑图省了多少。
     只读：把帧原样交给页面，不改内容、不拦包。 */
  const COMMUTE = { tp: [], tal: [] };
  /* 传送费采样：发 waystation_teleport 时记下当前灵石，等下一帧存档回来比对减少量。
     传送/驿站扣钱是服务端结算的，客户端不发扣费消息，只能这样反推。 */
  const TP_FEE = { pending: null, events: [] };
  const curStones = () => (S.game && S.game.currency && S.game.currency.spiritStones != null)
    ? Number(S.game.currency.spiritStones) : null;
  function checkTpFee() {
    const p = TP_FEE.pending;
    if (!p) return;
    const now = curStones();
    if (now == null || p.before == null) { TP_FEE.pending = null; return; }
    const dt = Date.now() - p.at;
    if (dt > 20000) { TP_FEE.pending = null; return; }
    if (now < p.before) {
      TP_FEE.events.push({ at: p.at, fee: p.before - now, to: p.to });
      if (TP_FEE.events.length > 300) TP_FEE.events.shift();
      TP_FEE.pending = null;
    } else if (dt > 3000 && now === p.before) {
      /* 三秒没变化：大概这趟是免费传送（洞府/宗门阵），记 0 也留个痕 */
      TP_FEE.events.push({ at: p.at, fee: 0, to: p.to });
      if (TP_FEE.events.length > 300) TP_FEE.events.shift();
      TP_FEE.pending = null;
    }
  }
  function observeSend(raw) {
    if (typeof raw !== 'string' || raw.charCodeAt(0) !== 123) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || m.t !== 'task' || !m.cmd) return;
    const at = Date.now();
    if (m.cmd.c === 'waystation_teleport') {
      COMMUTE.tp.push({ at, to: m.cmd.targetId || '' });
      if (COMMUTE.tp.length > 400) COMMUTE.tp.shift();
      TP_FEE.pending = { at, before: curStones(), to: m.cmd.targetId || '' };
    } else if (m.cmd.c === 'use_talisman' && /talisman/.test(m.cmd.itemId || '')) {
      COMMUTE.tal.push({ at, id: m.cmd.itemId });
      if (COMMUTE.tal.length > 400) COMMUTE.tal.shift();
    }
  }
  const countSince = (arr, from) => arr.reduce((a, x) => a + (x.at >= from ? 1 : 0), 0);

  (function installHook() {
    const Native = W.WebSocket;
    if (!Native) return;
    const Patched = class extends Native {
      constructor(url, protocols) {
        super(url, protocols);
        try { S.socket = this; } catch { }
        this.addEventListener('message', (ev) => onMessage(ev.data));
      }
      send(data) {
        try { observeSend(data); } catch { }
        return super.send(data);
      }
    };
    try { Object.defineProperty(Patched, 'name', { value: 'WebSocket' }); } catch { }
    W.WebSocket = Patched;
  })();

  /* ============================================================
   * 1c. 洞府浮标：右上那块空地，有收获 / 在营造时才出现
   *
   * 灵田、栏舍、鱼塘、营造这四件事都得回洞府才看得到，人不盯着就错过成熟；
   * 这里只写「现在能收什么 / 还差多久」，点不点得动不管，纯提示。
   * 栏舍待收按客户端 Dy() 的口径算（产出生效 − 已收），跟洞府面板一致。
   * ============================================================ */
  let abodeEl = null;
  let AB_OPEN = (() => { try { return localStorage.getItem('xl_abode_open') === '1'; } catch { return false; } })();
  const CAGE_GROW_MS = 48 * 3600000;      /* 鱼篓 48 小时长成（当季 36，取长的那个更稳） */

  function ensureAbodeEl() {
    if (abodeEl && abodeEl.isConnected) {
      const gr = document.querySelector('.game');
      if (gr && abodeEl.parentElement !== gr) gr.appendChild(abodeEl);
      return abodeEl;
    }
    abodeEl = document.createElement('div');
    abodeEl.id = '__xl_abode_hud';
    /* 挂进 .game（z-index 90）：游戏窗口(100)/遮罩(101) 会自然把它压住，不会浮在坊市上面 */
    abodeEl.style.cssText = 'position:fixed;z-index:90;pointer-events:auto;cursor:pointer;user-select:none;display:none;'
      + 'font:11px/16px "Noto Serif SC","Microsoft YaHei",serif;padding:5px 9px;'
      + 'background:rgba(20,16,12,.86);border:1px solid rgba(160,132,92,.5);border-radius:2px;'
      + 'color:#f3ead8;white-space:nowrap;box-sizing:border-box;box-shadow:0 6px 20px #0007';
    /* 点一下展开完整清单（再点收起）：只改我们自己这块的显示，不碰游戏 */
    bindAbodeDrag(abodeEl);
    abodeEl.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      if (abJustDragged) return;
      AB_OPEN = !AB_OPEN;
      try { localStorage.setItem('xl_abode_open', AB_OPEN ? '1' : '0'); } catch { }
      updateAbodeCard();
    }, true);
    (document.querySelector('.game') || document.body).appendChild(abodeEl);
    return abodeEl;
  }

  /* 洞府结构化数据：给数据站用（和上面的浮标同一套口径） */
  function abodeView(g) {
    const a = g && g.abode;
    if (!a) return null;
    const now = Date.now();
    const BARN = { coop: { grow: 4 * 3600000, every: 2 * 3600000, cn: '禽舍' }, byre: { grow: 8 * 3600000, every: 4 * 3600000, cn: '畜栏' } };
    const plots = (a.plots || []).map((p, i) => ({
      n: i + 1, crop: p.crop ? zhName(p.crop) : '', readyAt: p.readyAt || 0,
      remainMs: Math.max(0, (p.readyAt || 0) - now), ripe: (p.readyAt || 0) <= now,
      rounds: p.rounds || 1, fert: (p.fertilizers || []).map(zhName),
    }));
    const stalls = {};
    for (const k of Object.keys(BARN)) {
      const arr = (a.stalls || {})[k] || [];
      if (!arr.length) continue;
      const r = BARN[k];
      const slots = arr.map(x => {
        const fed = Array.isArray(x.fed) ? x.fed.length : 0;
        const laid = x.at == null ? 0 : Math.min(4, Math.max(0, Math.floor((now - x.at - r.grow) / r.every))) + fed;
        const pending = Math.max(0, laid - (x.taken || 0));
        let nextAt = x.at == null ? null : x.at + r.grow + laid * r.every;
        /* 已经过点就往后推，直到下一次真的会产出 */
        while (nextAt != null && nextAt <= now) nextAt += r.every;
        return { beast: x.beast ? zhName(x.beast) : '', pending, nextMs: nextAt ? Math.max(0, nextAt - now) : null };
      });
      stalls[k] = { cn: r.cn, slots, pending: slots.reduce((s, x) => s + x.pending, 0) };
    }
    const cages = (a.cages || []).map(c => ({
      fish: c.fish ? zhName(c.fish) : '', bait: c.bait ? zhName(c.bait) : '',
      ageMs: now - (c.at || now), ready: !!(c.at && now >= c.at + CAGE_GROW_MS), season: !!c.season,
    }));
    let project = null;
    if (a.project) {
      const pj = a.project;
      const total = (pj.hours || 0) * 3600000;
      const end = pj.startedAt ? pj.startedAt + total : null;
      const kind = typeof projKind === 'function' ? projKind(pj) : '';
      project = {
        kind, target: typeof projTarget === 'function' ? projTarget(pj, kind) : '',
        pct: end && total > 0 ? Math.max(0, Math.min(1, (now - pj.startedAt) / total)) : 0,
        remainMs: end ? Math.max(0, end - now) : null, durationMs: total, stones: pj.stones || 0,
        mats: Object.keys(pj.items || {}).map(id => ({
          name: zhName(id), need: pj.items[id], have: Number((pj.delivered || {})[id] || 0),
        })),
      };
    }
    return {
      plots, stalls, cages,
      facilities: { qiArray: a.qiArray || 0, pond: a.pond || 0, barns: a.barns || {}, stations: a.stations || {}, soil: a.soil || {} },
      disaster: a.disaster || null,
    };
  }

  function abodeLines(g, open) {
    const a = g && g.abode;
    if (!a) return [];
    const now = Date.now(), out = [];
    const BARN = { coop: { grow: 4 * 3600000, every: 2 * 3600000 }, byre: { grow: 8 * 3600000, every: 4 * 3600000 } };

    /* 灵田 */
    const plots = (a.plots || []).filter(p => p && p.crop);
    const ripe = plots.filter(p => p.readyAt <= now).length;
    const nextRipe = plots.length ? Math.min.apply(null, plots.map(p => p.readyAt || Infinity)) : null;
    if (open) {
      if (plots.length) {
        const c = plots[0];
        out.push(['灵田', plots.length + ' 块 · ' + zhName(c.crop) + ' 第 ' + nf(c.rounds || 1) + ' 轮 · 可收 ' + ripe
          + (ripe ? '' : ' · 最近 ' + dur((nextRipe || now) - now))]);
      } else out.push(['灵田', '空地 ' + (a.plots || []).length + ' 块']);
    } else if (ripe) out.push(['灵田', ripe + ' 块可收']);
    else if (plots.length) out.push(['灵田', '下次 ' + dur((nextRipe || now) - now)]);

    /* 栏舍：待收按客户端 Dy()（产出生效 − 已收），未满产的给「下一只」时间 */
    for (const k of Object.keys(BARN_CN)) {
      const arr = (a.stalls || {})[k] || [];
      if (!arr.length) continue;
      const r = BARN[k];
      let wait = 0, nextAt = null;
      const cnt = {};
      for (const x of arr) {
        if (x.beast) cnt[zhName(x.beast)] = (cnt[zhName(x.beast)] || 0) + 1;
        if (x.at == null) continue;
        const fed = Array.isArray(x.fed) ? x.fed.length : 0;
        const laid = Math.min(4, Math.max(0, Math.floor((now - x.at - r.grow) / r.every))) + fed;
        const w = Math.max(0, laid - (x.taken || 0));
        wait += w;
        if (!w) { const t2 = x.at + r.grow + laid * r.every; if (nextAt == null || t2 < nextAt) nextAt = t2; }
      }
      const names = Object.keys(cnt).map(n => n + '×' + cnt[n]).join(' ') || '空栏';
      if (open) {
        out.push([BARN_CN[k], arr.length + ' 位 · ' + names + ' · ' + (wait ? '待收 ' + wait : '生长中')
          + (nextAt ? ' · 下一只 ' + dur(nextAt - now) : '')]);
      } else if (wait) out.push([BARN_CN[k], wait + ' 个可收']);
    }

    /* 鱼塘 */
    const cages = a.cages || [];
    if (cages.length) {
      const done = cages.filter(c => c.at && now >= c.at + CAGE_GROW_MS).length;
      if (open) {
        const first = Math.min.apply(null, cages.map(c => (c.at || now) + CAGE_GROW_MS));
        const cnt = {};
        for (const c of cages) if (c.fish) cnt[zhName(c.fish)] = (cnt[zhName(c.fish)] || 0) + 1;
        out.push(['鱼塘', cages.length + ' 篓 · ' + (Object.keys(cnt).map(n => n + '×' + cnt[n]).join(' ') || '空篓')
          + (done ? ' · ' + done + ' 篓可起' : ' · 最早 ' + dur(first - now))]);
      } else if (done) out.push(['鱼塘', done + ' 篓可起']);
    }

    /* 营造 */
    const pj = a.project;
    if (pj) {
      const total = (pj.hours || 0) * 3600000;
      const end = pj.startedAt ? pj.startedAt + total : null;
      const pct = end && total > 0 ? Math.max(0, Math.min(1, (now - pj.startedAt) / total)) : 0;
      const kind = projKind(pj);
      out.push(['营造', (PROJ_CN[kind] || '工程') + ' · ' + projTarget(pj, kind)
        + (end ? ' ' + Math.round(pct * 100) + '% · ' + (now >= end ? '已完工' : '剩 ' + dur(end - now)) : ' · 待开工')]);
      if (open) {
        const need = pj.items || {}, got = pj.delivered || {};
        const mats = Object.keys(need).map(id => {
          const have = Number(got[id] || 0), want = need[id];
          return zhName(id) + ' ' + nf(have) + '/' + nf(want) + (have < want ? '（欠 ' + nf(want - have) + '）' : '');
        });
        if (mats.length) out.push(['材料', mats.join(' · ')]);
        if (pj.stones) out.push(['灵石', gold(pj.stones)]);
      }
    }
    return out;
  }

  /* 洞府提醒：作物成熟 / 栏舍可收 / 鱼塘可起，提前 2 分钟先喊一声 */
  const AB_ALERT = { warn: new Set(), fired: new Set() };
  function checkAbodeAlerts(v) {
    if (!v || AB_ALERT.busy) return;
    const now = Date.now();
    const msgs = [];
    /* 灵田：提前 2 分钟 + 成熟 */
    for (const p of v.plots || []) {
      if (!p.readyAt) continue;
      const left = p.readyAt - now;
      if (left > 0 && left <= 120000) {
        const k = 'pw' + p.n + p.readyAt;
        if (!AB_ALERT.warn.has(k)) { AB_ALERT.warn.add(k); msgs.push(`灵田 ${p.n} 号 ${Math.ceil(left / 60000)} 分钟后成熟`); }
      } else if (left <= 0) {
        const k = 'pr' + p.n + p.readyAt;
        if (!AB_ALERT.fired.has(k)) { AB_ALERT.fired.add(k); msgs.push(`灵田 ${p.n} 号可收（${p.crop}）`); }
      }
    }
    /* 栏舍：待收 > 0，或 2 分钟内出一只 */
    for (const [k, st] of Object.entries(v.stalls || {})) {
      if (st.pending > 0) {
        const key = 'st' + k + st.pending;
        if (!AB_ALERT.fired.has(key)) { AB_ALERT.fired.add(key); msgs.push(`${st.cn} ${st.pending} 个可收`); }
      }
      for (const [idx, s] of (st.slots || []).entries()) {
        if (s.nextMs != null && s.nextMs > 0 && s.nextMs <= 120000 && !s.pending) {
          const key = 'sw' + k + idx + Math.round((now + s.nextMs) / 60000);
          if (!AB_ALERT.warn.has(key)) { AB_ALERT.warn.add(key); msgs.push(`${st.cn} ${Math.ceil(s.nextMs / 60000)} 分钟后有产出`); }
        }
      }
    }
    /* 鱼塘：可起 */
    const ready = (v.cages || []).filter(c => c.ready).length;
    if (ready > 0) {
      const key = 'cg' + ready;
      if (!AB_ALERT.fired.has(key)) { AB_ALERT.fired.add(key); msgs.push(`鱼塘 ${ready} 篓可起`); }
    }
    if (!msgs.length) return;
    AB_ALERT.busy = true;   /* 一次只弹一条，避免 11 块地同时熟刷屏 */
    desktopNotify('洞府 · ' + (msgs.length > 3 ? msgs.length + ' 项提醒' : '提醒'),
      msgs.slice(0, 4).join('\n'), 'abode' + msgs.join('|').slice(0, 40));
    setTimeout(() => { AB_ALERT.busy = false; }, 2000);
    if (AB_ALERT.fired.size > 300) AB_ALERT.fired.clear();
    if (AB_ALERT.warn.size > 300) AB_ALERT.warn.clear();
  }

  function updateAbodeCard() {
    const el = ensureAbodeEl();
    if (!WORLD.on || !S.game) { el.style.display = 'none'; return; }
    const v = abodeView(S.game);
    if (!v) { el.style.display = 'none'; return; }
    checkAbodeAlerts(v);

    const now = Date.now();
    const plots = v.plots || [];
    const ripe = plots.filter(p => p.ripe).length;
    const nextAt = plots.length ? Math.min.apply(null, plots.map(p => p.readyAt || Infinity)) : null;
    const stallRows = Object.values(v.stalls || {});
    const pending = stallRows.reduce((s, x) => s + x.pending, 0);
    const cageReady = (v.cages || []).filter(c => c.ready).length;
    const pj = v.project;

    const dot = (color) => `<span style="width:3px;height:12px;border-radius:2px;background:${color};flex:none"></span>`;
    const row = (color, label, value) => `<div style="display:flex;align-items:center;gap:6px;padding:1.5px 0">
        ${dot(color)}<span style="color:#9d9078;font-size:10.5px;flex:none;min-width:34px">${label}</span>
        <span style="color:#f4ead2;font-size:11px;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis">${value}</span></div>`;

    let body = '';
    body += row(ripe ? '#7fd6a5' : '#8a7a58', '灵田',
      ripe ? `<b style="color:#7fd6a5">${ripe} 块可收</b> / ${plots.length} 块`
           : `${plots.length} 块 · 下次 ${nextAt && nextAt > now ? dur(nextAt - now) : '—'}`);
    for (const st of stallRows) {
      body += row(st.pending ? '#7fd6a5' : '#8a7a58', st.cn,
        st.pending ? `<b style="color:#7fd6a5">${st.pending} 个可收</b> / ${st.slots.length} 位`
                   : `${st.slots.length} 位 · ${st.slots[0] && st.slots[0].beast || '空'}`);
    }
    if ((v.cages || []).length) {
      body += row(cageReady ? '#7fd6a5' : '#8a7a58', '鱼塘',
        cageReady ? `<b style="color:#7fd6a5">${cageReady} 篓可起</b>` : `${v.cages.length} 篓`);
    }
    if (pj) {
      body += row(pj.pct >= 1 ? '#7fd6a5' : '#d9b978', '营造',
        `${pj.kind || '工程'} ${Math.round(pj.pct * 100)}%` + (pj.remainMs != null && pj.pct < 1 ? ` · ${dur(pj.remainMs)}` : ''));
    }

    const html = `<div style="display:flex;align-items:center;gap:5px;margin-bottom:4px">
        <span style="font-size:13px">🌿</span>
        <b style="color:#f0e3c0;font-size:12px;letter-spacing:.8px">洞府</b>
        ${(ripe || pending || cageReady) ? '<span style="background:#7fd6a5;color:#16200f;font-size:9px;padding:0 4px;border-radius:6px">有可收</span>' : ''}
        <span style="margin-left:auto;color:#6f7a68;font-size:9.5px">${AB_OPEN ? '▾' : '▸'}</span>
      </div>
      <div style="border-top:1px solid rgba(160,132,92,.25);padding-top:4px">${body}</div>`;
    if (el.innerHTML !== html) el.innerHTML = html;
    el.style.display = 'block';
    el.style.borderRadius = '4px';
    el.style.minWidth = '150px';
    el.style.whiteSpace = 'normal';
    /* 位置由玩家自己拖：只在第一次出现时落位，之后不再跟着收益面板动 */
    if (!el.dataset.placed) { placeAbodeEl(el); el.dataset.placed = '1'; }
  }

  /* ---------- 洞府浮标：自由拖动 + 记住位置 ---------- */
  const ABPOS_KEY = 'xl_abode_pos';
  let abDrag = null, abJustDragged = false;

  function placeAbodeEl(el) {
    let pos = null;
    try { pos = JSON.parse(localStorage.getItem(ABPOS_KEY) || 'null'); } catch { }
    if (!pos) pos = { left: 16, top: 180 };          /* 默认落在左边，不压角色卡/日程 */
    const left = Math.max(0, Math.min(window.innerWidth - 80, pos.left));
    const top = Math.max(0, Math.min(window.innerHeight - 40, pos.top));
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
    el.style.right = 'auto';
  }

  function bindAbodeDrag(el) {
    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const r = el.getBoundingClientRect();
      abDrag = { dx: e.clientX - r.left, dy: e.clientY - r.top, moved: false, left0: r.left, top0: r.top };
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!abDrag) return;
      const nx = e.clientX - abDrag.dx, ny = e.clientY - abDrag.dy;
      if (Math.abs(nx - abDrag.left0) > 3 || Math.abs(ny - abDrag.top0) > 3) abDrag.moved = true;
      el.style.left = Math.round(nx) + 'px';
      el.style.top = Math.round(ny) + 'px';
      el.style.right = 'auto';
    });
    document.addEventListener('mouseup', () => {
      if (!abDrag) return;
      const moved = abDrag.moved;
      abDrag = null;
      if (moved) {
        abJustDragged = true;
        setTimeout(() => { abJustDragged = false; }, 240);
        try {
          localStorage.setItem(ABPOS_KEY, JSON.stringify({
            left: Math.max(0, Math.min(window.innerWidth - 80, parseFloat(el.style.left) || 0)),
            top: Math.max(0, Math.min(window.innerHeight - 40, parseFloat(el.style.top) || 0)),
          }));
        } catch { }
      }
    });
    window.addEventListener('resize', () => {
      const l = parseFloat(el.style.left) || 0, tp = parseFloat(el.style.top) || 0;
      el.style.left = Math.max(0, Math.min(window.innerWidth - 80, l)) + 'px';
      el.style.top = Math.max(0, Math.min(window.innerHeight - 40, tp)) + 'px';
    });
  }

  let reqSeed = 900000000 + Math.floor(Math.random() * 90000000);
  function sendRaw(obj) {
    const s = S.socket;
    if (!s || s.readyState !== 1) return false;
    try { s.send(JSON.stringify(obj)); return true; } catch { return false; }
  }
  function requestMarket() {
    return sendRaw({ t: 'market', req: ++reqSeed, cmd: { c: 'view', watch: 'open' } });
  }

  /* ============================================================
   * 1b. 桌面提醒：道友渡劫 / 灵玉阁喜帖
   *
   * 这两件事都「必须在线上才赶得上」，而游戏自己的横幅只在画面里闪一下，
   * 人不在电脑前就错过了。这里借浏览器 Notification，把它们变成 Windows
   * 右下角的系统通知（Win10/11 走通知中心），标签页在后台也照弹。
   *
   * 数据来源：游戏把全服通报统一走 WS 的 notice 帧 ——
   *   道友渡劫 → kind === 'tribulation'（客户端据此画「渡劫横幅」）
   *   灵玉阁喜帖 → 帧里带 celebration 对象（客户端据此亮「查看喜帖 / 去沾喜气」）
   * 仍然是只读嗅探，不发任何包。
   * ============================================================ */
  const NKEY = 'xl_notify';
  const NOTI = {
    on: (() => { try { return localStorage.getItem(NKEY) !== '0'; } catch { return true; } })(),
    ctx: null,          /* 复用一个 AudioContext，别每次响都新建 */
    seen: new Map(),    /* 同一个 key 一分钟内只弹一次 */
    titleTimer: 0,
    baseTitle: '',
  };
  const notifySupported = () => typeof Notification !== 'undefined';
  const notifyPerm = () => (notifySupported() ? Notification.permission : 'unsupported');

  /* 两声短促的「叮—咚」：系统通知可能被专注助手/勿扰静音，声音是第二道保险。
     AudioContext 必须在用户手势里创建/恢复，所以只在点 🔔 时取一次。 */
  function beep() {
    try {
      const AC = W.AudioContext || W.webkitAudioContext;
      if (!AC) return;
      NOTI.ctx = NOTI.ctx || new AC();
      if (NOTI.ctx.state === 'suspended') NOTI.ctx.resume();
      const t0 = NOTI.ctx.currentTime;
      [[880, 0], [1320, 0.2]].forEach(([hz, off]) => {
        const o = NOTI.ctx.createOscillator(), g = NOTI.ctx.createGain();
        o.type = 'sine'; o.frequency.value = hz;
        g.gain.setValueAtTime(0.0001, t0 + off);
        g.gain.exponentialRampToValueAtTime(0.2, t0 + off + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + off + 0.18);
        o.connect(g); g.connect(NOTI.ctx.destination);
        o.start(t0 + off); o.stop(t0 + off + 0.2);
      });
    } catch { }
  }

  /* 标题栏也闪一下：通知被系统挡掉时，切回浏览器还能一眼看见 */
  function flashTitle(tagText) {
    try {
      if (!NOTI.baseTitle) NOTI.baseTitle = document.title;
      document.title = '【' + tagText + '】' + NOTI.baseTitle;
      clearTimeout(NOTI.titleTimer);
      NOTI.titleTimer = setTimeout(() => {
        document.title = NOTI.baseTitle || document.title;
      }, 60000);
    } catch { }
  }

  /** 弹一条桌面通知；同一个 key 一分钟内只弹一次，免得同一条通报刷屏 */
  function desktopNotify(title, body, key) {
    if (!NOTI.on || notifyPerm() !== 'granted') return;
    const now = Date.now();
    if (now - (NOTI.seen.get(key) || 0) < 60000) return;
    NOTI.seen.set(key, now);
    if (NOTI.seen.size > 80) NOTI.seen.clear();
    try {
      const n = new Notification(title, { body, tag: key, requireInteraction: true, silent: true });
      n.onclick = () => { try { W.focus(); } catch { } try { n.close(); } catch { } };
      setTimeout(() => { try { n.close(); } catch { } }, 180000);
    } catch { }
    beep();
    flashTitle(title.split(' ')[0]);
  }

  /* 通报正文：服务器偶尔只下发翻译 key，认不出中文就退回默认句 */
  const noticeText = (m) => {
    const t = typeof m.text === 'string' ? m.text : '';
    return /[\u4e00-\u9fa5]/.test(t) ? t : '';
  };
  const noticeWho = (m) => (typeof m.from === 'string' && m.from ? m.from + '：' : '');

  function handleNotice(m) {
    try {
      const text = noticeText(m);
      if (m.celebration) {
        const id = m.celebration.id != null ? String(m.celebration.id) : (text || 'x');
        desktopNotify('灵玉阁 · 喜帖', noticeWho(m) + (text || '有人发喜帖了，去沾喜气'), 'celeb:' + id);
      }
      if (m.kind === 'tribulation' || /渡劫/.test(text)) {
        desktopNotify('道友渡劫 · 快去护法', noticeWho(m) + (text || '有人正在渡劫，速去护法'),
          'trib:' + (m.from || '') + (text.slice(0, 30)));
      }
    } catch { }          /* 提醒出问题不能影响存档嗅探 */
  }

  /** 标题栏那枚 🔔 的状态：金色=开着，灰=关着，暗红=被浏览器拦了 */
  function syncBell() {
    const b = UI.shadow && UI.shadow.querySelector('[data-k=bell]');
    if (!b) return;
    const perm = notifyPerm();
    const live = perm === 'granted' && NOTI.on;
    b.style.color = live ? '#f0d999' : (perm === 'denied' ? '#c08585' : '#9fb0c6');
    b.textContent = live ? '🔔' : '🔕';
    b.title = perm === 'granted'
      ? (NOTI.on ? '桌面提醒已开启：渡劫 / 喜帖会弹 Windows 通知（点一下关闭）' : '桌面提醒已关闭（点一下开启）')
      : perm === 'denied' ? '通知被浏览器拦住了：点地址栏左边图标 → 通知 → 允许'
        : '点一下开启桌面提醒：道友渡劫 / 灵玉阁喜帖';
  }

  async function toggleNotify() {
    if (!notifySupported()) { alert('这个浏览器不支持桌面通知。'); return; }
    if (Notification.permission === 'denied') {
      alert('通知被浏览器拦住了。\n点地址栏左边的图标 → 「通知」→ 允许，然后刷新页面。');
      return;
    }
    if (Notification.permission === 'granted') {
      NOTI.on = !NOTI.on;
      try { localStorage.setItem(NKEY, NOTI.on ? '1' : '0'); } catch { }
      syncBell();
      if (NOTI.on) { beep(); testToast(); }
      return;
    }
    const p = await Notification.requestPermission();
    NOTI.on = p === 'granted';
    try { localStorage.setItem(NKEY, NOTI.on ? '1' : '0'); } catch { }
    syncBell();
    if (NOTI.on) { beep(); testToast(); }
  }

  function testToast() {
    try {
      new Notification('收益监控 · 桌面提醒已开启', {
        body: '道友渡劫、灵玉阁喜帖会在这里提醒你', tag: 'xl-on',
      });
    } catch { }
  }

  /* ============================================================
   * 2. 内容表：直接从页面已加载的 ES 模块里取，版本自动跟随
   * ============================================================ */
  async function loadContent() {
    if (S.content && Date.now() - S.contentAt < 60000) return S.content;
    const url = performance.getEntriesByType('resource').map(r => r.name)
      .filter(n => /\/assets\/stage-life[^/]*\.js$/.test(n))[0];
    if (!url) return null;
    let mod;
    try { mod = await import(url); } catch { return null; }
    let works = null, items = null;
    for (const k of Object.keys(mod)) {
      let v; try { v = mod[k]; } catch { continue; }
      if (Array.isArray(v) && v.length > 100 && v[0] && typeof v[0] === 'object'
        && 'durationMs' in v[0] && 'skill' in v[0] && 'id' in v[0]) works = v;
      else if (v && typeof v === 'object' && !Array.isArray(v)
        && v.spirit_grass && typeof v.spirit_grass === 'object'
        && 'salePrice' in v.spirit_grass && Object.keys(v).length > 800) items = v;
    }
    if (!works || !items) return null;
    const byId = new Map();
    for (const w of works) if (!byId.has(w.id)) byId.set(w.id, w);
    /* 猎场/区域名表：形如 {id:'b_north_pass', name:'北岭山口', entrance/camp/band...}
       整条存下来：band 和 kinds（妖兽与数量）后面算狩猎区域预估要用。 */
    const terr = new Map();
    for (const k of Object.keys(mod)) {
      let v; try { v = mod[k]; } catch { continue; }
      if (!Array.isArray(v) || !v.length) continue;
      const f = v[0];
      if (!f || typeof f !== 'object' || !('id' in f) || !('name' in f)) continue;
      if (!('entrance' in f || 'camp' in f || 'band' in f || 'kinds' in f)) continue;
      for (const t of v) if (t && t.id && t.name) terr.set(t.id, t);
    }
    /* 档位→推荐境界表：形如 {1:{realmId:'ningqi',from:1,to:3}, ...7}，7 档。
       客户端用它给「推荐境界」，所以别再靠猜。 */
    let bandRealm = null;
    for (const k of Object.keys(mod)) {
      let v; try { v = mod[k]; } catch { continue; }
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const vals = Object.values(v);
      if (vals.length < 5 || vals.length > 9) continue;
      if (!vals.every(x => x && typeof x === 'object' && x.realmId && x.from && x.to)) continue;
      bandRealm = v;
      break;
    }

    /* 首领套装表：形如 {beiling:{id,name,stageLabel,twoDesc,fourAllDesc,...}}，
       8 套，各套 2 件/4 件效果不同。按 twoDesc + name 认。 */
    const bossSets = {};
    for (const k of Object.keys(mod)) {
      let v; try { v = mod[k]; } catch { continue; }
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const vals = Object.values(v).slice(0, 3);
      if (!vals.length || !vals[0] || typeof vals[0] !== 'object') continue;
      if (!('twoDesc' in vals[0]) || !('name' in vals[0])) continue;
      for (const [id, s] of Object.entries(v)) {
        if (!s || !s.name || !(s.twoDesc || s.fourAllDesc)) continue;
        bossSets[id] = {
          name: s.name,
          stage: s.stageLabel || '',
          two: s.twoDesc || '',
          four: s.fourAllDesc || '',
          pve: s.fourPveDesc || '',          /* 首领战专属那条，游戏里要展开才看得到 */
        };
      }
      break;
    }

    /* 妖兽表：血量 = HUNT_BASE_HP[band] × scale.health（客户端 XO() 的算法） */
    const beasts = new Map();
    for (const k of Object.keys(mod)) {
      let v; try { v = mod[k]; } catch { continue; }
      if (!Array.isArray(v) || !v.length) continue;
      for (const b of v) {
        /* 妖兽和人形（山贼/邪修）都收：区域刷怪表里两种都有，人形没有五行 */
        if (b && typeof b === 'object' && (b.family === 'beast' || b.family === 'humanoid') && b.id && b.band
          && b.scale && typeof b.scale.health === 'number') beasts.set(b.id, b);
      }
    }
    S.content = (() => {
      /* 首领特殊掉落：
         ① 描述里自己写了「首领 … 精魄 / 首领的战利品池 / 首领碎片 / 首领令」；
         ② boss_ 前缀的令牌；
         ③ 模块里那张「首领战利品池」清单（碑屑、金翎、炎髓晶、寒魄珠、古木心髓、云雷角…
            这些原始材料描述里只提工艺、不提精魄，靠文字会漏掉，得从清单里取）。
         判据：整个数组都是物品 id、基本都是「战利品」分类、且都带首领/妖兽王线索。 */
      const BOSS_RE = /首领[^，。；]{0,10}(精魄|战利品池)|首领碎片|首领令/;
      const BOSS_WORD = /首领|精魄|战利品池|雕王|魈|蟾|麟|傀|蛟|古木心/;
      const boss = new Set();
      for (const id in items) {
        const it = items[id];
        if (!it) continue;
        const bid = it.baseId || id;
        if (/^boss_/.test(bid) || BOSS_RE.test(it.description || '')) boss.add(bid);
      }
      /* 捡出模块里的首领战利品池清单 */
      for (const k of Object.keys(mod)) {
        let v; try { v = mod[k]; } catch { continue; }
        if (!Array.isArray(v) || v.length < 4 || v.length > 40) continue;
        if (!v.every(x => typeof x === 'string')) continue;
        const its = v.map(x => items[x]).filter(Boolean);
        if (its.length < v.length * 0.9) continue;                       /* 必须全是物品 id */
        if (its.filter(x => x.category === '战利品').length < its.length * 0.8) continue;
        if (its.filter(x => BOSS_WORD.test((x.description || '') + (x.name || ''))).length < its.length * 0.8) continue;
        for (const x of v) boss.add(items[x].baseId || x);
      }
      /* 通用「id → 中文名」词典：把模块里所有 {id,name} 的条目都收进来，
         覆盖区域 / 首领场 / 功法 / 妖兽 / 门派职位等零散表，
         以后游戏新增内容或改名都不用再改脚本。 */
      const names = new Map();
      const seen = new Set();
      const add = (v, depth) => {
        if (!v || depth > 4 || typeof v !== 'object' || seen.has(v)) return;
        seen.add(v);
        if (Array.isArray(v)) { for (const x of v) add(x, depth + 1); return; }
        const id = v.id, nm = v.name != null ? v.name : v.label;
        if (typeof id === 'string' && typeof nm === 'string' && nm && /[\u4e00-\u9fa5]/.test(nm)) {
          if (!names.has(id)) names.set(id, nm);
        }
        for (const k of Object.keys(v)) add(v[k], depth + 1);
      };
      for (const k of Object.keys(mod)) { let v; try { v = mod[k]; } catch { continue; } add(v, 0); }
      /* 钓鱼：每个钓场是一个 skill==='fishing' 的工作，catches[].kinds[] 才是鱼种，
         每条鱼带 level / hours / weather / diet；rares[] 是稀有鱼（带概率）。
         条件留空的鱼就是「全天候」，不用管天气时辰。 */
      const fishSpots = [];
      let baits = null;
      for (const w of works) {
        if (w.skill !== 'fishing' || !/^fish_/.test(w.id)) continue;
        if (!baits && w.baits && typeof w.baits === 'object') baits = w.baits;
        const kinds = [];
        for (const ca of w.catches || []) {
          for (const kd of ca.kinds || []) {
            if (!kd || !kd.itemId) continue;
            kinds.push({
              id: kd.itemId, lv: kd.level || ca.level || 1, w: kd.weight || 0,
              hours: Array.isArray(kd.hours) && kd.hours.length ? kd.hours : null,
              weather: Array.isArray(kd.weather) && kd.weather.length ? kd.weather : null,
              diet: kd.diet || 'omni',
              /* 个别鱼自带天气偏好（客户端 e.likes?.[天气] ?? fs.diets→饮食性 ?? 1）：
                 全鱼谱只有雷鳗 likes:{storm:3}，比全局「雷雨荤食 ×2」更狠 */
              likes: kd.likes && typeof kd.likes === 'object' ? kd.likes : null,
            });
          }
        }
        if (!kinds.length) continue;
        const rares = (w.rares || []).filter(r => r && r.itemId).map(r => ({
          id: r.itemId, lv: r.level || 1, chance: r.chance || 0, tier: r.tier || 1,
          hours: Array.isArray(r.hours) && r.hours.length ? r.hours : null,
          weather: Array.isArray(r.weather) && r.weather.length ? r.weather : null,
        }));
        fishSpots.push({
          id: w.id, name: w.name, loc: w.location || '', level: w.level || 1,
          dur: w.durationMs || 3000, xp: w.xp || 0, kinds, rares,
        });
      }
      return { works, byId, items, terr, beasts, names, boss, fishSpots, baits, bossSets, bandRealm };
    })();
    S.contentAt = Date.now();
    return S.content;
  }

  /* 等级曲线（与客户端 st() 一致） */
  const LEVELS = (() => {
    const a = [];
    for (let i = 0; i < 99; i++) a.push(Math.round(100 * (Math.pow(1.12, i) - 1) / 0.12));
    let t = a[98], n = t * 0.1;
    for (let r = 100; r <= 241; r++) { t += n; a.push(Math.round(t)); n *= 1.145; }
    return a;
  })();
  function levelOf(xp) {
    xp = Number(xp) || 0;
    let lo = 0, hi = LEVELS.length;
    while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (xp >= LEVELS[mid]) lo = mid; else hi = mid; }
    return lo + 1;
  }
  function levelProgress(xp) {
    const L = levelOf(xp), next = LEVELS[L];
    if (next == null) return { level: L, progress: 1, need: null };
    const prev = LEVELS[L - 1] || 0;
    return { level: L, progress: (xp - prev) / (next - prev), need: next - xp };
  }

  /* 境界修为需求（与客户端 Od 表逐项一致）
     v0.2.0（2026-12-05）重平衡：元婴 3.4×、化神 5.5×、炼虚 8.1×、
     合体 13.3×、大乘 / 渡劫 20.8×；炼气 ~ 金丹 未变。 */
  const REALM_XP = {
    ningqi: [100, 150, 200, 300, 450, 650, 900, 1200, 1600],
    zhuji: [2450, 2900, 3350, 2900, 3430, 3970, 3400, 4030, 4670],
    jindan: [37300, 41400, 45400, 49500, 43900, 48700, 53600, 58400, 51900, 57600, 63300, 69000],
    yuanying: [443500, 480100, 516700, 553300, 589900, 522700, 565800, 609000, 652100, 695200, 617800, 668700, 719700, 770700, 821600],
    huashen: [2140800, 2282100, 2423400, 2564700, 2706000, 2847300, 2523100, 2689700, 2856200, 3022700, 3189200, 3355800, 2981900, 3178700, 3375500, 3572300, 3769100, 3965900],
    lianxu: [8643900, 9214400, 9784900, 10355400, 10925900, 11496400, 10187400, 10859800, 11532200, 12204500, 12876900, 13549300, 12039700, 12834300, 13628900, 14423600, 15218200, 16012800],
    heti: [33824200, 36056600, 38289000, 40521400, 42753800, 44986200, 39864200, 42495300, 45126300, 47757300, 50388400, 53019400, 47112300, 50221700, 53331100, 56440500, 59549900, 62659300],
    dacheng: [119041500, 126898300, 134755000, 142611800, 150468500, 158325200, 140299000, 149558700, 158818400, 168078200, 177337900, 186597600, 165807900, 176751200, 187694500, 198637800, 209581100, 220524500],
    dujie: [514250000, 599110000, 683960000, 606080000, 706090000, 806090000, 716280000, 834470000, 952660000],
  };
  const REALM_NAME = {
    ningqi: '炼气', zhuji: '筑基', jindan: '金丹', yuanying: '元婴',
    huashen: '化神', lianxu: '炼虚', heti: '合体', dacheng: '大乘', dujie: '渡劫',
  };
  const STAGE_CN = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八'];

  /* ---------- 吐纳理论速率（与游戏公式逐项对齐） ----------
   * 客户端：perHour = round(rate * 100 * (1 + (layer-1)*0.05)) / 100
   *   rate  = 存档里的 meditation.rate（已含功法品阶、地气倍率、灵根匹配等）
   *   layer = 由熟练度反推：ed(grade, mastery)
   *   熟练度阈值 $u(t) = Σ_{r=1..t-1} round(masteryHours * r^1.5 * 3600000)
   * 所以吐纳不需要「测」，它是确定值；测出来的那点抖动只是结算时刻的毛刺。 */
  const REALM_ORDER = ['ningqi', 'zhuji', 'jindan', 'yuanying', 'huashen', 'lianxu', 'heti', 'dacheng', 'dujie'];
  const TECH_GRADE = {
    huang: { name: '黄阶', hours: 9.5, rate: 1, first: 'ningqi' },
    xuan: { name: '玄阶', hours: 38, rate: 1.5, first: 'jindan' },
    di: { name: '地阶', hours: 150, rate: 2.2, first: 'huashen' },
    tian: { name: '天阶', hours: 600, rate: 3.2, first: 'heti' },
  };
  const LAYER_BONUS = 0.05;      // 每层 +5%

  /** 第 t 层所需的累计熟练度 */
  function techMasteryReq(grade, t) {
    const g = TECH_GRADE[grade]; if (!g) return 0;
    let n = 0;
    for (let r = 1; r < Math.min(t, 9); r++) n += Math.round(g.hours * Math.pow(r, 1.5) * 3600000);
    return n;
  }
  function techLayer(grade, mastery) {
    let n = 1;
    while (n < 9 && (mastery || 0) >= techMasteryReq(grade, n + 1)) n++;
    return n;
  }
  function techMaxLayer(grade, realmId) {
    const g = TECH_GRADE[grade]; if (!g) return 5;
    return REALM_ORDER.indexOf(realmId) > REALM_ORDER.indexOf(g.first) ? 9 : 5;
  }

  /** 当前吐纳的确定速率；不在吐纳时返回 null */
  function meditTheory(game) {
    const m = game && game.meditation;
    if (!m || !(m.rate > 0)) return null;
    const grade = m.grade || 'huang';
    const techId = m.techniqueId || (game.techniques || {}).active;
    const mastery = ((game.techniques || {}).mastery || {})[techId] || 0;
    const layer = techLayer(grade, mastery);
    const maxLayer = techMaxLayer(grade, (game.realm || {}).id);
    const g = TECH_GRADE[grade] || { name: grade };
    const perHour = Math.round(m.rate * 100 * (1 + (layer - 1) * LAYER_BONUS)) / 100;
    const nextAt = layer >= maxLayer ? null : techMasteryReq(grade, layer + 1);
    return {
      perHour, base: m.rate, layer, maxLayer, grade, gradeName: g.name,
      techName: zhName(techId),
      density: m.density, mastery, nextAt,
    };
  }

  function realmState(game) {
    const r = game && game.realm; if (!r) return null;
    const arr = REALM_XP[r.id] || [];
    const i = r.stage - 1;
    const required = arr[i] != null ? arr[i] : null;   // 本层门槛（升到下一层所需）
    const capacity = arr.slice(Math.max(0, i)).reduce((a, b) => a + b, 0); // 从本层到本境界最后一层的总量
    const cult = Number(r.cultivation) || 0;           // 游戏里的 cultivation 是「本层已积攒」，升层后归零
    return {
      id: r.id, name: REALM_NAME[r.id] || r.id, stage: r.stage,
      stages: arr.length, cultivation: cult,
      required, capacity,
      realmTotal: arr.reduce((a, b) => a + b, 0),
      realmLeft: Math.max(0, capacity - cult),
      toStage: required != null ? Math.max(0, required - cult) : null,
      toCap: Math.max(0, capacity - cult),
      atStageCap: required != null && cult >= required,
      atRealmCap: i === arr.length - 1 && capacity - cult <= 0.5,
      nextRealm: ['ningqi', 'zhuji', 'jindan', 'yuanying', 'huashen', 'lianxu', 'heti', 'dacheng', 'dujie'][
        ['ningqi', 'zhuji', 'jindan', 'yuanying', 'huashen', 'lianxu', 'heti', 'dacheng', 'dujie'].indexOf(r.id) + 1] || null,
    };
  }

  /* ============================================================
   * 3. 速率观测（不靠猜公式，直接量增量）
   * ============================================================ */
  const R = {
    prev: null,
    stones: null,
    items: {},      // itemId -> 件/小时
    skills: {},     // skill -> xp/小时
  };
  const ema = (old, v, dt) => {
    if (old == null) return v;
    const a = 1 - Math.exp(-dt / SAMPLE_HALFLIFE);
    return old + (v - old) * a;
  };

  /* ---------- 修为观测点：跨会话累积 ----------
   * 服务器每次结算都会推一帧 game / game_patch（带 realm.cultivation），
   * 所以只要有动作，观测点就源源不断；纯挂机则一个点都不会来。
   * 每个点额外记录「行为指纹」sig，换作业即换指纹，速率立刻按新行为重算。 */
  const HIST_KEY = 'xl_compass_cult_v2';
  let CULT_HIST = [];
  (function loadHist() {
    try {
      const a = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
      if (Array.isArray(a)) CULT_HIST = a.filter(p => p && typeof p.t === 'number' && typeof p.v === 'number');
    } catch { CULT_HIST = []; }
  })();
  let histDirty = false;
  function saveHist() {
    if (!histDirty) return;
    try {
      if (CULT_HIST.length > 2000) CULT_HIST = CULT_HIST.slice(-2000);
      localStorage.setItem(HIST_KEY, JSON.stringify(CULT_HIST));
      histDirty = false;
    } catch { }
  }
  function pushCult(v, r, s, sig) {
    const now = Date.now();
    const last = CULT_HIST[CULT_HIST.length - 1];
    if (last && now - last.t < 12000 && Math.abs(last.v - v) < 0.0001) return;
    CULT_HIST.push({ t: now, v, r, s, g: sig });
    histDirty = true;
    if (CULT_HIST.length % 8 === 0) saveHist();
  }
  window.addEventListener('beforeunload', saveHist);
  setInterval(saveHist, 60000);

  /** 当前行为指纹：换作业 / 换打坐地点 / 收工，都会变 */
  function actSig(game) {
    if (!game) return 'none';
    const a = game.activityCurrent;
    if (a && a.workId) return 'w:' + a.workId + '#' + (a.generation != null ? a.generation : a.fromAt);
    if (game.task && game.task.workId) return 'w:' + game.task.workId + '#' + (game.task.startedAt || '');
    if (game.meditation) {
      const pl = game.meditation.placeId || '';
      return 'm:' + pl + '#' + (game.meditation.since || game.meditation.startedAt || '');
    }
    return 'idle';
  }

  /** 把观测点切成相邻段 */
  function segments(pts) {
    const out = [];
    for (let i = 1; i < pts.length; i++) {
      const dt = (pts[i].t - pts[i - 1].t) / 3600000;
      const dv = pts[i].v - pts[i - 1].v;
      if (!(dt > 0) || dt > 1.5) continue;      // 间隔太久的不算「相邻」，避免跨挂机段
      out.push({ dt, dv, rate: dv / dt, t: pts[i].t });
    }
    return out;
  }

  /** 稳健速率：中位数定基准，尖峰（丹药 / 渡劫护法 / 首领击杀）整段剔除 */
  function robustRate(pts, capHint) {
    const segs = segments(pts);
    if (!segs.length) return null;
    const rs = segs.map(s => s.rate).sort((a, b) => a - b);
    const med = rs[rs.length >> 1];
    /* 判「一次性收益」的两条线：数值上够大（本层门槛的 0.3%），速率上又明显高出中位数。
       修为丹、渡劫护法、首领结算都是这种「一小会儿涨一大截」的形状。 */
    const jumpMin = Math.max(6, (capHint || 0) * 0.003);
    const rateCap = Math.max(med * 4, med + 3);
    let dtAll = 0, dv = 0, spikes = 0, spikeSum = 0, kept = 0;
    for (const s of segs) {
      if (s.dv < 0) continue;                   // 掉修为（换层 / 死亡）不计
      dtAll += s.dt;                            // 时间照算：被剔掉的只是「涨的那一截」，不是那段时间
      if (s.dv >= jumpMin && s.rate > rateCap) { spikes++; spikeSum += s.dv; continue; }
      dv += s.dv; kept++;
    }
    const span = pts[pts.length - 1].t - pts[0].t;
    if (!(dtAll > 0)) return { perHour: null, points: pts.length, spikes, spikeSum, segments: segs.length };
    return {
      perHour: dv / dtAll,
      points: pts.length, segments: kept,
      spikes, spikeSum, spanMs: span,
    };
  }

  /** 主入口：先看当前行为这一段，样本不足再退到长窗口 */
  function cultRate(game) {
    const realm = game && game.realm;
    if (!realm) return null;
    const sig = actSig(game);
    const capHint = (REALM_XP[realm.id] || [])[realm.stage - 1] || null;
    const all = CULT_HIST.filter(p => p.r === realm.id && p.s === realm.stage);
    if (all.length < 2) return { perHour: null, points: all.length, reason: '样本不足' };

    /* ① 当前行为段：换了作业立刻换样本，不等长窗口 */
    const mine = all.filter(p => p.g === sig);
    if (mine.length >= 2) {
      const r = robustRate(mine, capHint);
      if (r && r.perHour != null && r.spanMs >= 100000) {
        return Object.assign(r, {
          label: '当前行为 · ' + dur(r.spanMs), scope: 'session', sig,
          fresh: r.spanMs < 15 * 60000,
        });
      }
    }

    /* ② 退回近 6 小时 / 24 小时的全量观测（同样剔尖峰） */
    const now = Date.now();
    for (const [ms, label] of [[6 * 3600000, '近 6 小时'], [24 * 3600000, '近 24 小时'], [7 * 86400000, '近 7 天']]) {
      const sub = all.filter(p => now - p.t <= ms);
      if (sub.length < 3) continue;
      const r = robustRate(sub, capHint);
      if (r && r.perHour != null && r.spanMs >= 180000) return Object.assign(r, { label, scope: 'window' });
    }
    return { perHour: null, points: all.length, reason: '观测时长不够', sig };
  }

  /** 作业台账：服务器自己记的「这一段作业挣了多少修为」，天然不含丹药与护法 */
  function ledgerRate(game) {
    const a = game && game.activityCurrent;
    /* 服务端台账从第一秒就在累计，门槛只防「几百毫秒被放大成天文数字」，不用等 4 分钟 */
    if (!a || !a.workedMs || a.workedMs < 45000 || !(a.cultivation > 0)) return null;
    const wallH = a.workedMs / 3600000;
    const perHour = a.cultivation / wallH;
    let netPerHour = null, travelPct = null;
    const C = S.content;
    const work = C && a.workId ? C.byId.get(a.workId) : null;
    if (work && work.durationMs && a.cycles > 0) {
      const lvl = levelOf((game.skills || {})[work.skill] || 0);
      const cyc = cycleMs(work, lvl);
      const netH = (a.cycles * cyc) / 3600000;
      /* 循环数 × 单循环时长 可能略大于墙钟（模型少算了加速），此时按墙钟兜底，路程占比记 0 */
      if (netH > 0) {
        netPerHour = a.cultivation / Math.min(netH, wallH);
        travelPct = Math.max(0, 1 - netH / wallH);
      }
    }
    return {
      perHour, netPerHour, travelPct, workedH: wallH,
      cult: a.cultivation, cycles: a.cycles,
      name: a.workId ? workName(a.workId) : '作业',
    };
  }

  function sample(game) {
    if (!game) return;
    const now = Date.now();

    /* 修为：记录轨迹点 */
    if (game.realm) pushCult(Number(game.realm.cultivation) || 0, game.realm.id, game.realm.stage, actSig(game));

    /* 其它增量：灵石 / 收藏计数 / 技能经验 */
    const snap = {
      t: now,
      stones: (game.currency && game.currency.spiritStones) || 0,
      coll: (game.collection && game.collection.counts) || {},
      skills: game.skills || {},
    };
    const p = R.prev;
    if (p) {
      const dtMs = now - p.t;
      if (dtMs >= 8000) {
        const h = dtMs / 3600000;
        const ds = (snap.stones - p.stones) / h;
        if (ds >= 0) R.stones = ema(R.stones, ds, dtMs);
        for (const id in snap.coll) {
          const d = (snap.coll[id] - (p.coll[id] || 0)) / h;
          if (d > 0) R.items[id] = ema(R.items[id], d, dtMs);
        }
        for (const sk in snap.skills) {
          const d = (snap.skills[sk] - (p.skills[sk] || 0)) / h;
          if (d > 0) R.skills[sk] = ema(R.skills[sk], d, dtMs);
        }
        R.prev = snap;
      }
    } else R.prev = snap;
  }
  hooks.game.push(sample);

  /* ============================================================
   * 4. 产出估值
   * ============================================================ */
  /** 通用中文名：id → 中文名，查不到就退化成去下划线的原文 */
  function zhName(id) {
    if (id == null || id === '') return '—';
    const s = String(id);
    if (/[\u4e00-\u9fa5]/.test(s)) return s;          // 已经是中文
    const C = S.content;
    if (C) {
      if (C.names && C.names.has(s)) return C.names.get(s);
      const bare = s.replace(/^hunt_/, '');
      if (C.names && C.names.has(bare)) return C.names.get(bare);
      if (C.items && C.items[s] && C.items[s].name) return C.items[s].name;
    }
    return s.replace(/^hunt_[tb]_/, '').replace(/_/g, ' ');
  }

  /** 工作/猎场显示名（hunt_x_* 不在静态工作表里，走区域名表） */
  function workName(id) {
    const C = S.content;
    if (C && C.byId.get(id) && C.byId.get(id).name) return C.byId.get(id).name;
    if (C && C.terr) {
      const tid = String(id).replace(/^hunt_/, '');
      if (C.terr.has(tid)) return (String(id).startsWith('hunt_b_') ? '首领 · ' : '猎场 · ') + (C.terr.get(tid).name || tid);
    }
    return /^hunt_/.test(String(id)) ? zhName(id)
      : String(id).replace(/^hunt_t_/, '猎场 · ').replace(/^hunt_b_/, '首领 · ').replace(/_/g, ' ');
  }

  function npcPrice(id) {
    const it = S.content && S.content.items[id];
    return it && it.salePrice != null ? it.salePrice : null;
  }
  function marketOf(id) {
    return (S.market && S.market[id]) || null;
  }
  /** 单位最优变现价：秒卖(买一价扣税) vs NPC */
  function sellValue(id) {
    const row = marketOf(id);
    const npc = npcPrice(id);
    const bidNet = row && row.bid && row.bid.unitPrice ? row.bid.unitPrice * (1 - TAX) : null;
    const askNet = row && row.ask && row.ask.unitPrice ? row.ask.unitPrice * (1 - TAX) : null;
    const med = row && row.recent ? row.recent.median : null;
    const reliable = row && row.recent ? !!row.recent.reliable : false;
    const best = Math.max(bidNet || 0, npc || 0);
    /* 稳健估值：只用「近期成交中位价」，且必须样本可靠；否则退回 NPC 价。
       这样不会被某个挂着 77 万收 2 件的疯子把估值带飞。 */
    const ests = [];
    if (npc != null) ests.push(npc);
    if (reliable && med) ests.push(med * (1 - TAX));
    const est = ests.length ? Math.max.apply(null, ests) : (bidNet || askNet || null);
    return {
      npc, bidNet, askNet, est,
      best: isFinite(best) ? best : null,
      via: bidNet != null && bidNet >= (npc || 0) ? '坊市秒卖' : (npc != null ? 'NPC' : '未知'),
      bidQty: row && row.bid ? row.bid.quantity : 0,
      ask: row && row.ask ? row.ask.unitPrice : null,
      trades: row && row.recent ? row.recent.trades : null,
      median: med, reliable,
    };
  }

  /** 一次工作循环的期望产出。
   *  关键：所有 randomOutputs 权重和恒为 600000，即「每循环只抽一次」，
   *  表里已经包含基础产物与各品质，所以有它就不能再叠加 outputs。 */
  function rollTable(table) {
    const ws = table.reduce((a, b) => a + (b.weight || 0), 0);
    if (!ws) return null;
    const r = {};
    for (const e of table) {
      const p = (e.weight || 0) / ws;
      for (const [id, q] of Object.entries(e.outputs || {})) r[id] = (r[id] || 0) + q * p;
    }
    return r;
  }

  function expectedCycle(work, level) {
    const out = {};
    const add = (id, q) => { if (q > 0) out[id] = (out[id] || 0) + q; };

    const catches = work.catches || [];
    if (catches.length) {
      /* 钓鱼：先按等级加权选鱼种，再按 kinds 权重选具体鱼，最后按品质表 */
      let ws = 0;
      const w = catches.map(c => {
        let k = 0;
        if (c.level == null || level >= c.level) {
          k = (c.weight || 0) * Math.min(1, 0.35 + 0.07 * (level - (c.level || 0)));
        }
        ws += k; return k;
      });
      for (let i = 0; i < catches.length; i++) {
        if (!ws || !w[i]) continue;
        const p = w[i] / ws;
        const kinds = catches[i].kinds || [];
        if (!kinds.length) { add(catches[i].itemId, p); continue; }
        const kw = kinds.reduce((a, b) => a + (b.weight || 0), 0) || 1;
        for (const kd of kinds) {
          const p2 = p * (kd.weight || 0) / kw;
          const tbl = rollTable(kd.randomOutputs || []);
          if (tbl) for (const [id, q] of Object.entries(tbl)) add(id, q * p2);
          else add(kd.itemId, p2);
        }
      }
    } else if (work.randomOutputs && work.randomOutputs.length) {
      const tbl = rollTable(work.randomOutputs);
      if (tbl) for (const [id, q] of Object.entries(tbl)) add(id, q);
      else for (const [id, q] of Object.entries(work.outputs || {})) add(id, q);
    } else {
      for (const [id, q] of Object.entries(work.outputs || {})) add(id, q);
    }

    /* byProducts 是额外的独立产出，不占主掉落 */
    for (const bp of work.byProducts || []) {
      if (!bp || !bp.chance) continue;
      for (const [id, q] of Object.entries(bp.outputs || {})) add(id, q * bp.chance);
    }
    return out;
  }

  function cycleMs(work, level, speedBonus = 0) {
    const d = work.durationMs || 3000;
    return Math.max(1, Math.ceil(d / (1 + Math.max(0, level - (work.level || 1)) * 0.005 + speedBonus)));
  }

  /** 材料成本：制造类按品质分支配对应档位的材料 */
  function inputCost(work) {
    const qv = work.qualityVariants;
    const costOf = (inputs) => {
      let c = 0;
      for (const [id, q] of Object.entries(inputs || {})) {
        const sv = sellValue(id);
        c += q * (sv.npc != null ? sv.npc : 0);
      }
      return c;
    };
    if (!qv) return costOf(work.inputs);

    /* 品质分布来自主掉落表 */
    const tiers = {};
    let total = 0;
    for (const e of work.randomOutputs || []) {
      const outId = Object.keys(e.outputs || {})[0];
      const tier = (S.content.items[outId] || {}).quality || 'ordinary';
      const p = e.weight || 0;
      tiers[tier] = (tiers[tier] || 0) + p;
      total += p;
    }
    if (!total) return costOf(work.inputs);
    let c = 0;
    for (const [tier, w] of Object.entries(tiers)) {
      const v = qv[tier];
      c += (w / total) * costOf(v ? v.inputs : work.inputs);
    }
    return c;
  }

  /* ---------- 作业历史：服务器自带的「每段工作账本」 ----------
   * activityHistory / activityCurrent 每条记录含：实际时长、循环数、
   * 产出的每个物品、经验、修为、灵石。比任何公式都准，而且天然包含路程与存仓损耗。 */
  function workLogs(game) {
    const hist = (game.activityHistory || []).concat(game.activityCurrent ? [game.activityCurrent] : []);
    const by = new Map();
    for (const e of hist) {
      if (!e || !e.workId) continue;
      const wall = Math.max(0, (e.toAt || 0) - (e.fromAt || 0));
      let o = by.get(e.workId);
      if (!o) { o = { workId: e.workId, wall: 0, ms: 0, cycles: 0, items: {}, cultivation: 0, stones: 0, sessions: 0, stops: {} }; by.set(e.workId, o); }
      o.wall += wall; o.ms += e.workedMs || 0; o.cycles += e.cycles || 0;
      o.cultivation += e.cultivation || 0; o.stones += e.stones || 0; o.sessions++;
      for (const [k, v] of Object.entries(e.items || {})) o.items[k] = (o.items[k] || 0) + v;
      if (e.stopped) o.stops[e.stopped] = (o.stops[e.stopped] || 0) + 1;
    }
    const out = [];
    for (const o of by.values()) {
      if (o.wall < 60000) continue;                 // 太短的段不参与统计
      const h = o.wall / 3600000;
      let val = o.stones || 0;            // 狩猎/首领直接掉的灵石
      for (const [id, q] of Object.entries(o.items)) {
        const sv = sellValue(id);
        val += q * (sv.est != null ? sv.est : (sv.best != null ? sv.best : (npcPrice(id) || 0)));
      }
      const qty = Object.values(o.items).reduce((a, b) => a + b, 0);
      if (val <= 0 && qty <= 0) continue;          // 空跑段不参与排名
      out.push({
        ...o,
        qty,
        hours: h,
        valuePerH: val / h,
        cultPerH: o.cultivation / h,
        stonesPerH: o.stones / h,
        cyclesPerH: o.cycles / h,
        kinds: Object.keys(o.items).length,
      });
    }
    return out.sort((a, b) => b.valuePerH - a.valuePerH);
  }

  const WVCache = new Map();
  function workValue(work, level) {
    const ck = work.id + '|' + level + '|' + S.marketAt;
    const hit = WVCache.get(ck); if (hit) return hit;
    const res = workValueRaw(work, level);
    if (WVCache.size > 5000) WVCache.clear();
    WVCache.set(ck, res);
    return res;
  }

  function workValueRaw(work, level) {
    const ms = cycleMs(work, level);
    const out = expectedCycle(work, level);
    let npcV = 0, bestV = 0;
    for (const [id, q] of Object.entries(out)) {
      const sv = sellValue(id);
      const np = npcPrice(id);
      npcV += q * (np != null ? np : 0);
      bestV += q * (sv.est != null ? sv.est : (np || 0));
    }
    const costV = inputCost(work);
    const cyclesH = 3600000 / ms;
    const kinds = Object.keys(out).filter(k => out[k] > 0.001);
    return {
      ms, out, outKinds: kinds.length,
      npcPerH: (npcV - costV) * cyclesH,
      bestPerH: (bestV - costV) * cyclesH,
      perCycle: bestV - costV,
      cyclesH,
      costV,
    };
  }

  /* ============================================================
   * 5. 面板
   * ============================================================ */
  const CSS = `
  :host{all:initial}
  *{box-sizing:border-box;font-family:-apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif}
  .wrap{position:fixed;top:56px;right:14px;width:392px;max-height:calc(100vh - 80px);z-index:2147483000;
    background:linear-gradient(160deg,#151a24f2,#0e1219f7);color:#dfe6f2;border:1px solid #2b3648;
    border-radius:12px;box-shadow:0 12px 40px #000a,inset 0 1px 0 #ffffff0d;display:flex;flex-direction:column;overflow:hidden;
    backdrop-filter:blur(8px);font-size:12.5px;line-height:1.5}
  .hd{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#0b0f16cc;border-bottom:1px solid #232d3d;cursor:move;user-select:none}
  /* 缩略态：宽度收到内容宽，只留一条「收益监控 + 境界 + 版本 + 按钮」的细条 */
  .wrap.mini{width:auto;min-width:0;max-width:392px}
  .wrap.mini .hd{padding:4px 8px;gap:6px;border-bottom:none}
  .wrap.mini .hd b{font-size:12px}
  .wrap.mini .hd .sub{font-size:10.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .wrap.mini .hd button{width:20px;height:18px;flex:none}
  .wrap.mini .hd button.chip{padding:0 5px;font-size:10.5px;width:auto;white-space:nowrap;flex:none}
  .hd b{font-size:13px;letter-spacing:.5px;color:#e8d9a8;font-weight:600}
  .hd .sub{color:#6b7889;font-size:11px;margin-left:auto}
  .hd button{background:#1b2230;border:1px solid #2c3849;color:#9fb0c6;border-radius:6px;width:22px;height:20px;
    font-size:12px;line-height:1;cursor:pointer;padding:0}
  .hd button:hover{background:#26313f;color:#e8d9a8}
  .hd button.chip{width:auto;padding:0 7px;background:#2d2418;border-color:#5a4726;color:#f0d999;
    font-weight:600;animation:pulse 2s ease-in-out infinite}
  .hd button.chip:hover{background:#3a2f1d;color:#fff0c0}
  .hd button.chip.calm{animation:none;background:#1b2230;border-color:#2c3849;color:#8fa2b8;font-weight:500}
  .hd button.chip.calm:hover{background:#26313f;color:#e8d9a8}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.55}}
  .tabs{display:flex;gap:2px;padding:6px 8px 0;background:#0b0f16aa}
  .tabs div{flex:1;text-align:center;padding:5px 0;border-radius:6px 6px 0 0;color:#8d9bb0;cursor:pointer;font-size:12px;border:1px solid transparent;border-bottom:none}
  .tabs div.on{background:#151a24;color:#e8d9a8;border-color:#2b3648}
  .qbar{display:flex;flex-wrap:wrap;gap:4px;margin:2px 0 8px}
  .qbar button{background:#151a24;border:1px solid #2b3648;color:#8d9bb0;border-radius:999px;
    padding:2px 8px;font-size:11px;line-height:16px;cursor:pointer;display:inline-flex;align-items:center;gap:4px}
  .qbar button i{font-style:normal;font-size:10px;opacity:.65}
  .qbar button.on{background:#1b2330;font-weight:600}
  .qbar button.off{opacity:.38;text-decoration:line-through}
  .qbar button.bosscat{background:#1d1810}
  .qbar button.bosscat.off{background:#151a24;border-style:dashed}
  /* 来源筛选：首领掉落（与品质筛选是两个维度，用金框区分） */
  .srcbar{display:flex;align-items:center;gap:5px;margin:0 0 7px}
  .srcbar .lab{color:#6b7889;font-size:11px}
  .srcbar button{background:#151a24;border:1px solid #2b3648;color:#8d9bb0;border-radius:999px;
    padding:2px 9px;font-size:11px;line-height:16px;cursor:pointer}
  .srcbar button.boss{color:#e0b96b;border-color:#4a3a24}
  .srcbar button.boss.on{background:#241d12;border-color:#e0b96b;font-weight:600;box-shadow:0 0 0 1px #e0b96b33 inset}
  .srcbar button i{font-style:normal;font-size:10px;opacity:.7;margin-left:2px}
  /* 可排序表头 */
  th.sortable{cursor:pointer;user-select:none;white-space:nowrap}
  th.sortable:hover{color:#e8d9a8}
  th.on-sort{color:#e8d9a8}
  th .caret{font-size:9px;opacity:.85;margin-left:2px}
  .body{overflow:auto;padding:8px 10px 12px;flex:1}
  .body::-webkit-scrollbar{width:6px}
  .body::-webkit-scrollbar-thumb{background:#2b3648;border-radius:3px}
  .k{color:#7d8b9e;font-size:11.5px}
  .v{color:#e6edf7;font-weight:600}
  .row{display:flex;justify-content:space-between;align-items:baseline;padding:3px 0;border-bottom:1px dashed #1d2634}
  .row:last-child{border-bottom:none}
  .big{font-size:22px;font-weight:700;color:#f0d999;letter-spacing:.5px}
  .card{background:#101620;border:1px solid #1f2836;border-radius:9px;padding:9px 10px;margin-bottom:8px}
  .card h4{margin:0 0 6px;font-size:11.5px;color:#8fa3bd;font-weight:600;letter-spacing:.6px}
  /* 可折叠的卡片头（比如「逐层倒计时」） */
  .card h4.fold{cursor:pointer;user-select:none;display:flex;align-items:center;justify-content:space-between;
    gap:6px;margin:0;padding:1px 0;border-radius:4px}
  .card h4.fold:hover{color:#c9d5e4}
  .card h4.fold.on{color:#e8d9a8}
  .card h4.fold .caret{display:inline-block;margin-left:6px;font-size:10px;opacity:1;color:#8fa3bd}
  .card h4.fold:hover .caret{color:#e8d9a8}
  .card h4.fold.on .caret{color:#e8d9a8}
  .bar{height:6px;background:#1a2330;border-radius:3px;overflow:hidden;margin:6px 0 2px}
  .bar i{display:block;height:100%;background:linear-gradient(90deg,#5c9a7a,#e8d9a8)}
  .tag{display:inline-block;padding:0 5px;border-radius:4px;font-size:10.5px;line-height:16px;margin-left:4px}
  .t-good{background:#1d3b2c;color:#7fd6a5}
  .t-bad{background:#3b2226;color:#e08b96}
  .t-warn{background:#3a3220;color:#e0c27f}
  .t-mute{background:#212a36;color:#8394a9}
  table{width:100%;border-collapse:collapse;font-size:11.5px}
  th{color:#7d8b9e;font-weight:500;text-align:right;padding:3px 4px;border-bottom:1px solid #232d3d;position:sticky;top:0;background:#151a24}
  th:first-child,td:first-child{text-align:left}
  td{padding:3px 4px;border-bottom:1px solid #171f2b;text-align:right;white-space:nowrap}
  tr:hover td{background:#1a2230}
  .mono{font-variant-numeric:tabular-nums}
  .btn{background:#1b2230;border:1px solid #2c3849;color:#c9d5e4;border-radius:6px;padding:3px 9px;font-size:11.5px;cursor:pointer}
  .btn:hover{background:#26313f;color:#e8d9a8}
  .btn:disabled{opacity:.45;cursor:default}
  .hint{color:#6b7889;font-size:11px;line-height:1.6}
  .warnbox{background:#2a2118;border:1px solid #4a3a24;color:#e0c27f;border-radius:7px;padding:6px 8px;font-size:11.5px;margin-bottom:8px}
  .mini{color:#7d8b9e;font-size:11px}
  .up{color:#e0687a}.down{color:#6fce9a}
  .flex{display:flex;gap:6px;align-items:center}
  .grow{flex:1}
  `;

  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

  const UI = {
    /* collapsed 默认 true：每次进游戏都只露一条标题栏，想看了自己点开。
       状态不落 localStorage —— 免得上次展开着，这次一进游戏又糊一屏。 */
    root: null, shadow: null, body: null, tab: 'cult', collapsed: true, dirty: true, scroll: {},
    layerOpen: false,        /* 修为页「逐层倒计时」默认折叠，别一打开就糊一屏 */
  };

  /* 收/展的唯一入口：面板区、页签、按钮图标一起切，避免只切一半 */
  function applyCollapsed() {
    if (!UI.body) return;
    const on = UI.collapsed;
    UI.body.style.display = on ? 'none' : '';
    const tabs = UI.shadow.querySelector('.tabs');
    if (tabs) tabs.style.display = on ? 'none' : '';
    const btn = UI.shadow.querySelector('[data-act=min]');
    if (btn) {
      btn.textContent = on ? '＋' : '—';
      btn.title = on ? '展开面板' : '收起面板';
    }
    const wrap = UI.wrap;
    if (wrap) wrap.classList.toggle('mini', on);
  }

  function buildUI() {
    if (UI.root) return;
    const host = document.createElement('div');
    host.id = '__xl_compass_host';
    host.style.cssText = 'position:fixed;z-index:2147483000;inset:0;pointer-events:none';
    const sh = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style'); style.textContent = CSS;
    sh.appendChild(style);

    const wrap = el('div', 'wrap');
    wrap.style.pointerEvents = 'auto';

    const hd = el('div', 'hd');
    hd.innerHTML = `<b>收益监控</b><span class="sub" data-k="sub">等待连接…</span>
      <button data-act="update" class="chip calm" data-k="upd" title="自动更新已开启；点这里立即打开安装页覆盖安装">v${SCRIPT_VER}</button>
      <button data-act="bell" data-k="bell" title="桌面提醒：道友渡劫 / 灵玉阁喜帖">🔕</button>
      <button data-act="market" title="刷新坊市行情">⟳</button>
      <button data-act="reload" title="刷新页面：脚本更新后点这里让新版立刻生效">↻</button>
      <button data-act="site" title="打开收益罗盘数据站（行情/制作/采集/狩猎全在那边算）">站</button>
      <button data-act="min" title="收起/展开">—</button>`;
    wrap.appendChild(hd);

    const tabs = el('div', 'tabs');
    tabs.innerHTML = `<div data-tab="cult" class="on">修为</div><div data-tab="market">坊市</div>
      <div data-tab="work">产出</div><div data-tab="hunt">狩猎</div><div data-tab="help">说明</div>`;
    wrap.appendChild(tabs);

    const body = el('div', 'body');
    wrap.appendChild(body);

    sh.appendChild(wrap);
    document.documentElement.appendChild(host);

    UI.root = host; UI.shadow = sh; UI.body = body; UI.wrap = wrap;
    bindActions();
    applyCollapsed();          /* 首屏就按 UI.collapsed（true）缩起来 */
    syncBell();                /* 🔔 先按当前授权状态上好色 */

    /* 拖动 */
    let drag = null;
    hd.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      const r = wrap.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      wrap.style.left = Math.max(0, Math.min(window.innerWidth - 120, e.clientX - drag.dx)) + 'px';
      wrap.style.top = Math.max(0, Math.min(window.innerHeight - 60, e.clientY - drag.dy)) + 'px';
      wrap.style.right = 'auto';
    });
    window.addEventListener('mouseup', () => { drag = null; });

    hd.addEventListener('click', (e) => {
      const act = e.target.getAttribute && e.target.getAttribute('data-act');
      if (act === 'min') {
        UI.collapsed = !UI.collapsed;
        applyCollapsed();
      } else if (act === 'market') {
        const ok = requestMarket();
        if (!ok) alert('行情查询未发出：请确认已进入游戏且连接正常');
      } else if (act === 'bell') {
        toggleNotify();
      }
    });

    tabs.addEventListener('click', (e) => {
      const t = e.target.getAttribute && e.target.getAttribute('data-tab');
      if (!t) return;
      UI.tab = t;
      [...tabs.children].forEach(c => c.classList.toggle('on', c.getAttribute('data-tab') === t));
      render(true);
    });

    /* 记住位置 */
    try {
      const saved = JSON.parse(localStorage.getItem('xl_compass_pos') || 'null');
      if (saved) { wrap.style.left = saved.left; wrap.style.top = saved.top; wrap.style.right = 'auto'; }
    } catch { }
    window.addEventListener('beforeunload', () => {
      try {
        const r = wrap.getBoundingClientRect();
        localStorage.setItem('xl_compass_pos', JSON.stringify({ left: r.left + 'px', top: r.top + 'px' }));
      } catch { }
    });
  }

  /* ---------- 渲染 ---------- */
  function render(force) {
    if (!UI.body) return;
    /* 正在搜索框里打字时别整块重绘，否则每 2 秒光标就被抢走 */
    const active = UI.shadow && UI.shadow.activeElement;
    if (!force && active && active.tagName === 'INPUT') return;
    const sub = UI.shadow.querySelector('[data-k=sub]');
    const g = S.game;
    if (sub) sub.textContent = g ? ((S.selfName || '道友') + ' · ' + (REALM_NAME[(g.realm || {}).id] || '') + (g.realm ? (STAGE_CN[g.realm.stage - 1] || g.realm.stage) + '层' : '')) : '等待连接…';

    const keep = UI.body.scrollTop;
    let html = '';
    if (UI.tab === 'cult') html = renderCult();
    else if (UI.tab === 'market') html = renderMarket();
    else if (UI.tab === 'work') html = renderWork();
    else if (UI.tab === 'hunt') html = renderHunt();
    else html = renderHelp();
    UI.body.innerHTML = html;
    if (!force) UI.body.scrollTop = keep;
    updateCultHud();
    if (SKY.open) renderSky();      /* 天时小窗开着就跟主面板一起刷新 */
  }

  /* 游戏状态栏自己算好的「修为 +22.87/时」—— 关掉百艺面板也一直显示，直接读它最准最快 */
  let hudRateCache = { at: 0, v: null };
  function hudCultRate() {
    const now = Date.now();
    if (now - hudRateCache.at < 2000) return hudRateCache.v;
    let v = null;
    try {
      for (const el of document.querySelectorAll('span,div')) {
        if (el.children.length > 1) continue;
        if (el.closest && el.closest('#__xl_compass_host')) continue;
        const t = el.textContent || '';
        if (t.length > 120) continue;
        const m = t.match(/修为\s*\+\s*([\d.]+)\s*\/\s*时/);
        if (m) {
          const x = parseFloat(m[1]);
          if (isFinite(x) && x > 0) { v = x; break; }
        }
      }
    } catch { }
    hudRateCache = { at: now, v };
    return v;
  }

  /** 当前作业/狩猎的实时速率：服务端台账第一秒就在累计，不用等样本 */
  function liveWork(game) {
    const a = game && game.activityCurrent;
    if (!a || !a.workId) return null;
    const wallH = Math.max(0, (a.toAt || Date.now()) - (a.fromAt || 0)) / 3600000;
    if (wallH < 0.008) return null;              /* 30 秒内先不出数，免得 0.05 修为被放大成天文数字 */
    let val = a.stones || 0;
    for (const [id, q] of Object.entries(a.items || {})) {
      const sv = sellValue(id);
      val += q * (sv.est != null ? sv.est : (sv.best != null ? sv.best : (npcPrice(id) || 0)));
    }
    return {
      workId: a.workId, wallH, cycles: a.cycles || 0, cult: a.cultivation || 0,
      cultPerH: (a.cultivation || 0) / wallH,
      stonePerH: val / wallH,
      cyclesPerH: (a.cycles || 0) / wallH,
      stopped: a.stopped || null,
    };
  }

  /* ============================================================
   * 游戏内浮标：塞进角色卡「金丹初期·四层」和「百艺 553」中间那段空位
   * —— 用 body 级别的绝对定位，不往 React 管的节点里塞东西，避免被重渲染冲掉
   * ============================================================ */
  let hudEl = null;
  function ensureHudEl() {
    if (hudEl && hudEl.isConnected) return hudEl;
    hudEl = document.createElement('div');
    hudEl.id = '__xl_cult_hud';
    /* 照抄游戏自己那两块签的样式（.plaque-arts：2px 直角、半透明黑底、淡棕描边、
       Noto Serif SC 11px/16px），字号行高对上了才不会比旁边高出一截 */
    hudEl.style.cssText = 'position:fixed;z-index:2147483000;pointer-events:none;display:none;'
      + 'font:11px/16px "Noto Serif SC","Microsoft YaHei",serif;letter-spacing:0;white-space:nowrap;'
      + 'padding:1px 6px;border-radius:2px;background:rgba(0,0,0,.28);'
      + 'border:1px solid rgba(141,115,80,.38);'
      + 'color:#f3ead8;box-sizing:border-box;overflow:hidden';
    document.body.appendChild(hudEl);
    return hudEl;
  }

  /* ------------------------------------------------------------
   * 弹窗遮罩联动
   * 游戏开窗口时会铺一层 button.window-backdrop（z-index 100，rgba(10,8,6,.6)），
   * 整屏都跟着暗下去——但我们那块浮标 z-index 是 2147483000，压根不吃这层遮罩，
   * 结果旁边「金丹初期·四层」「百艺 555」都灰了，就它一枝独秀地亮着，一眼假。
   * 解法不是调低 z-index（会被游戏自己的 UI 盖住），而是给它补一层同色同透明度的
   * 遮罩：叠加结果 = 原来被 backdrop 盖住的样子，连色偏都对得上。
   * ------------------------------------------------------------ */
  let dimStyleAdded = false, dimOn = false, dimColor = '';
  function syncHudDim() {
    if (!hudEl || !hudEl.isConnected) return;
    if (!dimStyleAdded) {
      const st = document.createElement('style');
      st.textContent = '#__xl_cult_hud.xl-dim::after{content:"";position:absolute;inset:-1px;'
        + 'border-radius:inherit;background:var(--xl-dim,rgba(10,8,6,.6));pointer-events:none}';
      (document.head || document.documentElement).appendChild(st);
      dimStyleAdded = true;
    }
    const bd = document.querySelector('button.window-backdrop');
    let on = false;
    if (bd && bd.isConnected) {
      const cs = getComputedStyle(bd);
      on = cs.display !== 'none' && cs.visibility !== 'hidden' && bd.getBoundingClientRect().width > 8;
      if (on && cs.backgroundColor !== dimColor) {
        dimColor = cs.backgroundColor;
        hudEl.style.setProperty('--xl-dim', dimColor);
      }
    }
    if (on !== dimOn) {
      dimOn = on;
      hudEl.classList.toggle('xl-dim', on);
    }
  }

  /* ------------------------------------------------------------
   * 还没进世界就别露脸
   * 登录页 /「正在进入修仙世界…」/ 被顶号 / 断线重连时，游戏会盖一层
   * section.entry-loading（z-index 1000，全屏）。那时候整个画面就一张深色卡片，
   * 我们却还在角落挂着浮标和面板，比在游戏里还显眼。所以这层一出现就把自己全收掉。
   * 实测：游戏中这层根本不存在，只有异常态才有 → 判定干净，不会误伤。
   * ------------------------------------------------------------ */
  const WORLD = { on: false, miss: 0 };
  function bootScreenOn() {
    const el = document.querySelector('section.entry-loading');
    if (!el) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity < 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width > 120 && r.height > 120;
  }
  function applyWorldVis() {
    const on = WORLD.on;
    if (UI.root) UI.root.style.display = on ? '' : 'none';
    /* display 是 SKY.open/close 自己管的，这里只用 visibility，免得抢状态 */
    if (SKY.root) SKY.root.style.visibility = on ? '' : 'hidden';
    if (skyPillEl) skyPillEl.style.visibility = on ? '' : 'hidden';
    if (artsHost) artsHost.style.visibility = on ? '' : 'hidden';
    if (caveHost) caveHost.style.visibility = on ? '' : 'hidden';
    if (!on && hudEl) hudEl.style.display = 'none';
    if (!on && abodeEl) abodeEl.style.display = 'none';
    if (!on && actEl) actEl.style.display = 'none';
  }
  function syncWorld() {
    if (bootScreenOn() || !S.game) {          /* 没存档 = 还没进世界（登录页 / 连接中） */
      if (++WORLD.miss >= 2) WORLD.on = false;   /* 连中两次才认，过场闪一下不当真 */
    } else {
      WORLD.miss = 0;
      WORLD.on = true;
    }
    applyWorldVis();
  }
  function updateCultHud() {
    const el = ensureHudEl();
    syncHudDim();                       /* 弹窗遮罩一变就跟着变，别等下一次定位 */
    if (!WORLD.on) { el.style.display = 'none'; return; }
    if (!S.game) { el.style.display = 'none'; return; }
    /* 目标空位：plaque-meta 里 realm-seal 右沿 → plaque-arts 左沿 */
    const meta = document.querySelector('.plaque-meta');
    const seal = meta && meta.querySelector('.realm-seal');
    if (!meta || !seal) { el.style.display = 'none'; return; }
    const arts = meta.querySelector('.plaque-arts');
    const mr = meta.getBoundingClientRect(), sr = seal.getBoundingClientRect();
    if (!mr.width || !sr.width) { el.style.display = 'none'; return; }
    const rs = realmState(S.game);
    if (!rs || rs.required == null) { el.style.display = 'none'; return; }
    const med = meditTheory(S.game);
    const rate = (med && med.perHour) || hudCultRate()
      || (ledgerRate(S.game) || {}).perHour || (cultRate(S.game) || {}).perHour;
    const pct = Math.min(1, rs.cultivation / rs.required);
    const eta = rate > 0 ? (rs.toStage || 0) / rate * 3600000 : null;
    const P = (pct * 100).toFixed(1);
    /* 空位宽度随窗口/分辨率变，备三档文案从长到短试，装不下就换短的 */
    const right = (arts ? arts.getBoundingClientRect().left : mr.right) - 5;
    const avail = Math.floor(right - (sr.right + 5));
    if (avail < 44) { el.style.display = 'none'; return; }
    el.style.maxWidth = avail + 'px';
    /* 空位宽度随窗口/分辨率变，备三档文案从长到短试，装不下就换短的。
       配色跟游戏一致：说明字压暗（#a89880）、数值提亮（#f3ead8），融合进原生那块 */
    const dim = s => `<i style="font-style:normal;color:#a89880">${s}</i>`;
    const hi = s => `<b style="font-weight:600;color:#f3ead8">${s}</b>`;
    const dot = '<i style="font-style:normal;color:#6b5d49">·</i>';
    const shown = rs.atStageCap ? '' : (eta != null ? '圆满 ' : '');
    const value = rs.atStageCap ? '可晋阶' : (eta != null ? dur(eta) : '速率未知');
    const forms = [
      dim('本层 ') + hi(P + '%') + ' ' + dot + ' ' + dim(shown) + hi(value),
      hi(P + '%') + ' ' + dot + ' ' + dim(shown) + hi(value),
      hi(P + '%') + ' ' + dot + ' ' + hi(value),
    ];
    el.style.display = 'block';
    for (const f of forms) {
      el.innerHTML = f;
      if (el.scrollWidth <= avail) break;
    }
    const h = el.offsetHeight;
    const left = Math.round(sr.right + 5);
    const top = Math.round(mr.top + (mr.height - h) / 2);
    el.style.left = Math.max(2, Math.min(window.innerWidth - el.offsetWidth - 4, left)) + 'px';
    el.style.top = Math.max(2, Math.min(window.innerHeight - h - 4, top)) + 'px';
    /* 被游戏弹窗整个盖住就藏起来：浮标 z-index 太高，否则会浮在坊市/仓库窗口上面 */
    const hb = el.getBoundingClientRect();
    for (const m of document.querySelectorAll('section.window-modal')) {
      const r = m.getBoundingClientRect();
      if (r.width < 40 || r.height < 40) continue;
      if (r.left < hb.right - 4 && r.right > hb.left + 4 && r.top < hb.bottom - 4 && r.bottom > hb.top + 4) {
        el.style.display = 'none';
        return;
      }
    }
  }

  /* ============================================================
   * 作业浮卡：贴在右侧图标栏左边，只在真干活的时候冒出来
   * 狩猎给击杀速率 / DPS / 承伤 / 战利品；
   * 百艺（采集·炼制·垂钓·采伐…）给产出次数 / 灵石 / 修为 / 战利品。
   * 停手就收，不留一块空壳在那儿碍眼。
   * ============================================================ */
  const SKILL_CN = {
    mining: '采矿', smithing: '锻造', woodcutting: '采伐', herbalism: '采药',
    fishing: '钓鱼', cooking: '烹饪', alchemy: '炼丹', talismans: '符箓', crafting: '制作',
  };
  let actEl = null, actCss = false, actBody = null;
  /* 用户自己摆过的位置 / 缩放：存 localStorage，之后每次进游戏都原样恢复。
     pinned = 用户动过，从此不再自动避让——你摆哪儿、放多大就是哪儿、多大。 */
  const ACT_KEY = 'xl_act_card';
  const ACT_S_MIN = 0.8, ACT_S_MAX = 1.9, ACT_W0 = 258;
  const clampS = v => Math.max(ACT_S_MIN, Math.min(ACT_S_MAX, v));
  const ACT = { l: null, t: null, s: 1, pinned: false, dragging: false };
  try {
    const o = JSON.parse(localStorage.getItem(ACT_KEY) || 'null');
    if (o && o.pinned && isFinite(+o.l) && isFinite(+o.t)) {
      ACT.l = +o.l; ACT.t = +o.t;
      /* 兼容早期只存宽度的版本：宽度换算成缩放系数 */
      ACT.s = isFinite(+o.s) && +o.s > 0 ? clampS(+o.s)
        : (isFinite(+o.w) && +o.w > 0 ? clampS(+o.w / ACT_W0) : 1);
      ACT.pinned = true;
    }
  } catch { }
  function saveAct() {
    try {
      localStorage.setItem(ACT_KEY, JSON.stringify({
        l: Math.round(ACT.l), t: Math.round(ACT.t), s: +ACT.s.toFixed(3), pinned: ACT.pinned,
      }));
    } catch { }
  }
  function applyActScale() {
    if (actEl) actEl.style.setProperty('--xl-act-s', String(ACT.s));
  }

  function ensureActEl() {
    if (actEl && actEl.isConnected) {
      /* React 可能晚一步才把 .game 渲染出来；父节点不对就迁移一次，
         别让卡片永远钉在 body 上——那层压不住游戏窗口。 */
      const gr = document.querySelector('.game');
      if (gr && actEl.parentElement !== gr) gr.appendChild(actEl);
      return actEl;
    }
    if (!actCss) {
      const st = document.createElement('style');
      st.textContent = `
        /* 所有尺寸都乘一个缩放系数：拉右下角把手时整张卡连字一起放大/缩小，
           而不是只把框拉宽、字还是那么大 */
        #__xl_act_card{--xl-act-s:1;cursor:move;
          width:calc(${ACT_W0}px * var(--xl-act-s));
          padding:calc(8px * var(--xl-act-s)) calc(10px * var(--xl-act-s)) calc(9px * var(--xl-act-s));
          font-family:"Noto Serif SC","Microsoft YaHei",serif;
          font-size:calc(12.5px * var(--xl-act-s));line-height:calc(18px * var(--xl-act-s))}
        #__xl_act_card .t{display:flex;align-items:baseline;gap:calc(7px * var(--xl-act-s));margin-bottom:calc(6px * var(--xl-act-s))}
        #__xl_act_card .t b{font-size:calc(13.5px * var(--xl-act-s));color:#f2e3b4;font-weight:600;letter-spacing:.5px}
        #__xl_act_card .t i{font-style:normal;color:#cbb994;font-size:calc(11.5px * var(--xl-act-s));margin-left:auto;white-space:nowrap}
        #__xl_act_card .r{display:flex;align-items:baseline;gap:calc(10px * var(--xl-act-s));justify-content:space-between}
        #__xl_act_card .r .k{color:#b9a888;flex:none}
        #__xl_act_card .r .v{color:#f6efe2;font-family:Consolas,"Courier New",monospace;text-align:right;white-space:nowrap}
        #__xl_act_card .r .v.up{color:#f0d999}
        #__xl_act_card .r .v small{color:#c2b295;font-size:calc(11px * var(--xl-act-s));font-family:inherit}
        #__xl_act_card .hr{height:1px;background:rgba(160,132,92,.35);margin:calc(6px * var(--xl-act-s)) 0}
        #__xl_act_card .m{color:#c2b295;font-size:calc(11.5px * var(--xl-act-s));line-height:calc(16px * var(--xl-act-s));margin-top:calc(3px * var(--xl-act-s));white-space:normal}
        /* 右下角把手：两条斜线，不抢眼但看得到；跟着缩放一起变大 */
        #__xl_act_card .grip{position:absolute;right:0;bottom:0;
          width:calc(15px * var(--xl-act-s));height:calc(15px * var(--xl-act-s));cursor:nwse-resize;
          opacity:.55;background:
            linear-gradient(135deg,transparent 0 46%,#b9a888 46% 52%,transparent 52%),
            linear-gradient(135deg,transparent 0 68%,#b9a888 68% 74%,transparent 74%)}
        #__xl_act_card:hover .grip{opacity:.95}
      `;
      (document.head || document.documentElement).appendChild(st);
      actCss = true;
    }
    actEl = document.createElement('div');
    actEl.id = '__xl_act_card';
    actEl.title = '拖动移动 · 右下角拉伸（整卡连字一起放大/缩小）· 双击恢复自动排位';
    /* 尺寸全交给 CSS 里的 calc(var(--xl-act-s))，这里别写死 width/font，否则缩放不生效 */
    /* 挂在 .game 里、z-index 90：低于游戏窗口遮罩(100)/窗口本体(101)/离线报告(200)/图标栏(120)，
       高于地图与储物袋(20)。这样打开炼器台、坊市这类窗口时，卡片自然被压在下面，
       不会浮在窗口上面挡内容；平时又照常可见。挂 body 是无效的——.game 是 fixed 层叠上下文，
       外面再低的 z-index 也压不住它。 */
    actEl.style.cssText = 'position:fixed;z-index:90;pointer-events:auto;display:none;'
      + 'box-sizing:border-box;background:rgba(20,16,12,.94);border:1px solid rgba(160,132,92,.55);'
      + 'border-radius:2px;color:#efe6d5;'
      + 'box-shadow:0 8px 24px #000a,inset 0 1px 0 #ffffff10;user-select:none;';
    actBody = document.createElement('div');
    actEl.appendChild(actBody);
    const grip = document.createElement('div');
    grip.className = 'grip';
    actEl.appendChild(grip);
    applyActScale();
    bindActDrag(grip);
    /* 挂进 .game：窗口遮罩(100)/窗口(101)/图标栏(120) 都在这一层里。
       挂 body 的话外面再低的 z-index 也跨不过 .game 这层 fixed 上下文，
       卡片会浮在窗口上面挡内容。 */
    (document.querySelector('.game') || document.body).appendChild(actEl);
    return actEl;
  }

  /* 拖动 + 整体缩放：pointer 事件配 setPointerCapture，鼠标甩出卡片也不会丢 */
  function bindActDrag(grip) {
    let mode = null, moved = false, sx = 0, sy = 0, ol = 0, ot = 0, s0 = 1;
    /* 按当前真实尺寸（含缩放）把左上角夹在屏幕内 */
    const clampPos = () => {
      const w = actEl.offsetWidth, h = actEl.offsetHeight;
      ACT.l = Math.max(4, Math.min(window.innerWidth - w - 4, ACT.l));
      ACT.t = Math.max(4, Math.min(window.innerHeight - h - 4, ACT.t));
    };
    actEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      mode = (e.target === grip) ? 'size' : 'move';
      const r = actEl.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; ol = r.left; ot = r.top; s0 = ACT.s;
      moved = false;                    /* 只是点一下不算调整，别把自动排位给锁死 */
      ACT.dragging = true;
      try { actEl.setPointerCapture(e.pointerId); } catch { }
      e.preventDefault();
      e.stopPropagation();
    }, true);
    actEl.addEventListener('pointermove', (e) => {
      if (!mode) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;   /* 手抖/单击：忽略 */
      moved = true;
      if (mode === 'move') {
        ACT.l = ol + dx; ACT.t = ot + dy;
      } else {
        /* 右下角往右下拖 = 放大，往左上拖 = 缩小；整卡连字一起变 */
        ACT.s = clampS(s0 + (dx + dy) / 360);
        applyActScale();
        ACT.l = ol; ACT.t = ot;        /* 左上角钉住，缩放时不跑位 */
      }
      clampPos();
      actEl.style.left = Math.round(ACT.l) + 'px';
      actEl.style.top = Math.round(ACT.t) + 'px';
      ACT.pinned = true;
      e.preventDefault();
      e.stopPropagation();
    }, true);
    const end = (e) => {
      if (!mode) return;
      mode = null; ACT.dragging = false;
      if (moved) {                     /* 真动过才定稿，单击一律不管 */
        clampPos();
        saveAct();
      }
      try { actEl.releasePointerCapture(e.pointerId); } catch { }
    };
    actEl.addEventListener('pointerup', end, true);
    actEl.addEventListener('pointercancel', end, true);
    /* 双击回到自动排位（并把自定义样式清掉） */
    actEl.addEventListener('dblclick', (e) => {
      ACT.pinned = false; ACT.l = ACT.t = null; ACT.s = 1; ACT.dragging = false;
      applyActScale();
      try { localStorage.removeItem(ACT_KEY); } catch { }
      e.stopPropagation();
    }, true);
    /* 卡上的点击别再传给游戏（不然顺手就把天时窗关掉了） */
    actEl.addEventListener('click', (e) => e.stopPropagation(), true);
  }

  /* 这一格要显示什么——没有在做的活就返回 null，直接收起来 */
  function actInfo() {
    const g = S.game, C = S.content;
    if (!g || !WORLD.on) return null;
    const cur = g.activityCurrent;
    if (!cur || !cur.workId) return null;
    const w = C && C.byId ? C.byId.get(cur.workId) : null;
    const hunt = /^hunt_/.test(cur.workId);
    const hrs = (cur.workedMs || 0) / 3600000;
    const title = w ? w.name : zhName(cur.workId);
    const kind = hunt ? '狩猎中' : ((SKILL_CN[w && w.skill] || '作业') + '中');
    const rep = hunt ? (g.huntReport || null) : null;
    const repOk = !!(rep && rep.workId === cur.workId);
    const items = Object.entries(cur.items || {});
    const qty = items.reduce((a, [, q]) => a + q, 0);
    const val = items.reduce((a, [id, q]) => {
      const sv = sellValue(id);
      return a + q * (sv.est != null ? sv.est : (sv.best != null ? sv.best : (npcPrice(id) || 0)));
    }, 0);
    /* 两条变现口径分开算：全卖给 NPC，或全挂坊市（近期成交中位价、已扣税）。
       坊市那条没可靠样本就记 0，卡片上显示「—」，不拿 NPC 价硬凑。 */
    const valNpc = items.reduce((a, [id, q]) => a + q * (npcPrice(id) || 0), 0);
    const valMkt = items.reduce((a, [id, q]) => {
      const sv = sellValue(id);
      return a + q * (sv.reliable && sv.median ? sv.median * (1 - TAX) : 0);
    }, 0);
    const top = items.map(([id, q]) => {
      const sv = sellValue(id);
      const unit = sv.est != null ? sv.est : (sv.best != null ? sv.best : (npcPrice(id) || 0));
      return { id, q, v: unit * q };
    }).sort((a, b) => b.v - a.v).slice(0, 4);
    const dmg = repOk && rep.dealt ? Object.values(rep.dealt).reduce((a, b) => a + b, 0) : null;
    /* 本次作业开始之后用过几次传送 / 遁行符（自己数的，页面刷新后从零开始） */
    const fromAt = cur.fromAt || 0;
    const tpN = countSince(COMMUTE.tp, fromAt);
    const talN = countSince(COMMUTE.tal, fromAt);
    const xp = cur.xp || {};
    const xpList = Object.entries(xp).filter(([, v]) => v > 0);
    return {
      kind, title, hrs, hunt,
      kills: repOk ? (rep.kills || 0) : (cur.cycles || 0),
      kph: repOk && hrs > 0 ? (rep.kills || 0) / hrs : null,
      dps: dmg && rep.fightMs ? dmg / (rep.fightMs / 1000) : null,
      taken: repOk ? rep.taken : null,
      stones: cur.stones || 0,
      cult: cur.cultivation || 0,
      xpList, xpSum: xpList.reduce((a, [, v]) => a + v, 0),
      tpN, talN,
      nItems: items.length, qty, val, valNpc, valMkt, top,
    };
  }

  /* 游戏模态窗口是否打开：只认带全屏遮罩的（炼器台 / 坊市 / 天时 / 仓库…）。
     常驻的储物袋 dock 不带遮罩，不算——那个仍走自动避让，别把卡片钉死在它脸上。 */
  function actModalOpen() {
    const bd = document.querySelector('button.window-backdrop');
    if (!bd || !bd.isConnected) return false;
    const cs = getComputedStyle(bd);
    if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity < 0.05) return false;
    return bd.getBoundingClientRect().width > 8;
  }

  function updateActCard() {
    const el = ensureActEl();
    const x = actInfo();
    if (!x) { el.style.display = 'none'; el.dataset.why = 'no-activity'; return; }
    const per = (v, d) => (x.hrs > 0.005 ? '<small> ' + nf(v / x.hrs, d == null ? 0 : d) + '/时</small>' : '');
    const R = (k, v) => `<div class="r"><span class="k">${k}</span><span class="v">${v}</span></div>`;
    let body = '';
    if (x.hunt) {
      body += R('击杀', nf(x.kills) + ' 只');
      body += R('速度', (x.kph != null ? nf(x.kph, 1) + ' <small>只/时</small>' : '—'));
      body += R('DPS', x.dps ? nf(x.dps, 0) : '—');
      if (x.taken) body += R('承伤', nf(x.taken, 0));
    } else {
      body += R('产出', nf(x.kills) + ' 次');
    }
    body += '<div class="hr"></div>';
    if (x.stones > 0) body += `<div class="r"><span class="k">灵石</span><span class="v up">+${gold(x.stones)}${per(x.stones)}</span></div>`;
    if (x.cult > 0) body += `<div class="r"><span class="k">修为</span><span class="v">+${nf(x.cult, 2)}${per(x.cult, 1)}</span></div>`;
    if (x.xpSum > 0) {
      body += `<div class="r"><span class="k">经验</span><span class="v">+${nf(x.xpSum)}${per(x.xpSum)}</span></div>`;
      if (x.xpList.length > 1) {
        body += `<div class="m">${x.xpList.map(([k, v]) => (ELEM_CN[k] || SKILL_CN[k] || zhName(k)) + ' ' + nf(v)).join('　')}</div>`;
      }
    }
    if (x.tpN || x.talN) {
      const perH = x.hrs > 0.1 && x.tpN ? `<small> ${nf(x.tpN / x.hrs, 1)}/时</small>` : '';
      body += R('跑图', (x.tpN ? '传送 ' + x.tpN + ' 次' + perH : '')
        + (x.tpN && x.talN ? ' · ' : '') + (x.talN ? '符 ' + x.talN + ' 张' : ''));
    }
    if (x.nItems) {
      /* 狩猎才叫「战利品」；采集 / 制作 / 炼丹 / 钓鱼这些是「产量」。
         每小时产量只在「产量」这一行给一次 —— 物品行再重复一遍就是刷屏。 */
      const rate = (v) => {
        if (!(x.hrs > 0.005)) return '';
        const r = v / x.hrs;
        return '<small> ' + nf(r, r < 10 ? 2 : r < 100 ? 1 : 0) + '/时</small>';
      };
      body += R(x.hunt ? '战利品' : '产量', x.nItems + ' 种 · ' + nf(x.qty) + ' 件' + rate(x.qty));
      if (x.top.length) {
        /* 按价值列前 4 种（以前只列 2 种，鱼苗/鱼这种大件一多就看不到别的）；
           还有没列出来的就补一句「…另 N 种」，免得以为就这几样。 */
        const more = x.nItems - x.top.length;
        body += `<div class="m">${x.top.map(r => esc(zhName(r.id)) + ' ×' + nf(r.q)).join('　')}`
          + (more > 0 ? `<span style="color:#8b7f6a"> …另 ${more} 种</span>` : '') + '</div>';
      }
      if (x.hunt) {
        body += R('估值', gold(x.val)
          + (x.hrs > 0.005 ? `<small> ${gold(x.val / x.hrs)}/时</small>` : ''));
      } else {
        /* 卖商人和挂坊市是两条完全不同的收入线，分开给「本轮总额 + 每小时」；
           坊市按近期成交中位价扣掉 3% 税，没有可靠样本就显示「—」而不是硬凑。 */
        const perH = (v) => (x.hrs > 0.005 && v > 0 ? `<small> ${gold(v / x.hrs)}/时</small>` : '');
        const t1 = x.top[0];
        const sv = t1 ? sellValue(t1.id) : null;
        const npcU = sv && sv.npc != null ? nf(sv.npc) : '—';
        const mktU = sv && sv.reliable && sv.median ? nf(Math.round(sv.median * (1 - TAX)))
          : (sv && sv.median ? '样本少' : '无成交');
        body += `<div class="r" title="只算商人回收价；单价 ${npcU}/件">`
          + `<span class="k">估值 NPC</span><span class="v">`
          + (x.valNpc > 0 ? gold(x.valNpc) : '—') + perH(x.valNpc) + '</span></div>';
        body += `<div class="r" title="按坊市近期成交中位价、已扣 3% 税；单价 ${mktU}/件">`
          + `<span class="k">估值 坊市</span><span class="v">`
          + (x.valMkt > 0 ? gold(x.valMkt) : '—') + perH(x.valMkt) + '</span></div>';
      }
    }
    if (!x.stones && !x.cult && !x.xpSum && !x.nItems) {
      body += '<div class="m">刚起步，转完一圈这里才有数</div>';
    }
    const html = `<div class="t"><b>${esc(x.kind)}</b><i>${esc(x.title)} · ${dur((x.hrs || 0) * 3600000)}</i></div>${body}`;
    if (actBody && actBody.innerHTML !== html) actBody.innerHTML = html;
    el.style.display = 'block';

    /* 用户自己拖过/拉过：位置与缩放原样照办，不参与自动排位，也不会被藏起来 */
    if (ACT.pinned) {
      applyActScale();
      if (!ACT.dragging) {
        const w0 = el.offsetWidth, h0 = el.offsetHeight;
        const l = Math.max(4, Math.min(window.innerWidth - w0 - 4, ACT.l));
        const t = Math.max(4, Math.min(window.innerHeight - h0 - 4, ACT.t));
        el.style.left = Math.round(l) + 'px';
        el.style.top = Math.round(t) + 'px';
      }
      el.dataset.why = 'pinned';
      return;
    }

    /* 位置：先算几个候选点，挑第一个「不被游戏窗口压住」的。
       以前是「压住就整个隐藏」——结果储物袋那种常驻窗口一开，卡片直接消失，
       用户看到的就是"啥都没有"。现在改成躲，躲不开才藏。 */
    const dock = document.querySelector('nav.panel.dock') || document.querySelector('.dock');
    const dr = dock ? dock.getBoundingClientRect() : null;
    const strip = document.querySelector('.dev-notice-strip');
    const sr = strip ? strip.getBoundingClientRect() : null;
    const h = el.offsetHeight, W = el.offsetWidth || 258;
    const dockTop = dr && dr.height > 100 ? dr.top : window.innerHeight - 160;
    const dockLeft = dr && dr.width ? dr.left : window.innerWidth - 72;
    const dockRight = dr && dr.width ? dr.right : window.innerWidth - 12;
    const freeTop = sr && sr.height > 4 ? sr.bottom + 8 : 56;

    /* 挡路的窗口 */
    const obs = [];
    for (const m of document.querySelectorAll('section.panel.window, section.offline-report')) {
      if (m.classList.contains('dock')) continue;
      const r = m.getBoundingClientRect();
      if (r.width < 40 || r.height < 40) continue;
      obs.push(r);
    }
    const hits = (l, t) => obs.some(r =>
      r.left < l + W - 2 && r.right > l + 2 && r.top < t + h - 2 && r.bottom > t + 2);

    const cand = [
      [dockRight - W, freeTop],                 /* 右上角空地（提示条下面、图标栏上面） */
      [dockLeft - W - 8, dockTop],              /* 图标栏左边 */
      [dockLeft - W - 8, freeTop],              /* 图标栏左边顶端 */
    ];
    /* 还挡着就顺着挡路窗口一路往左让，最多让 6 次 */
    let pushL = Math.min(...obs.map(r => r.left), dockLeft) - W - 8;
    for (let i = 0; i < 6 && pushL > 8; i++, pushL -= 60) cand.push([pushL, dockTop]);
    cand.push([14, window.innerHeight - h - 14]);   /* 兜底：左下角 */

    /* 打开炼器台 / 坊市 / 天时这类带全屏遮罩的窗口时：卡片原地别动，
       不自动躲、也不 display:none 消失——靠 .game 层里更高的 z-index
       （遮罩 100 / 窗口 101 / 图标栏 120）把它压在下面，跟旁边一起变暗。
       用户要的是「在下面」，不是人间蒸发、也不是满屏乱跑。 */
    if (actModalOpen()) {
      if (!el.style.left) {   /* 从没排过位：补个默认坐标，别停在左上角 */
        el.style.left = Math.round(Math.max(6, Math.min(window.innerWidth - W - 6, cand[0][0]))) + 'px';
        el.style.top = Math.round(Math.max(6, Math.min(window.innerHeight - h - 6, cand[0][1]))) + 'px';
      }
      el.dataset.why = 'under-window';
      return;
    }

    let left = null, top = null;
    for (const [cl, ct] of cand) {
      const l = Math.max(6, Math.min(window.innerWidth - W - 6, cl));
      const t = Math.max(6, Math.min(window.innerHeight - h - 6, ct));
      if (!hits(l, t)) { left = l; top = t; break; }
    }
    if (left == null) {                              /* 全试过了都挡着，就别硬挤 */
      el.style.display = 'none';
      el.dataset.why = 'covered';
      return;
    }
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
    el.dataset.why = 'shown:' + Math.round(left) + ',' + Math.round(top);
  }

  function renderCult() {
    const g = S.game;
    if (!g) return `<div class="hint">尚未收到存档…进入游戏后会自动读取。</div>`;
    const rs = realmState(g);
    if (!rs) return `<div class="hint">未识别境界数据。</div>`;
    const rt = cultRate(g) || { perHour: null };
    const led = ledgerRate(g);
    const med = meditTheory(g);          // 吐纳：确定公式，不靠测
    /* 有在跑的活时，游戏状态栏那个「修为 +X/时」就是官方口径，直接拿来用 */
    const hud = (g.activityCurrent && g.activityCurrent.workId) ? hudCultRate() : null;
    /* 优先级：吐纳理论值（与游戏完全一致）> 游戏状态栏显示值 > 作业台账 > 观测回归 */
    const rate = (med && med.perHour) || hud || (led && led.perHour) || rt.perHour;
    const rateOk = rate != null && rate > 0;
    /* 实测与理论对不上时给个提示，超过 5% 才提 */
    const medDev = (med && rt.perHour != null && med.perHour > 0) ? (rt.perHour - med.perHour) / med.perHour : null;

    const toStage = rs.toStage != null ? rs.toStage : 0;
    const toCap = rs.toCap;
    const etaStage = rateOk ? toStage / rate * 3600000 : null;
    const etaCap = rateOk ? toCap / rate * 3600000 : null;

    /* 进度条与「修为 X / Y」都只看本层：游戏里 cultivation 是层内进度，升层即归零 */
    const stageProg = rs.required ? Math.min(1, rs.cultivation / rs.required) : 0;
    const stageLabel = `${esc(rs.name)}${STAGE_CN[rs.stage - 1] || rs.stage}层`;
    const pill = g.pillAllowance && g.pillAllowance.halfUnits != null ? Math.floor(g.pillAllowance.halfUnits / 2) : null;

    return `
    <div class="card">
      <h4>当前境界</h4>
      <div class="flex" style="align-items:flex-end;gap:10px">
        <div class="big">${esc(rs.name)} ${STAGE_CN[rs.stage - 1] || rs.stage}<span style="font-size:13px;color:#8fa3bd">层</span></div>
        <div class="grow"></div>
        <div class="mini">本境界共 ${rs.stages} 层</div>
      </div>
      <div class="bar"><i style="width:${(stageProg * 100).toFixed(1)}%"></i></div>
      <div class="flex" style="align-items:baseline;gap:8px;margin-top:2px">
        <div class="mono" style="font-size:19px;color:#7fd6a5;font-weight:600">${(stageProg * 100).toFixed(1)}%</div>
        <div class="mini">本层进度</div>
        <div class="grow"></div>
        <div class="mono mini">${nf(rs.cultivation, 1)} / ${rs.required != null ? nf(rs.required) : '—'}</div>
      </div>
      <div class="row"><span class="k">${stageLabel}圆满还需</span><span class="v mono" style="color:#f0d999">${rs.atStageCap
        ? '<span class="tag t-good">已可晋阶</span>'
        : nf(toStage, 0) + ' 修为'}</span></div>
    </div>

    <div class="card">
      <h4>${stageLabel}圆满 · 预计</h4>
      ${rateOk ? `
        <div class="row"><span class="k">→ ${stageLabel}圆满</span><span class="v mono" style="color:#f0d999;font-weight:600;font-size:14px">${dur(etaStage)}</span></div>
        <div class="row"><span class="k">修为速率</span><span class="v mono" style="color:#f0d999">${nf(rate, 2)} /时</span></div>
        <div class="row"><span class="k">口径</span><span class="v mini">${med ? '吐纳公式值 · 与游戏一致'
          : hud ? '游戏状态栏显示值（含当前加成）'
            : led ? '当前作业台账 · 含跑图/存仓'
              : rt.scope === 'session' ? '当前行为实测 · 已剔突增' : '历史观测 · 已剔突增'}</span></div>
        ${med ? `<div class="row"><span class="k">功法</span><span class="v mini">${esc(med.techName)} · ${med.gradeName}第 ${med.layer} / ${med.maxLayer} 层</span></div>
        <div class="row"><span class="k">公式</span><span class="v mono mini">${nf(med.base, 2)} × (1 + ${med.layer - 1} × 5%) = ${nf(med.perHour, 2)}</span></div>` : ''}
        ${med && medDev != null && Math.abs(medDev) > 0.05 ? `<div class="row"><span class="k">实测偏差</span><span class="v"><span class="tag t-warn">${pct(medDev, 1)}</span></span></div>` : ''}
        ${!med && rt.fresh ? '<div class="row"><span class="k">样本</span><span class="v"><span class="tag t-warn">刚切换行为，样本少</span></span></div>' : ''}
        ${!med && hud && led ? `<div class="row"><span class="k">台账对照</span><span class="v mono mini">${nf(led.perHour, 2)} /时 <span class="tag t-mute">本段 ${dur(led.workedH * 3600000)}</span></span></div>` : ''}
        ${!med && led ? `
        <div class="row"><span class="k">本段作业</span><span class="v mono mini">${esc(led.name)} · ${dur(led.workedH * 3600000)} · ${nf(led.cycles)} 循环</span></div>
        ${led.netPerHour != null ? `<div class="row"><span class="k">仅作业·扣跑图</span><span class="v mono mini">${nf(led.netPerHour, 2)} /时 <span class="tag t-mute">${led.travelPct >= 0.03 ? '跑图占 ' + pct(led.travelPct, 0) : '路程已含在循环里'}</span></span></div>` : ''}
        ` : ''}
        ${!med && !led ? `
        <div class="row"><span class="k">样本</span><span class="v mono mini">${rt.label || '—'} · ${rt.points} 点</span></div>
        ${rt.spikes ? `<div class="row"><span class="k">已剔除突增</span><span class="v mono mini" style="color:#7fd6a5">${rt.spikes} 次 · 共 ${nf(rt.spikeSum, 0)} 修为</span></div>` : ''}
        ` : ''}
        ${med && rt.perHour != null ? `<div class="row"><span class="k">实测对照</span><span class="v mono mini">${nf(rt.perHour, 2)} /时 · ${rt.points} 点</span></div>` : ''}
        <div class="hint" style="margin-top:6px">
          ${med ? '吐纳是固定公式，这里直接按游戏同一套算法算，不再用采样均值，所以数字能和游戏对上；<br>丹药、护法、首领这些一次性收益本来就不在这条公式里。'
            : '丹药、渡劫护法、首领结算这类「一下涨一大截」的收益已排除，只算当前行为自己产出的那一份；<br>换作业后按新作业重新采样。'}
          再往上到${esc(rs.name)}${STAGE_CN[rs.stages - 1] || rs.stages}层圆满，还需 ${nf(toCap, 0)} 修为，约 ${dur(etaCap)}。
        </div>
      ` : `
        <div class="warnbox">还没有足够的观测点，无法给速率。<br>
          这个游戏的修为只有在<b>角色有动作</b>（打坐、采集、狩猎、炼丹）时才会结算并下发，纯挂机不产生数据。
          挂上一份工作、或者吐纳几分钟，这里就会自动出数。</div>
        <div class="row"><span class="k">已积累观测点</span><span class="v mono">${rt.points || 0} 个${rt.spanMs ? ' · 跨度 ' + dur(rt.spanMs) : ''}</span></div>
        ${(() => {
          const logs = workLogs(g).filter(l => l.cultPerH > 0 && l.hours > 0.1);
          if (!logs.length) return '';
          const w = logs.reduce((a, b) => a + b.hours, 0);
          const c = logs.reduce((a, b) => a + b.cultPerH * b.hours, 0) / w;
          const eta = c > 0 ? toStage / c * 3600000 : null;
          return `<div class="row"><span class="k">历史作业均值</span><span class="v mono">${nf(c, 2)} /时</span></div>
          <div class="row"><span class="k">若只靠作业</span><span class="v mono">${eta ? dur(eta) + '（本层）' : '—'}</span></div>
          <div class="hint" style="margin-top:4px">这来自历史作业台账（含跑图与存仓），不含丹药与护法。
          吐纳几分钟后回来看，这里会切到实时速率。</div>`;
        })()}
        <div class="row"><span class="k">${stageLabel}圆满还需</span><span class="v mono" style="color:#f0d999">${nf(toStage, 0)} 修为</span></div>
      `}
    </div>

    ${rateOk ? (() => {
      const arr = REALM_XP[rs.id] || [];
      const list = [];
      let acc = rs.cultivation, tAcc = 0;
      for (let i = rs.stage - 1; i < arr.length; i++) {
        const gap = Math.max(0, arr[i] - acc);
        const t = gap / rate * 3600000;
        tAcc += t;
        list.push({ label: (STAGE_CN[i] || (i + 1)) + '层' + (i === rs.stage - 1 ? '（当前）' : ''), t });
        acc = 0;
      }
      return `<div class="card">
      <h4 data-act="layer" class="fold${UI.layerOpen ? ' on' : ''}"
          title="${UI.layerOpen ? '收起' : '展开看每一层分别要多久'}">
        <span>逐层倒计时（参考）</span>
        <span class="mono mini" style="font-weight:400">共 ${dur(tAcc)}<span class="caret">${UI.layerOpen ? '▾' : '▸'}</span></span>
      </h4>
      ${UI.layerOpen ? list.map(x => `<div class="row"><span class="k">${x.label}</span>
          <span class="v mono">${dur(x.t)}</span></div>`).join('')
          + `<div class="hint" style="margin-top:5px">按上面这个速率一路数到${esc(rs.name)}${STAGE_CN[rs.stages - 1] || rs.stages}层。层级越往后门槛越高，别当成短期目标。</div>`
          : ''}
    </div>`;
    })() : ''}

    <div class="card">
      <h4>今日配额</h4>
      <div class="row"><span class="k">修为丹余量</span><span class="v mono">${pill != null ? nf(pill) + ' 份' : '—'}</span></div>
      <div class="row"><span class="k">灵石</span><span class="v mono">${gold((g.currency || {}).spiritStones)}</span></div>
      <div class="row"><span class="k">灵石速率（实测）</span><span class="v mono">${R.stones != null ? gold(R.stones) + ' /时' : '采样中…'}</span></div>
      <div class="row"><span class="k">吐纳功法</span><span class="v">${esc(zhName(g.techniques && g.techniques.active) || '—')}</span></div>
    </div>`;
  }

  /* ---------- 物品品质（与游戏 ux 表一致：名称 + 颜色） ---------- */
  const QUALITY = [
    { id: 'ordinary', name: '普通', color: '#b9b2a6' },
    { id: 'uncommon', name: '罕见', color: '#83b982' },
    { id: 'rare', name: '稀有', color: '#78afe0' },
    { id: 'epic', name: '史诗', color: '#c29be4' },
    { id: 'legendary', name: '传说', color: '#e0b96b' },
  ];
  /* 首领掉落自成一类：游戏里它们的品质确实标「普通」，但来源只有打首领，
     跟大宗材料放一起会把「普通」这档的行情搅浑，所以单列一档。 */
  const BOSS_Q = { id: 'boss', name: '首领', color: '#e0b96b' };
  const BUCKETS = QUALITY.concat([BOSS_Q]);
  const Q_MAP = {};
  for (const q of BUCKETS) Q_MAP[q.id] = q;

  /** itemId 的品质：物品表自带 quality 最准（同 id 的 _q_ 变体与基础 id 都带），其次看后缀 */
  function qualityOf(itemId) {
    const base = String(itemId).split('~')[0];
    const it = (S.content && S.content.items[base]) || (S.content && S.content.items[itemId]);
    if (it && it.quality && Q_MAP[it.quality]) return it.quality;
    const m = String(itemId).match(/_q_(ordinary|uncommon|rare|epic|legendary)$/);
    return m ? m[1] : 'ordinary';
  }
  function qColor(itemId) {
    const q = Q_MAP[qualityOf(itemId)];
    return q ? q.color : '#dfe6f2';
  }
  /** 带品质色的物品名（用于表格） */
  function itemCell(itemId) {
    const base = String(itemId).split('~')[0];
    const it = (S.content && S.content.items[base]) || (S.content && S.content.items[itemId]);
    return `<span style="color:${qColor(base)}">${esc((it && it.name) || zhName(base))}</span>`;
  }

  /* 首领特殊掉落判定：按基础 id 归类，品质变体(_q_xxx)自动归到同一个基础物品 */
  function isBossId(itemId) {
    const c = S.content;
    if (!c || !c.boss) return false;
    const it = c.items[itemId];
    return c.boss.has((it && it.baseId) || itemId);
  }

  /* 坊市筛选：默认全选，记在 localStorage */
  const MKT = { q: new Set(BUCKETS.map(q => q.id)), boss: false, sort: {}, cat: 'all', qtext: '' };
  /* 钓鱼页排序口径（收益 or 天时专属）。钓场/只看能钓那套筛选随鱼种总表一起撤掉了 */
  const FSH = { order: 'ev', open: false };
  try {
    const saved = JSON.parse(localStorage.getItem('xl_mkt_q') || 'null');
    if (Array.isArray(saved) && saved.length) {
      const keep = saved.filter(x => Q_MAP[x]);
      if (keep.length) {
        /* 老版本存的是 5 个品质、没有「首领」这一档：默认全选时补上，用户自己筛过就尊重原样 */
        if (keep.length === QUALITY.length && QUALITY.every(q => keep.includes(q.id))) keep.push('boss');
        MKT.q = new Set(keep);
      }
    }
  } catch { }
  try { MKT.boss = localStorage.getItem('xl_mkt_boss') === '1'; } catch { }
  try { MKT.cat = localStorage.getItem('xl_mkt_cat') || 'all'; } catch { }
  try { MKT.qtext = localStorage.getItem('xl_mkt_qtext') || ''; } catch { }
  try {
    const s = JSON.parse(localStorage.getItem('xl_mkt_sort') || 'null');
    if (s && typeof s === 'object') {
      for (const k of Object.keys(s)) {
        const v = s[k];
        if (v && typeof v.k === 'string') MKT.sort[k] = { k: v.k, d: v.d === 1 ? 1 : -1 };
      }
    }
  } catch { }
  function saveMktFilter() {
    try {
      localStorage.setItem('xl_mkt_q', JSON.stringify([...MKT.q]));
      localStorage.setItem('xl_mkt_boss', MKT.boss ? '1' : '0');
      localStorage.setItem('xl_mkt_sort', JSON.stringify(MKT.sort));
      localStorage.setItem('xl_mkt_cat', MKT.cat || 'all');
      localStorage.setItem('xl_mkt_qtext', MKT.qtext || '');
    } catch { }
  }

  /* ---------- 表头点击排序：点一次按该列降序，再点一次升序 ---------- */
  const SORT_DEF = { prem: { k: 'score', d: -1 }, hot: { k: 'trades', d: -1 }, boss: { k: 'bid', d: -1 }, fish: { k: 'st', d: 1 } };
  function sortOf(tid) {
    const s = MKT.sort[tid];
    return (s && s.k) ? s : SORT_DEF[tid];
  }
  function doSort(list, tid, cols) {
    const st = sortOf(tid), get = cols[st.k];
    if (!get) return list.slice();
    return list.slice().sort((a, b) => {
      const x = get(a), y = get(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1;          /* 没有值的永远沉底 */
      if (y == null) return -1;
      if (typeof x === 'string' || typeof y === 'string') return String(x).localeCompare(String(y), 'zh-CN') * st.d;
      return (x - y) * st.d;
    });
  }
  /** 可点表头：当前排序列带 ▼/▲ */
  function thCell(tid, k, label, tip) {
    const st = sortOf(tid), on = st.k === k;
    return `<th data-act="sort" data-t="${tid}" data-k="${k}" class="sortable${on ? ' on-sort' : ''}"`
      + `${tip ? ` title="${esc(tip)}　（点击排序）"` : ''}>${label}${on ? `<span class="caret">${st.d === -1 ? '▼' : '▲'}</span>` : ''}</th>`;
  }
  const nameKey = (id) => (S.content && S.content.items[id] && S.content.items[id].name) || zhName(id);

  /* 首领特殊掉落：单独一屏。这些物品商人不收、只在打首领时出，
     量少价高、成交慢，拿普通材料的溢价/流速口径去看会被误导。 */
  function renderBossMarket(enrich, srcbar) {
    const bossBase = (S.content && S.content.boss) ? [...S.content.boss] : [];
    const byBase = new Map();
    for (const e of enrich) {
      const it = S.content.items[e.r.itemId] || {};
      const b = it.baseId || e.r.itemId;
      if (!byBase.has(b)) byBase.set(b, []);
      byBase.get(b).push(e);
    }
    const rowsB = bossBase.map(b => {
      const it = S.content.items[b] || {};
      /* 同一基础物品可能同时有普通/品质变体挂单，取买一价最高的那条代表 */
      const list = (byBase.get(b) || []).slice().sort((x, y) => (y.bid || 0) - (x.bid || 0));
      return { base: b, name: it.name || zhName(b), cat: it.category || '', np: it.salePrice, list, e: list[0] || null };
    });
    const live = r => !!(r.e && (r.e.bid || r.e.ask || r.e.trades));
    /* 排序：默认买一价降序；没有报价的沉底（用 -1 而不是 null，避免和有价的混在一起） */
    const bossCols = {
      name: r => r.name,
      bid: r => (r.e && r.e.bid != null) ? r.e.bid : -1,
      ask: r => (r.e && r.e.ask != null) ? r.e.ask : -1,
      trades: r => (r.e && r.e.trades) ? r.e.trades : -1,
      bidQty: r => (r.e && r.e.bidQty) ? r.e.bidQty : -1,
    };
    const rowsBSorted = doSort(rowsB, 'boss', bossCols);

    const hold = rowsB.filter(live);
    const bestBid = hold.slice().sort((a, b) => (b.e.bid || 0) - (a.e.bid || 0))[0];
    const busiest = hold.slice().sort((a, b) => (b.e.trades || 0) - (a.e.trades || 0))[0];
    const widest = hold.filter(r => r.e.bid && r.e.ask)
      .map(r => ({ r, sp: (r.e.ask - r.e.bid) / r.e.ask })).sort((a, b) => b.sp - a.sp)[0];
    const noBid = rowsB.filter(r => r.e && !r.e.bid).map(r => r.name);
    const none = rowsB.filter(r => !r.e).map(r => r.name);

    const line = (k, v) => `<div class="row"><span class="k">${k}</span><span class="v">${v}</span></div>`;

    return `
    <div class="mini" style="margin-bottom:4px">报价 ${enrich.length} 条 · 更新于 ${new Date(S.marketAt).toLocaleTimeString('zh-CN')} · 税率 3% 已扣
      · 首领掉落 ${bossBase.length} 种，${hold.length} 种有挂单</div>
    ${srcbar}

    <div class="card">
      <h4>首领特殊掉落 · 坊市行情</h4>
      <table><thead><tr>
        ${thCell('boss', 'name', '物品', '名称颜色代表品质')}
        ${thCell('boss', 'bid', '买一价', '买盘最高出价，按它挂能立刻出手；已扣 3% 税。显示「无」= 现在没人收')}
        ${thCell('boss', 'ask', '卖一价', '当前最便宜的挂单价；已扣 3% 税。显示「无」= 现在没人卖')}
        ${thCell('boss', 'trades', '成交', '近期成交笔数，量少的物品这个数字长期是个位数')}
        ${thCell('boss', 'bidQty', '承接', '买盘挂着的件数，也就是你能一口气卖掉多少；绿字表示不足 3 件')}
      </tr></thead><tbody>
      ${rowsBSorted.map(r => {
      if (!r.e) return `<tr><td>${itemCell(r.base)}</td><td colspan="4" class="hint">坊市无人挂单</td></tr>`;
      const e = r.e;
      return `<tr><td>${itemCell(e.r.itemId)}</td>
        <td class="mono">${e.bidNet != null ? nf(e.bidNet) : '<span class="hint">无</span>'}</td>
        <td class="mono">${e.askNet != null ? nf(e.askNet) : '<span class="hint">无</span>'}</td>
        <td class="mono">${e.trades || 0}</td>
        <td class="mono ${e.bidQty < 3 ? 'down' : ''}">${nf(e.bidQty)}</td></tr>`;
    }).join('')}
      </tbody></table>
      <div class="hint" style="margin-top:5px">「买一价/卖一价」均已扣 3% 税。首领掉落 <b>商人不收</b>，坊市是唯一变现渠道；
      同一物品若挂了多个品质变体，这里取买一价最高的那条代表，完整变体见「全部物品」。</div>
    </div>

    <div class="card">
      <h4>出手参考</h4>
      ${bestBid ? line('最高买一', `${itemCell(bestBid.e.r.itemId)} <span class="mono">${nf(bestBid.e.bidNet)}</span>`) : ''}
      ${busiest ? line('最活跃', `${itemCell(busiest.e.r.itemId)} <span class="mono">${busiest.e.trades || 0} 笔</span>`) : ''}
      ${widest ? line('价差最大', `${itemCell(widest.r.e.r.itemId)} <span class="mono">买 ${nf(widest.r.e.bidNet)} / 卖 ${nf(widest.r.e.askNet)}（差 ${pct(widest.sp)}）</span>`) : ''}
      ${noBid.length ? line('没人收', `<span class="down">${noBid.map(esc).join('、')}</span>`) : ''}
      ${none.length ? line('无人挂', `<span class="hint">${none.map(esc).join('、')}</span>`) : ''}
      <div class="hint" style="margin-top:5px">首领令一/二/三档是消耗品（奖励次数用完自动顶一次），价高但成交慢；
      首领精魄用来锻造对应套装、+6 起强化每级吃一枚，属于长期硬需求，买盘一般比卖盘稳。</div>
      <div class="hint" style="margin-top:4px">合成账：五片首领碎片拓一枚一档令、十片二档、十五片三档 ——
      碎片单价 × 片数 低于成品买一价，就自己合更划算。</div>
    </div>`;
  }

  function renderMarket() {
    if (!S.marketFull) {
      return `<div class="warnbox">尚未获取行情。<br>点击标题栏 <b>⟳</b> 拉取全市场报价（只读查询，不影响游戏）。</div>
      <div class="hint">已获取 ${Object.keys(S.market).length} 条缓存报价。</div>`;
    }
    const rows = Object.values(S.market).filter(r => r && r.itemId);
    const enrich = rows.map(r => {
      const np = npcPrice(r.itemId);
      const bid = r.bid && r.bid.unitPrice || null;
      const ask = r.ask && r.ask.unitPrice || null;
      const bidNet = bid ? bid * (1 - TAX) : null;
      const askNet = ask ? ask * (1 - TAX) : null;
      const best = Math.max(bidNet || 0, np || 0);
      const spread = (ask && bid) ? (ask - bid) / ask : null;
      const trades = r.recent ? r.recent.trades : 0;
      const prev = r.previous ? r.previous.median : null;
      const med = r.recent ? r.recent.median : null;
      const trend = (med != null && prev != null && prev > 0) ? (med - prev) / prev : null;
      const vsNpc = (np && bid) ? bid / np : null;
      const bidQty = r.bid ? r.bid.quantity || 0 : 0;
      return { r, q: qualityOf(r.itemId), np, bid, ask, bidNet, askNet, best, spread, trades, trend, vsNpc, med, bidQty };
    });

    /* ---------- 来源筛选条（首领特殊掉落） ---------- */
    const nameOfBase = (id) => (S.content && S.content.items[id] && S.content.items[id].name) || zhName(id);
    const bossQuoteN = enrich.filter(e => isBossId(e.r.itemId)).length;
    const bossBaseN = S.content && S.content.boss ? S.content.boss.size : 0;
    const srcbar = `<div class="srcbar">
      <span class="lab">来源</span>
      <button data-act="boss" class="boss ${MKT.boss ? 'on' : ''}">首领特殊掉落 <i>${bossBaseN} 种 · ${bossQuoteN} 条报价</i></button>
      ${MKT.boss ? '<span class="hint" style="margin:0">再点一次回到全部物品</span>' : ''}
    </div>`;

    /* 首领掉落商人不收、量少价高，溢价/流速那套口径对它没意义 → 单独一屏 */
    if (MKT.boss) return renderBossMarket(enrich, srcbar);

    /* 分类分布 + 筛选：品质五档 + 首领一档（首领货不混进普通档） */
    const bucketOf = (e) => (isBossId(e.r.itemId) ? 'boss' : e.q);
    const qCount = {};
    for (const e of enrich) { const b = bucketOf(e); qCount[b] = (qCount[b] || 0) + 1; }
    /* 品类：直接取内容表的 category（材料 / 丹药 / 装备 / 符箓 / 种子 / 鱼类…），
       不写死清单，游戏加新分类会自动长出来。按条目数排序，只列前 10 类。 */
    const catOf = (id) => {
      const C = S.content, s = String(id), base = s.split('~')[0];
      const it = C && C.items && (C.items[s] || C.items[base]);
      if (it && it.category) return it.category;
      /* 坊市里大量是「装备实例」：bronze_axe~d1、xxx_q_rare~d80 这种带实例后缀的，
         内容表里只有基础 id，剥离后仍认不出就按装备归类。 */
      if (s.includes('~') || /^(unid_gear|gear_|sword_)/.test(base)) return '装备';
      return '其他';
    };
    const catCount = {};
    for (const e of enrich) { const c = catOf(e.r.itemId); catCount[c] = (catCount[c] || 0) + 1; }
    const catList = Object.keys(catCount).sort((a, b) => catCount[b] - catCount[a]).slice(0, 10);
    const qtext = (MKT.qtext || '').trim();
    const shown = enrich.filter(e => {
      if (!MKT.q.has(bucketOf(e))) return false;
      if (MKT.cat !== 'all' && catOf(e.r.itemId) !== MKT.cat) return false;
      if (qtext) {
        const nm = nameKey(String(e.r.itemId).split('~')[0]) || '';
        if (!nm.includes(qtext) && !String(e.r.itemId).toLowerCase().includes(qtext.toLowerCase())) return false;
      }
      return true;
    });
    const qbar = `<div class="qbar">
      <button data-act="q" data-q="all" class="${MKT.q.size === BUCKETS.length ? 'on' : ''}">全部 <i>${enrich.length}</i></button>
      ${BUCKETS.map(q => {
        const on = MKT.q.has(q.id);
        return `<button data-act="q" data-q="${q.id}" class="${on ? 'on' : 'off'}${q.id === 'boss' ? ' bosscat' : ''}" style="color:${q.color};border-color:${on ? q.color : '#2b3648'}">${q.name} <i>${qCount[q.id] || 0}</i></button>`;
      }).join('')}
    </div>
    <div class="qbar" style="margin:-2px 0 8px">
      <input data-k="mq" value="${esc(MKT.qtext || '')}" placeholder="搜物品名 / id…"
        style="flex:1;min-width:96px;background:#151a24;border:1px solid #2b3648;border-radius:6px;
        color:#dfe6f2;font-size:11.5px;padding:2px 7px;outline:none">
      <button data-act="cat" data-c="all" class="${MKT.cat === 'all' ? 'on' : 'off'}">全部类 <i>${enrich.length}</i></button>
      ${catList.map(c => `<button data-act="cat" data-c="${esc(c)}"
        class="${MKT.cat === c ? 'on' : 'off'}">${esc(c)} <i>${catCount[c]}</i></button>`).join('')}
    </div>`;

    /* A. 溢价榜：默认按「价格 × 成交活跃度 × 承接量」综合分（避免一件天价孤例霸榜），
       点表头可改成按买一价 / ×NPC / 成交 / 承接 / 名称排序，此时会放宽到 30 行 */
    const premPool = shown.filter(e => e.vsNpc != null && e.vsNpc > 1.05 && e.bid >= 5)
      .map(e => ({ ...e, score: e.bidNet * Math.log10(2 + (e.trades || 0)) * Math.log10(2 + (e.bidQty || 0)) }));
    const premCols = {
      name: e => nameKey(e.r.itemId),
      bidNet: e => e.bidNet,
      vsNpc: e => e.vsNpc,
      trades: e => e.trades || 0,
      bidQty: e => e.bidQty || 0,
      score: e => e.score,
    };
    const premSt = sortOf('prem');
    const prem = doSort(premPool, 'prem', premCols).slice(0, premSt.k === 'score' ? 14 : 30);

    /* B. 流速榜：默认按近期成交笔数，点表头可改口径 */
    const hotPool = shown.filter(e => e.bid);
    const hotCols = { name: e => nameKey(e.r.itemId), bidNet: e => e.bidNet, trades: e => e.trades || 0, trend: e => e.trend };
    const hotSt = sortOf('hot');
    const hot = doSort(hotPool, 'hot', hotCols).slice(0, hotSt.k === 'trades' ? 12 : 30);
    const sortHint = `<div class="hint" style="margin:0 0 6px">点表头可切换排序（再点一次反向）。
      按自选列排序时最多列 30 行，按默认综合分时只列前 14。</div>`;

    return `
    <div class="mini" style="margin-bottom:4px">报价 ${rows.length} 条 · 更新于 ${new Date(S.marketAt).toLocaleTimeString('zh-CN')} · 税率 3% 已扣
      ${MKT.q.size < BUCKETS.length ? ' · 已筛选 ' + shown.length + ' 条' : ''}</div>
    ${srcbar}
    ${qbar}
    <div class="mini" style="margin:-3px 0 8px">「首领」这一档 = 只有打首领才掉的货（原始材料 / 精魄 / 令牌），
      游戏里品质虽标「普通」，来源不同，所以不并进普通档。</div>

    <div class="card">
      <h4>① 溢价榜 · 挂坊市比卖 NPC 划算</h4>
      ${sortHint}
      <table><thead><tr>
        ${thCell('prem', 'name', '物品', '名称颜色代表品质：普通灰 / 罕见绿 / 稀有蓝 / 史诗紫 / 传说金')}
        ${thCell('prem', 'bidNet', '买一价', '买盘最高的出价，你按这个价挂上去能立刻成交；已扣 3% 交易税')}
        ${thCell('prem', 'vsNpc', '×NPC', '买一价 ÷ NPC 回收价。14.2× 表示挂坊市能卖出「卖给商人」的 14.2 倍；低于 1× 不如直接卖给商人')}
        ${thCell('prem', 'trades', '成交', '近期成交笔数，代表这件东西好不好卖（需求强弱）')}
        ${thCell('prem', 'bidQty', '承接', '买盘挂着的件数，也就是你现在一口气能卖掉多少；绿字表示不足 10 件')}
      </tr></thead><tbody>
      ${prem.map(e => `<tr><td>${itemCell(e.r.itemId)}</td>
        <td class="mono">${nf(e.bidNet)}</td>
        <td class="mono up">${e.vsNpc >= 100 ? Math.round(e.vsNpc) : e.vsNpc.toFixed(1)}×</td>
        <td class="mono">${e.trades || 0}</td>
        <td class="mono ${e.bidQty < 10 ? 'down' : ''}">${nf(e.bidQty)}</td></tr>`).join('') || '<tr><td colspan="5" class="hint">暂无</td></tr>'}
      </tbody></table>
      <div class="mini" style="margin-top:4px">可选 ${premPool.length} 条 · 当前显示 ${prem.length} 条</div>
      <div class="hint" style="margin-top:6px;line-height:1.75">
        <b style="color:#9fb0c6">怎么读这张表</b><br>
        · <b>买一价</b>：买盘最高出价，按它挂能立刻成交（已扣 3% 税）<br>
        · <b>×NPC</b>：买一价 ÷ 商人回收价。<span class="up">14.2×</span> = 挂坊市是卖给商人的 14.2 倍；<b>1× 以下</b>就别挂坊市了，直接卖给商人更省事<br>
        · <b>成交</b>：近期成交笔数，越多越好卖<br>
        · <b>承接</b>：买盘挂着的件数，就是你能一口气卖掉多少。绿字 = 不足 10 件，别当主力渠道<br>
        · <b>排序</b>：价格 × 成交活跃度 × 承接量（对数加权），所以不会让一件挂 77 万的孤例霸榜
      </div>
    </div>

    <div class="card">
      <h4>② 流速榜 · 卖得最快</h4>
      <table><thead><tr>
        ${thCell('hot', 'name', '物品', '名称颜色代表品质')}
        ${thCell('hot', 'bidNet', '买一价', '买盘最高出价，已扣 3% 交易税')}
        ${thCell('hot', 'trades', '成交量', '近期成交笔数，越大越好卖')}
        ${thCell('hot', 'trend', '趋势', '近期成交中位价相对上一窗口的涨跌')}
      </tr></thead><tbody>
      ${hot.map(e => `<tr><td>${itemCell(e.r.itemId)}</td>
        <td class="mono">${nf(e.bidNet, 1)}</td>
        <td class="mono">${e.trades}</td>
        <td class="mono ${e.trend > 0.03 ? 'up' : e.trend < -0.03 ? 'down' : ''}">${e.trend == null ? '—' : (e.trend > 0 ? '+' : '') + pct(e.trend)}</td></tr>`).join('') || '<tr><td colspan="4" class="hint">暂无</td></tr>'}
      </tbody></table>
      <div class="mini" style="margin-top:4px">可选 ${hotPool.length} 条（有买盘的）· 当前显示 ${hot.length} 条</div>
      <div class="hint" style="margin-top:5px"><b>成交量</b> = 该窗口成交笔数，是需求最直接的信号；
      <b>趋势</b> = 成交中位价对比上一窗口，<span class="up">红</span>涨<span class="down">绿</span>跌。
      成交量大但价在跌，说明有人在集中抛货。</div>
    </div>

    <div class="card">
      <h4>③ 捡漏雷达 · 卖一价远低于近期成交中位</h4>
      ${(() => {
        const pick = shown.filter(e => e.ask && e.med && e.ask < e.med * 0.72 && (e.trades || 0) >= 5 && e.med >= 20)
          .map(e => ({ ...e, disc: 1 - e.ask / e.med }))
          .sort((a, b) => b.disc * Math.log10(2 + b.trades) - a.disc * Math.log10(2 + a.trades))
          .slice(0, 8);
        if (!pick.length) return `<div class="hint">当前没有被砸穿的挂单。</div>`;
        return `<table><thead><tr>
          <th title="名称颜色代表品质">物品</th>
          <th title="当前最便宜的挂单价（别人在卖），你买要付这个价">卖一</th>
          <th title="近期成交的中位价，代表这件东西「通常值多少」">近中位</th>
          <th title="卖一比近中位低多少，即扫下来转手的理论折扣">折扣</th>
          <th title="近期成交笔数，代表扫下来能不能卖得掉">成交</th>
        </tr></thead><tbody>
          ${pick.map(e => `<tr><td>${itemCell(e.r.itemId)}</td>
            <td class="mono">${nf(e.ask)}</td><td class="mono mini">${nf(e.med)}</td>
            <td class="mono up">-${pct(e.disc, 0)}</td><td class="mono">${e.trades}</td></tr>`).join('')}
        </tbody></table>
        <div class="hint" style="margin-top:5px"><b>卖一</b> = 当前最便宜的挂单价（你买要付的）；
        <b>近中位</b> = 近期成交的中位价，也就是「通常值多少」；<b>折扣</b> = 卖一比中位低多少。
        有人急售砸穿中位价时，扫下来按中位价重挂，差价就是利润 —— 但要看<b>成交</b>，
        没人接的便宜货只是便宜而已。挂单出手还要吃 3% 税。</div>`;
      })()}
    </div>

    <div class="card">
      <h4>④ 我的关注（内嵌监控项）</h4>
      ${(() => {
        const w = (S.game && S.game.marketWatch) || [];
        if (!w.length) return `<div class="hint">未设置关注。</div>`;
        return `<table><thead><tr>
          <th title="你在游戏坊市里关注的物品">物品</th>
          <th title="买盘最高出价（未扣税），你按它挂能立刻成交">买一</th>
          <th title="当前最便宜的挂单价（未扣税），你要买就付这个">卖一</th>
          <th title="买盘挂着的件数，也就是现在能一口气卖掉多少">存量</th>
        </tr></thead><tbody>
        ${w.map(id => { const e = enrich.find(x => x.r.itemId === id); if (!e) return `<tr><td>${itemCell(id)}</td><td colspan="3" class="hint">无报价</td></tr>`;
          return `<tr><td>${itemCell(id)}</td><td class="mono">${nf(e.bid)}</td><td class="mono">${nf(e.ask)}</td>
            <td class="mono">${e.r.bid ? nf(e.r.bid.quantity) : '—'}</td></tr>`; }).join('')}
        </tbody></table>
        <div class="hint" style="margin-top:5px">这一栏的买一/卖一<b>没扣税</b>（游戏原始报价），
        和第①张表差 3%，别拿来对数字。</div>`;
      })()}
    </div>`;
  }

  function renderWork() {
    const g = S.game, C = S.content;
    if (!g) return `<div class="hint">等待存档…</div>`;
    if (!C) return `<div class="hint">正在读取游戏内容表…</div>`;

    const skills = g.skills || {};
    const lvl = (sk) => levelOf(skills[sk] || 0);
    const bag = Object.keys(g.carried || {}).length;
    const pouchTier = (() => {
      const p = String(g.pouch || ''); const m = p.match(/qiankun_pouch_(\d)/); return m ? +m[1] : 1;
    })();
    const bagCap = pouchTier * 10 + 7;
    const storageSlots = g.storageSlots || 0;
    const storageUsed = Object.keys(g.storage || {}).length;

    /* 当前工作 */
    const task = g.task || null;
    const curWork = task && C.byId.get(task.workId);
    const journey = task && task.journey;
    const phaseCN = { outbound: '去程', working: '作业中', gathering: '作业中', returning: '返程', deposit: '存仓', resting: '休整' };

    /* 生产类工作排行（采集 22 + 制造 231） */
    const list = C.works.filter(w => w.kind !== 'combat' && w.skill && skills[w.skill] != null)
      .map(w => {
        const level = lvl(w.skill);
        if (level < (w.level || 1)) return null;
        const v = workValue(w, level);
        const costOk = v.costV <= 0 || Object.keys(w.inputs || {}).length === 0 ||
          Object.entries(w.inputs || {}).every(([id, q]) => ((g.storage || {})[id] || 0) + ((g.carried || {})[id] || 0) >= q);
        return { w, level, v, costOk, kind: w.kind || 'gathering' };
      }).filter(Boolean);

    const top = list.slice().sort((a, b) => b.v.bestPerH - a.v.bestPerH).slice(0, 16);
    const topNpc = list.slice().sort((a, b) => b.v.npcPerH - a.v.npcPerH).slice(0, 8);

    const itemName = (id) => (C.items[id] && C.items[id].name) || zhName(id);

    /* 实时速率：服务端台账从第一秒就在记，不用等一段作业做完 */
    const live = liveWork(g);
    const hudRate = (g.activityCurrent && g.activityCurrent.workId) ? hudCultRate() : null;

    return `
    <div class="card">
      <h4>当前作业</h4>
      ${curWork ? `
        <div class="row"><span class="k">工作</span><span class="v">${esc(curWork.name)} <span class="tag t-mute">${esc(curWork.skill)} ${lvl(curWork.skill)}级</span></span></div>
        <div class="row"><span class="k">循环</span><span class="v mono">${dur(cycleMs(curWork, lvl(curWork.skill)))} / 次 · 理论 ${nf(3600000 / cycleMs(curWork, lvl(curWork.skill)), 0)} 次/时</span></div>
        ${journey ? `<div class="row"><span class="k">行程</span><span class="v">${phaseCN[journey.phase] || journey.phase}${journey.endsAt ? ' · 剩余 ' + dur(Math.max(0, journey.endsAt - Date.now())) : ''}</span></div>` : ''}
        <div class="row"><span class="k">本轮已完成</span><span class="v mono">${nf(task.completed || 0)}</span></div>
        ${live ? `
        <div class="row"><span class="k">修为/时</span><span class="v mono" style="color:#7fd6a5;font-weight:600">${nf(hudRate != null ? hudRate : live.cultPerH, 2)}
          ${hudRate != null ? '<span class="tag t-mute">游戏显示</span>' : ''}</span></div>
        <div class="row"><span class="k">灵石/时</span><span class="v mono up">${gold(live.stonePerH)}</span></div>
        <div class="row"><span class="k">实际节奏</span><span class="v mono mini">${nf(live.cyclesPerH, 0)} 次/时 · 已 ${nf(live.cycles)} 次 · 跑了 ${dur(live.wallH * 3600000)}</span></div>
        <div class="hint" style="margin-top:5px">这是<b>实时</b>值：直接读游戏台账与状态栏，不用等这段活干完，也不用攒样本。
        「实际节奏」比理论次数少的部分就是跑图与存仓消耗。</div>
        ` : `<div class="hint" style="margin-top:4px">刚开始，30 秒后这里就出实时速率。</div>`}
      ` : `<div class="hint">当前空闲中。接下来去干点活，这里会实时显示修为/时与灵石/时。</div>`}
    </div>

    <div class="card">
      <h4>空间 · 时间 损耗核算</h4>
      <div class="row"><span class="k">储物袋</span><span class="v mono ${bag / bagCap > 0.85 ? 'up' : ''}">${bag} / ${bagCap} 格 ${bag / bagCap > 0.85 ? '<span class="tag t-warn">快满</span>' : ''}</span></div>
      <div class="row"><span class="k">仓库</span><span class="v mono">${storageUsed} 种</span></div>
      <div class="hint" style="margin-top:6px">储物袋按「物品种类」占格，不是按数量。产出种类越多的活越吃格子；
      装满了会停止作业，物品留在袋里——这才是采集真正的隐性成本。出发前腾格子，比跑得快更重要。</div>
    </div>

    <div class="card">
      <h4>历史实测榜 · 已含路程与存仓</h4>
      ${(() => {
        const logs = workLogs(g).slice(0, 12);
        if (!logs.length) return `<div class="hint">还没有足够长的作业记录。挂一份活干上几分钟就有了。</div>`;
        const nm = (id) => workName(id);
        return `<table><thead><tr><th>工作</th><th>时长</th><th>产量</th><th>灵石/时</th><th>修为/时</th></tr></thead><tbody>
        ${logs.map(l => `<tr><td>${esc(nm(l.workId))}</td>
          <td class="mono mini">${dur(l.hours * 3600000)}</td>
          <td class="mono mini">${nf(l.qty)}</td>
          <td class="mono up">${gold(l.valuePerH)}</td>
          <td class="mono">${nf(l.cultPerH, 1)}</td></tr>`).join('')}
        </tbody></table>
        <div class="hint" style="margin-top:5px">这才是真实到账速度：按「离开 → 到达 → 作业 → 存仓」的墙钟时间算，
        路程远、格子满停机，全都体现在数字变小上。<b>灵石/时</b> ＝ 直接掉的灵石 ＋ 战利品按稳健价折算（近期成交中位价，样本不足则退回 NPC 价）。</div>`;
      })()}
    </div>

    <div class="card">
      <h4>理论估算榜 · 没干过的活看这里</h4>
      <table><thead><tr><th>工作</th><th>次/时</th><th>灵石/时</th><th>种</th></tr></thead><tbody>
      ${top.map(x => `<tr><td>${esc(x.w.name)}${x.costOk ? '' : '<span class="tag t-bad">缺料</span>'}</td>
        <td class="mono">${nf(x.v.cyclesH, 0)}</td>
        <td class="mono ${x.v.bestPerH > 0 ? 'up' : 'down'}">${gold(x.v.bestPerH)}</td>
        <td class="mono mini">${x.v.outKinds}</td></tr>`).join('')}
      </tbody></table>
      <div class="hint" style="margin-top:5px">已按当前技能等级折算速度（每高 1 级 +0.5%）与品质权重；制造类已扣材料成本。
      「种」= 每次产出的物品种类数，即格子压力。注意这是<b>满负荷理论值</b>，不含路程。</div>
    </div>

    <div class="card">
      <h4>纯 NPC 变现排行（不依赖坊市）</h4>
      <table><thead><tr><th>工作</th><th>灵石/时</th><th>每格</th></tr></thead><tbody>
      ${topNpc.map(x => `<tr><td>${esc(x.w.name)}</td>
        <td class="mono">${gold(x.v.npcPerH)}</td>
        <td class="mono mini">${x.v.outKinds ? gold(x.v.npcPerH / x.v.outKinds) : '—'}</td></tr>`).join('')}
      </tbody></table>
      <div class="hint" style="margin-top:5px">「每格」= 每小时收益 ÷ 占用格数，衡量空间效率。</div>
    </div>

    <div class="card">
      <h4>本次观测（本次会话增量）</h4>
      ${(() => {
        const ids = Object.keys(R.items).filter(id => R.items[id] > 0.05);
        if (!ids.length) return `<div class="hint">观测中…角色有产出后才会出数。</div>`;
        const rows = ids.map(id => ({ id, rate: R.items[id], val: (sellValue(id).best || npcPrice(id) || 0) * R.items[id] }))
          .sort((a, b) => b.val - a.val).slice(0, 8);
        const total = rows.reduce((a, b) => a + b.val, 0);
        return `<table><thead><tr><th>物品</th><th>件/时</th><th>折算灵石/时</th></tr></thead><tbody>
          ${rows.map(r => `<tr><td>${esc(itemName(r.id))}</td><td class="mono">${nf(r.rate, 1)}</td>
            <td class="mono">${gold(r.val)}</td></tr>`).join('')}
          <tr><td style="color:#f0d999">合计</td><td></td><td class="mono" style="color:#f0d999">${gold(total)}</td></tr>
        </tbody></table>
        <div class="hint" style="margin-top:5px">${curWork ? (() => {
          const theory = workValue(curWork, lvl(curWork.skill)).bestPerH;
          if (!theory || total <= 0) return '';
          const eff = total / theory;
          return `当前工作理论 ${gold(theory)}/时，本次实测 ${pct(eff, 0)} —— ${
            eff < 0.75 ? '损耗偏大，通常是路程太远或格子常满。' : '效率正常。'}`;
        })() : ''}</div>`;
      })()}
    </div>
    <div class="hint">灵石速率（含任务奖励、卖货）：${R.stones != null ? gold(R.stones) + ' /时' : '采样中…'}</div>`;
  }

  /** 狩猎台账：进行中的排第一，其余是最近几段已结束的 */
  function huntLedger(game) {
    const out = [];
    const cur = game && game.activityCurrent;
    if (cur && /^hunt_/.test(cur.workId || '')) out.push(Object.assign({ ongoing: true }, cur));
    const hist = (game && game.activityHistory) || [];
    for (let i = hist.length - 1; i >= 0; i--) {
      if (/^hunt_/.test(hist[i].workId || '')) out.push(hist[i]);
      if (out.length >= 12) break;
    }
    return out;
  }
  const ELEM_CN = { metal: '金', wood: '木', water: '水', fire: '火', earth: '土' };

  /* ============================================================
   * 钓鱼：天时（天气 + 时辰）+ 鱼谱条件对照
   * 游戏把天时写在顶栏 button.sky-status 的 title 里（「天时：雾 · 昏，点开看三日预报」），
   * 存档和网络帧里都没有这个字段（是客户端算的），所以直接读界面上那行字最稳，
   * 游戏以后改算法也不用跟着改。
   * ============================================================ */
  const WEATHER_CN = { clear: '晴', cloudy: '阴', rain: '雨', storm: '雷雨', snow: '雪', fog: '雾' };
  const PHASE_CN = { dawn: '晨', day: '昼', dusk: '昏', night: '夜' };
  const WEATHER_ID = { '晴': 'clear', '阴': 'cloudy', '雨': 'rain', '雷雨': 'storm', '雪': 'snow', '雾': 'fog' };
  const PHASE_ID = { '晨': 'dawn', '昼': 'day', '昏': 'dusk', '夜': 'night' };
  const DIET_CN = { omni: '杂食', plant: '素食', meat: '荤食', bottom: '底栖' };
  const DIET_SHORT = { omni: '杂', plant: '素', meat: '荤', bottom: '底' };
  /* 与客户端 fs 一致：雨天底栖、雷雨荤食，这类鱼权重 ×2；雾天夜行鱼在非夜里也算上钩，但权重 ×0.5 */
  const WEATHER_DIET = { rain: { bottom: 2 }, storm: { meat: 2 } };
  const FOG_NIGHT = 0.5;
  const BAIT_DRAW = 3;          /* 挂对食性的饵，该类鱼权重 ×3（cs.draw） */
  const LV_START = 0.35, LV_PER = 0.07;   /* 等级权重：刚到等级 35%，高 10 级封顶 100% */

  let skyCache = { at: 0, v: null };
  function skyNow() {
    const now = Date.now();
    if (now - skyCache.at < 1000) return skyCache.v;
    const btn = document.querySelector('button.sky-status');
    const raw = ((btn && btn.getAttribute('title')) || (btn && btn.textContent) || '').trim();
    let wCN = null, pCN = null;
    const m = raw.match(/天时[：:]\s*([^，,·]+?)\s*·\s*([晨昼昏夜])/);
    if (m) { wCN = m[1].trim(); pCN = m[2]; }
    else {
      const m2 = raw.match(/^\s*([^，,·\s]+)\s*·\s*([晨昼昏夜])/);
      if (m2) { wCN = m2[1]; pCN = m2[2]; }
    }
    skyCache = {
      at: now,
      v: wCN ? {
        weather: WEATHER_ID[wCN] || null, wCN, phase: PHASE_ID[pCN] || null, pCN, raw,
      } : null,
    };
    return skyCache.v;
  }
  const hourCN = hs => (hs && hs.length ? hs.map(h => PHASE_CN[h] || h).join('/') : '全');
  const weaCN = ws => (ws && ws.length ? ws.map(w => WEATHER_CN[w] || w).join('/') : '全');

  /* 一条鱼此刻能不能钓、权重大概多少：
     客户端 ps() 的顺序是 等级 → 天气 → 时辰，任一不符权重直接 0；
     唯一的例外是雾天的夜行鱼：当前时辰本来不该咬时，雾天也算上钩，权重打对折（稀有鱼不吃这条）。 */
  function fishState(f, sky, lv) {
    if (lv < (f.lv || 1)) return { ok: false, miss: ['lv'], eff: 0 };
    if (f.weather && (!sky || !f.weather.includes(sky.weather))) return { ok: false, miss: ['wea'], eff: 0 };
    /* 雾天特例，严格照客户端 ps()：
         let a = !!e.hours && !e.hours.includes(r) && i==='fog' && e.hours.includes('night')
       —— ① 当前时辰本身不在它允许的时辰里，特例才生效（已经是「夜」就别再打 ×0.5）；
          ② 只有普通鱼走 ps()，稀有鱼走另一套 _s()（纯时辰+天气匹配，没有这条特例），所以 rare 一律不吃。 */
    const fogNight = !!(f.hours && !f.rare && sky && sky.weather === 'fog'
      && !f.hours.includes(sky.phase) && f.hours.includes('night'));
    if (f.hours && !f.hours.includes(sky && sky.phase) && !fogNight) return { ok: false, miss: ['hour'], eff: 0 };
    const lvScale = Math.min(1, LV_START + LV_PER * (lv - (f.lv || 1)));
    /* 天气加成严格照客户端：e.likes?.[天气] ?? fs.diets[天气]?.[食性] ?? 1
       —— 只有雷鳗自带 likes:{storm:3}，其余都走全局表 */
    const weaBonus = sky
      ? ((f.likes && f.likes[sky.weather] != null ? f.likes[sky.weather] : null)
        ?? (WEATHER_DIET[sky.weather] && WEATHER_DIET[sky.weather][f.diet])
        ?? 1)
      : 1;
    const eff = (f.w || 0) * lvScale * weaBonus * (fogNight ? FOG_NIGHT : 1);
    return { ok: true, miss: [], eff, fogNight, weaBonus };
  }

  function renderFish() {
    const g = S.game;
    if (!g) return `<div class="hint">等待存档…</div>`;
    const c = S.content;
    if (!c || !c.fishSpots || !c.fishSpots.length) {
      return `<div class="hint">还没读到鱼谱…在游戏里待一会儿，等内容表加载完这里会自动出现。</div>`;
    }
    const sky = skyNow();
    const lv = levelOf((g.skills || {}).fishing || 0);
    const log = g.fishLog || {};
    const recorded = new Set(Object.keys(log).filter(k => log[k] && typeof log[k] === 'object' && log[k].n != null));

    /* 摊平成一张表：普通鱼 + 稀有鱼 */
    const rows = [];
    for (const sp of c.fishSpots) {
      const short = (sp.name || '').replace(/垂钓$/, '') || (sp.loc || '').replace(/钓场$/, '') || sp.name;
      for (const k of sp.kinds) rows.push({ id: k.id, name: nameKey(k.id), lv: k.lv, w: k.w, hours: k.hours, weather: k.weather, diet: k.diet, rare: false, spot: sp, spotName: short });
      for (const r of sp.rares) rows.push({ id: r.id, name: nameKey(r.id), lv: r.lv, w: 0, hours: r.hours, weather: r.weather, diet: null, rare: true, chance: r.chance, spot: sp, spotName: short });
    }
    for (const r of rows) {
      const st = fishState(r, sky, lv);
      r.ok = st.ok; r.miss = st.miss; r.eff = st.eff || 0; r.fogNight = !!st.fogNight; r.weaBonus = st.weaBonus || 1;
      r.st = st.ok ? 0 : (st.miss.includes('lv') ? 3 : st.miss.includes('wea') ? 2 : 1);
      r.rec = recorded.has(r.id) ? 1 : 0;
    }

    const totalFish = rows.length;
    const recN = rows.filter(r => r.rec).length;

    /* 天时卡 */
    const skyLine = sky
      ? `<div class="flex" style="align-items:baseline;gap:8px">
           <span class="big" style="font-size:19px">${esc(sky.wCN)} · ${esc(sky.pCN)}</span>
           ${sky.weather === 'fog' && sky.phase !== 'night'
        ? '<span class="tag t-warn">雾天：夜行鱼此刻也算上钩（权重减半）</span>' : ''}
         </div>`
      : `<div class="hint">没读到顶栏的天时…游戏里右上角那个天气按钮正常显示的话，这里一秒内就会跟上。</div>`;
    /* 此刻因天时而额外解锁的鱼 */
    const weaFish = sky ? rows.filter(r => r.weather && r.weather.includes(sky.weather) && lv >= r.lv) : [];
    const hourFish = sky ? rows.filter(r => r.hours && r.hours.includes(sky.phase) && !r.weather && lv >= r.lv) : [];

    /* 哪些食性真的有对口饵：杂食鱼没有，饵对它没有加成，别在排行里写「挂杂饵」 */
    const baitDiets = new Set(Object.values(c.baits || {}).map(b => b && b.diet).filter(Boolean));

    /* 钓场排行：能钓的鱼按上钩权重算期望单价，再看每小时能钓几次 —— 这才是「哪个合适」 */
    const spotRows = c.fishSpots.map(sp => {
      const mine = rows.filter(r => r.spot === sp);
      const ok = mine.filter(r => r.ok);
      const special = ok.filter(r => r.weather || r.hours);
      const rare = ok.filter(r => r.rare);
      const lockedLv = mine.filter(r => r.miss.includes('lv')).length;
      const okKinds = ok.filter(r => !r.rare);
      /* 天气鱼是「过了这阵就没了」的机会，时辰鱼每天都有——按天时排要分清 */
      const weaOk = ok.filter(r => r.weather).length;
      const hourOk = ok.filter(r => !r.weather && r.hours).length;
      const wsum = okKinds.reduce((a, r) => a + r.eff, 0) || 1;
      const ev = okKinds.reduce((a, r) => a + r.eff * (npcPrice(r.id) || 0), 0) / wsum;
      const perH = ev * (3600000 / (sp.dur || 3000));
      const recN = mine.filter(r => r.rec).length;
      /* 这个场子现在最该挂什么饵：按权重占比挑；杂食鱼没有对口饵，不参与 */
      const dietW = {};
      for (const r of okKinds) {
        if (!r.diet || r.diet === 'omni') continue;
        if (baitDiets.size && !baitDiets.has(r.diet)) continue;
        dietW[r.diet] = (dietW[r.diet] || 0) + r.eff;
      }
      const topDiet = Object.keys(dietW).sort((a, b) => dietW[b] - dietW[a])[0] || null;
      return { sp, mine, ok, special, rare, lockedLv, ev, perH, recN, topDiet, weaOk, hourOk, score: ok.length + special.length * 2 + rare.length * 2 };
    }).sort((a, b) => FSH.order === 'sky'
      ? (b.weaOk - a.weaOk || b.hourOk - a.hourOk || b.perH - a.perH)
      : (b.perH - a.perH || b.ok.length - a.ok.length));

    /* 天时小窗只要「现在该去哪个场子」，那张 24 行的鱼种总表已经撤掉
       （鱼谱看缺什么在百艺页那块，别在这儿重复一遍） */

    return `
    <div class="card">
      <h4>天时</h4>
      ${skyLine}
      ${weaFish.length ? `<div class="hint" style="margin-top:5px">天气鱼上钩：
        ${weaFish.map(r => `<b style="color:#e0b96b">${esc(r.name)}</b><span class="mini">（${esc(r.spotName)}）</span>`).join('、')}</div>`
        : (sky ? `<div class="hint" style="margin-top:5px">这种天气没有专属鱼上钩，按下面的时辰挑就行。</div>` : '')}
      ${hourFish.length ? `<div class="hint">这个时辰多出来：${hourFish.map(r => `${esc(r.name)}<span class="mini">（${esc(r.spotName)}）</span>`).join('、')}</div>` : ''}
    </div>

    <div class="card">
      <h4 style="display:flex;align-items:baseline;justify-content:space-between;gap:6px">
        <span>现在最值得去的钓场</span>
        <span class="mini" style="font-weight:400;letter-spacing:0">钓鱼 ${lv} 级</span>
      </h4>
      <div class="qbar" style="margin:0 0 4px">
        <button data-act="forder" data-v="ev" class="${FSH.order === 'ev' ? 'on' : 'off'}" title="按每小时灵石排，适合刷钱">按收益</button>
        <button data-act="forder" data-v="sky" class="${FSH.order === 'sky' ? 'on' : 'off'}" title="优先挑天时专属鱼能钓的场子，适合补鱼谱">按天时</button>
      </div>
      ${spotRows.map((x, i) => {
      const top = i === 0 && x.ok.length > 0;
      return `
        <div style="padding:${top ? '5px 7px' : '4px 0'};border-bottom:1px dashed #1d2634;
          ${top ? 'background:linear-gradient(90deg,#1d2532cc,#10162000);border-radius:6px;border-bottom-color:#101620' : ''}">
          <div class="flex" style="justify-content:space-between;align-items:baseline">
            <span style="font-size:${top ? '12.5px' : '12px'};color:${top ? '#e8d9a8' : '#a9b7c8'}">
              ${top ? '▶ ' : ''}${esc((x.sp.name || '').replace(/垂钓$/, ''))}
              <span class="mini">Lv${x.sp.level}</span>
            </span>
            <span class="mono" style="font-size:12px;color:${x.perH > 0 ? (top ? '#f0d999' : '#c9d5e4') : '#5c6878'}">
              ${x.perH > 0 ? nf(Math.round(x.perH)) + '<span class="mini"> 灵石/时</span>' : '—'}
            </span>
          </div>
          <div class="mini" style="margin-top:1px">
            ${x.ok.length} / ${x.mine.length} 可钓${x.lockedLv ? `（${x.lockedLv} 种等级不够）` : ''}
            · 鱼谱 ${x.recN}/${x.mine.length}${x.recN < x.mine.length ? `<span class="tag t-mute">差 ${x.mine.length - x.recN}</span>` : '<span class="tag t-good">齐</span>'}
            ${x.topDiet ? `<span class="tag t-mute" title="按权重占比挑的对口饵，挂上这类鱼权重 ×${BAIT_DRAW}">挂${DIET_SHORT[x.topDiet]}饵</span>` : ''}
            ${x.special.length ? `<span class="tag t-good">专属 ${x.special.map(r => esc(r.name)).join('、')}</span>` : ''}
            ${x.rare.length ? `<span class="tag t-warn">稀有 ${x.rare.map(r => esc(r.name)).join('、')}</span>` : ''}
          </div>
        </div>`;
    }).join('')}
    </div>

    <div class="hint" style="margin-top:4px">共 ${totalFish} 种，鱼谱已收录 ${recN} 种。稀有鱼单条概率约
      ${(Math.min(...rows.filter(r => r.rare).map(r => r.chance || 1)) * 100).toFixed(3)}%，别指望刷。</div>`;
  }


  /* 天时窗口里那块空位（.sky-now 右侧）回答一个问题：
     **现在这个天气/时辰，去哪儿钓那种只有这会儿才能钓上来的鱼。**
     所以这里只统计「带天气条件」或「带时辰条件」的鱼 —— 全天都能钓的鱼不参与，
     它们不值一提（那种鱼什么时候去都有）。纯展示，不接点击。 */
  function fishQuick() {
    const c = S.content, g = S.game;
    if (!c || !c.fishSpots || !c.fishSpots.length || !g) return null;
    const sky = skyNow();
    const lv = levelOf((g.skills || {}).fishing || 0);
    if (!sky) return { sky: null, lv, spot: null, spots: [] };
    const spots = [];
    for (const sp of c.fishSpots) {
      const name = (sp.name || '').replace(/垂钓$/, '') || sp.name;
      const mine = [];
      for (const k of sp.kinds) {
        if (!k.weather && !k.hours) continue;          /* 全天鱼：这不是它的舞台 */
        const st = fishState({ lv: k.lv, w: k.w, hours: k.hours, weather: k.weather, diet: k.diet }, sky, lv);
        if (!st.ok) continue;
        mine.push({
          name: nameKey(k.id),
          ev: st.eff * (npcPrice(k.id) || 0),
          wea: !!k.weather,
          fog: !!st.fogNight,                          /* 雾天特例：夜行鱼白天也咬 */
        });
      }
      if (!mine.length) continue;
      /* 天气鱼排前面（过了这阵就没了），同档按期望值 */
      mine.sort((a, b) => (b.wea - a.wea) || (b.ev - a.ev));
      spots.push({
        name, mine,
        weaN: mine.filter(x => x.wea).length,
        ev: mine.reduce((a, x) => a + x.ev, 0),
      });
    }
    /* 场子按「天气鱼多的 → 专属鱼多的 → 值钱的」排 */
    spots.sort((a, b) => (b.weaN - a.weaN) || (b.mine.length - a.mine.length) || (b.ev - a.ev));
    return { sky, lv, spot: spots[0] || null, spots };
  }

  let skyPillEl = null, skyPillSig = '', skyPillOn = false;
  /* 跟游戏窗口同一套字体与配色（Mulish + 苹方/雅黑，主字 #f3ead8、次字 #a89880），不描边不加阴影，
     看起来就是窗口里本来的一行字 */
  const GAME_FONT = 'Mulish,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif';
  function hideSkyPill() {
    if (skyPillEl && skyPillOn) { skyPillEl.style.display = 'none'; skyPillOn = false; }
    skyPillSig = '';
  }
  function updateSkyPill() {
    const host = document.querySelector('.sky-now');
    if (!skyPillEl) {
      skyPillEl = document.createElement('div');
      skyPillEl.id = '__xl_sky_pill';
      skyPillEl.style.cssText = 'position:fixed;z-index:2147482998;pointer-events:none;display:none;'
        + 'white-space:nowrap;text-align:right;padding:0;box-sizing:border-box;background:transparent;'
        + 'border:0;font-family:' + GAME_FONT + ';font-variant-numeric:tabular-nums';
      document.body.appendChild(skyPillEl);
    }
    /* 窗口一关就立刻撤——不能等下一个 tick，否则会有一秒文字挂在空地上 */
    if (!host) { hideSkyPill(); return; }
    /* 空位 = .sky-now 里文字块右边 → 整行右沿 */
    const block = host.lastElementChild && host.lastElementChild.getBoundingClientRect
      ? host.lastElementChild.getBoundingClientRect() : null;
    const hr = host.getBoundingClientRect();
    if (!hr.width) { hideSkyPill(); return; }
    const left0 = block ? block.right + 8 : hr.left + 8;
    const avail = Math.floor(hr.right - left0 - 2);
    const q = avail >= 60 ? fishQuick() : null;
    if (!q || !q.sky) { hideSkyPill(); return; }
    const P = '#f3ead8', M = '#a89880';
    /* 第一行 = 当前天气 · 时辰；第二行 = 只有这会儿才咬的鱼 + 去哪个场 */
    const skyTxt = `${q.sky.wCN} · ${q.sky.pCN}`;
    const sp = q.spot;
    const f1 = sp && sp.mine[0] ? sp.mine[0] : null;
    const f2 = sp && sp.mine[1] ? sp.mine[1] : null;
    /* 两条鱼靠的不是同一条天时（一条吃天气、一条吃时辰）时，各自标一下靠哪条，
       否则光看上面那行「雾 · 昏」分不清哪条是哪条 */
    const whyOf = f => (f.fog ? '雾替' : f.wea ? q.sky.wCN : q.sky.pCN);
    const rs = [f1, f2].filter(Boolean).map(whyOf);
    const mixed = rs.length > 1 && rs.some(x => x !== rs[0]);
    const w1 = f1 && mixed ? `<span style="color:${M};font-size:11.5px">（${esc(whyOf(f1))}）</span>` : '';
    const w2 = f2 && mixed ? `<span style="color:${M};font-size:11.5px">（${esc(whyOf(f2))}）</span>` : '';
    const b1 = f1 ? `<b style="color:${P};font-size:15px;font-weight:700">${esc(f1.name)}</b>${w1}` : '';
    const b2 = f2 ? `<span style="color:${M};font-size:12px">、</span><b style="color:${P};font-size:13px;font-weight:700">${esc(f2.name)}</b>${w2}` : '';
    const at = sp ? `<span style="color:${M};font-size:12.5px">${f1 ? ' · ' : ''}${esc(sp.name)}</span>` : '';
    const none = `<span style="color:${P};font-size:12.5px">此刻没有专属鱼</span>`;
    const L1 = `<span style="color:${M};font-size:12px">${esc(skyTxt)}</span>`;
    /* 宽度吃紧就逐档降级：两条鱼 → 一条鱼 → 丢掉第一行的天时（游戏窗口左边本来就写着） */
    const forms = [
      L1 + '<br>' + (f1 ? b1 + b2 + at : none),
      L1 + '<br>' + (f1 ? b1 + at : none),
      f1 ? b1 + b2 + at : none,
    ];
    /* 内容 + 可用宽度都没变就只挪位置，别再写一遍 DOM —— 这样「每帧跟位」也不心疼 */
    const sig = avail + '\u00a6' + forms[2];
    if (sig !== skyPillSig) {
      skyPillSig = sig;
      skyPillEl.style.maxWidth = avail + 'px';
      skyPillEl.style.lineHeight = '1.4';
      if (!skyPillOn) { skyPillEl.style.display = 'block'; skyPillOn = true; }
      const put = (html) => {
        skyPillEl.innerHTML = html;
        return skyPillEl.scrollWidth <= avail && skyPillEl.offsetHeight <= 52;
      };
      for (const f of forms) if (put(f)) break;
    }
    const w = skyPillEl.offsetWidth, h = skyPillEl.offsetHeight;
    skyPillEl.style.left = Math.round(Math.max(2, Math.min(window.innerWidth - w - 4, hr.right - w - 2))) + 'px';
    skyPillEl.style.top = Math.round(hr.top + (hr.height - h) / 2) + 'px';
  }

  /* 开窗/关窗那一下要「立刻」反应：接下来几百毫秒每帧算一次，
     等游戏的弹入动画走完再交回给每秒一次的兜底刷新 */
  let skyPillRaf = 0, skyPillUntil = 0;
  function pinSkyPill(ms) {
    skyPillUntil = performance.now() + (ms || 700);
    if (skyPillRaf) return;
    const step = () => {
      updateSkyPill();
      if (performance.now() < skyPillUntil) skyPillRaf = requestAnimationFrame(step);
      else skyPillRaf = 0;
    };
    skyPillRaf = requestAnimationFrame(step);
  }

  /* ============================================================
   * 9. 百艺 · 钓鱼面板下半截那块空地
   *
   * 官方在 .arts-page 里只放了 arts-sheet（等级/品阶/作业）和 arts-works（俩作业行），
   * 剩下的三百来像素就那么空着。而鱼谱真正想知道的三件事——
   *   ① 收了多少种（32/39）② 称号还差几分（渔隐 → 钓叟）③ 缺的鱼现在能不能补
   * ——全都得点开「收藏 → 鱼谱」翻一遍。
   *
   * 所以这块拿来放它们：appended 成 .arts-page 的第三个孩子，flex:1 自己撑满，
   * 窗口移动/缩放不用管；不在钓鱼页就藏起来（节点是同一个，切技艺时不会重复塞）。
   * 独立 shadow root，游戏样式漏不进来。
   * ============================================================ */
  const FISH_TIERS = [        /* 客户端 Ms 表：称号按鱼谱积分百分比卡线 */
    { name: '渔隐', pct: 0.30 },
    { name: '钓叟', pct: 0.60 },
    { name: '鱼仙', pct: 0.85 },
  ];
  const FISH_PT_EACH = 10;    /* 每种鱼满分：首钓 1 + 5 个体型 + 4 个异色 */
  const popcnt = n => { let k = 0; while (n) { k += n & 1; n >>>= 1; } return k; };
  /* 客户端 Ss 表顺序（位序就是 1<<i 的顺序）：小鱼 30% / 中鱼 45% / 大鱼 20% / 巨鱼 4.9% / 鱼王 0.1% */
  const SZ_SHORT = ['小', '中', '大', '巨', '王'];
  const SZ_CN = ['小鱼', '中鱼', '大鱼', '巨鱼', '鱼王'];
  /* 客户端 ws 表：金色 / 银色 / 墨色 / 赤色，各约 1/4000 */
  const MF_SHORT = ['金', '银', '墨', '赤'];
  const MF_CN = ['金色', '银色', '墨色', '赤色'];
  const SZ_TIP = '小鱼 30% · 中鱼 45% · 大鱼 20% · 巨鱼 4.9% · 鱼王 0.1%；每见到一种得 1 分';
  const MF_TIP = '金色 / 银色 / 墨色 / 赤色，各约 1/4000；每见到一种得 1 分';

  const ARTS_CSS = `
  :host{all:initial}
  *{box-sizing:border-box;font-family:Mulish,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif}
  .b{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:2px;padding:6px 9px;
    border:1px solid #322a1c;border-radius:8px;background:#0e1116b3;
    color:#f3ead8;font-size:12px;line-height:1.45;overflow:auto}
  .b::-webkit-scrollbar{width:7px}
  .b::-webkit-scrollbar-thumb{background:#463f2f;border-radius:4px}
  .b::-webkit-scrollbar-thumb:hover{background:#615640}
  .hd{display:flex;align-items:baseline;gap:6px}
  .hd b{font-size:13px;font-weight:700;letter-spacing:.3px}
  .hd .st{margin-left:auto;color:#a89880;font-size:11.5px;font-variant-numeric:tabular-nums}
  .hd .st b{color:#e0b96b;font-size:12.5px}
  .bar{position:relative;height:7px;border-radius:4px;background:#1b1e24;overflow:hidden}
  .bar i{position:absolute;left:0;top:0;bottom:0;border-radius:4px;
    background:linear-gradient(90deg,#7a5f2c,#e0b96b)}
  .bar s{position:absolute;top:0;bottom:0;width:1px;background:#4c4436}
  .tiers{display:flex;align-items:baseline;gap:9px;font-size:11.5px;color:#8d8272;font-variant-numeric:tabular-nums}
  .tiers span.now{color:#e0b96b;font-weight:700}
  .tiers span.nx{color:#cfc0a2}
  .tiers .gap{margin-left:auto;color:#a89880}
  .tiers .gap b{color:#e0b96b;font-size:12.5px}
  .sp{display:flex;flex-wrap:wrap;gap:2px 7px;font-size:11px;color:#8d8272;font-variant-numeric:tabular-nums}
  .sp span.done{color:#9cc39c}
  .sp i{font-style:normal;font-size:10px;color:#6b6355;margin-right:3px;letter-spacing:0}
  /* 点击作业行 → 对应钓场高亮（padding 用负 margin 抵消，六个场还是一行放得下） */
  .sp span{padding:0 3.5px;margin:0 -3.5px;border-radius:4px;border:1px solid transparent}
  .sp span.on{color:#f3ead8;background:#3b2f19;border-color:#d4b06a}
  /* 体型 / 异色：积分大头，单独两行 */
  .mm{display:flex;align-items:baseline;gap:5px;font-size:11px;color:#8d8272;font-variant-numeric:tabular-nums}
  .mm>b{color:#cfc0a2;font-weight:600;letter-spacing:.5px}
  .mm span.z{color:#5d5647}
  .mm .tot{margin-left:auto;color:#a89880}
  .mm .tot b{color:#e0b96b}
  .mut{color:#7d7462;font-size:10.5px}
  .sec{display:flex;align-items:baseline;gap:6px;margin-top:1px;padding-top:4px;border-top:1px dashed #2a2519;
    color:#8d8272;font-size:11.5px}
  .sec b{color:#cfc0a2;font-weight:600}
  .sec .now{margin-left:auto;color:#9cc39c}
  .sec button.tg{all:unset;cursor:pointer;padding:0 6px;border-radius:4px;font-size:11px;line-height:16px;
    color:#8d8272;background:#1b1e24;border:1px solid #2a2519;font-variant-numeric:tabular-nums}
  .sec button.tg:hover{color:#cfc0a2;border-color:#4c4436}
  .sec button.tg.on{color:#f3ead8;background:#3b2f19;border-color:#d4b06a}
  tbody tr.on td{background:#3b2f1944}
  table{width:100%;border-collapse:collapse;font-size:11.5px}
  th{text-align:left;color:#7d7462;font-weight:500;padding:1px 5px 3px;border-bottom:1px solid #262119}
  td{padding:1px 5px;border-bottom:1px solid #171a1e;color:#ddd3bd;white-space:nowrap}
  tr:last-child td{border-bottom:none}
  td.n{color:#f3ead8}
  td.m{color:#8d8272;font-variant-numeric:tabular-nums}
  .r{color:#e0b96b;font-size:10.5px;margin-left:4px}
  /* 对口饵：饵名 + 权重倍数，饵名压成次要色，×3 用金色点出来 */
  .bt{color:#b9a888;white-space:nowrap;font-variant-numeric:tabular-nums}
  .bt b{color:#e0b96b;font-weight:600;font-size:10.5px;margin-left:1px}
  .zb{color:#5d5647}
  .t{font-size:10.5px;padding:0 5px;border-radius:3px;line-height:15px;display:inline-block}
  .t-ok{background:#1c3427;color:#8fd6a8}
  .t-wait{background:#332c1c;color:#d6bd85}
  .t-lv{background:#332224;color:#d0939a}
  .empty{color:#8d8272;font-size:11.5px;padding:2px 0}
  `;
  let artsHost = null, artsSig = '';
  const ARTS = { tab: 'full' };    /* full = 未满分（缺体型/异色，默认看这个）· miss = 缺品种 */

  /* 鱼谱盘点：收录 / 积分 / 缺口。全部从存档算，不用去点收藏 */
  function albumStats() {
    const c = S.content, g = S.game;
    if (!c || !c.fishSpots || !c.fishSpots.length || !g) return null;
    const log = g.fishLog || {};
    const lv = levelOf((g.skills || {}).fishing || 0);
    const sky = skyNow();
    const bs = c.baits || {};
    const baitOf = diet => {
      for (const k of Object.keys(bs)) if (bs[k] && bs[k].diet === diet) return nameKey(k);
      return null;
    };
    const list = [];
    for (const sp of c.fishSpots) {
      const spot = (sp.name || '').replace(/垂钓$/, '') || sp.name;
      const push = (id, flv, hours, weather, diet, rare) => {
        const e = log[id] || null;
        const got = !!(e && ((e.n | 0) > 0 || e.first));
        const bz = (e && (e.sizes | 0)) || 0;      /* 体型位图：5 位 */
        const bm = (e && (e.morphs | 0)) || 0;     /* 异色位图：4 位 */
        const st = fishState({ lv: flv, w: 0, hours, weather, diet, rare: !!rare }, sky, lv);
        list.push({
          id, name: nameKey(id), spot, lv: flv, hours, weather, diet, rare: !!rare,
          got, bz, bm, sz: popcnt(bz), mf: popcnt(bm),
          pts: got ? 1 + popcnt(bz) + popcnt(bm) : 0,
          ok: st.ok, miss: st.miss || [], fog: !!st.fogNight,
        });
      };
      for (const k of sp.kinds) push(k.id, k.lv, k.hours, k.weather, k.diet, false);
      for (const r of sp.rares) push(r.id, r.lv, r.hours, r.weather, null, true);
    }
    const got = list.filter(x => x.got).length;
    const pts = list.reduce((a, x) => a + x.pts, 0);
    /* 体型 / 异色 分开盘一遍：这两项才是积分大头（351/390 分），
       只收品种最多 39 分，连「渔隐」的 117 分都摸不到 */
    const szN = [0, 0, 0, 0, 0], mfN = [0, 0, 0, 0];
    for (const x of list) {
      if (!x.got) continue;
      for (let i = 0; i < 5; i++) if ((x.bz >> i) & 1) szN[i]++;
      for (let i = 0; i < 4; i++) if ((x.bm >> i) & 1) mfN[i]++;
    }
    const szGot = szN.reduce((a, b) => a + b, 0);
    const mfGot = mfN.reduce((a, b) => a + b, 0);
    /* 每场进度按【积分】算，不按品种数：
       12 种全见过只值 12 分，满分要 120 分 —— 只写 12/12 会让人以为这口塘毕业了 */
    const spots = c.fishSpots.map(sp => {
      const name = (sp.name || '').replace(/垂钓$/, '') || sp.name;
      const mine = list.filter(x => x.spot === name);
      return {
        name, level: sp.level || 1,
        got: mine.filter(x => x.got).length, total: mine.length,
        pts: mine.reduce((a, x) => a + x.pts, 0), pmax: mine.length * FISH_PT_EACH,
      };
    }).sort((a, b) => (a.level - b.level) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      list, got, total: list.length, pts, max: list.length * FISH_PT_EACH, lv, sky, spots, baitOf,
      szN, mfN, szGot, mfGot,
      szMax: list.length * SZ_SHORT.length, mfMax: list.length * MF_SHORT.length,
    };
  }

  /* 点作业行（凡品·月泉湖垂钓）时游戏给它加 .selected，行文本里带钓场名；
     拿它去高亮下面那排钓场 chips —— 看哪行心里有数，不用自己对照 */
  function selectedSpot() {
    const c = S.content;
    if (!c || !c.fishSpots) return null;
    const rows = document.querySelectorAll('.arts-page button.ledger-row.selected');
    for (const row of rows) {
      const t = row.textContent || '';
      for (const sp of c.fishSpots) {
        const name = (sp.name || '').replace(/垂钓$/, '');
        if (name && t.indexOf(name) >= 0) return name;
      }
    }
    return null;
  }

  /* 建议去哪：把所有「现在能推进积分」的鱼按『多难碰上』加权，挑一个场
     · 天气限定 6 —— 天气可能几天才轮到一次，过了这村没这店
     · 时辰限定 2 —— 每天都有一回，但要干等
     · 全天     1 —— 什么时候去都有，不急
     · 稀有鱼  +2 —— 撞上就是赚
     **候选既包含「没钓到的品种」，也包含「钓到了但没满 10 分」的鱼** ——
     后者才是积分大头（351/390），漏掉它会得出「雾天别去钓雾隐鲶」这种鬼结论。 */
  const FISH_URGENT = x => (x.weather ? 6 : x.hours ? 2 : 1) + (x.rare ? 2 : 0);

  function fishAdvice(s) {
    if (!s) return null;
    const cand = s.list.filter(x => x.ok && (!x.got || x.pts < FISH_PT_EACH));
    if (!cand.length) return { none: true };
    const bySpot = {};
    for (const x of cand) (bySpot[x.spot] = bySpot[x.spot] || []).push(x);
    const lvOf = {};
    for (const sp of s.spots) lvOf[sp.name] = sp.level;
    const rows = Object.keys(bySpot).map(name => {
      const arr = bySpot[name].slice().sort((a, b) => FISH_URGENT(b) - FISH_URGENT(a));
      const urgs = arr.map(FISH_URGENT);
      return {
        name, arr,
        newN: arr.filter(x => !x.got).length,
        /* top = 这个场里最稀缺的那条机会（天气 6 > 时辰 2 > 全天 1，稀有 +2）。
           排序**先看 top 再看总分** —— 只按总分求和的话，月泉湖那种小场鱼多，
           会盖过「雾天专属鱼在若木深潭」这种真正过时不候的机会。 */
        top: urgs.length ? Math.max(...urgs) : 0,
        score: urgs.reduce((a, b) => a + b, 0),
        level: lvOf[name] || 1,
      };
    }).sort((a, b) => (b.top - a.top) || (b.score - a.score) || (b.newN - a.newN) || (a.level - b.level));
    return rows[0];
  }

  /* 这条鱼「为什么值得现在去」——给建议块第二行用的一句话标签 */
  function urgentTag(x) {
    const t = [];
    if (x.weather && x.weather.length) t.push(x.weather.map(w => WEATHER_CN[w] || w).join('/'));
    else if (x.hours && x.hours.length) t.push('仅' + x.hours.map(h => PHASE_CN[h] || h).join('/'));
    if (x.rare) t.push('稀有');
    if (x.got) t.push('差' + (FISH_PT_EACH - x.pts));
    return t.join('·');
  }

  /* 「晨 · 肉饵」「雨 · 全天」这种条件串 */
  function fishCond(x, baitOf) {
    const p = [];
    if (x.weather && x.weather.length) p.push(x.weather.map(w => WEATHER_CN[w] || w).join('/'));
    if (x.hours && x.hours.length) p.push(x.hours.map(h => PHASE_CN[h] || h).join('/'));
    if (!p.length) p.push('全天');
    const bait = x.diet ? baitOf(x.diet) : null;   /* 稀有鱼没有对口饵，别硬写 */
    if (bait) p.push(bait + '×' + BAIT_DRAW);      /* 带上倍数：这条鱼挂它权重 ×3 */
    else if (x.diet === 'omni') p.push('杂食');
    return p.join(' · ');
  }

  function renderArts(sel) {
    const s = albumStats();
    if (!s) return `<div class="b"><div class="empty">等待存档…</div></div>`;
    const pct = s.max ? Math.min(1, s.pts / s.max) : 0;
    /* 称号：当前档 + 下一档 */
    let cur = null, next = null;
    for (const t of FISH_TIERS) {
      const need = Math.ceil(t.pct * s.max);
      if (s.pts >= need) cur = { ...t, need };
      else { next = { ...t, need }; break; }
    }
    const tiers = FISH_TIERS.map(t => {
      const need = Math.ceil(t.pct * s.max);
      const cls = cur && cur.name === t.name ? 'now' : (next && next.name === t.name ? 'nx' : '');
      return `<span class="${cls}">${t.name} ${need}</span>`;
    }).join('<span style="opacity:.4">·</span>');
    const gapTxt = next
      ? `还差 <b>${next.need - s.pts}</b> 分称「${next.name}」`
      : (cur ? `已到顶「${cur.name}」` : '');
    const marks = FISH_TIERS.map(t => `<s style="left:${Math.round(t.pct * 100)}%"></s>`).join('');
    /* 场次条写【积分】不写品种数（12/12 会让人以为这口塘毕业了，其实才 62/120）；
       等级挪进 title —— 六个场排一行，多一个字就换行，面板就溢出 */
    const spots = s.spots.map(x => `<span class="${x.pts >= x.pmax ? 'done ' : ''}${sel === x.name ? 'on' : ''}"`
      + ` title="${esc(x.name)} · 钓鱼 ${x.level} 级 · ${x.pts}/${x.pmax} 分（${x.got}/${x.total} 种）">`
      + `${esc(x.name)} ${x.pts}/${x.pmax}${x.pts >= x.pmax ? ' ✓' : ''}</span>`).join('');
    /* 体型 5 档 / 异色 4 种挤成一行，各给「见到几种鱼」——省下来的高度留给缺口表 */
    const mmRow = () => {
      const cell = (label, n, tip) =>
        `<span class="${n ? '' : 'z'}" title="${tip}：${n} 种">${label}${n}</span>`;
      const sz = s.szN.map((n, i) => cell(SZ_SHORT[i], n, SZ_CN[i])).join('');
      const mf = s.mfN.map((n, i) => cell(MF_SHORT[i], n, MF_CN[i])).join('');
      return `<div class="mm" title="${SZ_TIP}；${MF_TIP}"><b>体型</b>${sz}`
        + `<b style="margin-left:7px">异色</b>${mf}`
        + `<span class="tot"><b>${s.szGot + s.mfGot}</b>/${s.szMax + s.mfMax}</span></div>`;
    };

    const miss = s.list.filter(x => !x.got);
    miss.sort((a, b) => (b.ok - a.ok)
      || ((a.miss.includes('lv') ? 1 : 0) - (b.miss.includes('lv') ? 1 : 0))
      || (a.lv - b.lv));
    const canNow = miss.filter(x => x.ok).length;
    /* 「可钓」得说清是靠什么能钓的：雾天专属鱼写「雾」，夜行鱼写「夜」，靠雾天替班挤进来的写「雾替」——
       以前一律只写「可钓」（雾天专属鱼没有任何提示）或一律写「·雾」（替班和专属混成一个词）。
       后缀不带「天」字：`可钓·雷雨天` 六个字会把这一列撑到横向滚动。 */
    const whyNow = x => {
      if (!x.ok || !s.sky) return '';
      if (x.weather && x.weather.includes(s.sky.weather)) return WEATHER_CN[s.sky.weather] || s.sky.weather;
      if (x.hours && x.hours.includes(s.sky.phase)) return PHASE_CN[s.sky.phase] || '';
      if (x.fog) return '雾替';
      return '';
    };
    const okTag = x => {
      const why = whyNow(x);
      const tip = x.fog ? '雾天替班：夜行鱼在非夜里的时辰也能上钩，权重 ×0.5'
        : why ? `当前天时正好符合它的上钩条件（${esc(why)}）` : '不分天气时辰，随时能钓';
      return `<span class="t t-ok" title="${tip}">可钓${why ? '·' + esc(why) : ''}</span>`;
    };
    const stTag = x => x.ok ? okTag(x)
      : x.miss.includes('lv') ? `<span class="t t-lv">差 ${x.lv - s.lv} 级</span>`
        : `<span class="t t-wait">等${x.miss.includes('wea')
          ? x.weather.map(w => WEATHER_CN[w] || w).join('/')
          : x.hours.map(h => PHASE_CN[h] || h).join('/')}</span>`;

    /* 未满分：见到了但还没凑满 10 分的鱼（缺体型 / 缺异色）。
       点了哪个作业行，那个场的鱼先排上来，其余按场次等级顺序 */
    const sIdx = {};
    s.spots.forEach((x, i) => { sIdx[x.name] = i; });
    const rank = x => (sel && x.spot === sel ? -1 : (sIdx[x.spot] ?? 9));
    const full = s.list.filter(x => x.got && x.pts < FISH_PT_EACH)
      .sort((a, b) => (rank(a) - rank(b)) || (a.pts - b.pts));

    const tab = ARTS.tab === 'full' ? 'full' : 'miss';
    const tg = (v, label) => `<button class="tg ${tab === v ? 'on' : ''}" data-atab="${v}">${label}</button>`;
    const curSpot = sel ? s.spots.find(x => x.name === sel) : null;
    const side = tab === 'full'
      ? (full.length
        ? (curSpot
          ? `<span class="now">${esc(curSpot.name)} 还缺 ${curSpot.pmax - curSpot.pts} 分</span>`
          : `<span class="now">${full.length} 条还没满 10 分</span>`)
        : `<span class="now">条条满分</span>`)
      : (miss.length
        ? `<span class="now">${canNow ? '现在能补 ' + canNow + ' 种' : '现在一条都补不了'}</span>`
        : `<span class="now">${s.total} 种都见过了</span>`);

    const fmtPts = n => `<span class="t ${n >= FISH_PT_EACH ? 't-ok' : 't-wait'}">${n}/${FISH_PT_EACH}</span>`;
    /* 该挂什么饵：客户端 ps() 里只有「鱼的食性 === 当前饵的食性」那一下乘 cs.draw(=3)，
       三种饵各对一种食性——糠饵(素) / 肉饵(荤) / 虾饵(底)，一份管 10 分钟。
       杂食鱼没有对口饵、稀有鱼走独立固定概率，两条都不吃这个加成，所以直接画「—」。 */
    const baitCell = x => {
      const nm = (!x.rare && x.diet && x.diet !== 'omni') ? s.baitOf(x.diet) : null;
      if (!nm) {
        return `<span class="zb" title="${x.rare
          ? '稀有鱼按固定概率上钩，挂饵不加成'
          : '杂食鱼没有对口饵（糠/肉/虾只对应素/荤/底），这条吃不到 ×3'}">—</span>`;
      }
      return `<span class="bt" title="挂${esc(nm)}（${esc(DIET_CN[x.diet] || x.diet)}）→ 这种鱼上钩权重 ×${BAIT_DRAW}；一份饵管 10 分钟">`
        + `${esc(nm)}<b>×${BAIT_DRAW}</b></span>`;
    };
    const table = tab === 'full'
      ? (full.length ? `<table>
        <thead><tr><th>鱼</th><th>钓场</th><th>现在</th>
          <th title="挂对口饵（糠饵/肉饵/虾饵）这条鱼的上钩权重 ×3；杂食鱼与稀有鱼不吃饵">饵</th>
          <th>体型</th><th>异色</th><th style="text-align:right">分</th></tr></thead>
        <tbody>${full.map(x => `<tr class="${sel === x.spot ? 'on' : ''}">
          <td class="n" title="需钓鱼 ${x.lv} 级">${esc(x.name)}${x.rare ? '<span class="r">稀有</span>' : ''}</td>
          <td class="m">${esc(x.spot)}</td>
          <td>${stTag(x)}</td>
          <td>${baitCell(x)}</td>
          <td class="m">${x.sz}/${SZ_SHORT.length}${x.sz >= SZ_SHORT.length ? ' ✓' : ''}</td>
          <td class="m">${x.mf}/${MF_SHORT.length}${x.mf >= MF_SHORT.length ? ' ✓' : ''}</td>
          <td style="text-align:right">${fmtPts(x.pts)}</td>
        </tr>`).join('')}</tbody>
      </table>` : `<div class="empty">全部 ${s.total} 条鱼都满分了</div>`)
      : (miss.length ? `<table>
        <thead><tr><th>鱼</th><th>钓场</th><th>级</th><th>条件</th><th style="text-align:right">现在</th></tr></thead>
        <tbody>${miss.map(x => `<tr class="${sel === x.spot ? 'on' : ''}">
          <td class="n">${esc(x.name)}${x.rare ? '<span class="r">稀有</span>' : ''}</td>
          <td class="m">${esc(x.spot)}</td>
          <td class="m">${x.lv}</td>
          <td class="m">${esc(fishCond(x, s.baitOf))}</td>
          <td style="text-align:right">${stTag(x)}</td>
        </tr>`).join('')}</tbody>
      </table>` : `<div class="empty">${s.total} 种都见过了</div>`);

    return `<div class="b">
      <div class="hd">
        <b>鱼谱 · 称号</b>
        <span class="st">已钓 <b>${s.got}</b>/${s.total} · 积分 <b>${s.pts}</b>/${s.max}</span>
      </div>
      <div class="bar"><i style="width:${(pct * 100).toFixed(1)}%"></i>${marks}</div>
      <div class="tiers">${tiers}<span class="gap">${gapTxt}</span></div>
      <div class="sp">${spots}</div>
      ${mmRow()}
      <div class="sec">${tg('full', `未满分 ${full.length}`)}${tg('miss', `缺品种 ${miss.length}`)}
        <span class="mut">品种 ${s.total} 分 · 体型异色 ${s.max - s.total} 分</span>
        ${side}</div>
      ${table}
    </div>`;
  }

  function buildArtsPanel() {
    const host = document.createElement('div');
    host.id = '__xl_arts_panel';
    host.style.cssText = 'flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden';
    const sh = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = ARTS_CSS;
    sh.appendChild(style);
    const box = document.createElement('div');
    box.setAttribute('data-k', 'box');
    sh.appendChild(box);
    /* 两页表格用事件委托切，重绘把按钮冲掉也不影响 */
    sh.addEventListener('click', (e) => {
      const b = e.target && e.target.closest && e.target.closest('[data-atab]');
      if (!b) return;
      const v = b.getAttribute('data-atab');
      if (!v || v === ARTS.tab) return;
      ARTS.tab = v;
      artsSig = '';
      updateArtsPanel();
    });
    artsHost = host;
  }

  /* 当前百艺页是哪门技艺：.arts-head-name 里的 <strong> 就是技艺名（钓鱼 / 种药 / 采矿…），
     游戏换页时这块文字跟着变，比拿整块头部文字做 include 稳。取不到才退回文字匹配，
     免得哪天头部结构一改，面板就整块不出来了。 */
  function artsSkillName(head) {
    const s = head && head.querySelector('.arts-head-name strong');
    const t = ((s && s.textContent) || '').trim();
    if (t) return t;
    const all = (head && head.textContent) || '';
    return /钓鱼/.test(all) ? '钓鱼' : /种药/.test(all) ? '种药' : '';
  }

  function updateArtsPanel() {
    const page = document.querySelector('.arts-page');
    const head = page && page.querySelector('.arts-head');
    /* 只有钓鱼这一页才有意义；切到烹饪/采药就藏起来，别串台 */
    if (!page || !head || artsSkillName(head) !== '钓鱼') {
      if (artsHost && artsHost.style.display !== 'none') artsHost.style.display = 'none';
      updateArtsAdvice(false);
      return;
    }
    if (!artsHost) buildArtsPanel();
    if (artsHost.parentElement !== page) page.appendChild(artsHost);
    if (artsHost.style.display === 'none') artsHost.style.display = '';
    const box = artsHost.shadowRoot.querySelector('[data-k=box]');
    const hh = artsHost.clientHeight;
    const s = albumStats();
    const sel = selectedSpot();
    updateArtsAdvice(true, s);
    const sig = s ? [s.got, s.pts, s.max, s.lv, s.spots.map(x => x.got).join(','),
      s.szGot, s.mfGot, s.sky && s.sky.wCN, s.sky && s.sky.pCN, sel || ''].join('|') : 'none';
    if (sig === artsSig && box.childElementCount) {
      fitArtsCard(box, hh);
      return;
    }
    artsSig = sig;
    box.innerHTML = renderArts(sel);
    fitArtsCard(box, hh);
  }

  /* 高度上限必须写在【真正带 overflow:auto 的那层】—— .b 上。
     以前写在 [data-k=box] 这层包装上，.b 自己没约束，高度被内容撑到 739px，
     外层的 overflow:visible + 宿主 overflow:hidden 直接把表格裁掉，滚轮当然滚不动。 */
  function fitArtsCard(box, hh) {
    const card = box && box.firstElementChild;
    if (!card || !hh) return;
    const v = hh + 'px';
    if (card.style.maxHeight !== v) card.style.maxHeight = v;
  }

  /* ---------- 「钓鱼」标题右边那块空地：现在该去哪 ----------
     .arts-head 是个 grid（图标 / 名字 / 等级 / 进度条），名字那格右边整片是空的。
     不动 grid 结构，只往 .arts-head 里绝对定位一块（.arts-head 给个 position:relative），
     左右边距从「标题右沿」和「等级左沿」现算，字号换行都不怕。 */
  const ADV_CSS = `
  :host{all:initial}
  *{box-sizing:border-box;font-family:Mulish,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif}
  .h{height:100%;display:flex;flex-direction:column;justify-content:center;gap:1px;overflow:hidden}
  .r1{display:flex;align-items:baseline;gap:5px;font-size:12px;color:#a89880;white-space:nowrap}
  .r1 b{font-size:16px;font-weight:700;color:#e0b96b;letter-spacing:.3px}
  .r2{font-size:11.5px;color:#8d8272;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .r2 b{color:#cfc0a2;font-weight:600}
  .r2 i{font-style:normal;color:#7a7263;font-size:10.5px;margin-left:3px}
  `;
  let advHost = null, advHtml = '';
  function buildAdvice() {
    const host = document.createElement('div');
    host.id = '__xl_arts_advice';
    host.style.cssText = 'position:absolute;pointer-events:none;overflow:hidden;z-index:3';
    const sh = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = ADV_CSS;
    sh.appendChild(style);
    const box = document.createElement('div');
    box.setAttribute('data-k', 'adv');
    sh.appendChild(box);
    advHost = host;
  }

  function renderAdvice(s) {
    const a = fishAdvice(s);
    if (!a) return '<div class="h"><div class="r1"><span>建议</span><span>等待存档…</span></div></div>';
    if (a.none) {
      /* 候选是「没钓到的 + 钓到没满分的」，所以「没有」= 这个天时哪个场都推不动 */
      const leftN = s.total - s.got, leftP = s.max - s.pts;
      if (!leftN && !leftP) {
        return `<div class="h">
          <div class="r1"><span>建议</span><span>鱼谱已满分</span></div>
          <div class="r2">39 种全收、条条 10 分，收工</div></div>`;
      }
      return `<div class="h">
        <div class="r1"><span>建议</span><span>这会儿没有能推进的</span></div>
        <div class="r2">${leftN ? `还缺 ${leftN} 种` : '品种齐了'}、${leftP} 分没拿满，全卡在天时或等级上</div></div>`;
    }
    const list = a.arr.slice(0, 2).map(x => {
      const t = urgentTag(x);
      return `<b>${esc(x.name)}</b>${t ? `<i>（${esc(t)}）</i>` : ''}`;
    }).join('<span style="color:#6a6353">、</span>');
    const more = a.arr.length > 2 ? `<i>等 ${a.arr.length} 条</i>` : '';
    return `<div class="h">
      <div class="r1"><span>建议现在去</span><b>${esc(a.name)}</b></div>
      <div class="r2">${list}${more}</div></div>`;
  }

  function updateArtsAdvice(show, s) {
    if (!show) {
      if (advHost && advHost.style.display !== 'none') advHost.style.display = 'none';
      return;
    }
    const head = document.querySelector('.arts-head');
    /* 名字那格（.arts-head-name）是个 grid：上面 STRONG 是技艺名、下面 SMALL 是道途。
       直接塞进这一格，用 position:absolute 贴右边，grid 布局一点不动。 */
    const nameEl = head && head.querySelector('.arts-head-name');
    if (!head || !nameEl) { if (advHost) advHost.style.display = 'none'; return; }
    if (!advHost) buildAdvice();
    /* React 重渲染可能把我们写的 position:relative 冲掉，每次顺手补上 */
    if (getComputedStyle(nameEl).position === 'static') nameEl.style.position = 'relative';
    if (advHost.parentElement !== nameEl) nameEl.appendChild(advHost);
    if (advHost.style.display === 'none') advHost.style.display = '';
    /* 让开「钓鱼」两个字：STRONG 是 block 撑满整格，只能量它文字本身的实际宽度 */
    let tw = 0;
    const strong = nameEl.querySelector('strong');
    const tn = strong && strong.firstChild;
    if (tn && tn.nodeType === 3) {
      const rg = document.createRange();
      rg.selectNodeContents(tn);
      tw = rg.getBoundingClientRect().width || 0;
    }
    advHost.style.left = Math.round(tw ? tw + 16 : 52) + 'px';
    advHost.style.right = '0px';
    advHost.style.top = '0px';
    advHost.style.height = '100%';
    const html = renderAdvice(s || albumStats());
    if (html !== advHtml) {
      advHtml = html;
      advHost.shadowRoot.querySelector('[data-k=adv]').innerHTML = html;
    }
  }

  let artsRaf = 0, artsUntil = 0;
  function pinArts(ms) {
    artsUntil = performance.now() + (ms || 700);
    if (artsRaf) return;
    const step = () => {
      updateArtsPanel();
      updateCavePanel();                  /* 切页签时两块面板一起跟上（互斥显示） */
      if (performance.now() < artsUntil) artsRaf = requestAnimationFrame(step);
      else artsRaf = 0;
    };
    artsRaf = requestAnimationFrame(step);
  }

  /* ============================================================
   * 9b. 百艺 · 洞府总览（下半区那块空地；钓鱼页让给鱼谱，其余页显示）
   *
   * 洞府状态全在存档 game.abode 里：已开地块 / 灵田 plots(含 readyAt) /
   * 土壤 / 禽舍畜栏 barns·stalls / 鱼塘 pond·cages / 工坊台 stations /
   * 聚灵阵 qiArray / 灾害 disaster，以及最关键的 project（正在营造的工程）。
   * 工程当前需求一律以 project 自带数字为准（服务器权威）。
   * 下面的配方常量抄自 stage-life 里的 BD(地块) / sO(等级基准) / uO(材料) /
   * pO(洞府岛配置)，只用来预览「下一级要什么」，不参与进度计算。
   * ============================================================ */
  const PARCEL_CN = {
    gate: '岛心', north: '松崖', northEast: '灵泉', southEast: '飞瀑',
    south: '南坪', southWest: '桃坞', northWest: '竹坡',
  };
  const PARCEL_ORDER = ['gate', 'north', 'northEast', 'southEast', 'south', 'southWest', 'northWest'];
  const PARCEL_TIER = { gate: 0, southEast: 1, south: 1, northEast: 2, southWest: 2, north: 3, northWest: 3 };
  const STATION_CN = { cauldron: '丹炉', stove: '灶台', forge: '锻造台', desk: '符案', workbench: '百工案' };
  const STATION_SKILL = { cauldron: 'alchemy', stove: 'cooking', forge: 'smithing', desk: 'talismans', workbench: 'crafting' };
  const BARN_CN = { coop: '禽舍', byre: '畜栏' };
  const PROJ_CN = {
    reach: '开拓地块', bed: '灵田', station: '工坊台', qiArray: '聚灵阵', soil: '土壤',
    barn: '禽畜舍', pond: '鱼塘', pavilion: '藏珍阁', fixture: '设施',
  };
  const FIXTURE_CN = { canal: '水渠', pest_array: '驱虫阵', greenhouse: '暖棚', levee: '堤' };
  const DISASTER_CN = { drought: '干旱', pests: '虫害', frost: '霜冻', flood: '洪涝' };

  /* sO：等级基准（灵石 / 工时 / 技能门槛）；uO：三级通用材料 */
  const CAVE_LV = [
    { stones: 1e4, hours: 4, level: 1, items: { pine_log: 1200, iron_ingot: 300 } },
    { stones: 25e3, hours: 12, level: 30, items: { bamboo: 2e3, darkiron_ingot: 480 } },
    { stones: 5e4, hours: 24, level: 45, items: { ancient_sandalwood: 3600, purple_gold_ingot: 790 } },
  ];
  const CAVE_SOIL = [
    { level: 15, stones: 1e3, hours: 2, items: { spirit_grass: 100 }, yieldPercent: 20 },
    { level: 30, stones: 3e3, hours: 8, items: { cloud_flower: 100, manure: 15 }, yieldPercent: 40 },
    { level: 45, stones: 6e3, hours: 24, items: { red_reishi: 100, manure: 40 }, yieldPercent: 60 },
  ];
  /* BD.site.beds：各地块设计总床位数（不是已建田数），土壤升级成本按它翻倍。
     已用存档 project 反核：飞瀑 2 块 → 云花 200 / 粪肥 30，与单份 100 / 15 完全吻合。 */
  const CAVE_BEDS = { gate: 4, north: 2, northEast: 2, southEast: 2, south: 3, southWest: 3, northWest: 2 };
  const CAVE_REACH = {
    1: { stones: 1e4, hours: 2, items: { pine_log: 1e3, birch_log: 1e3, iron_ingot: 350 } },
    2: { stones: 25e3, hours: 8, items: { bamboo: 1500, darkiron_ingot: 600, iron_ingot: 450 } },
    3: { stones: 5e4, hours: 24, items: { ancient_sandalwood: 1500, purple_gold_ingot: 700, darkiron_ingot: 470 } },
  };
  const CAVE_BED = { stones: 4e4, hours: 2, level: 40, items: { bamboo: 250, darkiron_ingot: 50 } };
  /* pO.stations 里各类工坊台自己的材料（灶台/禽舍/畜栏/鱼塘用通用 uO） */
  const CAVE_STATION_ITEMS = {
    cauldron: [{ iron_ingot: 300, spirit_grass: 1200 }, { darkiron_ingot: 550, red_reishi: 1700 }, { purple_gold_ingot: 1e3, nineleaf_ginseng: 2600 }],
    stove: CAVE_LV.map(x => x.items),
    forge: [{ iron_ingot: 280, quench_sand: 100 }, { darkiron_ingot: 560, steel_sand: 170 }, { purple_gold_ingot: 1e3, dark_crystal_sand: 280 }],
    desk: [{ pine_log: 1100, talisman_paper: 600, cinnabar: 20 }, { bamboo: 2e3, talisman_paper: 1500, cinnabar: 50 }, { ancient_sandalwood: 3600, talisman_paper: 3e3, cinnabar: 95 }],
    workbench: [{ birch_log: 1e3, grass_silk: 260 }, { bamboo: 2e3, reishi_silk: 430 }, { ancient_sandalwood: 3600, ginseng_silk: 720 }],
  };

  const CAVE_CSS = ARTS_CSS + `
  .g{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:2px 12px;margin-top:3px}
  .g .it{display:flex;align-items:baseline;gap:5px;font-size:11.5px;white-space:nowrap;overflow:hidden}
  .g .it .k{color:#8d8272;flex:none}
  .g .it .v{color:#f3ead8;font-weight:600}
  .g .it .nx{color:#a89880;font-size:10.5px;margin-left:auto;overflow:hidden;text-overflow:ellipsis}
  .pill{display:inline-block;padding:0 5px;border-radius:3px;font-size:10.5px;line-height:15px;white-space:nowrap}
  .p-ok{background:#1c3427;color:#8fd6a8}
  .p-wait{background:#332c1c;color:#d6bd85}
  .p-bad{background:#332224;color:#d0939a}
  .mat{display:flex;flex-wrap:wrap;gap:1px 10px;font-size:11px;color:#b9a888}
  .mat b{color:#f3ead8;font-weight:500}
  .mat .lack{color:#d0939a}
  .mat .done{color:#8fd6a8}
  .big{font-size:14px;color:#e0b96b;font-weight:700}
  .sub{font-size:11px;color:#8d8272;margin-top:1px}
  .warn{color:#d6bd85}
  `;
  let caveHost = null, caveSig = '';
  const CAVE = { tab: 'build' };      /* build 总览 · upgrade 升级 · produce 生产 */

  function buildCavePanel() {
    const host = document.createElement('div');
    host.id = '__xl_cave_panel';
    /* order 锁死在最后：游戏每秒重绘会把 field-overview(灵田列表) 重新插到我们后面，
       光靠 appendChild 会被挤到灵田「上方」的夹缝里。flex order 不受 DOM 顺序影响，
       也不用每秒跟 React 抢节点位置（那样会一跳一跳的）。 */
    host.style.cssText = 'flex:1 1 auto;min-height:0;order:999;display:flex;flex-direction:column;overflow:hidden';
    const sh = host.attachShadow({ mode: 'open' });
    const st = document.createElement('style');
    st.textContent = CAVE_CSS;
    sh.appendChild(st);
    const box = document.createElement('div');
    box.setAttribute('data-k', 'box');
    sh.appendChild(box);
    sh.addEventListener('click', (e) => {
      const b = e.target && e.target.closest && e.target.closest('[data-ctab]');
      if (!b) return;
      const v = b.getAttribute('data-ctab');
      if (!v || v === CAVE.tab) return;
      CAVE.tab = v; caveSig = '';
      updateCavePanel();
    });
    caveHost = host;
  }

  /* 判工程类型：照抄客户端 Dd()，顺序不能乱 */
  function projKind(p) {
    if (p.bed !== undefined) return 'bed';
    if (p.station !== undefined) return 'station';
    if (p.qiArray) return 'qiArray';
    if (p.soil) return 'soil';
    if (p.barn !== undefined) return 'barn';
    if (p.pond) return 'pond';
    if (p.pavilion) return 'pavilion';
    if (p.fixture !== undefined) return 'fixture';
    return 'reach';
  }
  function projTarget(p, k) {
    const pc = PARCEL_CN[p.parcel] || p.parcel || '—';
    const L = p.level != null ? ' → L' + p.level : '';
    if (k === 'reach') return pc + ' · 开地块';
    if (k === 'soil') return pc + ' · 土壤' + L;
    if (k === 'bed') return '灵田 +1 块';
    if (k === 'station') return (STATION_CN[p.station] || p.station || '工坊台') + L;
    if (k === 'barn') return (BARN_CN[p.barn] || p.barn || '禽畜舍') + L;
    if (k === 'pond') return '鱼塘' + L;
    if (k === 'qiArray') return '聚灵阵' + L;
    if (k === 'pavilion') return '藏珍阁';
    if (k === 'fixture') return FIXTURE_CN[p.fixture] || p.fixture || '设施';
    return pc;
  }
  /* 已交材料：把品质变体 xxx_q_rare 也算进去（客户端 Cd） */
  function caveDelivered(got, id) {
    let n = 0;
    for (const k of Object.keys(got || {})) if (k === id || k.startsWith(id + '_q_')) n += got[k] || 0;
    return n;
  }
  function caveHave(id) {
    const g = S.game;
    if (!g) return 0;
    const st = g.storage || {}, iv = g.inventory || {};
    const keys = new Set([...Object.keys(st), ...Object.keys(iv)]);
    let n = 0;
    for (const k of keys) if (k === id || k.startsWith(id + '_q_')) n += (st[k] || 0) + (iv[k] || 0);
    return n;
  }
  const caveSkillLv = (s) => levelOf((S.game && S.game.skills && S.game.skills[s]) || 0);
  const caveStones = () => (S.game && S.game.currency && S.game.currency.spiritStones) || 0;
  function caveSkillCN(s) { return (typeof SKILL_CN !== 'undefined' && SKILL_CN[s]) || zhName(s); }
  /* 下一级还差什么：返回缺失原因数组（空 = 条件齐） */
  function caveMissing(cost, skill) {
    const miss = [];
    if (cost.stones > caveStones()) miss.push({ text: '缺灵石 ' + gold(cost.stones - caveStones()) });
    for (const k of Object.keys(cost.items || {})) {
      const q = cost.items[k] - caveHave(k);
      if (q > 0) miss.push({ text: '缺' + zhName(k) + ' ' + nf(q) });
    }
    if (skill && cost.level && caveSkillLv(skill) < cost.level) miss.push({ text: '需' + caveSkillCN(skill) + ' ' + cost.level + ' 级' });
    return miss;
  }
  /* 材料行直接亮现有/需求/缺量；库存截到需求，够了显示 齐/齐，不显示 500/450 */
  const caveMatHtml = (items) => Object.keys(items || {}).map(k => {
    const need = items[k], lack = Math.max(0, need - caveHave(k)), have = need - lack;
    return `<span class="${lack > 0 ? 'lack' : 'done'}">${esc(zhName(k))} <b>${nf(have)}/${nf(need)}</b>${lack > 0 ? ' 缺' + nf(lack) : ' ✓'}</span>`;
  }).join('');

  /* ---- 总览：营造工程 + 设施等级 ---- */
  function caveBuild(a) {
    if (!a) return '<div class="empty">还没读到洞府存档…进游戏后自动出现。</div>';
    const now = Date.now();
    let s = '';
    const p = a.project;
    if (p) {
      const k = projKind(p), target = projTarget(p, k);
      const total = (p.hours || 0) * 3600000;
      const end = p.startedAt ? p.startedAt + total : null;
      const need = p.items || {}, got = p.delivered || {};
      const lack = Object.keys(need).filter(id => need[id] - caveDelivered(got, id) > 0);
      const done = !!end && now >= end;
      const state = lack.length ? '待交料' : (done ? '已完工 · 待结算' : '营造中');
      const pct = end && end > p.startedAt ? Math.max(0, Math.min(1, (now - p.startedAt) / (end - p.startedAt))) : 0;
      s += `<div class="hd"><b>${esc(PROJ_CN[k] || '营造')} · ${esc(target)}</b>`
        + `<span class="st"><span class="pill ${lack.length ? 'p-wait' : (done ? 'p-ok' : 'p-wait')}">${state}</span></span></div>`;
      if (end) {
        s += `<div class="bar"><i data-bar="${p.startedAt},${end}" style="width:${(pct * 100).toFixed(1)}%"></i></div>`;
        s += `<div class="tiers"><span>已营造 <b>${nf((now - p.startedAt) / 3600000, 1)}</b> / ${nf(p.hours || 0, 1)} 时</span>`
          + `<span class="gap" data-eta="${end}">${done ? '已完成' : '剩 ' + dur(end - now)}</span></div>`;
      } else {
        s += '<div class="sub">工程尚未开工（先交齐材料）</div>';
      }
      if (Object.keys(need).length || p.stones) {
        s += '<div class="mat">' + Object.keys(need).map(id => {
          const d = caveDelivered(got, id), q = need[id] - d;
          return `<span class="${q > 0 ? 'lack' : 'done'}">${esc(zhName(id))} <b>${nf(d)}/${nf(need[id])}</b>${q > 0 ? ' 欠 ' + nf(q) : ' ✓'}</span>`;
        }).join('')
          + (p.stones ? `<span>灵石 <b>${gold(p.stones)}</b></span>` : '')
          + (lack.length ? '<span class="lack">交齐材料才计时</span>' : '')
          + '</div>';
      }
    } else {
      s += '<div class="hd"><b>洞府 · 当前没有营造工程</b><span class="st">空闲</span></div>';
      s += '<div class="sub">去洞府找「洞府管家」起新工程；下面这些是现有设施。</div>';
    }
    /* 设施等级概览 */
    const plots = a.plots || [], opened = a.opened || [], soil = a.soil || {};
    const barns = a.barns || {}, stations = a.stations || {};
    const unopened = PARCEL_ORDER.filter(x => x !== 'gate' && !opened.includes(x)).map(x => PARCEL_CN[x]);
    const g = [];
    const put = (k, v, nx) => g.push(`<div class="it"><span class="k">${k}</span><span class="v">${v}</span><span class="nx">${nx || ''}</span></div>`);
    put('灵田', plots.length + ' 块', '可收 ' + plots.filter(x => x.crop && x.readyAt <= now).length);
    put('已开地块', opened.length + ' / 7', unopened.length ? '未开 ' + unopened.join('·') : '全开');
    put('聚灵阵', 'L' + (a.qiArray || 0), '灵气 ×' + (1.2 + Math.min(a.qiArray || 0, 5) * 0.1).toFixed(2));
    put('鱼塘', 'L' + (a.pond || 0), '鱼篓 ' + (a.cages || []).length);
    put('禽舍', 'L' + (barns.coop || 0), '栏位 ' + ((barns.coop || 0) * 2));
    put('畜栏', 'L' + (barns.byre || 0), '栏位 ' + ((barns.byre || 0) * 2));
    for (const k of Object.keys(STATION_CN)) put(STATION_CN[k], 'L' + (stations[k] || 0), stations[k] ? '' : '未建');
    for (const k of PARCEL_ORDER) if (soil[k]) put(PARCEL_CN[k] + ' 土', 'L' + soil[k], '产量 +' + (k && CAVE_SOIL[soil[k] - 1] ? CAVE_SOIL[soil[k] - 1].yieldPercent : soil[k] * 20) + '%');
    s += `<div class="sec"><b>设施等级</b><span class="now">共 ${g.length} 项</span></div><div class="g">${g.join('')}</div>`;
    return s;
  }

  /* ---- 升级：下一级要什么 ---- */
  function caveUpgrade(a) {
    if (!a) return '<div class="empty">还没读到洞府存档…</div>';
    const rows = [];
    const opened = a.opened || [], soil = a.soil || {};
    /* 未开地块：reachCosts 按 tier */
    for (const id of PARCEL_ORDER) {
      if (id === 'gate' || opened.includes(id)) continue;
      const c = CAVE_REACH[PARCEL_TIER[id] || 1];
      if (c) rows.push({ name: '开拓 · ' + PARCEL_CN[id], cur: '未开', next: 'tier ' + (PARCEL_TIER[id] || 1), cost: c, skill: null, note: '' });
    }
    /* 土壤：基准配方，实际按该地块灵田数翻倍 */
    for (const id of PARCEL_ORDER) {
      if (id !== 'gate' && !opened.includes(id)) continue;
      const lv = soil[id] || 0, c = CAVE_SOIL[lv];
      if (c) {
        const n = CAVE_BEDS[id] || 1;        /* 客户端 zd()：成本 × 该地块设计床位数 */
        const cost = Object.assign({}, c, {
          stones: c.stones * n,
          items: Object.fromEntries(Object.entries(c.items).map(([k, v]) => [k, v * n])),
        });
        rows.push({ name: PARCEL_CN[id] + ' · 土壤', cur: 'L' + lv, next: 'L' + (lv + 1),
          cost, skill: 'farming', note: '按 ' + n + ' 块灵田折算' });
      }
    }
    /* 工坊台 */
    for (const k of Object.keys(STATION_CN)) {
      const lv = (a.stations || {})[k] || 0, c = CAVE_LV[lv];
      if (!c) continue;
      const it = (CAVE_STATION_ITEMS[k] || CAVE_LV.map(x => x.items))[lv] || c.items;
      rows.push({ name: STATION_CN[k], cur: 'L' + lv, next: 'L' + (lv + 1),
        cost: Object.assign({}, c, { items: it }), skill: STATION_SKILL[k], note: '' });
    }
    /* 禽舍 / 畜栏 / 鱼塘 */
    for (const k of Object.keys(BARN_CN)) {
      const lv = (a.barns || {})[k] || 0, c = CAVE_LV[lv];
      if (c) rows.push({ name: BARN_CN[k], cur: 'L' + lv, next: 'L' + (lv + 1) + '（+' + 2 + ' 栏位）', cost: c, skill: 'husbandry', note: '' });
    }
    const pondLv = a.pond || 0, pondC = CAVE_LV[pondLv];
    if (pondC) rows.push({ name: '鱼塘', cur: 'L' + pondLv, next: 'L' + (pondLv + 1) + '（+2 鱼篓）', cost: pondC, skill: 'fishing', note: '' });
    /* 灵田扩建 */
    if ((a.plots || []).length < 6) rows.push({ name: '灵田 · 扩建', cur: (a.plots || []).length + ' 块',
      next: '+1 块', cost: CAVE_BED, skill: 'farming', note: '' });
    if (!rows.length) return '<div class="empty">所有设施都已满级。</div>';
    let s = `<div class="sec"><b>可升级 ${rows.length} 项</b><span class="now">按当前存档估算</span></div>`;
    s += '<table><thead><tr><th>项目</th><th>下一级</th><th>灵石 / 工时</th><th>门槛</th><th>状态</th></tr></thead><tbody>';
    for (const r of rows) {
      const miss = caveMissing(r.cost, r.skill);
      const pill = !miss.length ? '<span class="pill p-ok">条件齐</span>'
        : `<span class="pill p-bad" title="${esc(miss.map(x => x.text).join('、'))}">${esc(miss[0].text)}${miss.length > 1 ? ' +' + (miss.length - 1) : ''}</span>`;
      const mats = caveMatHtml(r.cost.items);
      s += `<tr><td title="${esc(r.note || '')}">${esc(r.name)}`
        + `<div class="mat" style="white-space:normal;font-size:10.5px;line-height:1.35">${mats}</div></td>`
        + `<td class="n">${esc(r.cur)} → ${esc(r.next)}</td>`
        + `<td class="m">${gold(r.cost.stones)} · ${nf(r.cost.hours)} 时</td>`
        + `<td class="m">${r.skill && r.cost.level ? esc(caveSkillCN(r.skill)) + ' ' + r.cost.level + ' 级' : '—'}</td>`
        + `<td>${pill}</td></tr>`;
    }
    s += '</tbody></table>';
    s += '<div class="sub">配方取自游戏内容表；土壤已按各地块设计床位数折算（岛心4 / 松崖2 / 灵泉2 / 飞瀑2 / 南坪3 / 桃坞3 / 竹坡2）。库存 = 随身 + 仓库 + 品质变体；正在营造的工程以「总览」页存档数字为准。</div>';
    return s;
  }

  /* ---- 生产：灵田 / 养殖 / 鱼篓 / 灾害 ---- */
  function caveProduce(a) {
    if (!a) return '<div class="empty">还没读到洞府存档…</div>';
    const now = Date.now();
    let s = '';
    const plots = a.plots || [];
    const ripe = plots.filter(x => x.crop && x.readyAt <= now).length;
    const nextRipe = plots.filter(x => x.crop && x.readyAt > now).map(x => x.readyAt).sort((x, y) => x - y)[0];
    s += `<div class="sec"><b>灵田 ${plots.length} 块</b><span class="now">可收 ${ripe} 块</span></div>`;
    const crop = plots.find(x => x.crop);
    s += `<div class="mat"><span>在种 <b>${crop ? esc(zhName(crop.crop)) : '—'}</b></span>`
      + `<span>轮次 <b>${crop ? nf(crop.rounds || 0) : '—'}</b></span>`
      + (nextRipe ? `<span>最近成熟 <b data-eta="${nextRipe}">剩 ${dur(nextRipe - now)}</b></span>` : '')
      + (ripe ? '<span class="done">已有可收，回洞府收取</span>' : '') + '</div>';
    const stalls = a.stalls || {};
    /* 栏舍按客户端 Dy() 的口径算，不能只看「入栏超过产出间隔」：
         产出个数 = min(上限, floor((现在 − 入栏 − 成长) / 间隔)) + 额外喂养次数(fed)
         待收     = 产出个数 − 已收(taken)
       禽舍：成长 4 时 / 每 2 时一个 / 每只上限 4；畜栏：8 时 / 每 4 时 / 上限 4。
       以前漏了成长、上限和 taken，收完之后面板还在喊「可收」，属于误报。 */
    const BARN_RULE = {
      coop: { grow: 4 * 3600000, every: 2 * 3600000, cap: 4 },
      byre: { grow: 8 * 3600000, every: 4 * 3600000, cap: 4 },
    };
    for (const k of Object.keys(BARN_CN)) {
      const arr = stalls[k] || [];
      const rule = BARN_RULE[k];
      const cnt = {};
      let wait = 0, readyN = 0, firstIn = null, firstDone = null, raw = [];
      for (const x of arr) {
        const n = zhName(x.beast); cnt[n] = (cnt[n] || 0) + 1;
        if (x.at == null) continue;
        const fedN = Array.isArray(x.fed) ? x.fed.length : 0;
        const laid = Math.min(rule.cap, Math.max(0, Math.floor((now - x.at - rule.grow) / rule.every))) + fedN;
        const w = Math.max(0, laid - (x.taken || 0));
        wait += w; if (w > 0) readyN++;
        if (firstIn == null || x.at < firstIn) firstIn = x.at;
        const done = x.at + rule.grow + rule.cap * rule.every;   /* 出栏/满产时刻 */
        if (firstDone == null || done < firstDone) firstDone = done;
        raw.push(`${x.beast} at=${new Date(x.at).toLocaleString('zh-CN')} taken=${x.taken || 0} fed=${fedN} 待收=${w}`);
      }
      const tip = raw.length ? esc(raw.join('\n')) : '';
      s += `<div class="sec" title="${tip}"><b>${BARN_CN[k]} ${arr.length} 位</b>`
        + `<span class="now">${wait > 0 ? '待收 ' + wait + ' 个' : (arr.length ? '暂无' : '空栏')}</span></div>`;
      s += `<div class="mat">`
        + `<span>${Object.keys(cnt).map(n => esc(n) + ' ×' + cnt[n]).join('　') || '空栏'}</span>`
        + (firstIn != null ? `<span>最早入栏 <b>${nf((now - firstIn) / 3600000, 1)} 时前</b></span>` : '')
        + (firstDone != null && wait === 0
          ? `<span>下一只 <b data-eta="${firstDone}">${firstDone <= now ? '已满产' : '剩 ' + dur(firstDone - now)}</b></span>` : '')
        + (wait > 0 ? `<span class="done">${readyN} 位可收</span>` : '') + '</div>';
    }
    const cages = a.cages || [];
    const fishCnt = {};
    for (const c of cages) { const n = zhName(c.fish); fishCnt[n] = (fishCnt[n] || 0) + 1; }
    const firstFish = cages.map(c => (c.at || 0) + 48 * 3600000).sort((x, y) => x - y)[0];
    s += `<div class="sec"><b>鱼篓 ${cages.length} 个</b><span class="now">${firstFish && firstFish <= now ? '有鱼可收' : '养鱼中'}</span></div>`;
    s += `<div class="mat"><span>${Object.keys(fishCnt).map(n => esc(n) + ' ×' + fishCnt[n]).join('　') || '空篓'}</span>`
      + (firstFish ? `<span>最早长成 <b data-eta="${firstFish}">${firstFish <= now ? '已长成' : '剩 ' + dur(firstFish - now)}</b></span>` : '') + '</div>';
    const d = a.disaster;
    if (d && d.endsAt > now) {
      s += `<div class="sec"><b>灾害 · ${esc(DISASTER_CN[d.disaster] || d.disaster)}</b><span class="now" data-eta="${d.endsAt}">剩 ${dur(d.endsAt - now)}</span></div>`;
      s += `<div class="mat"><span class="warn">影响 ${nf(d.beds || 0)} 块灵田${d.disaster === 'drought' ? ' · 生长速度 ×0.8' : ''}</span>`
        + `<span>可建「${esc(FIXTURE_CN[d.disaster] || '对应设施')}」抵御</span></div>`;
    }
    return s;
  }

  function renderCave(a) {
    const tab = (k, label) => `<button class="tg ${CAVE.tab === k ? 'on' : ''}" data-ctab="${k}">${label}</button>`;
    const bar = `<div class="sec">${tab('build', '总览')}${tab('upgrade', '升级')}${tab('produce', '生产')}`
      + `<span class="now">${CAVE.tab === 'upgrade' ? '下一级预览' : (CAVE.tab === 'produce' ? '实时状态' : '营造进度')}</span></div>`;
    const body = CAVE.tab === 'upgrade' ? caveUpgrade(a) : (CAVE.tab === 'produce' ? caveProduce(a) : caveBuild(a));
    return `<div class="b">${bar}${body}</div>`;
  }

  /* 只改时间/进度条，不整块重绘——滚动位置不会每秒被重置 */
  function patchCaveTimes() {
    if (!caveHost) return;
    const sh = caveHost.shadowRoot, now = Date.now();
    sh.querySelectorAll('[data-eta]').forEach(el => {
      const t = +el.dataset.eta;
      if (t > 0) el.textContent = t <= now ? '已完成' : '剩 ' + dur(t - now);
    });
    sh.querySelectorAll('[data-bar]').forEach(el => {
      const q = el.dataset.bar.split(',').map(Number);
      const p = q[1] > q[0] ? Math.max(0, Math.min(1, (now - q[0]) / (q[1] - q[0]))) : 1;
      el.style.width = (p * 100).toFixed(1) + '%';
    });
  }
  function fitCaveCard(box, hh) {
    const card = box && box.firstElementChild;
    if (!card || !hh) return;
    const v = hh + 'px';
    if (card.style.maxHeight !== v) card.style.maxHeight = v;
  }
  function updateCavePanel() {
    const page = document.querySelector('.arts-page');
    const head = page && page.querySelector('.arts-head');
    /* 只在「种药」页露脸：灵田 / 土壤 / 禽畜 / 鱼塘 / 工坊台全在洞府，
       采矿、采药、伐木这些页看这块总览没用，别白占人家半屏空地。 */
    const farming = artsSkillName(head) === '种药';
    /* 钓鱼页让给鱼谱，其余页干脆空着；异常态（登录/进游戏/被顶号）也不露脸 */
    if (!page || !head || !farming || !WORLD.on) {
      if (caveHost && caveHost.style.display !== 'none') caveHost.style.display = 'none';
      return;
    }
    if (!caveHost) buildCavePanel();
    if (caveHost.parentElement !== page) page.appendChild(caveHost);
    if (caveHost.style.display === 'none') caveHost.style.display = '';
    const g = S.game, a = g && g.abode;
    const box = caveHost.shadowRoot.querySelector('[data-k=box]');
    const hh = caveHost.clientHeight;
    const sig = [CAVE.tab, a ? [
      a.site, (a.opened || []).join(','), (a.beds || []).length,
      (a.plots || []).map(x => x.readyAt).join(','), a.qiArray, a.pond,
      JSON.stringify(a.soil || {}), JSON.stringify(a.barns || {}), JSON.stringify(a.stations || {}),
      (a.cages || []).length, JSON.stringify(a.project || null), JSON.stringify(a.disaster || null),
      (a.stalls && a.stalls.coop || []).length, (a.stalls && a.stalls.byre || []).length,
    ].join('|') : 'none', caveStones()].join('~');
    if (sig === caveSig && box.childElementCount) { patchCaveTimes(); fitCaveCard(box, hh); return; }
    caveSig = sig;
    box.innerHTML = renderCave(a);
    fitCaveCard(box, hh);
  }

  /* ============================================================
   * 天时小窗：点游戏顶栏那个「雾 · 昏」按钮时，在它左边弹出钓鱼页
   * —— 独立 shadow root，跟主面板互不影响；游戏自己那个「三日预报」还会照常开，
   *    所以小窗固定贴按钮左侧，别挡住它。
   * ============================================================ */
  const SKY_CSS = `
  .skywrap{position:fixed;width:430px;max-width:calc(100vw - 24px);max-height:calc(100vh - 70px);
    display:flex;flex-direction:column;background:#0b0f16f7;border:1px solid #2b3648;border-radius:10px;
    overflow:hidden;box-shadow:0 10px 30px #000000aa;
    font:12px/1.5 "Microsoft YaHei",system-ui,sans-serif;color:#dfe6f2;pointer-events:auto}
  /* 开合只有这 110ms 的淡入——不许等数据，数据在开之前就备好了 */
  .skywrap.in{animation:skyin .11s ease-out both}
  @keyframes skyin{from{opacity:0;transform:translateY(-5px)}to{opacity:1;transform:none}}
  .skywrap .hd{cursor:move}
  .skywrap.dragging{opacity:.94;box-shadow:0 14px 40px #000000cc}
  .skywrap .body{max-height:calc(100vh - 122px)}
  `;
  const SKY = { root: null, shadow: null, wrap: null, body: null, open: false };

  function buildSkyUI() {
    if (SKY.root) return;
    const host = document.createElement('div');
    host.id = '__xl_sky_host';
    host.style.cssText = 'position:fixed;z-index:2147482999;inset:0;pointer-events:none;display:none';
    const sh = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS + SKY_CSS;
    sh.appendChild(style);
    const wrap = el('div', 'skywrap');
    wrap.innerHTML = `<div class="hd"><b>天时 · 钓鱼</b><span class="sub" data-k="skysub"></span>
        <button data-act="skyclose" title="关闭">✕</button></div>
      <div class="body" data-k="skybody"></div>`;
    sh.appendChild(wrap);
    document.documentElement.appendChild(host);
    SKY.root = host; SKY.shadow = sh; SKY.wrap = wrap;
    SKY.body = wrap.querySelector('[data-k=skybody]');
    wrap.addEventListener('click', (e) => {
      const raw = e.target;
      if (!raw || !raw.closest) return;
      const t = raw.closest('[data-act]');
      if (!t) return;
      const act = t.getAttribute('data-act');
      if (act === 'skyclose') { toggleSky(false); return; }
      if (act === 'forder') { FSH.order = t.getAttribute('data-v') === 'sky' ? 'sky' : 'ev'; renderSky(true); return; }
      if (act === 'sort') {
        const tid = t.getAttribute('data-t'), k = t.getAttribute('data-k');
        if (!tid || !k) return;
        const cur = sortOf(tid);
        MKT.sort[tid] = (cur.k === k) ? { k, d: -(cur.d || -1) } : { k, d: k === 'name' ? 1 : -1 };
        saveMktFilter();
        renderSky();
        render(false);
      }
    });
    /* 小窗里的滚动别把游戏页面带着滚 */
    wrap.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });

    /* ---- 拖动：按住标题栏挪，松手记住位置；双击标题栏恢复「贴天气按钮」 ---- */
    wrap.addEventListener('mousedown', (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('button')) return;        /* 关按钮不触发拖动 */
      if (!t.closest('.hd')) return;          /* 只有标题栏能拖 */
      const r = wrap.getBoundingClientRect();
      skyDrag = { dx: e.clientX - r.left, dy: e.clientY - r.top, moved: false };
      wrap.classList.add('dragging');
      e.preventDefault();
    });
    wrap.addEventListener('dblclick', (e) => {
      const t = e.target;
      if (!t || !t.closest || !t.closest('.hd') || t.closest('button')) return;
      SKY.pos = null;
      try { localStorage.removeItem(SKY_POS_KEY); } catch { }
      placeSky();
    });
    bindSkyDrag();
  }

  /* 记录拖动后的位置：有它就按它摆，没有才贴天气按钮 */
  const SKY_POS_KEY = 'xl_sky_pos';
  let skyDrag = null, skyDragBound = false;
  try {
    const p = JSON.parse(localStorage.getItem(SKY_POS_KEY) || 'null');
    if (p && typeof p.left === 'number' && typeof p.top === 'number') SKY.pos = p;
  } catch { }

  function bindSkyDrag() {
    if (skyDragBound) return;
    skyDragBound = true;
    window.addEventListener('mousemove', (e) => {
      if (!skyDrag || !SKY.wrap) return;
      skyDrag.moved = true;
      const w = SKY.wrap.offsetWidth, h = SKY.wrap.offsetHeight;
      const left = Math.max(0, Math.min(window.innerWidth - w - 4, e.clientX - skyDrag.dx));
      const top = Math.max(0, Math.min(window.innerHeight - h - 4, e.clientY - skyDrag.dy));
      SKY.wrap.style.left = Math.round(left) + 'px';
      SKY.wrap.style.top = Math.round(top) + 'px';
    });
    window.addEventListener('mouseup', () => {
      if (!skyDrag) return;
      const moved = skyDrag.moved;
      skyDrag = null;
      if (SKY.wrap) SKY.wrap.classList.remove('dragging');
      if (!moved || !SKY.wrap) return;
      const r = SKY.wrap.getBoundingClientRect();
      SKY.pos = { left: Math.round(r.left), top: Math.round(r.top) };
      try { localStorage.setItem(SKY_POS_KEY, JSON.stringify(SKY.pos)); } catch { }
      /* 拖完松手会补一个 click，若不挡掉会被判成「点了外面」把窗关了 */
      SKY.suppressClick = true;
    });
    /* 下一次按下先解除抑制，免得真把它吃掉了 */
    document.addEventListener('mousedown', () => { SKY.suppressClick = false; }, true);
  }

  /* 主面板占的那块地：小窗要是钻到它底下会被盖住（面板 z-index 更高） */
  function panelRect() {
    try {
      const w = UI.shadow && UI.shadow.querySelector('.wrap');
      if (!w) return null;
      const r = w.getBoundingClientRect();
      return r.width > 20 && r.height > 20 ? r : null;
    } catch { return null; }
  }

  function placeSky() {
    if (!SKY.wrap) return;
    const w = SKY.wrap.offsetWidth, h = SKY.wrap.offsetHeight;
    /* 用户拖过就按记住的位置摆，只负责夹回视口内 */
    if (SKY.pos) {
      SKY.wrap.style.left = Math.round(Math.max(2, Math.min(window.innerWidth - w - 2, SKY.pos.left))) + 'px';
      SKY.wrap.style.top = Math.round(Math.max(2, Math.min(window.innerHeight - h - 2, SKY.pos.top))) + 'px';
      return;
    }
    const VW = window.innerWidth, VH = window.innerHeight;
    const pnl = panelRect();
    const clash = (l, t) => !!pnl && l < pnl.right + 8 && l + w > pnl.left - 8 && t < pnl.bottom + 8 && t + h > pnl.top - 8;
    const fitW = l => l >= 4 && l + w <= VW - 4;
    const clampT = t => Math.round(Math.max(4, Math.min(VH - h - 4, t)));

    /* 候选位置按优先级排：先贴游戏天时窗右边，其次左边，最后退到天气按钮旁边 */
    const cands = [];
    const gw0 = document.querySelector('.sky-now');
    const gw = gw0 ? (gw0.closest('.window-body') || gw0.parentElement) : null;
    if (gw) {
      const gr = gw.getBoundingClientRect();
      if (gr.width && gr.height) {
        cands.push([gr.right + 10, gr.top]);
        cands.push([gr.left - 10 - w, gr.top]);
      }
    }
    const btn = document.querySelector('button.sky-status');
    const r = btn ? btn.getBoundingClientRect() : null;
    if (r) {
      cands.push([r.left - w - 10, r.top - 4]);        /* 按钮左侧，右边留给游戏自己的预报 */
      cands.push([r.right - w, r.bottom + 8]);         /* 再不行就挂按钮下面、右对齐 */
    }
    if (!cands.length) cands.push([VW - w - 14, 56]);

    /* 先找「放得下且不压主面板」的；都不行就退一步只要放得下；再不行夹进视口 */
    let pick = cands.find(([l, t]) => fitW(l) && !clash(l, clampT(t)))
      || cands.find(([l]) => fitW(l));
    let left, top;
    if (pick) { left = pick[0]; top = clampT(pick[1]); }
    else {
      const [l, t] = cands[0];
      left = Math.max(4, Math.min(VW - w - 4, l));
      top = clampT(t);
    }
    SKY.wrap.style.left = Math.round(left) + 'px';
    SKY.wrap.style.top = top + 'px';
  }

  let skySig = '';
  function renderSky(force) {
    if (!SKY.body) return;
    const sky = skyNow();
    const g = S.game || {};
    /* 内容没变就别重建 DOM，否则每 2 秒刷一次会把正在点的东西换掉 */
    const sig = [sky && sky.wCN, sky && sky.pCN, FSH.order,
      levelOf((g.skills || {}).fishing || 0), Object.keys(g.fishLog || {}).length].join('|');
    if (!force && sig === skySig && SKY.body.childElementCount) { placeSky(); return; }
    skySig = sig;
    const keep = SKY.body.scrollTop;
    SKY.body.innerHTML = renderFish();
    SKY.body.scrollTop = keep;
    const sub = SKY.shadow.querySelector('[data-k=skysub]');
    if (sub) sub.textContent = sky ? `${sky.wCN} · ${sky.pCN}` : '';
    placeSky();
  }

  function toggleSky(force) {
    buildSkyUI();
    const next = force == null ? !SKY.open : !!force;
    if (!next) {                        /* 关就立刻关，不留残影 */
      SKY.open = false;
      SKY.root.style.display = 'none';
      return;
    }
    SKY.open = true;
    SKY.root.style.display = 'block';   /* 先上屏，同一个任务里紧跟着填内容，中间不会有空白帧 */
    renderSky(true);
    /* 重放一次淡入（display 从 none 切回来时 CSS 动画不一定会重启，靠改 class 强制重启） */
    SKY.wrap.classList.remove('in');
    void SKY.wrap.offsetWidth;
    SKY.wrap.classList.add('in');
    pinSkyPlace(700);                   /* 游戏自己的窗还在弹入，跟着它挪，别错位 */
  }

  /* 游戏的天时窗是带过渡弹出来的，弹的这几百毫秒里每帧跟着摆一次位置 */
  let skyPlaceRaf = 0, skyPlaceUntil = 0;
  function pinSkyPlace(ms) {
    skyPlaceUntil = performance.now() + (ms || 600);
    if (skyPlaceRaf) return;
    const step = () => {
      if (!SKY.open || !SKY.wrap) { skyPlaceRaf = 0; return; }
      placeSky();
      if (performance.now() < skyPlaceUntil) skyPlaceRaf = requestAnimationFrame(step);
      else skyPlaceRaf = 0;
    };
    skyPlaceRaf = requestAnimationFrame(step);
  }

  function hookSkyButton() {
    bindSkyDrag();
    /* 捕获阶段先看是不是点在天气按钮上：是就开合小窗，顺带拦掉「点外面关闭」 */
    document.addEventListener('click', (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      /* 点的是我们自己的浮标/作业卡：别当成「点窗外」，否则顺手把天时窗关了 */
      if (t.closest('#__xl_cult_hud') || t.closest('#__xl_act_card') || t.closest('#__xl_sky_pill')) return;
      /* 任何一下点击都可能把天时窗开/关（点按钮开、点窗口的✕或窗外关），
         所以点完立刻连算几百毫秒，窗口里那行结论跟着一起出现/消失 */
      pinSkyPill(700);
      pinArts(700);                     /* 点「百艺 → 钓鱼」时那块空地要立刻填上 */
      if (t.closest('button.sky-status')) { toggleSky(); return; }
      if (SKY.suppressClick) { SKY.suppressClick = false; return; }   /* 刚拖完的那一下不算点外面 */
      if (SKY.open && SKY.root && !e.composedPath().includes(SKY.root)) toggleSky(false);
    }, true);
    window.addEventListener('resize', () => {
      if (SKY.open) { placeSky(); pinSkyPlace(320); }
      pinSkyPill(320);
    });
  }

  /* 把作业台账折成「每小时」：修为 / 经验 / 灵石，狩猎与百艺共用一套口径。
     灵石按用户要求的口径算：掉落物优先用坊市近期成交中位价（已扣 3% 税）；
     没有可靠成交样本的，退回 NPC 回收价，并把这一行标 npcFallback（界面标红）——
     那种数字只能当保底，不代表能卖出去。 */
  function ledgerRows(game, huntOnly) {
    const hist = (game.activityHistory || []).concat(game.activityCurrent ? [game.activityCurrent] : []);
    const by = new Map();
    for (const e of hist) {
      if (!e || !e.workId) continue;
      if (/^hunt_/.test(e.workId) !== huntOnly) continue;
      /* 首领场（hunt_b_*）一小时才刷一轮，收益靠一次性掉落，本来就不是挂机去处，
         混进「每小时」排名只会把它顶到莫名其妙的位置，直接剔掉。 */
      if (huntOnly && /^hunt_b_/.test(e.workId)) continue;
      const wall = Math.max(0, (e.toAt || 0) - (e.fromAt || 0));
      if (wall < 60000) continue;                 /* 太短的段不参与 */
      let o = by.get(e.workId);
      if (!o) { o = { workId: e.workId, wall: 0, cycles: 0, cult: 0, stones: 0, items: {}, xp: 0, segs: 0 }; by.set(e.workId, o); }
      o.wall += wall; o.cycles += e.cycles || 0; o.segs++;
      o.cult += e.cultivation || 0; o.stones += e.stones || 0;
      for (const [k, v] of Object.entries(e.items || {})) o.items[k] = (o.items[k] || 0) + v;
      for (const v of Object.values(e.xp || {})) o.xp += v || 0;
    }
    const rows = [];
    for (const o of by.values()) {
      const h = o.wall / 3600000;
      let goods = 0, npcFallback = false;
      for (const [id, q] of Object.entries(o.items)) {
        const sv = sellValue(id);
        if (sv.reliable && sv.median) goods += q * sv.median * (1 - TAX);
        else { goods += q * (npcPrice(id) || 0); npcFallback = true; }
      }
      rows.push({
        workId: o.workId, h, segs: o.segs, kills: o.cycles,
        cultH: o.cult / h, xpH: o.xp / h, stoneH: o.stones / h,
        goodsH: goods / h, totalH: (o.stones + goods) / h,
        npcFallback, short: h < 0.25,
      });
    }
    return rows.sort((a, b) => b.totalH - a.totalH);
  }

  /* 各档妖兽基础血量（客户端 fight_* 表，band1~7）；实际血量 = base × scale.health */
  const HUNT_BASE_HP = { 1: 80, 2: 140, 3: 230, 4: 396, 5: 495, 6: 1150, 7: 2600 };
  /* 妖兽档位 → 大境界（1-2 炼气、3-4 筑基、5-6 金丹、7 元婴）。游戏里按档位给「推荐境界」。 */
  const BAND_REALM_FALLBACK = { 1: '炼气', 2: '炼气', 3: '炼气', 4: '筑基', 5: '筑基', 6: '金丹', 7: '元婴' };
  function bandRealmLabel(band) {
    const C = S.content;
    const rec = C && C.bandRealm ? C.bandRealm[band] : null;
    if (rec && rec.realmId) {
      const cn = { ningqi: '炼气', zhuji: '筑基', jindan: '金丹', yuanying: '元婴', huashen: '化神' }[rec.realmId] || rec.realmId;
      return cn + ' ' + rec.from + '–' + rec.to;
    }
    return BAND_REALM_FALLBACK[band] || '';
  }
  function bandOf(workId) {
    const C = S.content;
    const tid = String(workId || '').replace(/^hunt_/, '');
    const t2 = C && C.terr ? C.terr.get(tid) : null;
    return t2 ? t2.band : 0;
  }

  /* 没打过的猎场：按「血量 → 击杀速率 → 每杀收益」估每小时，只当参考。
     校准全部来自自己的台账：DPS 与非战斗耗时取当前这场狩猎，每杀收益按 band 从打过的区域取均值，
     该 band 没打过就借最近的 band。回测过 6 个区域，平均误差约 ±17%（最差 34%）。 */
  function huntPredict(game) {
    const C = S.content;
    if (!C || !C.terr || !C.beasts) return [];
    const led = ledgerRows(game, true);
    const seen = new Set();
    const byBand = {};
    for (const r of led) {
      const t = C.terr.get(r.workId.slice(5));
      if (!t || !r.kills) continue;
      seen.add(r.workId.slice(5));
      const b = byBand[t.band] || (byBand[t.band] = { kills: 0, cult: 0, value: 0 });
      b.kills += r.kills; b.cult += r.cultH * r.h; b.value += r.totalH * r.h;
    }
    /* 当前正在打的档位：只预估它 ±1 以内的区域。
       跨档一律不估 —— 用 band4 的每杀收益去乘 band1 的血量，能算出「8 万灵石/时」这种鬼数字。 */
    const curWork = game.activityCurrent;
    const curTid = curWork && curWork.workId ? String(curWork.workId).replace(/^hunt_/, '') : '';
    const curT = curTid ? C.terr.get(curTid) : null;
    const curBand = (curT && curT.band) || game.huntBand || null;
    const rep = game.huntReport, cur = game.activityCurrent;
    let dps = 470, overhead = 4;
    if (rep && rep.fightMs > 0 && rep.dealt) {
      const dmg = Object.values(rep.dealt).reduce((a, b) => a + (b || 0), 0);
      if (dmg > 0) dps = dmg / (rep.fightMs / 1000);
    }
    if (rep && cur && cur.workedMs > 0 && cur.cycles > 0 && rep.fightMs > 0) {
      overhead = Math.max(0, (cur.workedMs - rep.fightMs) / cur.cycles / 1000);
    }
    const rows = [];
    for (const [tid, t] of C.terr) {
      if (!t || !t.kinds || !t.kinds.length || t.boss || seen.has(tid)) continue;
      if (/^realm_/.test(tid)) continue;              /* 秘境副本不是挂机场，别混进来 */
      if (curBand && Math.abs(t.band - curBand) > 1) continue;
      let hp = 0, n = 0;
      for (const k of t.kinds) {
        const b = C.beasts.get(k.kind);
        if (!b) continue;
        hp += (HUNT_BASE_HP[b.band] || HUNT_BASE_HP[t.band] || 0) * (b.scale.health || 1) * (k.count || 1);
        n += k.count || 1;
      }
      if (!n || !hp) continue;
      const killsH = 3600 / (hp / n / dps + overhead);
      const band = byBand[t.band];
      if (!band || !(band.kills > 0)) continue;      /* 这一档没打过就不估，不借别的档 */
      rows.push({
        tid, name: t.name || tid, band: t.band, killsH,
        cultH: killsH * (band.cult / band.kills),
        totalH: killsH * (band.value / band.kills),
      });
    }
    return rows.sort((a, b) => b.totalH - a.totalH);
  }

  function renderHunt() {
    const g = S.game;
    if (!g) return `<div class="hint">等待存档…</div>`;
    const rep = g.huntReport || null;
    const terr = g.huntTerritory;
    const led = huntLedger(g);
    const last = led[0] || null;

    const kills = rep ? rep.kills : null;
    /* 两种时长要分清：
       fightMs  = 纯战斗时间（服务器只在真打的时候累加，跑图/等刷/回血都不算）
       wallMs   = 这一整段狩猎的挂机时长（= 台账 workedMs），用户眼里的「我打了多久」 */
    const act = g.activityCurrent && /^hunt_/.test(g.activityCurrent.workId || '') ? g.activityCurrent : null;
    const wallMs = (act && act.workedMs) || (rep && rep.at && rep.startedAt ? rep.at - rep.startedAt : null);
    const fightH = rep && rep.fightMs ? rep.fightMs / 3600000 : null;
    const kphFight = kills && fightH ? kills / fightH : null;
    const kphWall = kills && wallMs ? kills / (wallMs / 3600000) : null;
    const fightPct = wallMs && rep && rep.fightMs ? rep.fightMs / wallMs : null;
    const dmg = rep && rep.dealt ? Object.values(rep.dealt).reduce((a, b) => a + b, 0) : null;
    const dps = dmg && rep && rep.fightMs ? dmg / (rep.fightMs / 1000) : null;
    const taken = rep ? rep.taken : null;

    return `
    <div class="card">
      <h4>狩猎战报</h4>
      ${rep ? `
      <div class="row"><span class="k">区域</span><span class="v">${esc(zhName(terr || rep.workId))}</span></div>
      <div class="row"><span class="k">击杀 / 挂机时长</span><span class="v mono">${nf(kills)} 只 / ${dur(wallMs || 0)}</span></div>
      <div class="row"><span class="k">击杀速率</span><span class="v mono">${kphWall != null ? nf(kphWall, 1) + ' 只/时' : '—'}${kphFight != null ? '<span class="tag t-mute">纯战斗 ' + nf(kphFight, 0) + '/时</span>' : ''}</span></div>
      <div class="row"><span class="k">DPS</span><span class="v mono">${dps ? nf(dps, 0) : '—'}</span></div>
      <div class="row"><span class="k">自身承伤</span><span class="v mono">${nf(taken, 0)}</span></div>
      ${(() => {
        const from = (g.activityCurrent && g.activityCurrent.fromAt) || 0;
        const tp = countSince(COMMUTE.tp, from), tal = countSince(COMMUTE.tal, from);
        if (!tp && !tal) return '';
        const h = wallMs ? wallMs / 3600000 : 0;
        return `<div class="row"><span class="k">跑图</span><span class="v mono">`
          + (tp ? `传送 ${tp} 次` + (h > 0.1 ? ` · ${nf(tp / h, 1)}/时` : '') : '')
          + (tal ? (tp ? ' · ' : '') + `符 ${tal} 张` : '') + '</span></div>';
      })()}
      <div class="row"><span class="k">战败次数</span><span class="v mono ${rep.defeats ? 'up' : ''}">${nf(rep.defeats || 0)}</span></div>
      <div class="hint" style="margin-top:5px">
        「挂机时长」是从进这段猎场到现在（含跑图、等刷、回血），也就是你实际花的时间；
        真正在打的时间只有 ${dur(rep.fightMs || 0)}${fightPct != null ? '（占 ' + pct(fightPct, 0) + '）' : ''}。<br>
        所以「击杀速率」按挂机时长算才是你真实到手的速度；括号里的纯战斗速率是理想值。
        DPS 仍按纯战斗时间算（只统计挥刀那段时间）。换区域或停手重进，这一轮会重新计。
      </div>
      ` : `<div class="hint">暂无战报，进入狩猎后自动记录。</div>`}
    </div>

    ${last ? (() => {
      const hrs = (last.workedMs || 0) / 3600000;
      const xp = last.xp || {};
      const elemXp = Object.keys(xp).filter(k => ELEM_CN[k]);
      const skillXp = Object.keys(xp).filter(k => !ELEM_CN[k]);
      const items = Object.entries(last.items || {});
      const qty = items.reduce((a, [, q]) => a + q, 0);
      const goodsVal = items.reduce((a, [id, q]) => {
        const sv = sellValue(id);
        return a + q * (sv.est != null ? sv.est : (npcPrice(id) || 0));
      }, 0);
      const stones = last.stones || 0;
      const allVal = goodsVal + stones;
      const top = items.map(([id, q]) => {
        const sv = sellValue(id);
        const unit = sv.est != null ? sv.est : (npcPrice(id) || 0);
        return { id, q, v: unit * q };
      }).sort((a, b) => b.v - a.v).slice(0, 6);
      return `
    <div class="card">
      <h4>${last.ongoing ? '本次狩猎 · 进行中' : '上一场狩猎收益'}</h4>
      <div class="row"><span class="k">区域</span><span class="v">${esc(zhName(last.workId))}${last.stopped ? ' <span class="tag t-mute">' + esc(STOP_CN[last.stopped] || '结束') + '</span>' : ''}</span></div>
      <div class="row"><span class="k">时长</span><span class="v mono">${dur(last.workedMs || 0)}${last.ongoing ? ' <span class="tag t-good">进行中</span>' : ''}</span></div>
      <div class="row"><span class="k">击杀</span><span class="v mono">${nf(last.cycles)} 只</span></div>
      <div class="row"><span class="k">灵石</span><span class="v mono up">${gold(stones)}</span></div>
      <div class="row"><span class="k">修为</span><span class="v mono">${nf(last.cultivation, 2)}</span></div>
      ${elemXp.length ? `<div class="row"><span class="k">五行经验</span><span class="v mono mini">${elemXp.map(k => ELEM_CN[k] + ' ' + nf(xp[k])).join(' · ')}</span></div>` : ''}
      ${skillXp.length ? `<div class="row"><span class="k">技能经验</span><span class="v mono mini">${skillXp.map(k => esc(zhName(k)) + ' ' + nf(xp[k])).join(' · ')}</span></div>` : ''}
      <div class="row"><span class="k">战利品</span><span class="v mono">${items.length} 种 · ${nf(qty)} 件 · 估值 ${gold(goodsVal)}</span></div>
      <div class="row"><span class="k">合计价值</span><span class="v mono" style="color:#f0d999">${gold(allVal)}</span></div>
      ${hrs > 0.02 ? `<div class="row"><span class="k">折合每小时</span><span class="v mono mini">${gold(allVal / hrs)} · 修为 ${nf((last.cultivation || 0) / hrs, 1)} · 经验 ${nf(Object.values(xp).reduce((a, b) => a + b, 0) / hrs)}</span></div>` : ''}
      ${top.length ? `<table style="margin-top:6px"><thead><tr><th>战利品</th><th>数量</th><th>估值</th></tr></thead><tbody>
        ${top.map(r => `<tr><td>${esc(zhName(r.id))}</td><td class="mono">${nf(r.q)}</td><td class="mono">${gold(r.v)}</td></tr>`).join('')}
      </tbody></table>${items.length > top.length ? `<div class="hint" style="margin-top:3px">另有 ${items.length - top.length} 种小额掉落未列出，已计入上面的估值。</div>` : ''}` : ''}
      <div class="hint" style="margin-top:5px">这一格是服务器记的整段作业账：从进猎场到停手（含跑图与存仓）的全部所得。
      ${last.ongoing ? '现在还在打，数字会继续涨。' : '停手换别的事之后，这段账不会再变。'}</div>
    </div>`;
    })() : ''}

    <div class="card">
      <h4>狩猎区域排名 · 每小时（按打怪掉落的灵石）</h4>
      ${(() => {
        const rows = ledgerRows(g, true).slice().sort((a, b) => b.stoneH - a.stoneH);
        if (!rows.length) return `<div class="hint">还没有狩猎台账。进一次猎场打上几分钟，这里会自动按区域排名。</div>`;
        const totalH = rows.reduce((a, r) => a + r.h, 0);
        const bad = rows.some(r => r.npcFallback);
        return `<table><thead><tr><th>区域</th><th>修为/时</th><th>经验/时</th><th>灵石/时</th><th>物品/时</th></tr></thead><tbody>
        ${rows.slice(0, 10).map(r => `<tr>
          <td title="${r.segs} 段 · ${dur(r.h * 3600000)} · 击杀 ${nf(r.kills)} · ${bandOf(r.workId) ? '第 ' + bandOf(r.workId) + ' 档' : ''}">${esc(workName(r.workId))}${bandOf(r.workId) ? ` <span class="tag t-mute">${bandRealmLabel(bandOf(r.workId))}</span>` : ''}${r.short ? ' <span class="tag t-mute">样本少</span>' : ''}</td>
          <td class="mono">${nf(r.cultH, 1)}</td>
          <td class="mono mini">${nf(r.xpH)}</td>
          <td class="mono up">${gold(r.stoneH)}</td>
          <td class="mono mini" ${r.npcFallback ? 'style="color:#e0687a"' : ''}>${gold(r.goodsH)}</td>
        </tr>`).join('')}
        </tbody></table>
        <div class="hint" style="margin-top:5px"><b>灵石</b> = 打怪掉落的灵石（服务器台账实收，已扣手续费，含系统结算），排序按它。
        <b>物品</b> = 掉出来的装备/材料按坊市近期成交中位价扣 3% 税折算的<b>估值</b>，卖出去才算钱${bad ? '；<b style="color:#e0687a">红字</b>=该区域掉落没有可靠成交价，只能按 NPC 回收价估' : ''}。
        累计 ${nf(totalH, 1)} 小时，含跑图、等刷、存仓。只排打过的区域。</div>`;
      })()}
    </div>

    <div class="card">
      <h4>没打过的区域 · 预估（±17%）</h4>
      ${(() => {
        const rows = huntPredict(g).slice(0, 8);
        if (!rows.length) return `<div class="hint">没有可预估的区域（内容表未加载，或者这些区域你都打过了）。</div>`;
        return `<table><thead><tr><th>区域</th><th>修为/时</th><th>灵石/时</th></tr></thead><tbody>
        ${rows.map(r => `<tr>
          <td title="band ${r.band} · 预估 ${nf(r.killsH, 0)} 只/时">${esc(r.name)}</td>
          <td class="mono">~${nf(r.cultH, 1)}</td>
          <td class="mono up">~${gold(r.totalH)}</td>
        </tr>`).join('')}
        </tbody></table>
        <div class="hint" style="margin-top:5px">按妖兽血量算击杀速率、按自己打过的同档区域折算每杀收益。
        实测平均误差约 <b>±17%</b>（最差 34%），只适合排除明显不划算的场子。你打过的区域不进这张表，
        打过之后会自动回到上面的实测榜。</div>`;
      })()}
    </div>
    <div class="card">
      <h4>狩猎 VS 百艺 · 每小时</h4>
      ${(() => {
        const hs = ledgerRows(g, true).slice(0, 3);
        const bs = ledgerRows(g, false).slice(0, 3);
        if (!hs.length && !bs.length) return `<div class="hint">还没有台账，先挂一段活再回来看。</div>`;
        const row = (r, tag) => `<tr>
          <td><span class="tag ${tag === '狩猎' ? 't-warn' : 't-mute'}">${tag}</span> ${esc(workName(r.workId))}${r.short ? ' <span class="tag t-mute">样本少</span>' : ''}</td>
          <td class="mono">${nf(r.cultH, 1)}</td>
          <td class="mono up" ${r.npcFallback ? 'style="color:#e0687a"' : ''}>${gold(r.totalH)}</td></tr>`;
        const bestH = hs[0], bestB = bs[0];
        return `<table><thead><tr><th>项目</th><th>修为/时</th><th>灵石/时<br><span style="font-weight:400;color:#6b7889;font-size:10px">实收+掉落</span></th></tr></thead><tbody>
        ${hs.map(r => row(r, '狩猎')).join('')}
        ${bs.map(r => row(r, '百艺')).join('')}
        </tbody></table>
        <div class="hint" style="margin-top:5px">
        ${bestH && bestB ? `当前最好：狩猎 <b>${nf(bestH.cultH, 1)}</b> 修为/时、<b>${gold(bestH.totalH)}</b> 灵石/时；
        百艺 <b>${nf(bestB.cultH, 1)}</b> 修为/时、<b>${gold(bestB.totalH)}</b> 灵石/时。` : ''}
        全部是<b>服务器台账实算</b>（含跑图、存仓、等刷），不是公式外推；修为含「行中修」，所以狩猎那列通常高一截。<br>
        <b>灵石 = 实收灵石 + 掉落估值</b>：实收是台账到账的钱，掉落是按坊市成交中位价（扣 3% 税）折的估值，没可靠样本才用 NPC 回收价（该行标红）。<br>
        百艺只列真正干过的活；没干过的没有台账，不做预测。</div>`;
      })()}
    </div>

    <div class="card">
      <h4>怎么读</h4>
      <div class="hint">
        v0.2.0 起普通领地是<b>每人一份妖兽</b>，别人看不到也抢不走，所以区域之间的差别来自
        <b>妖兽档次、密度和你自己的击杀速度</b>，不再是「人多抢得快」。<br>
        挑场子看两列：<b>修为/时</b> 推进境界、<b>灵石/时</b> 攒钱；两边都高的优先。
        灵石列如果是红字，说明它靠 NPC 价撑着，实际挂坊市通常更高。
      </div>
    </div>`;
  }

  function renderHelp() {
    return `
    <div class="card">
      <h4>数据站（可选）</h4>
      <div class="hint">
        <b>收益罗盘数据站</b>：行情/制作/采集/狩猎放到浏览器里算，带多列排序和价格历史。<br>
        <a href="https://18734898441.github.io/xxidle-compass/" target="_blank" rel="noopener">https://18734898441.github.io/xxidle-compass/</a><br>
        标题栏那个 <b>站</b> 按钮直接打开。数据怎么过去：本脚本在游戏页每 30 秒把快照写进油猴存储，
        在站点点「同步」时，同一份脚本从存储里读出来交给页面——<b>全程不经过任何服务器</b>，存档不会离开你的浏览器。
      </div>
    </div>
    <div class="card">
      <h4>它怎么工作的</h4>
      <div class="hint">
        本脚本<b>不代替你操作</b>，只做三件事：<br>
        1）窃听页面自己的 WebSocket，拿到服务器下发的真实存档；<br>
        2）读页面已加载的游戏内容表（物品、工作、掉落权重），版本更新自动跟随；<br>
        3）把实测增量和静态公式合起来算收益。
      </div>
    </div>
    <div class="card">
      <h4>角色卡浮标（HUD）</h4>
      <div class="hint">
        角色卡上「金丹初期 · 四层」和右边那颗「百艺」之间有一块空位，脚本把结果直接写在那里，不开面板也能一眼看到（常显，没有开关）：<br>
        · <b>本层 xx.x%</b> —— 本层修为已积攒的比例，和卡上「修为 22,064 / 49,500」同口径，升层归零；<br>
        · <b>圆满 xx</b> —— 用当前速率算到<b>本层</b>门槛还差多久，不是算到金丹十二层；<br>
        · <b>可晋阶</b> —— 修为已满，等你点升层。<br>
        速率取值顺序与面板一致（吐纳公式 → 游戏状态栏 → 服务器台账），所以换行为后浮标会跟着变。
        那块空位窄的时候会自动换成短文案（如 <b>44.6% · 86天</b>），不会挤到两边的字。
        浮标每秒重算一次并重新吸附，窗口缩放、切页签都不会跑位。
      </div>
    </div>
    <div class="card">
      <h4>天时小窗（钓鱼）</h4>
      <div class="hint">
        <b>点游戏顶栏那个「雾 · 昏」按钮</b>，钓鱼小窗会贴着游戏的天时窗口弹出（没有天时窗时贴按钮）。
        另外，游戏天时窗头部那块空白也会直接写上结论：第一行<b>当前天气 · 时辰</b>，
        第二行<b>只有这会儿才咬的鱼 + 去哪个场</b>（比如「雾 · 昏 / 雾隐鲶 · 若木深潭」）。
        全天随时都能钓的鱼不往里塞——那种鱼什么时候去都有，不值得占这两行。<br>
        <b>按住标题栏可以拖动</b>，松手就记住位置，下次打开、甚至刷新页面都还在原地；
        <b>双击标题栏</b>恢复「贴天时窗口」的默认位置。
        游戏里那行字左半是<b>天气</b>（晴/阴/雨/雷雨/雪/雾），右半是<b>时辰</b>（晨/昼/昏/夜）。
        脚本直接读它，天时一换小窗立刻跟着变，不用你去翻鱼谱。<br>
        · <b>天时卡</b>：这种天气/时辰额外解锁了哪些鱼——天气鱼不看时辰，时辰鱼不看天气；<br>
        · <b>钓场排行</b>：两种口径可切——「按收益」= 刷钱最优（每小时灵石最多）；
          「按天时」= 优先扛着<b>天气鱼</b>的场子（天气过了就没了，适合补鱼谱）。带 ▶ 的是当前第一名；<br>
        · <b>鱼种表</b>：点钓场只看某个水域，点「只看能钓」剔掉条件不符的；表头能排序，
          默认能钓的在前，名字前的绿点表示鱼谱已收录，<b>饵</b>列是这种鱼对口的食性（挂对了上钩机会 ×3）；<br>
        等级不够会直接写「差 N 级」；稀有鱼概率很低，别当日常目标。
      </div>
    </div>
    <div class="card">
      <h4>口径说明</h4>
      <div class="hint">
        · <b>修为速率</b>：服务器只在角色有动作时才结算并下发存档，纯挂机不产生数据。脚本把每个观测点存进本地，
          用「7天 → 24小时 → 6小时 → 1小时」由长到短做回归，取第一个样本足够的窗口。丹药、灵茶、喜酒、宗门加成全都体现在实测值里。<br>
        · <b>坊市价</b>：买一价 = 你立刻挂单能成交的价，已扣 3% 税；卖一价 = 最低挂单价。<br>
        · <b>产出估算</b>：按当前等级折算速度（每高 1 级 +0.5%）与随机掉落权重，取期望值。<br>
        · <b>实测产出</b>：直接量收藏计数增量，路程、存仓、满包停机全都摊在里面，这才是你真正到手的速度。
      </div>
    </div>
    <div class="card">
      <h4>怎么让它更准</h4>
      <div class="hint">
        挂一份采集或狩猎，让角色持续有动作，观测点才会源源不断。<br>
        想算「本层圆满还差多久」，最好挂满 24 小时再看——短窗口会被一次丹药或一轮首领战带偏。<br>
        换到新境界后，历史会按境界分段，不会拿上一层的速率算这一层。<br>
        修为数字口径与游戏内一致：本层已积攒 / 本层门槛，升层后归零。<br>
        吐纳的速率不做采样，直接按游戏的公式算：<b>功法速率 × (1 + (层数-1) × 5%)</b>，
        层数由功法熟练度反推，所以和游戏显示的「每小时 +X」完全一致。<br>
        作业类（百艺 / 狩猎）优先读<b>游戏状态栏那个「修为 +X/时」</b>——那是官方口径，
        游戏一开局就在算，不用等活干完，也不用攒样本；读不到才退回服务器台账（含跑图存仓），
        最后才是观测回归。丹药、渡劫护法、首领结算这类一次性暴涨会被剔掉，不计入速率。
      </div>
    </div>
    <div class="card">
      <h4>桌面提醒 · 渡劫 / 喜帖</h4>
      <div class="hint">
        点标题栏那枚 <b>🔔</b> 授权之后，游戏里出现<b>道友渡劫</b>或<b>灵玉阁喜帖</b>时，
        会在 Windows 右下角弹一条系统通知（走通知中心），同时「叮—咚」两声、标签页标题闪一下；<br>
        页面切到后台、窗口最小化也照弹，<b>点一下通知就切回游戏窗口</b>。<br>
        · 只认游戏自己的全服通报（WS 的 <code>notice</code> 帧），不发任何包；<br>
        · 同一条通报一分钟内只弹一次，不会刷屏；<br>
        · 前提是这个标签页还开着、游戏在线 —— 浏览器整个关了就收不到；<br>
        · Windows 开了「专注助手 / 勿扰」会吞掉通知，那时候靠声音和标题栏。
      </div>
      <div class="row"><span class="k">提醒状态</span><span class="v">${notifyPerm() === 'granted'
        ? (NOTI.on ? '<span class="tag t-good">已开启</span>' : '<span class="tag t-mute">已关闭</span>')
        : notifyPerm() === 'denied' ? '<span class="tag t-bad">被浏览器拦截</span>'
          : notifyPerm() === 'unsupported' ? '<span class="tag t-mute">浏览器不支持</span>'
            : '<span class="tag t-warn">未授权 · 点标题栏 🔔</span>'}</span></div>
      <div style="margin-top:6px"><button class="btn" data-act="testnotify">试弹一条</button></div>
    </div>
    <div class="card">
      <h4>状态</h4>
      <div class="row"><span class="k">脚本版本</span><span class="v mono">${SCRIPT_VER}</span></div>
      <div class="row"><span class="k">快捷刷新</span><span class="v mini">标题栏 <b>↻</b> 刷新页面（油猴更新完脚本后点它，新版立刻生效）</span></div>
      <div class="row"><span class="k">自动更新</span><span class="v">${!S.latestVer ? '<span class="tag t-mute">待检查</span>'
          : cmpVer(S.latestVer, SCRIPT_VER) > 0 ? `<span class="tag t-bad">有新版本 ${S.latestVer}</span>`
            : `<span class="tag t-good">已是最新</span>`}</span></div>
      <div class="row"><span class="k">修为观测点</span><span class="v mono">${CULT_HIST.length} 个</span></div>
      <div class="row"><span class="k">行情缓存</span><span class="v mono">${Object.keys(S.market).length} 条</span></div>
      <div class="row"><span class="k">内容表</span><span class="v mono">${S.content ? S.content.works.length + ' 工作 / ' + Object.keys(S.content.items).length + ' 物品' : '未加载'}</span></div>
      <div class="row"><span class="k">名词词典</span><span class="v mono">${S.content && S.content.names ? nf(S.content.names.size) + ' 条' : '未加载'}</span></div>
      <div class="row"><span class="k">在线人数</span><span class="v mono">${S.online != null ? nf(S.online) : '—'}</span></div>
      <div class="row"><span class="k">连接</span><span class="v">${S.game ? '<span class="tag t-good">已同步</span>' : '<span class="tag t-bad">未同步</span>'}</span></div>
      <div style="margin-top:8px;display:flex;gap:6px">
        <button class="btn" data-act="dump">复制当前状态 JSON</button>
        <button class="btn" data-act="reset">清空修为观测</button>
      </div>
    </div>`;
  }

  /* 面板内按钮事件（挂在 shadow root 上，避免影响页面） */
  function bindActions() {
    /* 搜索框：输入即筛，重绘后把光标放回原处（不然每敲一个字就丢焦点） */
    UI.shadow.addEventListener('input', (e) => {
      const el = e.target;
      if (!el || !el.getAttribute || el.getAttribute('data-k') !== 'mq') return;
      MKT.qtext = el.value;
      saveMktFilter();
      const pos = el.selectionStart;
      render(true);
      const again = UI.shadow.querySelector('[data-k=mq]');
      if (again) {
        again.focus();
        try { again.setSelectionRange(pos, pos); } catch { }
      }
    });
    UI.shadow.addEventListener('click', (e) => {
      const raw = e.target;
      if (!raw || !raw.getAttribute) return;
      /* 按钮里可能嵌 <i>/<span>，往上找带 data-act 的祖先 */
      const t = (raw.closest && raw.closest('[data-act]')) || raw;
      const act = t.getAttribute('data-act');
      if (act === 'dump') {
        const data = { game: S.game, market: S.market, rates: { stones: R.stones, items: R.items }, cultHist: CULT_HIST.length };
        navigator.clipboard.writeText(JSON.stringify(data)).then(
          () => { t.textContent = '已复制'; setTimeout(() => t.textContent = '复制当前状态 JSON', 1500); },
          () => { t.textContent = '复制失败'; }
        );
      } else if (act === 'reset') {
        if (!confirm('清空全部修为观测记录？速率需要重新积累样本。')) return;
        CULT_HIST = []; histDirty = true; saveHist();
        t.textContent = '已清空'; setTimeout(() => t.textContent = '清空修为观测', 1500);
        render(true);
      } else if (act === 'update') {
        /* 打开安装地址，Tampermonkey 会接管并弹出覆盖安装确认 */
        W.open(INSTALL_URL, '_blank');
      } else if (act === 'testnotify') {
        /* 还没授权就直接走授权流程，授权完会自动试弹一条 */
        if (notifyPerm() !== 'granted' || !NOTI.on) { toggleNotify(); return; }
        beep(); testToast();
      } else if (act === 'reload') {
        /* 油猴更新完脚本后，当前页面跑的还是旧代码，刷一下才是新版 */
        location.reload();
      } else if (act === 'q') {
        /* 坊市品质筛选：全部 / 单个切换；至少保留一类，避免空表 */
        const q = t.getAttribute('data-q');
        if (q === 'all') {
          MKT.q = new Set(BUCKETS.map(x => x.id));
        } else if (Q_MAP[q]) {
          if (MKT.q.has(q)) {
            if (MKT.q.size <= 1) return;   /* 最后一项不许取消 */
            MKT.q.delete(q);
          } else {
            MKT.q.add(q);
          }
        }
        saveMktFilter(); render(false);
      } else if (act === 'site') {
        W.open('https://18734898441.github.io/xxidle-compass/', '_blank', 'noopener');
      } else if (act === 'cat') {
        const c = t.getAttribute('data-c');
        if (!c) return;
        MKT.cat = c;
        saveMktFilter(); render(false);
      } else if (act === 'boss') {
        /* 来源筛选：只看首领特殊掉落（与品质筛选互不影响） */
        MKT.boss = !MKT.boss;
        saveMktFilter(); render(false);
      } else if (act === 'layer') {
        /* 逐层倒计时折叠 / 展开 */
        UI.layerOpen = !UI.layerOpen;
        render(false);
      } else if (act === 'sort') {
        const tid = t.getAttribute('data-t'), k = t.getAttribute('data-k');
        if (!tid || !k) return;
        const cur = sortOf(tid);
        MKT.sort[tid] = (cur.k === k)
          ? { k, d: -(cur.d || -1) }              /* 同一列：反向 */
          : { k, d: k === 'name' ? 1 : -1 };      /* 换列：名称升序，数值降序 */
        saveMktFilter(); render(false);
      }
    });
  }

  /* ============================================================
   * 5.5 更新：脚本头部的 @updateURL 让油猴自动比对版本，
   *     这里额外做一次轻量比对，好让面板在「还没轮到油猴检查」时也能提醒。
   * ============================================================ */
  function cmpVer(a, b) {
    const pa = String(a).split('.').map(x => parseInt(x, 10) || 0);
    const pb = String(b).split('.').map(x => parseInt(x, 10) || 0);
    for (let i = 0; i < 3; i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  }

  function syncUpdateChip() {
    const btn = UI.shadow && UI.shadow.querySelector('[data-k="upd"]');
    if (!btn) return;
    const newer = S.latestVer && cmpVer(S.latestVer, SCRIPT_VER) > 0;
    if (newer) {
      btn.className = 'chip';
      btn.textContent = '新版本 ' + S.latestVer;
      btn.title = '发现新版本 ' + S.latestVer + '，点这里打开安装页覆盖安装';
    } else {
      btn.className = 'chip calm';
      btn.textContent = 'v' + SCRIPT_VER;
      btn.title = '自动更新已开启；点这里立即打开安装页覆盖安装';
    }
  }

  async function checkRemoteVersion() {
    try {
      const r = await fetch(VER_URL, { cache: 'no-store', credentials: 'omit' });
      if (!r.ok) return;
      const j = await r.json();
      if (j && j.version) {
        S.latestVer = String(j.version);
        S.verCheckedAt = Date.now();
        syncUpdateChip();
        render(true);
      }
    } catch (e) { /* 断网 / 被拦，静默 */ }
  }

  /* ============================================================
   * 6. 启动
   * ============================================================ */
  let tickTimer = null, marketTimer = null, contentTimer = null;

  function tick() { render(); }

  function boot() {
    buildUI();
    render(true);
    syncWorld();                         /* 先定「在不在游戏里」，登录页直接不露脸 */
    setInterval(syncWorld, 120);
    updateCultHud();                     /* 角色卡里那块浮标，常显，没有开关 */
    hookSkyButton();                     /* 点顶栏天时按钮 → 左边弹出钓鱼小窗 */
    setInterval(updateCultHud, 1000);    /* 游戏自己重排 HUD 时跟着挪位置 */
    updateActCard();                     /* 右侧作业浮卡：只在干活时出现 */
    setInterval(updateActCard, 1000);
    updateAbodeCard();                   /* 右上角洞府浮标：有收获 / 在营造时才出现 */
    setInterval(updateAbodeCard, 1000);
    /* 排障用：控制台敲 __xlAct() 就能看到「在不在游戏里 / 有没有在干活 / 卡片记的什么位置」 */
    W.__xlAct = () => ({
      world: WORLD.on, game: !!S.game, boot: !!document.querySelector('section.entry-loading'),
      work: (S.game && S.game.activityCurrent && S.game.activityCurrent.workId) || null,
      pinned: ACT.pinned, pos: [ACT.l, ACT.t], scale: ACT.s,
      why: (actEl && actEl.dataset.why) || null,
    });
    /* 洞府栏舍排障：控制台敲 __xlAbode() 直接看原始 stalls / cages，
       对不上就照着 at / taken / fed 三个字段核对面板算出来的「待收」。 */
    W.__xlAbode = () => (S.game && S.game.abode) || null;
    /* 遮罩层是点出来/点掉/按 Esc 掉的，单靠 1 秒轮询会滞后一眼看出是外挂层，
       所以单独高频盯它 + 点击/按键立刻再看一次 */
    setInterval(syncHudDim, 120);
    document.addEventListener('click', () => setTimeout(syncHudDim, 40), true);
    document.addEventListener('keydown', () => setTimeout(syncHudDim, 40), true);
    setInterval(updateSkyPill, 1000);    /* 游戏天时窗里那块空位的结论 */
    updateArtsPanel();                   /* 百艺·钓鱼下面那块空地先试着填一次 */
    setInterval(updateArtsPanel, 1000);
    updateCavePanel();                   /* 百艺·其余页那块空地放洞府总览 */
    setInterval(updateCavePanel, 1000);
    window.addEventListener('resize', updateCultHud);
    contentTimer = setInterval(async () => {
      if (!S.content) { const c = await loadContent(); if (c) render(true); }
    }, 3000);
    tickTimer = setInterval(tick, 2000);

    /* 登录后第一次拿存档就顺手拉一次行情 */
    let asked = false;
    hooks.game.push(() => {
      if (!asked && S.game) {
        asked = true;
        setTimeout(() => { requestMarket(); }, 2500);
      }
    });
    marketTimer = setInterval(() => {
      if (S.game && Date.now() - S.marketAt > 300000) requestMarket();
    }, 300000);

    /* 版本自检：启动后 3 秒一次，之后每 6 小时一次（油猴自己也会定期查） */
    setTimeout(checkRemoteVersion, 3000);
    setInterval(checkRemoteVersion, 6 * 3600 * 1000);
  }

  /* ============================================================
   * 数据站桥：把存档 / 行情 / 内容表压成一份快照，走 GM 存储交给站点
   *   · 游戏页：定时（以及数据变化后）写 GM
   *   · 站点页：收到 compass-refresh-request 就把 GM 里那份递回去
   * 没装 GM 环境（比如直接页面注入调试）时自动跳过，不影响原功能。
   * ============================================================ */
  function buildCompassSnapshot() {
    const g = S.game;
    if (!g) return null;
    const C = S.content;
    /* 只带「用得到的物品」：坊市里出现的、以及配方输入输出里的，
       全量 4000 多条会写出近 1MB，GM 存储每分钟写一次没必要。 */
    const used = new Set();
    for (const id of Object.keys(S.market || {})) used.add(String(id).split('~')[0]);
    /* 台账里掉落过的物品也要带上，否则站点算不出「掉落估值」（只能算实收） */
    for (const e of (g.activityHistory || [])) {
      for (const id of Object.keys(e.items || {})) used.add(String(id).split('~')[0]);
    }
    if (g.activityCurrent) for (const id of Object.keys(g.activityCurrent.items || {})) used.add(String(id).split('~')[0]);
    /* 装备大全要看全部基础装备（带 _q_ / _e_ / _t 后缀的是同款变体，只留 baseId 那一条） */
    const works = ((C && C.works) || []).map(w => {
      for (const id of Object.keys(w.inputs || {})) used.add(id);
      for (const id of Object.keys(w.outputs || {})) used.add(id);
      /* 品质变体的材料/产物（传说庚金锭这类）也要带上，否则站点查不到名字和价格 */
      for (const v of Object.values(w.qualityVariants || {})) {
        for (const id of Object.keys((v && v.inputs) || {})) used.add(id);
        for (const id of Object.keys((v && v.outputs) || {})) used.add(id);
      }
      return {
        id: w.id, name: w.name, skill: w.skill, kind: w.kind || 'gathering',
        level: w.level, durationMs: w.durationMs, xp: w.xp,
        inputs: w.inputs || {}, outputs: w.outputs || {},
        /* 品质变体：传说件要传说材料，配方里每个品质有一套独立材料 */
        ...(w.qualityVariants ? { qualityVariants: w.qualityVariants } : {}),
      };
    });
    const items = {};
    if (C && C.items) {
      for (const [id, it] of Object.entries(C.items)) {
        /* 装备大全要「基础型号 + 品质变体」：_q_uncommon/_q_rare/_q_epic/_q_legendary 的
           属性是乘过倍率的真实值；_e_ 五行变体属性不变、只多一条 elements，跳过省体积。 */
        const QVAR = /_q_(uncommon|rare|epic|legendary)$/;
        const isGearModel = it && it.gear && ((it.baseId || id) === id || QVAR.test(id));
        if (!it || (!used.has(id) && !isGearModel)) continue;
        const isBossMat = C.boss && C.boss.has(id);
        items[id] = {
          desc: isBossMat ? (it.description || '') : undefined,
          name: it.name, category: it.category || '', quality: it.quality || '',
          salePrice: it.salePrice != null ? it.salePrice : null,
          element: it.element || null,
          baseId: it.baseId || id,
          gear: it.gear ? {
            slot: it.gear.slot || null,
            realmId: it.gear.realmId || null,
            stage: it.gear.stage || null,
            tier: it.gear.tier != null ? it.gear.tier : null,
            quality: it.gear.quality != null ? it.gear.quality : null,
            element: it.gear.element || null,
            intervalMs: it.gear.intervalMs || null,
            base: it.gear.base || null,
            stats: it.gear.stats || null,
            bossSet: it.gear.bossSet || null,
          } : null,
        };
      }
    }
    const terr = {}, terrBand = {}, terrElem = {}, terrKinds = {};
    if (C && C.terr) {
      for (const [id, v] of C.terr) {
        terr[id] = (v && v.name) || id;
        terrBand[id] = (v && v.band) || 0;
        /* 区域里会刷哪些妖兽 → 取它们的五行去重；人形（山贼/邪修）没有五行，单独标出来 */
        const els = [];
        const kinds = [];
        for (const k of ((v && v.kinds) || [])) {
          const b = C.beasts && C.beasts.get(k.kind);
          if (!b) continue;
          const el = b.element;
          if (el && els.indexOf(el) < 0) els.push(el);
          kinds.push([b.name || k.kind, b.family || '', el || '', Number(k.count) || 0]);
        }
        if (els.length) terrElem[id] = els;
        if (kinds.length) terrKinds[id] = kinds;
      }
    }
    const market = {};
    for (const [id, r] of Object.entries(S.market || {})) {
      if (!r) continue;
      market[id] = {
        bid: r.bid ? r.bid.unitPrice : null,
        bidQty: r.bid ? (r.bid.quantity || 0) : 0,
        ask: r.ask ? r.ask.unitPrice : null,
        askQty: r.ask ? (r.ask.quantity || 0) : 0,
        median: r.recent ? r.recent.median : null,
        trades: r.recent ? (r.recent.trades || 0) : 0,
      };
    }
    return {
      v: 1, at: Date.now(),
      account: {
        name: S.selfName || '',
        realmId: g.realm ? g.realm.id : '',
        stage: g.realm ? g.realm.stage : 0,
        cultivation: g.realm ? g.realm.cultivation : 0,
        stones: g.currency && g.currency.spiritStones != null ? g.currency.spiritStones : null,
      },
      roots: g.roots || null,
      skills: g.skills || {},
      market,
      content: {
        items, works, terr, terrBand, terrElem, terrKinds,
        bossSets: (C && C.bossSets) || {},
        bossItems: (C && C.boss) ? Array.from(C.boss) : [],
        /* 首领区域的刷新节奏（每轮多久、窗口多长），材料来源里用得上 */
        bandRealm: (C && C.bandRealm) || {},
        bossTerrs: (C && C.terr) ? Array.from(C.terr.entries())
          .filter(([, v]) => v && v.boss && v.boss.schedule)
          .map(([id, v]) => ({
            id, name: v.name, band: v.band || 0,
            everyMs: v.boss.schedule.everyMs || 0,
            windowMs: v.boss.schedule.windowMs || 0,
          })) : [],
      },
      tpFees: TP_FEE.events.slice(-200),
      /* 台账要带上「正在进行中的这一段」，否则当前正在打的区域会被当成没打过 */
      history: [
        ...(g.activityHistory || []),
        ...(g.activityCurrent ? [g.activityCurrent] : []),
      ].slice(-200),
      activity: g.activityCurrent || null,
      abode: g.abode || null,
      abodeView: abodeView(g),
    };
  }

  function pushCompassSnapshot() {
    if (!GMSTORE.set) return false;
    try {
      const snap = buildCompassSnapshot();
      if (!snap) return false;
      GMSTORE.set(BRIDGE_KEY, JSON.stringify(snap));
      S.bridgedAt = Date.now();
      return true;
    } catch { return false; }
  }

  if (IS_SITE) {
    /* 站点页：只做桥，不渲染游戏面板 */
    document.addEventListener('compass-refresh-request', (ev) => {
      let id = '';
      try { id = (JSON.parse(ev.detail) || {}).id || ''; } catch { }
      const reply = (payload) => {
        try {
          document.dispatchEvent(new CustomEvent('compass-sync-response', {
            detail: JSON.stringify(Object.assign({ source: 'compass-script', id, protocol: 1 }, payload)),
          }));
        } catch { }
      };
      if (!GMSTORE.get) { reply({ error: '脚本没有 GM 存储权限，请在油猴里重新安装一次' }); return; }
      let raw = null;
      try { raw = GMSTORE.get(BRIDGE_KEY, null); } catch { }
      if (!raw) { reply({ error: '游戏页还没有快照，请打开游戏页并等一次同步' }); return; }
      let snap; try { snap = JSON.parse(raw); } catch { reply({ error: '快照不是合法 JSON' }); return; }
      reply({ snapshot: snap, capturedAt: snap.at || Date.now() });
    });
  } else if (IS_GAME) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else boot();
    /* 首次拿到存档后推一次，之后每 30 秒补推（存档/行情都会变） */
    let pushed = false;
    setInterval(() => {
      if (!S.game) return;
      if (!pushed || Date.now() - (S.bridgedAt || 0) > 30000) {
        pushed = pushCompassSnapshot() || pushed;
      }
    }, 5000);
    W.__xlSnapshot = buildCompassSnapshot;
    W.__xlPushSnapshot = pushCompassSnapshot;
  }

  /* 给调试用 */
  W.__xlCompass = {
    S, R, hooks, requestMarket, version: SCRIPT_VER, checkUpdate: checkRemoteVersion,
    ledgerRate, cultRate, actSig, hist: () => CULT_HIST,
  };
})();
