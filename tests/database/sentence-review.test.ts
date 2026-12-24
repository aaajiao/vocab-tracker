// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

const OWNER = '11111111-1111-4111-8111-111111111111';
const folder = new URL('../../supabase/migrations/', import.meta.url);
const file = readdirSync(folder).find((name) => name.endsWith('_sentence_review_events.sql'))!;
const migration = readFileSync(new URL(file, folder), 'utf8');
let db: PGlite;
let sentence: string;

const insert = (overrides: Record<string, unknown> = {}) => {
    const row = { id: randomUUID(), user_id: OWNER, sentence_id: sentence, grade: 'known', practiced_at: '2027-01-10T07:00:00Z', timezone: 'Europe/Berlin', ...overrides };
    return db.query(`INSERT INTO public.sentence_review_events(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
};
const count = async () => (await db.query('SELECT 1 FROM public.sentence_review_events')).rows.length;

beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
        CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
        CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
        GRANT USAGE ON SCHEMA auth,public TO anon,authenticated,service_role;
        GRANT EXECUTE ON FUNCTION auth.uid() TO anon,authenticated,service_role;`);
    const canonical = readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8');
    expect(canonical).toContain(migration);
    await db.exec(canonical.slice(0, canonical.indexOf('-- 9. 整句复习记录')));
    // 旧项目会自动给新表授权，迁移必须主动撤销
    await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role');
    await db.exec(migration);
}, 30_000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
    await db.exec(`RESET ROLE; TRUNCATE auth.users CASCADE; INSERT INTO auth.users(id) VALUES('${OWNER}'); SET ROLE service_role;`);
    sentence = (await db.query<{ id: string }>("INSERT INTO public.saved_sentences(user_id,sentence,language,source_type) VALUES($1,'Ich komme gleich.','de','input') RETURNING id", [OWNER])).rows[0].id;
});

it('只能追加，不能改写或删除已有作答', async () => {
    await insert();
    await expect(db.query("UPDATE public.sentence_review_events SET grade='forgot'")).rejects.toMatchObject({ code: '42501' });
    await expect(db.query('DELETE FROM public.sentence_review_events')).rejects.toMatchObject({ code: '42501' });
    expect(await count()).toBe(1);
});
it('浏览器角色完全不能访问', async () => {
    const rls = await db.query("SELECT relrowsecurity FROM pg_class WHERE oid='public.sentence_review_events'::regclass");
    expect(rls.rows).toEqual([{ relrowsecurity: true }]);
    for (const role of ['anon', 'authenticated']) {
        await db.exec(`RESET ROLE; SET ROLE ${role};`);
        await expect(count()).rejects.toMatchObject({ code: '42501' });
        await expect(insert()).rejects.toMatchObject({ code: '42501' });
    }
});
it('编号重复、内容不合法或句子不存在时拒绝', async () => {
    const id = randomUUID();
    await insert({ id });
    await expect(insert({ id })).rejects.toMatchObject({ code: '23505' });
    await expect(insert({ sentence_id: randomUUID() })).rejects.toMatchObject({ code: '23503' });
    for (const change of [{ grade: 'good' }, { timezone: 'Mars/Base' }, { practiced_at: '1990-01-01T00:00:00Z' }]) await expect(insert(change)).rejects.toMatchObject({ code: '23514' });
    expect(await count()).toBe(1);
});
it('删除句子或账号时一并清理作答', async () => {
    await insert();
    await db.query('DELETE FROM public.saved_sentences WHERE id=$1', [sentence]);
    expect(await count()).toBe(0);
});
