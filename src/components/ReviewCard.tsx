import { useState, useMemo, useRef, useEffect, memo, Fragment } from 'react';
import type { ReviewGrade, Word } from '../types';
import { Icons } from './Icons';
import { GRADE_GUARD, LANGUAGE_CONFIG } from '../constants';
import { speakWord, stopSpeaking } from '../services/tts';
import { generateCacheKey } from '../services/audioCache';
import { findTargets, locateParts, type Span } from '../services/cloze';
import type { ReviewItem } from '../services/dailyPlan';

interface ReviewCardProps {
    item: ReviewItem;
    /** 当次末尾的重复：只问记住没有，不影响长期排期。 */
    repeat: boolean;
    onGrade: (grade: ReviewGrade) => Promise<boolean>;
    onEdit: (item: ReviewItem) => void;
    /** 用户说这句新句子不对。 */
    onReject: (sentenceId: string) => void;
    /** 放在首页里：排得紧一些，按钮在卡片里面，出现时不抢焦点。 */
    inline?: boolean;
    /** 首页上接着问的下一题：刚点的按钮已经不在了，焦点放到新题上。 */
    takeFocus?: boolean;
    /** 切走再回来时答案已经翻开过，不能再当没看过。 */
    seen?: boolean;
    /** 开始写（false）或翻开了答案（true）。 */
    onProgress?: (revealed: boolean) => void;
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

/** 释义里不带答案的部分。德语名词的释义以「der Bahnhof; 」开头，这类带着答案的段落要去掉。 */
function meaningParts(word: Word): string[] {
    return word.meaning.split(/[;；]/).map((part) => part.trim())
        .filter((part) => part && !(word.language === 'de' && /^(der|die|das)[ /]/.test(part)) && findTargets(part, word.word, word.language).length === 0);
}
/** 写下来的和答案一样吗：不计大小写、标点和空格，ae/ss 这类键盘写法也算对。 */
const plain = (text: string) => text.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// 复习卡片：先出题，点「看答案」后才出现评分按钮。答案翻开后不能再盖回去，评分时一定已经看过答案。
function ReviewCard({
    item, repeat, onGrade, onEdit, onReject, inline = false, takeFocus = !inline, seen = false, onProgress,
    speakingId, setSpeakingId, apiKey, cachedKeys, setCachedKeys,
    getCategoryClass, getCategoryLabel,
}: ReviewCardProps) {
    const [revealed, setRevealed] = useState(seen);
    const [grading, setGrading] = useState(false);
    const [typed, setTyped] = useState('');
    const [rejected, setRejected] = useState(false);
    const gradingRef = useRef(false);
    const cardRef = useRef<HTMLDivElement>(null);
    const faceRef = useRef<HTMLDivElement>(null);
    // 换题或翻开答案后按钮就在手指下面换了内容：双击的第二下不能算作翻开或评分。
    const changedAt = useRef(Date.now());

    // 按钮随题目更换，焦点放到卡片上，键盘和读屏用户能接着往下读。
    const wantsFocus = useRef(takeFocus);
    useEffect(() => {
        if (wantsFocus.current) {
            faceRef.current?.focus({ preventScroll: true });
            // 手机上卡片常有一截在屏幕外：翻开后答案不能被按钮挡住，换成短的一题后也不能停在卡片下面
            if (inline) cardRef.current?.scrollIntoView?.({ block: 'nearest', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        }
        wantsFocus.current = true;
    }, [revealed, inline]);
    // 离开这道题就停下朗读：忘了的题马上会再问一遍，继续读等于报答案。首页上在读别处的词时不打断。
    // 用浏览器自带的声音时 speakingId 马上就空了，所以从点下喇叭记起，直到别处开始读。
    const readingHere = useRef(!inline);
    if (inline && speakingId) readingHere.current = speakingId.startsWith(`review-${item.key}`);
    useEffect(() => () => { if (readingHere.current) { stopSpeaking(); setSpeakingId(null); } }, [setSpeakingId]);

    const word = item.kind === 'sentence' ? null : item.word;
    const sentence = item.kind === 'sentence' ? item.sentence : null;
    const fresh = 'fresh' in item ? item.fresh : null;
    const others = 'fresh' in item ? item.others : [];
    const { language } = item.kind === 'sentence' ? item.sentence : item.word;
    const langName = LANGUAGE_CONFIG[language].name;
    const langPill = language === 'en'
        ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/20 dark:text-blue-400'
        : 'bg-green-50 text-green-600 dark:bg-green-900/20 dark:text-green-400';

    const targets = useMemo(() => word ? findTargets(word.example, word.word, word.language) : [], [word]);
    // 复习途中例句可能被改成不含这个词，此时按看词想意思来问
    const kind = item.kind === 'cloze' && targets.length === 0 ? 'recall' : item.kind;
    // 没有例句翻译时用释义提示
    const hint = word && (word.exampleCn || meaningParts(word).join('；'));
    const prompt = {
        triage: '还认识这个词吗？',
        recall: '这个词是什么意思？',
        cloze: '空格里是哪个词？',
        sentence: `用${langName}怎么说？`,
        gap: '空格里是哪个词？',
        say: `用${langName}怎么说？`,
    }[kind];

    // 句子中的目标词逐处替换：题面挖空，答案高亮
    const mark = (text: string, spans: Span[]) => {
        const nodes: React.ReactNode[] = [];
        let cursor = 0;
        spans.forEach((span, index) => {
            nodes.push(<Fragment key={`t${index}`}>{text.slice(cursor, span.start)}</Fragment>);
            nodes.push(revealed
                ? <mark key={`m${index}`} className="bg-transparent text-amber-600 dark:text-amber-400 font-semibold">{text.slice(span.start, span.end)}</mark>
                : <span key={`m${index}`} aria-label="空格" role="img" className="mx-1 px-3 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400 font-semibold tracking-widest">____</span>);
            cursor = span.end;
        });
        nodes.push(<Fragment key="end">{text.slice(cursor)}</Fragment>);
        return nodes;
    };
    const example = word && mark(word.example, targets);
    const freshTargets = useMemo(() => fresh ? locateParts(fresh.sentence, fresh.target, word?.word) : [], [fresh, word]);
    // 中文里对应这个词的部分标出来，一看就知道问的是哪个词
    const freshCn = () => {
        if (!fresh) return null;
        const at = fresh.targetCn ? fresh.sentenceCn.indexOf(fresh.targetCn) : -1;
        if (at < 0) return fresh.sentenceCn;
        return <>{fresh.sentenceCn.slice(0, at)}<span className="underline decoration-2 decoration-amber-400 dark:decoration-amber-500 underline-offset-4">{fresh.targetCn}</span>{fresh.sentenceCn.slice(at + fresh.targetCn.length)}</>;
    };

    const speaker = (text: string, label: string, id = `review-${item.key}`) => {
        const speaking = speakingId === id;
        const cached = cachedKeys.has(generateCacheKey(language, text));
        return (
            <button
                type="button"
                className={`shrink-0 p-2 rounded-full active:scale-90 transition-all ${speaking
                    ? 'text-blue-600 bg-blue-50 dark:bg-blue-900/30 animate-pulse-ring'
                    : cached
                        ? 'text-blue-400/80 dark:text-blue-400/60 hover:bg-slate-100 dark:hover:bg-slate-700'
                        : 'text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700'
                    }`}
                onClick={() => { readingHere.current = true; void speakWord(text, language, setSpeakingId, id, apiKey, (key) => setCachedKeys((previous) => new Set(previous).add(key))); }}
                aria-label={label}
                title={label}
            >
                <Icons.Speaker playing={speaking} cached={cached} />
            </button>
        );
    };

    // 要写出来的题：写不写都行，写了翻开后可以对照
    const answer = kind === 'cloze' && word ? word.example.slice(targets[0].start, targets[0].end)
        : fresh ? (kind === 'gap' ? fresh.target.join(' ') : fresh.sentence) : sentence?.sentence || '';
    const whole = kind === 'sentence' || kind === 'say';
    const draftProps = {
        value: typed,
        onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { setTyped(event.target.value); onProgress?.(false); },
        // 输入法选词时的回车不算。Safari 先结束选词再发回车，只能从 229 看出来
        onKeyDown: (event: React.KeyboardEvent) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); reveal(); } },
        lang: language,
        autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'off', spellCheck: false, enterKeyHint: 'done' as const,
        'aria-label': whole ? '写下整句（可以不写）' : '写下这个词（可以不写）',
        placeholder: '想好就行，也可以写在这里',
        className: 'w-full px-4 py-3 text-base rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-400',
    };
    const draft = whole ? <textarea rows={2} {...draftProps} className={`${draftProps.className} resize-none field-sizing-content min-h-[4.75rem]`} /> : <input type="text" {...draftProps} />;
    const written = typed.trim() && (
        <div className="text-sm text-slate-500 dark:text-slate-400 wrap-anywhere">
            你写的：<span lang={language} className="text-slate-700 dark:text-slate-200">{typed.trim()}</span>
            {plain(typed) === plain(answer) && <span className="ml-2 text-green-600 dark:text-green-400">✓ 写对了</span>}
        </div>
    );

    const reveal = () => {
        if (Date.now() - changedAt.current < GRADE_GUARD) return;
        changedAt.current = Date.now();
        setRevealed(true);
        onProgress?.(true);
    };
    const reject = (id: string) => {
        setRejected(true);
        onReject(id);
        // 正在读的就是这一句；按钮随句子一起消失，焦点回到卡片
        stopSpeaking(); setSpeakingId(null);
        faceRef.current?.focus({ preventScroll: true });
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
        <div ref={cardRef} className={inline ? 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm scroll-mt-24 scroll-mb-4' : 'flex-1 flex flex-col'}>
            <div
                ref={faceRef}
                tabIndex={-1}
                className={`flex flex-col outline-none ${inline ? 'px-4 pt-4 gap-3' : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm px-5 py-6 gap-4 min-h-[15rem]'}`}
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
                    <div className={`flex-1 flex items-center justify-center text-center ${inline ? 'flex-wrap gap-x-2 gap-y-1' : 'flex-col gap-3'}`}>
                        <div lang={language} className={`max-w-full font-bold text-slate-800 dark:text-slate-100 hyphens-auto wrap-anywhere ${inline ? 'text-2xl' : 'text-3xl'}`}>{word.word}</div>
                        {speaker(word.word, '朗读单词')}
                        <div className={`text-xs text-slate-400 dark:text-slate-500 ${inline ? 'w-full' : ''}`}>先想出意思，再看答案</div>
                    </div>
                )}
                {/* 填空和整句的题面不放发音键，读出来就是答案 */}
                {!revealed && kind === 'cloze' && word && (
                    <div className="flex-1 flex flex-col justify-center gap-4">
                        <div lang={language} className="text-xl leading-relaxed text-slate-800 dark:text-slate-100 wrap-anywhere">{example}</div>
                        <div className="text-sm text-slate-500 dark:text-slate-400 break-words">{hint}</div>
                        {draft}
                    </div>
                )}
                {!revealed && kind === 'gap' && fresh && (
                    <div className="flex-1 flex flex-col justify-center gap-4">
                        <div lang={language} className="text-xl leading-relaxed text-slate-800 dark:text-slate-100 wrap-anywhere">{mark(fresh.sentence, freshTargets)}</div>
                        <div className="text-sm text-slate-500 dark:text-slate-400 break-words">{freshCn()}</div>
                        {draft}
                    </div>
                )}
                {!revealed && kind === 'say' && fresh && (
                    <div className="flex-1 flex flex-col justify-center gap-4">
                        <div className="text-xl leading-relaxed font-medium text-slate-800 dark:text-slate-100 break-words">{freshCn()}</div>
                        {others.length > 0 && <div className="text-sm text-slate-500 dark:text-slate-400 wrap-anywhere">可以用上：{others.map((other, index) => <Fragment key={other.id}>{index > 0 && '、'}<span lang={language}>{other.word}</span></Fragment>)}</div>}
                        {draft}
                    </div>
                )}
                {!revealed && sentence && (
                    <div className="flex-1 flex flex-col justify-center gap-4">
                        <div className="text-xl leading-relaxed font-medium text-slate-800 dark:text-slate-100 break-words">{sentence.sentence_cn}</div>
                        {draft}
                    </div>
                )}

                {revealed && word && (
                    <>
                        <div className="flex items-center gap-2 flex-wrap">
                            <span lang={language} className="min-w-0 text-2xl font-bold text-slate-800 dark:text-slate-100 hyphens-auto wrap-anywhere">{word.word}</span>
                            {speaker(word.word, '朗读单词')}
                            {word.category && (
                                <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${getCategoryClass(word.category)}`}>{getCategoryLabel(word.category)}</span>
                            )}
                        </div>
                        <div className="text-lg font-medium text-slate-700 dark:text-slate-200 break-words">{word.meaning}</div>
                        {written}
                        {fresh && !rejected && (
                            <div className="p-3 bg-slate-50 dark:bg-slate-900/50 rounded-lg border border-slate-100 dark:border-slate-800">
                                <div className="flex items-start gap-1">
                                    <div lang={language} className="flex-1 min-w-0 text-lg text-slate-800 dark:text-slate-100 leading-relaxed wrap-anywhere">{mark(fresh.sentence, freshTargets)}</div>
                                    {speaker(fresh.sentence, '朗读整句', `review-${item.key}-sentence`)}
                                </div>
                                <div className="text-sm text-slate-500 dark:text-slate-400 break-words">{fresh.sentenceCn}</div>
                                {others.length > 0 && (
                                    <div className="mt-2 text-xs text-slate-500 dark:text-slate-400 wrap-anywhere">
                                        也是你存过的：{others.map((other, index) => <Fragment key={other.id}>{index > 0 && '、'}<span lang={language} className="font-medium text-slate-700 dark:text-slate-200">{other.word}</span> {meaningParts(other)[0]}</Fragment>)}
                                    </div>
                                )}
                                <button
                                    type="button"
                                    className="mt-1 -mb-2 -ml-2 px-2 min-h-11 text-xs rounded-lg text-slate-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-all"
                                    onClick={() => reject(fresh.id)}
                                >
                                    这句不对，别再出现
                                </button>
                            </div>
                        )}
                        {rejected && <div role="status" className="text-xs text-slate-500 dark:text-slate-400">这句以后不会再出现。这个词照常打分。</div>}
                        {word.example && (!fresh || rejected) && (
                            <div className="p-3 bg-slate-50 dark:bg-slate-900/50 rounded-lg border border-slate-100 dark:border-slate-800">
                                <div lang={language} className="text-sm text-slate-700 dark:text-slate-300 mb-1 leading-relaxed wrap-anywhere">{example}</div>
                                {word.exampleCn && <div className="text-xs text-slate-500 dark:text-slate-400 break-words">{word.exampleCn}</div>}
                            </div>
                        )}
                        {kind === 'say' && !repeat && !rejected && <div className="text-xs text-slate-500 dark:text-slate-400">只看「{word.word}」用对没有，其他说法不同没关系</div>}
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
                            {speaker(sentence.sentence, '朗读整句')}
                        </div>
                        <div className="text-sm text-slate-500 dark:text-slate-400 break-words">{sentence.sentence_cn}</div>
                        {written}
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
            <div className={`sticky bottom-0 ${inline ? 'p-4 rounded-b-2xl bg-white dark:bg-slate-800' : 'mt-auto pt-4 pb-[calc(1rem+env(safe-area-inset-bottom))] bg-slate-50 dark:bg-slate-950'}`}>
                {!revealed ? (
                    <button
                        type="button"
                        className={`w-full rounded-xl bg-slate-800 text-white hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 font-medium active:scale-[0.98] transition-all ${inline ? 'py-3' : 'py-4'}`}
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
