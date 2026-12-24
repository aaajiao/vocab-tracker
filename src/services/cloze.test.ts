import { describe, expect, it } from 'vitest';
import { findTargets, locateParts } from './cloze';

const found = (example: string, word: string, language: 'en' | 'de' = 'de') => findTargets(example, word, language).map(({ start, end }) => example.slice(start, end));

describe('例句中的目标词', () => {
    it('找出每一处出现，忽略大小写和冠词', () => {
        expect(found('Das Haus neben dem Haus.', 'das Haus')).toEqual(['Haus', 'Haus']);
        expect(found('Step by step.', 'step', 'en')).toEqual(['Step', 'step']);
    });
    it('只匹配完整的词，变元音也算字母', () => {
        expect(found('Die Hausaufgaben sind fertig.', 'Haus')).toEqual([]);
        expect(found('Er übt täglich.', 'bt')).toEqual([]);
        expect(found('Schöne Grüße!', 'Grüße')).toEqual(['Grüße']);
    });
    it('词里的特殊符号按原文匹配，空内容没有结果', () => {
        expect(found('I like C++ (a lot).', 'c++', 'en')).toEqual(['C++']);
        expect(found('', 'Haus')).toEqual([]);
        expect(found('Das Haus.', 'der ')).toEqual([]);
    });
});

describe('新句子里要挖空的几段', () => {
    const parts = (sentence: string, ...target: string[]) => locateParts(sentence, target).map(({ start, end }) => sentence.slice(start, end));
    it('按顺序找，可分动词分成两处', () => {
        expect(parts('Er ruft mich an, weil er an mich denkt.', 'ruft', 'an')).toEqual(['ruft', 'an']);
        expect(locateParts('Er denkt an dich und ruft dich an.', ['ruft', 'an'])).toEqual([{ start: 21, end: 25 }, { start: 31, end: 33 }]);
    });
    it('紧挨着的几段并成一处', () => { expect(parts('Pass auf dich auf!', 'pass', 'auf', 'dich', 'auf')).toEqual(['Pass auf dich auf']); });
    it('前缀和介词同形时，挖的是句末的可分前缀', () => {
        const blank = (sentence: string, word: string, ...target: string[]) => locateParts(sentence, target, word).reduceRight((text, { start, end }) => `${text.slice(0, start)}_${text.slice(end)}`, sentence);
        expect(blank('Pass auf die Stufe auf!', 'aufpassen', 'pass', 'auf')).toBe('_ auf die Stufe _!');
        expect(blank('Steig bitte aus dem Bus aus, wir sind da.', 'aussteigen', 'steig', 'aus')).toBe('_ bitte aus dem Bus _, wir sind da.');
        expect(blank('Ich steige am Markt aus und gehe aus dem Regen.', 'aussteigen', 'steige', 'aus')).toBe('Ich _ am Markt _ und gehe aus dem Regen.');
        expect(blank('Ich passe mich an die neue Zeit an.', 'sich anpassen', 'passe', 'mich', 'an')).toBe('Ich _ an die neue Zeit _.');
        // 不是前缀的介词仍然取动词后面的第一个
        expect(blank('Er denkt an dich, nicht an mich.', 'denken an', 'denkt', 'an')).toBe('Er _ dich, nicht an mich.');
    });
    it('有一段找不到就都不要，不会只挖一半', () => {
        expect(parts('Er ruft mich.', 'ruft', 'an')).toEqual([]);
        expect(parts('Er ruft an.', 'an', 'ruft')).toEqual([]);
        expect(parts('Er ruft an.', '')).toEqual([]);
        expect(parts('Er ruft an.')).toEqual([]);
    });
});
