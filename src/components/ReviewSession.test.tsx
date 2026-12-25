import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReviewSession from './ReviewSession';
import type { ReviewQuestion, ReviewToday } from '../hooks/useReview';
import type { SavedSentence, Word } from '../types';
import type { ReviewItem } from '../services/dailyPlan';
import type { NewSentence } from '../services/newSentences';

const { speak, stop } = vi.hoisted(() => ({ speak: vi.fn(), stop: vi.fn() }));
vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('../services/tts', () => ({ speakWord: speak, stopSpeaking: stop }));

const word: Word = { id: 'word-a', word: 'das Haus', meaning: '房子', language: 'de', example: 'Das Haus neben dem Haus ist groß.', exampleCn: '那栋房子旁边的房子很大。', category: 'daily', date: '2026-09-23', timestamp: 1, etymology: '来自古高地德语' };
const sentence: SavedSentence = { id: 'sentence-a', sentence: 'Ich komme gleich.', sentence_cn: '我马上来。', language: 'de', scene: null, source_type: 'input', source_words: [], keywords: [{ word: 'gleich', meaning: '马上' }], created_at: '2026-09-01T00:00:00Z' };
const other: Word = { ...word, id: 'word-b', word: 'die Ecke', meaning: 'die Ecke, -n; 角落；拐角', example: '', exampleCn: '' };
const fresh: NewSentence = { id: 'fresh-a', userId: 'user-a', wordId: 'a', basis: '', sentence: 'Das alte Haus an der Ecke steht leer.', sentenceCn: '拐角那栋老房子空着。', target: ['Haus'], targetCn: '房子', others: [{ wordId: 'word-b', text: 'Ecke' }], createdAt: '2027-03-09T10:00:00.000Z', shownAt: null, rejected: false };
const ask = (kind: ReviewItem['kind'], attempt = 1, id = 'a'): ReviewQuestion => ({ id: `${kind}:${id}#${attempt}`, attempt,
    item: kind === 'sentence' ? { key: `sentence:${id}`, kind, sentence: { ...sentence, id } }
        : kind === 'gap' || kind === 'say' ? { key: `word:${id}`, kind, word: { ...word, id }, fresh, others: [other] } : { key: `word:${id}`, kind, word: { ...word, id } } });
const idle: ReviewToday = { mode: 'steady', practice: 0, triage: 0, repeats: 0, remaining: 0, minutes: 1, reviewed: 0, done: false, quiet: false, canPractiseMore: false, knownAlready: 0 };

describe('复习页面', () => {
    let host: HTMLDivElement;
    let root: Root;
    const edit = vi.fn(), reject = vi.fn(), grade = vi.fn(), start = vi.fn(), extra = vi.fn(), end = vi.fn();
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    });
    afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });

    const labels = () => Array.from(host.querySelectorAll('button')).map((item) => item.getAttribute('aria-label') || item.textContent);
    /** 按完整文字找按钮（不计开头的图标），“认识”不会误点到“不认识”。 */
    const button = (text: string) => Array.from(host.querySelectorAll('button')).find((item) => (item.getAttribute('aria-label') || item.textContent)?.replace(/^\P{L}+/u, '') === text)!;
    const click = async (text: string) => { await act(async () => button(text).click()); };
    const wait = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(400); }); };
    const answer = async (text: string) => { await wait(); await click('看答案'); await wait(); await click(text); };

    function Harness({ questions, saved = async () => true, size = 1 }: { questions: ReviewQuestion[]; saved?: () => Promise<boolean>; size?: number }) {
        const [index, setIndex] = useState(0);
        return <ReviewSession loading={false} totalTracked={2} today={idle} session={{ id: 1, day: '2027-03-10', extra: false, questions, index, page: questions.slice(index, index + size).map(({ id }) => id) }} currentGroup={questions.slice(index, index + size)}
            startSession={start} startExtraSession={extra} endSession={end} gradeGroup={async (answers) => { answers.forEach(({ questionId, grade: value }) => grade(questionId, value)); const ok = await saved(); if (ok) setIndex((old) => old + answers.length); return ok; }} onEdit={edit} onReject={reject}
            speakingId={null} setSpeakingId={() => {}} apiKey="" cachedKeys={new Set()} setCachedKeys={() => {}} getCategoryClass={() => ''} getCategoryLabel={() => '日常'} />;
    }
    const session = async (...questions: ReviewQuestion[]) => { await act(async () => root.render(<Harness questions={questions} />)); };
    const page = async (today: Partial<ReviewToday>, totalTracked = 5) => { await act(async () => root.render(<ReviewSession loading={false} totalTracked={totalTracked} today={{ ...idle, ...today }} session={null} currentGroup={[]}
        startSession={start} startExtraSession={extra} endSession={end} gradeGroup={async () => true} onEdit={edit} onReject={reject} speakingId={null} setSpeakingId={() => {}} apiKey="" cachedKeys={new Set()} setCachedKeys={() => {}} getCategoryClass={() => ''} getCategoryLabel={() => ''} />)); };

    describe('先作答再看答案', () => {
        it.each([
            ['triage', '还认识这个词吗？', ['不认识', '认识']],
            ['recall', '这个词是什么意思？', ['没想起来', '有点模糊', '想起来了']],
            ['cloze', '空格里是哪个词？', ['没想起来', '有点模糊', '想起来了']],
            ['sentence', '用德语怎么说？', ['没想起来', '有点模糊', '想起来了']],
        ] as const)('%s：看答案前没有评分按钮，也看不到答案', async (kind, prompt, grades) => {
            await session(ask(kind));
            expect(host.textContent).toContain(prompt);
            const before = labels();
            for (const label of grades) expect(before.some((text) => text?.includes(label))).toBe(false);
            const hidden = { triage: ['房子'], recall: ['房子', 'neben'], cloze: ['Haus', '古高地德语'], sentence: ['Ich komme gleich', 'gleich'] }[kind];
            for (const text of hidden) expect(host.textContent!.replace('那栋房子旁边的房子很大。', '')).not.toContain(text);
            await wait(); await click('看答案');
            expect(labels().slice(-grades.length).map((text) => text?.replace(/^\P{L}+/u, ''))).toEqual(grades);
            expect(labels()).not.toContain('看答案');
            expect(host.textContent).toContain(kind === 'sentence' ? 'Ich komme gleich.' : '房子');
        });

        it.each([['cloze', '编辑单词'], ['sentence', '编辑句子']] as const)('%s：编辑框里有答案，翻开后才能打开', async (kind, label) => {
            await session(ask(kind));
            expect(labels()).not.toContain(label);
            await wait(); await click('看答案'); await click(label);
            expect(edit).toHaveBeenCalledWith(expect.objectContaining({ kind }));
        });

        it('填空和整句的题面不能朗读，读出来就是答案', async () => {
            for (const kind of ['cloze', 'sentence'] as const) {
                await session(ask(kind));
                expect(labels().some((text) => text?.startsWith('朗读'))).toBe(false);
                await wait(); await click('看答案'); await click(kind === 'sentence' ? '朗读整句' : '朗读单词');
            }
            expect(speak.mock.calls.map((call) => call.slice(0, 3))).toEqual([['das Haus', 'de', 'word'], ['Ich komme gleich.', 'de', 'sentence']]);
            await session(ask('recall'));
            expect(labels()).toContain('朗读单词');
        });

        it('没有例句翻译时用释义提示，但不带出答案', async () => {
            const question = ask('cloze');
            if (question.item.kind === 'sentence') throw new Error('题型不对');
            await session({ ...question, item: { ...question.item, word: { ...word, word: 'Haus', meaning: 'das Haus; 房子; 住宅', exampleCn: '' } } });
            expect(host.textContent).toContain('房子；住宅');
            expect(host.textContent).not.toContain('Haus；');
            expect(host.textContent).not.toContain('das');
        });

        it('例句被改成不含这个词时，填空改问意思', async () => {
            const changed = ask('cloze');
            await session({ ...changed, item: { ...changed.item, word: { ...word, example: 'Es ist groß.' } } as ReviewItem });
            expect(host.textContent).toContain('这个词是什么意思？');
        });
    });

    describe('新句子', () => {
        const type = async (text: string) => {
            const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')!;
            await act(async () => {
                Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, text);
                field.dispatchEvent(new Event('input', { bubbles: true }));
            });
        };
        const enter = async (init: KeyboardEventInit = {}) => { await act(async () => { host.querySelector('input, textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })); }); };

        it('填空：题面是新句子，翻开后看到这个词、整句和句子里存过的其他词', async () => {
            await session(ask('gap'));
            expect(host.textContent).toContain('空格里是哪个词？');
            expect(host.textContent).toContain('Das alte ____ an der Ecke steht leer.');
            expect(host.textContent).toContain('拐角那栋老房子空着。');
            for (const text of ['Haus', '角落', '古高地德语', '这句不对']) expect(host.textContent).not.toContain(text);
            expect(labels()).toEqual(['✕ 退出', '看答案']);
            await wait(); await click('看答案');
            expect(host.textContent).toContain('Das alte Haus an der Ecke steht leer.');
            expect(host.textContent).toContain('也是你存过的：die Ecke 角落');
            // 原来的例句只在这句被否掉时才出现
            expect(host.textContent).not.toContain('neben dem');
            await click('朗读整句');
            expect(speak.mock.calls[0].slice(0, 3)).toEqual([fresh.sentence, 'de', 'sentence']);
            await wait(); await click('想起来了');
            expect(grade).toHaveBeenCalledExactlyOnceWith('gap:a#1', 'known');
        });

        it('说整句：只给中文和可以用上的词，不给德语句子和要考的词', async () => {
            await session(ask('say'));
            expect(host.textContent).toContain('用德语怎么说？');
            expect(host.textContent).toContain('拐角那栋老房子空着。');
            expect(host.textContent).toContain('可以用上：die Ecke');
            for (const text of ['Haus', 'steht', '角落']) expect(host.textContent).not.toContain(text);
            expect(labels().some((text) => text?.startsWith('朗读'))).toBe(false);
            await wait(); await click('看答案');
            expect(host.textContent).toContain('只看「das Haus」用对没有');
        });

        it('写了就能对照，大小写、标点和 ae、ss 的写法不算错，不会自动评分', async () => {
            await session(ask('gap'), ask('sentence'));
            await type(' haus '); await wait(); await enter();
            expect(host.textContent).toContain('你写的：haus✓ 写对了');
            expect(grade).not.toHaveBeenCalled();
            await wait(); await click('想起来了');
            // 换题后重新写
            expect(host.querySelector('textarea')!.value).toBe('');
            await type('Ich komme bald'); await wait(); await click('看答案');
            expect(host.textContent).toContain('你写的：Ich komme bald');
            expect(host.textContent).not.toContain('写对了');
        });

        it('用键盘写法代替变音字母也算写对；没写时不显示', async () => {
            const base = ask('say');
            if (!('fresh' in base.item)) throw new Error('题型不对');
            const item = { ...base.item, fresh: { ...fresh, sentence: 'Das Haus ist größer.' } };
            await session({ ...base, item });
            await type('das haus ist groesser'); await wait(); await click('看答案');
            expect(host.textContent).toContain('✓ 写对了');
            await session({ ...ask('say', 1, 'b'), item });
            await wait(); await click('看答案');
            expect(host.textContent).not.toContain('你写的');
        });

        it('输入法选词的回车不会翻开答案', async () => {
            await session(ask('gap')); await wait();
            await enter({ isComposing: true });
            expect(labels()).toContain('看答案');
            // Safari 先结束选词，再发一个 keyCode 为 229 的回车
            await enter({ keyCode: 229 });
            expect(labels()).toContain('看答案');
            await enter();
            expect(labels()).not.toContain('看答案');
        });

        it('这句不对：不再出现，换成原来的例句，仍然可以打分', async () => {
            await session(ask('gap'));
            await wait(); await click('看答案'); await click('这句不对，别再出现');
            expect(reject).toHaveBeenCalledExactlyOnceWith('fresh-a');
            expect(stop).toHaveBeenCalledOnce();
            expect(document.activeElement).toBe(host.querySelector('[tabindex="-1"]'));
            expect(host.textContent).not.toContain(fresh.sentence);
            expect(host.textContent).toContain('这句以后不会再出现');
            expect(host.textContent).toContain('Das Haus neben dem Haus ist groß.');
            await wait(); await click('没想起来');
            expect(grade).toHaveBeenCalledExactlyOnceWith('gap:a#1', 'forgot');
        });
    });

    describe('连点', () => {
        it('双击看答案不会直接评分，双击评分不会翻开下一题', async () => {
            await session(ask('triage', 1, 'a'), ask('triage', 1, 'b'));
            await wait(); await click('看答案');
            await click('认识');
            expect(grade).not.toHaveBeenCalled();
            await wait(); await click('认识');
            expect(grade).toHaveBeenCalledExactlyOnceWith('triage:a#1', 'known');
            await click('看答案');
            expect(labels()).toContain('看答案');
            await answer('不认识');
            expect(grade).toHaveBeenLastCalledWith('triage:b#1', 'forgot');
        });

        it('作答没存上时留在原题，可以再点一次', async () => {
            const saved = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
            await act(async () => root.render(<Harness questions={[ask('recall')]} saved={saved} />));
            await answer('想起来了');
            expect(button('想起来了').disabled).toBe(false);
            await click('想起来了');
            expect(grade).toHaveBeenCalledTimes(2);
        });
    });

    describe('进度', () => {
        it('只数第一次出的题，重复时说明还剩几个，同一个词再问时重新盖住答案', async () => {
            await session(ask('recall', 1, 'a'), ask('triage', 1, 'b'), ask('recall', 2, 'a'), ask('recall', 3, 'a'));
            expect(host.textContent).toContain('1 / 2');
            await answer('没想起来');
            expect(host.textContent).toContain('2 / 2');
            await answer('不认识');
            expect(host.textContent).toContain('再看一遍，还剩 2 个');
            await answer('还没记住');
            expect(host.textContent).toContain('再看一遍，还剩 1 个');
            expect(labels()).toContain('看答案');
            await answer('记住了');
            expect(grade.mock.calls.map((call) => call[1])).toEqual(['forgot', 'forgot', 'forgot', 'known']);
        });

        it('换题或退出时停下朗读，不会把答案读进下一题', async () => {
            await act(async () => root.render(<Harness questions={[ask('sentence'), ask('sentence', 2)]} />));
            await wait(); await click('看答案'); await wait(); await click('朗读整句');
            expect(speak).toHaveBeenCalledOnce(); expect(stop).not.toHaveBeenCalled();
            await click('没想起来');
            expect(stop).toHaveBeenCalledOnce();
            await act(async () => root.render(null));
            expect(stop).toHaveBeenCalledTimes(2);
        });

        it('可以中途退出', async () => {
            await session(ask('recall'));
            await click('退出');
            expect(end).toHaveBeenCalledOnce();
        });
    });

    describe('开始和结束', () => {
        it('摸底期说明练几题、过几个旧词，平时只说题数', async () => {
            await page({ mode: 'triage', practice: 3, triage: 30, remaining: 33, minutes: 6 });
            expect(host.textContent).toContain('练 3 题，再过一遍 30 个旧词，约 6 分钟');
            await page({ mode: 'triage', triage: 30, remaining: 30, minutes: 4 });
            expect(host.textContent).toContain('今天这一份过一遍 30 个旧词，约 4 分钟');
            await page({ practice: 7, triage: 3, remaining: 10, minutes: 5 });
            expect(host.textContent).toContain('10 题，约 5 分钟');
            await click('开始');
            expect(start).toHaveBeenCalledOnce();
        });

        it('做了一部分时接着做剩下的', async () => {
            await page({ mode: 'triage', practice: 0, triage: 12, repeats: 2, remaining: 14, minutes: 3, reviewed: 21 });
            expect(host.textContent).toContain('还剩 14 题');
            expect(labels()).toEqual(['继续']);
        });

        it('做完后只说今天答了多少，还能再来一份', async () => {
            await page({ mode: 'triage', done: true, reviewed: 35, knownAlready: 18, canPractiseMore: true });
            expect(host.textContent).toContain('今天的做完了今天答了 35 个，其中 18 个旧词本来就会');
            await click('再来一份');
            expect(extra).toHaveBeenCalledOnce();
            // 平时那几个是新存的词，不能说成旧词
            await page({ mode: 'steady', done: true, reviewed: 10, knownAlready: 3 });
            expect(host.textContent).toBe('🎉今天的做完了今天答了 10 个');
            expect(labels()).toEqual([]);
        });

        it('没有到期内容时可以提前练，词库为空时说明什么时候会出现', async () => {
            await page({ canPractiseMore: true });
            expect(host.textContent).toContain('今天没有要练的');
            await click('提前练几题');
            expect(extra).toHaveBeenCalledOnce();
            await page({}, 0);
            expect(host.textContent).toContain('明天会出现在这里');
        });
    });
});
