import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WordGrid from './WordGrid';
import type { ReviewQuestion } from '../hooks/useReview';
import { speakWord } from '../services/tts';
import type { Word } from '../types';

vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('../services/tts', () => ({ speakWord: vi.fn(), stopSpeaking: vi.fn() }));

const word: Word = { id: 'a', word: 'Haus', meaning: '房子', language: 'de', example: '', exampleCn: '', category: '', date: '2026-09-23', timestamp: 1 };
const ask = (id: string, text: string, meaning: string): ReviewQuestion => ({ id: `word:${id}#1`, attempt: 1, item: { key: `word:${id}`, kind: 'triage', word: { ...word, id, word: text, meaning } } });
const questions = [ask('a', 'Haus', '房子'), ask('b', 'Baum', '树'), ask('c', 'leise', '小声的')];

describe('一屏旧词', () => {
    let host: HTMLDivElement, root: Root;
    const grade = vi.fn(async () => true), progress = vi.fn();
    beforeEach(() => {
        vi.clearAllMocks(); vi.useFakeTimers();
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    });
    afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });
    const show = async (props: Partial<Parameters<typeof WordGrid>[0]> = {}) => { await act(async () => root.render(<WordGrid questions={questions} onGrade={grade} onProgress={progress} speakingId={null} setSpeakingId={() => {}} apiKey="" cachedKeys={new Set()} setCachedKeys={() => {}} {...props} />)); };
    const button = (text: string) => Array.from(host.querySelectorAll('button')).find((item) => (item.getAttribute('aria-label') || item.textContent)!.includes(text))!;
    const wait = () => act(async () => { await vi.advanceTimersByTimeAsync(400); });
    const click = async (text: string) => { await act(async () => button(text).click()); };

    it('先点不认识的，再对意思补点，没点的都算认识', async () => {
        await show(); await wait();
        expect(host.textContent).not.toContain('房子'); expect(host.querySelector('[aria-label^="朗读"]')).toBeNull();
        await click('Baum'); expect(button('Baum').getAttribute('aria-pressed')).toBe('true'); expect(progress).toHaveBeenLastCalledWith(false);
        await click('选好了，1 个不认识');
        expect(progress).toHaveBeenLastCalledWith(true);
        for (const meaning of ['房子', '树', '小声的']) expect(host.textContent).toContain(meaning);
        await click('朗读 Baum'); expect(vi.mocked(speakWord).mock.calls[0].slice(0, 3)).toEqual(['Baum', 'de', 'word']);
        await wait(); await click('leise'); await click('Baum'); await click('Baum');
        await click('记下，2 个要再学');
        expect(grade).toHaveBeenCalledExactlyOnceWith([{ questionId: 'word:a#1', grade: 'known' }, { questionId: 'word:b#1', grade: 'forgot' }, { questionId: 'word:c#1', grade: 'forgot' }]);
    });
    it('连点两下不会跳过对意思，也不会记两遍', async () => {
        await show(); await click('都认识'); expect(host.textContent).not.toContain('房子');
        await wait(); await click('都认识'); await click('记下，都认识');
        expect(grade).not.toHaveBeenCalled(); expect(host.textContent).toContain('房子');
        let settle = (_: boolean) => {}; grade.mockReturnValueOnce(new Promise((done) => { settle = done; }));
        await wait(); await click('记下'); await click('记下'); expect(grade).toHaveBeenCalledOnce();
        // 没存下来：标记都还在，可以再试
        await act(async () => settle(false)); await click('记下'); expect(grade).toHaveBeenCalledTimes(2);
    });
    it('放在首页时出现不抢焦点，答完接着的一组才拿到焦点', async () => {
        await show({ inline: true }); expect(document.activeElement).toBe(document.body);
        await act(async () => root.unmount()); root = createRoot(host);
        await show({ inline: true, takeFocus: true }); expect(document.activeElement!.textContent).toContain('Haus');
    });
});
