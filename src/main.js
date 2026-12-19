const { app, BrowserWindow, BrowserView, ipcMain, dialog, session, shell, Menu, Tray, clipboard, desktopCapturer, globalShortcut, net, protocol, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const { execFile, spawn } = require('child_process');
const os = require('os');

// ==================== EPIPE / 未捕获异常防护（v1.3.85） ====================
// 从终端/后台脚本启动时，若 stdout 管道断开（终端被关、重定向进程退出），
// addLog 里的 console.log 会抛 EPIPE → uncaughtException → Electron 弹
// 「A JavaScript error occurred in the main process」错误框，且每条新日志再弹一次，
// 表现为"关也关不掉"。这里三层防护：
// 1) stdout/stderr 挂 error 监听，EPIPE 不再升级为未捕获异常；
for (const stream of [process.stdout, process.stderr]) {
  if (stream && typeof stream.on === 'function') {
    stream.on('error', (err) => {
      if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED' || err.code === 'ERR_STREAM_WRITE_AFTER_END')) return;
      throw err;
    });
  }
}
// 2) 全局 uncaughtException 兜底：记录到内存日志（不写控制台，避免再次触发 EPIPE），
//    弹窗不再出现；非 EPIPE 的严重异常仍记入日志供排查。
process.on('uncaughtException', (err) => {
  try {
    const msg = (err && (err.stack || err.message)) || String(err);
    runtimeLogs.push(`[${new Date().toLocaleString('zh-CN')}] [CRASH-GUARD] ${msg}`);
    if (runtimeLogs.length > MAX_LOG_LINES) runtimeLogs = runtimeLogs.slice(-MAX_LOG_LINES);
  } catch (e) {}
});
process.on('unhandledRejection', (err) => {
  try {
    const msg = (err && (err.stack || err.message)) || String(err);
    runtimeLogs.push(`[${new Date().toLocaleString('zh-CN')}] [CRASH-GUARD] unhandledRejection: ${msg}`);
    if (runtimeLogs.length > MAX_LOG_LINES) runtimeLogs = runtimeLogs.slice(-MAX_LOG_LINES);
  } catch (e) {}
});

// 内置翻译总开关：内置翻译（EdgeTranslate/MyMemory 直连）成为"翻译引擎"之一。
// 仅当用户选择的翻译引擎为"内置"（settings.translationEngine === 'builtin'）时才会实际触发，
// 避免与"沉浸式翻译"等扩展引擎同时生效（每次只用一个引擎）。
const BUILTIN_TRANSLATE_ENABLED = true;

// ==================== 注册自定义特权协议（必须在 app ready 之前） ====================
// wx-local: 用于代理 https://localhost.weixin.qq.com 请求，绕过 Chromium PNA 限制
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'wx-local',
    privileges: {
      standard: true,
      secure: true,
      bypassCSP: true,
      allowServiceWorkers: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

// 启用 Chrome 实验性特性，提高网页兼容性
app.commandLine.appendSwitch('enable-features', 'CSSContainerQueries,CSSLayers,CSSHasPseudoClass');
app.commandLine.appendSwitch('enable-blink-features', 'CSSContainerQueries,CSSLayers,CSSHasPseudoClass');
// 禁用 Private Network Access 限制，允许公网页面访问本地网络（微信客户端检测需要）
// Chromium 148 需要禁用更多 PNA 相关特性
app.commandLine.appendSwitch('disable-features', 'IsolateOrigins,site-per-process,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults,PrivateNetworkAccess,PrivateNetworkAccessForWorkers,PrivateNetworkAccessForIframes,ThirdPartyCookieDeprecation,TrackingProtection3pcd,ThirdPartyStoragePartitioning');
app.commandLine.appendSwitch('disable-web-security');
app.commandLine.appendSwitch('allow-insecure-localhost');
app.commandLine.appendSwitch('allow-running-insecure-content');

// 提高下载性能：增加每个域名的最大并发连接数（默认6，改为16）
app.commandLine.appendSwitch('max-connections-per-server', '16');

// 修复跨域iframe兼容性（千问等阿里系网站需要）
app.commandLine.appendSwitch('disable-site-isolation-trials', 'true');
app.commandLine.appendSwitch('allow-file-access-from-files', 'true');
app.commandLine.appendSwitch('allow-cross-origin-auth-prompt', 'true');
app.commandLine.appendSwitch('disable-renderer-backgrounding', 'true');
app.commandLine.appendSwitch('no-sandbox', 'true');

// 允许本地 HTTPS 自签名证书（微信客户端检测需要访问 https://localhost.weixin.qq.com）
app.commandLine.appendSwitch('ignore-certificate-errors');

// ==================== 运行日志系统 ====================
const MAX_LOG_LINES = 5000;
let runtimeLogs = [];
let logAutoClear = false;
let logSeq = 0; // 日志单调递增序号（运行时快照变更检测用）

function addLog(level, message, details = '') {
  const timestamp = new Date().toLocaleString('zh-CN');
  const logEntry = `[${timestamp}] [${level}] ${message} ${details}`;
  runtimeLogs.push(logEntry);
  logSeq++;
  if (runtimeLogs.length > MAX_LOG_LINES) {
    runtimeLogs = runtimeLogs.slice(-MAX_LOG_LINES);
  }
  try { console.log(logEntry); } catch (e) {}
}

function getLogs() {
  return runtimeLogs.join('\n');
}

function clearLogs() {
  runtimeLogs = [];
  addLog('INFO', '日志已手动清除');
}

// ==================== 微信小店专用诊断日志（wxshop.log） ====================
// 独立成文件：排查"小店打不开/白屏"时只看这一个文件就够了，不用在几十万行运行日志里翻。
// 记录范围：小店域名的导航/服务器重定向/请求Cookie名/响应状态与Set-Cookie/页面控制台报错/
// 壳页探测结果/自动登录尝试的每一步。超过3MB自动轮换为 wxshop.old.log。
let wxShopLogFileWarned = false;
function wxShopLog(stage, details = '') {
  try {
    const timestamp = new Date().toLocaleString('zh-CN');
    const line = `[${timestamp}] [${stage}] ${details}`;
    runtimeLogs.push(`[WXSHOP] ${line}`);
    logSeq++;
    if (runtimeLogs.length > MAX_LOG_LINES) {
      runtimeLogs = runtimeLogs.slice(-MAX_LOG_LINES);
    }
    const dir = path.join(dataPath, 'logs');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    const file = path.join(dir, 'wxshop.log');
    try {
      const st = fs.statSync(file);
      if (st.size > 3 * 1024 * 1024) {
        try { fs.unlinkSync(path.join(dir, 'wxshop.old.log')); } catch (e) {}
        fs.renameSync(file, path.join(dir, 'wxshop.old.log'));
      }
    } catch (e) {}
    fs.appendFileSync(file, line + '\n');
  } catch (e) {
    if (!wxShopLogFileWarned) {
      wxShopLogFileWarned = true;
      addLog('WARN', 'WXSHOP日志写入失败', e.message);
    }
  }
}

// ==================== 第三方站点网络抓包（netlog.log） ====================
// 用途：排查"某个网页的功能到底调了什么接口、返回了什么"（如美图设计室的视频去水印）。
// 双层记录：
//   ① 元数据（session.webRequest）：所有白名单域名的请求/完成状态，二进制上传下载也看得到；
//   ② 接口返回体（页面内 fetch/XHR 钩子）：只抓 json/text，单条截断，定位接口参数与返回字段。
// 只对下列域名生效，日常浏览零影响；超过 8MB 自动轮换为 netlog.old.log。
const NETLOG_DOMAINS = ['meitu.com', 'meitudata.com', 'designkit.cn'];
let netLogFileWarned = false;

function isNetLogUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    return NETLOG_DOMAINS.some(d => url.indexOf(d) !== -1);
  } catch (e) { return false; }
}

function netLog(stage, details = '') {
  try {
    const timestamp = new Date().toLocaleString('zh-CN');
    const line = `[${timestamp}] [${stage}] ${details}`;
    runtimeLogs.push(`[NETLOG] ${line}`);
    logSeq++;
    if (runtimeLogs.length > MAX_LOG_LINES) runtimeLogs = runtimeLogs.slice(-MAX_LOG_LINES);
    const dir = path.join(dataPath, 'logs');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    const file = path.join(dir, 'netlog.log');
    try {
      const st = fs.statSync(file);
      if (st.size > 8 * 1024 * 1024) {
        try { fs.unlinkSync(path.join(dir, 'netlog.old.log')); } catch (e) {}
        fs.renameSync(file, path.join(dir, 'netlog.old.log'));
      }
    } catch (e) {}
    fs.appendFileSync(file, line + '\n');
  } catch (e) {
    if (!netLogFileWarned) {
      netLogFileWarned = true;
      addLog('WARN', 'NETLOG日志写入失败', e.message);
    }
  }
}

// 页面内钩子：包装 fetch / XHR，把 url、method、请求体摘要、状态码、返回体(截断)缓存在 window.__netlog。
// 由主进程定时取走写盘。脚本是字符串，因为要在页面主世界执行（页面代码才能被包到）。
const NETLOG_HOOK_JS = `(function () {
  if (window.__netlogInstalled) return 'exists';
  window.__netlogInstalled = true;
  window.__netlog = window.__netlog || [];
  var push = function (o) { try { if (window.__netlog.length < 3000) window.__netlog.push(o); } catch (e) {} };
  var clip = function (s, n) {
    try { s = (typeof s === 'string') ? s : JSON.stringify(s); } catch (e) { return ''; }
    if (!s) return '';
    return s.length > n ? s.slice(0, n) + '…(' + s.length + ')' : s;
  };
  var of = window.fetch;
  if (of) {
    window.fetch = function (input, init) {
      var url = (typeof input === 'string') ? input : ((input && input.url) || '');
      var method = (init && init.method) || (input && input.method) || 'GET';
      var body = '';
      try {
        if (init && init.body) {
          if (typeof init.body === 'string') body = clip(init.body, 1500);
          else if (window.FormData && init.body instanceof window.FormData) {
            var ks = []; init.body.forEach(function (v, k) { ks.push(k + (v && v.size ? ':' + v.size + 'B' : '')); });
            body = 'FormData{' + ks.slice(0, 30).join(',') + '}';
          } else if (init.body.type) body = '[' + init.body.type + ',' + (init.body.size || 0) + 'B]';
          else body = Object.prototype.toString.call(init.body);
        }
      } catch (e) {}
      var t0 = Date.now();
      return of.apply(this, arguments).then(function (r) {
        try {
          var ct = r.headers.get('content-type') || '';
          if (/json|text|xml/i.test(ct)) {
            r.clone().text().then(function (t) {
              push({ t: 'fetch', u: url, m: method, s: r.status, q: body, r: clip(t, 4000), ms: Date.now() - t0 });
            }).catch(function () {});
          } else {
            push({ t: 'fetch', u: url, m: method, s: r.status, q: body, r: '[' + ct + ']', ms: Date.now() - t0 });
          }
        } catch (e) {}
        return r;
      }, function (e) { push({ t: 'fetch', u: url, m: method, e: String(e) }); throw e; });
    };
  }
  var X = window.XMLHttpRequest;
  if (X) {
    var open = X.prototype.open, send = X.prototype.send;
    X.prototype.open = function (m, u) { this.__nl = { m: m, u: String(u) }; return open.apply(this, arguments); };
    X.prototype.send = function (b) {
      var rec = this.__nl || {}; var q = ''; var self = this; var t0 = Date.now();
      try {
        if (typeof b === 'string') q = clip(b, 1500);
        else if (b && window.FormData && b instanceof window.FormData) {
          var ks = []; b.forEach(function (v, k) { ks.push(k); }); q = 'FormData{' + ks.slice(0, 30).join(',') + '}';
        } else if (b) q = Object.prototype.toString.call(b);
      } catch (e) {}
      this.addEventListener('load', function () {
        var r = '';
        try { if (/json|text|xml/i.test(self.getResponseHeader('content-type') || '')) r = clip(self.responseText, 4000); } catch (e) {}
        push({ t: 'xhr', u: rec.u, m: rec.m, s: self.status, q: q, r: r, ms: Date.now() - t0 });
      });
      return send.apply(this, arguments);
    };
  }
  // sendBeacon（离页上报/埋点常用）
  if (navigator.sendBeacon) {
    var ob = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (u, d) {
      try { push({ t: 'beacon', u: String(u), m: 'POST', q: (typeof d === 'string') ? clip(d, 800) : '[' + Object.prototype.toString.call(d) + ']' }); } catch (e) {}
      return ob(u, d);
    };
  }
  // WebSocket：记录连接与收到的文本帧（进度/任务推送常走这里）
  var WS = window.WebSocket;
  if (WS) {
    var WSF = function (url, protos) {
      var w = protos ? new WS(url, protos) : new WS(url);
      try {
        push({ t: 'ws-open', u: String(url), m: 'WS', s: '' });
        w.addEventListener('message', function (ev) {
          var d = ev && ev.data;
          var txt = (typeof d === 'string') ? clip(d, 1500) : '[' + Object.prototype.toString.call(d) + ']';
          push({ t: 'ws-msg', u: String(url), m: 'WS', r: txt });
        });
      } catch (e) {}
      return w;
    };
    WSF.prototype = WS.prototype;
    ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function (k) { try { WSF[k] = WS[k]; } catch (e) {} });
    window.WebSocket = WSF;
  }
  return 'ok';
})()`;

// 把页面钩子收集到的记录写进 netlog.log
function netLogWriteRows(rows) {
  if (!Array.isArray(rows)) return;
  for (const r of rows) {
    if (!r || !isNetLogUrl(r.u)) continue;
    const status = (r.s === undefined || r.s === null || r.s === '') ? (r.e || '') : r.s;
    const q = r.q ? ' | 请求:' + r.q : '';
    const body = r.r ? ' | 返回:' + r.r : '';
    const ms = r.ms ? ' | ' + r.ms + 'ms' : '';
    netLog('API', `${r.t} ${r.m || ''} ${status} ${String(r.u).substring(0, 400)}${q}${body}${ms}`);
  }
}

// 给一个网页（含全部子 frame，编辑器类站点常在 iframe 里发接口）装钩子 + 定时取走缓存
const netLogTimers = new Map();
async function netLogDrainAll(wc) {
  if (!wc || wc.isDestroyed()) return;
  let frames = [];
  try { frames = wc.mainFrame.framesInSubtree; } catch (e) { frames = []; }
  for (const f of frames) {
    try { await f.executeJavaScript(NETLOG_HOOK_JS, true); } catch (e) {}
    try {
      const rows = await f.executeJavaScript('(window.__netlog ? window.__netlog.splice(0, 300) : [])', true);
      netLogWriteRows(rows);
    } catch (e) {}
  }
}

// 第三条通道：CDP Network 域。
// 页面钩子抓不到的情况（用 Request 对象发起 fetch 拿不到 body、请求在 Service Worker/worker 里发、
// 子 frame 钩子注入失败）在这里兜底：requestWillBeSent 带 postData，responseReceived + loadingFinished
// 取 JSON/text 返回体。只对白名单域名挂，离开页面即销毁。
const netLogCdps = new Set();
const netLogCdpWatch = new Map();
function installNetLogCdp(wc) {
  if (!wc || wc.isDestroyed() || netLogCdps.has(wc.id)) return;
  try { wc.debugger.attach('1.3'); } catch (e) { return; }
  netLogCdps.add(wc.id);
  try { wc.debugger.sendCommand('Network.enable', { maxPostDataSize: 65536 }).catch(() => {}); } catch (e) {}
  wc.debugger.on('message', async (event, method, params) => {
    try {
      if (method === 'Network.requestWillBeSent') {
        const r = params.request || {};
        if (!isNetLogUrl(r.url)) return;
        if (r.postData) {
          netLog('CDP-REQ', `${r.method} ${String(r.url).substring(0, 300)} | 请求:${String(r.postData).substring(0, 2500)}`);
        }
      } else if (method === 'Network.responseReceived') {
        const resp = params.response || {};
        if (!isNetLogUrl(resp.url)) return;
        if (!/json|text\/plain/i.test(resp.mimeType || '')) return;
        if (netLogCdpWatch.size > 300) netLogCdpWatch.clear();
        netLogCdpWatch.set(params.requestId, resp.url);
      } else if (method === 'Network.loadingFinished') {
        const url = netLogCdpWatch.get(params.requestId);
        if (!url) return;
        netLogCdpWatch.delete(params.requestId);
        const body = await wc.debugger.sendCommand('Network.getResponseBody', { requestId: params.requestId });
        if (body && body.body) {
          const txt = body.base64Encoded ? `(base64 ${body.body.length}B)` : String(body.body).substring(0, 4000);
          netLog('CDP-RES', `${String(url).substring(0, 300)} | 返回:${txt}`);
        }
      }
    } catch (e) {}
  });
  try {
    wc.once('destroyed', () => {
      netLogCdps.delete(wc.id);
      try { wc.debugger.detach(); } catch (e) {}
    });
  } catch (e) {}
}

function installNetLogHook(wc) {
  if (!wc || wc.isDestroyed()) return;
  try { wc.executeJavaScript(NETLOG_HOOK_JS, true).catch(() => {}); } catch (e) {}
  installNetLogCdp(wc);
  if (netLogTimers.has(wc.id)) return;
  const timer = setInterval(() => {
    if (wc.isDestroyed()) { clearInterval(timer); netLogTimers.delete(wc.id); return; }
    netLogDrainAll(wc).catch(() => {});
  }, 2500);
  netLogTimers.set(wc.id, timer);
  netLogDrainAll(wc).catch(() => {});
}

// 判定一个 URL 是否属于微信小店诊断范围（小店站点本体 + 登录/业务接口 + 小店静态资源域）
function isWxShopDebugUrl(url) {
  return typeof url === 'string' && (
    url.indexOf('store.weixin.qq.com') !== -1 ||
    url.indexOf('shop-faas') !== -1 ||
    url.indexOf('mmecnodelogin') !== -1 ||
    url.indexOf('mmec.wxqcloud.qq.com.cn') !== -1
  );
}

// 小店CDN异常标记：mmec.wxqcloud.qq.com.cn 的资源出现 >=500 响应时置位。
// 实测（2026-12-02）：磁盘缓存把一次 514 错误响应连同其缓存头一起存了下来，
// 之后每次加载都直接命中缓存里的错误页 → 小店所有 JS/CSS 加载失败 → 页面全白；
// 同机直连/干净环境都是 200，clearCache() 后立即恢复 200。故检测到即清缓存自愈。
let wxShopCdnBrokenPending = false;

// 从 Cookie 头/对象生成"名字=值前6位"的摘要（避免把完整票据写进日志）
function summarizeCookiePairs(pairs) {
  return (pairs || []).map(p => p.replace(/=.*$/, m => '=' + String(m.slice(1 + m.indexOf('='))).slice(0, 6) + '…')).join('; ');
}

// 【重要结论（2026-12-02 实测）】store.weixin.qq.com 域里的 user_token=b_0000…、compass_*、biz_* 等
// Cookie 起初被怀疑是"广告/SSO污染的伪登录票据"，但清掉磁盘缓存里的 514 毒条目后，带着这些 Cookie
// 小店全部业务接口返回 200 并进入 #/dashboard——它们（至少部分）就是小店自己的登录票据！
// 因此恢复逻辑绝不能自动删除任何 Cookie；若未来确认某条 Cookie 确属污染，需先人工核对再处理。

// ==================== 微信 Edge CDP 代理 ====================
// 背景（实测结论，2026-07-26）：
// 1) 微信4.x本地服务(localhost.weixin.qq.com:14013等)在TLS层校验调用进程，仅放行真实签名的
//    浏览器进程（如真实msedge.exe）；Node.js/curl/本浏览器进程直连均被RST(SSL_HANDSHAKE_ERROR)。
// 2) Chromium 139+ 对"公网页面→本地回环"请求强制执行本地网络访问(LNA/loopbackNetwork)检查，
//    未授权时预检直接失败(LocalNetworkAccessPermissionDenied)。
// 3) 微信服务器对 check-login 的 CORS 仅放行 Origin: https://open.weixin.qq.com。
// 解决方案：启动真实 Edge headless（微软签名，通过微信进程校验），浏览器级 CDP 授予
// loopbackNetwork 权限（绕过 LNA），在 open.weixin.qq.com 源页面中转发请求（满足 CORS）。
const wxEdgeProxy = {
  edgeProc: null,
  pageWs: null,
  msgId: 0,
  pending: new Map(),
  starting: null,
  cdpPort: 0,

  findEdgeExe() {
    const candidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      process.env['ProgramFiles(x86)'] ? process.env['ProgramFiles(x86)'] + '\\Microsoft\\Edge\\Application\\msedge.exe' : null,
      process.env.ProgramFiles ? process.env.ProgramFiles + '\\Microsoft\\Edge\\Application\\msedge.exe' : null
    ].filter(Boolean);
    for (const p of candidates) {
      try { if (fs.existsSync(p)) return p; } catch (e) {}
    }
    return null;
  },

  httpJson(port, reqPath) {
    return new Promise((resolve, reject) => {
      const http = require('http');
      http.get({ host: '127.0.0.1', port, path: reqPath }, (res) => {
        let b = '';
        res.on('data', c => b += c);
        res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
      }).on('error', reject);
    });
  },

  async ensureStarted() {
    if (this.pageWs && this.pageWs.readyState === 1) return true;
    if (this.starting) return this.starting;
    this.starting = this._start()
      .then(ok => { this.starting = null; return ok; })
      .catch((e) => { addLog('WX-EDGE', '启动异常', e.message); this.starting = null; return false; });
    return this.starting;
  },

  async _start() {
    const exe = this.findEdgeExe();
    if (!exe) { addLog('WX-EDGE', '未找到Edge安装', 'Edge通道不可用'); return false; }
    // v1.3.85：去掉"正在调用系统 Edge"的 toast 提示（用户反馈不需要）
    const { spawn } = require('child_process');
    const profileDir = path.join(app.getPath('userData'), 'edge-wx-proxy');
    // 每次启动重建干净 profile（历史版本可能写入过 BLOCK 权限，必须清掉）
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
    try { fs.mkdirSync(profileDir, { recursive: true }); } catch (e) {}
    // 执行上下文页面：open.weixin.qq.com 源（满足微信服务器 CORS 的 ACAO 限制）
    const originPage = 'https://open.weixin.qq.com/connect/qrconnect?appid=wx708c87b4f90c2b12&scope=snsapi_login&redirect_uri=https%3A%2F%2Fsso.e.qq.com%2Flogin%2Fcallback&state=proxy&login_type=jssdk&self_redirect=true';
    this.edgeProc = spawn(exe, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--mute-audio', '--disable-sync',
      '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWarn,LocalNetworkAccess',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profileDir,
      originPage
    ], { stdio: 'ignore', windowsHide: true });
    this.edgeProc.on('exit', () => {
      addLog('WX-EDGE', 'Edge进程退出', '下次请求时自动重启');
      this.edgeProc = null;
      if (this.pageWs) { try { this.pageWs.close(); } catch (e) {} }
      this.pageWs = null;
    });
    addLog('WX-EDGE', 'Edge已启动', 'pid=' + this.edgeProc.pid);

    // 等待 DevToolsActivePort 文件（端口自动分配，从该文件读取）
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    let port = 0;
    for (let i = 0; i < 50; i++) {
      await new Promise(r => setTimeout(r, 200));
      try {
        port = parseInt(fs.readFileSync(portFile, 'utf8').split('\n')[0].trim(), 10);
        if (port > 0) break;
      } catch (e) {}
      if (!this.edgeProc) return false;
    }
    if (!port) { addLog('WX-EDGE', 'DevTools端口获取失败', ''); return false; }
    this.cdpPort = port;

    // 浏览器级会话：授予 loopbackNetwork 权限（绕过 LNA 检查，实测必需的权限名）
    try {
      const ver = await this.httpJson(port, '/json/version');
      const bws = new WebSocket(ver.webSocketDebuggerUrl);
      await new Promise((res, rej) => { bws.onopen = res; bws.onerror = rej; });
      const bid = 1001;
      const gp = await new Promise((resolve) => {
        bws.onmessage = (ev) => {
          try { const m = JSON.parse(ev.data); if (m.id === bid) resolve(m); } catch (e) {}
        };
        // 【关键】只授 localNetworkAccess！多传 'loopbackNetwork'（无效权限名）
        // 会导致 profile 里 loopback_network 被写成 BLOCK（实测踩过的坑）
        bws.send(JSON.stringify({ id: bid, method: 'Browser.grantPermissions', params: { origin: 'https://open.weixin.qq.com', permissions: ['localNetworkAccess'] } }));
        setTimeout(() => resolve({ error: 'timeout' }), 5000);
      });
      try { bws.close(); } catch (e) {}
      addLog('WX-EDGE', 'loopbackNetwork授权', gp.error ? ('失败:' + JSON.stringify(gp.error)) : '成功');
    } catch (e) {
      addLog('WX-EDGE', '授权异常', e.message);
    }

    // 等待并连接 open.weixin.qq.com 源页面
    let page = null;
    for (let i = 0; i < 25; i++) {
      await new Promise(r => setTimeout(r, 400));
      try {
        const targets = await this.httpJson(port, '/json/list');
        page = targets.find(t => t.type === 'page' && t.url.indexOf('open.weixin.qq.com') !== -1);
        if (page) break;
      } catch (e) {}
    }
    if (!page) { addLog('WX-EDGE', '未找到源页面', ''); return false; }
    this.pageWs = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { this.pageWs.onopen = res; this.pageWs.onerror = rej; });
    this.pageWs.onmessage = (ev) => {
      try {
        const m = JSON.parse(ev.data);
        if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
      } catch (e) {}
    };
    this.pageWs.onclose = () => { this.pageWs = null; };
    addLog('WX-EDGE', 'CDP通道就绪', page.url.substring(0, 60));
    return true;
  },

  cdp(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.pageWs || this.pageWs.readyState !== 1) { reject(new Error('cdp_not_ready')); return; }
      const id = ++this.msgId;
      this.pending.set(id, resolve);
      this.pageWs.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('cdp_timeout')); } }, 10000);
    });
  },

  // 通过 Edge 页面上下文发起请求，返回 {ok,status,body} 或 {ok:false,error}
  async wxFetch(url, method, headersObj, bodyText) {
    const ok = await this.ensureStarted();
    if (!ok) return { ok: false, error: 'edge_proxy_unavailable' };
    const expr = '(async()=>{try{const r=await fetch(' + JSON.stringify(url) + ',{method:' + JSON.stringify(method || 'POST') + ',headers:' + JSON.stringify(headersObj || {}) + (bodyText ? ',body:' + JSON.stringify(bodyText) : '') + '});const t=await r.text();return{ok:true,status:r.status,body:t,contentType:r.headers.get("content-type")};}catch(e){return{ok:false,error:String(e&&e.message||e)};}})()';
    const result = await this.cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    const val = result && result.result && result.result.result ? result.result.result.value : null;
    if (!val) return { ok: false, error: 'cdp_no_result' };
    return val;
  },

  stop() {
    if (this.pageWs) { try { this.pageWs.close(); } catch (e) {} this.pageWs = null; }
    if (this.edgeProc) { try { this.edgeProc.kill(); } catch (e) {} this.edgeProc = null; }
  }
};

// ==================== 广告拦截规则 ====================
const AD_BLOCK_RULES = [
  '*://*.doubleclick.net/*',
  '*://*.googleadservices.com/*',
  '*://*.googlesyndication.com/*',
  '*://*.google-analytics.com/*',
  '*://*.facebook.com/tr/*',
  '*://*.googletagmanager.com/*',
  '*://*.amazon-adsystem.com/*',
  '*://*.scorecardresearch.com/*',
  '*://*.quantserve.com/*',
  '*://connect.facebook.net/*',
  '*://platform.twitter.com/*',
  '*://*.outbrain.com/*',
  '*://*.taboola.com/*',
  '*://*.mgid.com/*',
  '*://*.revcontent.com/*',
  '*://*.criteo.com/*',
  '*://*.adroll.com/*',
];

// ==================== v2.10.0 广告规则预编译缓存（性能根治）====================
// 旧实现：每个请求 × 每条规则都做 5 次字符串 replace + new RegExp。
// 过滤器挂在 *://*/* 上 → 一个重页面几百个请求 ×（17 条内置 + 用户自标记可达数百条）
// = 每次加载数万次正则编译，主进程 CPU 打满，期间切标签/地址栏/右键菜单全部排队，
// 用户体感就是"整个浏览器卡住、点了没反应"。
// 现改为：规则变更时预编译一次，请求时只做 regex.test（纳秒级）。
let _adBuiltinRegexes = null;      // 内置规则编译结果
let _adCustomRegexes = null;       // 自定义 urlPattern 编译结果
let _adCustomSignature = '';       // 自定义规则签名（变化才重建）

function _wildcardToRegex(rule) {
  const p = rule
    .replace(/\*\:\/\//g, 'https?://')
    .replace(/\*\./g, '([a-zA-Z0-9-]+\.)*')
    .replace(/\.\*/g, '\.([a-zA-Z0-9-]+)*')
    .replace(/\*/g, '.*')
    .replace(/\//g, '\\/');
  try { return new RegExp(p, 'i'); } catch (e) { return null; }
}

function _getBuiltinAdRegexes() {
  if (!_adBuiltinRegexes) {
    _adBuiltinRegexes = AD_BLOCK_RULES.map(_wildcardToRegex).filter(Boolean);
  }
  return _adBuiltinRegexes;
}

function _getCustomAdRegexes() {
  const rules = globalState.customAdRules || [];
  // 轻量签名：长度 + 每条 urlPattern 的长度/首尾字符（能感知增删改，避免每次全量 join）
  let sig = String(rules.length);
  for (const r of rules) {
    const p = (r && r.urlPattern) || '';
    sig += '|' + p.length + ':' + (p ? p.charCodeAt(0) : 0) + ':' + (p ? p.charCodeAt(p.length - 1) : 0);
  }
  if (sig !== _adCustomSignature) {
    _adCustomSignature = sig;
    _adCustomRegexes = rules
      .filter(r => r && r.urlPattern)
      .map(r => { try { return new RegExp(r.urlPattern, 'i'); } catch (e) { return null; } })
      .filter(Boolean);
  }
  return _adCustomRegexes;
}

/** 自定义规则变更后调用，强制下次请求重建缓存 */
function invalidateAdRuleCache() {
  _adCustomSignature = '';
  _adCustomRegexes = null;
}

function isAdUrl(url) {
  if (!globalState.settings.adblockEnabled) return false;
  for (const regex of _getBuiltinAdRegexes()) {
    if (regex.test(url)) {
      addLog('ADBLOCK', '拦截广告', url);
      return true;
    }
  }
  for (const regex of _getCustomAdRegexes()) {
    if (regex.test(url)) {
      addLog('ADBLOCK', '拦截自定义广告', url);
      return true;
    }
  }
  return false;
}

// ==================== 全局状态 ====================
const globalState = {
  tabs: new Map(),
  activeTabId: null,
  tabCounter: 0,
  bookmarks: [],
  history: [],
  downloads: new Map(),
  customAdRules: [],  // 用户自定义广告规则（CSS选择器 + URL模式）
  settings: {
    homepage: 'https://www.baidu.com',
    searchEngine: 'baidu',
    downloadPath: path.join(app.getPath('downloads'), '超级浏览器下载'),
    darkMode: false,
    privacyMode: false,
    adblockEnabled: true,
    mediaSniffingEnabled: true,
    fontSize: 16,
    proxyServer: ''
  },
  mediaUrls: new Map(),
  mediaSizeCache: new Map(), // URL → file size (bytes) from response headers, used when video-element sniffing doesn't have size
  isQuitting: false,
  lastPageCloseSignal: 0, // 最近一次页面脚本触发关闭的时间戳（区分用户点X与页面冒泡关闭）
  savedTabs: null
};

const dataPath = path.join(app.getPath('userData'), 'browser-data');
if (!fs.existsSync(dataPath)) fs.mkdirSync(dataPath, { recursive: true });

// ==================== 退出日志系统（v1.3.81） ====================
// 目标：任何退出都要留下可查的详细日志。
// 1) 正常退出：before-quit 时写详细退出报告（exit-latest.log + 时间戳归档），并打 clean-exit 标记；
// 2) 异常退出（崩溃/断电/强杀）：没有 clean-exit 标记，下次启动报警提示；
//    每 30 秒的运行时快照（runtime-latest.log）保留崩溃前的最后日志；
// 3) 退出前延迟 3 秒（EXIT_DELAY_MS）再真正退出进程，确保日志完整落盘。
//    同步写几 MB 日志实测仅需几十毫秒，3 秒足够宽裕；
// 4) 退出不再清除日志，仅用户在日志面板手动清除。
const logsDir = path.join(dataPath, 'logs');
if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
const CLEAN_EXIT_MARKER = path.join(logsDir, 'clean-exit.txt');
const EXIT_LOG_LATEST = path.join(logsDir, 'exit-latest.log');
const RUNTIME_SNAPSHOT = path.join(logsDir, 'runtime-latest.log');
const EXIT_DELAY_MS = 3000;
const appStartTime = Date.now();
let exitPrepared = false;
let lastSnapshotSeq = -1;

// 启动即检查上次退出是否干净（读完即删标记，本次若崩溃下次能检出）
try {
  if (fs.existsSync(CLEAN_EXIT_MARKER)) {
    const lastExitInfo = (fs.readFileSync(CLEAN_EXIT_MARKER, 'utf8').split('\n')[0] || '').trim();
    addLog('EXIT', '上次为正常退出', lastExitInfo);
    fs.unlinkSync(CLEAN_EXIT_MARKER);
  } else {
    addLog('WARN', '上次未正常退出（疑似崩溃/断电/强杀）', `崩溃前日志见 ${RUNTIME_SNAPSHOT}`);
  }
} catch (e) {}

function getUptimeStr() {
  const sec = Math.floor((Date.now() - appStartTime) / 1000);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${h}时${m}分${s}秒（共${sec}秒）`;
}

function buildExitReport(reason) {
  const now = new Date();
  const mem = process.memoryUsage();
  const mb = (n) => (n / 1024 / 1024).toFixed(1) + 'MB';
  const lines = [];
  lines.push('================ 飞毛腿浏览器 退出详细日志 ================');
  lines.push(`退出时间: ${now.toLocaleString('zh-CN')}`);
  lines.push(`退出触发点: ${reason}`);
  lines.push(`是否用户主动退出(isQuitting): ${globalState.isQuitting}`);
  lines.push(`运行时长: ${getUptimeStr()}`);
  lines.push(`版本: v${app.getVersion()} | Electron ${process.versions.electron} | Chromium ${process.versions.chrome} | Node ${process.versions.node}`);
  lines.push(`平台: ${process.platform} ${process.arch} | PID: ${process.pid}`);
  lines.push('');
  lines.push('-------- 窗口状态 --------');
  try {
    const wins = BrowserWindow.getAllWindows();
    lines.push(`窗口总数: ${wins.length} | mainWindow存在: ${!!mainWindow} | mainWindow已销毁: ${mainWindow ? mainWindow.isDestroyed() : 'N/A'}`);
    wins.forEach(w => {
      let t = '';
      try { t = w.getTitle(); } catch (e) {}
      lines.push(`  窗口#${w.id} title="${t}" destroyed=${w.isDestroyed()} visible=${w.isVisible()}`);
    });
  } catch (e) { lines.push(`  窗口状态采集失败: ${e.message}`); }
  lines.push('');
  lines.push('-------- 标签页状态 --------');
  try {
    lines.push(`标签数: ${globalState.tabs.size} | 活动标签: ${globalState.activeTabId}`);
    for (const [id, tab] of globalState.tabs) {
      lines.push(`  ${id} | loading=${tab.loading} | title="${tab.title}" | url=${tab.url}`);
    }
  } catch (e) { lines.push(`  标签状态采集失败: ${e.message}`); }
  lines.push('');
  lines.push('-------- 内存状态 --------');
  lines.push(`进程内存: rss=${mb(mem.rss)} heapUsed=${mb(mem.heapUsed)} heapTotal=${mb(mem.heapTotal)} external=${mb(mem.external || 0)}`);
  lines.push(`系统内存: 可用=${mb(os.freemem())} / 总计=${mb(os.totalmem())}`);
  lines.push('');
  lines.push('-------- 关键事件摘录（QUIT-DIAG / CLOSE-FIX / BLOCK / ERROR / WARN，最近200条）--------');
  const keyLines = runtimeLogs.filter(l => /QUIT-DIAG|CLOSE-FIX|BLOCK|\[ERROR\]|\[WARN\]/.test(l)).slice(-200);
  if (keyLines.length === 0) lines.push('  （无）');
  else keyLines.forEach(l => lines.push('  ' + l));
  lines.push('');
  lines.push(`-------- 完整运行日志（共 ${runtimeLogs.length} 条）--------`);
  lines.push(getLogs());
  lines.push('================ 退出日志结束 ================');
  return lines.join('\n');
}

function writeExitLog(reason) {
  try {
    const report = buildExitReport(reason);
    // 固定文件名：下次启动/排查时直接看这个
    fs.writeFileSync(EXIT_LOG_LATEST, report, 'utf8');
    // 时间戳归档，最多保留 10 份
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    fs.writeFileSync(path.join(logsDir, `exit-${ts}.log`), report, 'utf8');
    const archives = fs.readdirSync(logsDir).filter(f => /^exit-\d{8}-\d{6}\.log$/.test(f)).sort();
    while (archives.length > 10) {
      try { fs.unlinkSync(path.join(logsDir, archives.shift())); } catch (e) {}
    }
    // 干净退出标记（内容含摘要，供下次启动读取）
    fs.writeFileSync(CLEAN_EXIT_MARKER, `${now.toLocaleString('zh-CN')} 正常退出（${reason}），详细日志: ${EXIT_LOG_LATEST}\n`, 'utf8');
    addLog('EXIT', '退出日志已写盘', `${EXIT_LOG_LATEST}（${report.length} 字节），${EXIT_DELAY_MS / 1000} 秒后正式退出`);
  } catch (e) {
    try { console.log('写退出日志失败: ' + (e && e.message)); } catch (e2) {}
  }
}

function writeRuntimeSnapshot() {
  try {
    if (logSeq === lastSnapshotSeq) return;
    lastSnapshotSeq = logSeq;
    fs.writeFileSync(RUNTIME_SNAPSHOT, getLogs(), 'utf8');
  } catch (e) {}
}

function loadData() {
  try {
    const bp = path.join(dataPath, 'bookmarks.json');
    const hp = path.join(dataPath, 'history.json');
    const sp = path.join(dataPath, 'settings.json');
    const dp = path.join(dataPath, 'downloads.json');
    const mp = path.join(dataPath, 'media-urls.json');
    const tp = path.join(dataPath, 'tabs-session.json');
    const ap = path.join(dataPath, 'custom-ad-rules.json');
    if (fs.existsSync(bp)) globalState.bookmarks = JSON.parse(fs.readFileSync(bp, 'utf8'));
    if (fs.existsSync(hp)) globalState.history = JSON.parse(fs.readFileSync(hp, 'utf8'));
    if (fs.existsSync(sp)) globalState.settings = { ...globalState.settings, ...JSON.parse(fs.readFileSync(sp, 'utf8')) };
    if (fs.existsSync(dp)) {
      const downloads = JSON.parse(fs.readFileSync(dp, 'utf8'));
      globalState.downloads = new Map((Array.isArray(downloads) ? downloads : []).map(download => {
        const safeDownload = { ...download };
        if (safeDownload.state === 'progressing') safeDownload.state = 'interrupted';
        safeDownload.paused = false;
        return [safeDownload.id, safeDownload];
      }));
    }
    if (fs.existsSync(mp)) {
      const mediaEntries = JSON.parse(fs.readFileSync(mp, 'utf8'));
      globalState.mediaUrls = new Map(Array.isArray(mediaEntries) ? mediaEntries : []);
    }
    if (fs.existsSync(tp)) {
      globalState.savedTabs = JSON.parse(fs.readFileSync(tp, 'utf8'));
      addLog('SESSION', '加载会话标签页', `${globalState.savedTabs.length} 个`);
    }
    if (fs.existsSync(ap)) {
      globalState.customAdRules = JSON.parse(fs.readFileSync(ap, 'utf8'));
      addLog('ADBLOCK', '加载自定义广告规则', `${globalState.customAdRules.length} 条`);
    }
    // v2.9.1: 加载广告标记回收站 + 补齐稳定序号
    loadDeletedAdRules();
    // v2.12.0: 加载已删除规则墓碑（防内置默认规则重启复活）
    loadAdRuleTombstones();
    ensureAdRuleSeqs();
  } catch (e) { addLog('ERROR', '加载数据失败', e.message); }
}

// ==================== 广告标记：稳定序号 + 回收站（v2.9.1） ====================
// seq 是每条标记的永久编号：删除后序号留空不复用（1,2,3,4,6,7），
// 用户可以按序号逐条排查是哪条标记导致的页面异常，配合"恢复上个标记"随时反悔。
let adRuleSeqCounter = 1;
function ensureAdRuleSeqs() {
  try {
    const rules = globalState.customAdRules || [];
    rules.forEach(rule => {
      if (typeof rule.seq !== 'number') rule.seq = adRuleSeqCounter++;
      else if (rule.seq >= adRuleSeqCounter) adRuleSeqCounter = rule.seq + 1;
    });
  } catch (e) {}
}

// 回收站：最近删除的标记，支持连续"恢复上个标记"，最多保留 30 条
let deletedAdRulesStack = [];
const DELETED_AD_RULES_MAX = 30;
function loadDeletedAdRules() {
  try {
    const dp = path.join(dataPath, 'custom-ad-rules-deleted.json');
    if (fs.existsSync(dp)) deletedAdRulesStack = JSON.parse(fs.readFileSync(dp, 'utf8')) || [];
  } catch (e) { deletedAdRulesStack = []; }
}
function saveDeletedAdRules() {
  try {
    fs.writeFileSync(path.join(dataPath, 'custom-ad-rules-deleted.json'), JSON.stringify(deletedAdRulesStack.slice(-DELETED_AD_RULES_MAX), null, 2), 'utf8');
  } catch (e) {}
}

// v2.12.0: 已删除规则墓碑 —— seedDefaultAdRules 每次启动都按"当前列表"去重重种内置默认规则，
// 用户删掉的内置规则(如千川 notice-container)会被当成"新人缺的规则"重新加回 = 删除后重启复活。
// 墓碑永久记录删除过的 selector|domain 键，播种时跳过；撤销恢复/重新手动标记不受影响。
let deletedAdRuleTombstones = new Set();
function loadAdRuleTombstones() {
  try {
    const tp = path.join(dataPath, 'custom-ad-rules-tombstones.json');
    if (fs.existsSync(tp)) deletedAdRuleTombstones = new Set(JSON.parse(fs.readFileSync(tp, 'utf8')) || []);
  } catch (e) { deletedAdRuleTombstones = new Set(); }
}
function saveAdRuleTombstones() {
  try {
    fs.writeFileSync(path.join(dataPath, 'custom-ad-rules-tombstones.json'), JSON.stringify([...deletedAdRuleTombstones]), 'utf8');
  } catch (e) {}
}
function tombstoneAdRules(rules) {
  try {
    let changed = false;
    (rules || []).forEach(r => {
      if (r && r.selector) {
        const key = r.selector + '|' + String(r.domain || '*').split(':')[0];
        if (!deletedAdRuleTombstones.has(key)) { deletedAdRuleTombstones.add(key); changed = true; }
      }
    });
    if (changed) saveAdRuleTombstones();
  } catch (e) {}
}

function saveTabsSession() {
  try {
    const tabs = [];
    globalState.tabs.forEach((tab) => {
      // 关键：优先从 webContents 取实时 URL/title（覆盖 SPA 页内跳转 replaceState/pushState，
      // 例如千川改日期筛选后 URL 变化但不触发整页加载），tab.url 字段可能停留在旧值
      let url = tab.url, title = tab.title;
      try {
        if (tab.webContents && !tab.webContents.isDestroyed()) {
          url = tab.webContents.getURL() || url;
          title = tab.webContents.getTitle() || title;
        }
      } catch (e) { /* webContents 已销毁，用字段值兜底 */ }
      tabs.push({
        url: url,
        title: title,
        favicon: tab.favicon,
        zoomLevel: tab.zoomLevel || 0
      });
    });
    fs.writeFileSync(path.join(dataPath, 'tabs-session.json'), JSON.stringify(tabs));
  } catch (e) { addLog('ERROR', '保存会话失败', e.message); }
}

// 页内导航（SPA replaceState/pushState）后的防抖保存，避免高频写盘
let saveTabsTimer = null;
function scheduleSaveTabsSession() {
  if (saveTabsTimer) return;
  saveTabsTimer = setTimeout(() => {
    saveTabsTimer = null;
    saveTabsSession();
  }, 2000);
}

// 深色模式CSS和函数（全局，确保createTab中did-finish-load可以调用）
const darkModeCSS = `
  html {
    filter: invert(1) hue-rotate(180deg);
  }
  img, video, canvas, svg, picture, iframe {
    filter: invert(1) hue-rotate(180deg);
  }
`;

function applyDarkModeToTab(tab, enabled) {
  if (!tab.webContents || tab.webContents.isDestroyed()) return;
  if (enabled) {
    tab.webContents.executeJavaScript(`
      if (!document.getElementById('__feimaotui_dark_mode__')) {
        var s = document.createElement('style');
        s.id = '__feimaotui_dark_mode__';
        s.textContent = ${JSON.stringify(darkModeCSS)};
        document.head.appendChild(s);
      }
    `).catch(() => {});
  } else {
    tab.webContents.executeJavaScript(`
      var s = document.getElementById('__feimaotui_dark_mode__');
      if (s) s.remove();
    `).catch(() => {});
  }
}

// ==================== v2.10.0 数据落盘：防抖 + 异步 ====================
// 旧实现：saveData() 同步写 8 个 JSON，且被下载进度/媒体嗅探/广告标记等高频路径调用。
// 下载进行中时主进程每隔几毫秒就要序列化整本历史 + 全部媒体URL并阻塞写盘 → 窗口卡死。
// 现改为：默认只排一个 800ms 防抖任务，用 fs.promises 异步写；退出时 flushSaveDataSync() 同步落盘。
const SAVE_DEBOUNCE_MS = 800;
let _saveTimer = null;

function _writeAllDataFiles(write) {
  ensureAdRuleSeqs(); // v2.9.1: 新入库的标记自动补永久序号
  write('bookmarks.json', JSON.stringify(globalState.bookmarks));
  write('history.json', JSON.stringify(globalState.history.slice(-1000)));
  write('settings.json', JSON.stringify(globalState.settings));
  write('downloads.json', JSON.stringify(Array.from(globalState.downloads.values()).slice(-500)));
  write('media-urls.json', JSON.stringify(Array.from(globalState.mediaUrls.entries())));
  write('custom-ad-rules.json', JSON.stringify(globalState.customAdRules || []));
  saveDeletedAdRules();
  saveTabsSession();
}

/** 异步写单文件（失败仅记日志，不阻塞主流程） */
function _asyncWriteDataFile(file, content) {
  fs.promises.writeFile(path.join(dataPath, file), content).catch(e => {
    try { addLog('ERROR', '异步保存失败', file + ': ' + e.message); } catch (_) { /* ignore */ }
  });
}

/** 防抖保存：高频调用只重置定时器，不做任何 I/O，不阻塞主进程 */
function saveData() {
  if (globalState.isQuitting) return;   // 退出流程由 flushSaveDataSync() 负责
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try { _writeAllDataFiles(_asyncWriteDataFile); }
    catch (e) { addLog('ERROR', '保存数据失败', e.message); }
  }, SAVE_DEBOUNCE_MS);
}

/** 立即同步落盘（仅退出/关键节点使用） */
function flushSaveDataSync() {
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  try {
    _writeAllDataFiles((file, content) => fs.writeFileSync(path.join(dataPath, file), content));
  } catch (e) { addLog('ERROR', '保存数据失败(同步)', e.message); }
}

// 千川全域投放页的日期筛选（dr=YYYY-MM-DD,YYYY-MM-DD）存在 URL 但用户改页面筛选时不更新 URL，
// 隔天恢复会话拿到的是旧日期。恢复时自动把 dr 替换为当天，开机直接看当天数据
// v2.37.0: overall-prom 页的日期参数名是 dateRange（不是 dr），此前只改 dr 导致全域投放页
// 隔天恢复仍是昨天的日期（实测 tabs-session.json 中 overall-prom 带 dateRange=2026-12-18,2026-12-18）
function refreshQianchuanDateParam(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== 'qianchuan.jinritemai.com') return url;
    const now = new Date();
    const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const today = fmt(now);
    const todayDr = `${today},${today}`;
    let changed = false;
    for (const name of ['dr', 'dateRange']) {
      const v = u.searchParams.get(name);
      if (!v || !/^\d{4}-\d{2}-\d{2},\d{4}-\d{2}-\d{2}$/.test(v) || v === todayDr) continue;
      u.searchParams.set(name, todayDr);
      changed = true;
      addLog('SESSION', '千川日期跟进今天', `${name}: ${v} -> ${todayDr}`);
    }
    return changed ? u.toString() : url;
  } catch (e) { return url; }
}

// v2.17.0: 腾讯广告(ad.qq.com)自动把日期筛成今天。
// 用户书签里的 URL 不带日期参数，站点就回落到"上次使用"的旧区间，每次打开都是旧数据。
// 日期参数名来自站点自身前端代码(admanage 主包): URL 追加 &start_date=YYYY-MM-DD&end_date=YYYY-MM-DD
function refreshAdqqDateParam(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)ad\.qq\.com$/i.test(u.hostname)) return url;
    // 仅投放管理后台页面(/atlas/<账户ID>/...)
    if (!/^\/atlas\//i.test(u.pathname)) return url;
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const s = u.searchParams.get('start_date');
    const e = u.searchParams.get('end_date');
    if (s === today && e === today) return url;   // 已是今天, 原样返回
    u.searchParams.set('start_date', today);
    u.searchParams.set('end_date', today);
    addLog('NAV', '腾讯广告日期跟进今天', `${s || '无'}~${e || '无'} -> ${today}`);
    return u.toString();
  } catch (e) { return url; }
}

// 统一的"站点日期参数刷新"入口: 千川 dr + 腾讯广告 start_date/end_date
function refreshSiteDateParams(url) {
  return refreshAdqqDateParam(refreshQianchuanDateParam(url));
}

let mainWindow = null;
let tray = null;
const TOP_OFFSET = 112;
const PANEL_WIDTH = 380;
let overflowReserveHeight = 0; // 展开书签弹层打开时，给 BrowserView 让出的竖向空间
let rightPanelOpen = false;
const processedDownloadItems = new WeakSet();
const recentDownloadKeys = new Map();
const downloadItems = new Map();
const pendingMediaDownloads = new Map();
const DUPLICATE_DOWNLOAD_WINDOW_MS = 2500;
const PENDING_MEDIA_FALLBACK_WINDOW_MS = 30000;
let downloadListenerRegistered = false;

// ==================== 创建主窗口 ====================
function createMainWindow() {
  addLog('INFO', '开始创建主窗口');

  // 恢复上次会话的标签页（在窗口创建前执行，确保渲染进程启动时标签已存在）
  // 记录恢复的标签页ID：窗口显示后自动重载一次（关机重启后恢复的页面经常白屏，需手动刷新才出来）
  const restoredTabIds = [];
  if (globalState.savedTabs && globalState.savedTabs.length > 0 && globalState.tabs.size === 0) {
    addLog('SESSION', '开始恢复会话', `${globalState.savedTabs.length} 个标签页`);
    globalState.savedTabs.forEach((savedTab, index) => {
      const restoredUrl = refreshSiteDateParams(savedTab.url);
      const restoredId = createTab(restoredUrl, {
        active: index === globalState.savedTabs.length - 1,
        title: savedTab.title
      });
      if (restoredId) restoredTabIds.push(restoredId);
    });
    globalState.savedTabs = null;
    addLog('SESSION', '会话恢复完成');
  }

  // 主窗口显示后，错开自动刷新恢复的标签页（等效用户手动逐个点刷新）
  let restoredTabsReloaded = false;
  function scheduleRestoredTabsReload() {
    if (restoredTabsReloaded || restoredTabIds.length === 0) return;
    restoredTabsReloaded = true;
    const ids = restoredTabIds.splice(0);
    addLog('SESSION', '自动刷新恢复的标签页', `${ids.length} 个`);
    ids.forEach((id, i) => {
      setTimeout(() => {
        try {
          const t = globalState.tabs.get(id);
          if (t && t.webContents && !t.webContents.isDestroyed()) {
            t.webContents.reload();
            addLog('SESSION', '自动刷新', t.url || id);
          }
        } catch (e) {
          addLog('ERROR', '自动刷新恢复标签页失败', e.message);
        }
      }, 1500 + i * 800); // 窗口显示1.5秒后开始，每800ms一个，避免瞬间并发挤爆网络
    });
  }

  // 隐藏默认菜单栏，F12 快捷键独立注册
  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: '飞毛腿浏览器',
    icon: path.join(__dirname, '../build/icon.png'),
    // Windows 使用原生标题栏
    frame: true,
    titleBarStyle: 'default',
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload', 'preload.js'),
      webSecurity: true,
      sandbox: false
    }
  });

  const indexPath = path.join(__dirname, 'renderer', 'index.html');
  addLog('INFO', '加载渲染页面', indexPath);

  // 检查文件是否存在
  if (!fs.existsSync(indexPath)) {
    addLog('ERROR', 'index.html 不存在', indexPath);
  }

  // 使用 loadURL 而不是 loadFile，兼容性更好
  const fileUrl = 'file://' + indexPath.replace(/\\/g, '/');
  mainWindow.loadURL(fileUrl);

  // 监听文件拖入 → 自动导入书签
  mainWindow.webContents.session.on('will-download', (event, item, webContents) => {
    handleDownload(event, item, webContents);
  });
  // 使用 webContents 的 file-drop-for-security 来处理拖入的书签文件
  mainWindow.on('will-prevent-unload', (event) => {});
  // 监听 preload 发来的关闭按钮诊断信息
  // v1.3.83：页面主世界 window.close 桩被调用时，经 preload(DOM事件跨世界) 转发到此。
  // 行为对齐 Chrome：只关闭发起调用的标签页（可见反馈），主窗口/浏览器不退出；
  // 同时记录页面关闭信号，若后续主窗口仍被冒泡关闭（历史bug链路），3秒守卫会拦截。
  ipcMain.on('page-close-attempt', (event) => {
    globalState.lastPageCloseSignal = Date.now();
    let targetId = null;
    for (const [id, t] of globalState.tabs) {
      if (t.webContents === event.sender) { targetId = id; break; }
    }
    if (targetId) {
      addLog('CLOSE-FIX', '页面调用 window.close(关闭对应标签页)', `${targetId}，浏览器保持运行`);
      closeTab(targetId);
    } else {
      addLog('CLOSE-FIX', '页面调用 window.close(未找到对应标签页)', `senderId=${event.sender.id}`);
    }
  });
  ipcMain.on('close-btn-diag', (event, url, data) => {
    try {
      const items = JSON.parse(data);
      items.forEach(item => addLog('CLOSE-BTN', '关闭按钮诊断', `url=${url} ${item}`));
    } catch(e) {
      addLog('CLOSE-BTN', '关闭按钮诊断', `url=${url} data=${data}`);
    }
  });

  // 监听 preload 发来的关闭按钮修复信息
  ipcMain.on('close-btn-fix', (event, payload) => {
    try {
      const candidates = payload.candidates || [];
      const fixed = payload.fixed || 0;
      const href = payload.href || '';
      addLog('CLOSE-FIX', '修复统计', `href=${href} fixed=${fixed}`);
      candidates.forEach(item => addLog('CLOSE-FIX', '候选元素', item));
    } catch(e) {
      addLog('CLOSE-FIX', '修复信息异常', e.message || 'unknown');
    }
  });

  // 监听渲染进程发来的拖入文件事件
  ipcMain.on('file-dropped', async (event, filePath) => {
    try {
      const lowerPath = String(filePath || '').toLowerCase();
      if (!lowerPath.endsWith('.json') && !lowerPath.endsWith('.html') && !lowerPath.endsWith('.htm')) return;
      const content = fs.readFileSync(filePath, 'utf8');
      const imported = parseBookmarkFile(content, filePath);
      if (!imported || imported.length === 0) return;
      const existingUrls = new Set(globalState.bookmarks.map(b => b.url));
      let addedCount = 0;
      let duplicateCount = 0;
      imported.forEach(item => {
        if (existingUrls.has(item.url)) { duplicateCount++; return; }
        existingUrls.add(item.url);
        globalState.bookmarks.push({
          id: `bookmark-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          url: item.url, title: item.title || item.url,
          folder: item.folder || '导入书签', createdAt: Date.now()
        });
        addedCount++;
      });
      saveData();
      addLog('BOOKMARK', '拖入导入书签', `新增 ${addedCount} 个，重复 ${duplicateCount} 个`);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('bookmarks-imported', { added: addedCount, duplicated: duplicateCount });
      }
    } catch (e) {
      addLog('ERROR', '拖入导入书签失败', e.message);
    }
  });

  // 设置超时，如果 did-finish-load 不触发，强制显示窗口
  const loadTimeout = setTimeout(() => {
    addLog('WARN', '页面加载超时，强制显示窗口');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      scheduleRestoredTabsReload();
      setTimeout(() => {
        if (globalState.tabs.size === 0) {
          createTab();
        }
      }, 500);
    }
  }, 3000);

  mainWindow.webContents.on('did-finish-load', () => {
    clearTimeout(loadTimeout);
    addLog('INFO', '渲染页面加载完成');
    mainWindow.show();
    scheduleRestoredTabsReload();
    addLog('INFO', '主窗口已显示');
    if (process.env.NODE_ENV === 'development') {
      mainWindow.webContents.openDevTools();
    }
    setTimeout(() => {
      if (globalState.tabs.size === 0) {
        createTab();
        addLog('INFO', '初始标签页已创建');
      }
    }, 300);

  });

  // 注册全局 F12 / Ctrl+Shift+I 快捷键打开/关闭当前标签页的开发者工具
  // 在窗口创建后立即注册，确保快捷键可用
  let devToolsShortcutRegistered = false;
  function toggleActiveTabDevTools() {
    try {
      var activeTab = globalState.tabs.get(globalState.activeTabId);
      var wc = null;
      if (activeTab && activeTab.view && activeTab.view.webContents && !activeTab.view.webContents.isDestroyed()) {
        wc = activeTab.view.webContents;
      } else {
        wc = mainWindow.webContents;
      }
      if (wc && !wc.isDestroyed()) {
        if (wc.isDevToolsOpened()) {
          wc.closeDevTools();
        } else {
          wc.openDevTools({ mode: 'right' });
        }
      }
    } catch(e) {
      addLog('DEVTOOLS', '切换开发者工具失败', e.message || 'unknown');
    }
  }
  if (!devToolsShortcutRegistered) {
    const f12Ok = globalShortcut.register('F12', toggleActiveTabDevTools);
    const csiOk = globalShortcut.register('CommandOrControl+Shift+I', toggleActiveTabDevTools);
    devToolsShortcutRegistered = true;
    addLog('INFO', 'F12快捷键注册', f12Ok ? '成功' : '失败');
    addLog('INFO', 'Ctrl+Shift+I快捷键注册', csiOk ? '成功' : '失败');
  }

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    clearTimeout(loadTimeout);
    addLog('ERROR', '渲染页面加载失败', `${errorDescription} (${errorCode}) URL: ${validatedURL}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });

  // 监听控制台消息
  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    const levels = ['debug', 'log', 'warn', 'error'];
    addLog('RENDERER', `[${levels[level] || 'log'}] ${message}`, `${sourceId}:${line}`);
  });

  // v2.10.0 resize 节流：原先每个 resize 事件都 setBounds 一次，拖拽窗口边缘时明显卡顿，
  // 改为 60ms 合并一次（主进程无 rAF，用 setTimeout 节流）
  let _resizeThrottle = null;
  mainWindow.on('resize', () => {
    if (!globalState.activeTabId) return;
    if (_resizeThrottle) return;
    _resizeThrottle = setTimeout(() => {
      _resizeThrottle = null;
      try { resizeActiveTab(); } catch (e) {}
    }, 60);
  });

  mainWindow.on('close', (event) => {
    // v1.3.82 恢复并增强 v1.3.48 守卫（曾在 v1.3.64 重导入时丢失，充值成功页「返回」偶尔全退的根因）：
    // - 页面脚本触发的关闭（3 秒内有页面关闭信号：window.close 桩上报 / webContents 异常销毁）
    //   → 非正常关闭，preventDefault 拦截，浏览器保持运行，仅记日志；
    // - 用户点 X（无页面关闭信号）→ 正常退出；
    // - 托盘「退出」/ 程序主动退出（isQuitting=true）→ 正常退出。
    if (!globalState.isQuitting) {
      const sinceSignal = Date.now() - (globalState.lastPageCloseSignal || 0);
      if (sinceSignal < 3000) {
        event.preventDefault();
        globalState.lastPageCloseSignal = 0;
        addLog('CLOSE-FIX', '非正常关闭被拦截(浏览器保持运行)', `页面关闭信号于 ${Math.round(sinceSignal)}ms 前触发；确需退出请用托盘「退出」`);
        return;
      }
      // v1.3.84：光标归因兜底 —— 页面 window.close 可能绕过注入桩（注入竞态/子frame调用）
      // 直达主窗口（实测：腾讯广告充值回调页 midasCallback.html 返回时全退）。
      // 此时无页面关闭信号，但并非用户点X。原生标题栏的X按钮固定在窗口右上角：
      // 光标不在右上角(约100x80区域) → 判定为页面冒泡关闭，拦截；
      // 光标在右上角 → 判定为用户点X，正常退出。
      let cursorAtX = false;
      try {
        const cp = screen.getCursorScreenPoint();
        const wb = mainWindow.getBounds();
        cursorAtX = (cp.x >= wb.x + wb.width - 100) && (cp.y <= wb.y + 80);
      } catch (e) { cursorAtX = false; }
      if (!cursorAtX) {
        event.preventDefault();
        addLog('CLOSE-FIX', '页面关闭请求绕过桩被拦截(光标不在X按钮区域,浏览器保持运行)', '页面 window.close 竞态绕过；确需退出请点X或用托盘「退出」');
        return;
      }
      addLog('QUIT-DIAG', 'mainWindow close(光标在X区域,视为用户点X,正常退出)', '');
      globalState.isQuitting = true;
    } else {
      addLog('QUIT-DIAG', 'mainWindow close(主动退出,放行)', 'isQuitting=true');
    }
    saveData();
    // 正常关闭时清除会话文件，下次启动不恢复标签页
    // 只有断电/强制关机时 tabs-session.json 才会保留
    try {
      const sessionFile = path.join(dataPath, 'tabs-session.json');
      if (fs.existsSync(sessionFile)) {
        fs.unlinkSync(sessionFile);
        addLog('SESSION', '正常关闭，清除会话文件');
      }
    } catch (e) {
      addLog('ERROR', '清除会话文件失败', e.message);
    }
    // v1.3.81 起退出不再清除日志（仅用户在日志面板手动清除），退出日志由 before-quit 统一写盘
    if (tray) {
      tray.destroy();
      tray = null;
    }
    app.quit();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  setupSession();
  return mainWindow;
}

// ==================== 关键修复：三栏布局后的BrowserView尺寸计算 ====================
function resizeActiveTab() {
  updateBrowserViewLayout();
}

function updateBrowserViewLayout() {
  if (!mainWindow || mainWindow.isDestroyed() || !globalState.activeTabId) return;
  const tab = globalState.tabs.get(globalState.activeTabId);
  if (!tab || !tab.view) return;
  const bounds = mainWindow.getContentBounds();
  // 三栏布局：标签栏(36) + 工具栏(44) + 书签栏(32) = 112px
  // 右侧面板是 renderer DOM，BrowserView 是原生层，会压住 DOM。
  // 所以面板打开时必须主动缩小 BrowserView，给右侧 DOM 面板让出空间。
  const reservedRightWidth = rightPanelOpen ? PANEL_WIDTH : 0;
  const viewWidth = Math.max(320, bounds.width - reservedRightWidth);
  // 展开书签弹层是 renderer DOM，需要一个不被 BrowserView 遮挡的竖向空间，
  // 因此弹层打开时把 BrowserView 整体下移到 TOP_OFFSET + overflowReserveHeight
  const top = TOP_OFFSET + overflowReserveHeight;
  tab.view.setBounds({
    x: 0,
    y: top,
    width: viewWidth,
    height: bounds.height - top
  });
  addLog('TAB', '调整BrowserView尺寸', `x:0, y:${top}, w:${viewWidth}, h:${bounds.height - top}, rightPanel:${rightPanelOpen}, overflowReserve:${overflowReserveHeight}`);
}

function getWheelDirection(inputEvent) {
  const candidates = [
    inputEvent.wheelTicksY,
    inputEvent.deltaY,
    inputEvent.wheelDeltaY,
    inputEvent.y
  ];
  const raw = candidates.find(value => typeof value === 'number' && value !== 0);
  if (typeof raw !== 'number') return 0;
  // Electron 的 wheelTicksY 向上滚动通常为正数，向下为负数；
  // DOM 的 deltaY 则常见为向上负、向下正，所以这里按字段分别处理。
  if (typeof inputEvent.wheelTicksY === 'number' && inputEvent.wheelTicksY !== 0) {
    if (inputEvent.wheelTicksY > 0) return 1;
    return -1;
  }
  if (raw < 0) return 1;
  return -1;
}

function normalizeFontSize(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 16;
  return Math.max(8, Math.min(28, Math.round(parsed)));
}

function applyFontSizeToTab(tab) {
  if (!tab || !tab.webContents || tab.webContents.isDestroyed()) return;
  // v1.3.85: 改用 Chromium 文本缩放（webFrame.setTextZoomFactor，在 preload 中执行）。
  // 旧方案注入 html { font-size: Npx !important } 会破坏微云等 rem 布局站点
  // （默认 html font-size:100px 被改成 16px 后整页塌缩成横条、登录框跑到顶部）。
  const fontSize = normalizeFontSize(globalState.settings.fontSize);
  const factor = fontSize / 16;
  try {
    tab.webContents.send('feimaotui-font-zoom-changed', factor);
  } catch (e) {}
}

// preload 在每个页面（含子框架）加载时通过 sendSync 获取当前字号倍率，
// 保证页面首帧渲染前文本缩放已生效（等效 Chrome「字体大小」设置的行为）。
ipcMain.on('feimaotui-get-font-zoom', (event) => {
  event.returnValue = normalizeFontSize(globalState.settings.fontSize) / 16;
});

// v1.5.1: 标记广告规则 CSS 统一生成（三处注入点共用，收敛重复逻辑）
// 宽松版选择器（v1.5.1）: 去掉 :nth-child/:nth-of-type 的完整 class 链。
// 精确版要求兄弟位置完全一致，SPA"两段式异步插入"的中间态（外壳已插入、子层未插入）
// 不匹配 → 外壳可见几百毫秒 = 闪现（test-flash-modal.js 实锤 675 帧）。
// 宽松版仅依赖 class 组合（构建产物哈希/语义类，刷新间稳定），外壳一出生就被摁住。
function looseSelectorOf(sel) {
  const loose = String(sel)
    .replace(/:nth-(child|of-type)\(\d+\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return loose && loose !== sel ? loose : '';
}
function buildAdblockCss() {
  if (!globalState.settings.adblockEnabled) return '';
  const rules = globalState.customAdRules || [];
  if (rules.length === 0) return '';
  const lines = new Set();
  const DECL = ' { display: none !important; visibility: hidden !important; height: 0 !important; overflow: hidden !important; }';
  for (const r of rules) {
    if (!r.selector) continue;
    lines.add(r.selector + DECL);
    const loose = looseSelectorOf(r.selector);
    if (loose) lines.add(loose + DECL);
  }
  return [...lines].join('\n');
}

ipcMain.on('feimaotui-get-adblock-css', (event) => {
  try {
    event.returnValue = buildAdblockCss();
  } catch (e) {
    event.returnValue = '';
  }
});

// v2.1.0: 弹窗类规则追加"点击站点自带关闭按钮"——让站点自己清理遮罩/portal/弹窗状态。
// 只做 CSS 隐藏时，卡片藏了遮罩还盖着（千川新人弹窗实测整页灰蒙蒙）；
// 站点的 X 关闭逻辑会把整套组件正确卸载，页面立即恢复。
// className 含 modal/dialog/popup/drawer/mask/overlay/layer 的规则视为弹窗类。
// v2.2.0: 弹窗自动关闭 JS（宽松选择器匹配卡片 → 向上定位弹窗根 → 点X / 找不到X则内联藏根）
// 精确选择器在 SPA 刷新后失配（8.txt 实锤），宽松版(class链)稳定命中；
// 点X让站点正确清理遮罩/portal/状态；无X的弹窗内联隐藏弹窗根（遮罩在根上一并消失）。
function buildModalCloseClickJS(selectors) {
  const sels = (selectors || []).filter(Boolean);
  if (sels.length === 0) return '';
  return `
(function() {
  var sels = ${JSON.stringify(sels)};
  var MODAL_RE = /(modal|dialog|popup|drawer|mask|overlay|layer)/i;
  var clicked = 0, forceHidden = 0;
  sels.forEach(function(sel) {
    try {
      document.querySelectorAll(sel).forEach(function(card) {
        var root = card, up = 0, best = null;
        while (root && root.nodeType === 1 && root !== document.body && up < 6) {
          var cls = (root.className && typeof root.className === 'string') ? root.className : '';
          if (MODAL_RE.test(cls)) best = root;
          root = root.parentElement; up++;
        }
        var target = best || card;
        if (target.__fmtCloseTried) return;
        target.__fmtCloseTried = true;
        // v2.7.0: 弹窗根本身常是半透明全屏遮罩(oc-modal背景即灰罩) —— 当场内联隐藏+自动入库
        try {
          var tcs = getComputedStyle(target);
          var trect = target.getBoundingClientRect();
          var tm = (tcs.backgroundColor || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
          var ta = tm ? ((tm[4] === undefined) ? 1 : parseFloat(tm[4])) : 1;
          if ((tcs.position === 'fixed' || tcs.position === 'absolute') &&
              trect.width >= (window.innerWidth || 1280) * 0.8 &&
              trect.height >= (window.innerHeight || 800) * 0.8 &&
              ta > 0.05 && ta < 0.98) {
            target.style.setProperty('display', 'none', 'important');
          }
        } catch (e) {}
        var btn = target.querySelector('[class*="close" i], [aria-label*="close" i], [aria-label*="关闭"]');
        if (btn) { try { btn.click(); clicked++; } catch (e) {} }
        else { try { target.style.setProperty('display', 'none', 'important'); forceHidden++; } catch (e) {} }
      });
    } catch (e) {}
  });
  return JSON.stringify({ clicked: clicked, forceHidden: forceHidden });
})();`;
}

// v2.5.0: preload 自动识别弹窗遮罩后回写规则库 —— 一次行为永久生效
ipcMain.on('fmt-auto-mark-overlay', (event, data) => {
  try {
    const sel = String(data && data.selector || '').trim();
    if (!sel || sel.length > 300) return;
    const exists = globalState.customAdRules.some(r => r.selector === sel);
    if (exists) return;
    globalState.customAdRules.push({
      selector: sel, urlPattern: '',
      domain: String(data.host || '*').split(':')[0], createdAt: Date.now()
    });
    saveData();
    addLog('ADBLOCK', '自动标记弹窗遮罩', sel);
    // 立即给匹配标签补注入（本次会话内其它标签也遮上）
    const decl = sel + ' { display:none !important; visibility:hidden !important; }';
    for (const tab of globalState.tabs.values()) {
      try {
        if (tab.webContents && !tab.webContents.isDestroyed()) {
          const u = tab.webContents.getURL() || '';
          if (u.includes(String(data.host || ''))) tab.webContents.insertCSS(decl).catch(() => {});
        }
      } catch (e) {}
    }
  } catch (e) {}
});

// v2.2.0: 弹窗类标记规则选择器列表（preload 轮询自动关闭用）
// 返回宽松版（去 nth）—— 精确版在 SPA 刷新后结构漂移即失配（8.txt 实锤：轮询一次都没命中），
// 宽松版仅依赖 class 链，刷新后仍能找到弹窗卡片，再向上定位弹窗根点 X
ipcMain.on('feimaotui-get-modal-selectors', (event) => {
  try {
    if (!globalState.settings.adblockEnabled) { event.returnValue = []; return; }
    const sels = new Set();
    for (const r of (globalState.customAdRules || [])) {
      if (!r.selector || !/modal|dialog|popup|drawer|mask|overlay|layer/i.test(r.selector)) continue;
      const loose = looseSelectorOf(r.selector);
      if (loose) sels.add(loose);
    }
    event.returnValue = [...sels];
  } catch (e) {
    event.returnValue = [];
  }
});

// ==================== v2.10.0 preload 初始化合并 IPC ====================
// 旧实现：preload 在每个页面、每个 iframe 的 document_start 做 3 次 sendSync
// （字体缩放 / 标记广告CSS / 弹窗选择器）。sendSync 会同步阻塞渲染进程等主进程返回，
// 主进程一旦忙（下载、规则匹配）页面就白屏僵住，表现为"点链接/切标签没反应"。
// 现合并为 1 次往返（语义与返回值完全不变），阻塞点减少 2/3。
ipcMain.on('feimaotui-preload-init', (event) => {
  const payload = { fontZoom: 1, adCss: '', modalSelectors: [] };
  try { payload.fontZoom = normalizeFontSize(globalState.settings.fontSize) / 16; } catch (e) {}
  try { payload.adCss = buildAdblockCss(); } catch (e) {}
  try {
    if (globalState.settings.adblockEnabled) {
      const sels = new Set();
      for (const r of (globalState.customAdRules || [])) {
        if (!r.selector || !/modal|dialog|popup|drawer|mask|overlay|layer/i.test(r.selector)) continue;
        const loose = looseSelectorOf(r.selector);
        if (loose) sels.add(loose);
      }
      payload.modalSelectors = [...sels];
    }
  } catch (e) {}
  event.returnValue = payload;
});

function applyFontSizeToAllTabs() {
  for (const tab of globalState.tabs.values()) applyFontSizeToTab(tab);
}

function resetZoomForActiveTab(tabId = globalState.activeTabId) {
  const tab = globalState.tabs.get(tabId);
  if (!tab || !tab.webContents) return;
  // 重置所有标签页的缩放（全局缩放）
  const resetLevel = 0;
  for (const t of globalState.tabs.values()) {
    if (!t.webContents || t.webContents.isDestroyed()) continue;
    t.zoomLevel = resetLevel;
    t.webContents.setZoomLevel(resetLevel);
  }
  if (globalState.settings) {
    globalState.settings.defaultZoomLevel = resetLevel;
    saveData();
  }
  addLog('SETTINGS', '重置所有页面缩放', tab.url || tabId);
}

function applyZoomToTab(tab, nextLevel, reason = '页面缩放') {
  if (!tab || !tab.webContents || tab.webContents.isDestroyed()) return;
  const normalizedLevel = Math.max(-3, Math.min(3, Number(nextLevel) || 0));
  tab.zoomLevel = normalizedLevel;
  tab.webContents.setZoomLevel(normalizedLevel);
  // 保存缩放级别到设置
  if (globalState.settings && globalState.settings.defaultZoomLevel !== normalizedLevel) {
    globalState.settings.defaultZoomLevel = normalizedLevel;
    saveData();
  }
  // 同步缩放级别到所有打开的标签页
  for (const otherTab of globalState.tabs.values()) {
    if (otherTab === tab) continue;
    if (!otherTab.webContents || otherTab.webContents.isDestroyed()) continue;
    otherTab.zoomLevel = normalizedLevel;
    otherTab.webContents.setZoomLevel(normalizedLevel);
  }
  addLog('SETTINGS', reason, `级别: ${normalizedLevel}`);
}

function getTabByWebContents(webContents) {
  if (!webContents) return null;
  for (const tab of globalState.tabs.values()) {
    if (tab.webContents && tab.webContents.id === webContents.id) return tab;
  }
  return null;
}

function handleBrowserCtrlWheel(webContents, payload = {}) {
  const tab = getTabByWebContents(webContents);
  if (!tab) return;
  const rawDelta = Number(payload.deltaY || payload.wheelDeltaY || 0);
  if (!rawDelta) return;
  const direction = rawDelta < 0 ? 1 : -1;
  const currentLevel = typeof tab.zoomLevel === 'number' ? tab.zoomLevel : tab.webContents.getZoomLevel();
  applyZoomToTab(tab, currentLevel + direction * 0.5, `Ctrl+滚轮${direction > 0 ? '放大' : '缩小'}`);
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeJsString(value) {
  return JSON.stringify(String(value || '')).slice(1, -1);
}

function updateBookmark(bookmarkId, patch) {
  const bookmark = globalState.bookmarks.find(b => b.id === bookmarkId);
  if (!bookmark) return null;
  bookmark.title = patch.title || bookmark.title;
  bookmark.url = patch.url || bookmark.url;
  bookmark.folder = patch.folder || bookmark.folder || '默认文件夹';
  bookmark.updatedAt = Date.now();
  saveData();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('bookmarks-changed');
  }
  addLog('BOOKMARK', '编辑书签', `${bookmark.title} | ${bookmark.url}`);
  return bookmark;
}

function showBookmarkEditModal(bookmark) {
  if (!mainWindow || mainWindow.isDestroyed() || !bookmark) return;

  const modalId = `bookmark-edit-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const saveChannel = `${modalId}-save`;
  const cancelChannel = `${modalId}-cancel`;

  const bookmarkWindow = new BrowserWindow({
    width: 420,
    height: 310,
    parent: mainWindow,
    modal: true,
    show: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: '编辑书签',
    frame: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false
    }
  });

  bookmarkWindow.center();

  const cleanup = () => {
    ipcMain.removeAllListeners(saveChannel);
    ipcMain.removeAllListeners(cancelChannel);
  };

  ipcMain.once(saveChannel, (event, payload) => {
    updateBookmark(bookmark.id, payload);
    cleanup();
    if (!bookmarkWindow.isDestroyed()) bookmarkWindow.close();
  });

  ipcMain.once(cancelChannel, () => {
    cleanup();
    if (!bookmarkWindow.isDestroyed()) bookmarkWindow.close();
  });

  bookmarkWindow.on('closed', cleanup);

  const html = `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <style>
    * { box-sizing: border-box; }
    html { overflow: hidden; }
    body { margin: 0; padding: 22px; overflow: hidden; font-family: "Microsoft YaHei", "Segoe UI", Arial, sans-serif; background: #fff; color: #222; }
    h3 { margin: 0 0 16px; font-size: 18px; font-weight: 600; }
    label { display: block; margin: 12px 0 6px; font-size: 13px; color: #555; }
    input { width: 100%; height: 34px; padding: 6px 10px; border: 1px solid #d9d9d9; border-radius: 6px; outline: none; font-size: 13px; }
    input:focus { border-color: #e65100; box-shadow: 0 0 0 2px rgba(230,81,0,.12); }
    .actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 22px; padding-bottom: 2px; }
    button { min-width: 68px; height: 32px; border-radius: 6px; border: 1px solid #d9d9d9; background: #fff; cursor: pointer; }
    button.primary { border-color: #e65100; background: #e65100; color: #fff; }
  </style>
</head>
<body>
  <h3>编辑书签</h3>
  <label>标题</label>
  <input id="title" value="${escapeHtml(bookmark.title)}" />
  <label>网址</label>
  <input id="url" value="${escapeHtml(bookmark.url)}" />
  <div class="actions">
    <button id="cancel">取消</button>
    <button id="save" class="primary">保存</button>
  </div>
  <script>
    const { ipcRenderer } = require('electron');
    const saveChannel = "${escapeJsString(saveChannel)}";
    const cancelChannel = "${escapeJsString(cancelChannel)}";
    document.getElementById('cancel').addEventListener('click', () => ipcRenderer.send(cancelChannel));
    document.getElementById('save').addEventListener('click', () => {
      ipcRenderer.send(saveChannel, {
        title: document.getElementById('title').value.trim(),
        url: document.getElementById('url').value.trim()
      });
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') ipcRenderer.send(cancelChannel);
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) document.getElementById('save').click();
    });
    setTimeout(() => document.getElementById('title').focus(), 50);
  </script>
</body>
</html>`;

  bookmarkWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  bookmarkWindow.once('ready-to-show', () => bookmarkWindow.show());
}

let screenshotPickerWindow = null;

function startRegionScreenshot(tabId) {
  if (screenshotPickerWindow) {
    screenshotPickerWindow.close();
    screenshotPickerWindow = null;
  }

  const { screen } = require('electron');
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width, height } = primaryDisplay.workAreaSize;

  screenshotPickerWindow = new BrowserWindow({
    width,
    height,
    x: 0,
    y: 0,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    fullscreen: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: true,
    focusable: true,
    show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  screenshotPickerWindow.loadFile(path.join(__dirname, 'renderer/screenshot-picker.html'));

  screenshotPickerWindow.once('ready-to-show', () => {
    screenshotPickerWindow.show();
    screenshotPickerWindow.focus();
    addLog('SCREENSHOT', '启动区域截图选择');
  });

  screenshotPickerWindow.tabId = tabId;
}

function savePageScreenshot(tab) {
  return tab.webContents.capturePage().then(image => {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `screenshot-${timestamp}.png`;
    const filePath = path.join(globalState.settings.downloadPath, fileName);
    if (!fs.existsSync(globalState.settings.downloadPath)) {
      fs.mkdirSync(globalState.settings.downloadPath, { recursive: true });
    }
    fs.writeFileSync(filePath, image.toPNG());
    addLog('SCREENSHOT', '截图保存', filePath);
    shell.showItemInFolder(filePath);
    return filePath;
  });
}

function showPageContextMenu(tabId, params) {
  const tab = globalState.tabs.get(tabId);
  if (!tab || !tab.webContents || !mainWindow || mainWindow.isDestroyed()) return;

  const menuItems = [
    {
      label: '返回',
      enabled: tab.webContents.canGoBack(),
      click: () => tab.webContents.goBack()
    },
    {
      label: '前进',
      enabled: tab.webContents.canGoForward(),
      click: () => tab.webContents.goForward()
    },
    {
      label: '刷新',
      click: () => tab.webContents.reload()
    },
    { type: 'separator' }
  ];

  // 如果选中文本，添加复制选项
  if (params && params.selectionText && params.selectionText.trim()) {
    menuItems.push({
      label: '复制',
      click: () => tab.webContents.copy()
    });
  }

  // 如果是可编辑区域，添加粘贴选项
  if (params && (params.isEditable || params.inputFieldType !== 'none')) {
    menuItems.push({
      label: '粘贴',
      click: () => tab.webContents.paste()
    });
    menuItems.push({
      label: '剪切',
      click: () => tab.webContents.cut()
    });
  }

  menuItems.push({
    label: '全选',
    click: () => tab.webContents.selectAll()
  });

  menuItems.push({ type: 'separator' });

  // 如果是链接，添加"在新标签页打开链接"
  if (params && params.linkURL) {
    menuItems.push({
      label: '在新标签页打开链接',
      click: () => {
        createTab(params.linkURL, { active: false });
      }
    });
    menuItems.push({
      label: '复制链接地址',
      click: () => {
        const { clipboard } = require('electron');
        clipboard.writeText(params.linkURL);
      }
    });
    menuItems.push({ type: 'separator' });
  }

  // 如果是图片，添加"复制图片"和"将图片另存为"
  if (params && params.srcURL) {
    menuItems.push({
      label: '复制图片',
      click: () => tab.webContents.copyImageAt(params.x, params.y)
    });
    menuItems.push({
      label: '将图片另存为',
      click: () => {
        const { dialog } = require('electron');
        const fileName = getFileNameFromUrl(params.srcURL) || 'image.png';
        dialog.showSaveDialog(mainWindow, {
          title: '将图片另存为',
          defaultPath: path.join(globalState.settings.downloadPath || app.getPath('downloads'), fileName),
          filters: [
            { name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'] },
            { name: '所有文件', extensions: ['*'] }
          ]
        }).then(result => {
          if (!result.canceled && result.filePath) {
            const https = require('https');
            const http = require('http');
            const url = require('url');
            const imgUrl = params.srcURL;
            const parsedUrl = url.parse(imgUrl);
            const mod = parsedUrl.protocol === 'https:' ? https : http;
            const file = fs.createWriteStream(result.filePath);
            mod.get(imgUrl, (response) => {
              if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
                mod.get(response.headers.location, (redirectResponse) => {
                  redirectResponse.pipe(file);
                });
              } else {
                response.pipe(file);
              }
              file.on('finish', () => {
                file.close();
                addLog('INFO', '图片另存为', result.filePath);
              });
            }).on('error', (err) => {
              fs.unlink(result.filePath, () => {});
              addLog('ERROR', '图片另存为失败', err.message);
            });
          }
        });
      }
    });
    menuItems.push({ type: 'separator' });
  }

  menuItems.push({
    label: '打印',
    click: () => tab.webContents.print({ silent: false, printBackground: true })
  });
  menuItems.push({
    label: '截图',
    click: () => startRegionScreenshot(tabId)
  });

  menuItems.push({ type: 'separator' });

  // 标记为广告（支持批量标记）
  menuItems.push({
    label: '标记为广告',
    click: () => {
      addLog('ADBLOCK', '开始标记广告', `坐标: x=${params.x}, y=${params.y}`);
      tab.webContents.executeJavaScript(`
        (function() {
          // 生成CSS选择器（v1.4.1: 对齐手机版 v2.4.53 策略）
          // 优先级: id > class+父级nth-child消歧 > data-*/role/aria属性 > 短路径(≤4级)
          // 旧版"一路到body的完整nth-of-type路径"在 React/Vue SPA 刷新后 DOM 结构漂移即失效，
          // 是"标记后重新打开网页广告又出现"的根因；class 是构建产物哈希，刷新间稳定（手机版实测）。
          function sibIdx(n) {
            var i = 1, s = n;
            while (s.previousElementSibling) { s = s.previousElementSibling; i++; }
            return i;
          }
          function getSelector(element) {
            if (element.id) return '#' + CSS.escape(element.id);
            var classes = (element.className && typeof element.className === 'string')
              ? element.className.trim().split(/\\s+/).filter(function(c){return c;}).slice(0, 3)
              : [];
            if (classes.length > 0) {
              var base = element.tagName.toLowerCase() + classes.map(function(c){return '.' + CSS.escape(c);}).join('');
              var p = element.parentElement;
              if (p && p !== document.body) {
                var pcs = (p.className && typeof p.className === 'string')
                  ? p.className.trim().split(/\\s+/).filter(function(c){return c;}).slice(0, 2).map(function(c){return '.' + CSS.escape(c);}).join('')
                  : '';
                return p.tagName.toLowerCase() + pcs + ':nth-child(' + sibIdx(p) + ') > ' + base + ':nth-child(' + sibIdx(el) + ')';
              }
              return base + ':nth-child(' + sibIdx(el) + ')';
            }
            var stableAttrs = [];
            for (var i = 0; i < element.attributes.length; i++) {
              var a = element.attributes[i];
              if (a.name.indexOf('data-') === 0 || a.name === 'role' || a.name === 'aria-label') {
                stableAttrs.push('[' + a.name + '="' + a.value.replace(/"/g, String.fromCharCode(92) + '"') + '"]');
              }
            }
            if (stableAttrs.length > 0) return element.tagName.toLowerCase() + stableAttrs.slice(0, 3).join('');
            var path = [];
            var cur = element;
            while (cur && cur.nodeType === 1 && cur !== document.body && path.length < 4) {
              var parent = cur.parentElement;
              if (!parent) break;
              var idx = Array.prototype.slice.call(parent.children).indexOf(cur) + 1;
              path.unshift(cur.tagName.toLowerCase() + ':nth-child(' + idx + ')');
              cur = parent;
            }
            return path.join(' > ');
          }
          
          // 从文本选择范围收集元素（只收集最内层元素，避免隐藏大块内容）
          function collectElementsFromTextSelection() {
            var selection = window.getSelection();
            if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return [];
            var range = selection.getRangeAt(0);
            var elements = [];
            var seen = new Set();
            var commonAncestor = range.commonAncestorContainer;
            if (commonAncestor.nodeType === Node.TEXT_NODE) {
              commonAncestor = commonAncestor.parentElement;
            }
            if (!commonAncestor || commonAncestor === document.body || commonAncestor === document.documentElement) return [];
            
            var walker = document.createTreeWalker(commonAncestor, NodeFilter.SHOW_ELEMENT, {
              acceptNode: function(node) {
                if (node === document.body || node === document.documentElement) return NodeFilter.FILTER_REJECT;
                return range.intersectsNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
              }
            });
            var node;
            while ((node = walker.nextNode())) {
              if (!seen.has(node)) { seen.add(node); elements.push(node); }
            }
            
            // 过滤掉祖先元素，只保留叶子元素
            var leafElements = elements.filter(function(el) {
              return !elements.some(function(other) {
                return other !== el && el.contains(other);
              });
            });
            
            // 内联元素向上查找到块级容器
            var inlineTags = {'SPAN':1,'A':1,'STRONG':1,'EM':1,'B':1,'I':1,'U':1,'SMALL':1,'SUB':1,'SUP':1,'LABEL':1,'CODE':1,'MARK':1};
            var containers = [];
            var containerSeen = new Set();
            function addContainer(el) {
              if (!el || el === document.body || el === document.documentElement) return;
              if (containerSeen.has(el)) return;
              containerSeen.add(el);
              containers.push(el);
            }
            leafElements.forEach(function(el) {
              if (el.matches && el.matches('img, iframe, video, svg, canvas, embed, object, [style*="background-image"]')) {
                addContainer(el);
                return;
              }
              var current = el, depth = 0;
              while (current && inlineTags[current.tagName] && depth < 5 && current.parentElement && current.parentElement !== document.body) {
                current = current.parentElement;
                depth++;
              }
              addContainer(current);
            });
            
            // 只保留最内层容器
            var result = containers.filter(function(el) {
              return !containers.some(function(other) {
                return other !== el && el.contains(other) && !other.contains(el);
              });
            });

            // v1.4.1: 误伤防护——跳过超大容器（占视口宽或高 60% 以上的"容器"多半是
            // 页面主体结构而非广告单元，标记它=错标整块内容），上限 15→8
            var vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
            result = result.filter(function(el) {
              try {
                var r = el.getBoundingClientRect();
                if (r.width > vw * 0.6 && r.height > vh * 0.6) return false;
              } catch (e) {}
              return true;
            });
            if (result.length > 8) result = result.slice(0, 8);
            return result;
          }
          
          // 收集所有要标记的元素（去重）
          var elementsToMark = [];
          var seenElements = new Set();

          // v1.9.0: 弹窗组件根升级（公共函数，单点/批量共用）
          // 目标(或其祖先)的 class 含 modal/dialog/popup/mask/overlay/drawer/layer 时，
          // 升级到最外层这类祖先 —— 弹窗的灰色遮罩通常是组件根的背景或兄弟 mask 节点，
          // 只藏卡片会让遮罩残留、整页灰蒙蒙；藏组件根则遮罩+卡片一起消失。
          function upgradeToModalRoot(el) {
            try {
              var cur = el, best = null, up = 0;
              while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && up < 6) {
                var cls = (cur.className && typeof cur.className === 'string') ? cur.className : '';
                if (/(modal|dialog|popup|drawer|mask|overlay|layer)/i.test(cls)) best = cur;
                cur = cur.parentElement;
                up++;
              }
              if (best) return best;
            } catch (e) {}
            return el;
          }

          // v2.4.0: 扫描与弹窗同源的全屏半透明遮罩（标记时弹窗和遮罩同时在DOM里）
          // 判据: position fixed/absolute + 覆盖视口≥80% + 背景半透明(rgba alpha 0.05~0.98)或毛玻璃
          // 候选范围: body直下元素 + 弹窗根祖先链上的各级兄弟/祖先(遮罩通常是弹窗根的兄弟或父级背景)
          function findModalOverlays(rootEl) {
            var out = [];
            var vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
            function isOverlay(el) {
              try {
                if (!el || el === document.body || el === document.documentElement) return false;
                if (rootEl && (el === rootEl || rootEl.contains(el) || el.contains(rootEl))) return false;
                var cs = getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') return false;
                if (cs.position !== 'fixed' && cs.position !== 'absolute') return false;
                var rect = el.getBoundingClientRect();
                if (rect.width < vw * 0.8 || rect.height < vh * 0.8) return false;
                var m = (cs.backgroundColor || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
                if (m) {
                  var a = (m[4] === undefined) ? 1 : parseFloat(m[4]);
                  if (a > 0.05 && a < 0.98) return true; // 半透明 = 遮罩本色
                }
                if (cs.backdropFilter && cs.backdropFilter !== 'none') return true;
                return false;
              } catch (e) { return false; }
            }
            var candidates = [];
            Array.prototype.slice.call(document.body.children).forEach(function(el) { candidates.push(el); });
            var p = rootEl ? rootEl.parentElement : null, depth = 0;
            while (p && p !== document.body && depth < 4) {
              candidates.push(p);
              Array.prototype.slice.call(p.children).forEach(function(el) { candidates.push(el); });
              p = p.parentElement; depth++;
            }
            candidates.forEach(function(el) {
              if (out.indexOf(el) === -1 && isOverlay(el)) out.push(el);
            });
            return out;
          }

          function addElement(el) {
            if (!el || el === document.body || el === document.documentElement) return;
            if (seenElements.has(el)) return;
            seenElements.add(el);
            el = upgradeToModalRoot(el);
            if (seenElements.has(el)) return;
            elementsToMark.push({
              selector: getSelector(el),
              tagName: el.tagName,
              text: (el.textContent || '').substring(0, 50).trim(),
              className: el.className || ''
            });
            // 清除选中样式
            el.removeAttribute('data-feimaotui-selected');
            el.style.outline = '';
            el.style.outlineOffset = '';
          }
          
          // 1. 先收集data-feimaotui-selected标记的元素
          document.querySelectorAll('[data-feimaotui-selected="true"]').forEach(addElement);
          
          // 2. 再从文本选择中收集元素
          collectElementsFromTextSelection().forEach(addElement);
          
          // 清除文本选择
          window.getSelection().removeAllRanges();
          
          if (elementsToMark.length > 0) {
            return JSON.stringify({
              mode: elementsToMark.length > 1 ? 'batch' : 'single',
              count: elementsToMark.length,
              elements: elementsToMark
            });
          } else {
            // 单个标记模式（v1.5.1: 可见性感知候选链）
            // 候选: ① 主世界记录的右键 target（缩放/DPI 无关）② elementFromPoint 坐标命中
            // 每个候选向上找"最近可见祖先"——跳过 <area>/<map>/零尺寸/不可见元素
            // （v1.5.0 实锤：百度 logo 是 <map><area> 图像热区，target 直取标到不可见的 area，
            //   隐藏它视觉上零反应；手机版用 elementFromPoint 只命中可见元素所以从未有此问题）
            function nearestVisible(node) {
              var cur = node, depth = 0;
              while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && depth < 5) {
                try {
                  var rect = cur.getBoundingClientRect();
                  var cs = getComputedStyle(cur);
                  if (rect.width > 2 && rect.height > 2 && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0') return cur;
                } catch (e) {}
                cur = cur.parentElement;
                depth++;
              }
              return null;
            }
            var el = null;
            try {
              var recorded = window.__fmtCtxTarget;
              if (recorded && recorded.nodeType === 1 && document.contains(recorded)) el = nearestVisible(recorded);
            } catch (e) {}
            if (!el) {
              try { el = nearestVisible(document.elementFromPoint(${params.x}, ${params.y})); } catch (e) {}
            }
            if (!el) return null;
            // v1.9.0: 升级到弹窗组件根（遮罩+卡片一起消失），详见公共函数注释
            el = upgradeToModalRoot(el);
            // v2.4.0: 扫描并标记与弹窗同源的"全屏半透明遮罩"——遮罩没有标记规则覆盖时，
            // 点X/隐藏卡片后它仍裸奔回来，就是"变白后又变灰"的残影来源。
            // 遮罩规则进入规则库后走首帧CSS注入，遮罩从出生就是 display:none。
            var overlayEls = [];
            try { findModalOverlays(el).forEach(function(ov) { overlayEls.push(ov); }); } catch (e) {}
            var elements = [{
              selector: getSelector(el),
              tagName: el.tagName,
              text: (el.textContent || '').substring(0, 50).trim(),
              className: el.className || ''
            }];
            overlayEls.forEach(function(ov) {
              try {
                elements.push({
                  selector: getSelector(ov),
                  tagName: ov.tagName,
                  text: '[遮罩]',
                  className: ov.className || ''
                });
              } catch (e) {}
            });
            return JSON.stringify({
              mode: 'single',
              count: elements.length,
              elements: elements
            });
          }
        })();
      `, true).then(result => {
        if (result) {
          try {
            var data = JSON.parse(result);
            var domain = new URL(tab.webContents.getURL()).hostname;
            var addedCount = 0;
            var existCount = 0;
            
            addLog('ADBLOCK', '标记模式', data.mode === 'batch' ? '批量标记' : '单个标记');
            
            data.elements.forEach(function(info) {
              addLog('ADBLOCK', '获取元素信息', '标签: ' + info.tagName + ', 类名: ' + info.className + ', 文本: ' + info.text);
              var rule = {
                selector: info.selector,
                urlPattern: '',
                domain: domain,
                createdAt: Date.now()
              };
              // 检查是否已存在
              var exists = globalState.customAdRules.some(r => r.selector === rule.selector && r.domain === rule.domain);
              if (!exists) {
                globalState.customAdRules.push(rule);
                addedCount++;
                addLog('ADBLOCK', '保存广告规则', '选择器: ' + info.selector + ', 域名: ' + domain);
              } else {
                existCount++;
                addLog('ADBLOCK', '规则已存在', '选择器: ' + info.selector);
              }
            });
            
            saveData();
            addLog('ADBLOCK', '批量保存完成', '新增: ' + addedCount + ' 条, 已存在: ' + existCount + ' 条');
            
            // 立即隐藏当前页面的所有匹配元素（v2.1.0: 弹窗类先点站点X关闭, 遮罩/portal一起清理）
            const markRules = data.elements.map(e => ({ selector: e.selector, className: e.className || '' }));
            tab.webContents.executeJavaScript(`
              (function() {
                var rules = ${JSON.stringify(markRules)};
                var totalCount = 0;
                rules.forEach(function(rule) {
                  try {
                    var els = document.querySelectorAll(rule.selector);
                    els.forEach(function(el) {
                      el.setAttribute('style', 'display: none !important; visibility: hidden !important; height: 0 !important; overflow: hidden !important;');
                      totalCount++;
                    });
                  } catch(e) {}
                });
                return totalCount;
              })();
            `).then(count => {
              addLog('ADBLOCK', '已隐藏元素', '成功隐藏 ' + count + ' 个元素');
            }).catch(err => {
              addLog('ADBLOCK', '隐藏元素失败', err.message);
            });
            const closeClickJS = buildModalCloseClickJS(markRules.map(r => r.selector));
            if (closeClickJS) {
              tab.webContents.executeJavaScript(closeClickJS).then(resStr => {
                const res = JSON.parse(resStr);
                if (res.clicked > 0) addLog('ADBLOCK', '已点击弹窗关闭按钮', res.clicked + ' 个（站点自行清理遮罩/弹窗状态）');
                if (res.forceHidden > 0) addLog('ADBLOCK', '弹窗无关闭按钮', '已内联隐藏弹窗根 ' + res.forceHidden + ' 个');
              }).catch(() => {});
            }
          } catch(e) {
            addLog('ADBLOCK', '解析失败', e.message);
          }
        } else {
          addLog('ADBLOCK', '未获取到元素', `坐标(${params.x},${params.y})无可标记的可见元素 | ${tab.url}`);
        }
      }).catch(err => {
        addLog('ADBLOCK', '执行JS失败', err.message);
      });
    }
  });

  // 审查元素：点击后 DevTools 自动定位到右键位置对应的 DOM 元素
  menuItems.push({
    label: '审查元素',
    click: () => {
      try {
        tab.webContents.inspectElement(params.x, params.y);
      } catch(e) {}
      tab.webContents.openDevTools({ mode: 'right' });
    }
  });

  // 安装本地扩展（手动选已解压的扩展文件夹，最稳的安装方式）
  menuItems.push({
    label: '安装本地扩展…',
    click: () => {
      installLocalExtensionViaDialog().catch(e => {
        addLog('EXT', '本地扩展安装异常', e.message);
      });
    }
  });

  const menu = Menu.buildFromTemplate(menuItems);

  addLog('INFO', '显示网页右键菜单', tab.url);
  menu.popup({ window: mainWindow });
}

// ==================== 微信快捷登录兼容脚本注入 ====================
// 策略：不注入自定义UI，只修复Chromium限制让原生wxLogin.js正常工作
// 原理（从Edge源码分析）：open.weixin.qq.com页面已有完整快捷登录UI，
// wxLogin.js通过AJAX探测localhost.weixin.qq.com检测本地微信客户端，
// 检测成功则自动显示快捷登录按钮。Edge能工作是因为允许了Private Network Access。
function injectWxCompatibilityScript(webContents, pageUrl) {
  if (!webContents || webContents.isDestroyed()) return;
  if (!pageUrl || pageUrl === 'about:blank') return;

  // 只在包含微信登录的页面注入
  // 注意：不注入 sso.e.qq.com / open.weixin.qq.com！原因：
  //   1. wxLogin.js 运行在跨域 iframe (open.weixin.qq.com) 中，executeJavaScript 只影响主框架
  //   2. 即使注入成功，monkey-patch 的 XMLHttpRequest.prototype 无法影响 iframe 的独立 JS 环境
  //   3. PNA 已通过命令行参数禁用 (--disable-features=PrivateNetworkAccess --disable-web-security)
  //   4. EDGE 能成功登录就是因为没有任何注入干扰
  //   5. 页面自身的 SyntaxError (Unexpected token ']') 也可能被注入脚本加剧
  var needsInject = pageUrl.indexOf('weixin.qq.com') !== -1
    || pageUrl.indexOf('wx.qq.com') !== -1
    || pageUrl.indexOf('ad.qq.com') !== -1;

  // 跳过微信登录相关页面（sso.e.qq.com 含登录 hub，open.weixin.qq.com 是 wxLogin.js 所在 iframe）
  if (pageUrl.indexOf('sso.e.qq.com') !== -1 || pageUrl.indexOf('open.weixin.qq.com') !== -1) {
    needsInject = false;
  }
  // 微信小店后台(store.weixin.qq.com)自身有完整扫码登录，注入 monkey-patch 会干扰其 XHR/fetch，直接跳过
  if (pageUrl.indexOf('store.weixin.qq.com') !== -1) {
    needsInject = false;
  }

  if (!needsInject) return;

  addLog('WX', '注入兼容脚本', pageUrl);

  // 极简注入脚本 - 只修复权限API和iframe属性，不做任何UI操作
  var code = [
    '(function(){',
    'if(window.__wxci)return;window.__wxci=true;',
    'try{',
    // 1. 修复 permissions.query (修复 "Unrecognized feature: local-network-access" 警告)
    'if(navigator.permissions&&navigator.permissions.query){',
    'var oq=navigator.permissions.query.bind(navigator.permissions);',
    'navigator.permissions.query=function(d){',
    'var n=d&&d.name?d.name:"";',
    'if(n==="local-network-access"||n==="private-network-access")return Promise.resolve({state:"granted",onchange:null});',
    'return oq(d);};}',
    // 2. 给微信iframe添加allow属性(允许私网访问)
    'function fixifr(iframe){',
    'if(!iframe||!iframe.getAttribute)return;',
    'var src=iframe.getAttribute("src")||"";',
    'if(src.indexOf("weixin.qq.com")===-1&&src.indexOf("wx.qq.com")===-1)return;',
    'var a=iframe.getAttribute("allow")||"";',
    'if(a.indexOf("private-network-access")===-1){',
    'iframe.setAttribute("allow",a+";private-network-access *;local-network-access *");}}',
    'document.querySelectorAll("iframe").forEach(fixifr);',
    'new MutationObserver(function(ms){ms.forEach(function(m){m.addedNodes.forEach(function(n){',
    'if(n.tagName==="IFRAME")fixifr(n);',
    'if(n.querySelectorAll)n.querySelectorAll("iframe").forEach(fixifr);});});})',
    '.observe(document.documentElement,{childList:true,subtree:true});',
    // 3. fetch代理(兜底：拦截对localhost.weixin.qq.com的请求通过IPC转发)
    'if(window.electronAPI&&window.electronAPI.wxProxy){',
    'var of=window.fetch;window.fetch=function(url,init){',
    'var u=typeof url==="string"?url:(url&&url.url?url.url:"");',
    'if(u&&u.indexOf("localhost.weixin.qq.com")!==-1){',
    'console.log("[WX-EXE] 拦截fetch:",u.substring(0,120));',
    'return window.electronAPI.wxProxy({url:u,method:(init&&init.method)||"GET",headers:(init&&init.headers)||{},body:typeof(init&&init.body)==="string"?(init&&init.body):""})',
    '.then(function(r){return new Response(r.body,{status:r.status,statusText:r.statusText,headers:r.headers});});}',
    'return of.apply(this,arguments);};}',
    // 4. XHR代理（关键路径：wxLogin.js 用 XHR 轮询 localhost.weixin.qq.com）
    '(function(){if(!window.XMLHttpRequest)return;',
    'var _o=XMLHttpRequest.prototype.open;',
    'var _s=XMLHttpRequest.prototype.send;',
    'XMLHttpRequest.prototype.open=function(m,u){this._wxU=u;this._wxM=m;return _o.apply(this,arguments);};',
    'XMLHttpRequest.prototype.send=function(body){',
    'var u=this._wxU||"";',
    'if(u.indexOf("localhost.weixin.qq.com")!==-1){',
    'var self=this;var m=this._wxM||"GET";',
    'console.log("[WX-EXE] 拦截XHR:",String(u).substring(0,120));',
    'window.electronAPI.wxProxy({url:u,method:m,headers:{},body:typeof body==="string"?body:""})',
    '.then(function(resp){',
    'var b=typeof resp.body==="string"?resp.body:JSON.stringify(resp.body||{});',
    'var h=(typeof resp.headers==="object"&&resp.headers)||resp.headers||{};',
    'Object.defineProperty(self,"readyState",{configurable:true,value:4});',
    'Object.defineProperty(self,"status",{configurable:true,value:resp.status||200});',
    'Object.defineProperty(self,"statusText",{configurable:true,value:resp.statusText||"OK"});',
    'Object.defineProperty(self,"responseText",{configurable:true,value:b});',
'try{if((self.responseType||"")==="json"&&b)Object.defineProperty(self,"response",{configurable:true,value:JSON.parse(b)});',
    'else Object.defineProperty(self,"response",{configurable:true,value:b});}catch(e){}',
    'self.getResponseHeader=function(n){if(!n)return null;var k=String(n).toLowerCase();var v=h[k]||h[n];return v?(Array.isArray(v)?v.join(", "):v):null;};',
    'self.getAllResponseHeaders=function(){return Object.keys(h).map(function(k){var v=h[k];return k+": "+(Array.isArray(v)?v.join(", "):v);}).join("\\r\\n");};',
    'function fire(t){try{if(self["on"+t])self["on"+t]();}catch(e){}try{self.dispatchEvent(new Event(t));}catch(e){}}',
    'fire("readystatechange");fire("load");fire("loadend");',
    '}).catch(function(err){',
    'console.error("[WX-EXE] XHR代理失败:",err);',
    'Object.defineProperty(self,"readyState",{configurable:true,value:4});',
    'Object.defineProperty(self,"status",{configurable:true,value:0});',
    'function fe(t){try{if(self["on"+t])self["on"+t]();}catch(e){}try{self.dispatchEvent(new Event(t));}catch(e){}}',
    'fe("readystatechange");fe("error");fe("loadend");',
    '});return;}',
    'return _s.apply(this,arguments);};})();',
    'console.log("[WX] compat OK");',
    '}catch(e){console.error("[WX] err",e);}',
    '})();'
  ].join('\n');

  webContents.executeJavaScript(code).then(() => {
    addLog('WX', '注入成功', pageUrl);
  }).catch((err) => {
    addLog('WX', '注入失败: ' + (err.message || err), pageUrl);
  });
}

// ==================== 会话设置 ====================
function setupSessionHandlersForPartition(sess, partitionLabel) {
  const label = partitionLabel || 'default';

  // 微信小店登录排障：记录 *.weixin.qq.com 的 Cookie 变化（扫码登录是否成功落 Cookie 一目了然）
  try {
    sess.cookies.on('changed', (event, cookie, cause, removed) => {
      try {
        const d = String((cookie && cookie.domain) || '');
        if (d.indexOf('weixin.qq.com') === -1) return;
        addLog('COOKIE', removed ? 'Cookie已删除' : 'Cookie已写入',
          `${d} ${cookie.name} cause=${cause}${cookie.sameSite ? ' sameSite=' + cookie.sameSite : ''}`);
      } catch (e) {}
    });
  } catch (e) {}

  // ==================== PNA权限放行：允许所有私网访问请求（微信登录需要） ====================
  // Chromium 148+ 的 Private Network Access 限制会阻止iframe访问localhost.weixin.qq.com
  // 这里全局放行，让原生wxLogin.js能正常探测本地微信客户端
  try {
    sess.setPermissionRequestHandler((webContents, permission, callback) => {
      // 自动允许以下权限
      if (permission === 'private-network-access' || 
          permission === 'local-network-access' ||
          permission === 'media' ||
          permission === 'fullscreen' ||
          permission === 'notifications') {
        return callback(true);
      }
      // 其他权限默认拒绝
      return callback(false);
    });
    addLog('WX', 'PNA权限处理器已注册', label);
  } catch(e) {
    addLog('WX', 'PNA权限处理器注册失败', e.message || e);
  }

  // （已移除重复注册的 onBeforeSendHeaders——Electron 同一 session 只有最后一次注册生效，
  //   重复注册会让前面的监听器全部失效，微信头处理已合并到统一监听器中）

  // ==================== wx-local 协议处理器：代理 localhost.weixin.qq.com 请求 ====================
  try {
    sess.protocol.handle('wx-local', async (request) => {
      // wx-local://wxproxy.local/?target=<encodeURIComponent(真实URL含端口)>
      // （端口不能放 authority——Chromium 重定向到自定义协议时会吞掉端口）
      let url = request.url.replace('wx-local://', 'https://');
      try {
        const u = new URL(request.url);
        const target = u.searchParams.get('target');
        if (target) url = target;
      } catch (e) {}
      const reqOrigin = request.headers.get('origin') || '*';
      addLog('WX', '协议拦截', `${request.method} ${url.substring(0, 100)}`);

      // CORS 预检验证直接返回 204（微信本地服务器不处理 OPTIONS）
      if (request.method === 'OPTIONS') {
        addLog('WX', '响应OPTIONS', url.substring(0, 80));
        return new Response(null, {
          status: 204,
          statusText: 'No Content',
          headers: {
            'Access-Control-Allow-Origin': reqOrigin,
            'Access-Control-Allow-Credentials': 'true',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, PUT, DELETE',
            'Access-Control-Allow-Headers': '*',
            'Access-Control-Allow-Private-Network': 'true',
            'Access-Control-Max-Age': '86400',
            'Content-Length': '0'
          }
        });
      }

      try {
        // 读取请求体
        let bodyText = null;
        if (request.body) {
          const chunks = [];
          for await (const chunk of request.body) {
            chunks.push(chunk);
          }
          if (chunks.length > 0) {
            bodyText = Buffer.concat(chunks).toString('utf8');
          }
        }
        // 微信本地服务只需要 Content-Type（application/json）
        const fwdHeaders = { 'Content-Type': request.headers.get('content-type') || 'application/json' };

        // 通过真实 Edge（CDP）转发——微信4.x在TLS层校验调用进程签名，
        // 本进程/Node直连均被拒绝，只有真实浏览器进程能通（实测验证）
        const result = await wxEdgeProxy.wxFetch(url, request.method || 'POST', fwdHeaders, bodyText);

        const respHeaders = {
          'Access-Control-Allow-Origin': reqOrigin,
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, PUT, DELETE',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Private-Network': 'true'
        };
        // 关键：微信本地服务真实响应【没有 Content-Type 头】（实测 contentType=null）。
        // 之前我们强制设 application/json，导致 jQuery 把响应预解析成对象，
        // 而微信脚本内部又对自己 JSON.parse(t) → 传入对象 → 抛 "[object Object]" is not valid JSON。
        // 现改为透传微信真实响应头（无 contentType 时退化为 text/plain;charset=utf-8），
        // 让 jQuery 行为与原生 Edge 完全一致，微信脚本才能正确解析。
        const ct = (result.contentType && String(result.contentType).trim()) || 'text/plain; charset=utf-8';
        respHeaders['Content-Type'] = ct;
        if (result.ok) {
          const bodyStr = typeof result.body === 'string' ? result.body : JSON.stringify(result.body || {});
          addLog('WX', '协议响应(Edge)', `status=${result.status} size=${bodyStr.length} ct=${ct}`);
          return new Response(bodyStr, { status: result.status || 200, headers: respHeaders });
        }
        addLog('WX', 'Edge转发失败', String(result.error || 'unknown').substring(0, 120));
        return new Response(JSON.stringify({ error: 'wechat_not_running', message: result.error }), { status: 503, headers: respHeaders });
      } catch (e) {
        addLog('WX', '协议失败', `error=${e.message}`);
        return new Response(JSON.stringify({ error: e.message }), {
          status: 502,
          statusText: 'Bad Gateway',
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
          }
        });
      }
    });
    addLog('INFO', 'wx-local协议处理器已注册', label);
  } catch(e) {
    addLog('WARN', 'wx-local协议注册失败', e.message);
  }

  // 证书验证：信任微信本地自签名证书
  sess.setCertificateVerifyProc((request, callback) => {
    if (request.hostname && request.hostname.includes('localhost.weixin.qq.com')) {
      callback(0); // 0 = 信任
    } else {
      callback(-3); // -3 = 使用默认验证
    }
  });

  const filter = { urls: ['*://*/*'] };

  // ==================== 微信相关域名：重定向到 wx-local 协议代理 ====================
  // Chromium 的 PNA 限制在 Electron 42 (Chromium 148+) 中可能无法完全通过 --disable-features 禁用
  // 特别是 iframe 中的跨私网请求（wxLogin.js 在 open.weixin.qq.com iframe 中请求 localhost.weixin.qq.com）
  // 解决方案：将 localhost.weixin.qq.com 请求重定向到 wx-local 自定义协议，由主进程 Node.js http 模块直连
  // 这样完全绕过 Chromium 网络栈的所有限制（PNA/CORS/混合内容等）
  // 【重要】Electron 中同一 session 的 onBeforeRequest 只有"最后一次注册"生效！
  // 因此微信重定向逻辑必须合并到下面这个唯一的主监听器中，不能单独注册。

  // onBeforeRequest: 微信wx-local重定向 + 广告拦截 + 崩溃SDK拦截 + URL级媒体嗅探
  sess.webRequest.onBeforeRequest(filter, (details, callback) => {
    const url = details.url;
    // 第三方抓包：白名单域名的每一个请求（含上传/轮询/资源）都留痕
    if (isNetLogUrl(url)) {
      netLog('REQ', `[${label}] ${details.resourceType} ${details.method} ${url.substring(0, 400)}`);
    }
    // 微信小店诊断：记录主帧导航与登录/业务接口请求
    if (isWxShopDebugUrl(url)) {
      const isMainOrApi = details.resourceType === 'mainFrame'
        || url.indexOf('shop-faas') !== -1
        || url.indexOf('mmecnodelogin') !== -1;
      if (isMainOrApi) {
        wxShopLog('请求', `[${label}] ${details.resourceType} ${details.method} ${url.substring(0, 160)}`);
      }
    }
    // 跳过已经是 wx-local 协议的请求（防止无限循环）
    if (url.startsWith('wx-local://')) {
      callback({});
      return;
    }
    // 将 localhost.weixin.qq.com 请求重定向到 wx-local 协议代理，
    // 由主进程 Node.js 直连微信客户端本地服务，绕过 Chromium PNA/CORS/混合内容限制。
    // 【注意】完整目标URL必须编码进查询参数传递——若把端口放在 authority 中
    // (wx-local://host:14013/...)，Chromium 在重定向/协议分发时会吞掉端口号！
    if (url.indexOf('localhost.weixin.qq.com') !== -1) {
      const proxyUrl = 'wx-local://wxproxy.local/?target=' + encodeURIComponent(url);
      addLog('WX-PROXY', '重定向到wx-local', url.substring(0, 90));
      callback({ redirectURL: proxyUrl });
      return;
    }
    // 微信登录相关域名必须跳过广告拦截！
    // wxLogin.js 所在的 iframe（open.weixin.qq.com）及其依赖的脚本/图片资源一旦被
    // 广告拦截规则误杀，iframe 就无法加载、wxLogin.js 不运行，导致永远 checkLogin_fail。
    // EDGE 无广告拦截因此能正常关联登录。此处对微信登录域放行。
    const isWxLoginDomain = url.indexOf('weixin.qq.com') !== -1
      || url.indexOf('sso.e.qq.com') !== -1
      || url.indexOf('qrconnect.qq.com') !== -1;
    if (isWxLoginDomain) {
      // 跳过广告拦截，继续后续处理（媒体嗅探等）
    } else if (isAdUrl(url)) {
      callback({ cancel: true });
      return;
    }
    // 阻止阿里系监控SDK加载，避免在Electron中触发渲染进程崩溃（千问等）
    if (url.indexOf('fireyejs') !== -1 || url.indexOf('arms-retcode') !== -1) {
      addLog('BLOCK', '拦截崩溃SDK(' + label + ')', url.substring(0, 100));
      callback({ cancel: true });
      return;
    }
    if (isMediaUrl(url)) {
      registerMediaCandidate(details.webContentsId, url, {
        source: 'url',
        type: getMediaType(url)
      });
    }
    callback({});
  });

  // onBeforeSendHeaders: Range请求媒体嗅探 + 伪装Sec-CH-UA头
  sess.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const requestHeaders = details.requestHeaders || {};
    // 微信小店诊断：记录发给小店/其CDN的请求带了哪些 Cookie（站点认票据全靠它们；
    // 实测 mmec.wxqcloud.qq.com.cn 的静态资源在应用内返回514而直连200，需要看它收到什么头）
    if ((details.resourceType === 'mainFrame'
        || details.url.indexOf('mmec.wxqcloud') !== -1
        || details.url.indexOf('shop-faas') !== -1)
      && isWxShopDebugUrl(details.url)) {
      const cookieHeader = requestHeaders.Cookie || requestHeaders.cookie || '';
      const pairs = cookieHeader ? cookieHeader.split('; ').filter(Boolean) : [];
      wxShopLog('请求头', `[${label}] ${details.resourceType} ${details.method} ${details.url.substring(0, 120)} | Cookie ${pairs.length}个: ${summarizeCookiePairs(pairs) || '无'} | UA=${String(requestHeaders['User-Agent'] || requestHeaders['user-agent'] || '').substring(0, 60)}`);
    }
    const rangeHeader = requestHeaders.Range || requestHeaders.range;
    if (rangeHeader && isLikelyMediaRequest(details.url, requestHeaders)) {
      registerMediaCandidate(details.webContentsId, details.url, {
        source: 'range-request',
        type: getMediaType(details.url),
        title: getFileNameFromUrl(details.url)
      });
    }
    // 伪装 Sec-CH-UA 头，让网站认为这是真正的 Chrome 浏览器
    if (requestHeaders['Sec-CH-UA'] || requestHeaders['sec-ch-ua']) {
      const key = requestHeaders['Sec-CH-UA'] ? 'Sec-CH-UA' : 'sec-ch-ua';
      requestHeaders[key] = '"Not_A Brand";v="8", "Chromium";v="148", "Google Chrome";v="148"';
    }
    if (requestHeaders['Sec-CH-UA-Mobile'] || requestHeaders['sec-ch-ua-mobile']) {
      const key = requestHeaders['Sec-CH-UA-Mobile'] ? 'Sec-CH-UA-Mobile' : 'sec-ch-ua-mobile';
      requestHeaders[key] = '?0';
    }
    if (requestHeaders['Sec-CH-UA-Platform'] || requestHeaders['sec-ch-ua-platform']) {
      const key = requestHeaders['Sec-CH-UA-Platform'] ? 'Sec-CH-UA-Platform' : 'sec-ch-ua-platform';
      requestHeaders[key] = '"Windows"';
    }
    callback({ requestHeaders });
  });

  // onHeadersReceived: Content-Type媒体嗅探
  sess.webRequest.onHeadersReceived(filter, (details, callback) => {
    // 微信小店诊断：记录响应状态与服务器下发的 Set-Cookie（登录票据是否落下来全看这里）
    if ((details.resourceType === 'mainFrame'
        || details.url.indexOf('shop-faas') !== -1
        || details.url.indexOf('mmecnodelogin') !== -1)
      && isWxShopDebugUrl(details.url)) {
      const setCookies = details.responseHeaders['set-cookie'] || details.responseHeaders['Set-Cookie'] || [];
      wxShopLog('响应头', `[${label}] ${details.statusCode} ${details.url.substring(0, 120)} | Set-Cookie ${setCookies.length}个: ${setCookies.map(s => summarizeCookiePairs([String(s).split(';')[0]])).join('; ') || '无'}`);
    }
    const ct = details.responseHeaders['content-type'] || details.responseHeaders['Content-Type'];
    const cd = details.responseHeaders['content-disposition'] || details.responseHeaders['Content-Disposition'];
    const cl = details.responseHeaders['content-length'] || details.responseHeaders['Content-Length'];
    const contentType = ct && ct[0] ? ct[0] : '';
    const contentDisposition = cd && cd[0] ? cd[0] : '';
    const contentLength = cl && cl[0] ? parseInt(cl[0]) : 0;
    if ((contentType && isMediaContentType(contentType)) || isLikelyMediaResponse(details.url, contentType, contentDisposition, contentLength)) {
      // 缓存文件大小，供 video-element 嗅探时使用
      if (contentLength > 0) {
        const normUrl = normalizeMediaDownloadUrl(details.url);
        globalState.mediaSizeCache.set(normUrl, contentLength);
      }
      registerMediaCandidate(details.webContentsId, details.url, {
        source: 'response-header',
        type: getMediaType(details.url, contentType),
        contentType,
        size: contentLength,
        title: getFileNameFromDisposition(contentDisposition) || getFileNameFromUrl(details.url)
      });
    }
    callback({ responseHeaders: details.responseHeaders });
  });

  // onCompleted: chunked响应更新媒体大小 + 后过滤小文件
  sess.webRequest.onCompleted(filter, (details) => {
    // 第三方抓包：只记白名单域名的完成状态（含二进制上传/下载的大小与类型）
    if (isNetLogUrl(details.url)) {
      let cl = '';
      try {
        const h = details.responseHeaders || {};
        const v = h['content-length'] || h['Content-Length'];
        if (v && v[0]) cl = ' ' + v[0] + 'B';
      } catch (e) {}
      netLog('RES', `[${label}] ${details.statusCode} ${details.method} ${details.mimeType || ''}${cl}${details.fromCache ? ' cache' : ''} ${details.url.substring(0, 400)}`);
    }
    // 微信小店诊断：非200响应与主帧完成都要留痕（403=未登录的标志）
    if (isWxShopDebugUrl(details.url)
      && (details.resourceType === 'mainFrame'
        || details.url.indexOf('shop-faas') !== -1
        || details.url.indexOf('mmecnodelogin') !== -1
        || details.statusCode !== 200)) {
      wxShopLog('请求完成', `[${label}] ${details.statusCode} ${details.method} ${details.url.substring(0, 160)}`);
    }
    // 小店CDN资源出现服务端错误（如缓存中毒的514）→ 置位自愈标记
    if (details.url.indexOf('mmec.wxqcloud') !== -1 && details.statusCode >= 500) {
      wxShopCdnBrokenPending = true;
      wxShopLog('CDN异常标记', `状态${details.statusCode} ${details.url.substring(0, 140)}`);
    }
    if (details.statusCode !== 200) return;
    const url = details.url;
    const tabId = getTabIdFromWebContents(details.webContentsId);
    
    // 缓存实际文件大小，供后续 video-element 嗅探使用
    if (details.responseHeaders) {
      const cl = details.responseHeaders['content-length'] || details.responseHeaders['Content-Length'];
      const actualSize = cl && cl[0] ? parseInt(cl[0]) : 0;
      if (actualSize > 0) {
        const normUrl = normalizeMediaDownloadUrl(url);
        globalState.mediaSizeCache.set(normUrl, actualSize);
      }
    }
    
    if (!tabId) return;
    const list = globalState.mediaUrls.get(tabId);
    if (!list) return;
    const found = list.find(m => m.url === url);
    if (found && details.responseHeaders) {
      const cl = details.responseHeaders['content-length'] || details.responseHeaders['Content-Length'];
      const actualSize = cl && cl[0] ? parseInt(cl[0]) : 0;
      if (actualSize > 0) {
        // 更新文件大小
        if (actualSize > (found.size || 0)) {
          found.size = actualSize;
        }
        // 后过滤：实际大小 < 800KB 且不是流媒体，移除
        const isStream = /\.(m3u8|mpd)(\?|$)/i.test(url);
        if (actualSize < 800 * 1024 && !isStream) {
          const idx = list.indexOf(found);
          if (idx > -1) {
            list.splice(idx, 1);
            addLog('MEDIA', '过滤小文件', `${found.title}: ${actualSize} bytes < 800KB`);
            saveData();   // 列表有增删（低频）才存盘
          }
          return;
        }
        // v2.10.0 仅更新大小不存盘（原先每个媒体响应完成都同步写盘 → 浏览视频站必卡）
        addLog('MEDIA', '更新媒体文件大小', `${found.title}: ${actualSize} bytes`);
      }
    }
  });

  // onBeforeRedirect/onErrorOccurred：小店导航的重定向链与失败原因（目前没有其他地方注册这两个事件，可安全独占）
  sess.webRequest.onBeforeRedirect(filter, (details) => {
    if (isWxShopDebugUrl(details.url)) {
      wxShopLog('服务器重定向', `[${label}] ${details.statusCode} ${details.method} ${details.url.substring(0, 140)} -> ${String(details.redirectURL || '').substring(0, 140)}`);
    }
  });
  sess.webRequest.onErrorOccurred(filter, (details) => {
    if (isWxShopDebugUrl(details.url)) {
      wxShopLog('请求失败', `[${label}] ${details.error} ${details.method} ${details.url.substring(0, 160)}`);
    }
  });

  // will-download: 下载监听（每个session只需注册一次）
  sess.on('will-download', (event, item, webContents) => {
    handleDownload(event, item, webContents);
  });
}

function setupSession() {
  // 为所有会用到的分区注册完整的处理器（广告拦截+媒体嗅探+下载）
  // defaultSession: 主窗口（标签栏、设置页等）
  setupSessionHandlersForPartition(session.defaultSession, 'default');

  // persist:main: 普通标签页使用的分区
  try {
    setupSessionHandlersForPartition(session.fromPartition('persist:main'), 'persist:main');
  } catch(e) {
    addLog('WARN', 'persist:main会话配置失败', e.message || 'unknown');
  }

  // persist:privacy: 无痕模式标签页使用的分区
  try {
    setupSessionHandlersForPartition(session.fromPartition('persist:privacy'), 'persist:privacy');
  } catch(e) {
    addLog('WARN', 'persist:privacy会话配置失败', e.message || 'unknown');
  }
}

function isMediaUrl(url) {
  if (isStaticAssetUrl(url)) return false;
  // 获取URL路径部分（去掉查询参数）
  const pathPart = String(url || '').split('?')[0].toLowerCase();
  // 严格匹配：视频扩展名必须在路径末尾
  const videoExts = ['.mp4','.webm','.ogg','.ogv','.mkv','.avi','.mov','.flv','.m3u8','.mpd','.m4v','.3gp','.wmv'];
  const hasVideoExt = videoExts.some(ext => pathPart.endsWith(ext));
  if (hasVideoExt) return true;
  // 检查URL参数中的视频标识
  const lower = url.toLowerCase();
  return lower.includes('mime=video') ||
    /[?&](type|format|mime|content_type)=([^&]*)(video|mp4|m3u8|mov|webm)/i.test(lower);
}

function getMediaType(url, contentType = '') {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  const pathPart = String(url || '').split('?')[0].toLowerCase();

  // 1. 优先信任明确的 Content-Type
  if (ct && ct !== 'application/octet-stream' && ct !== 'binary/octet-stream') {
    if (ct.startsWith('video/')) return ct;
    if (ct.startsWith('audio/')) return ct;
    if (ct.startsWith('image/')) return ct;
    if (ct === 'application/pdf') return 'application/pdf';
    if (ct === 'application/msword' || ct === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'application/msword';
    if (ct === 'application/vnd.ms-excel' || ct === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'application/vnd.ms-excel';
    if (ct === 'application/vnd.ms-powerpoint' || ct === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'application/vnd.ms-powerpoint';
    if (ct.startsWith('text/')) return ct;
    if (ct === 'application/zip' || ct === 'application/x-rar-compressed' || ct === 'application/x-7z-compressed') return 'application/archive';
  }

  // 2. 从 URL 路径/扩展名推断（兜底）
  const extMatch = pathPart.match(/\.([a-z0-9]+)(?:\?|$|#)/);
  const ext = extMatch ? extMatch[1] : '';

  // 视频
  if (/\.(mp4|m4v|3gp|3g2)(\?|$|#)/i.test(pathPart)) return 'video/mp4';
  if (pathPart.endsWith('.webm')) return 'video/webm';
  if (pathPart.endsWith('.m3u8')) return 'application/x-mpegURL';
  if (pathPart.endsWith('.mpd')) return 'application/dash+xml';
  if (pathPart.endsWith('.mov')) return 'video/quicktime';
  if (pathPart.endsWith('.mkv')) return 'video/x-matroska';
  if (pathPart.endsWith('.avi')) return 'video/x-msvideo';
  if (pathPart.endsWith('.flv')) return 'video/x-flv';
  if (pathPart.endsWith('.wmv')) return 'video/x-ms-wmv';
  if (pathPart.endsWith('.ogv')) return 'video/ogg';
  if (/\.(mp4|webm|m3u8|mpd|mov|mkv|avi|flv|wmv|m4v|3gp|ogv|ts|m4s)(\?|$|#)/i.test(pathPart)) return 'video/unknown';

  // 音频
  if (pathPart.endsWith('.mp3')) return 'audio/mpeg';
  if (pathPart.endsWith('.wav')) return 'audio/wav';
  if (pathPart.endsWith('.aac')) return 'audio/aac';
  if (pathPart.endsWith('.flac')) return 'audio/flac';
  if (pathPart.endsWith('.ogg') || pathPart.endsWith('.oga')) return 'audio/ogg';
  if (pathPart.endsWith('.m4a')) return 'audio/mp4';
  if (/\.(mp3|wav|aac|flac|ogg|oga|m4a|wma)(\?|$|#)/i.test(pathPart)) return 'audio/unknown';

  // 图片
  if (pathPart.endsWith('.png')) return 'image/png';
  if (pathPart.endsWith('.jpg') || pathPart.endsWith('.jpeg')) return 'image/jpeg';
  if (pathPart.endsWith('.gif')) return 'image/gif';
  if (pathPart.endsWith('.webp')) return 'image/webp';
  if (pathPart.endsWith('.svg')) return 'image/svg+xml';
  if (pathPart.endsWith('.bmp')) return 'image/bmp';
  if (pathPart.endsWith('.ico')) return 'image/x-icon';
  if (pathPart.endsWith('.avif')) return 'image/avif';
  if (pathPart.endsWith('.tiff') || pathPart.endsWith('.tif')) return 'image/tiff';
  if (/\.(png|jpe?g|gif|webp|svg|bmp|ico|avif|tiff?|heic|heif)(\?|$|#)/i.test(pathPart)) return 'image/unknown';

  // 文档
  if (pathPart.endsWith('.pdf')) return 'application/pdf';
  if (/\.(doc|docx|dotx)(\?|$|#)/i.test(pathPart)) return 'application/msword';
  if (/\.(xls|xlsx|xlsm|xltx)(\?|$|#)/i.test(pathPart)) return 'application/vnd.ms-excel';
  if (/\.(ppt|pptx|potx)(\?|$|#)/i.test(pathPart)) return 'application/vnd.ms-powerpoint';

  // 压缩包
  if (/\.(zip|rar|7z|tar|gz|bz2|xz)(\?|$|#)/i.test(pathPart)) return 'application/archive';

  // 文本
  if (/\.(txt|md|json|xml|csv|log|js|css|html?)(\?|$|#)/i.test(pathPart)) return 'text/plain';

  // 3. 若 Content-Type 是 application/octet-stream 但 URL 无明显扩展名，
  //    且 contentType 本身以 video/ 开头，仍返回 video/*
  if (ct.startsWith('video/')) return ct;
  if (ct.startsWith('audio/')) return ct;

  return 'video/unknown';
}

function isMediaContentType(ct) {
  const lower = String(ct || '').toLowerCase();
  if (isStaticAssetContentType(lower)) return false;
  return lower.includes('video/') ||
    lower.includes('application/x-mpegurl') ||
    lower.includes('application/vnd.apple.mpegurl') ||
    lower.includes('application/dash+xml');
}

function isStaticAssetUrl(url) {
  const lower = String(url || '').toLowerCase().split('?')[0];
  return /\.(woff2?|ttf|otf|eot|css|js|mjs|map|png|jpe?g|gif|webp|svg|ico|avif|bmp)$/i.test(lower);
}

function isStaticAssetContentType(contentType = '') {
  const lower = String(contentType || '').toLowerCase();
  return lower.includes('font/') ||
    lower.includes('application/font') ||
    lower.includes('application/x-font') ||
    lower.includes('application/woff') ||
    lower.includes('application/woff2') ||
    lower.includes('font-woff2') ||
    lower.includes('text/css') ||
    lower.includes('javascript') ||
    lower.includes('image/');
}

function isLikelyMediaRequest(url, requestHeaders = {}) {
  const lower = String(url || '').toLowerCase();
  if (isStaticAssetUrl(lower)) return false;
  const accept = String(requestHeaders.Accept || requestHeaders.accept || '').toLowerCase();
  if (isStaticAssetContentType(accept)) return false;
  const referer = String(requestHeaders.Referer || requestHeaders.referer || '').toLowerCase();
  return isMediaUrl(lower) ||
    accept.includes('video') ||
    /\/(video|media|vod|play|preview|stream|m3u8|mp4)\b/i.test(lower) ||
    /\/(video|creative|material|asset|library|素材|视频)/i.test(referer);
}

function isLikelyMediaResponse(url, contentType = '', contentDisposition = '', contentLength = 0) {
  const lowerUrl = String(url || '').toLowerCase();
  if (isStaticAssetUrl(lowerUrl) || isStaticAssetContentType(contentType)) return false;
  const lowerDisposition = String(contentDisposition || '').toLowerCase();
  const largeBinary = contentLength > 512 * 1024 && /octet-stream|binary/.test(String(contentType || '').toLowerCase());
  return isMediaUrl(lowerUrl) ||
    /\.(mp4|webm|mov|m4v|m3u8|mpd|m4s|ts)(\?|$)/i.test(lowerDisposition) ||
    /filename=.*\.(mp4|webm|mov|m4v|m3u8|mpd|m4s|ts)/i.test(lowerDisposition) ||
    largeBinary && /\/(video|media|vod|play|preview|stream)\b/i.test(lowerUrl);
}

function isValidVideoCandidate(url, meta = {}) {
  if (!url || isStaticAssetUrl(url) || isStaticAssetContentType(meta.contentType || meta.type || '')) return false;

  // 用更完整的类型推断再过滤一次：图片/文档/压缩包/文本等直接排除，避免被识别成"视频"
  const inferredType = getMediaType(url, meta.contentType || meta.type || '');
  if (inferredType.startsWith('image/') ||
      inferredType.startsWith('application/pdf') ||
      inferredType.startsWith('application/msword') ||
      inferredType.startsWith('application/vnd.ms-excel') ||
      inferredType.startsWith('application/vnd.ms-powerpoint') ||
      inferredType === 'application/archive' ||
      inferredType.startsWith('text/')) {
    return false;
  }

  // 过滤非媒体文件扩展名（.htm, .html, .json, .xml 等）
  const urlPath = String(url).split('?')[0].toLowerCase();
  if (/\.(html?|json|xml|css|js|txt|pdf|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|eot)(\?|$|#)/i.test(urlPath)) return false;
  
  // 忽略小于 800KB 的文件（除非是流媒体格式如 m3u8/mpd）
  const size = meta.size || meta.contentLength || 0;
  const isStream = /\.(m3u8|mpd)(\?|$)/i.test(String(url || ''));
  if (size >= 800 * 1024 || isStream) {
    // 大小已知且 >= 800KB，或者流媒体格式，继续判断
  } else if (size > 0 && size < 800 * 1024) {
    // 大小已知但 < 800KB，直接过滤
    return false;
  } else {
    // size === 0（未知大小），需要进一步判断：
    // 如果是明确的视频类型或视频URL，先放行，后续由 onCompleted 更新大小后再过滤
    const contentType = String(meta.contentType || meta.type || '').toLowerCase();
    if (contentType.includes('video/') || contentType.includes('mpegurl') || contentType.includes('dash+xml')) {
      // 明确是视频类型，放行
    } else if (isMediaUrl(url)) {
      // URL 明确是媒体格式，放行
    } else {
      // 既没有大小信息，也不是明确的视频类型/URL，过滤掉
      return false;
    }
  }
  const title = String(meta.title || getFileNameFromUrl(url) || '').toLowerCase();
  if (isStaticAssetUrl(title)) return false;
  const contentType = String(meta.contentType || meta.type || '').toLowerCase();
  if (contentType.includes('video/') || contentType.includes('mpegurl') || contentType.includes('dash+xml')) return true;
  return isMediaUrl(url) || /\.(mp4|webm|mov|m4v|m3u8|mpd|avi|mkv|flv|wmv)(\?|$)/i.test(title);
}

function getFileNameFromUrl(url) {
  try {
    const u = new URL(url);
    const part = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return part || u.hostname;
  } catch (e) {
    return String(url || '').split('/').pop() || 'media';
  }
}

function getFileNameFromDisposition(contentDisposition = '') {
  const value = String(contentDisposition || '');
  const utf8Match = value.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match) {
    try { return decodeURIComponent(utf8Match[1]); } catch (e) {}
  }
  const normalMatch = value.match(/filename="?([^";]+)"?/i);
  return normalMatch ? normalMatch[1] : '';
}

function registerMediaCandidate(webContentsId, url, meta = {}) {
  if (!globalState.settings.mediaSniffingEnabled) return null;
  if (!url || String(url).startsWith('blob:') || String(url).startsWith('data:')) return null;
  if (!isValidVideoCandidate(url, meta)) return null;
  const tabId = getTabIdFromWebContents(webContentsId);
  if (!tabId) return null;
  if (!globalState.mediaUrls.has(tabId)) globalState.mediaUrls.set(tabId, []);
  const existing = globalState.mediaUrls.get(tabId);

  // URL 去重：归一化后检查是否已经存在，避免重复加入
  const normalizedUrl = normalizeMediaDownloadUrl(url);
  const alreadyExists = existing.some(m => normalizeMediaDownloadUrl(m.url) === normalizedUrl);
  if (alreadyExists) {
    addLog('MEDIA', '跳过重复媒体', `${url} (already in list)`);
    return null;
  }
  
  // 从 URL 或 title 中提取视频基础名称（去掉分辨率标识如 _720p, _1080p, -720, 720p 等）
  const rawName = String(meta.title || getFileNameFromUrl(url) || '').replace(/\.(mp4|webm|mov|m4v|avi|mkv|flv|wmv)$/i, '');
  const baseName = rawName.replace(/[_\- ]*(720p|1080p|480p|360p|240p|144p|720|1080|480|360|240|144)[_\- ]*/gi, '').trim() || rawName;

  // 检查是否已有同名视频的多个分辨率版本
  const sameBase = existing.filter(m => {
    const mRaw = String(m.title || '').replace(/\.(mp4|webm|mov|m4v|avi|mkv|flv|wmv)$/i, '');
    const mBase = mRaw.replace(/[_\- ]*(720p|1080p|480p|360p|240p|144p|720|1080|480|360|240|144)[_\- ]*/gi, '').trim() || mRaw;
    return mBase === baseName && m.url !== url;
  });

  const newSize = meta.size || meta.contentLength || 0;
  // 如果嗅探时没有拿到大小，尝试从缓存中查找（onHeadersReceived/onCompleted 提前缓存）
  if (!newSize) {
    const normUrl = normalizeMediaDownloadUrl(url);
    const cachedSize = globalState.mediaSizeCache.get(normUrl);
    if (cachedSize) {
      meta.size = cachedSize;
    }
  }
  if (sameBase.length > 0) {
    const best = sameBase.reduce((a, b) => ((a.size || 0) > (b.size || 0) ? a : b));
    const bestSize = best.size || 0;

    if (newSize > bestSize) {
      // 新版本文件更大，移除旧的
      const idx = existing.indexOf(best);
      existing.splice(idx, 1);
      addLog('MEDIA', `发现更高清版本(${meta.source})`, `${best.title} → ${rawName}`);
    } else if (newSize === bestSize) {
      // 文件大小相同或都未知，比较 URL 中的分辨率标记
      const newRes = extractResolution(url);
      const oldRes = extractResolution(best.url);
      if (newRes > oldRes) {
        // 新版本分辨率更高，替换旧的
        const idx = existing.indexOf(best);
        existing.splice(idx, 1);
        addLog('MEDIA', `替换为更高分辨率版本(${meta.source})`, `${oldRes}p → ${newRes}p`);
      } else if (newRes === oldRes) {
        // 分辨率相同，保留已有的
        return null;
      } else {
        // 旧版本分辨率更高，忽略新的
        return null;
      }
    } else {
      // 旧版本更大，忽略新的
      return null;
    }
  }

  const found = existing.find(m => m.url === url);
  if (found) {
    // 检查是否已有同名视频的更高分辨率版本，避免被替换后又加回来
    const sameBaseNow = existing.filter(m => {
      const mRaw = String(m.title || '').replace(/\.(mp4|webm|mov|m4v|avi|mkv|flv|wmv)$/i, '');
      const mBase = mRaw.replace(/[_\- ]*(720p|1080p|480p|360p|240p|144p|720|1080|480|360|240|144)[_\- ]*/gi, '').trim() || mRaw;
      return mBase === baseName && m.url !== url;
    });
    if (sameBaseNow.length > 0) {
      const best = sameBaseNow.reduce((a, b) => ((a.size || 0) > (b.size || 0) ? a : b));
      const newRes = extractResolution(url);
      const bestRes = extractResolution(best.url);
      if (bestRes > newRes || (best.size || 0) > (meta.size || meta.contentLength || 0)) {
        // 已有更高清版本，跳过
        return null;
      }
    }
    Object.assign(found, {
      ...meta,
      size: meta.size || found.size || 0,
      contentType: meta.contentType || found.contentType,
      title: meta.title || found.title || getFileNameFromUrl(url)
    });
    saveData();   // 媒体元信息升级（低频，保留）
    return found;
  }

  // 再次检查：防止 onHeadersReceived 把被替换掉的低分辨率版本重新加回来
  const sameBaseFinal = existing.filter(m => {
    const mRaw = String(m.title || '').replace(/\.(mp4|webm|mov|m4v|avi|mkv|flv|wmv)$/i, '');
    const mBase = mRaw.replace(/[_\- ]*(720p|1080p|480p|360p|240p|144p|720|1080|480|360|240|144)[_\- ]*/gi, '').trim() || mRaw;
    return mBase === baseName && m.url !== url;
  });
  if (sameBaseFinal.length > 0) {
    const best = sameBaseFinal.reduce((a, b) => ((a.size || 0) > (b.size || 0) ? a : b));
    const newRes = extractResolution(url);
    const bestRes = extractResolution(best.url);
    if (bestRes > newRes || (best.size || 0) > (meta.size || meta.contentLength || 0)) {
      return null;
    }
  }

  const mediaInfo = {
    url,
    type: meta.type || meta.contentType || getMediaType(url),
    contentType: meta.contentType || '',
    size: meta.size || 0,
    timestamp: Date.now(),
    title: meta.title || getFileNameFromUrl(url),
    source: meta.source || 'unknown'
  };
  existing.push(mediaInfo);
  addLog('MEDIA', `嗅探到媒体(${mediaInfo.source})`, url);
  saveData();   // 新媒体入库（防抖异步，非阻塞）
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('media-detected', { tabId, media: mediaInfo });
  }
  return mediaInfo;
}

// 从 URL 中提取分辨率数字（如 720, 1080, 540 等），返回 0 表示未识别
function extractResolution(url) {
  const lower = String(url || '').toLowerCase();
  const match = lower.match(/[_\- ]*(1080|720|540|480|360|240|144)[_\- p]*/i);
  if (match && match[1]) return parseInt(match[1]);
  // 也尝试匹配 video_1280x720 这种格式
  const dimMatch = lower.match(/(\d{2,4})x(\d{2,4})/i);
  if (dimMatch) return Math.max(parseInt(dimMatch[1]), parseInt(dimMatch[2]));
  return 0;
}

function getTabIdFromWebContents(wcId) {
  for (const [tabId, tab] of globalState.tabs) {
    if (tab.webContents && tab.webContents.id === wcId) return tabId;
  }
  return null;
}

// ==================== 标签页管理 ====================
// ==================== 中转跳转兜底 (go.php / jump.php / url=base64) ====================
// 部分下载站(如 423down.com)使用 go.php?url=<base64> 作为中转页，且服务器会
// 检测 Referer 是否来自站内：若不是则返回"温馨提示"页而非真正跳转。
// 解决方案：1) 打开新标签页时传递来源 Referer；2) 仍然失败时，本地解码 base64 直接跳转。
function extractGoPhpTarget(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!/(go|jump|link|tz|out|redirect)\.php$/i.test(u.pathname) && !/\/go\//i.test(u.pathname)) return null;
    const candidates = ['url', 'u', 'link', 'target', 'go', 'jump', 'redirect'];
    for (const key of candidates) {
      const v = u.searchParams.get(key);
      if (!v) continue;
      let decoded = v;
      // 尝试 base64 解码
      if (/^[A-Za-z0-9+/=_-]+$/.test(v) && v.length >= 8) {
        try {
          const b64 = v.replace(/-/g, '+').replace(/_/g, '/');
          const padded = b64 + '='.repeat((4 - b64.length % 4) % 4);
          const dec = Buffer.from(padded, 'base64').toString('utf8');
          if (/^https?:\/\//i.test(dec)) decoded = dec;
        } catch (e) {}
      }
      // 也可能是 urlencode
      try {
        const dec2 = decodeURIComponent(decoded);
        if (/^https?:\/\//i.test(dec2)) decoded = dec2;
      } catch (e) {}
      if (/^https?:\/\//i.test(decoded)) return decoded;
    }
  } catch (e) {}
  return null;
}

// ==================== 隐藏其他翻译扩展注入页面的悬浮 UI ====================
// 用户只保留沉浸式翻译自带的粉色浮球（imt-fb-* 类）作为唯一翻译入口，
// 其他翻译扩展注入页面的悬浮按钮一律 CSS 隐藏（选择器均经扩展源码核实，不会误伤沉浸式）：
//   - 有道灵动翻译: .floating-ball 悬浮球 + yd-mg-* / yd-image-ocr 自定义元素
//   - 字幕精灵: xykj-* 工具条
//   - 轻氧翻译: #qyt-floating-ball / qyt-fb-*
// 沉浸式浮球用的是 imt-fb-container / imt-fb-btn 等类，源码中不含 "floating-ball" 字符串，不受影响。
function getHideExtFloatUiScript() {
  return `
(function(){
  if (document.getElementById('feimaotui-hide-ext-ui')) return;
  var s = document.createElement('style');
  s.id = 'feimaotui-hide-ext-ui';
  s.textContent = [
    '.floating-ball',
    'yd-mg-icon', 'yd-mg-huaci', 'yd-mg-block-icon', 'yd-image-ocr',
    '[class*="xykj-"]',
    '#qyt-floating-ball', '[class*="qyt-fb-"]'
  ].join(',') + '{display:none !important;visibility:hidden !important;}';
  (document.head || document.documentElement).appendChild(s);
})();
  `;
}

function createTab(url = null, options = {}) {
  const tabId = `tab-${++globalState.tabCounter}`;
  const referrer = options.referrer || '';
  // v2.17.0: 站点日期刷新(腾讯广告/千川)。带 referrer 的是"页面内链接打开新标签",
  // 尊重链接自带的日期筛选不劫持; 书签/历史/地址栏等浏览器UI发起的打开则刷新为今天。
  const rawTargetUrl = url || globalState.settings.homepage;
  const targetUrl = referrer ? rawTargetUrl : refreshSiteDateParams(rawTargetUrl);
  addLog('TAB', '创建标签页', referrer ? `${targetUrl} (referrer=${referrer})` : targetUrl);

  const view = new BrowserView({
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload', 'preload.js'),
      webSecurity: false,
      sandbox: false,
      allowRunningInsecureContent: true,
      nodeIntegrationInSubFrames: true,
      partition: options.privacyMode ? 'persist:privacy' : 'persist:main'
    }
  });

  // 伪装成 Chrome/Edge 浏览器，避免网页因检测到 Electron 而禁用功能
  // Edge 插件商店需要 UA 里带 Edg/ 令牌，否则虽然显示"兼容"但安装流程走不通
  const isEdgeAddons = /microsoftedge\.microsoft\.com/i.test(targetUrl || '');
  const chromeUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
  const edgeUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36 Edg/128.0.0.0';
  view.webContents.setUserAgent(isEdgeAddons ? edgeUserAgent : chromeUserAgent);

  const tab = {
    id: tabId,
    url: targetUrl,
    title: '新标签页',
    favicon: null,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    zoomLevel: (globalState.settings && typeof globalState.settings.defaultZoomLevel === 'number') ? globalState.settings.defaultZoomLevel : 0,
    webContents: view.webContents,
    view: view,
    referrer: referrer,
    goPhpFallbackTried: false,
    openerTabId: options.openerTabId || null
  };

  // 如果有父标签，将新标签插入到父标签右侧
  if (options.openerTabId && globalState.tabs.has(options.openerTabId)) {
    const newTabs = new Map();
    for (const [key, value] of globalState.tabs) {
      newTabs.set(key, value);
      if (key === options.openerTabId) {
        newTabs.set(tabId, tab);
      }
    }
    globalState.tabs = newTabs;
  } else {
    globalState.tabs.set(tabId, tab);
  }
  view.webContents.setZoomLevel((globalState.settings && typeof globalState.settings.defaultZoomLevel === 'number') ? globalState.settings.defaultZoomLevel : 0);

  // 关键修复：把来源页的 Referer 一并传给目标页，避免中转脚本判定为站外访问
  const loadOptions = {};
  if (referrer) loadOptions.httpReferrer = referrer;
  if (options.userAgent) loadOptions.userAgent = options.userAgent;
  view.webContents.loadURL(targetUrl, loadOptions);

  view.webContents.on('did-start-loading', () => {
    tab.loading = true;
    notifyTabUpdate(tabId, { loading: true });
  });

  view.webContents.on('did-stop-loading', () => {
    tab.loading = false;
    tab.canGoBack = view.webContents.canGoBack();
    tab.canGoForward = view.webContents.canGoForward();
    notifyTabUpdate(tabId, { loading: false, canGoBack: tab.canGoBack, canGoForward: tab.canGoForward });
  });

  // SPA 页内跳转（replaceState/pushState，如千川改筛选日期）：不触发整页加载，
  // 必须在这里同步 tab.url 并防抖保存，否则直接关机后会话恢复的是旧 URL
  view.webContents.on('did-navigate-in-page', (event, url, isMainFrame) => {
    if (!isMainFrame || !url || url === 'about:blank') return;
    try {
      if (isNetLogUrl(url)) installNetLogHook(view.webContents);
    } catch (e) {}
    if (tab.url !== url) {
      tab.url = url;
      tab.canGoBack = view.webContents.canGoBack();
      tab.canGoForward = view.webContents.canGoForward();
      notifyTabUpdate(tabId, { url: tab.url, canGoBack: tab.canGoBack, canGoForward: tab.canGoForward });
      addLog('NAV', '页内跳转更新会话', url);
      scheduleSaveTabsSession();
    }
  });

  // v1.5.1: dom-ready 早期兜底注入标记规则CSS（比 did-finish-load 提前一整个渲染阶段）
  // 链路: preload document_start 首帧注入(最早) → dom-ready insertCSS → did-finish-load insertCSS(最后)
  view.webContents.on('dom-ready', () => {
    // 第三方抓包：白名单站点在页面脚本跑起来之前装上接口钩子
    try {
      if (isNetLogUrl(view.webContents.getURL())) installNetLogHook(view.webContents);
    } catch (e) {}
    try {
      const adCss = buildAdblockCss();
      if (adCss) {
        view.webContents.insertCSS(adCss).catch(() => {});
        addLog('ADBLOCK', 'dom-ready早期兜底注入', `${adCss.split('\n').length} 条(含宽松版)`);
      }
    } catch (e) {}
  });

  view.webContents.on('did-finish-load', () => {
    tab.title = view.webContents.getTitle() || tab.url;
    tab.url = view.webContents.getURL();
    addLog('TAB', '页面加载完成', `${tab.title} | ${tab.url}`);
    // 微信小店后台：未登录/登录失效时，站点把业务页渲染成只剩页头的空白壳页
    // （/shop/promotion/、/shop/home、/shop/login 全是壳，壳内文字被样式隐藏，肉眼看就是白屏）。
    // 实测排序后的恢复手段（全部无破坏，绝不动任何 Cookie——小店自己的登录票据也在这些 Cookie 里）：
    //   ① CDN缓存自愈：小店静态资源出现>=500（磁盘缓存把错误页连同缓存头存了下来）→ 清HTTP缓存原地刷新；
    //   ② 壳页 → 直接去 /shop（已登录时站点会自动送回后台）；
    //   ③ 仍壳页 → logout接口+清本域 localStorage/sessionStorage 后再去 /shop；
    //   ④ 仍壳页 → 去根路径 /（实测直接出二维码）。
    // 每标签最多尝试3次防死循环；冷却期内被导航打断时安排定时重探，保证恢复流程一定能走完。
    // 所有探测与动作都会写入 wxshop.log（见 wxShopLog）。
    const wxShopRecovery = () => {
      if (view.webContents.isDestroyed()) return;
      const nowUrl = view.webContents.getURL();
      const isWxShopPage = nowUrl.indexOf('store.weixin.qq.com/shop') !== -1;
      const isWxShopLoginEntry = /^https?:\/\/store\.weixin\.qq\.com\/(?:shop\/?)?(?:[?#]|$)/.test(nowUrl);
      const wxShopTry = tab.wxShopLoginAttempts || 0;
      if (isWxShopPage) {
        wxShopLog('加载完成', `${isWxShopLoginEntry ? '登录入口' : '业务页'} ${nowUrl} | 已尝试${wxShopTry}/3`);
      }
      if (!isWxShopPage || isWxShopLoginEntry) {
        // 登录入口页：顺手确认二维码真的渲染出来了（后续排查"扫码页也是白的"用）
        if (isWxShopPage && isWxShopLoginEntry) {
          view.webContents.executeJavaScript(`(() => ({ qr: Array.from(document.images).some(i => i.naturalWidth >= 300), imgs: document.images.length }))()`)
            .then((r) => wxShopLog('登录页检测', `二维码图=${r && r.qr} 图片数=${r && r.imgs}`))
            .catch(() => {});
        }
        return;
      }
      if (wxShopTry >= 3) {
        if (!tab.wxShopGaveUpLogged) {
          tab.wxShopGaveUpLogged = true;
          wxShopLog('放弃自动恢复', `3次尝试后仍是壳页，请把 wxshop.log 发给开发者 | ${nowUrl}`);
        }
        return;
      }
      // CDN缓存自愈优先：小店静态资源出现过 >=500（缓存里存着错误页）→ 清缓存后原地刷新
      if (wxShopCdnBrokenPending) {
        wxShopCdnBrokenPending = false;
        wxShopLog('CDN缓存自愈', '检测到小店静态资源异常响应，清空HTTP缓存后刷新当前页');
        Promise.resolve(view.webContents.session.clearCache())
          .catch(() => {})
          .then(() => {
            setTimeout(() => {
              if (!view.webContents.isDestroyed()) {
                view.webContents.loadURL(nowUrl).catch((e) => wxShopLog('CDN缓存自愈刷新失败', e.message));
              }
            }, 200);
          });
        return;
      }
      if (Date.now() - (tab.wxShopLoginAttemptAt || 0) <= 5000) {
        // 冷却期内（可能刚被启动自动刷新等打断）：安排冷却结束后再探一次
        if (!tab.wxShopRetryTimer) {
          tab.wxShopRetryTimer = setTimeout(() => {
            tab.wxShopRetryTimer = null;
            wxShopRecovery();
          }, 6500);
        }
        return;
      }
      const probeWxShop = () => view.webContents.executeJavaScript(
        `(() => { const b = document.body; const t = b ? (b.innerText || '') : ''; return { timeout: t.indexOf('登录超时') !== -1, len: t.trim().length, nodes: b ? b.querySelectorAll('*').length : 0, imgs: b ? b.querySelectorAll('img').length : 0, iframes: document.querySelectorAll('iframe').length, htmlLen: document.documentElement.outerHTML.length, text: t.trim().slice(0, 300) }; })()`
      );
      // 壳页特征：明说登录超时，或"文字少 + 节点少 + 无 iframe"
      // （正常登录后的后台页面节点数以千计；实测壳页可以有10张头部logo图，所以不能拿图片数做条件；
      //  二维码登录页本身是入口，不会进这里）
      const isWxShopDeadPage = (r) => !!r && (r.timeout || (r.len < 200 && r.nodes < 600 && r.iframes === 0));
      probeWxShop()
        .then((first) => {
          wxShopLog('壳页探测1', `${nowUrl} | ${JSON.stringify(first)}`);
          if (!isWxShopDeadPage(first)) return;
          // 二次确认，避开页面渲染中的瞬时空白
          setTimeout(() => {
            if (view.webContents.isDestroyed() || wxShopTry !== (tab.wxShopLoginAttempts || 0)) return;
            probeWxShop()
              .then((second) => {
                wxShopLog('壳页探测2', `${view.webContents.getURL().substring(0, 120)} | ${JSON.stringify(second)}`);
                if (!isWxShopDeadPage(second) || view.webContents.isDestroyed()) return;
                tab.wxShopLoginAttempts = wxShopTry + 1;
                tab.wxShopLoginAttemptAt = Date.now();
                // 快照当前会话里的 qq.com/weixin 域 Cookie 名（找出让站点误判"已登录"的票据）
                Promise.resolve(view.webContents.session.cookies.get({}))
                  .then((all) => {
                    const rel = all.filter((c) => (c.domain || '').indexOf('qq.com') !== -1 || (c.domain || '').indexOf('weixin') !== -1);
                    wxShopLog('尝试前Cookie', `第${tab.wxShopLoginAttempts}次 | ${rel.map(c => `${c.domain}|${c.name}=${String(c.value).slice(0, 6)}…${c.expirationDate ? '持久' : '会话'}`).join(' ; ') || '无'}`);
                  })
                  .catch(() => {});
                addLog('TAB', '微信小店壳页，自动恢复', `第${tab.wxShopLoginAttempts}次 | ${second.len}字/${second.nodes}节点 | ${nowUrl}`);
                // ★ 实测教训（2026-12-02）：store.weixin.qq.com 域里的 user_token/compass_* 等 Cookie
                //   很可能就是小店自己的登录票据（清缓存后带这些 Cookie 全部接口 200、进 #/dashboard），
                //   绝不能自动删除！恢复阶梯全部无破坏：
                //   第1次 直接去 /shop（已登录时站点会自动送回后台）；
                //   第2次 先 POST logout + 清本域 localStorage/sessionStorage 再去 /shop；
                //   第3次 去根路径 /（实测同样直接出二维码）。
                const goShopLogin = (target, preScript) => {
                  const run = preScript
                    ? view.webContents.executeJavaScript(preScript).then((res) => {
                        wxShopLog('重置登录态', `第${tab.wxShopLoginAttempts}次 | logout=${res && res.logout} | 已清空本域 localStorage(${(res && res.lsKeys || []).length}键)/sessionStorage(${(res && res.ssKeys || []).length}键)`);
                      }).catch((e) => {
                        wxShopLog('重置登录态', `第${tab.wxShopLoginAttempts}次 | 执行失败: ${e.message}`);
                      })
                    : Promise.resolve();
                  run.catch(() => {}).then(() => {
                    setTimeout(() => {
                      if (!view.webContents.isDestroyed()) {
                        wxShopLog('前往登录页', `第${tab.wxShopLoginAttempts}次 -> ${target}`);
                        view.webContents.loadURL(target).catch((e) => wxShopLog('前往登录页失败', e.message));
                      }
                    }, 300);
                  });
                };
                const attempt = tab.wxShopLoginAttempts;
                if (attempt === 1) {
                  goShopLogin('https://store.weixin.qq.com/shop', null);
                } else if (attempt === 2) {
                  goShopLogin('https://store.weixin.qq.com/shop',
                    `(async () => { const out = { logout: '未发', lsKeys: [], ssKeys: [] }; try { const r = await fetch('/shop-faas/mmecnodelogin/logout?token=&lang=zh_CN', { method: 'POST', credentials: 'include' }); out.logout = r.status; } catch (e) { out.logout = 'ERR:' + e.message; } try { out.lsKeys = Object.keys(localStorage); out.ssKeys = Object.keys(sessionStorage); } catch (e) {} try { localStorage.clear(); sessionStorage.clear(); } catch (e) {} return out; })()`);
                } else {
                  goShopLogin('https://store.weixin.qq.com/', null);
                }
                // 若这次导航又被打断/仍落在壳页，定时器保证冷却结束后自动再探
                if (!tab.wxShopRetryTimer) {
                  tab.wxShopRetryTimer = setTimeout(() => {
                    tab.wxShopRetryTimer = null;
                    wxShopRecovery();
                  }, 7000);
                }
              })
              .catch((e) => wxShopLog('壳页探测2失败', e.message));
          }, 1200);
        })
        .catch((e) => wxShopLog('壳页探测1失败', e.message));
    };
    wxShopRecovery();
    notifyTabUpdate(tabId, { title: tab.title, url: tab.url });
    addToHistory(tab.url, tab.title);
    // 使用保存的缩放级别，不再强制重置
    // 注意：不调用 applyZoomToTab（会同步所有标签页），只在当前标签页应用缩放
    view.webContents.setZoomLevel(tab.zoomLevel);
    addLog('TAB', '页面加载完成-应用缩放', `级别: ${tab.zoomLevel}`);
    applyFontSizeToTab(tab);

    // ==================== 注入微信快捷登录兼容脚本到主帧 ====================
    // 修复 Chromium 148 权限策略名称变更 + iframe allow 属性
    injectWxCompatibilityScript(view.webContents, tab.url);

    // 如果深色模式开启，向新页面注入深色CSS
    const settings = globalState.settings || {};
    if (settings.darkMode) {
      applyDarkModeToTab(tab, true);
    }

    // 修复微信小店客服弹窗位置：强制覆盖 iframe top 值
    view.webContents.insertCSS(`
      /* 微信小店客服 iframe 被错误下拉，强制修正 */
      .assistant-iframe,
      iframe[src*="platformkfim"] {
        top: 0 !important;
      }
    `).catch(() => {});

    // 注入自定义广告规则CSS：did-finish-load 兜底（v1.3.94）
    // 首帧注入在 preload（参考手机版 v2.5.2），此处仅作双保险——防 preload 注入的 style 被站点清理，
    // 并覆盖 preload 注入之后才新增的标记。开关关闭时不注入（与首帧注入一致）。
    const adCssFinal = buildAdblockCss();
    if (adCssFinal) {
      view.webContents.insertCSS(adCssFinal).catch(() => {});
      addLog('ADBLOCK', 'did-finish-load兜底注入', `${adCssFinal.split('\n').length} 条(含宽松版)`);
    }

    // 注入 CSS：隐藏其他翻译扩展的悬浮 UI（只留沉浸式自带的粉色浮球）
    try {
      view.webContents.executeJavaScript(getHideExtFloatUiScript()).catch(() => {});
    } catch (e) {}

    // ==================== go.php / 中转页兜底 ====================
    // 若页面仍然停留在 go.php?url=base64... 之类的中转地址(标题为"温馨提示"等)，
    // 则本地解码 url 参数直接跳到目标地址。
    try {
      const curUrl = tab.url || '';
      const target = extractGoPhpTarget(curUrl);
      const stuckTitles = /温馨提示|处理中|跳转中|安全提示/;
      if (target && !tab.goPhpFallbackTried && (stuckTitles.test(tab.title || '') || /go\.php\?/.test(curUrl))) {
        tab.goPhpFallbackTried = true;
        addLog('TAB', '中转页兜底跳转', `${curUrl} -> ${target}`);
        // 给页面自身的 setTimeout(...)跳转 1 秒机会，再接管
        setTimeout(() => {
          if (!view.webContents || view.webContents.isDestroyed()) return;
          const nowUrl = view.webContents.getURL();
          if (nowUrl === curUrl || /go\.php\?/.test(nowUrl)) {
            view.webContents.loadURL(target, { httpReferrer: curUrl });
          }
        }, 1000);
      }
    } catch (e) {
      addLog('ERROR', '中转页解析失败', e.message);
    }
  });

  view.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // ERR_ABORTED (-3) 是正常的导航取消，不需要报错
    if (errorCode === -3) return;
    addLog('ERROR', '页面加载失败', `${validatedURL} | ${errorDescription} (${errorCode})`);
  });

  // 监听子 frame 加载完成，用于诊断 iframe 加载问题
  view.webContents.on('did-frame-finish-load', (event, isMainFrame, frameProcessId, frameRoutingId) => {
    if (!isMainFrame) {
      try {
        let frameUrl = '';
        try {
          if (typeof view.webContents.getAllFrames === 'function') {
            const allFrames = view.webContents.getAllFrames();
            const frame = allFrames.find(f => f.routingId === frameRoutingId);
            if (frame) frameUrl = frame.url;
          }
        } catch(e) {}
        if (frameUrl) {
          addLog('FRAME', '子框架加载完成', `url=${frameUrl.substring(0, 120)} routingId=${frameRoutingId}`);
        }
      } catch(e) {
        addLog('FRAME', '子框架加载完成', `routingId=${frameRoutingId}`);
      }
    }
  });

  // ========== 腾讯广告面板X按钮检测（已移除，v1.3.85 清理屎山） ==========
  // 旧方案：主进程每1.5s轮询 executeJavaScript 扫描关闭按钮，已废弃且死代码250+行。
  // 现行方案：preload.js 的 MutationObserver 监听 splitview 面板（保留不变）。

  // 监听渲染进程崩溃
  view.webContents.on('render-process-gone', (event, details) => {
    addLog('ERROR', '渲染进程崩溃', `reason=${details.reason} exitCode=${details.exitCode}`);
    // 崩溃后延迟1秒自动重新加载页面
    var crashUrl = tab.url || view.webContents.getURL();
    if (crashUrl && crashUrl !== 'about:blank') {
      addLog('INFO', '崩溃恢复', '1秒后自动重新加载页面...');
      setTimeout(function() {
        try {
          if (!view.webContents.isDestroyed()) {
            view.webContents.loadURL(crashUrl);
            addLog('INFO', '崩溃恢复', '页面已重新加载');
          }
        } catch(e) {
          addLog('ERROR', '崩溃恢复失败', e.message || 'unknown');
        }
      }, 1000);
    }
  });

  // 忽略页面的 beforeunload 阻止：允许导航继续，避免腾讯等页面 onbeforeunload 把"返回"卡在中间态
  view.webContents.on('will-prevent-unload', (event) => {
    event.preventDefault();
  });

  // 兜底：拦截页面 window.close 触发的 webContents 关闭，防止误关掉当前标签页
  // （腾讯广告充值成功页的"返回"按钮会调 window.close，误关标签页/主窗口）
  // 注意：Electron 的 webContents 'close' 事件 event 只有 preventDefault，没有 stopPropagation
  // 注意：Electron 42+ 文档已不含 webContents 'close' 事件，此监听可能不再触发（保留兼容旧版）
  view.webContents.on('close', (event) => {
    event.preventDefault();
    addLog('CLOSE-FIX', '拦截 webContents close', `阻止页面 window.close 关闭标签页 (${tabId})`);
  });

  // v1.3.83：若页面 window.close 绕过注入桩（注入竞态）成功销毁了 webContents，
  // 记录"页面关闭信号"并同步清理标签页簿记（对齐 Chrome：标签页消失可见，浏览器不退）
  // （closeTab 正常关闭由 _closingTabId 标记，不进此分支）
  view.webContents.on('destroyed', () => {
    if (globalState._closingTabId === tabId) return;
    globalState.lastPageCloseSignal = Date.now();
    addLog('CLOSE-FIX', 'webContents 被页面关闭，同步移除标签页', tabId);
    try { finalizeTabRemove(tabId); } catch (e) {}
  });

  // 监听证书错误（微信客户端检测需要 localhost.weixin.qq.com 自签名证书）
  view.webContents.on('certificate-error', (event, url, error, certificate, callback) => {
    const isWeixinLocal = url.includes('localhost.weixin.qq.com');
    addLog(isWeixinLocal ? 'INFO' : 'WARN', '证书错误', `url=${url.substring(0, 80)} error=${error} accepted=${isWeixinLocal}`);
    callback(isWeixinLocal);
  });

  // 监听页面控制台消息，捕获 iframe 内的错误
  view.webContents.on('console-message', (event, level, message, line, sourceId) => {
    // 显示 WX-PRELOAD/WX 相关的所有日志 + 原有 warn/error
    if (level >= 2 || (typeof message === 'string' && (message.indexOf('[WX') !== -1 || message.indexOf('[CLOSE') !== -1))) {
      addLog('CONSOLE', `[${['debug','log','warn','error'][level] || '?'}]`, `${message} (${sourceId}:${line})`);
    }
    // 微信小店诊断：小店页面自己的报错/警告镜像到专用日志
    if (level >= 2 && (isWxShopDebugUrl(String(sourceId || '')) || isWxShopDebugUrl(String(tab.url || '')))) {
      wxShopLog('页面报错', `${message} (${String(sourceId || '').substring(0, 100)}:${line})`);
    }
  });

  // 微信小店诊断：服务器重定向与最终落地地址
  view.webContents.on('did-redirect-navigation', (event, url, isInPlace, isMainFrame) => {
    if (isMainFrame && isWxShopDebugUrl(url)) {
      wxShopLog('服务器重定向', `${url.substring(0, 160)}`);
    }
  });
  view.webContents.on('did-navigate', (event, url) => {
    if (isWxShopDebugUrl(url)) {
      wxShopLog('导航落地', url.substring(0, 160));
    }
  });

  view.webContents.on('page-title-updated', (event, title) => {
    tab.title = title;
    notifyTabUpdate(tabId, { title });
  });

  view.webContents.on('page-favicon-updated', (event, favicons) => {
    if (favicons && favicons.length > 0) {
      tab.favicon = favicons[0];
      notifyTabUpdate(tabId, { favicon: favicons[0] });
    }
  });

  // 拦截所有非 http/https 协议的链接，避免弹出系统"找不到应用"对话框
  // 允许 about: 协议（iframe 初始化需要 about:blank）
  const isUnknownProtocol = (url) => /^[a-z][a-z0-9+.-]*:/i.test(url) && !/^(https?|about):/i.test(url);

  // 允许通过系统打开的外部协议白名单（微信、QQ、腾讯等）
  const isExternalProtocol = (url) => /^(weixin|tencent|qq|mqq|alipays|mailto|tel|taobao|tmall):/i.test(url);

  // 调试日志：记录所有导航事件，帮助追踪 bytedance 弹窗来源
  view.webContents.on('will-navigate', (event, url) => {
    if (isExternalProtocol(url)) {
      event.preventDefault();
      shell.openExternal(url).catch(() => {});
      addLog('EXT', '通过系统打开外部协议(will-navigate)', url);
      return;
    }
    if (isUnknownProtocol(url)) {
      event.preventDefault();
      addLog('BLOCK', '拦截未知协议(will-navigate)', url);
      return;
    }
    addLog('NAV', 'will-navigate', url);
  });

  view.webContents.on('did-start-navigation', (event, url, isInPlace, isMainFrame, frameProcessId, frameRoutingId) => {
    if (isExternalProtocol(url)) {
      event.preventDefault && event.preventDefault();
      shell.openExternal(url).catch(() => {});
      addLog('EXT', '通过系统打开外部协议(did-start-navigation)', `url=${url} isMainFrame=${isMainFrame}`);
      return;
    }
    if (isUnknownProtocol(url)) {
      event.preventDefault && event.preventDefault();
      addLog('BLOCK', '拦截未知协议(did-start-navigation)', `url=${url} isMainFrame=${isMainFrame}`);
      return;
    }
    addLog('NAV', 'did-start-navigation', `url=${url} isMainFrame=${isMainFrame}`);

    // 微信小店诊断：主帧导航开始（含页内路由）
    if (isMainFrame && isWxShopDebugUrl(url)) {
      wxShopLog('导航开始', `${isInPlace ? '页内' : '全新'} ${url.substring(0, 160)}`);
    }

    // 在主帧导航开始时注入浏览器伪装代码，确保网页脚本运行前环境已伪装
    if (isMainFrame) {
      view.webContents.executeJavaScript(`
        (function() {
          if (window.__feimaotuiSpoofed) return;
          window.__feimaotuiSpoofed = true;

          // 伪装 navigator 核心属性
          var _realUA = navigator.userAgent;
          var _spoofedUA = _realUA.replace(/Electron\/[\d.]+\s?/g, '').replace(/Feimaotui-Browser\/[\d.]+\s?/g, '');
          Object.defineProperty(navigator, 'userAgent', {
            get: function() { return _spoofedUA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'; }
          });
          Object.defineProperty(navigator, 'vendor', {
            get: function() { return 'Google Inc.'; }
          });
          Object.defineProperty(navigator, 'platform', {
            get: function() { return 'Win32'; }
          });
          Object.defineProperty(navigator, 'webdriver', {
            get: function() { return false; }
          });
          Object.defineProperty(navigator, 'languages', {
            get: function() { return ['zh-CN', 'zh', 'en']; }
          });
          Object.defineProperty(navigator, 'hardwareConcurrency', {
            get: function() { return 8; }
          });
          Object.defineProperty(navigator, 'deviceMemory', {
            get: function() { return 8; }
          });

          // 删除 Electron 痕迹
          try {
            if (window.process && window.process.versions) {
              delete window.process.versions.electron;
              delete window.process.versions.node;
              delete window.process.versions.chrome;
            }
            try { delete window.process; } catch(e) {}
          } catch(e) {}

          // 伪装 window.chrome
          if (!window.chrome) {
            window.chrome = {
              runtime: { connect: function(){}, sendMessage: function(){} },
              loadTimes: function() { return { commitLoadTime: Date.now()/1000, connectionInfo: 'http/1.1', finishDocumentLoadTime: Date.now()/1000, finishLoadTime: Date.now()/1000, firstPaintAfterLoadTime: 0, firstPaintTime: Date.now()/1000, navigationType: 'Other', npnNegotiatedProtocol: 'unknown', wasAlternateProtocolAvailable: false, wasFetchedViaSpdy: true, wasNpnNegotiated: true }; },
              csi: function() { return { onloadT: Date.now(), pageT: 300, startE: Date.now()-300, tran: 15 }; },
              app: { isInstalled: false, InstallState: { INSTALLED: 'installed', DISABLED: 'disabled', NOT_INSTALLED: 'not_installed' }, RunningState: { RUNNING: 'running', CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run' } },
              storage: {}
            };
          }
          // 屏蔽 window.close：防止页面（如腾讯广告的"返回"按钮）调用后关闭 webview/app
          // 必须在主世界执行，preload 隔离世界覆盖无效。
          // v1.3.82：桩被调用时经 DOM 自定义事件通知 preload（跨世界唯一通道）转发主进程，
          // 记录"页面关闭信号"，供主窗口 close 区分用户点X与页面冒泡关闭。
          try {
            window.close = function() {
              try { console.log('[CLOSE-STUB] page called window.close (blocked)'); } catch (e2) {}
              try { document.dispatchEvent(new CustomEvent('fmt-page-close-attempt')); } catch (e2) {}
            };
          } catch (e) {}
          // v1.4.1: 记录右键目标元素（主世界，事件 target 直取）
          // "标记为广告"改用此记录，替代 elementFromPoint(params.x,y) ——
          // 页面缩放/Windows DPI 下 context-menu 坐标与页面视口坐标会错位，
          // 导致右键点 A 标到 B（标记不到/错误标记）。手机版精准的本质就是零坐标换算。
          try {
            document.addEventListener('contextmenu', function(ev) {
              try { window.__fmtCtxTarget = ev.target; } catch (err) {}
            }, true);
          } catch (e) {}
        })();
      `, true).catch(() => {});
    }
  });

  view.webContents.on('will-frame-navigate', (event, url, isMainFrame, frameProcessId, frameRoutingId) => {
    if (isExternalProtocol(url)) {
      event.preventDefault();
      shell.openExternal(url).catch(() => {});
      addLog('EXT', '通过系统打开外部协议(will-frame-navigate)', `url=${url} isMainFrame=${isMainFrame}`);
      return;
    }
    if (isUnknownProtocol(url)) {
      event.preventDefault();
      addLog('BLOCK', '拦截未知协议(will-frame-navigate)', `url=${url} isMainFrame=${isMainFrame}`);
      return;
    }
    addLog('NAV', 'will-frame-navigate', `url=${url} isMainFrame=${isMainFrame}`);
  });

  view.webContents.setWindowOpenHandler(({ url, referrer, disposition, features }) => {
    if (isExternalProtocol(url)) {
      shell.openExternal(url).catch(() => {});
      addLog('EXT', '通过系统打开外部协议(setWindowOpenHandler)', `url=${url} disposition=${disposition}`);
      return { action: 'deny' };
    }
    if (isUnknownProtocol(url)) {
      addLog('BLOCK', '拦截未知协议(setWindowOpenHandler)', `url=${url} disposition=${disposition}`);
      return { action: 'deny' };
    }
    // 拦截占位/脚本 URL：巨量引擎、千川等页面会 window.open('about:blank')
    // 触发前台标签，被 createTab 成空白页；这里直接 deny，避免多出空白标签。
    if (/^(about:blank|about:srcdoc|javascript:)/i.test(url)) {
      addLog('BLOCK', '拦截占位URL(setWindowOpenHandler)', `url=${url} disposition=${disposition}`);
      return { action: 'deny' };
    }
    addLog('NAV', 'setWindowOpenHandler', `url=${url} disposition=${disposition}`);
    // 微信小店客服/平台相关页面：允许窗口正常打开，否则页面 JS 初始化会失败
    if (/platformkfim|shop\/kf|shop\/platform/i.test(url)) {
      return { action: 'allow' };
    }
    const refUrl = (referrer && referrer.url) ? referrer.url : (tab.url || view.webContents.getURL() || '');
    createTab(url, { referrer: refUrl, openerTabId: tabId });
    return { action: 'deny' };
  });

  view.webContents.on('new-window', (event, url, frameName, disposition, options, additionalFeatures, referrer, postBody) => {
    if (isUnknownProtocol(url)) {
      event.preventDefault();
      addLog('BLOCK', '拦截未知协议(new-window)', `url=${url} disposition=${disposition}`);
      return;
    }
    addLog('NAV', 'new-window', `url=${url} disposition=${disposition}`);
  });

  // setWindowOpenHandler 的 allow 分支会创建真正的子窗口（type 'window'，全局兜底放过），
  // 拦截其子窗口的 window.close 冒泡，防止腾讯广告等页面关闭子窗口时连带退出整个 app。
  view.webContents.on('did-create-window', (childWin) => {
    try {
      childWin.webContents.on('close', (e) => {
        addLog('QUIT-DIAG', '拦截子窗口 close', `url=${childWin.webContents.getURL()}`);
        e.preventDefault();
      });
    } catch (e) {}
  });

  // 右键菜单：禁用 BrowserView 默认菜单，用自定义 context-menu 事件
  view.webContents.setIgnoreMenuShortcuts(true);
  view.webContents.on('context-menu', (e, params) => {
    showPageContextMenu(tabId, params);
  });

  // Ctrl+滚轮页面缩放 - 在BrowserView层面监听
  view.webContents.on('input-event', (event, inputEvent) => {
    const isCtrlPressed = inputEvent.control === true ||
      inputEvent.ctrlKey === true ||
      (Array.isArray(inputEvent.modifiers) && inputEvent.modifiers.includes('control'));
    if (inputEvent.type === 'mouseWheel' && isCtrlPressed) {
      event.preventDefault();
      const currentLevel = typeof tab.zoomLevel === 'number' ? tab.zoomLevel : view.webContents.getZoomLevel();
      const direction = getWheelDirection(inputEvent);
      if (direction === 0) return;
      const newLevel = Math.max(-3, Math.min(3, currentLevel + direction * 0.5));
      applyZoomToTab(tab, newLevel, `BrowserView输入事件${direction > 0 ? '放大' : '缩小'}`);
    }
    // 右侧面板打开时，点击网页内容区也应收回面板。
    // BrowserView 是原生网页层，点击不会冒泡到 renderer 的 document.mousedown，
    // 因此必须在主进程捕获 mouseDown，再通知 renderer 统一关闭面板。
    if (inputEvent.type === 'mouseDown' && rightPanelOpen) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('browser-view-clicked', { tabId });
      }
    }
  });

  // F5 刷新 - 使用 before-input-event 更可靠地捕获键盘事件
  view.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F5') {
      event.preventDefault();
      view.webContents.reload();
      addLog('NAV', 'F5 刷新页面', tab.url);
    }
  });

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tab-created', {
      id: tabId, url: tab.url, title: tab.title, active: options.active !== false,
      openerTabId: options.openerTabId || null
    });
    // 自动保存会话
    saveTabsSession();
  }

  if (options.active !== false) {
    activateTab(tabId);
  }

  return tabId;
}

function activateTab(tabId) {
  if (!globalState.tabs.has(tabId)) return;
  globalState.activeTabId = tabId;
  const tab = globalState.tabs.get(tabId);
  addLog('TAB', '激活标签页', tabId);

  // v2.10.0 后台标签静音 + 后台节流：原先隐藏标签里的视频/音频/动画/定时器继续全速跑，
  // 开一堆标签后 CPU/内存持续占用，用户体感"越用越卡"。切走即静音，后台标签降频，切回恢复。
  try {
    globalState.tabs.forEach((t, id) => {
      if (!t || !t.webContents || t.webContents.isDestroyed()) return;
      const isActive = id === tabId;
      try { t.webContents.setAudioMuted(!isActive); } catch (e) {}
      if (typeof t.webContents.setBackgroundThrottling === 'function') {
        try { t.webContents.setBackgroundThrottling(!isActive); } catch (e) {}
      }
    });
  } catch (e) {}

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBrowserView(tab.view);
    resizeActiveTab();
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tab-activated', { tabId });
  }
}

function closeTab(tabId) {
  if (!globalState.tabs.has(tabId)) return;
  const tab = globalState.tabs.get(tabId);
  addLog('TAB', '关闭标签页', tabId);
  globalState.mediaUrls.delete(tabId);
  if (tab.view) {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.getBrowserView() === tab.view) {
      mainWindow.setBrowserView(null);
    }
    // v1.3.82：标记这是用户/程序正常关闭，destroyed 监听不当作页面异常销毁
    globalState._closingTabId = tabId;
    try { tab.view.webContents.destroy(); } catch (e) {}
    setTimeout(() => { if (globalState._closingTabId === tabId) globalState._closingTabId = null; }, 0);
  }
  finalizeTabRemove(tabId);
}

// v1.3.83：标签页移除的公共簿记（从 tabs 删除、切换活动标签、通知渲染层、保存会话）。
// closeTab 和「页面绕过桩自行销毁 webContents」两条路径都走这里，保证状态一致。
function finalizeTabRemove(tabId) {
  if (!globalState.tabs.has(tabId)) return;
  globalState.tabs.delete(tabId);

  if (globalState.activeTabId === tabId) {
    const remaining = Array.from(globalState.tabs.keys());
    if (remaining.length > 0) {
      activateTab(remaining[0]);
    } else {
      globalState.activeTabId = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setBrowserView(null);
      }
      addLog('QUIT-DIAG', '最后一个标签页关闭，主窗口保持打开', `tabs=${globalState.tabs.size}`);
    }
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tab-closed', { tabId });
  }
  // 自动保存会话
  saveTabsSession();
}

function reorderTabs(tabIds) {
  if (!Array.isArray(tabIds)) return false;
  const oldTabs = globalState.tabs;
  const reordered = new Map();
  tabIds.forEach(tabId => {
    if (oldTabs.has(tabId)) {
      reordered.set(tabId, oldTabs.get(tabId));
    }
  });
  oldTabs.forEach((tab, tabId) => {
    if (!reordered.has(tabId)) {
      reordered.set(tabId, tab);
    }
  });
  globalState.tabs = reordered;
  addLog('TAB', '标签页排序已更新', Array.from(reordered.keys()).join(','));
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tabs-reordered', { tabIds: Array.from(reordered.keys()) });
  }
  // 自动保存会话（排序变化）
  saveTabsSession();
  return true;
}

function notifyTabUpdate(tabId, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tab-updated', { tabId, ...data });
  }
}

function addToHistory(url, title) {
  if (!url || url === 'about:blank') return;
  const entry = { url, title: title || url, timestamp: Date.now() };
  const idx = globalState.history.findIndex(h => h.url === url);
  if (idx !== -1) globalState.history.splice(idx, 1);
  globalState.history.unshift(entry);
  if (globalState.history.length > 1000) globalState.history = globalState.history.slice(0, 1000);
}

// ==================== 下载管理 ====================
function normalizeDownloadFilePath(filePath) {
  const normalized = path.normalize(String(filePath || ''));
  if (!normalized || !fs.existsSync(normalized)) {
    throw new Error(`文件不存在：${normalized || filePath}`);
  }
  return normalized;
}

function copyFileForChat(filePath) {
  return new Promise((resolve) => {
    const normalized = normalizeDownloadFilePath(filePath);
    clipboard.writeText(normalized);

    // Windows 下把“文件本体”放进剪贴板，这样微信/QQ聊天框里 Ctrl+V 是粘贴文件，
    // 不是只粘贴一段路径。非 Windows 环境则退化为复制完整路径。
    if (process.platform !== 'win32') {
      resolve({ success: true, filePath: normalized, mode: 'text' });
      return;
    }

    const escaped = normalized.replace(/'/g, "''");
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$files = New-Object System.Collections.Specialized.StringCollection',
      `$null = $files.Add('${escaped}')`,
      '[System.Windows.Forms.Clipboard]::SetFileDropList($files)'
    ].join('; ');

    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true }, (error) => {
      if (error) {
        addLog('DOWNLOAD', '复制文件到剪贴板失败，已复制路径', error.message);
        resolve({ success: true, filePath: normalized, mode: 'text', warning: error.message });
        return;
      }
      resolve({ success: true, filePath: normalized, mode: 'file' });
    });
  });
}

async function openChatTarget(target) {
  const normalizedTarget = String(target || '').toLowerCase();
  const protocol = normalizedTarget === 'qq' ? 'tencent://' : 'weixin://';
  const label = normalizedTarget === 'qq' ? 'QQ' : '微信';

  try {
    await shell.openExternal(protocol);
    return { success: true, target: normalizedTarget, label, method: 'protocol' };
  } catch (e) {}

  if (process.platform === 'win32') {
    const candidates = normalizedTarget === 'qq'
      ? [
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tencent', 'QQNT', 'QQ.exe'),
          path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tencent', 'QQNT', 'QQ.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Tencent', 'QQNT', 'QQ.exe')
        ]
      : [
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tencent', 'WeChat', 'WeChat.exe'),
          path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tencent', 'WeChat', 'WeChat.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Tencent', 'WeChat', 'WeChat.exe')
        ];
    for (const exePath of candidates) {
      if (exePath && fs.existsSync(exePath)) {
        shell.openPath(exePath);
        return { success: true, target: normalizedTarget, label, method: 'exe' };
      }
    }
  }

  return { success: false, target: normalizedTarget, label, error: `未能自动打开${label}，请手动打开${label}` };
}

function buildDownloadKey(item) {
  const url = item.getURL() || '';
  const fileName = item.getFilename() || '';
  const totalBytes = item.getTotalBytes() || 0;
  return `${url}|${fileName}|${totalBytes}`;
}

function normalizeMediaDownloadUrl(rawUrl) {
  if (!rawUrl) return '';
  const text = String(rawUrl).trim();
  try {
    const parsed = new URL(text);
    parsed.hash = '';
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    const normalized = parsed.toString();
    return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  } catch (e) {
    const withoutHash = text.split('#')[0];
    return withoutHash.endsWith('/') ? withoutHash.slice(0, -1) : withoutHash;
  }
}

function sanitizeRoughMediaTitle(title) {
  const rawTitle = String(title || '').trim();
  const cleaned = rawTitle
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/[^\p{Script=Han}a-zA-Z0-9]+/gu, '')
    .trim();
  const result = cleaned || '未命名视频';
  // 命名规则样例：sanitizeRoughMediaTitle('AA-老南6月13日素材1.剪辑') === 'AA老南6月13日素材1剪辑'
  // 命名规则样例：sanitizeRoughMediaTitle('子凤6月11日.混剪小文5') === '子凤6月11日混剪小文5'
  return result.slice(0, 120);
}

function getSafeExtension(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  return '.mp4';
}

function ensureUniqueFilePath(dir, fileName) {
  const ext = path.extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  let target = path.join(dir, fileName);
  let index = 1;
  while (fs.existsSync(target)) {
    target = path.join(dir, `${base} (${index})${ext}`);
    index++;
  }
  return target;
}

function buildMediaSaveFileName(pendingMedia, originalFileName) {
  if (!pendingMedia || !pendingMedia.roughName) return originalFileName;
  const baseName = sanitizeRoughMediaTitle(pendingMedia.fileName || pendingMedia.title || originalFileName);
  // 从URL提取扩展名，避免服务器返回的.htm被误用
  let extension = getSafeExtension(pendingMedia.url || originalFileName);
  if (extension === '.htm' || extension === '.html') {
    extension = '.mp4';
  }
  return `${baseName}${extension}`;
}

function getDownloadUrlCandidates(item, downloadUrl) {
  const candidates = new Set();
  if (downloadUrl) candidates.add(downloadUrl);

  try {
    if (typeof item.getURLChain === 'function') {
      const chain = item.getURLChain() || [];
      chain.forEach(url => {
        if (url) candidates.add(url);
      });
    }
  } catch (e) {}

  return Array.from(candidates);
}

function findRecentPendingMediaDownload(webContents) {
  const now = Date.now();
  const webContentsId = webContents && webContents.id;
  let best = null;
  for (const [key, pending] of pendingMediaDownloads.entries()) {
    if (!pending) continue;
    if (webContentsId && pending.webContentsId && pending.webContentsId !== webContentsId) continue;
    if (now - (pending.startedAt || 0) > PENDING_MEDIA_FALLBACK_WINDOW_MS) continue;
    if (!best || (pending.startedAt || 0) > (best.startedAt || 0)) {
      best = { key, ...pending };
    }
  }
  if (best) {
    pendingMediaDownloads.get(best.key).roughName = true;
  }
  return best;
}

function findPendingMediaDownload(item, downloadUrl, webContents, _downloadId) {
  const candidates = getDownloadUrlCandidates(item, downloadUrl);
  const normalizedCandidates = new Set(candidates.map(normalizeMediaDownloadUrl).filter(Boolean));

  for (const candidate of candidates) {
    const pending = pendingMediaDownloads.get(candidate);
    if (pending) return { key: candidate, ...pending };
  }

  for (const [key, pending] of pendingMediaDownloads.entries()) {
    const pendingUrl = normalizeMediaDownloadUrl(key || pending.url);
    if (pendingUrl && normalizedCandidates.has(pendingUrl)) {
      return { key, ...pending };
    }
  }

  const fallback = findRecentPendingMediaDownload(webContents);
  if (fallback) {
    addLog('DOWNLOAD', '媒体匹配(时间fallback)', `${item.getFilename()} -> ${fallback.fileName || fallback.url}`);
  }
  return fallback;
}

function cancelDuplicateDownload(event, item, key, reason) {
  try {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (item && typeof item.cancel === 'function') item.cancel();
  } catch (e) {}
  addLog('DOWNLOAD', '忽略重复下载', reason);
}

function handleDownload(event, item, webContents) {
  if (processedDownloadItems.has(item)) {
    addLog('DOWNLOAD', '忽略重复下载', item.getFilename());
    return;
  }
  processedDownloadItems.add(item);

  const downloadUrl = item.getURL();
  const pendingMedia = findPendingMediaDownload(item, downloadUrl, webContents, '');
  const isMediaDownload = Boolean(pendingMedia);

  // 媒体下载跳过recentDownloadKeys去重（由download-media-list统一调度）
  if (!isMediaDownload) {
    const now = Date.now();
    const key = buildDownloadKey(item);
    for (const [oldKey, oldTime] of recentDownloadKeys) {
      if (now - oldTime > DUPLICATE_DOWNLOAD_WINDOW_MS) {
        recentDownloadKeys.delete(oldKey);
      }
    }
    const lastTime = recentDownloadKeys.get(key);
    if (lastTime && now - lastTime < DUPLICATE_DOWNLOAD_WINDOW_MS) {
      cancelDuplicateDownload(event, item, key, item.getFilename());
      return;
    }
    recentDownloadKeys.set(key, now);
  }

  const downloadId = `download-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const fileName = item.getFilename();
  if (!isMediaDownload) {
    addLog('DOWNLOAD', '非媒体下载(未匹配嗅探)', `${item.getURL()} -> ${fileName}`);
  }
  if (isMediaDownload) pendingMediaDownloads.delete(pendingMedia.key);
  const saveFileName = isMediaDownload ? buildMediaSaveFileName(pendingMedia, fileName) : fileName;
  if (!fs.existsSync(globalState.settings.downloadPath)) {
    fs.mkdirSync(globalState.settings.downloadPath, { recursive: true });
  }
  const filePath = isMediaDownload && pendingMedia.roughName
    ? ensureUniqueFilePath(globalState.settings.downloadPath, saveFileName)
    : path.join(globalState.settings.downloadPath, saveFileName);
  item.setSavePath(filePath);

  const mediaTitle = pendingMedia ? (pendingMedia.fileName || pendingMedia.title || getFileNameFromUrl(downloadUrl)) : '';
  if (isMediaDownload) {
    addLog('DOWNLOAD', '媒体下载命名', `${mediaTitle} -> ${saveFileName}`);
  }

  const info = {
    id: downloadId, fileName: saveFileName, filePath, url: downloadUrl,
    totalBytes: item.getTotalBytes(), receivedBytes: 0,
    startTime: Date.now(), state: 'progressing', paused: false,
    category: isMediaDownload ? 'media' : 'normal',
    mediaUrl: isMediaDownload ? pendingMedia.url : '',
    mediaTitle,
  };
  downloadItems.set(downloadId, item);
  globalState.downloads.set(downloadId, info);
  addLog('DOWNLOAD', '开始下载', fileName);
  saveData();

  item.on('updated', (event, state) => {
    info.receivedBytes = item.getReceivedBytes();
    info.totalBytes = item.getTotalBytes();
    info.state = state;
    info.paused = item.isPaused();
    // v2.10.0 不再在每个下载进度回调里存盘（进度只走内存 + IPC），
    // 下载完成/退出时统一落盘，根治"一下载整个窗口就卡"
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(isMediaDownload ? 'media-download-progress' : 'download-progress', info);
    }
  });

  item.on('done', (event, state) => {
    info.state = state;
    info.endTime = Date.now();
    info.paused = false;
    downloadItems.delete(downloadId);
    addLog('DOWNLOAD', state === 'completed' ? '下载完成' : '下载失败', fileName);
    saveData();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(isMediaDownload ? 'media-download-completed' : 'download-completed', info);
    }
  });

  if (mainWindow && !mainWindow.isDestroyed()) {
    saveData();
    mainWindow.webContents.send(isMediaDownload ? 'media-download-started' : 'download-started', info);
  }
}

function getAllMediaUrls() {
  const result = [];
  const seen = new Set();
  // v2.10.0 性能：原先每个媒体都对 downloads 做全量线性查找（O(n²)），媒体/下载多时明显卡；
  // 改为先建一次 Map 索引（O(n)）后 O(1) 命中。
  const mediaDownloadIndex = new Map();
  globalState.downloads.forEach(item => {
    if (!item || item.category !== 'media') return;
    if (item.mediaUrl) mediaDownloadIndex.set(item.mediaUrl, item);
    if (item.url && !mediaDownloadIndex.has(item.url)) mediaDownloadIndex.set(item.url, item);
  });
  globalState.mediaUrls.forEach((items, tabId) => {
    (items || []).forEach(media => {
      if (!media || !media.url || seen.has(media.url)) return;
      seen.add(media.url);
      const download = mediaDownloadIndex.get(media.url);
      result.push({ ...media, tabId, download });
    });
  });
  globalState.downloads.forEach(download => {
    if (!download || download.category !== 'media') return;
    const url = download.mediaUrl || download.url;
    if (!url || seen.has(url)) return;
    seen.add(url);
    result.push({
      url,
      type: download.contentType || 'video/unknown',
      contentType: download.contentType || '',
      size: download.totalBytes || 0,
      timestamp: download.startTime || Date.now(),
      title: download.mediaTitle || download.fileName || getFileNameFromUrl(url),
      source: 'download-record',
      tabId: 'download-record',
      download
    });
  });
  return result;
}

function pauseDownload(downloadId) {
  const item = downloadItems.get(downloadId);
  const info = globalState.downloads.get(downloadId);
  if (!item || !info) return { success: false, error: '下载任务不存在或已完成' };
  try {
    if (!item.isPaused()) item.pause();
    info.paused = true;
    info.state = 'progressing';
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('download-progress', info);
    addLog('DOWNLOAD', '暂停下载', info.fileName);
    return { success: true, download: info };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

function resumeDownload(downloadId) {
  const item = downloadItems.get(downloadId);
  const info = globalState.downloads.get(downloadId);
  if (!item || !info) return { success: false, error: '下载任务不存在或已完成' };
  try {
    if (item.canResume && item.canResume()) {
      item.resume();
    } else if (item.isPaused()) {
      item.resume();
    }
    info.paused = false;
    info.state = 'progressing';
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('download-progress', info);
    addLog('DOWNLOAD', '继续下载', info.fileName);
    return { success: true, download: info };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// 一键暂停所有进行中的下载
function pauseAllDownloads() {
  let count = 0;
  for (const [downloadId, info] of globalState.downloads) {
    if (info.state === 'progressing' && !info.paused) {
      const item = downloadItems.get(downloadId);
      if (item && !item.isPaused()) {
        try { item.pause(); } catch (e) {}
      }
      info.paused = true;
      info.state = 'progressing';
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('download-progress', info);
      count++;
    }
  }
  addLog('DOWNLOAD', '一键暂停全部下载', `共暂停 ${count} 个任务`);
  return { success: true, pausedCount: count };
}

// 一键继续所有已暂停的下载
function resumeAllDownloads() {
  let count = 0;
  for (const [downloadId, info] of globalState.downloads) {
    if (info.state === 'progressing' && info.paused) {
      const item = downloadItems.get(downloadId);
      if (item) {
        try {
          if (item.canResume && item.canResume()) item.resume();
          else if (item.isPaused()) item.resume();
        } catch (e) {}
      }
      info.paused = false;
      info.state = 'progressing';
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('download-progress', info);
      count++;
    }
  }
  addLog('DOWNLOAD', '一键继续全部下载', `共继续 ${count} 个任务`);
  return { success: true, resumedCount: count };
}

// 获取所有下载的暂停状态
function getAllDownloadPauseState() {
  let total = 0;
  let pausedCount = 0;
  for (const [downloadId, info] of globalState.downloads) {
    if (info.state === 'progressing') {
      total++;
      if (info.paused) pausedCount++;
    }
  }
  return { total, pausedCount };
}

// ==================== 翻译功能 ====================
const TRANSLATE_TIMEOUT = 4500;
let edgeTranslateToken = null;
let edgeTranslateTokenAt = 0;

async function getEdgeTranslateToken() {
  const now = Date.now();
  if (edgeTranslateToken && now - edgeTranslateTokenAt < 8 * 60 * 1000) return edgeTranslateToken;
  const response = await axios.get('https://edge.microsoft.com/translate/auth', {
    timeout: TRANSLATE_TIMEOUT,
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120.0' }
  });
  edgeTranslateToken = typeof response.data === 'string' ? response.data : String(response.data || '');
  edgeTranslateTokenAt = now;
  return edgeTranslateToken;
}

const TRANSLATE_PROVIDERS = [
  {
    name: 'EdgeTranslate',
    request: async (text, targetLang) => {
      const token = await getEdgeTranslateToken();
      const to = targetLang === 'zh' ? 'zh-Hans' : targetLang;
      const response = await axios.post(
        `https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${encodeURIComponent(to)}`,
        [{ Text: text }],
        {
          timeout: TRANSLATE_TIMEOUT,
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120.0'
          }
        }
      );
      return response.data && response.data[0] && response.data[0].translations && response.data[0].translations[0]
        ? response.data[0].translations[0].text
        : '';
    }
  },
  {
    name: 'MyMemory',
    request: async (text, targetLang) => {
      const langPair = targetLang === 'zh' ? 'en|zh-CN' : `auto|${targetLang}`;
      const response = await axios.get('https://api.mymemory.translated.net/get', {
        params: { q: text, langpair: langPair },
        timeout: TRANSLATE_TIMEOUT,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });
      return response.data && response.data.responseData ? response.data.responseData.translatedText : '';
    }
  }
];

const LOCAL_TRANSLATION_DICTIONARY = {
  people: '人民', daily: '日报', china: '中国', chinese: '中国的', world: '世界',
  news: '新闻', latest: '最新', politics: '政治', economy: '经济', culture: '文化',
  society: '社会', international: '国际', business: '商业', travel: '旅游',
  sports: '体育', health: '健康', technology: '科技', science: '科学',
  opinion: '观点', photo: '图片', video: '视频', report: '报道', said: '表示',
  says: '表示', president: '总统', government: '政府', development: '发展',
  cooperation: '合作', global: '全球', local: '本地', english: '英文',
  home: '首页', about: '关于', contact: '联系', search: '搜索', more: '更多',
  read: '阅读', full: '完整', story: '故事', article: '文章', editor: '编辑',
  country: '国家', countries: '国家', city: '城市', market: '市场', trade: '贸易'
};

function fallbackLocalTranslate(text, targetLang = 'zh') {
  if (targetLang !== 'zh') return text;
  const sourceText = String(text || '').trim();
  if (!sourceText) return '';
  let translated = sourceText.replace(/\b[A-Za-z][A-Za-z-]*\b/g, (word) => {
    const key = word.toLowerCase();
    return LOCAL_TRANSLATION_DICTIONARY[key] || word;
  });
  if (translated === sourceText && /[A-Za-z]/.test(sourceText)) {
    translated = `[本地翻译] ${sourceText}`;
  }
  return translated;
}

function withTimeout(promise, timeoutMs, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超时`)), timeoutMs))
  ]);
}

// ==================== 翻译引擎轮换（多引擎，每次只用一个，配额耗尽自动切换/跳过） ====================
// 当前翻译引擎：settings.translationEngine
//   'builtin' 内置直连（EdgeTranslate/MyMemory，带本地兜底）
//   'imt' 沉浸式翻译  'youdao' 有道  'volcano' 火山  'subtitle' 字幕精灵  'qy' 轻氧翻译
function getActiveTranslationEngine() {
  const e = globalState.settings.translationEngine || 'imt';
  if (e === 'builtin') return 'builtin';
  return TRANSLATION_EXTENSIONS.some(x => x.engine === e) ? e : 'imt';
}

// 内置引擎是否生效（仅当用户选中"内置"时）
function isBuiltinTranslateActive() {
  return getActiveTranslationEngine() === 'builtin';
}

function getTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 今日已用尽的内置 provider 列表（跨天自动清空）
function getExhaustedTranslateProviders() {
  const info = globalState.settings.translationExhausted || {};
  if (info.date !== getTodayStr()) return [];
  return Array.isArray(info.providers) ? info.providers : [];
}

function markTranslateProviderExhausted(name, reason) {
  const today = getTodayStr();
  const info = globalState.settings.translationExhausted || {};
  const providers = (info.date === today && Array.isArray(info.providers)) ? info.providers : [];
  if (!providers.includes(name)) providers.push(name);
  globalState.settings.translationExhausted = { date: today, providers };
  saveData();
  addLog('TRANSLATE', '翻译引擎今日配额耗尽，自动跳过', `${name} (${reason})`);
}

function isQuotaError(error) {
  const status = (error && error.response && error.response.status) || 0;
  if (status === 429 || status === 403) return true;
  const msg = String((error && (error.message || error)) || '').toLowerCase();
  return /quota|limit|too many|429|exhaust|rate.?limit|额度|已用尽|请稍后|throttl/.test(msg);
}

async function translateText(text, targetLang = 'zh') {
  const sourceText = String(text || '').trim();
  if (!sourceText) return { success: true, text: '', sourceLang: 'auto', targetLang };

  const exhausted = getExhaustedTranslateProviders();
  for (const provider of TRANSLATE_PROVIDERS) {
    if (exhausted.includes(provider.name)) {
      addLog('TRANSLATE', '跳过今日已用尽的引擎', provider.name);
      continue;
    }
    try {
      const translated = await withTimeout(provider.request(sourceText, targetLang), TRANSLATE_TIMEOUT + 1000, provider.name);
      if (translated && translated.trim() && translated.trim() !== sourceText) {
        addLog('TRANSLATE', `${provider.name} 翻译成功`, `${sourceText.substring(0, 30)}... -> ${targetLang}`);
        return { success: true, text: translated.trim(), sourceLang: 'auto', targetLang, provider: provider.name };
      }
      addLog('TRANSLATE', `${provider.name} 翻译结果为空或未变化`, sourceText.substring(0, 30));
    } catch (error) {
      addLog('TRANSLATE', `${provider.name} 翻译失败`, error.message);
      if (isQuotaError(error)) markTranslateProviderExhausted(provider.name, error.message);
    }
  }

  const localText = fallbackLocalTranslate(sourceText, targetLang);
  if (localText && localText !== sourceText) {
    addLog('TRANSLATE', '外部接口不可用，使用本地兜底翻译', sourceText.substring(0, 30));
    return { success: true, text: localText, sourceLang: 'auto', targetLang, provider: 'LocalFallback' };
  }

  return { success: false, text: sourceText, sourceLang: 'auto', targetLang, error: '所有翻译接口均不可用，请检查网络或稍后重试' };
}

async function translateTextBatchEdgeTranslate(texts, targetLang = 'zh') {
  const uniqueTexts = Array.from(new Set(texts.map(t => String(t || '').trim()).filter(Boolean)));
  const results = [];
  const to = targetLang === 'zh' ? 'zh-Hans' : targetLang;
  const token = await getEdgeTranslateToken();

  for (let i = 0; i < uniqueTexts.length; i += 80) {
    const batch = uniqueTexts.slice(i, i + 80);
    try {
      const response = await axios.post(
        `https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${encodeURIComponent(to)}`,
        batch.map(text => ({ Text: text })),
        {
          timeout: 12000,
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120.0'
          }
        }
      );
      const data = Array.isArray(response.data) ? response.data : [];
      data.forEach((item, index) => {
        const translated = item && item.translations && item.translations[0] ? item.translations[0].text : '';
        if (translated && translated.trim()) {
          results.push({ original: batch[index], translated: translated.trim() });
        }
      });
      addLog('TRANSLATE', 'EdgeTranslate 批量翻译成功', `本批 ${batch.length} 条`);
    } catch (error) {
      addLog('TRANSLATE', 'EdgeTranslate 批量翻译失败，改用本地兜底', error.message);
      if (isQuotaError(error)) markTranslateProviderExhausted('EdgeTranslate', error.message);
      batch.forEach(text => {
        const translated = fallbackLocalTranslate(text, targetLang);
        if (translated && translated !== text) results.push({ original: text, translated });
      });
    }
  }

  return results;
}

async function translateTextBatch(texts, targetLang = 'zh') {
  try {
    return await translateTextBatchEdgeTranslate(texts, targetLang);
  } catch (error) {
    addLog('TRANSLATE', '批量翻译异常，改用逐条兜底', error.message);
    const results = [];
    const uniqueTexts = Array.from(new Set(texts.map(t => String(t || '').trim()).filter(Boolean)));
    for (const text of uniqueTexts) {
      const result = await translateText(text, targetLang);
      if (result.success) results.push({ original: text, translated: result.text });
    }
    return results;
  }
}

const MAX_TRANSLATE_NODES = 1500;

async function showTranslateStatus(tab, message) {
  if (!tab || !tab.webContents || tab.webContents.isDestroyed()) return;
  const script = `(() => {
    let box = document.getElementById('feimaotui-translate-status');
    if (!box) {
      box = document.createElement('div');
      box.id = 'feimaotui-translate-status';
      box.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;background:#111;color:#fff;padding:8px 12px;border-radius:8px;font-size:13px;box-shadow:0 4px 18px rgba(0,0,0,.25);font-family:Microsoft YaHei,Arial,sans-serif;';
      document.documentElement.appendChild(box);
    }
    box.textContent = ${JSON.stringify(message)};
    clearTimeout(window.__feimaotuiTranslateStatusTimer);
    window.__feimaotuiTranslateStatusTimer = setTimeout(() => box.remove(), 2600);
  })()`;
  await tab.webContents.executeJavaScript(script).catch(() => {});
}

async function collectTranslatableTexts(tab, force = false) {
  const script = `(() => {
    const skipTags = new Set(['SCRIPT','STYLE','NOSCRIPT','TEXTAREA','INPUT','CODE','PRE']);
    const maxNodes = ${MAX_TRANSLATE_NODES};
    const forceTranslate = ${force ? 'true' : 'false'};
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || skipTags.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
        if (parent.closest('[contenteditable="true"], [aria-hidden="true"], #feimaotui-translate-status')) return NodeFilter.FILTER_REJECT;
        const text = node.textContent.trim();
        if (!text || text.length < 2 || text.length > 1200) return NodeFilter.FILTER_REJECT;
        if (!/[A-Za-zÀ-ÿĀ-žА-яЁё]/.test(text)) return NodeFilter.FILTER_REJECT;
        if (!forceTranslate && /[\\u3040-\\u30ff\\u3400-\\u9fff\\uf900-\\ufaff]/.test(text)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const texts = [];
    let node;
    while ((node = walker.nextNode()) && texts.length < maxNodes) texts.push(node.textContent.trim());
    return texts;
  })()`;
  return await tab.webContents.executeJavaScript(script);
}

async function translatePageContent(tab, targetLang = 'zh', options = {}) {
  await showTranslateStatus(tab, '正在翻译当前页面...');
  const texts = await collectTranslatableTexts(tab, Boolean(options.force));
  const translatedTexts = await translateTextBatch(texts, targetLang);
  if (translatedTexts.length === 0) {
    await showTranslateStatus(tab, '没有找到可翻译内容');
    return { success: false, error: '没有可替换的翻译结果', translatedCount: 0 };
  }

  const inject = `(() => {
    const translations = ${JSON.stringify(translatedTexts)};
    const map = new Map(translations.map(item => [item.original, item.translated]));
    const skipTags = new Set(['SCRIPT','STYLE','NOSCRIPT','TEXTAREA','INPUT','CODE','PRE']);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || skipTags.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
        return map.has(node.textContent.trim()) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    let node;
    let count = 0;
    while ((node = walker.nextNode())) {
      const original = node.textContent.trim();
      const translated = map.get(original);
      if (translated) {
        node.textContent = node.textContent.replace(original, translated);
        if (node.parentElement) node.parentElement.dataset.feimaotuiTranslated = '1';
        count++;
      }
    }
    document.documentElement.dataset.feimaotuiTranslated = 'zh';
    return count;
  })()`;

  const replacedCount = await tab.webContents.executeJavaScript(inject);
  await showTranslateStatus(tab, `翻译完成：${replacedCount} 处`);
  return { success: true, message: '页面翻译完成', translatedCount: replacedCount };
}

// ==================== 浏览器扩展管理（把 Edge/Chrome 扩展商店的扩展安装进飞毛腿内核） ====================
// 思路：拦截扩展商店详情页的"获取"按钮 → 从商店更新接口下载 .crx → 剥离 CRX 头(剩余即 zip)
// → 用系统 PowerShell Expand-Archive 解包 → session.loadExtension() 加载进 'persist:main' 会话
// → 记录到 extensions.json 持久化，下次启动自动重新加载。翻译等能力由扩展(如沉浸式翻译)接管。
function parseExtensionIdFromUrl(url) {
  const m = String(url || '').match(/\/([a-p]{32})(?:[\/?#]|$)/);
  return m ? m[1] : '';
}

function getExtensionCrxDownloadUrl(url, extId) {
  if (/chrome\.google\.com\/webstore/i.test(url || '')) {
    return `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=120.0.0.0&acceptformat=crx2,crx3&x=id%3D${extId}%26uc`;
  }
  // 默认走 Edge 扩展商店更新接口（Edge Add-ons）
  return `https://edge.microsoft.com/extensionwebstorebase/v1/crx?response=redirect&prod=chromium&prodchannel=stable&x=id%3D${extId}%26installsource%3Dondemand%26uc`;
}

// 剥离 CRX 文件头，返回内部 zip 数据（CRX3 / CRX2 均支持）
function stripCrxHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) throw new Error('CRX 文件过小或无效');
  const magic = buf.readUInt32LE(0);
  if (magic !== 0x34327243) throw new Error('不是有效的 CRX 文件 (magic 不匹配)');
  const version = buf.readUInt32LE(4);
  let zipStart;
  if (version === 3) {
    const headerLength = buf.readUInt32LE(8);
    zipStart = 12 + headerLength;
  } else if (version === 2) {
    const pubKeyLength = buf.readUInt32LE(8);
    const sigLength = buf.readUInt32LE(12);
    zipStart = 16 + pubKeyLength + sigLength;
  } else {
    throw new Error('不支持的 CRX 版本: ' + version);
  }
  if (zipStart >= buf.length) throw new Error('CRX 头长度异常');
  return buf.subarray(zipStart);
}

function extractZip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const safeZip = String(zipPath).replace(/'/g, "''");
    const safeDest = String(destDir).replace(/'/g, "''");
    const cmd = `Expand-Archive -Force -LiteralPath '${safeZip}' -DestinationPath '${safeDest}'`;
    let err = '';
    const p = spawn('powershell.exe', ['-NoProfile', '-Command', cmd], { windowsHide: true });
    if (p.stderr) p.stderr.on('data', d => { err += d; });
    p.on('error', reject);
    p.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`解压失败 (exit ${code}): ${err}`));
    });
  });
}

function loadInstalledExtensions() {
  try {
    const p = path.join(dataPath, 'extensions.json');
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')) || [];
  } catch (e) {}
  return [];
}

function saveInstalledExtensions(list) {
  try {
    fs.writeFileSync(path.join(dataPath, 'extensions.json'), JSON.stringify(list, null, 2));
  } catch (e) {
    addLog('EXT', '保存扩展列表失败', e.message);
  }
}

// 把一个已解包的扩展目录加载进飞毛腿主会话
// 优先用 Electron 42 推荐的新 API session.extensions.loadExtension，降级到旧 session.loadExtension
async function loadExtensionIntoMainSession(extDir, extId) {
  const sess = session.fromPartition('persist:main');
  const loader = (sess.extensions && typeof sess.extensions.loadExtension === 'function')
    ? sess.extensions.loadExtension.bind(sess.extensions)
    : sess.loadExtension.bind(sess);
  try {
    const ext = await loader(extDir, { allowFileAccess: true });
    addLog('EXT', '扩展加载成功', `${(ext && ext.name) || extId} v${(ext && ext.version) || '?'}`);
    return ext;
  } catch (e) {
    // 已经加载过（重复点击/重启）时 Electron 会抛错，按已加载处理
    if (/already|loaded|exist/i.test(e.message || '')) {
      const all = (sess.extensions && typeof sess.extensions.getAllExtensions === 'function')
        ? sess.extensions.getAllExtensions()
        : (typeof sess.getAllExtensions === 'function' ? sess.getAllExtensions() : []);
      const hit = all.find(x => x.id === extId) || all.find(x => x.path === extDir);
      if (hit) { addLog('EXT', '扩展已加载，跳过', extId || extDir); return hit; }
    }
    throw e;
  }
}

async function installExtensionFromStore(url, extId) {
  const extDir = path.join(app.getPath('userData'), 'extensions', extId);
  const manifestPath = path.join(extDir, 'manifest.json');
  // 已存在则跳过下载，直接重新加载（支持重复点击"获取"）
  if (!fs.existsSync(manifestPath)) {
    const crxUrl = getExtensionCrxDownloadUrl(url, extId);
    addLog('EXT', '开始下载扩展', `${extId} <- ${crxUrl}`);
    const resp = await axios.get(crxUrl, {
      responseType: 'arraybuffer',
      maxRedirects: 8,
      timeout: 30000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36 Edg/128.0.0.0'
      }
    });
    const buf = Buffer.from(resp.data);
    const zipBuf = stripCrxHeader(buf);
    const zipPath = path.join(os.tmpdir(), `feimaotui-ext-${extId}.zip`);
    fs.writeFileSync(zipPath, zipBuf);
    fs.mkdirSync(extDir, { recursive: true });
    await extractZip(zipPath, extDir);
    try { fs.unlinkSync(zipPath); } catch (e) {}
    if (!fs.existsSync(manifestPath)) throw new Error('解包后未找到 manifest.json，可能不是标准扩展包');
  }
  const ext = await loadExtensionIntoMainSession(extDir, extId);
  const name = (ext && ext.name) || extId;
  const version = (ext && ext.version) || '?';
  addLog('EXT', '扩展已加载', `${name} v${version} (${extId})`);
  // 持久化
  const list = loadInstalledExtensions();
  if (!list.find(x => x.id === extId)) {
    list.push({ id: extId, dir: extDir, name, url });
    saveInstalledExtensions(list);
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('extension-installed', { id: extId, name });
  }
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: '扩展已安装',
    message: `扩展「${name}」已安装到飞毛腿浏览器`,
    detail: '刷新当前页面或重启浏览器后即可生效。\n翻译等能力将由该扩展（如沉浸式翻译）接管，内置翻译已停用避免冲突。'
  });
  return ext;
}

// 启动时为已安装的扩展重新加载进内核
async function loadPersistedExtensionsOnStartup() {
  const list = loadInstalledExtensions();
  if (!list.length) return;
  addLog('EXT', '启动加载已安装扩展', `${list.length} 个`);
  for (const item of list) {
    // url==='bundled' 的内置扩展由 seedAndLoadBundledImmersiveTranslate 负责，跳过避免重复加载
    if (item.url === 'bundled') continue;
    try {
      if (fs.existsSync(path.join(item.dir, 'manifest.json'))) {
        const ext = await loadExtensionIntoMainSession(item.dir, item.id);
        addLog('EXT', '启动加载扩展成功', `${(ext && ext.name) || item.id}`);
      } else {
        addLog('EXT', '启动跳过缺失扩展', item.id);
      }
    } catch (e) {
      addLog('EXT', '启动加载扩展失败', `${item.id}: ${e.message}`);
    }
  }
}

// ===== 内置扩展：沉浸式翻译 自动部署 =====
// 扩展源位于仓库 extensions/immersive-translate（已内置补丁：Electron 未实现 chrome.storage.sync/session，
// 已在源码层把 sync/session 重定向到 local，否则扩展后台/内容脚本全部初始化失败）。
// 启动时：拷贝到 userData/extensions/<id> -> 清掉该扩展旧 service worker 缓存 -> 加入已安装列表 -> 加载。
// 清 SW 缓存很关键：manifest 带 key 导致扩展 ID 固定，Electron 会按 ID 缓存 service worker，
// 若之前加载过未打补丁的版本，后台脚本缓存会导致补丁不生效（表现为扩展始终初始化失败）。
const BUNDLED_IMT_ID = 'amkbmndfnliijdhojkpoglbnaaahippg';
// Electron 44+ 保留 `_` 开头的文件名（加载扩展时警告/可能拒绝），marker 改为不带下划线前缀
const BUNDLED_IMT_MARKER = path.join(dataPath, 'extensions', BUNDLED_IMT_ID, 'imt-patch-marker.txt');
const BUNDLED_IMT_MARKER_LEGACY = path.join(dataPath, 'extensions', BUNDLED_IMT_ID, '_imt_patch_v1');

// 计算 bundled 扩展源的关键文件指纹：manifest.json 指纹 + 三个被打补丁的脚本第一行同步修复特征。
// 仓库里这三个文件被修改时指纹会变，下一次启动自动重新部署到 userData，旧 marker 失效。
function computeBundledExtFingerprint(src) {
  try {
    const crypto = require('crypto');
    const files = ['manifest.json', 'background.js', 'content_main.js', 'content_guard.js', 'default_config.content.json', 'options.js'];
    const hashes = files.map(f => {
      try { return crypto.createHash('md5').update(fs.readFileSync(path.join(src, f))).digest('hex').slice(0, 8); } catch (e) { return '0'; }
    });
    return 'v1:' + hashes.join('-');
  } catch (e) {
    return 'v1:legacy-' + Date.now();
  }
}

function getBundledImmersiveTranslateDir() {
  // 打包后：resources/extensions/immersive-translate（extraResources）；开发态：仓库 extensions/immersive-translate
  const inResources = path.join(process.resourcesPath, 'extensions', 'immersive-translate');
  if (fs.existsSync(path.join(inResources, 'manifest.json'))) return inResources;
  return path.join(app.getAppPath(), 'extensions', 'immersive-translate');
}

// ===== 翻译引擎注册表（多引擎轮换：每次只用一个，用量用完自动/手动切换） =====
// 每个引擎对应一个 Edge/Chrome 翻译扩展。
// - 沉浸式翻译已打进安装包(extraResources)，由 seedAndLoadBundledImmersiveTranslate 部署；
// - 其余 4 个引擎（有道/火山/字幕精灵/轻氧）在启动时尝试从本机 Edge/Chrome 复制到
//   userData/extensions/<id> 后加载（不增加安装包体积，本机浏览器有装即可用）。
// id 必须与 Edge 商店里的扩展 ID 一致；dirName 为仓库/打包目录名（仅 bundled 用到）。
const TRANSLATION_EXTENSIONS = [
  { id: 'amkbmndfnliijdhojkpoglbnaaahippg', name: '沉浸式翻译', dirName: 'immersive-translate', bundled: true, engine: 'imt' },
  { id: 'memhacajcfhmibggbgilihlmiiddeggo', name: '有道翻译', dirName: 'youdao-translate', bundled: false, engine: 'youdao' },
  { id: 'jmnhemdajboodicneejdlpanmijclhef', name: '火山翻译', dirName: 'volcano-translate', bundled: false, engine: 'volcano' },
  { id: 'hodednmbnoemidigafhfpbfcafhjlkki', name: '字幕精灵', dirName: 'subtitle-elf', bundled: false, engine: 'subtitle' },
  { id: 'gldjnohpkhoipopkgkoepimoaoekhioo', name: '轻氧翻译', dirName: 'qy-translate', bundled: false, engine: 'qy' }
];

// 在本地 Edge/Chrome 的所有配置目录里，按扩展 ID 查找已安装的扩展目录（返回含 manifest.json 的版本目录）
function findExtensionInLocalBrowsers(extId) {
  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA || 'C:\\Users\\' + (process.env.USERNAME || '') + '\\AppData\\Local';
  for (const browser of ['Microsoft\\Edge', 'Google\\Chrome']) {
    const userData = path.join(localAppData, browser, 'User Data');
    if (!fs.existsSync(userData)) continue;
    try {
      // 扫描所有配置目录（Default / Profile 1 / Profile 2 ...）
      for (const entry of fs.readdirSync(userData)) {
        const extRoot = path.join(userData, entry, 'Extensions');
        if (fs.existsSync(extRoot)) candidates.push(extRoot);
      }
    } catch (e) {}
  }
  for (const extRoot of candidates) {
    const idDir = path.join(extRoot, extId);
    if (!fs.existsSync(idDir)) continue;
    try {
      for (const version of fs.readdirSync(idDir)) {
        const manifestPath = path.join(idDir, version, 'manifest.json');
        if (fs.existsSync(manifestPath)) return path.join(idDir, version);
      }
    } catch (e) {}
  }
  return null;
}

// Electron 尚未实现 chrome.storage.sync/session，把这类调用重定向到 chrome.storage.local
// （与内置沉浸式翻译的源码层补丁同一思路；仅对已知用到的扩展按需打补丁，幂等安全）
function patchExtensionForElectron(tgtDir, extId) {
  const PATCH_MAP = {
    'gldjnohpkhoipopkgkoepimoaoekhioo': ['chrome.storage.sync', 'chrome.storage.session'] // 轻氧翻译
  };
  const targets = PATCH_MAP[extId];
  if (!targets) return;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (fs.statSync(full).isDirectory()) {
        walk(full);
      } else if (entry.endsWith('.js') || entry.endsWith('.mjs')) {
        try {
          let content = fs.readFileSync(full, 'utf8');
          let changed = false;
          for (const needle of targets) {
            if (content.includes(needle)) {
              content = content.split(needle).join('chrome.storage.local');
              changed = true;
            }
          }
          if (changed) {
            fs.writeFileSync(full, content);
            addLog('EXT', '已为 Electron 打补丁(chrome.storage)', `${extId} ${entry}`);
          }
        } catch (e) {}
      }
    }
  };
  try { walk(tgtDir); } catch (e) {}
}

// 部署并持久化 4 个非内置翻译扩展（有道/火山/字幕精灵/轻氧）：已部署则跳过，
// 未部署时优先从本机 Edge/Chrome 复制；复制不到则记录日志（用户可去设置里手动装）。
// 注意：本函数只部署+持久化，不负责 loadExtension（统一由 loadPersistedExtensionsOnStartup 加载，避免重复加载竞态）。
async function seedAndLoadTranslationExtensions() {
  const list = loadInstalledExtensions();
  for (const item of TRANSLATION_EXTENSIONS) {
    if (item.bundled) continue; // 沉浸式翻译由 seedAndLoadBundledImmersiveTranslate 负责
    const tgt = path.join(dataPath, 'extensions', item.id);
    try {
      const manifestPath = path.join(tgt, 'manifest.json');
      let deployed = fs.existsSync(manifestPath);
      if (!deployed) {
        const src = findExtensionInLocalBrowsers(item.id);
        if (src) {
          fs.mkdirSync(tgt, { recursive: true });
          fs.cpSync(src, tgt, { recursive: true });
          // Electron 兼容补丁（如 chrome.storage.sync → local），幂等
          patchExtensionForElectron(tgt, item.id);
          deployed = true;
          addLog('EXT', '已从本机浏览器复制翻译扩展', `${item.name} (${item.id})`);
        } else {
          addLog('EXT', '未找到本地扩展源', `${item.name} (${item.id})，可在设置中手动安装`);
        }
      }
      if (!deployed) continue;
      if (!list.find(x => x.id === item.id)) {
        list.push({ id: item.id, dir: tgt, name: item.name, url: 'local' });
        saveInstalledExtensions(list);
        addLog('EXT', '已登记翻译扩展', `${item.name} (${item.id})`);
      }
    } catch (e) {
      addLog('EXT', '部署翻译扩展失败', `${item.name}: ${e.message}`);
    }
  }
}

async function seedAndLoadBundledImmersiveTranslate() {
  try {
    const src = getBundledImmersiveTranslateDir();
    if (!fs.existsSync(path.join(src, 'manifest.json'))) {
      addLog('EXT', '内置扩展源缺失', 'extensions/immersive-translate');
      return;
    }
    const tgt = path.join(dataPath, 'extensions', BUNDLED_IMT_ID);
    // 用 bundled 源 manifest.json 的指纹作为部署版本：仓库扩展源码变化时指纹变化，旧部署自动刷新
    const srcFingerprint = computeBundledExtFingerprint(src);
    const existingFingerprint = (() => {
      try { return fs.readFileSync(BUNDLED_IMT_MARKER, 'utf8'); } catch (e) {
        try { return fs.readFileSync(BUNDLED_IMT_MARKER_LEGACY, 'utf8'); } catch (e2) { return ''; }
      }
    })();
    // 清理旧版下划线 marker（Electron 44+ 禁止 `_` 前缀文件名），并把指纹落到新 marker
    try { fs.rmSync(BUNDLED_IMT_MARKER_LEGACY, { force: true }); } catch (e) {}
    if (existingFingerprint && !fs.existsSync(BUNDLED_IMT_MARKER)) {
      try { fs.writeFileSync(BUNDLED_IMT_MARKER, existingFingerprint); } catch (e) {}
    }
    if (srcFingerprint !== existingFingerprint) {
      try { fs.rmSync(tgt, { recursive: true, force: true }); } catch (e) {}
      fs.mkdirSync(tgt, { recursive: true });
      fs.cpSync(src, tgt, { recursive: true });
      fs.writeFileSync(BUNDLED_IMT_MARKER, srcFingerprint);
      addLog('EXT', '内置扩展已部署', 'Immersive Translate -> ' + tgt);
    }
    // 清掉该扩展旧的 service worker + IndexedDB 缓存，确保：1)打补丁后的 background 脚本生效 2)storage.local 旧值不再生效
    // 后台执行、不 await：避免极端环境（如受限沙箱）下 clearStorageData 阻塞主进程导致启动卡死/退出
    try {
      const sess = session.fromPartition('persist:main');
      sess.clearStorageData({
        origin: 'chrome-extension://' + BUNDLED_IMT_ID,
        storages: ['serviceworkers', 'indexdb', 'cachestorage', 'shadercache']
      }).catch(() => {});
    } catch (e) {}
    const list = loadInstalledExtensions();
    if (!list.find(x => x.id === BUNDLED_IMT_ID)) {
      list.push({ id: BUNDLED_IMT_ID, dir: tgt, name: 'Immersive Translate', url: 'bundled' });
      saveInstalledExtensions(list);
    }
    await loadExtensionIntoMainSession(tgt, BUNDLED_IMT_ID);
    addLog('EXT', '内置扩展加载完成', 'Immersive Translate');
  } catch (e) {
    addLog('EXT', '内置扩展加载失败', e.message);
  }
}

// 监听 preload：扩展商店"获取"按钮被点击 → 安装
ipcMain.on('extension-store-install', (event, payload) => {
  const url = (payload && payload.url) || '';
  const extId = parseExtensionIdFromUrl(url);
  if (!extId) {
    dialog.showMessageBox(mainWindow, { type: 'warning', title: '无法识别扩展', message: '无法从当前页面 URL 解析出扩展 ID', detail: url });
    return;
  }
  addLog('EXT', '收到安装请求', `${extId} <- ${url}`);
  installExtensionFromStore(url, extId).catch(e => {
    addLog('EXT', '安装失败', e.message);
    dialog.showMessageBox(mainWindow, { type: 'error', title: '扩展安装失败', message: e.message, detail: url });
  });
});

// 手动安装本地扩展（最稳的路径）：支持 ① 已解压的扩展文件夹 ② .crx 文件 ③ .zip 压缩包
// 这条路不依赖商店下载接口，规避了网络/鉴权限制。
async function installLocalExtensionViaDialog() {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择扩展文件夹（含 manifest.json）、.crx 或 .zip 文件',
    properties: ['openDirectory', 'openFile'],
    filters: [
      { name: '扩展文件', extensions: ['crx', 'zip'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  });
  if (result.canceled || !result.filePaths || !result.filePaths.length) {
    return { success: false, canceled: true };
  }
  const inputPath = result.filePaths[0];
  let extDir = inputPath;
  let cleanupDir = null; // 如果是从 .crx/.zip 解包出来的临时目录，需要在错误时清理
  try {
    const stat = fs.statSync(inputPath);
    if (stat.isFile()) {
      // 文件模式：判断是 .crx 还是 .zip
      const lower = inputPath.toLowerCase();
      let zipBuf;
      if (lower.endsWith('.crx')) {
        zipBuf = stripCrxHeader(fs.readFileSync(inputPath));
      } else if (lower.endsWith('.zip')) {
        zipBuf = fs.readFileSync(inputPath);
      } else {
        // 尝试按 CRX 解析（很多 .crx 没扩展名）
        try { zipBuf = stripCrxHeader(fs.readFileSync(inputPath)); }
        catch (e) { throw new Error('不是有效的 .crx 或 .zip 文件'); }
      }
      // 解压到 userData/extensions/<id> 或临时目录
      const tmpZip = path.join(os.tmpdir(), `feimaotui-ext-${Date.now()}.zip`);
      fs.writeFileSync(tmpZip, zipBuf);
      const targetBase = path.join(app.getPath('userData'), 'extensions');
      fs.mkdirSync(targetBase, { recursive: true });
      // 临时解压到 tmp 目录，读 manifest.json 的 name 作为子目录
      const tmpExtract = path.join(os.tmpdir(), `feimaotui-ext-extract-${Date.now()}`);
      cleanupDir = tmpExtract;
      await extractZip(tmpZip, tmpExtract);
      try { fs.unlinkSync(tmpZip); } catch (e) {}
      const manifestPath = path.join(tmpExtract, 'manifest.json');
      if (!fs.existsSync(manifestPath)) {
        throw new Error('压缩包内没有 manifest.json，不是有效的扩展');
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const extId = manifest.id || ('local-' + manifest.name + '-' + Date.now());
      const safeId = String(extId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
      const finalDir = path.join(targetBase, safeId);
      // 已存在同 ID 目录则先清空
      try { fs.rmSync(finalDir, { recursive: true, force: true }); } catch (e) {}
      fs.mkdirSync(finalDir, { recursive: true });
      // 移动解压的文件到 finalDir
      for (const item of fs.readdirSync(tmpExtract)) {
        const src = path.join(tmpExtract, item);
        const dst = path.join(finalDir, item);
        fs.renameSync(src, dst);
      }
      try { fs.rmSync(tmpExtract, { recursive: true, force: true }); } catch (e) {}
      cleanupDir = null;
      extDir = finalDir;
    } else {
      // 目录模式：直接检查 manifest.json
      const manifestPath = path.join(extDir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) {
        dialog.showMessageBox(mainWindow, { type: 'warning', title: '不是有效扩展', message: '所选目录内没有 manifest.json，无法作为扩展加载。' });
        return { success: false, error: '缺少 manifest.json' };
      }
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
    const extId = manifest.id || '';
    const ext = await loadExtensionIntoMainSession(extDir, extId);
    const name = (ext && ext.name) || (manifest.name) || extId || '未知扩展';
    const version = (ext && ext.version) || manifest.version || '?';
    // 持久化
    const list = loadInstalledExtensions();
    const exist = list.find(x => x.dir === extDir);
    if (!exist) { list.push({ id: extId, dir: extDir, name, url: '' }); saveInstalledExtensions(list); }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('extension-installed', { id: extId, name });
    addLog('EXT', '本地扩展已加载', `${name} v${version} (${extDir})`);
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: '扩展已安装',
      message: `扩展「${name}」已安装到飞毛腿浏览器`,
      detail: '刷新当前页面或重启浏览器后即可生效。\n翻译等能力将由该扩展（如沉浸式翻译）接管，内置翻译已停用避免冲突。'
    });
    return { success: true, name, version };
  } catch (e) {
    if (cleanupDir) { try { fs.rmSync(cleanupDir, { recursive: true, force: true }); } catch (e2) {} }
    addLog('EXT', '本地扩展加载失败', e.message);
    dialog.showMessageBox(mainWindow, { type: 'error', title: '扩展加载失败', message: e.message });
    return { success: false, error: e.message };
  }
}

ipcMain.handle('extension-install-local', async () => {
  return await installLocalExtensionViaDialog();
});

// 列出已加载的扩展（带 manifest 元信息：name/version/description/icons）
ipcMain.handle('extension-list-loaded', async () => {
  try {
    const sess = session.fromPartition('persist:main');
    const api = sess.extensions || sess;
    const list = (api.getAllExtensions && api.getAllExtensions()) || [];
    return list.map(ext => {
      const result = {
        id: ext.id,
        name: ext.name,
        version: ext.version,
        path: ext.path,
        enabled: true
      };
      try {
        const manifestPath = path.join(ext.path || '', 'manifest.json');
        if (fs.existsSync(manifestPath)) {
          const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          result.description = m.description || '';
          result.icons = m.icons || {};
          result.shortName = m.short_name || m.name || ext.name;
        }
      } catch (e) {}
      return result;
    });
  } catch (e) {
    return [];
  }
});

// 卸载扩展
ipcMain.handle('extension-remove', async (event, extId) => {
  try {
    const sess = session.fromPartition('persist:main');
    const api = sess.extensions || sess;
    if (typeof api.removeExtension === 'function') {
      await api.removeExtension(extId);
    }
    // 从持久化列表移除
    const list = loadInstalledExtensions();
    const filtered = list.filter(x => x.id !== extId);
    if (filtered.length !== list.length) {
      saveInstalledExtensions(filtered);
    }
    addLog('EXT', '扩展已卸载', extId);
    return { success: true };
  } catch (e) {
    addLog('EXT', '卸载失败', e.message);
    return { success: false, error: e.message };
  }
});

// 重新加载扩展（等价于禁用→启用：removeExtension + loadExtension）
ipcMain.handle('extension-reload', async (event, extId) => {
  try {
    const sess = session.fromPartition('persist:main');
    const api = sess.extensions || sess;
    const list = (api.getAllExtensions && api.getAllExtensions()) || [];
    const ext = list.find(x => x.id === extId);
    if (!ext) return { success: false, error: '未找到扩展' };
    const extDir = ext.path;
    if (typeof api.removeExtension === 'function') {
      try { await api.removeExtension(extId); } catch (e) {}
    }
    // 短暂等待让卸载完成
    await new Promise(r => setTimeout(r, 300));
    await loadExtensionIntoMainSession(extDir, extId);
    addLog('EXT', '扩展已重新加载', extId);
    return { success: true };
  } catch (e) {
    addLog('EXT', '重新加载失败', e.message);
    return { success: false, error: e.message };
  }
});

// ==================== 书签文件解析 ====================
function parseBookmarkFile(content, filePath) {
  const lowerPath = String(filePath || '').toLowerCase();
  // JSON 格式（飞毛腿导出格式）
  if (lowerPath.endsWith('.json')) {
    try {
      const data = JSON.parse(content);
      // 飞毛腿格式
      if (data.appName === '飞毛腿浏览器' && Array.isArray(data.bookmarks)) {
        return data.bookmarks.map(b => ({
          url: b.url,
          title: b.title,
          folder: b.folder || '导入书签'
        })).filter(b => b.url);
      }
      // Chrome/Edge 格式（roots.bookmark_bar.children）
      if (data.roots && data.roots.bookmark_bar && Array.isArray(data.roots.bookmark_bar.children)) {
        return flattenChromeBookmarks(data.roots.bookmark_bar.children);
      }
      // 通用 JSON 数组
      if (Array.isArray(data)) {
        return data.map(b => ({
          url: b.url || b.href,
          title: b.title || b.name || b.text,
          folder: b.folder || '导入书签'
        })).filter(b => b.url);
      }
    } catch (e) {
      addLog('ERROR', '解析JSON书签失败', e.message);
    }
    return [];
  }
  // HTML 格式（Netscape Bookmark File Format - Chrome/Edge/Firefox 通用）
  if (lowerPath.endsWith('.html') || lowerPath.endsWith('.htm')) {
    return parseHtmlBookmarks(content);
  }
  // 尝试自动检测格式
  const trimmed = content.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const data = JSON.parse(content);
      if (data.appName === '飞毛腿浏览器' && Array.isArray(data.bookmarks)) {
        return data.bookmarks.map(b => ({ url: b.url, title: b.title, folder: b.folder || '导入书签' })).filter(b => b.url);
      }
      if (data.roots && data.roots.bookmark_bar && Array.isArray(data.roots.bookmark_bar.children)) {
        return flattenChromeBookmarks(data.roots.bookmark_bar.children);
      }
      if (Array.isArray(data)) {
        return data.map(b => ({ url: b.url || b.href, title: b.title || b.name, folder: b.folder || '导入书签' })).filter(b => b.url);
      }
    } catch (e) {}
  }
  if (trimmed.includes('<DT>') || trimmed.includes('<A ') || trimmed.toLowerCase().includes('<a ')) {
    return parseHtmlBookmarks(content);
  }
  return [];
}

function flattenChromeBookmarks(nodes, folder = '导入书签') {
  const result = [];
  if (!Array.isArray(nodes)) return result;
  nodes.forEach(node => {
    if (!node) return;
    if (node.type === 'url' && node.url) {
      result.push({ url: node.url, title: node.name || node.url, folder });
    } else if (node.type === 'folder' && node.children) {
      const subFolder = node.name || folder;
      result.push(...flattenChromeBookmarks(node.children, subFolder));
    }
  });
  return result;
}

function parseHtmlBookmarks(html) {
  const results = [];
  // 匹配 <A HREF="url">title</A> 模式
  const regex = /<a\s+[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const url = match[1].trim();
    const title = match[2].replace(/<[^>]*>/g, '').trim();
    if (url && !url.startsWith('javascript:') && !url.startsWith('place:')) {
      results.push({ url, title: title || url, folder: '导入书签' });
    }
  }
  return results;
}

// ==================== 自动嗅探滚动 ====================
let autoSniffState = {
  active: false,
  paused: false,        // 是否暂停
  tab: null,
  scrollTimer: null,
  startPos: null,       // 嗅探起始坐标
  pagePos: null,        // 翻页按钮坐标
  scrollHeight: 0,      // 上次滚动高度
  sameCount: 0,         // 连续未变化次数
  sniffingCount: 0,     // 当前嗅探数量
  isFirstPage: true,    // 是否第一页（第一页需要翻页确认）
  notifiedBottom: false // 是否已通知底部
};

function startAutoSniffScroll(tab, options = {}) {
  // 清理之前的定时器
  if (autoSniffState.scrollTimer) {
    clearInterval(autoSniffState.scrollTimer);
    autoSniffState.scrollTimer = null;
  }

  autoSniffState.active = true;
  autoSniffState.tab = tab;
  autoSniffState.startPos = options.startPos || null;
  autoSniffState.pagePos = options.pagePos || autoSniffState.pagePos || null; // 保留之前记住的翻页坐标
  autoSniffState.scrollHeight = 0;
  autoSniffState.sameCount = 0;
  autoSniffState.sniffingCount = getMediaCount();
  autoSniffState.isFirstPage = !autoSniffState.pagePos; // 没有翻页坐标说明是第一页
  autoSniffState.notifiedBottom = false;

  addLog('AUTO_SNIFF', '启动自动嗅探', `起始位置: ${JSON.stringify(autoSniffState.startPos)}, 翻页坐标: ${JSON.stringify(autoSniffState.pagePos)}`);

  // 如果有起始坐标，先滚动到该位置
  if (autoSniffState.startPos) {
    scrollToStartPosition(tab);
  }

  // 开始定时滚动
  autoSniffState.scrollTimer = setInterval(() => {
    if (!autoSniffState.active || autoSniffState.paused || !autoSniffState.tab || autoSniffState.tab.webContents.isDestroyed()) {
      if (autoSniffState.paused) return; // 暂停时不停止，只是跳过本次滚动
      stopAutoSniffScroll();
      return;
    }
    performAutoSniffScroll();
  }, 800); // 每 800ms 滚动一次

  return { success: true };
}

function stopAutoSniffScroll() {
  if (autoSniffState.scrollTimer) {
    clearInterval(autoSniffState.scrollTimer);
    autoSniffState.scrollTimer = null;
  }
  autoSniffState.active = false;
  autoSniffState.paused = false;
  addLog('AUTO_SNIFF', '停止自动嗅探');
}

function pauseAutoSniffScroll() {
  if (!autoSniffState.active || autoSniffState.paused) return;
  if (autoSniffState.scrollTimer) {
    clearInterval(autoSniffState.scrollTimer);
    autoSniffState.scrollTimer = null;
  }
  autoSniffState.paused = true;
  addLog('AUTO_SNIFF', '暂停自动嗅探');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('auto-sniff-paused');
  }
}

function resumeAutoSniffScroll() {
  if (!autoSniffState.active || !autoSniffState.paused) return;
  autoSniffState.paused = false;
  addLog('AUTO_SNIFF', '继续自动嗅探');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('auto-sniff-resumed');
  }
  // 重新启动滚动定时器
  autoSniffState.scrollTimer = setInterval(() => {
    if (!autoSniffState.active || autoSniffState.paused || !autoSniffState.tab || autoSniffState.tab.webContents.isDestroyed()) {
      if (autoSniffState.scrollTimer) {
        clearInterval(autoSniffState.scrollTimer);
        autoSniffState.scrollTimer = null;
      }
      return;
    }
    performAutoSniffScroll();
  }, 1500);
}

function scrollToStartPosition(tab) {
  if (!tab || !tab.webContents || tab.webContents.isDestroyed()) return;
  // 使用 executeJavaScript 滚动到指定位置
  const script = `
    (function() {
      window.scrollTo(${autoSniffState.startPos.x}, ${autoSniffState.startPos.y});
      return {
        scrollTop: window.scrollY,
        scrollHeight: document.documentElement.scrollHeight,
        clientHeight: window.innerHeight
      };
    })()
  `;
  tab.webContents.executeJavaScript(script).catch(() => {});
}

function performAutoSniffScroll() {
  const tab = autoSniffState.tab;
  if (!tab || !tab.webContents || tab.webContents.isDestroyed()) {
    stopAutoSniffScroll();
    return;
  }

  // 执行滚动
  const scrollAmount = 400; // 每次滚动 400px
  const script = `
    (function() {
      const before = window.scrollY;
      window.scrollBy(0, ${scrollAmount});
      const after = window.scrollY;
      return {
        scrollTop: after,
        scrollHeight: document.documentElement.scrollHeight,
        clientHeight: window.innerHeight,
        changed: after !== before,
        atBottom: (document.documentElement.scrollHeight - window.innerHeight - after) < 50
      };
    })()
  `;

  tab.webContents.executeJavaScript(script).then((result) => {
    if (!result) return;

    // 检查是否到达底部
    if (result.atBottom) {
      autoSniffState.sameCount++;
      if (autoSniffState.sameCount >= 3) { // 连续 3 次到底认为真的到底了
        handleSniffPageBottom();
        return;
      }
    } else {
      autoSniffState.sameCount = 0;
    }

    // 更新嗅探计数并通知渲染进程
    const currentCount = getMediaCount();
    if (currentCount !== autoSniffState.sniffingCount) {
      autoSniffState.sniffingCount = currentCount;
      notifySniffCountUpdate(currentCount);
    }

    // 更新滚动高度
    autoSniffState.scrollHeight = result.scrollTop;
  }).catch((err) => {
    console.error('[AUTO_SNIFF] 滚动失败:', err);
  });
}

function handleSniffPageBottom() {
  // 停止滚动定时器
  if (autoSniffState.scrollTimer) {
    clearInterval(autoSniffState.scrollTimer);
    autoSniffState.scrollTimer = null;
  }

  addLog('AUTO_SNIFF', '检测到页面底部');

  // 检查是否需要翻页
  if (autoSniffState.isFirstPage && !autoSniffState.pagePos) {
    // 第一页还没标记翻页坐标，通知渲染进程显示确认弹窗
    notifySniffScrollBottom();
    return;
  }

  // 有翻页坐标，直接点击翻页
  if (autoSniffState.pagePos) {
    autoSniffState.isFirstPage = false;
    clickPageButton();
  } else {
    // 没有翻页坐标且不是第一页，停止
    stopAutoSniffScroll();
  }
}

function clickPageButton() {
  const tab = autoSniffState.tab;
  if (!tab || !tab.webContents || tab.webContents.isDestroyed()) return;

  const { x, y } = autoSniffState.pagePos;
  addLog('AUTO_SNIFF', '点击翻页按钮', `坐标: ${x}, ${y}`);

  // 使用 executeJavaScript 模拟鼠标点击
  const script = `
    (function() {
      // 创建一个点击事件
      function simulateClick(x, y) {
        const clickEvent = new MouseEvent('click', {
          view: window,
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y
        });

        // 找到对应坐标的元素
        const element = document.elementFromPoint(x, y);
        if (element) {
          // 先让元素可见（如果有的话）
          element.scrollIntoViewIfNeeded ? element.scrollIntoViewIfNeeded() : null;

          // 触发点击
          const rect = element.getBoundingClientRect();
          const adjustedX = x - rect.left;
          const adjustedY = y - rect.top;

          const newEvent = new MouseEvent('click', {
            view: window,
            bubbles: true,
            cancelable: true,
            clientX: adjustedX,
            clientY: adjustedY
          });
          element.dispatchEvent(newEvent);
          return { success: true, tagName: element.tagName, text: element.textContent.trim().substring(0, 50) };
        }
        return { success: false };
      }
      return simulateClick(${x}, ${y});
    })()
  `;

  tab.webContents.executeJavaScript(script).then((result) => {
    if (result && result.success) {
      addLog('AUTO_SNIFF', '翻页点击成功', result.tagName + ': ' + result.text);
    }

    // 等待页面加载，然后继续滚动
    setTimeout(() => {
      // 重置状态并继续滚动
      autoSniffState.scrollHeight = 0;
      autoSniffState.sameCount = 0;
      autoSniffState.sniffingCount = getMediaCount();
      autoSniffState.notifiedBottom = false;

      notifySniffPageNext();

      // 重新开始滚动定时器
      autoSniffState.scrollTimer = setInterval(() => {
        if (!autoSniffState.active || autoSniffState.paused || !autoSniffState.tab || autoSniffState.tab.webContents.isDestroyed()) {
          if (autoSniffState.paused) return;
          stopAutoSniffScroll();
          return;
        }
        performAutoSniffScroll();
      }, 800);
    }, 2000); // 等待 2 秒让页面加载
  }).catch((err) => {
    addLog('ERROR', '翻页点击失败', err.message);
    stopAutoSniffScroll();
  });
}

function getMediaCount() {
  let count = 0;
  globalState.mediaUrls.forEach((list) => {
    (list || []).forEach((media) => {
      if (media && media.url) count++;
    });
  });
  return count;
}

function notifySniffScrollBottom() {
  autoSniffState.active = false;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('auto-sniff-scroll-bottom');
  }
}

function notifySniffPageNext() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('auto-sniff-page-next');
  }
}

function notifySniffCountUpdate(count) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('auto-sniff-count-update', count);
  }
}

// ==================== IPC 处理 ====================
// ==================== 截图像素合成（v1.3.87） ====================
// 旧方案：隐藏 offscreen 窗口 + canvas drawImage + 巨型 data URL，
// 在 Electron 44 中 Promise 永不 resolve（运行日志只到"需要合成"，
// 永远到不了"已复制到剪贴板"），导致截图后剪贴板无图、粘贴不出来。
// 新方案：nativeImage 裸像素 Buffer 直接叠加，同步执行、毫秒级完成。
function compositeNativeImages(base, overlay, dx, dy) {
  const { nativeImage } = require('electron');
  const baseSize = base.getSize();
  const overSize = overlay.getSize();
  const baseBuf = base.toBitmap();   // BGRA
  const overBuf = overlay.toBitmap(); // BGRA
  const out = Buffer.from(baseBuf);
  const bw = baseSize.width, bh = baseSize.height;
  const ow = overSize.width, oh = overSize.height;
  const x0 = Math.max(0, dx), y0 = Math.max(0, dy);
  const x1 = Math.min(bw, dx + ow), y1 = Math.min(bh, dy + oh);
  for (let y = y0; y < y1; y++) {
    const sRow = (y - dy) * ow;
    const dRow = y * bw;
    for (let x = x0; x < x1; x++) {
      const si = (sRow + (x - dx)) * 4;
      const a = overBuf[si + 3];
      if (a === 0) continue; // 透明，保留底层
      const di = (dRow + x) * 4;
      if (a === 255) {
        out[di] = overBuf[si];
        out[di + 1] = overBuf[si + 1];
        out[di + 2] = overBuf[si + 2];
        out[di + 3] = 255;
      } else {
        const al = a / 255, ia = 1 - al;
        out[di] = Math.round(out[di] * ia + overBuf[si] * al);
        out[di + 1] = Math.round(out[di + 1] * ia + overBuf[si + 1] * al);
        out[di + 2] = Math.round(out[di + 2] * ia + overBuf[si + 2] * al);
        out[di + 3] = 255;
      }
    }
  }
  return nativeImage.createFromBitmap(out, { width: bw, height: bh });
}

// 把位图写入系统剪贴板（v1.3.89）
// Electron 44 中 clipboard.writeImage 已移除，clipboard.write({image}) 也会异步拒绝
// （"expects an array of ClipboardItem"，而主进程没有 ClipboardItem 构造器）。
// 采用与 copyFileForChat 相同的 PowerShell -STA 方案写位图，端到端测试通过。
function writeImageToClipboard(image) {
  return new Promise((resolve, reject) => {
    try {
      const tmpPng = path.join(os.tmpdir(), `feimaotui-clip-${Date.now()}-${Math.floor(Math.random() * 10000)}.png`);
      fs.writeFileSync(tmpPng, image.toPNG());
      const escaped = tmpPng.replace(/'/g, "''");
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        `$img = [System.Drawing.Image]::FromFile('${escaped}')`,
        '[System.Windows.Forms.Clipboard]::SetImage($img)',
        '$img.Dispose()',
        `Remove-Item '${escaped}' -Force -ErrorAction SilentlyContinue`
      ].join('; ');
      execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true, timeout: 8000 }, (error) => {
        if (error) reject(error); else resolve();
      });
    } catch (e) { reject(e); }
  });
}

function setupIPC() {
  // 截图区域选择完成（crop 是屏幕坐标 {x, y, w, h}）
  ipcMain.on('screenshot-region', async (event, crop) => {
    addLog('SCREENSHOT', '收到屏幕坐标', `x:${crop.x}, y:${crop.y}, w:${crop.w}, h:${crop.h}`);
    if (!screenshotPickerWindow) {
      addLog('ERROR', '截图窗口已关闭');
      return;
    }

    // 先关闭选择窗口
    const win = screenshotPickerWindow;
    screenshotPickerWindow = null;
    win.close();

    try {
      if (!mainWindow || mainWindow.isDestroyed()) return;

      // 获取主窗口在屏幕上的位置
      const winBounds = mainWindow.getBounds();
      addLog('SCREENSHOT', '主窗口位置', JSON.stringify(winBounds));

      // 截取主窗口
      const winImage = await mainWindow.capturePage();
      const winImgSize = winImage.getSize();
      addLog('SCREENSHOT', '主窗口截图', `${winImgSize.width}x${winImgSize.height}`);

      // 计算主窗口的 DPI 缩放
      const winScaleX = winImgSize.width / winBounds.width;
      const winScaleY = winImgSize.height / winBounds.height;

      // 截取当前活动标签的 BrowserView
      const tabId = win.tabId;
      const tab = globalState.tabs.get(tabId);
      let viewImage = null;
      let viewBounds = null;
      let viewScaleX = 1, viewScaleY = 1;

      if (tab && tab.view && tab.webContents) {
        viewBounds = tab.view.getBounds();
        viewImage = await tab.webContents.capturePage();
        const viewImgSize = viewImage.getSize();
        viewScaleX = viewImgSize.width / viewBounds.width;
        viewScaleY = viewImgSize.height / viewBounds.height;
        addLog('SCREENSHOT', 'BrowserView截图', `${viewImgSize.width}x${viewImgSize.height}, bounds:${JSON.stringify(viewBounds)}`);
      }

      // 将屏幕坐标转换为主窗口内坐标
      const relX = crop.x - winBounds.x;
      const relY = crop.y - winBounds.y;

      // 转换为图片像素坐标
      const imgX = Math.round(relX * winScaleX);
      const imgY = Math.round(relY * winScaleY);
      const imgW = Math.round(crop.w * winScaleX);
      const imgH = Math.round(crop.h * winScaleY);

      addLog('SCREENSHOT', '图片坐标', `x:${imgX}, y:${imgY}, w:${imgW}, h:${imgH}`);

      // 检查选区是否与 BrowserView 重叠
      let finalImage = winImage;
      if (viewImage && viewBounds) {
        const viewImgX = Math.round(viewBounds.x * winScaleX);
        const viewImgY = Math.round(viewBounds.y * winScaleY);
        const viewImgW = Math.round(viewBounds.width * winScaleX);
        const viewImgH = Math.round(viewBounds.height * winScaleY);

        // 如果选区与 BrowserView 有重叠，需要合成
        const cropRight = imgX + imgW;
        const cropBottom = imgY + imgH;
        const viewRight = viewImgX + viewImgW;
        const viewBottom = viewImgY + viewImgH;

        if (imgX < viewRight && cropRight > viewImgX &&
            imgY < viewBottom && cropBottom > viewImgY) {
          addLog('SCREENSHOT', '选区包含网页内容，需要合成');

          // 用 offscreen canvas 合成（在截图完成后的隐藏窗口中）
          const { nativeImage } = require('electron');

          // 创建一个空白图片作为画布
          const canvasSize = { width: imgW, height: imgH };

          // 先从主窗口裁剪
          const winCrop = winImage.crop({
            x: Math.max(0, imgX),
            y: Math.max(0, imgY),
            width: Math.min(imgW, winImgSize.width - imgX),
            height: Math.min(imgH, winImgSize.height - imgY)
          });

          // 计算 BrowserView 在裁剪区域中的相对位置
          const viewRelX = viewImgX - imgX;
          const viewRelY = viewImgY - imgY;

          // 从 BrowserView 裁剪对应区域
          const bvCropX = Math.max(0, Math.round(-viewRelX));
          const bvCropY = Math.max(0, Math.round(-viewRelY));
          const bvCropW = Math.min(viewImgW - bvCropX, imgW - Math.max(0, viewRelX));
          const bvCropH = Math.min(viewImgH - bvCropY, imgH - Math.max(0, viewRelY));

          if (bvCropW > 0 && bvCropH > 0) {
            const bvCrop = viewImage.crop({
              x: bvCropX,
              y: bvCropY,
              width: bvCropW,
              height: bvCropH
            });

            // v1.3.87: 像素级直接合成，替代挂死的 offscreen canvas 方案
            finalImage = compositeNativeImages(
              winCrop,
              bvCrop,
              Math.max(0, viewRelX),
              Math.max(0, viewRelY)
            );
          }
        }
      }

      // 最终裁剪
      const finalSize = finalImage.getSize();
      const cropped = finalImage.crop({
        x: 0,
        y: 0,
        width: Math.min(imgW, finalSize.width),
        height: Math.min(imgH, finalSize.height)
      });

      // v1.3.89: clipboard.write({image}) 在 Electron 44 也会异步拒绝，改用 PowerShell STA 写位图
      await writeImageToClipboard(cropped);
      addLog('SCREENSHOT', '截图已复制到剪贴板');
    } catch (error) {
      addLog('ERROR', '截图失败', error.message);
    }
  });

  // 截图取消
  ipcMain.on('screenshot-cancel', () => {
    if (screenshotPickerWindow) {
      screenshotPickerWindow.close();
      screenshotPickerWindow = null;
    }
    addLog('SCREENSHOT', '区域截图已取消');
  });

  // 深色模式 - 向所有网页注入/移除深色CSS
  ipcMain.on('set-dark-mode-pages', (event, enabled) => {
    addLog('SETTINGS', '网页深色模式', enabled ? '开启' : '关闭');
    globalState.tabs.forEach((tab) => {
      applyDarkModeToTab(tab, enabled);
    });
  });
  
  ipcMain.on('media-element-detected', (event, payload = {}) => {
    const senderId = event.sender && event.sender.id;
    const candidates = Array.isArray(payload.sources) ? payload.sources : [];
    candidates.forEach(src => {
      if (!src || !src.url || String(src.url).startsWith('blob:')) return;
      registerMediaCandidate(senderId, src.url, {
        source: 'video-element',
        type: src.type || getMediaType(src.url),
        title: src.title || getFileNameFromUrl(src.url)
      });
    });
  });

  ipcMain.handle('create-tab', (event, url, options = {}) => {
    // 如果没有指定 opener，自动使用当前活动标签页
    if (!options.openerTabId && globalState.activeTabId) {
      options.openerTabId = globalState.activeTabId;
    }
    return createTab(url, options);
  });
  ipcMain.handle('close-tab', (event, tabId) => closeTab(tabId));
  ipcMain.handle('activate-tab', (event, tabId) => activateTab(tabId));
  ipcMain.handle('reorder-tabs', (event, tabIds) => reorderTabs(tabIds));
  ipcMain.handle('get-tabs', () => {
    return Array.from(globalState.tabs.values()).map(tab => ({
      id: tab.id, url: tab.url, title: tab.title, favicon: tab.favicon,
      loading: tab.loading, canGoBack: tab.canGoBack, canGoForward: tab.canGoForward,
      active: tab.id === globalState.activeTabId
    }));
  });

  ipcMain.handle('navigate-to', (event, tabId, url) => {
    const tab = globalState.tabs.get(tabId);
    if (tab && tab.webContents) {
      let targetUrl = url;
      if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('file://')) {
        if (url.includes('.') && !url.includes(' ')) {
          targetUrl = 'https://' + url;
        } else {
          const engines = {
            baidu: `https://www.baidu.com/s?wd=${encodeURIComponent(url)}`,
            google: `https://www.google.com/search?q=${encodeURIComponent(url)}`,
            bing: `https://www.bing.com/search?q=${encodeURIComponent(url)}`
          };
          targetUrl = engines[globalState.settings.searchEngine] || engines.baidu;
        }
      }
      // v2.17.0: 地址栏/浏览器UI发起的导航, 站点日期刷新为今天(腾讯广告/千川)
      targetUrl = refreshSiteDateParams(targetUrl);
      addLog('NAVIGATE', '导航到', targetUrl);
      // v2.11.0: 立即同步 tab.url 为请求地址 —— loadURL 到 did-navigate 提交之间有窗口期，
      // 此期间 did-start-loading 等事件通知渲染端时 tab.url 还是旧地址，会把地址栏打回原形
      if (tab.url !== targetUrl) {
        tab.url = targetUrl;
        notifyTabUpdate(tabId, { url: targetUrl });
      }
      tab.webContents.loadURL(targetUrl);
    }
  });

  ipcMain.handle('go-back', (event, tabId) => {
    const tab = globalState.tabs.get(tabId);
    if (tab && tab.webContents && tab.webContents.canGoBack()) tab.webContents.goBack();
  });

  ipcMain.handle('go-forward', (event, tabId) => {
    const tab = globalState.tabs.get(tabId);
    if (tab && tab.webContents && tab.webContents.canGoForward()) tab.webContents.goForward();
  });

  ipcMain.handle('reload', (event, tabId) => {
    const tab = globalState.tabs.get(tabId);
    if (tab && tab.webContents) tab.webContents.reload();
  });

  ipcMain.handle('stop-loading', (event, tabId) => {
    const tab = globalState.tabs.get(tabId);
    if (tab && tab.webContents) tab.webContents.stop();
  });

  // 书签
  ipcMain.handle('add-bookmark', (event, bookmark) => {
    const newBookmark = {
      id: `bookmark-${Date.now()}`, url: bookmark.url, title: bookmark.title,
      folder: bookmark.folder || '默认文件夹', createdAt: Date.now()
    };
    globalState.bookmarks.push(newBookmark);
    saveData();
    addLog('BOOKMARK', '添加书签', bookmark.title);
    return newBookmark;
  });

  ipcMain.handle('remove-bookmark', (event, bookmarkId) => {
    globalState.bookmarks = globalState.bookmarks.filter(b => b.id !== bookmarkId);
    saveData();
  });

  ipcMain.handle('get-bookmarks', () => globalState.bookmarks);

  ipcMain.handle('update-bookmark-order', (event, bookmarks) => {
    if (Array.isArray(bookmarks) && bookmarks.length === globalState.bookmarks.length) {
        globalState.bookmarks = bookmarks;
        saveData();
        addLog('BOOKMARK', '更新书签排序', `${bookmarks.length} 个书签`);
    }
  });

  // 导出书签（飞毛腿格式 JSON）
  // ==================== v2.8.0: 标记广告规则导入导出（分享给新人一键屏蔽） ====================
  ipcMain.handle('export-ad-rules', async (event) => {
    try {
      const exportData = {
        appName: '飞毛腿浏览器',
        type: 'ad-rules',
        exportTime: new Date().toISOString(),
        rules: (globalState.customAdRules || []).map(r => ({
          selector: r.selector,
          domain: r.domain,
          createdAt: r.createdAt
        }))
      };
      const { dialog } = require('electron');
      const result = await dialog.showSaveDialog(mainWindow, {
        title: '导出广告标记',
        defaultPath: '飞毛腿浏览器广告标记.json',
        filters: [
          { name: '飞毛腿广告标记文件', extensions: ['json'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      });
      if (result.canceled || !result.filePath) return { success: false, canceled: true };
      fs.writeFileSync(result.filePath, JSON.stringify(exportData, null, 2), 'utf8');
      addLog('ADBLOCK', '导出标记', `${exportData.rules.length} 条 → ${result.filePath}`);
      return { success: true, count: exportData.rules.length, filePath: result.filePath };
    } catch (e) {
      addLog('ERROR', '导出标记失败', e.message);
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('import-ad-rules', async (event) => {
    try {
      const { dialog } = require('electron');
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '导入广告标记',
        filters: [
          { name: '飞毛腿广告标记文件', extensions: ['json'] },
          { name: '所有文件', extensions: ['*'] }
        ],
        properties: ['openFile']
      });
      if (result.canceled || !result.filePaths || !result.filePaths[0]) return { success: false, canceled: true };
      const content = fs.readFileSync(result.filePaths[0], 'utf8');
      const parsed = JSON.parse(content);
      // 兼容两种格式: 直接数组 / { rules: [...] }（导出格式）
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.rules) ? parsed.rules : null);
      if (!list || list.length === 0) return { success: false, error: '文件中没有标记规则' };
      const existingKeys = new Set(globalState.customAdRules.map(r => r.selector + '|' + r.domain));
      let added = 0, dup = 0;
      list.forEach(item => {
        try {
          const selector = String(item.selector || '').trim();
          if (!selector || selector.length > 500) return;
          const domain = String(item.domain || '*').split(':')[0];
          const key = selector + '|' + domain;
          if (existingKeys.has(key)) { dup++; return; }
          existingKeys.add(key);
          globalState.customAdRules.push({
            selector, urlPattern: '', domain, createdAt: Date.now()
          });
          added++;
        } catch (e) {}
      });
      if (added > 0) {
        saveData();
        // 立即对所有已打开标签页生效
        const adCss = buildAdblockCss();
        if (adCss) {
          for (const tab of globalState.tabs.values()) {
            try {
              if (tab.webContents && !tab.webContents.isDestroyed()) {
                tab.webContents.insertCSS(adCss).catch(() => {});
              }
            } catch (e) {}
          }
        }
      }
      addLog('ADBLOCK', '导入标记', `新增 ${added} 条，重复 ${dup} 条`);
      return { success: true, added, duplicated: dup, total: list.length };
    } catch (e) {
      addLog('ERROR', '导入标记失败', e.message);
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('export-bookmarks', async (event) => {
    try {
      const exportData = {
        appName: '飞毛腿浏览器',
        version: '1.0.74',
        exportTime: new Date().toISOString(),
        bookmarks: globalState.bookmarks.map(b => ({
          url: b.url,
          title: b.title,
          folder: b.folder || '默认文件夹',
          createdAt: b.createdAt
        }))
      };
      const { dialog } = require('electron');
      const result = await dialog.showSaveDialog(mainWindow, {
        title: '导出书签',
        defaultPath: '飞毛腿浏览器书签.json',
        filters: [
          { name: '飞毛腿书签文件', extensions: ['json'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      });
      if (result.canceled || !result.filePath) return { success: false, canceled: true };
      fs.writeFileSync(result.filePath, JSON.stringify(exportData, null, 2), 'utf8');
      addLog('BOOKMARK', '导出书签', `${exportData.bookmarks.length} 个 → ${result.filePath}`);
      return { success: true, count: exportData.bookmarks.length, filePath: result.filePath };
    } catch (e) {
      addLog('ERROR', '导出书签失败', e.message);
      return { success: false, error: e.message };
    }
  });

  // 一键导出运行日志为 TXT
  ipcMain.handle('export-logs', async (event) => {
    try {
      const logText = getLogs();
      const { dialog } = require('electron');
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const result = await dialog.showSaveDialog(mainWindow, {
        title: '导出日志',
        defaultPath: `飞毛腿浏览器日志-${ts}.txt`,
        filters: [
          { name: '文本文件', extensions: ['txt'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      });
      if (result.canceled || !result.filePath) return { success: false, canceled: true };
      // v1.5.1: 日志文件头带版本号（用户要求：免得每次排查都怀疑版本不一致）
      const header = `===== 飞毛腿浏览器 v${app.getVersion()} | Electron ${process.versions.electron} | Chromium ${process.versions.chrome} | 导出时间 ${now.toLocaleString('zh-CN')} =====\n`;
      fs.writeFileSync(result.filePath, header + logText, 'utf8');
      addLog('LOG', '导出日志', `${logText.length} 字节 → ${result.filePath}`);
      return { success: true, filePath: result.filePath, length: logText.length };
    } catch (e) {
      addLog('ERROR', '导出日志失败', e.message);
      return { success: false, error: e.message };
    }
  });

  // 导入书签（支持飞毛腿格式和其他浏览器格式，按网址查重）
  ipcMain.handle('import-bookmarks', async (event) => {
    try {
      const { dialog } = require('electron');
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '导入书签',
        properties: ['openFile'],
        filters: [
          { name: '书签文件', extensions: ['json', 'html', 'htm'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      });
      if (result.canceled || result.filePaths.length === 0) return { success: false, canceled: true };
      const filePath = result.filePaths[0];
      const content = fs.readFileSync(filePath, 'utf8');
      const imported = parseBookmarkFile(content, filePath);
      if (!imported || imported.length === 0) return { success: false, error: '未找到可导入的书签' };
      // 按网址查重：已有相同网址的书签不重复添加
      const existingUrls = new Set(globalState.bookmarks.map(b => b.url));
      let addedCount = 0;
      let duplicateCount = 0;
      imported.forEach(item => {
        if (existingUrls.has(item.url)) {
          duplicateCount++;
          return;
        }
        existingUrls.add(item.url);
        globalState.bookmarks.push({
          id: `bookmark-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          url: item.url,
          title: item.title || item.url,
          folder: item.folder || '导入书签',
          createdAt: Date.now()
        });
        addedCount++;
      });
      saveData();
      addLog('BOOKMARK', '导入书签', `新增 ${addedCount} 个，重复 ${duplicateCount} 个，来源: ${filePath}`);
      return { success: true, added: addedCount, duplicated: duplicateCount, total: imported.length };
    } catch (e) {
      addLog('ERROR', '导入书签失败', e.message);
      return { success: false, error: e.message };
    }
  });

  // 拖入文件导入书签
  ipcMain.handle('import-bookmarks-from-file', async (event, filePath) => {
    try {
      if (!fs.existsSync(filePath)) return { success: false, error: '文件不存在' };
      const content = fs.readFileSync(filePath, 'utf8');
      const imported = parseBookmarkFile(content, filePath);
      if (!imported || imported.length === 0) return { success: false, error: '未找到可导入的书签' };
      const existingUrls = new Set(globalState.bookmarks.map(b => b.url));
      let addedCount = 0;
      let duplicateCount = 0;
      imported.forEach(item => {
        if (existingUrls.has(item.url)) {
          duplicateCount++;
          return;
        }
        existingUrls.add(item.url);
        globalState.bookmarks.push({
          id: `bookmark-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          url: item.url,
          title: item.title || item.url,
          folder: item.folder || '导入书签',
          createdAt: Date.now()
        });
        addedCount++;
      });
      saveData();
      addLog('BOOKMARK', '拖入导入书签', `新增 ${addedCount} 个，重复 ${duplicateCount} 个`);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('bookmarks-changed');
      }
      return { success: true, added: addedCount, duplicated: duplicateCount, total: imported.length };
    } catch (e) {
      addLog('ERROR', '拖入导入书签失败', e.message);
      return { success: false, error: e.message };
    }
  });

  // 历史
  ipcMain.handle('get-history', () => globalState.history);
  ipcMain.handle('clear-history', () => {
    globalState.history = [];
    saveData();
    addLog('HISTORY', '清除历史记录');
  });

  // 下载
  ipcMain.handle('get-downloads', () => Array.from(globalState.downloads.values()).filter(download => download.category !== 'media'));
  ipcMain.handle('clear-download-records', () => {
    let cleared = 0;
    Array.from(globalState.downloads.entries()).forEach(([id, download]) => {
      if (download.state !== 'progressing' && download.category !== 'media') {
        globalState.downloads.delete(id);
        cleared++;
      }
    });
    addLog('DOWNLOAD', '清除下载记录', `${cleared} 条，不删除本地文件`);
    saveData();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('download-records-cleared', { cleared });
    }
    return { success: true, cleared };
  });
  ipcMain.handle('open-download', async (event, filePath) => {
    try {
      const normalized = normalizeDownloadFilePath(filePath);
      const error = await shell.openPath(normalized);
      if (error) throw new Error(error);
      addLog('DOWNLOAD', '打开文件', normalized);
      return { success: true, filePath: normalized };
    } catch (error) {
      addLog('DOWNLOAD', '打开文件失败', error.message);
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('show-download-in-folder', (event, filePath) => {
    try {
      const normalized = normalizeDownloadFilePath(filePath);
      shell.showItemInFolder(normalized);
      addLog('DOWNLOAD', '打开文件所在文件夹', normalized);
      return { success: true, filePath: normalized };
    } catch (error) {
      addLog('DOWNLOAD', '打开文件夹失败', error.message);
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('delete-download', (event, downloadId, filePath) => {
    try {
      const item = downloadItems.get(downloadId);
      if (item && typeof item.cancel === 'function') {
        try { item.cancel(); } catch (e) {}
        downloadItems.delete(downloadId);
      }
      const normalized = normalizeDownloadFilePath(filePath);
      fs.unlinkSync(normalized);
      globalState.downloads.delete(downloadId);
      addLog('DOWNLOAD', '删除下载文件', normalized);
      saveData();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('download-deleted', { id: downloadId, filePath: normalized });
      }
      return { success: true, id: downloadId, filePath: normalized };
    } catch (error) {
      addLog('DOWNLOAD', '删除下载文件失败', error.message);
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('remove-download-record', (event, downloadId) => {
    const download = globalState.downloads.get(downloadId);
    if (!download) return { success: true, id: downloadId, removed: false };
    const item = downloadItems.get(downloadId);
    if (item && typeof item.cancel === 'function' && download.state === 'progressing') {
      try { item.cancel(); } catch (e) {}
      downloadItems.delete(downloadId);
    }
    globalState.downloads.delete(downloadId);
    addLog('DOWNLOAD', '移除下载记录', download.fileName || downloadId);
    saveData();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('download-deleted', { id: downloadId, filePath: download.filePath || '', recordOnly: true });
    }
    return { success: true, id: downloadId, removed: true };
  });
  ipcMain.handle('redownload', async (event, download = {}) => {
    try {
      const sender = BrowserWindow.fromWebContents(event.sender);
      if (!sender || sender.isDestroyed()) throw new Error('主窗口不存在');
      const isMedia = download.category === 'media' || download.mediaUrl;
      const mediaUrl = download.mediaUrl || download.url;
      if (!mediaUrl) throw new Error('原始下载地址为空，无法重新下载');
      if (isMedia) {
        pendingMediaDownloads.set(mediaUrl, {
          url: mediaUrl,
          fileName: download.mediaTitle || download.fileName || getFileNameFromUrl(mediaUrl),
          roughName: true,
          webContentsId: sender.webContents.id,
          startedAt: Date.now()
        });
      }
      sender.webContents.downloadURL(download.url);
      addLog('DOWNLOAD', '重新下载', download.fileName || download.url);
      return { success: true, url: download.url, mediaUrl };
    } catch (error) {
      addLog('DOWNLOAD', '重新下载失败', error.message);
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('share-download', async (event, filePath, target) => {
    try {
      const normalized = normalizeDownloadFilePath(filePath);
      const clipboardResult = await copyFileForChat(normalized);
      const openResult = await openChatTarget(target);
      addLog('DOWNLOAD', '准备分享文件', `${normalized} -> ${openResult.label || target}`);
      return { success: true, filePath: normalized, clipboard: clipboardResult, target: openResult };
    } catch (error) {
      addLog('DOWNLOAD', '分享文件失败', error.message);
      return { success: false, error: error.message };
    }
  });

  // 媒体
  ipcMain.handle('get-media-urls', (event, tabId) => globalState.mediaUrls.get(tabId) || []);
  ipcMain.handle('get-all-media-urls', () => getAllMediaUrls());
  ipcMain.handle('delete-media-url', (event, tabId, url) => {
    const removeFromList = (list) => {
      const before = list.length;
      const next = list.filter(media => media.url !== url);
      return { next, removed: before - next.length };
    };
    let removed = 0;
    if (tabId && globalState.mediaUrls.has(tabId)) {
      const result = removeFromList(globalState.mediaUrls.get(tabId));
      globalState.mediaUrls.set(tabId, result.next);
      removed += result.removed;
    } else {
      globalState.mediaUrls.forEach((list, key) => {
        const result = removeFromList(list);
        globalState.mediaUrls.set(key, result.next);
        removed += result.removed;
      });
    }
    addLog('MEDIA', '删除嗅探记录', `${removed} 条 | ${url}`);
    saveData();
    return { success: true, removed };
  });
  ipcMain.handle('clear-media-list', (event, options = {}) => {
    const clearType = options.clearType || 'all';
    let cleared = 0;
    let clearedDownloads = 0;
    
    if (clearType === 'sniff' || clearType === 'all') {
      cleared = getAllMediaUrls().length;
      globalState.mediaUrls.clear();
      Array.from(globalState.downloads.entries()).forEach(([id, download]) => {
        if (download.category === 'media' && download.state !== 'progressing' && download.state !== 'completed') {
          globalState.downloads.delete(id);
          clearedDownloads++;
        }
      });
    }
    
    if (clearType === 'downloaded' || clearType === 'all') {
      if (clearType === 'downloaded') cleared = getAllMediaUrls().length;
      Array.from(globalState.downloads.entries()).forEach(([id, download]) => {
        if (download.category === 'media' && download.state === 'completed') {
          globalState.downloads.delete(id);
          clearedDownloads++;
        }
      });
    }
    
    addLog('MEDIA', `清空${clearType === 'sniff' ? '嗅探' : clearType === 'downloaded' ? '已下载' : '全部'}列表`, `${cleared} 条，媒体下载记录 ${clearedDownloads} 条`);
    saveData();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('media-list-cleared', { cleared, clearedDownloads, clearType });
    }
    return { success: true, cleared, clearedDownloads, clearType };
  });
  ipcMain.handle('download-media', async (event, url, fileName, options = {}) => {
    try {
      const sender = BrowserWindow.fromWebContents(event.sender);
      if (!sender || sender.isDestroyed()) throw new Error('主窗口不存在');
      if (!url || typeof url !== 'string') {
        addLog('DOWNLOAD', '嗅探单下载失败', 'URL为空');
        return { success: false, error: 'URL为空' };
      }
      const display = fileName || getFileNameFromUrl(url);
      // 先清理该URL已暂停/已失败/已取消/卡死(60秒仍0字节)的旧媒体下载项，避免僵尸记录阻碍重新下载
      for (const [downloadId, info] of globalState.downloads) {
        const isStuckZeroByte = info.state === 'progressing' && (info.receivedBytes || 0) === 0 && info.startTime && (Date.now() - info.startTime > 60 * 1000);
        if (info.category === 'media' && info.mediaUrl === url && (info.paused || info.state === 'cancelled' || info.state === 'interrupted' || isStuckZeroByte)) {
          const oldItem = downloadItems.get(downloadId);
          if (oldItem) {
            try { oldItem.cancel(); } catch (e) {}
          }
          downloadItems.delete(downloadId);
          globalState.downloads.delete(downloadId);
          addLog('DOWNLOAD', '嗅探单下载-清理旧记录', `${display} [${info.state}]`);
        }
      }
      const startedAt = Date.now();
      // 关键：用嗅探到该URL的标签页webContents发起下载——它的分区session带有该站点的登录Cookie；
      // 用主窗口session发起会因为缺Cookie被CDN防盗链拒绝(返回.htm)
      let targetWC = sender.webContents;
      let usedTab = false;
      outer: for (const [tabId, items] of globalState.mediaUrls) {
        if ((items || []).some(m => m && m.url === url)) {
          const tab = globalState.tabs.get(tabId);
          if (tab && tab.webContents && !tab.webContents.isDestroyed()) {
            targetWC = tab.webContents;
            usedTab = true;
          }
          break outer;
        }
      }
      addLog('DOWNLOAD', '嗅探单下载-会话', usedTab ? '使用嗅探标签页session(带Cookie)' : '使用主窗口session(兜底)');
      const pending = { url, fileName: display, roughName: Boolean(options.roughName), webContentsId: targetWC.id, startedAt };
      pendingMediaDownloads.set(url, pending);
      // 如果URL是HTTP，同时注册HTTPS版本作为pending key，防止Chromium自动升级导致匹配失败
      if (url.startsWith('http://')) {
        const httpsUrl = url.replace(/^http:\/\//, 'https://');
        pendingMediaDownloads.set(httpsUrl, { ...pending, url: httpsUrl });
      }
      const downloadOptions = {};
      if (options.referer && typeof options.referer === 'string') {
        downloadOptions.headers = { Referer: options.referer };
        addLog('DOWNLOAD', '嗅探单下载-带Referer', String(options.referer).slice(0, 120));
      }
      targetWC.downloadURL(url, downloadOptions);
      addLog('DOWNLOAD', '嗅探单下载-发起', `${display} [${url}]`);
      return { success: true, url, fileName };
    } catch (error) {
      addLog('DOWNLOAD', '嗅探单下载失败', error.message);
      return { success: false, error: error.message };
    }
  });
  ipcMain.handle('download-media-list', async (event, mediaList = [], options = {}) => {
    const sender = BrowserWindow.fromWebContents(event.sender);
    if (!sender || sender.isDestroyed()) return { success: false, error: '主窗口不存在' };
    const list = Array.isArray(mediaList) ? mediaList : [];

    // 先清理已暂停/已失败/卡死(60秒仍0字节)的旧媒体下载项，避免阻碍重新下载
    const mediaUrls = new Set(list.map(m => m && m.url).filter(Boolean));
    for (const [downloadId, info] of globalState.downloads) {
      const isStuckZeroByte = info.state === 'progressing' && (info.receivedBytes || 0) === 0 && info.startTime && (Date.now() - info.startTime > 60 * 1000);
      if (info.category === 'media' && mediaUrls.has(info.mediaUrl) && (info.paused || info.state === 'cancelled' || info.state === 'interrupted' || isStuckZeroByte)) {
        const oldItem = downloadItems.get(downloadId);
        if (oldItem) {
          try { oldItem.cancel(); } catch (e) {}
        }
        downloadItems.delete(downloadId);
        globalState.downloads.delete(downloadId);
      }
    }

    let count = 0;
    let skipped = 0;
    // 直接逐个下载，每次等待前一个完成初始化后再发起下一个
    for (const media of list) {
      if (!media || !media.url) {
        addLog('DOWNLOAD', '跳过无效媒体', 'info missing');
        skipped++;
        continue;
      }
      const url = normalizeMediaDownloadUrl(media.url);
      addLog('DOWNLOAD', `准备下载(${count + 1}/${list.length})`, `${media.title || getFileNameFromUrl(media.url)} [${url}]`);
      await new Promise(resolve => {
        // 优先用嗅探到该URL的标签页webContents发起（带其session的登录Cookie）
        let bulkWC = sender.webContents;
        if (media.tabId) {
          const tab = globalState.tabs.get(media.tabId);
          if (tab && tab.webContents && !tab.webContents.isDestroyed()) bulkWC = tab.webContents;
        } else {
          outerBulk: for (const [tabId, items] of globalState.mediaUrls) {
            if ((items || []).some(m => m && m.url === media.url)) {
              const tab = globalState.tabs.get(tabId);
              if (tab && tab.webContents && !tab.webContents.isDestroyed()) bulkWC = tab.webContents;
              break outerBulk;
            }
          }
        }
        const pending = { url: media.url, fileName: media.title || getFileNameFromUrl(media.url), roughName: Boolean(options.roughName), webContentsId: bulkWC.id, startedAt: Date.now() };
        pendingMediaDownloads.set(media.url, pending);
        // 如果URL是HTTP，也注册HTTPS版本作为pending key，防止Chromium自动升级导致匹配失败
        if (typeof media.url === 'string' && media.url.startsWith('http://')) {
          const httpsUrl = media.url.replace(/^http:\/\//, 'https://');
          pendingMediaDownloads.set(httpsUrl, { ...pending, url: httpsUrl });
        }
        const bulkDownloadOptions = {};
        if (options.referer && typeof options.referer === 'string') {
          bulkDownloadOptions.headers = { Referer: options.referer };
        }
        bulkWC.downloadURL(media.url, bulkDownloadOptions);
        count++;
        setTimeout(resolve, 400);
      });
    }
    addLog('DOWNLOAD', '一键下载全部媒体', `共 ${list.length} 个，发起 ${count} 个，跳过 ${skipped} 个`);
    return { success: true, count, skipped };
  });

  // 自动嗅探滚动
  ipcMain.handle('start-auto-sniff-scroll', async (event, webContentsId, options = {}) => {
    const tabId = getTabIdFromWebContents(webContentsId);
    if (!tabId) return { success: false, error: '标签页不存在' };
    if (!globalState.settings.mediaSniffingEnabled) return { success: false, error: '媒体嗅探已关闭' };
    const tab = globalState.tabs.get(tabId);
    if (!tab || !tab.webContents || tab.webContents.isDestroyed()) return { success: false, error: 'BrowserView 不存在' };
    const { startPos, pagePos } = options;
    return startAutoSniffScroll(tab, { startPos, pagePos });
  });

  ipcMain.handle('pause-auto-sniff', () => {
    pauseAutoSniffScroll();
    return { success: true, paused: autoSniffState.paused };
  });

  ipcMain.handle('resume-auto-sniff', () => {
    resumeAutoSniffScroll();
    return { success: true, paused: autoSniffState.paused };
  });

  ipcMain.handle('get-auto-sniff-state', () => {
    return { active: autoSniffState.active, paused: autoSniffState.paused };
  });

  ipcMain.handle('pause-all-downloads', () => pauseAllDownloads());
  ipcMain.handle('resume-all-downloads', () => resumeAllDownloads());
  ipcMain.handle('get-all-download-pause-state', () => getAllDownloadPauseState());

  ipcMain.handle('pause-download', (event, downloadId) => pauseDownload(downloadId));
  ipcMain.handle('resume-download', (event, downloadId) => resumeDownload(downloadId));

  // 翻译引擎列表 + 当前引擎（供渲染层渲染引擎切换器）
  ipcMain.handle('get-translation-engines', () => {
    const installed = loadInstalledExtensions();
    const installedIds = new Set(installed.map(x => x.id));
    // 不再返回 builtin（已从 UI 移除）
    const engines = TRANSLATION_EXTENSIONS.map(x => ({
      engine: x.engine,
      name: x.name,
      id: x.id,
      bundled: Boolean(x.bundled),
      loaded: x.bundled ? true : installedIds.has(x.id)
    }));
    // 如果之前保存的 active 是 builtin，自动重置为 imt
    let active = getActiveTranslationEngine();
    if (active === 'builtin') {
      globalState.settings.translationEngine = 'imt';
      active = 'imt';
      saveData();
    }
    return { engines, active };
  });

  // 切换当前翻译引擎（每次只用一个）
  ipcMain.handle('set-translation-engine', (event, engineId) => {
    const valid = engineId === 'builtin' || TRANSLATION_EXTENSIONS.some(x => x.engine === engineId);
    if (!valid) return { success: false, error: '未知翻译引擎' };
    globalState.settings.translationEngine = engineId;
    saveData();
    addLog('TRANSLATE', '切换翻译引擎', engineId);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('translation-engine-changed', engineId);
    }
    return { success: true, active: engineId };
  });

  // 打开沉浸式翻译的设置页（在标签页中打开，非独立窗口——独立窗口会空白）
  // 用户在设置页「基本设置 → 翻译服务」里换服务（腾讯/百度/火山/有道/DeepL/Google/AI 等），
  // 换完后粉色浮球用的就是新服务，实现同一入口的多服务轮换。
  ipcMain.handle('open-immersive-settings', () => {
    try {
      createTab('chrome-extension://' + BUNDLED_IMT_ID + '/options.html', { active: true });
      addLog('TRANSLATE', '打开沉浸式翻译设置页');
      return { success: true };
    } catch (e) {
      addLog('TRANSLATE', '打开沉浸式设置失败', e.message);
      return { success: false, error: e.message };
    }
  });

  // 打开沉浸式翻译的登录页（在标签页中打开）。
  // 扩展面板里的「未登录」依赖后台 service worker 的 tabs API（Electron 下不稳定），
  // 这里从浏览器侧直接打开官网登录页；登录成功后扩展会通过自身官网上的内容脚本同步登录态。
  ipcMain.handle('open-immersive-login', () => {
    try {
      createTab('https://immersivetranslate.com/accounts/login?from=plugin', { active: true });
      addLog('TRANSLATE', '打开沉浸式翻译登录页');
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // 地址栏原生粘贴兜底（Chromium 禁止渲染层 execCommand('paste')，Ctrl+V 同源的原生实现）
  ipcMain.handle('native-address-paste', () => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.focus();
        mainWindow.webContents.paste();
        return { success: true };
      }
      return { success: false };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // 文本翻译：内置引擎直连翻译；扩展引擎 → 提示用户用页面上的粉色浮球
  ipcMain.handle('translate-text', async (event, text, targetLang) => {
    const engine = getActiveTranslationEngine();
    if (engine === 'builtin') {
      return await translateText(String(text || ''), targetLang || 'zh');
    }
    const item = TRANSLATION_EXTENSIONS.find(x => x.engine === engine);
    if (item) {
      return {
        success: false,
        engine,
        hint: `当前引擎「${item.name}」，请使用该扩展在页面上的翻译入口（当前默认显示为沉浸式粉色浮球）`
      };
    }
    return { success: false, error: '当前翻译引擎不可用' };
  });

  // 页面翻译：内置引擎走页面 DOM 翻译；扩展引擎 → 提示用红色按钮
  ipcMain.handle('translate-page', async (event, tabId, targetLang) => {
    const engine = getActiveTranslationEngine();
    const tab = globalState.tabs.get(tabId);
    if (!tab || !tab.webContents || tab.webContents.isDestroyed()) {
      return { success: false, error: '页面不存在或已关闭' };
    }
    if (engine === 'builtin') {
      return await translatePageContent(tab, targetLang || 'zh', { force: false });
    }
    const item = TRANSLATION_EXTENSIONS.find(x => x.engine === engine);
    if (item) {
      return {
        success: false,
        engine,
        hint: `当前引擎「${item.name}」，请使用该扩展在页面上的翻译入口（当前默认显示为沉浸式粉色浮球）`
      };
    }
    return { success: false, error: '当前翻译引擎不可用' };
  });

  // 设置
  ipcMain.handle('get-settings', () => globalState.settings);
  ipcMain.handle('update-settings', (event, newSettings) => {
    const normalized = { ...newSettings };
    if (Object.prototype.hasOwnProperty.call(normalized, 'fontSize')) {
      normalized.fontSize = normalizeFontSize(normalized.fontSize);
    }
    globalState.settings = { ...globalState.settings, ...normalized };
    saveData();
    if (Object.prototype.hasOwnProperty.call(normalized, 'fontSize')) {
      applyFontSizeToAllTabs();
    }
    addLog('SETTINGS', '更新设置', JSON.stringify(normalized));
    return globalState.settings;
  });

  // 自定义广告规则管理
  ipcMain.handle('get-custom-ad-rules', () => {
    ensureAdRuleSeqs(); // v2.9.1: 老数据没有 seq 的补齐后返回
    return globalState.customAdRules || [];
  });

  ipcMain.handle('delete-custom-ad-rule', (event, index) => {
    if (globalState.customAdRules && index >= 0 && index < globalState.customAdRules.length) {
      const removed = globalState.customAdRules.splice(index, 1);
      // v2.12.0: 记墓碑 —— 内置默认规则播种时永久跳过，删除后重启不再复活
      tombstoneAdRules(removed);
      // v2.9.1: 删除的规则进回收站，支持"恢复上个标记"；seq 永久保留不复用
      removed.forEach(r => { r.deletedAt = Date.now(); deletedAdRulesStack.push(r); });
      if (deletedAdRulesStack.length > DELETED_AD_RULES_MAX) deletedAdRulesStack = deletedAdRulesStack.slice(-DELETED_AD_RULES_MAX);
      saveData();
      addLog('ADBLOCK', '删除广告规则', `${removed[0].seq ? '序号' + removed[0].seq + ' ' : ''}${removed[0].selector}`);
      // 通知所有标签页重新加载以移除CSS
      globalState.tabs.forEach((tab) => {
        if (tab.view && tab.view.webContents && !tab.view.webContents.isDestroyed()) {
          tab.view.webContents.reload();
        }
      });
      return { success: true };
    }
    return { success: false, error: '索引无效' };
  });

  // v2.9.1: 恢复上一个删除的标记（可连续点，按删除时间倒序依次恢复）
  ipcMain.handle('undo-delete-ad-rule', () => {
    if (!deletedAdRulesStack.length) return { success: false, error: '没有可恢复的标记了' };
    const rule = deletedAdRulesStack.pop();
    const exists = (globalState.customAdRules || []).some(r => r.selector === rule.selector && r.domain === rule.domain);
    if (exists) {
      // 已有相同规则（比如恢复前又手动标了一次），只丢弃回收站记录
      saveDeletedAdRules();
      addLog('ADBLOCK', '恢复标记跳过', '相同规则已存在: ' + rule.selector);
      return { success: true, restored: false, rule, remaining: deletedAdRulesStack.length };
    }
    delete rule.deletedAt;
    globalState.customAdRules.push(rule);
    ensureAdRuleSeqs();
    saveData();
    addLog('ADBLOCK', '恢复标记', `${rule.seq ? '序号' + rule.seq : ''} ${rule.selector}`);
    globalState.tabs.forEach((tab) => {
      if (tab.view && tab.view.webContents && !tab.view.webContents.isDestroyed()) {
        tab.view.webContents.reload();
      }
    });
    return { success: true, restored: true, rule, remaining: deletedAdRulesStack.length };
  });

  ipcMain.handle('clear-custom-ad-rules', () => {
    const count = (globalState.customAdRules || []).length;
    // v2.12.0: 全部记墓碑（清空后重启不再被播种加回）
    tombstoneAdRules(globalState.customAdRules);
    // v2.9.1: 清空的规则也进回收站，同样可以逐条"恢复上个标记"
    const now = Date.now();
    globalState.customAdRules.forEach(r => { r.deletedAt = now; deletedAdRulesStack.push(r); });
    if (deletedAdRulesStack.length > DELETED_AD_RULES_MAX) deletedAdRulesStack = deletedAdRulesStack.slice(-DELETED_AD_RULES_MAX);
    globalState.customAdRules = [];
    saveData();
    addLog('ADBLOCK', '清空所有广告规则', `${count} 条`);
    globalState.tabs.forEach((tab) => {
      if (tab.view && tab.view.webContents && !tab.view.webContents.isDestroyed()) {
        tab.view.webContents.reload();
      }
    });
    return { success: true, count };
  });

  ipcMain.handle('select-download-path', async () => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: '选择下载目录' });
    if (!result.canceled && result.filePaths.length > 0) {
      globalState.settings.downloadPath = result.filePaths[0];
      saveData();
      return result.filePaths[0];
    }
    return null;
  });

  ipcMain.handle('get-active-tab', () => {
    if (!globalState.activeTabId) return null;
    const tab = globalState.tabs.get(globalState.activeTabId);
    if (!tab) return null;
    return { id: tab.id, url: tab.url, title: tab.title, favicon: tab.favicon, loading: tab.loading, canGoBack: tab.canGoBack, canGoForward: tab.canGoForward };
  });

  ipcMain.handle('open-external', (event, url) => shell.openExternal(url));
  ipcMain.handle('get-app-version', () => app.getVersion());
  ipcMain.handle('get-versions', () => ({
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  }));

  // 日志功能
  ipcMain.handle('get-logs', () => getLogs());
  ipcMain.handle('clear-logs', () => clearLogs());
  // 剪贴板写入：renderer进程没有clipboard权限，通过IPC由主进程代写
  ipcMain.handle('clipboard-write', (event, text) => {
    try {
      clipboard.writeText(String(text || ''));
      return { success: true };
    } catch(e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('set-log-auto-clear', (event, enabled) => {
    logAutoClear = enabled;
    addLog('SETTINGS', `退出自动清除日志: ${enabled ? '开启' : '关闭'}`);
  });

  // 右侧面板状态：面板打开时缩小 BrowserView，避免原生网页层压住 renderer 面板
  ipcMain.handle('set-panel-open', (event, open) => {
    rightPanelOpen = Boolean(open);
    updateBrowserViewLayout();
    addLog('SETTINGS', '右侧面板状态', rightPanelOpen ? '打开' : '关闭');
  });

  // ==================== 展开书签弹层（独立原生子窗口方案）====================
  // 关键：DOM 弹层在 Electron 中永远被 BrowserView（原生层）遮挡，若要让弹层可见
  // 只能下移 BrowserView —— 这正是用户反感的“网页下移”。
  // 改用独立 frameless 子窗口（parent=主窗口、不透明），它是原生层级，天然位于
  // BrowserView 之上，网页完全不需要移动，效果与 EDGE 原生书签展开一致。
  // 注意：之前用 transparent:true 在 Windows 上会出现透明渲染 bug（中间出现横线）
  // 且事件穿透导致点不开；本方案改为不透明 + 有父窗口，规避这些问题。
  let overflowPopupWin = null;

  function generateOverflowPopupHTML(bookmarks) {
    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const items = bookmarks.map((b) => {
      const t = esc(b.title);
      const u = esc(b.url);
      return '<div class="popup-item" data-id="' + b.id + '" data-url="' + u + '" data-title="' + t + '" draggable="true" title="' + t + '">' +
        '<span class="popup-title">' + t + '</span></div>';
    }).join('');
    return '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' +
      '*{margin:0;padding:0;box-sizing:border-box}' +
      'html,body{background:#ffffff;}' +
      'body{font-family:-apple-system,"Microsoft YaHei",sans-serif;font-size:13px;overflow-y:auto;overflow-x:hidden;user-select:none;height:100%;overscroll-behavior:contain;}' +
      '::-webkit-scrollbar{width:8px;}' +
      '::-webkit-scrollbar-track{background:transparent;}' +
      '::-webkit-scrollbar-thumb{background:#c1c1c1;border-radius:4px;}' +
      '::-webkit-scrollbar-thumb:hover{background:#a0a0a0;}' +
      '.popup-item{padding:7px 14px;cursor:pointer;display:flex;align-items:center;white-space:nowrap;overflow:hidden;border-bottom:1px solid #f0f0f0;min-height:34px;}' +
      '.popup-item:hover{background:#e8f4fd;}' +
      '.popup-item:last-child{border-bottom:none;}' +
      '.popup-title{overflow:hidden;text-overflow:ellipsis;}' +
      '</style></head><body>' + items +
      '<script>const {ipcRenderer}=require("electron");' +
      'document.querySelectorAll(".popup-item").forEach(function(el){' +
      'el.addEventListener("click",function(e){e.stopPropagation();ipcRenderer.send("overflow-action","click",{url:el.dataset.url});});' +
      'el.addEventListener("contextmenu",function(e){e.preventDefault();e.stopPropagation();ipcRenderer.send("overflow-action","menu",{id:el.dataset.id});});' +
      'el.addEventListener("dragstart",function(e){ipcRenderer.send("overflow-action","dragstart",{id:el.dataset.id,title:el.dataset.title,url:el.dataset.url});e.dataTransfer.effectAllowed="move";e.dataTransfer.setData("text/plain",el.dataset.url);el.style.opacity="0.5";});' +
      'el.addEventListener("dragend",function(){el.style.opacity="1";ipcRenderer.send("overflow-action","dragend");});' +
      '});' +
      'document.body.addEventListener("click",function(e){if(e.target===document.body)ipcRenderer.send("overflow-action","close");});' +
      'document.addEventListener("keydown",function(e){if(e.key==="Escape")ipcRenderer.send("overflow-action","close");});' +
      '<\/script></body></html>';
  }

  function hideOverflowPopupWin() {
    if (overflowPopupWin && !overflowPopupWin.isDestroyed()) {
      overflowPopupWin.close();
    }
    overflowPopupWin = null;
  }

  ipcMain.handle('show-overflow-popup', async (event, data) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (overflowPopupWin && !overflowPopupWin.isDestroyed()) { try { overflowPopupWin.close(); } catch (e) {} }
    const bookmarks = (data && data.bookmarks) || [];
    const btnRect = (data && data.buttonRect) || {};
    const popW = 280;
    const itemH = 34;
    const content = mainWindow.getContentBounds();
    // 动态计算弹层高度：根据窗口可用空间（按钮下方到窗口底部），不再硬编码360px上限
    const availableH = content.height - (btnRect.bottom || 112) - 10;
    const popH = Math.min(bookmarks.length * itemH + 16, Math.max(availableH, 200), 550);
    let x = content.x + (btnRect.left || 0);
    const y = content.y + (btnRect.bottom || 112) + 4;
    // 边界检测：弹层不要超出窗口右边缘，留 8px 边距；也不要超出左边缘
    const rightEdge = x + popW;
    if (rightEdge > content.x + content.width - 8) {
      x = content.x + content.width - popW - 8;
    }
    if (x < content.x) { x = content.x; }
    overflowPopupWin = new BrowserWindow({
      parent: mainWindow,
      modal: false,
      frame: false,
      transparent: false,
      backgroundColor: '#ffffff',
      alwaysOnTop: false,
      resizable: false,
      skipTaskbar: true,
      hasShadow: true,
      width: popW,
      height: popH,
      x: Math.round(x),
      y: Math.round(y),
      webPreferences: { nodeIntegration: true, contextIsolation: false }
    });
    await overflowPopupWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(generateOverflowPopupHTML(bookmarks)));
    // 点主窗口任意位置（标签栏/网页/工具栏）→ 子窗口失焦 → 关闭
    overflowPopupWin.on('blur', () => {
      setTimeout(() => {
        if (overflowPopupWin && !overflowPopupWin.isDestroyed() && !overflowPopupWin.isFocused() && !overflowPopupWin._dragging) {
          hideOverflowPopupWin();
        }
      }, 80);
    });
    overflowPopupWin.on('closed', () => {
      overflowPopupWin = null;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('overflow-popup-closed');
    });
    addLog('BOOKMARK', '溢出弹层打开(子窗口)', bookmarks.length + '项');
  });

  ipcMain.handle('hide-overflow-popup', () => { hideOverflowPopupWin(); });

  // 子窗口→主窗口→renderer 通信桥接
  ipcMain.on('overflow-action', (event, action, payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (action === 'close') { hideOverflowPopupWin(); return; }
    if (action === 'click' && payload && payload.url) {
      mainWindow.webContents.send('cmd-create-tab', payload.url);
      hideOverflowPopupWin();
    } else if (action === 'menu' && payload && payload.id) {
      const bookmark = globalState.bookmarks.find((b) => b.id === payload.id);
      if (bookmark) {
        const menu = Menu.buildFromTemplate([
          { label: '打开书签', click: () => { createTab(bookmark.url); hideOverflowPopupWin(); } },
          { label: '编辑书签', click: () => { showBookmarkEditModal(bookmark); hideOverflowPopupWin(); } },
          { type: 'separator' },
          { label: '删除书签', click: () => {
            globalState.bookmarks = globalState.bookmarks.filter((b) => b.id !== payload.id);
            saveData();
            mainWindow.webContents.send('bookmarks-changed');
            addLog('BOOKMARK', '删除书签', bookmark.title);
            hideOverflowPopupWin();
          } }
        ]);
        menu.popup({ window: mainWindow });
      }
    } else if (action === 'dragstart' && payload) {
      mainWindow.webContents.send('set-drag-payload', payload);
      if (overflowPopupWin) overflowPopupWin._dragging = true;
    } else if (action === 'dragend') {
      mainWindow.webContents.send('clear-drag-payload');
      if (overflowPopupWin) { overflowPopupWin._dragging = false; hideOverflowPopupWin(); }
    }
  });

  // renderer→主窗口→子窗口 通信桥接（保留）
  ipcMain.on('cmd-create-tab', (_event, url) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('cmd-create-tab', url);
  });

  // 书签栏右键菜单：必须使用 Electron 原生菜单，不能使用 DOM 菜单，否则会被 BrowserView 遮挡
  ipcMain.handle('show-bookmark-menu', async (event, bookmarkId) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const bookmark = globalState.bookmarks.find(b => b.id === bookmarkId);
    if (!bookmark) return;

    const menu = Menu.buildFromTemplate([
      {
        label: '打开书签',
        click: () => createTab(bookmark.url)
      },
      {
        label: '编辑书签',
        click: () => {
          showBookmarkEditModal(bookmark);
        }
      },
      { type: 'separator' },
      {
        label: '删除书签',
        click: () => {
          globalState.bookmarks = globalState.bookmarks.filter(b => b.id !== bookmarkId);
          saveData();
          mainWindow.webContents.send('bookmarks-changed');
          addLog('BOOKMARK', '删除书签', bookmark.title);
        }
      }
    ]);

    menu.popup({ window: mainWindow });
  });

  // 书签栏溢出菜单（原生Menu，避免被遮挡）
  ipcMain.handle('show-bookmark-overflow-menu', async (event, bookmarkIds, btnRect) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!Array.isArray(bookmarkIds) || bookmarkIds.length === 0) return;
    
    const menuItems = bookmarkIds.map(id => {
      const bookmark = globalState.bookmarks.find(b => b.id === id);
      if (!bookmark) return null;
      const label = bookmark.title.length > 40 ? bookmark.title.slice(0, 37) + '...' : bookmark.title;
      return {
        label,
        submenu: [
          { label: '打开书签', click: () => createTab(bookmark.url) },
          { label: '编辑书签', click: () => { showBookmarkEditModal(bookmark); } },
          { type: 'separator' },
          { label: '删除书签', click: () => {
            globalState.bookmarks = globalState.bookmarks.filter(b => b.id !== id);
            saveData();
            mainWindow.webContents.send('bookmarks-changed');
            addLog('BOOKMARK', '删除书签', bookmark.title);
          }}
        ]
      };
    }).filter(Boolean);
    
    if (menuItems.length === 0) return;
    
    const menu = Menu.buildFromTemplate(menuItems);
    // 菜单弹出在按钮左侧
    const popupOpts = { window: mainWindow };
    if (btnRect && typeof btnRect.x === 'number') {
      popupOpts.x = Math.round(btnRect.x);
      popupOpts.y = Math.round(btnRect.y);
    }
    menu.popup(popupOpts);
  });

  // 下载/嗅探列表右键菜单（原生 Menu，避免被 BrowserView 遮挡）
  ipcMain.handle('show-download-context-menu', async (event, downloadData) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const { id, state, paused, filePath, source } = downloadData || {};
    const items = [];
    // 未下载的媒体（来自媒体嗅探列表）
    if (source === 'media-undownloaded' || state === 'not_started') {
      items.push({
        label: '下载',
        click: () => {
          mainWindow.webContents.send('download-context-action', { action: 'download', downloadId: id, source });
        }
      });
    } else {
      // 已下载的项
      if (state === 'progressing') {
        items.push({
          label: paused ? '继续下载' : '暂停',
          click: () => {
            if (paused) {
              ipcMain.emit('resume-download', event, id);
            } else {
              ipcMain.emit('pause-download', event, id);
            }
            mainWindow.webContents.send('download-context-action', { action: paused ? 'resume' : 'pause', downloadId: id, source });
          }
        });
      }
      if (state !== 'progressing') {
        items.push({
          label: '重新下载',
          click: () => {
            mainWindow.webContents.send('download-context-action', { action: 'redownload', downloadId: id, source });
          }
        });
      }
      if (filePath) {
        items.push({
          label: '打开文件夹',
          click: () => {
            shell.showItemInFolder(filePath);
          }
        });
      }
    }
    items.push({ type: 'separator' });
    items.push({
      label: '删除',
      click: () => {
        mainWindow.webContents.send('download-context-action', { action: 'delete', downloadId: id, source });
      }
    });
    const menu = Menu.buildFromTemplate(items);
    menu.popup({ window: mainWindow });
  });

  // 地址栏右键菜单（原生 Menu，避免被 BrowserView 遮挡）
  ipcMain.handle('show-address-bar-menu', async (event, data) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const { hasSelection, hasClipboard } = data || {};
    const menu = Menu.buildFromTemplate([
      {
        label: '复制',
        enabled: hasSelection,
        click: () => {
          mainWindow.webContents.send('address-bar-action', { action: 'copy' });
        }
      },
      {
        label: '粘贴',
        click: () => {
          mainWindow.webContents.send('address-bar-action', { action: 'paste' });
        }
      },
      {
        label: '剪切',
        enabled: hasSelection,
        click: () => {
          mainWindow.webContents.send('address-bar-action', { action: 'cut' });
        }
      },
      { type: 'separator' },
      {
        label: '全选',
        click: () => {
          mainWindow.webContents.send('address-bar-action', { action: 'select-all' });
        }
      },
      { type: 'separator' },
      {
        label: '删除',
        click: () => {
          mainWindow.webContents.send('address-bar-action', { action: 'delete' });
        }
      }
    ]);
    menu.popup({ window: mainWindow });
  });

  // 页面缩放 - 同步到所有标签页并持久化
  ipcMain.handle('set-zoom-level', (event, tabId, level) => {
    const tab = globalState.tabs.get(tabId);
    if (tab && tab.webContents) {
      applyZoomToTab(tab, level, '渲染进程缩放');
    }
  });

  ipcMain.handle('reset-zoom-level', (event, tabId) => {
    resetZoomForActiveTab(tabId);
  });

  ipcMain.on('browser-ctrl-wheel', (event, payload) => {
    handleBrowserCtrlWheel(event.sender, payload);
  });

  ipcMain.on('browser-reset-zoom', (event) => {
    const tab = getTabByWebContents(event.sender);
    if (tab) resetZoomForActiveTab(tab.id);
  });

  ipcMain.handle('get-zoom-level', (event, tabId) => {
    const tab = globalState.tabs.get(tabId);
    if (tab && tab.webContents) {
      return tab.webContents.getZoomLevel();
    }
    return 0;
  });

  // 截图功能
  ipcMain.handle('capture-page', async (event, tabId) => {
    const tab = globalState.tabs.get(tabId);
    if (!tab || !tab.webContents) return { success: false, error: '标签页不存在' };
    try {
      const image = await tab.webContents.capturePage();
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const fileName = `screenshot-${timestamp}.png`;
      const filePath = path.join(globalState.settings.downloadPath, fileName);
      if (!fs.existsSync(globalState.settings.downloadPath)) {
        fs.mkdirSync(globalState.settings.downloadPath, { recursive: true });
      }
      fs.writeFileSync(filePath, image.toPNG());
      addLog('SCREENSHOT', '截图保存', filePath);
      return { success: true, filePath };
    } catch (error) {
      addLog('ERROR', '截图失败', error.message);
      return { success: false, error: error.message };
    }
  });

  // 打印功能
  ipcMain.handle('print-page', async (event, tabId) => {
    const tab = globalState.tabs.get(tabId);
    if (!tab || !tab.webContents) return { success: false, error: '标签页不存在' };
    try {
      tab.webContents.print({ silent: false, printBackground: true });
      addLog('PRINT', '打印页面');
      return { success: true };
    } catch (error) {
      addLog('ERROR', '打印失败', error.message);
      return { success: false, error: error.message };
    }
  });
}

// ==================== 托盘 ====================
function createTray() {
  const trayIcon = path.join(__dirname, '../assets/tray-icon.png');
  try { tray = new Tray(trayIcon); } catch (e) { addLog('ERROR', '托盘图标加载失败'); return; }
  const contextMenu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
    { label: '新建标签页', click: () => { if (mainWindow) { mainWindow.show(); createTab(); } } },
    { type: 'separator' },
    { label: '退出', click: () => { globalState.isQuitting = true; app.quit(); } }
  ]);
  tray.setToolTip('飞毛腿浏览器');
  tray.setContextMenu(contextMenu);
  tray.on('click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } });
}

// ==================== 应用生命周期 ====================
// Windows 任务栏图标设置
if (process.platform === 'win32') {
  app.setAppUserModelId('com.feimaotui.browser');
}
// ==================== 网络代理 ====================
// 背景：GitHub 等被墙站点直连会 ERR_CONNECTION_RESET，Edge 能上是因为用户代理只在 Edge 内生效。
// 飞毛腿显式设置代理：填了 proxyServer 用自定义代理规则，否则跟随系统代理（mode:'system'）。
// 注意：不设置时 Electron 虽然默认跟随系统代理，但某些代理工具（插件级/PAC 差异）会导致不一致，
// 显式声明 mode:'system' 保证与 Edge 行为一致。
function buildProxyConfig(server) {
  const s = String(server || '').trim();
  if (!s) return { mode: 'system' };
  // 支持 "127.0.0.1:7890" / "http=127.0.0.1:7890;https=127.0.0.1:7890" / "socks5://127.0.0.1:7890"
  return { proxyRules: s };
}

async function applyProxyToSessions() {
  const cfg = buildProxyConfig(globalState.settings.proxyServer);
  const parts = ['persist:main', 'persist:privacy', 'default'];
  for (const part of parts) {
    try {
      const ses = session.fromPartition(part) || session.defaultSession;
      await ses.setProxy(cfg);
    } catch (e) {
      addLog('PROXY', '设置代理失败', `${part}: ${e.message}`);
    }
  }
  addLog('PROXY', '代理已应用', cfg.proxyRules ? cfg.proxyRules : '跟随系统');
}

ipcMain.handle('set-proxy', async (event, proxyServer) => {
  globalState.settings.proxyServer = String(proxyServer || '').trim();
  try {
    fs.writeFileSync(path.join(dataPath, 'settings.json'), JSON.stringify(globalState.settings));
  } catch (e) { addLog('PROXY', '保存代理设置失败', e.message); }
  await applyProxyToSessions();
  return { success: true, proxyServer: globalState.settings.proxyServer };
});

ipcMain.handle('get-proxy', async () => {
  return { proxyServer: globalState.settings.proxyServer || '' };
});

// ==================== 微信快捷登录：IPC 代理 localhost.weixin.qq.com 请求 ====================
// Chromium 148 的 Private Network Access 在渲染层阻止公网→本地请求
// 通过 IPC 代理：页面 JS -> preload -> IPC -> 主进程 net.fetch -> 微信本地服务器
function setupWxProxy() {
  ipcMain.handle('wx-proxy', async (event, req) => {
    const url = req.url;
    addLog('WX', '代理请求', `${req.method || 'GET'} ${url.substring(0, 80)}`);
    try {
      const https = require('https');
      const http = require('http');
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === 'https:';
      const agent = isHttps
        ? new https.Agent({ rejectUnauthorized: false })
        : new http.Agent();

      const response = await new Promise((resolve, reject) => {
        const options = {
          // 直连 127.0.0.1，不依赖 localhost.weixin.qq.com 的 DNS 解析
          host: '127.0.0.1',
          port: parsedUrl.port || (isHttps ? 443 : 80),
          path: parsedUrl.pathname + parsedUrl.search,
          method: req.method || 'GET',
          headers: Object.assign({}, req.headers || {}, { Host: parsedUrl.host }),
          agent: agent,
          rejectUnauthorized: false
        };
        // HTTPS 时带上 SNI，让微信本地自签名证书通过校验
        if (isHttps) options.servername = parsedUrl.hostname;
        const lib = isHttps ? https : http;
        const hreq = lib.request(options, (res) => {
          let body = '';
          res.on('data', chunk => body += chunk);
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              statusText: res.statusMessage,
              headers: res.headers,
              body: body
            });
          });
        });
        hreq.on('error', reject);
        if (req.body) hreq.write(req.body);
        hreq.end();
        setTimeout(() => reject(new Error('request_timeout')), 5000);
      });

      addLog('WX', '代理响应', `status=${response.status} size=${response.body.length}`);
      return response;
    } catch (e) {
      addLog('WX', '代理失败', `error=${e.message}`);
      return { status: 502, statusText: 'Bad Gateway', headers: {}, body: JSON.stringify({ error: e.message }) };
    }
  });
}

// ==================== 会话Cookie持久化：解决微信小店/腾讯广告每次打开都要扫码 ====================
// 根因：微信小店(store.weixin.qq.com)等登录 Cookie 是"会话Cookie"（无过期时间）。
// Chrome/Edge 开启"继续上次会话"后重启会恢复它们，Electron 默认重启即丢弃 → 每次都要重新扫码。
// 方案：定期+退出时把 persist:main 的会话Cookie备份到 JSON；启动时回填并赋予400天有效期。
const SESSION_COOKIE_FILE = path.join(dataPath, 'session-cookies.json');
const SESSION_COOKIE_TTL = 400 * 24 * 3600; // 秒

async function backupSessionCookies() {
  try {
    const ses = session.fromPartition('persist:main');
    let all = ses.cookies.get({});
    // Electron 44 下 get({}) 可能返回非数组（如 Promise），做兼容归一，避免 all.filter is not a function
    if (!Array.isArray(all) && all && typeof all.then === 'function') {
      try { all = await all; } catch (e) { all = []; }
    }
    if (!Array.isArray(all)) all = [];
    // 仅备份会话Cookie（无过期时间的）；持久Cookie Chromium 自己落盘
    const sessionOnes = all.filter(c => !c.expirationDate);
    if (!sessionOnes.length) return;
    const payload = sessionOnes.map(c => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, hostOnly: c.hostOnly
    }));
    fs.writeFileSync(SESSION_COOKIE_FILE, JSON.stringify(payload));
    addLog('COOKIE', '备份会话Cookie', `${payload.length} 条`);
  } catch (e) {
    addLog('COOKIE', '备份会话Cookie失败', e.message);
  }
}

async function restoreSessionCookies() {
  try {
    if (!fs.existsSync(SESSION_COOKIE_FILE)) return;
    const arr = JSON.parse(fs.readFileSync(SESSION_COOKIE_FILE, 'utf8'));
    if (!Array.isArray(arr) || !arr.length) return;
    const ses = session.fromPartition('persist:main');
    let ok = 0, skip = 0;
    for (const c of arr) {
      try {
        const domain = c.domain || '';
        const host = domain.startsWith('.') ? domain.slice(1) : domain;
        const secure = !!c.secure;
        const details = {
          url: (secure ? 'https://' : 'http://') + host + (c.path || '/'),
          name: c.name, value: c.value, path: c.path || '/',
          secure, httpOnly: !!c.httpOnly,
          sameSite: c.sameSite || 'unspecified',
          expirationDate: Math.floor(Date.now() / 1000) + SESSION_COOKIE_TTL
        };
        if (!c.hostOnly && domain) details.domain = domain;
        // Chromium 已恢复/用户新登录的同名 Cookie 不覆盖（新的优先）
        const existing = ses.cookies.get({ name: c.name, domain: domain, path: c.path || '/' });
        if (existing.length) { skip++; continue; }
        await ses.cookies.set(details);
        ok++;
      } catch (e) { skip++; }
    }
    addLog('COOKIE', '启动恢复会话Cookie', `恢复${ok}条/跳过${skip}条`);
  } catch (e) {
    addLog('COOKIE', '恢复会话Cookie失败', e.message);
  }
}

// v2.9.0: 内置默认广告标记规则播种 —— 新人安装启动自动获得全部标记（免逐个标记），
// 老用户按 selector+domain 去重，已有标记一条不重复加。
function seedDefaultAdRules() {
  try {
    const seedPath = path.join(__dirname, '..', 'assets', 'default-ad-rules.json');
    if (!fs.existsSync(seedPath)) return;
    const parsed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.rules) ? parsed.rules : null);
    if (!list || list.length === 0) return;
    const existingKeys = new Set(globalState.customAdRules.map(r => r.selector + '|' + r.domain));
    let added = 0;
    list.forEach(item => {
      try {
        const selector = String(item.selector || '').trim();
        if (!selector || selector.length > 500) return;
        const domain = String(item.domain || '*').split(':')[0];
        const key = selector + '|' + domain;
        // v2.12.0: 墓碑命中 —— 用户删过的规则永不重种（删除后重启复活的根因修复）
        if (existingKeys.has(key) || deletedAdRuleTombstones.has(key)) return;
        existingKeys.add(key);
        globalState.customAdRules.push({
          selector, urlPattern: '', domain, createdAt: Date.now()
        });
        added++;
      } catch (e) {}
    });
    if (added > 0) {
      saveData();
      addLog('ADBLOCK', '内置默认标记规则', `新增 ${added} 条（本地已有 ${existingKeys.size - added} 条, 全部 ${globalState.customAdRules.length} 条）`);
    }
  } catch (e) {
    addLog('WARN', '内置默认标记规则播种失败', e.message);
  }
}

app.whenReady().then(async () => {
  setupWxProxy();
  loadData();
  seedDefaultAdRules();
  // 会话Cookie回填：必须在建窗口前完成（限时3秒防挂起阻塞启动）
  await Promise.race([restoreSessionCookies(), new Promise(r => setTimeout(r, 3000))]);
  applyProxyToSessions().catch(e => addLog('PROXY', '启动应用代理异常', e.message));
  createMainWindow();
  setupIPC();
  createTray();
  // v1.5.1: 启动日志带版本号（排查用户反馈时先核对版本，避免怀疑版本不一致）
  addLog('INFO', '飞毛腿浏览器启动完成', `v${app.getVersion()} / Electron ${process.versions.electron} / Chromium ${process.versions.chrome}`);

  // 启动时把已安装的浏览器扩展（如沉浸式翻译）重新加载进内核
  // 先等内置沉浸式翻译部署+加载完成，再部署有道/火山/字幕精灵/轻氧（从本机 Edge 复制），
  // 最后统一加载已安装列表（避免竞态导致重复/遗漏）
  await seedAndLoadBundledImmersiveTranslate();
  await seedAndLoadTranslationExtensions();
  loadPersistedExtensionsOnStartup().catch(e => addLog('EXT', '启动加载扩展异常', e.message));

  // 每30秒自动保存会话（防止直接关机/断电丢失）+ 会话Cookie备份
  setInterval(() => {
    if (globalState.tabs.size > 0) {
      saveTabsSession();
    }
    backupSessionCookies();
    writeRuntimeSnapshot(); // 每30秒快照运行日志，崩溃/断电退出也能拿到崩溃前日志
  }, 30000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    else if (mainWindow) mainWindow.show();
  });
});

// 全局兜底：拦截所有"非主窗口"网页内容的 window.close 冒泡，
// 防止腾讯广告等页面（含 setWindowOpenHandler 的 allow 分支创建的真窗口）调 window.close
// 时冒泡关闭主窗口、连带退出整个浏览器。
// 主窗口自身的 webContents 不拦截，保证用户点 X 能正常关闭浏览器。
app.on('web-contents-created', (event, contents) => {
  try {
    // 主窗口自身的 webContents：不拦截（用户点 X 需能关闭）
    if (mainWindow && contents === mainWindow.webContents) return;
    // 合法 BrowserWindow（书签/截图/弹层等子窗口）为 type 'window'，不在此处拦，
    // 它们的关闭由各自逻辑处理；此处只拦网页内容（BrowserView/allow 真窗口）。
    if (typeof contents.getType === 'function' && contents.getType() === 'window') return;
    contents.on('close', (e) => {
      e.preventDefault();
    });
  } catch (e) {}
});

app.on('window-all-closed', () => {
  // 终极兜底：只有用户主动退出（isQuitting=true）才退出进程；
  // 去掉原先的 "!mainWindow" 条件，避免主窗口在某竞态下变为 null 时，
  // 任意子窗口/网页关闭就连带退出整个浏览器（充值成功页"返回"必退的根因之一）。
  if (process.platform !== 'darwin' && globalState.isQuitting) {
    addLog('QUIT-DIAG', 'window-all-closed 触发退出', `isQuitting=${globalState.isQuitting}`);
    app.quit();
  } else {
    addLog('QUIT-DIAG', 'window-all-closed 被拦截（非主动退出）', `isQuitting=${globalState.isQuitting} mainWindow=${!!mainWindow}`);
  }
});

app.on('before-quit', (event) => {
  globalState.isQuitting = true;
  // 第二实例（单实例锁未拿到）直接退出：不写退出日志、不延迟
  if (globalState.skipExitLog) return;
  if (exitPrepared) return; // 重复触发（如延迟期间再次退出）直接放行，日志已写
  // 拦截本次退出：先完成清理 + 写详细退出日志，3 秒后再真正退出进程
  event.preventDefault();
  exitPrepared = true;
  addLog('EXIT', '开始退出流程', '清理数据并写退出日志...');
  // 退出前备份会话Cookie（微信小店等扫码登录的会话Cookie，下次启动回填免扫码）
  try { backupSessionCookies(); } catch (e) {}
  // 关闭微信 Edge 代理进程
  try { wxEdgeProxy.stop(); } catch (e) {}
  // 正常退出时清空会话，下次不自动恢复
  try {
    fs.writeFileSync(path.join(dataPath, 'tabs-session.json'), JSON.stringify([]));
    addLog('SESSION', '正常退出，清空会话');
  } catch (e) {}
  flushSaveDataSync();   // v2.10.0 退出必须同步刷盘（saveData 已改防抖异步）
  // 销毁托盘，避免 3 秒延迟期间用户重复点击
  if (tray) {
    try { tray.destroy(); } catch (e) {}
    tray = null;
  }
  // 写详细退出日志（v1.3.81 起退出不再清除日志，仅用户手动清除）
  writeRuntimeSnapshot();
  writeExitLog('before-quit');
  // 延迟 3 秒正式退出：确保退出日志完整落盘
  // （同步写盘实际只需几十毫秒，3 秒足够宽裕；用 app.exit 避免再次进入 before-quit）
  setTimeout(() => {
    try { app.exit(0); } catch (e) { process.exit(0); }
  }, EXIT_DELAY_MS);
});

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  globalState.skipExitLog = true; // 第二实例：直接退出，不写退出日志、不延迟
  app.quit();
} else {
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      const url = commandLine.find(arg => arg.startsWith('http'));
      if (url) createTab(url);
    }
  });
}
