// TTS (Text-to-Speech) service with IndexedDB caching

import { getCachedAudio, setCachedAudio, generateCacheKey, clearAudioCache as clearStoredAudio } from './audioCache';
import { generateSpeech, SpeechGenerationError } from './realtimeSpeech';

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

// OpenAI Text-to-Speech with persistent IndexedDB caching
export async function speakWord(
    text: string,
    language: string,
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
    const cacheKey = generateCacheKey(language, text);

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

    // 3. If no API key, use browser TTS
    if (!apiKey) {
        if (!isCurrent()) return;
        useBrowserTTS();
        if (isCurrent()) setSpeakingId(null);
        return;
    }

    if (!isCurrent()) return;

    // 4. 通过 Realtime 生成完整 WAV；永久错误立即回退，临时错误最多重试一次。
    const controller = new AbortController();
    currentGeneration = controller;
    try {
        let audioBlob: Blob;
        try {
            audioBlob = await generateSpeech(text, language, apiKey, controller.signal);
        } catch (error) {
            if (controller.signal.aborted || !isCurrent()) return;
            if (!(error instanceof SpeechGenerationError) || !error.retryable) throw error;
            // 等待期间切换朗读也必须立即退出，不能重新打开旧连接。
            await new Promise<void>((resolve, reject) => {
                const cancel = () => {
                    clearTimeout(timer);
                    reject(new DOMException('Playback superseded', 'AbortError'));
                };
                const timer = setTimeout(() => {
                    controller.signal.removeEventListener('abort', cancel);
                    resolve();
                }, 500);
                controller.signal.addEventListener('abort', cancel, { once: true });
            });
            audioBlob = await generateSpeech(text, language, apiKey, controller.signal);
        } finally {
            if (currentGeneration === controller) currentGeneration = null;
        }
        if (!isCurrent() || controller.signal.aborted) return;

        // 5. 只有完整生成成功的音频才进入缓存。
        const audioUrl = URL.createObjectURL(audioBlob);

        // Save to IndexedDB (persistent) and session cache
        await setCachedAudio(cacheKey, audioBlob).catch(e => {
            console.warn('Failed to save to IndexedDB:', e);
        });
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
        // 不记录上游事件或凭证；朗读失败时继续使用浏览器语音。
        console.warn('语音生成或播放失败，已切换浏览器朗读');
        useBrowserTTS();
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
