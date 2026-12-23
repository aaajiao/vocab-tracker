import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseJSONResponse, getAIContent, detectAndAnalyze, regenerateExample, generateCombinedSentence, generateVocabularyExpansion, sanitizeCategory } from './openai';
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

    it('sends model "gpt-6-luna" with reasoning disabled and the translation token limit', async () => {
        await getAIContent('hello', 'en', 'sk-test-key');

        expect(fetchSpy).toHaveBeenCalledOnce();
        const [, init] = fetchSpy.mock.calls[0];
        const body = JSON.parse(init!.body as string);

        expect(body.model).toBe('gpt-6-luna');
        expect(body.max_completion_tokens).toBe(2048);
        expect(body.max_tokens).toBeUndefined();
        expect(body.reasoning_effort).toBe('none');
    });

    const word: Word = {
        id: 'test-word', word: 'hello', meaning: '你好', language: 'en',
        example: 'Hello, friend!', exampleCn: '你好，朋友！', category: 'daily',
        date: '2026-10-02', timestamp: 0
    };

    it.each([
        {
            operation: 'example regeneration', limit: 1024,
            invoke: () => regenerateExample(word.word, word.meaning, word.language, 'sk-test-key'),
            content: { example: 'Hello, everyone!', exampleCn: '大家好！' }
        },
        {
            operation: 'combined sentence generation', limit: 2048,
            invoke: () => generateCombinedSentence([word], word.language, 'sk-test-key'),
            content: { scene: '日常对话', sentence: 'Hello, everyone!', sentenceCn: '大家好！' }
        },
        {
            operation: 'vocabulary expansion', limit: 4096,
            invoke: () => generateVocabularyExpansion(word, 'sk-test-key'),
            content: { theme: '打招呼', expansions: [{ word: 'greet', meaning: '问候', sentence: 'Say hello to greet a friend.', sentenceCn: '说你好来问候朋友。', relationType: 'related' }] }
        }
    ])('preserves the $limit token limit and response for $operation', async ({ limit, invoke, content }) => {
        fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
            choices: [{ message: { content: JSON.stringify(content) } }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

        expect(await invoke()).toEqual(content);
        expect(fetchSpy).toHaveBeenCalledOnce();
        const [url, init] = fetchSpy.mock.calls[0];
        const body = JSON.parse(init!.body as string);

        expect(url).toBe('/api/openai/v1/chat/completions');
        expect(body.model).toBe('gpt-6-luna');
        expect(body.max_completion_tokens).toBe(limit);
        expect(body.max_tokens).toBeUndefined();
        expect(body.reasoning_effort).toBe('none');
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

    it('sends model "gpt-6-luna" with reasoning disabled, 2048 completion tokens and a system prompt', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            mockContent('{"inputType":"word","language":"en","translation":"你好","example":"hi","exampleCn":"你好","category":"daily","etymology":"none"}')
        );

        await detectAndAnalyze('hello', 'sk-test-key');

        expect(fetchSpy).toHaveBeenCalledOnce();
        const [, init] = fetchSpy.mock.calls[0];
        const body = JSON.parse(init!.body as string);

        expect(body.model).toBe('gpt-6-luna');
        expect(body.max_completion_tokens).toBe(2048);
        expect(body.max_tokens).toBeUndefined();
        expect(body.reasoning_effort).toBe('none');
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

    it('reports the generic message when the model content is not valid JSON', async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ choices: [{ message: { content: 'not json at all' } }] }), {
                status: 200, headers: { 'Content-Type': 'application/json' }
            })
        );
        const onError = vi.fn();

        const result = await getAIContent('hello', 'en', 'sk-test', onError);

        expect(result).toBeNull();
        expect(onError).toHaveBeenCalledWith('AI 服务暂时不可用，请稍后再试');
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

    it('连接挂起时按超时提示，不会一直等待', async () => {
        const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
        const onError = vi.fn();
        expect(await getAIContent('Haus', 'de', 'k', onError)).toBeNull();
        expect(request.mock.calls[0][1]!.signal).toBeInstanceOf(AbortSignal);
        expect(onError).toHaveBeenCalledExactlyOnceWith('AI 响应超时，请重试');
    });
});
