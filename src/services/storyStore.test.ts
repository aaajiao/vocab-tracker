import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { LearningApiError } from './learningApi';
import { addEpisode, answerGap, chooseStory, countStoryWriting, dismissStories, draftWish, dropWish, finishEpisode, loadStory, mayWriteStory, syncStory, watchStory, wishStory } from './storyStore';
import { STORY_SCRIPTS } from './storyScripts';
import { STORAGE_KEYS } from '../constants';
import type { StoryEpisode } from './story';

const request = vi.hoisted(() => vi.fn());
vi.mock('./learningApi', async (original) => ({ ...await original<typeof import('./learningApi')>(), learningRequest: request }));
vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));

const user = 'user-a', [cat, colleague] = STORY_SCRIPTS;
const episode = (number: number, title = `第${number}集`, readOn: string | null = null): StoryEpisode => ({ number, language: 'de', readOn, content: { title, sentences: [{ text: 'Hallo.', cn: '你好。' }], gaps: [] } });
/** 一个够用的云端：同一集以先存进来的为准，哪天读完的也是。 */
type Row = { number: number; language: 'de' | 'en'; content: StoryEpisode['content']; read_on: string | null };
let cloud: { id: string; key: string; title: string; script: unknown; episodes: Row[] }[];
const refuse = (status: number) => new LearningApiError('x', '不行', status);
const server = async (path: string, { method = 'GET', body = {} }: { method?: string; body?: unknown } = {}) => {
    const [, , id, , number] = path.split('/'), story = cloud.find((entry) => entry.id === id);
    if (path === '/stories' && method === 'POST') {
        const { id: added, after } = body as { id: string; after: string | null }; if (cloud[0]?.id !== added && (cloud[0]?.id ?? null) !== after) throw refuse(409);
        if (!cloud.some((entry) => entry.id === added)) cloud.unshift({ ...body as typeof cloud[0], episodes: [] }); return { data: {} };
    }
    if (path === '/stories') return { data: { story: cloud[0] ?? null, past: cloud.slice(1).filter(({ episodes }) => episodes[0]?.read_on).map(({ key, title }) => ({ key, title })) } };
    if (!story) throw refuse(404);
    if (method === 'POST') { const row = body as Row; let saved = story.episodes.find((entry) => entry.number === row.number); if (!saved) story.episodes.push(saved = { ...row, read_on: null }); return { data: { ...saved } }; }
    const row = story.episodes.find((entry) => entry.number === Number(number))!; row.read_on ??= (body as { read_on: string }).read_on; return { data: row };
};
const story = () => loadStory(user).story!, KEY = `${STORAGE_KEYS.STORY}:${user}`;

describe('小故事的保存', () => {
    beforeEach(() => { localStorage.clear(); cloud = []; request.mockReset().mockImplementation(server); });
    afterEach(() => vi.useRealTimers());

    it('选、写、答、读完都留在本机，换账号看不到', () => {
        chooseStory(user, cat); addEpisode(user, story().id, episode(1)); answerGap(user, 1, 0, true); answerGap(user, 1, 0, false); answerGap(user, 1, 1, false); finishEpisode(user, 1, '2027-03-10');
        expect(loadStory(user)).toMatchObject({ story: { script: cat, episodes: [{ number: 1, readOn: '2027-03-10' }] }, progress: { number: 1, answers: { 0: true, 1: false } }, unsent: { story: { after: null }, episodes: [1], read: [1] } });
        // 换个账号用过再回来，没传上去的还在
        expect(loadStory('user-b').story).toBeNull(); chooseStory('user-b', colleague); expect(loadStory(user).unsent.episodes).toEqual([1]);
        // 隔着写好的一集不收，读完的日期不改
        addEpisode(user, story().id, episode(3)); addEpisode(user, 'other', episode(2)); finishEpisode(user, 1, '2027-03-11');
        expect(story().episodes).toHaveLength(1); expect(story().episodes[0].readOn).toBe('2027-03-10');
    });
    it('换一个故事时读过的记作看过；自己写的一句变不成时原来的故事和那句话都还在', () => {
        chooseStory(user, cat); const { id } = story(); wishStory(user, '会说话的电梯'); expect(loadStory(user)).toMatchObject({ wish: { text: '会说话的电梯', after: id }, story: { script: cat } });
        dropWish(user, true); expect(loadStory(user)).toMatchObject({ wish: null, wishFailed: true, draft: '会说话的电梯', story: { script: cat } });
        dismissStories(user, false); expect(loadStory(user)).toMatchObject({ wishFailed: false, declined: false });
        dismissStories(user, true); addEpisode(user, id, episode(1)); finishEpisode(user, 1, '2027-03-10'); chooseStory(user, colleague); expect(loadStory(user)).toMatchObject({ past: [{ key: cat.key, title: cat.title }], declined: false, draft: '会说话的电梯', story: { script: colleague, episodes: [] } });
        // 没读就换掉的不算看过；由那句话写成的故事选好以后，输入框清空
        draftWish(user, '另一句'); wishStory(user, '另一句'); chooseStory(user, cat); expect(loadStory(user)).toMatchObject({ past: [{ key: cat.key }], draft: '' });
    });
    it('本机存储写不进去时，这次打开期间照样有效', () => {
        const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
        chooseStory(user, cat); expect(story().script.key).toBe(cat.key);
        save.mockRestore(); addEpisode(user, story().id, episode(1)); expect(JSON.parse(localStorage.getItem(KEY)!).story.episodes).toHaveLength(1);
    });
    it('别的窗口改动时也通知', () => {
        const heard = vi.fn(), stop = watchStory(heard); chooseStory(user, cat); expect(heard).toHaveBeenCalledOnce();
        window.dispatchEvent(new StorageEvent('storage', { key: KEY })); window.dispatchEvent(new StorageEvent('storage', { key: 'other' })); expect(heard).toHaveBeenCalledTimes(2);
        stop(); chooseStory(user, colleague); expect(heard).toHaveBeenCalledTimes(2);
    });
    it('一天写到上限就停，第二天再来', () => {
        vi.useFakeTimers({ now: new Date('2027-03-10T10:00:00') });
        for (let count = 0; count < 10; count++) { expect(mayWriteStory(user)).toBe(true); countStoryWriting(user); }
        expect(mayWriteStory(user)).toBe(false); countStoryWriting(user, -1); expect(mayWriteStory(user)).toBe(true); countStoryWriting(user); expect(mayWriteStory(user)).toBe(false); vi.setSystemTime(new Date('2027-03-11T08:00:00')); expect(mayWriteStory(user)).toBe(true);
    });

    describe('手机和电脑读同一个', () => {
        /** 另一台设备：各有各的本机记录，共用同一个云端。 */
        const device = () => { let saved: string | null = null; return async <T>(use: () => T | Promise<T>) => { if (saved) localStorage.setItem(KEY, saved); else localStorage.removeItem(KEY); const result = await use(); saved = localStorage.getItem(KEY); return result; }; };
        it('一台选好、写好、读完，另一台接着读；答到一半的只留在本机', async () => {
            const phone = device(), mac = device();
            await phone(async () => { chooseStory(user, cat); addEpisode(user, story().id, episode(1)); addEpisode(user, story().id, episode(2)); answerGap(user, 1, 0, true); await syncStory(user); expect(loadStory(user)).toMatchObject({ unsent: { story: null, episodes: [], read: [] }, checked: true, progress: { answers: { 0: true } } }); });
            await mac(async () => { expect(loadStory(user).checked).toBe(false); await syncStory(user); expect(story()).toMatchObject({ script: cat, episodes: [{ number: 1, readOn: null }, { number: 2 }] }); expect(loadStory(user).progress).toBeNull(); finishEpisode(user, 1, '2027-03-10'); await syncStory(user); });
            await phone(async () => { await syncStory(user); expect(story().episodes[0].readOn).toBe('2027-03-10'); });
        });
        it('两台同时写了同一集，以先存到云端的为准', async () => {
            const phone = device(), mac = device();
            await phone(async () => { chooseStory(user, cat); await syncStory(user); }); await mac(() => syncStory(user));
            await phone(() => { addEpisode(user, story().id, { ...episode(1, '手机写的'), content: { title: '手机写的', sentences: [{ text: 'Guten Tag.', cn: '你好。' }], gaps: [] } }); answerGap(user, 1, 0, true); }); await mac(async () => { addEpisode(user, story().id, episode(1, '电脑写的')); await syncStory(user); });
            await phone(async () => { await syncStory(user); expect(story().episodes.map(({ content }) => content.title)).toEqual(['电脑写的']); expect(loadStory(user).progress).toBeNull(); });
        });
        it('没网时读完的，连上以后再传；中途断了下次接着传，不会重复', async () => {
            chooseStory(user, cat); addEpisode(user, story().id, episode(1)); finishEpisode(user, 1, '2027-03-10');
            request.mockRejectedValueOnce(new TypeError('offline')); await expect(syncStory(user)).rejects.toThrow(); expect(loadStory(user).unsent.story).toEqual({ after: null });
            let calls = 0; request.mockImplementation(async (path: string, options: never) => { const reply = await server(path, options); if (++calls === 2) throw new TypeError('回应丢了'); return reply; });
            await expect(syncStory(user)).rejects.toThrow(); expect(loadStory(user).unsent).toEqual({ story: null, episodes: [1], read: [1] });
            await syncStory(user); expect(loadStory(user).unsent).toEqual({ story: null, episodes: [], read: [] }); expect(cloud[0].episodes).toHaveLength(1); expect(cloud[0].episodes[0].read_on).toBe('2027-03-10');
        });
        it('同步途中又选了新的故事，不会被旧的盖掉', async () => {
            chooseStory(user, cat); const first = story().id;
            request.mockImplementation(async (path: string, options?: { method?: string }) => { const reply = await server(path, options as never); if (path === '/stories' && !options?.method) chooseStory(user, colleague); return reply; });
            await syncStory(user); expect(story().script.key).toBe(colleague.key); expect(loadStory(user).unsent.story).toEqual({ after: first });
            request.mockImplementation(server); await syncStory(user); expect(story().script.key).toBe(colleague.key); expect(cloud.map(({ key }) => key)).toEqual([colleague.key, cat.key]); expect(loadStory(user).past).toEqual([]);
        });
        it('传的途中又换了一个，下一次接在刚传上去的后面', async () => {
            chooseStory(user, cat); const first = story().id;
            request.mockImplementation(async (path: string, options?: { method?: string }) => { const reply = await server(path, options as never); if (options?.method === 'POST' && story().id === first) chooseStory(user, colleague); return reply; });
            await syncStory(user); expect(loadStory(user).unsent.story).toEqual({ after: first }); await syncStory(user); expect(cloud.map(({ key }) => key)).toEqual([colleague.key, cat.key]); expect(story().script.key).toBe(colleague.key);
        });
        it('没网时选的，连上以后发现别的设备上正读着一个：不盖掉那一个', async () => {
            const phone = device(), mac = device();
            await phone(() => syncStory(user)); await mac(async () => { chooseStory(user, cat); addEpisode(user, story().id, episode(1)); finishEpisode(user, 1, '2027-03-10'); await syncStory(user); });
            await phone(async () => { chooseStory(user, colleague); await syncStory(user); expect(loadStory(user)).toMatchObject({ story: { script: cat, episodes: [{ readOn: '2027-03-10' }] }, unsent: { story: null } }); });
            expect(cloud).toHaveLength(1);
            // 看到了再换就可以
            await phone(async () => { chooseStory(user, colleague); await syncStory(user); expect(loadStory(user)).toMatchObject({ story: { script: colleague }, past: [{ key: cat.key }] }); });
        });
        it('云端已经换成别的故事时跟着换，旧故事没传上去的不再传', async () => {
            const phone = device(), mac = device();
            await phone(async () => { chooseStory(user, cat); await syncStory(user); }); await mac(async () => { await syncStory(user); chooseStory(user, colleague); await syncStory(user); });
            await phone(async () => { addEpisode(user, story().id, episode(1)); answerGap(user, 1, 0, true); await syncStory(user); expect(loadStory(user)).toMatchObject({ story: { script: colleague, episodes: [] }, unsent: { episodes: [] }, progress: null }); });
        });
        it('云端不收的一集不会卡住后面的', async () => {
            chooseStory(user, cat); await syncStory(user); addEpisode(user, story().id, episode(1));
            request.mockImplementation(async (path: string, options: never) => { if (path.endsWith('/episodes')) throw refuse(400); return server(path, options); });
            await syncStory(user); expect(loadStory(user).unsent.episodes).toEqual([]); expect(story().episodes).toEqual([]);
            request.mockImplementation(async (path: string, options?: { method?: string }) => { if (options?.method) throw refuse(400); return server(path); });
            chooseStory(user, colleague); await syncStory(user); expect(story().script.key).toBe(cat.key);
        });
        it('没有变化时不通知，免得页面白白重画', async () => {
            chooseStory(user, cat); await syncStory(user); const heard = vi.fn(), stop = watchStory(heard); await syncStory(user); expect(heard).not.toHaveBeenCalled(); stop();
        });
    });
});
