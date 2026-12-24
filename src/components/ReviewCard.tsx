import { useState, useMemo, useRef, useEffect, memo, Fragment } from 'react';
import type { ReviewGrade } from '../types';
import { Icons } from './Icons';
import { GRADE_GUARD, LANGUAGE_CONFIG } from '../constants';
import { speakWord, stopSpeaking } from '../services/tts';
import { generateCacheKey } from '../services/audioCache';
import { findTargets } from '../services/cloze';
import type { ReviewItem } from '../services/dailyPlan';

interface ReviewCardProps {
    item: ReviewItem;
    /** 当次末尾的重复：只问记住没有，不影响长期排期。 */
    repeat: boolean;
    onGrade: (grade: ReviewGrade) => Promise<boolean>;
    onEdit: (item: ReviewItem) => void;
    // TTS 三件套（复用现有管线与状态感知 SpeakerIcon）
    speakingId: string | null;
    setSpeakingId: (id: string | null) => void;
    apiKey: string;
    cachedKeys: Set<string>;
    setCachedKeys: React.Dispatch<React.SetStateAction<Set<string>>>;
    getCategoryClass: (cat: string) => string;
    getCategoryLabel: (cat: string) => string;
}

const GRADE_STYLE: Record<ReviewGrade, { emoji: string; style: string }> = {
    forgot: { emoji: '😵', style: 'border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/30' },
    fuzzy: { emoji: '🤔', style: 'border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-900/30' },
    known: { emoji: '✅', style: 'border-green-200 dark:border-green-800 bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400 hover:bg-green-100 dark:hover:bg-green-900/30' },
};
const TRIAGE_GRADES: [ReviewGrade, string][] = [['forgot', '不认识'], ['known', '认识']];
const REPEAT_GRADES: [ReviewGrade, string][] = [['forgot', '还没记住'], ['known', '记住了']];
const PRACTICE_GRADES: [ReviewGrade, string][] = [['forgot', '没想起来'], ['fuzzy', '有点模糊'], ['known', '想起来了']];

// 复习卡片：先出题，点「看答案」后才出现评分按钮。答案翻开后不能再盖回去，评分时一定已经看过答案。
function ReviewCard({
    item, repeat, onGrade, onEdit,
    speakingId, setSpeakingId, apiKey, cachedKeys, setCachedKeys,
    getCategoryClass, getCategoryLabel,
}: ReviewCardProps) {
    const [revealed, setRevealed] = useState(false);
    const [grading, setGrading] = useState(false);
    const gradingRef = useRef(false);
    const faceRef = useRef<HTMLDivElement>(null);
    // 换题或翻开答案后按钮就在手指下面换了内容：双击的第二下不能算作翻开或评分。
    const changedAt = useRef(Date.now());

    // 按钮随题目更换，焦点放到卡片上，键盘和读屏用户能接着往下读。
    useEffect(() => { faceRef.current?.focus({ preventScroll: true }); }, [revealed]);
    // 离开这道题就停下朗读：忘了的题马上会再问一遍，继续读等于报答案。
    useEffect(() => () => { stopSpeaking(); setSpeakingId(null); }, [setSpeakingId]);

    const word = item.kind === 'sentence' ? null : item.word;
    const sentence = item.kind === 'sentence' ? item.sentence : null;
    const { language } = item.kind === 'sentence' ? item.sentence : item.word;
    const text = sentence?.sentence || word?.word || '';
    const langName = LANGUAGE_CONFIG[language].name;
    const langPill = language === 'en'
        ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/20 dark:text-blue-400'
        : 'bg-green-50 text-green-600 dark:bg-green-900/20 dark:text-green-400';

    const targets = useMemo(() => word ? findTargets(word.example, word.word, word.language) : [], [word]);
    // 复习途中例句可能被改成不含这个词，此时按看词想意思来问
    const kind = item.kind === 'cloze' && targets.length === 0 ? 'recall' : item.kind;
    // 没有例句翻译时用释义提示。德语名词的释义以「der Bahnhof; 」开头，这类带着答案的段落要去掉。
    const hint = word && (word.exampleCn || word.meaning.split(/[;；]/).map((part) => part.trim()).filter((part) => part && !(word.language === 'de' && /^(der|die|das)[ /]/.test(part)) && findTargets(part, word.word, word.language).length === 0).join('；'));
    const prompt = {
        triage: '还认识这个词吗？',
        recall: '这个词是什么意思？',
        cloze: '空格里是哪个词？',
        sentence: `用${langName}怎么说？`,
    }[kind];

    // 例句中的目标词逐处替换：题面挖空，答案高亮
    const example = useMemo(() => {
        if (!word) return null;
        const nodes: React.ReactNode[] = [];
        let cursor = 0;
        targets.forEach((target, index) => {
            nodes.push(<Fragment key={`t${index}`}>{word.example.slice(cursor, target.start)}</Fragment>);
            nodes.push(revealed
                ? <mark key={`m${index}`} className="bg-transparent text-amber-600 dark:text-amber-400 font-semibold">{word.example.slice(target.start, target.end)}</mark>
                : <span key={`m${index}`} aria-label="空格" role="img" className="mx-1 px-3 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400 font-semibold tracking-widest">____</span>);
            cursor = target.end;
        });
        nodes.push(<Fragment key="end">{word.example.slice(cursor)}</Fragment>);
        return nodes;
    }, [word, targets, revealed]);

    const speakId = `review-${item.key}`;
    const speaking = speakingId === speakId;
    const cached = cachedKeys.has(generateCacheKey(language, text));
    const speakLabel = sentence ? '朗读整句' : '朗读单词';
    const speaker = (
        <button
            type="button"
            className={`shrink-0 p-2 rounded-full active:scale-90 transition-all ${speaking
                ? 'text-blue-600 bg-blue-50 dark:bg-blue-900/30 animate-pulse-ring'
                : cached
                    ? 'text-blue-400/80 dark:text-blue-400/60 hover:bg-slate-100 dark:hover:bg-slate-700'
                    : 'text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700'
                }`}
            onClick={() => void speakWord(text, language, setSpeakingId, speakId, apiKey, (key) => setCachedKeys((previous) => new Set(previous).add(key)))}
            aria-label={speakLabel}
            title={speakLabel}
        >
            <Icons.Speaker playing={speaking} cached={cached} />
        </button>
    );

    const reveal = () => {
        if (Date.now() - changedAt.current < GRADE_GUARD) return;
        changedAt.current = Date.now();
        setRevealed(true);
    };
    const grade = async (value: ReviewGrade) => {
        if (gradingRef.current || Date.now() - changedAt.current < GRADE_GUARD) return;
        gradingRef.current = true;
        setGrading(true);
        try { await onGrade(value); }
        finally { gradingRef.current = false; setGrading(false); }
    };
    const grades = repeat ? REPEAT_GRADES : kind === 'triage' ? TRIAGE_GRADES : PRACTICE_GRADES;

    return (
        <div className="flex-1 flex flex-col">
            <div
                ref={faceRef}
                tabIndex={-1}
                className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm px-5 py-6 flex flex-col gap-4 min-h-[15rem] outline-none"
            >
                <div className="flex items-center gap-2 flex-wrap text-sm text-slate-500 dark:text-slate-400">
                    <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${langPill}`}>{LANGUAGE_CONFIG[language].label}</span>
                    <span>{prompt}</span>
                    {/* 编辑框里就是答案，翻开之后才出现 */}
                    {revealed && (
                        <button
                            type="button"
                            className="ml-auto -my-1.5 -mr-2 p-2 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/20 active:scale-90 transition-all focus-visible:ring-2 focus-visible:ring-blue-400"
                            onClick={() => onEdit(item)}
                            aria-label={sentence ? '编辑句子' : '编辑单词'}
                            title={sentence ? '编辑句子' : '编辑单词'}
                        >
                            <Icons.Edit />
                        </button>
                    )}
                </div>

                {!revealed && (kind === 'triage' || kind === 'recall') && word && (
                    <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center">
                        <div lang={language} className="max-w-full text-3xl font-bold text-slate-800 dark:text-slate-100 hyphens-auto wrap-anywhere">{word.word}</div>
                        {speaker}
                        <div className="text-xs text-slate-400 dark:text-slate-500">先想出意思，再看答案</div>
                    </div>
                )}
                {/* 填空和整句的题面不放发音键，读出来就是答案 */}
                {!revealed && kind === 'cloze' && word && (
                    <div className="flex-1 flex flex-col justify-center gap-4">
                        <div lang={language} className="text-xl leading-relaxed text-slate-800 dark:text-slate-100 wrap-anywhere">{example}</div>
                        <div className="text-sm text-slate-500 dark:text-slate-400 break-words">{hint}</div>
                    </div>
                )}
                {!revealed && sentence && (
                    <div className="flex-1 flex flex-col justify-center gap-4">
                        <div className="text-xl leading-relaxed font-medium text-slate-800 dark:text-slate-100 break-words">{sentence.sentence_cn}</div>
                        <div className="text-xs text-slate-400 dark:text-slate-500">先说出或写下整句，再看答案</div>
                    </div>
                )}

                {revealed && word && (
                    <>
                        <div className="flex items-center gap-2 flex-wrap">
                            <span lang={language} className="min-w-0 text-2xl font-bold text-slate-800 dark:text-slate-100 hyphens-auto wrap-anywhere">{word.word}</span>
                            {speaker}
                            {word.category && (
                                <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${getCategoryClass(word.category)}`}>{getCategoryLabel(word.category)}</span>
                            )}
                        </div>
                        <div className="text-lg font-medium text-slate-700 dark:text-slate-200 break-words">{word.meaning}</div>
                        {word.example && (
                            <div className="p-3 bg-slate-50 dark:bg-slate-900/50 rounded-lg border border-slate-100 dark:border-slate-800">
                                <div lang={language} className="text-sm text-slate-700 dark:text-slate-300 mb-1 leading-relaxed wrap-anywhere">{example}</div>
                                {word.exampleCn && <div className="text-xs text-slate-500 dark:text-slate-400 break-words">{word.exampleCn}</div>}
                            </div>
                        )}
                        {word.etymology && (
                            <div className="text-xs text-slate-600 dark:text-slate-300 bg-amber-50/50 dark:bg-amber-900/10 border border-amber-200/50 dark:border-amber-800/30 rounded-lg px-3 py-2 leading-relaxed break-words">
                                <span className="text-amber-600 dark:text-amber-500 mr-1">📖</span>{word.etymology}
                            </div>
                        )}
                    </>
                )}
                {revealed && sentence && (
                    <>
                        <div className="flex items-start gap-2">
                            <div lang={language} className="flex-1 min-w-0 text-xl leading-relaxed font-semibold text-slate-800 dark:text-slate-100 wrap-anywhere">{sentence.sentence}</div>
                            {speaker}
                        </div>
                        <div className="text-sm text-slate-500 dark:text-slate-400 break-words">{sentence.sentence_cn}</div>
                        {!!sentence.keywords?.length && (
                            <ul className="p-3 space-y-1 text-sm bg-slate-50 dark:bg-slate-900/50 rounded-lg border border-slate-100 dark:border-slate-800">
                                {sentence.keywords.map((keyword, index) => (
                                    <li key={index} className="break-words text-slate-600 dark:text-slate-300">
                                        <span lang={language} className="font-medium text-slate-800 dark:text-slate-100 mr-2">{keyword.word}</span>{keyword.meaning}
                                    </li>
                                ))}
                            </ul>
                        )}
                        {!repeat && <div className="text-xs text-slate-400 dark:text-slate-500">意思对、个别词不同，选「有点模糊」</div>}
                    </>
                )}
            </div>

            {/* 按钮固定在屏幕底部，长答案也不用滚动找 */}
            <div className="mt-auto sticky bottom-0 pt-4 pb-[calc(1rem+env(safe-area-inset-bottom))] bg-slate-50 dark:bg-slate-950">
                {!revealed ? (
                    <button
                        type="button"
                        className="w-full py-4 rounded-xl bg-slate-800 text-white hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 font-medium active:scale-[0.98] transition-all"
                        onClick={reveal}
                    >
                        看答案
                    </button>
                ) : (
                    <div className={`grid gap-2 ${grades.length === 3 ? 'grid-cols-3' : 'grid-cols-2'}`}>
                        {grades.map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                className={`flex flex-col items-center gap-1 py-3 rounded-xl border active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed ${GRADE_STYLE[value].style}`}
                                onClick={() => void grade(value)}
                                disabled={grading}
                            >
                                <span aria-hidden className="text-2xl leading-none">{GRADE_STYLE[value].emoji}</span>
                                <span className="text-sm font-medium">{label}</span>
                            </button>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}

export default memo(ReviewCard);
