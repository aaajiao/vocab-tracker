import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 用可控的 Audio 桩替换真实音频：play() 立即 resolve，但 onended 只有手动触发才会调用，
// 这样测试可以精确控制「播放中 / 播放结束」的时机。
class MockAudio {
    static instances: MockAudio[] = [];
    src: string;
    currentTime = 0;
    paused = true;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onpause: (() => void) | null = null;
    ended = false;
    play = vi.fn(() => {
        this.paused = false;
        return Promise.resolve();
    });
    pause = vi.fn(() => {
        this.paused = true;
    });

    constructor(src?: string) {
        this.src = src ?? '';
        MockAudio.instances.push(this);
    }

    // 手动触发正常播放结束
    end(): void {
        this.onended?.();
    }
}

// 只覆写会碰真实 IndexedDB / 网络的函数，保留真实的 generateCacheKey。
vi.mock('./audioCache', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./audioCache')>();
    return {
        ...actual,
        getCachedAudio: vi.fn(async () => new Blob(['audio'])),
        setCachedAudio: vi.fn(async () => {}),
        clearAudioCache: vi.fn(async () => {}),
    };
});

vi.mock('./realtimeSpeech', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./realtimeSpeech')>();
    return { ...actual, generateSpeech: vi.fn() };
});

import { getCachedAudio, setCachedAudio, generateCacheKey } from './audioCache';
import { generateSpeech, SpeechGenerationError } from './realtimeSpeech';
import { clearAudioCache, speakWord } from './tts';

// 冲刷 microtask + macrotask 队列，让 speakWord 内部的 await 链推进到下一个稳定点
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let originalCreateObjectURL: typeof URL.createObjectURL;
const browserSpeak = vi.fn();

class MockSpeechSynthesisUtterance {
    lang = '';
    rate = 1;
    constructor(public text: string) {}
}

beforeEach(() => {
    MockAudio.instances = [];
    vi.mocked(getCachedAudio).mockReset().mockResolvedValue(new Blob(['cached audio']));
    vi.mocked(setCachedAudio).mockReset().mockResolvedValue(undefined);
    vi.mocked(generateSpeech).mockReset();
    browserSpeak.mockReset();
    vi.stubGlobal('Audio', MockAudio as unknown as typeof Audio);
    vi.stubGlobal('speechSynthesis', { cancel: vi.fn(), speak: browserSpeak });
    vi.stubGlobal('SpeechSynthesisUtterance', MockSpeechSynthesisUtterance);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    originalCreateObjectURL = URL.createObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-url') as unknown as typeof URL.createObjectURL;
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    URL.createObjectURL = originalCreateObjectURL;
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

describe('speakWord 播放打断（B8：避免叠音 / 旧播放不清新指示）', () => {
    it('正常播放结束后清除 speakingId', async () => {
        const setSpeakingId = vi.fn();
        const p = speakWord('cached completion', 'en', setSpeakingId, 'word-1', '');
        await flush();

        expect(MockAudio.instances).toHaveLength(1);
        expect(setSpeakingId).toHaveBeenCalledWith('word-1');
        expect(setSpeakingId).not.toHaveBeenCalledWith(null);

        MockAudio.instances[0].end();
        await p;

        expect(setSpeakingId).toHaveBeenLastCalledWith(null);
    });

    it('新播放开始时暂停并归零上一段音频，避免叠音', async () => {
        const setSpeakingId = vi.fn();
        const p1 = speakWord('cached interruption first', 'en', setSpeakingId, 'word-1', '');
        await flush();
        const audio1 = MockAudio.instances[0];
        expect(audio1.paused).toBe(false);

        // 第二次调用应在开始时同步打断第一段
        const p2 = speakWord('cached interruption second', 'en', setSpeakingId, 'word-2', '');
        expect(audio1.pause).toHaveBeenCalledTimes(1);
        expect(audio1.currentTime).toBe(0);

        await flush();
        expect(MockAudio.instances).toHaveLength(2);
        expect(setSpeakingId).toHaveBeenLastCalledWith('word-2');

        // 被打断的旧调用已解决，且没有清掉新的 speakingId
        await p1;
        expect(setSpeakingId).not.toHaveBeenCalledWith(null);

        // 新音频正常结束后才清除，且清的是新播放
        MockAudio.instances[1].end();
        await p2;
        expect(setSpeakingId).toHaveBeenLastCalledWith(null);
    });

    it('旧音频即便随后触发 onended 也不会清掉新播放的 speakingId', async () => {
        const setSpeakingId = vi.fn();
        const p1 = speakWord('cached late event first', 'en', setSpeakingId, 'word-1', '');
        await flush();
        const audio1 = MockAudio.instances[0];

        const p2 = speakWord('cached late event second', 'en', setSpeakingId, 'word-2', '');
        await flush();

        // 打断后旧 Audio 的 onended 已被清空（handler 置 null），迟到的结束事件不应生效
        expect(audio1.onended).toBeNull();
        audio1.end(); // 无害：handler 为空
        await p1;

        expect(setSpeakingId).not.toHaveBeenCalledWith(null);
        expect(setSpeakingId).toHaveBeenLastCalledWith('word-2');

        MockAudio.instances[1].end();
        await p2;
        expect(setSpeakingId).toHaveBeenLastCalledWith(null);
    });
});

describe('speakWord Realtime 生成与回退', () => {
    it('缓存未命中时生成 WAV，保存缓存并等待播放结束后清除指示', async () => {
        const text = 'Guten Morgen, neue Stimme.';
        const cacheKey = generateCacheKey('de', text);
        const wav = new Blob(['RIFF complete audio'], { type: 'audio/wav' });
        vi.mocked(getCachedAudio).mockResolvedValue(null);
        vi.mocked(generateSpeech).mockResolvedValue(wav);
        const setSpeakingId = vi.fn();
        const onCacheUpdate = vi.fn();

        const playback = speakWord(text, 'de', setSpeakingId, 'generated-word', 'test-api-key', onCacheUpdate);
        await flush();

        expect(generateSpeech).toHaveBeenCalledExactlyOnceWith(text, 'de', 'test-api-key', expect.any(AbortSignal));
        expect(setCachedAudio).toHaveBeenCalledExactlyOnceWith(cacheKey, wav);
        expect(URL.createObjectURL).toHaveBeenCalledExactlyOnceWith(wav);
        expect(onCacheUpdate).toHaveBeenCalledExactlyOnceWith(cacheKey);
        expect(MockAudio.instances).toHaveLength(1);
        expect(MockAudio.instances[0].play).toHaveBeenCalledOnce();
        expect(setSpeakingId).toHaveBeenLastCalledWith('generated-word');
        expect(browserSpeak).not.toHaveBeenCalled();

        MockAudio.instances[0].end();
        await playback;
        expect(setSpeakingId).toHaveBeenLastCalledWith(null);
    });

    it('永久生成错误立即使用浏览器朗读，不重试也不写缓存', async () => {
        const text = 'Diese Stimme ist nicht verfügbar.';
        vi.mocked(getCachedAudio).mockResolvedValue(null);
        vi.mocked(generateSpeech).mockRejectedValue(new SpeechGenerationError('Access denied', false));
        const setSpeakingId = vi.fn();
        const onCacheUpdate = vi.fn();

        await speakWord(text, 'de', setSpeakingId, 'fallback-word', 'test-api-key', onCacheUpdate);

        expect(generateSpeech).toHaveBeenCalledOnce();
        expect(setCachedAudio).not.toHaveBeenCalled();
        expect(onCacheUpdate).not.toHaveBeenCalled();
        expect(MockAudio.instances).toHaveLength(0);
        expect(browserSpeak).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text, lang: 'de-DE', rate: 0.85 }));
        expect(setSpeakingId).toHaveBeenLastCalledWith(null);
    });

    it('临时生成错误只重试一次，成功后缓存播放且不触发浏览器回退', async () => {
        vi.useFakeTimers();
        const text = 'Please read this after a brief retry.';
        const wav = new Blob(['RIFF retried audio'], { type: 'audio/wav' });
        vi.mocked(getCachedAudio).mockResolvedValue(null);
        vi.mocked(generateSpeech)
            .mockRejectedValueOnce(new SpeechGenerationError('Service unavailable', true))
            .mockResolvedValueOnce(wav);
        const setSpeakingId = vi.fn();

        const playback = speakWord(text, 'en', setSpeakingId, 'retry-word', 'test-api-key');
        await vi.advanceTimersByTimeAsync(0);
        expect(generateSpeech).toHaveBeenCalledOnce();
        expect(setCachedAudio).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(500);
        expect(generateSpeech).toHaveBeenCalledTimes(2);
        expect(vi.mocked(generateSpeech).mock.calls[1]).toEqual(vi.mocked(generateSpeech).mock.calls[0]);
        expect(setCachedAudio).toHaveBeenCalledExactlyOnceWith(generateCacheKey('en', text), wav);
        expect(MockAudio.instances).toHaveLength(1);
        expect(browserSpeak).not.toHaveBeenCalled();

        MockAudio.instances[0].end();
        await playback;
        expect(setSpeakingId).toHaveBeenLastCalledWith(null);
    });

    it('新朗读取消尚未完成的生成，旧请求不播放、不缓存也不清除新指示', async () => {
        const oldText = 'Superseded generation.';
        const newText = 'Current generation.';
        const wav = new Blob(['RIFF current audio'], { type: 'audio/wav' });
        let oldSignal: AbortSignal | undefined;
        vi.mocked(getCachedAudio).mockResolvedValue(null);
        vi.mocked(generateSpeech)
            .mockImplementationOnce((_text, _language, _apiKey, signal) => new Promise((_resolve, reject) => {
                oldSignal = signal;
                signal?.addEventListener('abort', () => reject(new DOMException('Superseded', 'AbortError')), { once: true });
            }))
            .mockResolvedValueOnce(wav);
        const setSpeakingId = vi.fn();
        const oldCacheUpdate = vi.fn();
        const newCacheUpdate = vi.fn();

        const oldPlayback = speakWord(oldText, 'en', setSpeakingId, 'old-generation', 'test-api-key', oldCacheUpdate);
        await flush();
        expect(oldSignal?.aborted).toBe(false);

        const newPlayback = speakWord(newText, 'en', setSpeakingId, 'new-generation', 'test-api-key', newCacheUpdate);
        expect(oldSignal?.aborted).toBe(true);
        await oldPlayback;
        await flush();

        expect(generateSpeech).toHaveBeenCalledTimes(2);
        expect(setCachedAudio).toHaveBeenCalledExactlyOnceWith(generateCacheKey('en', newText), wav);
        expect(oldCacheUpdate).not.toHaveBeenCalled();
        expect(newCacheUpdate).toHaveBeenCalledExactlyOnceWith(generateCacheKey('en', newText));
        expect(MockAudio.instances).toHaveLength(1);
        expect(browserSpeak).not.toHaveBeenCalled();
        expect(setSpeakingId).not.toHaveBeenCalledWith(null);
        expect(setSpeakingId).toHaveBeenLastCalledWith('new-generation');

        MockAudio.instances[0].end();
        await newPlayback;
        expect(setSpeakingId).toHaveBeenLastCalledWith(null);
    });
});

describe('播放被系统打断或拦截', () => {
    it('来电或耳机暂停播放后收起“正在朗读”', async () => {
        const setSpeakingId = vi.fn();
        const playback = speakWord('paused by the system', 'en', setSpeakingId, 'paused-word', '');
        await flush();
        MockAudio.instances[0].onpause?.();
        await playback;
        expect(setSpeakingId).toHaveBeenLastCalledWith(null);
        expect(browserSpeak).not.toHaveBeenCalled();
    });

    it('浏览器不允许自动播放时保留已有音频，不重新生成', async () => {
        const blocked = () => Promise.reject(new DOMException('gesture required', 'NotAllowedError'));
        class BlockedAudio extends MockAudio { play = vi.fn(blocked); }
        vi.stubGlobal('Audio', BlockedAudio as unknown as typeof Audio);
        const setSpeakingId = vi.fn();
        await speakWord('needs another tap', 'en', setSpeakingId, 'blocked-word', 'test-api-key');
        expect(generateSpeech).not.toHaveBeenCalled();
        expect(browserSpeak).toHaveBeenCalledOnce();
        expect(setSpeakingId).toHaveBeenLastCalledWith(null);

        vi.stubGlobal('Audio', MockAudio as unknown as typeof Audio);
        vi.mocked(getCachedAudio).mockClear();
        const playback = speakWord('needs another tap', 'en', setSpeakingId, 'blocked-word', 'test-api-key');
        await flush();
        expect(getCachedAudio).not.toHaveBeenCalled(); // 直接使用留在内存里的音频
        MockAudio.instances.at(-1)!.end();
        await playback;
    });

    it('清理发音后不再使用内存里的旧音频', async () => {
        const first = speakWord('cleared audio', 'en', vi.fn(), 'cleared-word', '');
        await flush(); MockAudio.instances[0].end(); await first;
        await clearAudioCache();
        vi.mocked(getCachedAudio).mockClear();
        const second = speakWord('cleared audio', 'en', vi.fn(), 'cleared-word', '');
        await flush();
        expect(getCachedAudio).toHaveBeenCalledOnce();
        MockAudio.instances.at(-1)!.end(); await second;
    });

    it('清理发音时先停下正在播放的声音', async () => {
        const setSpeakingId = vi.fn();
        const playing = speakWord('playing while cleared', 'en', setSpeakingId, 'playing-word', '');
        await flush(); const audio = MockAudio.instances.at(-1)!;
        await clearAudioCache(); await playing;
        expect(audio.pause).toHaveBeenCalled(); expect(setSpeakingId).toHaveBeenLastCalledWith(null);
    });
});
