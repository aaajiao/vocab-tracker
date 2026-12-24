import { useCallback, memo } from 'react';
import type { ReviewGrade } from '../types';
import ReviewCard from './ReviewCard';
import type { ReviewItem } from '../services/dailyPlan';
import type { ReviewQuestion, ReviewSessionData, ReviewToday } from '../hooks/useReview';

// props 接口就近定义：形状来自 useReview（避免 types.ts 反向依赖 hooks）
interface ReviewSessionProps {
    loading: boolean;
    totalTracked: number;
    today: ReviewToday;
    session: ReviewSessionData | null;
    currentQuestion: ReviewQuestion | null;
    startSession: () => void;
    startExtraSession: () => void;
    endSession: () => void;
    gradeQuestion: (questionId: string, grade: ReviewGrade) => Promise<boolean>;
    onEdit: (item: ReviewItem) => void;
    onReject: (sentenceId: string) => void;
    // TTS 三件套
    speakingId: string | null;
    setSpeakingId: (id: string | null) => void;
    apiKey: string;
    cachedKeys: Set<string>;
    setCachedKeys: React.Dispatch<React.SetStateAction<Set<string>>>;
    getCategoryClass: (cat: string) => string;
    getCategoryLabel: (cat: string) => string;
}

/** 开始页的一句话：摸底期分开说练习和旧词，平时只说题数。 */
function describeToday({ mode, practice, triage, repeats, remaining, minutes, reviewed }: ReviewToday): string {
    if (reviewed > 0 || repeats > 0) return `还剩 ${remaining} 题，约 ${minutes} 分钟`;
    if (mode === 'steady') return `${remaining} 题，约 ${minutes} 分钟`;
    const parts = [practice > 0 && `练 ${practice} 题`, triage > 0 && `过一遍 ${triage} 个旧词`].filter(Boolean);
    return `${parts.join('，再')}，约 ${minutes} 分钟`;
}

// 复习主视图：开始 · 进行中 · 做完了 · 没有要练的
function ReviewSession({
    loading, totalTracked, today, session, currentQuestion,
    startSession, startExtraSession, endSession, gradeQuestion, onEdit, onReject,
    speakingId, setSpeakingId, apiKey, cachedKeys, setCachedKeys,
    getCategoryClass, getCategoryLabel,
}: ReviewSessionProps) {
    const questionId = currentQuestion?.id;
    const handleGrade = useCallback(async (grade: ReviewGrade) => questionId ? gradeQuestion(questionId, grade) : false, [questionId, gradeQuestion]);

    // ---- 进行中 ----
    if (session && currentQuestion) {
        // 进度只数第一次出的题，忘了要再来的不会让总数越做越多
        const total = session.questions.filter((entry) => entry.attempt === 1).length;
        const repeating = currentQuestion.attempt > 1;
        const position = session.questions.slice(0, session.index).filter((entry) => entry.attempt === 1).length + 1;
        const progress = repeating ? 100 : ((position - 1) / total) * 100;
        return (
            <div className="flex-1 flex flex-col">
                <div className="flex items-center justify-between mb-3 gap-2">
                    <button
                        type="button"
                        className="text-sm text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 px-2.5 py-2 -ml-2.5 rounded-lg transition-all"
                        onClick={endSession}
                    >
                        ✕ 退出
                    </button>
                    <div className="text-sm font-medium text-slate-500 dark:text-slate-400">
                        {repeating ? `再看一遍，还剩 ${session.questions.length - session.index} 个` : `${position} / ${total}`}
                    </div>
                </div>
                <div className="h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full mb-4 overflow-hidden">
                    <div className="h-full bg-amber-500 dark:bg-amber-400 rounded-full transition-all duration-300" style={{ width: `${progress}%` }} />
                </div>
                <ReviewCard
                    key={`${session.id}:${currentQuestion.id}`}
                    item={currentQuestion.item}
                    repeat={repeating}
                    onGrade={handleGrade}
                    onEdit={onEdit}
                    onReject={onReject}
                    speakingId={speakingId}
                    setSpeakingId={setSpeakingId}
                    apiKey={apiKey}
                    cachedKeys={cachedKeys}
                    setCachedKeys={setCachedKeys}
                    getCategoryClass={getCategoryClass}
                    getCategoryLabel={getCategoryLabel}
                />
            </div>
        );
    }

    // 首次加载（通常瞬时）：轻量骨架
    if (loading && totalTracked === 0) {
        return <div className="h-52 bg-gradient-to-r from-slate-100 via-slate-50 to-slate-100 dark:from-slate-800 dark:via-slate-700 dark:to-slate-800 animate-pulse rounded-2xl" />;
    }

    const extraButton = (label: string) => today.canPractiseMore && (
        <button
            type="button"
            className="mt-6 px-5 py-2.5 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 rounded-xl font-medium hover:bg-slate-50 dark:hover:bg-slate-800 active:scale-95 transition-all"
            onClick={startExtraSession}
        >
            {label}
        </button>
    );
    const title = 'text-lg font-semibold text-slate-800 dark:text-slate-100 mb-1';
    const note = 'text-sm text-slate-500 dark:text-slate-400';

    // ---- 做完了：刚结束和之后再来看，是同一页 ----
    if (today.done) {
        return (
            <div className="text-center py-10">
                <div className="text-6xl mb-4">🎉</div>
                <div className={title}>今天的做完了</div>
                {today.reviewed > 0 && <div className={note}>
                    今天答了 {today.reviewed} 个{today.mode === 'triage' && today.knownAlready > 0 && `，其中 ${today.knownAlready} 个旧词本来就会`}
                </div>}
                {extraButton('再来一份')}
            </div>
        );
    }

    // ---- 没有要练的 ----
    if (today.remaining === 0) {
        return (
            <div className="text-center py-10">
                <div className="text-6xl mb-4">🌱</div>
                <div className={title}>今天没有要练的</div>
                <div className={note}>{totalTracked === 0 ? '今天存下的单词和句子，明天会出现在这里' : '到了该复习的那天，它们会出现在这里'}</div>
                {extraButton('提前练几题')}
            </div>
        );
    }

    // ---- 开始 / 继续 ----
    const started = today.reviewed > 0 || today.repeats > 0;
    return (
        <div className="text-center py-10">
            <div className="text-6xl mb-4">🗂️</div>
            <div className={title}>今天这一份</div>
            <div className={`${note} mb-6`}>{describeToday(today)}</div>
            <button
                type="button"
                className="px-8 py-3 bg-slate-800 text-white rounded-xl hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 active:scale-95 transition-all font-medium shadow-lg shadow-slate-900/10"
                onClick={startSession}
            >
                {started ? '继续' : '开始'}
            </button>
        </div>
    );
}

export default memo(ReviewSession);
