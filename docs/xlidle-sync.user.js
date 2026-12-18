// ==UserScript==
// @name         收益罗盘 · 行情同步桥
// @namespace    xlidle.compass.sync
// @version      0.2.5
// @description  在天机阁页面点一下，把该站本机存储里的行情/存档同步到收益罗盘本地站点。不访问游戏、不发网络请求。
// @match        https://xxidle-tianji.pages.dev/*
// @match        http://127.0.0.1:8899/*
// @match        https://18734898441.github.io/xxidle-compass/*
// @match        http://localhost:8899/*
// @updateURL    https://18734898441.github.io/xxidle-compass/xlidle-sync.user.js
// @downloadURL  https://18734898441.github.io/xxidle-compass/xlidle-sync.user.js
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @noframes
// ==/UserScript==

/*
 * 合规：
 *  1. 只在「天机阁站点」和「本机收益罗盘」两处运行，不匹配游戏域名；
 *  2. 只读取天机阁写入本机的 localStorage / IndexedDB 数据；
 *  3. 不发任何网络请求：跨站传递靠油猴自身的存储（GM storage）；
 *  4. 不修改天机阁的数据，不自动操作任何按钮。
 */

(function () {
  'use strict';
  const VER = '0.2.5';
  const KEY = 'compass-sync-v1';         /* GM 存储里的中转键 */
  const LSK = 'compass-prices-v1';       /* 收益罗盘页面里的 localStorage 键 */
  const SITE_URL = 'https://18734898441.github.io/xxidle-compass/';
  const HOST = location.hostname;
  const IS_TJ = HOST.indexOf('tianji') >= 0;
  const IS_SITE = !IS_TJ;

  /* ---------- 从本机存储里取数据 ---------- */
  function readLocal() {
    const out = {};
    try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); out[k] = localStorage.getItem(k); } } catch (e) { }
    return out;
  }

  function extract() {
    const ls = readLocal();
    const raw = ls['tianji-store-v1'];
    if (!raw) return { error: '本机没有天机阁数据（这个浏览器没同步过）' };
    let store;
    try { store = JSON.parse(raw); } catch (e) { return { error: '数据解析失败' }; }
    const st = (store && store.state) || {};
    const pr = st.prices || {};
    const prof = (st.profiles || [])[0] || null;

    const prices = {};
    for (const id in pr) {
      const v = pr[id] || {}, r = {};
      if (v.buy != null) r.bid = v.buy;
      if (v.sell != null) r.ask = v.sell;
      if (v.trade != null) { r.median = v.trade; r.trades = v.tradeTrades || 0; }
      if (v.buyQty != null) r.bidQty = v.buyQty;
      if (v.sellQty != null) r.askQty = v.sellQty;
      if (Object.keys(r).length) prices[id] = r;
    }
    let at = 0;
    for (const id in pr) { const u = pr[id].updatedAt || 0; if (u > at) at = u; }

    /* 仓库 + 随身：合并成一份「我有什么」清单 */
    const bag = {};
    if (prof) {
      [prof.storage, prof.inventory, prof.carried].forEach(src => {
        if (!src || typeof src !== 'object') return;
        for (const k in src) {
          const n = Number(src[k]) || 0;
          if (n > 0) bag[k] = (bag[k] || 0) + n;
        }
      });
    }

    /* 博古架：精通等级 + 收藏清单 */
    let col = null;
    if (prof && prof.collection) {
      const c = prof.collection;
      col = {
        ranks: c.ranks || {},
        spent: c.spent || 0,
        resets: c.resets || 0,
        startedAt: c.startedAt || 0,
        counts: c.counts || {}
      };
    }

    return {
      at,
      note: '行情来自天机阁本机数据，仅供本人离线参考',
      prices,
      bag,
      col,
      insight: prof ? (prof.insightLevel || 0) : 0,
      bagAt: prof ? prof.updatedAt || 0 : 0,
      me: prof ? { name: prof.name, realm: prof.realmName, skills: prof.skills || {} } : null,
      counts: { prices: Object.keys(prices).length, bag: Object.keys(bag).length }
    };
  }

  /* ---------- 天机阁页面：同步按钮 ---------- */
  function mountTJ() {
    if (document.getElementById('__cmp_sync')) return;
    const wrap = document.createElement('div');
    wrap.id = '__cmp_sync';
    wrap.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;font:12px/1.4 "Microsoft YaHei",sans-serif';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:6px;justify-content:flex-end';

    const go = document.createElement('a');
    go.textContent = '打开收益罗盘 ↗';
    go.href = SITE_URL;
    go.target = '_blank';
    go.rel = 'noreferrer';
    go.style.cssText = 'padding:8px 12px;border-radius:8px;border:1px solid #3a4a3a;background:#141a12;color:#cfc4a6;text-decoration:none;font-size:12px';

    const btn = document.createElement('button');
    btn.textContent = '同步到收益罗盘';
    btn.style.cssText = 'padding:8px 14px;border-radius:8px;border:1px solid #4a7a5a;background:#173020;color:#a8e0b8;cursor:pointer;box-shadow:0 6px 20px #0008';
    btn.onclick = () => {
      const data = extract();
      if (data.error) { alert(data.error); return; }
      GM_setValue(KEY, JSON.stringify(data));
      btn.textContent = '已同步 ' + data.counts.prices + ' 条';
      setTimeout(() => { btn.textContent = '同步到收益罗盘'; }, 2000);
      alert('已同步：行情 ' + data.counts.prices + ' 条 · 仓库 ' + data.counts.bag + ' 种 · 博古架 ' + (data.col ? Object.keys(data.col.counts).length : 0) + ' 件\n打开收益罗盘页面即可看到。');
    };
    row.appendChild(go);
    row.appendChild(btn);
    wrap.appendChild(row);
    const tip = document.createElement('div');
    tip.textContent = '只读本机存储 · v' + VER;
    tip.style.cssText = 'text-align:right;color:#6f7a68;font-size:10px;margin-top:4px';
    wrap.appendChild(tip);
    document.body.appendChild(wrap);
  }

  /* ---------- 收益罗盘页面：接收并写入 ---------- */
  function applyToSite() {
    let raw;
    try { raw = GM_getValue(KEY, ''); } catch (e) { return; }
    if (!raw) return;
    let data;
    try { data = JSON.parse(raw); } catch (e) { return; }
    if (!data || !data.prices) return;

    /* 用「时间 + 行情条数 + 仓库条数」做指纹：任何一项变了就替换，
       避免只更新脚本（新增仓库字段）时因时间戳没变而被跳过 */
    const sig = (data.at || 0) + '|' + Object.keys(data.prices || {}).length + '|' + Object.keys(data.bag || {}).length;
    let curSig = '';
    try { curSig = JSON.parse(localStorage.getItem(LSK) || '{}')._sig || ''; } catch (e) { }
    if (curSig === sig) return;

    data._sig = sig;
    localStorage.setItem(LSK, JSON.stringify(data));
    location.reload();
  }

  function mountSiteBadge() {
    let raw = '';
    try { raw = GM_getValue(KEY, ''); } catch (e) { }
    if (!raw) return;
    let d; try { d = JSON.parse(raw); } catch (e) { return; }
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99999;font:11px/1.4 "Microsoft YaHei",sans-serif;color:#7f8b7a;background:#0e130dcc;border:1px solid #26302a;border-radius:6px;padding:4px 8px';
    el.textContent = '行情 ' + (d.counts ? d.counts.prices : 0) + ' 条 · 仓库 ' + (d.counts ? (d.counts.bag || 0) : 0) + ' 种 · v' + VER;
    document.body.appendChild(el);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { IS_TJ ? mountTJ() : (applyToSite(), mountSiteBadge()); });
  } else {
    IS_TJ ? mountTJ() : (applyToSite(), mountSiteBadge());
  }
})();
