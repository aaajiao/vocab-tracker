import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import type { Word, SavedSentence, SentenceData, ExpansionPreviewItem, SentenceAnalysis, SentenceInput, SentenceKeyword, DetectResult, ReviewGrade } from './types';

// Components
import { Icons } from './components/Icons';
import VirtualEntryList from './components/VirtualEntryList';
import AuthForm from './components/AuthForm';
import SettingsPanel from './components/SettingsPanel';
import SettingsDialog from './components/SettingsDialog';
import EditDialog, { type EditTarget } from './components/EditDialog';
import UndoToast from './components/UndoToast';
import ToastContainer from './components/ToastContainer';
import SentenceCard from './components/SentenceCard';
import ReviewSession from './components/ReviewSession';
import QuickQuestion from './components/QuickQuestion';
import StorySection from './components/StorySection';
import PracticeHistoryPanel from './components/PracticeHistoryPanel';
import { PageSkeleton } from './components/Skeleton';

// Constants
import { DEBOUNCE_DELAY, AI_TYPING_DELAY, ANSWER_SYNC_QUIET, GRADE_GUARD, LOGOUT_FLUSH_MS, STORAGE_KEYS, TABS, CATEGORY_CONFIG, LANGUAGE_CONFIG, registerFromScene, sceneFromRegister, type TabId } from './constants';

// Services
import { getAIContent, detectAndAnalyze, hasChinese, isChinese, regenerateExample, generateCombinedSentence, generateVocabularyExpansion, sanitizeCategory } from './services/openai';
import { speakWord } from './services/tts';
import { generateCacheKey } from './services/audioCache';
import { classifyInput } from './services/inputHeuristic';
import { countEntries, findSentence, groupEntries, type SentenceLanguageFilter } from './services/entries';
import { wordFinder } from './services/sameText';
import { exportMarkdown } from './services/exportMarkdown';
import { supabase } from './supabaseClient';
import { getLegacyReviewBackup, discardLegacyReviewBackup } from './services/reviewCache';
import { sendHeldDeletes } from './services/materialQueue';
import { applyMaterialEdits, type MaterialEdit } from './services/materialEdit';
import { givesAway, type ReviewItem } from './services/dailyPlan';
import { discardFailedReviewEvents, getReviewEvents, retryFailedReviewEvents } from './services/reviewEventQueue';

// Hooks
import { useTheme } from './hooks/useTheme';
import { useAuth } from './hooks/useAuth';
import { useWords } from './hooks/useWords';
import { useSentences } from './hooks/useSentences';
import { useReview, type ReviewAnswer } from './hooks/useReview';
import { useStory } from './hooks/useStory';
import { useDebounce } from './hooks/useDebounce';
import { useToast } from './hooks/useToast';
import { useUndo } from './hooks/useUndo';
import { useNetworkStatus } from './hooks/useNetworkStatus';
import { useToday } from './hooks/useToday';

interface NewWord {
    word: string;
    meaning: string;
    language: 'en' | 'de';
    example: string;
    exampleCn: string;
    category: 'daily' | 'professional' | 'formal' | '';
    etymology?: string;
}

const emptyWord = (language: 'en' | 'de', word = ''): NewWord => ({ word, meaning: '', language, example: '', exampleCn: '', category: '', etymology: '' });

function App() {
    // Hooks
    const { theme, toggleTheme } = useTheme();
    const { user, loading: authLoading, unconfirmed, showPasswordUpdate, setShowPasswordUpdate, logout } = useAuth();
    const { toasts, showToast, dismissToast } = useToast();
    const { deletedItem, markDeleted, handleUndo, dismiss: dismissUndo, noteListed } = useUndo();

    // Network status
    const { isOnline, pendingCount, failedCount = 0, isSyncing: networkSyncing, syncNow, refreshPendingCount } = useNetworkStatus({
        userId: user?.id,
        enabled: !unconfirmed,
        onSyncComplete: ({ synced, merged, failed, deadLettered, refusedReviews }) => {
            if (synced > 0) {
                showToast('success', `已同步 ${synced} 项${merged ? `，其中 ${merged} 项云端已经有了，保留原来的内容` : ''}`);
                // Refresh data from server after sync
                refreshFromServer();
                refreshSentencesFromServer();
            }
            // 被拒绝的作答也要重新读一次，复习页才会显示怎么处理
            if (synced > 0 || refusedReviews > 0) refreshReviewFromServer();
            // 云端明确拒绝的不会再自动重试，要用户处理：词句在设置里，作答在复习页。其余是临时失败，稍后自动重试。
            if (deadLettered > 0) {
                showToast('error', `${deadLettered} 项没有同步成功，请到设置里处理${refusedReviews > 0 ? `；另有 ${refusedReviews} 条作答，请到「复习」里处理` : ''}`);
            } else if (refusedReviews > 0) {
                showToast('error', `${refusedReviews} 条作答没有同步成功，请到「复习」里处理`);
            } else if (failed > 0) {
                showToast('error', `${failed} 项同步失败`);
            }
        }
    });

    const {
        words, pendingWordIds, loading: wordsLoading, syncing,
        addWord, addWords, deleteWord, updateWordExample, restoreWord,
        refreshFromServer
    } = useWords({
        userId: user?.id,
        isOnline,
        showToast,
        onPendingChange: refreshPendingCount
    });

    const {
        savedSentences, pendingSentenceIds, loading: sentencesLoading, savingId,
        saveSentence, unsaveSentence, restoreSentence, findSaved,
        refreshFromServer: refreshSentencesFromServer
    } = useSentences({
        userId: user?.id,
        isOnline,
        showToast,
        onPendingChange: refreshPendingCount
    });

    useEffect(() => {
        if (deletedItem) noteListed(deletedItem, (deletedItem.type === 'word' ? words : savedSentences).some(({ id }) => id === deletedItem.id));
    }, [deletedItem, words, savedSentences, noteListed]);

    // 网页 AI 的 API Key：复习、朗读和录入都要用
    const [apiKey, setApiKey] = useState<string>(() => {
        const savedKey = localStorage.getItem(STORAGE_KEYS.API_KEY);
        const wasDeleted = localStorage.getItem(STORAGE_KEYS.API_KEY_DELETED);
        if (savedKey) return savedKey;
        if (wasDeleted) return '';
        return import.meta.env.VITE_OPENAI_API_KEY || '';
    });

    // 复习功能（SRS）：传入单词和收藏的句子，复习状态与它们对账
    const {
        loading: reviewLoading,
        totalTracked,
        today: reviewToday,
        session: reviewSession,
        currentGroup: reviewGroup,
        startSession, startExtraSession, endSession, gradeGroup, gradeWord, rejectSentence,
        states: reviewStates, day: reviewDay, timezone: reviewTimezone,
        home: homeQuestion, holdHome, skipHome, quietHome,
        refreshFromServer: refreshReviewFromServer, legacyPendingCount, failedEventCount,
    } = useReview({
        userId: user?.id,
        words,
        sentences: savedSentences,
        pendingWordIds,
        wordsLoading,
        isOnline,
        apiKey,
        onPendingChange: refreshPendingCount,
        onError: message => showToast('error', message)
    });
    const materialsReady = !wordsLoading && !reviewLoading;
    const storyView = useStory({ userId: user?.id, words, states: reviewStates, day: reviewDay, timezone: reviewTimezone, ready: materialsReady, apiKey, isOnline });

    // Local state
    const [activeTab, setActiveTab] = useState<TabId>('all');
    // 复习和故事有自己的内容，不列词句
    const listed = activeTab !== 'review' && activeTab !== 'story';
    const [searchQuery, setSearchQuery] = useState('');
    const debouncedSearchQuery = useDebounce(searchQuery, DEBOUNCE_DELAY);
    // 读故事时查一个存过的词：先列出搜到的，清空以后故事还在原处
    const lookingUp = activeTab === 'story' && searchQuery.trim() !== '' && debouncedSearchQuery.trim() !== '';
    // 「句子」这一页的语言过滤（本地状态，仅影响这一页的展示）
    const [savedLanguageFilter, setSavedLanguageFilter] = useState<SentenceLanguageFilter>('all');
    const [isAdding, setIsAdding] = useState(false);
    const [newWord, setNewWord] = useState<NewWord>(() => emptyWord('en'));
    // 输入模式：单词 or 句子。默认由 classifyInput 本地预判，权威值以 detectAndAnalyze 的 AI 结果为准
    const [inputMode, setInputMode] = useState<'word' | 'sentence'>('word');
    const [sentenceDraft, setSentenceDraft] = useState<SentenceAnalysis | null>(null);
    const [sentenceAiLoading, setSentenceAiLoading] = useState(false);
    // AI 改正后的写法（错字、德语名词大写等）。只对当时那份输入有效，文本一变就作废。
    // kept：用户选择保留自己输入的。每次得到新的改正都重新问，不沿用对上一份的选择
    const [correction, setCorrection] = useState<{ typed: string; fixed: string; kept: boolean } | null>(null);
    // 句子解析因离线 / AI 失败而不可得：仍允许手填翻译后离线保存
    const [sentenceNeedsConnection, setSentenceNeedsConnection] = useState(false);
    const [aiLoading, setAiLoading] = useState(false);
    const [speakingId, setSpeakingId] = useState<string | null>(null);
    const [cachedKeys, setCachedKeys] = useState<Set<string>>(() => new Set());
    const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
    const [showSettings, setShowSettings] = useState(false);
    const [editing, setEditing] = useState<EditTarget | null>(null);
    const [todayFilter, setTodayFilter] = useState(false);
    // 首页是用来查词的，不想看到题目可以在设置里一直关掉
    const [homeQuestionOff, setHomeQuestionOff] = useState(() => localStorage.getItem(STORAGE_KEYS.HOME_QUESTION_OFF) === 'true');
    const changeHomeQuestionOff = useCallback((off: boolean) => {
        setHomeQuestionOff(off);
        if (off) localStorage.setItem(STORAGE_KEYS.HOME_QUESTION_OFF, 'true'); else localStorage.removeItem(STORAGE_KEYS.HOME_QUESTION_OFF);
    }, []);
    const quietForToday = useCallback(() => { quietHome(); showToast('info', '今天首页不再出题，也不提故事，「复习」和「故事」里照常。想一直关掉，可以到设置里'); }, [quietHome, showToast]);
    // 在哪个标签下刚存完词句：那里也出一题，切走就收起
    const [savedOn, setSavedOn] = useState<typeof activeTab | null>(null);
    useEffect(() => { setSavedOn(previous => previous === activeTab ? previous : null); }, [activeTab]);
    // 「存好了」只在刚存完时说，接着去查词、添加或答了题就不再说
    const [justSaved, setJustSaved] = useState(false);
    // 保存要等一会儿，期间可能已经切到别处
    const activeTabRef = useRef(activeTab); activeTabRef.current = activeTab;
    const noteSaved = useCallback((tab: TabId) => { setSavedOn(tab); setJustSaved(tab !== 'review' && tab !== 'story'); }, []);
    // 在首页每答一题都会同步：刚答完的几秒里先不出同步提示，免得页面跟着上下跳
    const [answering, setAnswering] = useState(false);
    const bannerShown = useRef(false);
    const answeringTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
    useEffect(() => () => clearTimeout(answeringTimer.current), []);
    const beginAnswer = useCallback(() => {
        setJustSaved(false);
        // 提示已经在的话就让它留着，一收一放反而会跳
        setAnswering(previous => previous || !bannerShown.current);
        clearTimeout(answeringTimer.current);
        answeringTimer.current = setTimeout(() => setAnswering(false), ANSWER_SYNC_QUIET);
    }, []);
    const gradeHome = useCallback((answers: ReviewAnswer[]) => { beginAnswer(); return gradeGroup(answers); }, [beginAnswer, gradeGroup]);
    const gradeStoryWord = useCallback((wordId: string, grade: ReviewGrade) => { beginAnswer(); return gradeWord(wordId, grade); }, [beginAnswer, gradeWord]);

    // 从 Codex 回到网页时，重新读取云端学习结果及新收藏的句子。
    const lastFocusRefresh = useRef(0);
    useEffect(() => {
        const refresh = () => {
            // 离线时只重读本机：同一浏览器的另一个窗口可能刚答过题
            if (!user?.id || document.visibilityState === 'hidden' || Date.now() - lastFocusRefresh.current < 1500) return;
            lastFocusRefresh.current = Date.now();
            void Promise.allSettled([refreshFromServer(), refreshSentencesFromServer(), refreshReviewFromServer()]);
        };
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', refresh);
        return () => { window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
    }, [user?.id, refreshFromServer, refreshSentencesFromServer, refreshReviewFromServer]);
    // 离开页面后看不到撤销提示，先把等待中的删除发出去；没发成的留在队列，下次打开继续。
    useEffect(() => {
        const send = () => { if (user?.id && isOnline && document.visibilityState === 'hidden') void sendHeldDeletes(user.id).catch(() => {}); };
        document.addEventListener('visibilitychange', send);
        return () => document.removeEventListener('visibilitychange', send);
    }, [user?.id, isOnline]);
    const handleLogout = useCallback(async () => {
        // 退出后不再同步这个账号，先用几秒把刚删除的内容发出去
        if (user?.id && isOnline) await Promise.race([sendHeldDeletes(user.id).catch(() => {}), new Promise(done => setTimeout(done, LOGOUT_FLUSH_MS))]);
        await logout();
    }, [user?.id, isOnline, logout]);
    const [newPassword, setNewPassword] = useState('');
    const [passwordSaving, setPasswordSaving] = useState(false);
    const [passwordError, setPasswordError] = useState('');
    const [showSentence, setShowSentence] = useState(false);
    const [sentenceData, setSentenceData] = useState<SentenceData | null>(null);
    const [sentenceLoading, setSentenceLoading] = useState(false);

    // Vocabulary expansion state
    const [showExpansion, setShowExpansion] = useState(false);
    const [expansionLoading, setExpansionLoading] = useState(false);
    const [expansionData, setExpansionData] = useState<{
        sourceWord: Word;
        theme: string;
        items: ExpansionPreviewItem[];
    } | null>(null);

    const inputRef = useRef<HTMLInputElement>(null);
    const tabBarRef = useRef<HTMLDivElement>(null);
    const accountRef = useRef(user?.id);
    accountRef.current = user?.id;
    const generationSeq = useRef(0);
    // 正在加进生词本的重点词。可以接连点几个，按先后一个一个存
    const [savingKeywords, setSavingKeywords] = useState<string[]>([]);
    const keywordQueue = useRef<{ words: string[]; last: Promise<void> }>({ words: [], last: Promise.resolve() });
    const aiTimeoutRef = useRef<NodeJS.Timeout | null>(null);
    // 由程序填入、已有解析结果的「语言:文本」，防抖自动翻译跳过它；用户一改动文本就失效
    const filledKeyRef = useRef<string | null>(null);
    // 用户为当前文本亲手选定的语言，优先于 AI 判断；文本一变就失效
    const chosenLanguageRef = useRef<'en' | 'de' | null>(null);
    // AI 请求序号：每次发起 ++，回填前校验仍是最新，避免双请求竞态（后返回者覆盖）
    const aiSeqRef = useRef(0);
    // AI 填进释义栏的内容；与现在的释义不同，说明是用户自己写的
    const filledMeaningRef = useRef('');
    // 还没判断出是单词还是句子的原文（还没有 API Key、正在判断或判断失败）；判断出来或用户自己选了，就清空
    const undecidedRef = useRef<string | null>(null);
    // 保存最新的 newWord，供异步回调中读取（规避闭包捕获的过期值）
    const newWordRef = useRef(newWord);
    newWordRef.current = newWord;
    // 保存最新的 inputMode，供防抖定时器回调判断当前是否仍在单词模式（句子模式不回填单词字段）
    const inputModeRef = useRef(inputMode);
    inputModeRef.current = inputMode;

    // 句子和单词列在一起，两样都从本机读出来再显示，免得数量和位置跳一下
    const loading = authLoading || (wordsLoading && words.length === 0) || (sentencesLoading && savedSentences.length === 0);

    useLayoutEffect(() => {
        aiSeqRef.current++; generationSeq.current++;
        if (aiTimeoutRef.current) clearTimeout(aiTimeoutRef.current);
        setIsAdding(false); setShowSettings(false); setEditing(null); setSearchQuery(''); setNewPassword(''); setPasswordError(''); setSavingKeywords([]); keywordQueue.current = { words: [], last: Promise.resolve() };
        setInputMode('word'); setSentenceDraft(null); setAiLoading(false); setSentenceAiLoading(false);
        setNewWord(emptyWord('en')); setCorrection(null); chosenLanguageRef.current = null;
        setShowSentence(false); setSentenceData(null); setShowExpansion(false); setExpansionData(null);
        setSentenceLoading(false); setExpansionLoading(false); dismissUndo();
    }, [user?.id, dismissUndo]);
    /** 从首页那一句过来：原来的按钮没了，焦点交给选中的标签，页面从头看起。 */
    const followTab = useRef(false);
    // 答完一题换上下一题时，那一句会移到刚才的按钮底下：连点的第二下不算
    const homeShown = useRef({ id: homeQuestion?.id, at: 0 });
    useEffect(() => { if (homeShown.current.id !== homeQuestion?.id) homeShown.current = { id: homeQuestion?.id, at: homeShown.current.id === undefined ? 0 : Date.now() }; }, [homeQuestion?.id]);
    const openStory = useCallback(() => {
        if (Date.now() - homeShown.current.at < GRADE_GUARD) return;
        followTab.current = true; setActiveTab('story');
    }, []);
    // 标签栏放不下时会横向滚动：选中的标签要完整露出来
    useEffect(() => {
        const bar = tabBarRef.current;
        const tab = bar?.querySelector<HTMLElement>('[aria-current="true"]');
        if (!bar || !tab) return;
        const barBox = bar.getBoundingClientRect(), tabBox = tab.getBoundingClientRect();
        if (tabBox.left < barBox.left) bar.scrollLeft -= barBox.left - tabBox.left + 4;
        else if (tabBox.right > barBox.right) bar.scrollLeft += tabBox.right - barBox.right + 4;
        if (followTab.current) { tab.focus({ preventScroll: true }); window.scrollTo(0, 0); }
        followTab.current = false;
    }, [activeTab]);

    useEffect(() => { generationSeq.current++; setSentenceLoading(false); setExpansionLoading(false); }, [activeTab]);

    useEffect(() => {
        if (!loading) {
            if (apiKey) {
                localStorage.setItem(STORAGE_KEYS.API_KEY, apiKey);
                localStorage.removeItem(STORAGE_KEYS.API_KEY_DELETED);
            }
        }
    }, [apiKey, loading]);

    // Focus
    useEffect(() => {
        if (isAdding && inputRef.current) inputRef.current.focus();
    }, [isAdding]);

    // 真正要保存的文本：默认用改正后的写法，用户可以改回自己输入的
    const typedText = newWord.word.trim();
    const activeCorrection = correction?.typed === typedText ? correction : null;
    // 输入里有中文、改正后没有了：改正后的写法其实是译文，不能换回中文来保存
    const translated = activeCorrection !== null && hasChinese(typedText) && !hasChinese(activeCorrection.fixed);
    const textToSave = activeCorrection && !activeCorrection.kept ? activeCorrection.fixed : typedText.replace(/\s+/g, ' ');
    const applyCorrection = (typed: string, fixed?: string) => setCorrection(fixed ? { typed, fixed, kept: false } : null);

    // AI content（仅单词模式逐字防抖重取；句子模式不逐字重取，交由 handleStartAdd / 手动切换触发）
    useEffect(() => {
        if (filledKeyRef.current === `${newWord.language}:${newWord.word}`) return;
        filledKeyRef.current = null;
        // 句子模式不逐字重取（用 ref 读当前模式，避免把 inputMode 加进依赖导致切换时重复请求）
        if (inputModeRef.current !== 'word') return;
        if (!newWord.word.trim()) return;
        if (aiTimeoutRef.current) clearTimeout(aiTimeoutRef.current);
        if (!apiKey) return;

        aiTimeoutRef.current = setTimeout(async () => {
            const requestText = newWord.word.trim();
            // 中文整句不能当成单词译了存
            if (undecidedRef.current === requestText && hasChinese(requestText)) {
                await detectInput(requestText, newWord.language, 'word');
                return;
            }
            if (requestText.length >= 1) {
                const seq = ++aiSeqRef.current;
                setAiLoading(true);
                const content = await getAIContent(
                    requestText,
                    newWord.language,
                    apiKey,
                    (msg) => { if (seq === aiSeqRef.current) showToast('error', msg); }
                );
                // 竞态防护：非最新请求直接丢弃，loading 由更新的请求负责收尾
                if (seq !== aiSeqRef.current) return;
                // 若期间已切到句子模式，丢弃该结果（避免回填单词字段）
                if (inputModeRef.current !== 'word') { setAiLoading(false); return; }
                // 仅当输入框文本仍等于发起时文本才回填，避免后返回者覆盖成错配条目
                if (content && newWordRef.current.word.trim() === requestText) {
                    applyCorrection(requestText, content.corrected);
                    filledMeaningRef.current = content.translation;
                    setNewWord(prev => ({
                        ...prev,
                        meaning: content.translation || prev.meaning,
                        example: content.example || '',
                        exampleCn: content.exampleCn || '',
                        category: sanitizeCategory(content.category),
                        etymology: content.etymology || ''
                    }));
                }
                setAiLoading(false);
            }
        }, AI_TYPING_DELAY);
        return () => { if (aiTimeoutRef.current) clearTimeout(aiTimeoutRef.current); };
    }, [newWord.word, newWord.language, apiKey]);

    const handleRegenerate = useCallback(async (wordId: string) => {
        const word = words.find(w => w.id === wordId);
        if (!word || regeneratingId) return;
        if (!apiKey) { setShowSettings(true); showToast('info', '配置网页 AI 后即可生成例句。'); return; }
        const owner = accountRef.current;
        setRegeneratingId(wordId);
        try {
            const newEx = await regenerateExample(word.word, word.meaning, word.language, apiKey, (msg) => { if (accountRef.current === owner) showToast('error', msg); });
            if (newEx) await updateWordExample(wordId, newEx.example, newEx.exampleCn, word);
        } finally { setRegeneratingId(null); }
    }, [words, apiKey, updateWordExample, regeneratingId, showToast]);

    // 关闭添加表单并清空草稿（单词/句子两种模式共用）
    const closeAddForm = useCallback(() => {
        aiSeqRef.current++;
        chosenLanguageRef.current = null;
        if (aiTimeoutRef.current) clearTimeout(aiTimeoutRef.current);
        setIsAdding(false);
        setInputMode('word');
        setSentenceDraft(null);
        setSentenceAiLoading(false);
        setSentenceNeedsConnection(false);
        setAiLoading(false);
        setNewWord(prev => emptyWord(prev.language));
        setCorrection(null);
    }, []);
    // 搜索框兼作句子/单词输入框，退出添加态时一并清空，否则残留的整句会把列表过滤到只剩这一条。覆盖成功/取消/失败全路径。
    const resetAddForm = useCallback(() => { closeAddForm(); setSearchQuery(''); }, [closeAddForm]);

    // 句子草稿与表单的语言保持一致，切回单词或再次编辑时不会沿用旧语言
    const fillSentence = (result: DetectResult, sentence: string) => {
        // 带中文的会按选定的语言译；没译成那种语言时照实标，不能把英语句子存成德语
        const language = hasChinese(sentence) ? result.language : chosenLanguageRef.current ?? result.language;
        setNewWord(prev => ({ ...prev, language }));
        setSentenceDraft(result.inputType === 'sentence'
            ? { language, sentence, translation: result.translation, keywords: result.keywords, grammar: result.grammar, register: result.register }
            // 用户手动指定为句子但 AI 判为单词：保留句子 UI，用可得信息兜底（无重点词/语法点）
            : { language, sentence, translation: result.translation, keywords: [], grammar: [] });
        setSentenceNeedsConnection(false);
    };

    const handleStartAdd = async () => {
        const language = activeTab === 'en' || activeTab === 'de' ? activeTab : newWord.language;
        const text = searchQuery.trim();
        if (!text) {
            // 没有新内容（如连点两次）时只打开表单，不打断正在填写或解析的草稿
            if (!isAdding) { setNewWord(prev => ({ ...prev, language })); setIsAdding(true); }
            return;
        }
        // 这句话已经存过：不用再等几秒分析一遍，搜索框里的原文留着，直接列出存过的那一条。
        // 只有一两个词的不拦：存过「Vorsicht!」这句话，仍然可以把 Vorsicht 当单词添加
        const known = classifyInput(`${text}.`) === 'sentence' ? findSentence(savedSentences, text) : undefined;
        if (known) {
            if (activeTab === 'saved') setSavedLanguageFilter(previous => previous === known.language ? previous : 'all');
            else if (activeTab !== known.language && activeTab !== 'story') setActiveTab('all');
            setTodayFilter(false);
            showToast('info', '这句话已经存过了');
            return;
        }
        aiSeqRef.current++;
        chosenLanguageRef.current = null;
        undecidedRef.current = text;
        setIsAdding(true);
        // 文本已捕获进 text/newWord，立即清空搜索框：进入添加态后词列表不再被这段整句过滤成空
        setSearchQuery('');

        if (aiTimeoutRef.current) clearTimeout(aiTimeoutRef.current);

        // 本地启发式先定默认模式，立即渲染对应骨架（不等 AI）
        const guessed = classifyInput(text);
        setInputMode(guessed);
        filledKeyRef.current = null;
        // 整份草稿重新开始，避免新词带着上一个词的释义或例句保存
        setNewWord(emptyWord(language, text));
        setAiLoading(false); setSentenceAiLoading(false); setSentenceNeedsConnection(false);

        if (guessed === 'sentence') {
            // 临时占位：先把原句显示出来，翻译/重点词随后由 AI 回填
            setSentenceDraft({ language, sentence: text, translation: '', keywords: [], grammar: [] });
        } else {
            setSentenceDraft(null);
        }

        // 无 API Key：句子模式仍可手填翻译离线保存
        if (!apiKey) {
            if (guessed === 'sentence') setSentenceNeedsConnection(true);
            return;
        }
        await detectInput(text, language, guessed);
    };

    // 由 AI 判断输入是单词还是句子，并一次填好对应的表单
    const detectInput = async (text: string, language: 'en' | 'de', guessed: 'word' | 'sentence') => {
        const seq = ++aiSeqRef.current;
        undecidedRef.current = text;
        filledKeyRef.current = `${language}:${text}`;
        if (guessed === 'sentence') setSentenceAiLoading(true); else setAiLoading(true);

        const result = await detectAndAnalyze(
            text,
            apiKey,
            (msg) => { if (seq === aiSeqRef.current) showToast('error', msg); },
            language,
            chosenLanguageRef.current !== null
        );

        // 竞态防护：非最新请求直接丢弃，loading 由更新的请求负责收尾
        if (seq !== aiSeqRef.current) return;
        // 解析失败后，补上或更换 API Key 时可以自动重试
        if (result) undecidedRef.current = null; else filledKeyRef.current = null;
        // 判为单词但用户已另选语言：这份结果不适用，按所选语言重新翻译
        if (result?.inputType === 'word' && chosenLanguageRef.current && chosenLanguageRef.current !== result.language) {
            filledKeyRef.current = `${chosenLanguageRef.current}:${text}`;
            await handleSwitchInputMode('word', true);
            return;
        }

        // 仅当输入框文本仍等于发起时文本才回填，避免「词与释义错配」
        if (newWordRef.current.word.trim() === text) {
            if (result) applyCorrection(text, result.corrected);
            if (result && result.inputType === 'word') {
                // AI 权威：判为单词 → 切到单词表单并回填
                setInputMode('word');
                setSentenceDraft(null);
                filledKeyRef.current = `${result.language}:${newWordRef.current.word}`;
                filledMeaningRef.current = result.translation;
                setNewWord(prev => ({
                    ...prev,
                    language: result.language,
                    meaning: result.translation,
                    example: result.example,
                    exampleCn: result.exampleCn,
                    category: sanitizeCategory(result.category),
                    etymology: result.etymology || ''
                }));
            } else if (result && result.inputType === 'sentence') {
                // AI 权威：判为句子 → 填充句子卡片
                setInputMode('sentence');
                fillSentence(result, text);
            } else if (guessed === 'sentence') {
                // AI 失败且当前处于句子模式：保留原句，提示需联网
                setSentenceNeedsConnection(true);
            }
        }
        setAiLoading(false);
        setSentenceAiLoading(false);
    };

    // 手动切换单词/句子模式：用当前文本重跑对应 AI 调用
    const handleSwitchInputMode = async (mode: 'word' | 'sentence', force = false) => {
        if (mode === inputMode && !force) return;
        undecidedRef.current = null;
        const seq = ++aiSeqRef.current;
        setAiLoading(false); setSentenceAiLoading(false);
        if (aiTimeoutRef.current) clearTimeout(aiTimeoutRef.current);
        // 句子的改正带着句首大写和句号，不能留给单词；重新分析失败时宁可按原样保存
        setCorrection(null);
        setInputMode(mode);
        // 可能由解析完成后的回调触发，从 ref 读取当前草稿
        const draft = newWordRef.current;
        const text = draft.word.trim();

        if (mode === 'word') {
            setSentenceDraft(null);
            setSentenceNeedsConnection(false);
            setSentenceAiLoading(false);
            if (!text || !apiKey) return;
            setAiLoading(true);
            const content = await getAIContent(
                text,
                draft.language,
                apiKey,
                (msg) => { if (seq === aiSeqRef.current) showToast('error', msg); }
            );
            if (seq !== aiSeqRef.current) return;
            if (content && newWordRef.current.word.trim() === text) {
                applyCorrection(text, content.corrected);
                filledMeaningRef.current = content.translation;
                setNewWord(prev => ({
                    ...prev,
                    meaning: content.translation || prev.meaning,
                    example: content.example || '',
                    exampleCn: content.exampleCn || '',
                    category: sanitizeCategory(content.category),
                    etymology: content.etymology || ''
                }));
            }
            setAiLoading(false);
            setSentenceAiLoading(false);
        } else {
            // 切到句子模式：先占位，再跑整句解析
            setSentenceNeedsConnection(false);
            setSentenceDraft({ language: draft.language, sentence: draft.word, translation: '', keywords: [], grammar: [] });
            if (!text) return;
            if (!apiKey) { setSentenceNeedsConnection(true); return; }
            setSentenceAiLoading(true);
            const result = await detectAndAnalyze(
                text,
                apiKey,
                (msg) => { if (seq === aiSeqRef.current) showToast('error', msg); },
                draft.language,
                chosenLanguageRef.current !== null
            );
            if (seq !== aiSeqRef.current) return;
            if (newWordRef.current.word.trim() === text) {
                if (result) { applyCorrection(text, result.corrected); fillSentence(result, text); }
                else setSentenceNeedsConnection(true);
            }
            setAiLoading(false);
            setSentenceAiLoading(false);
        }
    };

    // 切换语言只改语言，保留已输入的内容；单词按新语言重新翻译（由防抖效果触发）
    const handleLanguageChange = (language: 'en' | 'de') => {
        if (language === newWord.language) return;
        chosenLanguageRef.current = language;
        if (inputMode === 'sentence') {
            setNewWord(prev => ({ ...prev, language }));
            setSentenceDraft(prev => (prev ? { ...prev, language } : prev));
            // 输入的是中文：译文跟着语言走，要按新语言重新译。还在解析、分不清是不是中文的也重来，以最后选的语言为准
            if (apiKey && (translated || isChinese(typedText) || sentenceAiLoading && hasChinese(typedText))) {
                newWordRef.current = { ...newWordRef.current, language };
                void handleSwitchInputMode('sentence', true);
            }
            return;
        }
        // 会按新语言重新翻译时，清掉 AI 按旧语言给的释义：没译成就不能保存，不会把旧释义配给新语言。自己写的留着
        const retranslate = Boolean(apiKey && typedText);
        const outdated = retranslate && newWord.meaning === filledMeaningRef.current;
        aiSeqRef.current++;
        setAiLoading(retranslate);
        setNewWord(prev => ({ ...prev, language, ...(outdated ? { meaning: '' } : {}), example: '', exampleCn: '', category: '', etymology: '' }));
        setCorrection(null);
        // 中文没有空格，判断出来之前表单总是先显示成单词：按新语言重新判断，不能直接当单词存
        if (retranslate && undecidedRef.current === typedText && hasChinese(typedText)) void detectInput(typedText, language, 'word');
    };

    // 修改原文即使旧分析失效，保存与朗读始终使用当前可见的原句。
    const handleInputTextChange = useCallback((text: string) => {
        aiSeqRef.current++;
        chosenLanguageRef.current = null;
        // 直接在表单里写的，写完了句末标点才当成可能是整句
        undecidedRef.current = /[.!?。！？…]\P{L}*$/u.test(text) ? text.trim() : null;
        if (aiTimeoutRef.current) clearTimeout(aiTimeoutRef.current);
        setAiLoading(false); setSentenceAiLoading(false);
        setNewWord(previous => ({ ...previous, word: text, meaning: '', example: '', exampleCn: '', category: '', etymology: '' }));
        if (inputModeRef.current === 'sentence') {
            setSentenceDraft(previous => ({ language: previous?.language || newWordRef.current.language, sentence: text, translation: '', keywords: [], grammar: [] }));
            setSentenceNeedsConnection(true);
        }
    }, []);

    // 句子翻译可编辑
    const handleSentenceTranslationChange = useCallback((value: string) => {
        setSentenceDraft(prev => (prev ? { ...prev, translation: value } : prev));
    }, []);

    // 判断某重点词是否已在生词本。重点词写作 das Haus，查词时存的是 Haus，也算有了
    const findWord = useMemo(() => wordFinder(words), [words]);
    const keywordStatus = useCallback((word: string, language: 'en' | 'de') => {
        const known = findWord(word, language);
        return known ? pendingWordIds.has(known.id) ? 'pending' : 'saved' : null;
    }, [findWord, pendingWordIds]);
    const draftKeywordStatus = useCallback((word: string) => sentenceDraft && keywordStatus(word, sentenceDraft.language), [sentenceDraft, keywordStatus]);

    // 把重点词加入生词本，用这句话作例句。正在添加的句子和存过的句子都从这里加
    const latest = useRef({ addWord, isOnline }); latest.current = { addWord, isOnline };
    const addKeyword = useCallback((kw: SentenceKeyword, source: { language: 'en' | 'de'; sentence: string; sentenceCn: string; category: Word['category'] }) => {
        const trimmed = kw.word.trim(), queue = keywordQueue.current;
        if (queue.words.includes(trimmed)) return;
        // 换了账号就换一条新队列，旧队列里没轮到的不再存
        const current = () => keywordQueue.current === queue;
        const show = (next: string[]) => { queue.words = next; if (current()) setSavingKeywords(next); };
        show([...queue.words, trimmed]);
        queue.last = queue.last.then(async () => {
            if (!current()) return;
            let kept = false;
            const saved = await latest.current.addWord({
                word: trimmed, // 保留词典原型大小写（德语名词首字母大写不被归一）
                meaning: kw.meaning,
                language: source.language,
                example: source.sentence,
                exampleCn: source.sentenceCn,
                category: source.category || 'daily',
                etymology: '',
                date: new Date().toLocaleDateString('sv-SE')
            }, { silent: true, onKept: () => { kept = true; } });
            if (!saved || !current()) return;
            const { isOnline } = latest.current;
            showToast(isOnline && !kept ? 'success' : 'info', kept ? '该词已在生词本中，保留原来的内容' : isOnline ? '已加入生词本' : '已保存到本机，联网后同步');
        }).catch(() => {}).finally(() => show(queue.words.filter(word => word !== trimmed)));
    }, [showToast]);
    const handleAddKeyword = useCallback((kw: SentenceKeyword) => {
        if (sentenceDraft) addKeyword(kw, { language: sentenceDraft.language, sentence: textToSave, sentenceCn: sentenceDraft.translation, category: sanitizeCategory(sentenceDraft.register) });
    }, [sentenceDraft, textToSave, addKeyword]);
    const handleAddSavedKeyword = useCallback((kw: SentenceKeyword, sentence: SavedSentence) => {
        addKeyword(kw, { language: sentence.language, sentence: sentence.sentence, sentenceCn: sentence.sentence_cn, category: registerFromScene(sentence.scene) ?? '' });
    }, [addKeyword]);
    // 从故事里点词存下的，用那句话作例句
    const saveStoryWord = useCallback((kw: SentenceKeyword, source: { language: 'en' | 'de'; sentence: string; sentenceCn: string }) => addKeyword(kw, { ...source, category: '' }), [addKeyword]);

    // 就是从故事里这一句存下的词：例句是这一句。改过例句的，或早就在生词本里的，不从故事里删
    const savedFromStory = useCallback((word: string, language: 'en' | 'de', sentence: string) => {
        const known = findWord(word, language);
        return known?.example === sentence ? known.id : null;
    }, [findWord]);

    // 句子卡片的 draft：sentenceDraft 为空时回退到基于当前输入的占位对象。
    // 用 useMemo 稳定引用，避免每次渲染都新建对象字面量导致 memo(SentenceCard) 失效。
    const sentenceCardDraft = useMemo<SentenceAnalysis>(
        () => ({ ...(sentenceDraft ?? { language: newWord.language, translation: '', keywords: [], grammar: [] }), sentence: textToSave }),
        [sentenceDraft, newWord.language, textToSave]
    );

    // 朗读句子输入：抽成 useCallback 稳定引用，配合 memo(SentenceCard) 避免每次渲染因新建箭头函数而失效。
    const handleSpeakSentenceInput = useCallback(() => {
        const d = sentenceDraft;
        if (!d || !textToSave) return;
        speakWord(textToSave, d.language, 'sentence', setSpeakingId, 'input-sentence', apiKey, (key) => setCachedKeys(prev => new Set(prev).add(key)));
    }, [sentenceDraft, textToSave, apiKey]);

    // 存的是外语。还没译出来（翻译失败，或没有网页 AI）时不能把中文当成外语存进去
    const refuseChinese = useCallback(() => {
        if (!isChinese(textToSave)) return false;
        showToast('info', `原文还是中文，没有保存。请先译成${LANGUAGE_CONFIG[newWord.language].name}，或直接输入${LANGUAGE_CONFIG[newWord.language].name}。`);
        return true;
    }, [textToSave, newWord.language, showToast]);

    // 改正后发现这句话已经存过，就不用再存。没确认存好的那一份不算，要让用户能重试
    const alreadySaved = useMemo(() => {
        const language = sentenceDraft?.language ?? newWord.language;
        return inputMode === 'sentence' && savingId === null && findSentence(savedSentences.filter(({ id }) => !pendingSentenceIds.has(id)), textToSave, language) !== undefined;
    }, [inputMode, savingId, savedSentences, pendingSentenceIds, textToSave, sentenceDraft?.language, newWord.language]);

    // 存好以后留在原来的标签，接着查下一个；这里看不到刚存的内容时才换到「全部」
    const finishAdding = useCallback((kind: 'word' | 'sentence', language: 'en' | 'de') => {
        // 没等存好就去了别的标签，或者已经开始复习：不把人拉回来，在那边搜的也留着
        if (activeTabRef.current !== activeTab) { closeAddForm(); return; }
        const hidden = activeTab === 'saved' ? kind === 'word' : (activeTab === 'en' || activeTab === 'de') && activeTab !== language;
        const tab = hidden ? 'all' : activeTab;
        if (kind === 'sentence') setSavedLanguageFilter(previous => previous === language ? previous : 'all');
        resetAddForm();
        setActiveTab(tab);
        noteSaved(tab);
    }, [activeTab, closeAddForm, resetAddForm, noteSaved]);

    // 保存输入的句子
    const handleSaveSentenceInput = useCallback(async () => {
        const draft = sentenceDraft;
        if (!draft) return;
        const translation = draft.translation.trim();
        if (!textToSave || !translation || refuseChinese()) return;
        const sequence = aiSeqRef.current;
        const ok = await saveSentence({
            sentence: textToSave,                  // 绝不 toLowerCase，保留大小写
            sentenceCn: translation,
            language: draft.language,
            scene: sceneFromRegister(draft.register),
            sourceType: 'input',
            sourceWords: draft.keywords.map(k => k.word),
            keywords: draft.keywords,
            grammar: draft.grammar
        }, '已保存');
        // 仅在保存成功时关闭表单并清空草稿；失败时保留用户手填/AI 生成的整句，供直接重试，不丢草稿
        if (ok && sequence === aiSeqRef.current) finishAdding('sentence', draft.language);
    }, [sentenceDraft, textToSave, refuseChinese, saveSentence, finishAdding]);

    const handleAddWord = async () => {
        if (!textToSave || !newWord.meaning.trim() || refuseChinese()) return;

        const sequence = aiSeqRef.current;
        const saved = await addWord({
            word: textToSave, // 保留大小写（德语名词 Haus 不再被小写化）
            meaning: newWord.meaning.trim(),
            language: newWord.language,
            example: newWord.example.trim(),
            exampleCn: newWord.exampleCn.trim(),
            category: newWord.category,
            etymology: newWord.etymology,
            date: new Date().toLocaleDateString('sv-SE')
        });

        if (saved && sequence === aiSeqRef.current) finishAdding('word', newWord.language);
    };

    const handleDeleteWord = useCallback(async (id: string) => {
        const deleted = await deleteWord(id);
        if (deleted) {
            // 待确认删除仍可撤销；复习记录由队列在云端确认删除后统一处理。
            markDeleted({
                id: deleted.id,
                type: 'word',
                label: deleted.word,
                restore: () => restoreWord(deleted)
            });
        }
    }, [deleteWord, markDeleted, restoreWord]);

    const handleDeleteSentence = useCallback(async (id: string) => {
        const deleted = await unsaveSentence(id);
        if (deleted) {
            markDeleted({
                id: deleted.id,
                type: 'sentence',
                label: deleted.sentence,
                restore: () => restoreSentence(deleted)
            });
        }
    }, [unsaveSentence, markDeleted, restoreSentence]);

    // 例句和组合造句旁的星标。自己存的句子也会让星标亮着，但不能从这里删：重点词、语法点和复习进度会一起没了
    const toggleStar = useCallback((input: SentenceInput) => {
        const saved = findSaved(input.sentence, input.language);
        if (!saved) void saveSentence(input);
        else if (saved.source_type === 'input') showToast('info', '这是你自己存的句子，要删除请到「句子」里');
        else void handleDeleteSentence(saved.id);
    }, [findSaved, saveSentence, handleDeleteSentence, showToast]);
    const sentenceStarred = sentenceData !== null && (activeTab === 'en' || activeTab === 'de') && findSaved(sentenceData.sentence, activeTab) !== null;

    const editWord = useCallback((word: Word) => setEditing({ kind: 'word', word }), []);
    const editSentence = useCallback((sentence: SavedSentence) => setEditing({ kind: 'sentence', sentence }), []);
    const editReviewItem = useCallback((item: ReviewItem) => { if (item.kind === 'sentence') editSentence(item.sentence); else editWord(item.word); }, [editSentence, editWord]);
    const saveEdits = async (edits: MaterialEdit[]): Promise<string | null> => {
        const owner = user?.id;
        if (!owner) return '请先登录。';
        const { status, message, missed } = await applyMaterialEdits(owner, edits, isOnline);
        if (accountRef.current !== owner) return null;
        if (status === 'rejected') return message || '没有改成，请稍后再试。';
        setEditing(null);
        const text = status === 'saved' ? '已改好' : isOnline ? '已保存到本机，稍后自动同步' : '已保存到本机，联网后同步';
        if (missed > 0) showToast('info', `${text}；另有 ${missed} 处没能一起改`);
        else showToast(status === 'saved' ? 'success' : 'info', text);
        return null;
    };

    const today = useToday();
    // 当前标签下要列的单词和句子，按日期分段
    const groups = useMemo(() => !listed && !lookingUp ? [] : groupEntries(words, savedSentences, { tab: listed ? activeTab : 'all', sentenceLanguage: savedLanguageFilter, query: debouncedSearchQuery, todayOnly: todayFilter, today }),
        [words, savedSentences, listed, lookingUp, activeTab, savedLanguageFilter, debouncedSearchQuery, todayFilter, today]);
    const counts = useMemo(() => countEntries(words, savedSentences, today), [words, savedSentences, today]);
    const wordCounts = useMemo(() => ({ en: words.filter(word => word.language === 'en').length, de: words.filter(word => word.language === 'de').length }), [words]);

    const formatDate = useCallback((d: string) => {
        const previous = new Date(`${today}T12:00:00`);
        previous.setDate(previous.getDate() - 1);
        const yesterday = previous.toLocaleDateString('sv-SE');
        if (d === today) return '今天';
        if (d === yesterday) return '昨天';
        // 按本地时区解析 YYYY-MM-DD，避免 new Date(d) 以 UTC 解析在负时区少显示一天
        return new Date(d + 'T00:00:00').toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
    }, [today]);

    const getCategoryClass = useCallback((cat: string) => {
        return CATEGORY_CONFIG[cat as keyof typeof CATEGORY_CONFIG]?.style || CATEGORY_CONFIG[''].style;
    }, []);

    const getCategoryLabel = useCallback((cat: string) => {
        return CATEGORY_CONFIG[cat as keyof typeof CATEGORY_CONFIG]?.label || '';
    }, []);

    const exportAll = useCallback(() => {
        const blob = new Blob([exportMarkdown(words, savedSentences, new Date())], { type: 'text/markdown' });
        const a = document.createElement('a');
        const href = URL.createObjectURL(blob);
        a.href = href;
        a.download = `vocab-${new Date().toLocaleDateString('sv-SE')}.md`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(href), 1000);
        showToast('success', '导出成功');
    }, [words, savedSentences, showToast]);

    const handleGenerateSentence = async () => {
        if (!apiKey || activeTab === 'all') return;

        const langWords = words.filter(w => w.language === activeTab);
        if (langWords.length < 2) return;

        const seq = ++generationSeq.current;
        const owner = user?.id;
        setSentenceLoading(true);
        setShowSentence(true);

        const count = Math.min(langWords.length, Math.floor(Math.random() * 3) + 2);
        const shuffled = [...langWords];
        for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }
        const selectedWords = shuffled.slice(0, count);

        let reason = '生成失败，请重试';
        const result = await generateCombinedSentence(selectedWords, activeTab, apiKey, (msg) => { reason = msg; });
        if (seq !== generationSeq.current || accountRef.current !== owner) return;

        if (result) {
            setSentenceData({
                words: selectedWords,
                scene: result.scene || '',
                sentence: result.sentence,
                sentenceCn: result.sentenceCn
            });
        } else {
            setSentenceData(null);
            showToast('error', reason);
        }

        setSentenceLoading(false);
    };

    // Vocabulary expansion handlers
    const handleVocabularyExpansion = async (word?: Word) => {
        if (!apiKey || activeTab === 'all' || activeTab === 'saved') return;

        const langWords = words.filter(w => w.language === activeTab);
        if (langWords.length < 1) return;

        const seq = ++generationSeq.current;
        const owner = user?.id;
        setExpansionLoading(true);
        setShowExpansion(true);
        setShowSentence(false);
        setSentenceData(null);

        // Use provided word or pick random one
        const sourceWord = word || langWords[Math.floor(Math.random() * langWords.length)];

        let reason = '扩展失败，请重试';
        const result = await generateVocabularyExpansion(sourceWord, apiKey, (msg) => { reason = msg; });
        if (seq !== generationSeq.current || accountRef.current !== owner) return;

        if (result) {
            setExpansionData({
                sourceWord,
                theme: result.theme,
                items: result.expansions.map(exp => ({
                    ...exp,
                    selected: true
                }))
            });
        } else {
            setExpansionData(null);
            showToast('error', reason);
        }

        setExpansionLoading(false);
    };

    const handleAddSelectedWords = async () => {
        if (!expansionData || activeTab === 'all' || activeTab === 'saved') return;

        const selectedItems = expansionData.items.filter(item => item.selected);
        if (selectedItems.length === 0) {
            showToast('info', '请至少选择一个新词');
            return;
        }

        // 由写入层处理已存在与待确认的词，失败后再次提交复用同一请求。
        const selectedWords: Omit<Word, 'id' | 'timestamp'>[] = selectedItems.map(item => ({
            word: item.word.trim(), meaning: item.meaning, language: expansionData.sourceWord.language,
            example: item.sentence, exampleCn: item.sentenceCn,
            category: sanitizeCategory(expansionData.sourceWord.category) || 'daily',
            etymology: `通过"${expansionData.sourceWord.word}"扩展学习 (${item.relationType})`,
            date: new Date().toLocaleDateString('sv-SE')
        }));
        let kept = 0;
        const done = new Set<string>();
        const saved = await addWords(selectedWords, { onKept: () => { kept++; }, onSaved: ({ word }) => done.add(word) });
        if (!saved) {
            // 只保存了一部分：存好的取消勾选，再点一次只处理剩下的
            setExpansionData(prev => prev && { ...prev, items: prev.items.map(item => done.has(item.word.trim()) ? { ...item, selected: false } : item) });
            return;
        }
        showToast(isOnline ? 'success' : 'info', `${isOnline ? '已保存所选词汇' : '所选词汇已保存到本机，联网后同步'}${kept ? `，其中 ${kept} 个生词本里已经有了，保留原来的内容` : ''}`);

        setShowExpansion(false);
        setExpansionData(null);
        if (activeTabRef.current === activeTab) noteSaved(activeTab);
    };

    const toggleWordSelection = (index: number) => {
        if (!expansionData) return;
        setExpansionData(prev => {
            if (!prev) return null;
            const newItems = [...prev.items];
            newItems[index] = { ...newItems[index], selected: !newItems[index].selected };
            return { ...prev, items: newItems };
        });
    };

    // 首页上的一题。正在添加、搜索或筛选时让开；存完词句后，在当前标签下也出现
    const showQuickQuestion = !homeQuestionOff && (activeTab === 'all' || (savedOn === activeTab && listed)) && !isAdding && !searchQuery.trim() && !todayFilter;
    useEffect(() => { if (!showQuickQuestion) setJustSaved(false); }, [showQuickQuestion]);
    // 词表读好之前不知道哪些词已经删掉，故事先等一等。排期记录也一样：填空要记进去，新设备第一次打开时先等这几个词的记录
    const storyRecorded = useMemo(() => {
        const tracked = new Set(reviewStates.map(({ wordId }) => wordId)), saved = new Set(words.map(({ id }) => id));
        return (storyView.episode?.content.gaps ?? []).every(({ wordId }) => tracked.has(wordId) || !saved.has(wordId));
    }, [reviewStates, words, storyView.episode]);
    const storyReady = !wordsLoading && (words.length > 0 || storyView.phase !== 'reading') && (storyRecorded || !reviewLoading);
    // 首页只提一句今天的故事，点了去「故事」里读
    const storyWaiting = showQuickQuestion && activeTab === 'all' && !reviewToday.quiet && storyReady && storyView.episode !== null;
    // 列表里会露出答案的几条先遮住：和正在问的题有关的
    const asked = useMemo((): ((entry: Word | SavedSentence) => boolean) | null => {
        const items = showQuickQuestion && homeQuestion && !homeQuestion.revealed ? homeQuestion.group.map(({ item }) => item) : [];
        return items.length ? (entry) => items.some((item) => givesAway(item, entry)) : null;
    }, [showQuickQuestion, homeQuestion]);
    const isConcealed = useCallback((entry: Word | SavedSentence) => asked !== null && asked(entry), [asked]);

    // Show auth form if not logged in
    if (!user && !loading) {
        return <AuthForm onAuth={() => { }} />;
    }

    if (loading) return <PageSkeleton />;

    // 复习进行中只留题目，按钮才能始终在屏幕底部；每答一题都会同步，联网时的同步提示也先收起。
    // 电脑上顶部多留一些：桌面版窗口的关闭按钮浮在左上角，离「退出」太近。
    const inReview = activeTab === 'review' && reviewSession !== null;
    const showSyncBanner = isOnline && !((inReview || answering) && failedCount === 0);
    bannerShown.current = showSyncBanner && pendingCount > 0;
    const showBanner = !isOnline || (showSyncBanner && (networkSyncing || pendingCount > 0));

    const empty = debouncedSearchQuery.trim() ? { icon: '🔍', title: '无匹配结果', hint: '换个搜索词试试，或点「添加」收进生词本' }
        : todayFilter ? { icon: '🔍', title: '今天还没有新增', hint: '再点一次「今日新增」可查看全部' }
            : activeTab === 'saved' && savedSentences.length > 0 ? { icon: '🔍', title: `还没有${savedLanguageFilter === 'en' ? '英语' : '德语'}句子`, hint: '换个语言看看' }
                : activeTab === 'saved' ? { icon: '💬', title: '还没有句子', hint: '在上面输入整句，点「添加」就能存；单词例句点星标也会收到这里' }
                    : { icon: '📚', title: '还没有单词和句子', hint: '遇到新的单词或句子，在上面输入，点「添加」' };

    return (
        <div className={inReview ? 'max-w-xl mx-auto px-4 pt-4 [@media(hover:hover)]:pt-8 min-h-dvh -mb-[env(safe-area-inset-bottom)] flex flex-col' : 'max-w-xl mx-auto p-4 py-8'}>
            {/* Toast Notifications */}
            <ToastContainer toasts={toasts} onDismiss={dismissToast} belowBanner={showBanner} />

            {/* Offline Banner */}
            {!isOnline && (
                <div className="fixed top-0 left-0 right-0 bg-amber-500 text-white text-center py-2 text-sm font-medium z-50 flex items-center justify-center gap-2">
                    <span>📴</span>
                    <span>离线模式</span>
                    {pendingCount > 0 && (
                        <span className="bg-white/20 px-2 py-0.5 rounded-full text-xs">
                            {pendingCount} 项待同步
                        </span>
                    )}
                </div>
            )}

            {/* Syncing Banner */}
            {showSyncBanner && networkSyncing && (
                <div className="fixed top-0 left-0 right-0 bg-blue-500 text-white text-center py-2 text-sm font-medium z-50 flex items-center justify-center gap-2">
                    <span className="animate-spin">⟳</span>
                    <span>正在同步...</span>
                </div>
            )}

            {/* Pending Sync Indicator (when online but has pending) */}
            {showSyncBanner && !networkSyncing && pendingCount > 0 && (
                <div role="status" aria-label="同步状态" className={`fixed top-0 left-0 right-0 text-white text-center px-3 py-2 text-sm font-medium z-50 flex flex-wrap items-center justify-center gap-2 ${failedCount > 0 ? 'bg-amber-700 dark:bg-amber-800' : 'bg-slate-700 dark:bg-slate-800'}`}>
                    <span>{failedCount > 0 ? `${failedCount} 项需要处理` : `${pendingCount} 项待同步`}</span>
                    <button
                        onClick={() => void syncNow({ retryFailed: failedCount > 0 })}
                        className="bg-white/15 hover:bg-white/25 px-3 py-1 rounded-full text-xs transition-colors"
                    >
                        {failedCount > 0 ? '重试同步' : '立即同步'}
                    </button>
                    {failedCount > 0 && <button type="button" aria-label="打开同步设置" onClick={() => setShowSettings(true)} className="px-2 py-1 text-xs underline underline-offset-2">设置</button>}
                </div>
            )}

            {/* Add top padding when banner is shown */}
            {showBanner && <div className="h-10 shrink-0" />}

            {/* Header */}
            {!inReview && <div className="flex items-center justify-between mb-8">
                <div className="flex items-center gap-3">
                    <div className="w-10 h-10 bg-gradient-to-br from-amber-500 to-orange-600 rounded-lg flex items-center justify-center text-white shadow-lg shadow-amber-500/30">
                        <Icons.Book />
                    </div>
                    <div>
                        <div className="text-xl font-bold text-slate-800 dark:text-slate-100">词汇本</div>
                        <div className="text-sm text-slate-500 dark:text-slate-400 flex items-center gap-1 whitespace-nowrap">
                            {isOnline ? (
                                <>
                                    <Icons.Cloud /> 云端同步 {syncing && '· 同步中...'}
                                </>
                            ) : (
                                <>
                                    <span className="text-amber-500">📴</span> 离线模式
                                </>
                            )}
                        </div>
                    </div>
                </div>
                <div className="flex gap-0.5 sm:gap-2">
                    <button aria-label={theme === 'dark' ? '切换浅色模式' : '切换深色模式'} className="p-2 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-600 rounded-lg active:scale-90 transition-all" onClick={toggleTheme}>
                        {theme === 'dark' ? <Icons.Sun /> : <Icons.Moon />}
                    </button>
                    <button aria-label="设置" aria-haspopup="dialog" aria-expanded={showSettings} className="p-2 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-600 rounded-lg active:scale-90 transition-all" onClick={() => setShowSettings(!showSettings)}><Icons.Settings /></button>
                    {words.length + savedSentences.length > 0 && (
                        <button className="flex items-center gap-2 px-2 sm:px-3 py-2 text-sm text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg whitespace-nowrap active:scale-95 transition-all" onClick={exportAll}><Icons.Download /> 导出</button>
                    )}
                    <button className="p-2 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-600 rounded-lg active:scale-90 transition-all" onClick={() => void handleLogout()} title="退出登录"><Icons.LogOut /></button>
                </div>
            </div>}

            {/* Password Update Modal */}
            {showPasswordUpdate && (
                <SettingsDialog title="设置新密码" onClose={() => { if (!passwordSaving) { setShowPasswordUpdate(false); setNewPassword(''); setPasswordError(''); } }}>
                    <div className="space-y-3">
                        <p className="text-sm text-slate-500 mb-4">请输入您的新密码。</p>
                        <form onSubmit={async (e) => {
                            e.preventDefault();
                            if (newPassword.length < 6 || passwordSaving) return;
                            setPasswordSaving(true); setPasswordError('');
                            try {
                            const { error } = await supabase.auth.updateUser({ password: newPassword });
                            if (!error) {
                                setShowPasswordUpdate(false);
                                setNewPassword('');
                                showToast('success', '密码修改成功');
                            } else {
                                setPasswordError('修改失败：' + error.message);
                            }
                            } catch { setPasswordError('密码修改没有完成，请重试。'); }
                            finally { setPasswordSaving(false); }
                        }}>
                            <input
                                className="w-full px-3 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:border-slate-400 dark:focus:border-slate-500 mb-4 text-slate-800 dark:text-slate-100"
                                aria-label="新密码"
                                disabled={passwordSaving}
                                type="password"
                                placeholder="新密码 (至少6位)"
                                value={newPassword}
                                onChange={(e) => setNewPassword(e.target.value)}
                                minLength={6}
                                required
                                autoComplete="new-password"
                            />
                            {passwordError && <p role="alert" className="mb-4 text-sm text-red-600 dark:text-red-400 break-words">{passwordError}</p>}
                            <div className="flex gap-2">
                                <button
                                    type="button"
                                    disabled={passwordSaving}
                                    onClick={() => { setShowPasswordUpdate(false); setNewPassword(''); setPasswordError(''); }}
                                    className="flex-1 px-4 py-2 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-700"
                                >
                                    取消
                                </button>
                                <button
                                    type="submit"
                                    disabled={passwordSaving}
                                    className="flex-1 px-4 py-2 bg-amber-500 hover:bg-amber-600 text-white rounded-lg font-medium"
                                >
                                    {passwordSaving ? '修改中…' : '确认修改'}
                                </button>
                            </div>
                        </form>
                    </div>
                </SettingsDialog>
            )}

            {editing && user && <EditDialog target={editing} words={words} sentences={savedSentences} apiKey={apiKey} isOnline={isOnline} onSave={saveEdits} onClose={() => setEditing(null)} />}
            {showSettings && user && <SettingsDialog onClose={() => setShowSettings(false)}>
                <SettingsPanel key={user.id} homeQuestion={!homeQuestionOff} onHomeQuestionChange={on => changeHomeQuestionOff(!on)} onAudioCacheCleared={() => setCachedKeys(new Set())} apiKey={apiKey} setApiKey={setApiKey} userEmail={user.email} userId={user.id} revision={`${pendingCount}/${failedCount}/${words.length}/${savedSentences.length}`} onSyncRequested={async () => { await refreshPendingCount(); await syncNow(); const [wordsLoaded, sentencesLoaded] = await Promise.all([refreshFromServer(), refreshSentencesFromServer(), refreshReviewFromServer()]); return wordsLoaded === true && sentencesLoaded === true; }} />
            </SettingsDialog>}

            {!inReview && <>
            {/* Stats：复习和故事页不显示，手机上不用滚动就能看到开始按钮；别处排成一行，首页的一题才露得出来 */}
            {listed && <div className="grid grid-cols-[repeat(auto-fit,minmax(4rem,1fr))] gap-2 sm:gap-3 mb-6">
                <button
                    className={`bg-white dark:bg-slate-800 border rounded-xl px-2 py-2.5 sm:p-3 shadow-sm text-left transition-all hover:border-slate-400 dark:hover:border-slate-500 active:scale-95 ${activeTab === 'all' ? 'border-slate-400 dark:border-slate-500 ring-1 ring-slate-400/20' : 'border-slate-200 dark:border-slate-700'}`}
                    onClick={() => { setActiveTab('all'); setTodayFilter(false); setShowSentence(false); setSentenceData(null); setShowExpansion(false); setExpansionData(null); }}
                >
                    <div className="text-xl sm:text-2xl font-bold text-slate-800 dark:text-slate-100">{counts.total}</div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 whitespace-nowrap">总计</div>
                </button>
                <button
                    className={`bg-white dark:bg-slate-800 border rounded-xl px-2 py-2.5 sm:p-3 shadow-sm text-left transition-all hover:border-blue-400 dark:hover:border-blue-500 active:scale-95 ${activeTab === 'en' ? 'border-blue-400 dark:border-blue-500 ring-1 ring-blue-400/20' : 'border-slate-200 dark:border-slate-700'}`}
                    onClick={() => { setActiveTab('en'); setTodayFilter(false); setShowSentence(false); setSentenceData(null); setShowExpansion(false); setExpansionData(null); }}
                >
                    <div className="text-xl sm:text-2xl font-bold text-blue-600">{counts.en}</div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 whitespace-nowrap">英语</div>
                </button>
                <button
                    className={`bg-white dark:bg-slate-800 border rounded-xl px-2 py-2.5 sm:p-3 shadow-sm text-left transition-all hover:border-green-400 dark:hover:border-green-500 active:scale-95 ${activeTab === 'de' ? 'border-green-400 dark:border-green-500 ring-1 ring-green-400/20' : 'border-slate-200 dark:border-slate-700'}`}
                    onClick={() => { setActiveTab('de'); setTodayFilter(false); setShowSentence(false); setSentenceData(null); setShowExpansion(false); setExpansionData(null); }}
                >
                    <div className="text-xl sm:text-2xl font-bold text-green-600">{counts.de}</div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 whitespace-nowrap">德语</div>
                </button>
                <button
                    className={`bg-white dark:bg-slate-800 border rounded-xl px-2 py-2.5 sm:p-3 shadow-sm text-left transition-all hover:border-amber-400 dark:hover:border-amber-500 active:scale-95 ${todayFilter ? 'border-amber-400 dark:border-amber-500 ring-1 ring-amber-400/20' : 'border-slate-200 dark:border-slate-700'}`}
                    onClick={() => { setTodayFilter(!todayFilter); setActiveTab('all'); setShowSentence(false); setSentenceData(null); setShowExpansion(false); setExpansionData(null); }}
                >
                    <div className="text-xl sm:text-2xl font-bold text-amber-600">{counts.today}</div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 whitespace-nowrap">今日新增</div>
                </button>
            </div>}

            {/* Search */}
            <div className="flex gap-3 mb-6">
                <div className="flex-1 relative">
                    <div className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"><Icons.Search /></div>
                    <input
                        className="w-full pl-10 pr-4 py-2.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl outline-none focus:border-slate-400 dark:focus:border-slate-500 text-slate-800 dark:text-slate-100 transition-colors"
                        placeholder={activeTab === 'review' ? '输入新词或句子…' : '搜索或输入句子…'}
                        aria-label={activeTab === 'saved' ? '搜索句子或输入新内容' : '搜索词汇或输入新内容'}
                        value={searchQuery}
                        onChange={e => setSearchQuery(e.target.value)}
                    />
                </div>
                <button
                    className="flex items-center gap-2 px-4 py-2.5 bg-slate-800 text-white rounded-xl hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 active:scale-95 transition-all font-medium shadow-lg shadow-slate-900/10"
                    onClick={handleStartAdd}
                >
                    <Icons.Plus /> 添加
                </button>
            </div>

            {/* Tabs：窄窗口里不显示图标，也不重复上面统计里已有的数量，六个标签才放得下；还放不下就横向滚动，并把选中的滚进来 */}
            <div ref={tabBarRef} className="flex gap-0.5 sm:gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl mb-6 overflow-x-auto">
                {TABS.map(t => {
                    // 复习和故事只用一个圆点提示今天的还没做、没读，不显示欠了多少；其余 tab 显数量
                    const badge = t.id === 'review' || t.id === 'story' ? null : String(counts[t.id === 'all' ? 'total' : t.id]);
                    const waiting = t.id === 'review' ? !reviewToday.done && reviewToday.remaining > 0 && '今天的还没做' : t.id === 'story' && storyView.episode !== null && '今天的还没读';
                    return (
                        <button
                            key={t.id}
                            aria-current={activeTab === t.id ? 'true' : undefined}
                            className={`flex-1 px-1 sm:px-2 py-2 rounded-lg text-sm font-medium whitespace-nowrap transition-all ${activeTab === t.id
                                ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-sm'
                                : 'text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-300'
                                }`}
                            onClick={() => {
                                setActiveTab(t.id); setTodayFilter(false); setShowSentence(false); setSentenceData(null); setShowExpansion(false); setExpansionData(null);
                                // 点「故事」就是要读：在别处搜剩下的不留着把它挡住
                                if (t.id === 'story') setSearchQuery('');
                            }}
                        >
                            {t.icon && <span aria-hidden="true" className="hidden sm:inline">{t.icon} </span>}
                            {t.label}
                            {badge !== null && <span className={`ml-1 text-xs opacity-60 ${t.id === 'saved' ? '' : 'hidden sm:inline'}`}>{badge}</span>}
                            {waiting && (
                                <span role="img" aria-label={waiting} className="ml-1.5 inline-block w-2 h-2 rounded-full bg-amber-500 align-middle" />
                            )}
                        </button>
                    );
                })}
            </div>

            {/* Sentence Generation & Vocabulary Expansion Panel */}
            {(activeTab === 'en' || activeTab === 'de') && wordCounts[activeTab] >= 1 && (
                <div className="mb-6">
                    {!apiKey && <p className="mb-2 text-xs text-slate-500 dark:text-slate-400">组合造句和词汇拓展可在<button type="button" className="underline ml-1" onClick={() => setShowSettings(true)}>设置中启用网页 AI</button>。</p>}
                    {!showSentence && !showExpansion ? (
                        <div className="flex gap-2">
                            {/* Combined Sentence Button - requires 2+ words */}
                            <button
                                className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-gradient-to-r from-amber-50 to-orange-50 dark:from-amber-900/20 dark:to-orange-900/20 border border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-400 rounded-xl hover:from-amber-100 hover:to-orange-100 dark:hover:from-amber-900/30 dark:hover:to-orange-900/30 active:scale-[0.98] transition-all font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                                onClick={handleGenerateSentence}
                                disabled={!apiKey || !isOnline || wordCounts[activeTab] < 2}
                                title={wordCounts[activeTab] < 2 ? '需要至少2个单词' : ''}
                            >
                                <Icons.Sparkles /> 组合造句
                            </button>

                            {/* Vocabulary Expansion Button */}
                            <button
                                className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-gradient-to-r from-purple-50 to-indigo-50 dark:from-purple-900/20 dark:to-indigo-900/20 border border-purple-200 dark:border-purple-800 text-purple-700 dark:text-purple-400 rounded-xl hover:from-purple-100 hover:to-indigo-100 dark:hover:from-purple-900/30 dark:hover:to-indigo-900/30 active:scale-[0.98] transition-all font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                                onClick={() => handleVocabularyExpansion()}
                                disabled={!apiKey || !isOnline}
                            >
                                <Icons.Expand /> 词汇扩展
                            </button>
                        </div>
                    ) : showSentence ? (
                        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-4 shadow-sm">
                            <div className="flex items-center justify-between mb-3">
                                <div className="flex items-center gap-2 text-sm font-medium text-slate-600 dark:text-slate-300">
                                    <Icons.Sparkles /> 组合造句
                                </div>
                                <button
                                    className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg transition-all"
                                    onClick={() => { setShowSentence(false); setSentenceData(null); }}
                                >
                                    ✕
                                </button>
                            </div>

                            {sentenceLoading ? (
                                <div className="space-y-3">
                                    <div className="h-8 bg-gradient-to-r from-slate-100 via-slate-50 to-slate-100 dark:from-slate-700 dark:via-slate-600 dark:to-slate-700 animate-pulse rounded-lg"></div>
                                    <div className="h-16 bg-gradient-to-r from-slate-100 via-slate-50 to-slate-100 dark:from-slate-700 dark:via-slate-600 dark:to-slate-700 animate-pulse rounded-lg"></div>
                                </div>
                            ) : sentenceData ? (
                                <>
                                    {sentenceData.scene && (
                                        <div className="flex items-center gap-1.5 text-xs text-amber-600 dark:text-amber-400 mb-2">
                                            <span>📍</span>
                                            <span className="font-medium">{sentenceData.scene}</span>
                                        </div>
                                    )}

                                    <div className="flex flex-wrap gap-2 mb-3">
                                        {sentenceData.words.map((w) => (
                                            <span
                                                key={w.id}
                                                className={`px-2.5 py-1 rounded-full text-sm font-medium ${activeTab === 'en'
                                                    ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400'
                                                    : 'bg-green-50 text-green-600 dark:bg-green-900/30 dark:text-green-400'
                                                    }`}
                                            >
                                                {w.word}
                                            </span>
                                        ))}
                                    </div>

                                    <div className="p-3 bg-slate-50 dark:bg-slate-900/50 rounded-lg border border-slate-100 dark:border-slate-800 mb-3">
                                        <div className="text-base text-slate-800 dark:text-slate-200 mb-1 leading-relaxed">{sentenceData.sentence}</div>
                                        <div className="text-sm text-slate-500 dark:text-slate-400">{sentenceData.sentenceCn}</div>
                                    </div>

                                    <div className="flex gap-2">
                                        <button
                                            className="flex-1 flex items-center justify-center gap-2 px-3 py-2 bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-600 active:scale-95 transition-all text-sm font-medium"
                                            onClick={() => speakWord(sentenceData.sentence, activeTab, 'sentence', setSpeakingId, 'sentence', apiKey, (key) => setCachedKeys(prev => new Set(prev).add(key)))}
                                        >
                                            <Icons.Speaker playing={speakingId === 'sentence'} cached={cachedKeys.has(generateCacheKey(activeTab, sentenceData.sentence, 'sentence'))} /> 朗读
                                        </button>
                                        <button
                                            className={`flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg active:scale-95 transition-all text-sm font-medium ${sentenceStarred
                                                ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400'
                                                : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600'
                                                }`}
                                            onClick={() => toggleStar({
                                                sentence: sentenceData.sentence,
                                                sentenceCn: sentenceData.sentenceCn,
                                                language: activeTab as 'en' | 'de',
                                                scene: sentenceData.scene,
                                                sourceType: 'combined',
                                                sourceWords: sentenceData.words.map(w => w.word)
                                            })}
                                            disabled={savingId === sentenceData.sentence}
                                        >
                                            <Icons.Star filled={sentenceStarred} /> {sentenceStarred ? '已收藏' : '收藏'}
                                        </button>
                                        <button
                                            className="flex-1 flex items-center justify-center gap-2 px-3 py-2 bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 rounded-lg hover:bg-amber-200 dark:hover:bg-amber-900/50 active:scale-95 transition-all text-sm font-medium"
                                            onClick={handleGenerateSentence}
                                        >
                                            <Icons.Refresh /> 换一批
                                        </button>
                                    </div>
                                </>
                            ) : (
                                <div className="text-center text-slate-400 py-4">生成失败，请重试</div>
                            )}
                        </div>
                    ) : showExpansion ? (
                        /* Vocabulary Expansion Panel */
                        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-4 shadow-sm">
                            {/* Header */}
                            <div className="flex items-center justify-between mb-3">
                                <div className="flex items-center gap-2 text-sm font-medium text-purple-600 dark:text-purple-400">
                                    <Icons.Expand /> 词汇扩展
                                </div>
                                <button
                                    className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg transition-all"
                                    onClick={() => { setShowExpansion(false); setExpansionData(null); }}
                                >
                                    ✕
                                </button>
                            </div>

                            {expansionLoading ? (
                                <div className="space-y-3">
                                    <div className="h-8 bg-gradient-to-r from-slate-100 via-slate-50 to-slate-100 dark:from-slate-700 dark:via-slate-600 dark:to-slate-700 animate-pulse rounded-lg"></div>
                                    <div className="h-24 bg-gradient-to-r from-slate-100 via-slate-50 to-slate-100 dark:from-slate-700 dark:via-slate-600 dark:to-slate-700 animate-pulse rounded-lg"></div>
                                    <div className="h-24 bg-gradient-to-r from-slate-100 via-slate-50 to-slate-100 dark:from-slate-700 dark:via-slate-600 dark:to-slate-700 animate-pulse rounded-lg"></div>
                                </div>
                            ) : expansionData ? (
                                <>
                                    {/* Source Word Display */}
                                    <div className="flex items-center gap-2 mb-3 flex-wrap">
                                        <span className="text-xs text-slate-500 dark:text-slate-400">基于:</span>
                                        <span className={`px-2.5 py-1 rounded-full text-sm font-medium ${
                                            activeTab === 'en'
                                                ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400'
                                                : 'bg-green-50 text-green-600 dark:bg-green-900/30 dark:text-green-400'
                                        }`}>
                                            {expansionData.sourceWord.word}
                                        </span>
                                        <span className="text-xs text-slate-400">→</span>
                                        {expansionData.theme && <span className="text-xs px-2 py-0.5 bg-purple-50 dark:bg-purple-900/20 text-purple-600 dark:text-purple-400 rounded-full">
                                            {expansionData.theme}
                                        </span>}
                                    </div>

                                    {/* New Words List */}
                                    <div className="space-y-3 mb-4">
                                        {expansionData.items.map((item, index) => (
                                            <div
                                                key={`${index}-${item.word}`}
                                                className={`p-3 rounded-lg border transition-all cursor-pointer ${
                                                    item.selected
                                                        ? 'bg-purple-50 dark:bg-purple-900/20 border-purple-200 dark:border-purple-700'
                                                        : 'bg-slate-50 dark:bg-slate-900/50 border-slate-100 dark:border-slate-800 opacity-60'
                                                }`}
                                                onClick={() => toggleWordSelection(index)}
                                            >
                                                {/* Word Header */}
                                                <div className="flex items-start justify-between gap-2 mb-2">
                                                    <div className="flex items-start gap-2 min-w-0">
                                                        <input
                                                            type="checkbox"
                                                            aria-label={`选择 ${item.word}`}
                                                            onClick={event => event.stopPropagation()}
                                                            checked={item.selected}
                                                            onChange={() => toggleWordSelection(index)}
                                                            className="w-4 h-4 mt-1 shrink-0 rounded border-slate-300 text-purple-600 focus:ring-purple-500"
                                                        />
                                                        <span className="min-w-0 wrap-anywhere">
                                                            <span className="font-bold text-slate-800 dark:text-slate-100">{item.word}</span>{' '}
                                                            <span className="text-sm text-slate-600 dark:text-slate-300">{item.meaning}</span>
                                                        </span>
                                                    </div>
                                                    <span className="shrink-0 text-xs px-2 py-0.5 bg-slate-100 dark:bg-slate-700 text-slate-500 dark:text-slate-400 rounded-full">
                                                        {item.relationType === 'synonym' ? '近义' :
                                                         item.relationType === 'antonym' ? '反义' :
                                                         item.relationType === 'collocation' ? '搭配' :
                                                         item.relationType === 'thematic' ? '主题' : '相关'}
                                                    </span>
                                                </div>

                                                {/* Sentence */}
                                                <div className="ml-6">
                                                    <div className="text-sm text-slate-700 dark:text-slate-300 mb-1">
                                                        {item.sentence}
                                                    </div>
                                                    <div className="text-xs text-slate-500 dark:text-slate-400">
                                                        {item.sentenceCn}
                                                    </div>
                                                </div>
                                            </div>
                                        ))}
                                    </div>

                                    {/* Action Buttons */}
                                    <div className="flex gap-2">
                                        <button
                                            className="flex-1 flex items-center justify-center gap-2 px-3 py-2 bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-600 active:scale-95 transition-all text-sm font-medium"
                                            onClick={() => handleVocabularyExpansion()}
                                        >
                                            <Icons.Refresh /> 换一个词
                                        </button>
                                        <button
                                            className="flex-1 flex items-center justify-center gap-2 px-3 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg active:scale-95 transition-all text-sm font-medium disabled:opacity-50"
                                            onClick={handleAddSelectedWords}
                                            disabled={!expansionData.items.some(i => i.selected) || syncing}
                                        >
                                            <Icons.Plus /> 添加选中 ({expansionData.items.filter(i => i.selected).length})
                                        </button>
                                    </div>
                                </>
                            ) : (
                                <div className="text-center text-slate-400 py-4">扩展失败，请重试</div>
                            )}
                        </div>
                    ) : null}
                </div>
            )}

            {/* Add Form */}
            {isAdding && (
                <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-5 mb-6 shadow-sm">
                    <div className="flex flex-wrap gap-2 mb-4">
                        {/* 语言开关 */}
                        <div className="flex gap-2 bg-slate-100 dark:bg-slate-700/50 p-1 rounded-lg w-fit">
                            <button className={`px-3 py-1.5 rounded-md text-sm font-medium transition-all ${newWord.language === 'en' ? 'bg-white dark:bg-slate-600 text-blue-600 dark:text-blue-400 shadow-sm' : 'text-slate-500 hover:text-slate-700 dark:text-slate-400'}`} disabled={syncing || savingId !== null} onClick={() => handleLanguageChange('en')}>🇬🇧 英语</button>
                            <button className={`px-3 py-1.5 rounded-md text-sm font-medium transition-all ${newWord.language === 'de' ? 'bg-white dark:bg-slate-600 text-green-600 dark:text-green-400 shadow-sm' : 'text-slate-500 hover:text-slate-700 dark:text-slate-400'}`} disabled={syncing || savingId !== null} onClick={() => handleLanguageChange('de')}>🇩🇪 德语</button>
                        </div>
                        {/* 单词 / 句子 分段开关 */}
                        <div className="flex gap-2 bg-slate-100 dark:bg-slate-700/50 p-1 rounded-lg w-fit">
                            <button className={`px-3 py-1.5 rounded-md text-sm font-medium transition-all ${inputMode === 'word' ? 'bg-white dark:bg-slate-600 text-slate-800 dark:text-slate-100 shadow-sm' : 'text-slate-500 hover:text-slate-700 dark:text-slate-400'}`} disabled={syncing || savingId !== null} onClick={() => handleSwitchInputMode('word')}>单词</button>
                            <button className={`px-3 py-1.5 rounded-md text-sm font-medium transition-all ${inputMode === 'sentence' ? 'bg-white dark:bg-slate-600 text-slate-800 dark:text-slate-100 shadow-sm' : 'text-slate-500 hover:text-slate-700 dark:text-slate-400'}`} disabled={syncing || savingId !== null} onClick={() => handleSwitchInputMode('sentence')}>句子</button>
                        </div>
                    </div>
                    {!apiKey && <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">可手动填写；自动解析可在<button type="button" className="underline ml-1" onClick={() => setShowSettings(true)}>设置中启用</button>。</p>}
                    <input
                        aria-label="单词、短语或句子原文"
                        ref={inputRef}
                        disabled={syncing || savingId !== null}
                        className="w-full px-3 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:border-slate-400 dark:focus:border-slate-500 mb-2 text-slate-800 dark:text-slate-100 font-medium"
                        placeholder="输入单词、短语或句子"
                        value={newWord.word}
                        onChange={e => handleInputTextChange(e.target.value)}
                    />
                    {activeCorrection && !aiLoading && !sentenceAiLoading && (
                        <div role="status" className="mb-2 px-1 flex flex-wrap items-center gap-x-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                            {activeCorrection.kept
                                ? <span>按你输入的原样保存</span>
                                // 句子卡片里已经显示改正后的整句，这里不重复
                                : inputMode === 'sentence' ? <span>{translated ? `已译成${LANGUAGE_CONFIG[newWord.language].name}，保存下面这句` : '已改正笔误，保存下面这句'}</span>
                                    : <span>{translated ? '将保存为 ' : '已改正笔误，将保存为 '}<span className="font-semibold text-slate-800 dark:text-slate-100 wrap-anywhere">{activeCorrection.fixed}</span></span>}
                            {!translated && <button type="button" className="underline py-1" disabled={syncing || savingId !== null} onClick={() => setCorrection({ ...activeCorrection, kept: !activeCorrection.kept })}>
                                {activeCorrection.kept ? '改用改正后的写法' : '保留我输入的'}
                            </button>}
                        </div>
                    )}
                    {inputMode === 'sentence' ? (
                        <SentenceCard
                            draft={sentenceCardDraft}
                            loading={sentenceAiLoading}
                            needsConnection={sentenceNeedsConnection}
                            speaking={speakingId === 'input-sentence'}
                            cached={cachedKeys.has(generateCacheKey(sentenceDraft?.language ?? newWord.language, textToSave, 'sentence'))}
                            saving={savingId !== null}
                            savingKeywords={savingKeywords}
                            onAnalyze={apiKey && isOnline ? () => void handleSwitchInputMode('sentence', true) : undefined}
                            onSpeak={handleSpeakSentenceInput}
                            onTranslationChange={handleSentenceTranslationChange}
                            onAddKeyword={handleAddKeyword}
                            keywordStatus={draftKeywordStatus}
                            alreadySaved={alreadySaved}
                            onSave={handleSaveSentenceInput}
                            onCancel={resetAddForm}
                        />
                    ) : (
                        <>
                            {aiLoading ? (
                                <>
                                    <div className="h-10 bg-gradient-to-r from-slate-100 via-slate-50 to-slate-100 dark:from-slate-800 dark:via-slate-700 dark:to-slate-800 animate-pulse rounded-lg flex items-center px-3 text-sm text-slate-400 gap-2 mb-2"><Icons.Sparkles /> GPT 分析中...</div>
                                    <div className="h-16 bg-gradient-to-r from-slate-100 via-slate-50 to-slate-100 dark:from-slate-800 dark:via-slate-700 dark:to-slate-800 animate-pulse rounded-lg mb-2"></div>
                                </>
                            ) : (
                                <>
                                    <div className="relative mb-2">
                                        <input
                                            aria-label="中文翻译"
                                            disabled={syncing}
                                            className="w-full px-3 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:border-slate-400 dark:focus:border-slate-500 text-slate-800 dark:text-slate-100"
                                            placeholder="中文翻译"
                                            value={newWord.meaning}
                                            onChange={e => setNewWord(p => ({ ...p, meaning: e.target.value }))}
                                        />
                                        {newWord.meaning && <div className="absolute right-3 top-1/2 -translate-y-1/2 text-amber-500"><Icons.Sparkles /></div>}
                                    </div>
                                    {newWord.example && (
                                        <div className="p-3 bg-slate-50 dark:bg-slate-900/50 rounded-lg border border-slate-100 dark:border-slate-800 mb-4">
                                            <div className="text-sm text-slate-700 dark:text-slate-300 mb-1">{newWord.example}</div>
                                            <div className="text-xs text-slate-500 dark:text-slate-400">{newWord.exampleCn}</div>
                                            {newWord.etymology && <div className="mt-2 text-xs text-slate-500 dark:text-slate-400 wrap-anywhere">词源：{newWord.etymology}</div>}
                                        </div>
                                    )}
                                </>
                            )}
                            <div className="flex gap-2">
                                <button className="flex-1 flex items-center justify-center gap-2 px-4 py-2 bg-slate-800 text-white rounded-lg hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 active:scale-95 transition-all font-medium disabled:opacity-50 disabled:cursor-not-allowed" onClick={handleAddWord} disabled={!newWord.word.trim() || !newWord.meaning.trim() || aiLoading || syncing}>
                                    {syncing ? '保存中...' : '保存'}
                                </button>
                                <button className="px-4 py-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors font-medium" disabled={syncing} onClick={resetAddForm}>取消</button>
                            </div>
                        </>
                    )}
                </div>
            )}

            {!homeQuestionOff && <QuickQuestion
                visible={showQuickQuestion}
                home={homeQuestion}
                today={reviewToday}
                justSaved={justSaved}
                gradeGroup={gradeHome}
                onProgress={holdHome}
                onSkip={skipHome}
                onQuiet={quietForToday}
                onEdit={editReviewItem}
                onReject={rejectSentence}
                speakingId={speakingId}
                setSpeakingId={setSpeakingId}
                apiKey={apiKey}
                cachedKeys={cachedKeys}
                setCachedKeys={setCachedKeys}
                getCategoryClass={getCategoryClass}
                getCategoryLabel={getCategoryLabel}
            />}
            {storyWaiting && <button
                type="button"
                className="w-full mb-6 px-4 min-h-11 py-2.5 flex items-center gap-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-left text-sm text-slate-600 dark:text-slate-300 shadow-sm hover:border-amber-400 dark:hover:border-amber-500 active:scale-[0.99] transition-all"
                onClick={openStory}
            >
                <span className="min-w-0">今天的故事：《{storyView.story!.script.title}》第 {storyView.episode!.number} 集</span>
                <span className="ml-auto shrink-0 font-medium text-amber-700 dark:text-amber-400">去读</span>
            </button>}

            </>}

            {/* Word List */}
            {activeTab === 'review' ? (
                <div className={inReview ? 'flex-1 flex flex-col' : 'space-y-6'}>
                {!inReview && (legacyPendingCount > 0 || failedEventCount > 0) && <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200 space-y-2">
                    {legacyPendingCount > 0 && <p>保留了 {legacyPendingCount} 条旧版离线复习状态。它们缺少逐次作答记录，请先导出备份，再根据需要重新复习。</p>}
                    {failedEventCount > 0 && <p>有 {failedEventCount} 条练习因记录冲突或输入问题未能同步，已保留在本机，可导出检查。</p>}
                    <button type="button" className="underline px-2 py-1" onClick={async () => {
                        try {
                            const backup = { legacy: await getLegacyReviewBackup(), events: user ? await getReviewEvents(user.id) : [] };
                            const href = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
                            const anchor = document.createElement('a'); anchor.href = href; anchor.download = 'vocab-review-backup.json'; anchor.click(); setTimeout(() => URL.revokeObjectURL(href), 1000);
                        } catch { showToast('error', '导出失败，请重试'); }
                    }}>导出本机复习备份</button>
                    {failedEventCount > 0 && user && <>
                        <button type="button" className="underline px-2 py-1" onClick={async () => {
                            try { await retryFailedReviewEvents(user.id); await syncNow(); await refreshReviewFromServer(); }
                            catch { showToast('error', '重试没有完成，请稍后再试'); }
                        }}>重试同步练习</button>
                        <button type="button" className="underline px-2 py-1" onClick={async () => {
                            if (!window.confirm(`丢弃这 ${failedEventCount} 条未能同步的练习？丢弃后无法恢复，已同步的学习记录不受影响。`)) return;
                            try { await discardFailedReviewEvents(user.id); await refreshReviewFromServer(); refreshPendingCount(); }
                            catch { showToast('error', '丢弃没有完成，请重试'); }
                        }}>丢弃这些练习</button>
                    </>}
                    {legacyPendingCount > 0 && <button type="button" className="underline px-2 py-1" onClick={async () => {
                        if (!window.confirm('确认已经导出备份，并清除旧版离线复习状态？云端学习记录和新版待同步作答会保留。')) return;
                        await discardLegacyReviewBackup(); await refreshReviewFromServer();
                    }}>清理已备份的旧状态</button>}
                </div>}
                <ReviewSession
                    loading={reviewLoading}
                    totalTracked={totalTracked}
                    today={reviewToday}
                    session={reviewSession}
                    currentGroup={reviewGroup}
                    startSession={startSession}
                    startExtraSession={startExtraSession}
                    endSession={endSession}
                    gradeGroup={gradeGroup}
                    onEdit={editReviewItem}
                    onReject={rejectSentence}
                    speakingId={speakingId}
                    setSpeakingId={setSpeakingId}
                    apiKey={apiKey}
                    cachedKeys={cachedKeys}
                    setCachedKeys={setCachedKeys}
                    getCategoryClass={getCategoryClass}
                    getCategoryLabel={getCategoryLabel}
                />
                {user && !inReview && <PracticeHistoryPanel userId={user.id} />}
                </div>
            ) : <>
                {activeTab === 'story' && <div hidden={lookingUp}>
                    {storyReady ? <StorySection
                        view={storyView}
                        words={words}
                        gradeWord={gradeStoryWord}
                        keywordStatus={keywordStatus}
                        saveWord={saveStoryWord}
                        savedFrom={savedFromStory}
                        removeWord={handleDeleteWord}
                        savingKeywords={savingKeywords}
                        speakingId={speakingId}
                        setSpeakingId={setSpeakingId}
                        apiKey={apiKey}
                        cachedKeys={cachedKeys}
                        setCachedKeys={setCachedKeys}
                    /> : <div role="status" className="text-center py-16 text-sm text-slate-500 dark:text-slate-400">{wordsLoading || reviewLoading ? '正在读你的生词本…' : '没有读到你的生词，今天这一集要等它们读好了再看。'}</div>}
                </div>}
                {/* 「句子」页的语言过滤（样式对齐主 tab pills） */}
                {activeTab === 'saved' && savedSentences.length > 0 && <div className="flex gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl mb-4">
                    {[{ id: 'all' as const, label: '全部' }, { id: 'en' as const, label: '🇬🇧 英语' }, { id: 'de' as const, label: '🇩🇪 德语' }].map(f => (
                        <button
                            key={f.id}
                            aria-pressed={savedLanguageFilter === f.id}
                            className={`flex-1 py-2 rounded-lg text-sm font-medium transition-all ${savedLanguageFilter === f.id
                                ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-sm'
                                : 'text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-300'
                                }`}
                            onClick={() => setSavedLanguageFilter(f.id)}
                        >
                            {f.label}
                        </button>
                    ))}
                </div>}
                {/* 列表要直接放在页面最外层：它上面的内容变高变矮时，靠外层的尺寸重新定位 */}
                {activeTab === 'story' && !lookingUp ? null : groups.length > 0 ? <VirtualEntryList
                    groups={groups}
                    formatDate={formatDate}
                    deleteWord={handleDeleteWord}
                    editWord={editWord}
                    editSentence={editSentence}
                    speakWord={speakWord}
                    setSpeakingId={setSpeakingId}
                    speakingId={speakingId}
                    apiKey={apiKey}
                    setCachedKeys={setCachedKeys}
                    cachedKeys={cachedKeys}
                    getCategoryClass={getCategoryClass}
                    getCategoryLabel={getCategoryLabel}
                    handleRegenerate={handleRegenerate}
                    regeneratingId={regeneratingId}
                    deleteSentence={handleDeleteSentence}
                    findSaved={findSaved}
                    toggleStar={toggleStar}
                    savingId={savingId}
                    isConcealed={isConcealed}
                    keywordStatus={keywordStatus}
                    addKeyword={handleAddSavedKeyword}
                    savingKeywords={savingKeywords}
                /> : <div className="text-center py-16">
                    <div className="text-6xl text-slate-200 dark:text-slate-700 mb-4">{empty.icon}</div>
                    <div className="text-slate-500 font-medium mb-1">{empty.title}</div>
                    <div className="text-sm text-slate-400">{empty.hint}</div>
                </div>}
            </>}

            {!inReview && <div className="mt-8 text-center text-xs text-slate-400 flex items-center justify-center gap-1 pb-8">
                {isOnline ? (
                    <>
                        <Icons.Cloud /> {pendingCount > 0 ? '有待同步内容' : '云端生词本'} · 点小喇叭听发音
                    </>
                ) : (
                    <>
                        <span>📴</span> 离线模式 · 数据将在恢复网络后同步
                    </>
                )}
            </div>}

            {/* Unified Undo Toast */}
            <UndoToast
                deletedItem={deletedItem}
                onUndo={handleUndo}
                onDismiss={dismissUndo}
            />
        </div>
    );
}

export default App;
