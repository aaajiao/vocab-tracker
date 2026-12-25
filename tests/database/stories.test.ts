// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

const OWNER = '11111111-1111-4111-8111-111111111111';
const folder = new URL('../../supabase/migrations/', import.meta.url);
const file = readdirSync(folder).find((name) => name.endsWith('_stories.sql'))!;
const migration = readFileSync(new URL(file, folder), 'utf8');
let db: PGlite;
let story: string;

const insert = (table: 'stories' | 'story_episodes', overrides: Record<string, unknown> = {}, tail = '') => {
    const row = table === 'stories' ? { id: randomUUID(), user_id: OWNER, title: '猫的工资', script: '{}', ...overrides }
        : { story_id: story, number: 1, user_id: OWNER, language: 'de', content: '{"title":"第一集"}', ...overrides };
    return db.query(`INSERT INTO public.${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')}) ${tail}`, Object.values(row));
};
const rows = async (table: string) => (await db.query<Record<string, unknown>>(`SELECT * FROM public.${table}`)).rows;

beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
        CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
        CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
        GRANT USAGE ON SCHEMA auth,public TO anon,authenticated,service_role;
        GRANT EXECUTE ON FUNCTION auth.uid() TO anon,authenticated,service_role;`);
    const canonical = readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8');
    expect(canonical).toContain(migration);
    await db.exec(canonical.slice(0, canonical.indexOf('-- 11. 连载小故事')));
    // 旧项目会自动给新表授权，迁移必须主动撤销
    await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role');
    await db.exec(migration);
}, 30_000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
    await db.exec(`RESET ROLE; TRUNCATE auth.users CASCADE; INSERT INTO auth.users(id) VALUES('${OWNER}'); SET ROLE service_role;`);
    story = randomUUID();
    await insert('stories', { id: story });
});

it('同一集只存先到的一份，写好的内容不能再改，只能补记读完的日期', async () => {
    await insert('story_episodes');
    await insert('story_episodes', { content: '{"title":"后到的"}' }, 'ON CONFLICT (story_id, number) DO NOTHING');
    expect(await rows('story_episodes')).toMatchObject([{ content: { title: '第一集' }, read_on: null }]);
    await db.query("UPDATE public.story_episodes SET read_on='2027-01-10' WHERE story_id=$1 AND number=1 AND read_on IS NULL", [story]);
    expect((await db.query("SELECT read_on::text FROM public.story_episodes")).rows).toEqual([{ read_on: '2027-01-10' }]);
    await expect(db.query("UPDATE public.story_episodes SET content='{}'")).rejects.toMatchObject({ code: '42501' });
    await expect(db.query("UPDATE public.stories SET title='x'")).rejects.toMatchObject({ code: '42501' });
    for (const table of ['stories', 'story_episodes']) await expect(db.query(`DELETE FROM public.${table}`)).rejects.toMatchObject({ code: '42501' });
});
it('浏览器角色完全不能访问', async () => {
    const rls = await db.query("SELECT relrowsecurity FROM pg_class WHERE oid IN ('public.stories'::regclass,'public.story_episodes'::regclass)");
    expect(rls.rows).toEqual([{ relrowsecurity: true }, { relrowsecurity: true }]);
    for (const role of ['anon', 'authenticated']) {
        await db.exec(`RESET ROLE; SET ROLE ${role};`);
        for (const table of ['stories', 'story_episodes'] as const) {
            await expect(rows(table)).rejects.toMatchObject({ code: '42501' });
            await expect(insert(table)).rejects.toMatchObject({ code: '42501' });
        }
    }
});
it('不合法的内容拒绝，删除账号时一起删掉', async () => {
    for (const change of [{ number: 0 }, { number: 21 }, { language: 'fr' }, { content: '[]' }]) await expect(insert('story_episodes', change)).rejects.toMatchObject({ code: '23514' });
    await expect(insert('story_episodes', { story_id: randomUUID() })).rejects.toMatchObject({ code: '23503' });
    await insert('story_episodes');
    await db.exec(`RESET ROLE; DELETE FROM auth.users WHERE id='${OWNER}';`);
    expect([await rows('stories'), await rows('story_episodes')]).toEqual([[], []]);
});
