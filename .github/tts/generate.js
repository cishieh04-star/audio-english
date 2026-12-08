// 英文課語音：讀「題目/<課>.txt」「破音字規則.txt」「設定.txt」，
// 用 Google Cloud Text-to-Speech（WaveNet）產生 mp3，並產生試聽頁 index.html。
// 每一行開頭寫「英|」用英文聲音，「中|」用中文聲音。只重做有變動的句子。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BUILTIN_RULES, parseCustomRules, annotate, buildSSML } = require('./core.js');

const ROOT = path.resolve(__dirname, '..', '..');
const AUDIO_DIR = path.join(ROOT, 'audio');
const MANIFEST = path.join(AUDIO_DIR, 'manifest.json');
const KEY = process.env.GOOGLE_TTS_KEY;

function readText(name) {
  const p = path.join(ROOT, name);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').replace(/^﻿/, '') : '';
}
function fail(msg) { console.error('❌ ' + msg); process.exit(1); }

// ---- 設定 ----
const settings = { '英文聲音': 'en-US-Wavenet-F', '英文語速': '0.85', '中文聲音': 'cmn-TW-Wavenet-A', '中文語速': '0.95' };
readText('設定.txt').split('\n').forEach(line => {
  const t = line.trim();
  if (!t || t.startsWith('#')) return;
  const m = t.match(/^(.+?)\s*[=＝:：]\s*(.+)$/);
  if (m) settings[m[1].trim()] = m[2].trim();
});
const VOICE = {
  en: { name: settings['英文聲音'], rate: parseFloat(settings['英文語速']) },
  zh: { name: settings['中文聲音'], rate: parseFloat(settings['中文語速']) },
};
for (const [lang, v] of Object.entries(VOICE)) {
  const label = lang === 'en' ? '英文' : '中文';
  if (!/^[a-z]{2,3}-[A-Z]{2}-/.test(v.name)) fail(`設定.txt 的「${label}聲音」看不懂：${v.name}`);
  if (!(v.rate >= 0.25 && v.rate <= 2)) fail(`設定.txt 的「${label}語速」要介於 0.25 到 2 之間`);
}

// ---- 破音字規則（只用在中文句子）----
const custom = parseCustomRules(readText('破音字規則.txt'));
if (custom.errors.length) fail('破音字規則.txt 有錯：\n' + custom.errors.join('\n'));
const rules = [...custom.rules, ...BUILTIN_RULES];

function xmlEscape(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// 檔名＝遊戲用同樣方法從「語言|文字」算出來的編號，遊戲就能直接找到
function gameKey(s) {
  let x = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 0x01000193) >>> 0; }
  return ('0000000' + x.toString(16)).slice(-8);
}

// ---- 題目 ----
const items = [], seen = new Set(), errors = [];
const NAME_RE = /^[\w\-一-鿿]+$/;
const QDIR = path.join(ROOT, '題目');
if (fs.existsSync(QDIR)) {
  fs.readdirSync(QDIR).filter(f => f.endsWith('.txt')).sort().forEach(f => {
    const folder = f.replace(/\.txt$/, '');
    if (!NAME_RE.test(folder)) { errors.push(`題目資料夾裡的檔名「${f}」只能用英文、數字、中文、- 和 _`); return; }
    const over = { en: null, zh: null }; // 「@英文聲音 = …」只用在這個檔案（試聽比較用）
    fs.readFileSync(path.join(QDIR, f), 'utf8').replace(/^﻿/, '').split('\n').forEach((line, i) => {
      const raw = line.replace(/\r$/, '');
      if (!raw.trim() || raw.trim().startsWith('#')) return;
      const ov = raw.trim().match(/^@\s*(英文|中文)聲音\s*[=＝:：]\s*(\S+)$/);
      if (ov) { over[ov[1] === '英文' ? 'en' : 'zh'] = ov[2]; return; }
      const m = raw.match(/^\s*(英|中|EN|ZH|en|zh)\s*[|｜]\s*(.*)$/);
      if (!m) { errors.push(`題目/${f} 第 ${i + 1} 行，開頭要寫「英|」或「中|」：${raw}`); return; }
      const lang = /^(英|en)$/i.test(m[1]) ? 'en' : 'zh';
      const text = m[2].trim();
      if (!text) { errors.push(`題目/${f} 第 ${i + 1} 行沒有文字`); return; }
      const vo = over[lang];
      const name = folder + '/' + gameKey(lang + '|' + text) + (vo ? '-' + vo.replace(/[^\w-]/g, '') : '');
      if (seen.has(name)) return;
      seen.add(name);
      const ssml = lang === 'zh' ? buildSSML(text, rules) : `<speak>${xmlEscape(text)}</speak>`;
      items.push({ name, folder, lang, text, ssml, vo, ann: lang === 'zh' ? annotate(text, rules) : null });
    });
  });
}
if (errors.length) fail('題目有錯：\n' + errors.join('\n'));

// ---- 產生音檔 ----
async function synth(it, v) {
  let noRate = false;
  const body = {
    input: it.lang === 'en' ? { text: it.text } : { ssml: it.ssml },
    voice: { languageCode: v.name.split('-').slice(0, 2).join('-'), name: v.name },
    audioConfig: { audioEncoding: 'MP3', speakingRate: v.rate },
  };
  for (let attempt = 1; attempt <= 6; attempt++) {
    const res = await fetch('https://texttospeech.googleapis.com/v1/text:synthesize?key=' + encodeURIComponent(KEY), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return Buffer.from(data.audioContent, 'base64');
    const msg = (data.error && data.error.message) || res.statusText;
    if (res.status === 429 || res.status >= 500) { await new Promise(r => setTimeout(r, 5000 * attempt)); continue; }
    if (res.status === 400 && !noRate) { noRate = true; delete body.audioConfig.speakingRate; continue; } // 有些聲音不能調語速
    throw new Error(`Google 回覆錯誤（${res.status}）：${msg}`);
  }
  throw new Error('Google 一直忙線，請稍後再按一次重新執行。');
}

function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

function buildIndex(list) {
  const rows = list.map(it => {
    const txt = it.ann
      ? it.ann.chars.map((c, k) => it.ann.ann[k] ? `<ruby class="m">${esc(c)}<rt>${esc(it.ann.ann[k].zy)}</rt></ruby>` : esc(c)).join('')
      : `<span class="en">${esc(it.text)}</span>`;
    const url = 'audio/' + it.name.split('/').map(encodeURIComponent).join('/') + '.mp3';
    return `<tr><td class="n">${it.lang === 'en' ? '英' : '中'}<br>${esc(it.folder)}${it.vo ? '<br><b>' + esc(it.vo.replace(/^[a-z]+-[A-Z]+-/, '')) + '</b>' : ''}</td><td><div class="t">${txt}</div><audio controls preload="none" src="${url}"></audio></td></tr>`;
  }).join('\n');
  return `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>英文課語音 試聽頁</title>
<style>
body{margin:0;font-family:"PingFang TC","Noto Sans TC","Microsoft JhengHei",sans-serif;background:#f0f8ff;color:#2b2b2b;font-size:18px}
header{background:#1f78c1;color:#fff;padding:16px 20px}h1{margin:0;font-size:24px}header p{margin:4px 0 0;font-size:15px;opacity:.9}
main{max-width:900px;margin:0 auto;padding:12px}
.bar{margin:10px 0}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden}
td{border-bottom:1px solid #d6e6f5;padding:10px 8px;vertical-align:top}
.n{font-size:14px;color:#666;width:70px}
.t{font-size:22px;line-height:2.1}.en{font-family:Arial,sans-serif}.m{color:#c0392b;font-weight:700}rt{font-size:12px;color:#c0392b}
audio{width:100%;max-width:420px;margin-top:4px}
</style></head><body>
<header><h1>英文課語音 試聽頁</h1><p>共 ${list.length} 句。英文：${esc(VOICE.en.name)}（語速 ${VOICE.en.rate}）；中文：${esc(VOICE.zh.name)}（語速 ${VOICE.zh.rate}）。紅色字是有指定讀音的破音字。</p></header>
<main>
<div class="bar"><label>播放速度：<select id="spd"><option>0.6</option><option>0.75</option><option selected>1</option><option>1.25</option></select></label></div>
<table>
${rows}
</table>
</main>
<script>
document.getElementById('spd').onchange=function(){var v=parseFloat(this.value);document.querySelectorAll('audio').forEach(function(a){a.playbackRate=v;a.defaultPlaybackRate=v;});};
document.addEventListener('play',function(e){document.querySelectorAll('audio').forEach(function(a){if(a!==e.target)a.pause();});e.target.playbackRate=parseFloat(document.getElementById('spd').value);},true);
</script>
</body></html>
`;
}

(async () => {
  if (!items.length) { console.log('題目資料夾是空的，沒有要產生的音檔。'); }
  if (items.length && !KEY) fail('找不到金鑰：請到 repo 的 Settings → Secrets and variables → Actions，新增名為 GOOGLE_TTS_KEY 的 secret。');

  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  let manifest = {};
  try { manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch (e) {}

  let made = 0, kept = 0, stopAll = false;
  const failures = [], todo = [];
  for (const it of items) {
    const v = it.vo ? { name: it.vo, rate: VOICE[it.lang].rate } : VOICE[it.lang];
    it.v = v;
    const hash = crypto.createHash('sha1').update(JSON.stringify([v.name, v.rate, it.ssml])).digest('hex').slice(0, 12);
    const file = path.join(AUDIO_DIR, it.name + '.mp3');
    if (manifest[it.name] && manifest[it.name].hash === hash && fs.existsSync(file)) { kept++; continue; }
    todo.push({ it, hash, file });
  }
  console.log(`要錄 ${todo.length} 句，沿用 ${kept} 句。`);
  let next = 0;
  async function worker() {
    while (!stopAll && next < todo.length) {
      const { it, hash, file } = todo[next++];
      try {
        const buf = await synth(it, it.v);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, buf);
        manifest[it.name] = { hash, lang: it.lang, text: it.text };
        made++;
        if (made % 100 === 0) console.log(`…已錄 ${made} / ${todo.length}`);
      } catch (e) {
        failures.push(`${it.name}（${it.text}）：${e.message}`);
        console.error(`✗ ${it.name}：${e.message}`);
        if (/（40[03]）/.test(e.message)) stopAll = true; // 金鑰或權限問題，後面也會失敗
      }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));

  const removed = Object.keys(manifest).filter(n => !seen.has(n));
  removed.forEach(n => delete manifest[n]);
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1) + '\n');

  // 每一課一份 manifest.json（遊戲用來知道哪些句子有錄好的聲音）
  const folders = {};
  items.forEach(it => {
    if (!manifest[it.name]) return;
    (folders[it.folder] = folders[it.folder] || []).push(it.name.slice(it.folder.length + 1));
  });
  Object.entries(folders).forEach(([f, keys]) => {
    fs.mkdirSync(path.join(AUDIO_DIR, f), { recursive: true });
    fs.writeFileSync(path.join(AUDIO_DIR, f, 'manifest.json'), JSON.stringify({ en: VOICE.en, zh: VOICE.zh, keys }) + '\n');
  });
  fs.writeFileSync(path.join(ROOT, 'index.html'), buildIndex(items));

  console.log(`\n新產生 ${made} 個，沒變動沿用 ${kept} 個。`);
  if (failures.length) fail(`有 ${failures.length} 句失敗：\n` + failures.join('\n'));
})();
