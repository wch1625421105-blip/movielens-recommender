/* ==========================================================================
   MovieLens 电影推荐系统 — 前端
   纯静态：逻辑只有"读 JSON + 渲染"，模型训练全部在离线流水线里完成。
   ========================================================================== */

'use strict';

const MODEL_ORDER = ['GlobalMean', 'BiasBaseline', 'ItemCF', 'MF-SGD', 'ContentBased'];
const MODEL_COLOR = {
  GlobalMean: '#b9c6ce',
  BiasBaseline: '#9db39a',
  ItemCF: '#7d9fb5',
  'MF-SGD': '#c8a97e',
  ContentBased: '#9a8ca8',
};
const MODEL_DESC = {
  GlobalMean: '全局均值',
  BiasBaseline: '偏置基线',
  ItemCF: '物品协同过滤',
  'MF-SGD': '矩阵分解',
  ContentBased: '内容（类型）基线',
};

const state = {
  meta: null,
  users: [],
  movies: [],
  recs: null,
  similar: null,
  tags: [],
  emb: null,
  userById: new Map(),
  movieById: new Map(),
  demoUserId: 376,
  demoMode: 'user',
  selected: [],
  cfMode: 'cf',
  metric: 'rmse',
  selectedTags: [],
  tagSort: 'model',
  tagQuery: '',
  titleQuery: '',
  tagLimit: 24,
  embUserIdx: new Map(),
  embItemIdx: new Map(),
  embCache: null,
};

/* ---------- 小工具 ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const num = (n, d = 0) =>
  Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

const pct = (n, d = 1) => (Number(n) * 100).toFixed(d) + '%';

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

/* ---------- 数据加载 ---------- */
async function fetchJSON(path) {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
  return res.json();
}

async function boot() {
  try {
    const [meta, users, movies, recs, similar, tags, emb] = await Promise.all([
      fetchJSON('data/meta.json'),
      fetchJSON('data/users.json'),
      fetchJSON('data/movies.json'),
      fetchJSON('data/recs.json'),
      fetchJSON('data/similar.json'),
      fetchJSON('data/tags.json').catch(() => []),
      fetchJSON('data/emb.json').catch(() => null),
    ]);
    Object.assign(state, { meta, users, movies, recs, similar, tags, emb });
    state.userById = new Map(users.map((u) => [u.id, u]));
    state.movieById = new Map(movies.map((m) => [m.id, m]));
    if (!state.userById.has(376)) state.demoUserId = users[0].id;
    state.selected = defaultSelection();
    if (emb) initEmbeddings(emb);
    window.addEventListener('hashchange', route);
    route();
  } catch (err) {
    $('#view').innerHTML = `
      <div class="card card-pad" style="max-width:640px;margin:60px auto">
        <h3 style="margin-bottom:8px">数据没有加载出来</h3>
        <p style="font-size:13.4px;color:var(--ink-2);line-height:1.8">
          页面需要以 HTTP 方式打开（浏览器禁止 <code>file://</code> 读取 JSON）。
          在项目根目录运行下面任意一条命令，然后访问 <b>http://127.0.0.1:8000/</b>：
        </p>
        <pre class="code">python serve.py
<span class="c"># 或者</span>
python -m http.server 8000 --directory web</pre>
        <p style="font-size:12px;color:var(--muted);margin-top:10px">错误信息：${esc(err.message)}</p>
      </div>`;
  }
}

function defaultSelection() {
  const pool = new Set(state.similar.pool.map(String));
  const wanted = ['Toy Story (1995)', 'Matrix, The (1999)', 'Pulp Fiction (1994)'];
  const picked = [];
  for (const w of wanted) {
    const m = state.movies.find((x) => (x.en || x.t) + (x.y ? ` (${x.y})` : '') === w);
    if (m && pool.has(String(m.id))) picked.push(m.id);
  }
  return picked.slice(0, 3);
}

/* ---------- 外部链接 ---------- */
function baikeUrl(m) {
  // 有中文名就搜中文名，没有就用英文原名兜底；百度百科会 302 跳到对应词条
  const name = (m.t || m.en || '').trim();
  return 'https://baike.baidu.com/search/word?word=' + encodeURIComponent(name);
}

function baikeLink(m, text, cls) {
  return `<a class="${cls || ''}" href="${baikeUrl(m)}" target="_blank" rel="noopener noreferrer"
    title="在百度百科查看《${esc(m.t)}》">${text}
    <svg class="ext" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
      stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4 10 14"/>
      <path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/></svg></a>`;
}

/* ---------- 浏览器端的矩阵分解打分 ---------- */
function initEmbeddings(emb) {
  const decode = (b64) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Int16Array(bytes.buffer);
  };
  state.embCache = { P: decode(emb.P), Q: decode(emb.Q), K: emb.k };
  emb.users.forEach((u, i) => state.embUserIdx.set(u, i));
  emb.items.forEach((m, i) => state.embItemIdx.set(m, i));
}

function mfScore(uid, mid) {
  const emb = state.emb;
  const cache = state.embCache;
  if (!emb || !cache) return null;
  const ui = state.embUserIdx.get(uid);
  const ii = state.embItemIdx.get(mid);
  if (ui === undefined || ii === undefined) return null;
  const K = cache.K;
  const po = ui * K;
  const qo = ii * K;
  let dot = 0;
  for (let j = 0; j < K; j++) dot += cache.P[po + j] * cache.Q[qo + j];
  return emb.mu + emb.bu[ui] + emb.bi[ii] + dot * emb.ps[ui] * emb.qs[ii];
}

/* ---------- 路由 ---------- */
const ROUTES = { home: renderHome, demo: renderDemo, tags: renderTags, models: renderModels, data: renderData, method: renderMethod };

function route() {
  const raw = (location.hash || '#/').replace(/^#\/?/, '');
  const [key, query] = raw.split('?');
  const page = key || 'home';
  // 支持用链接直接打开一组标签或一次搜索，例如 #/tags?t=爱情,动作 或 #/tags?q=肖申克
  if (page === 'tags' && query) {
    const params = new URLSearchParams(query);
    const preset = params.get('t');
    if (preset) state.selectedTags = preset.split(',').map((s) => s.trim()).filter(Boolean);
    const q = params.get('q');
    if (q !== null) state.titleQuery = q;
  }
  const fn = ROUTES[page] || renderHome;
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === page));
  $('#view').innerHTML = '';
  fn($('#view'));
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function shell(inner) {
  return `<div class="view">${inner}
    <div class="foot">
      <span>数据挖掘课程小组项目 · MovieLens ml-latest-small</span>
      <span>指标由 results/ 下的流水线产出，页面只做展示</span>
    </div>
  </div>`;
}

/* ---------- 通用片段 ---------- */
function statCard(k, v, unit, note) {
  return `<div class="stat">
    <div class="k">${esc(k)}</div>
    <div class="v">${v}${unit ? `<small>${esc(unit)}</small>` : ''}</div>
    ${note ? `<div class="n">${esc(note)}</div>` : ''}
  </div>`;
}

/* ==========================================================================
   1. 概览
   ========================================================================== */
function renderHome(root) {
  const { meta } = state;
  const d = meta.dataset;
  const best = meta.rating_metrics.find((r) => r.rmse === Math.min(...meta.rating_metrics.map((x) => x.rmse)));
  const rank10 = meta.ranking_metrics.filter((r) => r.k === 10)
    .sort((a, b) => b.hr - a.hr);
  const demoName = meta.demo_model;
  const demoRank = rank10.find((r) => r.model === demoName);
  const demoRmse = meta.rating_metrics.find((r) => r.model === demoName);
  const top = (state.recs[String(state.demoUserId)] || []).slice(0, 4);

  const preview = top.map((r, i) => {
    const m = state.movieById.get(r.m) || { t: String(r.m), en: '', cn: null };
    return `<div class="preview-row">
      <span class="idx">${i + 1}</span>
      <span class="t" title="${esc(m.t)}">${baikeLink(m, esc(m.t || r.m), 'name')}</span>
      <span class="s">${r.s.toFixed(2)}</span>
    </div>`;
  }).join('');

  root.innerHTML = shell(`
    <section class="hero">
      <div>
        <div class="eyebrow">数据挖掘课程 · 小组项目</div>
        <h1>用十万条评分，<br>做一个<em>真的会推荐电影</em>的网站</h1>
        <p class="hero-sub">
          从 MovieLens 的 100,836 条评分出发，比较偏置基线、物品协同过滤与矩阵分解三条技术路线；
          在「分数准不准」和「该看的有没有排到前面」两个口径上分别评估。
          片名已换成中文（3,036 部大陆上映译名），并支持用标签同时筛选与推荐。
        </p>
        <div class="hero-actions">
          <a class="btn primary" href="#/demo">打开推荐演示 →</a>
          <a class="btn" href="#/models">看模型对比</a>
        </div>
      </div>
      <div class="hero-panel">
        <div class="preview">
          <div class="preview-head">
            <b>实时预览 · 用户 ${state.demoUserId}</b>
            <span class="pill primary">${esc(demoName)}</span>
          </div>
          <div class="preview-body">${preview || '<div class="empty-state">暂无推荐</div>'}</div>
        </div>
      </div>
    </section>

    <div class="grid g4" style="margin-bottom:26px">
      ${statCard('评分总数', num(d.n_ratings), '条', `平均分 ${d.rating_mean.toFixed(2)}`)}
      ${statCard('用户 / 电影', `${num(d.n_users)}<small style="font-size:13px;color:var(--faint)"> / </small>${num(d.n_catalog)}`, '', '每人中位 70 条评分')}
      ${statCard('评分矩阵稠密度', d.sparsity_pct.toFixed(2), '%', '9,724 × 610 的矩阵只有这么多格子非空')}
      ${statCard(`演示模型 HR@10`, demoRank ? pct(demoRank.hr) : '—', '', `${demoName} · RMSE ${demoRmse ? demoRmse.rmse : best.rmse}`)}
    </div>

    <div class="section-head">
      <div>
        <h2>一条流水线，三种模型</h2>
        <p>重计算离线、交互在线：训练与评估跑在 <code>run_all.py</code> 里，网站只读结果 JSON，因此断网也能演示。</p>
      </div>
    </div>
    <div class="flow">
      <div class="flow-step"><div class="n">01</div><b>数据体检</b><span>长尾、稀疏、会话时长逐项检查</span></div>
      <div class="flow-step"><div class="n">02</div><b>两份划分</b><span>按用户时间留出 + 留一法</span></div>
      <div class="flow-step"><div class="n">03</div><b>偏置基线</b><span>谁严格 / 片子本身好不好</span></div>
      <div class="flow-step"><div class="n">04</div><b>协同过滤与分解</b><span>邻域相似度 vs 隐因子</span></div>
      <div class="flow-step"><div class="n">05</div><b>双口径评估</b><span>RMSE 与 HR@K / NDCG@K</span></div>
      <div class="flow-step"><div class="n">06</div><b>封装成网站</b><span>静态 JSON + 即时推荐</span></div>
    </div>

    <div class="section-head" style="margin-top:34px">
      <div>
        <h2>三个值得说的结论</h2>
        <p>都来自本次实验的真实数字，不是教科书上的泛泛之谈。</p>
      </div>
    </div>
    <div class="findings">
      <div class="finding accent">
        <div class="ic">${icon('alert')}</div>
        <div>
          <b>RMSE 最低的模型，排序反而最差</b>
          <p>内容基线 RMSE ${state.meta.rating_metrics.find(r => r.model === 'ContentBased').rmse} 是最低的，
          但它的 HR@10 只有 ${pct(rank10.find(r => r.model === 'ContentBased').hr)}；
          矩阵分解 RMSE ${state.meta.rating_metrics.find(r => r.model === 'MF-SGD').rmse} 略差，HR@10 却最高
          （${pct(demoRank.hr)}）。分数准 ≠ 排序对，两个口径必须同时看。</p>
        </div>
      </div>
      <div class="finding">
        <div class="ic">${icon('activity')}</div>
        <div>
          <b>同样 RMSE，排序能力差 16 个百分点</b>
          <p>只把矩阵分解的偏置项从「SGD 里学」换成「ALS 拟合并冻结」，RMSE 从
          ${state.meta.ablation[0].rmse} 变到 ${state.meta.ablation[1].rmse}（几乎没变），
          HR@10 却从 ${pct(state.meta.ablation[0]['hr@10'])} 跳到 ${pct(state.meta.ablation[1]['hr@10'])}。
          原因是 ALS 的偏置带有「按评分数收缩」，SGD 没有。</p>
        </div>
      </div>
      <div class="finding green">
        <div class="ic">${icon('database')}</div>
        <div>
          <b>一半以上的电影只被评过不到 5 次</b>
          <p>物品评分数的中位数是 ${d.ratings_per_item_median} 条，${num(d.items_with_le5)} 部电影评分数 ≤ 5。
          这决定了任何协同过滤在这份数据上都有天花板：冷门电影没有足够邻居，推荐只能退回热度与偏置。</p>
        </div>
      </div>
    </div>

    <div class="grid g4" style="margin-top:26px">
      <a class="card card-pad" href="#/tags" style="text-decoration:none;color:inherit">
        <div class="eyebrow">标签</div>
        <b style="display:block;font-size:14px;margin-top:6px">多选标签，同时满足</b>
        <p class="hint" style="margin-top:5px">72 个中文标签，「爱情 + 动作」只剩 93 部，再按你的口味排。</p>
      </a>
      <a class="card card-pad" href="#/demo" style="text-decoration:none;color:inherit">
        <div class="eyebrow">演示</div>
        <b style="display:block;font-size:14px;margin-top:6px">换个用户看差别</b>
        <p class="hint" style="margin-top:5px">610 位用户的观影史与 Top-12，以及新用户现场挑片。</p>
      </a>
      <a class="card card-pad" href="#/models" style="text-decoration:none;color:inherit">
        <div class="eyebrow">评估</div>
        <b style="display:block;font-size:14px;margin-top:6px">两套口径 · 五个模型</b>
        <p class="hint" style="margin-top:5px">RMSE 与 HR@K 同时报，外加覆盖率、流行度与多样性。</p>
      </a>
      <a class="card card-pad" href="#/method" style="text-decoration:none;color:inherit">
        <div class="eyebrow">方法</div>
        <b style="display:block;font-size:14px;margin-top:6px">公式、纪律与局限</b>
        <p class="hint" style="margin-top:5px">三个模型的完整公式、防泄漏条框、哪些结论不能外推。</p>
      </a>
    </div>
  `);
}

function icon(name) {
  const p = {
    alert: '<path d="M12 3 2.8 19h18.4L12 3Z"/><path d="M12 9v5M12 17h.01"/>',
    activity: '<path d="M3 12h4l2.5-7 4 14L16 12h5"/>',
    database: '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    star: '<path d="M12 3.5 14.6 9l6 .9-4.3 4.2 1 6-5.3-2.8L6.7 20l1-6L3.4 9.9 9.4 9Z"/>',
  }[name] || '';
  return `<svg viewBox="0 0 24 24" fill="none" stroke="#6f93a8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
}

/* ==========================================================================
   2. 推荐演示
   ========================================================================== */
function renderDemo(root) {
  root.innerHTML = shell(`
    <div class="section-head">
      <div>
        <h2>推荐演示</h2>
        <p>两种用法：选一个已有用户看他被推荐了什么；或者只挑几部你喜欢的电影，让网站现场算。</p>
      </div>
      <div class="segmented" id="demo-mode">
        <button data-mode="user" class="${state.demoMode === 'user' ? 'active' : ''}">已有用户</button>
        <button data-mode="new" class="${state.demoMode === 'new' ? 'active' : ''}">新用户冷启动</button>
      </div>
    </div>
    <div id="demo-body"></div>
  `);

  $$('#demo-mode button').forEach((b) =>
    b.addEventListener('click', () => {
      state.demoMode = b.dataset.mode;
      $$('#demo-mode button').forEach((x) => x.classList.toggle('active', x === b));
      renderDemoBody();
    })
  );
  renderDemoBody();
}

function renderDemoBody() {
  const body = $('#demo-body');
  if (!body) return;
  state.demoMode === 'user' ? renderUserMode(body) : renderColdMode(body);
}

/* ---------- 2a. 已有用户 ---------- */
function renderUserMode(body) {
  const u = state.userById.get(state.demoUserId);
  const recs = state.recs[String(state.demoUserId)] || [];

  body.innerHTML = `
    <div class="demo-grid">
      <div>
        <div class="card card-pad">
          <div class="field">
            ${icon('search')}
            <input id="user-search" placeholder="搜索用户 ID，例如 376" autocomplete="off">
            <div id="user-drop" class="dropdown" hidden></div>
          </div>

          <div class="profile-head" style="margin-top:16px">
            <div class="avatar">${u.id}</div>
            <div>
              <b>用户 ${u.id}</b>
              <span>${u.n} 条评分 · 平均 ${u.mean.toFixed(2)} 分</span>
            </div>
          </div>

          <div class="chips" style="margin-top:12px">
            ${u.top_genres.map((g) => `<span class="pill">${esc(g)}</span>`).join('')}
          </div>

          <div class="mini-stats">
            <div><div class="k">评分数</div><div class="v">${u.n}</div></div>
            <div><div class="k">平均分</div><div class="v">${u.mean.toFixed(2)}</div></div>
            <div><div class="k">Top-1 预测</div><div class="v">${recs[0] ? recs[0].s.toFixed(2) : '—'}</div></div>
          </div>

          <div style="margin-top:16px;display:flex;justify-content:space-between;align-items:center">
            <b style="font-size:12.5px">最近评分</b>
            <button class="btn ghost" id="random-user" style="font-size:12px;padding:4px 8px">换一个</button>
          </div>
          <div class="history">
            ${u.history.map((h) => `
              <div class="history-row">
                <div class="t" title="${esc(h.t)}">${esc(h.t)}<i>${h.y || ''}</i></div>
                <div class="bar-5"><i style="width:${(h.r / 5) * 100}%"></i></div>
                <div class="r">${h.r.toFixed(1)}</div>
              </div>`).join('')}
          </div>
        </div>

        <div class="card card-pad" style="margin-top:14px">
          <b style="font-size:12.5px">这份推荐是怎么来的</b>
          <p class="hint" style="margin-top:7px">
            推荐分由 <b>${esc(state.meta.demo_model)}</b> 给出，已排除该用户评过的全部 ${u.n} 部电影；
            最后做了「同类型降权」的多样性重排，所以你看到的次序与预测分不是严格单调的。
          </p>
        </div>
      </div>

      <div>
        <div class="section-head" style="margin-bottom:12px">
          <div>
            <h3 style="font-size:15px">Top ${recs.length} 推荐</h3>
            <p>按预测分降序，已做多样性重排</p>
          </div>
          <span class="pill accent">${esc(state.meta.demo_model)}</span>
        </div>
        <div class="rec-list">
          ${recs.length ? recs.map((r, i) => recCard(r, i)).join('') : '<div class="empty-state">暂无推荐</div>'}
        </div>
      </div>
    </div>

    <div class="card card-pad" style="margin-top:18px">
      <div class="grid g3" style="gap:20px">
        <div>
          <b style="font-size:12.5px">推荐分为什么都这么高？</b>
          <p class="hint" style="margin-top:4px">
            列表是从 9,700 多部候选里挑出预测分最高的 12 部，所以分数自然挤在 4.3 以上。
            要看模型是不是真的懂这位用户，应该看排序前几位对不对，而不是看绝对分数。
          </p>
        </div>
        <div>
          <b style="font-size:12.5px">推荐理由怎么来的？</b>
          <p class="hint" style="margin-top:4px">
            优先用 Item-CF 的相似度（「因为你喜欢 X」）；每部片只存 100 个邻居，表里找不到时退回
            「与 X 类型相近」。两种理由都要求你对 X 打过 4 分以上，且只作解释，不参与打分。
          </p>
        </div>
        <div>
          <b style="font-size:12.5px">换个用户看看差别</b>
          <p class="hint" style="margin-top:4px">
            只有 20 条评分的用户，推荐会明显退化成热门片清单；活跃用户的推荐更贴口味。
            这正是数据稀疏度带来的差异，也是本项目第 7 节冷启动分析要说明的事。
          </p>
        </div>
      </div>
    </div>
  `;

  const input = $('#user-search');
  const drop = $('#user-drop');

  const showDrop = (q) => {
    const term = q.trim().toLowerCase();
    let list = state.users;
    if (term) {
      list = state.users.filter(
        (x) => String(x.id).includes(term) || (x.top_genres || []).join(' ').toLowerCase().includes(term)
      );
    }
    list = list.slice(0, 8);
    drop.hidden = false;
    drop.innerHTML = list.length
      ? list.map((x) => `<button data-uid="${x.id}">
          <span>用户 ${x.id}</span>
          <span class="meta">${x.n} 条 · 均分 ${x.mean.toFixed(2)}</span>
        </button>`).join('')
      : '<div class="empty">没有匹配的用户</div>';
  };

  input.addEventListener('focus', () => showDrop(input.value));
  input.addEventListener('input', () => showDrop(input.value));
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') drop.hidden = true; });
  document.addEventListener('click', (e) => {
    if (!drop.contains(e.target) && e.target !== input) drop.hidden = true;
  });
  drop.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-uid]');
    if (!btn) return;
    state.demoUserId = Number(btn.dataset.uid);
    drop.hidden = true;
    renderDemoBody();
  });
  $('#random-user').addEventListener('click', () => {
    const pool = state.users.filter((x) => x.id !== state.demoUserId);
    state.demoUserId = pool[Math.floor(Math.random() * pool.length)].id;
    renderDemoBody();
  });
}

function recCard(r, i) {
  const m = state.movieById.get(r.m) || { t: String(r.m), en: '', tg: [], y: null };
  const width = clamp(((r.s - 0.5) / 4.5) * 100, 4, 100);
  const badge = m.cn
    ? `<span class="badge ${m.ml ? 'ml' : 'gt'}">${m.ml ? '大陆译名' : (m.cn === 'HK' ? '港译' : m.cn === 'TW' ? '台译' : m.cn + '译名')}</span>`
    : '';
  return `<div class="rec">
    <div class="rank">${i + 1}</div>
    <div>
      <div class="title">${baikeLink(m, esc(m.t), 'name')} ${badge}</div>
      <div class="sub">${esc(m.en || '')}${m.y ? ` · ${m.y}` : ''}</div>
      <div class="genres">${(m.tg || []).slice(0, 3).map((g) => `<span>${esc(g)}</span>`).join('')}</div>
      <div class="score-line">
        <div class="bar"><i style="width:${width}%"></i></div>
        <b>${r.s.toFixed(2)}</b>
      </div>
      ${r.why
        ? `<div class="why">${r.kind === 'genre'
            ? `与 <em>${esc(r.why)}</em> 类型相近`
            : `因为你喜欢 <em>${esc(r.why)}</em>`}</div>`
        : ''}
    </div>
  </div>`;
}

/* ---------- 2b. 新用户冷启动 ---------- */
function renderColdMode(body) {
  body.innerHTML = `
    <div class="demo-grid">
      <div>
        <div class="card card-pad">
          <b style="font-size:13px">挑几部你看过的电影</b>
          <p class="hint" style="margin-top:4px">候选池限定为「至少 30 人评过」的 ${num(state.similar.pool.length)} 部电影，保证相似度可靠。</p>
          <div class="field" style="margin-top:12px">
            ${icon('search')}
            <input id="movie-search" placeholder="输入片名，例如 Matrix" autocomplete="off">
            <div id="movie-drop" class="dropdown" hidden></div>
          </div>
          <div class="chips" id="selected-chips"></div>

          <div style="margin-top:16px">
            <div style="font-size:11.5px;color:var(--muted);margin-bottom:6px">相似度来源</div>
            <div class="segmented" id="cf-mode" style="width:100%">
              <button data-cf="cf" class="${state.cfMode === 'cf' ? 'active' : ''}">协同过滤</button>
              <button data-cf="content" class="${state.cfMode === 'content' ? 'active' : ''}">类型相似</button>
            </div>
          </div>

          <button class="btn primary" id="gen" style="width:100%;margin-top:14px">生成推荐</button>
          <p class="hint" style="margin-top:9px">计算在你的浏览器里完成：读取「电影—邻居」表，按相似度加权求和，再按类型做一次多样性重排。</p>
        </div>
      </div>

      <div>
        <div class="section-head" style="margin-bottom:12px">
          <div><h3 style="font-size:15px">推荐结果</h3><p id="cold-note">选好电影后点「生成推荐」</p></div>
        </div>
        <div id="cold-result"><div class="card empty-state">这里会列出推荐结果</div></div>
      </div>
    </div>
  `;

  const chips = $('#selected-chips');
  const drawChips = () => {
    chips.innerHTML = state.selected.length
      ? state.selected.map((id) => {
          const m = state.movieById.get(id) || {};
          return `<span class="chip">${esc(m.t || id)}<button data-del="${id}" aria-label="移除">×</button></span>`;
        }).join('')
      : '<span class="hint">还没有选择电影</span>';
  };
  drawChips();

  chips.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-del]');
    if (!b) return;
    state.selected = state.selected.filter((x) => x !== Number(b.dataset.del));
    drawChips();
  });

  const input = $('#movie-search');
  const drop = $('#movie-drop');
  const poolSet = new Set(state.similar.pool);
  const poolMovies = state.movies.filter((m) => poolSet.has(m.id));

  const showDrop = (q) => {
    const term = q.trim().toLowerCase();
    let list = poolMovies;
    if (term) {
      list = poolMovies.filter((m) =>
        `${m.t} ${m.en || ''}`.toLowerCase().includes(term)
      );
    }
    // 没输入时按热度给出最热门的几部，避免空列表
    list = list.sort((a, b) => b.n - a.n).slice(0, 8);
    drop.hidden = false;
    drop.innerHTML = list.length
      ? list.map((m) => `<button data-mid="${m.id}">
          <span>${esc(m.t)} <span style="color:var(--faint)">${m.y || ''}</span></span>
          <span class="meta">${m.n} 人评 · ${m.m || '—'}</span>
        </button>`).join('')
      : '<div class="empty">没有匹配的电影</div>';
  };

  input.addEventListener('focus', () => showDrop(input.value));
  input.addEventListener('input', () => showDrop(input.value));
  document.addEventListener('click', (e) => {
    if (!drop.contains(e.target) && e.target !== input) drop.hidden = true;
  });
  drop.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mid]');
    if (!b) return;
    const id = Number(b.dataset.mid);
    if (!state.selected.includes(id)) state.selected.push(id);
    drawChips();
    drop.hidden = true;
    input.value = '';
  });

  $$('#cf-mode button').forEach((b) =>
    b.addEventListener('click', () => {
      state.cfMode = b.dataset.cf;
      $$('#cf-mode button').forEach((x) => x.classList.toggle('active', x === b));
    })
  );

  $('#gen').addEventListener('click', () => {
    const out = $('#cold-result');
    if (!state.selected.length) {
      out.innerHTML = '<div class="card empty-state">先选至少一部电影</div>';
      return;
    }
    const items = coldStartRecommend(state.selected, state.cfMode, 12);
    $('#cold-note').textContent =
      `基于 ${state.selected.length} 部电影 · ${state.cfMode === 'cf' ? '协同过滤相似度' : '类型 Jaccard 相似度'}`;
    out.innerHTML = `<div class="rec-list">${items.map((r, i) =>
      recCard({ m: r.id, s: r.score, why: r.why }, i)).join('')}</div>`;
  });
}

function coldStartRecommend(selected, mode, n = 12) {
  const table = mode === 'cf' ? state.similar.cf : state.similar.content;
  const acc = new Map();
  const seen = new Set(selected);
  const contributors = new Map();

  for (const sid of selected) {
    for (const [nid, sim] of table[String(sid)] || []) {
      if (seen.has(nid) || sim <= 0) continue;
      acc.set(nid, (acc.get(nid) || 0) + sim);
      const list = contributors.get(nid) || [];
      list.push([sid, sim]);
      contributors.set(nid, list);
    }
  }

  // 归一化到 0–1，再映射成 0.5–5.0 的"预测分"
  let out = [...acc.entries()].map(([id, s]) => {
    const list = contributors.get(id).sort((a, b) => b[1] - a[1]);
    return {
      id,
      score: 3.0 + 2.0 * clamp(s / (list[0][1] * 2.2), 0, 1),
      why: (state.movieById.get(list[0][0]) || {}).t || '',
      sim: s,
    };
  });
  out.sort((a, b) => b.score - a.score);

  // 多样性重排：同主类型已入选则降权
  const primary = (id) => ((state.movieById.get(id) || {}).g || [])[0] || '';
  const used = {};
  const picked = [];
  const pool = out.slice(0, 48);
  while (pool.length && picked.length < n) {
    let bestI = 0, bestV = -Infinity;
    pool.forEach((c, i) => {
      const v = c.score - 0.13 * (used[primary(c.id)] || 0);
      if (v > bestV) { bestV = v; bestI = i; }
    });
    const [c] = pool.splice(bestI, 1);
    picked.push(c);
    used[primary(c.id)] = (used[primary(c.id)] || 0) + 1;
  }
  return picked;
}

/* ==========================================================================
   2.5 标签推荐
   ========================================================================== */
const TAG_GROUPS = ['类型', '年代', '口碑', '热度', '主题'];

function renderTags(root) {
  root.innerHTML = shell(`
    <div class="section-head">
      <div>
        <h2>标签推荐</h2>
        <p>多选标签是 <b>AND</b> 语义：同时勾选「爱情」和「动作」，只留下两者都具备的电影，再按你的口味排序。</p>
      </div>
      <div class="segmented" id="tag-sort">
        <button data-sort="model">按我的口味</button>
        <button data-sort="rating">按评分</button>
        <button data-sort="hot">按热度</button>
      </div>
    </div>

    <div class="tag-layout">
      <div class="card card-pad" id="tag-panel"></div>
      <div class="tag-main">
        <div class="search-row">
          <div class="field">
            ${icon('search')}
            <input id="title-search" placeholder="搜索片名（中文或英文），例如 肖申克 / Matrix" autocomplete="off" value="${esc(state.titleQuery)}">
          </div>
          <span class="search-hint">点片名可跳转百度百科</span>
        </div>
        <div id="tag-results"></div>
      </div>
    </div>
  `);

  const search = $('#title-search');
  search.addEventListener('input', () => {
    state.titleQuery = search.value;
    state.tagLimit = 24;
    drawTagResults();
  });

  $$('#tag-sort button').forEach((b) =>
    b.addEventListener('click', () => {
      state.tagSort = b.dataset.sort;
      state.tagLimit = 24;
      $$('#tag-sort button').forEach((x) => x.classList.toggle('active', x === b));
      drawTagResults();
    })
  );
  $$('#tag-sort button').forEach((b) =>
    b.classList.toggle('active', b.dataset.sort === state.tagSort)
  );

  drawTagPanel();
  drawTagResults();
}

function drawTagPanel() {
  const panel = $('#tag-panel');
  if (!panel) return;

  panel.innerHTML = `
    <div class="field">
      ${icon('search')}
      <input id="tag-search" placeholder="搜索标签，如 恋爱 / 科幻" autocomplete="off" value="${esc(state.tagQuery)}">
    </div>
    <div class="tagnote" id="tag-count"></div>
    <div class="chips" id="tag-selected"></div>
    <div id="tag-groups"></div>
  `;

  const search = $('#tag-search');
  search.addEventListener('input', () => {
    state.tagQuery = search.value;
    drawTagGroups();
  });

  $('#tag-selected').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-del]');
    if (!b) return;
    state.selectedTags = state.selectedTags.filter((t) => t !== b.dataset.del);
    state.tagLimit = 24;
    drawTagPanel();
    drawTagResults();
  });

  $('#tag-groups').addEventListener('click', (e) => {
    const b = e.target.closest('button.tag-chip');
    if (!b) return;
    const t = b.dataset.tag;
    state.selectedTags = state.selectedTags.includes(t)
      ? state.selectedTags.filter((x) => x !== t)
      : [...state.selectedTags, t];
    state.tagLimit = 24;
    drawTagPanel();
    drawTagResults();
  });

  drawTagGroups();
  drawTagSelected();
}

function matchTag(tag, q) {
  if (!q) return true;
  const term = q.trim().toLowerCase();
  if (tag.n.toLowerCase().includes(term)) return true;
  return (tag.a || []).some((x) => x.toLowerCase().includes(term));
}

function drawTagGroups() {
  const box = $('#tag-groups');
  if (!box) return;
  const q = state.tagQuery;
  const groups = TAG_GROUPS.map((g) => ({
    g,
    items: state.tags.filter((t) => t.g === g && matchTag(t, q)),
  })).filter((x) => x.items.length);

  if (!groups.length) {
    box.innerHTML = `<div class="hint" style="padding:14px 2px">没有匹配的标签</div>`;
    return;
  }

  box.innerHTML = groups.map(({ g, items }) => `
    <div class="tag-group">
      <div class="tag-group-title">${g}<span>${items.length}</span></div>
      <div class="tag-wall">
        ${items.map((t) => `
          <button class="tag-chip ${state.selectedTags.includes(t.n) ? 'on' : ''}" data-tag="${esc(t.n)}">
            ${esc(t.n)}<i>${t.c}</i>
          </button>`).join('')}
      </div>
    </div>`).join('');
}

function drawTagSelected() {
  const box = $('#tag-selected');
  const note = $('#tag-count');
  if (!box || !note) return;

  if (!state.selectedTags.length) {
    box.innerHTML = `<span class="hint">还没有选标签 —— 点下面的标签开始筛选</span>`;
    note.textContent = `全部 ${num(state.movies.length)} 部电影·选两个标签试试 AND 的效果`;
    return;
  }

  box.innerHTML = state.selectedTags
    .map((t) => `<span class="chip">${esc(t)}<button data-del="${esc(t)}" aria-label="移除">×</button></span>`)
    .join('');

  const n = countWith(state.selectedTags);
  note.innerHTML = `同时符合 <b>${state.selectedTags.map(esc).join(' + ')}</b>：<b>${num(n)}</b> 部`;
}

function countWith(tagsToUse, dataset) {
  const data = dataset || state.movies;
  return data.filter((m) => {
    const tg = m.tg || [];
    for (const t of tagsToUse) if (!tg.includes(t)) return false;
    return true;
  }).length;
}

function tagFiltered() {
  const sel = state.selectedTags;
  const q = state.titleQuery.trim().toLowerCase();
  if (!sel.length && !q) return state.movies;
  return state.movies.filter((m) => {
    const tg = m.tg || [];
    for (const t of sel) if (!tg.includes(t)) return false;
    if (q && !`${m.t} ${m.en || ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function drawTagResults() {
  const box = $('#tag-results');
  if (!box) return;

  const base = tagFiltered();
  let rows = base.map((m) => {
    if (state.tagSort === 'model') return { m, s: mfScore(state.demoUserId, m.id) };
    if (state.tagSort === 'rating') return { m, s: m.m || 0 };
    return { m, s: m.n };
  });

  rows.sort((a, b) => {
    if (state.tagSort === 'model') {
      const sa = a.s == null ? (a.m.m || 0) : a.s;
      const sb = b.s == null ? (b.m.m || 0) : b.s;
      return sb - sa;
    }
    if (state.tagSort === 'rating') return b.s - a.s || b.m.n - a.m.n;
    return b.s - a.s;
  });

  const shown = rows.slice(0, state.tagLimit);
  const userLine = state.tagSort === 'model'
    ? `<div class="tag-user">为 <b>用户 ${state.demoUserId}</b> 排序
         <select id="tag-user">${state.users
           .map((u) => `<option value="${u.id}" ${u.id === state.demoUserId ? 'selected' : ''}>用户 ${u.id}（${u.n} 条评分）</option>`)
           .join('')}</select></div>`
    : '';

  if (!base.length) {
    const q = state.titleQuery.trim();
    const hasTags = state.selectedTags.length > 0;
    let hint;
    if (q && hasTags) {
      hint = `片名「${esc(q)}」在当前的标签结果里没有匹配。清空搜索还有 ${num(countWith(state.selectedTags))} 部，或者去掉一个标签再搜。`;
    } else if (q) {
      hint = `全库里没有片名包含「${esc(q)}」的电影，换个关键词试试（支持英文原名）。`;
    } else {
      const relief = state.selectedTags
        .map((t) => ({ t, n: countWith(state.selectedTags.filter((x) => x !== t)) }))
        .sort((a, b) => b.n - a.n)[0];
      hint = relief ? `去掉「${esc(relief.t)}」之后有 ${num(relief.n)} 部。` : '换一组标签试试。';
    }
    box.innerHTML = `
      <div class="card empty-state" style="padding:34px 20px">
        <b style="display:block;font-size:14px;color:var(--ink);margin-bottom:6px">没有找到符合条件的电影</b>
        <p class="hint">${hint}</p>
      </div>`;
    return;
  }

  const qLabel = state.titleQuery.trim()
    ? ` · 片名含「${esc(state.titleQuery.trim())}」`
    : '';
  const sortLabel = state.tagSort === 'model' ? '，已按你的口味排序' : '';

  box.innerHTML = `
    <div class="tag-toolbar">
      <span>共 <b>${num(base.length)}</b> 部符合${qLabel}${sortLabel}</span>
      ${userLine}
    </div>
    <div class="mcard-grid">
      ${shown.map((r) => movieCard(r.m, state.tagSort === 'model' ? r.s : null)).join('')}
    </div>
    ${rows.length > state.tagLimit
      ? `<div style="text-align:center;margin-top:16px">
           <button class="btn" id="tag-more">加载更多（还有 ${num(rows.length - state.tagLimit)} 部）</button>
         </div>`
      : ''}
  `;

  const more = $('#tag-more');
  if (more) {
    more.addEventListener('click', () => {
      state.tagLimit += 24;
      drawTagResults();
    });
  }
  const sel = $('#tag-user');
  if (sel) {
    sel.addEventListener('change', () => {
      state.demoUserId = Number(sel.value);
      drawTagResults();
    });
  }
}

function movieCard(m, score) {
  const regionBadge = m.cn
    ? `<span class="badge ${m.ml ? 'ml' : 'gt'}">${m.ml ? '大陆译名' : (m.cn === 'HK' ? '港译' : m.cn === 'TW' ? '台译' : m.cn + '译名')}</span>`
    : `<span class="badge none">暂无中文名</span>`;
  const tags = (m.tg || []).slice(0, 5)
    .map((t) => `<span class="tchip">${esc(t)}</span>`).join('');
  return `<div class="mcard">
    <div class="mcard-head">
      <div class="mcard-title">${baikeLink(m, esc(m.t), 'name')} ${regionBadge}</div>
      <div class="mcard-en">${esc(m.en)}${m.y ? ` · ${m.y}` : ''}</div>
    </div>
    <div class="mcard-tags">${tags}</div>
    <div class="mcard-foot">
      <span class="mv">★ ${m.m == null ? '—' : m.m.toFixed(2)}</span>
      <span class="mn">${num(m.n)} 人评</span>
      ${score == null ? '' : `<span class="mp">推荐分 ${score.toFixed(2)}</span>`}
    </div>
  </div>`;
}

/* ==========================================================================
   3. 模型对比
   ========================================================================== */
function renderModels(root) {
  const rm = state.meta.rating_metrics;
  const rk = state.meta.ranking_metrics.filter((r) => r.k === 10);
  const rkAll = state.meta.ranking_metrics;

  const bestOf = (rows, key) => Math.max(...rows.map((r) => r[key]));
  const worstOf = (rows, key) => Math.min(...rows.map((r) => r[key]));

  const ratingRows = rm.map((r) => {
    const isBest = r.rmse === Math.min(...rm.map((x) => x.rmse));
    return `<tr>
      <td class="model"><span class="dot" style="background:${MODEL_COLOR[r.model]}"></span>
        <span style="display:inline-flex;flex-direction:column;vertical-align:middle;line-height:1.35">
          <span>${r.model}</span>
          <span style="color:var(--faint);font-size:11px;font-weight:420">${MODEL_DESC[r.model] || ''}</span>
        </span></td>
      <td class="${isBest ? 'best' : ''}">${r.rmse.toFixed(4)}</td>
      <td>${r.mae.toFixed(4)}</td>
      <td>${r.r2.toFixed(4)}</td>
      <td>${r.bias >= 0 ? '+' : ''}${r.bias.toFixed(4)}</td>
      <td style="color:var(--faint)">${num(r.n)}</td>
    </tr>`;
  }).join('');

  const rankRows = rk.sort((a, b) => b.hr - a.hr).map((r) => {
    const best = r.hr === bestOf(rk, 'hr');
    return `<tr>
      <td class="model"><span class="dot" style="background:${MODEL_COLOR[r.model]}"></span>${r.model}</td>
      <td class="${best ? 'best' : ''}">${r.hr.toFixed(4)}</td>
      <td>${r.ndcg.toFixed(4)}</td>
      <td>${r.precision.toFixed(4)}</td>
      <td>${r.coverage.toFixed(4)}</td>
      <td>${r.avg_log_popularity.toFixed(3)}</td>
      <td>${r.intra_list_diversity.toFixed(4)}</td>
    </tr>`;
  }).join('');

  const chartItems = rm.map((r) => ({ label: r.model, value: r.rmse, color: MODEL_COLOR[r.model] }));

  root.innerHTML = shell(`
    <div class="section-head">
      <div>
        <h2>模型对比</h2>
        <p>同一份划分、同一批候选、同一套指标实现 —— 任何差别都只来自模型本身。</p>
      </div>
    </div>

    <div class="grid g2" style="align-items:start">
      <div class="card card-pad">
        <b style="font-size:13px">评分预测准确度</b>
        <p class="hint" style="margin-top:3px">协议 A：每个用户按时间留出最后 20%，RMSE 越低越好。</p>
        <div class="table-wrap" style="margin-top:10px">
          <table class="data">
            <thead><tr><th>模型</th><th>RMSE</th><th>MAE</th><th>R²</th><th>偏差</th><th>样本</th></tr></thead>
            <tbody>${ratingRows}</tbody>
          </table>
        </div>
      </div>

      <div class="card card-pad">
        <b style="font-size:13px">RMSE 对比（越低越好）</b>
        <p class="hint" style="margin-top:3px">五个模型在同一测试集上的表现差距不到 0.2 分。</p>
        <div id="chart-rmse" style="margin-top:14px"></div>
      </div>
    </div>

    <div class="card card-pad" style="margin-top:16px">
      <b style="font-size:13px">Top-10 排序质量与推荐质量</b>
      <p class="hint" style="margin-top:3px">
        协议 B：留一法 + 每用户 99 个采样负例。HR@10 = 真实下一部被排进前 10 的比例（随机基线约 10%）。
      </p>
      <div class="table-wrap" style="margin-top:10px">
        <table class="data">
          <thead><tr>
            <th>模型</th><th>HR@10</th><th>NDCG@10</th><th>Precision@10</th>
            <th>覆盖率</th><th>平均热度 log</th><th>列表多样性</th>
          </tr></thead>
          <tbody>${rankRows}</tbody>
        </table>
      </div>
    </div>

    <div class="section-head" style="margin-top:28px">
      <div>
        <h2>一个反直觉的消融</h2>
        <p>只改偏置项的学习方式，其余完全不变。</p>
      </div>
    </div>
    <div class="grid g2">
      ${state.meta.ablation.map((a, i) => `
        <div class="card card-pad" style="${i === 1 ? 'border-color:#d6e5ec;background:linear-gradient(180deg,#fbfdfe,#fff)' : ''}">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <b style="font-size:13px">${esc(a.variant)}</b>
            <span class="pill ${i === 1 ? 'primary' : ''}">${i === 1 ? '采用' : '对照'}</span>
          </div>
          <div class="grid g3" style="margin-top:12px;gap:10px">
            <div><div class="k" style="font-size:10.5px;color:var(--muted)">RMSE</div>
              <div style="font-size:19px;font-weight:650;font-variant-numeric:tabular-nums">${a.rmse.toFixed(4)}</div></div>
            <div><div class="k" style="font-size:10.5px;color:var(--muted)">HR@10</div>
              <div style="font-size:19px;font-weight:650;font-variant-numeric:tabular-nums;color:${i === 1 ? 'var(--primary-deep)' : 'var(--ink)'}">${pct(a['hr@10'])}</div></div>
            <div><div class="k" style="font-size:10.5px;color:var(--muted)">推荐平均热度</div>
              <div style="font-size:19px;font-weight:650;font-variant-numeric:tabular-nums">${a.avg_log_popularity.toFixed(2)}</div></div>
          </div>
          <p class="hint" style="margin-top:10px">${i === 1
            ? 'ALS 的偏置按「评分数 + λ」收缩，冷门片不会被顶到榜首；SGD 只学隐向量，排序立刻正常。'
            : '偏置和隐向量一起用 SGD 学：RMSE 一样好，但排序里全是只有一两条评分的小众片。'}</p>
        </div>`).join('')}
    </div>

    <div class="section-head" style="margin-top:28px">
      <div><h2>训练与评估过程</h2><p>全部图表由流水线自动生成，可复跑。</p></div>
    </div>
    <div class="grid g2">
      <figure class="card card-pad">
        <img src="${state.meta.figures.tuning}" alt="调参热力图">
        <figcaption>超参数只在内层验证集上选择：左为矩阵分解的 k × λ，右为 Item-CF 的邻居数 K。</figcaption>
      </figure>
      <figure class="card card-pad">
        <img src="${state.meta.figures.ranking_curve}" alt="排序指标随 K 变化">
        <figcaption>HR@K 与 NDCG@K 随 K 的变化；K 增大时曲线趋同，说明差距主要体现在列表最前面几位。</figcaption>
      </figure>
      <figure class="card card-pad">
        <img src="${state.meta.figures.rating_metrics}" alt="评分指标对比">
        <figcaption>评分预测指标对比。注意 RMSE 与 MAE 的排序并不完全一致。</figcaption>
      </figure>
      <figure class="card card-pad">
        <img src="${state.meta.figures.beyond_accuracy}" alt="覆盖率与多样性">
        <figcaption>K=10 时的覆盖率、流行度偏差与列表内多样性：准确率之外的三把尺子。</figcaption>
      </figure>
    </div>
  `);

  drawHBar($('#chart-rmse'), chartItems, { unit: '', digits: 4, min: 0.8 });
}

/* ==========================================================================
   4. 数据分析
   ========================================================================== */
function renderData(root) {
  const d = state.meta.dataset;
  const dist = state.meta.distributions;

  root.innerHTML = shell(`
    <div class="section-head">
      <div>
        <h2>数据分析</h2>
        <p>先看清数据长什么样，再谈模型。这一步决定了后面能不能说服人。</p>
      </div>
    </div>

    <div class="grid g4" style="margin-bottom:18px">
      ${statCard('评分总数', num(d.n_ratings), '条', `${d.ts_start} → ${d.ts_end}`)}
      ${statCard('用户', num(d.n_users), '位', `每人中位 ${d.ratings_per_user_median} 条`)}
      ${statCard('电影', num(d.n_catalog), '部', `${num(d.n_rated_items)} 部被评过 · ${d.n_unrated_items} 部没有`)}
      ${statCard('评分矩阵稠密', d.sparsity_pct.toFixed(2), '%', '极度稀疏，是全部难点的来源')}
    </div>

    <div class="grid g2" style="align-items:start">
      <div class="card card-pad">
        <b style="font-size:13px">评分分布</b>
        <p class="hint" style="margin-top:3px">半星粒度，集中在 3.0–5.0；均值 ${d.rating_mean.toFixed(2)}，标准差 ${d.rating_std.toFixed(2)}。</p>
        <div id="chart-ratings" style="margin-top:14px"></div>
      </div>
      <div class="card card-pad">
        <b style="font-size:13px">电影的流行度长尾</b>
        <p class="hint" style="margin-top:3px">双对数坐标。评分数中位数只有 ${d.ratings_per_item_median} 条，最多的《低俗小说》有 ${d.ratings_per_item_max} 条。</p>
        <div id="chart-longtail" style="margin-top:14px"></div>
      </div>
    </div>

    <div class="grid g2" style="margin-top:16px;align-items:start">
      <div class="card card-pad">
        <b style="font-size:13px">累积覆盖曲线</b>
        <p class="hint" style="margin-top:3px">横轴是按热度排序后覆盖的目录比例，纵轴是覆盖到的评分比例。曲线越快贴近顶部，说明越集中。</p>
        <div id="chart-coverage" style="margin-top:14px"></div>
      </div>
      <div class="card card-pad">
        <b style="font-size:13px">数据体检清单</b>
        <div class="kv">
          <dt>缺失值</dt><dd>${d.null_cells} 个</dd>
          <dt>重复的（用户, 电影）对</dt><dd>${d.dup_user_item} 个</dd>
          <dt>可取值</dt><dd>${d.n_rating_levels} 档（0.5 步长）</dd>
          <dt>片名解析不出年份</dt><dd>${d.year_missing} 部</dd>
          <dt>有中文片名</dt><dd>${num(state.meta.titles.covered || 0)} 部（${pct((state.meta.titles.covered || 0) / (state.meta.titles.total || 1))}）</dd>
          <dt>其中大陆上映译名</dt><dd>${num(state.meta.titles.mainland || 0)} 部</dd>
          <dt>港台译名</dt><dd>${num((state.meta.titles.hk || 0) + (state.meta.titles.tw || 0))} 部</dd>
          <dt>同一秒内的评分占比</dt><dd>${pct(d.same_second_share)}</dd>
          <dt>活跃时长 ≤ 1 天的用户</dt><dd>${pct(d.user_span_le1day_share)}</dd>
          <dt>评分数 ≤ 5 的电影</dt><dd>${num(d.items_with_le5)} 部</dd>
          <dt>评分数 ≥ 20 的电影</dt><dd>${num(d.items_with_ge20)} 部</dd>
        </div>
      </div>
    </div>

    <div class="card card-pad" style="margin-top:16px;border-left:3px solid var(--green)">
      <b style="font-size:13px">中文片名是从哪来的</b>
      <p class="prose" style="margin-top:6px">
        MovieLens 本身只有英文原名。中文名取自 <b>IMDb 官方 AKA 数据集</b>
        （<code>title.akas.tsv.gz</code>，61,042,615 行），它按地区记录了「某片在某地上映时叫什么」，
        正好对应"大陆上映名"这个需求。优先级：大陆（CN）&gt; 香港 &gt; 台湾 &gt; 其他，
        港台译名统一转成简体，并在卡片上标注来源，<b>不把港台译名冒充成大陆上映名</b>。
        ${num(state.meta.titles.covered || 0)} 部有中文名（大陆 ${num(state.meta.titles.mainland || 0)} 部、
        港台 ${num((state.meta.titles.hk || 0) + (state.meta.titles.tw || 0))} 部），
        剩余 ${num((state.meta.titles.total || 0) - (state.meta.titles.covered || 0))} 部没有中文上映记录，
        多为未在大陆发行过的老片或小众片，页面上会标「暂无中文名」并保留英文原名。
      </p>
    </div>

    <div class="card card-pad" style="margin-top:16px;border-left:3px solid var(--accent)">
      <b style="font-size:13px">这两行数字改变了我们的划分方案</b>
      <p class="prose" style="margin-top:6px">
        ${pct(d.same_second_share)} 的评分落在同一用户同一秒内，${pct(d.user_span_le1day_share)}
        的用户在一天内完成了全部评分。也就是说，对这部分用户「按时间切分」实际上退化成「按录入顺序切分」，
        时间戳并不携带真实的先后偏好。我们的处理是：切分时用 <code>(timestamp, 原始行号)</code>
        做稳定排序，并在报告里写明这个限制，而不是假装时间切分一定更严格。
      </p>
    </div>

    <div class="section-head" style="margin-top:26px">
      <div><h2>数据全貌</h2><p>由 <code>src/figures.py</code> 自动生成。</p></div>
    </div>
    <figure class="card card-pad">
      <img src="${state.meta.figures.data_overview}" alt="数据概况四联图">
      <figcaption>(a) 评分分布；(b) 用户活跃度跨越两个数量级；(c) 物品流行度长尾，前 23% 的电影覆盖 80% 的评分；(d) 累积覆盖曲线与均匀分布参照。</figcaption>
    </figure>
  `);

  drawBar($('#chart-ratings'), dist.rating.map((x) => ({ label: x.r.toFixed(1), value: x.c })),
    { digits: 0, height: 200 });
  drawLogLine($('#chart-longtail'), dist.popularity.rank, dist.popularity.count);
  drawArea($('#chart-coverage'), dist.coverage_curve.x, dist.coverage_curve.y);
}

/* ==========================================================================
   5. 方法说明
   ========================================================================== */
function renderMethod(root) {
  const b = state.meta.best_params;
  const s = state.meta.split;

  root.innerHTML = shell(`
    <div class="section-head">
      <div>
        <h2>方法说明</h2>
        <p>做对了什么、取舍在哪里、哪些结论不能外推 —— 都在这一页。</p>
      </div>
    </div>

    <div class="grid g2" style="align-items:start">
      <div class="card card-pad prose">
        <h3>1. 数据与两份划分</h3>
        <p>MovieLens ml-latest-small 共有 ${num(state.meta.dataset.n_ratings)} 条评分、
        ${num(state.meta.dataset.n_users)} 位用户、${num(state.meta.dataset.n_catalog)} 部电影，矩阵稠密度只有
        ${state.meta.dataset.sparsity_pct}%。我们用两种协议回答两个不同的问题：</p>
        <ul>
          <li><b>协议 A（评分预测）</b>：每个用户按时间留出最后 20%
            —— 训练 ${num(s.rating.n_train)} 条，测试 ${num(s.rating.n_test)} 条，用于 RMSE / MAE。</li>
          <li><b>协议 B（Top-K 排序）</b>：留一法，每人最后一次交互作为正例，再从该用户没看过的电影里
            固定种子采样 99 个负例，用于 HR@K / NDCG@K。</li>
        </ul>
        <p>两份协议都保证：<b>模型在评估时没有见过测试期的任何一条评分</b>；超参数只在训练集内部再切出的验证集上选择。</p>

        <h3>2. 三个模型</h3>
        <p><b>偏置基线</b>把评分拆成「全局均值 + 用户偏置 + 电影偏置」，用交替最小二乘求闭式解：</p>
        <div class="formula">r̂(u,i) = μ + b_u + b_i　　b_i = Σ(r_ui − μ − b_u) / (n_i + λ)</div>
        <p>分母里的 <code>n_i</code> 很关键：<b>评分数越少的电影，偏置越往 0 收</b>。这正是后面消融的关键。</p>

        <p><b>Item-CF</b> 先按偏置基线中心化，再算电影之间的余弦相似度（按共同评分人数收缩），
        预测时对邻域偏差加权平均：</p>
        <div class="formula">r̂(u,i) = b_ui + Σ_j sim(i,j)·(r_uj − b_uj) / Σ_j sim(i,j)</div>
        <p>只保留正相关邻居，并用 <code>Σsim/(Σsim+κ)</code> 做置信度收缩，避免「靠两个弱邻居给出满幅调整」。</p>

        <p><b>矩阵分解</b>在偏置之上再叠一层隐因子：</p>
        <div class="formula">r̂(u,i) = μ + b_u + b_i + p_u · q_i</div>
        <p>偏置取 ALS 的解并冻结，隐向量用 mini-batch SGD（k=${b['MF-SGD'].n_factors}，λ=${b['MF-SGD'].reg}，
        lr=${b['MF-SGD'].lr}，${b['MF-SGD'].epochs} 轮）学。这是 Koren 的「baseline + factor」分解。</p>

        <h3>3. 为什么必须有排序指标</h3>
        <p>RMSE 衡量「分数准不准」，但推荐列表关心的是「该看的有没有排到前面」。一个 RMSE 0.88 的模型，
        完全可能把用户最想看的电影排到第 40 位。所以本项目两种口径同时报，
        并且用<b>同一个候选集、同一个随机种子</b>评估所有模型，保证可比。</p>
      </div>

      <div>
        <div class="card card-pad prose">
          <h3>4. 防泄漏的几条纪律</h3>
          <ul>
            <li>测试集只用于最终评价，不参与调参、不参与阈值选择。</li>
            <li>负例只从训练集里该用户<b>没有</b>交互过的电影中采样，且采样器与模型无关。</li>
            <li>做排序评估时，候选数组先按固定种子打乱再稳定排序 —— 否则模型给出相同分数时，
              正例因为排在第一位而「永远命中」，指标会虚高（这个 bug 我们踩过，测试里留了断言）。</li>
            <li>冷启动切片按电影被评分次数分桶，检验模型在冷门物品上的行为是否退化。</li>
          </ul>

          <h3>5. 局限</h3>
          <ul>
            <li>数据只有 610 位用户、人均 70 条评分，任何结论都有较大方差；1 条样本就能让 HR@10 变动约 0.0016。</li>
            <li>排序指标用 1 正 + 99 负的采样协议，绝对值不能与全库排序的结果直接比较。</li>
            <li>没有用到 tags.csv 的标签信息，内容模型只用类型与年代。</li>
            <li>演示池限定为评分数 ≥ 30 的 ${num(state.similar.pool.length)} 部电影，因此新用户模式推荐不到极小众的片子。</li>
          </ul>
        </div>

        <div class="card card-pad" style="margin-top:16px">
          <b style="font-size:13px">复现</b>
          <pre class="code"><span class="c"># 1. 跑完整条流水线（约 3 分钟）</span>
python run_all.py

<span class="c"># 2. 启动网站</span>
python serve.py
<span class="c"># → http://127.0.0.1:8000/</span></pre>
          <p class="hint">目录：<code>src/</code> 数据与模型，<code>results/</code> 指标，
          <code>figures/</code> 图，<code>web/</code> 本站点。</p>
        </div>
      </div>
    </div>
  `);
}

/* ==========================================================================
   SVG 图表
   ========================================================================== */
function drawHBar(el, items, opts = {}) {
  const { digits = 4, min = 0 } = opts;
  const w = 460, rowH = 30, padL = 100, padR = 54, padT = 6, padB = 6;
  const h = padT + padB + items.length * rowH;
  const maxV = Math.max(...items.map((d) => d.value));
  const x = (v) => padL + ((v - min) / (maxV - min || 1)) * (w - padL - padR);

  const rows = items.map((d, i) => {
    const y = padT + i * rowH + 6;
    const bw = Math.max(2, x(d.value) - padL);
    return `
      <text x="${padL - 10}" y="${y + 11}" text-anchor="end" style="font-size:11px;fill:#46555f">${esc(d.label)}</text>
      <rect class="bar" x="${padL}" y="${y}" width="${bw}" height="15" rx="4" fill="${d.color}"></rect>
      <text class="val" x="${padL + bw + 8}" y="${y + 11.5}">${d.value.toFixed(digits)}</text>`;
  }).join('');

  el.innerHTML = `<div class="chart"><svg viewBox="0 0 ${w} ${h}" role="img">
    ${rows}
  </svg></div>`;
}

function niceStep(x) {
  const e = Math.pow(10, Math.floor(Math.log10(x)));
  const f = x / e;
  const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nf * e;
}

function drawBar(el, items, opts = {}) {
  const { digits = 0, height = 190 } = opts;
  const w = 520, h = height, padL = 52, padR = 10, padT = 16, padB = 26;
  const rawMax = Math.max(...items.map((d) => d.value)) * 1.08;
  const step = niceStep(rawMax / 4);
  const maxV = Math.ceil(rawMax / step) * step;
  const bw = (w - padL - padR) / items.length;
  const y = (v) => padT + (1 - v / maxV) * (h - padT - padB);

  const bars = items.map((d, i) => {
    const x = padL + i * bw + bw * 0.14;
    const bh = h - padB - y(d.value);
    const label = `<text x="${x + bw * 0.36}" y="${h - 8}" text-anchor="middle">${esc(d.label)}</text>`;
    return `<rect class="bar" x="${x}" y="${y(d.value)}" width="${bw * 0.72}" height="${Math.max(1, bh)}"
              rx="3" fill="#7d9fb5"></rect>
            <title>${esc(d.label)}: ${num(d.value, digits)}</title>${label}`;
  }).join('');

  const ticks = [];
  for (let v = 0; v <= maxV + 1e-9; v += step) {
    ticks.push(`<line class="grid-line" x1="${padL}" x2="${w - padR}" y1="${y(v)}" y2="${y(v)}"></line>
      <text x="${padL - 7}" y="${y(v) + 3.5}" text-anchor="end">${num(v, 0)}</text>`);
  }
  const axis = `<line class="axis" x1="${padL}" x2="${w - padR}" y1="${h - padB}" y2="${h - padB}"></line>`;

  el.innerHTML = `<div class="chart"><svg viewBox="0 0 ${w} ${h}" role="img">${ticks.join('')}${axis}${bars}</svg></div>`;
}

function drawLogLine(el, xs, ys) {
  const w = 520, h = 220, padL = 46, padR = 10, padT = 14, padB = 30;
  const lx = (v) => Math.log10(v), ly = (v) => Math.log10(Math.max(v, 1));
  const x0 = lx(Math.min(...xs)), x1 = lx(Math.max(...xs));
  const y0 = 0, y1 = ly(Math.max(...ys)) * 1.05;
  const X = (v) => padL + ((lx(v) - x0) / (x1 - x0)) * (w - padL - padR);
  const Y = (v) => padT + (1 - (ly(v) - y0) / (y1 - y0)) * (h - padT - padB);

  const pts = xs.map((v, i) => `${X(v).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join(' ');
  const gridY = [];
  for (let e = 0; e <= Math.ceil(y1); e++) {
    gridY.push(`<line class="grid-line" x1="${padL}" x2="${w - padR}" y1="${Y(10 ** e)}" y2="${Y(10 ** e)}"></line>
      <text x="${padL - 7}" y="${Y(10 ** e) + 3.5}" text-anchor="end">${10 ** e}</text>`);
  }
  const gridX = [1, 10, 100, 1000, 10000].filter((v) => v >= 10 ** x0 && v <= 10 ** x1)
    .map((v) => `<line class="grid-line" x1="${X(v)}" x2="${X(v)}" y1="${padT}" y2="${h - padB}"></line>
      <text x="${X(v)}" y="${h - padB + 14}" text-anchor="middle">${v}</text>`).join('');

  el.innerHTML = `<div class="chart"><svg viewBox="0 0 ${w} ${h}" role="img">
    ${gridY.join('')}${gridX}
    <polyline points="${pts}" fill="none" stroke="#9db39a" stroke-width="2" stroke-linejoin="round"></polyline>
    <text x="${(padL + w - padR) / 2}" y="${h - 2}" text-anchor="middle" style="font-size:10px">电影排名（对数坐标）</text>
    <text x="${padL}" y="${padT - 5}" style="font-size:9.5px">评分数（对数）</text>
  </svg></div>`;
}

function drawArea(el, xs, ys) {
  const w = 520, h = 220, padL = 40, padR = 10, padT = 14, padB = 30;
  const X = (v) => padL + (v / 100) * (w - padL - padR);
  const Y = (v) => padT + (1 - v / 100) * (h - padT - padB);
  const pts = xs.map((v, i) => `${X(v).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join(' ');
  const area = `${padL},${Y(0)} ${pts} ${X(100)},${Y(0)}`;
  const grid = [0, 25, 50, 75, 100].map((v) =>
    `<line class="grid-line" x1="${padL}" x2="${w - padR}" y1="${Y(v)}" y2="${Y(v)}"></line>
     <text x="${padL - 7}" y="${Y(v) + 3.5}" text-anchor="end">${v}%</text>
     <text x="${X(v)}" y="${h - padB + 14}" text-anchor="middle">${v}%</text>`).join('');

  el.innerHTML = `<div class="chart"><svg viewBox="0 0 ${w} ${h}" role="img">
    ${grid}
    <polygon points="${area}" fill="rgba(111,147,168,.16)"></polygon>
    <polyline points="${pts}" fill="none" stroke="#6f93a8" stroke-width="2"></polyline>
    <line x1="${padL}" y1="${Y(0)}" x2="${X(100)}" y2="${Y(100)}" stroke="#a8b4bd" stroke-dasharray="3 3" stroke-width="1"></line>
    <line x1="${padL + 6}" y1="${padT + 6}" x2="${padL + 26}" y2="${padT + 6}" stroke="#6f93a8" stroke-width="2"></line>
    <text x="${padL + 31}" y="${padT + 9.5}" style="font-size:9.5px;fill:#54788d">累积覆盖曲线</text>
    <line x1="${padL + 6}" y1="${padT + 22}" x2="${padL + 26}" y2="${padT + 22}" stroke="#a8b4bd" stroke-width="1.4" stroke-dasharray="3 3"></line>
    <text x="${padL + 31}" y="${padT + 25.5}" style="font-size:9.5px">均匀参照线</text>
  </svg></div>`;
}

document.addEventListener('DOMContentLoaded', boot);
