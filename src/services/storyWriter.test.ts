import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Word } from '../types';
import { checkEpisode, explainWords, proofread, stageEpisode, writeEpisode, writeScript, type EpisodeDraft } from './storyWriter';
import { STORY_SCRIPTS } from './storyScripts';

const word = (id: string, name: string, meaning: string): Word => ({ id, word: name, meaning, language: 'de', example: '', exampleCn: '', category: '', date: '2026-01-01', timestamp: 0 });
const offered = [word('a', 'anklopfen', '敲门'), word('b', 'zuverlässig', '可靠的')];
const request = { script: STORY_SCRIPTS[0], number: 2, language: 'de' as const, plot: 'Milo knocks at nine sharp.', told: ['Gestern kam Milo zu spät.'], offered, planned: [{ word: offered[0], use: 'Milo at the door' }], met: [word('c', 'Pfütze', 'die Pfütze; 水坑')], level: 'same' as const };
const draft: EpisodeDraft = { title: '敲门', sentences: [{ text: 'Es ist neun.', cn: '九点了。' }, { text: 'Er klopft leise an.', cn: '他轻轻敲门。' }, { text: 'Milo ist zuverlässig.', cn: '米洛很守时。' }],
    gaps: [{ word: 'anklopfen', sentence: 1, parts: ['klopft', 'an'], cn: '敲门' }, { word: 'zuverlässig', sentence: 2, parts: ['zuverlässig'], cn: '守时' }] };
const reply = (...answers: unknown[]) => {
    // 给的几次用完以后都算连不上
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 500 }));
    for (const answer of answers) send.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), { status: 200 }));
    return { send, model: (index: number) => JSON.parse(String(send.mock.calls[index][1]!.body)).model as string, prompt: (index = 0) => JSON.parse(String(send.mock.calls[index][1]!.body)).messages[1].content as string };
};
afterEach(() => { vi.restoreAllMocks(); });

describe('把词织进剧情', () => {
    it('给出全部存着的词、要优先的词、前情和这一集的剧情；不认识的和重复的词不算', async () => {
        const { prompt } = reply({ scene: 'Milo knocks.', words: [{ word: 'anklopfen (敲门)', use: 'the door' }, { word: 'fremd', use: 'x' }, { word: 'anklopfen', use: 'again' }] });
        expect(await stageEpisode(request, [offered[1]], 'sk-test')).toEqual({ plot: 'Milo knocks.', planned: [{ word: offered[0], use: 'the door' }] });
        for (const part of ['zuverlässig = 可靠的', 'take them before the others where they fit equally well: zuverlässig', 'Gestern kam Milo zu spät.', `THIS EPISODE (2): ${STORY_SCRIPTS[0].beats[1]}`, STORY_SCRIPTS[0].beats[2]]) expect(prompt()).toContain(part);
    });
    it('一个词都没织进去时不算', async () => { reply({ scene: 'Milo knocks.', words: [] }); expect(await stageEpisode(request, [], 'sk-test')).toBeNull(); });
});

describe('写一集', () => {
    it('原文只有引语时，去掉译文自己添的「某某说」；原文说了是谁说的就留着', async () => {
        reply({ title: '沙发', sentences: [{ text: '„Das hatten wir uns versprochen.“', cn: '“我们都答应过，”奥特太太说。' }, { text: '„Und dann?“', cn: '“然后呢？”本问。' }, { text: '„Nein“, sagt Ben.', cn: '“不，”本说。' }, { text: 'Ich nicke.', cn: '我点头，嘴里“嗯，”地说。' }], gaps: [] });
        expect((await writeEpisode(request, 'sk-test'))?.sentences.map(({ cn }) => cn)).toEqual(['“我们都答应过。”', '“然后呢？”', '“不，”本说。', '我点头，嘴里“嗯，”地说。']);
    });
    it('读出句子和空，去掉汉字中间多出来的空格；织好的剧情、定下的词、前情和见过的词都在提示词里', async () => {
        const { send, prompt } = reply({ title: '敲门', sentences: [{ text: 'Es ist\nneun.', cn: '九点 了。' }, { text: 'Er klopft an.', cn: '他敲 Milo 的门。' }], gaps: [{ word: 'anklopfen', sentence: 2, text: ['klopft', 'an'], cn: '敲门' }, { word: 'zuverlässig', sentence: '?', text: 'x' }, { word: '', sentence: 1, text: 'neun' }] });
        expect(await writeEpisode(request, 'sk-test')).toEqual({ title: '敲门', sentences: [{ text: 'Es ist neun.', cn: '九点了。' }, { text: 'Er klopft an.', cn: '他敲 Milo 的门。' }], gaps: [{ word: 'anklopfen', sentence: 1, parts: ['klopft', 'an'], cn: '敲门' }] });
        for (const part of ['anklopfen = 敲门 (Milo at the door)', 'Gestern kam Milo zu spät.', 'THIS EPISODE: Milo knocks at nine sharp.', 'Pfütze = die Pfütze; 水坑']) expect(prompt()).toContain(part);
        expect(prompt()).not.toContain(STORY_SCRIPTS[0].beats[1]);
        expect(prompt()).toContain('together 100 to 140 words'); expect(prompt()).toContain('CEFR A2 to B1');
        // 思考也算在里面，默认的上限有时不够用，整集就白写了
        expect(JSON.parse(String(send.mock.calls[0][1]!.body)).max_completion_tokens).toBe(16_384);
    });
    it('最近读得很顺就写长一点、难一点，吃力就短一点、简单一点', async () => {
        for (const [level, length, everyday, sample] of [['harder', '130 to 165 words', 'CEFR B1)', 'obwohl ich die Antwort schon ahne'], ['same', '100 to 140 words', 'CEFR A2 to B1)', 'Der Kuchen ist immer perfekt.'], ['easier', '70 to 95 words', 'CEFR A2)', 'Der Kuchen ist perfekt.']] as const) {
            vi.restoreAllMocks(); const { prompt } = reply({ title: 'x', sentences: draft.sentences, gaps: [] });
            await writeEpisode({ ...request, level }, 'sk-test'); for (const part of [length, everyday, sample]) expect(prompt()).toContain(part);
        }
    });
    it('有一句读不出来就整集不要，免得空对错句子', async () => {
        reply({ title: '', sentences: [{ text: 'Es ist neun.', cn: '九点了。' }, { text: 'Er klopft an.' }], gaps: [] });
        expect(await writeEpisode(request, 'sk-test')).toBeNull();
    });
    it('词名多抄了释义也认得，存成词库里的写法；没给过的词不要；标题里的引号留着', async () => {
        const sentences = [{ text: 'Es ist neun.', cn: '九点了。' }, { text: 'Er klopft an.', cn: '他敲门。' }];
        reply({ title: '《“九点”见》', sentences, gaps: [{ word: 'Anklopfen = 敲门', sentence: 2, text: ['klopft', 'an'], cn: '敲门' }, { word: 'neun', sentence: 1, text: ['neun'], cn: '九' }] });
        expect(await writeEpisode(request, 'sk-test')).toMatchObject({ title: '“九点”见', gaps: [{ word: 'anklopfen' }] });
        // 编号数错了一句，照句子里真有的来；哪句都没有的留给后面核对
        vi.restoreAllMocks(); reply({ title: 'x', sentences, gaps: [{ word: 'anklopfen', sentence: 1, text: ['klopft', 'an'], cn: '敲门' }, { word: 'zuverlässig', sentence: 2, text: ['zuverlässig'], cn: '可靠' }] });
        expect((await writeEpisode(request, 'sk-test'))!.gaps.map(({ sentence }) => sentence)).toEqual([1, 1]);
        for (const [title, kept] of [['“九点”和“十点”', '“九点”和“十点”'], ['「回家」', '回家'], ['《》', '《》']]) { vi.restoreAllMocks(); reply({ title, sentences, gaps: [] }); expect((await writeEpisode(request, 'sk-test'))!.title).toBe(kept); }
    });
});

describe('校对一集', () => {
    it('改好有错的句子，编号不存在的不理会；没写新译文时留用原来的', async () => {
        const { prompt } = reply({ words: [], defects: [{ sentence: 1, text: 'Es ist neun Uhr.', cn: '' }, { sentence: 9, text: 'Fremd.', cn: '多余。' }, { sentence: 3, text: '', cn: '米洛很可靠。' }] });
        const checked = await checkEpisode(request, draft, 'sk-test');
        expect(checked!.sentences).toEqual([{ text: 'Es ist neun Uhr.', cn: '九点了。' }, draft.sentences[1], { text: 'Milo ist zuverlässig.', cn: '米洛很可靠。' }]);
        expect(checked!.gaps).toEqual(draft.gaps);
        expect(prompt()).toContain('zuverlässig (saved as: 可靠的): "zuverlässig" in sentence 3, hint 守时');
    });
    it('用得勉强的词不再拿来考，提示换成词典里有的意思', async () => {
        reply({ words: [{ word: 'anklopfen', ok: false, hint: '敲门' }, { word: 'zuverlässig', ok: true, hint: '可靠' }], defects: [] });
        expect((await checkEpisode(request, draft, 'sk-test'))!.gaps).toEqual([{ ...draft.gaps[1], cn: '可靠' }]);
    });
    it('评语里的词多抄了释义，照样对得上', async () => {
        reply({ words: [{ word: 'anklopfen (敲门)', ok: false, hint: '' }, { word: 'zuverlässig = 可靠的', ok: true, hint: '' }], defects: [] });
        expect((await checkEpisode(request, draft, 'sk-test'))!.gaps).toEqual([draft.gaps[1]]);
    });
    it('同一句报了两处时，两处都改上，照抄原文的那一半不冲掉前一处', async () => {
        reply({ words: [], defects: [{ sentence: 2, text: 'Er klopft leise an die Tür.', cn: '他轻轻敲门。' }, { sentence: 2, text: 'Er klopft leise an.', cn: '他轻声敲了敲门。' }] });
        expect((await checkEpisode(request, draft, 'sk-test'))!.sentences[1]).toEqual({ text: 'Er klopft leise an die Tür.', cn: '他轻声敲了敲门。' });
    });
    it('没有给出校对结果时不当作没有错', async () => {
        reply({ words: [] });
        expect(await checkEpisode(request, draft, 'sk-test')).toBeNull();
    });
});

describe('最后校对', () => {
    const proof = () => proofread(request, draft, 'sk-test'), [first, second, third] = draft.sentences;
    it('改掉有错的句子；用错的词不再问，那一句换成不用它的说法，只是说法不同的照旧；用更强的模型', async () => {
        const { model, prompt } = reply({ defects: [{ sentence: 1, problem: 'x', text: 'Es ist genau neun.', cn: '九点整。' }, { sentence: 9, text: 'Fremd.', cn: '多的。' }],
            words: [{ n: 1, native: 'Er klopft an.', kind: 'style', text: 'Er klopft an.', cn: '他敲门。' }, { n: 2, native: 'Milo kommt pünktlich.', kind: 'misuse', why: 'x', text: 'Milo ist pünktlich.', cn: '米洛很准时。' }, { n: 7, native: 'Fremd.', kind: 'misuse' }] });
        expect(await proof()).toEqual({ sentences: [{ text: 'Es ist genau neun.', cn: '九点整。' }, second, { text: 'Milo ist pünktlich.', cn: '米洛很准时。' }], gaps: [draft.gaps[0]] });
        expect(model(0)).toContain('sol'); for (const part of ['1. Gestern kam Milo zu spät.', '2. Er klopft leise an.\n   他轻轻敲门。', '2. zuverlässig (sentence 3, explained to the reader as 守时)']) expect(prompt()).toContain(part);
    });
    it('没给中文、中文里混进外文的改法不用；原来就有的人名可以有', async () => {
        reply({ words: [], defects: [{ sentence: 1, text: 'Es ist genau neun.', cn: '' }, { sentence: 2, text: 'Er klopft leise gegen die Tür.', cn: '他轻轻 gegen 门。' }] }); expect((await proof())!.sentences).toEqual([first, second, third]);
        // 不知道说的是谁，留了个空：照原来的
        vi.restoreAllMocks(); reply({ words: [], defects: [{ sentence: 1, text: '[Name der Person] ist noch nicht da.', cn: '［此处填名字］还没来。' }, { sentence: 2, text: 'Er klopft an ___.', cn: '他敲门。' }] }); expect((await proof())!.sentences).toEqual([first, second, third]);
        vi.restoreAllMocks(); reply({ words: [], defects: [{ sentence: 1, text: 'Kim klopft.', cn: 'Kim敲门。' }] });
        expect((await proofread(request, { ...draft, sentences: [{ text: 'Kim klopfen.', cn: 'Kim 敲门。' }, second, third] }, 'sk-test'))!.sentences[0]).toEqual({ text: 'Kim klopft.', cn: 'Kim敲门。' });
    });
    it('那个模型用不了时换成平时的再查；两次都不行才算没查成', async () => {
        const { model } = reply({}, { words: [], defects: [] }); expect(await proof()).toEqual({ sentences: draft.sentences, gaps: draft.gaps }); expect(model(1)).toContain('luna');
        vi.restoreAllMocks(); reply({}, {}); expect(await proof()).toBeNull();
        // 这时已经换了故事或删掉了 Key，不再问第二次
        vi.restoreAllMocks(); const { send } = reply({}, { words: [], defects: [] }); expect(await proofread(request, draft, 'sk-test', undefined, () => false)).toBeNull(); expect(send).toHaveBeenCalledOnce();
    });
});

describe('点词看的释义', () => {
    const sentences = [{ text: 'Um neun klopft Milo an.', cn: '九点，米洛敲门。' }, { text: 'Der Schlüssel fehlt.', cn: '钥匙不见了。' }], explain = () => explainWords(sentences, 'de', 'sk-test');
    it('按句子排好；虚词不提示存；冠词、没写冠词的名词、数字、不是中文的和句子里找不到的不要', async () => {
        reply({ sentences: [{ n: 2, words: [{ text: ['Der'], base: 'der', kind: 'other', cn: '这' }, { text: ['Schlüssel'], base: 'der Schlüssel', kind: 'noun', cn: '钥匙' }, { text: ['fehlt'], base: 'fehlen', kind: 'verb', cn: 'missing' }, { text: ['fremd'], base: 'fremd', kind: 'adjective', cn: '陌生的' }] },
            { n: 1, words: [{ text: ['Um'], base: 'um', kind: 'other', cn: '在' }, { text: 'neun', base: 'neun', kind: 'other', cn: '九' }, { text: ['klopft', 'an'], base: 'anklopfen', kind: 'verb', cn: '敲门' }] }] });
        expect(await explain()).toEqual([[{ parts: ['Um'], base: 'um', cn: '在', small: true }, { parts: ['neun'], base: 'neun', cn: '九', small: true }, { parts: ['klopft', 'an'], base: 'anklopfen', cn: '敲门' }], [{ parts: ['Schlüssel'], base: 'der Schlüssel', cn: '钥匙' }]]);
        vi.restoreAllMocks(); reply({ sentences: [1, 2].map((n) => ({ n, words: [{ text: n === 1 ? ['neun'] : ['Schlüssel'], base: n === 1 ? 'um … zu' : 'Schlüssel', kind: n === 1 ? 'phrase' : 'noun', cn: '钥匙' }] })) });
        expect(await explain()).toBeNull();
    });
    it('云端收不下的一条不要，免得整集都存不进去', async () => {
        const long = [{ text: 'Es ist als ob gar nichts gewesen wäre.', cn: '好像什么都没发生过。' }];
        reply({ sentences: [{ n: 1, words: [{ text: ['als', 'ob', 'gar', 'nichts', 'gewesen', 'wäre', 'ist'], base: 'als ob', kind: 'phrase', cn: '好像' }, { text: ['nichts'], base: 'nichts', kind: 'other', cn: '没有'.repeat(60) }, { text: ['gar'], base: 'gar', kind: 'other', cn: '根本' }] }] });
        expect(await explainWords(long, 'de', 'sk-test')).toEqual([[{ parts: ['gar'], base: 'gar', cn: '根本', small: true }]]);
    });
    it('dass 不给点；称呼对方的 Ihr 写回大写', async () => {
        reply({ sentences: [{ n: 1, words: [{ text: ['dass'], base: 'dass', kind: 'other', cn: '说' }, { text: ['Ihr'], base: 'ihr', kind: 'other', cn: '您的' }, { text: ['ihre'], base: 'ihr', kind: 'other', cn: '她的' }] }] });
        expect(await explainWords([{ text: 'Ich weiß, dass Ihr Hund ihre Katze mag.', cn: '我知道您的狗喜欢她的猫。' }], 'de', 'sk-test')).toEqual([[{ parts: ['Ihr'], base: 'Ihr', cn: '您的', small: true }, { parts: ['ihre'], base: 'ihr', cn: '她的', small: true }]]);
    });
    it('不、没归它自己：动词不带着反过来的意思', async () => {
        const answer = (words: object[]) => { vi.restoreAllMocks(); reply({ sentences: [{ n: 1, words }] }); };
        answer([{ text: ['don’t', 'hear'], base: 'hear', kind: 'verb', cn: '没听见' }, { text: ['don’t'], base: 'don’t', kind: 'other', cn: '不' }, { text: ['single'], base: 'single', kind: 'adjective', cn: '单个的' }]);
        expect(await explainWords([{ text: 'We don’t hear a single note.', cn: '我们一个音也没听见。' }], 'en', 'sk-test')).toEqual([[{ parts: ['hear'], base: 'hear', cn: '听见' }, { parts: ['don’t'], base: 'don’t', cn: '不', small: true }, { parts: ['single'], base: 'single', cn: '单个的' }]]);
        // 意思不在开头的、去掉一个字就变样的也不要：存下来会是反的
        answer([{ text: ['can’t', 'hear'], base: 'hear', kind: 'verb', cn: '听不见' }, { text: ['doesn’t matter'], base: 'matter', kind: 'verb', cn: '没关系' }, { text: ['cannot', 'sleep'], base: 'sleep', kind: 'verb', cn: '不能睡' }, { text: ['never', 'laughs'], base: 'laugh', kind: 'verb', cn: '从来不笑' }]);
        expect(await explainWords([{ text: 'I can’t hear it, it doesn’t matter, I cannot sleep, he never laughs.', cn: '我听不见，没关系，我睡不着，他从来不笑。' }], 'en', 'sk-test')).toEqual([[{ parts: ['sleep'], base: 'sleep', cn: '睡' }, { parts: ['laughs'], base: 'laugh', cn: '笑' }]]);
        // 代替别的动词的 don’t、去掉以后不成意思的，都不要；短语自己带着 nicht 的照旧
        answer([{ text: ['don’t'], base: 'grow back', kind: 'verb', cn: '不会长回来' }, { text: ['don’t have to'], base: 'have to', kind: 'verb', cn: '不必' }, { text: ['now'], base: 'now', kind: 'adverb', cn: '现在' }]);
        expect(await explainWords([{ text: 'They don’t, and now you don’t have to.', cn: '不会，现在你不必了。' }], 'en', 'sk-test')).toEqual([[{ parts: ['now'], base: 'now', cn: '现在' }]]);
        answer([{ text: ['nicht einmal'], base: 'nicht einmal', kind: 'phrase', cn: '连……都不' }, { text: ['bekommt', 'nicht'], base: 'bekommen', kind: 'verb', cn: '没有得到' }, { text: ['ist'], base: 'sein', kind: 'verb', cn: '在' }]);
        expect(await explainWords([{ text: 'Er bekommt es nicht, nicht einmal heute, und es ist spät.', cn: '他没得到，今天也没有，而且很晚了。' }], 'de', 'sk-test')).toEqual([[{ parts: ['nicht einmal'], base: 'nicht einmal', cn: '连……都不' }, { parts: ['bekommt'], base: 'bekommen', cn: '得到' }, { parts: ['ist'], base: 'sein', cn: '是，在，有' }]]);
    });
    it('冠词按语言去掉：德语的 an、英语的 die 是词；只抄了 ’ve 的留下后面的动词', async () => {
        const one = async (language: 'en' | 'de', sentence: string, words: object[]) => { vi.restoreAllMocks(); reply({ sentences: [{ n: 1, words }] }); return (await explainWords([{ text: sentence, cn: '译文。' }], language, 'sk-test'))?.[0].map(({ parts, base }) => `${parts.join('…')}=${base}`); };
        expect(await one('de', 'Am Montag steht er an der Tür.', [{ text: ['Am'], base: 'an', kind: 'other', cn: '在' }, { text: ['an'], base: 'an', kind: 'other', cn: '在……旁' }, { text: ['der'], base: 'die', kind: 'other', cn: '这' }])).toEqual(['Am=an', 'an=an']);
        expect(await one('en', 'The old man died, and I’ve lost a hat.', [{ text: ['The'], base: 'the', kind: 'other', cn: '这' }, { text: ['died'], base: 'die', kind: 'verb', cn: '去世' }, { text: ['’ve', 'lost'], base: 'lose', kind: 'verb', cn: '弄丢' }, { text: ['a'], base: 'a', kind: 'other', cn: '一' }])).toEqual(['died=die', 'lost=lose']);
    });
    it('漏掉四分之一以上的句子就不要，下次再写', async () => { reply({ sentences: [{ n: 1, words: [{ text: ['klopft', 'an'], base: 'anklopfen', kind: 'verb', cn: '敲门' }] }] }); expect(await explain()).toBeNull(); });
});

describe('把一句话变成剧本', () => {
    const { key: _, ...plan } = { ...STORY_SCRIPTS[1], cast: ['Britta (布丽塔): the boss', 'Milo (米洛, 猫): a cat'] };
    it('写完再按读者的眼光改一次；改的那次没成时用第一稿', async () => {
        const { send, prompt } = reply(plan, { ...plan, title: '《改好的》' });
        expect(await writeScript('会说话的电梯', 'sk-test')).toEqual({ ...plan, key: '', title: '改好的' });
        expect(send).toHaveBeenCalledTimes(2); expect(prompt(0)).toContain('会说话的电梯'); expect(prompt(1)).toContain('会说话的电梯');
        vi.restoreAllMocks(); reply(plan, { ...plan, beats: plan.beats.slice(1) });
        expect(await writeScript('会说话的电梯', 'sk-test')).toMatchObject({ title: plan.title });
    });
    it('先用更会编故事的模型；它不能用时换回默认的那个，不白等', async () => {
        const { send, model } = reply({}, plan, {}, { ...plan, title: '改好的' });
        expect((await writeScript('会说话的电梯', 'sk-test'))!.title).toBe('改好的'); expect(send).toHaveBeenCalledTimes(4);
        expect(model(0)).not.toBe(model(1)); expect(model(2)).toBe(model(0)); expect(model(3)).toBe(model(1));
    });
    it('写第一稿的时候就不需要了，不再请求第二次', async () => {
        const { send } = reply(plan, plan); expect(await writeScript('会说话的电梯', 'sk-test', undefined, () => false)).toBeNull(); expect(send).toHaveBeenCalledOnce();
    });
    it('不足十集的不要；太长的截到云端收得下的长度', async () => {
        const { send } = reply({ ...plan, beats: plan.beats.slice(1) }, { ...plan, beats: plan.beats.slice(1) });
        expect(await writeScript('会说话的电梯', 'sk-test')).toBeNull(); expect(send).toHaveBeenCalledTimes(2);
        vi.restoreAllMocks(); reply({ ...plan, title: '长'.repeat(200), cast: Array.from({ length: 20 }, () => 'Milo (米洛)') }, {});
        const script = await writeScript('会说话的电梯', 'sk-test'); expect(script!.title).toHaveLength(60); expect(script!.cast).toHaveLength(8);
    });
    it('有人没给中文名时补上，免得每一集各译各的；补不成就照旧', async () => {
        const cast = ['Britta (布丽塔): the boss', 'Frau Ott, 70: she says 你好', 'Milo: a cat'];
        const { prompt } = reply(plan, { ...plan, cast }, { names: ['奥特太太', '米洛'] });
        expect((await writeScript('会说话的电梯', 'sk-test'))!.cast).toEqual([cast[0], 'Frau Ott (奥特太太), 70: she says 你好', 'Milo (米洛): a cat']);
        expect(prompt(2)).toContain('1. Frau Ott, 70'); expect(prompt(2)).not.toContain('Britta');
        for (const names of [['奥特太太'], ['奥特太太', 'Milo'], undefined]) { vi.restoreAllMocks(); reply(plan, { ...plan, cast }, { names }); expect((await writeScript('会说话的电梯', 'sk-test'))!.cast).toEqual(cast); }
    });
});
