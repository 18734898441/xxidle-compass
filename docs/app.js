/* 收益罗盘 · 数据站  ——  纯原生实现，无框架、无构建、无后端
 * 数据来源：
 *   1) 油猴脚本经 GM 存储桥推送的快照（CustomEvent：compass-refresh-request / compass-sync-response）
 *   2) 手动导入 JSON
 *   3) localStorage 里的上一份快照
 */
(() => {
  'use strict';

  const SNAP_KEY = 'compass-snapshot-v1';
  const HIST_KEY = 'compass-pricehist-v1';
  const SET_KEY = 'compass-settings-v1';
  const VERSION = '0.1.0';
  const TAX = 0.03;

  const S = {
    snap: null,
    hist: [],
    set: { tab: 'overview', priceMode: 'market', sort: {}, q: '', cat: 'all' },
    sync: 'idle',          // idle | waiting | ok | fail
    syncMsg: '',
  };

  /* ---------------- 基础工具 ---------------- */
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const nf = (v, d = 0) => (v == null || !isFinite(v)) ? '—' : Number(v).toLocaleString('zh-CN', { maximumFractionDigits: d });
  const gold = (v) => {
    const x = Number(v);
    if (!isFinite(x)) return '—';
    if (Math.abs(x) >= 1e8) return (x / 1e8).toFixed(2) + '亿';
    if (Math.abs(x) >= 1e4) return (x / 1e4).toFixed(2) + '万';
    return nf(Math.round(x));
  };
  const pct = (v, d = 1) => (v == null || !isFinite(v)) ? '—' : (v * 100).toFixed(d) + '%';
  const dur = (ms) => {
    if (ms == null || !isFinite(ms) || ms < 0) return '—';
    const s = Math.round(ms / 1000);
    if (s < 60) return s + '秒';
    const m = s / 60; if (m < 60) return (m < 10 ? m.toFixed(1) : Math.round(m)) + '分';
    const h = m / 60; if (h < 24) return (h < 10 ? h.toFixed(1) : Math.round(h)) + '小时';
    return (h / 24).toFixed(1) + '天';
  };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { } };
  const load = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };

  /* ---------------- 快照归一化 ---------------- */
  const REALM_CN = { ningqi: '炼气', zhuji: '筑基', jindan: '金丹', yuanyuan: '元婴', yuanying: '元婴', huashen: '化神', lianxu: '炼虚', heti: '合体', dacheng: '大乘', dujie: '渡劫' };
  const STAGE_CN = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八'];

  function normSnapshot(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('不是有效的 JSON 对象');
    const snap = raw.snapshot || raw;
    const content = snap.content || {};
    const items = {};
    const srcItems = content.items || snap.items || {};
    for (const [id, v] of Object.entries(srcItems)) {
      if (!v || typeof v !== 'object') continue;
      items[id] = {
        name: v.name || id,
        category: v.category || '',
        quality: v.quality || '',
        salePrice: v.salePrice != null ? Number(v.salePrice) : null,
        element: v.element || '',
        gear: v.gear || null,
        set: v.set || (v.gear && v.gear.set) || '',
      };
    }
    let works = content.works || snap.works || [];
    if (!Array.isArray(works)) works = Object.values(works);
    works = works.filter(w => w && w.id).map(w => ({
      id: w.id, name: w.name || w.id, skill: w.skill || '', kind: w.kind || 'gathering',
      level: Number(w.level) || 1, durationMs: Number(w.durationMs) || 0, xp: Number(w.xp) || 0,
      inputs: w.inputs || {}, outputs: w.outputs || {},
    }));
    const market = {};
    const srcMk = snap.market || {};
    for (const [id, r] of Object.entries(srcMk)) {
      if (!r) continue;
      market[id] = {
        bid: r.bid != null ? Number(r.bid) : (r.bidUnit != null ? Number(r.bidUnit) : null),
        bidQty: Number(r.bidQty || r.bidQty2 || 0) || 0,
        ask: r.ask != null ? Number(r.ask) : (r.askUnit != null ? Number(r.askUnit) : null),
        askQty: Number(r.askQty || 0) || 0,
        median: r.median != null ? Number(r.median) : null,
        trades: Number(r.trades || 0) || 0,
        prev: r.prev != null ? Number(r.prev) : null,
      };
    }
    const acct = snap.account || {};
    return {
      v: snap.v || 1,
      at: Number(snap.at || raw.capturedAt || Date.now()),
      account: {
        name: acct.name || acct.username || '',
        realmId: acct.realmId || (snap.realm && snap.realm.id) || '',
        stage: Number(acct.stage || (snap.realm && snap.realm.stage) || 0),
        cultivation: Number(acct.cultivation || (snap.realm && snap.realm.cultivation) || 0),
        stones: Number(acct.stones || 0) || null,
      },
      skills: snap.skills || {},
      inventory: snap.inventory || {},
      gear: snap.gear || snap.gearWear || {},
      abode: snap.abode || null,
      activity: snap.activity || snap.activityCurrent || null,
      history: Array.isArray(snap.history) ? snap.history : (Array.isArray(snap.activityHistory) ? snap.activityHistory : []),
      market,
      content: { items, works },
    };
  }

  /* ---------------- 价格口径 ---------------- */
  function npcPrice(id) {
    const it = S.snap && S.snap.content.items[id];
    return it && it.salePrice != null ? it.salePrice : null;
  }
  function priceOf(id, mode) {
    const m = S.snap && S.snap.market[id];
    const npc = npcPrice(id);
    const mm = mode || S.set.priceMode;
    if (mm === 'npc') return npc;
    if (!m) return null;
    if (mm === 'bid') return m.bid;
    if (mm === 'ask') return m.ask;
    if (mm === 'median') return m.median;
    /* market：优先近期成交中位（扣税），没有就退回买一价，再没有就 NPC */
    if (m.median != null && m.trades >= 3) return m.median * (1 - TAX);
    if (m.bid != null) return m.bid * (1 - TAX);
    return npc;
  }
  const priceLabel = () => ({ market: '坊市成交(扣税)', median: '成交中位', bid: '买盘最高', ask: '卖盘最低', npc: '商人回收' })[S.set.priceMode] || '坊市成交';

  /* ---------------- 表格组件 ---------------- */
  function renderTable(cols, rows, key, tableId) {
    const st = S.set.sort[tableId] || { by: cols[0].k, dir: -1 };
    const col = cols.find(c => c.k === st.by) || cols[0];
    const dir = st.dir;
    const sorted = [...rows].sort((a, b) => {
      const av = col.raw ? col.raw(a) : a[col.k];
      const bv = col.raw ? col.raw(b) : b[col.k];
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av).localeCompare(String(bv), 'zh-CN') * dir;
    });
    const head = cols.map(c => `<th data-t="${tableId}" data-k="${c.k}">${esc(c.t)}${st.by === c.k ? `<span class="ar">${dir > 0 ? '▲' : '▼'}</span>` : ''}</th>`).join('');
    const body = sorted.slice(0, 500).map(r => '<tr>' + cols.map(c => {
      const v = c.render ? c.render(r) : esc(r[c.k]);
      return `<td${c.num ? ' class="num"' : ''}>${v}</td>`;
    }).join('') + '</tr>').join('');
    return `<div class="wrap"><table><thead><tr>${head}</tr></thead><tbody>${body ||
      `<tr><td colspan="${cols.length}" class="dim" style="text-align:center;padding:20px">没有匹配的行</td></tr>`}</tbody></table></div>`;
  }

  /* ---------------- 视图：总览 ---------------- */
  function viewOverview() {
    if (!S.snap) return emptyBox();
    const a = S.snap.account, sk = S.snap.skills || {};
    const top = marketRows().filter(r => r.total != null).sort((x, y) => y.total - x.total).slice(0, 8);
    const act = S.snap.activity;
    const work = act && (S.snap.content.works.find(w => w.id === act.workId));
    const mkCount = Object.keys(S.snap.market).length;
    return `
    <div class="grid c4">
      <div class="card"><h3>角色</h3>
        <div class="big">${esc(a.name || '未命名')}</div>
        <div class="dim">${esc(REALM_CN[a.realmId] || a.realmId || '—')} ${a.stage ? STAGE_CN[a.stage - 1] || a.stage : ''}层</div>
        <div class="row"><span class="k">修为</span><span class="mono">${nf(a.cultivation, 2)}</span></div>
        <div class="row"><span class="k">灵石</span><span class="mono">${a.stones ? gold(a.stones) : '—'}</span></div>
      </div>
      <div class="card"><h3>当前作业</h3>
        ${act ? `<div class="big" style="font-size:15px">${esc(work ? work.name : act.workId || '—')}</div>
          <div class="row"><span class="k">已挂</span><span class="mono">${dur((act.toAt || 0) - (act.fromAt || 0))}</span></div>
          <div class="row"><span class="k">完成</span><span class="mono">${nf(act.cycles || 0)} 次</span></div>`
        : '<div class="dim">没有进行中的作业</div>'}
      </div>
      <div class="card"><h3>行情</h3>
        <div class="big">${nf(mkCount)}</div>
        <div class="dim">条报价 · 口径 ${esc(priceLabel())}</div>
        <div class="row"><span class="k">最近同步</span><span class="mono">${S.snap.at ? new Date(S.snap.at).toLocaleString('zh-CN') : '—'}</span></div>
      </div>
      <div class="card"><h3>百艺总等级</h3>
        <div class="big">${nf(Object.values(sk).reduce((a, b) => a + (typeof levelOf(b) === 'number' ? levelOf(b) : 0), 0))}</div>
        <div class="dim">技能 ${Object.keys(sk).length} 门</div>
      </div>
    </div>
    <div class="card"><h3>行情 Top 8（按${esc(priceLabel())}单件价）</h3>
      ${top.length ? renderTable([
        { k: 'name', t: '物品', render: r => `<span style="color:${r.color}">${esc(r.name)}</span>` },
        { k: 'category', t: '品类' },
        { k: 'unit', t: '单价', num: true, render: r => gold(r.unit) },
        { k: 'npc', t: 'NPC', num: true, render: r => r.npc != null ? gold(r.npc) : '—' },
        { k: 'trades', t: '成交', num: true },
      ], top, 'x', 'ov-top') : '<div class="dim">还没有行情数据</div>'}
    </div>`;
  }

  /* ---------------- 视图：行情 ---------------- */
  const QUALITY_COLOR = { ordinary: '#cfc0a2', uncommon: '#8fbf7a', rare: '#7aa2d8', epic: '#b98fe0', legendary: '#e0b96b' };
  const QUALITY_CN = { ordinary: '普通', uncommon: '罕见', rare: '稀有', epic: '史诗', legendary: '传说' };

  function marketRows() {
    const out = [];
    const C = S.snap ? S.snap.content : null;
    if (!C) return out;
    for (const id of Object.keys(S.snap.market)) {
      const base = id.split('~')[0];
      const it = C.items[base] || C.items[id] || {};
      const unit = priceOf(id);
      const npc = npcPrice(id);
      const m = S.snap.market[id];
      out.push({
        id, base, name: it.name || base, category: it.category || '其他',
        quality: it.quality || '', color: QUALITY_COLOR[it.quality] || '#cfc0a2',
        npc, unit, trades: m ? m.trades : 0,
        bid: m ? m.bid : null, ask: m ? m.ask : null, median: m ? m.median : null,
        vsNpc: npc && unit != null ? unit / npc : null,
        total: unit,
      });
    }
    return out;
  }

  function viewMarket() {
    if (!S.snap) return emptyBox();
    const all = marketRows();
    const cats = {};
    for (const r of all) cats[r.category] = (cats[r.category] || 0) + 1;
    const catList = Object.keys(cats).sort((a, b) => cats[b] - cats[a]).slice(0, 12);
    const q = S.set.q.trim();
    const rows = all.filter(r =>
      (S.set.cat === 'all' || r.category === S.set.cat) &&
      (!q || r.name.includes(q) || r.id.includes(q)));
    const modes = [['market', '坊市成交(扣税)'], ['median', '成交中位'], ['bid', '买盘最高'], ['ask', '卖盘最低'], ['npc', '商人回收']];
    return `
    <div class="card">
      <div class="bar">
        <input type="search" id="q" placeholder="搜物品名 / id" value="${esc(S.set.q)}" style="min-width:160px">
        <span class="dim">口径</span>
        ${modes.map(([k, t]) => `<button class="chip ${S.set.priceMode === k ? 'on' : ''}" data-mode="${k}">${t}</button>`).join('')}
      </div>
      <div class="bar">
        <button class="chip ${S.set.cat === 'all' ? 'on' : ''}" data-cat="all">全部 ${all.length}</button>
        ${catList.map(c => `<button class="chip ${S.set.cat === c ? 'on' : ''}" data-cat="${esc(c)}">${esc(c)} ${cats[c]}</button>`).join('')}
      </div>
      ${renderTable([
        { k: 'name', t: '物品', render: r => `<span style="color:${r.color}">${esc(r.name)}</span>` },
        { k: 'category', t: '品类' },
        { k: 'unit', t: '单价', num: true, render: r => r.unit != null ? gold(r.unit) : '<span class="dim">—</span>' },
        { k: 'npc', t: 'NPC', num: true, render: r => r.npc != null ? gold(r.npc) : '—' },
        { k: 'vsNpc', t: '×NPC', num: true, render: r => r.vsNpc == null ? '—' : `<span class="${r.vsNpc >= 1 ? 'up' : 'dim'}">${r.vsNpc.toFixed(1)}×</span>` },
        { k: 'trades', t: '成交', num: true },
        { k: 'bid', t: '买一', num: true, render: r => r.bid != null ? gold(r.bid) : '—' },
        { k: 'ask', t: '卖一', num: true, render: r => r.ask != null ? gold(r.ask) : '—' },
      ], rows, 'x', 'market')}
      <div class="dim" style="margin-top:6px">单价随上方「口径」切换；×NPC &gt; 1 表示挂坊市比卖商人划算。共 ${rows.length} / ${all.length} 条。</div>
    </div>`;
  }

  /* ---------------- 视图：数据 ---------------- */
  function viewData() {
    const at = S.snap ? new Date(S.snap.at).toLocaleString('zh-CN') : '—';
    return `
    <div class="grid c2">
      <div class="card"><h3>同步状态</h3>
        <div class="row"><span class="k">桥接</span><span>${S.sync === 'ok' ? '<span class="tag good">已连通</span>' : S.sync === 'waiting' ? '<span class="tag warn">等待脚本</span>' : '<span class="tag">未连接</span>'}</span></div>
        <div class="row"><span class="k">最近快照</span><span class="mono">${at}</span></div>
        <div class="row"><span class="k">行情条数</span><span class="mono">${S.snap ? Object.keys(S.snap.market).length : 0}</span></div>
        <div class="dim" style="margin-top:6px">${esc(S.syncMsg || '脚本装好后，游戏里点一次「同步」即可。也可以直接导入 JSON。')}</div>
        <div style="margin-top:8px"><button class="btn primary" id="btnSync2">从游戏同步</button>
          <button class="btn" id="btnClear">清空本机数据</button></div>
      </div>
      <div class="card"><h3>价格历史（本机）</h3>
        ${S.hist.length ? `<div class="dim">已记录 ${S.hist.length} 个快照点，最早 ${new Date(S.hist[0].at).toLocaleString('zh-CN')}</div>
          <div class="row"><span class="k">跟踪物品</span><span class="mono">${Object.keys(S.hist[S.hist.length - 1].prices || {}).length}</span></div>`
        : '<div class="dim">还没有历史。每次同步会自动记一个价格点。</div>'}
      </div>
    </div>
    <div class="card"><h3>导入 JSON</h3>
      <div class="drop" id="drop">把脚本导出的 JSON 拖到这里，或点上方「导入 JSON」</div>
      <div class="dim" style="margin-top:6px">接受 ${esc('{account, skills, inventory, market, content:{items,works}, history}')} 这类结构。</div>
    </div>`;
  }

  function emptyBox() {
    return `<div class="card"><div class="empty">
      <div style="font-size:16px;color:#cbb994;margin-bottom:6px">还没有数据</div>
      <div>装好油猴脚本后，在游戏里点右上角「收益罗盘 · 同步」；<br>或者点上方「导入 JSON」手动塞一份快照。</div>
      <div style="margin-top:10px"><button class="btn primary" id="btnSync3">从游戏同步</button></div>
    </div></div>`;
  }

  /* ---------------- 同步（GM 存储桥） ---------------- */
  function requestSync() {
    S.sync = 'waiting'; S.syncMsg = '正在请求脚本…';
    render();
    const id = 'r' + Date.now().toString(36);
    let done = false;
    const onResp = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.detail); } catch { return; }
      if (msg.source !== 'compass-script' || msg.id !== id) return;
      done = true;
      document.removeEventListener('compass-sync-response', onResp);
      if (msg.error) {
        S.sync = 'fail'; S.syncMsg = '脚本返回：' + msg.error;
        render(); return;
      }
      try {
        const s = normSnapshot(msg.snapshot);
        applySnapshot(s);
        S.sync = 'ok'; S.syncMsg = '已从脚本同步（' + new Date().toLocaleTimeString('zh-CN') + '）';
      } catch (e) {
        S.sync = 'fail'; S.syncMsg = '快照格式不对：' + e.message;
      }
      render();
    };
    document.addEventListener('compass-sync-response', onResp);
    document.dispatchEvent(new CustomEvent('compass-refresh-request', { detail: JSON.stringify({ source: 'compass-site', id }) }));
    setTimeout(() => {
      if (done) return;
      document.removeEventListener('compass-sync-response', onResp);
      S.sync = 'fail';
      S.syncMsg = '没收到脚本响应。确认脚本已安装且匹配本站地址。';
      render();
    }, 4000);
  }

  function applySnapshot(snap) {
    S.snap = snap;
    save(SNAP_KEY, snap);
    /* 记价格历史 */
    const prices = {};
    for (const [id, m] of Object.entries(snap.market)) {
      const p = m.median != null ? m.median : m.bid;
      if (p != null) prices[id] = p;
    }
    if (Object.keys(prices).length) {
      S.hist = load(HIST_KEY, []);
      S.hist.push({ at: snap.at || Date.now(), prices });
      if (S.hist.length > 240) S.hist = S.hist.slice(-240);
      save(HIST_KEY, S.hist);
    }
  }

  /* ---------------- 技能等级 ---------------- */
  /* 客户端阈值表：前 99 级 100*(1.12^i-1)/0.12，之后每级 +10% 且增幅 ×1.145 */
  const LEVELS = (() => {
    const arr = Array.from({ length: 99 }, (_, i) => Math.round(100 * (Math.pow(1.12, i) - 1) / 0.12));
    let last = arr[98], step = last * 0.1;
    for (let l = 100; l <= 241; l++) { last += step; arr.push(Math.round(last)); step *= 1.145; }
    return arr;
  })();
  function skillLevel(xp) {
    const v = Number(xp);
    if (!isFinite(v) || v <= 0) return 0;
    /* LEVELS[i] 是第 i+1 级所需的累计经验 */
    let lv = 1;
    for (let i = 1; i < LEVELS.length; i++) {
      if (v >= LEVELS[i - 1]) lv = i; else break;
    }
    return lv;
  }
  function levelOf(v) {
    if (typeof v === 'number') return skillLevel(v);
    if (v && typeof v === 'object' && typeof v.level === 'number') return v.level;
    return null;
  }

  const VIEWS = { overview: ['总览', viewOverview], market: ['行情', viewMarket], data: ['数据', viewData] };

  function render() {
    const nav = document.getElementById('nav');
    nav.innerHTML = Object.entries(VIEWS).map(([k, [t]]) =>
      `<button data-tab="${k}" class="${S.set.tab === k ? 'on' : ''}">${t}</button>`).join('');
    const view = VIEWS[S.set.tab] ? VIEWS[S.set.tab][1]() : viewOverview();
    document.getElementById('view').innerHTML = view;
    const st = document.getElementById('syncState');
    st.textContent = S.sync === 'ok' ? '已同步' : S.sync === 'waiting' ? '同步中…' : S.snap ? '本机有数据' : '未同步';
    st.className = 'tag ' + (S.sync === 'ok' ? 'good' : S.sync === 'waiting' ? 'warn' : '');
    save(SET_KEY, { tab: S.set.tab, priceMode: S.set.priceMode, cat: S.set.cat });
  }

  /* ---------------- 事件 ---------------- */
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-tab],[data-mode],[data-cat],[data-t],#btnSync,#btnSync2,#btnSync3,#btnImport,#btnClear');
    if (!el) return;
    if (el.dataset.tab) { S.set.tab = el.dataset.tab; render(); return; }
    if (el.dataset.mode) { S.set.priceMode = el.dataset.mode; render(); return; }
    if (el.dataset.cat) { S.set.cat = el.dataset.cat; render(); return; }
    if (el.dataset.t) {
      const id = el.dataset.t, k = el.dataset.k;
      const cur = S.set.sort[id] || { by: k, dir: -1 };
      S.set.sort[id] = cur.by === k ? { by: k, dir: -cur.dir } : { by: k, dir: -1 };
      render(); return;
    }
    if (el.id === 'btnSync' || el.id === 'btnSync2' || el.id === 'btnSync3') { requestSync(); return; }
    if (el.id === 'btnImport') { document.getElementById('file').click(); return; }
    if (el.id === 'btnClear') {
      localStorage.removeItem(SNAP_KEY); localStorage.removeItem(HIST_KEY);
      S.snap = null; S.hist = []; render(); return;
    }
  });

  document.addEventListener('input', (e) => {
    if (e.target.id === 'q') {
      S.set.q = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const again = document.getElementById('q');
      if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { } }
    }
  });

  document.getElementById('file').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const text = await f.text();
    importText(text);
    e.target.value = '';
  });

  function importText(text) {
    try {
      const snap = normSnapshot(JSON.parse(text));
      applySnapshot(snap);
      S.set.tab = 'overview';
      S.sync = 'ok'; S.syncMsg = '已导入 JSON';
      render();
    } catch (err) {
      alert('导入失败：' + err.message);
    }
  }

  /* 拖拽导入 */
  document.addEventListener('dragover', (e) => {
    const d = e.target.closest('#drop');
    if (d) { e.preventDefault(); d.classList.add('on'); }
  });
  document.addEventListener('dragleave', (e) => {
    const d = e.target.closest('#drop');
    if (d) d.classList.remove('on');
  });
  document.addEventListener('drop', async (e) => {
    const d = e.target.closest('#drop');
    if (!d) return;
    e.preventDefault(); d.classList.remove('on');
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) importText(await f.text());
  });

  /* 启动 */
  (() => {
    const link = document.createElement('link');
    link.rel = 'icon';
    link.href = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#151a16"/><text x="16" y="22" font-size="18" text-anchor="middle" fill="#e0b96b">盘</text></svg>');
    document.head.appendChild(link);
  })();
  (function boot() {
    const s = load(SET_KEY, {});
    if (s.tab) S.set.tab = s.tab;
    if (s.priceMode) S.set.priceMode = s.priceMode;
    if (s.cat) S.set.cat = s.cat;
    S.hist = load(HIST_KEY, []);
    const cached = load(SNAP_KEY, null);
    if (cached) { try { S.snap = normSnapshot(cached); } catch { } }
    render();
    /* 站点打开时自动向脚本要一次 */
    if (!S.snap) setTimeout(requestSync, 600);
    window.__compass = { S, importText, normSnapshot };
  })();
})();
