#!/usr/bin/env node
// 把 package.json 的 version 同步进 MoonBit 侧的两处版本声明。
//
// 版本单一来源是仓库根 package.json(ADR-0026 §4):`moonbit/core/version.mbt` 是
// 用户可见版本(hello 自述、自更新对比),`moonbit/moon.mod` 是模块元数据(依赖解算)。
// 发布 workflow 一条命令搞定两处,避免再写三段容易漂移的 sed / node -e。
import { readFileSync, writeFileSync } from 'node:fs';

const VERSION_MBT = new URL('../moonbit/core/version.mbt', import.meta.url);
const MOON_MOD = new URL('../moonbit/moon.mod', import.meta.url);

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const version = pkg.version;

const mbt = readFileSync(VERSION_MBT, 'utf8');
const mbtNext = mbt.replace(/pub const VERSION : String = "[^"]*"/, `pub const VERSION : String = "${version}"`);
if (mbtNext === mbt && !mbt.includes(`pub const VERSION : String = "${version}"`)) {
  console.error('moonbit/core/version.mbt 里找不到 VERSION 常量');
  process.exit(1);
}

const mod = readFileSync(MOON_MOD, 'utf8');
const modNext = mod.replace(/^version = "[^"]*"/m, `version = "${version}"`);
if (modNext === mod && !mod.includes(`version = "${version}"`)) {
  console.error('moonbit/moon.mod 里找不到 version 字段');
  process.exit(1);
}

writeFileSync(VERSION_MBT, mbtNext);
writeFileSync(MOON_MOD, modNext);
console.log(`已把 MoonBit 版本声明同步到 ${version}`);
