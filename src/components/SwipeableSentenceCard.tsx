import { useState, useRef, useEffect, memo } from 'react';
import { Icons } from './Icons';
import type { SavedSentence } from '../types';
import { SOURCE_TYPE_LABELS } from '../constants';

interface SwipeableSentenceCardProps {
    sentence: SavedSentence;
    onDelete: () => void;
    onEdit: () => void;
    onSpeak: () => void;
    speakingId: string | null;
    cached: boolean;
}

// Swipeable Sentence Card - swipe delete on mobile, hover delete on desktop
function SwipeableSentenceCard({ sentence, onDelete, onEdit, onSpeak, speakingId, cached }: SwipeableSentenceCardProps) {
    const [offset, setOffset] = useState(0);
    const [swiping, setSwiping] = useState(false);
    const [grammarOpen, setGrammarOpen] = useState(false);
    const [swipeDirection, setSwipeDirection] = useState<'horizontal' | 'vertical' | null>(null);
    const deleteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => () => { if (deleteTimer.current) clearTimeout(deleteTimer.current); }, []);
    const touchActive = useRef(false);
    const startX = useRef(0);
    const startY = useRef(0);
    const currentX = useRef(0);
    const currentY = useRef(0);

    const handleTouchStart = (e: React.TouchEvent) => {
        if ((e.target as HTMLElement).closest('button, input, textarea, select, a')) { touchActive.current = false; return; }
        touchActive.current = true;
        startX.current = e.touches[0].clientX;
        startY.current = e.touches[0].clientY;
        currentX.current = startX.current;
        currentY.current = startY.current;
        setSwiping(true);
        setSwipeDirection(null);
    };

    const handleTouchMove = (e: React.TouchEvent) => {
        if (!swiping) return;

        currentX.current = e.touches[0].clientX;
        currentY.current = e.touches[0].clientY;

        const diffX = currentX.current - startX.current;
        const diffY = currentY.current - startY.current;

        // Dead zone: ignore movements less than 10px
        const totalMove = Math.sqrt(diffX * diffX + diffY * diffY);
        if (totalMove < 10) return;

        // Direction locking: determine direction on first significant move
        if (swipeDirection === null) {
            const angle = Math.atan2(Math.abs(diffY), Math.abs(diffX)) * 180 / Math.PI;
            setSwipeDirection(angle < 30 ? 'horizontal' : 'vertical');
        }

        // Only update offset for horizontal swipes (left swipe only)
        if (swipeDirection === 'horizontal' && diffX < 0) {
            setOffset(Math.max(diffX, -100));
        }
    };

    const handleTouchEnd = () => {
        if (!touchActive.current) return;
        touchActive.current = false;
        setSwiping(false);
        setSwipeDirection(null);

        if (offset < -60) {
            setOffset(-100);
            deleteTimer.current = setTimeout(() => { void Promise.resolve(onDelete()).catch(() => {}).finally(() => setOffset(0)); }, 200);
        } else {
            setOffset(0);
        }
    };

    const s = sentence;

    return (
        <div
            className="relative overflow-hidden rounded-xl mb-3"
        >
            {/* Swipe delete background (mobile) */}
            <div
                className="absolute inset-y-0 right-0 w-24 bg-red-500 flex items-center justify-center text-white"
                style={{ opacity: Math.min(1, Math.abs(offset) / 60) }}
            >
                <Icons.Trash />
                <span className="ml-1 text-sm font-medium">移除</span>
            </div>
            <div
                className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 p-4 shadow-sm"
                style={{
                    transform: `translateX(${offset}px)`,
                    transition: swiping ? 'none' : 'transform 0.2s ease-out'
                }}
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
                onTouchCancel={() => { touchActive.current = false; setOffset(0); setSwiping(false); setSwipeDirection(null); }}
            >
                <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-2">
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${s.language === 'en' ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/20 dark:text-blue-400' : 'bg-green-50 text-green-600 dark:bg-green-900/20 dark:text-green-400'}`}>
                            {s.language === 'en' ? '🇬🇧' : '🇩🇪'}
                        </span>
                        {s.scene && (
                            <span className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1">
                                📍 {s.scene}
                            </span>
                        )}
                        <span className="text-xs text-slate-400">{SOURCE_TYPE_LABELS[s.source_type]}</span>
                    </div>
                    <div className="flex shrink-0 gap-1">
                        <button
                            type="button"
                            className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-all focus-visible:ring-2 focus-visible:ring-blue-400"
                            onClick={(e) => { e.stopPropagation(); onEdit(); }}
                            title="编辑句子"
                            aria-label="编辑句子"
                        >
                            <Icons.Edit />
                        </button>
                        <button
                            type="button"
                            className="p-1.5 rounded-lg text-red-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-all focus-visible:ring-2 focus-visible:ring-red-400"
                            onClick={(e) => { e.stopPropagation(); onDelete(); }}
                            title="移除收藏"
                            aria-label="移除收藏"
                        >
                            <Icons.Trash />
                        </button>
                    </div>
                </div>
                <div className="text-base text-slate-800 dark:text-slate-200 mb-1 leading-relaxed break-words">{s.sentence}</div>
                <div className="text-sm text-slate-500 dark:text-slate-400 mb-2">{s.sentence_cn}</div>
                {s.source_type === 'input' ? (
                    <>
                        {/* 我的句子：重点词 + 语法点 */}
                        {s.keywords && s.keywords.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 mb-2">
                                {s.keywords.map((kw, i) => (
                                    <span key={i} className="text-xs px-2 py-0.5 bg-blue-50 dark:bg-blue-900/20 text-blue-600 dark:text-blue-400 rounded-full">
                                        {kw.word} · {kw.meaning}
                                    </span>
                                ))}
                            </div>
                        )}
                        {s.grammar && s.grammar.length > 0 && (
                            <div className="mb-2 border border-slate-200 dark:border-slate-700 rounded-lg overflow-hidden">
                                <button
                                    className="w-full flex items-center justify-between px-2.5 py-1.5 bg-slate-50 dark:bg-slate-900/50 text-left"
                                    onClick={(e) => { e.stopPropagation(); setGrammarOpen(o => !o); }}
                                >
                                    <span className="text-xs font-medium text-slate-600 dark:text-slate-300">语法点 ({s.grammar.length})</span>
                                    <span className="text-slate-400 text-xs">{grammarOpen ? '▲' : '▼'}</span>
                                </button>
                                {grammarOpen && (
                                    <div className="px-2.5 py-2 space-y-1.5">
                                        {s.grammar.map((g, i) => (
                                            <div key={i}>
                                                <div className="text-xs font-medium text-slate-700 dark:text-slate-200 break-words">{g.point}</div>
                                                <div className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed break-words">{g.explanation}</div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}
                    </>
                ) : (
                    s.source_words && s.source_words.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 mb-2">
                            {s.source_words.map((w, i) => (
                                <span key={i} className="text-xs px-2 py-0.5 bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-full">{w}</span>
                            ))}
                        </div>
                    )
                )}
                <div className="flex gap-2">
                    <button
                        className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-600 active:scale-95 transition-all text-sm"
                        onClick={onSpeak}
                    >
                        <Icons.Speaker playing={speakingId === s.id} cached={cached} /> 朗读
                    </button>
                </div>
            </div>
        </div>
    );
}

export default memo(SwipeableSentenceCard);
