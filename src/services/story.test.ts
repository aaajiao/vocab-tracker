import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoryGap, StoryWord, Word } from '../types';
import type { ReviewState } from './srs';
import { acceptEpisode, composeEpisode, forgettable, gapOptions, hasStoryWords, levelOf, nextLines, nextScript, offerStoryWords, planEpisode, sentencePieces, shortMeaning, storyToday, type Story, type StoryEpisode } from './story';
import { STORY_SCRIPTS } from './storyScripts';
import type { EpisodeDraft } from './storyWriter';

const { stage, write, check, proof, explain } = vi.hoisted(() => ({ stage: vi.fn(), write: vi.fn(), check: vi.fn(), proof: vi.fn(), explain: vi.fn() }));
vi.mock('./openai', async (original) => ({ ...await original<typeof import('./openai')>(), AI_CONTENT_ERROR: '内容不能用' }));
vi.mock('./storyWriter', async (original) => ({ ...await original<typeof import('./storyWriter')>(), stageEpisode: stage, writeEpisode: write, checkEpisode: check, proofread: proof, explainWords: explain }));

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
    it('没想起来的、正在学的和刚存的优先，记牢的和已经改看中文说的不拿，太长的也不拿', () => {
        const words = [...many(100), { ...make('fresh', 'Zettel'), date: '2027-03-01' }, make('missed', 'verlegen'), make('learning', 'pünktlich'), make('later', 'später'), make('say', 'sagen'), make('long', 'wie komme ich zum Bahnhof'), make('untracked', 'neu')];
        const states = [...many(100).map(({ id }) => state(id)), state('fresh'), state('missed', { lastReviewedAt: 'x' }), state('learning', { lastReviewedAt: 'x', reps: 1 }), state('later', { due: '2027-04-01', lastReviewedAt: 'x', reps: 2 }), state('say', { lastReviewedAt: 'x', reps: 3 }), state('long')];
        const found = offerStoryWords('de', input(words, states)), offered = found.offered.map(({ id }) => id);
        expect(offered).toHaveLength(80); expect(found.first.map(({ id }) => id)).toEqual(['missed', 'learning', 'fresh']); expect(offered).toEqual(expect.arrayContaining(['missed', 'learning', 'fresh']));
        for (const id of ['later', 'say', 'long', 'untracked']) expect(offered).not.toContain(id);
    });
    it('要复习的太少时从记牢的里补到够挑，还没读的一集里用过的不再拿', () => {
        const words = many(20), states = words.map(({ id }, index) => state(id, index < 5 ? {} : { due: '2027-05-01', lastReviewedAt: 'x', reps: 4 }));
        const offered = offerStoryWords('de', { ...input(words, states), exclude: new Set(['de0', 'de7']) }).offered.map(({ id }) => id);
        expect(offered).toHaveLength(12); expect(offered).toEqual(expect.arrayContaining(['de1', 'de2', 'de3', 'de4'])); expect(offered).not.toContain('de0'); expect(offered).not.toContain('de7');
        // 到期该说整句的最后才拿：在故事里选对一次就会记成认识
        const due = words.map(({ id }, index) => state(id, index < 9 ? { lastReviewedAt: 'x', reps: 4 } : { due: '2027-05-01', lastReviewedAt: 'x', reps: 4 }));
        expect(offerStoryWords('de', input(words, due)).offered.filter((word) => Number(word.id.slice(2)) < 9)).toHaveLength(1);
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
    it('存的词够多时要四个空，写得简单一点的那种三个也行', () => {
        const three = draft({ sentences: draft().sentences.map((entry, at) => at === 3 ? { text: 'Der Schlüssel fehlt.', cn: '钥匙不见了。' } : entry), gaps: [...draft().gaps, { word: 'Schlüssel', sentence: 3, parts: ['Schlüssel'], cn: '钥匙' }] });
        const words = [knock, quiet, key, ...many(60)];
        expect([undefined, 'harder' as const, 'easier' as const].map((level) => acceptEpisode(three, words, level)?.gaps.length)).toEqual([undefined, undefined, 3]);
        expect(acceptEpisode(draft(), words, 'easier')).toBeNull();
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
    it('存的词多的时候，空太少的一集不要', () => { expect(accept({}, [knock, quiet, key, ...many(36)])).not.toBeNull(); expect(accept({}, [knock, quiet, key, ...many(37)])).toBeNull(); });
    it('太短、没有中文的一集不要', () => {
        expect(accept({ sentences: draft().sentences.slice(0, 3) })).toBeNull();
        expect(accept({ sentences: [...draft().sentences.slice(0, 3), { text: 'Niemand.', cn: 'Niemand.' }] })).toBeNull();
    });
    it('释义只取最前面的一个意思', () => { expect(shortMeaning(key)).toBe('钥匙'); expect(shortMeaning(quiet)).toBe('小声的'); });
});

describe('写一集', () => {
    const gloss: StoryWord[][] = draft().sentences.map(() => []), staged = { plot: 'Someone knocks at midnight.', planned: [{ word: knock, use: 'the neighbour' }] };
    beforeEach(() => { for (const mock of [stage, write, check, proof, explain]) mock.mockReset(); stage.mockResolvedValue(staged); proof.mockImplementation(async (_request, { sentences, gaps }) => ({ sentences, gaps })); explain.mockResolvedValue(gloss); });
    const words = [knock, quiet, key, ...many(10)], compose = (wanted?: () => boolean, told = story()) => composeEpisode(told, input(words), 'sk', wanted);
    it('先把词织进剧情再写，再校对，用校对后的句子，配上释义；校对改掉了要填的词就不要', async () => {
        const fixed = draft().sentences.map((entry, index) => index ? entry : { ...entry, text: 'Es ist kurz nach Mitternacht.' });
        write.mockResolvedValue(draft()); check.mockResolvedValueOnce({ sentences: fixed, gaps: draft().gaps });
        expect(await compose()).toMatchObject({ number: 1, language: 'de', readOn: null, content: { sentences: fixed, gloss } });
        expect(write.mock.calls[0][0]).toMatchObject({ ...staged, told: [], met: [] }); expect(proof.mock.calls[0][1].sentences).toEqual(fixed); expect(explain.mock.calls[0][0]).toEqual(fixed);
        check.mockResolvedValueOnce({ sentences: fixed.map((entry, index) => index === 1 ? { ...entry, text: 'Es pocht.' } : entry), gaps: draft().gaps });
        expect(await compose()).toBe('unfit');
    });
    it('前几集讲过什么照原文给，最近几集问过、这次没安排的词请它再用一次', async () => {
        const read = (number: number, language: 'en' | 'de', wordId: string): StoryEpisode => ({ number, language, readOn: '2027-03-01', content: { title: '', sentences: [{ text: `Satz ${number}.`, cn: '句。' }, { text: 'Ende.', cn: '完。' }], gaps: [{ wordId, word: '', sentence: 0, parts: ['Satz'], cn: '' }] } });
        write.mockResolvedValue(draft()); check.mockResolvedValue({ sentences: draft().sentences, gaps: draft().gaps });
        await compose(undefined, story(read(1, 'de', 'c'), read(2, 'en', 'b'), read(3, 'de', 'a')));
        expect(write.mock.calls[0][0]).toMatchObject({ number: 4, told: ['Satz 1. Ende.', 'Satz 2. Ende.', 'Satz 3. Ende.'], met: [key] });
    });
    it('一个故事里问过三回的词不再拿来用；存的词不够挑时照旧', async () => {
        const read = (number: number, ...ids: string[]): StoryEpisode => ({ number, language: 'de', readOn: '2027-03-01', content: { title: '', sentences: [{ text: 'Satz.', cn: '句。' }], gaps: ids.map((wordId, sentence) => ({ wordId, word: '', sentence, parts: ['Satz'], cn: '' })) } });
        const told = story(read(1, 'a', 'c'), read(2, 'a', 'c'), read(3, 'a')), offered = async (library: Word[]) => { stage.mockClear(); stage.mockResolvedValue(null); await composeEpisode(told, input(library), 'sk'); return stage.mock.calls[0][0].offered.map(({ id }: Word) => id); };
        expect(await offered([...words, ...many(20)])).not.toContain('a'); expect(await offered([...words, ...many(20)])).toContain('c'); expect(await offered([knock, quiet, key, ...many(9)])).toContain('a');
        stage.mockResolvedValue({ ...staged, planned: [{ word: quiet, use: '' }] }); write.mockResolvedValue(null); await composeEpisode(told, input([...words, ...many(20)]), 'sk'); expect(write.mock.calls[0][0].met).toEqual([key]);
    });
    it('最后校对改过的句子才算数，用错了的词不再问；剩下的空太少就不要', async () => {
        const three = { ...draft(), gaps: [...draft().gaps, { word: 'Schlüssel', sentence: 3, parts: ['Schlüssel'], cn: '钥匙' }], sentences: [...draft().sentences.slice(0, 3), { text: 'Der Schlüssel fehlt.', cn: '钥匙不见了。' }] };
        const sentences = three.sentences.map((entry, index) => index === 2 ? { text: 'Ich flüstere: „Wer ist da?“', cn: '我小声问：“谁？”' } : entry), without = (...names: string[]) => three.gaps.filter(({ word }) => !names.includes(word));
        write.mockResolvedValue(three); check.mockResolvedValue({ sentences: three.sentences, gaps: three.gaps }); proof.mockResolvedValueOnce({ sentences, gaps: without('leise') });
        const written = await compose() as StoryEpisode; expect(written.content.sentences).toEqual(sentences); expect(written.content.gaps.map(({ word }) => word)).toEqual(['anklopfen', 'Schlüssel']); expect(explain.mock.calls[0][0]).toEqual(sentences);
        proof.mockResolvedValueOnce({ sentences, gaps: without('leise', 'anklopfen') }); expect(await compose()).toBe('unfit');
    });
    it('释义没写成也不耽误读', async () => {
        write.mockResolvedValue(draft()); check.mockResolvedValue({ sentences: draft().sentences, gaps: draft().gaps }); explain.mockResolvedValue(null);
        expect((await compose() as StoryEpisode).content).not.toHaveProperty('gloss');
    });
    it('分得清写得不合格、服务有问题和中途不需要了', async () => {
        stage.mockImplementationOnce(async (_request, _first, _key, fail) => { fail('网络错误'); return null; }); expect(await compose()).toBe('unavailable'); expect(write).not.toHaveBeenCalled();
        write.mockImplementationOnce(async (_request, _key, fail) => { fail('内容不能用'); return null; }); expect(await compose()).toBe('unfit');
        write.mockImplementationOnce(async (_request, _key, fail) => { fail('网络错误'); return null; }); expect(await compose()).toBe('unavailable');
        write.mockClear(); expect(await compose(() => false)).toBe('stopped'); expect(write).not.toHaveBeenCalled();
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
    it('上一个今天刚讲完，下一个明天开讲，除非说了现在就看', () => {
        const next = story(episode(1), episode(2)), told = { lastRead: today };
        expect(storyToday(next, today, told)).toEqual({ phase: 'next', episode: null }); expect(storyToday(story(), today, told).phase).toBe('next');
        expect(storyToday(next, '2027-03-11', told)).toMatchObject({ phase: 'reading', episode: { number: 1 } });
        expect(storyToday(next, today, { ...told, eager: 's' }).phase).toBe('reading'); expect(storyToday(next, today, { ...told, eager: 'other' }).phase).toBe('next');
        expect(storyToday(story(episode(1, '2027-03-09'), episode(2)), today, told).phase).toBe('reading');
    });
    it('接着讲的那个按次序来，没看过的优先；都看过了重讲最久以前的', () => {
        const scripts = ['a', 'b', 'c', 'd'].map((key) => ({ ...STORY_SCRIPTS[0], key })), after = (current: string, ...past: string[]) => nextScript(scripts, current, past.map((key) => ({ key }))).key;
        expect(after('a')).toBe('b'); expect(after('b', 'a', 'c')).toBe('d'); expect(after('d')).toBe('a'); expect(after('c', 'a')).toBe('d');
        // 自己写的那句不在里面，从头找
        expect(after('', 'a')).toBe('b'); expect(after('a', 'd', 'b', 'c')).toBe('c'); expect(after('a', 'c', 'd', 'b', 'c')).toBe('b');
    });
});

describe('下一个故事给哪三句', () => {
    const scripts = ['a', 'b', 'c', 'd'].map((key) => ({ ...STORY_SCRIPTS[0], key })), lines = (current: string, past: string[]) => nextLines(scripts, current, past.map((key) => ({ key }))).map(({ key }) => key);
    it('按次序拿没看过的；都看过了，从最久以前看的那个重新来，三句也不重复', () => {
        expect(lines('a', [])).toEqual(['b', 'c', 'd']); expect(lines('', ['a'])).toEqual(['b', 'c', 'd']); expect(lines('d', ['c', 'b', 'a'])).toEqual(['a', 'b', 'c']);
        // 第一句就是没点时会接的那个
        expect(lines('b', ['c'])[0]).toBe(nextScript(scripts, 'b', [{ key: 'c' }]).key);
    });
});

describe('难一点还是容易一点', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'], asked = (number: number, readOn: string | null) => ({ ...episode(number, readOn), content: { ...episode(number).content, gaps: ids.map((id) => ({ wordId: `${id}${number}`, word: id, sentence: 0, parts: [id], cn: id })) } });
    const read = [asked(1, '2027-03-05'), asked(2, '2027-03-06'), asked(3, '2027-03-07'), asked(4, null)];
    /** 每一集的五个词里，前几个没想起来。 */
    const level = (missed: number[], change: Partial<ReviewState> = {}, episodes = read) => levelOf(episodes, [1, 2, 3].flatMap((number) => ids.map((id, index) => state(`${id}${number}`, index < missed[number - 1] ? { reps: 0, lastReviewedAt: `2027-03-0${number + 4}T12:00:00`, ...change } : {}))));
    it('连着三集都顺就难一点，一半以上没想起来就容易一点，其余不变', () => {
        expect(level([0, 0, 0])).toBe('harder'); expect(level([1, 0, 0])).toBe('same'); expect(level([3, 2, 2])).toBe('same'); expect(level([3, 3, 3])).toBe('easier');
    });
    it('还没读到三集、词都删掉了时不变', () => { expect(level([0, 0, 0], {}, read.slice(1))).toBe('same'); expect(levelOf(read, [])).toBe('same'); });
    it('后来又复习过的，只对了一次说明那天没想起来，连着对的算那天也对', () => {
        expect(level([3, 3, 3], { reps: 1, lastReviewedAt: '2027-03-09T12:00:00' })).toBe('easier'); expect(level([3, 3, 3], { reps: 2, lastReviewedAt: '2027-03-09T12:00:00' })).toBe('harder');
        // 那天以前的记录：还没到期，那天答对了没有再记
        expect(level([3, 3, 3], { reps: 1, lastReviewedAt: '2027-03-01T12:00:00' })).toBe('harder');
    });
    it('前一天晚上填的空，过了午夜才点读完：没想起来的照样算', () => {
        const nightBefore = (missed: number) => [1, 2, 3].flatMap((number) => ids.map((id, index) => state(`${id}${number}`, number === 3 && index < missed ? { reps: 0, lapses: 1, lastReviewedAt: '2027-03-06T23:50:00' } : {})));
        expect(levelOf(read, nightBefore(5))).toBe('same'); expect(levelOf(read, nightBefore(0))).toBe('harder');
    });
    it('哪天答的按学习时区算，不看这台设备在哪', () => {
        // 读完的第二天凌晨（柏林）又答对一次：那天多半没想起来。在纽约还是读的那天，算那天答对了
        const again = read.slice(0, 3).flatMap(({ content, readOn }) => content.gaps.map(({ wordId }) => state(wordId, { reps: 1, lapses: 1, lastReviewedAt: `${readOn}T23:30:00Z` })));
        expect(levelOf(read, again, 'Europe/Berlin')).toBe('easier'); expect(levelOf(read, again, 'America/New_York')).toBe('harder');
    });
});

describe('点开就算没想起来的词', () => {
    it('今天以前存的、今天还没答过的才算', () => {
        const words = [make('old', 'a'), make('done', 'b'), { ...make('new', 'c'), timestamp: Date.parse(`${today}T08:00:00`) }, make('untracked', 'd'), make('before', 'e')];
        const states = [state('old'), state('done', { lastReviewedAt: `${today}T08:00:00` }), state('new'), state('before', { lastReviewedAt: '2027-03-09T08:00:00' })];
        expect([...forgettable(words, states, today)]).toEqual(['old', 'before']);
        const midnight = [state('old', { lastReviewedAt: `${today}T03:00:00Z` })]; expect(forgettable(words, midnight, today, 'Europe/Berlin').has('old')).toBe(false); expect(forgettable(words, midnight, today, 'America/New_York').has('old')).toBe(true);
        // 存的那天也按学习时区算：柏林过了午夜，这台设备上还是前一天
        const late = [{ ...make('late', 'f'), date: '2027-03-09', timestamp: Date.parse('2027-03-09T23:30:00Z') }]; expect(forgettable(late, [state('late')], '2027-03-10', 'Europe/Berlin').size).toBe(0); expect(forgettable(late, [state('late')], '2027-03-10', 'UTC').size).toBe(1);
    });
});

describe('一句话里哪些能点', () => {
    const word = (base: string, cn: string, ...parts: string[]): StoryWord => ({ parts, base, cn }), text = 'Der Mann klopft leise an die Tür, und die Tür geht auf.';
    const gloss = [word('der Mann', '男人', 'Mann'), word('anklopfen', '敲门', 'klopft', 'an'), word('leise', '小声地', 'leise'), word('die Tür', '门', 'Tür'), word('aufgehen', '打开', 'geht', 'auf')];
    const parts = (state?: Parameters<typeof sentencePieces>[2]) => { const { pieces, words } = sentencePieces(text, gloss, state); expect(pieces.map((piece) => piece.text).join('')).toBe(text); return pieces.filter((piece) => piece.word !== undefined || piece.blank !== undefined).map((piece) => piece.blank !== undefined ? `[${piece.blank}]` : `${piece.text}=${words[piece.word!].base}`); };
    it('拆开的动词两处是同一个词，出现两次的两处都能点，冠词不能', () => {
        expect(parts()).toEqual(['Mann=der Mann', 'klopft=anklopfen', 'leise=leise', 'an=anklopfen', 'Tür=die Tür', 'Tür=die Tür', 'geht auf=aufgehen']);
        expect(sentencePieces(text)).toEqual({ pieces: [{ text }], words: [] });
    });
    it('正在问的空点不开，和它连在一起的那一条也不给；填过以后点开是自己存的那个词', () => {
        const gap: StoryGap = { wordId: 'a', word: 'klopfen', sentence: 0, parts: ['klopft'], cn: '敲' };
        expect(parts({ gap, right: undefined })).toEqual(['Mann=der Mann', '[敲]', 'leise=leise', 'Tür=die Tür', 'Tür=die Tür', 'geht auf=aufgehen']);
        expect(parts({ gap, right: true })).toContain('klopft=klopfen');
        expect(parts({ gap: { ...gap, word: 'anklopfen', parts: ['klopft', 'an'], cn: '敲门' }, right: undefined }).slice(1, 4)).toEqual(['[敲门]', 'leise=leise', '[]']);
        // 存的名词不带冠词，释义里有就带上
        expect(parts({ gap: { ...gap, word: 'Mann', parts: ['Mann'], cn: '男人' }, right: false })[0]).toBe('Mann=der Mann');
    });
    it('同一个词先后有两个用法，各归各的', () => {
        const named = (sentence: string, ...entries: [string, ...string[]][]) => { const { pieces, words } = sentencePieces(sentence, entries.map(([base, ...found]) => ({ parts: found, base, cn: '词' }))); return pieces.filter(({ word }) => word !== undefined).map(({ text: part, word }) => `${part}=${words[word!].base}`); };
        expect(named('Ich gehe zu Ben und mache die Tür zu.', ['gehen', 'gehe'], ['zu', 'zu'], ['zumachen', 'mache', 'zu'])).toEqual(['gehe=gehen', 'zu=zu', 'mache=zumachen', 'zu=zumachen']);
        expect(named('Jo hat Hunger, denn sie hat nichts gegessen.', ['haben', 'hat'], ['essen', 'hat', 'gegessen'])).toEqual(['hat=haben', 'hat=essen', 'gegessen=essen']);
        // 主语 Sie（她）没有列，不能给它 sie（它）的意思；不定式的 to 也不是「到」
        const spots = (sentence: string, ...entries: string[][]) => sentencePieces(sentence, entries.map((found) => ({ parts: found, base: found[0].toLowerCase(), cn: '词' }))).pieces.map(({ text: part, word }) => word === undefined ? part : `[${part}]`).join('');
        expect(spots('Sie nimmt die Tasse und stellt sie auf den Tisch.', ['nimmt'], ['stellt'], ['sie'], ['auf'])).toBe('Sie [nimmt] die Tasse und [stellt] [sie] [auf] den Tisch.');
        expect(spots('I want to go to the kitchen.', ['want'], ['go'], ['to'], ['kitchen'])).toBe('I [want] to [go] [to] the [kitchen].');
        // 没按顺序列的照样找得到
        expect(spots('Ich sehe ihn.', ['ihn'], ['sehe'])).toBe('Ich [sehe] [ihn].');
        expect(named('Wir essen das Essen.', ['essen', 'essen'], ['das Essen', 'Essen'])).toEqual(['essen=essen', 'Essen=das Essen']);
    });
    it('正在问的词在别的句子里用过不规则变化时，那一处这时也点不开', () => {
        const entries = [{ parts: ['rief', 'an'], base: 'anrufen', cn: '打电话' }, { parts: ['Gestern'], base: 'gestern', cn: '昨天' }], names = (secret?: string) => sentencePieces('Gestern rief Jo mich an.', entries, undefined, secret).words.map(({ base }) => base);
        expect(names()).toEqual(['gestern', 'anrufen']); expect(names('anrufen')).toEqual(['gestern']); expect(names('klopfen')).toHaveLength(2);
        expect(sentencePieces('Ich irre mich.', [{ parts: ['irre', 'mich'], base: 'sich irren', cn: '弄错' }], undefined, 'irren').words).toEqual([]);
        // 释义里带着介词的、有两个冠词的也一样；只是字面包着它的不算
        expect(sentencePieces('Frau Demir spricht mit Olli.', [{ parts: ['spricht', 'mit'], base: 'sprechen mit', cn: '和……说话' }], undefined, 'sprechen').words).toEqual([]);
        expect(sentencePieces('Die Butter fehlt.', [{ parts: ['Butter'], base: 'der/die Butter', cn: '黄油' }], undefined, 'Butter').words).toEqual([]);
        expect(sentencePieces('Er verspricht es.', [{ parts: ['verspricht'], base: 'versprechen', cn: '答应' }], undefined, 'sprechen').words).toHaveLength(1);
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
