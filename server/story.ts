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

export interface EpisodeRow { number: number; language: 'en' | 'de'; content: Record<string, unknown> }
export function validateEpisode(body: Record<string, unknown>): EpisodeRow {
    keys(body, ['number', 'language', 'content']);
    const content = object(body.content);
    keys(content, ['title', 'sentences', 'gaps']);
    const sentences = list(content.sentences, 'sentences', 1, 24).map((entry) => {
        const item = object(entry); keys(item, ['text', 'cn']);
        return { text: str(item.text, 'text', 600), cn: str(item.cn, 'cn', 600) };
    });
    const gaps = list(content.gaps, 'gaps', 0, 12).map((entry) => {
        const item = object(entry); keys(item, ['wordId', 'word', 'sentence', 'parts', 'cn']);
        return { wordId: uuid(item.wordId, 'wordId'), word: str(item.word, 'word', 200), sentence: integer(item.sentence, 'sentence', 0, sentences.length - 1),
            parts: strings(item.parts, 'parts', 6, 200), cn: str(item.cn, 'cn', 100, true) };
    });
    return { number: integer(body.number, 'number', 1, MAX_EPISODES), language: choice(body.language, 'language', ['en', 'de']),
        content: { title: str(content.title, 'title', 60), sentences, gaps } };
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

/** 最近选的一个故事和它已经写好的几集，另带上看过的故事名，供挑选时标出来。选了没读就换掉的不算看过。 */
export async function currentStory(db: SupabaseClient, userId: string) {
    const [latest, ...past] = await recentStories(db, userId, 50);
    if (!latest) return { story: null, past: [] };
    const [story, episodes, opened] = await Promise.all([
        ownStory(db, userId, latest.id),
        db.from('story_episodes').select(EPISODE_COLUMNS).eq('story_id', latest.id).eq('user_id', userId).order('number'),
        db.from('story_episodes').select('story_id').eq('user_id', userId).eq('number', 1).not('read_on', 'is', null),
    ]);
    dbError(episodes.error); dbError(opened.error);
    const read = new Set((opened.data || []).map(({ story_id }) => story_id));
    return { story: { ...story, episodes: episodes.data || [] }, past: past.filter(({ id }) => read.has(id)).map(({ key, title }) => ({ key, title })) };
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
