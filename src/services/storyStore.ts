// 连载小故事的保存：本机留一份，离线也能读；云端一份，手机和电脑接着读同一个故事。
// 每次改动都重新读一遍再写，几个窗口同时开着也不会互相盖掉。
import type { StoryScript } from '../types';
import { STORAGE_KEYS } from '../constants';
import { learningRequest, LearningApiError } from './learningApi';
import type { Story, StoryEpisode } from './story';

export interface StoryRecord {
    userId: string;
    story: Story | null;
    /** 以前看过的，挑下一个时标出来。 */
    past: { key: string; title: string }[];
    /** 自己写的一句话。after 是写的时候手上那个故事；script 是编好的剧本，等今天这一集读完再换过去。 */
    wish: { text: string; after: string | null; script?: StoryScript } | null;
    /** 上一句没写成，请用户换一句。 */
    wishFailed: boolean;
    /** 输入框里的那句。没写成、不等了或去查了个词，回来还在。 */
    draft: string;
    /** 还没存到云端的：故事本身（after 是选它的时候云端那个）、第几集、哪几集读完了。 */
    unsent: { story: { after: string | null } | null; episodes: number[]; read: number[] };
    /** 正在读的一集里各个空答得怎样，按空的位置记。 */
    progress: { storyId: string; number: number; answers: Record<number, boolean> } | null;
    /** 和云端对过至少一次。没对过时不问「想看哪个」：别的设备上可能正读着一个。 */
    checked: boolean;
    /** 点了「以后再说」，不再主动问。 */
    declined: boolean;
    /** 今天请求了几次 AI，防止反复重写。 */
    writing: { day: string; count: number };
}
const empty = (userId: string): StoryRecord => ({ userId, story: null, past: [], wish: null, wishFailed: false, draft: '', unsent: { story: null, episodes: [], read: [] }, progress: null, checked: false, declined: false, writing: { day: '', count: 0 } });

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
const seen = (story: Story | null): StoryRecord['past'] => story?.episodes.some(({ readOn }) => readOn) ? [{ key: story.script.key, title: story.script.title }] : [];
export function chooseStory(userId: string, script: StoryScript): void {
    updateStory(userId, (record) => ({ ...record, wish: null, wishFailed: false, declined: false, progress: null, draft: record.wish ? '' : record.draft,
        // 连着换了两次、前一个还没传上去：云端那个还是最初的
        unsent: { story: record.unsent.story ?? { after: record.story?.id ?? null }, episodes: [], read: [] },
        past: [...seen(record.story), ...record.past],
        story: { id: crypto.randomUUID(), script, episodes: [] } }));
}
export function wishStory(userId: string, text: string): void {
    updateStory(userId, (record) => ({ ...record, wish: { text, after: record.story?.id ?? null }, draft: text, wishFailed: false, declined: false }));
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
/** 关掉挑故事的卡片。手上没有正在读的，就是「以后再说」。 */
export function dismissStories(userId: string, declined: boolean): void {
    updateStory(userId, (record) => ({ ...record, wishFailed: false, declined: record.declined || declined }));
}
export function addEpisode(userId: string, storyId: string, episode: StoryEpisode): void {
    updateStory(userId, (record) => record.story?.id !== storyId || record.story.episodes.length !== episode.number - 1 ? record
        : { ...record, story: { ...record.story, episodes: [...record.story.episodes, episode] }, unsent: { ...record.unsent, episodes: [...record.unsent.episodes, episode.number] } });
}
export function answerGap(userId: string, number: number, gap: number, right: boolean): void {
    updateStory(userId, (record) => {
        if (!record.story) return record;
        const before = record.progress?.storyId === record.story.id && record.progress.number === number ? record.progress.answers : {};
        return gap in before ? record : { ...record, progress: { storyId: record.story.id, number, answers: { ...before, [gap]: right } } };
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
/** 用云端的几集换掉本机的之后，正在读的那一集若变成了另一份，就从头填起。 */
const keptProgress = ({ progress, story }: StoryRecord, episodes: StoryEpisode[]): StoryRecord['progress'] => {
    const before = story?.episodes.find(({ number }) => number === progress?.number), after = episodes.find(({ number }) => number === progress?.number);
    return before && after && !sameText(before, after) ? null : progress;
};

/** 内容不合要求，或云端已经没有这个故事：再发多少次都一样，以云端为准。 */
const refused = (error: unknown) => error instanceof LearningApiError && [400, 404, 409, 413].includes(error.status);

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
                const episodes = record.story.episodes.map((entry) => entry.number === number && saved ? { ...fromRow(saved.data), readOn: saved.data.read_on ?? entry.readOn } : entry);
                return { ...record, progress: keptProgress(record, episodes), unsent: { ...record.unsent, episodes: record.unsent.episodes.filter((entry) => entry !== number) }, story: { ...record.story, episodes } };
            });
        }
        for (const number of start.unsent.read) {
            const readOn = story.episodes.find((entry) => entry.number === number)?.readOn;
            if (readOn) await learningRequest(`/stories/${story.id}/episodes/${number}`, { ...options, method: 'PATCH', body: { read_on: readOn } }).catch((error: unknown) => { if (!refused(error)) throw error; });
            updateStory(userId, (record) => record.story?.id === story.id ? { ...record, unsent: { ...record.unsent, read: record.unsent.read.filter((entry) => entry !== number) } } : record);
        }
    }
    const { data } = await learningRequest<{ story: StoryRow | null; past: StoryRecord['past'] }>('/stories', options);
    updateStory(userId, (before) => {
        const record = before.checked ? before : { ...before, checked: true };
        // 读取期间又选了新的：等它传上去再说
        if (record.unsent.story) return record;
        if (!data.story) return record.story ? { ...record, story: null, past: [], progress: null, unsent: { story: null, episodes: [], read: [] } } : record;
        const { id, key, title, script } = data.story, mine = record.story?.id === id ? record.story.episodes : [];
        const episodes = data.story.episodes.map(fromRow).map((episode) => ({ ...episode, readOn: episode.readOn ?? mine.find(({ number }) => number === episode.number)?.readOn ?? null }));
        episodes.push(...mine.filter(({ number }) => record.unsent.episodes.includes(number) && !episodes.some((episode) => episode.number === number)));
        const next: StoryRecord = { ...record, past: data.past, story: { id, script: { ...script, key, title }, episodes: episodes.sort(byNumber) },
            ...(record.story?.id === id ? { progress: keptProgress(record, episodes) } : { progress: null, unsent: { story: null, episodes: [], read: [] } }) };
        return JSON.stringify([next.story, next.past]) === JSON.stringify([record.story, record.past]) ? record : next;
    });
}
