import { serve } from '@hono/node-server';
import { exec } from 'node:child_process';
import type { Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import dayjs from 'dayjs';
import 'dotenv/config';
import { resolveRuntime } from './runtime.js';
import { createApp } from './app.js';
import { getEntry, pruneOrphanAttempts } from './db.js';
import { NoteStore } from './notes.js';
import { fetchMwAudio, verifyMwKey } from './audio/mw.js';
import { recognizePhonemes } from './audio/phonemeAsr.js';
import { AsrManager } from './audio/asrManager.js';
import { probeUv } from './audio/asrCommand.js';
import { synthesizeTts } from './audio/tts.js';
import { UserManager, type UserSession } from './users.js';
import { readEnvFile, readEnvValue } from './envfile.js';
import { syncProfile } from './profile.js';
import { reanalyzeEntries } from './reanalyze.js';
import { reconcileAttempts } from './reconcile.js';
import { acquireDataLock, DataLockBusyError } from './lock.js';
import { registerStopControl } from './stopControl.js';
import { missingFromTable, missingHowTo } from './analysis/articulation.js';
import { CSP } from './csp.js';
import { AgentRunner } from './ai/agent.js';

// 两个根：只读资源（模板、前端产物、随附笔记）与可写数据（data/、.env、本机笔记）。
// 浏览器模式下两者都是仓库根，行为与以前一致；桌面版分别指向 resources 与 userData。
const runtime = resolveRuntime();
const { appRoot, dataDir } = runtime;
mkdirSync(join(dataDir, 'audio'), { recursive: true });

// 同一个数据目录只允许一个正音进程。最现实的场景：桌面版指到了仓库文件夹，
// 而 `npm start` 还开着。明确拒绝比让两边一起写 review-state / 档案 / SQLite 安全。
let lock: ReturnType<typeof acquireDataLock>;
try {
  lock = acquireDataLock(dataDir);
} catch (e) {
  if (e instanceof DataLockBusyError) {
    console.error(e.message);
    process.exit(1);
  }
  throw e;
}

// 发音部位表漏了音素的话，界面上那个音的部位尺会静静地不画——不报错、不崩，只是空着。
// 跟 notes.ts 的 validateTriggers 一样，把这种无声失效在启动时喊出来。
const missingArticulation = missingFromTable();
if (missingArticulation.length > 0) {
  console.warn(`[articulation] 这些音素还没进发音部位表，界面上它们的部位尺画不出来：${missingArticulation.join(' ')}`);
}
const missingHow = missingHowTo();
if (missingHow.length > 0) {
  console.warn(`[articulation] 这些音素还没写"怎么发"，发错时界面给不出指导：${missingHow.join(' ')}`);
}

mkdirSync(runtime.localNotes, { recursive: true });
const noteStore = new NoteStore([
  { dir: runtime.shippedNotes, source: 'shipped' },
  ...(runtime.legacyNotes ? [{ dir: runtime.legacyNotes, source: 'legacy' as const }] : []),
  { dir: runtime.localNotes, source: 'local' },
]);
noteStore.load();

// 领域仪式：每打开一个用户的库都要跑一遍（启动、切换都算）。
// 它们描述的是「这个用户的数据如何对齐当前代码的理解」，所以跟着会话走，不跟着进程走
// ——以前这些是启动时跑一次的顶层代码，现在挂到 UserManager 的 onOpen，切换用户时原样重跑一遍。
function openRituals(s: UserSession): void {
  // 词条的推导结果是入库那一刻算好存下的，分析器加了新规则不会回溯——
  // 实测 judge /dʒʌdʒ/ 该有 final-voiced 却没有，因为它是那个标签出现之前入库的。
  // 这里按当前规则重算一遍（只碰"每个词都在词典里"的，理由见 reanalyze.ts）。
  const re = reanalyzeEntries(s.db);
  if (re.refreshed.length > 0) {
    console.log(`[entries] 按当前的分析规则更新了 ${re.refreshed.length} 个词条的音素标签`
      + `（共 ${re.checked} 个）：${re.refreshed.slice(0, 8).join('、')}${re.refreshed.length > 8 ? '…' : ''}`);
  }

  // 旧版本删词条时没有删练习流水，留下的孤儿记录会一直挂在首页/统计里，
  // 而词条已经不在，用户没有任何按钮能清。先补这笔账，再做下面的归属重算。
  const pruned = pruneOrphanAttempts(s.db);
  if (pruned > 0) {
    console.warn(`[attempts] 清掉 ${pruned} 次没有对应词条的录音记录（旧版本删词条时留下的）`);
  }

  // 笔记归属（attempt_note）是**派生**的：错误行 + 这次念的词 + 当前的 notes/ 就能算出来。
  // 它决定界面上那个「录音里反复出现」，而匹配规则改过好几轮——不对账的话，
  // 界面上说的是按老规矩算的。判据只有一处（judge.ts 的 explainersFor）。
  const rec = reconcileAttempts(s.db, noteStore.all());
  if (rec.changed.length > 0) {
    const sample = rec.changed.slice(0, 3).map((c) =>
      `${c.target}${c.added.length ? ` +${c.added.join(' ')}` : ''}${c.removed.length ? ` -${c.removed.join(' ')}` : ''}`);
    console.log(`[attempts] 按当前的匹配规则重算了 ${rec.changed.length} 次录音的笔记归属`
      + `（共 ${rec.checked} 次）：${sample.join('，')}${rec.changed.length > 3 ? ' …' : ''}`);
  }
  if (rec.skipped > 0) {
    console.warn(`[attempts] ${rec.skipped} 次录音的词现在词典里查不到了，归属没敢动`);
  }

  // 孤儿复习卡：指向一个已经不存在的词条。它每天都会出现在复习页、每天被跳过，
  // 而 advance() 只从本地队列去掉它、不动文件——于是永远卡在那儿，用户没有任何手段清掉。
  // 来源：手工改过 review-state.json（那个文件本来就是给人看、给人改的，见 review.ts）。
  const orphans = s.review.dueAll().filter((text) => !getEntry(s.db, text));
  for (const text of orphans) s.review.removeCard(text);
  if (orphans.length > 0) {
    console.warn(`[review] 清掉 ${orphans.length} 张指向不存在词条的复习卡：${orphans.join(' ')}`);
  }

  // 档案统计跟这个用户的库对一次账——理由见下面 refreshProfile 的注释，
  // 这里是「刚打开/切换到这个用户」这一次触发。
  try {
    syncProfile(s.profileFile, s.db, noteStore, new Date().toISOString());
  } catch (e) {
    console.warn(`[profile] 同步发音档案失败（打开用户）：${(e as Error).message}`);
  }
}

// 铺文件（新用户的档案缺了从模板铺）、决定当前是谁、打开对应的 db/review 句柄，
// 都在这个构造函数里做完；上面的 openRituals 就是它每次「打开一个用户」都会回调的那一下。
const um = new UserManager({
  root: runtime.appRoot,
  dataDir,
  templateFile: join(runtime.shippedRoot, '发音档案.template.md'),
  onOpen: openRituals,
});
console.log(`[users] 当前用户：${um.current().name}`);

// 代理一次只能跑一个；它读的档案和库跟着当前用户走，所以用 getter 而不是快照。
const agent = new AgentRunner({
  appRoot: runtime.appRoot,
  dataDir: runtime.dataDir,
  localNotes: runtime.localNotes,
  shippedNotes: runtime.shippedNotes,
  workflowsDir: runtime.workflowsDir,
  noteStore,
  get db() { return um.current().db; },
  get profileFile() { return um.current().profileFile; },
  userName: () => um.current().name,
  now: () => new Date().toISOString(),
});

const envText = readEnvFile(runtime.envFile);
const modelSource = readEnvValue(envText, 'MODEL_SOURCE');
const hfEndpoint = readEnvValue(envText, 'HF_ENDPOINT');
const asr = new AsrManager({
  projectDir: runtime.asrProjectDir,
  uvPath: runtime.uvPath,
  dataDir: runtime.dataDir,
  explicitPort: runtime.asrPort,
  autostart: runtime.asrAutostart,
  baseEnv: {
    ...process.env,
    ...(modelSource ? { MODEL_SOURCE: modelSource } : {}),
    ...(hfEndpoint ? { HF_ENDPOINT: hfEndpoint } : {}),
  },
  probeUv: (signal) => probeUv(runtime.uvPath, { signal }),
});

const stop = () => process.exit(0);
process.on('exit', () => { asr.stop(); lock.release(); });
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('SIGHUP', stop);
if (runtime.desktop && process.connected) {
  process.on('message', (message) => { if (message === 'shutdown') stop(); });
  process.once('disconnect', stop);
}

/**
 * 把评测统计同步进发音档案。
 *
 * 只在评测成功后同步一次的话，两种情况档案会停在旧数据：写完一篇笔记、
 * 手工改过数据库的时候。而这份档案正是下次对话时 AI 会读的东西，
 * 停在旧数据等于喂它过期信息。
 * 所以：笔记一变就同步 + 每次评测后同步（启动/切换那次已经在 openRituals 里做过了）。
 * 失败只警告不中断。
 */
function refreshProfile(reason: string): void {
  try {
    syncProfile(um.current().profileFile, um.current().db, noteStore, new Date().toISOString());
  } catch (e) {
    console.warn(`[profile] 同步发音档案失败（${reason}）：${(e as Error).message}`);
  }
}
noteStore.watch(() => {
  reconcileAttempts(um.current().db, noteStore.all());
  refreshProfile('笔记有变动');
});

const app = createApp({
  // 这三样跟着当前用户走。getter 而不是快照——切换用户后 app.ts 里
  // 每一处 deps.db 读到的自动就是新用户的库，一行调用方都不用改。
  get db() { return um.current().db; },
  get review() { return um.current().review; },
  get profileFile() { return um.current().profileFile; },
  users: {
    current: () => um.current().name,
    list: () => um.list(),
    switchTo: (name: string) => um.switchTo(name),
    create: (name: string) => um.create(name),
  },
  runtime: {
    desktop: runtime.desktop,
    version: runtime.version,
    appRoot: runtime.appRoot,
    userNotes: runtime.localNotes,
  },
  noteStore,
  localNotes: runtime.localNotes,
  dataDir: runtime.dataDir,
  workflowsDir: runtime.workflowsDir,
  agent,
  audioDir: join(dataDir, 'audio'),
  // dotenv 只会读 cwd 的 .env；桌面版的 .env 在 appRoot 下，所以这里按解析出的
  // envFile 再兜一次，避免"明明配了却说没配"。
  mwKey: process.env.MW_API_KEY || readEnvValue(envText, 'MW_API_KEY') || undefined,
  fetchMw: fetchMwAudio,
  synthTts: synthesizeTts,
  now: () => new Date().toISOString(),
  today: () => dayjs().format('YYYY-MM-DD'),
  modelsDir: join(dataDir, 'models'),
  envFile: runtime.envFile,
  root: runtime.shippedRoot,
  verifyMw: verifyMwKey,
  recognizePhonemes,
  asr: {
    status: () => asr.status(),
    restart: () => asr.restart(),
  },
});

// 生产单进程托管：npm run build 产出 web/dist 后，同一个进程既提供 /api/* 又直接
// 托管前端静态文件，SPA 路由（/word/:text、/review 等）刷新或直接输入网址也要能打开，
// 不能 404——所以未命中静态文件时 fallback 回 index.html，由前端路由器接管。
// 开发模式（npm run dev）不产出 web/dist（前端走 vite 自己的 5173），这段整体跳过，
// 不影响 /api/* 正常工作。
// /api/* 的路由已经在 createApp() 里注册在前面，命中的请求在到达这里之前就已经
// 结束（不会 next() 下来）；只有真正未知的路径才会落到下面这段。未知的 /api/* 显式
// 返回 JSON 404，避免被 SPA fallback 误吞成 index.html。
const webDist = runtime.webDist;
if (existsSync(webDist)) {
  // SPA 外壳绝不能被缓存。它里面写死了带哈希的资源文件名；浏览器一旦缓存了旧的一份，
  // 重新构建之后拿到的仍是旧 HTML → 指向旧资源 → 新页面永远看不到（新增的「设置」入口
  // 就是这么消失的）。资源本身带内容哈希，缓存多久都无所谓，坏就坏在这张外壳上。
  const shell = (c: Context) =>
    c.html(readFileSync(join(webDist, 'index.html'), 'utf8'), 200, {
      'Cache-Control': 'no-store, must-revalidate',
      'Content-Security-Policy': CSP,
    });

  // `/` 必须抢在 serveStatic 前面：静态中间件会把目录请求直接映射到 index.html 并原样
  // 返回，那条路径上加不了响应头——于是最常用的入口恰恰是唯一还会被缓存的那个。
  //
  // `/index.html` 同理，而且更容易被漏掉：它是**同一个**外壳，只是走了文件名这条路
  // （书签、笔记里写死的相对链接、输入地址栏都会到这里）。serveStatic 会把它原样返回，
  // 于是同一份 HTML 有两条响应头完全不同的路径：一条有 CSP 且不缓存，一条两样都没有。
  // 那不只是缓存问题——没带 CSP 的那一份，整个应用页面的防线是敞开的。
  app.get('/', shell);
  app.get('/index.html', shell);
  app.use('/*', serveStatic({ root: webDist }));
  app.get('*', (c) => {
    // /api/* 的路由已在 createApp() 里注册在前面，命中的请求到不了这儿；只有真正未知的
    // /api/* 会落下来，显式回 JSON 404，避免被 SPA fallback 误吞成 index.html。
    if (c.req.path.startsWith('/api/')) return c.json({ error: 'not found' }, 404);
    return shell(c);
  });
}

/**
 * 端口。
 *
 * 选 30031 是因为 3000 上下太热闹（Node 默认 3000、Vite 5173、脚手架 3001/8080）。
 * 挑端口的约束：别落进 Windows 临时端口范围（49152 起）、别落进浏览器的
 * ERR_UNSAFE_PORT 黑名单、30000–49151 这段基本没人用。边车不写死：服务启动时挑空闲
 * 端口（`ASR_PORT` 可固定；`npm run asr` 单跑默认 30032）。
 *
 * 换端口在 `.env` 里写 `PORT=30041`。**不要教人写 `PORT=30041 npm start`**——
 * 那是 POSIX shell 语法，Windows 的 cmd 和 PowerShell 都跑不通，
 * 而这个提示唯一会出现的场合正好就是 Windows。
 *
 * 端口被占最常见的占用者是上次没关掉的同一个应用，那时正确的反应不是换端口，
 * 是告诉你"已经在跑了"。
 */
const port = runtime.port;
const url = `http://localhost:${port}`;

/** 占着这个端口的是不是本应用自己 */
async function alreadyOurs(): Promise<boolean> {
  try {
    const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok && ((await r.json()) as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}

// serve() 是**异步** listen，EADDRINUSE 以 'error' 事件到达、不会同步抛出——
// 包 try/catch 抓不到它，进程会以未捕获异常收场（这段会话里就这么崩过一次）。
// 必须挂在返回的 server 上。
const server = serve({ fetch: app.fetch, port, hostname: runtime.host }, () => {
  if (!runtime.desktop) {
    try {
      process.on('exit', registerStopControl(stop));
    } catch (error) {
      console.warn(`[stop] 无法登记服务，请用启动窗口停止：${(error as Error).message}`);
    }
  }
  console.log(`正音 ${url}`);
  // 服务真在听之后再起边车：端口被别的程序占着时不该白起一个 Python。
  if (runtime.asrAutostart) void asr.start();
  // ── 「怎么停」必须在这儿说，不能交给启动脚本 ──
  //
  // 写在启动脚本里要维护三份，还盖不住 `npm start` 之外的用法。而且原来那句只在
  // 启动.cmd 的**已构建过**分支里，第一次启动的人根本看不到——那正是唯一需要
  // 被告知的一次；macOS / Linux 两个分支都没有。
  // 挪到这里一处解决三个平台、两个分支，时机正好是服务真起来那一刻。
  // 顺带给 Ctrl+C：自己开终端跑的人不会去"关窗口"。
  //
  // **先说这个窗口是什么，再说怎么停。** 原来只有后半句——而双击进来的人
  // 面对的是一个自己冒出来、看不懂、又不敢动的黑窗口，"要停下来"回答的是他
  // 还没问到的那一步。同类工具的惯例是在顶上挂一句「不要关闭此窗口」，
  // 这里不能照抄：关掉窗口**正是**这个应用给的停止方式（停止.cmd、设置页都这么说），
  // 写"不要关"会跟它们打架。所以说清代价，让他自己选什么时候关。
  console.log('这个窗口开着，网页才能用；用完关掉它就是停止，也可以按 Ctrl+C');
  // 自动开浏览器，省掉手敲网址这一步。已经开着的话浏览器只会把那个标签页拉到前面，
  // 不会重复开，所以不用去猜有没有开过。NO_OPEN=1 可以关掉。
  if (!process.env.NO_OPEN) {
    const cmd = process.platform === 'win32' ? 'start ""' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    exec(`${cmd} ${url}`, () => {});      // 开不起来无所谓，网址已经打印出来了
  }
});

server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code !== 'EADDRINUSE') throw e;
  // 最常见的占用者就是上一次没关掉的同一个应用。那种情况下正确的反应不是换端口，
  // 是告诉你"已经在跑了，直接打开就行"——而不是甩一段 EADDRINUSE 栈追踪。
  void alreadyOurs().then((ours) => {
    console.log(ours
      ? `正音已经在 ${url} 上跑着了，直接打开就行——这次不用再起一遍。`
      // 「在 .env 里加一行」对没见过这个文件的人是半句话：它多半还不存在，
      // 而且他不知道该去哪儿建。旁边就有 .env.example，指过去比让他凭空造一个强。
      : `端口 ${port} 被别的程序占着。\n`
      + `在正音这个文件夹里建一个名叫 .env 的文本文件（旁边的 .env.example 就是样板，`
      + `复制一份改名也行），写一行 PORT=30041，再启动一次。`);
    process.exit(ours ? 0 : 1);
  });
});
