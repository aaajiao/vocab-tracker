import { memo } from 'react';
import type { SpeechKind } from '../services/audioCache';
import { Icons } from './Icons';
import { speakWord } from '../services/tts';
import { generateCacheKey } from '../services/audioCache';

/** 朗读要用到的状态，由 App 统一管理。 */
export interface SpeechProps {
    speakingId: string | null;
    setSpeakingId: (id: string | null) => void;
    apiKey: string;
    cachedKeys: Set<string>;
    setCachedKeys: React.Dispatch<React.SetStateAction<Set<string>>>;
}
interface SpeakButtonProps extends SpeechProps {
    id: string;
    text: string;
    language: 'en' | 'de';
    kind: SpeechKind;
    label: string;
    onStart?: () => void;
}

// 喇叭：正在读、已缓存、没缓存三种样子
function SpeakButton({ id, text, language, kind, label, onStart, speakingId, setSpeakingId, apiKey, cachedKeys, setCachedKeys }: SpeakButtonProps) {
    const speaking = speakingId === id;
    const cached = cachedKeys.has(generateCacheKey(language, text, kind));
    return (
        <button
            type="button"
            className={`shrink-0 p-2 rounded-full active:scale-90 transition-all ${speaking
                ? 'text-blue-600 bg-blue-50 dark:bg-blue-900/30 animate-pulse-ring'
                : cached
                    ? 'text-blue-400/80 dark:text-blue-400/60 hover:bg-slate-100 dark:hover:bg-slate-700'
                    : 'text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700'
                }`}
            onClick={() => { onStart?.(); void speakWord(text, language, kind, setSpeakingId, id, apiKey, (key) => setCachedKeys((previous) => new Set(previous).add(key))); }}
            aria-label={label}
            title={label}
        >
            <Icons.Speaker playing={speaking} cached={cached} />
        </button>
    );
}

export default memo(SpeakButton);
