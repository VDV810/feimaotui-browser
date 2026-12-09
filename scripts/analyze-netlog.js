#!/usr/bin/env node
// 分析飞毛腿浏览器抓包日志（netlog.log / netlog.old.log）
// 用法: node scripts/analyze-netlog.js "C:\Users\Administrator\AppData\Roaming\feimaotui-browser\browser-data\logs\netlog.log"
const fs = require('fs');

const file = process.argv[2];
if (!file) {
  console.error('用法: node scripts/analyze-netlog.js <netlog.log>');
  process.exit(1);
}

const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
const reqs = [];
const apis = [];
const res = [];

for (const line of lines) {
  const m = line.match(/^\[([^\]]+)\] \[(REQ|RES|API)\] (.*)$/);
  if (!m) continue;
  const [, time, kind, rest] = m;
  if (kind === 'REQ') {
    const r = rest.match(/^\[[^\]]+\] (\S+) (\S+) (\S+)/);
    if (r) reqs.push({ time, type: r[1], method: r[2], url: r[3] });
  } else if (kind === 'RES') {
    const r = rest.match(/^\[[^\]]+\] (\d{3}) (\S+) (\S*)(.*) (https?:\/\/\S+)$/);
    if (r) res.push({ time, status: r[1], method: r[2], mime: r[3], url: r[5] });
  } else {
    apis.push({ time, text: rest });
  }
}

const hostOf = (u) => { try { return new URL(u).host; } catch (e) { return '?'; } };
const pathOf = (u) => { try { const x = new URL(u); return x.pathname + (x.search ? '?…' : ''); } catch (e) { return u; } };

console.log(`日志行 ${lines.length}｜请求 ${reqs.length}｜完成 ${res.length}｜接口调用 ${apis.length}`);
console.log('\n===== 域名分布 =====');
const byHost = {};
for (const r of reqs) byHost[hostOf(r.url)] = (byHost[hostOf(r.url)] || 0) + 1;
Object.entries(byHost).sort((a, b) => b[1] - a[1]).forEach(([h, n]) => console.log(`  ${String(n).padStart(4)}  ${h}`));

console.log('\n===== 非静态资源的请求（去重，按路径）=====');
const seen = new Set();
for (const r of reqs) {
  if (/\.(png|jpe?g|webp|gif|svg|css|woff2?|ttf|ico|map)(\?|$)/i.test(r.url)) continue;
  const key = r.method + ' ' + pathOf(r.url);
  if (seen.has(key)) continue;
  seen.add(key);
  console.log(`  ${r.type.padEnd(10)} ${r.method.padEnd(4)} ${hostOf(r.url)}${pathOf(r.url)}`);
}

console.log('\n===== 接口调用明细（含请求/返回体）=====');
for (const a of apis) {
  const t = a.text.replace(/\s*\|\s*/g, '\n      ');
  console.log(`  [${a.time}] ${t}\n`);
}

const kw = ['model', 'algorithm', 'taskId', 'task_id', 'taskid', 'watermark', 'eraser', 'inpaint', 'video', 'type', 'version'];
const hits = new Set();
for (const a of apis) for (const k of kw) if (a.text.toLowerCase().includes(k.toLowerCase())) hits.add(k);
console.log('返回体里出现的关键字段:', [...hits].join(', ') || '(无)');
