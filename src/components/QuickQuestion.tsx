import { useCallback, useEffect, useRef, useState, memo } from 'react';
import type { ReviewGrade } from '../types';
import ReviewCard from './ReviewCard';
import WordGrid from './WordGrid';
import type { SpeechProps } from './SpeakButton';
import type { ReviewItem } from '../services/dailyPlan';
import type { HomeQuestion, ReviewAnswer, ReviewToday } from '../hooks/useReview';

interface QuickQuestionProps extends SpeechProps {
    home: HomeQuestion | null;
    today: ReviewToday;
    /** 查词、添加时收起，但不拆掉：写了一半的答案还在。 */
    visible: boolean;
    /** 刚存完词句。 */
    justSaved: boolean;
    /** 一道题，或一屏旧词。 */
    gradeGroup: (answers: ReviewAnswer[]) => Promise<boolean>;
    onProgress: (revealed: boolean) => void;
    onSkip: () => void;
    onQuiet: () => void;
    onEdit: (item: ReviewItem) => void;
    onReject: (sentenceId: string) => void;
    getCategoryClass: (cat: string) => string;
    getCategoryLabel: (cat: string) => string;
}

// 首页和存完词之后的那一题：不用点进复习，答完接着出下一题，随时可以停。
function QuickQuestion({ home, today, visible, justSaved, gradeGroup, onProgress, onSkip, onQuiet, onEdit, onReject, getCategoryClass, getCategoryLabel, ...speech }: QuickQuestionProps) {
    const [answered, setAnswered] = useState(0);
    // 只有自己刚答完的那一下，焦点和画面才跟到下一题；题目因为别的原因换掉时不动
    const acted = useRef(false);
    const question = home?.question;
    const questionId = question?.id;
    useEffect(() => { acted.current = false; }, [questionId]);
    useEffect(() => { if (!visible) setAnswered(0); }, [visible]);
    const handleGrades = useCallback(async (answers: ReviewAnswer[]) => {
        acted.current = true;
        const saved = await gradeGroup(answers);
        if (saved) setAnswered((count) => count + answers.length); else acted.current = false;
        return saved;
    }, [gradeGroup]);
    const handleGrade = useCallback(async (grade: ReviewGrade) => questionId ? handleGrades([{ questionId, grade }]) : false, [questionId, handleGrades]);

    if (!home || !question) {
        // 只在刚做完时说一声，之后再来首页就不占地方
        return answered > 0 && today.done && visible
            ? <div role="status" className="mb-6 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-4 py-5 text-center text-sm text-slate-600 dark:text-slate-300 shadow-sm">🎉 今天的做完了，一共答了 {today.reviewed} 个</div>
            : null;
    }
    const grid = home.group.length > 1;
    const link = 'px-2 py-2 -my-1 rounded-lg text-slate-500 hover:text-slate-700 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-800 transition-all';
    return (
        <section aria-label="顺手练一题" className="mb-6" hidden={!visible}>
            <div className="flex items-center gap-1 mb-2 pl-1 text-sm">
                <h2 className="mr-auto font-medium text-slate-600 dark:text-slate-300">
                    {justSaved ? `存好了，${grid ? '顺手过几个词' : '顺手练一题'}` : today.reviewed > 0 ? `今天已练 ${today.reviewed} 题` : grid ? '顺手过几个词' : '顺手练一题'}
                </h2>
                {today.remaining > home.group.length && !home.revealed && <button type="button" className={link} onClick={onSkip}>{grid ? '换一组' : '换一题'}</button>}
                <button type="button" className={link} onClick={onQuiet}>今天不练了</button>
            </div>
            {grid ? <WordGrid
                key={`${home.day}:${question.id}`}
                questions={home.group}
                inline
                takeFocus={acted.current}
                onProgress={onProgress}
                onGrade={handleGrades}
                {...speech}
            /> : <ReviewCard
                key={`${home.day}:${question.id}`}
                item={question.item}
                repeat={question.attempt > 1}
                inline
                takeFocus={acted.current}
                seen={home.revealed}
                onProgress={onProgress}
                onGrade={handleGrade}
                onEdit={onEdit}
                onReject={onReject}
                getCategoryClass={getCategoryClass}
                getCategoryLabel={getCategoryLabel}
                {...speech}
            />}
        </section>
    );
}

export default memo(QuickQuestion);
