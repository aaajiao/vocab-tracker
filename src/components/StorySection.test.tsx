import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import StorySection from './StorySection';
import type { StoryView } from '../hooks/useStory';
import { nextLines, type Story } from '../services/story';
import { STORY_SCRIPTS } from '../services/storyScripts';
import type { StoryWord, Word } from '../types';

vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('../services/tts', () => ({ speakWord: vi.fn(), stopSpeaking: vi.fn() }));

const make = (id: string, text: string, meaning: string): Word => ({ id, word: text, meaning, language: 'de', example: '', exampleCn: '', category: '', date: '2026-09-23', timestamp: 1 });
const words = [make('a', 'flüstern', '低声说'), make('b', 'ausgerechnet', '偏偏'), make('c', 'auffallen', '引人注意'), make('d', 'knarren', '嘎吱作响'), make('e', 'schlafen', '睡觉'), make('f', 'pünktlich', '准时')];
const script = STORY_SCRIPTS.find(({ title }) => title === '没有12号房')!;
const story: Story = { id: 'story-a', script, episodes: [
    { number: 1, language: 'de', readOn: '2027-03-09', content: { title: '下班以后', sentences: [{ text: 'Ein Zimmer zwölf gibt es nicht.', cn: '没有12号房。' }], gaps: [] } },
    { number: 2, language: 'de', readOn: null, content: { title: '三点来电', sentences: [
        { text: 'Um drei klingelt das Telefon.', cn: '三点，电话响了。' }, { text: 'Es ist ausgerechnet Zimmer 12.', cn: '偏偏是12号房。' },
        { text: 'Ich flüstere: „Guten Abend.“', cn: '我低声说：“晚上好。”' }, { text: 'Mir fällt etwas auf.', cn: '我注意到一件事。' }, { text: 'Jemand schnarcht.', cn: '有人在打呼噜。' }],
        gaps: [{ wordId: 'b', word: 'ausgerechnet', sentence: 1, parts: ['ausgerechnet'], cn: '偏偏' }, { wordId: 'a', word: 'flüstern', sentence: 2, parts: ['flüstere'], cn: '低声说' }, { wordId: 'c', word: 'auffallen', sentence: 3, parts: ['fällt', 'auf'], cn: '注意到' }] } }] };

describe('连载小故事', () => {
    let host: HTMLDivElement, root: Root;
    const calls = { choose: vi.fn(), wishFor: vi.fn(), finish: vi.fn(), cancelWish: vi.fn(), startWish: vi.fn(), dismiss: vi.fn(), keepDraft: vi.fn(), startNow: vi.fn(), readTold: vi.fn(), pick: vi.fn() }, grade = vi.fn(async () => true), save = vi.fn(), remove = vi.fn();
    beforeEach(() => {
        vi.clearAllMocks(); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    });
    afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });
    function Harness({ view = {}, library = words, status }: { view?: Partial<StoryView>; library?: Word[]; status?: (word: string) => 'saved' | null }) {
        const [answers, setAnswers] = useState<Record<number, boolean>>({}), [looked, setLooked] = useState<Record<string, boolean>>({});
        const full: StoryView = { phase: 'reading', story, episode: story.episodes[1], answers, wish: null, wishReady: null, wishFailed: false, draft: '', next: null, past: [], forgettable: new Set(), looked, look: (id, forgot) => setLooked((before) => forgot && before[id] === false ? before : { ...before, [id]: forgot }), blocked: null, trouble: null, ...calls, answer: (gap, right) => setAnswers((before) => ({ ...before, [gap]: right })), ...view };
        return <StorySection view={full} words={library} gradeWord={grade} keywordStatus={status ?? ((word) => library.some((item) => word.endsWith(item.word)) ? 'saved' : null)} saveWord={save} savedFrom={(word, language, sentence) => library.find((item) => item.word === word && item.language === language && item.example === sentence)?.id ?? null} removeWord={remove} savingKeywords={[]} speakingId={null} setSpeakingId={() => {}} apiKey="" cachedKeys={new Set()} setCachedKeys={() => {}} />;
    }
    const show = async (props: Parameters<typeof Harness>[0] = {}) => { await act(async () => root.render(<Harness {...props} />)); await act(async () => { await import('../services/storyScripts'); }); };
    const none = { phase: 'none', story: null, episode: null } as const;
    const button = (text: string) => Array.from(host.querySelectorAll('button')).find((item) => (item.getAttribute('aria-label') || item.textContent)!.includes(text))!;
    const options = () => Array.from(host.querySelectorAll('[role=group] button')).map((item) => item.textContent);
    const click = async (text: string) => { await act(async () => { await vi.advanceTimersByTimeAsync(400); }); await act(async () => button(text).click()); await act(async () => { await import('../services/storyScripts'); }); };
    /** 一直点「还有几个」，到全部列出来。 */
    const openAll = async () => { for (let left = STORY_SCRIPTS.length - 3; left > 0; left -= 8) await click(`还有 ${left} 个`); expect(host.querySelectorAll('li')).toHaveLength(STORY_SCRIPTS.length); };

    it('讲到空格停下，选对了接着讲，读完说明天再来', async () => {
        await show();
        expect(host.textContent).toContain('上集最后：没有12号房。');
        expect(host.querySelector('[role=img]')!.textContent).toBe('偏偏');
        expect(host.textContent).not.toContain('Es ist ausgerechnet'); expect(host.textContent).not.toContain('Ich ');
        expect(options()).toHaveLength(4); expect(options()).toContain('ausgerechnet');
        await click('ausgerechnet');
        expect(grade).toHaveBeenLastCalledWith('b', 'known');
        expect(host.textContent).toContain('Es ist ausgerechnet Zimmer 12.'); expect(host.querySelector('[role=img]')!.textContent).toBe('低声说');
        await click('flüstern');
        // 可分动词挖掉两处
        expect(Array.from(host.querySelectorAll('[role=img]')).map((item) => item.textContent)).toEqual(['注意到', '…']);
        await click('auffallen');
        expect(host.textContent).toContain('Jemand schnarcht.'); expect(host.textContent).not.toContain('没想起来的');
        await click('读完了，明天接着讲'); expect(calls.finish).toHaveBeenCalledOnce();
        await show({ view: { phase: 'tomorrow', episode: null } }); expect(host.textContent).toContain('明天接着讲'); expect(document.activeElement!.textContent).toContain('明天接着讲');
    });
    it('选错和不知道都说明正确的词，结尾再列一遍，记作没想起来', async () => {
        await show();
        const wrong = options().find((item) => item !== 'ausgerechnet')!;
        await click(wrong); expect(grade).toHaveBeenLastCalledWith('b', 'forgot');
        expect(host.textContent).toContain(`${wrong} 是「${words.find((item) => item.word === wrong)!.meaning}」，这里是 ausgerechnet：偏偏`);
        await click('不知道'); expect(grade).toHaveBeenLastCalledWith('a', 'forgot'); expect(host.textContent).toContain('这里是 flüstern：低声说');
        await click('auffallen'); expect(host.textContent).toContain('没想起来的：ausgerechnet 偏偏、flüstern 低声说');
    });
    it('没存下来时停在原处；连点两下只算第一下', async () => {
        grade.mockResolvedValueOnce(false); await show(); await click('ausgerechnet');
        expect(host.querySelector('[role=img]')!.textContent).toBe('偏偏');
        await click('ausgerechnet'); await act(async () => (host.querySelector('[role=group] button') as HTMLButtonElement).click());
        expect(grade).toHaveBeenCalledTimes(2);
    });
    it('点一句话看中文；正在问的那句不能朗读，读出来就是答案', async () => {
        await show(); await click('Um drei klingelt'); expect(host.textContent).toContain('三点，电话响了。'); expect(host.querySelectorAll('[aria-label=朗读这句]')).toHaveLength(1);
        await click('Es ist'); expect(host.textContent).toContain('偏偏是12号房。'); expect(host.querySelectorAll('[aria-label=朗读这句]')).toHaveLength(1);
    });
    it('摆出来的选项不因为别处存了新词而换位置；选项里的词删掉了才重新挑，刚换上的先不算点', async () => {
        await show(); const before = options(), more = [...words, ...['Nebel', 'rennen', 'mutig', 'Zaun', 'gestern'].map((word, index) => make(`new-${index}`, word, `新词${'甲乙丙丁戊'[index]}`))];
        for (let count = words.length + 1; count <= more.length; count++) { await show({ library: more.slice(0, count) }); expect(options()).toEqual(before); }
        await act(async () => { await vi.advanceTimersByTimeAsync(400); });
        const gone = before.find((word) => word !== 'ausgerechnet')!; await show({ library: more.filter(({ word }) => word !== gone) });
        expect(options()).toHaveLength(4); expect(options()).toContain('ausgerechnet'); expect(options()).not.toContain(gone);
        await act(async () => button('ausgerechnet').click()); expect(grade).not.toHaveBeenCalled(); await click('ausgerechnet'); expect(grade).toHaveBeenCalledOnce();
    });
    it('写好之后删掉的词不再问，照原文显示', async () => {
        await show({ library: words.filter(({ id }) => id !== 'b') });
        expect(host.textContent).toContain('Es ist ausgerechnet Zimmer 12.'); expect(host.querySelector('[role=img]')!.textContent).toBe('低声说');
        await show({ library: [] }); expect(host.querySelector('[role=group]')).toBeNull(); expect(button('读完了')).toBeTruthy();
    });
    it('挑一个：看过的排在后面，也能自己写一句；手上没有故事时卡片一直在', async () => {
        await show({ view: { ...none, past: [{ key: script.key, title: script.title }] } });
        expect(host.querySelectorAll('li')).toHaveLength(3); expect(host.textContent).not.toContain(script.title);
        await openAll(); expect(host.querySelector('li:last-child')!.textContent).toContain(`${script.title}看过`);
        await click(STORY_SCRIPTS[0].title); expect(calls.choose).toHaveBeenCalledWith(STORY_SCRIPTS[0]);
        await click('自己写一句'); expect(button('就讲这个').disabled).toBe(true);
        const area = host.querySelector('textarea')!; await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, ' 会说话的电梯 '); area.dispatchEvent(new Event('input', { bubbles: true })); });
        await click('就讲这个'); expect(calls.wishFor).toHaveBeenCalledWith('会说话的电梯');
        expect(button('不换了')).toBeUndefined();
    });
    it('正在写第一集时说一声；自己写的那句可以不等，没写成的可以再试', async () => {
        await show({ view: { phase: 'writing', episode: null, story: { ...story, episodes: [] } } }); expect(host.textContent).toContain('第 1 集正在写');
        await show({ view: { ...none, wish: '会说话的电梯', phase: 'writing' } }); await click('算了'); expect(calls.cancelWish).toHaveBeenCalledOnce();
        await show({ view: { ...none, wishFailed: true } }); expect(host.querySelector('[role=alert]')!.textContent).toContain('换个说法');
    });
    it('下面列出读过的几集，点开再看一遍；可以换个故事，写不了时说明原因', async () => {
        const titles = () => Array.from(host.querySelectorAll('summary')).map((item) => item.textContent), headings = () => Array.from(host.querySelectorAll('h2')).map((item) => item.textContent);
        await show(); expect(titles()).toEqual(['第 1 集：下班以后']); expect(headings()).toEqual(['今天的故事《没有12号房》', '读过的几集']);
        await click('换个故事'); expect(host.textContent).toContain('《没有12号房》读到第 1 集，换掉以后就不接着讲了'); expect(titles()).toEqual([]); await click('不换了'); expect(host.querySelector('[role=group]')).toBeTruthy();
        for (const [blocked, reason] of [['key', '在设置里填好 API Key'], ['words', '再多存一些词'], ['offline', '联网以后可以挑'], ['limit', '明天再来挑'], ['loading', '正在看你有没有'], ['unreachable', '暂时读不到你的故事']] as const) { await show({ view: { ...none, blocked } }); expect(host.textContent).toContain(reason); expect(host.querySelector('button')).toBeNull(); }
        // 还没读过一集时不列
        await show({ view: { phase: 'writing', episode: null, story: { ...story, episodes: [] } } }); expect(titles()).toEqual([]); expect(host.querySelector('h2')).toBeNull(); expect(button('换个故事')).toBeTruthy();
        // 全部讲完：自己接下一个，刚讲完的那个还能从头看
        const done = { ...story, episodes: story.episodes.map((episode) => ({ ...episode, readOn: '2027-03-10' })) };
        await show({ view: { phase: 'ended', episode: null, story: done } }); expect(host.textContent).toContain('《没有12号房》讲完了，下一个故事马上就来。'); expect(headings()).toEqual(['再看一遍《没有12号房》']); expect(titles()).toHaveLength(2); expect(button('换个故事')).toBeUndefined();
        await show({ view: { phase: 'ended', episode: null, story: done, blocked: 'offline' } }); expect(host.textContent).toContain('《没有12号房》讲完了，联网以后接着讲下一个。'); expect(titles()).toHaveLength(2);
    });
    it('接上的下一个明天开讲；可以现在就看、换一个或自己写一句', async () => {
        const next: Partial<StoryView> = { phase: 'next', episode: null, story: { id: 'story-b', script: STORY_SCRIPTS[1], episodes: [] }, past: [{ id: 'story-a', key: script.key, title: script.title, read: 10 }] };
        await show({ view: next }); expect(host.textContent).toContain('《没有12号房》讲完了。'); expect(host.querySelector('h2')!.textContent).toBe(`明天开讲《${STORY_SCRIPTS[1].title}》`); expect(host.textContent).toContain(STORY_SCRIPTS[1].tease);
        await click('现在就看'); expect(calls.startNow).toHaveBeenCalledOnce();
        await click('换一个'); expect(host.querySelector('li')!.textContent).not.toContain(STORY_SCRIPTS[1].title); await click(STORY_SCRIPTS[0].title); expect(calls.choose).toHaveBeenCalledWith(STORY_SCRIPTS[0]); expect(host.querySelector('h2')!.textContent).toContain('明天开讲');
        await click('自己写一句'); expect(document.activeElement).toBe(host.querySelector('textarea')); await click('不换了');
        await show({ view: { ...next, blocked: 'offline', past: [{ id: 'story-a', key: script.key, title: script.title, read: 3 }] } }); expect(host.textContent).toContain('今天读过《没有12号房》了。'); expect(button('现在就看')).toBeTruthy(); expect(button('换一个')).toBeUndefined();
    });
    it('讲过的故事点开才去取，取不到时说一声，再点再取', async () => {
        const open = async (index: number) => { const details = host.querySelectorAll('details')[index]; await act(async () => { details.open = false; }); await act(async () => { details.open = true; }); };
        calls.readTold.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(story);
        await show({ view: { phase: 'tomorrow', episode: null, story: { ...story, episodes: [] }, past: [{ key: 'old', title: '旧记录' }, { id: 'story-a', key: script.key, title: script.title, read: 2 }] } });
        expect(Array.from(host.querySelectorAll('summary')).map((item) => item.textContent)).toEqual(['《没有12号房》2 集']); expect(calls.readTold).not.toHaveBeenCalled();
        await open(0); expect(host.textContent).toContain('暂时读不到'); await open(0); expect(calls.readTold).toHaveBeenCalledTimes(2); expect(host.textContent).toContain('第 1 集：下班以后');
        await open(0); expect(calls.readTold).toHaveBeenCalledTimes(2);
    });

    describe('点词看意思', () => {
        const entry = (base: string, cn: string, parts: string[], small?: true): StoryWord => ({ parts, base, cn, ...(small ? { small } : {}) });
        const gloss = [[entry('klingeln', '响', ['klingelt']), entry('das Telefon', '电话', ['Telefon'])], [entry('ausgerechnet', '偏偏', ['ausgerechnet']), entry('das Zimmer', '房间', ['Zimmer'])], [entry('flüstern', '低声说', ['flüstere'])], [entry('mir', '我', ['Mir'], true), entry('auffallen', '引人注意', ['fällt', 'auf']), entry('etwas', '某事', ['etwas'], true)], [entry('schnarchen', '打呼噜', ['schnarcht'])]];
        const view = { episode: { ...story.episodes[1], content: { ...story.episodes[1].content, gloss } } };
        const word = (text: string) => Array.from(host.querySelectorAll<HTMLElement>('[data-word]')).find((item) => item.textContent === text)!;
        const tap = async (text: string) => { await act(async () => word(text).click()); };
        const press = async (key: string) => { await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); }); };
        it('点一个词出现它的意思，能用这句话作例句存下来；名词按查词时的写法存', async () => {
            await show({ view }); await tap('Telefon'); expect(host.textContent).toContain('das Telefon电话'); await click('存进生词本');
            expect(save).toHaveBeenCalledWith({ word: 'Telefon', meaning: 'das Telefon; 电话' }, { language: 'de', sentence: 'Um drei klingelt das Telefon.', sentenceCn: '三点，电话响了。' });
            // 看下一个时前一个收起来；再点一下合上
            await tap('klingelt'); expect(host.textContent).not.toContain('das Telefon电话'); expect(host.textContent).toContain('klingeln响'); await tap('klingelt'); expect(button('存进生词本')).toBeUndefined();
            // 点在词以外的地方看整句
            await act(async () => host.querySelector<HTMLElement>('[lang=de]')!.click()); expect(host.textContent).toContain('三点，电话响了。');
        });
        it('从这句话存下的词看得出来，也能移出去；早就有的不能从这里删', async () => {
            const kept = { ...make('t', 'Telefon', 'das Telefon; 电话'), example: 'Um drei klingelt das Telefon.' }, library = [...words, kept, make('z', 'Zimmer', 'das Zimmer; 房间')], status = (text: string) => /Telefon|Zimmer/.test(text) ? 'saved' as const : null;
            const marked = () => Array.from(host.querySelectorAll('.decoration-dotted')).map((item) => item.textContent);
            await show({ view }); expect(marked()).toEqual([]);
            await show({ view, library, status: () => null }); expect(host.textContent).not.toContain('这一集存下的');
            // 名词存的时候不带冠词，照样认得出
            const lookup = [entry('klingeln', '响', ['klingelt']), entry('der/das Telefon', '电话', ['Telefon'])], episode = { ...view.episode, content: { ...view.episode.content, gloss: [lookup, ...gloss.slice(1)] } };
            await show({ view: { episode }, library, status }); expect(marked()).toEqual(['Telefon']);
            await tap('Zimmer'); expect(host.textContent).toContain('已在生词本'); expect(button('移出')).toBeUndefined();
            await tap('Telefon'); expect(host.textContent).toContain('已存进生词本'); await click('移出'); expect(remove).toHaveBeenCalledWith('t'); expect(document.activeElement).toBe(word('Telefon'));
            // 读完时列出来
            await click('ausgerechnet'); await click('flüstern'); await click('auffallen'); expect(host.textContent).toContain('这一集存下的：Telefon 电话。明天起会在复习里问到');
        });
        it('点开早就学过的词，早点再考；其实记得可以说一声；读完时才记进复习', async () => {
            const old = { ...make('t', 'Telefon', 'das Telefon; 电话') }, room = make('z', 'Zimmer', 'das Zimmer; 房间'), library = [...words, old, room], status = (text: string) => /Telefon|Zimmer/.test(text) ? 'saved' as const : null;
            const props = { view: { ...view, forgettable: new Set(['t', 'z', 'b', 'a', 'c']) }, library, status };
            await show(props); await tap('Telefon'); expect(host.textContent).toContain('学过的词，会早点再考你'); await tap('Zimmer'); expect(host.textContent).toContain('学过的词，会早点再考你');
            await click('其实记得'); expect(host.textContent).not.toContain('早点再考你'); expect(host.textContent).toContain('已在生词本'); expect(document.activeElement).toBe(word('Zimmer'));
            // 说过记得的，再点开也不算；没存过的和填空问过的词不算
            await tap('Zimmer'); await tap('Zimmer'); expect(host.textContent).not.toContain('早点再考你'); await tap('klingelt'); expect(host.textContent).not.toContain('早点再考你');
            await click('ausgerechnet'); await tap('ausgerechnet'); expect(host.textContent).not.toContain('早点再考你'); await click('flüstern'); await click('auffallen');
            expect(host.textContent).toContain('没想起来的：Telefon 电话'); expect(grade).toHaveBeenCalledTimes(3); expect(grade).toHaveBeenLastCalledWith('c', 'known');
            // 没存下来就先不收起来，再点一次
            grade.mockResolvedValueOnce(false); await click('读完了，明天接着讲'); expect(calls.finish).not.toHaveBeenCalled();
            await click('读完了，明天接着讲'); expect(grade).toHaveBeenLastCalledWith('t', 'forgot'); expect(grade).toHaveBeenCalledTimes(5); expect(calls.finish).toHaveBeenCalledOnce();
        });
        it('刚存的、今天已经答过的，点开不再问；翻回去看以前的几集也不算', async () => {
            const library = [...words, make('t', 'Telefon', 'das Telefon; 电话')], status = (text: string) => /Telefon/.test(text) ? 'saved' as const : null;
            await show({ view, library, status }); await tap('Telefon'); expect(host.textContent).toContain('已在生词本'); expect(host.textContent).not.toContain('早点再考你');
            const read = { ...view.episode, readOn: '2027-03-10' }; await show({ view: { phase: 'tomorrow', episode: null, story: { ...story, episodes: [read] }, forgettable: new Set(['t']) }, library, status });
            await act(async () => { host.querySelectorAll('details').forEach((item) => { item.open = true; item.dispatchEvent(new Event('toggle')); }); }); await tap('Telefon'); expect(host.textContent).toContain('已在生词本'); expect(host.textContent).not.toContain('早点再考你');
        });
        it('开头说明点一下能做什么；没有逐词的意思时照实说', async () => {
            await show({ view }); expect(host.textContent).toContain('不认识的词点一下，看意思，也能存进生词本。');
            await show(); expect(host.textContent).toContain('点一句话看中文。逐个词的意思正在准备');
            await show({ view: { blocked: 'offline' } }); expect(host.textContent).toContain('点一句话看中文。'); expect(host.textContent).not.toContain('正在准备');
        });
        it('正在问的词点不开，填好以后才能点，说明已经在生词本里', async () => {
            await show({ view }); expect(word('ausgerechnet')).toBeUndefined(); await tap('Zimmer'); expect(host.textContent).toContain('das Zimmer房间'); expect(host.querySelectorAll('[aria-label=朗读这句]')).toHaveLength(0);
            await click('ausgerechnet'); expect(host.textContent).not.toContain('das Zimmer房间'); await tap('ausgerechnet'); expect(host.textContent).toContain('已在生词本'); expect(button('存进生词本')).toBeUndefined();
            await click('flüstern'); await click('auffallen'); await tap('auf'); expect(word('fällt').getAttribute('aria-expanded')).toBe('true'); expect(host.textContent).toContain('auffallen注意到');
            // 介词、代词这类只说意思
            await tap('etwas'); expect(host.textContent).toContain('etwas某事'); expect(button('存进生词本')).toBeUndefined(); expect(button('看整句中文')).toBeTruthy();
        });
        it('键盘：一句话停一次，左右键走到别的词，回车打开，Esc 合上', async () => {
            await show({ view }); expect(host.querySelectorAll('[data-word][tabindex="0"]')).toHaveLength(2);
            word('klingelt').focus(); await press('ArrowRight'); expect(document.activeElement).toBe(word('Telefon')); await press('ArrowRight'); expect(document.activeElement).toBe(word('Telefon'));
            await press('Enter'); expect(host.textContent).toContain('das Telefon电话'); await press('Escape'); expect(host.textContent).not.toContain('das Telefon电话'); expect(word('Telefon').tabIndex).toBe(0); expect(word('klingelt').tabIndex).toBe(-1);
            // 焦点在释义里时 Esc 也合上，存完按钮没了，焦点都回到这个词
            await press('Enter'); button('看整句中文').focus(); await press('Escape'); expect(host.textContent).not.toContain('das Telefon电话'); expect(document.activeElement).toBe(word('Telefon'));
            await press('Enter'); button('存进生词本').focus(); await click('存进生词本'); expect(save).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(word('Telefon'));
        });
        it('点下面一句的词时，它留在手指下面，意思整个看得见', async () => {
            const top = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect'), scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {}), view_ = vi.fn(); HTMLElement.prototype.scrollIntoView = view_;
            const at = (value: number) => top.mockReturnValueOnce({ top: value } as DOMRect);
            await show({ view }); at(300); at(300); await tap('Telefon'); expect(scroll).not.toHaveBeenCalled(); expect(view_).toHaveBeenCalledWith({ block: 'nearest' });
            at(500); at(400); await tap('Zimmer'); expect(scroll).toHaveBeenCalledWith({ top: -100, behavior: 'instant' }); top.mockRestore(); scroll.mockRestore();
        });
        it('存过拼写一样的动词时，名词连冠词一起存，不然什么也存不进去', async () => {
            await show({ view, library: [...words, make('t', 'Telefon', '打电话')], status: (word) => word === 'Telefon' ? 'saved' : null });
            await tap('Telefon'); await click('存进生词本'); expect(save.mock.calls[0][0]).toEqual({ word: 'das Telefon', meaning: '电话' }); expect(button('朗读 Telefon')).toBeTruthy();
        });
        it('读到一半补上了释义：点开的那条收起来，不会变成别的词', async () => {
            const { gloss: _, ...bare } = view.episode.content;
            await show({ view: { episode: { ...view.episode, content: bare } } }); await click('ausgerechnet'); await tap('ausgerechnet'); expect(host.textContent).toContain('已在生词本');
            await show({ view }); expect(host.querySelector('[data-meaning]')).toBeNull(); await tap('Telefon'); await show({ view: { episode: structuredClone(view.episode) } }); expect(host.querySelector('[data-meaning]')).not.toBeNull();
        });
        it('德语里只差大小写的不是一个词：点了 morgen（明天），存过的 der Morgen 不算忘了', async () => {
            const morning = make('m', 'Morgen', 'der Morgen; 早晨'), props = (base: string, cn: string) => ({ view: { ...view, forgettable: new Set(['m']), episode: { ...view.episode, content: { ...view.episode.content, gloss: [[entry(base, cn, ['Telefon'])], [], [], [], []] } } }, library: [...words, morning], status: () => 'saved' as const });
            await show(props('morgen', '明天')); await tap('Telefon'); expect(host.textContent).not.toContain('早点再考你');
            await show(props('der Morgen', '早晨')); await tap('Telefon'); await tap('Telefon'); expect(host.textContent).toContain('早点再考你');
        });
        it('有两个冠词的名词，存过以后认得出', async () => {
            await show({ view: { episode: { ...view.episode, content: { ...view.episode.content, gloss: [[entry('der/das Telefon', '电话', ['Telefon'])], [], [], [], []] } } }, library: [...words, make('t', 'Telefon', 'der/das Telefon; 电话')] });
            await tap('Telefon'); expect(host.textContent).toContain('已在生词本');
        });
    });
    it('快讲完时给三句话，点一句就接着讲它，讲完之前能改；不点也说清楚', async () => {
        const eight = { ...story, episodes: Array.from({ length: 9 }, (_, index) => ({ ...story.episodes[0], number: index + 1, readOn: index < 8 ? '2027-03-09' : null })) };
        const view: Partial<StoryView> = { phase: 'tomorrow', story: eight, episode: null, next: { picked: null } }, [first, second] = nextLines(STORY_SCRIPTS, eight.script.key, []);
        const lines = () => Array.from(host.querySelectorAll('section[aria-label=接下来讲哪个] li button'));
        await show({ view }); expect(lines()).toHaveLength(3); expect(host.textContent).toContain('《没有12号房》还有 2 集，接下来想看哪个？'); expect(host.textContent).toContain('不点也行，到时候会自己挑一个。');
        expect(lines()[0].textContent).toBe(`${first.title}${first.tease}`); expect(lines().every((line) => line.getAttribute('aria-pressed') === 'false')).toBe(true); await click(second.title); expect(calls.pick).toHaveBeenCalledWith(second.key);
        await show({ view: { ...view, next: { picked: second.key } } }); expect(lines()[1].getAttribute('aria-pressed')).toBe('true'); expect(host.textContent).toContain(`好，讲完就接着讲《${second.title}》。在那之前随时能改。`);
        // 今天这一集正摊开着时也在下面
        await show({ view: { ...view, phase: 'reading', episode: eight.episodes[8] } }); expect(lines()).toHaveLength(3);
        // 还没到时候、正要换成自己写的那句、正在挑着换：不问
        for (const hidden of [{ next: null }, { wish: '电梯会说话' }]) { await show({ view: { ...view, ...hidden } }); expect(lines()).toHaveLength(0); }
        await show({ view }); await click('换个故事'); expect(lines()).toHaveLength(0);
    });
    it('换掉自己写的那个之前说一声：换掉就找不回来了', async () => {
        await show({ view: { phase: 'next', episode: null, story: { id: 'own', script: { ...script, key: '', title: '机器人面包店' }, episodes: [] }, past: [] } }); await click('换一个'); expect(host.textContent).toContain('《机器人面包店》是照你写的那句编的，换掉以后就找不回来了');
    });
    it('没读到第 1 集就换也行；正在读的那个标出来，不说看过', async () => {
        await show({ view: { story: { ...story, episodes: [story.episodes[1]] }, past: [] } }); await click('换个故事'); expect(host.textContent).not.toContain('换掉以后就不接着讲了');
        // 焦点交给刚出现的第一个
        await click(`还有 ${STORY_SCRIPTS.length - 3} 个`); expect(host.querySelectorAll('li')).toHaveLength(11); expect(document.activeElement).toBe(host.querySelectorAll('li button')[3]);
        for (let left = STORY_SCRIPTS.length - 11; left > 0; left -= 8) await click(`还有 ${left} 个`);
        expect(host.querySelector('li:last-child')!.textContent).toContain(`${script.title}正在读`); expect(Array.from(host.querySelectorAll('button')).some((item) => /^还有 \d+ 个$/.test(item.textContent!))).toBe(false);
        await click('自己写一句'); expect(document.activeElement).toBe(host.querySelector('textarea'));
        // 点正在读的那个等于不换：不会从第 1 集重来
        await click(script.title); expect(calls.choose).not.toHaveBeenCalled(); expect(host.querySelector('[role=group]')).toBeTruthy();
    });
    it('读到一半时那句话编好了或没编成，都只在下面说一声，不把正在读的换掉', async () => {
        await show({ view: { wish: '会说话的电梯', wishReady: '会说话的电梯' } }); expect(options()).toHaveLength(4); expect(host.textContent).toContain('《会说话的电梯》编好了，读完今天这一集就换过去。');
        await click('现在就换'); expect(calls.startWish).toHaveBeenCalledOnce();
        // 上面读到一半的没变，页面不动
        const scroll = vi.fn(); host.querySelector('section')!.scrollIntoView = scroll; vi.spyOn(host.querySelector('section')!, 'getBoundingClientRect').mockReturnValue({ top: -500 } as DOMRect);
        calls.cancelWish.mockImplementationOnce(() => root.render(<Harness />)); await click('算了'); expect(calls.cancelWish).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(host.querySelector('section')); expect(scroll).not.toHaveBeenCalled();
        await show({ view: { wish: '会说话的电梯', wishReady: '会说话的电梯' } }); expect(host.querySelector('summary')).toBeTruthy(); expect(button('换个故事')).toBeUndefined();
        await show({ view: { phase: 'tomorrow', episode: null, wish: '会说话的电梯', wishReady: '会说话的电梯' } }); expect(host.textContent).toContain('《会说话的电梯》编好了，马上换过去。');
        await show({ view: { phase: 'tomorrow', episode: null, wish: '会说话的电梯', wishReady: '会说话的电梯', blocked: 'offline' } }); expect(host.textContent).toContain('《会说话的电梯》编好了，联网以后接着写。算了');
        await show({ view: { wishFailed: true, draft: '会说话的电梯' } }); expect(options()).toHaveLength(4); expect(host.textContent).toContain('你写的那句没写成故事');
        await click('算了'); expect(calls.dismiss).toHaveBeenCalledOnce();
        await click('改一改'); expect(host.querySelector('textarea')!.value).toBe('会说话的电梯'); await click('不换了'); expect(options()).toHaveLength(4);
    });
    it('读完以后焦点到接着出现的内容上，只移一次，之后不再抢', async () => {
        const typing = document.createElement('input'); document.body.append(typing); const section = () => host.querySelector('section[aria-label=连载小故事]');
        const last = { ...story.episodes[1], content: { ...story.episodes[1].content, gaps: [] } };
        await show({ view: { episode: last } }); calls.finish.mockImplementationOnce(() => root.render(<Harness view={{ phase: 'ended', episode: null }} />)); await click('读完了'); expect(host.textContent).toContain('下一个故事马上就来'); expect(document.activeElement).toBe(section());
        typing.focus(); await show({ view: { phase: 'writing', episode: null, story: { ...story, id: 'other', episodes: [] } } }); expect(host.textContent).toContain('第 1 集正在写'); expect(document.activeElement).toBe(typing);
        typing.remove();
    });
    it('写了一半的那句留着；没写成的那句还在输入框里，改一改就能再试', async () => {
        await show({ view: { ...none, draft: '会说话的' } }); const area = () => host.querySelector('textarea')!; expect(area().value).toBe('会说话的');
        await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area(), '会说话的电梯'); area().dispatchEvent(new Event('input', { bubbles: true })); });
        await show({ view: { phase: 'tomorrow', episode: null } }); expect(calls.keepDraft).toHaveBeenLastCalledWith('会说话的电梯');
        await show({ view: { ...none, wishFailed: true, draft: '会说话的电梯' } }); expect(area().value).toBe('会说话的电梯'); expect(host.querySelector('[role=alert]')).toBeTruthy();
    });
    it('那句话还在写时，今天的一集照样能读；停着时说明为什么', async () => {
        await show({ view: { wish: '会说话的电梯' } }); expect(host.querySelector('h2')!.textContent).toContain('没有12号房'); expect(host.textContent).toContain('正在把你那句变成故事');
        await show({ view: { ...none, wish: '会说话的电梯', blocked: 'offline' } }); expect(host.textContent).toContain('你写的那句还没变成故事，联网以后接着写。');
        await show({ view: { ...none, wish: '会说话的电梯', trouble: '无效的 API Key' } }); expect(host.textContent).toContain('你写的那句还没变成故事，无效的 API Key，在设置里换一个就接着写。');
        await show({ view: { phase: 'writing', episode: null, story: { ...story, episodes: [] }, trouble: 'AI 响应超时，请重试' } }); expect(host.textContent).toContain('《没有12号房》第 1 集还没写好，AI 响应超时，过一会儿自动再试。');
    });
    it('点了选项以后，焦点到刚填好的那句，读屏也听得出填对了', async () => {
        await show(); await click('ausgerechnet'); expect(document.activeElement!.textContent).toBe('Es ist ausgerechnet Zimmer 12.（填对了）');
    });
});
