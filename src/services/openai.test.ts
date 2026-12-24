import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseJSONResponse, getAIContent, detectAndAnalyze, regenerateExample, generateCombinedSentence, generateVocabularyExpansion, sanitizeCategory, writeReviewSentences, checkReviewSentences, isChinese } from './openai';
import type { Word } from '../types';

describe('parseJSONResponse', () => {
    it('parses raw JSON without code fences', () => {
        const result = parseJSONResponse<{ a: number }>('{"a": 1}');
        expect(result).toEqual({ a: 1 });
    });

    it('strips ```json fences and trailing ```', () => {
        const wrapped = '```json\n{"translation": "你好"}\n```';
        const result = parseJSONResponse<{ translation: string }>(wrapped);
        expect(result).toEqual({ translation: '你好' });
    });

    it('strips fences with surrounding whitespace', () => {
        const wrapped = '   ```json{"x": 42}```   ';
        const result = parseJSONResponse<{ x: number }>(wrapped);
        expect(result).toEqual({ x: 42 });
    });

    it('returns null on malformed JSON', () => {
        const result = parseJSONResponse<unknown>('not json at all');
        expect(result).toBeNull();
    });

    it('returns null on truncated JSON', () => {
        const result = parseJSONResponse<unknown>('{"a": 1');
        expect(result).toBeNull();
    });
});

describe('callOpenAI request body', () => {
    let fetchSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({
                choices: [{ message: { content: '{"translation":"测试","example":"test","exampleCn":"测试","category":"daily","etymology":"none"}' } }]
            }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        );
    });

    afterEach(() => {
        fetchSpy.mockRestore();
    });

    it('sends model "gpt-6-luna" with an explicit medium reasoning effort and room for it in the token limit', async () => {
        await getAIContent('hello', 'en', 'sk-test-key');

        expect(fetchSpy).toHaveBeenCalledOnce();
        const [, init] = fetchSpy.mock.calls[0];
        const body = JSON.parse(init!.body as string);

        expect(body.model).toBe('gpt-6-luna');
        expect(body.max_completion_tokens).toBe(8192);
        expect(body.max_tokens).toBeUndefined();
        expect(body.reasoning_effort).toBe('medium');
    });

    const word: Word = {
        id: 'test-word', word: 'hello', meaning: '你好', language: 'en',
        example: 'Hello, friend!', exampleCn: '你好，朋友！', category: 'daily',
        date: '2026-10-02', timestamp: 0
    };

    it.each([
        {
            operation: 'example regeneration',
            invoke: () => regenerateExample(word.word, word.meaning, word.language, 'sk-test-key'),
            content: { example: 'Hello, everyone!', exampleCn: '大家好！' }
        },
        {
            operation: 'combined sentence generation',
            invoke: () => generateCombinedSentence([word], word.language, 'sk-test-key'),
            content: { scene: '日常对话', sentence: 'Hello, everyone!', sentenceCn: '大家好！' }
        },
        {
            operation: 'vocabulary expansion',
            invoke: () => generateVocabularyExpansion(word, 'sk-test-key'),
            content: { theme: '打招呼', expansions: [{ word: 'greet', meaning: '问候', sentence: 'Say hello to greet a friend.', sentenceCn: '说你好来问候朋友。', relationType: 'related' }] }
        }
    ])('uses the same settings and keeps the response for $operation', async ({ invoke, content }) => {
        fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
            choices: [{ message: { content: JSON.stringify(content) } }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

        expect(await invoke()).toEqual(content);
        expect(fetchSpy).toHaveBeenCalledOnce();
        const [url, init] = fetchSpy.mock.calls[0];
        const body = JSON.parse(init!.body as string);

        expect(url).toBe('/api/openai/v1/chat/completions');
        expect(body.model).toBe('gpt-6-luna');
        expect(body.max_completion_tokens).toBe(8192);
        expect(body.max_tokens).toBeUndefined();
        expect(body.reasoning_effort).toBe('low');
    });

    it('sends Authorization header with bearer token', async () => {
        await getAIContent('hello', 'en', 'sk-test-key');

        const [, init] = fetchSpy.mock.calls[0];
        const headers = init!.headers as Record<string, string>;
        expect(headers.Authorization).toBe('Bearer sk-test-key');
    });

    it('returns null when API responds with error envelope', async () => {
        fetchSpy.mockResolvedValueOnce(
            new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
                status: 429,
                headers: { 'Content-Type': 'application/json' }
            })
        );

        const result = await getAIContent('hello', 'en', 'sk-test-key');
        expect(result).toBeNull();
    });

    it('returns null when fetch itself throws', async () => {
        fetchSpy.mockRejectedValueOnce(new Error('network down'));

        const result = await getAIContent('hello', 'en', 'sk-test-key');
        expect(result).toBeNull();
    });
});

describe('detectAndAnalyze', () => {
    let fetchSpy: ReturnType<typeof vi.spyOn>;

    function mockContent(content: string) {
        return new Response(JSON.stringify({
            choices: [{ message: { content } }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    afterEach(() => {
        fetchSpy?.mockRestore();
    });

    it('sends model "gpt-6-luna" with a system prompt, and thinks before answering', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            mockContent('{"inputType":"word","language":"en","translation":"你好","example":"hi","exampleCn":"你好","category":"daily","etymology":"none"}')
        );

        await detectAndAnalyze('hello', 'sk-test-key');

        expect(fetchSpy).toHaveBeenCalledOnce();
        const [, init] = fetchSpy.mock.calls[0];
        const body = JSON.parse(init!.body as string);

        expect(body.model).toBe('gpt-6-luna');
        expect(body.max_completion_tokens).toBe(8192);
        expect(body.max_tokens).toBeUndefined();
        expect(body.reasoning_effort).toBe('medium');
        expect(body.messages[0].role).toBe('system');
        expect(body.messages[1].content).toContain('hello');
    });

    it('parses the word branch into a discriminated result', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            mockContent('{"inputType":"word","language":"de","translation":"房子（das Haus）","example":"Das Haus ist groß.","exampleCn":"这房子很大。","category":"daily","etymology":"来自古高地德语"}')
        );

        const result = await detectAndAnalyze('Haus', 'sk-test-key');

        expect(result).not.toBeNull();
        expect(result!.inputType).toBe('word');
        if (result!.inputType === 'word') {
            expect(result!.language).toBe('de');
            expect(result!.category).toBe('daily');
        }
    });

    it('parses the sentence branch with keywords and grammar', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            mockContent('{"inputType":"sentence","language":"de","sentence":"Ich liebe dich.","translation":"我爱你。","keywords":[{"word":"lieben","meaning":"爱","partOfSpeech":"verb"}],"grammar":[{"point":"宾格","explanation":"dich 是 du 的宾格形式"}],"register":"daily"}')
        );

        const result = await detectAndAnalyze('Ich liebe dich.', 'sk-test-key');

        expect(result).not.toBeNull();
        expect(result!.inputType).toBe('sentence');
        if (result!.inputType === 'sentence') {
            expect(result!.sentence).toBe('Ich liebe dich.');
            expect(result!.keywords).toHaveLength(1);
            expect(result!.keywords[0].word).toBe('lieben');
            expect(result!.grammar[0].point).toBe('宾格');
            expect(result!.register).toBe('daily');
        }
    });

    it('returns null when API responds with error envelope', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
                status: 429,
                headers: { 'Content-Type': 'application/json' }
            })
        );

        const result = await detectAndAnalyze('hello', 'sk-test-key');
        expect(result).toBeNull();
    });
});

describe('改正输入里的笔误', () => {
    const answer = (value: object) => vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }), { status: 200 }));
    const word = (fields: object) => ({ inputType: 'word', language: 'de', translation: '释义', example: 'x', exampleCn: 'x', category: 'daily', etymology: '', ...fields });
    afterEach(() => { vi.restoreAllMocks(); });

    it.each([
        ['错字', 'abshalten', { word: 'abschalten', partOfSpeech: 'verb' }, 'abschalten'],
        ['名词小写', 'bahnhof', { word: 'bahnhof', partOfSpeech: 'noun' }, 'Bahnhof'],
        ['手机键盘自动大写的形容词', 'Gefährlich', { word: 'Gefährlich', partOfSpeech: 'adjective' }, 'gefährlich'],
        ['代词不当成名词', 'jeden', { word: 'jeden', partOfSpeech: 'pronoun' }, undefined],
        ['敬称保持大写', 'Sie', { word: 'Sie', partOfSpeech: 'pronoun' }, undefined],
        ['地名形容词保持大写', 'Berliner', { word: 'Berliner', partOfSpeech: 'adjective' }, undefined],
        ['缩写开头的形容词不动', 'EU-weit', { word: 'EU-weit', partOfSpeech: 'adjective' }, undefined],
        ['小写开头的名词写法不动', 'pH-Wert', { word: 'pH-Wert', partOfSpeech: 'noun' }, undefined],
        ['写对的词', 'Bahnhof', { word: 'Bahnhof', partOfSpeech: 'noun' }, undefined],
        ['短语保持自己的大小写', 'gute besserung', { word: 'gute Besserung', partOfSpeech: 'phrase' }, 'gute Besserung'],
        ['只差引号样式', "wie geht's", { word: 'wie geht’s', partOfSpeech: 'phrase' }, undefined],
        ['没有返回写法', 'Bahnhof', {}, undefined],
    ])('单词：%s', async (_name, input, fields, corrected) => {
        answer(word(fields));
        expect((await detectAndAnalyze(input, 'k'))?.corrected).toBe(corrected);
        expect((await getAIContent(input, 'de', 'k'))?.corrected).toBe(corrected);
    });

    it.each([
        ['名词拼上冠词', { nounWithArticle: 'der Bahnhof', translation: '火车站' }, 'der Bahnhof; 火车站'],
        ['用词典里的写法，不把冠词贴到输入的词形上', { word: 'Angestellter', nounWithArticle: 'der Angestellte', translation: '职员' }, 'der Angestellte; 职员'],
        ['多个词的名词', { nounWithArticle: 'die Erste Hilfe', translation: '急救' }, 'die Erste Hilfe; 急救'],
        ['两种性别', { nounWithArticle: 'der/die Angestellte', translation: '职员' }, 'der/die Angestellte; 职员'],
        ['释义里已经有时不重复', { nounWithArticle: 'der Bahnhof', translation: 'der Bahnhof；火车站' }, 'der Bahnhof；火车站'],
        ['不是名词就不加', { nounWithArticle: '', translation: '危险的' }, '危险的'],
        ['没有冠词的写法忽略', { nounWithArticle: 'Bahnhof', translation: '火车站' }, '火车站'],
    ])('德语释义：%s', async (_name, fields, meaning) => {
        answer(word(fields));
        expect((await detectAndAnalyze('x', 'k'))?.translation).toBe(meaning);
        expect((await getAIContent('x', 'de', 'k'))?.translation).toBe(meaning);
    });

    it.each([
        ['中文写成别的文字的词源整条不要', '由“zurück”（向后）和“halten”（ удерж住）组成。', ''],
        ['来源语言的原词保留', '来自俄语 спутник（旅伴）。', '来自俄语 спутник（旅伴）。'],
        ['假名保留', '来自日语 カラオケ：空＋オケ。', '来自日语 カラオケ：空＋オケ。'],
        ['变音符号、长音和希腊字母照常保留', '源自希腊语 λόγος，经拉丁语 stāre 传入。', '源自希腊语 λόγος，经拉丁语 stāre 传入。'],
    ])('词源：%s', async (_name, etymology, kept) => {
        answer(word({ etymology }));
        expect((await getAIContent('x', 'de', 'k'))?.etymology).toBe(kept);
    });

    it.each([
        ['Umbrella', 'I always carry an umbrella.', 'umbrella'],
        ['Umbrella', '', undefined],
        ['Monday', 'See you on Monday.', undefined],
        ['house', 'Our house is small.', undefined],
    ])('英语单词 %s 的大小写以例句「%s」为准', async (input, example, corrected) => {
        answer(word({ language: 'en', word: input, partOfSpeech: 'noun', example }));
        expect((await detectAndAnalyze(input, 'k'))?.corrected).toBe(corrected);
        expect((await getAIContent(input, 'en', 'k'))?.corrected).toBe(corrected);
    });

    it('输入中文时译成当前语言；没有译出来就不用，不会把中文当外语存', async () => {
        const sentence = (fields: object) => ({ inputType: 'sentence', language: 'de', translation: '我想买一把新伞。', keywords: [], grammar: [], register: 'daily', ...fields });
        const fetch = answer(sentence({ corrected: 'Ich möchte einen neuen Schirm kaufen.' }));
        expect(await detectAndAnalyze('我想买一把新伞。', 'k', undefined, 'de')).toMatchObject({ language: 'de', corrected: 'Ich möchte einen neuen Schirm kaufen.' });
        const prompt = () => JSON.parse(fetch.mock.lastCall![1]!.body as string).messages[1].content as string;
        expect(prompt()).toContain('how to say it in German');
        await detectAndAnalyze('Ich mag 你好.', 'k'); expect(prompt()).not.toContain('The input is Chinese');
        for (const corrected of ['', '我想买一把新伞。', '我想买把新伞。']) {
            answer(sentence({ corrected })); const onError = vi.fn();
            expect(await detectAndAnalyze('我想买一把新伞。', 'k', onError)).toBeNull(); expect(onError).toHaveBeenCalled();
        }
        answer(word({ word: '雨伞' })); expect(await detectAndAnalyze('雨伞', 'k')).toBeNull(); expect(await getAIContent('雨伞', 'de', 'k')).toBeNull();
        answer(word({ word: 'Schirm', partOfSpeech: 'noun' })); expect((await getAIContent('雨伞', 'de', 'k'))?.corrected).toBe('Schirm');
    });
    it('中文里夹着外文词的也是中文；译了一半的不用', async () => {
        for (const text of ['我想买一件T恤。', '今天的PPT还没做完。', '我用iPhone拍照', 'T恤', 'K歌', '3D打印', 'Haus 房子', 'Google Maps 导航', 'Apple Watch 表带', 'PDF 转 Word', 'USB Type-C 线', '用 google maps 导航']) expect(isChinese(text)).toBe(true);
        for (const text of ['Haus', 'What does 你好 mean?', 'Ich mag 你好.', '你好 means hello', '', '123']) expect(isChinese(text)).toBe(false);
        // 只看字面分不清的，不能拦着不让存
        for (const text of ['My name is 李明', 'I live in 上海浦东新区', 'Was bedeutet 加油？', 'google maps 导航', 'spill the beans 泄密', 'Guten Morgen, 王老师!', 'Danke, 小王!',
            'Hallo 李明', 'Hi 小王', 'Hi 王子豪', 'Good morning 张老师', 'Prost 李明!', 'Dear Mr. 王', 'Lieber Herr 陈!', '李小龙 was amazing', '北京大学 is a great university']) expect(isChinese(text)).toBe(false);
        // 招呼词后面跟着的不是人名、开头不是人名、名字后面只有品牌名的，还是中文
        for (const text of ['Hello 这个词怎么用', 'Hallo Welt 是什么意思', '李小龙 Netflix', '李小龙 的 movie', 'Hallo 大家', 'Hi 房东', 'Dear 面试官', 'Hi 你好吗', 'Bye 周末愉快', 'Bye 周末', 'Hello 王子', 'Dear 董事长', 'Hello 韩国',
            'Hallo 你好', 'Danke 谢谢', 'Frau 女人', 'Hi-Fi 音响', 'Hello Kitty 贴纸', '怎么用 google maps', '哪里买 bubble tea', '马上去 google maps']) expect(isChinese(text)).toBe(true);
        const fetch = answer({ inputType: 'sentence', language: 'en', corrected: 'I want to buy a T-shirt.', translation: '我想买一件T恤。', keywords: [], grammar: [] });
        expect(await detectAndAnalyze('我想买一件T恤。', 'k')).toMatchObject({ corrected: 'I want to buy a T-shirt.' });
        const prompt = JSON.parse(fetch.mock.lastCall![1]!.body as string).messages[1].content as string;
        expect(prompt).toContain('how to say it in English'); expect(prompt).toContain('belong to the Chinese text');
        for (const corrected of ['', '我想买一件T恤。', 'I want to buy a T恤.']) {
            answer({ inputType: 'sentence', language: 'en', corrected, translation: '我想买一件T恤。', keywords: [], grammar: [] });
            expect(await detectAndAnalyze('我想买一件T恤。', 'k')).toBeNull();
        }
    });

    it('分不清是外语还是中文的，由 AI 判断：外语里提到中文的照原样留着', async () => {
        const sentence = (corrected: string) => ({ inputType: 'sentence', language: 'en', corrected, translation: '我叫李明。', keywords: [], grammar: [] });
        const fetch = answer(sentence('My name is 李明'));
        expect(await detectAndAnalyze('My name is 李明', 'k')).toMatchObject({ sentence: 'My name is 李明', translation: '我叫李明。' });
        const prompt = JSON.parse(fetch.mock.lastCall![1]!.body as string).messages[1].content as string;
        expect(prompt).toContain('Decide first what it is'); expect(prompt).not.toContain('The input is Chinese');
        answer(word({ language: 'en', word: 'Google Maps navigation' })); expect(await detectAndAnalyze('google maps 导航', 'k')).toMatchObject({ corrected: 'Google Maps navigation' });
        // 没有译，只改了大小写
        answer(word({ language: 'en', word: 'Google Maps 导航' })); expect(await detectAndAnalyze('google maps 导航', 'k')).toBeNull();
    });

    it('译出来的德语名词不带冠词，自己写的照旧', async () => {
        const noun = word({ word: 'der Leuchtturm', partOfSpeech: 'noun', nounWithArticle: 'der Leuchtturm', translation: '灯塔' });
        answer(noun); expect(await getAIContent('灯塔', 'de', 'k')).toMatchObject({ corrected: 'Leuchtturm', translation: 'der Leuchtturm; 灯塔' });
        answer(noun); expect((await getAIContent('der Leuchtturm', 'de', 'k'))?.corrected).toBeUndefined();
        // 中文照抄进了 word，德语只写在带冠词的写法里
        answer(word({ word: '剪刀', partOfSpeech: 'noun', nounWithArticle: 'die Schere' })); expect((await getAIContent('剪刀', 'de', 'k'))?.corrected).toBe('Schere');
        answer(word({ word: '剪刀', partOfSpeech: 'noun', nounWithArticle: 'die 剪刀' })); expect(await getAIContent('剪刀', 'de', 'k')).toBeNull();
        answer(word({ word: '男孩', partOfSpeech: 'noun', nounWithArticle: 'der Junge' })); expect((await getAIContent('男孩', 'de', 'k'))?.corrected).toBe('Junge');
        // 英语里的 die 不是冠词
        answer(word({ language: 'en', word: 'die casting', partOfSpeech: 'noun' })); expect(await detectAndAnalyze('压铸', 'k')).toMatchObject({ corrected: 'die casting' });
        // 去掉冠词后词尾也要变的，留着冠词
        for (const kept of ['das Weiße Haus', 'die Erste Hilfe']) { answer(word({ word: kept, partOfSpeech: 'noun' })); expect((await getAIContent('某个词', 'de', 'k'))?.corrected).toBe(kept); }
        answer(word({ word: 'die Nase voll haben', partOfSpeech: 'phrase' })); expect((await getAIContent('受够了', 'de', 'k'))?.corrected).toBe('die Nase voll haben');
    });

    it('英语单词不套用德语的大小写规则', async () => {
        answer(word({ language: 'en', word: 'house', partOfSpeech: 'noun' }));
        expect((await detectAndAnalyze('house', 'k'))?.corrected).toBeUndefined();
    });

    it('句子保留用户的原文，改正后的写法另外给出', async () => {
        const sentence = (corrected: string) => ({ inputType: 'sentence', language: 'de', corrected, translation: '墙上有条裂缝。', keywords: [], grammar: [] });
        answer(sentence('Die Wand hat einen Riss.'));
        expect(await detectAndAnalyze('die wand hat eine Riss', 'k')).toMatchObject({ sentence: 'die wand hat eine Riss', corrected: 'Die Wand hat einen Riss.' });
        answer(sentence('Die Wand hat einen Riss.'));
        expect((await detectAndAnalyze('Die Wand hat einen Riss.', 'k'))?.corrected).toBeUndefined();
    });

    it('提示词不逼模型每条都写词源和语法点', async () => {
        const fetchSpy = answer(word({}));
        await detectAndAnalyze('Haus', 'k'); await getAIContent('Haus', 'de', 'k');
        for (const [, init] of fetchSpy.mock.calls) {
            const prompt = JSON.parse(init!.body as string).messages[1].content as string;
            expect(prompt).not.toContain('ALWAYS give');
            expect(prompt).toContain('拿不准就返回空字符串');
        }
        expect(JSON.parse(fetchSpy.mock.calls[0][1]!.body as string).messages[1].content).toContain('不要凑数');
    });
});

describe('sanitizeCategory', () => {
    it('lets the three valid categories pass through unchanged', () => {
        expect(sanitizeCategory('daily')).toBe('daily');
        expect(sanitizeCategory('professional')).toBe('professional');
        expect(sanitizeCategory('formal')).toBe('formal');
    });

    it('keeps the empty string as empty (valid under the DB CHECK)', () => {
        expect(sanitizeCategory('')).toBe('');
    });

    it('falls back to "" for out-of-enum values (e.g. AI returns "casual")', () => {
        expect(sanitizeCategory('casual')).toBe('');
        expect(sanitizeCategory('DAILY')).toBe('');
        expect(sanitizeCategory(' daily ')).toBe('');
    });

    it('falls back to "" for non-string inputs', () => {
        expect(sanitizeCategory(undefined)).toBe('');
        expect(sanitizeCategory(null)).toBe('');
        expect(sanitizeCategory(42)).toBe('');
        expect(sanitizeCategory({})).toBe('');
    });
});

describe('callOpenAI error dispatch (via getAIContent onError)', () => {
    let fetchSpy: ReturnType<typeof vi.spyOn>;

    afterEach(() => {
        fetchSpy?.mockRestore();
    });

    it('maps HTTP 401 to an invalid-key message and returns null', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ error: { message: 'invalid key' } }), {
                status: 401, headers: { 'Content-Type': 'application/json' }
            })
        );
        const onError = vi.fn();

        const result = await getAIContent('hello', 'en', 'sk-bad', onError);

        expect(result).toBeNull();
        expect(onError).toHaveBeenCalledOnce();
        expect(onError).toHaveBeenCalledWith('API Key 无效或已过期');
    });

    it('maps HTTP 429 to a rate-limit message', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ error: { message: 'slow down' } }), {
                status: 429, headers: { 'Content-Type': 'application/json' }
            })
        );
        const onError = vi.fn();

        await getAIContent('hello', 'en', 'sk-test', onError);

        expect(onError).toHaveBeenCalledWith('请求过于频繁，请稍后再试');
    });

    it('maps other HTTP failures (500) to the generic message', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response('upstream error', { status: 500 })
        );
        const onError = vi.fn();

        await getAIContent('hello', 'en', 'sk-test', onError);

        expect(onError).toHaveBeenCalledWith('AI 服务暂时不可用，请稍后再试');
    });

    it('reports the generic message when the network throws', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
        const onError = vi.fn();

        const result = await getAIContent('hello', 'en', 'sk-test', onError);

        expect(result).toBeNull();
        expect(onError).toHaveBeenCalledWith('AI 服务暂时不可用，请稍后再试');
    });

    it('reports incomplete content when the model content is not valid JSON', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ choices: [{ message: { content: 'not json at all' } }] }), {
                status: 200, headers: { 'Content-Type': 'application/json' }
            })
        );
        const onError = vi.fn();

        const result = await getAIContent('hello', 'en', 'sk-test', onError);

        expect(result).toBeNull();
        expect(onError).toHaveBeenCalledWith('AI 返回的内容不完整，请重试');
    });

    it('does not invoke onError on a successful call', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({
                choices: [{ message: { content: '{"translation":"你好","example":"hi","exampleCn":"你好","category":"daily","etymology":"none"}' } }]
            }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        );
        const onError = vi.fn();

        const result = await getAIContent('hello', 'en', 'sk-test', onError);

        expect(result).not.toBeNull();
        expect(onError).not.toHaveBeenCalled();
    });
});

describe('模型输出缺字段或格式不符', () => {
    const word = { id: 'w', word: 'Haus', meaning: '房子', language: 'de', example: '', exampleCn: '', category: '', date: '2026-01-01', timestamp: 1 } as Word;
    const reply = (value: unknown) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }), { status: 200 }));
    afterEach(() => { vi.restoreAllMocks(); });

    it('缺少翻译、例句或扩展词时返回 null 并说明原因', async () => {
        for (const call of [
            (onError: (message: string) => void) => getAIContent('Haus', 'de', 'k', onError),
            (onError: (message: string) => void) => detectAndAnalyze('Haus', 'k', onError),
            (onError: (message: string) => void) => regenerateExample('Haus', '房子', 'de', 'k', onError),
            (onError: (message: string) => void) => generateCombinedSentence([word, word], 'de', 'k', onError),
            (onError: (message: string) => void) => generateVocabularyExpansion(word, 'k', onError),
        ]) {
            for (const value of [{}, [], { translation: null, example: '只有一半', sentence: 7, expansions: [{ word: 'x' }, null] }]) {
                reply(value); const onError = vi.fn();
                expect(await call(onError)).toBeNull();
                expect(onError).toHaveBeenCalledExactlyOnceWith('AI 返回的内容不完整，请重试');
            }
        }
    });

    it('整理语言写法、无效分类与残缺的重点词和语法点', async () => {
        reply({ inputType: 'sentence', language: 'German', sentence: '', translation: ' 我在家。 ', register: 'casual',
            keywords: [{ word: 'das Zuhause', meaning: '家' }, { word: 'nur Wort' }, 'text', null], grammar: null });
        expect(await detectAndAnalyze('Ich bin zu Hause.', 'k')).toEqual({ inputType: 'sentence', language: 'de', sentence: 'Ich bin zu Hause.',
            translation: '我在家。', register: undefined, keywords: [{ word: 'das Zuhause', meaning: '家' }], grammar: [] });
        reply({ inputType: 'word', language: 'en', translation: ['酷', '凉爽', null], category: 'casual' });
        expect(await detectAndAnalyze('cool', 'k')).toEqual({ inputType: 'word', language: 'en', translation: '酷; 凉爽', example: '', exampleCn: '', category: '', etymology: '' });
        reply({ inputType: 'word', language: 'fr', translation: '你好' });
        expect(await detectAndAnalyze('bonjour', 'k')).toBeNull();
    });

    it('只保留完整的扩展词', async () => {
        reply({ expansions: [{ word: 'die Wohnung', meaning: '公寓', sentence: 'S', sentenceCn: '句' }, { word: '', meaning: 'x' }] });
        expect(await generateVocabularyExpansion(word, 'k')).toEqual({ theme: '', expansions: [{ word: 'die Wohnung', meaning: '公寓', sentence: 'S', sentenceCn: '句', relationType: 'related' }] });
    });

    it('复习句：带上释义、旧句子和其他已存单词，只留完整的几句', async () => {
        const good = { sentence: 'Das Haus steht an der Ecke.', sentenceCn: '房子在拐角。', target: ['Haus'], targetCn: '房子', others: [{ word: 'die Ecke', text: 'Ecke' }, { word: 'x' }] };
        const request = reply({ sentences: [good, { ...good, target: [] }, { ...good, sentenceCn: '' }, { ...good, target: 'Haus', others: null }] });
        expect(await writeReviewSentences(word, ['Das Haus ist groß.'], ['die Ecke', 'leer'], 'k')).toEqual([{ ...good, others: [{ word: 'die Ecke', text: 'Ecke' }] }, { ...good, others: [] }]);
        const body = JSON.parse(request.mock.calls[0][1]!.body as string), prompt: string = body.messages[1].content;
        expect(body.reasoning_effort).toBe('low');
        for (const part of ['"Haus" (房子)', 'German', '"Das Haus ist groß."', 'die Ecke; leer']) expect(prompt).toContain(part);
        reply({ sentences: [] });
        expect(await writeReviewSentences(word, [], [], 'k')).toBeNull();
    });

    it('检查复习句：说有错的、编号不存在的都不算可以用', async () => {
        const drafts = ['a', 'b', 'c'].map((sentence) => ({ sentence, sentenceCn: sentence }));
        const request = reply({ defects: [{ sentence: 2, detail: '搭配不对' }], good: [3, 2, 1, 3, 9, 'x'] });
        expect(await checkReviewSentences(word, drafts, 'k')).toEqual([2, 0]);
        expect(JSON.parse(request.mock.calls[0][1]!.body as string).reasoning_effort).toBe('medium');
        reply({ defects: [], good: [] });
        expect(await checkReviewSentences(word, drafts, 'k')).toEqual([]);
        // 没有给出结论就当作没检查过，不能放行
        reply({ defects: [] });
        expect(await checkReviewSentences(word, drafts, 'k')).toBeNull();
    });

    it('连接挂起时按超时提示，不会一直等待', async () => {
        const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
        const onError = vi.fn();
        expect(await getAIContent('Haus', 'de', 'k', onError)).toBeNull();
        expect(request.mock.calls[0][1]!.signal).toBeInstanceOf(AbortSignal);
        expect(onError).toHaveBeenCalledExactlyOnceWith('AI 响应超时，请重试');
    });
});
