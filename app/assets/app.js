/* ==========================================================================
   看电影 · 用户版前端
   目标：打开就能搜、看到就想点、点了能收藏、收藏夹随时能翻。
   个性化不用登录 —— 由收藏的片子反推（MF 隐向量余弦相似度）。
   ========================================================================== */

'use strict';

const DATA = '../data/';
const FAV_KEY = 'cinema:favs:v1';
const RECENT_KEY = 'cinema:recent:v1';
const MAX_ROWS = 18;

const PALETTE = [
  ['#1c2836', '#3f6488'],
  ['#2b1f37', '#6d5187'],
  ['#1c332d', '#3f7f68'],
  ['#33261c', '#8a6238'],
  ['#33202b', '#8a4a63'],
  ['#1c2f33', '#3a7a85'],
  ['#2a2c1c', '#6f7a3a'],
  ['#241f33', '#54458a'],
  ['#301f24', '#8a4a4a'],
  ['#1f2a22', '#4a7a5a'],
];

const state = {
  movies: [],
  byId: new Map(),
  tags: [],
  genreSet: new Set(),
  posterSet: new Set(),
  reviews: {},
  hist: {},
  themeSet: new Set(),
  emb: null,
  itemIdx: new Map(),
  norms: null,
  nbCache: new Map(),
  favs: new Map(),
  recent: [],
  query: '',
  filters: [],
  sort: 'relevance',
  route: 'home',
};

/* ---------- 基础工具 ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const num = (n) => Number(n).toLocaleString('en-US');

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function hashNum(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function monogram(title) {
  if (!title) return '?';
  const cjk = title.match(/[\u4e00-\u9fff]/);
  if (cjk) return title.slice(0, 2);
  const word = title.replace(/^(The|A|An)\s+/i, '').trim();
  return word.slice(0, 2).toUpperCase();
}

function toast(msg) {
  const root = $('#toast-root');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }, 1700);
}

/* ---------- 收藏（本地存储） ---------- */
function loadFavs() {
  try {
    const raw = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
    state.favs = new Map(raw.filter((x) => x && x.id).map((x) => [x.id, x.t || Date.now()]));
  } catch { state.favs = new Map(); }
}

function saveFavs() {
  const arr = [...state.favs.entries()].map(([id, t]) => ({ id, t }));
  try { localStorage.setItem(FAV_KEY, JSON.stringify(arr)); } catch { /* 隐私模式忽略 */ }
}

function loadRecent() {
  try { state.recent = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); }
  catch { state.recent = []; }
}

function pushRecent(id) {
  state.recent = [id, ...state.recent.filter((x) => x !== id)].slice(0, 12);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(state.recent)); } catch { /* ignore */ }
}

function toggleFav(id, silent) {
  const m = state.byId.get(id);
  if (!m) return;
  if (state.favs.has(id)) {
    state.favs.delete(id);
    if (!silent) toast(`已取消收藏《${m.t}》`);
  } else {
    state.favs.set(id, Date.now());
    if (!silent) toast(`已收藏《${m.t}》`);
  }
  saveFavs();
  syncFavUI();
}

function syncFavUI() {
  const n = state.favs.size;
  const badge = $('#fav-count');
  badge.textContent = n;
  badge.hidden = n === 0;
  $$('[data-fav]').forEach((btn) => {
    const on = state.favs.has(Number(btn.dataset.fav));
    btn.classList.toggle('on', on);
    btn.textContent = on ? '★' : '☆';
    btn.title = on ? '取消收藏' : '加入收藏';
  });
  $$('[data-favbtn]').forEach((btn) => {
    const on = state.favs.has(Number(btn.dataset.favbtn));
    btn.classList.toggle('on', on);
    btn.innerHTML = on ? '★ 已收藏' : '☆ 收藏';
  });
}

/* ---------- 海报（无图片，用哈希生成渐变） ---------- */
function posterHTML(m, opts = {}) {
  const [g1, g2] = PALETTE[hashNum(String(m.id)) % PALETTE.length];
  const on = state.favs.has(m.id);
  const hasImg = state.posterSet.has(m.id);
  return `<div class="poster ${hasImg ? 'has-img' : ''}" style="--g1:${g1};--g2:${g2}">
    <span class="p-mono">${esc(monogram(m.t))}</span>
    ${hasImg ? `<img class="p-img" src="../assets/posters/${m.id}.jpg" alt="" loading="lazy" decoding="async">` : ''}
    ${m.y ? `<span class="p-year">${m.y}</span>` : ''}
    ${opts.score && m.m != null ? `<span class="p-score">★ ${m.m.toFixed(1)}</span>` : ''}
    ${opts.fav === false ? '' : `<button class="p-fav ${on ? 'on' : ''}" data-fav="${m.id}"
      title="${on ? '取消收藏' : '加入收藏'}" aria-label="收藏">${on ? '★' : '☆'}</button>`}
  </div>`;
}

function genreText(m, n = 2) {
  const g = (m.tg || []).filter((t) => state.genreSet.has(t));
  return g.slice(0, n).join(' / ') || '—';
}

/* 评分永远带上"多少人评"和来源：票数少的片子给出提示，避免一个 ★5.0 唬人 */
const FEW_VOTES = 20;

function ratingText(m) {
  if (m.m == null) return '暂无评分';
  const n = m.n || 0;
  return `★${m.m.toFixed(1)} · ${num(n)}人评${n < FEW_VOTES ? '（样本少）' : ''}`;
}

function ratingTip(m) {
  const n = m.n || 0;
  return `MovieLens 用户评分：${m.m == null ? '暂无' : m.m.toFixed(2)} 分，共 ${num(n)} 人评分`
    + (n < FEW_VOTES ? `（样本较少，参考价值有限）` : '');
}

function cardHTML(m, opts = {}) {
  return `<article class="card" data-open="${m.id}" tabindex="0" role="button"
      aria-label="${esc(m.t)}">
    ${posterHTML(m, { score: false })}
    <div class="c-body">
      <div class="c-title">${esc(m.t)}</div>
      <div class="c-meta">${m.y || '—'} · ${genreText(m)}</div>
      <div class="c-rating" title="${esc(ratingTip(m))}">${ratingText(m)}</div>
    </div>
  </article>`;
}

function rowHTML(title, items, sub = '', more = null) {
  if (!items.length) return '';
  return `<section class="row">
    <div class="row-head">
      <h2>${title}${sub ? `<span class="sub">${sub}</span>` : ''}</h2>
      ${more ? `<button class="more" data-jump="${more}">查看全部 →</button>` : ''}
    </div>
    <div class="scroller">${items.map((m) => cardHTML(m)).join('')}</div>
  </section>`;
}

/* ---------- 数据加载 ---------- */
async function fetchJSON(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.json();
}

async function boot() {
  try {
    const [movies, tags, posters, reviews, hist] = await Promise.all([
      fetchJSON(DATA + 'movies.json'),
      fetchJSON(DATA + 'tags.json'),
      fetchJSON(DATA + 'posters.json').catch(() => []),
      fetchJSON(DATA + 'reviews.json').catch(() => ({})),
      fetchJSON(DATA + 'hist.json').catch(() => ({})),
    ]);
    state.movies = movies;
    state.byId = new Map(movies.map((m) => [m.id, m]));
    state.tags = tags;
    state.posterSet = new Set(posters);
    state.reviews = reviews || {};
    state.hist = hist || {};
    state.themeSet = new Set(tags.filter((t) => t.g === '主题').map((t) => t.n));
    state.genreSet = new Set(tags.filter((t) => t.g === '类型').map((t) => t.n));
    loadFavs();
    loadRecent();
    bindGlobal();
    route();
    syncFavUI();
    loadEmbeddings();
  } catch (err) {
    $('#view').innerHTML = `<div class="empty" style="margin-top:60px">
      <h3>数据没加载出来</h3>
      <p>页面需要通过 HTTP 打开。在项目根目录运行 <b>python serve.py</b>，
      然后访问 <b>http://127.0.0.1:8000/app/</b>。</p>
      <p style="margin-top:8px;color:var(--faint);font-size:12px">${esc(err.message)}</p>
    </div>`;
  }
}

async function loadEmbeddings() {
  try {
    const emb = await fetchJSON(DATA + 'emb.json');
    const decode = (b64) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Int16Array(bytes.buffer);
    };
    const Q = decode(emb.Q);
    const K = emb.k;
    const norms = new Float64Array(emb.items.length);
    for (let i = 0; i < emb.items.length; i++) {
      let s = 0;
      const off = i * K;
      for (let d = 0; d < K; d++) s += Q[off + d] * Q[off + d];
      norms[i] = Math.sqrt(s) || 1e-9;
    }
    emb.items.forEach((id, i) => state.itemIdx.set(id, i));
    state.itemMovies = emb.items.map((id) => state.byId.get(id) || null);
    state.emb = { Q, K, norms };
    // 隐向量到位后重画：推荐行、相似电影都依赖它
    if (state.openMovieId) {
      openMovie(state.openMovieId);
    } else {
      render();
    }
  } catch {
    // 没有隐向量也能用：推荐区退化为高分榜，其余功能不受影响
    state.emb = null;
    render();
  }
}

/* ---------- 相似度（MF 隐向量余弦） ---------- */
function neighborsOf(mid, k = 120) {
  if (!state.emb) return [];
  if (state.nbCache.has(mid)) return state.nbCache.get(mid);
  const { Q, K, norms } = state.emb;
  const i = state.itemIdx.get(mid);
  if (i === undefined) return [];
  const base = i * K;
  const ni = norms[i];
  const best = [];

  for (let j = 0; j < norms.length; j++) {
    if (j === i) continue;
    const off = j * K;
    let dot = 0;
    for (let d = 0; d < K; d++) dot += Q[base + d] * Q[off + d];
    if (dot <= 0) continue;
    const sim = dot / (ni * norms[j]);
    if (sim <= 0.05) continue;
    if (best.length < k) {
      best.push({ i: j, sim });
      if (best.length === k) best.sort((a, b) => b.sim - a.sim);
    } else if (sim > best[k - 1].sim) {
      best[k - 1] = { i: j, sim };
      best.sort((a, b) => b.sim - a.sim);
    }
  }
  const out = best
    .map(({ i: j, sim }) => ({ m: state.itemMovies[j], sim }))
    .filter((x) => x.m);
  state.nbCache.set(mid, out);
  return out;
}

/* ---------- 推荐 ---------- */
function favoriteRecommendations(limit = 12) {
  if (!state.emb || !state.favs.size) return [];
  const seeds = [...state.favs.keys()].slice(-20);
  const acc = new Map();
  const from = new Map();

  for (const seed of seeds) {
    for (const { m, sim } of neighborsOf(seed, 60)) {
      if (!m || state.favs.has(m.id) || m.n < 5) continue;
      const rating = m.m || 0;
      if (rating < 3.5) continue;          // 口碑太差的直接不推
      // 相似度 × 口碑权重：纯相似度会把"和你口味像但评分很低"的片子排到前面
      const w = sim * (rating / 4.5);
      acc.set(m.id, (acc.get(m.id) || 0) + w);
      if (!from.has(m.id) || sim > (from.get(m.id).sim || 0)) {
        from.set(m.id, { id: m.id, sim, seed });
      }
    }
  }
  return [...acc.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id]) => state.byId.get(id))
    .filter(Boolean);
}

function topBy(list, key, n, filter) {
  return list
    .filter((m) => (filter ? filter(m) : true))
    .sort((a, b) => (b[key] || 0) - (a[key] || 0))
    .slice(0, n);
}

/* ---------- Top 100 榜单 ---------- */
const TOP_N = 100;
const TOP_MIN_VOTES = 100;   // 至少 100 人评过才进榜
const TOP_PRIOR = 100;       // 贝叶斯先验票数

function topRanking() {
  return state.movies
    .filter((m) => (m.n || 0) >= TOP_MIN_VOTES && m.m != null)
    .map((m) => ({
      m,
      s: ((m.n * m.m) + TOP_PRIOR * GLOBAL_MEAN) / (m.n + TOP_PRIOR),
    }))
    .sort((a, b) => b.s - a.s || b.m.n - a.m.n)
    .slice(0, TOP_N);
}

function rankNo(i) {
  const cls = i === 0 ? 'gold' : i === 1 ? 'silver' : i === 2 ? 'bronze' : '';
  return `<span class="rank-no ${cls}">${i + 1}</span>`;
}

function topItemHTML(m, i, full) {
  const on = state.favs.has(m.id);
  const thumb = state.posterSet.has(m.id)
    ? `<img src="../assets/posters/${m.id}.jpg" alt="" loading="lazy" decoding="async">`
    : `<span class="top-mono">${esc(monogram(m.t))}</span>`;
  const meta = full ? `${m.y || '—'} · ${genreText(m)}` : '';
  const rate = full
    ? ratingText(m)
    : `${m.y ? `${m.y} · ` : ''}${ratingText(m)}`;
  return `<article class="top-item" data-open="${m.id}" tabindex="0" role="button">
    ${rankNo(i)}
    <div class="top-thumb ${state.posterSet.has(m.id) ? 'has-img' : ''}">${thumb}</div>
    <div class="top-info">
      <div class="top-title">${esc(m.t)}</div>
      ${meta ? `<div class="top-meta">${meta}</div>` : ''}
      <div class="top-rate" title="${esc(ratingTip(m))}">${rate}</div>
    </div>
    ${full ? `<button class="top-fav ${on ? 'on' : ''}" data-fav="${m.id}"
        title="${on ? '取消收藏' : '加入收藏'}" aria-label="收藏">${on ? '★' : '☆'}</button>` : ''}
  </article>`;
}

/* ---------- 路由 ---------- */
function route() {
  const raw = (location.hash || '#/').replace(/^#\/?/, '');
  const [path, query] = raw.split('?');

  const movieMatch = path.match(/^movie\/(\d+)$/);
  state.route = path === 'favorites' ? 'favorites' : path === 'top' ? 'top' : 'home';

  const params = new URLSearchParams(query || '');
  if (params.has('q')) state.query = params.get('q');
  if (params.has('tag')) {
    state.filters = params.get('tag').split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (params.get('seed') === 'demo' && state.favs.size === 0) seedDemoFavorites();

  const input = $('#q');
  if (input) input.value = state.query;
  const clearBtn = $('#q-clear');
  if (clearBtn) clearBtn.hidden = !state.query;

  render();
  // #/movie/318 这种地址可以直接分享某部电影（打开就是它的详情）
  if (movieMatch) openMovie(Number(movieMatch[1]));
  // #/?cat=open 直接展开分类面板（便于演示/分享）
  if (params.get('cat') === 'open') toggleCat(true);
}

function seedDemoFavorites() {
  // 演示用：挑 6 部类型跨度大的高分片，让第一次打开的人能看到「收藏夹 + 为你推荐」长什么样
  const picks = ['肖申克的救赎', '你的名字。', '低俗小说', '千与千寻', '星际穿越', '教父'];
  const now = Date.now();
  picks.forEach((title, i) => {
    const m = state.movies.find((x) => x.t === title);
    if (m) state.favs.set(m.id, now - i * 3600_000);
  });
  saveFavs();
}

function render() {
  const view = $('#view');
  $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === state.route));

  if (state.route === 'favorites') {
    view.innerHTML = favoritesHTML();
  } else if (state.route === 'top') {
    view.innerHTML = topPageHTML();
  } else {
    view.innerHTML = isSearching() ? searchHTML() : homeHTML();
  }
  syncFavUI();
  syncCatButton();

  const q = $('#q');
  if (document.activeElement !== q) q.value = state.query;
}

function isSearching() {
  return state.query.trim().length > 0 || state.filters.length > 0;
}

/* ---------- 分类下拉 ---------- */
const CAT_GROUPS = ['类型', '年代', '口碑', '热度', '主题'];

function catMatchCount() {
  const sel = state.filters;
  if (!sel.length) return state.movies.length;
  return state.movies.filter((m) => {
    const tg = m.tg || [];
    for (const t of sel) if (!tg.includes(t)) return false;
    return true;
  }).length;
}

function renderCatPanel() {
  const panel = $('#cat-panel');
  if (!panel || !state.tags.length) return;
  const by = {};
  state.tags.forEach((t) => { (by[t.g] = by[t.g] || []).push(t); });

  const block = (g) => {
    const items = by[g] || [];
    if (!items.length) return '';
    return `<div class="cat-group">
      <h4>${g}<span>${items.length}</span></h4>
      <div class="cat-chips">
        ${items.map((t) => `<button class="cat-chip ${state.filters.includes(t.n) ? 'on' : ''}"
            data-cat="${esc(t.n)}">${esc(t.n)}<i>${t.c}</i></button>`).join('')}
      </div>
    </div>`;
  };

  const count = catMatchCount();
  const n = state.filters.length;

  panel.innerHTML = `<div class="cat-cols">
    <div>${block('类型')}${block('年代')}${block('口碑')}${block('热度')}</div>
    <div>${block('主题')}</div>
  </div>
  <div class="cat-foot">
    <span class="cat-count">
      ${n
        ? `已选 <b>${n}</b> 个：${state.filters.map(esc).join(' + ')}　→　同时符合 <b>${num(count)}</b> 部`
        : '可以多选，选中的标签会<b>同时满足</b>（AND）'}
    </span>
    <div class="cat-actions">
      ${n ? '<button class="text-btn" data-cat-clear="1">清空</button>' : ''}
      <button class="btn-primary" data-cat-apply="1" ${count ? '' : 'disabled'}>查看结果</button>
    </div>
  </div>`;
}

function toggleCat(force) {
  const panel = $('#cat-panel');
  const btn = $('#cat-toggle');
  if (!panel || !btn) return;
  const open = force === undefined ? panel.hidden : force;
  panel.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
  if (open) renderCatPanel();
}

function syncCatButton() {
  const cur = $('#cat-cur');
  if (!cur) return;
  const f = state.filters;
  if (!f.length) {
    cur.textContent = '';
  } else if (f.length === 1) {
    cur.textContent = ` · ${f[0]}`;
  } else {
    cur.textContent = ` · ${f[0]} 等 ${f.length} 项`;
  }
}

/* ---------- 首页 ---------- */
function homeHTML() {
  const hot = state.tags.filter((t) => t.g === '类型').slice(0, 8);
  const rec = favoriteRecommendations(12);
  const recent = state.recent.map((id) => state.byId.get(id)).filter(Boolean).slice(0, 12);
  const top = topBy(state.movies, 'm', MAX_ROWS, (m) => m.n >= 50 && m.m >= 4.0);
  const popular = topBy(state.movies, 'n', MAX_ROWS);
  const classics = topBy(state.movies, 'm', MAX_ROWS,
    (m) => m.y && m.y < 1980 && m.n >= 30);

  const recBlock = !state.favs.size
    ? (() => {
        // 还没有收藏时给一份"被低估的好片"：比高分榜冷门，避免和下面的行重复
        const gems = topBy(state.movies, 'm', MAX_ROWS,
          (m) => m.n >= 20 && m.n <= 120 && m.m >= 4.0);
        return rowHTML('被低估的好片', gems, '收藏几部之后，这里会换成你的专属推荐');
      })()
    : (state.emb
      ? rowHTML('为你推荐', rec, `基于你收藏的 ${state.favs.size} 部电影`)
      : `<section class="row"><div class="row-head"><h2>为你推荐<span class="sub">正在按你的收藏计算…</span></h2></div>
          <div class="skeleton-row">${Array.from({ length: 6 }, () =>
            `<div class="sk"><div class="sk-poster"></div><div class="sk-line"></div><div class="sk-line short"></div></div>`).join('')}</div>
        </section>`);

  return `<div class="view">
    <section class="hero">
      <h1>今天想看点什么？<em>${num(state.movies.length)}</em> 部电影等你翻</h1>
      <p>直接搜片名（中文英文都行），点开看详情，喜欢就收藏 —— 收藏得越多，下面的推荐越准。</p>
      <div class="hot">
        <span>热门类型</span>
        ${hot.map((t) => `<button class="chip-quiet" data-hot="${esc(t.n)}">${esc(t.n)}</button>`).join('')}
      </div>
    </section>

    ${recBlock}

    <section class="row">
      <div class="row-head">
        <h2>Top 100 榜单<span class="sub">贝叶斯加权评分 · 至少 ${TOP_MIN_VOTES} 人评过</span></h2>
        <button class="more" data-jump-top="1">查看完整榜单 →</button>
      </div>
      <div class="top-grid">
        ${topRanking().slice(0, 10).map(({ m }, i) => topItemHTML(m, i, false)).join('')}
      </div>
    </section>

    ${rowHTML('最近浏览', recent)}
    ${rowHTML('高分佳作', top, '评分数 ≥ 50 且均分 ≥ 4.0')}
    ${rowHTML('大家都在看', popular, '按评分人数')}
    ${rowHTML('老片重温', classics, '1980 年以前')}
  </div>`;
}

/* ---------- Top 100 榜单页 ---------- */
function topPageHTML() {
  const list = topRanking();
  return `<div class="view">
    <div class="view-bar">
      <button class="btn-back" data-home="1" title="回到首页">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
          stroke-linecap="round" stroke-linejoin="round"><path d="m14 6-6 6 6 6"/></svg>
        返回首页
      </button>
    </div>
    <div class="fav-head">
      <div>
        <h1>Top 100</h1>
        <p>贝叶斯加权评分：至少 ${TOP_MIN_VOTES} 人评过，先验 ${TOP_PRIOR} 票向全站均分收缩 ——
          票数越少越保守，避免"3 个人打 5 分"冲上榜首。评分来自 MovieLens 用户。</p>
      </div>
      <span class="pill">共 ${list.length} 部</span>
    </div>
    <div class="top-page">
      ${list.map(({ m }, i) => topItemHTML(m, i, true)).join('')}
    </div>
  </div>`;
}

/* ---------- 搜索 ---------- */
function matchScore(m, q) {
  const t = m.t.toLowerCase();
  const en = (m.en || '').toLowerCase();
  if (t === q || en === q) return 3;
  if (t.startsWith(q) || en.startsWith(q)) return 2;
  if (t.includes(q) || en.includes(q)) return 1;
  return 0;
}

/* 贝叶斯加权均分：票数少的电影往全站均分收缩，
   否则「按标签浏览」会被一堆只有 1 票的 ★5.0 冷门片刷屏 */
const GLOBAL_MEAN = 3.5;
const RATING_PRIOR = 40;

function weightedRating(m) {
  const n = m.n || 0;
  const mean = m.m || 0;
  return (n * mean + RATING_PRIOR * GLOBAL_MEAN) / (n + RATING_PRIOR);
}

function searchResults() {
  const q = state.query.trim().toLowerCase();
  let list = state.movies;

  if (state.filters.length) {
    list = list.filter((m) => {
      const tg = m.tg || [];
      return state.filters.every((f) => tg.includes(f));
    });
  }
  if (q) {
    list = list
      .map((m) => ({ m, s: matchScore(m, q) }))
      .filter((x) => x.s > 0);
  } else {
    list = list.map((m) => ({ m, s: 0 }));
  }

  const sort = state.sort;
  list.sort((a, b) => {
    if (sort === 'rating') return weightedRating(b.m) - weightedRating(a.m);
    if (sort === 'popular') return b.m.n - a.m.n;
    if (sort === 'year') return (b.m.y || 0) - (a.m.y || 0);
    return b.s - a.s || weightedRating(b.m) - weightedRating(a.m) || b.m.n - a.m.n;
  });
  return list.map((x) => x.m);
}

function searchHTML() {
  const results = searchResults();
  const genres = state.tags.filter((t) => t.g === '类型').slice(0, 10);
  const shown = results.slice(0, 60);
  const q = state.query.trim();

  return `<div class="view">
    <div class="view-bar">
      <button class="btn-back" data-home="1" title="清空搜索与筛选，回到首页">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
          stroke-linecap="round" stroke-linejoin="round"><path d="m14 6-6 6 6 6"/></svg>
        返回首页
      </button>
    </div>
    <div class="searchbar-row">
      <div class="result-line">
        ${q ? `「<b>${esc(q)}</b>」找到 <b>${num(results.length)}</b> 部` : `按标签筛选：<b>${num(results.length)}</b> 部`}
      </div>
      <div class="seg" id="sort-seg">
        ${[['relevance', '相关'], ['rating', '评分'], ['popular', '热度'], ['year', '年份']]
          .map(([k, label]) => `<button data-sort="${k}" class="${state.sort === k ? 'on' : ''}">${label}</button>`).join('')}
      </div>
    </div>

    <div class="filters">
      <span class="label">类型</span>
      ${genres.map((t) => `<button class="fchip ${state.filters.includes(t.n) ? 'on' : ''}" data-filter="${esc(t.n)}">${esc(t.n)}</button>`).join('')}
      ${state.filters.length ? `<button class="fchip" data-filter-clear="1">清除筛选</button>` : ''}
    </div>

    ${shown.length
      ? `<div class="grid">${shown.map((m) => cardHTML(m)).join('')}</div>
         ${results.length > shown.length ? `<p class="result-line" style="margin-top:22px;text-align:center">只显示前 ${shown.length} 部，输入更精确的关键词试试</p>` : ''}`
      : `<div class="empty">
           <div class="em-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
             stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></div>
           <h3>没有找到匹配的电影</h3>
           <p>试试英文原名，或者去掉类型筛选。</p>
           <button class="btn-primary" data-reset="1">重置搜索</button>
         </div>`}
  </div>`;
}

/* ---------- 收藏夹 ---------- */
function favoritesHTML() {
  const items = [...state.favs.keys()].map((id) => state.byId.get(id)).filter(Boolean);
  const sort = state.sort === 'year' ? 'year' : state.sort === 'rating' ? 'rating' : 'added';

  const sorted = items.slice().sort((a, b) => {
    if (sort === 'rating') return (b.m || 0) - (a.m || 0);
    if (sort === 'year') return (b.y || 0) - (a.y || 0);
    return (state.favs.get(b.id) || 0) - (state.favs.get(a.id) || 0);
  });

  const head = `<div class="view-bar">
      <button class="btn-back" data-home="1" title="回到首页">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
          stroke-linecap="round" stroke-linejoin="round"><path d="m14 6-6 6 6 6"/></svg>
        返回首页
      </button>
    </div>
    <div class="fav-head">
    <div>
      <h1>我的收藏</h1>
      <p>${items.length ? `共 ${num(items.length)} 部 · 存在这台设备的浏览器里` : '还没有收藏任何电影'}</p>
    </div>
    ${items.length ? `<div class="fav-tools">
      <div class="seg">
        ${[['added', '最近收藏'], ['rating', '评分'], ['year', '年份']]
          .map(([k, label]) => `<button data-favsort="${k}" class="${sort === k ? 'on' : ''}">${label}</button>`).join('')}
      </div>
      <button class="text-btn" data-clear-favs="1">清空收藏</button>
    </div>` : ''}
  </div>`;

  if (!items.length) {
    return `<div class="view">${head}
      <div class="empty">
        <div class="em-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
          stroke-linecap="round" stroke-linejoin="round"><path d="M12 4.5 14.6 10l6 .9-4.3 4.2 1 6-5.3-2.8L6.7 20l1-6L3.4 9.9 9.4 9Z"/></svg></div>
        <h3>收藏夹还是空的</h3>
        <p>在任意电影卡片上点右上角的 ☆，就会出现在这里。</p>
        <button class="btn-primary" data-goto="home">去发现电影</button>
        <p style="margin-top:14px"><button class="text-btn" data-seed-demo="1">载入示例收藏（演示用）</button></p>
      </div>
    </div>`;
  }

  const rec = favoriteRecommendations(12);

  return `<div class="view">${head}
    <div class="grid">
      ${sorted.map((m) => `
        <article class="card fav-card" data-open="${m.id}" tabindex="0">
          ${posterHTML(m, { score: true, fav: false })}
          <button class="remove" data-remove="${m.id}" title="移出收藏" aria-label="移出收藏">×</button>
          <div class="c-body">
            <div class="c-title">${esc(m.t)}</div>
            <div class="c-meta">${m.y || '—'} · ${genreText(m)}</div>
            <div class="c-rating" title="${esc(ratingTip(m))}">${ratingText(m)}</div>
            <div class="added">收藏于 ${new Date(state.favs.get(m.id) || Date.now()).toLocaleDateString('zh-CN')}</div>
          </div>
        </article>`).join('')}
    </div>
    ${rec.length ? rowHTML('根据这些收藏，你可能还喜欢', rec, '在收藏夹之外挑的，已经排除你收藏过的') : ''}
  </div>`;
}

/* ---------- 详情弹窗 ---------- */
function stars(n) {
  const v = Math.max(0, Math.min(5, Math.round(Number(n) || 0)));
  return `<span class="rev-stars"><i>${'★'.repeat(v)}</i>${'☆'.repeat(5 - v)}</span>`;
}

/* "观众怎么说"：关键词（众包标签）＋短评摘录（有则显示）＋评分分布（有则显示） */
function voiceBlock(m) {
  const rv = state.reviews[String(m.id)];
  const themes = (m.tg || []).filter((t) => state.themeSet.has(t));
  const hist = state.hist[String(m.id)];

  if (!themes.length && !rv && !hist) return '';

  const reviewList = rv && rv.c && rv.c.length
    ? `<div class="rev-head">
         <span class="rev-title">短评摘录 · ${rv.c.length} 条</span>
         <a class="rev-src" href="https://movie.douban.com/subject/${rv.id}/comments"
            target="_blank" rel="noopener noreferrer">
           ${rv.score ? `豆瓣 ${rv.score.toFixed(1)}` : '豆瓣'} · 查看全部 ↗
         </a>
       </div>
       <ul class="rev-list">
         ${rv.c.map((c) => `<li class="rev">
           <div class="rev-top">
             ${c.s ? stars(c.s) : ''}
             <span class="rev-user">${esc(c.u || '匿名')}</span>
           </div>
           <p class="rev-text">${esc(c.t)}</p>
         </li>`).join('')}
       </ul>`
    : '';

  const histHTML = hist ? (() => {
    const total = hist.reduce((a, b) => a + b, 0);
    const max = Math.max(...hist) || 1;
    const bars = hist.map((c, i) => {
      const score = ((i + 1) / 2).toFixed(1);
      return `<div class="hb" title="${score} 分：${c} 人"><i style="height:${Math.max((c / max) * 100, 3)}%"></i></div>`;
    }).join('');
    return `<div class="hist">
      <div class="hist-head">评分分布 <span>MovieLens ${num(total)} 人</span></div>
      <div class="hist-bars">${bars}</div>
      <div class="hist-axis"><span>0.5</span><span>2.5</span><span>5.0</span></div>
    </div>`;
  })() : '';

  return `<div class="m-voice">
    <h4>观众怎么说</h4>
    ${themes.length ? `<div class="voice-tags">${themes.map((t) => `<span>${esc(t)}</span>`).join('')}</div>` : ''}
    ${reviewList}
    ${histHTML}
  </div>`;
}

function openMovie(id) {
  const m = state.byId.get(id);
  if (!m) return;
  state.openMovieId = id;
  pushRecent(id);

  const on = state.favs.has(id);
  const sim = neighborsOf(id, 12)
    .filter(({ m: x }) => x && x.n >= 10)
    .slice(0, 4)
    .map(({ m: x }) => x);

  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-back" data-backdrop="1">
    <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(m.t)}">
      <button class="m-close" data-close="1" aria-label="关闭">×</button>
      <div class="m-grid">
        <div class="m-left">${posterHTML(m, { fav: false, score: false })}</div>
        <div class="m-right">
          <h2>${esc(m.t)}</h2>
          <div class="m-sub">${esc(m.en || '')}${m.y ? ` · ${m.y}` : ''}</div>
          <div class="m-score">
            <span class="big">${m.m == null ? '—' : m.m.toFixed(2)}</span>
            <span class="small">/ 5　${num(m.n)} 人评分 · MovieLens
              ${(m.n || 0) < FEW_VOTES ? '· <b style="color:var(--accent)">样本较少</b>' : ''}</span>
            ${state.reviews[String(id)] && state.reviews[String(id)].score
              ? `<span class="m-douban" title="豆瓣用户评分（10 分制）">豆瓣 ${Number(state.reviews[String(id)].score).toFixed(1)}</span>`
              : ''}
          </div>
          <div class="m-tags">${(m.tg || []).filter((t) => !state.themeSet.has(t)).map((t) => `<span>${esc(t)}</span>`).join('')}</div>
          <div class="m-actions">
            <button class="btn-primary ${on ? 'on' : ''}" data-favbtn="${m.id}">${on ? '★ 已收藏' : '☆ 收藏'}</button>
            <a class="btn-ghost" href="https://baike.baidu.com/search/word?word=${encodeURIComponent(m.t)}"
               target="_blank" rel="noopener noreferrer">百度百科
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"
                stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/></svg>
            </a>
            ${m.cn && !m.ml ? `<span class="m-note" style="margin:0;align-self:center">中文名来自${m.cn === 'HK' ? '香港' : m.cn === 'TW' ? '台湾' : m.cn}译名</span>` : ''}
          </div>
          ${m.cn ? '' : '<p class="m-note">这部片没有中文上映记录，显示的是原名。</p>'}

          ${voiceBlock(m)}
          ${sim.length ? `<div class="m-similar">
            <h4>你可能还喜欢</h4>
            <div class="sim-grid">
              ${sim.map((x) => `<div class="sim-item" data-open="${x.id}">
                ${posterHTML(x, { fav: false, score: false })}
                <div class="c-title">${esc(x.t)}</div>
                <div class="sim-rate" title="${esc(ratingTip(x))}">${ratingText(x).replace('（样本少）', '*')}</div>
              </div>`).join('')}
            </div>
          </div>` : ''}
        </div>
      </div>
    </div>
  </div>`;

  document.body.style.overflow = 'hidden';
  syncFavUI();
  // 更新地址但不新增历史记录，方便直接复制分享
  try { history.replaceState(null, '', `#/movie/${id}`); } catch { /* ignore */ }
}

function closeModal() {
  $('#modal-root').innerHTML = '';
  document.body.style.overflow = '';
  state.openMovieId = null;
  try {
    history.replaceState(null, '', state.route === 'favorites' ? '#/favorites' : '#/');
  } catch { /* ignore */ }
}

/* ---------- 事件 ---------- */
function bindGlobal() {
  // 搜索框
  const input = $('#q');
  const clearBtn = $('#q-clear');

  const onInput = debounce(() => {
    state.query = input.value;
    clearBtn.hidden = !input.value;
    if (state.route !== 'home') {
      state.route = 'home';
      location.hash = '#/';
    }
    render();
  }, 90);

  input.addEventListener('input', onInput);
  input.addEventListener('focus', () => toggleCat(false));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { input.value = ''; state.query = ''; clearBtn.hidden = true; render(); }
  });
  clearBtn.addEventListener('click', () => {
    input.value = ''; state.query = ''; clearBtn.hidden = true; input.focus(); render();
  });

  // 快捷键 /
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault(); input.focus();
    }
    if (e.key === 'Escape' && $('#modal-root').innerHTML) closeModal();
    if (e.key === 'Escape') toggleCat(false);
  });

  window.addEventListener('hashchange', route);

  // 点顶部「发现」时顺带清空搜索与筛选，避免回到首页还留着上次的条件
  $$('[data-nav="home"]').forEach((a) =>
    a.addEventListener('click', () => {
      state.query = '';
      state.filters = [];
      const qi = $('#q');
      if (qi) qi.value = '';
      const cb = $('#q-clear');
      if (cb) cb.hidden = true;
    })
  );

  // 全局点击代理
  document.addEventListener('click', (e) => {
    const t = e.target;

    // 点到下拉面板以外的地方就收起
    const panel = $('#cat-panel');
    if (panel && !panel.hidden && !t.closest('#cat-panel') && !t.closest('#cat-toggle')) {
      toggleCat(false);
    }

    if (t.closest('#cat-toggle')) {
      toggleCat();
      return;
    }

    const catChip = t.closest('[data-cat]');
    if (catChip) {
      // 多选：点一次加入，再点一次取消；面板保持打开，底部实时显示命中数
      const tag = catChip.dataset.cat;
      state.filters = state.filters.includes(tag)
        ? state.filters.filter((x) => x !== tag)
        : [...state.filters, tag];
      renderCatPanel();
      syncCatButton();
      if (state.route === 'home') render();
      return;
    }

    if (t.closest('[data-cat-clear]')) {
      state.filters = [];
      renderCatPanel();
      syncCatButton();
      if (state.route === 'home') render();
      return;
    }

    if (t.closest('[data-cat-apply]')) {
      const btn = t.closest('[data-cat-apply]');
      if (btn.hasAttribute('disabled')) return;
      toggleCat(false);
      state.query = '';
      const qi = $('#q');
      if (qi) qi.value = '';
      if (state.route !== 'home') {
        location.hash = '#/';
      } else {
        render();
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    const favBtn = t.closest('[data-fav],[data-favbtn]');
    if (favBtn) {
      e.stopPropagation();
      const id = Number(favBtn.dataset.fav || favBtn.dataset.favbtn);
      toggleFav(id);
      if (state.route === 'favorites') render();
      return;
    }

    const removeBtn = t.closest('[data-remove]');
    if (removeBtn) {
      e.stopPropagation();
      toggleFav(Number(removeBtn.dataset.remove));
      render();
      return;
    }

    const filterBtn = t.closest('[data-filter]');
    if (filterBtn) {
      const f = filterBtn.dataset.filter;
      state.filters = state.filters.includes(f)
        ? state.filters.filter((x) => x !== f)
        : [...state.filters, f];
      render();
      return;
    }
    if (t.closest('[data-filter-clear]')) { state.filters = []; render(); return; }

    const sortBtn = t.closest('[data-sort]');
    if (sortBtn) { state.sort = sortBtn.dataset.sort; render(); return; }

    const favSort = t.closest('[data-favsort]');
    if (favSort) { state.sort = favSort.dataset.favsort; render(); return; }

    const hot = t.closest('[data-hot]');
    if (hot) {
      state.filters = [hot.dataset.hot];
      state.query = '';
      $('#q').value = '';
      render();
      return;
    }

    if (t.closest('[data-clear-favs]')) {
      if (confirm('确定清空全部收藏吗？此操作不可撤销。')) {
        state.favs.clear(); saveFavs(); render(); toast('收藏夹已清空');
      }
      return;
    }

    if (t.closest('[data-home]')) {
      state.query = '';
      state.filters = [];
      const qi = $('#q');
      if (qi) qi.value = '';
      const cb = $('#q-clear');
      if (cb) cb.hidden = true;
      toggleCat(false);
      if (state.route !== 'home') {
        location.hash = '#/';
      } else {
        render();
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    if (t.closest('[data-jump-top]')) { location.hash = '#/top'; return; }

    if (t.closest('[data-goto]')) { location.hash = '#/'; return; }
    if (t.closest('[data-seed-demo]')) { location.hash = '#/favorites?seed=demo'; return; }
    if (t.closest('[data-reset]')) {
      state.query = ''; state.filters = []; $('#q').value = '';
      $('#q-clear').hidden = true; render(); return;
    }

    const jump = t.closest('[data-jump]');
    if (jump) {
      state.filters = [jump.dataset.jump];
      render();
      return;
    }

    // 先处理卡片/相似项，再处理关闭：相似项在弹窗内部，不能被 backdrop 抢走
    const open = t.closest('[data-open]');
    if (open) {
      openMovie(Number(open.dataset.open));
      return;
    }

    if (t.closest('[data-close]')) { closeModal(); return; }
    if (t.matches?.('[data-backdrop]')) closeModal();
  });

  // 卡片键盘可达
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const card = document.activeElement?.closest?.('[data-open]');
      if (card) openMovie(Number(card.dataset.open));
    }
  });
}

document.addEventListener('DOMContentLoaded', boot);
