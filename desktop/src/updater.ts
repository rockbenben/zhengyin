import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { UpdateState } from './bridge.js';

export type UpdateChannel = 'nsis' | 'zip';

export function updateChannelFromPackage(pkg: { zhengyinChannel?: string }): UpdateChannel {
  return pkg.zhengyinChannel === 'zip' ? 'zip' : 'nsis';
}

/** 只有打包的 Windows NSIS 才接更新器；zip 版没有可覆盖的安装根。 */
export function shouldEnableUpdater(o: {
  isPackaged: boolean;
  platform: string;
  channel: UpdateChannel;
}): boolean {
  return o.isPackaged && o.platform === 'win32' && o.channel === 'nsis';
}

export function loadAutoCheck(file: string): boolean {
  if (!existsSync(file)) return false;
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { autoCheck?: unknown }).autoCheck === true;
  } catch {
    return false;
  }
}

export function saveAutoCheck(file: string, value: boolean): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ autoCheck: value }), 'utf8');
    renameSync(tmp, file);
  } catch (e) {
    try { if (existsSync(tmp)) rmSync(tmp, { force: true }); } catch { /* 不掩盖原始错误 */ }
    throw e;
  }
}

/** 只依赖这几个成员，测试里可以用一个假对象替掉 electron-updater。 */
export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  on(event: string, cb: (...args: unknown[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(): void;
}

export interface UpdaterHooks {
  log(msg: string): void;
  balloon(title: string, content: string): void;
  showError(msg: string): void;
  setTimer(cb: () => void, ms: number): unknown;
  readAutoCheck(): boolean;
  writeAutoCheck(v: boolean): void;
  onChange(): void;
}

export type UpdaterState = UpdateState;

export interface Updater {
  state(): UpdaterState;
  versionReady(): string | null;
  checkManual(): void;
  setAutoCheck(v: boolean): void;
  scheduleAuto(): void;
  restartToInstall(): void;
  /**
   * 「用户已经明确说要装」——点过通知，或点过「重启以完成更新」。
   *
   * 跟 restartToInstall 的区别：那个只在**已经下好**时动手，这个在还没下好时
   * 记下来，等下载完成的那一刻自己装。没有它，冷启动点通知是一条死路：
   * 新进程里没有「下好的版本」这个内存状态，restartToInstall 会静默什么都不做。
   */
  installWhenReady(): void;
}

export function createUpdater(autoUpdater: AutoUpdaterLike, hooks: UpdaterHooks): Updater {
  let state: UpdaterState = 'idle';
  let ready: string | null = null;
  let timer: unknown = null;
  /** 用户已经说要装了，但版本还没下好。见 Updater.installWhenReady */
  let pendingInstall = false;

  const set = (s: UpdaterState): void => { state = s; hooks.onChange(); };

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('checking-for-update', () => set('checking'));
  autoUpdater.on('update-available', () => set('downloading'));
  autoUpdater.on('update-not-available', () => {
    // 「要装」的意图只对**这一次**下载有效。检查说没有新版就把它清掉，
    // 否则那面旗子会一直挂着，几天后随便哪个更新下好都会不问一声就重启安装。
    pendingInstall = false;
    set('idle');
  });
  autoUpdater.on('update-downloaded', (info) => {
    const v = (info as { version?: unknown } | undefined)?.version;
    ready = typeof v === 'string' ? v : null;
    hooks.log(`更新已下载：${ready ?? '版本未知'}`);
    set('ready');
    // 用户点过通知/按钮在等这个包：他已经在等重启了，别再问一遍。
    if (pendingInstall) {
      pendingInstall = false;
      autoUpdater.quitAndInstall();
      return;
    }
    // 叫醒用户：装不装由他定，但得知道有这么个更新在等着。
    // 通知不是模态的——对话框会把人正在进行的录音打断。
    hooks.balloon(ready ? `新版本 ${ready} 已经下好了` : '新版本已经下好了', '点这条通知就能装上；也可以到设置页的「桌面版」里重启安装。');
  });
  /**
   * 同一次失败会走两条路：electron-updater 在 checkForUpdates 里先 emit('error')，
   * 再把同一个错误 throw 出来（AppUpdater 的 catch 是 emit + throw）。两处都弹框，
   * 用户点一次「检查更新」就吃两个连着的模态框。
   *
   * 所以分工：**这里只管下载失败的弹框**（那条路没有 catch 接），检查失败交给
   * checkManual 的 catch —— 它分得清手动还是自动，自动检查不该弹模态框打断录音。
   */
  autoUpdater.on('error', (e) => {
    const msg = (e as Error | undefined)?.message ?? String(e);
    hooks.log(`更新出错：${msg}`);
    // An unsuccessful attempt must never authorize a later download.
    pendingInstall = false;
    if (state === 'downloading') hooks.showError(msg);
    set('error');
  });

  const clearTimer = (): void => {
    if (timer === null || timer === undefined) return;
    clearTimeout(timer as ReturnType<typeof setTimeout>);
    timer = null;
  };

  /** quiet=true 用于后台自动检查：失败只记日志，不弹模态框（会打断录音）。 */
  const checkManual = (quiet = false): void => {
    if (state === 'checking' || state === 'downloading') return;
    set('checking');
    void autoUpdater.checkForUpdates().catch((e: unknown) => {
      const msg = (e as Error | undefined)?.message ?? String(e);
      hooks.log(`检查更新失败：${msg}`);
      pendingInstall = false;
      if (!quiet) hooks.showError(msg);
      set('error');
    });
  };

  const scheduleAuto = (): void => {
    clearTimer();
    if (!hooks.readAutoCheck()) return;
    timer = hooks.setTimer(() => { timer = null; checkManual(true); }, 60_000);
  };

  return {
    state: () => state,
    versionReady: () => ready,
    checkManual,
    setAutoCheck(v) {
      hooks.writeAutoCheck(v);
      if (v) scheduleAuto();
      else clearTimer();
      hooks.onChange();
    },
    scheduleAuto,
    restartToInstall() {
      // 判据是「有没有下好的版本」，**不是状态机现在停在哪一格**。
      //
      // 状态会漂：更新下好之后用户再点一次「检查更新」，状态就被推离 'ready'
      // （检查失败 → 'error'，没有新版本 → 'idle'），而下好的版本一直都在。
      // 用状态判就会出现「按钮还摆着，点了没反应，更新再也装不上」。
      if (ready !== null) autoUpdater.quitAndInstall();
    },
    installWhenReady() {
      // 下好了就直接装；没下好就把这次「要装」记下来，下完那一刻装（见 update-downloaded）。
      // 触发一次检查是必须的：冷启动时进程里既没有 ready，也没有正在进行的检查——
      // 用户点了通知，应用刚起来，谁都不知道有个更新在等着。
      if (ready !== null) { autoUpdater.quitAndInstall(); return; }
      pendingInstall = true;
      checkManual(true);
    },
  };
}
