/**
 * webui_test.js —— 前端零依赖回归测试（Node ≥ 16，无需 npm install）
 *
 * 覆盖 WebUI 里最容易回归、又无法靠 Go 测试覆盖的交互逻辑：
 *   1. Combo 组件：过滤 / 高亮 / 分组 / 截断提示 / 键盘导航 / 卸载
 *   2. 自由输入（对外模型名可自定义）：零命中采纳、有命中不误改
 *   3. 路由弹窗：编辑保存的是更新而非新增、改名需确认、标题随状态变化
 *   4. 数字格式化：Token 用量 ≥100 万显示为 M、≥10 亿显示为 B
 *   5. 对话页连接历史：保存去重、切换回填、删除
 *   6. 用量趋势图：鼠标/触屏悬浮显示该小时明细
 *
 * 运行：node tools/webui_test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let failed = 0;
let passed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ok   ' + msg); }
  else { failed++; console.error('  FAIL ' + msg); }
}
function section(name) { console.log('\n== ' + name); }

/* ------------------------------------------------------------------ *
 * 极简 DOM stub：只实现 combo 与路由弹窗用到的 API
 * ------------------------------------------------------------------ */
class ClassList {
  constructor() { this.s = new Set(); }
  add(...c) { c.forEach(x => x && this.s.add(x)); }
  remove(...c) { c.forEach(x => this.s.delete(x)); }
  contains(c) { return this.s.has(c); }
  toggle(c) { this.s.has(c) ? this.s.delete(c) : this.s.add(c); }
}
class El {
  constructor(tag) {
    this.tagName = (tag || 'div').toUpperCase();
    this.children = []; this.attrs = {}; this.dataset = {}; this.style = {};
    this._html = ''; this._text = ''; this.value = ''; this.title = '';
    this.classList = new ClassList(); this.handlers = {}; this.parentElement = null;
  }
  get innerHTML() { return this._html; }
  set innerHTML(v) {
    this._html = String(v);
    this.children = [];
    // 把渲染出的 combo-item 变成可被 querySelector 命中的伪节点
    const re = /<div class="(combo-item[^"]*)"([^>]*)>/g;
    let m;
    while ((m = re.exec(this._html))) {
      const el = new El('div');
      el.className = m[1];
      const dv = /data-value="([^"]*)"/.exec(m[2]);
      const dl = /data-label="([^"]*)"/.exec(m[2]);
      if (dv) el.setAttribute('data-value', dv[1]);
      if (dl) el.setAttribute('data-label', dl[1]);
      el.parentElement = this;
      this.children.push(el);
    }
  }
  set textContent(v) { this._text = String(v); this._html = ''; }
  get textContent() { return this._text; }
  set className(v) { this.classList.s = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return Array.from(this.classList.s).join(' '); }
  appendChild(c) { this.children.push(c); c.parentElement = this; return c; }
  insertBefore(n) { this.children.unshift(n); return n; }
  removeChild() {} remove() {}
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  closest() { return null; }
  contains(n) { return n === this || this.children.some(c => c.contains && c.contains(n)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const out = [];
    const want = sel.replace(/^\./, '').split('.');
    const walk = n => (n.children || []).forEach(c => {
      const cls = String(c.className || '').split(/\s+/);
      if (want.every(w => cls.includes(w))) out.push(c);
      walk(c);
    });
    walk(this);
    return out;
  }
  insertAdjacentHTML(pos, html) { this.innerHTML += html; }
  addEventListener(t, fn) { (this.handlers[t] = this.handlers[t] || []).push(fn); }
  removeEventListener(t, fn) {
    const a = this.handlers[t];
    if (!a) return;
    const i = a.indexOf(fn);
    if (i >= 0) a.splice(i, 1);
  }
  dispatch(t, ev) { (this.handlers[t] || []).slice().forEach(fn => fn(ev || {})); }
  focus() { this.dispatch('focus'); }
  showModal() { this.open = true; }
  close() { this.open = false; }
}
const docHandlers = {};
const store = {};
function el(id) { return (store[id] = store[id] || new El('div')); }

function installDom() {
  global.document = {
    documentElement: new El('html'),
    body: new El('body'),
    createElement: t => new El(t),
    getElementById: id => el(id),
    querySelector: () => null,
    addEventListener: (t, fn) => { (docHandlers[t] = docHandlers[t] || []).push(fn); },
    removeEventListener: (t, fn) => {
      const a = docHandlers[t];
      if (!a) return;
      const i = a.indexOf(fn);
      if (i >= 0) a.splice(i, 1);
    },
  };
  global.window = global;
  global.location = { origin: 'http://127.0.0.1:8080' };
  // 内存版 localStorage：默认仍返回 ''，写入后可在测试里读回
  const mem = {};
  global.localStorage = {
    getItem: k => (k in mem ? mem[k] : ''),
    setItem: (k, v) => { mem[k] = String(v); },
    removeItem: k => { delete mem[k]; },
  };
  global.setInterval = () => 0;
  global.setTimeout = () => 0;
  global.clearTimeout = () => {};
  global.confirm = () => true;
}

/* ------------------------------------------------------------------ *
 * 1. Combo 组件
 * ------------------------------------------------------------------ */
function testCombo() {
  section('Combo 组件');
  installDom();

  const names = [];
  for (let i = 0; i < 469; i++) names.push('space-bunny/model-' + i);
  ['gpt-4o', 'gpt-4o-mini', 'claude-3-5-sonnet', 'deepseek-chat'].forEach(n => names.push(n));

  const box = new El('div');
  box.className = 'combo';
  const input = new El('input');
  box.appendChild(input);
  const picked = [];
  const ctl = Combo.attach(input, {
    allowFree: true,
    getOptions: () => names.map(m => ({
      value: m, label: m, hint: m.indexOf('space-bunny/') === 0 ? '渠道 sb' : '',
    })),
    onPick: (v, o) => picked.push([v, !!(o && o.free)]),
  });

  const type = v => { input.value = v; input.dataset.kw = v; input.dispatch('input'); };
  const key = k => input.dispatch('keydown', { key: k, preventDefault() {} });

  // 过滤 + hint（渠道名）匹配
  type('space-bunny/model-1');
  assert(/model-1\b/.test(ctl.list.innerHTML), '按模型名过滤');
  type('渠道 sb');
  assert(/space-bunny\/model-0/.test(ctl.list.innerHTML), '按渠道名（hint）反查模型');
  assert(/仅显示前 300 个/.test(ctl.list.innerHTML), '超量截断有提示');

  // 命中高亮
  type('gpt-4o');
  assert(/<mark>gpt-4o<\/mark>/.test(ctl.list.innerHTML), '命中关键词高亮');

  // 分组
  const gbox = new El('div');
  gbox.className = 'combo';
  const ginput = new El('input');
  gbox.appendChild(ginput);
  const gctl = Combo.attach(ginput, {
    getOptions: () => [
      { value: 'a', label: 'a', group: 'G1' },
      { value: 'b', label: 'b', group: 'G2' },
    ],
  });
  ginput.value = '';
  ginput.dispatch('input');
  assert(/combo-group">G1/.test(gctl.list.innerHTML) && /combo-group">G2/.test(gctl.list.innerHTML),
    '按 group 输出分组标题');

  // 键盘导航
  ginput.dispatch('focus');
  const press = (target, k) => target.dispatch('keydown', { key: k, preventDefault() {} });
  press(ginput, 'ArrowDown');
  assert(!!gctl.list.querySelector('.combo-item.active'), 'ArrowDown 选中第一项');
  press(ginput, 'ArrowDown');
  const act = gctl.list.querySelectorAll('.combo-item').findIndex(el =>
    el.className.split(/\s+/).includes('active'));
  assert(act === 1, 'ArrowDown 移动到第二项，实际第 ' + (act + 1) + ' 项');
  press(ginput, 'ArrowUp');
  assert(gctl.list.querySelectorAll('.combo-item').findIndex(el =>
    el.className.split(/\s+/).includes('active')) === 0, 'ArrowUp 回到第一项');
  press(ginput, 'Escape');
  assert(ginput.value === '' && !gctl.isOpen(), 'Esc 收起并清空未选中项');

  // 自由输入：零命中才自动采纳
  type('my-brand-v2');
  assert(/combo-item free/.test(ctl.list.innerHTML), '零命中时置顶出现「使用自定义名称」');
  assert(ctl.list.innerHTML.indexOf('combo-item free') < 40, '自定义项在列表最顶部');
  assert(input.dataset.free === '1', '零命中标记可自动采纳');
  ctl.close();
  assert(Combo.value(input) === 'my-brand-v2', '零命中关闭时采纳自定义名');
  assert(picked.length === 1 && picked[0][1] === true, '自定义名触发 onPick(free:true)');

  // 自由输入：有命中（正在搜索）不得改值 —— 否则编辑路由会凭空多一条
  picked.length = 0;
  ctl.setValue('gpt-4o', 'gpt-4o');
  type('gpt-4');
  assert(!input.dataset.free, '搜索中不标记自动采纳');
  input.value = 'gpt-4';
  ctl.close();
  assert(Combo.value(input) === 'gpt-4o', '搜索半截词后关闭保持原值：' + Combo.value(input));
  assert(picked.length === 0, '搜索过程不触发 onPick');

  // 搜索中可主动点自定义项
  type('gpt-4');
  key('Enter');
  assert(Combo.value(input) === 'gpt-4', 'Enter 采纳置顶的自定义项');

  // 精确命中 → 无自定义项，Enter 选候选
  picked.length = 0;
  type('gpt-4o-mini');
  assert(!/combo-item free/.test(ctl.list.innerHTML), '精确命中时不出现自定义项');
  key('Enter');
  assert(Combo.value(input) === 'gpt-4o-mini' && picked[0][1] === false, 'Enter 选中候选');

  // 未输入时关闭，提示文案不得被当成值
  ctl.setValue('', '— 选择模型 —');
  ctl.open();
  ctl.close();
  assert(Combo.value(input) === '' && input.value === '', '空值关闭后仍为空');

  // 重复挂载不泄漏 document 监听器
  section('Combo 卸载 / 重复挂载');
  const before = (docHandlers.click || []).length;
  for (let i = 0; i < 5; i++) Combo.attach(input, { getOptions: () => names.map(m => ({ value: m, label: m })) });
  const after = (docHandlers.click || []).length;
  assert(after === before, '重复 attach 后 document click 监听器不增长（' + before + ' → ' + after + '）');

  const stale = [];
  const c2 = Combo.attach(input, {
    getOptions: () => [{ value: 'x1', label: 'x1' }],
    onPick: v => stale.push(v),
  });
  assert((docHandlers.click || []).length === before, '再次挂载仍只保留一个监听器');
  c2.list.innerHTML = '';
  type('x1');   // 旧实例若还在，会往同一个 list 写内容
  assert(/combo-item/.test(c2.list.innerHTML), '只有最新实例在渲染列表');
  assert(stale.length === 0, '旧实例回调不再触发');
  Combo.detach(input);
  assert((docHandlers.click || []).length === before - 1, 'detach 后监听器被摘除');
}

/* ------------------------------------------------------------------ *
 * 2. 路由弹窗（routes.html 内联脚本 + combo.js）
 * ------------------------------------------------------------------ */
function testRouteDialog() {
  section('路由弹窗：编辑必须落在同名路由上');
  installDom();

  const CHANNELS = [{
    id: 'ds1', name: 'DeepSeek', base_url: 'https://api.deepseek.com',
    models: ['gpt-4o', 'deepseek-chat', 'claude-3'],
  }];
  const ROUTES = [{ model: 'gpt-4o', channels: ['ds1'], model_map: { ds1: 'gpt-4o' }, enabled: true }];
  const posted = [];
  function respond(p) {
    if (p.startsWith('/admin/channels')) return CHANNELS;
    if (p.startsWith('/admin/routes')) return ROUTES;
    if (p.startsWith('/admin/logs/facets')) return { models: ['gpt-4o', 'deepseek-chat', 'custom-9'] };
    if (p.startsWith('/admin/api-info')) return { version: 'v1', uptime: '1s', routing: { strategy: 'order' } };
    if (p.startsWith('/admin/stats')) return {
      total_requests: 1, total_success: 1, total_failed: 0, prompt_tokens: 1, completion_tokens: 1,
      avg_latency_ms: 10, enabled_channels: 1, channel_count: 1, models: {}, uptime_seconds: 60,
      started_at: new Date().toISOString(),
    };
    return {};
  }
  global.fetch = (p, opts) => {
    if (opts && opts.method === 'POST') posted.push({ p, body: opts.body });
    const data = p.includes('/admin/routes') && opts && opts.method === 'POST'
      ? JSON.parse(opts.body) : respond(p);
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(data)) });
  };

  const html = read('internal/webui/routes.html');
  const inline = html.split('<script>').pop().split('</script>')[0];
  // app.js + combo.js + 页面内联脚本必须放在同一次 eval 里（共享 const 作用域）
  (0, eval)([read('internal/webui/static/app.js'), read('internal/webui/static/combo.js'), inline].join('\n;\n'));

  const settle = async (n) => { for (let i = 0; i < (n || 12); i++) await new Promise(r => setImmediate(r)); };
  const clickOutside = () => (docHandlers.click || []).forEach(fn => fn({ target: el('toast') }));
  const save = async () => { clickOutside(); await saveRoute(); await settle(2); };
  const models = () => posted.map(x => JSON.parse(x.body).model);

  return (async () => {
    await settle(4);

    // 编辑：原样保存 → 同名 upsert（= 更新）
    posted.length = 0;
    await openRouteDlg('gpt-4o');
    await settle();
    assert(routeModelValue() === 'gpt-4o', '编辑弹窗回填原对外模型名');
    assert(el('r_model').value === 'gpt-4o', '输入框显示原名');
    await save();
    assert(models().length === 1 && models()[0] === 'gpt-4o',
      '原样保存提交同名路由（=更新），实际 ' + JSON.stringify(models()));

    // 编辑：只搜索不确认 → 不能变成改名
    posted.length = 0;
    await openRouteDlg('gpt-4o');
    await settle();
    const inp = el('r_model');
    inp.value = 'gpt-4';
    inp.dataset.kw = 'gpt-4';
    inp.dispatch('input');
    await settle();
    inp.value = 'gpt-4';
    clickOutside();
    assert(routeModelValue() === 'gpt-4o', '搜索半截词后关闭不改名：' + routeModelValue());
    await save();
    assert(models().length === 1 && models()[0] === 'gpt-4o',
      '搜索误触后保存仍是更新，实际 ' + JSON.stringify(models()));

    // 编辑：真输入列表外的名字 → 采纳自定义名，且需确认改名
    posted.length = 0;
    let confirmed = '';
    global.confirm = msg => { confirmed = msg; return true; };
    await openRouteDlg('gpt-4o');
    await settle();
    inp.value = 'brand-new-model';
    inp.dataset.kw = 'brand-new-model';
    inp.dispatch('input');
    clickOutside();
    assert(routeModelValue() === 'brand-new-model', '零命中输入被采纳为自定义名');
    await save();
    assert(/新增一条/.test(confirmed), '改名会二次确认（说明后果）');
    assert(models().length === 1 && models()[0] === 'brand-new-model', '确认后提交新名字');

    // 取消确认 → 不提交
    posted.length = 0;
    global.confirm = () => false;
    await openRouteDlg('gpt-4o');
    await settle();
    inp.value = 'another-name';
    inp.dataset.kw = 'another-name';
    inp.dispatch('input');
    await save();
    assert(posted.length === 0, '改名取消确认时不提交');

    // 添加：自定义名直接可用（先加一个渠道，否则后端会拒绝保存）
    posted.length = 0;
    global.confirm = () => true;
    await openRouteDlg();
    await settle();
    assert(routeModelValue() === '', '添加弹窗默认留空');
    const pick2 = el('r_channelPick');
    pick2.value = 'DeepSeek';
    pick2.dispatch('input');
    pick2.dispatch('keydown', { key: 'Enter', preventDefault() {} });
    addRouteChannel();   // 选中后需点「添加渠道」
    inp.value = 'my-gateway-model';
    inp.dataset.kw = 'my-gateway-model';
    inp.dispatch('input');
    inp.dispatch('keydown', { key: 'Enter', preventDefault() {} });
    await save();
    assert(models().length === 1 && models()[0] === 'my-gateway-model',
      '添加时可直接输入自定义名，实际 ' + JSON.stringify(models()));

    // 标题随状态变化
    await openRouteDlg('gpt-4o');
    await settle();
    assert(/更新路由/.test(el('rtDlgHead').textContent), '编辑时标题标明「更新路由」');
    await openRouteDlg();
    await settle();
    assert(el('rtDlgHead').textContent === '添加路由', '添加时标题为「添加路由」');
    await copyRoute('gpt-4o');
    await settle();
    assert(/复制自/.test(el('rtDlgHead').textContent), '复制时标题标明来源');
    assert(routeModelValue() === '', '复制时对外模型名留空');
  })();
}

/* ------------------------------------------------------------------ *
 * 3. 静态约束（与 Go 测试互补：这里查文件，Go 那边查 HTTP 响应）
 * ------------------------------------------------------------------ */
function testStatic() {
  section('静态约束');
  const chatJs = read('internal/webui/static/chat.js');
  const chatHtml = read('internal/webui/chat.html');
  const idx = read('internal/webui/routes.html');

  assert(/static\/combo\.js/.test(chatHtml), 'chat 页已引入 combo.js');
  assert(!/function renderModelList|function pickModel|MODEL_LIST_MAX/.test(chatJs),
    'chat.js 不再自带一份下拉实现');
  assert(/Combo\.attach/.test(chatJs), 'chat.js 复用 Combo 组件');

  assert(!/__custom__|r_model_custom/.test(idx), '已移除 __custom__ / r_model_custom 占位方案');
  assert(/allowFree: true/.test(idx), '对外模型名启用自由输入');
  assert((idx.match(/allowFree: true/g) || []).length >= 3, '路由弹窗内 3 个可输入下拉都启用自由输入');
  assert(/id="rtDlgHead"/.test(idx) && /routeEditingModel/.test(idx), '更新/新建语义已区分');

  // 对话页连接历史
  assert(/id="connSel"/.test(chatHtml), 'chat 页提供历史连接下拉');
  assert(/function upsertConn\(/.test(chatJs) && /function removeConn\(/.test(chatJs) &&
    /function renderConns\(/.test(chatJs), 'chat.js 实现连接历史管理');
  assert(/apitoken_conns/.test(chatJs), '连接历史持久化到 localStorage（apitoken_conns）');

  // 调用日志：来源 IP / User-Agent 列
  const logsHtml = read('internal/webui/logs.html');
  assert(/来源 IP/.test(logsHtml) && /<th>User-Agent<\/th>/.test(logsHtml),
    '调用日志表含来源 IP / User-Agent 列');
  assert(/e\.client_ip/.test(logsHtml) && /e\.user_agent/.test(logsHtml),
    '日志列表行渲染 IP 与 UA（UA 截断 + 悬停全文）');
  assert(/d\.user_agent/.test(logsHtml), '调用详情展示 User-Agent');
  // 详情弹窗：复制按钮参数必须 esc，否则回复里的双引号会破坏 onclick 属性、渲染出乱码
  assert(/copyText\(' \+ esc\(JSON\.stringify\(text\)\)/.test(logsHtml),
    '详情弹窗复制按钮参数经 esc 转义');
  assert(/grid-column:1\/-1/.test(logsHtml), 'Request ID 在详情汇总中独占一行');

  // request_id 可由客户端通过 X-Request-Id 任意指定：不得拼进单引号 onclick 参数
  // （客户端传 x'+(alert(1))+'y 即可注入脚本），统一走 data-rid + this.dataset
  assert(/data-rid="' \+ esc\(e\.request_id\) \+ '"/.test(logsHtml), '日志行按钮用 data-rid 传递 request_id');
  assert(/onclick="showDetail\(this\.dataset\.rid\)"/.test(logsHtml) &&
    /onclick="copyId\(this\.dataset\.rid\)"/.test(logsHtml), '按钮通过 this.dataset.rid 取值（不再拼单引号参数）');

  // 设置页：JS 字符串里的换行必须是 \n，写成 \\n 会在确认框里显示成字面量反斜杠 n
  const settingsHtml = read('internal/webui/settings.html');
  assert(!/\\\\n/.test(settingsHtml), '设置页不再残留字面量 \\\\n（应为换行符）');
  assert(/client_keys \|\| \[\]\)\.join\('\\n'\)/.test(settingsHtml),
    '查看明文时密钥按真实换行拼接');
}

/* ------------------------------------------------------------------ *
 * 4. 数字格式化：Token 用量 ≥100 万显示为 M、≥10 亿显示为 B
 * ------------------------------------------------------------------ */
function testFmt() {
  section('数字格式化（M/B）');
  (0, eval)(read('internal/webui/static/app.js') +
    '\n;window.__fmt = fmt; window.__esc = esc;');
  const fmt = window.__fmt;
  assert(fmt(0) === '0', 'fmt(0) = 0');
  assert(fmt(999) === '999', 'fmt(999) = 999');
  assert(fmt(123456) === '123,456', 'fmt(123456) 千分位');
  assert(fmt(1234567) === '1.23M', 'fmt(1234567) = 1.23M');
  assert(fmt(2e6) === '2M', 'fmt(2e6) = 2M（去尾零）');
  assert(fmt(2.5e9) === '2.5B', 'fmt(2.5e9) = 2.5B');
  assert(fmt(null) === '0', 'fmt(null) = 0');

  // 详情弹窗复制按钮：JSON.stringify 的引号必须经 esc 转义，
  // 否则回复内容含双引号时会截断 onclick 属性、渲染出乱码（回归）
  const esc = window.__esc;
  const text = '他说"你好" <b> & 100% \\ done';
  const btn = '<button onclick="copyText(' + esc(JSON.stringify(text)) + ')">复制</button>';
  const m = btn.match(/^<button onclick="copyText\(([\s\S]*)\)">复制<\/button>$/);
  const decoded = m && m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  assert(!!m && JSON.parse(decoded) === text, '含引号的回复不再破坏复制按钮的 onclick 结构');

  // esc 必须同时转义单引号：按钮普遍把值拼进 onclick="fn('...')"，
  // 客户端可控内容（如 X-Request-Id）含单引号即可截断属性注入脚本
  const xss = esc(`x'+(alert(1))+'y`);
  assert(xss.indexOf("'") === -1 && xss.indexOf('&#39;') !== -1,
    'esc 转义单引号，阻断 onclick 属性注入：' + xss);
}

/* ------------------------------------------------------------------ *
 * 5. 对话页连接历史：保存去重、下拉回填、删除
 * ------------------------------------------------------------------ */
function testChatConns() {
  section('对话页连接历史');
  // chat.js 依赖 app.js 的 esc（不同 eval 间 const 不共享，这里显式注入）
  (0, eval)('var esc = window.__esc; var toast = function(){};' +
    read('internal/webui/static/chat.js'));
  const conns = () => JSON.parse(localStorage.getItem('apitoken_conns') || '[]');

  // 保存两条连接
  el('base').value = 'http://a.example.com:8080';
  el('key').value = 'sk-a';
  window.saveConn();
  el('base').value = 'http://b.example.com';
  el('key').value = 'sk-b';
  window.saveConn();
  assert(conns().length === 2 && conns()[0].base === 'http://b.example.com',
    '最近连接的排在最前');
  assert(el('connSel').innerHTML.indexOf('a.example.com') !== -1, '下拉渲染出历史连接');

  // 同一地址再次保存 = 去重更新，不会重复条目
  window.saveConn();
  assert(conns().length === 2, '按地址去重，不重复条目');
  assert(conns()[0].key === 'sk-b', '重复保存会更新密钥');

  // 选中历史 → 回填输入框并设为当前连接
  el('base').value = '';
  el('key').value = '';
  window.pickConn('http://a.example.com:8080');
  assert(el('base').value === 'http://a.example.com:8080' && el('key').value === 'sk-a',
    '选中历史连接回填地址与密钥');

  // 删除
  el('connSel').value = 'http://a.example.com:8080';
  window.delConn();
  assert(conns().length === 1 && conns()[0].base === 'http://b.example.com',
    '删除选中历史连接');
}

/* ------------------------------------------------------------------ *
 * 6. 用量趋势图：鼠标/触屏悬浮显示该小时的完整明细
 * ------------------------------------------------------------------ */
function testTrendTip() {
  section('用量趋势图悬浮明细');
  installDom(); // 换新 DOM，避免复用前面用例留下的节点

  // Canvas 在 Node 里不存在，这里放一个只记录调用的替身
  const ops = [];
  const ctxStub = new Proxy({}, {
    get: (_t, k) => (k === 'createLinearGradient'
      ? () => ({ addColorStop() {} })
      : (...args) => {
        ops.push(k + ':' + args.map(a => (typeof a === 'number'
          ? Math.round(a * 100) / 100 : String(a))).join(','));
      }),
    set: () => true,
  });
  const create = document.createElement;
  document.createElement = tag => {
    const node = create(tag);
    if (String(tag).toLowerCase() === 'canvas') {
      node.getContext = () => ctxStub;
      node.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 200 });
    }
    return node;
  };
  global.getComputedStyle = () => ({ getPropertyValue: () => '#2f81f7' });

  (0, eval)(read('internal/webui/static/app.js'));

  // ts 为该小时起点，10 月 15 日 08/09/10 点三点，中间那个带失败
  const mk = (hour, requests, success, failed, pin, pout, lat) => {
    const d = new Date(2026, 9, 15, hour, 0, 0, 0);
    return { ts: Math.floor(d.getTime() / 1000), requests, success, failed,
      prompt_tokens: pin, completion_tokens: pout, total_latency_ms: lat };
  };
  const series = [
    mk(8, 100, 98, 2, 5000, 1200, 32000),
    mk(9, 200, 190, 10, 9000, 2500, 60000),
    mk(10, 0, 0, 0, 0, 0, 0),
  ];

  const host = el('trendReq');
  host.id = 'trendReq';
  host.clientWidth = 600;
  window.renderTrend('trendReq', series, { metric: 'requests' });

  const cv = host.children.find(c => String(c.tagName) === 'CANVAS');
  assert(!!cv, '趋势图渲染出 canvas');
  assert(cv.className === 'trend-canvas', 'canvas 带上 trend-canvas 样式类');

  // padL=50 / padR=14 / 宽 600 / 3 点 → x = 50、318、586
  const tip = h => {
    const t = h.querySelector('.chart-tip');
    return { html: t ? t.innerHTML : '', shown: !!(t && t.classList.contains('on')) };
  };
  assert(!tip(host).shown, '未悬浮时不显示明细');

  cv.dispatch('mousemove', { clientX: 318 });
  const t1 = tip(host);
  assert(t1.shown, '鼠标移到数据点上显示明细');
  assert(/09:00 – 10:00/.test(t1.html), '明细给出该小时的时间区间');
  assert(/请求 200 次/.test(t1.html), '明细主指标跟随图表口径（请求次数）');
  assert(/成功<\/span><b>190</.test(t1.html), '明细含成功数');
  assert(/tip-err/.test(t1.html) && /失败<\/span><b>10</.test(t1.html), '有失败时失败数标红');
  assert(/9,000 \/ 2,500/.test(t1.html), '明细含输入 / 输出 token');
  assert(/300 ms/.test(t1.html), '明细含平均延迟（总延迟 ÷ 请求数）');
  assert(ops.some(o => o.indexOf('moveTo:318,18') === 0), '悬浮位置画出竖向对齐线');

  // 鼠标不在点上 → 取最近的一个小时
  cv.dispatch('mousemove', { clientX: 20 });
  assert(/08:00/.test(tip(host).html), '鼠标不在点上时取最近的一个小时');

  // 移动端没有 mousemove，触屏也要能看
  cv.dispatch('touchstart', { touches: [{ clientX: 318 }] });
  assert(/09:00/.test(tip(host).html), '触屏 touchstart 也能查看明细');

  // 空档小时：显示 0 次、延迟为 -，且不标红
  cv.dispatch('mousemove', { clientX: 586 });
  const t2 = tip(host);
  assert(/请求 0 次/.test(t2.html) && /平均延迟<\/span><b>-/.test(t2.html), '空档小时显示 0 次、延迟为 -');
  assert(t2.html.indexOf('tip-err') === -1, '无失败时不标红');

  cv.dispatch('mouseleave');
  assert(!tip(host).shown, '鼠标移出趋势图后明细消失');

  // Token 图：主指标换成输入+输出 token
  const host2 = el('trendToken');
  host2.id = 'trendToken';
  host2.clientWidth = 600;
  window.renderTrend('trendToken', series, { metric: 'tokens' });
  const cv2 = host2.children.find(c => String(c.tagName) === 'CANVAS');
  cv2.dispatch('mousemove', { clientX: 318 });
  assert(/Token 用量 11,500/.test(tip(host2).html), 'Token 图的主指标为输入+输出 token');
}

/* ------------------------------------------------------------------ */
(async () => {
  installDom();
  (0, eval)(read('internal/webui/static/combo.js'));
  testCombo();
  await testRouteDialog();
  testStatic();
  testFmt();
  testChatConns();
  testTrendTip();
  console.log('\n通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  process.exit(failed ? 1 : 0);
})();