// @vitest-environment node
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const TABLES = ['words', 'saved_sentences', 'review_states'] as const;
const migration = readFileSync(new URL('../../supabase/migrations/20261223223000_rls_initplan_and_index_cleanup.sql', import.meta.url), 'utf8');
let db: PGlite;
let policiesBefore: Policy[];
let indexesBefore: string[];
type Row = Record<string, unknown>;
interface Policy extends Row { tablename: string; policyname: string; cmd: string; roles: string; permissive: string; qual: string | null; with_check: string | null }
interface Ids { word: string; sentence: string }
let own: Ids;
let foreign: Ids;

async function policies() {
    return (await db.query<Policy>(`SELECT tablename,policyname,cmd,roles::text AS roles,permissive,qual,with_check
        FROM pg_policies WHERE schemaname='public' ORDER BY tablename,cmd`)).rows;
}
async function indexes() {
    return (await db.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE schemaname='public' ORDER BY 1")).rows.map((row) => row.indexname);
}
async function seed(owner: string): Promise<Ids> {
    const ids = { word: randomUUID(), sentence: randomUUID() };
    await db.query("INSERT INTO public.words(id,user_id,word,meaning,language) VALUES($1,$2,'Haus','房子','de')", [ids.word, owner]);
    await db.query("INSERT INTO public.saved_sentences(id,user_id,sentence,language,source_type) VALUES($1,$2,'Das Haus.','de','word')", [ids.sentence, owner]);
    await db.query('INSERT INTO public.review_states(word_id,user_id,due) VALUES($1,$2,current_date)', [ids.word, owner]);
    return ids;
}
/** 以网页登录用户的身份执行；userId 为空表示没有登录信息。 */
async function asUser<T>(userId: string | null, run: () => Promise<T>, role = 'authenticated'): Promise<T> {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [userId ?? '']);
    await db.exec(`SET ROLE ${role}`);
    try { return await run(); }
    finally { await db.exec("RESET ROLE; SELECT set_config('request.jwt.claim.sub','',false)"); }
}
async function affected(sql: string, params: unknown[]) { return (await db.query(sql, params)).affectedRows; }
/** 去掉子查询包装后比较，证明只改了写法，没有改规则。 */
function unwrap(expression: string | null) { return expression?.replace(/\( SELECT auth\.uid\(\) AS uid\)/g, 'auth.uid()') ?? null; }

beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
        CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
        CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
        GRANT USAGE ON SCHEMA auth,public TO anon,authenticated,service_role;
        GRANT EXECUTE ON FUNCTION auth.uid() TO anon,authenticated,service_role;`);
    const canonical = readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8');
    expect(canonical).toContain(migration);
    await db.exec(canonical.slice(0, canonical.indexOf('-- 8. RLS 性能与索引清理')));
    // 生产库的读取策略名称与 schema.sql 不同，按生产库的状态升级。
    await db.exec('ALTER POLICY "Users can view own words" ON public.words RENAME TO "Users can read own words"');
    policiesBefore = await policies();
    indexesBefore = await indexes();
    await db.exec(migration);
}, 30_000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
    await db.exec(`TRUNCATE auth.users CASCADE; INSERT INTO auth.users(id) VALUES('${OWNER}'),('${OTHER}')`);
    own = await seed(OWNER);
    foreign = await seed(OTHER);
});

describe('RLS 性能迁移', () => {
    it('只把 auth.uid() 改成子查询，策略的数量、角色、操作和规则都不变', async () => {
        const after = await policies();
        expect(after).toHaveLength(8);
        for (const policy of after) {
            const expression = policy.qual ?? policy.with_check;
            expect(expression).toBe('(( SELECT auth.uid() AS uid) = user_id)');
        }
        const normalize = (rows: Policy[]) => rows.map((row) => ({ ...row, policyname: row.policyname.replace('can read own words', 'can view own words'), qual: unwrap(row.qual), with_check: unwrap(row.with_check) }));
        expect(normalize(after)).toEqual(normalize(policiesBefore));
        expect(after.map((row) => row.policyname)).toContain('Users can view own words');
    });

    it('每条语句只计算一次登录用户', async () => {
        for (const table of TABLES) {
            const plan = await asUser(OWNER, () => db.query<{ 'QUERY PLAN': string }>(`EXPLAIN (VERBOSE) SELECT * FROM public.${table}`));
            const text = plan.rows.map((row) => row['QUERY PLAN']).join('\n');
            expect(text).toContain('InitPlan');
            // 过滤条件里不能再出现逐行求值的登录信息读取
            expect(text.split('\n').filter((line) => /Filter|Cond/.test(line)).join('\n')).not.toMatch(/current_setting|auth\.uid/);
        }
    });

    it('每个用户只能读到自己的数据，没有登录信息时读不到任何行', async () => {
        for (const table of TABLES) {
            const read = async () => (await db.query<{ user_id: string }>(`SELECT user_id FROM public.${table}`)).rows.map((row) => row.user_id);
            expect(await asUser(OWNER, read)).toEqual([OWNER]);
            expect(await asUser(OTHER, read)).toEqual([OTHER]);
            expect(await asUser(null, read)).toEqual([]);
            await expect(asUser(OWNER, read, 'anon')).rejects.toMatchObject({ code: '42501' });
        }
    });

    it('可以增删改自己的数据，不能增删改别人的数据', async () => {
        const insertWord = (owner: string) => db.query("INSERT INTO public.words(user_id,word,meaning,language) VALUES($1,'Tür','门','de')", [owner]);
        const insertSentence = (owner: string) => db.query("INSERT INTO public.saved_sentences(user_id,sentence,language,source_type) VALUES($1,'Die Tür.','de','word')", [owner]);
        await asUser(OWNER, async () => {
            await insertWord(OWNER);
            await insertSentence(OWNER);
            await expect(insertWord(OTHER)).rejects.toMatchObject({ code: '42501' });
            await expect(insertSentence(OTHER)).rejects.toMatchObject({ code: '42501' });

            expect(await affected("UPDATE public.words SET meaning='改' WHERE id=$1", [own.word])).toBe(1);
            expect(await affected("UPDATE public.words SET meaning='改' WHERE id=$1", [foreign.word])).toBe(0);
            await expect(db.query('UPDATE public.words SET user_id=$1 WHERE id=$2', [OTHER, own.word])).rejects.toMatchObject({ code: '42501' });

            expect(await affected('DELETE FROM public.saved_sentences WHERE id=$1', [foreign.sentence])).toBe(0);
            expect(await affected('DELETE FROM public.words WHERE id=$1', [foreign.word])).toBe(0);
            expect(await affected('DELETE FROM public.saved_sentences WHERE id=$1', [own.sentence])).toBe(1);
            expect(await affected('DELETE FROM public.words WHERE id=$1', [own.word])).toBe(1);
        });
        await asUser(null, async () => { await expect(insertWord(OWNER)).rejects.toMatchObject({ code: '42501' }); });
        // 不带条件的语句不受读取策略过滤，单独验证改和删的策略本身
        own = await seed(OWNER);
        await asUser(OWNER, async () => {
            const mine = (await db.query('SELECT id FROM public.words')).rows.length;
            expect(await affected("UPDATE public.words SET meaning='改'", [])).toBe(mine);
            expect(await affected('DELETE FROM public.words', [])).toBe(mine);
            await db.query('DELETE FROM public.saved_sentences');
        });
        // 别人的数据原样保留
        expect((await db.query('SELECT meaning FROM public.words WHERE user_id=$1', [OTHER])).rows).toEqual([{ meaning: '房子' }]);
        expect((await db.query('SELECT id FROM public.saved_sentences WHERE user_id=$1', [OTHER])).rows).toEqual([{ id: foreign.sentence }]);
    });

    it('只删除用不上的语言索引，并且可以重复执行', async () => {
        const expected = indexesBefore.filter((name) => name !== 'idx_saved_sentences_language');
        expect(expected).toHaveLength(indexesBefore.length - 1);
        expect(await indexes()).toEqual(expected);
        const settled = await policies();
        await db.exec(migration);
        expect(await policies()).toEqual(settled);
        expect(await indexes()).toEqual(expected);
    });
});
