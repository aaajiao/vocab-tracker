// 连载小故事的提示词：每天一集，另外请求一次校对；用户自己写一句想看的时，先把它变成剧本。
import type { StoryGap, StoryScript, StorySentence, StoryWord, Word } from '../types';
import { locateParts, withoutArticle } from './cloze';
import { callOpenAI, getLanguageName, list, text } from './openai';

/** 都在后台写，不让人等；一集要半分钟以上。推理的字数也算在上限里，平时四千，偶尔翻倍，按平时的上限会半途断掉、白写一回。 */
const WRITING = { timeout: 180_000, tokens: 16_384 };
/** 写正文、最后校对和编剧本用的更强的模型。 */
const STRONGER = 'gpt-6.2-sol';
const WRITER = 'You are an experienced author of short, funny serial fiction for adult native Chinese speakers who learn German and English. Always respond with valid JSON only. All Chinese output must be Simplified Chinese.';
const EDITOR = 'You are a strict native-level editor for English and German who also reads Chinese. Always respond with valid JSON only.';
/** 文风样子。没有它时写出来像课文。 */
const VOICE = {
    de: 'Meine Nachbarin backt jeden Sonntag einen Kuchen für ihren Mann. Der Kuchen ist immer perfekt. Es gibt nur ein Problem: Ihr Mann isst keinen Kuchen. „Und wer isst ihn dann?“, frage ich. Sie sieht mich lange an. Dann gibt sie mir einen Teller.',
    en: 'My neighbour bakes a cake for her husband every Sunday. The cake is always perfect. There is only one problem: her husband does not eat cake. “Then who eats it?” I ask. She looks at me for a long time. Then she hands me a plate.',
} as const;

export type EpisodeLevel = 'easier' | 'same' | 'harder';
/**
 * 难易各给一段样子。只写「短一点、简单一点」时模型不照做：同一段剧情各写六回，长短几乎没差；
 * 换成样子以后平均 83、107、145 个词，从句 0、0.3、4.7 个。织词那一步不分难易：要它把场景也写短，四回里三回想到字数用完还没答。
 */
const LEVELS: Record<EpisodeLevel, { voice: { de: string; en: string }; form: string; everyday: (language: string) => string }> = {
    easier: {
        voice: {
            de: 'Meine Nachbarin backt einen Kuchen. Sie backt ihn für ihren Mann. Der Kuchen ist perfekt. Aber ihr Mann isst keinen Kuchen. „Wer isst ihn dann?“, frage ich. Sie sieht mich lange an. Dann gibt sie mir einen Teller.',
            en: 'My neighbour bakes a cake. She bakes it for her husband. The cake is perfect. But her husband does not eat cake. “Then who eats it?” I ask. She looks at me for a long time. Then she gives me a plate.',
        },
        form: 'This reader found the last episodes too hard. Write like the sample: short main clauses of 4 to 8 words, no subordinate and no relative clauses. 9 to 11 sentences, together 70 to 95 words. Tell only what the last line needs and leave the rest of the plot out.',
        everyday: (language) => `the simplest everyday ${language} (CEFR A2)`,
    },
    same: { voice: VOICE, form: '10 to 13 sentences, together 100 to 140 words. One thought per sentence, most of them under 13 words.', everyday: (language) => `everyday ${language} (CEFR A2 to B1)` },
    harder: {
        voice: {
            de: 'Seit ich hier wohne, backt meine Nachbarin jeden Sonntag einen Kuchen für ihren Mann, und jedes Mal ist er perfekt. Das einzige Problem ist, dass ihr Mann keinen Kuchen isst. „Und wer isst ihn dann?“, frage ich, obwohl ich die Antwort schon ahne. Sie sieht mich lange an, bevor sie mir einen Teller gibt.',
            en: 'Ever since I moved in, my neighbour has baked a cake for her husband every Sunday, and every time it is perfect. The only problem is that her husband does not eat cake. “Then who eats it?” I ask, although I can already guess. She looks at me for a long time before she hands me a plate.',
        },
        form: 'This reader found the last episodes too easy. Write like the sample: longer, connected sentences, about half of them with a subordinate or relative clause. 11 to 14 sentences, together 130 to 165 words.',
        everyday: (language) => `everyday ${language} (CEFR B1), with two or three less common but useful words`,
    },
};

export interface EpisodeRequest {
    script: StoryScript;
    /** 第几集，从 1 开始。 */
    number: number;
    language: 'en' | 'de';
    /** 这一集发生什么：剧本里的那一段，词织进去之后的样子。 */
    plot: string;
    /** 前面几集实际讲成了什么样，每集一段。织词时改动过的小东西只有这里有。 */
    told: string[];
    offered: Word[];
    /** 织词时定下的词，各自在这一集里指什么。空的表示没定，从 offered 里自己挑。 */
    planned: { word: Word; use: string }[];
    /** 前几集问过的词。再出现一次就记得更牢，不拿来问。 */
    met: Word[];
    /** 难一点还是容易一点。 */
    level: EpisodeLevel;
}
/** 模型写的一集，还没核对过填空的位置。 */
export interface EpisodeDraft { title: string; sentences: StorySentence[]; gaps: Omit<StoryGap, 'wordId'>[] }
const listed = (words: Word[]) => words.map(({ word, meaning }) => `${word} = ${meaning}`).join('; ');
const toldSoFar = (told: string[]) => told.length ? `Already told, the reader remembers it:\n${told.map((episode, index) => `${index + 1}. ${episode}`).join('\n')}\n` : '';

/** 模型爱给标题加书名号，界面上已经有了。只去掉整个包在外面的一对，《“九点”见》里面的引号要留着。 */
const readTitle = (value: unknown): string => {
    const title = text(value), pair = ['《》', '〈〉', '“”', '「」', '""'].find(([open, close]) => title.length > 2 && title.startsWith(open) && title.endsWith(close));
    return pair && ![...title.slice(1, -1)].some((char) => pair.includes(char)) ? readTitle(title.slice(1, -1)) : title;
};
/** 模型有时把释义也抄进来：「reluctant (不情愿的)」「reluctant = 不情愿的」 */
const nameOf = (word: string) => withoutArticle(word.replace(/\s*[=(（].*$/s, '')).toLowerCase();
/** 模型说的是给它的哪一个词。 */
export const findOffered = (name: string, offered: Word[]): Word | undefined => offered.find(({ word }) => word === name) ?? offered.find(({ word }) => nameOf(word) === nameOf(name));
/** 模型留着没填的空：「[Name der gemeinten Person] ist noch nicht drin.」 */
const PLACEHOLDER = /[[\]{}<>【】［］]|_{2,}/;
/** 一问一答写成一句时中间会换行。 */
const oneLine = (value: unknown) => text(value).replace(/\s*\n\s*/g, ' ');
/** 整句是一段引语，外面没有「他说」。 */
const onlyQuoted = (sentence: string) => /^(„[^„“]+“|“[^“”]+”)$/.test(sentence);
/** 原文只有引语时，译文偶尔自己添上「，”奥特太太说。」，一连几句都是。去掉，和原文一样。 */
const SAYS = /^(“[^“”]+?)([，？！。…]?)”[^“”，。？！]{1,8}(?:说|问|回答)[。：]?$/u;
const untagged = (_: string, said: string, end: string) => `${said}${!end || end === '，' ? '。' : end}”`;
const readSentence = (item: Record<string, unknown>): StorySentence | null => {
    // 汉字中间偶尔多出一个空格
    const sentence = oneLine(item.text), cn = oneLine(item.cn).replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '');
    return sentence && cn && !PLACEHOLDER.test(sentence + cn) ? { text: sentence, cn: onlyQuoted(sentence) ? cn.replace(SAYS, untagged) : cn } : null;
};
const readGap = (item: Record<string, unknown>): EpisodeDraft['gaps'][number] | null => {
    const word = text(item.word), sentence = Number(item.sentence) - 1;
    const parts = (Array.isArray(item.text) ? item.text : [item.text]).map(text).filter(Boolean);
    return word && Number.isInteger(sentence) && parts.length ? { word, sentence, parts, cn: text(item.cn) } : null;
};

/**
 * 动笔之前先把词织进当天这一段剧情：像拿到一箱道具的作者那样改动用什么东西、在哪里、手上在做什么。
 * 只让模型多用几个词时，多出来的几句是为了用词硬凑的；词先成了剧情里的东西，一集放六七个也读得顺。核对和校对去掉勉强的，平均剩五个。
 * 盲比过放七八个的：剩六个，但硬塞的词多一倍，还出了用错的词。
 */
export function stageEpisode({ script, number, language, told, offered }: Omit<EpisodeRequest, 'plot' | 'planned' | 'met' | 'level'>, first: Word[], apiKey: string, onError?: (message: string) => void): Promise<Pick<EpisodeRequest, 'plot' | 'planned'> | null> {
    const total = script.beats.length, later = script.beats.slice(number);
    return callOpenAI<Pick<EpisodeRequest, 'plot' | 'planned'>>([{ role: 'system', content: 'You are an experienced author of short, funny serial fiction who writes for language learners. Always respond with valid JSON only.' }, { role: 'user', content: `A serial story in ${total} one-minute episodes.
Narrator: ${script.narrator}
Setting: ${script.setting}
People: ${script.cast.join(' | ')}
What is behind it (the reader does not know it until the plot tells it): ${script.truth}
${toldSoFar(told)}THIS EPISODE (${number}): ${script.beats[number - 1]}
${later.length ? `Still to come, must stay possible, do not use any of it yet:\n${later.map((beat, index) => `${number + 1 + index}. ${beat}`).join('\n')}\n` : ''}
The reader's saved ${getLanguageName(language)} words: ${listed(offered)}
${first.length ? `Due for the reader today, take them before the others where they fit equally well: ${first.map(({ word }) => word).join('; ')}\n` : ''}
Rewrite the scene of this episode so that it really needs 6 or 7 of the saved words. Do it as an author does who gets a box of props: change what an object is, where exactly the scene takes place, what somebody does with hands, face or voice, what the talk is about, until the words are the most natural names for what happens. A word counts only if the scene would be different without it; a word that decorates does not. Mostly concrete nouns and verbs, at most one adverb or set phrase. Take every word only in the meaning given.
The story must not get worse: same question, same jokes, same last line, one visible scene that starts where the last episode stopped (who is where, what is already known or done), still easy to tell in about 12 simple sentences. Open with what happens, not with props: nobody switches on a light, takes out a key, opens a drawer, notices a smell, a puddle or a silence just so that the word is there. What served as a prop in an earlier episode does not come back unless today's plot needs it. If a word would bend the story, leave it: 5 that belong are better than 7 of which two are only housed.
The scene in English, 60 to 90 words; list the saved words separately, copied exactly without their meaning.

JSON: {"scene":"","words":[{"word":"","use":"what it names in this scene"}]}` }], apiKey, 'medium', (data) => {
        const plot = text(data.scene);
        const planned = list(data.words, (item) => { const word = findOffered(text(item.word), offered); return word ? { word, use: text(item.use) } : null; })
            .filter(({ word }, index, all) => all.findIndex((other) => other.word.id === word.id) === index);
        return plot && planned.length ? { plot, planned } : null;
    }, onError, WRITING);
}

/** 正文由更强的模型写：盲读八个故事，它写的平均 7.9 分，默认的 6.8 分，要改的错也少一半，一集多花不到一美分。连不上时退回默认的。 */
export async function writeEpisode({ script, number, language, plot, told, offered, planned, met, level }: EpisodeRequest, apiKey: string, onError?: (message: string) => void, wanted: () => boolean = () => true): Promise<EpisodeDraft | null> {
    const langName = getLanguageName(language), total = script.beats.length;
    const ask = (model?: string) => callOpenAI<EpisodeDraft>([{ role: 'system', content: WRITER }, { role: 'user', content: `Write episode ${number} of ${total} of the serial "${script.title}" in ${langName}. The reader learns ${langName} and fills in some of their saved words while reading.

Setting: ${script.setting}
Narrator, always in the first person: ${script.narrator}
Others (Chinese name in brackets, use exactly that in cn): ${script.cast.join(' | ')}
What is really going on (${number === total ? 'now it may come out' : 'do not tell or hint at it before the plot does'}): ${script.truth}
${toldSoFar(told)}
THIS EPISODE: ${plot}

${planned.length ? `Saved words planned for this episode:\n${planned.map(({ word, use }) => `- ${word.word} = ${word.meaning}${use ? ` (${use})` : ''}`).join('\n')}` : `The reader's saved words: ${listed(offered)}`}
${met.length ? `\nWords the reader met in earlier episodes: ${listed(met)}\n` : ''}
How to write:
- Tell exactly this plot, in this order, and end on its last point. Lines given in quotes are the jokes: keep them, almost word for word, but as a native ${langName} speaker would say them. No new mysteries or people. You may show more of the scene than the plot says: what somebody holds, does with the hands, how they look or speak, what stands around, a short exchange. Every such detail must be something one would really see there, and it must make the scene clearer or funnier. Whoever or whatever appears for the first time is introduced in passing; never write as if the reader already knew them.
- Voice: a friend tells you something odd that happened, dry and deadpan, never explaining the joke. Like this: ${LEVELS[level].voice[language]}
- ${LEVELS[level].form} Present tense; what happened before the story in the past tense. Vary the openings of the sentences.
- ${number > 1 ? 'Pick the thread up in the first sentence. Do not introduce the place, the people or the situation again.' : 'The first two sentences say who is speaking and where, in passing. Take from the setting and the narrator only what this plot needs, do not list it.'}
- Work 6 or 7 of the saved words in, each exactly once, in the meaning given and in its usual construction, each in a different sentence, none in the first one. Prefer nouns and verbs. Adverbs, particles and set phrases (such as eigentlich, immerhin, ausgerechnet, offensichtlich, vermutlich, auf jeden Fall, so far) are what most often goes wrong: at most one of that kind, and only in a kind of sentence where it can stand. Test each word: would a native author who has never seen this list write exactly this word here, with this verb, this preposition, this object? If another word comes to mind first, leave the saved word out. A sentence that is only there to house a word goes: smells, silence, light, noise, keys, drawers or the narrator's embarrassment or surprise are not filler. 5 words that fit are better than 7 that do not.
${met.length ? '- One to three of the words from earlier episodes may come up again, in any form, where this scene has a place for them anyway, in a new situation; never repeat an object, a gesture or a sentence of an earlier episode for their sake. They are not gaps.\n' : ''}- Every he, she, it, this and "the ..." refers to somebody or something that this episode has already named in ${langName}, not only in the Chinese.
- Everything else is ${LEVELS[level].everyday(langName)}.
- Flawless grammar: gender, case, endings, verb position, tense, prepositions, punctuation${language === 'de' ? '; „…“ for quotes, Schein (not Note) for a banknote' : '; “…” for quotes'}. A quotation stays within one entry, even if it has several sentences.
- cn: 每句对应的中文，像中文小说一样自然，不增不减。要填的词在译文里要看得出它本来的意思，不能为了通顺换成别的意思。
- gaps: the saved words you used: "word" copied from the list without its meaning, "sentence" the number of the sentence (from 1), "text" the word as it stands in the sentence, copied exactly, without article or infinitive "to" (a separable verb or a phrase may be split: list every part in order), "cn" its dictionary meaning that fits here, in 1 to 6 Chinese characters; never a meaning the word does not have.
- title: 本集中文标题，2 到 8 个字，不剧透。

JSON: {"title":"","sentences":[{"text":"","cn":""}],"gaps":[{"word":"","sentence":1,"text":[""],"cn":""}]}` }], apiKey, model ? 'low' : 'medium', (data) => {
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
    }, onError, { ...WRITING, model });
    return await ask(STRONGER) ?? (wanted() ? await ask() : null);
}

/** 另外请求一次校对，返回改好的句子，以及真正用对了的词。 */
export function checkEpisode({ script, language, plot, told, offered }: EpisodeRequest, draft: EpisodeDraft, apiKey: string, onError?: (message: string) => void): Promise<Pick<EpisodeDraft, 'sentences' | 'gaps'> | null> {
    const meaningOf = (name: string) => offered.find(({ word }) => word === name)?.meaning;
    return callOpenAI<Pick<EpisodeDraft, 'sentences' | 'gaps'>>([{ role: 'system', content: EDITOR }, { role: 'user', content: `This is an episode of a funny serial story in ${getLanguageName(language)} for a Chinese learner, who will learn from every sentence. It must be flawless.
Names in Chinese: ${script.cast.map((entry) => entry.split(':')[0]).join(', ')}
${toldSoFar(told)}What this episode tells: ${plot}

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
        for (const { index, fixed } of list(data.defects, (item) => ({ index: Number(item.sentence) - 1, fixed: { text: oneLine(item.text), cn: oneLine(item.cn) } }))) {
            // 同一句可能报了两处：各改各的，照抄原文的那一半不能把前一处的改动冲掉
            const before = draft.sentences[index];
            if (before && !PLACEHOLDER.test(fixed.text + fixed.cn)) sentences[index] = { text: fixed.text && fixed.text !== before.text ? fixed.text : sentences[index].text, cn: fixed.cn && fixed.cn !== before.cn ? fixed.cn : sentences[index].cn };
        }
        // 用得勉强的词留在句子里也不拿来考；没有评到的照旧
        const verdicts = new Map(list(data.words, (item) => ({ word: findOffered(text(item.word), offered)?.word ?? '', ok: item.ok !== false, hint: text(item.hint) })).map((entry) => [entry.word, entry]));
        const gaps = draft.gaps.filter(({ word }) => verdicts.get(word)?.ok !== false).map((gap) => ({ ...gap, cn: verdicts.get(gap.word)?.hint || gap.cn }));
        return { sentences, gaps };
    }, onError, WRITING);
}

/**
 * 最后换更强的模型校对一遍，返回改好的句子和还拿来问的词。连不上它时退回默认的。学的人会照着每一句去用，错一处比别处不够有趣要紧。
 * 同样的 26 处已知错误，默认的模型想得更久也只找出 11 处，这个全找到了。
 * 填空词先让它不看这个词、按自己的说法写一遍，再比两边哪里不同：直接问「这样用对不对」时五处只找得出一处。
 */
export async function proofread({ script, number, language, told }: Pick<EpisodeRequest, 'script' | 'number' | 'language' | 'told'>, { sentences, gaps }: Pick<EpisodeDraft, 'sentences' | 'gaps'>, apiKey: string, onError?: (message: string) => void, wanted: () => boolean = () => true): Promise<Pick<EpisodeDraft, 'sentences' | 'gaps'> | null> {
    const langName = getLanguageName(language);
    const ask = (model?: string) => callOpenAI<Pick<EpisodeDraft, 'sentences' | 'gaps'>>([{ role: 'system', content: `You are a native ${langName} copy editor and lexicographer who also reads Chinese like a native. Always respond with valid JSON only. All Chinese output must be Simplified Chinese.` }, { role: 'user', content: `Episode ${number} of a serial story for Chinese learners of ${langName}, written by a foreign writer who also translated it. The learner takes every sentence as a model, so anything false in it is learned. The narration is in the present tense, dry and simple; that is intended.

Names in Chinese: ${script.cast.map((entry) => entry.split(':')[0]).join(', ')}
${told.length ? `What the reader has read so far:\n${told.map((episode, index) => `${index + 1}. ${episode}`).join('\n')}\n` : ''}
THIS EPISODE:
${sentences.map(({ text: sentence, cn }, index) => `${index + 1}. ${sentence}\n   ${cn}`).join('\n')}

The writer had to use these words, so some may be forced into sentences where a native writer would have taken another word:
${gaps.map(({ word, sentence, cn }, index) => `${index + 1}. ${word} (sentence ${sentence + 1}, explained to the reader as ${cn})`).join('\n')}

Step 1, "words". For EVERY word write "native": the sentence as a native writer would write it for the same idea if the word did not have to be used. Write what comes first to your mind; it may be identical. Where it differs, decide in "kind": "style" (the given word is equally correct) or "misuse" (wrong meaning, construction, kind of sentence, tense or object, a false friend, a word used for another kind of place or person than it is used for, or not what the reader is told it means).
Step 2, "defects". Read the episode once more, sentence by sentence, first the ${langName}, then the Chinese beside it, and report every sentence that a careful native editor MUST correct:
- grammar: case, gender, ending, preposition, verb form, idiom, punctuation${language === 'de' ? '; "sich wundern" for asking oneself something (sich fragen)' : '; "Next Sunday" for the Sunday after the last scene (a story says "The next Sunday")'}.
- reference: a pronoun or "the ..." whose person or thing has not been named in this episode in ${langName}, or which grammatically points to something else.
- logic: it contradicts what was read before, an earlier sentence of this episode, or how the last episode ended (who is where, what is already known or already done); it answers a question nobody asked; it gives a wrong reason (although for because).
- translation: the Chinese says something else than the ${langName}, refers to another person or thing (他/她/它), takes a word in a sense it does not have here, or is not Chinese a native would write.
Not matters of taste, not mere stiffness. Often there is nothing or one thing to report.
For each defect give the whole corrected sentence in "text" and its natural Chinese in "cn", changing as little as possible, keeping the other listed words, and fitting between its neighbours. Give the same two fields for every "misuse", without the word. In "cn" write “……，”他说。 for quotations, and nothing in ${langName} except names that stood there before.

JSON: {"words":[{"n":1,"native":"","kind":"","why":"","cn":"","text":""}],"defects":[{"sentence":1,"problem":"","text":"","cn":""}]}` }], apiKey, 'low', (data) => {
        if (!Array.isArray(data.words) || !Array.isArray(data.defects)) return null;
        const fixed = sentences.slice();
        const apply = (index: number, sentence: string, cn: string) => {
            // 中文里偶尔混进一个外文词；不知道说的是谁时，还会留个空让人填。宁可不改
            const before = sentences[index], latin = cn.match(/[\p{Script=Latin}\p{M}]{2,}/gu) ?? [];
            if (before && sentence && !PLACEHOLDER.test(sentence + cn) && /\p{Script=Han}/u.test(cn) && latin.every((word) => before.cn.includes(word))) fixed[index] = { text: sentence, cn };
        };
        for (const item of list(data.defects, (entry) => ({ index: Number(entry.sentence) - 1, sentence: oneLine(entry.text), cn: oneLine(entry.cn) }))) apply(item.index, item.sentence, item.cn);
        // 用错的词不再问；那一句换成不用它的说法，换不成就留着
        const misused = list(data.words, (item) => text(item.kind).toLowerCase() === 'misuse' && gaps[Number(item.n) - 1] ? { gap: gaps[Number(item.n) - 1], sentence: oneLine(item.text) || oneLine(item.native), cn: oneLine(item.cn) } : null);
        for (const { gap, sentence, cn } of misused) apply(gap.sentence, sentence, cn);
        return { sentences: fixed, gaps: gaps.filter((gap) => !misused.some((entry) => entry.gap === gap)) };
    }, onError, { ...WRITING, model });
    return await ask(STRONGER) ?? (wanted() ? await ask() : null);
}

const NEGATION = /^(?:not|never|cannot|\p{L}+n['’]t|nicht|nie|niemals|kein\p{L}*)$/iu;
/** 「没听见」是整句的意思，这个词还是「听见」：把不、没和它们的译法从一条里拿掉，不然存下来的意思正好相反。 */
const withoutNegation = (parts: string[], base: string, cn: string) => {
    const pieces = parts.flatMap((part) => part.split(/\s+/));
    if (!pieces.some((piece) => NEGATION.test(piece)) || base.split(' ').some((piece) => NEGATION.test(piece))) return { parts, cn };
    // 不必、没关系这样的拿掉一个字就不成意思，听不见、睡不着的不在开头：这几种整条不要
    const plain = /^(?:不[必用该得许准错同再过少]|没关系|未来|别[的人处])/.test(cn) ? '' : cn.replace(/^(?:从来没有?|从来不|从未|从不|不能|不会|没有|没能|没|不|别|未)/, '');
    return { parts: pieces.filter((piece) => !NEGATION.test(piece)), cn: /[不没未]/.test(plain) ? '' : plain };
};
/** 点词看的一条。介词、代词这类，和「um … zu」这样拆开的说法，点了只说意思，不提示存进生词本。 */
const readEntry = (sentence: string, language: 'en' | 'de') => (item: Record<string, unknown>): StoryWord | null => {
    const base = text(item.base), kind = text(item.kind).toLowerCase();
    const copied = (Array.isArray(item.text) ? item.text : [item.text]).map(text).filter(Boolean), whole = copied.filter((part) => !/^['’](?:s|m|re|ve|ll|d)$/i.test(part));
    // I’ve lost 只抄了 ’ve 的：它不是单独的词，找不到位置，留下 lost
    const { parts, cn } = withoutNegation(whole.length ? whole : copied, base, text(item.cn));
    if (!base || !/\p{L}/u.test(parts.join('')) || !/\p{Script=Han}/u.test(cn) || !locateParts(sentence, parts, base).length) return null;
    // 上限与 server/story.ts 相同：为了一条释义，整集都存不进云端不值得
    if (parts.length > 6 || parts.some((part) => part.length > 200) || base.length > 200 || cn.length > 100) return null;
    // 冠词和 dass 的释义总是照着译文硬凑的；名词没写冠词就不知道是哪一个，宁可不给
    if ((language === 'de' ? /^(?:der|die|das|ein|eine|dass)$/i : /^(?:the|an?)$/i).test(base) || language === 'de' && kind === 'noun' && !/^(?:der|die|das)(?:\/(?:der|die|das))* \p{Lu}/u.test(base)) return null;
    // 「是」还是「在」常常选错，两个都写上就不会错
    if (base === (language === 'de' ? 'sein' : 'be') && !cn.includes('的')) return { parts, base, cn: '是，在，有' };
    return { parts, base: base === 'ihr' && cn.startsWith('您') ? 'Ihr' : base, cn, ...(['noun', 'verb', 'adjective', 'adverb', 'phrase'].includes(kind) && !/\.{2,}|…/.test(base) ? {} : { small: true }) };
};
/** 每一句里各个词的意思，读的时候点一下就能看。 */
export function explainWords(sentences: StorySentence[], language: 'en' | 'de', apiKey: string, onError?: (message: string) => void): Promise<StoryWord[][] | null> {
    const german = language === 'de';
    return callOpenAI<StoryWord[][]>([{ role: 'system', content: EDITOR }, { role: 'user', content: `A Chinese learner reads this ${getLanguageName(language)} story. When they tap a word, they see its dictionary form and what it means here, and may save it as a vocabulary card. So every entry must be true as a dictionary entry on its own, and it must also fit this sentence.

${sentences.map(({ text: sentence, cn }, index) => `${index + 1}. ${sentence}\n   ${cn}`).join('\n')}

For every sentence list its words in order, each word once.
Leave out: articles, names of people, personal pronouns that are the subject${german ? ', "zu" before an infinitive, "dass"' : ', "to" before an infinitive, "that" before a clause'}.
What belongs together is ONE entry with all its parts as they stand in the sentence, never two entries:
${german ? `- a separable verb with its prefix ("starre … an" → anstarren), a reflexive verb with its pronoun ("fühle mich" → sich fühlen)
- a verb with its auxiliary ("hat … geklopft" → klopfen, "wird … verschickt" → verschicken), so haben, sein and werden get an entry of their own only as full verbs. But können, müssen, wollen, sollen, dürfen, mögen (also könnte, möchte) always get their own entry, apart from the verb they go with
- a verb or noun with the preposition it needs in this meaning ("zählen auf", "stolpern über"), a fixed phrase ("nicht einmal", "die Hand geben", "hätte … gern", "genau wie", "nächstes Jahr", "um … zu")` : `- a phrasal verb with its particle ("figure … out"), a verb with the preposition it needs in this meaning ("insist on")
- a verb with its auxiliary ("has … ended" → end, "will … say" → say); be, have and do get an entry of their own only as full verbs
- a fixed phrase ("at least", "make up one's mind")`}
An entry holds only its own words, never the noun or the object in between: "stellt … auf den Tisch" is stellen and auf, not aufstellen; a prefix belongs to the verb only if it stands at the end of its clause.
The "not" of a sentence stays with the word that says it: ${german ? 'in "kein einziges" is einzig 单个的, never 一个也没有; "niemand … mehr" is one entry, 再也没有人; "bekommt … nicht" is two, bekommen 得到 and nicht 不' : 'in "not a single" is single 单个的, never 一个也没有; "don’t … hear" is two entries, don’t 不 (base "don’t") and hear 听见; "can’t … pretend" is can’t 不能 and pretend 假装; "never … look at" is never and look at'}. A word never gets the meaning of its neighbour${german ? '' : ': in "she’s late" be is 是, not 迟到'}.
Fields:
- "text": the parts, copied exactly from the sentence.
- "base": ${german ? 'the dictionary form: nouns in the nominative singular with their article ("der Schlüssel"), verbs in the infinitive with "sich" if reflexive, adjectives without ending ("klein", but "erste", "nächste", "linke", "rechte"), possessives as they are listed ("mein", "ihr")' : 'the dictionary form: nouns in the singular without article, verbs in the infinitive without "to", possessives as they are ("my")'}.
- "kind": noun, verb, adjective, adverb, phrase, or other (prepositions, conjunctions, pronouns, possessives, particles, numbers).
- "cn": 这个词本身的意思，选符合这一句的那个义项，1 到 8 个汉字。不要抄译文里恰好站在那个位置的字：von 在 „Geruch von Kaffee“ 里是「……的」，不是「从」；über 在 „über einen Stuhl stolpern“ 里不是「被」。下电梯的 aussteigen 写「出来，下（车、电梯）」，不只写「下车」。

JSON: {"sentences":[{"n":1,"words":[{"text":[""],"base":"","kind":"","cn":""}]}]}` }], apiKey, 'medium', (data) => {
        const found = new Map(list(data.sentences, (item) => ({ index: Number(item.n) - 1, words: item.words })).map(({ index, words }) => [index, words]));
        const entries = sentences.map(({ text: sentence }, index) => list(found.get(index), readEntry(sentence, language)).slice(0, 60));
        // 漏了好几句的不如下次重来
        return entries.filter((words) => words.length).length * 4 >= sentences.length * 3 ? entries : null;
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

/** 每个人的中文名先定好：没定时每一集各译各的，同一个人会换三个名字。模型五次里有一次漏掉，补不上就照旧。 */
async function nameCast(script: StoryScript, apiKey: string): Promise<StoryScript> {
    const missing = script.cast.filter((entry) => !/\p{Script=Han}/u.test(entry.split(':')[0]));
    if (!missing.length) return script;
    const names = await callOpenAI<string[]>([{ role: 'system', content: EDITOR }, { role: 'user', content: `People in a story that is set here: ${script.setting}
${missing.map((entry, index) => `${index + 1}. ${entry}`).join('\n')}

Give each the Chinese name a translator would use: 人名按通行的音译，两三个字最好；称呼一起译（Frau Ott 是 奥特太太）；动物也要有名字。

JSON: {"names":["one for each, in the same order"]}` }], apiKey, 'low', (data) => {
        const found = (Array.isArray(data.names) ? data.names : []).map(text);
        return found.length === missing.length && found.every((name) => /^[\p{Script=Han}·]{1,12}$/u.test(name)) ? found : null;
    });
    if (!names) return script;
    return { ...script, cast: script.cast.map((entry) => { const at = missing.indexOf(entry); return at < 0 ? entry : entry.replace(/^[^:,(]*/, (name) => `${name.trim()} (${names[at]})`).slice(0, 500); }) };
}

/**
 * 把用户的一句话变成十集的剧本：先写，再请求一次按读者的眼光改。改的那次没成时用第一稿。wanted 在两次请求之间再问一遍。
 * 用更强的模型：十天的好坏都在这一步。盲读时同一个点子由它编的平均 7.8 分，默认的 6.1 分。连不上时退回默认的。
 */
export async function writeScript(wish: string, apiKey: string, onError?: (message: string) => void, wanted: () => boolean = () => true): Promise<StoryScript | null> {
    const { STORY_SCRIPTS } = await import('./storyScripts');
    const examples = STORY_SCRIPTS.filter(({ key }) => key === 'colleague' || key === 'shoe').map(asPlan).join('\n');
    const rules = `What readers reward:
- Day 1 shows ONE odd, visible fact that can be said in a single sentence and is close to impossible or absurd. The last line of day 1 is a joke or a small shock.
- One question carries the whole story. The reason is human, a little sad and a little funny, and somebody SAYS IT ALOUD in a scene on day 4 or 5. It explains everything shown.
- After that something is at stake: the narrator's own well-meant act, a visit or a deadline puts it in danger. Days 6 to 9 get worse in ways that follow from each other, with a real cliffhanger on at least two of them.
- Every day has one clear picture, one place, one new turn, and ends on a new fact, a danger or a line of speech that makes one smile. A reader who forgot the details can still follow.
- The last day repeats day 1 with a new meaning: the same place, object or sentence, seen from the other side.
- The humour comes from people: how they talk, what they are proud of, what they pretend.
What makes them stop:
- Procedures: forms, notices, hearings, permits, bills, technical steps. Several similar objects or people that one has to keep apart. Arithmetic.
- The key step only hinted at in a gesture or a look; shy little habits with nothing at stake; two days with the same kind of surprise; a day that only repeats or waits.
- Broken logic: somebody knows something and acts as if they did not, without a reason. Moral, wisdom, "suddenly I understand", villains, violence, sex, politics, a dream, technology that explains itself.`;
    const ask = async (content: string, onFailure?: (message: string) => void) => {
        const request = (model?: string) => callOpenAI<StoryScript>([{ role: 'system', content: WRITER }, { role: 'user', content }], apiKey, 'medium', readScript, onFailure, { ...WRITING, model });
        return await request(STRONGER) ?? (wanted() ? await request() : null);
    };
    const draft = await ask(`Plan a serial story of ${EPISODES} episodes. One episode is read per day, in one minute, on a phone, by an adult Chinese speaker who learns German and English. Each episode will later be told in about 12 very simple sentences by a first-person narrator, dry and deadpan.

The reader's wish (Chinese): ${wish}
Give the reader what they wished for: whatever the wish names must be there on day 1 and carry the story, in the mood the wish asks for. The rest is yours; be bold rather than quiet.

Plans that worked well. Learn from how they are built, do not reuse their plots:
${examples}

${rules}

Form:
- narrator starts with "I:": a job or a situation and one small weakness that matters in the plot. A character in this world, not somebody who learns a language, unless the wish says so.
- 2 or 3 others, each with one habit that comes back. Few places, a real present-day place in Germany, Austria, Switzerland, Britain or Ireland unless the wish says otherwise.
- Every beat is one scene that can be seen like a film: who does what, one to three short lines of speech in quotes, the last sentence is the punch line of the day. Each beat follows from the one before. Whoever appears for the first time gets half a sentence of introduction. Jokes must work in German and in English: no wordplay. Everything easy to tell with everyday words at level A2 to B1.
- title: 中文剧名，4 到 10 个字，不剧透。tease: 一到两句中文，像书封底，用「我」说出第一集那件怪事，30 到 45 个字，不剧透原因。narrator, setting, cast (each "Name (中文名): who, one habit"), truth and beats (exactly ${EPISODES}, 45 to 75 words each) in English.

JSON: ${SCRIPT_SHAPE}`, onError);
    if (!draft || !wanted()) return null;
    const better = await ask(`This is the plan of a serial story of ${EPISODES} very short episodes. The reader's wish was: ${wish}

${asPlan(draft)}

${rules}

Read it as that reader, who gets one beat a day and does not know "truth": would you open the app tomorrow? Find the days that only repeat or wait, what is unclear or illogical, the last lines that are flat, and what is quieter than it could be. Then return the whole plan written once more and better, in the same form and length (title and tease in Chinese, the rest in English). Keep what the reader wished for and what already works.

JSON: ${SCRIPT_SHAPE}`);
    const script = better ?? draft;
    return wanted() ? nameCast(script, apiKey) : script;
}
