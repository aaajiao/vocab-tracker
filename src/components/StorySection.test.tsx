import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import StorySection from './StorySection';
import type { StoryView } from '../hooks/useStory';
import type { Story } from '../services/story';
import { STORY_SCRIPTS } from '../services/storyScripts';
import type { Word } from '../types';

vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('../services/tts', () => ({ speakWord: vi.fn(), stopSpeaking: vi.fn() }));

const make = (id: string, text: string, meaning: string): Word => ({ id, word: text, meaning, language: 'de', example: '', exampleCn: '', category: '', date: '2026-09-23', timestamp: 1 });
const words = [make('a', 'flüstern', '低声说'), make('b', 'ausgerechnet', '偏偏'), make('c', 'auffallen', '引人注意'), make('d', 'knarren', '嘎吱作响'), make('e', 'schlafen', '睡觉'), make('f', 'pünktlich', '准时')];
const script = STORY_SCRIPTS[2];
const story: Story = { id: 'story-a', script, episodes: [
    { number: 1, language: 'de', readOn: '2027-03-09', content: { title: '下班以后', sentences: [{ text: 'Ein Zimmer zwölf gibt es nicht.', cn: '没有12号房。' }], gaps: [] } },
    { number: 2, language: 'de', readOn: null, content: { title: '三点来电', sentences: [
        { text: 'Um drei klingelt das Telefon.', cn: '三点，电话响了。' }, { text: 'Es ist ausgerechnet Zimmer 12.', cn: '偏偏是12号房。' },
        { text: 'Ich flüstere: „Guten Abend.“', cn: '我低声说：“晚上好。”' }, { text: 'Mir fällt etwas auf.', cn: '我注意到一件事。' }, { text: 'Jemand schnarcht.', cn: '有人在打呼噜。' }],
        gaps: [{ wordId: 'b', word: 'ausgerechnet', sentence: 1, parts: ['ausgerechnet'], cn: '偏偏' }, { wordId: 'a', word: 'flüstern', sentence: 2, parts: ['flüstere'], cn: '低声说' }, { wordId: 'c', word: 'auffallen', sentence: 3, parts: ['fällt', 'auf'], cn: '注意到' }] } }] };

describe('连载小故事', () => {
    let host: HTMLDivElement, root: Root;
    const calls = { choose: vi.fn(), wishFor: vi.fn(), finish: vi.fn(), cancelWish: vi.fn(), startWish: vi.fn(), dismiss: vi.fn(), keepDraft: vi.fn() }, grade = vi.fn(async () => true);
    beforeEach(() => {
        vi.clearAllMocks(); vi.useFakeTimers();
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    });
    afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });
    function Harness({ view = {}, library = words, place = 'home', folded, onOpen, onQuiet }: { view?: Partial<StoryView>; library?: Word[]; place?: 'home' | 'review'; folded?: boolean; onOpen?: () => void; onQuiet?: () => void }) {
        const [answers, setAnswers] = useState<Record<number, boolean>>({});
        const full: StoryView = { phase: 'reading', story, episode: story.episodes[1], answers, wish: null, wishReady: null, wishFailed: false, draft: '', past: [], declined: false, blocked: null, trouble: null, ...calls, answer: (gap, right) => setAnswers((before) => ({ ...before, [gap]: right })), ...view };
        return <StorySection place={place} view={full} words={library} gradeWord={grade} folded={folded} onOpen={onOpen} onQuiet={onQuiet} speakingId={null} setSpeakingId={() => {}} apiKey="" cachedKeys={new Set()} setCachedKeys={() => {}} />;
    }
    const show = async (props: Parameters<typeof Harness>[0] = {}) => { await act(async () => root.render(<Harness {...props} />)); };
    const none = { phase: 'none', story: null, episode: null } as const;
    const button = (text: string) => Array.from(host.querySelectorAll('button')).find((item) => (item.getAttribute('aria-label') || item.textContent)!.includes(text))!;
    const options = () => Array.from(host.querySelectorAll('[role=group] button')).map((item) => item.textContent);
    const click = async (text: string) => { await act(async () => { await vi.advanceTimersByTimeAsync(400); }); await act(async () => button(text).click()); };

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
    it('题已经摆出来时只说一声，点了才打开；今天不练了', async () => {
        const open = vi.fn(), quiet = vi.fn();
        await show({ folded: true, onOpen: open }); expect(host.textContent).toBe('《没有12号房》第 2 集写好了现在读'); await click('现在读'); expect(open).toHaveBeenCalledOnce();
        await show({ onQuiet: quiet }); await click('今天不练了'); expect(quiet).toHaveBeenCalledOnce();
    });
    it('挑一个：看过的排在后面，也能自己写一句，或以后再说', async () => {
        await show({ view: { ...none, past: [{ key: script.key, title: script.title }] } });
        expect(host.querySelectorAll('li')).toHaveLength(3); expect(host.textContent).not.toContain(script.title);
        await click(`还有 ${STORY_SCRIPTS.length - 3} 个`); expect(host.querySelector('li:last-child')!.textContent).toContain(`${script.title}看过`);
        await click(STORY_SCRIPTS[0].title); expect(calls.choose).toHaveBeenCalledWith(STORY_SCRIPTS[0]);
        await click('自己写一句'); expect(button('就讲这个').disabled).toBe(true);
        const area = host.querySelector('textarea')!; await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, ' 会说话的电梯 '); area.dispatchEvent(new Event('input', { bubbles: true })); });
        await click('就讲这个'); expect(calls.wishFor).toHaveBeenCalledWith('会说话的电梯');
        await click('以后再说'); expect(calls.dismiss).toHaveBeenCalledOnce();
    });
    it('首页上没有要说的就什么也不占', async () => {
        for (const view of [{ ...none, declined: true }, { ...none, blocked: 'key' }, { ...none, blocked: 'words' }, { phase: 'tomorrow', episode: null }, { phase: 'writing', episode: null }] as const) { await show({ view }); expect(host.innerHTML).toBe(''); }
        await show({ view: { phase: 'writing', episode: null, story: { ...story, episodes: [] } } }); expect(host.textContent).toContain('第 1 集正在写');
        await show({ view: { ...none, wish: '会说话的电梯', phase: 'writing' } }); await click('算了'); expect(calls.cancelWish).toHaveBeenCalledOnce();
        await show({ view: { ...none, wishFailed: true, declined: true } }); expect(host.querySelector('[role=alert]')!.textContent).toContain('换个说法');
    });
    it('复习页里还能换故事、翻看前面几集，写不了时说明原因', async () => {
        await show({ place: 'review' }); await click('看前面几集'); expect(host.querySelector('summary')!.textContent).toBe('第 1 集，共 10 集：下班以后');
        await click('换个故事'); expect(host.textContent).toContain('《没有12号房》读到第 1 集，换掉以后就不接着讲了'); await click('不换了'); expect(host.querySelector('[role=group]')).toBeTruthy();
        await show({ place: 'review', view: { ...none, blocked: 'key' } }); expect(host.textContent).toContain('在设置里填好 API Key');
        await show({ place: 'review', view: { ...none, declined: true } }); await click('每天一集小故事'); expect(host.querySelectorAll('li')).toHaveLength(3);
        await show({ place: 'review', view: { phase: 'ended', episode: null } }); expect(host.textContent).toContain('《没有12号房》讲完了，下一个想看哪个？');
    });
    it('没读到第 1 集就换也行；正在读的那个标出来，不说看过', async () => {
        await show({ place: 'review', view: { story: { ...story, episodes: [story.episodes[1]] }, past: [] } }); await click('换个故事'); expect(host.textContent).not.toContain('换掉以后就不接着讲了');
        await click(`还有 ${STORY_SCRIPTS.length - 3} 个`); expect(host.querySelector('li:last-child')!.textContent).toContain(`${script.title}正在读`);
        // 按钮没了，焦点交给刚出现的第一个
        expect(document.activeElement).toBe(host.querySelectorAll('li button')[3]);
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
        await show({ place: 'review', view: { wish: '会说话的电梯', wishReady: '会说话的电梯' } }); expect(button('看前面几集')).toBeTruthy(); expect(button('换个故事')).toBeUndefined();
        await show({ view: { phase: 'tomorrow', episode: null, wish: '会说话的电梯', wishReady: '会说话的电梯' } }); expect(host.textContent).toContain('《会说话的电梯》编好了，马上换过去。');
        await show({ view: { phase: 'tomorrow', episode: null, wish: '会说话的电梯', wishReady: '会说话的电梯', blocked: 'offline' } }); expect(host.textContent).toBe('《会说话的电梯》编好了，联网以后接着写。算了');
        await show({ view: { wishFailed: true, draft: '会说话的电梯' } }); expect(options()).toHaveLength(4); expect(host.textContent).toContain('你写的那句没写成故事');
        await click('算了'); expect(calls.dismiss).toHaveBeenCalledOnce();
        await click('改一改'); expect(host.querySelector('textarea')!.value).toBe('会说话的电梯'); await click('不换了'); expect(options()).toHaveLength(4);
    });
    it('读完以后焦点到接着出现的内容上，只移一次；什么也不剩时不会留到以后再抢', async () => {
        const typing = document.createElement('input'); document.body.append(typing); const section = () => host.querySelector('section[aria-label=连载小故事]');
        const last = { ...story.episodes[1], content: { ...story.episodes[1].content, gaps: [] } };
        await show({ view: { episode: last } }); calls.finish.mockImplementationOnce(() => root.render(<Harness view={{ phase: 'ended', episode: null }} />)); await click('读完了'); expect(host.textContent).toContain('下一个想看哪个'); expect(document.activeElement).toBe(section());
        typing.focus(); await show({ view: { phase: 'writing', episode: null, story: { ...story, id: 'other', episodes: [] } } }); expect(host.textContent).toContain('第 1 集正在写'); expect(document.activeElement).toBe(typing);
        await show({ view: { ...none } }); calls.dismiss.mockImplementationOnce(() => root.render(<Harness view={{ ...none, declined: true }} />)); await click('以后再说'); expect(host.innerHTML).toBe('');
        typing.focus(); await show({ folded: true }); expect(host.textContent).toContain('写好了'); expect(document.activeElement).toBe(typing); typing.remove();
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
        await show({ view: { phase: 'writing', episode: null, story: { ...story, episodes: [] }, trouble: 'AI 响应超时，请重试' } }); expect(host.textContent).toBe('《没有12号房》第 1 集还没写好，AI 响应超时，过一会儿自动再试。');
    });
    it('讲完了又挑不了下一个时也说一声；读不到云端时说清楚', async () => {
        await show({ place: 'review', view: { phase: 'ended', episode: null, blocked: 'offline' } }); expect(host.textContent).toContain('《没有12号房》讲完了。联网以后可以挑一个小故事');
        await show({ place: 'review', view: { ...none, blocked: 'unreachable' } }); expect(host.textContent).toContain('暂时读不到你的故事');
    });
    it('点了选项以后，焦点到刚填好的那句，读屏也听得出填对了', async () => {
        await show(); await click('ausgerechnet'); expect(document.activeElement!.textContent).toBe('Es ist ausgerechnet Zimmer 12.（填对了）');
    });
});
