// 连载小故事的提示词：每天一集，另外请求一次校对；用户自己写一句想看的时，先把它变成剧本。
import type { StoryGap, StoryScript, StorySentence, Word } from '../types';
import { locateParts, withoutArticle } from './cloze';
import { callOpenAI, getLanguageName, list, text } from './openai';
import { STORY_SCRIPTS } from './storyScripts';

/** 都在后台写，不让人等；一集要半分钟以上。推理的字数也算在上限里，平时四千，偶尔翻倍，按平时的上限会半途断掉、白写一回。 */
const WRITING = { timeout: 180_000, tokens: 16_384 };
const WRITER = 'You are an experienced author of short, funny serial fiction for adult native Chinese speakers who learn German and English. Always respond with valid JSON only. All Chinese output must be Simplified Chinese.';
const EDITOR = 'You are a strict native-level editor for English and German who also reads Chinese. Always respond with valid JSON only.';
/** 文风样子。没有它时写出来像课文。 */
const VOICE = {
    de: 'Meine Nachbarin backt jeden Sonntag einen Kuchen für ihren Mann. Der Kuchen ist immer perfekt. Es gibt nur ein Problem: Ihr Mann isst keinen Kuchen. „Und wer isst ihn dann?“, frage ich. Sie sieht mich lange an. Dann gibt sie mir einen Teller.',
    en: 'My neighbour bakes a cake for her husband every Sunday. The cake is always perfect. There is only one problem: her husband does not eat cake. “Then who eats it?” I ask. She looks at me for a long time. Then she hands me a plate.',
} as const;

export interface EpisodeRequest {
    script: StoryScript;
    /** 第几集，从 1 开始。 */
    number: number;
    language: 'en' | 'de';
    /** 上一集最后两句，用来接上。 */
    last: StorySentence[];
    offered: Word[];
}
/** 模型写的一集，还没核对过填空的位置。 */
export interface EpisodeDraft { title: string; sentences: StorySentence[]; gaps: Omit<StoryGap, 'wordId'>[] }

/** 模型爱给标题加书名号，界面上已经有了。只去掉整个包在外面的一对，《“九点”见》里面的引号要留着。 */
const readTitle = (value: unknown): string => {
    const title = text(value), pair = ['《》', '〈〉', '“”', '「」', '""'].find(([open, close]) => title.length > 2 && title.startsWith(open) && title.endsWith(close));
    return pair && ![...title.slice(1, -1)].some((char) => pair.includes(char)) ? readTitle(title.slice(1, -1)) : title;
};
/** 模型有时把释义也抄进来：「reluctant (不情愿的)」「reluctant = 不情愿的」 */
const nameOf = (word: string) => withoutArticle(word.replace(/\s*[=(（].*$/s, '')).toLowerCase();
/** 模型说的是给它的哪一个词。 */
export const findOffered = (name: string, offered: Word[]): Word | undefined => offered.find(({ word }) => word === name) ?? offered.find(({ word }) => nameOf(word) === nameOf(name));
const readSentence = (item: Record<string, unknown>): StorySentence | null => {
    // 汉字中间偶尔多出一个空格
    const sentence = text(item.text), cn = text(item.cn).replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '');
    return sentence && cn ? { text: sentence, cn } : null;
};
const readGap = (item: Record<string, unknown>): EpisodeDraft['gaps'][number] | null => {
    const word = text(item.word), sentence = Number(item.sentence) - 1;
    const parts = (Array.isArray(item.text) ? item.text : [item.text]).map(text).filter(Boolean);
    return word && Number.isInteger(sentence) && parts.length ? { word, sentence, parts, cn: text(item.cn) } : null;
};

export function writeEpisode({ script, number, language, last, offered }: EpisodeRequest, apiKey: string, onError?: (message: string) => void): Promise<EpisodeDraft | null> {
    const langName = getLanguageName(language), total = script.beats.length;
    return callOpenAI<EpisodeDraft>([{ role: 'system', content: WRITER }, { role: 'user', content: `Write episode ${number} of ${total} of the serial "${script.title}" in ${langName}. The reader learns ${langName} and fills in some of their saved words while reading.

Setting: ${script.setting}
Narrator, always in the first person: ${script.narrator}
Others (Chinese name in brackets, use exactly that in cn): ${script.cast.join(' | ')}
What is really going on (${number === total ? 'now it may come out' : 'do not tell or hint at it before the plot does'}): ${script.truth}
${number > 1 ? `Already told, the reader remembers it:\n${script.beats.slice(0, number - 1).map((beat, index) => `${index + 1}. ${beat}`).join('\n')}\n` : ''}${last.length ? `Last lines of the previous episode: ${last.map(({ cn }) => cn).join('')}\n` : ''}
THIS EPISODE: ${script.beats[number - 1]}

The reader's saved words: ${offered.map(({ word, meaning }) => `${word} = ${meaning}`).join('; ')}

How to write:
- Tell exactly this plot, in this order, and end on its last point. Lines given in quotes are the jokes: keep them, almost word for word, but as a native ${langName} speaker would say them. No new mysteries, objects or people. Whoever or whatever appears for the first time is introduced in passing; never write as if the reader already knew them.
- Voice: a friend tells you something odd that happened, dry and deadpan, never explaining the joke. Like this: ${VOICE[language]}
- 7 to 10 sentences, together 60 to 95 words. Present tense; what happened before the story in the past tense. One thought per sentence, most of them under 12 words, and vary their openings.
- ${number > 1 ? 'Pick the thread up in the first sentence. Do not introduce the place, the people or the situation again.' : 'The first two sentences say who is speaking and where, in passing. Take from the setting and the narrator only what this plot needs, do not list it.'}
- Choose 3 to 5 of the saved words: those that name something this plot needs anyway, an action, an object, how somebody behaves. Work each in exactly once, in the meaning given and in its usual construction, each in a different sentence, none in the first one. Prefer nouns and verbs. Adverbs, particles and set phrases (such as eigentlich, immerhin, ausgerechnet, offensichtlich, geduldig, auf jeden Fall, definitely) are what most often goes wrong: at most one of that kind, and only where a native author would need exactly it. Test each: if the sentence could be cut and the plot would lose nothing, or if a native author would have used another word there, take another word from the list. Smells, silence, light, noise or the narrator's embarrassment or surprise are not filler for a word. 3 words that fit are better than 5 that do not.
- Everything else is everyday ${langName} (CEFR A2 to B1).
- Flawless grammar: gender, case, endings, verb position, tense, prepositions, punctuation${language === 'de' ? '; „…“ for quotes, Schein (not Note) for a banknote' : '; “…” for quotes'}. A quotation stays within one entry, even if it has several sentences.
- cn: 每句对应的中文，像中文小说一样自然，不增不减。要填的词在译文里要看得出它本来的意思，不能为了通顺换成别的意思。
- gaps: the saved words you used: "word" copied from the list without its meaning, "sentence" the number of the sentence (from 1), "text" the word as it stands in the sentence, copied exactly, without article or infinitive "to" (a separable verb or a phrase may be split: list every part in order), "cn" its dictionary meaning that fits here, in 1 to 6 Chinese characters; never a meaning the word does not have.
- title: 本集中文标题，2 到 8 个字，不剧透。

JSON: {"title":"","sentences":[{"text":"","cn":""}],"gaps":[{"word":"","sentence":1,"text":[""],"cn":""}]}` }], apiKey, 'medium', (data) => {
        const sentences = list(data.sentences, readSentence);
        // 有一句读不出来就对不上编号了，整集不要
        if (!Array.isArray(data.sentences) || !sentences.length || sentences.length !== data.sentences.length) return null;
        // 名字对不上的不是拿给它的词；对得上的一律用存着的写法，后面按这个名字核对
        const gaps = list(data.gaps, readGap).flatMap((gap) => {
            const word = findOffered(gap.word, offered);
            if (!word) return [];
            // 句子的编号偶尔数错：说的那句里没有这几个字，而只有另一句里有，就是那一句
            const at = sentences.flatMap(({ text: sentence }, index) => locateParts(sentence, gap.parts, word.word).length ? [index] : []);
            return [{ ...gap, word: word.word, sentence: at.length === 1 ? at[0] : gap.sentence }];
        });
        return { title: readTitle(data.title), sentences, gaps };
    }, onError, WRITING);
}

/** 另外请求一次校对，返回改好的句子，以及真正用对了的词。 */
export function checkEpisode({ script, number, language, offered }: EpisodeRequest, draft: EpisodeDraft, apiKey: string, onError?: (message: string) => void): Promise<Pick<EpisodeDraft, 'sentences' | 'gaps'> | null> {
    const meaningOf = (name: string) => offered.find(({ word }) => word === name)?.meaning;
    return callOpenAI<Pick<EpisodeDraft, 'sentences' | 'gaps'>>([{ role: 'system', content: EDITOR }, { role: 'user', content: `This is an episode of a funny serial story in ${getLanguageName(language)} for a Chinese learner, who will learn from every sentence. It must be flawless.
Names in Chinese: ${script.cast.map((entry) => entry.split(':')[0]).join(', ')}
${number > 1 ? `What happened before: ${script.beats.slice(0, number - 1).join(' ')}\n` : ''}What this episode tells: ${script.beats[number - 1]}

${draft.sentences.map(({ text: sentence, cn }, index) => `${index + 1}. ${sentence}\n   ${cn}`).join('\n')}

The learner fills in these saved words while reading and sees only the Chinese hint:
${draft.gaps.map(({ word, sentence, parts, cn }) => `- ${word}${meaningOf(word) ? ` (saved as: ${meaningOf(word)})` : ''}: "${parts.join(' … ')}" in sentence ${sentence + 1}, hint ${cn}`).join('\n')}

First judge every one of these words, in "words":
- usual: a few English words on what the word is normally used for: who does it, to what, where, with which preposition, in which kind of sentence ("to overhear: to hear by accident what others say"; "der Kellner: serves in a restaurant or café, not in a shop").
- here: what it has to mean in this sentence.
- ok: true only if "here" really is a case of "usual", a native author would use exactly this word here, in its usual construction, and the sentence tells something the story needs. A word that merely decorates the sentence, or that is bent to fit, is false.
- hint: 1 to 6 Chinese characters for the meaning in "here", which must also be a true dictionary meaning of the word; not the meaning of the whole phrase and not a meaning of some other word (zuverlässig is 可靠, not 守时; eigentlich in a question is 到底, not 其实).
If ok is false, also report its sentence below, rewritten without the word, or with it used properly.
A word that is ok must stay in its sentence.

Go through every sentence. Look for:
- grammar: gender, case, endings, tense, verb form and position, prepositions, spelling, capitalisation, punctuation.
- natural: a wrong collocation, a phrase no native speaker would say, a word-for-word copy of another language.
- story: a sentence that contradicts the plot, does not follow from the one before, repeats it, leaves unclear who or what is meant, or brings in a person the reader does not know yet without a word on who that is.
- translation: the Chinese says something else, leaves something out, adds something, gives a word a meaning it does not have, uses another name, or does not sound like natural Chinese.
Report only real defects that a careful editor would correct, not matters of taste; the dry, simple voice is intended. For each one give the whole corrected sentence and its corrected Chinese, changing as little as possible.

JSON: {"words":[{"word":"","usual":"","here":"","ok":true,"hint":""}],"defects":[{"sentence":1,"detail":"","text":"","cn":""}]}` }], apiKey, 'medium', (data) => {
        if (!Array.isArray(data.defects)) return null;
        const sentences = draft.sentences.slice();
        for (const { index, fixed } of list(data.defects, (item) => ({ index: Number(item.sentence) - 1, fixed: { text: text(item.text), cn: text(item.cn) } }))) {
            // 同一句可能报了两处：各改各的，照抄原文的那一半不能把前一处的改动冲掉
            const before = draft.sentences[index];
            if (before) sentences[index] = { text: fixed.text && fixed.text !== before.text ? fixed.text : sentences[index].text, cn: fixed.cn && fixed.cn !== before.cn ? fixed.cn : sentences[index].cn };
        }
        // 用得勉强的词留在句子里也不拿来考；没有评到的照旧
        const verdicts = new Map(list(data.words, (item) => ({ word: findOffered(text(item.word), offered)?.word ?? '', ok: item.ok !== false, hint: text(item.hint) })).map((entry) => [entry.word, entry]));
        const gaps = draft.gaps.filter(({ word }) => verdicts.get(word)?.ok !== false).map((gap) => ({ ...gap, cn: verdicts.get(gap.word)?.hint || gap.cn }));
        return { sentences, gaps };
    }, onError, WRITING);
}

const EPISODES = 10;
const SCRIPT_SHAPE = '{"title":"","tease":"","narrator":"","setting":"","cast":[""],"truth":"","beats":[""]}';
const asPlan = ({ key: _, ...plan }: StoryScript) => JSON.stringify(plan);
const readScript = (data: Record<string, unknown>): StoryScript | null => {
    // 长度上限与 server/story.ts 相同，超出的部分存不进云端
    const line = (value: unknown, max: number) => text(value).slice(0, max);
    const lines = (value: unknown, max: number) => (Array.isArray(value) ? value.map((entry) => line(entry, max)).filter(Boolean) : []);
    const script: StoryScript = { key: '', title: line(readTitle(data.title), 60), tease: line(data.tease, 300), narrator: line(data.narrator, 1000), setting: line(data.setting, 1000), cast: lines(data.cast, 500).slice(0, 8), truth: line(data.truth, 2000), beats: lines(data.beats, 1500) };
    return script.title && script.narrator && script.setting && script.truth && script.beats.length === EPISODES ? script : null;
};

/** 把用户的一句话变成十集的剧本：先写，再请求一次按读者的眼光改。改的那次没成时用第一稿。wanted 在两次请求之间再问一遍。 */
export async function writeScript(wish: string, apiKey: string, onError?: (message: string) => void, wanted: () => boolean = () => true): Promise<StoryScript | null> {
    const examples = STORY_SCRIPTS.filter(({ key }) => key === 'cat' || key === 'shoe').map(asPlan).join('\n');
    const draft = await callOpenAI<StoryScript>([{ role: 'system', content: WRITER }, { role: 'user', content: `Plan a serial story of ${EPISODES} episodes. One episode is read per day, in one minute, on a phone, by an adult Chinese speaker who learns German and English. Each episode will later be told in 7 to 10 very simple sentences.

The reader's wish (Chinese): ${wish}

Two plans that worked well. Learn from how they are built, do not reuse their plots:
${examples}

What makes them work:
- One strange, visible, everyday fact in episode 1, seen by a first-person narrator with a small weakness. One question carries the whole story. The narrator is a character in this world, not somebody who learns a language, unless the wish says so.
- "truth" is decided first: one simple human reason, a little sad and a little funny, that explains everything shown. No conspiracy, no technology that explains itself, no dream, no villain, no moral.
- 2 or 3 others, each with one habit that comes back. Few places. The same objects return and mean something else at the end.
- Every beat is one scene that can be seen like a film: who does what, one or two short lines of speech in quotes, and at the end one concrete surprise or dry joke. It answers a little and opens the next question. No summary, no feelings explained, no "suddenly I understand".
- Things turn in episode 4 or 5 (the reader learns the first half of the truth), go wrong in 6 to 8, and the finale pays back the first episode with its last line.
- Plain words: every beat must be easy to tell in German or English at level A2 to B1.
- Real present-day place in Germany, Austria, Switzerland, Britain or Ireland unless the wish says otherwise. Nothing violent, sexual or political.

title: 中文剧名，4 到 10 个字，不剧透。tease: 一到两句中文，像书封底，说出第一集那件怪事，30 到 45 个字。narrator, setting, cast (each "Name (中文名): who, one habit"), truth and beats (exactly ${EPISODES}, 30 to 60 words each) in English.

JSON: ${SCRIPT_SHAPE}` }], apiKey, 'medium', readScript, onError, WRITING);
    if (!draft || !wanted()) return null;
    const better = await callOpenAI<StoryScript>([{ role: 'system', content: 'You are a demanding script editor. Always respond with valid JSON only.' }, { role: 'user', content: `This is the plan of a serial story of ${EPISODES} very short episodes. The reader's wish was: ${wish}

${asPlan(draft)}

Read it as a reader who gets one beat a day and does not know "truth". Look for: a beat that needs knowledge the reader does not have; something strange that is never explained, or explained in a way that does not fit; two beats with the same kind of surprise; a beat without a scene one can see; a beat whose last line is flat; anything too complicated for 8 simple sentences; a finale that does not pay back episode 1.
Then return the whole plan, improved where it needs it and otherwise unchanged, in the same form (title and tease in Chinese, the rest in English).

JSON: ${SCRIPT_SHAPE}` }], apiKey, 'medium', readScript, undefined, WRITING);
    return better ?? draft;
}
