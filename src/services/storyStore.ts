// 连载小故事的保存：本机留一份，离线也能读；云端一份，手机和电脑接着读同一个故事。
// 每次改动都重新读一遍再写，几个窗口同时开着也不会互相盖掉。
import type { StoryScript, StoryWord } from '../types';
import { STORAGE_KEYS } from '../constants';
import { learningRequest, LearningApiError } from './learningApi';
import { nextLines, type Story, type StoryEpisode } from './story';

/** 读过的故事。id 和 read 在旧版本存下的记录里没有，和云端对过就补上。 */
export interface ToldTitle { id?: string; key: string; title: string; read?: number }
export interface StoryRecord {
    userId: string;
    story: Story | null;
    /** 以前读过的，最近的在前：挑下一个时标出来，也能翻回去看。read 是读到第几集。 */
    past: ToldTitle[];
    /** 以前那些故事最后一次是哪天读的。一个故事讲完的当天不接着讲下一个，一天只读一集。 */
    lastRead: string | null;
    /** 用户自己挑的，或点了「现在就看」的那个故事：不用等到明天。 */
    eager: string | null;
    /** 手上这个（after）讲完以后接着讲哪个：用户点的那一句（剧本的 key）。没点就没有。 */
    next: { after: string; picked: string } | null;
    /** 手上这个（after）快讲完时，先备好下一个的第一集。pick 是备的时候点了哪一句。 */
    prepared: { after: string; script: StoryScript; episode: StoryEpisode; pick?: string | null } | null;
    /** 自己写的一句话。after 是写的时候手上那个故事，picked 是那时已经点了接着讲哪一句；script 是编好的剧本，等今天这一集读完再换过去。 */
    wish: { text: string; after: string | null; picked?: string | null; script?: StoryScript } | null;
    /** 上一句没写成，请用户换一句。 */
    wishFailed: boolean;
    /** 在这台设备上补的释义（云端存下的内容不能改），键是「故事 id-第几集」。故事讲完以后翻回去看还用得上。 */
    glosses: Record<string, StoryWord[][]>;
    /** 输入框里的那句。没写成、不等了或去查了个词，回来还在。 */
    draft: string;
    /** 还没存到云端的：故事本身（after 是选它的时候云端那个）、第几集、哪几集读完了、点了接着讲哪个（pick 是什么时候点的）。 */
    unsent: { story: { after: string | null } | null; episodes: number[]; read: number[]; pick?: string };
    /** 正在读的一集里各个空答得怎样，按空的位置记。looked 是点开看过意思的、早就存过的词（id）：什么时候没想起来的，读完时记进复习；false 是用户说其实记得。 */
    progress: { storyId: string; number: number; answers: Record<number, boolean>; looked?: Record<string, string | false> } | null;
    /** 和云端对过至少一次。没对过时不问「想看哪个」：别的设备上可能正读着一个。 */
    checked: boolean;
    /** 今天请求了几次 AI，防止反复重写。 */
    writing: { day: string; count: number };
}
const empty = (userId: string): StoryRecord => ({ userId, story: null, past: [], lastRead: null, eager: null, next: null, prepared: null, wish: null, wishFailed: false, glosses: {}, draft: '', unsent: { story: null, episodes: [], read: [] }, progress: null, checked: false, writing: { day: '', count: 0 } });

/** 每个账号各存一份：换个账号登录不能盖掉前一个还没传上去的进度。 */
const keyOf = (userId: string) => `${STORAGE_KEYS.STORY}:${userId}`;
/** 存不进本机时，至少在本次打开期间有效。 */
let unsaved: StoryRecord | null = null;
export function loadStory(userId: string): StoryRecord {
    if (unsaved?.userId === userId) return unsaved;
    try {
        const saved = JSON.parse(localStorage.getItem(keyOf(userId)) || 'null') as StoryRecord | null;
        if (saved?.userId === userId) return { ...empty(userId), ...saved };
    } catch { /* 当作还没有 */ }
    return empty(userId);
}
const listeners = new Set<() => void>();
export function updateStory(userId: string, change: (record: StoryRecord) => StoryRecord): StoryRecord {
    const before = loadStory(userId), next = change(before);
    if (next === before) return before;
    try { localStorage.setItem(keyOf(userId), JSON.stringify(next)); unsaved = null; } catch { unsaved = next; }
    listeners.forEach((listener) => listener());
    return next;
}
/** 本窗口或别的窗口改动时通知。 */
export function watchStory(listener: () => void): () => void {
    const onStorage = (event: StorageEvent) => { if (event.key === null || event.key.startsWith(STORAGE_KEYS.STORY)) listener(); };
    listeners.add(listener);
    window.addEventListener('storage', onStorage);
    return () => { listeners.delete(listener); window.removeEventListener('storage', onStorage); };
}

/** 读过至少一集的才算看过。 */
const seen = (story: Story | null): ToldTitle[] => {
    const read = story?.episodes.filter(({ readOn }) => readOn).length;
    return story && read ? [{ id: story.id, key: story.script.key, title: story.script.title, read }] : [];
};
const lastReadIn = (story: Story | null) => story?.episodes.reduce<string | null>((latest, { readOn }) => readOn && readOn > (latest ?? '') ? readOn : latest, null) ?? null;
/** 换成这个故事。wait：今天已经读过一集，这个等到明天才开讲。第一集已经备好的直接用上。 */
export function chooseStory(userId: string, script: StoryScript, { wait = false }: { wait?: boolean } = {}): void {
    updateStory(userId, (record) => {
        const id = crypto.randomUUID(), last = lastReadIn(record.story);
        const ready = script.key && record.prepared?.script.key === script.key ? [record.prepared.episode] : [];
        return { ...record, wish: null, wishFailed: false, progress: null, draft: record.wish ? '' : record.draft,
            // 连着换了两次、前一个还没传上去：云端那个还是最初的
            unsent: { story: record.unsent.story ?? { after: record.story?.id ?? null }, episodes: ready.map(({ number }) => number), read: [] },
            past: [...seen(record.story), ...record.past],
            lastRead: last && last > (record.lastRead ?? '') ? last : record.lastRead,
            eager: wait ? null : id, next: null, prepared: null,
            story: { id, script, episodes: ready } };
    });
}
/** 不等到明天了。 */
export function startStory(userId: string): void {
    updateStory(userId, (record) => record.story ? { ...record, eager: record.story.id } : record);
}
/** 手上这个还没讲完，先把下一个备好。 */
export function prepareStory(userId: string, after: string, script: StoryScript, episode: StoryEpisode): void {
    updateStory(userId, (record) => record.story?.id === after ? { ...record, prepared: { after, script, episode, pick: record.next?.picked ?? null } } : record);
}
/** 备好的第一集若不是点的那个故事的，就不要了。点的那句这台设备上找不到（剧本还是旧的）时，备的本来就是别的，留着。 */
const fitting = (record: StoryRecord): StoryRecord => {
    const { next, prepared } = record;
    return prepared && next?.after === prepared.after && next.picked !== prepared.script.key && next.picked !== prepared.pick ? { ...record, prepared: null } : record;
};
/** 手上这个讲完以后接着讲哪个，点过的那一句。 */
const pickedOf = ({ story, next }: StoryRecord) => story && next?.after === story.id ? next.picked : null;
/** 三句话里点了这一句。讲完之前都能改。已经选中的再点一次也记下时间：别的设备上可能刚改点了别的，这边还不知道。 */
export function pickNext(userId: string, key: string): void {
    updateStory(userId, (record) => record.story
        ? fitting({ ...record, next: { after: record.story.id, picked: key }, unsent: { ...record.unsent, pick: new Date().toISOString() } }) : record);
}
export function wishStory(userId: string, text: string): void {
    updateStory(userId, (record) => ({ ...record, wish: { text, after: record.story?.id ?? null, picked: pickedOf(record) }, draft: text, wishFailed: false }));
}
/** 剧本编好了，可是今天这一集还摊开着：先留着，不把读到一半的换掉。 */
export function keepScript(userId: string, script: StoryScript): void {
    updateStory(userId, (record) => record.wish ? { ...record, wish: { ...record.wish, script } } : record);
}
/** 一句话没写成故事（failed），或用户不等了。原来正在读的故事还在，那句话也留着。 */
export function dropWish(userId: string, failed: boolean): void {
    updateStory(userId, (record) => ({ ...record, wish: null, wishFailed: failed }));
}
export function draftWish(userId: string, draft: string): void {
    updateStory(userId, (record) => record.draft === draft ? record : { ...record, draft });
}
/** 不再提没写成的那句。 */
export function forgetFailure(userId: string): void {
    updateStory(userId, (record) => record.wishFailed ? { ...record, wishFailed: false } : record);
}
export function addEpisode(userId: string, storyId: string, episode: StoryEpisode): void {
    updateStory(userId, (record) => record.story?.id !== storyId || record.story.episodes.length !== episode.number - 1 ? record
        : { ...record, story: { ...record.story, episodes: [...record.story.episodes, episode] }, unsent: { ...record.unsent, episodes: [...record.unsent.episodes, episode.number] } });
}
/** 补上点词看的释义。云端存下的内容不能改，补的只留在这台设备上。 */
export function addGloss(userId: string, storyId: string, number: number, gloss: StoryWord[][]): void {
    updateStory(userId, (record) => record.story?.id !== storyId || record.story.episodes.find((episode) => episode.number === number)?.content.sentences.length !== gloss.length ? record
        : { ...record, glosses: { ...record.glosses, [`${storyId}-${number}`]: gloss },
            story: { ...record.story, episodes: record.story.episodes.map((episode) => episode.number === number ? { ...episode, content: { ...episode.content, gloss } } : episode) } });
}
export function answerGap(userId: string, number: number, gap: number, right: boolean): void {
    updateStory(userId, (record) => {
        if (!record.story) return record;
        const before = progressOf(record, number);
        return gap in before.answers ? record : { ...record, progress: { ...before, answers: { ...before.answers, [gap]: right } } };
    });
}
const progressOf = ({ story, progress }: StoryRecord, number: number) => progress && progress.storyId === story?.id && progress.number === number ? progress : { storyId: story!.id, number, answers: {} };
/** 点开了一个早就存过的词，记最后一次：隔天接着读同一集、中间又在复习里答过的，再点开还算。forgot 是 false：用户说其实记得，之后再点开也不算。 */
export function lookUpWord(userId: string, number: number, wordId: string, forgot: boolean): void {
    updateStory(userId, (record) => {
        if (!record.story) return record;
        const before = progressOf(record, number);
        return before.looked?.[wordId] === false ? record : { ...record, progress: { ...before, looked: { ...before.looked, [wordId]: forgot && new Date().toISOString() } } };
    });
}
export function finishEpisode(userId: string, number: number, day: string): void {
    updateStory(userId, (record) => record.story?.episodes.some((episode) => episode.number === number && !episode.readOn)
        ? { ...record, unsent: { ...record.unsent, read: [...record.unsent.read, number] }, story: { ...record.story, episodes: record.story.episodes.map((episode) => episode.number === number ? { ...episode, readOn: day } : episode) } } : record);
}

/** 一天最多写这么多回，中途停下的也算。平时一天写一集，这是防止反复重写的上限。 */
const DAILY_LIMIT = 10;
export function mayWriteStory(userId: string): boolean {
    const { writing } = loadStory(userId);
    return writing.day !== new Date().toDateString() || writing.count < DAILY_LIMIT;
}
/** 发出去之前就记，写到一半关掉页面的也算；服务连不上、没写成的再退回来（-1）。 */
export function countStoryWriting(userId: string, change: 1 | -1 = 1): void {
    const day = new Date().toDateString();
    updateStory(userId, (record) => ({ ...record, writing: { day, count: Math.max(0, (record.writing.day === day ? record.writing.count : 0) + change) } }));
}

// ---- 云端 ----

interface EpisodeRow { number: number; language: 'en' | 'de'; content: StoryEpisode['content']; read_on: string | null }
interface StoryRow { id: string; key: string; title: string; script: Omit<StoryScript, 'key' | 'title'>; episodes: EpisodeRow[] }
const fromRow = ({ number, language, content, read_on }: EpisodeRow): StoryEpisode => ({ number, language, content, readOn: read_on });
const byNumber = (a: StoryEpisode, b: StoryEpisode) => a.number - b.number;
/** 是不是同一份文字。两台设备写了同一集时以云端的为准，换掉之后各个空都不同了，填过的不能照搬。 */
const sameText = (a: StoryEpisode, b: StoryEpisode) => a.content.sentences.length === b.content.sentences.length && a.content.sentences.every(({ text }, index) => text === b.content.sentences[index].text);
/** 云端那份没有释义、这台设备上补过的，留着补的。 */
const keptGloss = (episode: StoryEpisode, mine: StoryEpisode | undefined): StoryEpisode => episode.content.gloss || !mine?.content.gloss || !sameText(episode, mine) ? episode : { ...episode, content: { ...episode.content, gloss: mine.content.gloss } };
/** 用云端的几集换掉本机的之后，正在读的那一集若变成了另一份，就从头填起。 */
const keptProgress = ({ progress, story }: StoryRecord, episodes: StoryEpisode[]): StoryRecord['progress'] => {
    const before = story?.episodes.find(({ number }) => number === progress?.number), after = episodes.find(({ number }) => number === progress?.number);
    return before && after && !sameText(before, after) ? null : progress;
};

/** 内容不合要求，或云端已经没有这个故事：再发多少次都一样，以云端为准。 */
const refused = (error: unknown) => error instanceof LearningApiError && [400, 404, 409, 413].includes(error.status);

/**
 * 别的设备上读完了最后一集，自己接了下一个：这边写的那句还等着，跟着换到新的这个后面。返回讲完的那个。
 * 用户在那边自己挑的、自己写的不算，写了这句以后又点了别的也不算，不能拿这句顶掉：只认本来就该接的那一个（点过的那句，没点就按次序），还没开始读。
 */
const followed = async (record: StoryRecord, now: StoryRow | null, past: ToldTitle[]): Promise<string | null> => {
    const { story, wish } = record, picked = pickedOf(record);
    if (!story || !now?.key || wish?.after !== story.id || now.id === story.id || now.episodes.some(({ read_on }) => read_on)) return null;
    if (!past.some(({ id, read }) => id === story.id && (read ?? 0) >= story.script.beats.length)) return null;
    if (picked !== (wish.picked ?? null)) return null;
    // 读不到剧本就当不是，那句话还留在输入框里
    const scripts = await import('./storyScripts').then(({ STORY_SCRIPTS }) => STORY_SCRIPTS, () => null);
    return scripts && (scripts.find(({ key }) => key === picked) ?? nextLines(scripts, story.script.key, past)[0]).key === now.key ? story.id : null;
};
/** 先把本机的传上去，再取云端的。同一集以云端先存进来的那一份为准；哪天读完的，两边有一边记了就算。 */
export async function syncStory(userId: string, signal?: AbortSignal): Promise<void> {
    const options = { userId, signal };
    const start = loadStory(userId), { story } = start;
    if (story) {
        if (start.unsent.story) {
            const { key, title, ...script } = story.script, { after } = start.unsent.story;
            // 409：别的设备已经换了故事，这边选的时候还不知道。以云端为准，免得盖掉正在那边读的
            const sent = await learningRequest('/stories', { ...options, method: 'POST', body: { id: story.id, key, title, script, after } }).then(() => true, (error: unknown) => { if (!refused(error)) throw error; return false; });
            updateStory(userId, (record) => record.story?.id === story.id ? { ...record, unsent: { ...record.unsent, story: null } }
                // 传的时候又换了一个：云端现在是刚传上去的这个
                : sent && record.unsent.story ? { ...record, unsent: { ...record.unsent, story: { after: story.id } } } : record);
        }
        for (const number of start.unsent.episodes) {
            const episode = story.episodes.find((entry) => entry.number === number);
            if (!episode) continue;
            const saved = await learningRequest<EpisodeRow>(`/stories/${story.id}/episodes`, { ...options, method: 'POST', body: { number, language: episode.language, content: episode.content } })
                .catch((error: unknown) => { if (refused(error)) return null; throw error; });
            updateStory(userId, (record) => {
                if (record.story?.id !== story.id) return record;
                const episodes = record.story.episodes.map((entry) => entry.number === number && saved ? { ...keptGloss(fromRow(saved.data), entry), readOn: saved.data.read_on ?? entry.readOn } : entry);
                return { ...record, progress: keptProgress(record, episodes), unsent: { ...record.unsent, episodes: record.unsent.episodes.filter((entry) => entry !== number) }, story: { ...record.story, episodes } };
            });
        }
        for (const number of start.unsent.read) {
            const readOn = story.episodes.find((entry) => entry.number === number)?.readOn;
            if (readOn) await learningRequest(`/stories/${story.id}/episodes/${number}`, { ...options, method: 'PATCH', body: { read_on: readOn } }).catch((error: unknown) => { if (!refused(error)) throw error; });
            updateStory(userId, (record) => record.story?.id === story.id ? { ...record, unsent: { ...record.unsent, read: record.unsent.read.filter((entry) => entry !== number) } } : record);
        }
    }
    const { next } = start, at = start.unsent.pick;
    if (story && next?.after === story.id && at) {
        // 404：退回了还不认识这个地址的旧版服务端，留着等它更新。故事若真的没了，下面读回来时会一起清掉
        const sent = await learningRequest(`/stories/${story.id}/next`, { ...options, method: 'POST', body: { pick: next.picked, ago: Math.max(0, Date.now() - Date.parse(at)) } })
            .then(() => true, (error: unknown) => { if (!refused(error)) throw error; return !(error instanceof LearningApiError && error.status === 404); });
        // 传的时候又点了一次：留着，下次再传
        if (sent) updateStory(userId, (record) => pickedOf(record) === next.picked && record.unsent.pick === at ? { ...record, unsent: { ...record.unsent, pick: undefined } } : record);
    }
    const { data } = await learningRequest<{ story: StoryRow | null; past: ToldTitle[]; last_read_on: string | null; next?: { picked: string } | null }>('/stories', options);
    const onward = await followed(loadStory(userId), data.story, data.past);
    updateStory(userId, (before) => {
        const record = before.checked ? before : { ...before, checked: true };
        // 读取期间又选了新的：等它传上去再说
        if (record.unsent.story) return record;
        if (!data.story) return record.story ? { ...record, story: null, past: [], lastRead: null, next: null, prepared: null, progress: null, unsent: { story: null, episodes: [], read: [] } } : record;
        const { id, key, title, script } = data.story, mine = record.story?.id === id ? record.story.episodes : [];
        const episodes = data.story.episodes.map(fromRow).map((episode) => {
            const before = mine.find(({ number }) => number === episode.number);
            return { ...keptGloss(episode, before), readOn: episode.readOn ?? before?.readOn ?? null };
        });
        episodes.push(...mine.filter(({ number }) => record.unsent.episodes.includes(number) && !episodes.some((episode) => episode.number === number)));
        const { wish, unsent } = record, same = record.story?.id === id;
        // 旧版服务器不带 next；还没传上去的以本机为准
        const known = same && record.next?.after === id ? record.next : null, cloud = data.next;
        const next = cloud === undefined || (same && unsent.pick) ? known : cloud && { after: id, picked: cloud.picked };
        const merged = fitting({ ...record, wish: wish && onward && onward === wish.after ? { ...wish, after: id, picked: null } : wish, past: data.past, lastRead: data.last_read_on, story: { id, script: { ...script, key, title }, episodes: episodes.sort(byNumber) }, next,
            ...(same ? { progress: keptProgress(record, episodes) } : { progress: null, prepared: null, unsent: { story: null, episodes: [], read: [] } }) });
        const shown = ({ story, past, lastRead, next, prepared }: StoryRecord) => JSON.stringify([story, past, lastRead, next, prepared]);
        return shown(merged) === shown(record) ? record : merged;
    });
}

/** 翻开过的不用再读一遍，读过的故事不会再变。 */
const told = new Map<string, Story>();
/** 以前读过的一个故事，云端有全文。 */
export async function readTold(userId: string, id: string): Promise<Story> {
    const known = told.get(`${userId}:${id}`);
    if (known) return known;
    const { data: { key, title, script, episodes } } = await learningRequest<StoryRow>(`/stories/${id}`, { userId });
    const { glosses } = loadStory(userId);
    const story: Story = { id, script: { ...script, key, title }, episodes: episodes.map(fromRow).map((episode) => {
        const gloss = glosses[`${id}-${episode.number}`];
        return episode.content.gloss || gloss?.length !== episode.content.sentences.length ? episode : { ...episode, content: { ...episode.content, gloss } };
    }) };
    told.set(`${userId}:${id}`, story);
    return story;
}
