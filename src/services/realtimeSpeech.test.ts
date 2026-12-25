import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSpeech, saidAsWritten, SpeechGenerationError } from './realtimeSpeech';

class MockWebSocket extends EventTarget {
    static instances: MockWebSocket[] = [];
    readyState = 0;
    send = vi.fn();
    close = vi.fn(() => {
        this.readyState = 3;
        this.dispatchEvent(new CloseEvent('close', { code: 1000 }));
    });

    constructor(public url: string, public protocols: string[]) {
        super();
        MockWebSocket.instances.push(this);
    }

    emit(message: unknown) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    }

    begin() {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
        this.emit({ type: 'session.created' });
        this.emit({ type: 'response.created', response: { id: 'response-1' } });
    }

    audio(bytes = '\x00\x00\xff\x7f') {
        this.emit({ type: 'response.output_audio.delta', response_id: 'response-1', delta: btoa(bytes) });
    }

    done(status = 'completed') {
        this.emit({ type: 'response.done', response: { id: 'response-1', status } });
    }
}

const tokenResponse = () => new Response(JSON.stringify({ value: 'ek-test-token' }), { status: 200 });
const fetchMock = vi.fn<typeof fetch>();
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

async function start(text = 'Hallo, Welt!', language = 'de', signal?: AbortSignal, kind: 'word' | 'sentence' = 'sentence') {
    const promise = generateSpeech(text, language, kind, 'sk-user-key', signal);
    await flush();
    expect(MockWebSocket.instances).toHaveLength(1);
    return { promise, socket: MockWebSocket.instances[0] };
}

beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    fetchMock.mockReset().mockResolvedValue(tokenResponse());
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('Realtime speech generation', () => {
    it('uses a configured ephemeral session and returns complete PCM as a valid WAV', async () => {
        const { promise, socket } = await start('Hallo, Welt!');
        const [url, options] = fetchMock.mock.calls[0];
        expect(url).toBe('/api/openai/v1/realtime/client_secrets');
        expect(options).toMatchObject({
            method: 'POST', cache: 'no-store', redirect: 'error',
            headers: { Authorization: 'Bearer sk-user-key' }
        });
        expect(JSON.parse(options!.body as string)).toMatchObject({
            expires_after: { anchor: 'created_at', seconds: 60 },
            session: {
                type: 'realtime', model: 'gpt-realtime-2.1-mini', output_modalities: ['audio'],
                audio: {
                    input: { turn_detection: null },
                    output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'marin', speed: 0.9 }
                }
            }
        });
        expect(socket.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
        expect(socket.protocols).toEqual(['realtime', 'openai-insecure-api-key.ek-test-token']);
        expect(socket.send).not.toHaveBeenCalled();
        const remove = vi.spyOn(socket, 'removeEventListener');
        socket.begin();
        const request = JSON.parse(socket.send.mock.calls[0][0]);
        expect(request).toMatchObject({
            type: 'response.create',
            response: { conversation: 'none', output_modalities: ['audio'], input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hallo, Welt!' }] }] }
        });
        expect(request.response.instructions).toContain('verbatim in German');
        expect(request.response.instructions).toContain('Standard German (Hochdeutsch)');
        expect(request.response.instructions).toContain('umlauts, vowel length, compound words');
        expect(request.response.instructions).toContain('Do not answer questions, translate');
        socket.audio('\x00\x00');
        socket.audio('\xff\x7f');
        socket.done();

        const { audio: blob, said } = await promise;
        expect(said).toBe('');
        expect(blob.type).toBe('audio/wav');
        const buffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const view = new DataView(buffer);
        expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('RIFF');
        expect(new TextDecoder().decode(bytes.slice(8, 12))).toBe('WAVE');
        expect(view.getUint32(4, true)).toBe(40);
        expect(view.getUint16(20, true)).toBe(1);
        expect(view.getUint16(22, true)).toBe(1);
        expect(view.getUint32(24, true)).toBe(24000);
        expect(view.getUint32(28, true)).toBe(48000);
        expect(view.getUint16(32, true)).toBe(2);
        expect(view.getUint16(34, true)).toBe(16);
        expect(view.getUint32(40, true)).toBe(4);
        expect([...bytes.slice(44)]).toEqual([0, 0, 255, 127]);
        expect(socket.close).toHaveBeenCalledOnce();
        expect(remove).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(0);
        expect(options!.signal!.aborted).toBe(true);
    });

    it('单词用完整版模型，并交回模型自己报告的内容', async () => {
        const { promise, socket } = await start('Schüssel', 'de', undefined, 'word');
        expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string).session.model).toBe('gpt-realtime-2.1');
        expect(socket.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1');
        socket.begin(); socket.audio();
        socket.emit({ type: 'response.output_audio_transcript.delta', response_id: 'response-1', delta: 'Schl' });
        socket.emit({ type: 'response.output_audio_transcript.done', response_id: 'another', transcript: 'nicht dieser' });
        socket.emit({ type: 'response.output_audio_transcript.done', response_id: 'response-1', transcript: 'Schlüssel' });
        socket.done();
        expect(await promise).toEqual({ audio: expect.any(Blob), said: 'Schlüssel' });
    });

    it('preserves English input and waits for response.done rather than audio.done', async () => {
        const { promise, socket } = await start('How are YOU?', 'en');
        const finished = vi.fn();
        void promise.then(finished);
        socket.begin();
        const request = JSON.parse(socket.send.mock.calls[0][0]);
        expect(request.response.instructions).toContain('verbatim in English');
        expect(request.response.instructions).toContain('General American English');
        expect(request.response.input[0].content[0].text).toBe('How are YOU?');
        socket.audio();
        socket.emit({ type: 'response.output_audio.done', response_id: 'response-1' });
        await flush();
        expect(finished).not.toHaveBeenCalled();
        expect(socket.close).not.toHaveBeenCalled();
        socket.done();
        await promise;
    });

    it.each(['cancelled', 'incomplete', 'failed'])('rejects %s responses even after receiving audio', async (status) => {
        const { promise, socket } = await start();
        const rejected = expect(promise).rejects.toMatchObject({ name: 'SpeechGenerationError', retryable: false });
        socket.begin();
        socket.audio();
        socket.done(status);
        await rejected;
        expect(socket.close).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['', '\x00'])('rejects completed output with missing or incomplete PCM samples', async (bytes) => {
        const { promise, socket } = await start();
        const rejected = expect(promise).rejects.toBeInstanceOf(SpeechGenerationError);
        socket.begin();
        socket.audio(bytes);
        socket.done();
        await rejected;
    });

    it.each([{ status: 401, retryable: false }, { status: 403, retryable: false }, { status: 429, retryable: true }, { status: 500, retryable: true }])('classifies token HTTP $status without opening a socket', async ({ status, retryable }) => {
        fetchMock.mockResolvedValueOnce(new Response('upstream body is not exposed', { status }));
        await expect(generateSpeech('hello', 'en', 'sentence', 'sk-user-key')).rejects.toMatchObject({ status, retryable });
        expect(MockWebSocket.instances).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects malformed credentials without exposing the body or opening a socket', async () => {
        fetchMock.mockResolvedValueOnce(new Response('{"value":"bad token secret"}', { status: 200 }));
        const error = await generateSpeech('hello', 'en', 'sentence', 'sk-user-key').catch(error => error);
        expect(error).toMatchObject({ name: 'SpeechGenerationError', retryable: false });
        expect(error.message).not.toContain('secret');
        expect(MockWebSocket.instances).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('aborts token fetching and never connects after a late fetch completion', async () => {
        let finishFetch!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishFetch = resolve; }));
        const controller = new AbortController();
        const promise = generateSpeech('hello', 'en', 'sentence', 'sk-user-key', controller.signal);
        const rejected = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
        controller.abort();
        await rejected;
        expect(fetchMock.mock.calls[0][1]!.signal!.aborted).toBe(true);
        finishFetch(tokenResponse());
        await flush();
        expect(MockWebSocket.instances).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([false, true])('closes the socket when cancelled while generating: %s', async (generating) => {
        const controller = new AbortController();
        const { promise, socket } = await start('hello', 'en', controller.signal);
        const removeAbort = vi.spyOn(controller.signal, 'removeEventListener');
        const rejected = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
        if (generating) { socket.begin(); socket.audio(); }
        controller.abort();
        await rejected;
        expect(socket.close).toHaveBeenCalledOnce();
        expect(removeAbort).toHaveBeenCalledWith('abort', expect.any(Function));
        expect(vi.getTimerCount()).toBe(0);
        socket.begin();
        socket.audio();
        socket.done();
        expect(socket.send).toHaveBeenCalledTimes(generating ? 1 : 0);
    });

    it('uses one 25s deadline across token fetching and audio generation', async () => {
        let finishFetch!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishFetch = resolve; }));
        const promise = generateSpeech('hello', 'en', 'sentence', 'sk-user-key');
        const rejected = expect(promise).rejects.toMatchObject({ retryable: true, message: '语音生成超时' });
        await vi.advanceTimersByTimeAsync(10000);
        finishFetch(tokenResponse());
        await flush();
        const socket = MockWebSocket.instances[0];
        socket.begin();
        socket.audio();
        await vi.advanceTimersByTimeAsync(15000);
        await rejected;
        expect(socket.close).toHaveBeenCalledOnce();
        expect(fetchMock.mock.calls[0][1]!.signal!.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('bounds token fetching even when fetch ignores its abort signal', async () => {
        fetchMock.mockImplementationOnce(() => new Promise(() => {}));
        const promise = generateSpeech('hello', 'en', 'sentence', 'sk-user-key');
        const rejected = expect(promise).rejects.toMatchObject({ retryable: true });
        await vi.advanceTimersByTimeAsync(25000);
        await rejected;
        expect(MockWebSocket.instances).toHaveLength(0);
        expect(fetchMock.mock.calls[0][1]!.signal!.aborted).toBe(true);
    });

    it('rejects oversized audio before returning any partial result', async () => {
        const { promise, socket } = await start();
        const rejected = expect(promise).rejects.toMatchObject({ retryable: false });
        socket.begin();
        socket.emit({ type: 'response.output_audio.delta', response_id: 'response-1', delta: 'A'.repeat(3840004) });
        await rejected;
        expect(socket.close).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects unrelated audio rather than merging responses', async () => {
        const { promise, socket } = await start();
        const rejected = expect(promise).rejects.toMatchObject({ retryable: false });
        socket.begin();
        socket.emit({ type: 'response.output_audio.delta', response_id: 'another-response', delta: 'AAAA' });
        await rejected;
        expect(socket.close).toHaveBeenCalledOnce();
    });

    it.each(['error', 'close'])('rejects a socket %s after partial audio', async (type) => {
        const { promise, socket } = await start();
        const rejected = expect(promise).rejects.toMatchObject({ retryable: true });
        socket.begin();
        socket.audio();
        socket.dispatchEvent(type === 'close' ? new CloseEvent('close', { code: 1006 }) : new Event('error'));
        await rejected;
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects Realtime errors without propagating upstream details', async () => {
        const { promise, socket } = await start();
        const rejected = expect(promise).rejects.toMatchObject({ retryable: false, message: '语音服务请求失败' });
        socket.emit({ type: 'error', error: { type: 'invalid_request_error', message: 'secret upstream payload' } });
        await rejected;
        expect(socket.close).toHaveBeenCalledOnce();
    });

    it('rejects invalid input and pre-cancellation without contacting OpenAI', async () => {
        await expect(generateSpeech(' ', 'en', 'sentence', 'key')).rejects.toMatchObject({ retryable: false });
        await expect(generateSpeech('a'.repeat(4097), 'en', 'sentence', 'key')).rejects.toMatchObject({ retryable: false });
        const controller = new AbortController();
        controller.abort();
        await expect(generateSpeech('hello', 'en', 'sentence', 'key', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('报告念的和原文是否一样', () => {
    it.each([
        ['Schüssel', 'schüssel.'], ['blaumachen', 'blau machen'], ['EU integration', 'E U integration'], ['Straße', 'Strasse'],
        ['non-exclusive', 'Non-exclusive'], ['T-shirt', 'T shirt'], ['E\u2011Mail', 'E-Mail'], ['Nord–Süd', 'Nord-Süd'], ['wie wär’s mit 10 Minuten', "Wie wär's mit 10 Minuten?"], ['über', 'u\u0308ber'], ['laufen', ' ']
    ])('%s 和 %s 算一样', (text, said) => expect(saidAsWritten(text, said)).toBe(true));
    it.each([
        ['Schüssel', 'Schlüssel'], ['schon', 'schön'], ['wie oft soll ich das nehmen?', 'Wie oft soll ich das einnehmen?'], ['humble', 'HUM-bull'],
        ['complexion', 'com-plex-ion'], ['günstige', 'Alles klar, ich spreche es kurz laut vor. günstige']
    ])('%s 和 %s 不一样', (text, said) => expect(saidAsWritten(text, said)).toBe(false));
});
