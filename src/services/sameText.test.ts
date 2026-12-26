import { describe, expect, it } from 'vitest';
import type { Word } from '../types';
import { sentenceIdentity, wordFinder } from './sameText';

describe('同一句话', () => {
    it('空格、引号、句末句号和感叹号、句首大小写不算区别', () => {
        const saved = sentenceIdentity('Ich bin schon unterwegs.');
        for (const same of ['ich bin schon unterwegs', ' Ich  bin schon unterwegs! ', '„Ich bin schon unterwegs.“', 'Ich bin schon unterwegs…']) expect(sentenceIdentity(same)).toBe(saved);
        expect(sentenceIdentity('It’s fine.')).toBe(sentenceIdentity("It's fine"));
    });
    it('问句、句中的大小写和标点以外的不同都算另一句', () => {
        const saved = sentenceIdentity('Haben Sie Zeit.');
        for (const other of ['Haben Sie Zeit?', 'Haben sie Zeit.', 'Haben Sie viel Zeit.']) expect(sentenceIdentity(other)).not.toBe(saved);
        expect(sentenceIdentity('...')).toBe('...'); expect(sentenceIdentity('  ')).toBe('');
    });
    it('中文输入法打的问号也是问号', () => {
        expect(sentenceIdentity('Kommst du？')).toBe(sentenceIdentity('kommst du ?')); expect(sentenceIdentity('Kommst du？')).not.toBe(sentenceIdentity('Kommst du。'));
    });
});

describe('同一个词', () => {
    const word = (text: string, language: 'en' | 'de' = 'de', meaning = ''): Word => ({ id: `${language}:${text}`, word: text, meaning, language, example: '', exampleCn: '', category: '', date: '', timestamp: 0 });
    const find = wordFinder([word('Haus'), word('die Zutat'), word('essen'), word('der See'), word('die'), word('Appointment', 'en')]);
    it('德语名词带不带冠词都算，大小写不算区别', () => {
        for (const text of ['Haus', ' haus ', 'das Haus', 'Das Haus']) expect(find(text, 'de')?.word).toBe('Haus');
        expect(find('Zutat', 'de')?.word).toBe('die Zutat'); expect(find('die zutat', 'de')?.word).toBe('die Zutat');
        expect(find('appointment', 'en')?.word).toBe('Appointment');
    });
    it('存的不带冠词、释义里写着冠词的，冠词不同就是另一个词', () => {
        const named = wordFinder([word('Steuer', 'de', 'das Steuer; 方向盘'), word('Joghurt', 'de', 'der/das Joghurt; 酸奶'), word('Band', 'de', '乐队')]);
        expect(named('das Steuer', 'de')).toBeDefined(); expect(named('Steuer', 'de')).toBeDefined(); expect(named('die Steuer', 'de')).toBeUndefined();
        expect(named('das Joghurt', 'de')).toBeDefined(); expect(named('Der Joghurt', 'de')).toBeDefined(); expect(named('die Joghurt', 'de')).toBeUndefined();
        expect(named('die Band', 'de')).toBeDefined();
    });
    it('英语动词带不带 to、词组带不带 a 都算；单个词前面的 a 不能省', () => {
        const english = wordFinder([word('to hesitate', 'en'), word('grin', 'en'), word('a stroke of luck', 'en'), word('while', 'en'), word('die out', 'en')]);
        for (const [text, saved] of [['hesitate', 'to hesitate'], ['Hesitate', 'to hesitate'], ['to grin', 'grin'], ['stroke of luck', 'a stroke of luck'], ['die out', 'die out']]) expect(english(text, 'en')?.word).toBe(saved);
        for (const text of ['a while', 'out', 'to', 'luck']) expect(english(text, 'en')).toBeUndefined();
    });
    it('动词和名词、冠词不同的名词、另一种语言的都不算', () => {
        expect(find('das Essen', 'de')).toBeUndefined(); expect(find('die See', 'de')).toBeUndefined();
        expect(find('Haus', 'en')).toBeUndefined(); expect(find('das', 'de')).toBeUndefined(); expect(find('the appointment', 'en')).toBeUndefined();
    });
});
