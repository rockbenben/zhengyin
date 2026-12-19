import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import type { AsrStatusInfo, EntryDetail, EntryDetailNote } from '../types';

const stub = vi.hoisted(() => ({
  offline: false,
  // null = 库里没有这个词；放一条 entry 进来就是"查到了"的整页
  entry: null as EntryDetail | null,
  // 边车健康：默认没就绪（状态条该出现，且**整页只出现一份**）
  health: { ok: false, uv: true } as { ok: boolean; uv?: boolean },
  asr: null as AsrStatusInfo | null,
  // undefined = 服务端没给这个字段（旧服务）；true/false = 404 体里的 inDictionary
  inDictionary: undefined as boolean | undefined,
  http500: false,
}));
beforeEach(() => { stub.asr = null; });

vi.mock('../api', () => ({
  api: {
    getEntry: () => {
      if (stub.entry) return Promise.resolve(stub.entry);
      if (stub.offline) return Promise.reject(new Error('连不上'));
      if (stub.http500) return Promise.reject(new Error('API 500'));
      const err = new Error('API 404') as Error & { notFound?: { inDictionary?: boolean } };
      // 真实 api.getEntry 对 404 总带 notFound（inDictionary 可能缺失=旧服务）
      err.notFound = { inDictionary: stub.inDictionary };
      return Promise.reject(err);
    },
    pronounceHealth: () => Promise.resolve(stub.health),
    asrStatus: () => Promise.resolve(stub.asr ?? {
      state: 'ready' as const, port: 30032, uvFound: true, startedAt: 1, error: null, log: [],
    }),
    asrRestart: () => Promise.resolve(stub.asr ?? {
      state: 'ready' as const, port: 30032, uvFound: true, startedAt: 1, error: null, log: [],
    }),
    getMwKey: () => Promise.resolve({ configured: true, masked: '••••1234' }),
    confusions: () => Promise.resolve({ contrasts: [] }),
    articulation: () => Promise.resolve({ places: [], manners: {}, phones: [] }),
    pronounce: () => Promise.reject(new Error('本测试不评测')),
    asr: () => Promise.reject(new Error('本测试不转写')),
    star: () => Promise.resolve({ starred: false, card: null }),
    // 词条页底部挂着 AiCoach，它挂载时问一次状态。这里给「没配」——
    // 这些用例关心的是页面别的内容，不该顺手发一个真请求。
    aiStatus: () => Promise.resolve({
      configured: false, consent: false, mode: 'api' as const, provider: null, reason: '还没选接口',
    }),
  },
  // 桩必须把 isOffline 也给出来：页面靠它区分"连不上服务"和"库里没有这个词"，
  // 漏了的话 catch 里自己抛异常，错误状态根本设不上——这一条就是这么红的。
  isOffline: () => stub.offline,
}));
vi.mock('../lib/asr', () => ({
  checkModelAvailability: () => Promise.resolve('missing'),
  contrastAll: () => Promise.resolve([]),
  resetModel: () => {},
}));
// Recorder 要 getUserMedia/MediaRecorder，这里只关心它把「评测出了结果」转告页面，
// 所以换成一个能手动触发的按钮。
vi.mock('../components/Recorder', () => ({
  default: ({ onResult }: { onResult?: (r: unknown) => void }) => (
    <button type="button" onClick={() => onResult?.({})}>fake-record</button>
  ),
}));

const { default: WordPage } = await import('./WordPage');

const word = (t: string) => ({
  word: t, found: true, arpabet: [], ipa: '', tags: [],
  phoneIpa: [], phoneTags: [], syllables: [], syllableStress: [],
});
const TWO_WORDS: EntryDetail = {
  text: 'dopamine detox', createdAt: '',
  words: [word('dopamine'), word('detox')] as EntryDetail['words'],
  audio: [], notes: [], review: null, phraseAudio: null,
} as EntryDetail;

/**
 * 词条页的空状态——库里没有这个词的时候。
 *
 * 原来只写「去问 AI，讲解后会自动出现在这里」。那句话在这个功能刚做出来时
 * 是实情，**后来就不是了**：首页那个输入框按「查这个词」就能建，音标、真人录音、
 * 音素条、评测全自动配好。把唯一的出路指向另一个软件，等于让人干等。
 *
 * 这一节守两件事：
 *   一、空状态给的是**他自己就能做**的那一步，而且给得出可点的入口
 *   二、词条和讲解要分开说——词条他自己建，讲解才需要 AI 写
 */
async function draw() {
  stub.offline = false;
  stub.entry = null;
  stub.inDictionary = undefined;
  stub.http500 = false;
  const { container } = render(
    <MemoryRouter initialEntries={['/word/coffee']}>
      <Routes><Route path="/word/:text" element={<WordPage />} /></Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(container.textContent).toContain('这个词'));
  return container;
}

describe('库里没有这个词时', () => {
  it('说明文字本身就要讲清他能自己建，不能全靠那个按钮', async () => {
    // 断言得**避开按钮**：整页 textContent 里有「查这个词」，可那四个字是按钮上的。
    // 拿整页断言的话，把说明换成「等着吧。」照样绿——变异测试里它真的活下来过。
    const sub = (await draw()).querySelector('.result-body')?.textContent ?? '';
    expect(sub, '说明文字没讲他能自己建').toMatch(/查这个词|自己建/);
    expect(sub, '没说建完能得到什么').toMatch(/音标|录音|评测/);
  });

  it('那一步要有可点的入口，不能只是一句话', async () => {
    const c = await draw();
    const home = [...c.querySelectorAll('a')].find((a) => a.getAttribute('href') === '/');
    expect(home, '没有回首页的入口').toBeDefined();
  });

  it('入口上的字跟首页那个按钮一字不差——同一个动作不能有两个名字', async () => {
    // 首页那个按钮写的是「查这个词」（HomePage 的 enterButton）
    const c = await draw();
    const home = [...c.querySelectorAll('a')].find((a) => a.getAttribute('href') === '/');
    expect(home!.textContent).toContain('查这个词');
  });

  it('讲解那一半还是要说清楚归 AI 写——两件事别混成一件', async () => {
    const text = (await draw()).textContent ?? '';
    expect(text).toMatch(/AI/);
  });
});

/**
 * 「连不上服务」必须是**另一屏**。
 *
 * 原来所有失败都走同一个空状态，于是把服务关掉之后，每个词条页都说
 * 「库里还没有这个词」，还请你回首页去建——而首页同样连不上。
 * 一个本地工具最常见的故障（启动的那个窗口被关掉了），界面给的是一条走不通的路。
 */
describe('连不上服务时', () => {
  async function drawOffline() {
    stub.offline = true;
    stub.entry = null;
    stub.http500 = false;
    const { container } = render(
      <MemoryRouter initialEntries={['/word/coffee']}>
        <Routes><Route path="/word/:text" element={<WordPage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.textContent).toMatch(/连不上|服务/));
    return container;
  }

  it('说的是连不上，不是"库里没有这个词"', async () => {
    const text = (await drawOffline()).textContent ?? '';
    expect(text, '把"连不上"说成了"库里没有"').not.toContain('库里还没有');
    expect(text).toMatch(/连不上/);
  });

  it('给的是真能走通的一步——去把服务起起来', async () => {
    const text = (await drawOffline()).textContent ?? '';
    expect(text, '没说怎么把服务起回来').toMatch(/启动/);
    // 不许说"稍后重试"：等多久服务都不会自己起来
    expect(text).not.toMatch(/稍后重试/);
  });

  it('不要把人往首页赶——那儿同样连不上', async () => {
    const c = await drawOffline();
    const home = [...c.querySelectorAll('a')].find((a) => a.getAttribute('href') === '/');
    expect(home, '连不上的时候还给了一个走不通的首页入口').toBeUndefined();
  });
});

/**
 * 识别服务的状态条是**这台机器的状态**，不是每个音节的状态。
 *
 * 原来它长在 Recorder 里，而词条页逐音节各摆一个 Recorder——两个音节的短语
 * 就把同样的三行字整份读两遍（90 秒后的升级态同样 ×2）。现在归 AsrStatus，
 * 页面挂一次。这条钉的是相等关系「整页份数 === 1」，不是某个具体文案。
 */
describe('两音节短语页上，识别服务状态条恰好一份', () => {
  it('「正在加载模型」整页只出现一次', async () => {
    stub.offline = false;
    stub.entry = TWO_WORDS;
    stub.health = { ok: false, uv: true };
    stub.asr = { state: 'starting', stage: 'model', stalled: false, port: 30032, uvFound: true, startedAt: 0, error: null, log: [] };
    const { unmount } = render(
      <MemoryRouter initialEntries={['/word/dopamine%20detox']}>
        <Routes><Route path="/word/:text" element={<WordPage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(document.body.textContent).toContain('正在加载模型'));
    const count = (document.body.textContent?.match(/正在加载模型/g) ?? []).length;
    unmount();
    expect(count, `状态条重复了 ${count} 份`).toBe(1);
  });
});

/**
 * 词典里没有的词，不许许"回首页就能建"的诺（打磨稿 batch1 的 T-8）。
 *
 * 原来缺词页一律说「回首页按『查这个词』就能建，音标、真人录音…都会自动配好」，
 * 而 zzz 这类词真回首页按了，得到的是「词典里没有…让 AI 帮你录」。
 * 服务端此刻就知道词在不在词典（404 体现在带 inDictionary），这一屏按它分叉。
 */
describe('库里没有、而词典里也没有的词', () => {
  async function drawNoDict() {
    stub.offline = false;
    stub.entry = null;
    stub.inDictionary = false;
    const { container } = render(
      <MemoryRouter initialEntries={['/word/anthropic']}>
        <Routes><Route path="/word/:text" element={<WordPage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.textContent).toContain('这个词'));
    return container;
  }

  it('不出现「就能建」，说的是让 AI 手工录', async () => {
    const sub = (await drawNoDict()).querySelector('.result-body')?.textContent ?? '';
    expect(sub).toContain('不在词典里');
    expect(sub, '对词典没有的词许了空诺').not.toMatch(/就能建/);
    expect(sub, '没给能走通的那一步').toMatch(/AI/);
  });

  it('服务端没给字段（旧服务）→ 退回原来的说法，不猜', async () => {
    stub.offline = false;
    stub.entry = null;
    stub.inDictionary = undefined;
    const { container } = render(
      <MemoryRouter initialEntries={['/word/coffee']}>
        <Routes><Route path="/word/:text" element={<WordPage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.textContent).toContain('就能建'));
  });
});

/**
 * 刚在这个词上错过，页面得立刻改口。
 *
 * 评测结果回来时，服务端已经把这处错记成「你在这个词上错过 l→n」，
 * 而页面手里的 notes 还是进来时那份。不重拉的话，同一屏里上面写着
 * 「l 发成了 n」，下面那行折叠却说「你还没在这个词上错过」——用户会怀疑
 * 这次判定到底算没算数。
 */
describe('评测出了结果，页面要跟着服务端刷新', () => {
  const OLD: EntryDetailNote = {
    id: 'l-vs-n', title: 'l / n 不分（边音 vs 鼻音）', severity: 'info',
    matched: ['phoneme:l'], markdown: '', relevant: false, becauseOf: [],
  };
  const NEW: EntryDetailNote = {
    ...OLD, severity: 'watch', relevant: true, becauseOf: ['l→n'],
  };
  const light = (notes: EntryDetailNote[]): EntryDetail => ({
    text: 'light', createdAt: '', words: [word('light')] as EntryDetail['words'],
    audio: [], notes, review: null, phraseAudio: null,
  } as EntryDetail);

  it('录完那一刻，「你还没在这个词上错过」不能还挂着', async () => {
    stub.offline = false;
    stub.http500 = false;
    stub.entry = light([OLD]);
    const { container } = render(
      <MemoryRouter initialEntries={['/word/light']}>
        <Routes><Route path="/word/:text" element={<WordPage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.textContent).toContain('你还没在这个词上错过'));

    // 录音组件报出结果；服务端那边这个词从此有了「l→n」的证据
    stub.entry = light([NEW]);
    fireEvent.click([...container.querySelectorAll('button')].find((b) => b.textContent === 'fake-record')!);

    await waitFor(() => expect(container.textContent).not.toContain('你还没在这个词上错过'));
    expect(container.textContent).toContain('你在这个词上错过 l→n');
  });
});

/**
 * 500 不是「库里没有这个词」（打磨稿 batch2 的 S-1）。
 *
 * api.ts 开头记着同一族事故：服务一停，每个词条页都说「库里还没有这个词」，
 * 还请你回首页去建——而首页同样连不上。当年修的是 TypeError→offline 那半条；
 * 另半条一直开着：**任何非 offline 的错误都被当成 missing**。
 * 生产里服务在跑但这一次 500（磁盘忙、库锁）照样中招；
 * dev 里 vite 代理把"服务没起"变成 HTTP 500，离线时满屏都是假消息。
 */
describe('服务答非所问（500）时不许说「库里还没有」', () => {
  it('给的是读不出来的屏，不是请人回首页建一个建不出来的词', async () => {
    stub.offline = false;
    stub.entry = null;
    stub.http500 = true;
    const { container } = render(
      <MemoryRouter initialEntries={['/word/coffee']}>
        <Routes><Route path="/word/:text" element={<WordPage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.textContent).toMatch(/没能读出/));
    const t = container.textContent ?? '';
    expect(t, '把 500 说成了库里没有').not.toContain('库里还没有');
    expect(t).toMatch(/刷新/);
    stub.http500 = false;
  });
});
it('缺词提示说明远程查询不保存，本机才保存并提供评测', async () => {
  const c = await draw();
  const body = c.querySelector('.result-body')!.textContent;
  expect(body).toContain('远程只查不存');
  expect(body).toContain('本机访问会保存词条');
  expect(body).toContain('本机访问时，词典收录的词就能建');
});

/**
 * 短语整段参考音的出处——逐词那一行一直标着真人录音 / 合成语音，
 * 整段那个播放器旁边却什么都不说。两者听感差很远，整段多半还只有合成音，
 * 不标出来，人会把它当成真人发音去模仿。
 */
describe('短语整段参考音也要标来源', () => {
  function phraseAudioEntry(source: 'mw' | 'tts'): EntryDetail {
    return {
      text: 'dopamine detox', createdAt: '',
      words: [word('dopamine'), word('detox')] as EntryDetail['words'],
      audio: [], notes: [], review: null,
      phraseAudio: { source, url: '/api/audio/dopamine-detox.mp3' },
    } as EntryDetail;
  }

  async function drawPhrase(source: 'mw' | 'tts') {
    stub.offline = false;
    stub.http500 = false;
    stub.inDictionary = undefined;
    stub.entry = phraseAudioEntry(source);
    const { container } = render(
      <MemoryRouter initialEntries={['/word/dopamine%20detox']}>
        <Routes><Route path="/word/:text" element={<WordPage />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.textContent).toContain('dopamine detox'));
    return container;
  }

  it('真人录音说真人录音', async () => {
    expect((await drawPhrase('mw')).textContent).toContain('真人录音 Merriam-Webster');
  });

  it('合成音说合成语音，不冒用真人录音', async () => {
    const t = (await drawPhrase('tts')).textContent ?? '';
    expect(t).toContain('合成语音');
    expect(t, '把合成音说成了真人录音').not.toContain('真人录音');
  });
});
