import { useId, useMemo, useRef, useState } from 'react';
import type { SavedSentence, Word } from '../types';
import SettingsDialog from './SettingsDialog';
import { Icons } from './Icons';
import { CATEGORIES, CATEGORY_CONFIG, LANGUAGE_CONFIG } from '../constants';
import { detectAndAnalyze, getAIContent } from '../services/openai';
import { isCorrection, planSentenceEdit, planWordEdit, sentenceDraft, wordDraft, type MaterialEdit, type SentenceDraft, type WordDraft } from '../services/materialEdit';

export type EditTarget = { kind: 'word'; word: Word } | { kind: 'sentence'; sentence: SavedSentence };

interface EditDialogProps {
    target: EditTarget;
    words: Word[];
    sentences: SavedSentence[];
    apiKey: string;
    isOnline: boolean;
    /** 返回没有改成的原因；改成了返回 null。 */
    onSave: (edits: MaterialEdit[]) => Promise<string | null>;
    onClose: () => void;
}
interface FormProps<T> { draft: T; change: (patch: Partial<T>) => void; disabled: boolean }

// 底部留白：键盘跳到或打字时，输入框不会被固定的保存栏盖住。
const FIELD = 'scroll-mb-40 w-full px-3 py-2.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-base outline-none focus:border-slate-400 dark:focus:border-slate-500 text-slate-800 dark:text-slate-100 disabled:opacity-60';
const LABEL = 'block mb-1 text-xs text-slate-500 dark:text-slate-400';

function Field({ label, value, onChange, maxLength, disabled, lang, rows = 2, placeholder }: {
    label: string; value: string; onChange: (value: string) => void; maxLength: number; disabled: boolean; lang?: string; rows?: number; placeholder?: string;
}) {
    const id = useId();
    return (
        <div>
            <label htmlFor={id} className={LABEL}>{label}</label>
            <textarea id={id} lang={lang} className={`${FIELD} block resize-none field-sizing-content leading-relaxed`} rows={rows} value={value} maxLength={maxLength} disabled={disabled} placeholder={placeholder} onChange={event => onChange(event.target.value)} />
        </div>
    );
}

function WordForm({ draft, change, disabled, language }: FormProps<WordDraft> & { language: Word['language'] }) {
    return (
        <>
            <Field label="释义" value={draft.meaning} maxLength={4000} disabled={disabled} rows={1} onChange={meaning => change({ meaning })} />
            <Field label="例句" lang={language} value={draft.example} maxLength={4000} disabled={disabled} onChange={example => change({ example })} />
            <Field label="例句翻译" value={draft.exampleCn} maxLength={4000} disabled={disabled} onChange={exampleCn => change({ exampleCn })} />
            <Field label="词源" value={draft.etymology} maxLength={8000} disabled={disabled} placeholder="可以留空" onChange={etymology => change({ etymology })} />
            <div role="group" aria-label="类别">
                <span className={LABEL}>类别</span>
                <div className="flex gap-1 p-1 bg-slate-200/60 dark:bg-slate-800 rounded-lg">
                    {CATEGORIES.map(category => (
                        <button key={category || 'none'} type="button" disabled={disabled} aria-pressed={draft.category === category} onClick={() => change({ category })}
                            className={`flex-1 py-1.5 rounded-md text-sm font-medium transition-all ${draft.category === category ? 'bg-white dark:bg-slate-600 text-slate-800 dark:text-slate-100 shadow-sm' : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'}`}>
                            {CATEGORY_CONFIG[category].label || '不分类'}
                        </button>
                    ))}
                </div>
            </div>
        </>
    );
}

function RemoveButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
    return <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick} className="shrink-0 p-2.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 transition-all"><Icons.Close /></button>;
}

function SentenceForm({ draft, change, disabled, language }: FormProps<SentenceDraft> & { language: Word['language'] }) {
    const { keywords, grammar } = draft;
    const replaceAt = <T,>(items: T[], index: number, patch: Partial<T>) => items.map((item, i) => i === index ? { ...item, ...patch } : item);
    const removeAt = <T,>(items: T[], index: number) => items.filter((_, i) => i !== index);
    return (
        <>
            <Field label="中文翻译" value={draft.sentenceCn} maxLength={4000} disabled={disabled} onChange={sentenceCn => change({ sentenceCn })} />
            {keywords.length > 0 && (
                <fieldset>
                    <legend className={LABEL}>重点词</legend>
                    <div className="space-y-2">
                        {keywords.map((keyword, index) => (
                            <div key={index} className="flex items-center gap-1">
                                <input aria-label={`重点词 ${index + 1}`} lang={language} autoCapitalize="none" autoCorrect="off" className={`${FIELD} min-w-0`} value={keyword.word} maxLength={200} disabled={disabled} onChange={event => change({ keywords: replaceAt(keywords, index, { word: event.target.value }) })} />
                                <input aria-label={`重点词 ${index + 1} 的意思`} className={`${FIELD} min-w-0`} value={keyword.meaning} maxLength={1000} disabled={disabled} onChange={event => change({ keywords: replaceAt(keywords, index, { meaning: event.target.value }) })} />
                                <RemoveButton label={`删掉重点词 ${keyword.word}`} disabled={disabled} onClick={() => change({ keywords: removeAt(keywords, index) })} />
                            </div>
                        ))}
                    </div>
                </fieldset>
            )}
            {grammar.length > 0 && (
                <fieldset>
                    <legend className={LABEL}>语法点</legend>
                    <div className="space-y-3">
                        {grammar.map((entry, index) => (
                            <div key={index} className="space-y-1.5">
                                <div className="flex items-center gap-1">
                                    <input aria-label={`语法点 ${index + 1}`} className={`${FIELD} min-w-0 font-medium`} value={entry.point} maxLength={200} disabled={disabled} onChange={event => change({ grammar: replaceAt(grammar, index, { point: event.target.value }) })} />
                                    <RemoveButton label={`删掉语法点 ${entry.point}`} disabled={disabled} onClick={() => change({ grammar: removeAt(grammar, index) })} />
                                </div>
                                <textarea aria-label={`语法点 ${index + 1} 的讲解`} className={`${FIELD} block resize-none field-sizing-content leading-relaxed`} rows={2} value={entry.explanation} maxLength={2000} disabled={disabled} onChange={event => change({ grammar: replaceAt(grammar, index, { explanation: event.target.value }) })} />
                            </div>
                        ))}
                    </div>
                </fieldset>
            )}
        </>
    );
}

/** 清空的一条等于删掉；只填了一半的先提醒。 */
const filled = (first: string, second: string) => Boolean(first.trim() || second.trim());
const half = (first: string, second: string) => Boolean(first.trim()) !== Boolean(second.trim());

export default function EditDialog({ target, words, sentences, apiKey, isOnline, onSave, onClose }: EditDialogProps) {
    // 打开时的内容作为比较基准：只提交自己改过的字段，编辑期间别处的更新不受影响。
    const [opened] = useState(target);
    const [word, setWord] = useState<WordDraft | null>(() => opened.kind === 'word' ? wordDraft(opened.word) : null);
    const [sentence, setSentence] = useState<SentenceDraft | null>(() => opened.kind === 'sentence' ? sentenceDraft(opened.sentence) : null);
    const [follow, setFollow] = useState<boolean | null>(null);
    const [busy, setBusy] = useState<'save' | 'ai' | null>(null);
    const [suggested, setSuggested] = useState('');
    const [note, setNote] = useState('');
    const [message, setMessage] = useState('');
    const running = useRef(false);
    const textId = useId();

    const { language } = opened.kind === 'word' ? opened.word : opened.sentence;
    const text = word ? word.word : sentence!.sentence;
    const setText = (value: string) => { setMessage(''); setSuggested(''); if (word) setWord({ ...word, word: value }); else setSentence({ ...sentence!, sentence: value }); };
    const cleaned = useMemo(() => sentence && { ...sentence, keywords: sentence.keywords.filter(item => filled(item.word, item.meaning)), grammar: sentence.grammar.filter(item => filled(item.point, item.explanation)) }, [sentence]);
    const edits = useMemo(() => opened.kind === 'word' ? planWordEdit(opened.word, word!, words, sentences) : planSentenceEdit(opened.sentence, cleaned!, words), [opened, word, cleaned, words, sentences]);
    const others = edits.slice(1);
    const otherWords = others.filter(edit => edit.kind === 'word').length, otherSentences = others.length - otherWords;
    const places = [otherWords && `${otherWords} 个词`, otherSentences && `收藏的 ${otherSentences} 句`].filter(Boolean).join('、');
    const corrected = opened.kind === 'word' ? isCorrection(opened.word.example, word!.example) : isCorrection(opened.sentence.sentence, sentence!.sentence);
    const followAll = follow ?? corrected;

    const problem = !text.trim() ? (word ? '单词不能为空。' : '句子不能为空。')
        : word && !word.meaning.trim() ? '释义不能为空。'
            : cleaned?.keywords.some(item => half(item.word, item.meaning)) ? '重点词和它的意思都要填；不要这一条就点右边的 ✕。'
                : cleaned?.grammar.some(item => half(item.point, item.explanation)) ? '语法点和讲解都要填；不要这一条就点右边的 ✕。' : '';

    const close = () => {
        if (busy === 'save') return;
        if (edits.length > 0 && !window.confirm('放弃这次修改？')) return;
        onClose();
    };
    const once = async (kind: 'save' | 'ai', work: () => Promise<void>) => {
        if (running.current) return;
        running.current = true; setBusy(kind); setMessage(''); setNote('');
        try { await work(); }
        catch { setMessage('没有完成，内容还在这里，请再试一次。'); }
        finally { running.current = false; setBusy(null); }
    };
    const save = () => once('save', async () => {
        const reason = await onSave(followAll ? edits : edits.slice(0, 1));
        if (reason) setMessage(reason);
    });
    /** 只填进表单，看过再保存。已有的例句不动，它可能是自己记下的句子。 */
    const fill = () => once('ai', async () => {
        const input = text.trim(), suggest = (corrected?: string) => setSuggested(corrected && corrected !== input ? corrected : '');
        if (word) {
            const content = await getAIContent(input, language, apiKey, setMessage);
            if (!content) return;
            suggest(content.corrected);
            if (!content.etymology && word.etymology.trim()) setNote('AI 没有可靠的词源，原来的留着没动。');
            setWord({ ...word, meaning: content.translation || word.meaning, etymology: content.etymology || word.etymology,
                ...(word.example.trim() ? {} : { example: content.example, exampleCn: content.exampleCn }) });
            return;
        }
        const result = await detectAndAnalyze(input, apiKey, setMessage, language);
        if (!result) return;
        if (result.inputType !== 'sentence') { setMessage('AI 没有把它当成一句话，请直接修改。'); return; }
        suggest(result.corrected);
        // 单词例句和组合造句的卡片只有译文，没有重点词和语法点。
        const annotated = opened.kind === 'sentence' && opened.sentence.source_type === 'input';
        setSentence({ ...sentence!, sentenceCn: result.translation, ...(annotated ? { keywords: result.keywords, grammar: result.grammar } : {}) });
    });

    return (
        <SettingsDialog title={word ? '编辑单词' : '编辑句子'} onClose={close}>
            <form className="space-y-4" onSubmit={event => { event.preventDefault(); if (edits.length > 0 && !problem) void save(); }}>
                <div>
                    <div className="flex items-end justify-between gap-2 mb-1">
                        <label htmlFor={textId} className="text-xs text-slate-500 dark:text-slate-400">{word ? '单词' : '原句'} · {LANGUAGE_CONFIG[language].name}</label>
                        {apiKey && isOnline && (
                            <button type="button" disabled={busy !== null || !text.trim()} onClick={() => void fill()} className="inline-flex items-center gap-1 px-2 py-1 -my-1 -mr-2 rounded-lg text-xs text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 disabled:opacity-50">
                                <Icons.Sparkles /> {busy === 'ai' ? '正在填写…' : word ? '重新填释义和词源' : '重新解析这句'}
                            </button>
                        )}
                    </div>
                    {word
                        ? <input id={textId} lang={language} autoCapitalize="none" autoCorrect="off" className={`${FIELD} font-semibold`} value={text} maxLength={200} disabled={busy !== null} onChange={event => setText(event.target.value)} />
                        : <textarea id={textId} lang={language} rows={2} className={`${FIELD} block resize-none field-sizing-content leading-relaxed font-medium`} value={text} maxLength={4000} disabled={busy !== null} onChange={event => setText(event.target.value)} />}
                    {note && <p role="status" className="mt-1.5 px-1 text-xs text-slate-500 dark:text-slate-400">{note}</p>}
                    {suggested && (
                        <div role="status" className="mt-1.5 px-1 flex flex-wrap items-center gap-x-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                            <span>AI 觉得应该写成 <span lang={language} className="font-semibold text-slate-800 dark:text-slate-100 wrap-anywhere">{suggested}</span></span>
                            <button type="button" className="underline py-1" disabled={busy !== null} onClick={() => setText(suggested)}>用这个写法</button>
                        </div>
                    )}
                </div>
                {word && <WordForm draft={word} change={patch => { setMessage(''); setWord({ ...word, ...patch }); }} disabled={busy !== null} language={language} />}
                {sentence && <SentenceForm draft={sentence} change={patch => { setMessage(''); setSentence({ ...sentence, ...patch }); }} disabled={busy !== null} language={language} />}

                {/* 保存键一直看得见，不用滚到底 */}
                <div className="sticky bottom-0 -mx-5 -mb-12 px-5 pt-3 pb-[calc(1rem+env(safe-area-inset-bottom))] space-y-3 border-t border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900">
                    {others.length > 0 && (
                        <label className="flex items-start gap-2 text-sm text-slate-600 dark:text-slate-300">
                            <input type="checkbox" className="w-4 h-4 mt-0.5 shrink-0" checked={followAll} disabled={busy !== null} onChange={event => setFollow(event.target.checked)} />
                            <span>另外{otherWords ? ' ' : ''}{places}里有同样的内容，一起改</span>
                        </label>
                    )}
                    {(message || (edits.length > 0 && problem)) && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{message || problem}</p>}
                    <div className="flex gap-2">
                        <button type="submit" disabled={busy !== null || edits.length === 0 || Boolean(problem)} className="flex-1 px-4 py-2.5 bg-slate-800 text-white rounded-lg hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 active:scale-95 transition-all font-medium disabled:opacity-50 disabled:cursor-not-allowed">
                            {busy === 'save' ? '保存中…' : '保存'}
                        </button>
                        <button type="button" disabled={busy === 'save'} onClick={close} className="px-4 py-2.5 text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg transition-colors font-medium">取消</button>
                    </div>
                </div>
            </form>
        </SettingsDialog>
    );
}
