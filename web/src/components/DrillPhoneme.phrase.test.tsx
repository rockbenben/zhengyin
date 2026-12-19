import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { EntryDetail } from '../types';

const stub = vi.hoisted(() => ({ entry: null as unknown as EntryDetail }));

vi.mock('../api', () => ({
  isOffline: () => false,
  api: { getEntry: () => Promise.resolve(stub.entry) },
}));
vi.mock('./AsrStatus', () => ({ default: () => null }));
vi.mock('./Recorder', () => ({
  default: (props: { target: string; entry: string; referenceUrl: string | null }) => (
    <div
      data-testid="recorder"
      data-target={props.target}
      data-entry={props.entry}
      data-reference={props.referenceUrl ?? ''}
    />
  ),
}));

const word = (w: string, ipa: string, tags: string[]) => ({
  word: w, found: true, arpabet: [], ipa, tags,
  phoneIpa: [], phoneTags: [], syllables: [], syllableStress: [],
});

// 短语词条：eɪ 只出现在第二个词 day 里，第一个词 good 没有这个音。
const phrase = {
  text: 'good day',
  createdAt: '',
  words: [
    word('good', 'ɡʊd', ['phoneme:ɡ', 'phoneme:ʊ', 'phoneme:d']),
    word('day', 'deɪ', ['phoneme:d', 'phoneme:eɪ']),
  ],
  audio: [
    { word: 'good', source: 'mw', url: '/api/audio/good-mw.mp3' },
    { word: 'day', source: 'mw', url: '/api/audio/day-mw.mp3' },
  ],
  phraseAudio: { source: 'tts', url: '/api/audio/good-day-tts.mp3' },
  notes: [],
  review: null,
} as unknown as EntryDetail;

const { default: DrillPhoneme } = await import('./DrillPhoneme');

/**
 * 音素页的例词可以是**短语词条**（「库里含这个音的词」按词条列，短语里任一词带这个音就会进来）。
 * 而短语是逐词录的：录哪个词，必须跟页面上让人念的那句话是同一个词。
 *
 * 原来这里固定录第一个词，却说「念「good day」」——用户照做，后半截 /deɪ/ 会被对齐成
 * 「多发的音」记进统计和复习卡，而这个 drill 想练的 /eɪ/ 一次都没被评到。
 */
describe('短语例词：让人念哪个词，就录哪个词', () => {
  it('按带这个音的那个词录，参考资料也取那个词的音频', async () => {
    stub.entry = phrase;
    const { container, findByTestId } = render(
      <MemoryRouter>
        <DrillPhoneme ipa="eɪ" words={[{ text: 'good day', ipa: 'ɡʊd deɪ' }]} />
      </MemoryRouter>,
    );
    const drill = [...container.querySelectorAll('button')]
      .find((b) => (b.getAttribute('aria-label') ?? '').includes('good day'))!;
    fireEvent.click(drill);

    const recorder = await findByTestId('recorder');
    // 页面上说的是念短语里的「day」，录的就得是 day
    expect(recorder.getAttribute('data-target')).toBe('day');
    expect(recorder.getAttribute('data-reference')).toBe('/api/audio/day-mw.mp3');
    expect(container.textContent).toContain('念「good day」里的「day」');
  });

  it('单词词条不变：仍旧念它自己', async () => {
    stub.entry = {
      text: 'light', createdAt: '',
      words: [word('light', 'laɪt', ['phoneme:l', 'phoneme:aɪ', 'phoneme:t'])],
      audio: [{ word: 'light', source: 'mw', url: '/api/audio/light-mw.mp3' }],
      phraseAudio: null, notes: [], review: null,
    } as unknown as EntryDetail;
    const { container, findByTestId } = render(
      <MemoryRouter>
        <DrillPhoneme ipa="aɪ" words={[{ text: 'light', ipa: 'laɪt' }]} />
      </MemoryRouter>,
    );
    fireEvent.click(
      [...container.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? '').includes('light'))!,
    );
    const recorder = await findByTestId('recorder');
    expect(recorder.getAttribute('data-target')).toBe('light');
    expect(recorder.getAttribute('data-reference')).toBe('/api/audio/light-mw.mp3');
  });
});
