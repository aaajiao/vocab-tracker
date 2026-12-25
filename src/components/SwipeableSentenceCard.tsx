import { memo } from 'react';
import type { SavedSentence, SentenceKeyword } from '../types';
import SwipeableCard from './SwipeableCard';
import { Icons } from './Icons';
import { CATEGORY_CONFIG, SOURCE_TYPE_LABELS, registerFromScene } from '../constants';

interface SwipeableSentenceCardProps {
    sentence: SavedSentence;
    onDelete: () => void;
    onEdit: () => void;
    onSpeak: () => void;
    speakingId: string | null;
    cached: boolean;
    keywordStatus: (word: string, language: 'en' | 'de') => 'saved' | 'pending' | null;
    onAddKeyword: (keyword: SentenceKeyword) => void;
    savingKeyword: string | null;
    /** 语法点是否展开。由列表记着，卡片滚出屏幕再回来还是原样。 */
    expanded: boolean;
    onToggle: () => void;
}

// 句子卡片：外形和操作与单词卡片一致，重点词可以随时加进生词本。句子是普通文字，可以选中复制，也能从上面开始滑动
function SwipeableSentenceCard({ sentence: s, onDelete, onEdit, onSpeak, speakingId, cached, keywordStatus, onAddKeyword, savingKeyword, expanded, onToggle }: SwipeableSentenceCardProps) {
    const register = registerFromScene(s.scene);
    const speaking = speakingId === s.id;
    const own = s.source_type === 'input';
    const keywords = own ? s.keywords || [] : [];
    const grammar = own ? s.grammar || [] : [];
    const sourceWords = own ? [] : s.source_words || [];

    return (
        <SwipeableCard
            onDelete={onDelete}
            onEdit={onEdit}
            noun="句子"
            deleteLabel={own ? '删除句子' : '取消收藏'}
            className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-4 hover:border-blue-300 dark:hover:border-blue-700 transition-all group shadow-sm"
        >
            <div className="flex flex-wrap items-center gap-2 mb-1">
                <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${s.language === 'en' ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/20 dark:text-blue-400' : 'bg-green-50 text-green-600 dark:bg-green-900/20 dark:text-green-400'}`}>
                    {s.language === 'en' ? '🇬🇧' : '🇩🇪'}
                </span>
                {register ? <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${CATEGORY_CONFIG[register].style}`}>{CATEGORY_CONFIG[register].label}</span>
                    : s.scene && <span className="min-w-0 text-xs text-amber-600 dark:text-amber-400 wrap-anywhere">📍 {s.scene}</span>}
                <span className="text-xs text-slate-400">{SOURCE_TYPE_LABELS[s.source_type]}</span>
            </div>
            <div className="text-base font-medium leading-relaxed text-slate-800 dark:text-slate-100 wrap-anywhere">
                {s.sentence}
                <button type="button" title="朗读" aria-label={`朗读 ${s.sentence}`} onClick={onSpeak} className={`ml-1 -my-1 inline-block align-middle p-2 rounded-full hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/30 active:scale-90 transition-all ${speaking ? 'text-blue-600 bg-blue-50 dark:bg-blue-900/30 animate-pulse-ring' : cached ? 'text-blue-400/80 dark:text-blue-400/60' : 'text-slate-400'}`}>
                    <Icons.Speaker playing={speaking} cached={cached} />
                </button>
            </div>
            <div className="text-sm text-slate-600 dark:text-slate-300 wrap-anywhere">{s.sentence_cn}</div>
            {keywords.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                    {keywords.map((keyword, index) => {
                        const status = keywordStatus(keyword.word, s.language);
                        const added = status === 'pending' ? '已加入，待同步' : '已在生词本';
                        const saving = savingKeyword === keyword.word.trim();
                        const text = <span className="min-w-0 wrap-anywhere">{keyword.word} · {keyword.meaning}</span>;
                        // 已经在生词本里的只作说明，其余点一下就加进去
                        return status
                            ? <span key={index} title={added} className="inline-flex max-w-full items-center gap-1 text-xs px-2.5 py-1.5 bg-slate-100 dark:bg-slate-700 text-slate-500 dark:text-slate-400 rounded-full">
                                <span role="img" aria-label={added}>✓</span>{text}
                            </span>
                            : <button key={index} type="button" data-swipe title="加入生词本" aria-label={`把 ${keyword.word} 加入生词本`} disabled={savingKeyword !== null} onClick={() => onAddKeyword(keyword)}
                                className={`inline-flex max-w-full items-center gap-1 text-left text-xs px-2.5 py-1.5 bg-blue-50 dark:bg-blue-900/20 text-blue-600 dark:text-blue-400 hover:bg-blue-100 dark:hover:bg-blue-900/40 rounded-full active:scale-95 transition-all ${saving ? 'opacity-50' : ''}`}>
                                <span aria-hidden="true">＋</span>{text}
                            </button>;
                    })}
                </div>
            )}
            {sourceWords.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                    {sourceWords.map((word, index) => <span key={index} className="max-w-full text-xs px-2.5 py-1 bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-full wrap-anywhere">{word}</span>)}
                </div>
            )}
            {grammar.length > 0 && (
                <div className="mt-2">
                    <button
                        type="button"
                        data-swipe
                        aria-expanded={expanded}
                        onClick={onToggle}
                        className="w-full flex items-center justify-between text-left text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-900/50 hover:bg-slate-100 dark:hover:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 transition-colors"
                    >
                        语法点 ({grammar.length})<span aria-hidden="true" className="text-slate-400">{expanded ? '▲' : '▼'}</span>
                    </button>
                    {expanded && (
                        <div className="mt-1 px-3 py-2 space-y-1.5 border border-slate-200 dark:border-slate-700 rounded-lg">
                            {grammar.map((item, index) => (
                                <div key={index}>
                                    <div className="text-xs font-medium text-slate-700 dark:text-slate-200 wrap-anywhere">{item.point}</div>
                                    <div className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed wrap-anywhere">{item.explanation}</div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </SwipeableCard>
    );
}

export default memo(SwipeableSentenceCard);
