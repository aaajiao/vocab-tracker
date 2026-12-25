import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Word } from '../types';
import type { ReviewState } from '../services/srs';
import type { StoryEpisode } from '../services/story';
import { AI_CONTENT_ERROR } from '../services/openai';
import { STORY_SCRIPTS } from '../services/storyScripts';
import { loadStory } from '../services/storyStore';
import { useStory } from './useStory';

const { request, compose, script } = vi.hoisted(() => ({ request: vi.fn(), compose: vi.fn(), script: vi.fn() }));
vi.mock('../constants', async (original) => ({ ...await original<typeof import('../constants')>(), SENTENCE_WRITING_DELAY: 0 }));
vi.mock('../services/learningApi', async (original) => ({ ...await original<typeof import('../services/learningApi')>(), learningRequest: request }));
vi.mock('../services/story', async (original) => ({ ...await original<typeof import('../services/story')>(), composeEpisode: compose }));
vi.mock('../services/storyWriter', () => ({ writeScript: script }));
vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));

const [cat, colleague] = STORY_SCRIPTS;
const words: Word[] = Array.from({ length: 12 }, (_, index) => ({ id: `w${index}`, word: `Wort${index}`, meaning: '词', language: 'de', example: '', exampleCn: '', category: '', date: '2026-01-01', timestamp: 0 }));
const states = words.map(({ id }) => ({ wordId: id, due: '2020-01-01', reps: 0, lastReviewedAt: null }) as unknown as ReviewState);
const episode = (number: number): StoryEpisode => ({ number, language: 'de', readOn: null, content: { title: `第${number}集`, sentences: [], gaps: [{ wordId: `w${number}`, word: `Wort${number}`, sentence: 0, parts: ['x'], cn: '词' }] } });

describe('useStory', () => {
    let root: Root, current: ReturnType<typeof useStory>;
    type Props = Partial<Parameters<typeof useStory>[0]>;
    function Probe(props: Props) { current = useStory({ userId: 'user-a', words, states, day: '2027-03-10', ready: true, apiKey: 'sk-test', isOnline: true, ...props }); return null; }
    const show = async (props: Props = {}) => { await act(async () => root.render(<Probe {...props} />)); };
    const until = async (check: () => boolean) => { for (let turn = 0; turn < 100; turn++) { if (check()) return; await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2)); }); } throw new Error('没有等到'); };
    const rest = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    const count = () => loadStory('user-a').story?.episodes.length ?? 0;
    beforeEach(() => {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); localStorage.clear(); vi.resetAllMocks();
        // 云端照单全收，读取时说的就是本机这一份
        request.mockImplementation(async (path: string, options?: { method?: string; body?: { number: number } }) => {
            if (path.endsWith('/episodes')) return { data: { ...options!.body, read_on: null } };
            if (options?.method) return { data: {} };
            const { story, past } = loadStory('user-a'); if (!story) return { data: { story: null, past } };
            const { key, title, ...rest } = story.script;
            return { data: { story: { id: story.id, key, title, script: rest, episodes: story.episodes.map(({ number, language, content, readOn }) => ({ number, language, content, read_on: readOn })) }, past } };
        });
        compose.mockImplementation(async (story: { episodes: unknown[] }) => episode(story.episodes.length + 1));
        root = createRoot(document.createElement('div'));
    });
    afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); vi.useRealTimers(); });

    it('选了故事就在后台写两集，不多写；读完一集补一集，明天才给下一集', async () => {
        await show(); await until(() => current.blocked === null); expect(current).toMatchObject({ phase: 'none', episode: null });
        await rest(); expect(compose).not.toHaveBeenCalled();
        await act(async () => current.choose(cat)); await until(() => count() === 2);
        await rest(); expect(compose).toHaveBeenCalledTimes(2); expect(current).toMatchObject({ phase: 'reading', episode: { number: 1 } });
        // 第二集不再用第一集里还没读的词
        expect([...compose.mock.calls[1][1].exclude]).toEqual(['w1']);
        act(() => current.answer(0, true)); expect(current.answers).toEqual({ 0: true });
        await act(async () => current.finish()); expect(current).toMatchObject({ phase: 'tomorrow', episode: null, answers: {} });
        await until(() => count() === 3); await show({ day: '2027-03-11' }); expect(current).toMatchObject({ phase: 'reading', episode: { number: 2 }, answers: {} });
    });
    it('没有 Key、离线或词太少时不写，并说明为什么', async () => {
        await show({ apiKey: '' }); expect(current.blocked).toBe('key'); await show({ isOnline: false }); expect(current.blocked).toBe('offline');
        await show({ states: states.slice(1) }); await until(() => current.blocked === 'words'); await act(async () => current.choose(cat));
        await rest(); expect(compose).not.toHaveBeenCalled(); expect(current.phase).toBe('writing');
        await show(); await until(() => count() === 2);
    });
    it('云端连不上时不写：别的设备可能已经写好了', async () => {
        const online = request.getMockImplementation()!; request.mockRejectedValue(new TypeError('offline'));
        await show(); await act(async () => current.choose(cat)); await rest();
        expect(compose).not.toHaveBeenCalled(); expect(current).toMatchObject({ blocked: 'loading', phase: 'writing' });
        // 换了 Key 就不再等
        request.mockImplementation(online); await show({ apiKey: 'sk-new' }); await until(() => count() === 2); expect(compose.mock.calls[0][2]).toBe('sk-new');
    });
    it('服务不可用时先停下来；写得不合格的重写，一天到上限为止', async () => {
        compose.mockResolvedValue('unavailable'); await show(); await act(async () => current.choose(cat)); await until(() => compose.mock.calls.length > 0);
        await rest(); expect(compose).toHaveBeenCalledOnce(); expect(loadStory('user-a').writing.count).toBe(0);
        compose.mockResolvedValue('unfit'); await show({ apiKey: 'sk-new' }); await until(() => current.blocked === 'limit');
        await rest(); expect(compose).toHaveBeenCalledTimes(9); expect(count()).toBe(0);
    });
    it('写到一半换了故事，写好的旧一集不要', async () => {
        let finish!: (value: StoryEpisode) => void; compose.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await show(); await act(async () => current.choose(cat)); await until(() => compose.mock.calls.length > 0);
        const wanted = compose.mock.calls[0][3] as () => boolean; expect(wanted()).toBe(true);
        await act(async () => current.choose(colleague)); expect(wanted()).toBe(false);
        await act(async () => finish(episode(1))); await until(() => count() === 2);
        expect(compose.mock.calls.slice(1).every(([story]) => story.script.key === colleague.key)).toBe(true);
    });
    it('自己写的一句先变成剧本，再接着写第一集', async () => {
        script.mockResolvedValue({ ...cat, key: '', title: '会说话的电梯' });
        await show(); await act(async () => current.wishFor('电梯会说话')); expect(current).toMatchObject({ phase: 'writing', wish: '电梯会说话' });
        await until(() => count() === 2); expect(script).toHaveBeenCalledOnce(); expect(current).toMatchObject({ wish: null, phase: 'reading', story: { script: { title: '会说话的电梯' } } });
    });
    it('那句话两次都变不成剧本就请用户换一句，原来的故事还在', async () => {
        await show(); await act(async () => current.choose(cat)); await until(() => count() === 2);
        script.mockImplementation(async (_wish: string, _key: string, onError: (message: string) => void) => { onError(AI_CONTENT_ERROR); return null; });
        await act(async () => current.wishFor('嗯')); await until(() => current.wishFailed);
        expect(script).toHaveBeenCalledTimes(2); expect(current).toMatchObject({ wish: null, phase: 'reading', story: { script: { key: cat.key } } });
        act(() => current.dismiss()); expect(current).toMatchObject({ wishFailed: false, declined: false });
    });
    it('等那句话变成剧本时可以不等了；写好以后也不会冒出来', async () => {
        let finish!: (value: unknown) => void; script.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await show(); await act(async () => current.wishFor('电梯会说话')); await until(() => script.mock.calls.length > 0);
        act(() => current.cancelWish()); await act(async () => finish({ ...cat, key: '' })); await rest();
        expect(current).toMatchObject({ phase: 'none', wish: null, story: null });
    });
    it('换了账号就换成那个账号的，不写上一个的', async () => {
        await show({ apiKey: '' }); await act(async () => current.choose(cat)); await show({ userId: 'user-b' }); await rest();
        expect(current).toMatchObject({ phase: 'none', story: null }); expect(compose).not.toHaveBeenCalled();
    });
    it('点了以后再说就不再主动问', async () => {
        await show(); act(() => current.dismiss()); expect(current.declined).toBe(true);
    });
});
