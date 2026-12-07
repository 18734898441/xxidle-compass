/* 收益罗盘 · 数据站
 * 纯原生实现（无框架、无构建、无后端）。数据来源：
 *   1) 油猴脚本经 GM 存储桥推送的快照（CustomEvent：compass-refresh-request / compass-sync-response）
 *   2) 手动导入 JSON
 *   3) localStorage 缓存
 */
(() => {
  'use strict';

  const SNAP_KEY = 'compass-snapshot-v1';
  const HIST_KEY = 'compass-pricehist-v1';
  const SET_KEY = 'compass-settings-v1';
  const TAX = 0.03;
  const THEMES = [['gold', '玄金'], ['jade', '青玉'], ['cinnabar', '赤霞'], ['inkblue', '墨蓝'], ['paper', '宣纸'], ['tianji', '天机']];
  const LAYOUTS = [['table', '表格'], ['card', '卡片']];
  const COLS = [['normal', '标准'], ['minimal', '极简']];
  const DENSITY = [['normal', '标准'], ['compact', '紧凑']];

  const S = {
    snap: null, hist: [],
    set: { tab: 'overview', priceMode: 'market', sort: {}, q: '', cat: 'all', slot: 'all', theme: 'gold' },
    sync: 'idle', syncMsg: '',
  };

  /* ---------------- 工具 ---------------- */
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

  const REALM_CN = { ningqi: '炼气', zhuji: '筑基', jindan: '金丹', yuanying: '元婴', huashen: '化神', lianxu: '炼虚', heti: '合体', dacheng: '大乘', dujie: '渡劫' };
  const STAGE_CN = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八'];
  const SKILL_CN = {
    herbalism: '采药', farming: '种药', alchemy: '炼丹', mining: '采矿', woodcutting: '伐木',
    smithing: '锻造', crafting: '制作', enhancing: '强化', fishing: '钓鱼', husbandry: '饲养',
    cooking: '烹饪', talismans: '制符', metal: '金系', wood: '木系', water: '水系', fire: '火系', earth: '土系',
  };
  const SKILL_GROUP = [
    ['丹道', ['herbalism', 'farming', 'alchemy']],
    ['器道', ['mining', 'woodcutting', 'smithing', 'crafting', 'enhancing']],
    ['膳道', ['fishing', 'husbandry', 'cooking']],
    ['符道', ['talismans']],
  ];

  /* ---------------- 技能等级 ---------------- */
  const LEVELS = (() => {
    const arr = Array.from({ length: 99 }, (_, i) => Math.round(100 * (Math.pow(1.12, i) - 1) / 0.12));
    let last = arr[98], step = last * 0.1;
    for (let l = 100; l <= 241; l++) { last += step; arr.push(Math.round(last)); step *= 1.145; }
    return arr;
  })();
  function skillLevel(xp) {
    const v = Number(xp);
    if (!isFinite(v) || v <= 0) return 0;
    let lv = 1;
    for (let i = 1; i < LEVELS.length; i++) { if (v >= LEVELS[i - 1]) lv = i; else break; }
    return lv;
  }
  function skillProgress(xp) {
    const v = Number(xp) || 0, lv = skillLevel(v);
    const cur = lv > 0 ? LEVELS[lv - 1] : 0, next = LEVELS[lv];
    return next ? Math.max(0, Math.min(1, (v - cur) / (next - cur))) : 1;
  }

  /* ---------------- 快照 ---------------- */
  function normSnapshot(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('不是有效的 JSON 对象');
    const snap = raw.snapshot || raw;
    const content = snap.content || {};
    const items = {};
    for (const [id, v] of Object.entries(content.items || snap.items || {})) {
      if (!v || typeof v !== 'object') continue;
      items[id] = {
        name: v.name || id, category: v.category || '', quality: v.quality || '',
        salePrice: v.salePrice != null ? Number(v.salePrice) : null,
        element: v.element || '',
        baseId: v.baseId || id,
        desc: v.desc || '',
        gear: v.gear || null,
        set: v.set || (v.gear && v.gear.bossSet) || '',
      };
    }
    let works = content.works || snap.works || [];
    if (!Array.isArray(works)) works = Object.values(works);
    works = works.filter(w => w && w.id).map(w => ({
      id: w.id, name: w.name || w.id, skill: w.skill || '', kind: w.kind || 'gathering',
      level: Number(w.level) || 1, durationMs: Number(w.durationMs) || 0, xp: Number(w.xp) || 0,
      inputs: w.inputs || {}, outputs: w.outputs || {},
      qualityVariants: w.qualityVariants || null,
    }));
    const market = {};
    for (const [id, r] of Object.entries(snap.market || {})) {
      if (!r) continue;
      market[id] = {
        bid: r.bid != null ? Number(r.bid) : null,
        bidQty: Number(r.bidQty || 0) || 0,
        ask: r.ask != null ? Number(r.ask) : null,
        askQty: Number(r.askQty || 0) || 0,
        median: r.median != null ? Number(r.median) : null,
        trades: Number(r.trades || 0) || 0,
        prev: r.prev != null ? Number(r.prev) : null,
      };
    }
    const a = snap.account || {};
    return {
      v: snap.v || 1,
      at: Number(snap.at || raw.capturedAt || Date.now()),
      account: {
        name: a.name || '', realmId: a.realmId || '', stage: Number(a.stage || 0),
        cultivation: Number(a.cultivation || 0), stones: a.stones != null ? Number(a.stones) : null,
        roots: snap.roots || a.roots || null,
      },
      skills: snap.skills || {}, inventory: snap.inventory || {},
      gear: snap.gear || {}, abode: snap.abode || null, abodeView: snap.abodeView || null, rate: snap.rate || null,
      activity: snap.activity || snap.activityCurrent || null,
      history: Array.isArray(snap.history) ? snap.history : [],
      tpFees: Array.isArray(snap.tpFees) ? snap.tpFees : [],
      market, content: {
        items, works,
        terr: content.terr || snap.terr || {},
        terrBand: content.terrBand || snap.terrBand || {},
        terrElem: content.terrElem || snap.terrElem || {},
        terrKinds: content.terrKinds || snap.terrKinds || {},
        bossSets: content.bossSets || snap.bossSets || {},
        bossItems: content.bossItems || snap.bossItems || [],
        bossTerrs: content.bossTerrs || snap.bossTerrs || [],
        bandRealm: content.bandRealm || snap.bandRealm || {},
      },
    };
  }

  /* ---------------- 价格 ---------------- */
  const MODES = [['market', '坊市成交(扣税)'], ['median', '成交中位'], ['bid', '买盘最高'], ['ask', '卖盘最低'], ['npc', '商人回收']];
  const modeLabel = () => (MODES.find(m => m[0] === S.set.priceMode) || MODES[0])[1];

  function npcPrice(id) {
    const it = S.snap && S.snap.content.items[String(id).split('~')[0]];
    return it && it.salePrice != null ? it.salePrice : null;
  }
  function priceOf(id) {
    const m = S.snap && (S.snap.market[id] || S.snap.market[String(id).split('~')[0]]);
    const npc = npcPrice(id), mode = S.set.priceMode;
    if (mode === 'npc') return npc;
    if (!m) return npc;
    if (mode === 'bid') return m.bid;
    if (mode === 'ask') return m.ask;
    if (mode === 'median') return m.median;
    if (m.median != null && m.trades >= 3) return m.median * (1 - TAX);
    if (m.bid != null) return m.bid * (1 - TAX);
    return npc;
  }

  /** 坊市能卖出的价：近 7 日成交中位（≥3 笔）扣税，其次买一价扣税；都没有返回 null */
  function marketValue(id) {
    const base = String(id).split('~')[0];
    const m = (S.snap && (S.snap.market[id] || S.snap.market[base])) || null;
    if (!m) return null;
    if (m.median != null && (m.trades || 0) >= 3) return m.median * (1 - TAX);
    if (m.bid != null) return m.bid * (1 - TAX);
    return null;
  }

  /* ---------------- 表格 ---------------- */
  function table(cols, rows, id, defSort) {
    const st = S.set.sort[id] || defSort || { by: cols[0].k, dir: -1 };
    const col = cols.find(c => c.k === st.by) || cols[0];
    const sorted = [...rows].sort((a, b) => {
      const av = col.raw ? col.raw(a) : a[col.k];
      const bv = col.raw ? col.raw(b) : b[col.k];
      if (av == null) return 1;
      if (bv == null) return -1;
      let c = 0;
      if (typeof av === 'number' && typeof bv === 'number') c = av - bv;
      else c = String(av).localeCompare(String(bv), 'zh-CN');
      if (c === 0) c = String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
      return c * st.dir;
    });
    const head = cols.map(c => `<th class="${c.num ? 'num' : ''}" data-t="${id}" data-k="${c.k}">${c.t}${st.by === c.k ? `<span class="ar">${st.dir > 0 ? '▲' : '▼'}</span>` : ''}</th>`).join('');
    const body = sorted.slice(0, 600).map(r => '<tr>' + cols.map(c => {
      /* 没样本的区域：数字列留白，别显示成 0 让人误解 */
      if (r.__blank && c.num && c.k !== 'hours') return `<td class="${c.num ? 'num' : ''}"><span class="dim">—</span></td>`;
      const v = c.render ? c.render(r) : esc(r[c.k]);
      return `<td class="${c.num ? 'num' : ''}">${v}</td>`;
    }).join('') + '</tr>').join('');
    return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${body ||
      `<tr><td colspan="${cols.length}" class="dim" style="text-align:center;padding:22px">没有匹配的行</td></tr>`}</tbody></table></div>`;
  }

  const ELEM_CN = { metal: '金', wood: '木', water: '水', fire: '火', earth: '土' };
  /* 档位→推荐境界：以游戏里的表为准（1-3 炼气、4-5 筑基、6 金丹、7 元婴） */
  const REALM_TAG = { '炼气': '', '筑基': 'good', '金丹': 'warn', '元婴': 'bad' };
  const REALM_ID_CN = { ningqi: '炼气', zhuji: '筑基', jindan: '金丹', yuanying: '元婴' };
  function bandInfo(band) {
    const rec = ((S.snap && S.snap.content && S.snap.content.bandRealm) || {})[band];
    if (rec && rec.realmId) {
      const cn = REALM_ID_CN[rec.realmId] || rec.realmId;
      return { realmId: rec.realmId, realm: cn, label: cn + ' ' + rec.from + '–' + rec.to };
    }
    return { realmId: '', realm: '', label: '' };
  }
  /* 五行相克：金→木→土→水→火→金 */
  const KEEPS = { metal: 'wood', wood: 'earth', earth: 'water', water: 'fire', fire: 'metal' };
    function huntTerrName(wid) {
    const tid = String(wid || '').replace(/^hunt_/, '');
    const terr = (S.snap && S.snap.content && S.snap.content.terr) || {};
    if (!terr[tid]) return '';
    return (String(wid).startsWith('hunt_b_') ? '首领 · ' : '猎场 · ') + terr[tid];
  }
  const SLOT_CN = { weapon: '法器', head: '头冠', armour: '护甲', legs: '护腿', feet: '鞋履', accessory: '饰品', tool: '工具', pouch: '储物袋' };
  const TERR_CN = {};
  const QCOLOR = { ordinary: '#cfc0a2', uncommon: '#8fbf7a', rare: '#7aa2d8', epic: '#b98fe0', legendary: 'var(--gold)' };
  const QCN = { ordinary: '普通', uncommon: '罕见', rare: '稀有', epic: '史诗', legendary: '传说' };
  function itemName(r) { return `<span style="color:${QCOLOR[r.quality] || '#cfc0a2'}">${esc(r.name)}</span>`; }

  function marketRows() {
    const out = [];
    if (!S.snap) return out;
    const C = S.snap.content;
    for (const id of Object.keys(S.snap.market)) {
      const base = id.split('~')[0];
      const it = C.items[base] || C.items[id] || {};
      const m = S.snap.market[id];
      const unit = priceOf(id), npc = npcPrice(id);
      out.push({
        id, base, name: it.name || base, category: it.category || '其他', quality: it.quality || '',
        element: it.element || '', gear: it.gear || null, set: it.set || '',
        npc, unit, trades: m.trades, bid: m.bid, ask: m.ask, median: m.median,
        vsNpc: npc && unit != null ? unit / npc : null,
      });
    }
    return out;
  }

  /* ---------------- 视图 ---------------- */
  const VIEWS = {
    overview: ['总览', '角色、行情与收益一眼看全', viewOverview],
    market: ['行情', '坊市报价、利润与承接', viewMarket],
    crafting: ['制作', '丹膳器符的利润与工时', viewCrafting],
    gathering: ['采集', '采集种植饲养的每小时收益', viewGathering],
    gear: ['装备大全', '六部位装备 · 基础属性 · 境界与套装', viewGear],
    loadout: ['配装', '部位、品质、境界与灵根适配', viewLoadout],
    abode: ['洞府', '灵田 · 栏舍 · 鱼塘 · 营造', viewAbode],
    combat: ['战斗', '狩猎区域与每小时收益', viewCombat],
    data: ['数据', '同步、导入与价格历史', viewData],
  };
  const NAV_META = [
    ['overview', '总览', '◈', '角色与收益概览'], ['market', '行情', '↗', '坊市价格与利润'],
    ['crafting', '制作', '⚗', '丹器符阵利润'], ['gathering', '采集', '⛏', '采集与种植收益'],
    ['gear', '装备大全', '⚔', '属性 · 配方 · 掉落'], ['loadout', '配装', '⌘', '评分与套装'],
    ['abode', '洞府', '🌿', '灵田 · 栏舍 · 营造'], ['combat', '战斗', '✧', '狩猎区域排行'],
    ['data', '数据', '▤', '导入与价格历史'],
  ];

  function emptyBox() {
    return `<div class="card"><div class="empty">
      <b>还没有数据</b>
      装好油猴脚本后，在游戏里点「收益罗盘 · 同步」；或者点右上角「导入」塞一份 JSON 快照。
      <div style="margin-top:12px"><button class="btn primary" id="btnSync2">从游戏同步</button></div>
    </div></div>`;
  }

  function viewOverview() {
    if (!S.snap) return emptyBox();
    const a = S.snap.account, sk = S.snap.skills || {};
    const rows = marketRows();
    const top = [...rows].filter(r => r.unit != null).sort((x, y) => y.unit - x.unit).slice(0, 8);
    const act = S.snap.activity;
    const work = act && (S.snap.content.works.find(w => w.id === act.workId)
      || (huntTerrName(act.workId) ? { name: huntTerrName(act.workId) } : null));
    const lvSum = Object.values(sk).reduce((x, v) => x + (skillLevel(v) || 0), 0);
    return `
    <div class="grid c4" style="margin-bottom:12px">
      ${kpi('角色', a.name || '未命名', `${REALM_CN[a.realmId] || a.realmId || '—'} ${a.stage ? (STAGE_CN[a.stage - 1] || a.stage) + '层' : ''}`)}
      ${kpi('修为', nf(a.cultivation, 0), '')}
      ${kpi('灵石', a.stones != null ? gold(a.stones) : '—', '')}
      ${kpi('百艺总等级', nf(lvSum), `${Object.keys(sk).length} 门技能`)}
    </div>
    <div class="grid c2">
      <div class="card"><div class="hd"><b>当前作业</b><span class="sp"></span>
        ${act ? `<span class="tag good">进行中</span>` : '<span class="tag">空闲</span>'}</div>
        <div class="bd">
          ${act ? `<div class="big" style="font-size:16px">${esc(work ? work.name : act.workId || '')}</div>
            <div class="kv"><span class="k">已挂</span><span class="mono">${dur((act.toAt || 0) - (act.fromAt || 0))}</span></div>
            <div class="kv"><span class="k">完成次数</span><span class="mono">${nf(act.cycles || 0)}</span></div>
            <div class="kv"><span class="k">本次灵石</span><span class="mono">${gold(act.stones || 0)}</span></div>
            <div class="kv"><span class="k">本次修为</span><span class="mono">${nf(act.cultivation, 2)}</span></div>`
        : '<div class="dim">没有进行中的作业</div>'}
        </div></div>
      <div class="card"><div class="hd"><b>行情概况</b><span class="sp"></span>
        <span class="dim">口径 ${esc(modeLabel())}</span></div>
        <div class="bd">
          <div class="kv"><span class="k">报价条数</span><span class="mono">${nf(rows.length)}</span></div>
          <div class="kv"><span class="k">有买盘</span><span class="mono">${nf(rows.filter(r => r.bid).length)}</span></div>
          <div class="kv"><span class="k">有卖盘</span><span class="mono">${nf(rows.filter(r => r.ask).length)}</span></div>
          <div class="kv"><span class="k">最近同步</span><span class="mono">${S.snap.at ? new Date(S.snap.at).toLocaleString('zh-CN') : '—'}</span></div>
        </div></div>
    </div>
    <div class="card"><div class="hd"><b>行情 Top 8</b><span class="sp"></span><span class="dim">按${esc(modeLabel())}单件价</span></div>
      ${top.length ? table([
        { k: 'name', t: '物品', render: itemName },
        { k: 'category', t: '品类' },
        { k: 'unit', t: '单价', num: true, render: r => gold(r.unit) },
        { k: 'npc', t: 'NPC', num: true, render: r => r.npc != null ? gold(r.npc) : '—' },
        { k: 'vsNpc', t: '×NPC', num: true, render: r => r.vsNpc == null ? '—' : `<span class="${r.vsNpc >= 1 ? 'up' : 'dim'}">${r.vsNpc.toFixed(1)}×</span>` },
        { k: 'trades', t: '成交', num: true },
      ], top, 'ov-top') : '<div class="bd dim">还没有行情</div>'}
    </div>`;
  }
  function kpi(t, v, sub) {
    return `<div class="card"><div class="bd"><div class="dim" style="font-size:11px">${t}</div>
      <div class="big">${v}</div><div class="dim" style="font-size:11px">${sub || ''}</div></div></div>`;
  }

  function viewMarket() {
    if (!S.snap) return emptyBox();
    const all = marketRows();
    const cats = {};
    for (const r of all) cats[r.category] = (cats[r.category] || 0) + 1;
    const catList = Object.keys(cats).sort((a, b) => cats[b] - cats[a]).slice(0, 12);
    const q = S.set.q.trim();
    const rows = all.filter(r => (S.set.cat === 'all' || r.category === S.set.cat) && (!q || r.name.includes(q) || r.id.includes(q)));
    return `<div class="card">
      <div class="toolbar">
        <input type="search" id="q" placeholder="搜物品名 / id" value="${esc(S.set.q)}" style="min-width:170px">
        ${MODES.map(([k, t]) => `<button class="chip ${S.set.priceMode === k ? 'on' : ''}" data-mode="${k}">${t}</button>`).join('')}
      </div>
      <div class="toolbar">
        <button class="chip ${S.set.cat === 'all' ? 'on' : ''}" data-cat="all">全部 ${all.length}</button>
        ${catList.map(c => `<button class="chip ${S.set.cat === c ? 'on' : ''}" data-cat="${esc(c)}">${esc(c)} ${cats[c]}</button>`).join('')}
        <span class="sp"></span><span class="dim">${rows.length} / ${all.length} 条</span>
      </div>
      ${table([
        { k: 'name', t: '物品', render: itemName },
        { k: 'category', t: '品类' },
        { k: 'unit', t: '单价', num: true, render: r => r.unit != null ? gold(r.unit) : '<span class="dim">—</span>' },
        { k: 'npc', t: 'NPC', num: true, render: r => r.npc != null ? gold(r.npc) : '—' },
        { k: 'trades', t: '成交', num: true },
        { k: 'bid', t: '买一', num: true, render: r => r.bid != null ? gold(r.bid) : '—' },
        { k: 'ask', t: '卖一', num: true, render: r => r.ask != null ? gold(r.ask) : '—' },
      ], rows, 'market')}
    </div>`;
  }

  function workRows(kind) {
    if (!S.snap) return [];
    return S.snap.content.works.filter(w => w.kind === kind).map(w => {
      let cost = 0, sell = 0;
      for (const [id, q] of Object.entries(w.inputs)) { const p = priceOf(id); if (p != null) cost += p * Number(q || 0); }
      for (const [id, q] of Object.entries(w.outputs)) { const p = priceOf(id); if (p != null) sell += p * Number(q || 0); }
      const cyclesH = w.durationMs > 0 ? 3600000 / w.durationMs : 0;
      return {
        ...w, cost, sell, profit: sell - cost,
        profitH: (sell - cost) * cyclesH, xpH: w.xp * cyclesH,
        name: w.name, skillCn: SKILL_CN[w.skill] || w.skill,
      };
    }).sort((a, b) => b.profitH - a.profitH);
  }

  /* 每种材料能从哪个采点来、每小时多少件 */
  function gatherSourceIndex() {
    if (S.snap.__gsrc) return S.snap.__gsrc;
    const out = {};
    for (const w of S.snap.content.works || []) {
      if (w.kind !== 'gathering') continue;
      const cyclesH = w.durationMs > 0 ? 3600000 / w.durationMs : 0;
      for (const [id, q] of Object.entries(w.outputs || {})) {
        const perH = Number(q || 0) * cyclesH;
        (out[id] = out[id] || []).push({ name: w.name, perH, level: w.level || 1, skill: w.skill });
      }
    }
    for (const k of Object.keys(out)) out[k].sort((a, b) => b.perH - a.perH);
    S.snap.__gsrc = out;
    return out;
  }

  /* 每种材料由哪个配方产出（挑材料最少的那条，避免绕远路） */
  function producerOf(itemId) {
    if (S.snap.__prod) return S.snap.__prod[itemId] || null;
    const map = {};
    for (const w of S.snap.content.works || []) {
      if (w.kind === 'combat') continue;
      for (const id of Object.keys(w.outputs || {})) {
        const base = String(id).split('~')[0];
        const cur = map[base];
        const n = Object.keys(w.inputs || {}).length;
        if (!cur || n < Object.keys(cur.inputs || {}).length) map[base] = w;
      }
    }
    S.snap.__prod = map;
    return map[itemId] || null;
  }

  /* 递归溯源：能自采就算 0 成本，否则比较「买」和「自己做」取便宜的那条 */
  function costTree(itemId, qty, depth, seen) {
    depth = depth || 0; seen = seen || new Set();
    const base = String(itemId).split('~')[0];
    const gsrc = (gatherSourceIndex()[base] || [])[0];
    const unitBuy = priceOf(itemId) != null ? priceOf(itemId) : priceOf(base);
    const nm = materialName(itemId);
    if (gsrc) {
      return { id: itemId, name: nm, qty, kind: 'gather', src: gsrc, cost: 0, selfOk: true, children: [] };
    }
    const prod = producerOf(base);
    if (prod && depth < 4 && !seen.has(base)) {
      seen.add(base);
      const outQty = Number((prod.outputs || {})[base] || 1);
      const batches = Math.max(1, Math.ceil(qty / outQty));
      const children = Object.entries(prod.inputs || {})
        .map(([cid, cq]) => costTree(cid, Number(cq || 0) * batches, depth + 1, seen));
      seen.delete(base);
      const craftCost = children.reduce((s, c) => s + c.cost, 0);
      const buyCost = unitBuy != null ? unitBuy * qty : Infinity;
      const useCraft = craftCost <= buyCost;
      return {
        id: itemId, name: nm, qty, kind: useCraft ? 'craft' : 'buy',
        prod, batches, price: unitBuy,
        cost: useCraft ? craftCost : (unitBuy != null ? buyCost : 0),
        selfOk: useCraft && children.every(c => c.selfOk),
        children: useCraft ? children : [],
      };
    }
    return { id: itemId, name: nm, qty, kind: 'buy', price: unitBuy, cost: unitBuy != null ? unitBuy * qty : 0, selfOk: false, children: [] };
  }

  /* 把树画成缩进列表 */
  function treeHtml(node, depth) {
    depth = depth || 0;
    const pad = 10 + depth * 14;
    const tag = node.kind === 'gather'
      ? `<span class="tag good">自采 ${esc(node.src.name)}</span>`
      : node.kind === 'craft'
        ? `<span class="tag">自制 ${esc(node.prod.name)}${node.batches > 1 ? ' ×' + node.batches : ''}</span>`
        : `<span class="tag dim">外购</span>`;
    let html = `<div class="kv" style="padding-left:${pad}px;padding-top:1px;padding-bottom:1px">
      <span class="k" style="min-width:auto">${depth > 0 ? '└ ' : ''}${esc(node.name)} ×${nf(node.qty)}</span>
      <span style="margin-left:6px">${tag}</span>
      <span class="mono" style="margin-left:auto">${node.cost ? gold(node.cost) : (node.kind === 'gather' ? '0' : '—')}</span>
    </div>`;
    if (node.children && node.children.length) html += node.children.map(c => treeHtml(c, depth + 1)).join('');
    return html;
  }

  /* 配方详情：材料清单 + 每样材料从哪来、够不够 */
  function openCraftModal(id) {
    const w = (S.snap.content.works || []).find(x => x.id === id);
    if (!w) return;
    const gsrc = gatherSourceIndex();
    const cyclesH = w.durationMs > 0 ? 3600000 / w.durationMs : 0;
    let cost = 0, sell = 0;
    for (const [iid, q] of Object.entries(w.inputs || {})) { const p = priceOf(iid); if (p != null) cost += p * Number(q || 0); }
    for (const [iid, q] of Object.entries(w.outputs || {})) { const p = priceOf(iid); if (p != null) sell += p * Number(q || 0); }

    let buyTotal = 0, realTotal = 0, allSelf = true;
    const matRows = Object.entries(w.inputs || {}).map(([iid, q]) => {
      const need = Number(q) || 1;
      const needH = need * cyclesH;
      const p = priceOf(iid);
      if (p != null) buyTotal += p * need;
      const tree = costTree(iid, need, 0, new Set());
      realTotal += tree.cost;
      if (!tree.selfOk) allSelf = false;
      const gsrc0 = (gsrc[iid] || [])[0] || null;
      const cover = gsrc0 && needH > 0 ? gsrc0.perH / needH : 0;
      return `<div style="border-top:1px dashed var(--line);padding:4px 0 2px">
        <div class="kv" style="font-size:12px">
          <span class="k" style="min-width:auto;color:var(--ink)">${esc(materialName(iid))} ×${need}</span>
          <span class="dim" style="margin-left:6px">买 ${p != null ? gold(p * need) : '—'} · 自制 ${tree.cost ? gold(tree.cost) : '0'}</span>
          ${gsrc0 ? `<span class="dim" style="margin-left:6px">需求 ${nf(needH, 0)}/时 · 自采 ${nf(gsrc0.perH, 0)}/时 · ${cover >= 1 ? '够' : `只够 ${Math.round(cover * 100)}%`}</span>` : ''}
        </div>
        ${tree.children.length ? tree.children.map(c => treeHtml(c, 1)).join('') : ''}
      </div>`;
    }).join('');

    const outRows = Object.entries(w.outputs || {}).map(([oid, q]) =>
      `<div class="kv"><span class="k">${esc(materialName(oid))} ×${q}</span>
        <span class="mono">${priceOf(oid) != null ? gold(priceOf(oid) * q) : '—'}</span></div>`).join('');

    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal" style="width:min(820px,94vw)">
      <div class="hd">${esc(w.name)}
        <span class="tag" style="margin-left:6px">${esc(SKILL_CN[w.skill] || w.skill)}</span>
        <span class="tag">Lv.${w.level || 1}</span>
        <span class="tag">单次 ${dur(w.durationMs)}</span></div>
      <div class="bd" style="max-height:66vh;overflow:auto">
        <h4 style="margin:0 0 6px;color:var(--gold);font-size:12.5px">材料</h4>
        ${matRows || '<div class="dim">没有材料</div>'}
        <div class="kv" style="border-top:1px dashed var(--line2);margin-top:6px;padding-top:6px">
          <span class="k">材料成本（全买）</span><span class="mono">${gold(cost)}</span></div>
        <div class="kv"><span class="k">真实成本（能自采的算 0）</span>
          <span class="mono ${allSelf ? 'up' : ''}">${gold(realTotal)}</span></div>
        <div class="kv"><span class="k">全链条自采</span>
          <span class="${allSelf ? 'up' : 'dim'}">${allSelf ? '是 · 只花时间' : '否 · 有外购'}</span></div>
        <h4 style="margin:12px 0 6px;color:var(--gold);font-size:12.5px">产出</h4>
        ${outRows}
        <div class="kv"><span class="k">成品价</span><span class="mono">${gold(sell)}</span></div>
        <div class="kv"><span class="k">单次利润</span><span class="mono ${sell - cost >= 0 ? 'up' : 'down'}">${gold(sell - cost)}</span></div>
        <div class="kv"><span class="k">每小时</span><span class="mono ${sell - cost >= 0 ? 'up' : 'down'}">${gold((sell - cost) * cyclesH)}</span></div>
        <div class="kv"><span class="k">经验/时</span><span class="mono">${nf((w.xp || 0) * cyclesH, 0)}</span></div>
      </div>
      <div style="padding:8px 14px;text-align:right;border-top:1px solid var(--line)"><button class="btn" data-close>关闭</button></div>
    </div>`;
    document.body.appendChild(bg);
    bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) bg.remove(); });
  }

  function viewCrafting() {
    if (!S.snap) return emptyBox();
    const rows = workRows('crafting');
    const gsrc = gatherSourceIndex();
    const focus = S.set.craftFocus;
    const selfCount = (w) => Object.keys(w.inputs || {}).filter(id => gsrc[id]).length;
    return `<div class="card"><div class="hd"><b>制作 · 每小时利润</b><span class="sp"></span>
      <span class="dim">价格口径 ${esc(modeLabel())} · 点配方名看材料来源 · 未计等级提速与品质</span></div>
      ${rows.length ? table([
        { k: 'name', t: '配方', render: r => `<span data-craftid="${esc(r.id)}" style="cursor:pointer;border-bottom:1px dashed var(--line2)">${esc(r.name)}</span>${
            r.id === focus ? ' <span class="tag good">刚定位</span>' : ''}` },
        { k: 'skillCn', t: '技能' },
        { k: 'durationMs', t: '单次', num: true, render: r => dur(r.durationMs) },
        { k: 'cost', t: '材料成本', num: true, render: r => gold(r.cost) },
        { k: 'sell', t: '成品价', num: true, render: r => gold(r.sell) },
        { k: 'profit', t: '单次利润', num: true, render: r => `<span class="${r.profit >= 0 ? 'up' : 'down'}">${gold(r.profit)}</span>` },
        { k: 'profitH', t: '灵石/时', num: true, render: r => `<span class="${r.profitH >= 0 ? 'up' : 'down'}">${gold(r.profitH)}</span>` },
        { k: 'xpH', t: '经验/时', num: true, render: r => nf(r.xpH, 0) },
        { k: 'src', t: '自采', num: true, raw: r => selfCount(r), render: r => {
            const n = selfCount(r), all = Object.keys(r.inputs || {}).length;
            return n >= all ? '<span class="tag good">全自采</span>' : `<span class="tag">${n}/${all}</span>`;
          } },
      ], rows, 'craft') : '<div class="bd dim">内容表里没有制作类工作</div>'}
    </div>`;
  }

  const GATHER_SKILLS = [['all', '全部'], ['herbalism', '采药'], ['woodcutting', '伐木'], ['mining', '采矿'], ['fishing', '钓鱼']];

  /* 品质变体的全局比例：从台账里数（各区域掉率一致，所以能合起来估） */
  function qualityRatios() {
    if (S.snap.__qratio) return S.snap.__qratio;
    const cnt = {};
    for (const e of (S.snap.history || [])) {
      for (const [id, n] of Object.entries(e.items || {})) {
        const q = Number(n) || 0; if (!q) continue;
        const m = /^(.+)_q_(uncommon|rare|epic|legendary)$/.exec(id);
        const base = m ? m[1] : id;
        const o = cnt[base] || (cnt[base] = { total: 0 });
        o.total += q;
        if (m) o[m[2]] = (o[m[2]] || 0) + q;
      }
    }
    const out = {};
    for (const [b, o] of Object.entries(cnt)) {
      if (!o.total) continue;
      const hi = (o.uncommon || 0) + (o.rare || 0) + (o.epic || 0) + (o.legendary || 0);
      out[b] = {
        ordinary: Math.max(0, 1 - hi / o.total),
        uncommon: (o.uncommon || 0) / o.total, rare: (o.rare || 0) / o.total,
        epic: (o.epic || 0) / o.total, legendary: (o.legendary || 0) / o.total,
        n: o.total,
      };
    }
    S.snap.__qratio = out;
    return out;
  }
  const QSUF = [['ordinary', ''], ['uncommon', '_q_uncommon'], ['rare', '_q_rare'], ['epic', '_q_epic'], ['legendary', '_q_legendary']];

  /* 期望单件价：按观测到的品质比例把稀有变体摊进来 */
  function expectedUnitPrice(itemId) {
    const base = String(itemId).split('~')[0];
    const r = qualityRatios()[base];
    const p0 = priceOf(itemId) != null ? priceOf(itemId) : priceOf(base);
    if (!r) return { p: p0, mixed: false };
    let sum = 0, wsum = 0;
    for (const [q, suf] of QSUF) {
      const w = r[q] || 0;
      if (w <= 0) continue;
      const p = priceOf(suf ? base + suf : base);
      if (p == null) continue;
      sum += p * w; wsum += w;
    }
    if (!wsum) return { p: p0, mixed: false };
    return { p: sum / wsum, mixed: wsum > 0 && wsum < 1.05 };
  }

  /* 这门材料拿去做哪个配方最赚（按配方每时利润 / 消耗份数 折算） */
  function bestUseIndex() {
    if (S.snap.__bestUse) return S.snap.__bestUse;
    const out = {};
    const works = S.snap.content.works || [];
    for (const w of works) {
      if (w.kind !== 'crafting') continue;
      const cyclesH = w.durationMs > 0 ? 3600000 / w.durationMs : 0;
      let cost = 0, sell = 0;
      for (const [id, q] of Object.entries(w.inputs || {})) { const p = priceOf(id); if (p != null) cost += p * Number(q || 0); }
      for (const [id, q] of Object.entries(w.outputs || {})) { const p = priceOf(id); if (p != null) sell += p * Number(q || 0); }
      const profit = sell - cost;
      if (profit <= 0) continue;
      for (const [id, q] of Object.entries(w.inputs || {})) {
        const need = Number(q) || 1;
        const perUnit = profit / need;       /* 一单位这材料能转成多少利润（单次口径） */
        const cur = out[id];
        if (!cur || perUnit > cur.perUnit) out[id] = { id: w.id, name: w.name, profit, profitH: profit * cyclesH, need, perUnit };
      }
    }
    S.snap.__bestUse = out;
    return out;
  }

  /* 从「正在采的这一项」反推该技能的提速倍率：等级提速 / 工具加成 对所有同技能采点都生效 */
  function skillFactors() {
    const rt = S.snap && S.snap.rate;
    if (!rt) return {};
    const w = (S.snap.content.works || []).find(x => x.id === rt.workId);
    if (!w || !w.durationMs) return {};
    const baseCycles = 3600000 / w.durationMs;
    const speed = baseCycles > 0 ? rt.cyclesPerH / baseCycles : 1;
    const baseXp = w.xp || 0;
    const realXpPer = rt.cyclesPerH > 0 ? rt.xpPerH / rt.cyclesPerH : baseXp;
    const xpMul = baseXp > 0 ? realXpPer / baseXp : 1;
    return { [w.skill]: { speed, xpMul, from: w.name, at: rt.at } };
  }

  /* 采集点的实际开销：台账里同类作业的驿柜中转费（远距离采集要寄送物品）与消耗 */
  function workStats() {
    if (S.snap.__wstat) return S.snap.__wstat;
    const out = {};
    for (const e of (S.snap.history || [])) {
      const wid = e && e.workId;
      if (!wid) continue;
      const wall = Math.max(0, (e.toAt || 0) - (e.fromAt || 0));
      if (!wall) continue;
      const o = out[wid] || (out[wid] = { ms: 0, fees: 0, cost: 0 });
      o.ms += wall;
      o.fees += e.fees || 0;
      for (const [id, q] of Object.entries(e.consumed || {})) {
        const p = priceOf(id);
        if (p != null) o.cost += p * (Number(q) || 0);
      }
    }
    S.snap.__wstat = out;
    return out;
  }

  function gatheringRows(skill) {
    const works = S.snap.content.works || [];
    const sk = S.snap.skills || {};
    const bestUse = bestUseIndex();
    const fac = skillFactors();
    const wstat = workStats();
    /* 每种材料的用途数：有多少配方拿它当原料 */
    const uses = {};
    for (const w of works) for (const id of Object.keys(w.inputs || {})) uses[id] = (uses[id] || 0) + 1;
    const priceRatio = (id) => (S.snap.market && (S.snap.market[id] || {}).median != null) ? 1 : 0;

    return works
      .filter(w => w.kind === 'gathering' && (skill === 'all' || w.skill === skill))
      .map(w => {
        const outs = Object.entries(w.outputs || {});
        let sell = 0, sellBase = 0, mktAll = 0, mixed = false;
        for (const [id, q] of outs) {
          const eu = expectedUnitPrice(id);
          const pb = priceOf(id);
          if (eu.p != null) sell += eu.p * Number(q || 0);
          if (pb != null) sellBase += pb * Number(q || 0);
          if (eu.mixed) mixed = true;
          mktAll += priceRatio(id);
        }
        const useOf = outs.map(([id]) => bestUse[id]).filter(Boolean).sort((a, b) => b.perUnit - a.perUnit)[0] || null;
        const cyclesH = w.durationMs > 0 ? 3600000 / w.durationMs : 0;
        const myLv = skillLevel(sk[w.skill] || 0);
        const f = fac[w.skill] || null;
        /* 正在干这一趟的话，用实测速率（含等级提速/工具/月卡经验） */
        const rt = (S.snap.rate && S.snap.rate.workId === w.id) ? S.snap.rate : null;
        const ws = wstat[w.id] || null;
        const wsH = ws && ws.ms >= 2 * 60000 ? ws.ms / 3600000 : 0;
        /* 正在采的那一趟直接用它的实际驿柜费，其余按历史同作业均值 */
        const feeH = rt && rt.feesPerH != null ? rt.feesPerH : (wsH ? ws.fees / wsH : null);
        const costH = wsH ? ws.cost / wsH : null;
        let realQtyH = null, realSellH = null;
        if (rt) {
          realQtyH = 0; realSellH = 0;
          for (const [oid] of Object.entries(w.outputs || {})) {
            const base = String(oid).split('~')[0];
            const q = rt.itemsPerH[base] || 0;
            realQtyH += q;
            const eu = expectedUnitPrice(oid);
            if (eu.p != null) realSellH += eu.p * q;
          }
        }
        const estQtyH = (!rt && f) ? (Object.values(w.outputs || {}).reduce((s, q) => s + Number(q || 0), 0) * cyclesH * f.speed) : null;
        const estXpH = (!rt && f) ? ((w.xp || 0) * cyclesH * f.speed * f.xpMul) : null;
        return {
          ...w, outs, sell, sellBase, mixed, useOf, cyclesH, myLv, rt, f,
          estQtyH, estXpH, feeH, costH, hasStat: wsH > 0,
          realQtyH, realSellH, realXpH: rt ? rt.xpPerH : null,
          can: myLv >= (w.level || 1),
          qtyH: outs.reduce((s, [, q]) => s + Number(q || 0), 0) * cyclesH,
          profitH: (realSellH != null ? realSellH : (estQtyH != null ? (sell / (Object.values(w.outputs || {}).reduce((s, q) => s + Number(q || 0), 0) || 1)) * estQtyH : sell * cyclesH)),
          xpH: (w.xp || 0) * cyclesH,
          uses: outs.reduce((s, [id]) => s + (uses[id] || 0), 0),
          mkt: mktAll > 0,
          skillCn: SKILL_CN[w.skill] || w.skill,
        };
      })
      .sort((a, b) => b.profitH - a.profitH);
  }

  function viewGathering() {
    if (!S.snap) return emptyBox();
    const sel = S.set.gatherSkill || 'all';
    const all = gatheringRows('all');
    const rows = sel === 'all' ? all : all.filter(r => r.skill === sel);
    const skills = S.snap.skills || {};
    const best = rows[0];
    const sumCards = [['herbalism', '采药'], ['woodcutting', '伐木'], ['mining', '采矿'], ['fishing', '钓鱼']].map(([k, cn]) => {
      const rs = all.filter(r => r.skill === k);
      const top = rs[0];
      return `<div class="acard" style="cursor:pointer" data-gskill="${k}">
        <div class="kv"><span class="k">${cn}</span>
          <span class="mono">${rs.length} 个采点</span></div>
        <div class="net" style="font-size:16px">${top ? gold(top.profitH) : '—'}<span class="dim" style="font-size:11px"> /时（坊市）</span></div>
        <div class="kv"><span class="k">最高点</span><span class="mono">${top ? esc(top.name) : '—'}</span></div>
        <div class="kv"><span class="k">你的等级</span><span class="mono">Lv.${skillLevel(skills[k] || 0)}</span></div>
      </div>`;
    }).join('');

    return `
    <div class="cards" style="padding:0 0 10px 0">${sumCards}</div>
    <div class="card"><div class="hd"><b>采集 · 每小时产出</b><span class="sp"></span>
      <span class="dim">价值按坊市价 ${esc(modeLabel())} 计 · 正在采的那一项用实测速率</span></div>
      <div class="toolbar">
        <span class="dim">技能</span>
        ${GATHER_SKILLS.map(([k, cn]) => `<button class="chip ${sel === k ? 'on' : ''}" data-gskill="${k}">${cn}</button>`).join('')}
        <span class="sp"></span>
        <span class="dim">共 ${rows.length} 个采点${best ? ` · 最高 ${gold(best.profitH)}/时` : ''}</span>
      </div>
      ${rows.length ? table([
        { k: 'name', t: '采点', render: r => r.can
            ? esc(r.name)
            : `${esc(r.name)} <span class="tag down">差 ${r.level - r.myLv} 级</span>` },
        { k: 'skillCn', t: '技能' },
        { k: 'level', t: '需等级', num: true, render: r => `<span class="tag ${r.can ? 'good' : ''}">Lv.${r.level}</span>` },
        { k: 'durationMs', t: '单次', num: true, render: r => dur(r.durationMs) },
        { k: 'outs', t: '产出', raw: r => r.outs.map(([id, q]) => id + '×' + q).join(','), render: r =>
            r.outs.map(([id, q]) => `<span class="tag ${r.mkt ? 'good' : ''}">${esc(materialName(id))} ×${q}</span>`).join(' ')
            + `<div class="dim" style="font-size:11px">单件 ${r.outs.map(([id]) => { const eu = expectedUnitPrice(id); return eu.p != null ? gold(eu.p) : '—'; }).join(' / ')}${r.mixed ? ' <span class="tag good">含品质期望</span>' : ''}</div>` },
        { k: 'qtyH', t: '件/时', num: true, render: r => r.realQtyH != null
            ? `<b class="up">${nf(r.realQtyH, 1)}</b> <span class="tag good">实测</span>`
            : r.estQtyH != null
              ? `<b style="color:var(--gold2)">${nf(r.estQtyH, 1)}</b> <span class="tag">推算</span>`
              : nf(r.qtyH, 1) },
        { k: 'xpH', t: '经验/时', num: true, render: r => r.realXpH != null
            ? `<b class="up">${nf(r.realXpH, 0)}</b>`
            : r.estXpH != null ? `<b style="color:var(--gold2)">${nf(r.estXpH, 0)}</b>`
            : nf(r.xpH, 0) },
        { k: 'profitH', t: '价值/时', num: true, render: r => `<span class="up">${gold(r.profitH)}</span>` },
        { k: 'feeH', t: '驿柜费/时', num: true, raw: r => r.feeH || 0, render: r => r.feeH
            ? `<span class="down" title="远距离采点靠驿柜中转物品，按趟收费">${gold(r.feeH)}</span>`
            : r.hasStat ? '<span class="up">0</span>' : '<span class="dim">—</span>' },
        { k: 'netH', t: '净价值/时', num: true, raw: r => r.profitH - (r.feeH || 0) - (r.costH || 0), render: r => {
            const v = r.profitH - (r.feeH || 0) - (r.costH || 0);
            return `<b class="${v >= 0 ? 'up' : 'down'}">${gold(v)}</b>`;
          } },
        { k: 'uses', t: '用途', num: true, render: r => r.uses ? `<span class="tag">${r.uses} 个配方</span>` : '<span class="dim">—</span>' },
        { k: 'useOf', t: '做成什么最赚', raw: r => r.useOf ? r.useOf.perUnit : 0, render: r => r.useOf
            ? `<span data-craftgo="${esc(r.useOf.id)}" style="cursor:pointer;border-bottom:1px dashed var(--line2)"
               title="这个配方用它 ${r.useOf.need} 份，单次利润 ${gold(r.useOf.profit)} · 点开看材料来源">${esc(r.useOf.name)}</span>
               <div class="dim" style="font-size:11px">${gold(r.useOf.perUnit)} /份</div>`
            : '<span class="dim">没有正利润配方</span>' },
      ], rows, 'gather', { by: 'profitH', dir: -1 }) : '<div class="bd dim">没有采点数据</div>'}
    </div>`;
  }

  /* ---------------- 视图：装备大全 ---------------- */
  const REALM_ORDER = ['ningqi', 'zhuji', 'jindan', 'yuanying', 'huashen', 'lianxu', 'heti', 'dacheng', 'dujie'];
  const SLOT_ORDER = [['weapon', '法器'], ['head', '头冠'], ['armour', '护甲'], ['legs', '护腿'], ['feet', '鞋履'], ['accessory', '饰品']];
  const QUALITY_ORDER = ['ordinary', 'uncommon', 'rare', 'epic', 'legendary'];
  const ELEM_ORDER = ['metal', 'wood', 'water', 'fire', 'earth'];
  const realmRank = (id) => { const i = REALM_ORDER.indexOf(id); return i < 0 ? 99 : i; };

  function gearRows() {
    const out = [];
    if (!S.snap) return out;
    for (const [id, it] of Object.entries(S.snap.content.items)) {
      if (!it.gear) continue;                        /* 基础型号 + 品质变体都在表里，_e_ 五行变体已在脚本侧剔除 */
      const g = it.gear, st = g.stats || g.base || {};
      out.push({
        id, baseId: it.baseId || id, name: it.name, slot: g.slot || '', realm: g.realmId || '', stage: g.stage || 0,
        quality: it.quality || '', tier: g.tier != null ? g.tier : 0, element: g.element || '',
        atk: st.attack || 0, mana: st.mana || 0, acc: st.accuracy || 0,
        hp: st.health || 0, eva: st.evasion || 0, def: st.defence || 0,
        interval: g.intervalMs || 0, set: g.bossSet || '', price: priceOf(id),
        score: (st.attack || 0) * 3 + (st.defence || 0) * 2 + (st.health || 0) * 0.5
          + (st.mana || 0) * 0.3 + (st.accuracy || 0) * 1 + (st.evasion || 0) * 2,
      });
    }
    return out;
  }

  function viewGear() {
    if (!S.snap) return emptyBox();
    const all = gearRows();
    const sets = S.snap.content.bossSets || {};
    const snapRoots = S.snap.account.roots || {};
    const roots = S.set.myRoots || { primary: snapRoots.primary || '', secondary: snapRoots.secondary || '' };
    const myEls = [roots.primary, roots.secondary].filter(Boolean);
    const myRealm = S.snap.account.realmId || '';
    const myRank = realmRank(myRealm);
    const realmIds = [...new Set(all.map(r => r.realm))].filter(Boolean).sort((a, b) => realmRank(a) - realmRank(b));

    const q = (S.set.gearQ || '').trim();
    const slotSel = S.set.gearSlot || 'all', setSel = S.set.gearSet || 'all';
    const realmSel = S.set.gearRealm || 'all';
    const qualSel = S.set.gearQual || 'all', rootSel = S.set.gearRoot || 'all';
    const elemSel = S.set.gearElem || 'all';

    /* 武器要吃对应灵根：元素不在主根/辅根里就是穿不上 */
    const usable = (r) => r.slot !== 'weapon' || !r.element || !myEls.length || myEls.includes(r.element);

    const rows = all.filter(r => {
      if (slotSel !== 'all' && r.slot !== slotSel) return false;
      if (setSel !== 'all' && r.set !== setSel) return false;
      if (qualSel !== 'all' && r.quality !== qualSel) return false;
      if (elemSel !== 'all' && r.element !== elemSel) return false;
      if (rootSel === 'fit' && !usable(r)) return false;
      if (realmSel === 'fit' && realmRank(r.realm) > myRank) return false;
      if (realmSel !== 'all' && realmSel !== 'fit' && r.realm !== realmSel) return false;
      if (q && !(r.name.includes(q) || r.id.includes(q))) return false;
      return true;
    }).sort((a, b) => b.score - a.score);

    const elemCount = {};
    for (const r of all) if (r.element) elemCount[r.element] = (elemCount[r.element] || 0) + 1;

    /* 六部位：按「基础型号」计数，不按品质变体重复数 */
    const slotBases = {};
    for (const r of all) (slotBases[r.slot] = slotBases[r.slot] || new Set()).add(r.baseId || r.id);

    const picks = {};
    for (const r of all) {
      if (realmRank(r.realm) > myRank || !usable(r)) continue;
      (picks[r.slot] = picks[r.slot] || []).push(r);
    }
    for (const k of Object.keys(picks)) picks[k] = picks[k].sort((a, b) => b.score - a.score).slice(0, 3);

    const setCards = Object.entries(sets).map(([id, s]) => `<div class="card" style="margin:0;cursor:pointer"
        data-setcard="${esc(id)}" title="点开看这套的全部部件">
      <div class="bd">
        <div style="color:var(--gold2);font-size:13px">${esc(s.name)}<span class="dim" style="font-size:11px;margin-left:6px">${esc(s.stage || '')}</span></div>
        <div class="kv" style="margin-top:4px"><span class="k">2 件</span><span style="text-align:right;max-width:70%">${esc(s.two)}</span></div>
        <div class="kv"><span class="k">4 件</span><span style="text-align:right;max-width:70%">${esc(s.four)}</span></div>
        ${s.pve ? `<div class="kv"><span class="k">首领战</span><span style="text-align:right;max-width:70%;color:#7fd6a5">${esc(s.pve)}</span></div>` : ''}
        <div class="dim" style="font-size:10.5px;margin-top:4px">点开看这套的部件 →</div>
      </div></div>`).join('');

    const noStats = all.length > 0 && all.every(r => !r.atk && !r.def && !r.hp && !r.mana && !r.acc && !r.eva);
    return `
    ${noStats ? `<div class="card"><div class="bd" style="color:var(--gold)">
      ⚠ 这份快照里没有装备属性 —— 脚本版本太旧（1.7.x 只带了部位/境界）。<br>
      把脚本更新到 <b>1.8.1</b>（<a href="https://raw.githubusercontent.com/18734898441/xxidle-compass/main/xxidle-compass.user.js" target="_blank">安装地址</a>），
      刷新游戏页后到「数据」页点「清空本机数据」，再点「同步」。
    </div></div>` : ''}
    <div class="card"><div class="bd" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
      <span class="dim">一个角色 6 个部位：</span>
      ${SLOT_ORDER.map(([k, n]) => `<span class="tag">${n} <b class="mono">${slotBases[k] ? slotBases[k].size : 0}</b></span>`).join('')}
      <span class="dim" style="margin-left:auto">基础型号 + 品质变体共 <b class="mono">${all.length}</b> 条
        · 主根 ${esc(ELEM_CN[roots.primary] || '未知')} 辅根 ${esc(ELEM_CN[roots.secondary] || '—')}</span>
    </div></div>

    <div class="card">
      <div class="toolbar">
        <button class="chip ${slotSel === 'all' ? 'on' : ''}" data-gslot="all">全部部位</button>
        ${SLOT_ORDER.map(([k, n]) => `<button class="chip ${slotSel === k ? 'on' : ''}" data-gslot="${k}">${n}</button>`).join('')}
        <input type="search" id="gq" placeholder="搜装备名" value="${esc(S.set.gearQ || '')}" style="min-width:120px">
      </div>
      <div class="toolbar">
        <span class="dim">品质</span>
        <button class="chip ${qualSel === 'all' ? 'on' : ''}" data-gqual="all">全部</button>
        ${QUALITY_ORDER.map(qq => `<button class="chip ${qualSel === qq ? 'on' : ''}" data-gqual="${qq}"
          style="${qualSel === qq ? '' : 'color:' + (QCOLOR[qq] || 'var(--muted)')}">${QCN[qq] || qq}</button>`).join('')}
      </div>
      <div class="toolbar">
        <span class="dim">境界</span>
        <button class="chip ${realmSel === 'all' ? 'on' : ''}" data-grealm="all">全部</button>
        <button class="chip ${realmSel === 'fit' ? 'on' : ''}" data-grealm="fit">我穿得上的</button>
        ${realmIds.map(r => `<button class="chip ${realmSel === r ? 'on' : ''}" data-grealm="${r}">${esc(REALM_CN[r] || r)}</button>`).join('')}
      </div>
      <div class="toolbar">
        <span class="dim">五行</span>
        <span class="dim" style="font-size:11px">主根</span>
        <select data-root="primary" class="chip" style="padding:1px 4px">
          <option value="" ${!roots.primary ? 'selected' : ''}>未定</option>
          ${ELEM_ORDER.map(e => `<option value="${e}" ${roots.primary === e ? 'selected' : ''}>${ELEM_CN[e]}</option>`).join('')}
        </select>
        <span class="dim" style="font-size:11px">辅根</span>
        <select data-root="secondary" class="chip" style="padding:1px 4px">
          <option value="" ${!roots.secondary ? 'selected' : ''}>无</option>
          ${ELEM_ORDER.map(e => `<option value="${e}" ${roots.secondary === e ? 'selected' : ''}>${ELEM_CN[e]}</option>`).join('')}
        </select>
        <button class="chip ${elemSel === 'all' ? 'on' : ''}" data-gele="all">全部</button>
        ${ELEM_ORDER.map(e => {
          const mine = myEls.includes(e);
          const label = mine ? `${ELEM_CN[e]}<span class="dim" style="font-size:9.5px;margin-left:2px">${e === roots.primary ? '主' : '辅'}</span>` : ELEM_CN[e];
          return `<button class="chip ${elemSel === e ? 'on' : ''}" data-gele="${e}"
            style="${elemSel === e ? '' : 'color:' + (mine ? 'var(--gold)' : 'var(--muted)')}">${label} ${elemCount[e] || 0}</button>`;
        }).join('')}
        <button class="chip ${rootSel === 'fit' ? 'on' : ''}" data-groot="${rootSel === 'fit' ? 'all' : 'fit'}">只看我能用的</button>
      </div>
      <div class="toolbar">
        <span class="dim">套装</span>
        <button class="chip ${setSel === 'all' ? 'on' : ''}" data-gset="all">全部</button>
        <button class="chip ${setSel === '' ? 'on' : ''}" data-gset="">无套装</button>
        ${Object.entries(sets).map(([id, s]) => `<button class="chip ${setSel === id ? 'on' : ''}" data-gset="${esc(id)}">${esc(s.name)}</button>`).join('')}
        <span class="sp"></span><span class="dim">${rows.length} / ${all.length}</span>
      </div>
      ${rows.length === 0 ? `<div class="toolbar" style="border-top:1px solid var(--line);color:var(--gold);font-size:11.5px">
        ⚠ 当前组合没有结果：
        ${realmSel === 'fit' ? '境界=「我穿得上的」' : realmSel !== 'all' ? '境界=' + esc(REALM_CN[realmSel] || realmSel) : ''}
        ${slotSel !== 'all' ? ' · 部位=' + esc(SLOT_CN[slotSel] || slotSel) : ''}
        ${setSel !== 'all' ? ' · 套装=' + esc(setSel ? (sets[setSel] ? sets[setSel].name : setSel) : '无套装') : ''}
        ${qualSel !== 'all' ? ' · 品质=' + esc(QCN[qualSel] || qualSel) : ''}
        ${elemSel !== 'all' ? ' · 五行=' + esc(ELEM_CN[elemSel] || elemSel) : ''}
        ${rootSel === 'fit' ? ' · 只看我能用的' : ''}
        <span class="sp"></span>
        <button class="btn mini" data-greset="1">清空境界/五行/灵根</button>
      </div>` : ''}
      <div class="toolbar" style="border-top:1px solid var(--line)"><span class="dim" style="font-size:11px">
        属性 = 装备自带基础值（品质倍率已计入），<b>不含洗练词条</b>；按表头可排序</span></div>
      ${table([
        { k: 'name', t: '装备', render: r => `<span data-gear="${esc(r.id)}" style="cursor:pointer;border-bottom:1px dashed var(--line2);color:${QCOLOR[r.quality] || '#cfc0a2'}" title="点开看制作材料 / 获取方式">${esc(r.name)}</span>` },
        { k: 'slot', t: '部位', render: r => esc(SLOT_CN[r.slot] || r.slot) },
        { k: 'quality', t: '品质', raw: r => QUALITY_ORDER.indexOf(r.quality),
          render: r => `<span style="color:${QCOLOR[r.quality] || '#cfc0a2'}">${esc(QCN[r.quality] || r.quality || '—')}</span>` },
        { k: 'realm', t: '境界', render: r => `${esc(REALM_CN[r.realm] || r.realm)} ${r.stage || ''}` },
        { k: 'atk', t: '攻击', num: true, render: r => r.atk ? nf(r.atk, 2) : '<span class="dim">—</span>' },
        { k: 'def', t: '防御', num: true, render: r => r.def ? nf(r.def, 2) : '<span class="dim">—</span>' },
        { k: 'hp', t: '气血', num: true, render: r => r.hp ? nf(r.hp, 2) : '<span class="dim">—</span>' },
        { k: 'mana', t: '灵力', num: true, render: r => r.mana ? nf(r.mana, 2) : '<span class="dim">—</span>' },
        { k: 'acc', t: '命中', num: true, render: r => r.acc ? nf(r.acc, 2) : '<span class="dim">—</span>' },
        { k: 'eva', t: '闪避', num: true, render: r => r.eva ? nf(r.eva, 2) : '<span class="dim">—</span>' },
        { k: 'interval', t: '间隔', num: true, render: r => r.interval ? (r.interval / 1000).toFixed(1) + '秒' : '<span class="dim">—</span>' },
        { k: 'element', t: '五行', render: r => {
            if (!r.element) return '<span class="dim">—</span>';
            const ok = usable(r);
            return `<span style="color:${ok ? 'var(--ink)' : 'var(--muted)'}">${esc(ELEM_CN[r.element] || r.element)}</span>`
              + (r.slot === 'weapon' && !ok ? ' <span class="tag bad">灵根不符</span>' : '');
          } },
        { k: 'set', t: '套装', render: r => r.set ? `<span class="tag warn">${esc(sets[r.set] ? sets[r.set].name : r.set)}</span>` : '<span class="dim">—</span>' },
        { k: 'score', t: '评分', num: true, render: r => nf(r.score, 0) },
      ], rows, 'gearall', { by: 'quality', dir: -1 })}
    </div>

    <div class="card"><div class="hd"><b>按我当前境界（${esc(REALM_CN[myRealm] || myRealm || '未知')}）每部位前三</b>
      <span class="sp"></span><span class="dim">已排除灵根不符的法器 · 评分 = 攻×3 + 防×2 + 血×0.5 + 灵×0.3 + 命×1 + 闪×2</span></div>
      <div class="bd"><div class="grid c3">
        ${SLOT_ORDER.map(([k, n]) => {
          const list = picks[k] || [];
          if (!list.length) return `<div><div class="dim">${n}：无可用</div></div>`;
          return `<div><div style="color:#cbbf9f;font-size:12px;margin-bottom:3px">${n}</div>
            ${list.map(r => `<div class="kv"><span style="color:${QCOLOR[r.quality] || '#cfc0a2'}">${esc(r.name)}</span>
              <span class="mono dim">${nf(r.score, 0)}</span></div>`).join('')}
          </div>`;
        }).join('')}
      </div></div>
    </div>

    <div class="card"><div class="hd"><b>首领套装（${Object.keys(sets).length} 套）</b><span class="sp"></span>
      <span class="dim">同套穿 2 / 4 件激活</span></div>
      <div class="bd"><div class="grid c3">${setCards || '<div class="dim">快照里没有套装表</div>'}</div></div>
    </div>`;
  }

  function viewLoadout() {
    if (!S.snap) return emptyBox();
    const roots = S.snap.account.roots;
    const primary = roots && (roots.primary || roots[0]) || '';
    const rows = marketRows().filter(r => {
      const cat = r.category || '';
      return cat === '装备' || cat === '工具' || (r.gear && r.gear.slot);
    }).map(r => {
      const slot = (r.gear && r.gear.slot) || (r.category === '工具' ? 'tool' : '');
      const realm = (r.gear && r.gear.realmId) || '';
      return { ...r, slot, realm, fit: r.element && primary ? (r.element === primary ? 1 : 0) : null };
    });
    const slots = ['all', ...new Set(rows.map(r => r.slot).filter(Boolean))];
    const filtered = rows.filter(r => S.set.slot === 'all' || r.slot === S.set.slot);
    return `<div class="card">
      <div class="toolbar">
        ${slots.map(s => `<button class="chip ${S.set.slot === s ? 'on' : ''}" data-slot="${esc(s)}">${s === 'all' ? '全部部位' : esc(SLOT_CN[s] || s)}</button>`).join('')}
        <span class="sp"></span><span class="dim">主灵根 ${esc(primary || '未知')} · 价格口径 ${esc(modeLabel())}</span>
      </div>
      ${filtered.length ? table([
        { k: 'name', t: '装备', render: itemName },
        { k: 'slot', t: '部位', render: r => esc(SLOT_CN[r.slot] || r.slot || '—') },
        { k: 'realm', t: '境界', render: r => esc(REALM_CN[r.realm] || r.realm || '—') },
        { k: 'element', t: '五行', render: r => esc(r.element || '—') },
        { k: 'fit', t: '灵根', render: r => r.fit == null ? '<span class="dim">—</span>' : r.fit ? '<span class="tag good">适配</span>' : '<span class="dim">—</span>' },
        { k: 'unit', t: '价格', num: true, render: r => gold(r.unit) },
        { k: 'trades', t: '成交', num: true },
      ], filtered, 'gear') : '<div class="bd dim">快照里没有装备类挂单</div>'}
    </div>`;
  }

  /* 狩猎区域卡片视图 */
  function combatCards(rows) {
    return `<div class="cards">${rows.map(r => {
      const myRoot = (S.set.myRoots || S.snap.account.roots || {}).primary || '';
      const counter = KEEPS[myRoot];
      const elems = (r.elems || []).map(e => `<span class="tag ${e === counter ? 'good' : ''}">${ELEM_CN[e] || e}</span>`).join(' ');
      return `<div class="acard">
        <div class="t"><b>${esc(r.name)}</b>
          ${r.realm ? `<span class="tag ${REALM_TAG[REALM_ID_CN[r.realmId]] || ''}">${esc(r.realm)}</span>` : ''}
          ${elems}${counter && (r.elems || []).includes(counter) ? ' <span class="tag good">克制</span>' : ''}
        </div>
        ${r.unvisited ? `<div class="dim" style="font-size:11.5px">${r.ever ? '这个时间范围里没有样本（换「全部」看看历史）' : '还没打过，去一次就有数据'}</div>` : `
          <div class="net ${r.netMktH >= 0 ? '' : 'neg'}">${gold(r.netMktH)}<span class="dim" style="font-size:11px"> /时（坊市）</span></div>
          <div class="kv"><span class="k">卖 NPC</span><span class="mono">${gold(r.netNpcH)}</span></div>
          <div class="kv"><span class="k">灵石掉落</span><span class="mono">${gold(r.realH)}</span></div>
          <div class="kv"><span class="k">物品·坊市</span><span class="mono">${r.mktCover ? gold(r.goodsMktH) : '无成交'}</span></div>
          <div class="kv"><span class="k">消耗</span><span class="mono down">${gold(r.costH)}</span></div>
          <div class="kv"><span class="k">击杀/时</span><span class="mono">${nf(r.killsH, 0)}</span></div>
          <div class="kv"><span class="k">样本</span><span class="mono">${dur(r.hours * 3600000)}</span></div>`}
      </div>`;
    }).join('')}</div>`;
  }

  /* ---------------- 视图：洞府 ---------------- */
  const FAC_CN = { stove: '丹炉', cauldron: '灶台', forge: '熔炉', bench: '百工案', talisman: '符案', anvil: '锻造台' };
  const SOIL_CN = { gate: '望仙门', north: '北坡', southEast: '东南', southWest: '西南', northEast: '东北', northWest: '西北', south: '南坡' };

  function viewAbode() {
    const v = S.snap && S.snap.abodeView;
    if (!v) return emptyBox();
    const plots = v.plots || [];
    const ripeN = plots.filter(p => p.ripe).length;
    const stalls = v.stalls || {};
    const stallKeys = Object.keys(stalls);
    const pendingAll = stallKeys.reduce((s, k) => s + (stalls[k].pending || 0), 0);
    const cages = v.cages || [];
    const cageReady = cages.filter(c => c.ready).length;
    const pj = v.project;
    const fac = v.facilities || {};

    const plotRows = plots.map(p => ({
      n: p.n, crop: p.crop || '空地',
      state: p.ripe ? '<span class="tag good">可收</span>' : '<span class="tag">生长</span>',
      remain: p.ripe ? '—' : dur(p.remainMs),
      rounds: p.rounds, fert: (p.fert || []).join('、') || '—',
    }));

    const stallRows = [];
    for (const k of stallKeys) {
      const st = stalls[k];
      for (const s of st.slots) {
        stallRows.push({ type: st.cn, beast: s.beast || '空位', pending: s.pending,
          next: s.pending ? '可收' : (s.nextMs != null ? dur(s.nextMs) : '—') });
      }
    }

    return `
    <div class="grid c4" style="margin-bottom:12px">
      ${kpi('灵石', (S.snap.account && S.snap.account.stones != null) ? gold(S.snap.account.stones) : '—', '')}
      ${kpi('灵田', `${plots.length} 块`, ripeN ? `${ripeN} 块可收` : '暂无成熟')}
      ${kpi('栏舍', `${stallRows.length} 位`, pendingAll ? `待收 ${pendingAll}` : '生长中')}
      ${kpi('鱼塘', `${cages.length} 篓`, cageReady ? `${cageReady} 篓可起` : '生长中')}
    </div>

    <div class="card"><div class="hd"><b>灵田</b><span class="sp"></span>
      <span class="dim">共 ${plots.length} 块 · 可收 ${ripeN}</span></div>
      ${plotRows.length ? table([
        { k: 'n', t: '#', num: true },
        { k: 'crop', t: '作物' },
        { k: 'state', t: '状态', render: r => r.state },
        { k: 'remain', t: '剩余' },
        { k: 'rounds', t: '轮次', num: true },
        { k: 'fert', t: '肥料' },
      ], plotRows, 'ab-plots', { by: 'n', dir: 1 }) : '<div class="bd dim">没有田块数据</div>'}
    </div>

    <div class="card"><div class="hd"><b>栏舍</b><span class="sp"></span>
      <span class="dim">待收按客户端公式（产出生效 − 已收）</span></div>
      ${stallRows.length ? table([
        { k: 'type', t: '类型' },
        { k: 'beast', t: '物种' },
        { k: 'pending', t: '待收', num: true, render: r => r.pending ? `<span class="up">${r.pending}</span>` : '<span class="dim">0</span>' },
        { k: 'next', t: '下一只' },
      ], stallRows, 'ab-stalls') : '<div class="bd dim">栏舍是空的</div>'}
    </div>

    <div class="grid c2">
      <div class="card"><div class="hd"><b>鱼塘</b></div>
        ${cages.length ? table([
          { k: 'fish', t: '鱼种' },
          { k: 'bait', t: '饵' },
          { k: 'ready', t: '状态', render: r => r.ready ? '<span class="tag good">可起</span>' : '<span class="tag">养殖</span>' },
          { k: 'ageMs', t: '已放', render: r => dur(r.ageMs) },
        ], cages, 'ab-cages') : '<div class="bd dim">鱼塘空着</div>'}
      </div>
      <div class="card"><div class="hd"><b>营造</b></div>
        <div class="bd">
        ${pj ? `
          <div class="kv"><span class="k">工程</span><span>${esc(pj.kind || '')} · ${esc(pj.target || '')}</span></div>
          <div class="kv"><span class="k">进度</span><span class="mono">${(pj.pct * 100).toFixed(1)}%</span></div>
          <div class="kv"><span class="k">剩余</span><span class="mono">${pj.remainMs != null ? dur(pj.remainMs) : '—'}</span></div>
          <div class="kv"><span class="k">灵石</span><span class="mono">${gold(pj.stones)}</span></div>
          ${(pj.mats || []).map(m => `<div class="kv"><span class="k">${esc(m.name)}</span>
            <span class="mono ${m.have >= m.need ? 'up' : 'down'}">${nf(m.have)} / ${nf(m.need)}${m.have < m.need ? '（欠 ' + nf(m.need - m.have) + '）' : ''}</span></div>`).join('')}
        ` : '<div class="dim">没有在进行的营造</div>'}
        ${v.disaster ? `<div class="kv"><span class="k">天灾</span><span class="down">${esc(v.disaster.disaster || '')} · ${v.disaster.beds || 0} 块受影响</span></div>` : ''}
        </div>
      </div>
    </div>

    <div class="card"><div class="hd"><b>设施</b></div>
      <div class="bd grid c3">
        ${[['聚灵阵', fac.qiArray], ['鱼塘', fac.pond], ['禽舍', (fac.barns || {}).coop], ['畜栏', (fac.barns || {}).byre],
           ...Object.entries(fac.stations || {}).map(([k, v]) => [FAC_CN[k] || k, v])]
          .filter(([, v]) => v != null)
          .map(([n, v]) => `<div class="kv"><span class="k">${esc(n)}</span><span class="mono">Lv.${nf(v)}</span></div>`).join('')}
      </div>
      <div class="bd" style="border-top:1px solid var(--line)">
        <span class="dim">土地升级：</span>
        ${Object.entries(fac.soil || {}).map(([k, v]) => `<span class="tag">${esc(SOIL_CN[k] || k)} Lv.${nf(v)}</span>`).join(' ') || '<span class="dim">无</span>'}
      </div>
    </div>`;
  }

  function viewCombat() {
    if (!S.snap) return emptyBox();
    const win = 'last';
    /* 时间范围：
       current = 当前这一挂（最后一段，真正在打的）
       today / yesterday = 按本地 0 点切日
       24h/3d/7d/all = 从现在往回推 */
    const ref = S.snap.at || Date.now();
    const dayStart = new Date(ref); dayStart.setHours(0, 0, 0, 0);
    const DS = dayStart.getTime();
    const WIN_MS = { current: 0, last: 0, today: 0, yesterday: 0, '3d': 3 * 864e5, '7d': 7 * 864e5, all: 0 };
    let winFrom = 0, winTo = Infinity;
    if (win === 'today') winFrom = DS;
    else if (win === 'yesterday') { winFrom = DS - 864e5; winTo = DS; }
    else if (WIN_MS[win]) winFrom = ref - WIN_MS[win];
    const lastSeg = new Map();
    if (win === 'last') {
      /* 每个区域各自最新的一段：不管多久以前，用来横向比各地收益 */
      for (const e of S.snap.history) {
        if (!e || !e.workId || !e.workId.startsWith('hunt_') || e.workId.startsWith('hunt_b_')) continue;
        if ((e.toAt || 0) - (e.fromAt || 0) <= 0) continue;
        const cur = lastSeg.get(e.workId);
        if (!cur || (e.toAt || 0) > (cur.toAt || 0)) lastSeg.set(e.workId, e);
      }
    }
    if (win === 'current') {
      /* 当前这一挂 = toAt 最新的那段（且必须是最近 6 小时内的，免得挂着旧数据冒充当前） */
      let best = null;
      for (const e of S.snap.history) {
        if (!e || !e.workId || !e.workId.startsWith('hunt_') || e.workId.startsWith('hunt_b_')) continue;
        if ((e.toAt || 0) - (e.fromAt || 0) <= 0) continue;
        if ((e.toAt || 0) < ref - 6 * 36e5) continue;
        if (!best || (e.toAt || 0) > (best.toAt || 0)) best = e;
      }
      if (best) lastSeg.set(best.workId, best);
      winFrom = (best && best.fromAt) || 0;
      winTo = (best && best.toAt) || 0;
    }
    const cutoff = winFrom;
    /* 传送费归属：一笔传送费记到它之后最近开始的那段狩猎上（传送→跑路→开打） */
    const feeByWork = {};
    const tpFees = (S.snap.tpFees || []).filter(f => f && f.fee > 0);
    if (tpFees.length) {
      const segs = S.snap.history
        .filter(e => e && e.workId && e.workId.startsWith('hunt_') && !e.workId.startsWith('hunt_b_'))
        .map(e => ({ fromAt: e.fromAt || 0, wall: (e.toAt || 0) - (e.fromAt || 0), wid: e.workId }))
        .filter(s => s.wall >= 60000)          /* 交给真正会进榜的那段，否则费用会跟着碎片段一起被滤掉 */
        .sort((a, b) => a.fromAt - b.fromAt);
      for (const f of tpFees) {
        let hit = null;
        for (const s of segs) {
          if (s.fromAt >= (f.at || 0) - 120000) { hit = s; break; }
        }
        if (hit) feeByWork[hit.wid] = (feeByWork[hit.wid] || 0) + f.fee;
      }
    }

    /* 通用掉落：秘境碎片 / 尘封器胚 / 五行晶，各区域掉率一致，按档位（甚至五行）的均值摊；
       品质变体（罕见/稀有/史诗/传说）也按全局比例摊，避免单区域运气影响。 */
    const UNIVERSAL_RE = /^(unid_gear_\d+|realm_shard)$/;
    const ESSENCE_ELEM = { metal_essence: 'metal', wood_essence: 'wood', water_essence: 'water', fire_essence: 'fire', earth_essence: 'earth' };
    const QUAL_RE = /^(.+)_q_(uncommon|rare|epic|legendary)$/;
    const baseOf = (id) => String(id).split('~')[0];
    const isEssence = (id) => !!ESSENCE_ELEM[baseOf(id)];
    const isQualVar = (id) => QUAL_RE.test(baseOf(id));
    const isUniv = (id) => UNIVERSAL_RE.test(baseOf(id)) || isEssence(id);

    /* 曾经打过（不限于当前窗口），用来区分「本范围无数据」和「从没打过」 */
    const everHunted = new Set();
    for (const e of S.snap.history) {
      if (!e || !e.workId || !e.workId.startsWith('hunt_') || e.workId.startsWith('hunt_b_')) continue;
      if ((e.toAt || 0) - (e.fromAt || 0) > 0) everHunted.add(e.workId.replace(/^hunt_/, ''));
    }

    const scope = S.snap.history.filter(e => {
      if (!e || !e.workId || !e.workId.startsWith('hunt_') || e.workId.startsWith('hunt_b_')) return false;
      if (win === 'current' || win === 'last') return lastSeg.get(e.workId) === e;
      const from = e.fromAt || 0, to = e.toAt || 0;
      if (winFrom && to < winFrom) return false;
      if (winTo !== Infinity && from >= winTo) return false;
      const wall = Math.max(0, to - from);
      if (wall < 60000 && win !== 'all') return false;   /* 全部：再短的段也算，别留空档 */
      return true;
    });

    const bandsMap = S.snap.content.terrBand || {};
    const terrElems = S.snap.content.terrElem || {};
    const bandOfTid = (tid) => bandsMap[tid] || 0;
    const elemsOfTid = (tid) => terrElems[tid] || [];

    /* 通用掉率（秘境碎片/器胚/五行晶/品质比例）是游戏常量，用「全部历史」估最稳，
       不跟着显示口径（最近一次）缩样本。 */
    const allSegs = S.snap.history.filter(e => e && e.workId && e.workId.startsWith('hunt_')
      && !e.workId.startsWith('hunt_b_') && (e.toAt || 0) > (e.fromAt || 0));

    /* 全局：按档位统计击杀数、通用掉落、五行晶（按元素） */
    const gKillsByBand = {};
    const gUnivByBand = {};                       /* band -> {id: qty}（秘境碎片/器胚） */
    const gEssByBandElem = {};                    /* 'band|elem' -> {kills, qty} */
    const gBase = {}, gVariants = {};             /* 品质分布：baseId -> {baseQty, varQty:{q:qty}} */
    for (const e of allSegs) {
      const tid = String(e.workId).replace(/^hunt_/, '');
      const band = bandOfTid(tid);
      const els = elemsOfTid(tid);
      const kills = e.cycles || 0;
      gKillsByBand[band] = (gKillsByBand[band] || 0) + kills;
      const ub = gUnivByBand[band] || (gUnivByBand[band] = {});
      for (const [id, q] of Object.entries(e.items || {})) {
        const b = baseOf(id);
        if (UNIVERSAL_RE.test(b)) { ub[b] = (ub[b] || 0) + q; continue; }
        const el = ESSENCE_ELEM[b];
        if (el) {
          for (const ae of els) {
            const key = band + '|' + ae;
            const o = gEssByBandElem[key] || (gEssByBandElem[key] = { kills: 0, qty: 0 });
            o.kills += kills;
            if (ae === el) o.qty += q;
          }
          continue;
        }
        const m = b.match(QUAL_RE);
        if (m) {
          const base = m[1], qk = m[2];
          const rec = gVariants[base] || (gVariants[base] = {});
          rec[qk] = (rec[qk] || 0) + q;
        } else {
          gBase[b] = (gBase[b] || 0) + q;
        }
      }
    }
    /* 每个基底的品质比例（相对基础款） */
    const qualRatio = {};
    for (const [base, rec] of Object.entries(gVariants)) {
      const tot = gBase[base] || 0;
      if (!tot) continue;
      const r = qualRatio[base] = {};
      for (const [qk, qty] of Object.entries(rec)) r[qk] = qty / tot;
    }
    /* 每个通用物品只用一个「全局每杀率」，不再按档位各算一份（那样样本少的档会飘）。
       器胚靠「出现过的档位」限制，避免低档器胚漏到高档区；秘境碎片这类一直掉，就全区域通用。 */
    const GLOBAL_ANY_BAND = new Set(['realm_shard']);
    const univItem = {};
    for (const [band, m] of Object.entries(gUnivByBand)) {
      const k = gKillsByBand[band] || 0;
      for (const [id, q] of Object.entries(m)) {
        const rec = univItem[id] || (univItem[id] = { qty: 0, kills: 0, bands: new Set() });
        rec.qty += q; rec.kills += k; rec.bands.add(Number(band));
      }
    }
    for (const [id, rec] of Object.entries(univItem)) {
      rec.rate = rec.kills ? rec.qty / rec.kills : 0;
      rec.everywhere = GLOBAL_ANY_BAND.has(id);
    }
    /* 五行晶同理：一个元素一个全局率（同一元素在不同档位不该有差别） */
    const essRate = {};
    const essKills = {};
    for (const [key, o] of Object.entries(gEssByBandElem)) {
      const el = key.split('|')[1];
      essRate[el] = (essRate[el] || 0) + o.qty;
      essKills[el] = (essKills[el] || 0) + o.kills;
    }
    for (const el of Object.keys(essRate)) {
      essRate[el] = essKills[el] ? essRate[el] / essKills[el] : 0;
    }

    const agg = {};
    for (const e of scope) {
      const wid = e.workId;
      const wall = Math.max(0, (e.toAt || 0) - (e.fromAt || 0));
      const o = agg[wid] || (agg[wid] = { wid, wall: 0, kills: 0, cult: 0, stones: 0, itemsMkt: 0, itemsNpc: 0, allQ: 0, mktQ: 0, cost: 0, fees: 0, tp: feeByWork[wid] || 0, qty: {} });
      o.wall += wall; o.kills += e.cycles || 0; o.cult += e.cultivation || 0; o.stones += e.stones || 0;
      o.fees += e.fees || 0;
      for (const [id, q] of Object.entries(e.items || {})) {
        const b = baseOf(id);
        if (isUniv(b) || isQualVar(b)) continue;   /* 通用/品质变体走全局均值 */
        const npc = npcPrice(id);
        const mkt = marketValue(id);
        o.itemsNpc += (npc != null ? npc : 0) * q;
        o.itemsMkt += (mkt != null ? mkt : (npc || 0)) * q;
        o.allQ += q;
        o.qty[id] = (o.qty[id] || 0) + q;
        if (mkt != null) o.mktQ += q;
      }
      for (const [id, q] of Object.entries(e.consumed || {})) {
        const npc = npcPrice(id);
        if (npc != null) o.cost += npc * q;
      }
    }

    /* 补：通用掉落（按档位）、五行晶（按档位 + 本区五行）、品质变体（全局比例 × 本区基础款数量） */
    const addItem = (o, id, q, tag) => {
      if (!(q >= 0.5)) return;
      const npc = npcPrice(id), mkt = marketValue(id);
      o.itemsNpc += (npc != null ? npc : 0) * q;
      o.itemsMkt += (mkt != null ? mkt : (npc || 0)) * q;
      o.allQ += q;
      if (mkt != null) o.mktQ += q;
      o.qty[id + (tag || '@univ')] = q;
    };
    for (const o of Object.values(agg)) {
      const tid = String(o.wid).replace(/^hunt_/, '');
      const band = bandOfTid(tid), els = elemsOfTid(tid);
      for (const [id, rec] of Object.entries(univItem)) {
        if (!rec.rate) continue;
        if (!rec.everywhere && !rec.bands.has(Number(band))) continue;
        addItem(o, id, rec.rate * o.kills);
      }
      for (const el of els) {
        const rate = essRate[el];
        if (!rate) continue;
        const id = Object.keys(ESSENCE_ELEM).find(k => ESSENCE_ELEM[k] === el);
        if (id) addItem(o, id, rate * o.kills);
      }
      /* 品质变体：只给本区真的掉过基础款的物品补 */
      const baseQty = {};
      for (const [id, q] of Object.entries(o.qty)) {
        const b = baseOf(id);
        if (QUAL_RE.test(b)) continue;
        baseQty[b] = (baseQty[b] || 0) + q;
      }
      for (const [base, ratios] of Object.entries(qualRatio)) {
        const bq = baseQty[base];
        if (!bq) continue;
        for (const [qk, r] of Object.entries(ratios)) addItem(o, base + '_q_' + qk, bq * r);
      }
    }

    const visited = Object.values(agg).filter(o => o.kills > 0).map(o => {
      const h = o.wall / 3600000;
      const tid = o.wid.replace(/^hunt_/, '');
      const terr = S.snap.content.terr || {}, bands = S.snap.content.terrBand || {}, elems = S.snap.content.terrElem || {};
      const kinds = (S.snap.content.terrKinds || {})[tid] || [];
      return {
        tid, band: bands[tid] || 0,
        realmId: bandInfo(bands[tid] || 0).realmId,
        realm: bandInfo(bands[tid] || 0).label,
        elems: elems[tid] || [], kinds,
        name: terr[tid] || tid, kills: o.kills,
        cultH: o.cult / h,
        realH: o.stones / h,                     /* 实收灵石：台账里真正到账的 */
        goodsMktH: o.itemsMkt / h,               /* 掉落：按坊市成交价折（卖得掉才有） */
        goodsNpcH: o.itemsNpc / h,               /* 掉落：按商人回收价折（人少时的保底） */
        netMktH: (o.stones + o.itemsMkt - o.cost - o.fees - o.tp) / h,
        mktCover: o.allQ ? o.mktQ / o.allQ : 0,
        qty: o.qty, hours: h, wid: o.wid,
        netNpcH: (o.stones + o.itemsNpc - o.cost - o.fees - o.tp) / h,
        perKill: o.kills ? o.stones / o.kills : 0,
        costH: o.cost / h,        /* 只算吃掉的丹药/补给 */
        feesH: o.fees / h,        /* 储物袋满后驿柜中转物品的费用（筑基 20 / 金丹 50 灵石·趟） */
        tpH: o.tp / h,
        killsH: o.kills / h, hours: h,
      };
    }).sort((a, b) => b.realH - a.realH);

    /* 没打过的同档区域也列出来（标「没打过」），方便挑地方 */
    const realmSel2 = S.set.combatRealm || 'all';
    const realmIdSel = { '炼气': 'ningqi', '筑基': 'zhuji', '金丹': 'jindan', '元婴': 'yuanying' }[realmSel2] || null;
    const showUnvis = S.set.combatUnvis !== false;
    const seen = new Set(visited.map(r => r.tid));
    const unvis = [];
    if (showUnvis) {
      for (const [tidRaw, name] of Object.entries(S.snap.content.terr || {})) {
        if (!tidRaw.startsWith('t_')) continue;
        if (seen.has(tidRaw)) continue;
        const band = (S.snap.content.terrBand || {})[tidRaw] || 0;
        const info = bandInfo(band);
        if (realmSel2 !== 'all' && info.realmId !== realmIdSel) continue;
        unvis.push({
          tid: tidRaw, band, realmId: info.realmId, realm: info.label,
          elems: (S.snap.content.terrElem || {})[tidRaw] || [],
          kinds: (S.snap.content.terrKinds || {})[tidRaw] || [],
          name, kills: 0, cultH: 0, realH: 0, goodsMktH: 0, goodsNpcH: 0, perKill: 0,
          costH: 0, feesH: 0, tpH: 0, netMktH: 0, netNpcH: 0, hours: 0, unvisited: true, __blank: true,
          ever: everHunted.has(tidRaw), qty: {},
        });
      }
      unvis.sort((a, b) => (b.ever ? 1 : 0) - (a.ever ? 1 : 0) || a.band - b.band || a.name.localeCompare(b.name, 'zh-CN'));
    }
    const rows = visited.concat(unvis);
    const winLabel = { current: '当前一段', last: '最近一次', today: '今天', yesterday: '昨天', '3d': '近 3 天', '7d': '近 7 天', all: '全部' };
    /* 负收益（倒贴）不混进收益榜，单独一张卡；多半是样本太短或补给倒挂 */
    const pool = realmSel2 === 'all' ? rows : rows.filter(r => r.realmId === realmIdSel);
    const gainsVisited = pool.filter(r => !r.unvisited && r.netMktH >= 0);
    const gains = gainsVisited.concat(pool.filter(r => r.unvisited));
    const losses = pool.filter(r => !r.unvisited && r.netMktH < 0).sort((a, b) => a.netMktH - b.netMktH);
    window.__compassDropRows = pool;
    return `<div class="card"><div class="hd"><b>狩猎区域 · 每小时</b><span class="sp"></span>
      <span class="dim">已排除首领区 · 每区各取最新一段</span>
      ${Object.keys((S.snap && S.snap.market) || {}).length ? '' : '<span class="tag down" style="margin-left:8px">没有坊市行情 · 请在游戏里开一次坊市再同步</span>'}
      </div>
      <div class="toolbar">
        <span class="dim">口径</span>
        <button class="chip on" title="每个区域各取自己最新的一段">最近一次</button>
        <button class="chip ${showUnvis ? 'on' : ''}" data-cunvis="${showUnvis ? '0' : '1'}">${showUnvis ? '☑' : '☐'} 含没打过的</button>
        <span class="dim" style="margin-left:8px">怪物境界</span>
        <button class="chip ${realmSel2 === 'all' ? 'on' : ''}" data-crealm="all">全部</button>
        ${['炼气', '筑基', '金丹', '元婴'].map(rn => `<button class="chip ${realmSel2 === rn ? 'on' : ''}" data-crealm="${rn}">${rn}</button>`).join('')}
        <span class="sp"></span><span class="dim" style="font-size:11px">五行相克：金→木→土→水→火→金 · 净·坊市=灵石+物品卖坊市−消耗 · 净·NPC=物品直接卖商人</span>
      </div>
      ${gains.length ? (S.set.layout === 'card' ? combatCards(gains) : table(S.set.cols === 'minimal' ? [
        { k: 'name', t: '区域', render: r => `<span data-drop="${esc(r.wid)}" style="cursor:pointer;border-bottom:1px dashed var(--line2)">${esc(r.name)}</span>` },
        { k: 'band', t: '境界', render: r => r.realm ? `<span class="tag ${REALM_TAG[REALM_ID_CN[r.realmId]] || ''}">${esc(r.realm)}</span>` : '<span class="dim">—</span>' },
        { k: 'netMktH', t: '净·坊市/时', num: true, render: r => `<span class="${r.netMktH >= 0 ? 'up' : 'down'}">${gold(r.netMktH)}</span>` },
        { k: 'netNpcH', t: '净·NPC/时', num: true, render: r => `<span class="${r.netNpcH >= 0 ? 'up' : 'down'}">${gold(r.netNpcH)}</span>` },
        { k: 'hours', t: '样本', num: true, render: r => r.unvisited
            ? `<span class="tag ${r.ever ? '' : 'dim'}">${r.ever ? '本范围无' : '没打过'}</span>`
            : dur(r.hours * 3600000) },
      ] : [
        { k: 'name', t: '区域', render: r => {
            const spawn = r.kinds.length ? ` · 刷：${r.kinds.map(k => k[0] + (k[3] ? '×' + k[3] : '')).join('、')}` : '';
            return `<span data-drop="${esc(r.wid)}" style="cursor:pointer;border-bottom:1px dashed var(--line2)" title="点开看掉落明细${esc(spawn)}">${esc(r.name)}</span>`;
          } },
        { k: 'band', t: '妖兽境界', render: r => r.realm
            ? `<span class="tag ${REALM_TAG[REALM_ID_CN[r.realmId]] || ''}">${esc(r.realm)} · ${r.band}档</span>`
            : '<span class="dim">—</span>' },
        { k: 'elems', t: '妖兽五行', raw: r => r.elems.join(','), render: r => {
            if (!r.elems.length) return r.kinds.length ? '<span class="tag">人形</span>' : '<span class="dim">—</span>';
            const myRoot = (S.set.myRoots || S.snap.account.roots || {}).primary || '';
            const counter = KEEPS[myRoot];
            return r.elems.map(e => `<span class="tag ${e === counter ? 'good' : ''}">${ELEM_CN[e] || e}</span>`).join(' ')
              + (counter && r.elems.includes(counter) ? ' <span class="tag good">克制</span>' : '');
          } },
        { k: 'killsH', t: '击杀/时', num: true, render: r => nf(r.killsH, 0) },
        { k: 'cultH', t: '修为/时', num: true, render: r => nf(r.cultH, 1) },
        { k: 'realH', t: '灵石/时（掉落）', num: true, render: r => `<span class="up">${gold(r.realH)}</span>` },
        { k: 'perKill', t: '灵石/杀', num: true, render: r => nf(r.perKill, 1) },
        { k: 'goodsMktH', t: '物品·坊市/时', num: true, render: r => {
            if (!r.mktCover) return `<span class="dim" title="这份快照里没有这些物品的坊市行情">无行情</span>`;
            return `<span class="dim">${gold(r.goodsMktH)}</span>` + (r.mktCover < 0.5 ? ' <span class="tag">部分</span>' : '');
          } },
        { k: 'goodsNpcH', t: '物品·NPC/时', num: true, render: r => `<span class="dim">${gold(r.goodsNpcH)}</span>` },
        { k: 'costH', t: '消耗/时', num: true, render: r => `<span class="down">${gold(r.costH)}</span>` },
        { k: 'feesH', t: '驿柜费/时', num: true, render: r => r.feesH
            ? `<span class="down" title="储物袋满后经驿柜中转物品：筑基 20 / 金丹 50 灵石·趟">${gold(r.feesH)}</span>`
            : '<span class="dim">—</span>' },
        { k: 'netMktH', t: '净·坊市/时', num: true, render: r => `<span class="${r.netMktH >= 0 ? 'up' : 'down'}">${gold(r.netMktH)}</span>` },
        { k: 'netNpcH', t: '净·NPC/时', num: true, render: r => `<span class="${r.netNpcH >= 0 ? 'up' : 'down'}">${gold(r.netNpcH)}</span>` },
        { k: 'hours', t: '样本', num: true, render: r => r.unvisited
            ? `<span class="tag ${r.ever ? '' : 'dim'}">${r.ever ? '本范围无' : '没打过'}</span>`
            : dur(r.hours * 3600000) },
      ], gains, 'combat', { by: 'netMktH', dir: -1 })) : '<div class="bd dim">这个范围里没有正收益的狩猎样本</div>'}
    </div>

    ${losses.length ? `<div class="card"><div class="hd"><b>倒贴的区域（${losses.length}）</b><span class="sp"></span>
      <span class="dim">净收益为负，单独列出不混进上面的收益榜</span></div>
      ${table([
        { k: 'name', t: '区域' },
        { k: 'realH', t: '灵石/时', num: true, render: r => gold(r.realH) },
        { k: 'goodsH', t: '物品/时', num: true, render: r => `<span class="dim">${gold(r.goodsH)}</span>` },
        { k: 'costH', t: '消耗/时', num: true, render: r => `<span class="down">${gold(r.costH)}</span>` },
        { k: 'netNpcH', t: '净·NPC/时', num: true, render: r => `<span class="down">${gold(r.netNpcH)}</span>` },
        { k: 'hours', t: '样本', num: true, render: r => dur(r.hours * 3600000) },
      ], losses, 'combat-loss', { by: 'netMktH', dir: 1 })}</div>` : ''}`;
  }

  function viewData() {
    const at = S.snap ? new Date(S.snap.at).toLocaleString('zh-CN') : '—';
    return `<div class="grid c2">
      <div class="card"><div class="hd"><b>同步状态</b></div><div class="bd">
        <div class="kv"><span class="k">桥接</span><span>${S.sync === 'ok' ? '<span class="tag good">已连通</span>' : S.sync === 'waiting' ? '<span class="tag warn">等待脚本</span>' : '<span class="tag">未连接</span>'}</span></div>
        <div class="kv"><span class="k">最近快照</span><span class="mono">${at}</span></div>
        <div class="kv"><span class="k">行情条数</span><span class="mono">${S.snap ? Object.keys(S.snap.market).length : 0}</span></div>
        <div class="dim" style="margin-top:6px">${esc(S.syncMsg || '脚本装好后，游戏里点一次「同步」即可。')}</div>
        <div style="margin-top:10px"><button class="btn primary" id="btnSync2">从游戏同步</button>
          <button class="btn" id="btnClear">清空本机数据</button></div>
      </div></div>
      <div class="card"><div class="hd"><b>价格历史</b></div><div class="bd">
        ${S.hist.length ? `<div class="kv"><span class="k">采样点</span><span class="mono">${S.hist.length}</span></div>
          <div class="kv"><span class="k">最早</span><span class="mono">${new Date(S.hist[0].at).toLocaleString('zh-CN')}</span></div>
          <div class="kv"><span class="k">跟踪物品</span><span class="mono">${Object.keys(S.hist[S.hist.length - 1].prices || {}).length}</span></div>`
        : '<div class="dim">还没有历史。每次同步会自动记一个价格点。</div>'}
      </div></div>
    </div>
    <div class="card"><div class="hd"><b>导入 JSON</b></div><div class="bd">
      <div class="drop" id="drop">把脚本导出的 JSON 拖到这里，或点右上角「导入」</div>
    </div></div>`;
  }

  /* ---------------- 同步 ---------------- */
  function requestSync() {
    S.sync = 'waiting'; S.syncMsg = '正在请求脚本…'; render();
    const id = 'r' + Date.now().toString(36);
    let done = false;
    const onResp = (ev) => {
      let msg; try { msg = JSON.parse(ev.detail); } catch { return; }
      if (msg.source !== 'compass-script' || msg.id !== id) return;
      done = true;
      document.removeEventListener('compass-sync-response', onResp);
      if (msg.error) { S.sync = 'fail'; S.syncMsg = '脚本返回：' + msg.error; render(); return; }
      try {
        applySnapshot(normSnapshot(msg.snapshot));
        S.sync = 'ok'; S.syncMsg = '已从脚本同步 ' + new Date().toLocaleTimeString('zh-CN');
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
      S.sync = 'fail'; S.syncMsg = '没收到脚本响应。确认脚本已安装且匹配本站地址。';
      render();
    }, 4000);
  }

  function applySnapshot(snap) {
    S.snap = snap; save(SNAP_KEY, snap);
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

  /* ---------------- 侧栏 ---------------- */
  function renderSide() {
    document.getElementById('nav').innerHTML = `<div class="grp">计算台</div>` + NAV_META.map(([k, t, ic, sub]) =>
      `<a data-tab="${k}" class="${S.set.tab === k ? 'on' : ''}" title="${sub}"><span class="ic">${ic}</span>
        <span class="nw"><span class="nw1">${t}</span><span class="nw2">${sub}</span></span></a>`).join('');

    const a = S.snap && S.snap.account;
    document.getElementById('char').innerHTML = `<div class="charcard">
      <div class="hd">当前角色 <span class="sp" style="flex:1"></span>
        <span class="tag ${S.snap ? 'good' : ''}">${S.snap ? '已同步' : '未同步'}</span></div>
      <div class="nm">${esc(a && a.name || '未选择')}</div>
      <div class="sub">${a ? `${esc(REALM_CN[a.realmId] || '')} ${a.stage ? (STAGE_CN[a.stage - 1] || a.stage) + '层' : ''}` : '—'}</div>
      <div class="bar">${a ? `<span>灵石 ${a.stones != null ? gold(a.stones) : '—'}</span>` : ''}</div>
    </div>`;

    const sk = (S.snap && S.snap.skills) || {};
    document.getElementById('arts').innerHTML = SKILL_GROUP.map(([g, list]) => {
      const items = list.map(id => {
        const xp = sk[id];
        if (xp == null) return '';
        const lv = skillLevel(xp), pr = skillProgress(xp);
        return `<div class="sk"><span>${SKILL_CN[id] || id}</span>
          <span class="pb"><i style="width:${(pr * 100).toFixed(0)}%"></i></span>
          <span class="lv">Lv.${lv}</span></div>`;
      }).join('');
      if (!items) return '';
      return `<div class="grp">${g}<b>${list.reduce((x, id) => x + (skillLevel(sk[id]) || 0), 0)}</b></div>${items}`;
    }).join('');
  }

  /* ---------------- 渲染 ---------------- */
  function render() {
    renderSide();
    const [title, sub, fn] = VIEWS[S.set.tab] || VIEWS.overview;
    document.getElementById('crumb').innerHTML = `${title}<small>${sub}</small>`;
    document.getElementById('view').innerHTML = fn();
    const tag = document.getElementById('syncTag');
    tag.textContent = S.sync === 'ok' ? '已同步' : S.sync === 'waiting' ? '同步中…' : S.snap ? '本机缓存' : '未同步';
    tag.className = 'tag ' + (S.sync === 'ok' ? 'good' : S.sync === 'waiting' ? 'warn' : '');
    save(SET_KEY, { tab: S.set.tab, priceMode: S.set.priceMode, cat: S.set.cat, slot: S.set.slot,
      gearSlot: S.set.gearSlot, gearRealm: S.set.gearRealm, gearSet: S.set.gearSet,
      gearQual: S.set.gearQual, gearRoot: S.set.gearRoot, gearElem: S.set.gearElem,
      myRoots: S.set.myRoots, combatWin: S.set.combatWin, combatRealm: S.set.combatRealm,
      combatUnvis: S.set.combatUnvis, theme: S.set.theme, density: S.set.density,
      layout: S.set.layout, cols: S.set.cols });
  }

  /** 材料名：普通款直接查，品质变体（xxx_q_legendary）用「传说+基础名」拼出来 */
  function materialName(id) {
    const itemsT = S.snap.content.items || {};
    if (itemsT[id] && itemsT[id].name) return itemsT[id].name;
    const m = String(id).match(/^(.+)_q_(uncommon|rare|epic|legendary)$/);
    if (m) {
      const base = itemsT[m[1]];
      if (base && base.name) return (QCN[m[2]] || '') + base.name;
    }
    return id;
  }

  /* ---------------- 装备获取方式弹窗 ---------------- */
  /** 材质的合成链：找产出它的配方，按需要的份数放大 */
  function recipeFor(itemId) {
    const works = S.snap.content.works || [];
    const base = String(itemId).split('~')[0];
    return works.find(w => {
      for (const oid of Object.keys(w.outputs || {})) if (oid === itemId || oid === base) return true;
      const qv = w.qualityVariants || {};
      for (const v of Object.values(qv)) {
        for (const oid of Object.keys((v && v.outputs) || {})) if (oid === itemId) return true;
      }
      return false;
    }) || null;
  }

  function materialBlock(itemId, need) {
    const it = S.snap.content.items[String(itemId).split('~')[0]] || {};
    const name = materialName(itemId);
    const pi0 = modalPrice(itemId);
    const unit = pi0.v;
    const w = recipeFor(itemId);
    let html = `<div style="color:var(--gold2);font-size:13px">${esc(name)} ×${need}</div>`;
    html += `<div class="kv"><span class="k">单价</span><span class="mono ${priceCls(pi0.src)}">${unit != null ? num(unit) : '—'}</span></div>`;
    html += `<div class="kv"><span class="k">小计</span><span class="mono ${priceCls(pi0.src)}">${unit != null ? num(unit * need) : '—'}</span></div>`;
    if (!w) {
      html += `<div class="dim" style="margin-top:8px">基础材料：靠采集 / 狩猎掉落获得，没有合成配方。</div>`;
      return html;
    }
    /* 取与需求品质一致的配方变体 */
    const m = String(itemId).match(/_q_(uncommon|rare|epic|legendary)$/);
    const q = m ? m[1] : 'ordinary';
    const qv = (w.qualityVariants || {})[q] || null;
    const inputs = qv ? qv.inputs : (w.inputs || {});
    const outQty = qv ? (qv.outputs[itemId] || 1) : ((w.outputs || {})[itemId] || (w.outputs || {})[Object.keys(w.outputs)[0]] || 1);
    const batch = outQty > 0 ? Math.ceil(need / outQty) : need;
    const rows = Object.entries(inputs).map(([iid, n]) => {
      const pi2 = modalPrice(iid);
      const total = pi2.v != null ? pi2.v * n * batch : null;
      return `<div class="kv"><span class="k" style="padding-left:10px">${esc(materialName(iid))} ×${n * batch}</span><span class="mono ${priceCls(pi2.src)}">${total != null ? num(total) : '—'}</span></div>`;
    }).join('');
    const cost = Object.entries(inputs).reduce((a, [iid, n]) => {
      const p2 = modalPrice(iid).v;
      return a + (p2 != null ? p2 * n * batch : 0);
    }, 0);
    html += `<div style="margin-top:8px;color:var(--gold)">合成方式：${esc(w.name)}
      <span class="dim">· ${esc(SKILL_CN[w.skill] || w.skill)} ${w.level ? 'Lv.' + w.level : ''} · 单次 ${dur(w.durationMs)}</span></div>`;
    html += `<div class="kv"><span class="k">需要合成</span><span class="mono">${batch} 次</span></div>`;
    html += rows;
    html += `<div class="kv" style="border-top:1px dashed #2a2f28;margin-top:4px;padding-top:4px"><span class="k">合成材料合计</span><span class="mono up">${num(cost)}</span></div>`;
    return html;
  }

  /** 弹窗里的价格：优先坊市成交/买一（绿），没有就 NPC（红）；数字一律千分位 */
  function modalPrice(id) {
    const base = String(id).split('~')[0];
    const m = (S.snap.market[id] || S.snap.market[base]) || null;
    let v = null, src = 'none';
    if (m) {
      if (m.median != null && (m.trades || 0) >= 3) { v = m.median * (1 - TAX); src = 'market'; }
      else if (m.bid != null) { v = m.bid * (1 - TAX); src = 'market'; }
    }
    if (v == null) {
      const npc = npcPrice(id);
      if (npc != null) { v = npc; src = 'npc'; }
    }
    if (v == null) {
      const npc2 = npcPrice(base);
      if (npc2 != null) { v = npc2; src = 'npc'; }
    }
    return { v, src };
  }
  const num = (v) => v == null ? '—' : nf(Math.round(v));
  const priceCls = (src) => src === 'market' ? 'up' : src === 'npc' ? 'down' : 'dim';

  function openGearModal(id) {
    const it = S.snap.content.items[id] || {};
    const g = it.gear || {};
    const baseId = it.baseId || id;
    const sets = S.snap.content.bossSets || {};
    const works = S.snap.content.works || [];
    const st = g.stats || g.base || {};
    const myQ = it.quality || 'ordinary';

    const recipes = works.filter(w => {
      for (const oid of Object.keys(w.outputs || {})) if (oid === id || oid === baseId) return true;
      return false;
    });

    /* 左边：主配方的材料清单（带颜色和千分位） */
    const recipeHtml = recipes.length ? recipes.map(w => {
      const qv = (w.qualityVariants || {})[myQ] || null;
      const inputs = qv ? qv.inputs : (w.inputs || {});
      let cost = 0;
      const rows = Object.entries(inputs).map(([iid, n]) => {
        const pi = modalPrice(iid);
        const line = pi.v != null ? pi.v * n : null;
        if (line != null) cost += line;
        return `<div class="kv"><span class="k">${esc(materialName(iid))} ×${n}</span>
          <span class="mono ${priceCls(pi.src)}">${line != null ? num(line) : '—'}</span></div>`;
      }).join('');
      return `<div style="margin-bottom:8px">
        <div style="color:var(--gold2)">${esc(w.name)}
          <span class="dim">· ${esc(SKILL_CN[w.skill] || w.skill)} · 单次 ${dur(w.durationMs)}</span>
          <span class="tag" style="margin-left:4px">${esc(QCN[myQ] || myQ)}配方</span></div>
        ${rows}
        <div class="kv" style="border-top:1px dashed #2a2f28;margin-top:4px;padding-top:4px">
          <span class="k">材料合计</span><span class="mono">${num(cost)}</span></div>
      </div>`;
    }).join('') : '<div class="dim">没有制作配方（只能靠掉落 / 坊市 / 首领遗宝鉴定）</div>';

    /* 右边：每种材料的「怎么合成 / 怎么获得」，一次性全列 */
    const firstRecipe = recipes[0] || null;
    const firstQv = firstRecipe ? ((firstRecipe.qualityVariants || {})[myQ] || null) : null;
    const firstInputs = firstRecipe ? (firstQv ? firstQv.inputs : (firstRecipe.inputs || {})) : {};
    const synthHtml = Object.entries(firstInputs).map(([iid, n]) => materialBlock(iid, n)).join('<div style="border-top:1px dashed #2a2f28;margin:8px 0"></div>')
      || '<div class="dim">没有材料可展开</div>';

    const setInfo = g.bossSet ? sets[g.bossSet] : null;

    const drops = {};
    for (const e of (S.snap.history || [])) {
      const wid = e && e.workId;
      if (!wid || !wid.startsWith('hunt_')) continue;
      for (const [iid, n] of Object.entries(e.items || {})) {
        const b = String(iid).split('~')[0];
        if (b === baseId || b === id) {
          const tid = wid.replace(/^hunt_/, '');
          const nm = (S.snap.content.terr || {})[tid] || tid;
          drops[nm] = (drops[nm] || 0) + n;
        }
      }
    }
    const dropHtml = Object.entries(drops).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([nm, n]) => `<span class="tag">${esc(nm)} ×${nf(n)}</span>`).join(' ') || '<span class="dim">台账里没有这件的掉落记录</span>';

    /* 首领材料：配方里属于首领掉落池的，把来源写清楚 */
    const bossSet = new Set(S.snap.content.bossItems || []);
    /* 把配方树扫到底（最多 3 层），把藏在子配方里的首领材料也捞出来 */
    const bossAcc = {};
    const scanBoss = (inputs, depth) => {
      if (depth > 3) return;
      const terrKeys = (S.snap.content.bossTerrs || []).map(x => String(x.name || '').slice(0, 2)).filter(Boolean);
      for (const [iid, n] of Object.entries(inputs || {})) {
        const base = String(iid).split('~')[0];
        const nm = (S.snap.content.items[base] || {}).name || '';
        /* 首领池里的，或名字带「云雷/北岭/沧渊…」这类首领地名前缀的（云雷角这种战利品） */
        const isBoss = bossSet.has(base) || bossSet.has(iid) || terrKeys.some(k => nm.startsWith(k));
        if (isBoss) bossAcc[base] = (bossAcc[base] || 0) + n;
        const w2 = recipeFor(iid);
        if (!w2) continue;
        const m2 = String(iid).match(/_q_(uncommon|rare|epic|legendary)$/);
        const q2 = m2 ? m2[1] : 'ordinary';
        const qv2 = (w2.qualityVariants || {})[q2] || null;
        scanBoss(qv2 ? qv2.inputs : (w2.inputs || {}), depth + 1);
      }
    };
    scanBoss(firstInputs, 0);
    const bossMats = Object.entries(bossAcc);
    const bossSrcHtml = bossMats.length ? `<h4 style="margin:12px 0 6px;color:var(--gold);font-size:12.5px">首领材料怎么来</h4>
      ${bossMats.map(([iid, n]) => {
        const base = String(iid).split('~')[0];
        const itm = S.snap.content.items[base] || S.snap.content.items[iid] || {};
        const desc = (itm.desc || itm.description || '').trim();
        const nm = itm.name || base;
        const isSoul = /精魄|灵核/.test(nm) || /精魄/.test(desc);
        /* 按名字/描述里的两字前缀去撞首领区域名，撞上就给具体地点 */
        const terrs = S.snap.content.bossTerrs || [];
        const hit = terrs.find(x => {
          const k = String(x.name || '').slice(0, 2);
          return k && (nm.includes(k) || desc.includes(k));
        });
        const sched = hit ? `每 ${(hit.everyMs / 3600000).toFixed(0)} 小时一轮，窗口 ${(hit.windowMs / 60000).toFixed(0)} 分钟` : '每 6 小时一轮，窗口 1 小时';
        return `<div style="margin-bottom:8px;font-size:11.5px;line-height:1.7">
          <span style="color:var(--gold2)">${esc(materialName(iid))} ×${n}</span>
          <span class="tag" style="margin-left:4px">${isSoul ? '首领精魄' : '首领战利品'}</span>
          <div>来源：${hit ? `<b>${esc(hit.name)}</b>（第 ${hit.band} 档首领）` : '区域首领掉落'}，${sched}</div>
          ${desc ? `<div class="dim">${esc(desc)}</div>` : ''}
          ${isSoul ? '<div class="dim">精魄：不常得，商人不收，只能坊市交易</div>' : ''}
        </div>`;
      }).join('')}
      <div class="dim" style="font-size:11px;margin-top:2px">掉落概率 / 保底进度：游戏客户端没有给出（服务端随机），只能靠自己的台账估；首领个人奖励每日有次数上限。</div>` : '';

    const m = S.snap.market[id] || S.snap.market[baseId] || null;
    const statLine = [['攻击', st.attack], ['防御', st.defence], ['气血', st.health], ['灵力', st.mana], ['命中', st.accuracy], ['闪避', st.evasion]]
      .filter(([, v]) => v).map(([k, v]) => `${k} ${nf(v, 2)}`).join(' · ') || '无战斗属性';

    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal" style="width:min(1060px,96vw)">
      <div class="hd">${esc(it.name || id)}
        <span class="tag" style="margin-left:8px">${esc(QCN[it.quality] || '')}</span>
        <span class="tag">${esc(SLOT_CN[g.slot] || g.slot || '—')}</span>
        <span class="tag">${esc(REALM_CN[g.realmId] || g.realmId || '—')} ${g.stage || ''}</span>
        ${g.element ? `<span class="tag">${esc(ELEM_CN[g.element] || g.element)}</span>` : ''}
        ${setInfo ? `<span class="tag warn">${esc(setInfo.name)}</span>` : ''}
      </div>
      <div class="bd" style="max-height:70vh;overflow:auto;display:grid;grid-template-columns:1fr 1fr;gap:16px">
        <div>
          <div class="kv"><span class="k">属性</span><span>${esc(statLine)}</span></div>
          <div class="kv"><span class="k">坊市</span><span class="mono">${m ? `买一 ${m.bid != null ? num(m.bid) : '—'} · 卖一 ${m.ask != null ? num(m.ask) : '—'} · 中位 ${m.median != null ? num(m.median) : '—'}` : '<span class="dim">暂无挂单</span>'}</span></div>
          <h4 style="margin:12px 0 6px;color:var(--gold);font-size:12.5px">怎么得到</h4>
          ${setInfo ? `<div style="margin-bottom:8px;color:var(--gold)">首领遗宝：在炼器台「鉴宝洗练」消耗灵石鉴定成「${esc(setInfo.name)}」部件（不绑定，可交易）</div>` : ''}
          ${recipeHtml}
          ${bossSrcHtml}
          <h4 style="margin:12px 0 6px;color:var(--gold);font-size:12.5px">台账里掉过的地方</h4>
          <div>${dropHtml}</div>
          <div class="dim" style="margin-top:10px;font-size:11px">价格：<span class="up">绿色</span>=坊市成交/买一价（扣 3% 税），<span class="down">红色</span>=无报价按 NPC。</div>
        </div>
        <div style="border-left:1px solid var(--line);padding-left:16px">
          <h4 style="margin:0 0 8px;color:var(--gold);font-size:12.5px">材料怎么合成 / 怎么获得</h4>
          ${synthHtml}
        </div>
      </div>
      <div style="padding:8px 14px;text-align:right;border-top:1px solid var(--line)"><button class="btn" data-close>关闭</button></div>
    </div>`;
    document.body.appendChild(bg);
    bg.addEventListener('click', (e) => {
      if (e.target === bg || e.target.closest('[data-close]')) bg.remove();
    });
  }

  /* ---------------- 掉落明细弹窗 ---------------- */
  function openDropModal(row) {
    const items = Object.entries(row.qty || {}).map(([idRaw, q]) => {
      const univ = idRaw.endsWith('@univ');
      const id = idRaw.replace('@univ', '');
      const it = S.snap.content.items[String(id).split('~')[0]] || {};
      const npc = npcPrice(id);
      const mkt = marketValue(id);
      return {
        id, univ, name: it.name || id, qty: q,
        perKill: row.kills ? q / row.kills : 0,
        npc, mkt,
        mktH: ((mkt != null ? mkt : (npc || 0)) * q) / row.hours,
        npcH: ((npc || 0) * q) / row.hours,
      };
    }).sort((a, b) => b.mktH - a.mktH);
    const totalMkt = items.reduce((a, x) => a + x.mktH, 0);
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal" style="width:min(760px,94vw)">
      <div class="hd">${esc(row.name)} · 掉落明细<span class="dim" style="font-size:11px;margin-left:8px">样本 ${dur(row.hours * 3600000)} · ${nf(row.kills)} 杀</span></div>
      <div class="bd" style="max-height:64vh;overflow:auto">
        <table><thead><tr>
          <th>物品</th><th class="num">总数</th><th class="num">每杀</th><th class="num">坊市单价</th><th class="num">坊市贡献/时</th><th class="num">NPC 单价</th><th class="num">NPC 贡献/时</th>
        </tr></thead><tbody>
          <tr><td>灵石（直接掉落）</td><td class="num">${nf(row.realH * row.hours, 0)}</td><td class="num">${nf(row.perKill, 1)}</td><td class="num dim">—</td><td class="num up">${gold(row.realH)}</td><td class="num dim">—</td><td class="num up">${gold(row.realH)}</td></tr>
          ${items.map(x => `<tr>
            <td>${esc(x.name)}${x.univ ? ' <span class="tag">全局均值</span>' : ''}</td>
            <td class="num">${nf(x.qty)}</td>
            <td class="num">${x.perKill.toFixed(3)}</td>
            <td class="num">${x.mkt != null ? gold(x.mkt) : '<span class="dim">无成交</span>'}</td>
            <td class="num up">${gold(x.mktH)}${totalMkt ? ` <span class="dim">${(x.mktH / totalMkt * 100).toFixed(0)}%</span>` : ''}</td>
            <td class="num">${x.npc != null ? gold(x.npc) : '—'}</td>
            <td class="num dim">${gold(x.npcH)}</td>
          </tr>`).join('')}
        </tbody></table>
        <div class="dim" style="margin-top:8px;font-size:11px;line-height:1.9">
          <b>总数</b>：这段统计里一共掉了几个 ·
          <b>每杀</b>：总数 ÷ 击杀数，即平均一只怪掉几个（1.34 = 基本每只都掉） ·
          <b>坊市单价</b>：近 7 日成交中位（≥3 笔）扣 3% 税，没有就取买一价扣税，再没有显示「无成交」按 NPC 算 ·
          <b>坊市贡献/时</b>：这件物品每小时带来多少灵石，后面的 % 是它占本区域物品收入的比例 ·
          <b>NPC 单价</b>：商人回收价（卖不掉时的保底） ·
          <b>NPC 贡献/时</b>：全按商人价卖能有多少。
        </div>
        ${row.hours < 0.5 ? `<div style="margin-top:6px;font-size:11px;color:var(--gold)">⚠ 样本只有 ${dur(row.hours * 3600000)}，单件稀有掉落就能把「贡献/时」顶得很高（${nf(row.kills)} 杀里出 1~3 个都会失真），建议把统计范围切到「近 3 天」再看。</div>` : ''}
      </div>
      <div style="padding:8px 14px;text-align:right;border-top:1px solid var(--line)"><button class="btn" data-close>关闭</button></div>
    </div>`;
    document.body.appendChild(bg);
    bg.addEventListener('click', (e) => {
      if (e.target === bg || e.target.closest('[data-close]')) bg.remove();
    });
  }

  /* ---------------- 风格切换 ---------------- */
  function applyTheme() {
    const th = S.set.theme || 'gold';
    document.documentElement.dataset.theme = th;
    document.documentElement.dataset.density = S.set.density || 'normal';
  }

  function openThemeMenu() {
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal" style="width:min(380px,92vw)">
      <div class="hd">配色风格</div>
      <div class="bd">
        ${THEMES.map(([k, n]) => `<button class="chip ${S.set.theme === k ? 'on' : ''}" data-theme-pick="${k}"
          style="margin:3px 4px 3px 0;padding:4px 12px">${n}</button>`).join('')}
        <div style="margin-top:12px;border-top:1px solid var(--line);padding-top:8px">
          <span class="dim">行距</span>
          ${DENSITY.map(([k, n]) => `<button class="chip ${(S.set.density || 'normal') === k ? 'on' : ''}" data-density-pick="${k}"
            style="margin:3px 4px 3px 0;padding:3px 10px">${n}</button>`).join('')}
        </div>
        <div style="margin-top:8px">
          <span class="dim">布局</span>
          ${LAYOUTS.map(([k, n]) => `<button class="chip ${(S.set.layout || 'table') === k ? 'on' : ''}" data-layout-pick="${k}"
            style="margin:3px 4px 3px 0;padding:3px 10px">${n}</button>`).join('')}
        </div>
        <div style="margin-top:8px">
          <span class="dim">列数</span>
          ${COLS.map(([k, n]) => `<button class="chip ${(S.set.cols || 'normal') === k ? 'on' : ''}" data-cols-pick="${k}"
            style="margin:3px 4px 3px 0;padding:3px 10px">${n}</button>`).join('')}
        </div>
        <div class="dim" style="margin-top:10px;font-size:11px">只改颜色与行距，不改数据；选择会记住。</div>
      </div>
      <div style="padding:8px 14px;text-align:right;border-top:1px solid var(--line)"><button class="btn" data-close>关闭</button></div>
    </div>`;
    document.body.appendChild(bg);
    bg.addEventListener('click', (e) => {
      if (e.target === bg || e.target.closest('[data-close]')) { bg.remove(); return; }
      const b = e.target.closest('[data-theme-pick]');
      if (b) {
        S.set.theme = b.dataset.themePick;
        applyTheme();
        bg.remove();
        render();
        return;
      }
      const d = e.target.closest('[data-density-pick]');
      if (d) { S.set.density = d.dataset.densityPick; applyTheme(); bg.remove(); render(); return; }
      const ly = e.target.closest('[data-layout-pick]');
      if (ly) { S.set.layout = ly.dataset.layoutPick; applyTheme(); bg.remove(); render(); return; }
      const cl = e.target.closest('[data-cols-pick]');
      if (cl) { S.set.cols = cl.dataset.colsPick; applyTheme(); bg.remove(); render(); }
    });
  }

  /* ---------------- 价格口径弹窗 ---------------- */
  function openPriceModal() {
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal"><div class="hd">价格口径</div><div class="bd">
      ${MODES.map(([k, t]) => `<div style="margin-bottom:6px">
        <button class="chip ${S.set.priceMode === k ? 'on' : ''}" data-mode="${k}">${t}</button>
        <span class="dim" style="font-size:11px;margin-left:6px">${k === 'market' ? '优先 7 日成交中位并扣 3% 税，样本不足退买一，再退 NPC' : k === 'npc' ? '商人回收价，永远不会流拍' : ''}</span></div>`).join('')}
      <div style="margin-top:10px;text-align:right"><button class="btn" data-close>关闭</button></div>
    </div></div>`;
    document.body.appendChild(bg);
    bg.addEventListener('click', (e) => {
      if (e.target === bg || e.target.closest('[data-close]')) bg.remove();
      const m = e.target.closest('[data-mode]');
      if (m) { S.set.priceMode = m.dataset.mode; bg.remove(); render(); }
    });
  }

  /* ---------------- 事件 ---------------- */
  document.addEventListener('click', (e) => {
    const gearEl = e.target.closest('[data-gear]');
    if (gearEl) { openGearModal(gearEl.dataset.gear); return; }
    const dropEl = e.target.closest('[data-drop]');
    if (dropEl) {
      const wid = dropEl.dataset.drop;
      const snapRow = (window.__compassDropRows || []).find(r => r.wid === wid);
      if (snapRow) openDropModal(snapRow);
      return;
    }
    const cgo = e.target.closest('[data-craftgo]');
    if (cgo) {
      S.set.tab = 'crafting';
      S.set.craftFocus = cgo.dataset.craftgo;
      render();
      setTimeout(() => {
        const el = document.querySelector(`[data-craftid="${S.set.craftFocus}"]`);
        if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }, 60);
      return;
    }
    const cid = e.target.closest('[data-craftid]');
    if (cid) { openCraftModal(cid.dataset.craftid); return; }
    const gsk = e.target.closest('[data-gskill]');
    if (gsk) { S.set.gatherSkill = gsk.dataset.gskill; render(); return; }
    const cuv = e.target.closest('[data-cunvis]');
    if (cuv) { S.set.combatUnvis = cuv.dataset.cunvis === '1'; render(); return; }
    const cr = e.target.closest('[data-crealm]');
    if (cr) { S.set.combatRealm = cr.dataset.crealm; render(); return; }
    const cw = e.target.closest('[data-cwin]');
    if (cw) { S.set.combatWin = cw.dataset.cwin; render(); return; }
    const g = e.target.closest('[data-gslot],[data-grealm],[data-gset],[data-gqual],[data-groot],[data-gele]');
    if (g && g.dataset.gqual != null) { S.set.gearQual = g.dataset.gqual; render(); return; }
    if (g && g.dataset.groot != null) { S.set.gearRoot = g.dataset.groot; render(); return; }
    if (g && g.dataset.gele != null) { S.set.gearElem = g.dataset.gele; render(); return; }
    const card = e.target.closest('[data-setcard]');
    if (card) {
      S.set.gearSet = card.dataset.setcard;
      S.set.gearRealm = 'all'; S.set.gearElem = 'all'; S.set.gearRoot = 'all'; S.set.gearQual = 'all';
      render();
      const view = document.getElementById('view');
      if (view) view.scrollTop = 0;
      return;
    }
    const rst = e.target.closest('[data-greset]');
    if (rst) {
      S.set.gearRealm = 'all'; S.set.gearElem = 'all'; S.set.gearRoot = 'all'; render(); return;
    }
    if (g && g.dataset.gslot != null) { S.set.gearSlot = g.dataset.gslot; render(); return; }
    if (g && g.dataset.grealm != null) { S.set.gearRealm = g.dataset.grealm; render(); return; }
    if (g && g.dataset.gset != null) { S.set.gearSet = g.dataset.gset; render(); return; }
    const a = e.target.closest('[data-tab],[data-mode],[data-cat],[data-slot],[data-t]');
    if (a && a.dataset.tab) { S.set.tab = a.dataset.tab; render(); return; }
    if (a && a.dataset.mode) { S.set.priceMode = a.dataset.mode; render(); return; }
    if (a && a.dataset.cat) { S.set.cat = a.dataset.cat; render(); return; }
    if (a && a.dataset.slot) { S.set.slot = a.dataset.slot; render(); return; }
    if (a && a.dataset.t) {
      const id = a.dataset.t, k = a.dataset.k;
      const cur = S.set.sort[id] || { by: k, dir: -1 };
      S.set.sort[id] = cur.by === k ? { by: k, dir: -cur.dir } : { by: k, dir: -1 };
      render(); return;
    }
    const th2 = e.target.closest('#btnTheme');
    if (th2) { openThemeMenu(); return; }
    const id = e.target.closest('#btnSync,#btnSync2,#btnPrice,#btnImport,#btnInstall,#btnClear');
    if (!id) return;
    if (['btnSync', 'btnSync2'].includes(id.id)) requestSync();
    else if (id.id === 'btnPrice') openPriceModal();
    else if (id.id === 'btnImport') document.getElementById('file').click();
    else if (id.id === 'btnInstall') window.open('https://raw.githubusercontent.com/18734898441/xxidle-compass/main/xxidle-compass.user.js', '_blank');
    else if (id.id === 'btnClear') {
      localStorage.removeItem(SNAP_KEY); localStorage.removeItem(HIST_KEY);
      S.snap = null; S.hist = []; S.sync = 'idle'; render();
    }
  });

  document.addEventListener('change', (e) => {
    const sel = e.target.closest('select[data-root]');
    if (!sel) return;
    const snapRoots = (S.snap && S.snap.account.roots) || {};
    const cur = S.set.myRoots || { primary: snapRoots.primary || '', secondary: snapRoots.secondary || '' };
    S.set.myRoots = { primary: cur.primary || '', secondary: cur.secondary || '' };
    S.set.myRoots[sel.dataset.root] = sel.value;
    render();
  });

  document.addEventListener('input', (e) => {
    if (e.target.id === 'gq') {
      S.set.gearQ = e.target.value;
      const p2 = e.target.selectionStart;
      render();
      const again2 = document.getElementById('gq');
      if (again2) { again2.focus(); try { again2.setSelectionRange(p2, p2); } catch { } }
      return;
    }
    if (e.target.id !== 'q') return;
    S.set.q = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const again = document.getElementById('q');
    if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { } }
  });

  document.getElementById('file').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    importText(await f.text());
    e.target.value = '';
  });

  function importText(text) {
    try {
      applySnapshot(normSnapshot(JSON.parse(text)));
      S.set.tab = 'overview'; S.sync = 'ok'; S.syncMsg = '已导入 JSON';
      render();
    } catch (err) { alert('导入失败：' + err.message); }
  }

  document.addEventListener('dragover', (e) => {
    const d = e.target.closest('#drop'); if (!d) return;
    e.preventDefault(); d.classList.add('on');
  });
  document.addEventListener('dragleave', (e) => { const d = e.target.closest('#drop'); if (d) d.classList.remove('on'); });
  document.addEventListener('drop', async (e) => {
    const d = e.target.closest('#drop'); if (!d) return;
    e.preventDefault(); d.classList.remove('on');
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) importText(await f.text());
  });

  /* ---------------- 启动 ---------------- */
  (function boot() {
    const l = document.createElement('link');
    l.rel = 'icon';
    l.href = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#0f130e"/><text x="16" y="23" font-size="19" text-anchor="middle" fill="var(--gold)">盘</text></svg>');
    document.head.appendChild(l);

    const s = load(SET_KEY, {});
    if (s.tab) S.set.tab = s.tab;
    if (s.priceMode) S.set.priceMode = s.priceMode;
    if (s.cat) S.set.cat = s.cat;
    if (s.slot) S.set.slot = s.slot;
    if (s.gearSlot) S.set.gearSlot = s.gearSlot;
    if (s.gearRealm) S.set.gearRealm = s.gearRealm;
    if (s.gearSet) S.set.gearSet = s.gearSet;
    if (s.gearQual) S.set.gearQual = s.gearQual;
    if (s.gearRoot) S.set.gearRoot = s.gearRoot;
    if (s.gearElem) S.set.gearElem = s.gearElem;
    if (s.myRoots) S.set.myRoots = s.myRoots;
    if (s.combatWin) S.set.combatWin = s.combatWin;
    if (s.combatRealm) S.set.combatRealm = s.combatRealm;
    if (s.combatUnvis !== undefined) S.set.combatUnvis = s.combatUnvis;
    if (s.theme) S.set.theme = s.theme;
    if (s.density) S.set.density = s.density;
    if (s.layout) S.set.layout = s.layout;
    if (s.cols) S.set.cols = s.cols;
    applyTheme();
    S.hist = load(HIST_KEY, []);
    const cached = load(SNAP_KEY, null);
    if (cached) { try { S.snap = normSnapshot(cached); } catch { } }
    render();
    if (!S.snap) setTimeout(requestSync, 700);
    window.__compass = { S, importText, normSnapshot };
  })();
})();
