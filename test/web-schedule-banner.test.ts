import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');

const banner = read('../web/components/ScheduleBanner.vue');
const useFolders = read('../web/composables/useFolders.ts');

/** 取某个函数体(从签名到下一个同级 `async function` / 文件尾),用于只看这一段的实现。 */
function fnBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start, `找不到 ${signature}`).toBeGreaterThan(-1);
  const rest = source.slice(start + signature.length);
  const next = rest.search(/\n  (?:async )?function /);
  return next === -1 ? rest : rest.slice(0, next);
}

/**
 * 横幅上的放行按钮曾经只有 `:disabled="busy"`,而 `setScheduleOverride` 从不置 busy:
 * 于是点击之后既不变灰也不转圈,后端在重算暂停态、`/api/status` 又要几百毫秒,
 * 用户看到的就是「按了没反应」,只能反复点。这条不变量必须钉住:
 *  1. 每个会发请求的按钮都绑了 loading(不只是 disabled);
 *  2. 动作本身确实把 busy 置起来并在 finally 放掉(否则 loading 永远不熄);
 *  3. 请求带超时兜底(卡死时按钮要能松开,而不是转到天荒地老);
 *  4. 连点被挡住(重复放行会把到期时刻一路往后叠)。
 */
describe('web: 时段横幅的临时放行按钮(loading 反馈)', () => {
  it('发请求的按钮一律带 loading:快捷时长(v-for 一个标签)与「开始」', () => {
    const openTags = [...banner.matchAll(/<n-button[^>]*>/g)].map((m) => m[0]);
    const overrideButtons = openTags.filter((t) => t.includes('applyOverride('));
    expect(overrideButtons.length).toBe(2); // v-for 的四个时长 + 自定义分钟的「开始」
    for (const tag of overrideButtons) {
      expect(tag, `按钮缺少 :loading 绑定: ${tag.slice(0, 60)}`).toContain(':loading=');
      expect(tag).toContain('submitting');
    }
    // 「取消放行」是渐变底上的原生按钮,拿不到 naive-ui 的圈,靠自绘 spin + 文案变化给反馈
    expect(banner).toContain('class="sched-banner__spin"');
    expect(banner).toContain("'取消中'");
  });

  it('组件侧另立 pending:点哪个转哪个,且飞行中挡住连点', () => {
    expect(banner).toContain('const pending = ref<string | null>(null)');
    expect(banner).toContain('if (submitting.value) return;');
  });

  it('composable 真的置 busy 并 finally 放掉,且带超时 signal', () => {
    const body = fnBody(useFolders, 'async function setScheduleOverride(');
    expect(body).toContain('busy.value = true;');
    expect(body).toContain('busy.value = false;');
    expect(body).toContain('finally');
    expect(body).toContain('AbortSignal.timeout(');
    // 失败要回 false:横幅据此保留面板与已填分钟数
    expect(body).toContain('return ok;');
  });

  it('补帧不占用 loading:/api/status 不 await 在按钮的转圈窗口里', () => {
    const body = fnBody(useFolders, 'async function setScheduleOverride(');
    expect(body).toContain('void refreshStatus();');
    expect(body).not.toContain('await refreshStatus();');
  });
});
