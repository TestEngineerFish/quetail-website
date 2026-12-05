// snap / perf / og 共用：起 astro preview（独立进程组，结束整组回收）、解析 Chrome 路径。
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

// 系统默认 Chrome 不存在且没设 CHROME 时直接报错退出，别等到 playwright 启动才炸。
export function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  const p = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(p)) {
    console.error(`找不到 Chrome：${p}；装了别的位置请设 CHROME=/path/to/chrome`);
    process.exit(1);
  }
  return p;
}

// 还在跑的预览登记表。Ctrl+C / kill 来了统一走 stopPreview 回收，
// 各 startPreview 只负责在拉起时登记、退出时销记。
const liveServers = new Set();
let signalHandlersInstalled = false;

// 一次性信号处理：stopPreview 把每个还活着的预览整组回收完，再按信号的样子退出
// （bash 惯例 128 + 信号号：SIGINT 130、SIGTERM 143）。once 有两个用意：
// 并发只进一次；回收期间再按一下 Ctrl+C 走默认行为立刻死，不拦着急的人。
function installSignalHandlers() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(sig, () => {
      void Promise.all([...liveServers].map((s) => stopPreview(s))).finally(() => process.exit(code));
    });
  }
}

// detached: 让 npx 自成进程组，后面能一次杀掉它拉起的整棵子树。
// opts 是给测试留的注入缝（换命令、缩超时、递环境变量），默认取值与线上路径完全一致。
//
// 失败路径的承诺（#16）：超时 / 提前退出 / spawn 失败，都是先把整棵进程树回收掉、
// 把超时定时器清掉，再 reject —— 调用方拿到 rejection 时现场已经是干净的，
// 不用自己再救，也不会有个没到点的定时器把事件循环多占 15 秒。
export async function startPreview(port, opts = {}) {
  const cmd = opts.cmd ?? 'npx';
  const args = opts.args ?? ['astro', 'preview', '--port', String(port)];
  const timeoutMs = opts.timeoutMs ?? 15000;
  const server = spawn(cmd, args, {
    stdio: 'pipe',
    detached: true,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
  });

  liveServers.add(server);
  server.once('exit', () => liveServers.delete(server));
  installSignalHandlers();

  // stderr 得有人读（#16 ④）：不读的话管道缓冲一满，子进程就堵在写里；
  // 顺带留一小截尾巴，失败时报错里带上，免得超时原因全靠猜。
  let errTail = '';
  server.stderr.on('data', (d) => {
    errTail = (errTail + String(d)).slice(-2000);
  });
  const tailNote = () => {
    const t = errTail.trim().slice(-400);
    return t ? `\nstderr 尾巴：${t}` : '';
  };

  await new Promise((ok, bad) => {
    let settled = false;

    // 失败收尾：清定时器、杀整组，回收落定之后才拒。
    async function fail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      await stopPreview(server);
      liveServers.delete(server);
      bad(err);
    }

    const timer = setTimeout(() => {
      void fail(new Error(`astro preview ${timeoutMs / 1000} 秒内没监听 ${port}${tailNote()}`));
    }, timeoutMs);

    server.on('error', (err) => void fail(err));
    server.on('exit', () => void fail(new Error(`astro preview 提前退出（code ${server.exitCode}）${tailNote()}`)));
    server.stdout.on('data', (d) => {
      if (settled) return;
      if (String(d).includes(String(port))) {
        settled = true;
        clearTimeout(timer);
        ok();
      }
    });
  });
  return server;
}

// 先 SIGTERM 整个进程组（组杀失败回退杀父进程），3 秒没退干净再 SIGKILL。
export async function stopPreview(server) {
  if (!server || !server.pid || server.exitCode !== null) return;
  const kill = (sig) => {
    try { process.kill(-server.pid, sig); }
    catch { try { server.kill(sig); } catch { /* 已经退了 */ } }
  };
  const exited = () => new Promise((ok) => server.once('exit', () => ok(true)));
  const within = (ms) => Promise.race([exited(), new Promise((ok) => setTimeout(() => ok(false), ms))]);
  kill('SIGTERM');
  if (!(await within(3000))) {
    kill('SIGKILL');
    await within(1000);
  }
}
