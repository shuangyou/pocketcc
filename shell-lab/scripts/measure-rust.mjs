// Rust 宿主 M4 资源测量：跑一个完整启动周期，采样 RSS/CPU，读取 [m4] 日志并估算 5 账号余量
// 用法：node scripts/measure-rust.mjs [--run-ms 45000] [--account test1]
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--') && i + 1 < argv.length && !argv[i + 1].startsWith('--'))
    opt[argv[i]] = argv[++i];
}
const runMs = Number(opt['--run-ms'] || 45000);
const account = String(opt['--account'] || 'test1');
const exe = existsSync(join(ROOT, 'rust', 'target', 'release', 'shell-host.exe'))
  ? join(ROOT, 'rust', 'target', 'release', 'shell-host.exe')
  : join(ROOT, 'rust', 'target', 'debug', 'shell-host.exe');
const buildDir = join(ROOT, 'build');
mkdirSync(buildDir, { recursive: true });
const logPath = join(buildDir, 'm4-rust.log');
const logFd = openSync(logPath, 'w');
const startedAt = Date.now();
const child = spawn(exe, ['--account', account, '--run-ms', String(runMs)], {
  cwd: ROOT,
  stdio: ['ignore', logFd, logFd],
  windowsHide: true,
});
closeSync(logFd);
const pid = child.pid;
const samples = [];
function sample() {
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if($p){ "{0} {1}" -f $p.WorkingSet64,$p.CPU }`,
      ],
      { encoding: 'utf8', timeout: 4000 },
    ).trim();
    const [rss, cpu] = out.split(/\s+/).map(Number);
    if (Number.isFinite(rss)) {
      samples.push({
        atMs: Date.now() - startedAt,
        rssBytes: rss,
        cpuSec: Number.isFinite(cpu) ? cpu : 0,
      });
    }
  } catch (e) {}
}
const sampler = setInterval(sample, 4000);
sample();
await new Promise((ok) => child.on('exit', ok));
clearInterval(sampler);
const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
let m4 = null;
for (const line of log.split('\n')) {
  const i = line.indexOf('[m4] ');
  if (i >= 0) {
    try {
      m4 = JSON.parse(line.slice(i + 5));
    } catch (e) {}
  }
}
const rssMb = samples.map((s) => s.rssBytes / 1024 / 1024);
const maxRssMb = rssMb.length ? Math.max(...rssMb) : 0;
const avgRssMb = rssMb.length ? rssMb.reduce((a, b) => a + b, 0) / rssMb.length : 0;
const last = samples[samples.length - 1];
const first = samples[0];
const elapsedSec = last && first ? (last.atMs - first.atMs) / 1000 : 0;
const cpuSec = last && first ? last.cpuSec - first.cpuSec : 0;
const cpuPct = elapsedSec > 0 ? (cpuSec / elapsedSec) * 100 : 0;
const report = {
  exe,
  account,
  runMs,
  measuredAt: new Date().toISOString(),
  m4,
  rss: {
    samples: samples.length,
    avgMb: Number(avgRssMb.toFixed(1)),
    maxMb: Number(maxRssMb.toFixed(1)),
  },
  cpu: {
    sampleSeconds: Number(elapsedSec.toFixed(1)),
    cpuSeconds: Number(cpuSec.toFixed(2)),
    avgPctOneCore: Number(cpuPct.toFixed(1)),
  },
  estimate5: {
    rssTotalMb: Number((maxRssMb * 5).toFixed(0)),
    cpuPctOneCore: Number((cpuPct * 5).toFixed(1)),
    note: '5 account estimate by linear multiply; compare against DXP4800 N100 (4 cores / 16GB)',
  },
};
writeFileSync(join(buildDir, 'm4-rust.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
