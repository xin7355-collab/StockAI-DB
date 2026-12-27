#!/usr/bin/env node
/**
 * 📥 把 `prob_cover_probe.mjs`(SCALED=1)算出來的落點分位數嵌進 `index.html` 的 `_RANGE_TABLE`
 *   ⛔ 不手動改那一行(同 embed_prob_table 的理由);換完立刻交叉驗證。
 * 用法:node scripts/embed_range_table.mjs <scaled.json> A|B
 */
import fs from 'fs';
const [src, method] = process.argv.slice(2);
if (!src || !fs.existsSync(src) || !['A', 'B'].includes(method)) { console.error('用法:node scripts/embed_range_table.mjs <scaled.json> A|B'); process.exit(1); }
const J = JSON.parse(fs.readFileSync(src, 'utf8'));
const hz = J.hz;
const T = { src: 'scripts/prob_cover_probe.mjs', built: J.built, method, hz };
if (method === 'A') {
    T.cuts = J.ampCuts;
    T.q = hz.map((h, hi) => [0, 1, 2, 3, 4].map(b => J.allA[b * hz.length + hi].map(x => +x.toFixed(2))));
} else {
    T.z = hz.map((h, hi) => J.allB[hi].map(x => +x.toFixed(3)));
}
const lines = fs.readFileSync('index.html', 'utf8').split('\n');
let k = lines.findIndex(l => l.trim().startsWith('_RANGE_TABLE:'));
const line = '    _RANGE_TABLE: ' + JSON.stringify(T) + ',';
if (k < 0) {
    k = lines.findIndex(l => l.trim().startsWith('_PROB_TABLE:'));
    if (k < 0) { console.error('⛔ 找不到 _PROB_TABLE 那一行'); process.exit(1); }
    lines.splice(k + 1, 0, line);
} else lines[k] = line;
fs.writeFileSync('index.html', lines.join('\n'));
const back = JSON.parse(fs.readFileSync('index.html', 'utf8').split('\n').find(l => l.trim().startsWith('_RANGE_TABLE:')).trim().replace(/^_RANGE_TABLE:\s*/, '').replace(/,$/, ''));
const flat = x => JSON.stringify(x);
if (flat(back) !== flat(T)) { console.error('❌ 嵌進去的跟算出來的不一樣'); process.exit(1); }
console.log(`✅ 已嵌入 _RANGE_TABLE(方法 ${method}・天期 ${hz.join('/')}・${(line.length / 1024).toFixed(1)} KB)`);
