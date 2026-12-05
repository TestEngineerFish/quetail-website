// #16：预览启动失败 / 中断路径要回收 detached 进程组、清掉 15 秒定时器、stderr 有人读。
// 这些是对真进程树的行为测试（不查源码字串）：夹具进程模拟 npx 拉起一棵子树，
// 断言失败路径之后整棵树都不在、定时器归零、stderr 写满管道也不卡住。
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startPreview, stopPreview } from '../scripts/preview-server.mjs';

/** preview-server.mjs 的绝对路径（runner 夹具要 import 它）。 */
const HELPER_URL = pathToFileURL(fileURLToPath(new URL('../scripts/preview-server.mjs', import.meta.url))).href;

/** pid 还活着吗（0 信号只探测不发送）。 */
const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** 轮询等一个条件成立，最多 ms 毫秒。进程死亡是异步的，不能断言瞬间值。 */
async function waitFor(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return cond();
}

/** 夹具目录：每个测试一份，用完即焚。 */
function fixtureDir() {
  return mkdtempSync(join(tmpdir(), 'uw-prev-'));
}

/* 夹具（tree.mjs）：模拟 npx —— 自己再拉一个常驻子进程（模拟 astro），
   把自己和孩子的 pid 写进 $PIDFILE，然后**永远不说话**（不打印端口 → 触发超时）。
   关键点：孩子不是 detached，和父进程同一个进程组，所以杀组才能整棵带走。
   READY=1 时先打印端口再常驻（就绪路径用）。 */
const TREE_MJS = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(process.env.PIDFILE, JSON.stringify({ parent: process.pid, child: child.pid }));
if (process.env.READY) process.stdout.write('listening on ' + process.env.FAKE_PORT + '\\n');
setInterval(() => {}, 1000);
`;

/* 夹具（early-exit.mjs）：50ms 后自己退出 —— 预览「提前退出」那条路。 */
const EARLY_MJS = `setTimeout(() => process.exit(1), 50);\n`;

/* 夹具（spew.mjs）：先往 stderr 节奏化灌 200 KB 再打印端口 ——
   stderr 没人读的话管道（64 KB）写满，writeSync 撞 EAGAIN，孩子直接崩；
   父进程在读的话管道随写随空，孩子安然写到打印端口。这一进一出就是判据。 */
const SPEW_MJS = `
import { writeSync } from 'node:fs';
// 非阻塞 fd 上 writeSync 撞 EAGAIN 就歇 5ms 重试：父进程在读的话几乎立刻能写进去；
// 没人读的话管道永远是满的，孩子在这里空转到天荒地老 —— 端口永远打印不出来。
for (let i = 0; i < 200; i++) {
  for (;;) {
    try { writeSync(2, 'x'.repeat(1024)); break; } catch (e) {
      if (e.code !== 'EAGAIN') throw e;
      await new Promise((r) => setTimeout(r, 5));
    }
  }
}
process.stdout.write('listening on ' + process.env.FAKE_PORT + '\\n');
setInterval(() => {}, 1000);
`;

/* 夹具（runner.mjs）：signal 路径没法在本进程测（处理完要 process.exit），隔一层 ——
   起预览（就绪）→ 给自己发 SIGINT → 退出码与进程树留给外面的测试看。 */
const runnerMjs = (helperUrl: string, fixture: string, pidfile: string) => `
import { startPreview } from ${JSON.stringify(helperUrl)};
await startPreview(46935, {
  cmd: process.execPath,
  args: [${JSON.stringify(fixture)}],
  timeoutMs: 5000,
  env: { PIDFILE: ${JSON.stringify(pidfile)}, FAKE_PORT: '46935', READY: '1' },
});
process.kill(process.pid, 'SIGINT');
setTimeout(() => { console.error('SIGINT 处理 5 秒没走完'); process.exit(9); }, 5000);
`;

function writeFixture(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, body);
  return p;
}

function readPids(file: string): { parent: number; child: number } {
  return JSON.parse(readFileSync(file, 'utf8'));
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  vi.useRealTimers();
});

describe('startPreview 失败路径（#16）', () => {
  it('超时：reject 之前整棵进程树（含孙子进程）都被回收', async () => {
    const dir = fixtureDir();
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fixture = writeFixture(dir, 'tree.mjs', TREE_MJS);
    const pidfile = join(dir, 'pids.json');

    await expect(
      startPreview(46931, {
        cmd: process.execPath,
        args: [fixture],
        timeoutMs: 500,
        env: { PIDFILE: pidfile },
      }),
    ).rejects.toThrow(/没监听/);

    const { parent, child } = readPids(pidfile);
    expect(parent).toBeGreaterThan(0);
    expect(child).toBeGreaterThan(0);
    // 回收在 reject 之前已经发起；死亡本身是异步的，给一点落地时间
    expect(await waitFor(() => !alive(parent)), '父进程（模拟 npx 的那一个）还在').toBe(true);
    expect(await waitFor(() => !alive(child)), '孙子进程（模拟 astro 的那一个）还在 —— 组杀没生效').toBe(true);
  }, 15000);

  it('提前退出：reject，而且 15 秒定时器被清掉（不再占住事件循环）', async () => {
    const dir = fixtureDir();
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fixture = writeFixture(dir, 'early-exit.mjs', EARLY_MJS);

    vi.useFakeTimers();
    const baseline = vi.getTimerCount();
    await expect(
      startPreview(46932, { cmd: process.execPath, args: [fixture], timeoutMs: 15000 }),
    ).rejects.toThrow(/提前退出/);
    // 提前退出时进程自己已经没了，fail() 里只剩一件事要发生：clearTimeout。
    // 没清的话这里会多出一个还没走的 Timeout —— 那就是「失败后还要再等 15 秒」的来源。
    expect(vi.getTimerCount()).toBe(baseline);
  }, 15000);

  it('spawn 失败（命令不存在）：立刻 reject，15 秒定时器同样被清掉', async () => {
    vi.useFakeTimers();
    const baseline = vi.getTimerCount();
    await expect(
      startPreview(46933, { cmd: 'uw-definitely-not-a-command-16', args: [], timeoutMs: 8000 }),
    ).rejects.toThrow();
    // 进程压根没起来，没有东西可回收 —— 但 error 这条路也得清定时器，
    // 不然它照样占住事件循环直到到点。
    expect(vi.getTimerCount()).toBe(baseline);
  }, 15000);

  it('stderr 写满管道也不卡住：200 KB 之后打印端口照样能认定就绪', async () => {
    const dir = fixtureDir();
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fixture = writeFixture(dir, 'spew.mjs', SPEW_MJS);

    const server = await startPreview(46934, {
      cmd: process.execPath,
      args: [fixture],
      timeoutMs: 5000,
      env: { FAKE_PORT: '46934' },
    });
    expect(server.pid).toBeGreaterThan(0);
    await stopPreview(server);
    expect(await waitFor(() => !alive(server.pid!))).toBe(true);
  }, 15000);
});

describe('SIGINT（#16 ③）', () => {
  it('Ctrl+C：一次性处理走同一套回收，预览进程组不留', async () => {
    const dir = fixtureDir();
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fixture = writeFixture(dir, 'tree-ready.mjs', TREE_MJS);
    const pidfile = join(dir, 'pids.json');
    const runner = writeFixture(dir, 'runner.mjs', runnerMjs(HELPER_URL, fixture, pidfile));

    const out = await new Promise<{ code: number | null; stderr: string }>((done) => {
      const r = spawn(process.execPath, [runner], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      r.stderr.on('data', (d) => { stderr += String(d); });
      r.on('exit', (code) => done({ code, stderr }));
    });
    expect(out.stderr, 'runner stderr').not.toContain('SIGINT 处理 5 秒没走完');
    // bash 惯例 128+2=130：按 SIGINT 的样子退出，说明走的是一次性处理而不是默认崩退
    expect(out.code).toBe(130);

    const { parent, child } = readPids(pidfile);
    expect(await waitFor(() => !alive(parent)), 'Ctrl+C 之后预览父进程还在').toBe(true);
    expect(await waitFor(() => !alive(child)), 'Ctrl+C 之后预览孙子进程还在').toBe(true);
  }, 20000);
});
