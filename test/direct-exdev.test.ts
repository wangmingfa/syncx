import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDirectService, type DirectService, type DirectTransport } from '../src/direct.js';

const state = vi.hoisted(() => ({ forceExdevFor: '' }));

// Windows 上 daemon 数据目录在 C:、另存目标在 F: 时,rename 会以 EXDEV 失败。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const real = actual.renameSync;
  return {
    ...actual,
    renameSync: ((oldPath: Parameters<typeof real>[0], newPath: Parameters<typeof real>[1]) => {
      if (state.forceExdevFor && String(newPath).startsWith(state.forceExdevFor)) {
        const error = new Error('EXDEV: cross-device link not permitted, rename') as NodeJS.ErrnoException;
        error.code = 'EXDEV';
        error.syscall = 'rename';
        throw error;
      }
      real(oldPath, newPath);
    }) as typeof real,
  };
});

const dirs: string[] = [];
function tmp(): string {
  const p = mkdtempSync(join(tmpdir(), 'syncx-direct-exdev-'));
  dirs.push(p);
  return p;
}
afterEach(() => {
  state.forceExdevFor = '';
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function pair(a: DirectService, b: DirectService): { txA: DirectTransport; txB: DirectTransport } {
  const mk = (from: DirectService, to: DirectService, fromId: string, toId: string): DirectTransport => ({
    control: (_deviceId, message) => {
      to.handleControl({ ...message, fromDeviceId: fromId }, fromId, mk(to, from, toId, fromId));
      return true;
    },
    chunk: (_deviceId, id, seq, data) => {
      to.handleChunk({ header: { id, seq }, body: data }, fromId, mk(to, from, toId, fromId));
      return true;
    },
  });
  return { txA: mk(a, b, 'A', 'B'), txB: mk(b, a, 'B', 'A') };
}

describe('跨卷另存', () => {
  it('rename EXDEV 时退化为拷贝,文件落盘且暂存被清掉', () => {
    const a = createDirectService({ configDir: tmp() });
    const bConfig = tmp();
    const b = createDirectService({ configDir: bConfig });
    const { txA, txB } = pair(a, b);
    const source = join(tmp(), 'cross-volume.txt');
    const target = tmp();
    const data = Buffer.from('cross volume save');
    writeFileSync(source, data);
    const id = a.sendFile('B', {
      name: 'cross-volume.txt',
      sourcePath: source,
      size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
    }, txA).id;

    state.forceExdevFor = target;
    expect(b.reply(id, true, txB, undefined, target)).toBe(true);

    const item = b.snapshot().inbox[0];
    expect(item?.kind).toBe('file');
    expect(item?.path?.startsWith(target)).toBe(true);
    expect(readFileSync(item!.path!)).toEqual(data);
    expect(existsSync(join(bConfig, 'inbox', '.tmp', `in-${id}`))).toBe(false);
    expect(a.snapshot().transfers.find((t) => t.id === id)?.state).toBe('done');
    a.close();
    b.close();
  });
});
