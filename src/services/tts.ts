// TTS (Text-to-Speech) service with IndexedDB caching

import type { SpeechKind } from './audioCache';
import type { Speech } from './realtimeSpeech';
import { getCachedAudio, setCachedAudio, dropOldWordAudio, generateCacheKey, oldWordKey, clearAudioCache as clearStoredAudio } from './audioCache';
import { generateSpeech, saidAsWritten, SpeechGenerationError } from './realtimeSpeech';

// Memory cache for current session (Blob URLs)
const sessionCache = new Map<string, string>();

// 当前正在播放的 Audio 引用，用于打断上一段播放（避免叠音）
let currentAudio: HTMLAudioElement | null = null;
// 打断当前播放的回调：由 playAudio 注册，stopCurrentPlayback 调用
let stopCurrentAudio: (() => void) | null = null;
// 播放令牌：每次新的 speakWord 递增，用于识别过期回调，避免旧播放清掉新指示
let playbackToken = 0;
// 新朗读开始时，取消上一段尚未完成的生成，及时关闭 Realtime 连接。
let currentGeneration: AbortController | null = null;

// 停止当前正在播放的音频与浏览器语音合成
function stopCurrentPlayback(): void {
    currentGeneration?.abort();
    currentGeneration = null;
    if (stopCurrentAudio) {
        stopCurrentAudio();
    }
    if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
    }
}

/** 停止播放，还在生成或读取的也不再播出来。 */
export function stopSpeaking(): void {
    playbackToken++;
    stopCurrentPlayback();
}

// 生成一段朗读；临时错误最多重试一次，永久错误直接交给调用方。
async function generate(text: string, language: string, kind: SpeechKind, apiKey: string, signal: AbortSignal): Promise<Speech> {
    try {
        return await generateSpeech(text, language, kind, apiKey, signal);
    } catch (error) {
        if (signal.aborted || !(error instanceof SpeechGenerationError) || !error.retryable) throw error;
        // 等待期间切换朗读也必须立即退出，不能重新打开旧连接。
        await new Promise<void>((resolve, reject) => {
            const cancel = () => {
                clearTimeout(timer);
                reject(new DOMException('Playback superseded', 'AbortError'));
            };
            const timer = setTimeout(() => {
                signal.removeEventListener('abort', cancel);
                resolve();
            }, 500);
            signal.addEventListener('abort', cancel, { once: true });
        });
        return await generateSpeech(text, language, kind, apiKey, signal);
    }
}

// OpenAI Text-to-Speech with persistent IndexedDB caching
export async function speakWord(
    text: string,
    language: string,
    kind: SpeechKind,
    setSpeakingId: (id: string | null) => void,
    wordId: string,
    apiKey: string,
    onCacheUpdate?: (key: string) => void
): Promise<void> {
    // 先打断上一段播放，避免叠音
    stopCurrentPlayback();
    // 认领本次播放令牌；后续所有清除指示的操作都要校验令牌是否仍然有效
    const token = ++playbackToken;
    const isCurrent = () => token === playbackToken;
    // 已被新的播放接管时不触碰指示
    const release = () => { if (isCurrent()) setSpeakingId(null); };
    setSpeakingId(wordId);

    // Cache key
    const cacheKey = generateCacheKey(language, text, kind);

    // Fallback to browser speech synthesis
    const useBrowserTTS = () => {
        if ('speechSynthesis' in window) {
            window.speechSynthesis.cancel();
            const u = new SpeechSynthesisUtterance(text);
            u.lang = language === 'en' ? 'en-US' : 'de-DE';
            u.rate = 0.85;
            window.speechSynthesis.speak(u);
        }
    };

    // Play audio from URL
    // 返回 'ended'（播放结束或被系统暂停）、'failed'（音频无法播放）、
    // 'blocked'（浏览器要求重新点按，音频本身完好）或 'interrupted'（被新的播放打断）
    const playAudio = (url: string): Promise<'ended' | 'failed' | 'blocked' | 'interrupted'> => {
        return new Promise((resolve) => {
            const audio = new Audio(url);
            currentAudio = audio;
            let settled = false;

            const cleanup = () => {
                audio.onended = null;
                audio.onerror = null;
                audio.onpause = null;
                // 仅当仍是当前音频时才清空模块级引用（避免误清新播放的引用）
                if (currentAudio === audio) {
                    currentAudio = null;
                    stopCurrentAudio = null;
                }
            };

            // 被新的 speakWord 打断时调用：暂停旧音频并以 'interrupted' 结束
            stopCurrentAudio = () => {
                if (settled) return;
                settled = true;
                audio.onpause = null;
                audio.pause();
                audio.currentTime = 0;
                cleanup();
                resolve('interrupted');
            };

            audio.onended = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve('ended');
            };
            audio.onerror = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve('failed');
            };
            // 来电、耳机或系统媒体键会直接暂停播放，此时也要收起“正在朗读”；自然结束前的 pause 事件交给 onended
            audio.onpause = () => {
                if (settled || audio.ended) return;
                settled = true;
                cleanup();
                resolve('ended');
            };
            audio.play().catch((error: unknown) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve((error as { name?: string } | null)?.name === 'NotAllowedError' ? 'blocked' : 'failed');
            });
        });
    };

    // 生成不了时：单词先用换模型以前的旧录音，没有再用浏览器朗读。旧录音不存进内存，下次点仍会重新生成。
    const fallBack = async () => {
        const old = kind === 'word' ? await getCachedAudio(oldWordKey(language, text)) : null;
        if (!isCurrent()) return;
        if (old) {
            const url = URL.createObjectURL(old);
            const result = await playAudio(url);
            // 浏览器只许在点按的当下播放（iPhone）：留在内存里，再点一次就能播；重新打开后仍会重新生成
            if (result === 'blocked') sessionCache.set(cacheKey, url);
            else URL.revokeObjectURL(url);
            if (result === 'ended' || result === 'interrupted' || !isCurrent()) return;
        }
        useBrowserTTS();
    };

    // 1. Check session cache (fastest - already have blob URL)
    if (sessionCache.has(cacheKey)) {
        const result = await playAudio(sessionCache.get(cacheKey)!);
        if (result === 'interrupted') { release(); return; }
        if (result !== 'failed') {
            if (result === 'blocked' && isCurrent()) useBrowserTTS();
            if (isCurrent()) setSpeakingId(null);
            return;
        }
        sessionCache.delete(cacheKey); // Clear bad cache
    }

    // 2. Check IndexedDB cache (persistent)
    try {
        const cachedBlob = await getCachedAudio(cacheKey);
        if (cachedBlob) {
            const url = URL.createObjectURL(cachedBlob);
            sessionCache.set(cacheKey, url); // Add to session cache
            // 已被更新的 speakWord 接管（IndexedDB 读取期间用户点了别的词）：只写缓存，不开声，避免叠音
            if (!isCurrent()) return;
            const result = await playAudio(url);
            if (result === 'interrupted') { release(); return; }
            if (result !== 'failed') {
                // 音频完好，只是没获准播放：先用浏览器朗读，再点一次即可播放缓存，不必重新生成
                if (result === 'blocked' && isCurrent()) useBrowserTTS();
                if (onCacheUpdate) onCacheUpdate(cacheKey);
                if (isCurrent()) setSpeakingId(null);
                return;
            }
        }
    } catch (e) {
        console.warn('IndexedDB cache check failed:', e);
    }

    // 3. 没有密钥或已经断网：用设备上现有的，不必等生成失败
    if (!apiKey || !navigator.onLine) {
        if (!isCurrent()) return;
        await fallBack();
        if (isCurrent()) setSpeakingId(null);
        return;
    }

    if (!isCurrent()) return;

    // 4. 通过 Realtime 生成完整 WAV。
    const controller = new AbortController();
    currentGeneration = controller;
    try {
        let speech: Speech;
        let faithful = true;
        try {
            speech = await generate(text, language, kind, apiKey, controller.signal);
            // 单词念的和写的不一样就重来一次。还是不一样，可能真念错了，也可能只是缩写之类的写法不同：
            // 这次照样播放，但不存到设备上，免得错的一直留着。
            if (kind === 'word' && !saidAsWritten(text, speech.said)) {
                try {
                    speech = await generateSpeech(text, language, kind, apiKey, controller.signal);
                } catch (error) {
                    if (controller.signal.aborted) throw error;
                }
                faithful = saidAsWritten(text, speech.said);
            }
        } finally {
            if (currentGeneration === controller) currentGeneration = null;
        }
        if (!isCurrent() || controller.signal.aborted) return;

        // 5. 只有完整生成成功的音频才进入缓存。
        const audioUrl = URL.createObjectURL(speech.audio);

        // Save to IndexedDB (persistent) and session cache
        if (faithful) {
            await setCachedAudio(cacheKey, speech.audio).catch(e => {
                console.warn('Failed to save to IndexedDB:', e);
            });
            if (kind === 'word') void dropOldWordAudio(language, text);
        }
        sessionCache.set(cacheKey, audioUrl);
        if (onCacheUpdate) onCacheUpdate(cacheKey);

        // Play
        // 缓存写入期间若用户点了别的词，不再播放旧音频。
        if (!isCurrent()) return;
        const result = await playAudio(audioUrl);
        if (result === 'interrupted') { release(); return; }
        if (result !== 'ended' && isCurrent()) {
            useBrowserTTS();
        }
    } catch (e) {
        if (!isCurrent() || controller.signal.aborted) return;
        // 不记录上游事件或凭证；朗读失败时继续使用旧录音或浏览器语音。
        console.warn('语音生成或播放失败，已改用旧录音或浏览器朗读');
        await fallBack();
    }
    if (isCurrent()) setSpeakingId(null);
}

/** 清理全部发音：本机存储和本次打开期间留在内存里的音频一起清除。 */
export async function clearAudioCache(): Promise<void> {
    await clearStoredAudio();
    // 正在播放的音频会随内存地址一起失效，先停下来；正在生成的发音不受影响。
    stopCurrentAudio?.();
    sessionCache.forEach(url => URL.revokeObjectURL(url));
    sessionCache.clear();
}

// Re-export cache functions for use elsewhere
export { getCacheStats, isAudioCached } from './audioCache';
