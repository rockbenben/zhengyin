import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createUpdater, loadAutoCheck, saveAutoCheck, shouldEnableUpdater } from './updater.js';

it('自动检查默认关，写入后可读回', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'upd-')), 'update-prefs.json');
  expect(loadAutoCheck(file)).toBe(false);
  saveAutoCheck(file, true);
  expect(loadAutoCheck(file)).toBe(true);
  expect(readFileSync(file, 'utf8')).toContain('true');
});

it('只有打包的 Windows NSIS 才接更新器', () => {
  expect(shouldEnableUpdater({ isPackaged: true, platform: 'win32', channel: 'nsis' })).toBe(true);
  expect(shouldEnableUpdater({ isPackaged: false, platform: 'win32', channel: 'nsis' })).toBe(false);
  expect(shouldEnableUpdater({ isPackaged: true, platform: 'win32', channel: 'zip' })).toBe(false);
  expect(shouldEnableUpdater({ isPackaged: true, platform: 'darwin', channel: 'nsis' })).toBe(false);
});

it('下载完成后进入 ready，并能拿到版本号', () => {
  const handlers = new Map<string, (...a: unknown[]) => void>();
  const au = {
    autoDownload: false,
    autoInstallOnAppQuit: true,
    on: (event: string, cb: (...a: unknown[]) => void) => { handlers.set(event, cb); },
    checkForUpdates: vi.fn(async () => ({})),
    quitAndInstall: vi.fn(),
  };
  const u = createUpdater(au, {
    log: () => {},
    balloon: () => {},
    showError: () => {},
    setTimer: () => 0,
    readAutoCheck: () => false,
    writeAutoCheck: () => {},
    onChange: () => {},
  });
  handlers.get('update-downloaded')?.({ version: '1.1.0' });
  expect(u.state()).toBe('ready');
  expect(u.versionReady()).toBe('1.1.0');
});

/**
 * 「能装」和「看起来能装」得是同一个判据。
 *
 * 更新下好之后用户再点一次「检查更新」，状态机就被推离了 'ready'
 * （检查失败 → 'error'，没有新版本 → 'idle'），而下好的版本一直都在。
 * 这时候界面还摆着「重启以完成更新」，点了却什么都不发生——用户只剩一条死路。
 */
describe('状态漂了也还能把下好的更新装上', () => {
  function setup() {
    const handlers = new Map<string, (...a: unknown[]) => void>();
    const au = {
      autoDownload: false,
      autoInstallOnAppQuit: true,
      on: (event: string, cb: (...a: unknown[]) => void) => { handlers.set(event, cb); },
      checkForUpdates: vi.fn(async () => ({})),
      quitAndInstall: vi.fn(),
    };
    const u = createUpdater(au, {
      log: () => {},
      balloon: () => {},
      showError: () => {},
      setTimer: () => 0,
      readAutoCheck: () => false,
      writeAutoCheck: () => {},
      onChange: () => {},
    });
    return { handlers, au, u };
  }

  it('下好之后再点一次检查更新、那次失败了 → 仍然装得上', () => {
    const { handlers, au, u } = setup();
    handlers.get('update-downloaded')?.({ version: '1.1.0' });
    expect(u.state()).toBe('ready');

    // 用户又点了一次「检查更新」，这次检查报错
    u.checkManual();
    expect(u.state()).toBe('checking');
    handlers.get('error')?.(new Error('连不上'));
    expect(u.state()).toBe('error');

    u.restartToInstall();
    expect(au.quitAndInstall).toHaveBeenCalled();
  });

  it('还没下好的时候不装', () => {
    const { au, u } = setup();
    u.restartToInstall();
    expect(au.quitAndInstall).not.toHaveBeenCalled();
  });
});
/**
 * 更新失败的两条路必须**只出一条框**，而且后台自动检查不该弹模态框。
 *
 * electron-updater 的 checkForUpdates 失败时是 emit('error') 之后再把同一个错误
 * throw 出来（AppUpdater 的 catch 就是 emit + throw）。两个监听点各自弹一次，
 * 用户点一下「检查更新」就吃两个连着的模态框；自动检查是后台行为，弹出来还会
 * 打断正在进行的录音。
 */
describe('更新失败只打扰一次', () => {
  function make(opts: { autoCheck?: boolean } = {}) {
    const handlers = new Map<string, (...a: unknown[]) => void>();
    const errors: string[] = [];
    const balloons: Array<[string, string]> = [];
    const timers: Array<() => void> = [];
    const au = {
      autoDownload: false,
      autoInstallOnAppQuit: true,
      on: (event: string, cb: (...a: unknown[]) => void) => { handlers.set(event, cb); },
      checkForUpdates: vi.fn(async () => ({})),
      quitAndInstall: vi.fn(),
    };
    const u = createUpdater(au, {
      log: () => {},
      balloon: (t, c) => { balloons.push([t, c]); },
      showError: (m) => { errors.push(m); },
      setTimer: (cb) => { timers.push(cb); return timers.length; },
      readAutoCheck: () => opts.autoCheck === true,
      writeAutoCheck: () => {},
      onChange: () => {},
    });
    return { handlers, au, u, errors, balloons, timers };
  }

  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

  it('手动检查失败：emit 与 reject 是同一次失败，只弹一次', async () => {
    const { handlers, au, u, errors } = make();
    au.checkForUpdates.mockRejectedValueOnce(new Error('连不上'));
    u.checkManual();
    handlers.get('error')?.(new Error('连不上'));
    await flush();
    expect(errors, '同一次失败弹了两次框').toHaveLength(1);
    expect(errors[0]).toBe('连不上');
  });

  it('后台自动检查失败：只记日志，不弹模态框', async () => {
    const { au, u, errors, timers } = make({ autoCheck: true });
    au.checkForUpdates.mockRejectedValueOnce(new Error('断网了'));
    u.scheduleAuto();
    expect(timers).toHaveLength(1);
    timers[0]();
    await flush();
    expect(errors, '自动检查失败弹了模态框，会打断录音').toHaveLength(0);
    expect(u.state()).toBe('error');
  });

  it('下载失败仍然要说出来（那条路没有 catch 接）', () => {
    const { handlers, errors } = make();
    handlers.get('update-available')?.();
    handlers.get('error')?.(new Error('下载中断'));
    expect(errors).toHaveLength(1);
  });
});

/**
 * 冷启动点通知：应用是被通知叫起来的，新进程里既没有「已下好」这个内存状态，
 * 也没有正在进行的检查。旧实现直接调 restartToInstall，ready 为 null 就静默
 * 什么都不做——用户点了通知，应用起来了，更新一直没装上。
 */
describe('点过通知就一定装上', () => {
  function make() {
    const handlers = new Map<string, (...a: unknown[]) => void>();
    const balloons: unknown[] = [];
    const au = {
      autoDownload: false,
      autoInstallOnAppQuit: true,
      on: (event: string, cb: (...a: unknown[]) => void) => { handlers.set(event, cb); },
      checkForUpdates: vi.fn(async () => ({})),
      quitAndInstall: vi.fn(),
    };
    const u = createUpdater(au, {
      log: () => {}, balloon: () => { balloons.push(1); }, showError: () => {},
      setTimer: () => 0, readAutoCheck: () => false, writeAutoCheck: () => {}, onChange: () => {},
    });
    return { handlers, au, u, balloons };
  }

  it('还没下好：先记下来并去看一眼，下好那一刻自动装、不再问一遍', () => {
    const { handlers, au, u, balloons } = make();
    u.installWhenReady();
    expect(au.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(au.quitAndInstall).not.toHaveBeenCalled();

    handlers.get('update-downloaded')?.({ version: '1.2.0' });
    expect(au.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(balloons, '用户已经在等了，不该再弹一条通知问他要不要装').toHaveLength(0);
  });

  it('已经下好：立刻装', () => {
    const { handlers, au, u } = make();
    handlers.get('update-downloaded')?.({ version: '1.2.0' });
    u.installWhenReady();
    expect(au.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('检查说没有新版：那次「要装」的意图作废，以后的新版本不许偷偷装', () => {
    const { handlers, au, u } = make();
    u.installWhenReady();
    handlers.get('update-not-available')?.();
    // 隔了很久，另一个版本下好了——不该自动重启
    handlers.get('update-downloaded')?.({ version: '1.3.0' });
    expect(au.quitAndInstall).not.toHaveBeenCalled();
    expect(u.versionReady()).toBe('1.3.0');
  });

  it('a failed download cancels the install intent before a later update', () => {
    const { handlers, au, u, balloons } = make();
    u.installWhenReady();
    handlers.get('update-available')?.();
    handlers.get('error')?.(new Error('download interrupted'));
    u.checkManual();
    handlers.get('update-available')?.();
    handlers.get('update-downloaded')?.({ version: '1.3.0' });
    expect(au.quitAndInstall).not.toHaveBeenCalled();
    expect(balloons).toHaveLength(1);
    expect(u.versionReady()).toBe('1.3.0');
  });

  it('a rejected check cancels the install intent before retrying', async () => {
    const { handlers, au, u, balloons } = make();
    au.checkForUpdates.mockRejectedValueOnce(new Error('offline'));
    u.installWhenReady();
    await Promise.resolve();
    await Promise.resolve();
    u.checkManual();
    handlers.get('update-available')?.();
    handlers.get('update-downloaded')?.({ version: '1.3.0' });
    expect(au.quitAndInstall).not.toHaveBeenCalled();
    expect(balloons).toHaveLength(1);
  });
});
