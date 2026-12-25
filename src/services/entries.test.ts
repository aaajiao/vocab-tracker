import { describe, expect, it } from 'vitest';
import type { SavedSentence, Word } from '../types';
import { countEntries, findSentence, groupEntries, type EntryFilter } from './entries';
import { exportMarkdown } from './exportMarkdown';

const TODAY = '2027-03-10';
/** 当地时间某天几点。 */
const at = (date: string, time = '12:00') => new Date(`${date}T${time}:00`);
const word = (id: string, value: Partial<Word> = {}): Word => ({ id, word: id, meaning: `${id} 的意思`, language: 'de', example: '', exampleCn: '', category: 'daily', date: '2027-03-01', timestamp: at(value.date ?? '2027-03-01').getTime(), ...value });
const sentence = (id: string, value: Partial<SavedSentence> = {}): SavedSentence => ({ id, sentence: `Satz ${id}.`, sentence_cn: `句子 ${id}`, language: 'de', scene: null, source_type: 'input', source_words: [], keywords: [], grammar: [], created_at: at('2027-03-01').toISOString(), ...value });
const list = (words: Word[], sentences: SavedSentence[], filter: Partial<EntryFilter> = {}) =>
    groupEntries(words, sentences, { tab: 'all', today: TODAY, ...filter }).map(({ date, title, entries }) => [title ?? date, entries.map(({ id }) => id).join(' ')]);

describe('同一句话', () => {
    it('按语言查；空的内容不会对上任何一句', () => {
        const saved = [sentence('a', { sentence: 'Alles gut.' })];
        expect(findSentence(saved, 'alles gut')?.id).toBe('a'); expect(findSentence(saved, 'alles gut', 'de')?.id).toBe('a');
        expect(findSentence(saved, 'alles gut', 'en')).toBeUndefined(); expect(findSentence(saved, ' ')).toBeUndefined();
    });
});

describe('列表', () => {
    const words = [word('Haus', { date: '2027-03-10', timestamp: at('2027-03-10', '08:00').getTime() }), word('Baum'), word('tree', { language: 'en', date: '2027-02-01' })];
    const sentences = [sentence('neu', { created_at: at('2027-03-10', '09:00').toISOString() }), sentence('alt', { created_at: at('2027-02-20').toISOString() }), sentence('english', { language: 'en' })];

    it('单词和句子按存的那天排在一起，当天新的在前', () => {
        expect(list(words, sentences)).toEqual([['2027-03-10', 'neu Haus'], ['2027-03-01', 'Baum english'], ['2027-02-20', 'alt'], ['2027-02-01', 'tree']]);
        expect(list(words, sentences, { tab: 'en' })).toEqual([['2027-03-01', 'english'], ['2027-02-01', 'tree']]);
        expect(list(words, sentences, { todayOnly: true })).toEqual([['2027-03-10', 'neu Haus']]);
    });
    it('按当地日期归到那一天，深夜存的不会算到第二天', () => {
        expect(list([], [sentence('spät', { created_at: at('2027-03-09', '23:59').toISOString() }), sentence('früh', { created_at: at('2027-03-10', '00:01').toISOString() })])).toEqual([['2027-03-10', 'früh'], ['2027-03-09', 'spät']]);
    });
    it('句子页只列句子，可以再按语言筛', () => {
        expect(list(words, sentences, { tab: 'saved' })).toEqual([['2027-03-10', 'neu'], ['2027-03-01', 'english'], ['2027-02-20', 'alt']]);
        expect(list(words, sentences, { tab: 'saved', sentenceLanguage: 'en' })).toEqual([['2027-03-01', 'english']]);
        // 语言筛选只管句子页
        expect(list(words, sentences, { tab: 'de', sentenceLanguage: 'en' })).toHaveLength(3);
    });
    it('收藏的单词例句已经在那个词的卡片上，不重复列；自己输入的同一句照常列', () => {
        const host = [word('Bus', { example: 'Der Bus kommt gleich.' })];
        const starred = sentence('star', { sentence: 'Der Bus kommt gleich.', source_type: 'word' });
        expect(list(host, [starred])).toEqual([['2027-03-01', 'Bus']]);
        expect(list(host, [{ ...starred, source_type: 'input' }])).toEqual([['2027-03-01', 'Bus star']]);
        expect(list(host, [starred], { tab: 'saved' })).toEqual([['2027-03-01', 'star']]);
        // 换过例句或删掉了那个词，这一句就要自己列出来
        expect(list([word('Bus', { example: 'Ein anderer Satz.' })], [starred])).toEqual([['2027-03-01', 'Bus star']]);
        // 搜到了句子，但那个词不在结果里
        expect(list(host, [starred], { query: 'kommt gleich' })).toEqual([['句子', 'star']]);
        expect(list(host, [starred], { query: 'bus' })).toEqual([['2027-03-01', 'Bus']]);
    });
    it('数量和点进去看到的条数一致', () => {
        const all = [...sentences, sentence('star', { sentence: 'Der Bus kommt gleich.', source_type: 'word' })], host = [...words, word('Bus', { example: 'Der Bus kommt gleich.' })];
        const counts = countEntries(host, all, TODAY);
        expect(counts).toEqual({ total: 7, en: 2, de: 5, today: 2, saved: 4 });
        const shown = (filter: Partial<EntryFilter>) => groupEntries(host, all, { tab: 'all', today: TODAY, ...filter }).reduce((sum, { entries }) => sum + entries.length, 0);
        expect([shown({}), shown({ tab: 'en' }), shown({ tab: 'de' }), shown({ todayOnly: true }), shown({ tab: 'saved' })]).toEqual([counts.total, counts.en, counts.de, counts.today, counts.saved]);
    });
    it('不改动传进来的数组', () => {
        const before = [...sentences]; list(words, sentences); list(words, sentences, { query: 'satz' }); expect(sentences).toEqual(before);
    });
});

describe('搜索', () => {
    const words = [word('die Sorge', { meaning: '担心；忧虑' }), word('Haus', { meaning: 'IT 术语; 房子' })];
    const sentences = [
        sentence('sorgen', { sentence: 'Mach dir keine Sorgen', sentence_cn: '别担心，会好的。', keywords: [{ word: 'sich Sorgen machen', meaning: '操心' }] }),
        sentence('nase', { sentence: 'Ich habe die Nase voll!', sentence_cn: '我受够了！', created_at: at('2027-03-05').toISOString() }),
        sentence('combined', { sentence: 'We are on our way.', sentence_cn: '我们在路上。', language: 'en', source_type: 'combined', source_words: ['underway'] }),
    ];
    const found = (query: string, filter: Partial<EntryFilter> = {}) => list(words, sentences, { query, ...filter });

    it('单词在前，搜到的句子合成一段放在后面', () => {
        expect(found('sorge')).toEqual([['2027-03-01', 'die Sorge'], ['句子', 'sorgen']]);
        expect(found('担心')).toEqual([['2027-03-01', 'die Sorge'], ['句子', 'sorgen']]);
        expect(found('我')).toEqual([['句子', 'nase combined']]);
    });
    it('整句贴进来，差标点和大小写也能搜到', () => {
        for (const query of ['Mach dir keine Sorgen.', ' mach  dir keine sorgen ', '别担心,会好的', '别担心会好的']) expect(found(query)).toEqual([['句子', 'sorgen']]);
        expect(found('die nase voll')).toEqual([['句子', 'nase']]);
    });
    it('重点词、重点词的意思和组合造句用到的词也能搜到那句话', () => {
        expect(found('操心')).toEqual([['句子', 'sorgen']]); expect(found('underway')).toEqual([['句子', 'combined']]);
    });
    it('标签和语言照样起作用，句子页仍按日期排', () => {
        expect(found('我', { tab: 'en' })).toEqual([['句子', 'combined']]);
        expect(found('我', { tab: 'saved' })).toEqual([['2027-03-05', 'nase'], ['2027-03-01', 'combined']]);
        expect(found('sorge', { tab: 'saved' })).toEqual([['2027-03-01', 'sorgen']]);
        expect(found('我', { tab: 'saved', sentenceLanguage: 'de' })).toEqual([['2027-03-05', 'nase']]);
    });
    it('单词忽略首尾空格和大小写，手机输入法补的空格不会让已有的词消失', () => {
        for (const query of ['haus ', ' HAUS', 'it 术语 ']) expect(found(query)).toEqual([['2027-03-01', 'Haus']]);
        expect(found('   ')).toEqual(list(words, sentences)); expect(found('zzz')).toEqual([]);
    });
    it('写了撇号就照着找，不会搜出一堆不相干的；没写也找得到；C# 这类符号留着', () => {
        const saved = [["I'm late.", 'im'], ['Ich bin im Haus.', 'haus'], ['The time is right.', 'time'], ['It’s fine.', 'fine'], ['He waits here.', 'waits'], ['Wir lernen C#.', 'c'], ['Der Computer ist aus.', 'aus']].map(([text, id]) => sentence(id, { sentence: text }));
        const hits = (query: string) => list([], saved, { query }).flatMap(([, ids]) => String(ids).split(' '));
        expect(hits("I'm")).toEqual(['im']); expect(hits('i’m late')).toEqual(['im']); expect(hits("it's")).toEqual(['fine']); expect(hits('its fine')).toEqual(['fine']);
        expect(hits("'Ich bin im Haus'")).toEqual(['haus']); expect(hits('c#')).toEqual(['c']);
        // 符号两边的空格写法不一，都找得到
        const signs = [sentence('percent', { sentence: 'Die Preise sind um 10 % gestiegen.' }), sentence('or', { sentence: 'Bar und/oder mit Karte.' })];
        expect(list([], signs, { query: 'um 10% gestiegen' })).toEqual([['句子', 'percent']]); expect(list([], signs, { query: 'und oder' })).toEqual([['句子', 'or']]);
    });
    it('只搜标点时按原样找，不会列出全部', () => {
        expect(found('!')).toEqual([['句子', 'nase']]); expect(found('?')).toEqual([]);
    });
});

describe('导出', () => {
    it('单词和句子按日期写在一起，收藏的例句不重复写', () => {
        const text = exportMarkdown([word('Bus', { example: 'Der Bus kommt gleich.', exampleCn: '公交车快来了。', etymology: '来自 Omnibus' })], [
            sentence('star', { sentence: 'Der Bus kommt gleich.', source_type: 'word' }),
            sentence('own', { sentence: 'Ich bin spät dran.', sentence_cn: '我要迟到了。', scene: '日常', keywords: [{ word: 'spät dran sein', meaning: '快迟到' }], grammar: [{ point: '系动词', explanation: '变位' }], created_at: at('2027-03-02').toISOString() }),
        ], at(TODAY));
        expect(text).toContain('共 1 词、1 句');
        expect(text.indexOf('2027年3月2日')).toBeLessThan(text.indexOf('2027年3月1日'));
        expect(text).toContain('### Ich bin spät dran.　`句子`　`日常`\n- **翻译**：我要迟到了。　_(德语)_\n- **重点词**：spät dran sein（快迟到）\n- **语法**：系动词：变位\n');
        expect(text).toContain('### Bus　`日常`\n- **释义**：Bus 的意思　_(德语)_\n- **例句**：Der Bus kommt gleich.\n- **例句翻译**：公交车快来了。\n- **词源**：来自 Omnibus\n');
        expect(text.match(/Der Bus kommt gleich/g)).toHaveLength(1);
        expect(exportMarkdown([word('Bus')], [], at(TODAY))).toMatch(/共 1 词\n/);
    });
});
