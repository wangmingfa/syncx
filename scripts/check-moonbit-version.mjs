#!/usr/bin/env node
// 校验 MoonBit 侧两处版本声明与 package.json 一致。
// 版本漂移会让 GitHub Release 资产名与运行时报告的版本对不上,自更新比较随之失效(ADR-0026 §4)。
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const sources = [
  {
    label: 'moonbit/core/version.mbt',
    text: readFileSync(new URL('../moonbit/core/version.mbt', import.meta.url), 'utf8'),
    pattern: /pub const VERSION : String = "([^"]+)"/,
    what: 'VERSION 常量',
  },
  {
    label: 'moonbit/moon.mod',
    text: readFileSync(new URL('../moonbit/moon.mod', import.meta.url), 'utf8'),
    pattern: /^version = "([^"]+)"/m,
    what: 'version 字段',
  },
];

const drift = [];
for (const s of sources) {
  const found = s.text.match(s.pattern)?.[1];
  if (!found) {
    console.error(`${s.label} 里找不到 ${s.what}`);
    process.exit(1);
  }
  if (found !== pkg.version) drift.push([s.label, found]);
}

if (drift.length > 0) {
  for (const [label, v] of drift) console.error(`版本漂移: package.json=${pkg.version}, ${label}=${v}`);
  console.error('修法:npm run sync:versions');
  process.exit(1);
}
console.log(`MoonBit 版本声明与 package.json 一致 (${pkg.version})`);
