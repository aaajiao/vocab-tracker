import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { LearningApiError } from './learningApi';
import { addEpisode, addGloss, answerGap, chooseStory, countStoryWriting, draftWish, dropWish, finishEpisode, forgetFailure, loadStory, lookUpWord, mayWriteStory, pickNext, prepareStory, readTold, startStory, syncStory, updateStory, watchStory, wishStory } from './storyStore';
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
let cloud: { id: string; key: string; title: string; script: unknown; episodes: Row[]; pick?: string }[];
const refuse = (status: number) => new LearningApiError('x', '不行', status);
const server = async (path: string, { method = 'GET', body = {} }: { method?: string; body?: unknown } = {}) => {
    const [, , id, part, number] = path.split('/'), story = cloud.find((entry) => entry.id === id);
    if (path === '/stories' && method === 'POST') {
        const { id: added, after } = body as { id: string; after: string | null }; if (cloud[0]?.id !== added && (cloud[0]?.id ?? null) !== after) throw refuse(409);
        if (!cloud.some((entry) => entry.id === added)) cloud.unshift({ ...body as typeof cloud[0], episodes: [] }); return { data: {} };
    }
    if (part === 'next' && story) { story.pick = (body as { pick: string }).pick; return { data: { picked: story.pick } }; }
    if (path === '/stories') return { data: { story: cloud[0] ?? null, next: cloud[0]?.pick ? { picked: cloud[0].pick } : null, past: cloud.slice(1).filter(({ episodes }) => episodes[0]?.read_on).map(({ id, key, title, episodes }) => ({ id, key, title, read: episodes.filter(({ read_on }) => read_on).length })),
        last_read_on: cloud.slice(1).flatMap(({ episodes }) => episodes.map(({ read_on }) => read_on ?? '')).sort().at(-1) || null } };
    if (!story) throw refuse(404);
    if (method === 'GET') return { data: { ...story, episodes: story.episodes.filter(({ read_on }) => read_on) } };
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
        forgetFailure(user); expect(loadStory(user).wishFailed).toBe(false);
        addEpisode(user, id, episode(1)); finishEpisode(user, 1, '2027-03-10'); chooseStory(user, colleague); expect(loadStory(user)).toMatchObject({ past: [{ id, key: cat.key, title: cat.title, read: 1 }], lastRead: '2027-03-10', draft: '会说话的电梯', story: { script: colleague, episodes: [] } });
        // 没读就换掉的不算看过；由那句话写成的故事选好以后，输入框清空
        draftWish(user, '另一句'); wishStory(user, '另一句'); chooseStory(user, cat); expect(loadStory(user)).toMatchObject({ past: [{ key: cat.key }], draft: '' });
    });
    it('自己挑的马上开讲，接上的等明天；备好的第一集只用在同一个故事上', () => {
        chooseStory(user, cat); const { id } = story(); expect(loadStory(user).eager).toBe(id);
        prepareStory(user, 'other', colleague, episode(1)); expect(loadStory(user).prepared).toBeNull(); prepareStory(user, id, colleague, episode(1));
        chooseStory(user, STORY_SCRIPTS[2], { wait: true }); expect(loadStory(user)).toMatchObject({ prepared: null, eager: null, story: { episodes: [] }, unsent: { episodes: [] } });
        prepareStory(user, story().id, colleague, episode(1)); chooseStory(user, colleague, { wait: true }); expect(loadStory(user)).toMatchObject({ prepared: null, eager: null, story: { script: colleague, episodes: [{ number: 1 }] }, unsent: { episodes: [1] } });
        startStory(user); expect(loadStory(user).eager).toBe(story().id);
    });
    it('点了接着讲哪个，讲完之前都能改；备好的不是那个就不要', () => {
        pickNext(user, cat.key); expect(loadStory(user).next).toBeNull(); chooseStory(user, cat); const { id } = story();
        prepareStory(user, id, colleague, episode(1)); pickNext(user, colleague.key); expect(loadStory(user)).toMatchObject({ next: { after: id, picked: colleague.key }, prepared: { script: colleague }, unsent: { pick: expect.stringMatching(/^2\d{3}-.*Z$/) } });
        pickNext(user, 'taxi'); expect(loadStory(user)).toMatchObject({ next: { picked: 'taxi' }, prepared: null });
        chooseStory(user, colleague); expect(loadStory(user).next).toBeNull(); expect(loadStory(user).unsent).not.toHaveProperty('pick');
    });
    it('点开看过的旧词记在这一集里；说了其实记得，再点开也不算', () => {
        chooseStory(user, cat); addEpisode(user, story().id, episode(1)); answerGap(user, 1, 0, true);
        lookUpWord(user, 1, 'a', true); lookUpWord(user, 1, 'b', true); lookUpWord(user, 1, 'b', false); lookUpWord(user, 1, 'b', true);
        expect(loadStory(user).progress).toMatchObject({ answers: { 0: true }, looked: { a: expect.stringContaining('T'), b: false } }); updateStory(user, (record) => ({ ...record, progress: { ...record.progress!, looked: { ...record.progress!.looked, a: '2027-03-09T08:00:00.000Z' } } }));
        // 隔天再点开，按这一次算；说过记得的不再改
        lookUpWord(user, 1, 'a', true); lookUpWord(user, 1, 'b', true); const { looked } = loadStory(user).progress!; expect(looked!.b).toBe(false); expect(looked!.a).not.toContain('2027-03-09'); answerGap(user, 1, 1, false); expect(loadStory(user).progress).toMatchObject({ answers: { 0: true, 1: false }, looked });
        lookUpWord(user, 2, 'c', true); expect(loadStory(user).progress).toEqual({ storyId: story().id, number: 2, answers: {}, looked: { c: expect.any(String) } });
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
        it('讲完以后一台接了下一个，另一台也知道昨天读到哪里；读过的随时翻得开', async () => {
            const phone = device(), mac = device();
            await phone(async () => { chooseStory(user, cat); addEpisode(user, story().id, episode(1)); finishEpisode(user, 1, '2027-03-10'); await syncStory(user); chooseStory(user, colleague, { wait: true }); await syncStory(user); });
            await mac(async () => {
                await syncStory(user); expect(loadStory(user)).toMatchObject({ story: { script: colleague }, lastRead: '2027-03-10', eager: null, past: [{ key: cat.key, read: 1 }] });
                const told = await readTold(user, loadStory(user).past[0].id!); expect(told).toMatchObject({ script: cat, episodes: [{ number: 1, readOn: '2027-03-10' }] });
                request.mockClear(); expect(await readTold(user, told.id)).toBe(told); expect(request).not.toHaveBeenCalled();
            });
        });
        it('在本机补上的释义，和云端对过以后还在；文字换成了别的设备写的那份就不留', async () => {
            const gloss = [[{ parts: ['Hallo'], base: 'hallo', cn: '你好' }]], phone = device(), mac = device();
            await phone(async () => { chooseStory(user, cat); addEpisode(user, story().id, episode(1)); await syncStory(user); addGloss(user, story().id, 1, [[], []]); expect(story().episodes[0].content.gloss).toBeUndefined(); addGloss(user, story().id, 1, gloss); await syncStory(user); expect(story().episodes[0].content.gloss).toEqual(gloss); });
            await mac(async () => { await syncStory(user); addEpisode(user, story().id, { ...episode(2), content: { ...episode(2).content, sentences: [{ text: 'Tschüss.', cn: '再见。' }] } }); await syncStory(user); });
            await phone(async () => { addEpisode(user, story().id, { ...episode(2), content: { ...episode(2).content, gloss } }); await syncStory(user); expect(story().episodes[1].content).toMatchObject({ sentences: [{ text: 'Tschüss.' }] }); expect(story().episodes[1].content.gloss).toBeUndefined(); });
        });
        it('在本机补上的释义，故事讲完以后翻回去看还在', async () => {
            const gloss = [[{ parts: ['Hallo'], base: 'hallo', cn: '你好' }]];
            chooseStory(user, cat); const { id } = story(); addEpisode(user, id, episode(1)); await syncStory(user); addGloss(user, id, 1, gloss); finishEpisode(user, 1, '2027-03-10'); await syncStory(user); chooseStory(user, colleague); await syncStory(user);
            expect((await readTold(user, id)).episodes[0].content.gloss).toEqual(gloss);
        });
        it('别的设备上讲完、自己接了下一个：这边写的那句跟着换过去；是人换的或新的已经读了就作废', async () => {
            const start = async () => { const phone = device(), mac = device(), short = { ...cat, beats: ['一'] }; cloud = [];
                await phone(async () => { chooseStory(user, short); addEpisode(user, story().id, episode(1)); await syncStory(user); wishStory(user, '电梯会说话'); });
                const after = async () => { let same = false; await phone(async () => { await syncStory(user); same = loadStory(user).wish?.after === story().id; }); return same; };
                return { mac, after }; };
            let { mac, after } = await start(); await mac(async () => { await syncStory(user); finishEpisode(user, 1, '2027-03-10'); await syncStory(user); chooseStory(user, colleague, { wait: true }); await syncStory(user); }); expect(await after()).toBe(true);
            ({ mac, after } = await start()); await mac(async () => { await syncStory(user); chooseStory(user, colleague); await syncStory(user); }); expect(await after()).toBe(false);
            ({ mac, after } = await start()); await mac(async () => { await syncStory(user); finishEpisode(user, 1, '2027-03-10'); await syncStory(user); chooseStory(user, colleague); addEpisode(user, story().id, episode(1)); finishEpisode(user, 1, '2027-03-10'); await syncStory(user); }); expect(await after()).toBe(false);
        });
        it('别的设备上讲完以后是用户自己挑的、自己写的：这边等着的那句不能把它顶掉', async () => {
            for (const chosen of [STORY_SCRIPTS[5], { ...colleague, key: '', title: '自己写的' }]) {
                const phone = device(), mac = device(); cloud = [];
                await phone(async () => { chooseStory(user, { ...cat, beats: ['一'] }); addEpisode(user, story().id, episode(1)); await syncStory(user); wishStory(user, '电梯会说话'); });
                await mac(async () => { await syncStory(user); finishEpisode(user, 1, '2027-03-10'); await syncStory(user); chooseStory(user, colleague, { wait: true }); await syncStory(user); chooseStory(user, chosen, { wait: true }); await syncStory(user); });
                await phone(async () => { await syncStory(user); expect(story().script.title).toBe(chosen.title); expect(loadStory(user).wish?.after).not.toBe(story().id); });
            }
        });
        describe('讲完接着讲哪个', () => {
            it('一台点了一句，另一台也看到；断网时点的，连上以后再传；后点的算数', async () => {
                const phone = device(), mac = device();
                await phone(async () => { chooseStory(user, cat); await syncStory(user); }); await mac(() => syncStory(user));
                await phone(async () => { pickNext(user, colleague.key); request.mockRejectedValueOnce(new TypeError('offline')); await expect(syncStory(user)).rejects.toThrow(); expect(loadStory(user).unsent.pick).toBeTruthy(); await syncStory(user); expect(loadStory(user).unsent).toEqual({ story: null, episodes: [], read: [] }); });
                await mac(async () => { await syncStory(user); expect(loadStory(user).next).toEqual({ after: story().id, picked: colleague.key }); prepareStory(user, story().id, colleague, episode(1)); pickNext(user, 'taxi'); await syncStory(user); });
                await phone(async () => { prepareStory(user, story().id, colleague, episode(1)); await syncStory(user); expect(loadStory(user)).toMatchObject({ next: { picked: 'taxi' }, prepared: null }); });
                // 换到下一个以后，点过的就过去了
                await mac(async () => { chooseStory(user, colleague); await syncStory(user); expect(loadStory(user).next).toBeNull(); }); await phone(async () => { await syncStory(user); expect(loadStory(user)).toMatchObject({ next: null, story: { script: colleague } }); });
            });
            it('传的时候又改点了别的一句，下次再传；服务端退回旧版本时留着，更新以后再传', async () => {
                chooseStory(user, cat); pickNext(user, colleague.key); let changed = false;
                request.mockImplementation(async (path: string, options?: { body?: { pick?: string } }) => { const reply = await server(path, options as never); if (options?.body?.pick && !changed) { changed = true; pickNext(user, 'taxi'); } return reply; });
                await syncStory(user); expect(loadStory(user)).toMatchObject({ next: { picked: 'taxi' }, unsent: { pick: expect.any(String) } }); await syncStory(user); expect(cloud[0].pick).toBe('taxi'); expect(loadStory(user).unsent.pick).toBeUndefined();
                request.mockImplementation(async (path: string, options?: { method?: string }) => { if (path.endsWith('/next')) throw refuse(404); const reply = await server(path, options as never) as { data: { next?: unknown } }; delete reply.data.next; return reply; });
                pickNext(user, colleague.key); await syncStory(user); expect(loadStory(user)).toMatchObject({ next: { picked: colleague.key }, unsent: { pick: expect.any(String) } });
                request.mockImplementation(server); await syncStory(user); expect(cloud[0].pick).toBe(colleague.key); expect(loadStory(user).next!.picked).toBe(colleague.key); expect(loadStory(user).unsent.pick).toBeUndefined();
            });
            it('旧版本的网页备下的不是点的那个：对的时候去掉；点的那句这里找不到时备的留着', async () => {
                chooseStory(user, cat); pickNext(user, colleague.key); await syncStory(user);
                updateStory(user, (record) => ({ ...record, prepared: { after: story().id, script: STORY_SCRIPTS[4], episode: episode(1) } })); await syncStory(user); expect(loadStory(user).prepared).toBeNull();
                pickNext(user, 'later'); prepareStory(user, story().id, STORY_SCRIPTS[4], episode(1)); await syncStory(user); expect(loadStory(user)).toMatchObject({ next: { picked: 'later' }, prepared: { script: STORY_SCRIPTS[4] } });
            });
            it('已经选中的再点一次也传上去：别的设备刚改点了别的，还是后点的算数', async () => {
                chooseStory(user, cat); pickNext(user, colleague.key); await syncStory(user); expect(loadStory(user).unsent.pick).toBeUndefined(); cloud[0].pick = 'taxi';
                pickNext(user, colleague.key); expect(loadStory(user).unsent.pick).toBeTruthy(); await syncStory(user); expect(cloud[0].pick).toBe(colleague.key); expect(loadStory(user).next!.picked).toBe(colleague.key);
            });
            it('点过一句又自己写：别的设备上接了点的那句，写的跟着换过去；写了以后在别处又点了别的，写的作废', async () => {
                for (const [before, later] of [[colleague.key, null], [STORY_SCRIPTS[7].key, null], [colleague.key, STORY_SCRIPTS[7].key], [null, STORY_SCRIPTS[7].key]]) {
                    const phone = device(), mac = device(); cloud = [];
                    await phone(async () => { chooseStory(user, { ...cat, beats: ['一'] }); addEpisode(user, story().id, episode(1)); if (before) pickNext(user, before); await syncStory(user); wishStory(user, '电梯会说话'); });
                    await mac(async () => { await syncStory(user); if (later) { pickNext(user, later); await syncStory(user); } });
                    await phone(() => syncStory(user));
                    await mac(async () => { finishEpisode(user, 1, '2027-03-10'); await syncStory(user); chooseStory(user, STORY_SCRIPTS.find(({ key }) => key === (later ?? before))!, { wait: true }); await syncStory(user); });
                    await phone(async () => { await syncStory(user); expect(loadStory(user).wish?.after === story().id).toBe(!later); });
                }
            });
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
