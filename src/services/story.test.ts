import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoryGap, Word } from '../types';
import type { ReviewState } from './srs';
import { acceptEpisode, composeEpisode, gapOptions, hasStoryWords, offerStoryWords, planEpisode, shortMeaning, storyToday, type Story, type StoryEpisode } from './story';
import { STORY_SCRIPTS } from './storyScripts';
import type { EpisodeDraft } from './storyWriter';

const { write, check } = vi.hoisted(() => ({ write: vi.fn(), check: vi.fn() }));
vi.mock('./openai', async (original) => ({ ...await original<typeof import('./openai')>(), AI_CONTENT_ERROR: '内容不能用' }));
vi.mock('./storyWriter', async (original) => ({ ...await original<typeof import('./storyWriter')>(), writeEpisode: write, checkEpisode: check }));

const make = (id: string, word: string, meaning = `${id}的意思`, language: 'en' | 'de' = 'de'): Word => ({ id, word, meaning, language, example: '', exampleCn: '', category: '', date: '2027-01-01', timestamp: 1 });
const state = (wordId: string, change: Partial<ReviewState> = {}): ReviewState => ({ wordId, due: '2027-03-01', intervalDays: 0, ease: 2.5, reps: 0, lapses: 0, lastReviewedAt: null, updatedAt: '', ...change } as ReviewState);
const many = (count: number, language: 'en' | 'de' = 'de') => Array.from({ length: count }, (_, index) => make(`${language}${index}`, `${language === 'de' ? 'wort' : 'word'}${index}`, undefined, language));
const today = '2027-03-10', input = (words: Word[], states = words.map(({ id }) => state(id))) => ({ words, states, today, exclude: new Set<string>() });
const knock = make('a', 'anklopfen', '敲门'), quiet = make('b', 'leise', '小声的'), key = make('c', 'Schlüssel', 'der Schlüssel, -; 钥匙；关键');
const draft = (change: Partial<EpisodeDraft> = {}): EpisodeDraft => ({
    title: '敲门声', sentences: [{ text: 'Es ist Mitternacht.', cn: '半夜了。' }, { text: 'Jemand klopft bei mir an.', cn: '有人敲我的门。' }, { text: 'Ich frage leise: „Wer ist da?“', cn: '我小声问：“谁？”' }, { text: 'Niemand antwortet.', cn: '没有人回答。' }],
    gaps: [{ word: 'leise', sentence: 2, parts: ['leise'], cn: '小声地' }, { word: 'anklopfen', sentence: 1, parts: ['klopft', 'an'], cn: '敲门' }], ...change });
const episode = (number: number, readOn: string | null = null): StoryEpisode => ({ number, language: 'de', readOn, content: { title: `${number}`, sentences: [], gaps: [] } });
const story = (...episodes: StoryEpisode[]): Story => ({ id: 's', script: STORY_SCRIPTS[0], episodes });

describe('拿哪些词给模型挑', () => {
    it('没想起来的和正在学的优先，记牢的和已经改看中文说的不拿，太长的也不拿', () => {
        const words = [...many(40), make('missed', 'verlegen'), make('learning', 'pünktlich'), make('later', 'später'), make('say', 'sagen'), make('long', 'wie komme ich zum Bahnhof'), make('untracked', 'neu')];
        const states = [...many(40).map(({ id }) => state(id)), state('missed', { lastReviewedAt: 'x' }), state('learning', { lastReviewedAt: 'x', reps: 1 }), state('later', { due: '2027-04-01', lastReviewedAt: 'x', reps: 2 }), state('say', { lastReviewedAt: 'x', reps: 3 }), state('long')];
        const offered = offerStoryWords('de', input(words, states)).map(({ id }) => id);
        expect(offered).toHaveLength(30); expect(offered).toEqual(expect.arrayContaining(['missed', 'learning']));
        for (const id of ['later', 'say', 'long', 'untracked']) expect(offered).not.toContain(id);
    });
    it('要复习的太少时从记牢的里补到够挑，还没读的一集里用过的不再拿', () => {
        const words = many(20), states = words.map(({ id }, index) => state(id, index < 5 ? {} : { due: '2027-05-01', lastReviewedAt: 'x', reps: 4 }));
        const offered = offerStoryWords('de', { ...input(words, states), exclude: new Set(['de0', 'de7']) }).map(({ id }) => id);
        expect(offered).toHaveLength(12); expect(offered).toEqual(expect.arrayContaining(['de1', 'de2', 'de3', 'de4'])); expect(offered).not.toContain('de0'); expect(offered).not.toContain('de7');
        // 到期该说整句的最后才拿：在故事里选对一次就会记成认识
        const due = words.map(({ id }, index) => state(id, index < 9 ? { lastReviewedAt: 'x', reps: 4 } : { due: '2027-05-01', lastReviewedAt: 'x', reps: 4 }));
        expect(offerStoryWords('de', input(words, due)).filter((word) => Number(word.id.slice(2)) < 9)).toHaveLength(1);
    });
    it('德语英语 6:4 轮着来，一种语言的词不够时用另一种', () => {
        const both = input([...many(20), ...many(20, 'en')]);
        expect([1, 2, 3, 4, 5, 6].map((number) => planEpisode(number, both).language)).toEqual(['de', 'en', 'de', 'de', 'en', 'de']);
        expect(planEpisode(2, input([...many(20), ...many(3, 'en')])).language).toBe('de');
    });
    it('词太少时写不成故事', () => {
        const words = many(12);
        expect(hasStoryWords(words, words.map(({ id }) => state(id)))).toBe(true);
        expect(hasStoryWords(words, words.slice(1).map(({ id }) => state(id)))).toBe(false);
        expect(hasStoryWords([...many(8), ...many(8, 'en')], [...many(8), ...many(8, 'en')].map(({ id }) => state(id)))).toBe(false);
    });
});

describe('写好的一集能不能用', () => {
    const accept = (change: Partial<EpisodeDraft> = {}, words = [knock, quiet, key]) => acceptEpisode(draft(change), words);
    it('按句子先后排好空，可分动词记下两处', () => {
        expect(accept()!.gaps).toEqual([{ wordId: 'a', word: 'anklopfen', sentence: 1, parts: ['klopft', 'an'], cn: '敲门' }, { wordId: 'b', word: 'leise', sentence: 2, parts: ['leise'], cn: '小声地' }]);
    });
    it('模型把释义抄进词里也认得，不在给出的词里或句子里找不到的不要', () => {
        const [first, second] = draft().gaps;
        expect(accept({ gaps: [{ ...first, word: 'leise (小声的)' }, { ...second, word: 'anklopfen = 敲门' }] })!.gaps).toHaveLength(2);
        expect(accept({ gaps: [first, second, { word: 'fremd', sentence: 0, parts: ['Mitternacht'], cn: '半夜' }, { word: 'Schlüssel', sentence: 3, parts: ['Schlüssel'], cn: '钥匙' }] })!.gaps).toHaveLength(2);
        expect(accept({ gaps: [first] })).toBeNull();
    });
    it('答案在别处又出现一次的空不要', () => {
        const sentences = draft().sentences.slice(); sentences[3] = { text: 'Es bleibt leise.', cn: '还是很安静。' };
        expect(accept({ sentences })).toBeNull();
        sentences[3] = { text: 'Der Schlüssel fehlt.', cn: '钥匙不见了。' };
        expect(accept({ sentences, gaps: [...draft().gaps, { word: 'Schlüssel', sentence: 3, parts: ['Schlüssel'], cn: '' }] })!.gaps[2].cn).toBe('钥匙');
    });
    it('变了形也认得出来的、中文里照写外文的空也不要；后面才出现的形式不要紧', () => {
        const mean = make('d', 'klopfen', '敲'), sentences = draft().sentences.slice(), gaps = [draft().gaps[0], { word: 'klopfen', sentence: 1, parts: ['klopft'], cn: '敲' }];
        const said = (index: number, text: string, cn = '他说话。') => accept({ gaps, sentences: sentences.map((entry, at) => at === index ? { text, cn } : entry) }, [mean, quiet]);
        expect(said(0, 'Er klopfte schon gestern.')).toBeNull(); expect(said(3, 'Er klopfte schon gestern.')!.gaps).toHaveLength(2); expect(said(0, 'Der Klub ist zu.')!.gaps).toHaveLength(2);
        // 只是开头几个字母一样的不算
        const stare = make('e', 'to stare', '盯着看', 'en'), sit = make('f', 'to whisper', '低声说', 'en');
        expect(acceptEpisode({ title: '目光', sentences: [{ text: 'Dr. Stark comes in.', cn: '施塔克博士进来了。' }, { text: 'He stares at the cup.', cn: '他盯着杯子。' }, { text: 'Then he whispers something.', cn: '然后他低声说了什么。' }, { text: 'I nod.', cn: '我点头。' }],
            gaps: [{ word: 'to stare', sentence: 1, parts: ['stares'], cn: '盯着看' }, { word: 'to whisper', sentence: 2, parts: ['whispers'], cn: '低声说' }] }, [stare, sit])!.gaps).toHaveLength(2);
        expect(said(1, 'Jemand klopft bei mir an.', '有人 klopft。')).toBeNull(); expect(accept({ gaps, title: 'Klopfen 的人' }, [mean, quiet])).toBeNull();
    });
    it('认得出过去分词、拆开写的可分动词和变元音的复数，不把长得像的虚词算进去', () => {
        const rest = [{ text: 'Es bleibt still.', cn: '一直很安静。' }, { text: 'Ich warte.', cn: '我等着。' }], filler = [make('x', 'still', '安静的'), make('y', 'warten', '等')];
        // before 在前一句里出现过，word 还能不能考
        const asks = (word: string, meaning: string, before: string, language: 'en' | 'de' = 'de') => {
            const asked = make('d', word, meaning, language), content = acceptEpisode({ title: '小事', sentences: [{ text: before, cn: '前一句。' }, { text: `Dann sehe ich ${word}.`, cn: '后一句。' }, ...rest],
                gaps: [{ word, sentence: 1, parts: [word], cn: '意思' }, { word: 'still', sentence: 2, parts: ['still'], cn: '安静的' }, { word: 'warten', sentence: 3, parts: ['warte'], cn: '等' }] }, [asked, ...filler]);
            return content!.gaps.some(({ wordId }) => wordId === 'd');
        };
        for (const [word, before] of [['klopfen', 'Es hat geklopft.'], ['anklopfen', 'Er klopfte leise an.'], ['anklopfen', 'Er hat angeklopft.'], ['anrufen', 'Sie hat mich angerufen.'], ['aufmachen', 'Er hat die Tür aufgemacht.'], ['aufmachen', 'Ich versuche, sie aufzumachen.'],
            ['Haus', 'Die Häuser sind alt.'], ['dunkel', 'Die dunkle Straße ist leer.'], ['meinen', 'Was meinst du?'], ['holen', 'Er holt Brot.'], ['trödeln', 'Ich trödle gern.'], ['zucken', 'Er zuckt nur.'], ['antworten', 'Sie hat nicht geantwortet.'], ['kennenlernen', 'Wir lernten uns im Zug kennen.'], ['mitnehmen', 'Nehmt ihr mich mit nach Hause?'], ['anhören', 'Das hört sich an wie ein Hund.'], ['Baum', 'Die Bäume sind hoch.']]) expect([word, asks(word, '意思', before)]).toEqual([word, false]);
        for (const [word, before] of [['sicher', 'Er dreht sich um.'], ['meinen', 'Ich sitze an meinem Tisch.'], ['Seite', 'Er wohnt hier seit Mai.'], ['Weile', 'Ich gehe, weil es spät ist.'], ['schwer', 'Das Auto ist schwarz.'], ['aufmachen', 'Das macht nichts.'], ['schonen', 'Er ist schon da.'],
            ['einkaufen', 'Ich kaufe ein Brot.'], ['aussehen', 'Ich sehe aus dem Fenster.'], ['aufmachen', 'Das macht nichts, sagt er und setzt sich auf den Stuhl.'], ['Küche', 'Sie backt einen Kuchen.'], ['Weg', 'Er bleibt wegen des Regens.'], ['malen', 'Schau mal her.'], ['buchen', 'Da liegt ein Buch.']]) expect([word, asks(word, '意思', before)]).toEqual([word, true]);
        for (const [word, before] of [['stop', 'He stopped.'], ['story', 'He loves stories.'], ['quick', 'He quickly left.'], ['to stare', 'He was staring.'], ['gentle', 'She says it gently.'], ['to lie', 'He is lying.'], ['number', 'The numbers are wrong.']]) expect([word, asks(word, '意思', before, 'en')]).toEqual([word, false]);
        for (const [word, before] of [['evening', 'He is even older.'], ['store', 'He tells a story.'], ['story', 'He is in a store.'], ['number', 'My hand is numb.'], ['ear', 'He leaves early.'], ['mat', 'What is the matter?']]) expect([word, asks(word, '意思', before, 'en')]).toEqual([word, true]);
    });
    it('太短、没有中文的一集不要', () => {
        expect(accept({ sentences: draft().sentences.slice(0, 3) })).toBeNull();
        expect(accept({ sentences: [...draft().sentences.slice(0, 3), { text: 'Niemand.', cn: 'Niemand.' }] })).toBeNull();
    });
    it('释义只取最前面的一个意思', () => { expect(shortMeaning(key)).toBe('钥匙'); expect(shortMeaning(quiet)).toBe('小声的'); });
});

describe('写一集', () => {
    beforeEach(() => { write.mockReset(); check.mockReset(); });
    const words = [knock, quiet, key, ...many(10)], compose = (wanted?: () => boolean) => composeEpisode(story(), input(words), 'sk', wanted);
    it('先写再校对，用校对后的句子；校对改掉了要填的词就不要', async () => {
        const fixed = draft().sentences.map((entry, index) => index ? entry : { ...entry, text: 'Es ist kurz nach Mitternacht.' });
        write.mockResolvedValue(draft()); check.mockResolvedValueOnce({ sentences: fixed, gaps: draft().gaps });
        expect(await compose()).toMatchObject({ number: 1, language: 'de', readOn: null, content: { sentences: fixed } });
        check.mockResolvedValueOnce({ sentences: fixed.map((entry, index) => index === 1 ? { ...entry, text: 'Es pocht.' } : entry), gaps: draft().gaps });
        expect(await compose()).toBe('unfit');
    });
    it('分得清写得不合格、服务有问题和中途不需要了', async () => {
        write.mockImplementationOnce(async (_request, _key, fail) => { fail('内容不能用'); return null; }); expect(await compose()).toBe('unfit');
        write.mockImplementationOnce(async (_request, _key, fail) => { fail('网络错误'); return null; }); expect(await compose()).toBe('unavailable');
        write.mockResolvedValueOnce(draft()); expect(await compose(() => false)).toBe('stopped'); expect(check).not.toHaveBeenCalled();
        write.mockResolvedValueOnce(draft({ gaps: [] })); expect(await compose()).toBe('unfit'); expect(check).not.toHaveBeenCalled();
    });
});

describe('今天读哪一集', () => {
    it('一天一集，漏了几天接着上次的读', () => {
        expect(storyToday(null, today).phase).toBe('none');
        expect(storyToday(story(), today).phase).toBe('writing');
        expect(storyToday(story(episode(1, '2027-03-05'), episode(2), episode(3)), today)).toMatchObject({ phase: 'reading', episode: { number: 2 } });
        expect(storyToday(story(episode(1, today), episode(2)), today)).toEqual({ phase: 'tomorrow', episode: null });
        expect(storyToday(story(episode(1, '2027-03-09')), today).phase).toBe('writing');
        const all = STORY_SCRIPTS[0].beats.map((_, index) => episode(index + 1, today));
        expect(storyToday(story(...all), today).phase).toBe('ended');
    });
});

describe('填空的选项', () => {
    const gap: StoryGap = { wordId: 'a', word: 'anklopfen', sentence: 1, parts: ['klopft', 'an'], cn: '敲门' };
    const verbs = ['laufen', 'kochen', 'singen', 'warten'].map((text, index) => make(`v${index}`, text, ['跑步', '做饭', '唱歌', '等待'][index]));
    it('四个，都是同类的词，意思沾边的不拿来混淆，每次打开都一样', () => {
        const words = [knock, make('near', 'klingeln', '敲门铃'), quiet, key, make('en', 'to knock', '敲击', 'en'), ...verbs], options = gapOptions(gap, words);
        expect(options).toHaveLength(4); expect(options).toContain(knock);
        expect(options.every(({ word }) => word === 'anklopfen' || verbs.some((verb) => verb.word === word))).toBe(true);
        expect(gapOptions(gap, words)).toEqual(options);
    });
    it('同类的不够就用别的补，词已经删掉时没有选项', () => {
        expect(gapOptions(gap, [knock, quiet, key]).map(({ id }) => id).sort()).toEqual(['a', 'b', 'c']);
        expect(gapOptions(gap, [quiet, key])).toEqual([]);
    });
    it('只有一个字相同也多半沾边，一个包着另一个的更是：有别的可选就不拿', () => {
        const strike = make('s', 'schlagen', '敲打；击'), bare = make('k', 'klopfen', '拍打'), noun = make('n', 'Baum', '树');
        const options = gapOptions(gap, [knock, strike, bare, noun, ...verbs.slice(0, 2)]).map(({ id }) => id);
        expect(options).toHaveLength(4); expect(options).toContain('n'); expect(options).not.toContain('s'); expect(options).not.toContain('k');
        // 实在凑不够才放宽到同一个字，包着的仍然不要
        expect(gapOptions(gap, [knock, make('s', 'schlagen', '敲'), bare, noun]).map(({ id }) => id).sort()).toEqual(['a', 'n', 's']);
    });
});
