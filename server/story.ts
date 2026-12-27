import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiError, choice, dbError, integer, invalid, keys, object, str, strings, uuid } from './validation.js';

const STORY_COLUMNS = 'id,key,title,script,created_at';
const EPISODE_COLUMNS = 'number,language,content,read_on,created_at';
export const MAX_EPISODES = 20;

function list(value: unknown, name: string, min: number, max: number): unknown[] {
    if (!Array.isArray(value) || value.length < min || value.length > max) invalid(`${name} 列表过长或格式错误`);
    return value;
}

export interface StoryRow { id: string; key: string; title: string; script: Record<string, unknown> }
/** 剧情梗概。key 是内置剧本的名字，自己写的为空。after 是选的时候手上那个故事，没有就是 null。 */
export function validateStory(body: Record<string, unknown>): { story: StoryRow; after: string | null } {
    keys(body, ['id', 'key', 'title', 'script', 'after']);
    const script = object(body.script);
    keys(script, ['tease', 'narrator', 'setting', 'cast', 'truth', 'beats']);
    const beats = strings(script.beats, 'beats', MAX_EPISODES, 1500);
    if (!beats.length) invalid('beats 不能为空');
    return { after: body.after === null ? null : uuid(body.after, 'after'), story: {
        id: uuid(body.id), key: str(body.key, 'key', 40, true), title: str(body.title, 'title', 60),
        script: { tease: str(script.tease, 'tease', 300, true), narrator: str(script.narrator, 'narrator', 1000), setting: str(script.setting, 'setting', 1000),
            cast: strings(script.cast, 'cast', 8, 500), truth: str(script.truth, 'truth', 2000), beats },
    } };
}

/** 讲完以后接着讲哪个：用户点的那一句（剧本的 key）。at 是点的那一刻，离线时点的过后才传上来；不给就算现在点的。 */
export function validateNext(body: Record<string, unknown>, now = Date.now()): { pick: string; at: number } {
    keys(body, ['pick', 'at']);
    const at = body.at === undefined ? now : Date.parse(str(body.at, 'at', 40));
    if (!(at > 0)) invalid('at 不是有效的时间');
    return { pick: str(body.pick, 'pick', 40), at: Math.min(at, now) };
}

export interface EpisodeRow { number: number; language: 'en' | 'de'; content: Record<string, unknown> }
export function validateEpisode(body: Record<string, unknown>): EpisodeRow {
    keys(body, ['number', 'language', 'content']);
    const content = object(body.content);
    keys(content, ['title', 'sentences', 'gaps', 'gloss']);
    const sentences = list(content.sentences, 'sentences', 1, 24).map((entry) => {
        const item = object(entry); keys(item, ['text', 'cn']);
        return { text: str(item.text, 'text', 600), cn: str(item.cn, 'cn', 600) };
    });
    const gaps = list(content.gaps, 'gaps', 0, 12).map((entry) => {
        const item = object(entry); keys(item, ['wordId', 'word', 'sentence', 'parts', 'cn']);
        return { wordId: uuid(item.wordId, 'wordId'), word: str(item.word, 'word', 200), sentence: integer(item.sentence, 'sentence', 0, sentences.length - 1),
            parts: strings(item.parts, 'parts', 6, 200), cn: str(item.cn, 'cn', 100, true) };
    });
    // 点词看的释义，每句一组。旧版本的网页写的没有
    const gloss = content.gloss === undefined ? undefined : list(content.gloss, 'gloss', sentences.length, sentences.length).map((words) => list(words, 'gloss', 0, 60).map((entry) => {
        const item = object(entry); keys(item, ['parts', 'base', 'cn', 'small']);
        if (item.small !== undefined && item.small !== true) invalid('small 只能是 true');
        return { parts: strings(item.parts, 'parts', 6, 200), base: str(item.base, 'base', 200), cn: str(item.cn, 'cn', 100), ...(item.small ? { small: true } : {}) };
    }));
    return { number: integer(body.number, 'number', 1, MAX_EPISODES), language: choice(body.language, 'language', ['en', 'de']),
        content: { title: str(content.title, 'title', 60), sentences, gaps, ...(gloss ? { gloss } : {}) } };
}

async function ownStory(db: SupabaseClient, userId: string, id: string) {
    const { data, error } = await db.from('stories').select(STORY_COLUMNS).eq('id', id).eq('user_id', userId).maybeSingle();
    dbError(error);
    if (!data) throw new ApiError(404, 'not_found', '故事不存在');
    return data;
}

async function recentStories(db: SupabaseClient, userId: string, count: number): Promise<{ id: string; key: string; title: string }[]> {
    const { data, error } = await db.from('stories').select('id,key,title').eq('user_id', userId).order('created_at', { ascending: false }).order('id').limit(count);
    dbError(error);
    return data || [];
}

// 点了哪一句也存在 stories 里。这张表只能添加、不能改，所以每改一次添一行，后点的那一句算数。
// 日期记成 1970 年：排在所有故事的后面，旧版本的服务端也不会把它们当成正在读的那个。一毫秒记成一微秒，先后次序还在。
const nextKey = (storyId: string) => `next:${storyId}`;
const longAgo = (time: number) => `${new Date(Math.floor(time / 1000)).toISOString().slice(0, -1)}${String(Math.floor(time) % 1000).padStart(3, '0')}Z`;
async function nextStory(db: SupabaseClient, userId: string, storyId: string): Promise<{ picked: string } | null> {
    const { data, error } = await db.from('stories').select('script').eq('user_id', userId).eq('key', nextKey(storyId)).order('created_at', { ascending: false }).order('id').limit(1).maybeSingle();
    dbError(error);
    return data ? { picked: (data.script as { pick: string }).pick } : null;
}
export async function saveNext(db: SupabaseClient, userId: string, storyId: string, { pick, at }: { pick: string; at: number }) {
    await ownStory(db, userId, storyId);
    // 回应丢了再发一次的不用再记
    if ((await nextStory(db, userId, storyId))?.picked !== pick) {
        const { error } = await db.from('stories').upsert({ id: crypto.randomUUID(), user_id: userId, key: nextKey(storyId), title: 'next', script: { pick }, created_at: longAgo(at) }, { onConflict: 'id', ignoreDuplicates: true });
        dbError(error);
    }
    return nextStory(db, userId, storyId);
}

/** 一次最多回看这么多集的阅读记录，够八十多个讲完的故事。 */
const READ_EPISODES = 900;
/** 最近选的一个故事和它已经写好的几集，另带上以前读过的故事各读到第几集。选了没读就换掉的不算读过。last_read_on 是以前那些故事最后一次读的日期：刚讲完一个的当天不接着讲下一个。 */
export async function currentStory(db: SupabaseClient, userId: string) {
    const [latest, ...before] = await recentStories(db, userId, 200);
    if (!latest) return { story: null, past: [], last_read_on: null, next: null };
    const [story, episodes, opened, next] = await Promise.all([
        ownStory(db, userId, latest.id),
        db.from('story_episodes').select(EPISODE_COLUMNS).eq('story_id', latest.id).eq('user_id', userId).order('number'),
        db.from('story_episodes').select('story_id,read_on').eq('user_id', userId).neq('story_id', latest.id).not('read_on', 'is', null).order('read_on', { ascending: false }).limit(READ_EPISODES),
        nextStory(db, userId, latest.id),
    ]);
    dbError(episodes.error); dbError(opened.error);
    const read = new Map<string, number>();
    for (const { story_id } of opened.data || []) read.set(story_id, (read.get(story_id) ?? 0) + 1);
    return { story: { ...story, episodes: episodes.data || [] }, next, last_read_on: opened.data?.[0]?.read_on ?? null,
        past: before.filter(({ id }) => read.has(id)).map(({ id, key, title }) => ({ id, key, title, read: read.get(id) })) };
}

/** 以前读过的一个故事，只给读过的几集。 */
export async function toldStory(db: SupabaseClient, userId: string, id: string) {
    const [story, episodes] = await Promise.all([
        ownStory(db, userId, id),
        db.from('story_episodes').select(EPISODE_COLUMNS).eq('story_id', id).eq('user_id', userId).not('read_on', 'is', null).order('number'),
    ]);
    dbError(episodes.error);
    return { ...story, episodes: episodes.data || [] };
}

/** 同一编号重发时返回已存的那一份。别的设备已经换了故事时不接受：那台设备上可能正读到一半，这边并不知道。 */
export async function saveStory(db: SupabaseClient, userId: string, { story, after }: { story: StoryRow; after: string | null }) {
    const [latest] = await recentStories(db, userId, 1);
    if (latest?.id !== story.id && (latest?.id ?? null) !== after) throw new ApiError(409, 'story_changed', '别的设备上已经换了故事');
    const { error } = await db.from('stories').upsert({ ...story, user_id: userId }, { onConflict: 'id', ignoreDuplicates: true });
    dbError(error);
    return ownStory(db, userId, story.id);
}

async function savedEpisode(db: SupabaseClient, userId: string, storyId: string, number: number) {
    const { data, error } = await db.from('story_episodes').select(EPISODE_COLUMNS).eq('story_id', storyId).eq('user_id', userId).eq('number', number).maybeSingle();
    dbError(error);
    if (!data) throw new ApiError(404, 'not_found', '这一集还没有写好');
    return data;
}

/** 两台设备同时写同一集时先到的算数，后到的拿回先到的那一份，这样读到的总是同一个故事。 */
export async function saveEpisode(db: SupabaseClient, userId: string, storyId: string, episode: EpisodeRow) {
    await ownStory(db, userId, storyId);
    const { error } = await db.from('story_episodes').upsert({ ...episode, story_id: storyId, user_id: userId }, { onConflict: 'story_id,number', ignoreDuplicates: true });
    dbError(error);
    return savedEpisode(db, userId, storyId, episode.number);
}

/** 记下哪天读完的，只记第一次。设备的日期走快了时，最晚只记到全球此刻最靠前的日期：记成更以后的，在那之前就读不到下一集了。 */
export async function markEpisodeRead(db: SupabaseClient, userId: string, storyId: string, number: number, day: string) {
    const latest = new Date(Date.now() + 14 * 3_600_000).toISOString().slice(0, 10), readOn = day > latest ? latest : day;
    const { error } = await db.from('story_episodes').update({ read_on: readOn }).eq('story_id', storyId).eq('user_id', userId).eq('number', number).is('read_on', null);
    dbError(error);
    return savedEpisode(db, userId, storyId, number);
}
