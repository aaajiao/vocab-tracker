import { describe, expect, it } from 'vitest';
import type { SavedSentence, Word } from '../types';
import { applyGrade, addDays, type ReviewGrade, type ReviewState } from './srs';
import { buildDailyPlan, estimateMinutes, givesAway, itemId, newSentenceKind, DAILY_SIZE, TRIAGE_BACKLOG_BEFORE, type DailyPlan, type DailyPlanInput } from './dailyPlan';

const TODAY = '2027-03-10';
const ZONE = 'Europe/Berlin';
const at = (day: string, time = '10:00') => `${day}T${time}:00.000Z`;
/** 上线以后存的词，不算积压。 */
const RECENT = Date.parse(at('2027-02-01'));

function word(id: string, overrides: Partial<Word> = {}): Word {
    return { id, word: 'Haus', meaning: '房子', language: 'de', example: `Das Haus ${id} ist groß.`, exampleCn: '房子很大。', category: '', date: '2027-02-01', timestamp: RECENT, ...overrides };
}
function sentence(id: string, overrides: Partial<SavedSentence> = {}): SavedSentence {
    return { id, sentence: `Ich komme gleich, ${id}.`, sentence_cn: '我马上来。', language: 'de', scene: null, source_type: 'input', source_words: [], created_at: at('2027-02-01'), ...overrides };
}
function state(id: string, overrides: Partial<ReviewState> = {}): ReviewState {
    return { wordId: id, due: '2027-03-01', intervalDays: 0, ease: 2.5, reps: 0, lapses: 0, lastReviewedAt: null, updatedAt: at('2027-03-01'), ...overrides };
}
const missed = (id: string, due: string, overrides: Partial<ReviewState> = {}) => state(id, { due, intervalDays: 1, ease: 2.3, lapses: 1, lastReviewedAt: at(addDays(due, -1)), ...overrides });
const shaky = (id: string, due: string) => state(id, { due, intervalDays: 3, ease: 2.35, reps: 1, lastReviewedAt: at(addDays(due, -3)) });
const solid = (id: string, due: string) => state(id, { due, intervalDays: 3, reps: 1, lastReviewedAt: at(addDays(due, -3)) });
const many = <T,>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));
const plan = (input: Partial<DailyPlanInput>) => buildDailyPlan({ words: [], sentences: [], states: [], today: TODAY, timezone: ZONE, ...input });
const ids = (items: DailyPlan['practice']) => items.map(itemId);
const all = (result: DailyPlan) => [...result.practice, ...result.triage];

/** 积压的旧词（上线前存的）加上一些学过的词和句子。 */
function backlog(count: number) {
    const words = many(count, (i) => word(`old-${i}`, { timestamp: TRIAGE_BACKLOG_BEFORE - (i + 1) * 60_000, language: i % 5 < 3 ? 'de' : 'en' }));
    return { words, states: words.map(({ id }) => state(id)) };
}

describe('摸底期间的一份', () => {
    it('3 道练习加 30 个旧词，不受积压多少影响', () => {
        for (const count of [60, 440]) {
            const old = backlog(count);
            const learned = many(20, (i) => word(`learned-${i}`));
            const sentences = many(10, (i) => sentence(`s-${i}`));
            const result = plan({ words: [...old.words, ...learned], sentences, states: [...old.states, ...learned.map(({ id }) => missed(id, '2027-03-09')), ...sentences.map(({ id }) => state(id))] });
            expect(result.mode).toBe('triage');
            expect(result.practice.map((item) => item.kind).sort()).toEqual(['recall', 'recall', 'sentence']);
            expect(result.triage).toHaveLength(30);
            expect(result.triage.every((item) => item.kind === 'triage')).toBe(true);
        }
    });

    it('做到一半再来只出剩下的，当天开始时还在摸底就不会中途换规则', () => {
        const old = backlog(25);
        const answered = old.states.map((entry, i) => i < 10 ? applyGrade(entry, 'known', TODAY, at(TODAY)) : entry);
        const result = plan({ words: old.words, states: answered });
        expect(result.mode).toBe('triage');
        expect(result.reviewedToday).toBe(10);
        expect(result.triage).toHaveLength(15);
        expect(ids(result.triage).some((id) => Number(id.slice(4)) < 10)).toBe(false);
        // 今天开始时定下的模式不受中途变化影响
        expect(plan({ words: old.words.slice(0, 12), states: answered, mode: 'triage' }).mode).toBe('triage');
        expect(plan({ words: old.words, states: old.states, mode: 'steady' })).toMatchObject({ mode: 'steady', triage: { length: DAILY_SIZE } });
        // 第二天剩的 15 个一次过完
        const next = plan({ words: old.words, states: answered, today: addDays(TODAY, 1) });
        expect([next.mode, next.triage.length]).toEqual(['triage', 15]);
    });

    it('小故事里答的词占满了练习的名额，还有句子可问时仍留一句，答完就没有了', () => {
        const { words: old, states } = backlog(200), told = many(3, (i) => word(`told-${i}`)), sentences = many(4, (i) => sentence(`s-${i}`));
        const input = { words: [...old, ...told], sentences, states: [...states, ...sentences.map(({ id }) => state(id)), ...told.map(({ id }) => applyGrade(missed(id, '2027-03-05'), 'known', TODAY, at(TODAY)))] };
        expect(plan(input).practice.map((item) => item.kind)).toEqual(['sentence']);
        const [asked] = plan(input).practice;
        expect(plan({ ...input, states: input.states.map((entry) => entry.wordId === itemId(asked) ? applyGrade(entry, 'known', TODAY, at(TODAY, '10:05')) : entry) }).practice).toEqual([]);
    });
    it('唯一一句能问的和答过的词是同一段原文：不再另留位置，照样做得完', () => {
        const { words: old, states } = backlog(200), line = 'Der Zug kommt gleich.', told = many(3, (i) => word(`told-${i}`, i ? {} : { example: line }));
        const run = (later: string[] = []) => {
            let current = [...states, state('s'), ...told.map(({ id }, i) => later.length && !i ? missed(id, '2027-03-05') : applyGrade(missed(id, '2027-03-05'), 'known', TODAY, at(TODAY)))], asked = 0;
            for (; asked < 60; asked++) {
                const next = all(plan({ words: [...old, ...told], sentences: [sentence('s', { sentence: line })], states: current, later }))[0];
                if (!next) break;
                current = current.map((entry) => entry.wordId === itemId(next) ? applyGrade(entry, 'known', TODAY, at(TODAY, '10:05')) : entry);
            }
            return asked;
        };
        expect(run()).toBe(30);
        // 同一段原文的那个词换到了最后：两道练习做完了，它占第三个位置
        expect(run(['word:told-0'])).toBe(31);
    });
    it('没有可练习的内容时用旧词补足，答完当天就不再出', () => {
        const old = backlog(100);
        expect(plan(old)).toMatchObject({ practice: [], triage: { length: 33 } });
        const states = old.states.map((entry, i) => i < 33 ? applyGrade(entry, i % 2 ? 'known' : 'forgot', TODAY, at(TODAY)) : entry);
        expect(all(plan({ words: old.words, states }))).toEqual([]);
        const extra = plan({ words: old.words, states, extra: true });
        expect(extra.triage).toHaveLength(33);
        expect(ids(extra.triage).some((id) => Number(id.slice(4)) < 33)).toBe(false);
    });

    it('练习里第一次忘的旧词分不清是不是新词，换设备接着答也不多不少', () => {
        const learned = many(6, (i) => word(`p-${i}`, { timestamp: TRIAGE_BACKLOG_BEFORE - 9_000_000 - i }));
        // 剩的旧词不到 30 个就一次过完，一份不到 33 题；剩几个时就是平时的一份
        for (const [left, size] of [[100, 33], [24, 27], [19, 22], [16, 19], [10, 13], [2, 8]]) for (const misses of [0, 1, 2, 3]) for (const stop of [1, 2, 4, 8, size]) {
            const old = backlog(left), words = [...old.words, ...learned];
            const start = [...old.states, ...learned.map(({ id }) => solid(id, '2027-03-09'))];
            const first = plan({ words, states: start }), states = new Map(start.map((entry) => [entry.wordId, entry]));
            let clock = Date.parse(at(TODAY));
            const answer = (items: ReturnType<typeof all>, grade: (index: number) => ReviewGrade) => items.forEach((item, index) =>
                states.set(itemId(item), applyGrade(states.get(itemId(item))!, grade(index), TODAY, new Date(clock += 9000).toISOString())));
            const done = all(first).slice(0, stop);
            expect(all(first)).toHaveLength(size);
            answer(done, (index) => index < misses ? 'forgot' : 'known');
            // 本机记得模式和要再来一遍的题；另一台设备什么都不记得
            const here = { mode: first.mode, practised: new Set(done.slice(0, misses).map(({ key }) => key)) };
            expect(all(plan({ words, states: [...states.values()], ...here }))).toHaveLength(size - stop);
            const elsewhere = plan({ words, states: [...states.values()] });
            expect(all(elsewhere)).toHaveLength(size - stop);
            answer(all(elsewhere), () => 'known');
            expect(all(plan({ words, states: [...states.values()] }))).toEqual([]);
            expect(all(plan({ words, states: [...states.values()], ...here }))).toEqual([]);
        }
    });

    it('过了零点才答的旧词、在 Codex 里多练的词，都不挤掉今天该有的题', () => {
        const learned = many(16, (i) => word(`p-${i}`, { timestamp: TRIAGE_BACKLOG_BEFORE - 9_000_000 - i })), old = backlog(100);
        const words = [...old.words, ...learned], start = [...old.states, ...learned.map(({ id }) => solid(id, '2027-03-09'))];
        const answered = (picked: string[]) => plan({ words, states: start.map((entry) => picked.includes(entry.wordId) ? applyGrade(entry, 'known', TODAY, at(TODAY)) : entry) });
        // 昨晚开始的一份，后 20 个旧词是今天答的
        const late = answered(old.words.slice(0, 20).map(({ id }) => id));
        expect([late.practice.length, late.triage.length]).toEqual([3, 10]);
        // 其中有没想起来的，也不当成今天的练习
        const start2 = new Map(start.map((entry) => [entry.wordId, entry]));
        old.words.slice(0, 20).forEach(({ id }, i) => start2.set(id, applyGrade(start2.get(id)!, i < 2 ? 'forgot' : 'known', TODAY, new Date(Date.parse(at(TODAY)) + i * 9000).toISOString())));
        const tired = plan({ words, states: [...start2.values()] });
        expect([tired.practice.length, tired.triage.length]).toEqual([3, 10]);
        // 做掉一道练习再打开：剩两道，不会突然一道都不剩
        const next = tired.practice[0], id = next.kind === 'sentence' ? next.sentence.id : next.word.id;
        start2.set(id, applyGrade(start2.get(id)!, 'known', TODAY, new Date(Date.parse(at(TODAY)) + 3_600_000).toISOString()));
        const again = plan({ words, states: [...start2.values()] });
        expect([again.practice.length, again.triage.length]).toEqual([2, 10]);
        const codex = answered(learned.slice(0, 10).map(({ id }) => id));
        expect([codex.practice.length, codex.triage.length]).toEqual([0, 30]);
    });

    it('旧词快过完时，题数顺着接到平时的一份，新存的词不混进来', () => {
        const recent = many(12, (i) => word(`new-${i}`)), learned = many(6, (i) => word(`p-${i}`));
        const size = (left: number) => {
            const old = backlog(left);
            const result = plan({ words: [...old.words, ...recent, ...learned], states: [...old.states, ...recent.map(({ id }) => state(id)), ...learned.map(({ id }) => missed(id, '2027-03-09'))] });
            if (result.mode === 'triage' && left < 30) expect(ids(result.triage).every((id) => id.startsWith('old-'))).toBe(true);
            return [result.mode, all(result).length];
        };
        expect([31, 30, 29, 20, 19, 8, 7, 6, 5].map(size)).toEqual([['triage', 33], ['triage', 33], ['triage', 32], ['triage', 23], ['triage', 22], ['triage', 11], ['triage', 10], ['steady', 10], ['steady', 10]]);
    });

    it('旧词共用例句、或没有到期的练习时，最后几天的一份也不会少于平时的题数', () => {
        const old = backlog(12), recent = many(12, (i) => word(`new-${i}`)), learned = many(10, (i) => word(`p-${i}`));
        const states = [...old.states, ...recent.map(({ id }) => state(id))];
        const idle = plan({ words: [...old.words.slice(0, 7), ...recent], states });
        expect([idle.mode, all(idle).length]).toEqual(['triage', DAILY_SIZE]);
        // 12 个旧词来自两句话：每句一天只出一个，其余多练几题
        const words = [...old.words.map((entry, i) => ({ ...entry, example: `Satz ${i % 2}.` })), ...recent, ...learned];
        const shared = plan({ words, states: [...states, ...learned.map(({ id }) => missed(id, '2027-03-09'))] });
        expect([shared.practice.length, shared.triage.length]).toEqual([DAILY_SIZE - 2, 2]);
        const bare = plan({ words, states: [...states, ...learned.map(({ id }) => solid(id, '2027-04-01'))] });
        expect([bare.practice.length, bare.triage.length]).toEqual([0, DAILY_SIZE]);
    });

    it('旧词过完后再来一份，是平时的份量', () => {
        const old = backlog(15), recent = many(40, (i) => word(`new-${i}`));
        const answered = old.states.map((entry) => applyGrade(entry, 'known', TODAY, at(TODAY)));
        const input = { words: [...old.words, ...recent], states: [...answered, ...recent.map(({ id }) => state(id))], mode: 'triage' as const };
        expect(all(plan({ ...input, extra: true }))).toHaveLength(DAILY_SIZE);
        expect(plan({ ...input, words: [...backlog(60).words, ...recent], states: [...answered, ...backlog(60).states.slice(15), ...input.states.slice(15)], extra: true }).triage).toHaveLength(33);
    });

    it('昨晚的一份过了零点，今天只有整句到期：答完一句就少一题', () => {
        const old = backlog(24), sentences = many(6, (i) => sentence(`s-${i}`));
        const states = new Map([...old.states.map((entry, i) => i < 4 ? applyGrade(entry, i ? 'known' : 'forgot', TODAY, at(TODAY, `00:0${i}`)) : entry), ...sentences.map(({ id }) => state(id))].map((entry) => [entry.wordId, entry]));
        const now = () => plan({ words: old.words, sentences, states: [...states.values()], mode: 'triage' });
        for (let left = all(now()).length, minute = 10; left > 0; minute++) {
            const id = itemId(all(now())[0]); states.set(id, applyGrade(states.get(id)!, 'known', TODAY, at(TODAY, `10:${minute}`)));
            expect(all(now())).toHaveLength(--left);
        }
    });

    it('上线后存的词再多也不会重新进入摸底', () => {
        const words = many(80, (i) => word(`new-${i}`));
        expect(plan({ words, states: words.map(({ id }) => state(id)) }).mode).toBe('steady');
    });
});

describe('平时的一份', () => {
    const learned = many(12, (i) => word(`miss-${i}`)), firm = many(5, (i) => word(`solid-${i}`)), fresh = many(9, (i) => word(`fresh-${i}`, { timestamp: RECENT + i }));
    const sentences = many(6, (i) => sentence(`s-${i}`));
    const states = [...learned.map(({ id }, i) => i % 2 ? missed(id, '2027-03-05') : shaky(id, '2027-03-05')), ...firm.map(({ id }) => solid(id, '2027-03-02')), ...fresh.map(({ id }) => state(id)),
        ...sentences.map(({ id }, i) => i < 3 ? missed(id, '2027-03-08') : state(id))];
    const words = [...learned, ...firm, ...fresh];

    it('换掉的题仍算在今天这一份里，排在最后，不会被别的挤掉', () => {
        const first = plan({ words, sentences, states });
        for (const skipped of all(first)) {
            // 换掉这一题，答完另外三题后再看剩下的
            let now = states;
            for (let answered = 1; answered <= 3; answered++) {
                const next = all(plan({ words, sentences, states: now, later: [skipped.key] })).find(({ key }) => key !== skipped.key)!;
                now = now.map((entry) => entry.wordId === itemId(next) ? applyGrade(entry, 'known', TODAY, at(TODAY, `1${answered}:00`)) : entry);
                const left = plan({ words, sentences, states: now, later: [skipped.key] });
                expect(all(left)).toHaveLength(DAILY_SIZE - answered);
                expect((skipped.kind === 'triage' ? left.triage : left.practice).at(-1)!.key).toBe(skipped.key);
            }
        }
        // 再来一份时不管上一份换掉了什么
        expect(ids(all(plan({ words, sentences, states, later: ['word:miss-1'], extra: true })))).toEqual(ids(all(plan({ words, sentences, states, extra: true }))));
    });

    it('记牢的那个嫌太容易换掉，接着问还在学的，不会再来一个记牢的', () => {
        const later: string[] = [];
        for (let skip = 0; skip < 4; skip++) {
            const result = plan({ words, sentences: [], states, later });
            expect(all(result)).toHaveLength(DAILY_SIZE); expect(ids(all(result)).filter((id) => id.startsWith('solid'))).toHaveLength(1);
            later.push(all(result)[0].key);
        }
        expect(later.filter((key) => key.startsWith('word:solid'))).toHaveLength(1);
    });

    it('10 题：3 个新词、2 个整句、1 个记牢的，其余给还在学的', () => {
        const result = plan({ words, sentences, states });
        expect(all(result)).toHaveLength(DAILY_SIZE);
        // 最近存的两个，加上存得最久的一个
        expect(ids(result.triage)).toEqual(['fresh-8', 'fresh-7', 'fresh-0']);
        expect(ids(result.practice).filter((id) => id.startsWith('solid'))).toHaveLength(1);
        expect(ids(result.practice)[0]).toMatch(/^solid/);
        // 一句到期的，一句没问过的
        const asked = result.practice.filter((item) => item.kind === 'sentence').map(itemId);
        expect(asked).toHaveLength(2);
        expect(asked.filter((id) => Number(id.slice(2)) < 3)).toHaveLength(1);
        expect(ids(result.practice).filter((id) => id.startsWith('miss'))).toHaveLength(4);
    });

    it('先在小故事里答了几个还在学的，记牢的那一个今天还会出；答过它就不再出第二个', () => {
        const isSolid = (id: string) => id.startsWith('solid');
        const after = (answered: string[], grade: ReviewGrade = 'known') => states.map((entry) => answered.includes(entry.wordId) ? applyGrade(entry, grade, TODAY, at(TODAY)) : entry);
        const learning = states.map(({ wordId }) => wordId).filter((id) => id.startsWith('miss')).slice(0, 4);
        expect(ids(plan({ words, sentences, states: after(learning) }).practice).filter(isSolid)).toHaveLength(1);
        const first = ids(plan({ words, sentences, states }).practice).find(isSolid)!;
        for (const grade of ['known', 'forgot'] as const) expect(ids(plan({ words, sentences, states: after([first], grade), practised: new Set([`word:${first}`]) }).practice).filter(isSolid)).toEqual([]);
    });
    it('首页一题一题地问，没有句子可问时新词也照样轮得到；记牢的每次都答「模糊」也只问一个', () => {
        const ask = (saved: SavedSentence[], grade: ReviewGrade) => {
            const seen: string[] = [];
            let current = states, solidAsked = false;
            for (;;) {
                const next = all(plan({ words, sentences: saved, states: current, solidAsked }))[0];
                if (!next || seen.length > 20) return seen;
                const id = itemId(next); seen.push(id);
                solidAsked ||= id.startsWith('solid');
                current = current.map((entry) => entry.wordId === id ? applyGrade(entry, grade, TODAY, at(TODAY)) : entry);
            }
        };
        const kinds = (seen: string[]) => ['solid', 'miss', 'fresh', 's-'].map((kind) => seen.filter((id) => id.startsWith(kind)).length);
        expect(kinds(ask([], 'known'))).toEqual([1, 6, 3, 0]); expect(kinds(ask(sentences.slice(0, 1), 'known'))).toEqual([1, 5, 3, 1]);
        for (const grade of ['fuzzy', 'known'] as const) expect(kinds(ask(sentences, grade))).toEqual([1, 4, 3, 2]);
    });
    it('一边做一边重新出题，合计仍是 10 题且不重复', () => {
        const seen: string[] = [];
        let current = states;
        for (;;) {
            const next = all(plan({ words, sentences, states: current }))[0];
            if (!next) break;
            seen.push(itemId(next));
            current = current.map((entry) => entry.wordId === itemId(next) ? applyGrade(entry, 'known', TODAY, at(TODAY)) : entry);
        }
        expect(seen).toHaveLength(DAILY_SIZE);
        expect(new Set(seen).size).toBe(DAILY_SIZE);
    });

    it('同一句原文一天只出一个，其余改天再来，题数照样补足', () => {
        const line = 'Der Kompromiss war trotzdem gut.';
        const pair = [word('a', { word: 'der Kompromiss', example: line, language: 'de' }), word('b', { word: 'trotzdem', example: ` ${line} ` })];
        const saved = [sentence('line', { sentence: line }), sentence('empty')];
        const base = [...pair.map(({ id }) => missed(id, '2027-03-09')), ...saved.map(({ id }) => state(id))];
        const group = (items: DailyPlan['practice']) => ids(items).filter((id) => ['a', 'b', 'line'].includes(id));
        const mixed = plan({ words: [...words, ...pair], sentences: saved, states: [...states, ...base] });
        expect(all(mixed)).toHaveLength(DAILY_SIZE);
        expect(group(all(mixed))).toEqual(['line']);
        // 只剩这几个时也不硬凑；今天已经答过其中一个，另外两个今天都不再出
        expect(group(all(plan({ words: pair, sentences: saved, states: base })))).toEqual(['line']);
        const answered = base.map((entry) => entry.wordId === 'a' ? applyGrade(entry, 'known', TODAY, at(TODAY)) : entry);
        expect(group(all(plan({ words: pair, sentences: saved, states: answered })))).toEqual([]);
        expect(group(all(plan({ words: pair, sentences: saved, states: answered, extra: true })))).toEqual([]);
        expect(group(all(plan({ words: pair, sentences: saved, states: answered, today: addDays(TODAY, 1) })))).toHaveLength(1);
        // 没有例句的词不算同一句
        const plain = many(3, (i) => word(`plain-${i}`, { example: '' }));
        const plainStates = plain.map(({ id }) => missed(id, '2027-03-09'));
        expect(all(plan({ words: plain, states: plainStates }))).toHaveLength(3);
        expect(all(plan({ words: plain, states: [applyGrade(plainStates[0], 'known', TODAY, at(TODAY)), ...plainStates.slice(1)] }))).toHaveLength(2);
    });

    it('某一类不够时由其他内容补足，都没有时不硬凑', () => {
        expect(all(plan({ words: fresh, states }))).toHaveLength(9);
        expect(all(plan({ words: [...firm, ...fresh], states }))).toHaveLength(10);
        expect(all(plan({ words: [], sentences, states }))).toHaveLength(6);
        expect(all(plan({ words: firm.slice(0, 2), states }))).toHaveLength(2);
        expect(all(plan({}))).toEqual([]);
    });

    it('当天存的和尚未同步的不出题，没有状态的不当成新词', () => {
        // 柏林时间 3 月 10 日 00:30
        const today = word('today', { timestamp: Date.parse(at('2027-03-09', '23:30')) });
        const yesterday = word('yesterday', { timestamp: Date.parse(at('2027-03-09', '22:30')) });
        const result = plan({ words: [today, yesterday, word('pending'), word('unknown')], pendingWordIds: new Set(['pending']), states: [state('today'), state('yesterday'), state('pending')],
            sentences: [sentence('s-today', { created_at: at(TODAY, '08:00') }), sentence('s-unknown'), sentence('s-blank', { sentence_cn: ' ' })] });
        expect(ids(all(result))).toEqual(['yesterday']);
        const early = plan({ sentences: [sentence('s-today', { created_at: at(TODAY, '08:00') }), sentence('s-blank', { sentence_cn: ' ' })], states: [state('s-today'), state('s-blank')] });
        expect(all(early)).toEqual([]);
    });

    it('没到期的只在主动多练时提前拿出来', () => {
        const later = many(14, (i) => word(`later-${i}`));
        const laterStates = later.map(({ id }, i) => solid(id, addDays(TODAY, i + 4)));
        expect(all(plan({ words: later, states: laterStates }))).toEqual([]);
        expect(ids(plan({ words: later, states: laterStates, extra: true }).practice)).toEqual(many(10, (i) => `later-${i}`));
    });

    it('答对过且例句里有这个词才出填空', () => {
        const kindOf = (value: Word, entry: ReviewState) => plan({ words: [value], states: [entry] }).practice[0].kind;
        expect(kindOf(word('a'), missed('a', '2027-03-05'))).toBe('recall');
        expect(kindOf(word('a'), shaky('a', '2027-03-05'))).toBe('cloze');
        expect(kindOf(word('a', { word: 'das Haus' }), shaky('a', '2027-03-05'))).toBe('cloze');
        expect(kindOf(word('a', { example: 'Die Häuser sind groß.' }), shaky('a', '2027-03-05'))).toBe('recall');
        expect(kindOf(word('a', { example: '' }), shaky('a', '2027-03-05'))).toBe('recall');
    });

    it('长句排在短句后面', () => {
        const long = sentence('long', { sentence: many(15, () => 'Wort').join(' '), created_at: at('2027-03-01') });
        const result = plan({ sentences: [long, sentence('short-1'), sentence('short-2')], states: ['long', 'short-1', 'short-2'].map((id) => state(id)) });
        expect(ids(result.practice)).toEqual(['short-1', 'short-2', 'long']);
    });
});

describe('换成新句子来问', () => {
    const value = word('haus', { example: 'Das Wort haus steht hier.' });
    const kindAfter = (kind: 'recall' | 'cloze' | 'triage', reps: number) => newSentenceKind({ key: 'word:haus', kind, word: value }, state('haus', { reps }));
    it('没答对过的先看词想意思，答对过的填空，连续答对三次后说整句', () => {
        expect([0, 1, 2, 3, 8].map((reps) => kindAfter('cloze', reps))).toEqual([null, 'gap', 'gap', 'say', 'say']);
        // 原来的例句里找不到这个词时也能用新句子
        expect(kindAfter('recall', 1)).toBe('gap');
    });
    it('摸底和整句不换', () => {
        expect(kindAfter('triage', 3)).toBeNull();
        expect(newSentenceKind({ key: 'sentence:s', kind: 'sentence', sentence: sentence('s') }, state('s', { reps: 3 }))).toBeNull();
        expect(newSentenceKind({ key: 'word:haus', kind: 'cloze', word: value }, undefined)).toBeNull();
    });
});

describe('长期表现', () => {
    /** 每天照着出题并作答，返回每天的题目。 */
    function simulate(days: number, words: Word[], sentences: SavedSentence[], initial: ReviewState[], answer: (id: string, day: number) => ReviewGrade) {
        const states = new Map(initial.map((entry) => [entry.wordId, entry]));
        const history: DailyPlan[] = [];
        for (let day = 0; day < days; day++) {
            const today = addDays(TODAY, day);
            const result = plan({ words, sentences, states: [...states.values()], today });
            for (const item of all(result)) states.set(itemId(item), applyGrade(states.get(itemId(item))!, answer(itemId(item), day), today, at(today)));
            history.push(result);
        }
        return history;
    }

    it('旧词里两种语言按比例一起过完，不会最后几天只剩一种', () => {
        const words = many(300, (i) => word(`old-${i}`, { timestamp: TRIAGE_BACKLOG_BEFORE - (i + 1) * 60_000, language: i % 10 < 4 ? 'de' : 'en' }));
        const days = simulate(9, words, [], words.map(({ id }) => state(id)), () => 'known');
        for (const day of days) {
            const german = day.triage.filter((item) => item.kind !== 'sentence' && item.word.language === 'de').length;
            // 第一天还没有练过的词，多出来的 3 个补练习的位置
            expect(day.practice.length + day.triage.length).toBe(33);
            expect(german).toBeGreaterThanOrEqual(11);
            expect(german).toBeLessThanOrEqual(13);
        }
    });

    it('忘过的词再多，每一个最终都会排到', () => {
        const words = many(60, (i) => word(`w-${i}`, { language: i % 7 === 0 ? 'en' : 'de' }));
        // 一直答不对的词不断回到队列，旧的仍要有机会
        const history = simulate(90, words, [], words.map(({ id }, i) => missed(id, addDays('2027-01-01', i % 30))), (id) => Number(id.slice(2)) % 3 ? 'known' : 'forgot');
        const seen = new Set(history.flatMap((day) => ids(all(day))));
        expect(seen.size).toBe(60);
    });

    it('昨天没想起来的，今天最先再见', () => {
        const words = many(30, (i) => word(`w-${i}`));
        const states = words.map(({ id }, i) => missed(id, i === 17 ? TODAY : '2027-02-20', i === 17 ? { lastReviewedAt: at('2027-03-09') } : {}));
        expect(ids(plan({ words, states }).practice)[0]).toBe('w-17');
    });

    it('德语和英语大约 6:4，缺一种时由另一种补上', () => {
        const words = many(400, (i) => word(`w-${i}`, { language: i % 2 ? 'en' : 'de' }));
        const history = simulate(20, words, [], words.map(({ id }) => missed(id, '2027-03-01')), () => 'known');
        const items = history.flatMap(all);
        const german = items.filter((item) => item.kind !== 'sentence' && item.word.language === 'de').length;
        expect(items).toHaveLength(200);
        expect(german / items.length).toBeCloseTo(0.6, 1);
        const english = words.filter((entry) => entry.language === 'en');
        expect(all(plan({ words: english, states: english.map(({ id }) => missed(id, '2027-03-01')) }))).toHaveLength(10);
    });

    it('半年没碰，回来仍是 10 题', () => {
        const words = many(300, (i) => word(`w-${i}`));
        expect(all(plan({ words, states: words.map(({ id }) => shaky(id, '2026-09-01')) }))).toHaveLength(10);
    });
});

it('时间按练习和摸底分别估算', () => {
    expect(estimateMinutes(3, 30)).toBe(3);
    expect(estimateMinutes(7, 3)).toBe(4);
    expect(estimateMinutes(1, 0)).toBe(1);
});

it('列表里会露出答案的：题目本身，用同一句例句的，和重点词里写着这个词的句子', () => {
    const asked = word('a', { example: 'Das Haus ist groß.' }), item = { key: 'word:a', kind: 'cloze' as const, word: asked };
    expect(givesAway(item, asked)).toBe(true);
    expect(givesAway(item, word('b', { example: ' Das Haus ist groß. ' }))).toBe(true);
    expect(givesAway(item, sentence('s', { sentence: 'Das Haus ist groß.' }))).toBe(true);
    expect(givesAway(item, word('c', { word: 'Baum' }))).toBe(false);
    // 都没有例句不算同一句
    expect(givesAway({ ...item, word: word('a', { example: '' }) }, word('d', { word: 'Baum', example: '' }))).toBe(false);
    // 句子卡片上直接写着重点词的意思
    const listed = sentence('k', { sentence: 'Wir suchen ein Haus.', language: asked.language, keywords: [{ word: ` ${asked.word.toUpperCase()}`, meaning: '房子' }] });
    expect(givesAway(item, listed)).toBe(true);
    expect(givesAway(item, { ...listed, language: asked.language === 'de' ? 'en' : 'de' })).toBe(false);
    expect(givesAway(item, { ...listed, keywords: undefined })).toBe(false);
    // 重点词带冠词，查词存的不带；组合造句用到了这个词；自己又输入过一遍这句例句，差一个句号
    const noun = { ...item, word: word('n', { word: 'Zutat', language: 'de', example: 'Welche Zutat fehlt?' }) };
    expect(givesAway(noun, sentence('z', { sentence: 'Die Zutaten sind da.', language: 'de', keywords: [{ word: 'die Zutat', meaning: '配料' }] }))).toBe(true);
    expect(givesAway(noun, sentence('c', { sentence: 'Die Zutaten sind da.', language: 'de', source_type: 'combined', source_words: ['Zutat', 'gemütlich'] }))).toBe(true);
    expect(givesAway(item, sentence('t', { sentence: 'das Haus ist groß' }))).toBe(true);
    // 同一个名词带冠词又存了一遍
    expect(givesAway(noun, word('m', { word: 'die Zutat', language: 'de', example: 'Noch eine Zutat.' }))).toBe(true); expect(givesAway(noun, word('o', { word: 'die Zutaten', language: 'de' }))).toBe(false);
    expect(givesAway({ key: 'sentence:x', kind: 'sentence', sentence: sentence('x', { sentence: 'Ein anderer Satz.' }) }, listed)).toBe(false);
});
