import { useRef, memo, useState, useMemo, useCallback, useLayoutEffect } from 'react';
import type { VirtualEntryListProps } from '../types';
import SwipeableCard from './SwipeableCard';
import SwipeableSentenceCard from './SwipeableSentenceCard';
import ConcealedRow from './ConcealedRow';
import { Icons } from './Icons';
import { useWindowVirtualizer } from '@tanstack/react-virtual';
import { generateCacheKey } from '../services/audioCache';
import type { Entry, EntryGroup } from '../services/entries';

type Row = { kind: 'header'; id: string; group: EntryGroup } | Entry;

// 单词和句子的虚拟列表，跟着整页滚动
function VirtualEntryList({
    groups, formatDate, deleteWord, editWord, editSentence, speakWord, setSpeakingId,
    speakingId, apiKey, setCachedKeys, cachedKeys, getCategoryClass,
    getCategoryLabel, handleRegenerate, regeneratingId,
    saveSentence, deleteSentence, isSentenceSaved, getSavedSentenceId, savingId, isConcealed,
    keywordStatus, addKeyword, savingKeyword
}: VirtualEntryListProps) {
    const listRef = useRef<HTMLDivElement>(null);
    const [scrollMargin, setScrollMargin] = useState(0);
    const measure = useCallback(() => {
        const list = listRef.current;
        if (!list) return;
        const offset = list.getBoundingClientRect().top + window.scrollY;
        setScrollMargin(previous => Math.abs(previous - offset) > 0.5 ? offset : previous);
    }, []);
    // 换标签时列表上面的内容也会跟着变，页面总高碰巧没变也要重新量
    useLayoutEffect(measure, [measure, groups]);
    useLayoutEffect(() => {
        const list = listRef.current;
        if (!list) return;
        const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
        observer?.observe(list.parentElement || list);
        window.addEventListener('resize', measure);
        return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
    }, [measure]);
    // 展开了词源或语法点的条目
    const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

    const toggleExpanded = (id: string) => {
        setExpanded(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
        });
    };

    const rows = useMemo(() => groups.flatMap((group): Row[] => [{ kind: 'header', id: `header-${group.key}`, group }, ...group.entries]), [groups]);

    // Use ref to access rows in stable callbacks (avoids infinite re-render loop)
    const rowsRef = useRef<Row[]>([]);
    rowsRef.current = rows;

    // 必须随 rows 更新：虚拟列表靠它判断是否重新计算位置。
    // 否则筛选后行数恰好不变时，会沿用旧卡片的高度，造成重叠或空隙。
    const getItemKey = useCallback((index: number) => rows[index]?.id ?? index, [rows]);

    // 还没量过的行先按内容估一个高度
    const estimateSize = useCallback((index: number) => {
        const row = rowsRef.current[index];
        if (!row || row.kind === 'header') return 48;
        const spacing = 16; // gap between cards
        if (row.kind === 'sentence') {
            const { source_type, keywords, grammar, source_words } = row.sentence;
            const tags = (source_type === 'input' ? keywords : source_words)?.length ? 60 : 0;
            return 120 + tags + (source_type === 'input' && grammar?.length ? 42 : 0) + spacing;
        }
        const baseHeight = 90; // title + meaning
        const exampleHeight = row.word.example ? 130 : 0; // example block (increased for multi-line)
        const etymologyHeight = row.word.etymology ? 48 : 0; // etymology collapsed button height
        return baseHeight + exampleHeight + etymologyHeight + spacing;
    }, []);

    const cacheKey = (key: string) => setCachedKeys(prev => new Set(prev).add(key));

    const virtualizer = useWindowVirtualizer({
        count: rows.length,
        getItemKey,
        estimateSize,
        overscan: 5,
        scrollMargin,
    });

    return (
        <div ref={listRef}>
            <div
                style={{
                    height: `${virtualizer.getTotalSize()}px`,
                    width: '100%',
                    position: 'relative',
                }}
            >
                {virtualizer.getVirtualItems().map((virtualRow) => {
                    const row = rows[virtualRow.index];
                    if (!row) return null;

                    if (row.kind === 'header') {
                        return (
                            <div
                                key={row.id}
                                data-index={virtualRow.index}
                                ref={virtualizer.measureElement}
                                style={{
                                    position: 'absolute',
                                    top: 0,
                                    left: 0,
                                    width: '100%',
                                    transform: `translateY(${virtualRow.start - scrollMargin}px)`,
                                }}
                                className="flex items-center gap-2 text-sm font-medium text-slate-500 dark:text-slate-400 pt-4 pb-2"
                            >
                                {row.group.date !== undefined && <Icons.Calendar />} {row.group.title ?? formatDate(row.group.date!)}
                                <span className="text-xs opacity-60">({row.group.entries.length})</span>
                            </div>
                        );
                    }

                    const position = {
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${virtualRow.start - scrollMargin}px)`,
                        paddingBottom: '16px',
                    } as const;
                    if (row.kind === 'sentence') {
                        const { sentence } = row;
                        return (
                            <div key={row.id} data-index={virtualRow.index} ref={virtualizer.measureElement} style={position}>
                                {isConcealed(sentence) ? <ConcealedRow /> : <SwipeableSentenceCard
                                    sentence={sentence}
                                    onDelete={() => deleteSentence(sentence.id)}
                                    onEdit={() => editSentence(sentence)}
                                    onSpeak={() => speakWord(sentence.sentence, sentence.language, setSpeakingId, sentence.id, apiKey, cacheKey)}
                                    speakingId={speakingId}
                                    cached={cachedKeys.has(generateCacheKey(sentence.language, sentence.sentence))}
                                    keywordStatus={keywordStatus}
                                    onAddKeyword={(keyword) => addKeyword(keyword, sentence)}
                                    savingKeyword={savingKeyword}
                                    expanded={expanded.has(sentence.id)}
                                    onToggle={() => toggleExpanded(sentence.id)}
                                />}
                            </div>
                        );
                    }

                    const { word } = row;
                    // 缓存 key 必须与 audioCache.generateCacheKey 生成的一致（如 en_hello），
                    // 否则「已缓存」喇叭指示永远不会亮
                    const wordCacheKey = generateCacheKey(word.language, word.word);
                    return (
                        <div
                            key={word.id}
                            data-index={virtualRow.index}
                            ref={virtualizer.measureElement}
                            style={position}
                        >
                            {isConcealed(word) ? <ConcealedRow /> : <SwipeableCard
                                onDelete={() => deleteWord(word.id)}
                                onEdit={() => editWord(word)}
                                className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-4 hover:border-blue-300 dark:hover:border-blue-700 transition-all group shadow-sm"
                            >
                                <div className="flex flex-wrap items-center gap-2 mb-1">
                                    <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${word.language === 'en' ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/20 dark:text-blue-400' : 'bg-green-50 text-green-600 dark:bg-green-900/20 dark:text-green-400'}`}>
                                        {word.language === 'en' ? '🇬🇧' : '🇩🇪'}
                                    </span>
                                    {word.category && <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${getCategoryClass(word.category)}`}>{getCategoryLabel(word.category)}</span>}
                                    <button type="button" aria-label={`朗读 ${word.word}`} className="min-w-0 max-w-full text-left text-lg font-bold text-slate-800 dark:text-slate-100 hover:text-blue-600 dark:hover:text-blue-400 inline-flex items-center gap-1 transition-colors" onClick={() => speakWord(word.word, word.language, setSpeakingId, word.id, apiKey, cacheKey)}>
                                        <span className="min-w-0 wrap-anywhere">{word.word}</span>
                                        <span aria-hidden="true" className={`shrink-0 p-1.5 rounded-full hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/30 active:scale-90 transition-all ${speakingId === word.id ? 'text-blue-600 bg-blue-50 dark:bg-blue-900/30 animate-pulse-ring' : (cachedKeys.has(wordCacheKey) ? 'text-blue-400/80 dark:text-blue-400/60' : 'text-slate-400')}`}>
                                            <Icons.Speaker playing={speakingId === word.id} cached={cachedKeys.has(wordCacheKey)} />
                                        </span>
                                    </button>
                                </div>
                                <div className="text-sm text-slate-600 dark:text-slate-300 mb-2 font-medium break-words">{word.meaning}</div>

                                {/* Etymology Section - Collapsible */}
                                {word.etymology && (
                                    <div className="mb-2">
                                        <button
                                            onClick={() => toggleExpanded(word.id)}
                                            className="w-full text-left text-xs text-slate-500 dark:text-slate-400 bg-amber-50/30 dark:bg-amber-900/5 hover:bg-amber-50/50 dark:hover:bg-amber-900/10 border border-amber-200/30 dark:border-amber-800/20 rounded-lg px-3 py-2 transition-colors"
                                        >
                                            <div className="flex items-center gap-1.5">
                                                <span className="text-amber-600 dark:text-amber-500">📖</span>
                                                <span className="font-medium text-amber-700 dark:text-amber-400">词源</span>
                                                <span className="ml-auto text-amber-600 dark:text-amber-500">
                                                    {expanded.has(word.id) ? '▲' : '▼'}
                                                </span>
                                            </div>
                                        </button>
                                        {expanded.has(word.id) && (
                                            <div className="mt-1 text-xs text-slate-600 dark:text-slate-300 bg-amber-50/50 dark:bg-amber-900/10 border border-amber-200/50 dark:border-amber-800/30 rounded-lg px-3 py-2">
                                                {word.etymology}
                                            </div>
                                        )}
                                    </div>
                                )}

                                {word.example && (
                                    <div className="p-3 bg-slate-50 dark:bg-slate-900/50 rounded-lg border border-slate-100 dark:border-slate-800 relative group/example">
                                        <div className="text-sm text-slate-700 dark:text-slate-300 mb-0.5 pr-14 break-words">{word.example}</div>
                                        <div className="text-xs text-slate-500 dark:text-slate-400">{word.exampleCn}</div>
                                        <div className="absolute top-2 right-2 flex gap-1">
                                            <button
                                                className={`p-2 rounded-lg active:scale-90 transition-all ${isSentenceSaved(word.example) ? 'text-amber-500' : 'text-slate-300 dark:text-slate-500 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-900/30'}`}
                                                onClick={() => {
                                                    if (isSentenceSaved(word.example)) {
                                                        deleteSentence(getSavedSentenceId(word.example)!);
                                                    } else {
                                                        saveSentence({
                                                            sentence: word.example,
                                                            sentenceCn: word.exampleCn,
                                                            language: word.language,
                                                            scene: null,
                                                            sourceType: 'word',
                                                            sourceWords: [word.word]
                                                        });
                                                    }
                                                }}
                                                disabled={savingId === word.example}
                                                title={isSentenceSaved(word.example) ? '取消收藏' : '收藏例句'}
                                            >
                                                <Icons.Star filled={isSentenceSaved(word.example)} />
                                            </button>
                                            <button className={`p-2 rounded-lg text-slate-300 dark:text-slate-500 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-900/30 active:scale-90 transition-all ${regeneratingId === word.id ? 'animate-spin text-amber-600' : ''}`} onClick={() => handleRegenerate(word.id)} disabled={regeneratingId === word.id} title="重新生成例句"><Icons.Refresh /></button>
                                        </div>
                                    </div>
                                )}
                            </SwipeableCard>}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

export default memo(VirtualEntryList);
