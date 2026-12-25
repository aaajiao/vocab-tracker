import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import QuickQuestion from './QuickQuestion';
import type { HomeQuestion, ReviewQuestion, ReviewToday } from '../hooks/useReview';
import type { Word } from '../types';

const { stop } = vi.hoisted(() => ({ stop: vi.fn() }));
vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('../services/tts', () => ({ speakWord: vi.fn(), stopSpeaking: stop }));

const word: Word = { id: 'a', word: 'Haus', meaning: '房子', language: 'de', example: 'Das Haus ist groß.', exampleCn: '房子很大。', category: 'daily', date: '2026-09-23', timestamp: 1 };
const entry = (id: string, kind: 'recall' | 'triage' = 'recall'): ReviewQuestion => ({ id: `word:${id}#1`, attempt: 1, item: { key: `word:${id}`, kind, word: { ...word, id, word: `Haus${id}` } } });
const page = (...group: ReviewQuestion[]): HomeQuestion => ({ id: group.reduce((sum, { id }) => sum * 31 + id.charCodeAt(5), 0), grid: group.length > 1, day: '2027-03-10', held: false, revealed: false, question: group[0], group });
const ask = (id: string) => page(entry(id));
const idle: ReviewToday = { mode: 'steady', practice: 2, triage: 0, repeats: 0, remaining: 2, minutes: 1, reviewed: 0, done: false, quiet: false, canPractiseMore: false, knownAlready: 0 };

describe('首页上的一题', () => {
    let host: HTMLDivElement, root: Root;
    const skip = vi.fn(), quiet = vi.fn(), grade = vi.fn();
    beforeEach(() => {
        vi.clearAllMocks(); vi.useFakeTimers();
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    });
    afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });
    const labels = () => Array.from(host.querySelectorAll('button')).map((item) => (item.getAttribute('aria-label') || item.textContent)!.replace(/^\P{L}+/u, ''));
    const click = async (text: string) => { await act(async () => { await vi.advanceTimersByTimeAsync(400); }); await act(async () => Array.from(host.querySelectorAll('button')).find((item) => (item.getAttribute('aria-label') || item.textContent)!.replace(/^\P{L}+/u, '') === text)!.click()); };

    function Harness({ questions, justSaved = false, today = {}, speakingId = null, visible = true }: { visible?: boolean; questions: HomeQuestion[]; justSaved?: boolean; today?: Partial<ReviewToday>; speakingId?: string | null }) {
        const [index, setIndex] = useState(0), [revealed, setRevealed] = useState(false);
        const home = questions[index] ? { ...questions[index], revealed: questions[index].revealed || revealed } : null;
        return <QuickQuestion visible={visible} home={home} today={{ ...idle, remaining: questions.length - index, reviewed: index, done: !home, ...today }} justSaved={justSaved}
            gradeGroup={async (answers) => { answers.forEach(({ questionId, grade: value }) => grade(questionId, value)); setRevealed(false); setIndex((old) => old + 1); return true; }} onProgress={(now) => { if (now) setRevealed(true); }} onSkip={skip} onQuiet={quiet}
            onEdit={() => {}} onReject={() => {}} speakingId={speakingId} setSpeakingId={() => {}} apiKey="" cachedKeys={new Set()} setCachedKeys={() => {}} getCategoryClass={() => ''} getCategoryLabel={() => '日常'} />;
    }
    const show = async (props: Parameters<typeof Harness>[0]) => { await act(async () => root.render(<Harness {...props} />)); };

    it('先问再看答案，答完接着出下一题，最后说一声做完了', async () => {
        await show({ questions: [ask('a'), ask('b')] });
        expect(host.querySelector('h2')!.textContent).toBe('顺手练一题');
        expect(host.textContent).not.toContain('房子');
        expect(labels()).not.toContain('想起来了');
        // 打开页面时不抢焦点
        expect(document.activeElement).toBe(document.body);
        await click('看答案');
        expect(host.textContent).toContain('房子');
        expect(labels()).not.toContain('换一题');
        await click('想起来了');
        expect(grade).toHaveBeenCalledWith('word:a#1', 'known');
        expect(host.querySelector('h2')!.textContent).toBe('今天已练 1 题');
        expect(host.textContent).toContain('Hausb'); expect(host.textContent).not.toContain('房子');
        // 刚点的按钮不在了，焦点落到下一题
        expect(document.activeElement!.textContent).toContain('Hausb');
        // 只剩一题时没有可换的
        expect(labels()).not.toContain('换一题');
        await click('看答案'); await click('没想起来');
        expect(host.textContent).toBe('🎉 今天的做完了，一共答了 2 个');
    });

    it('去查词时收起，回来时写了一半的答案还在；做完的那句话不再出现', async () => {
        const typed = () => host.querySelector('input')!;
        const cloze = { ...ask('a').question.item, kind: 'cloze' as const, word };
        const questions = [{ ...ask('a'), question: { ...ask('a').question, item: cloze } }];
        await show({ questions });
        await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(typed(), 'Hau'); typed().dispatchEvent(new Event('input', { bubbles: true })); });
        await show({ questions, visible: false });
        expect(host.querySelector('section')!.hidden).toBe(true);
        await show({ questions });
        expect(typed().value).toBe('Hau');
        await click('看答案'); await click('想起来了');
        expect(host.textContent).toContain('今天的做完了');
        await show({ questions, visible: false }); await show({ questions });
        expect(host.textContent).toBe('');
    });

    it('题目因为别的原因换掉时，不把焦点拉过来', async () => {
        await show({ questions: [ask('a'), ask('b'), ask('c')] });
        await click('看答案'); await click('想起来了');
        expect(document.activeElement!.textContent).toContain('Hausb');
        (document.activeElement as HTMLElement).blur();
        await show({ questions: [ask('a'), ask('x'), ask('c')] });
        expect(host.textContent).toContain('Hausx');
        expect(document.activeElement).toBe(document.body);
    });

    it('没有要问的时候什么都不显示', async () => {
        await show({ questions: [], today: { done: true, reviewed: 10 } });
        expect(host.textContent).toBe('');
    });

    it('存完词句时换一种说法，可以换一题或今天不练', async () => {
        await show({ questions: [ask('a'), ask('b')], justSaved: true });
        expect(host.querySelector('h2')!.textContent).toBe('存好了，顺手练一题');
        await click('换一题'); expect(skip).toHaveBeenCalledOnce();
        await click('今天不练了'); expect(quiet).toHaveBeenCalledOnce();
    });

    it('切走再回来，翻开过的答案仍然翻开着', async () => {
        await show({ questions: [{ ...ask('a'), held: true, revealed: true }] });
        expect(host.textContent).toContain('房子');
        expect(labels()).toContain('想起来了');
    });

    it.each([['review-word:a', 1], ['other-word', 0]])('收起时只停下这道题自己的朗读：%s', async (speakingId, times) => {
        await show({ questions: [ask('a')], speakingId });
        await act(async () => root.render(null));
        expect(stop).toHaveBeenCalledTimes(times);
    });

    it('浏览器自带的声音还在读时答完，也会停下', async () => {
        await show({ questions: [ask('a'), ask('b')] });
        await click('看答案'); await click('朗读单词');
        await click('想起来了');
        expect(stop).toHaveBeenCalledOnce();
    });
});
