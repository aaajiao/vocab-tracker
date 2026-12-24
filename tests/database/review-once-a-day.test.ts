// @vitest-environment node
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

const OWNER = '11111111-1111-4111-8111-111111111111';
const WORD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const canonical = read('schema.sql'), migration = read('supabase/migrations/20261224202736_review_once_a_day.sql');
const START = 'FUNCTION public.learning_record_event(p_user_id uuid, p_event jsonb)';
const body = (sql: string) => { const from = sql.indexOf(START); return sql.slice(from, sql.indexOf('\n$$;', from)); };
let db: PGlite;
type Row = Record<string, unknown>;

beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
        CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
        CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
        GRANT USAGE ON SCHEMA auth,public TO anon,authenticated,service_role;
        GRANT EXECUTE ON FUNCTION auth.uid() TO anon,authenticated,service_role;`);
    expect(canonical).toContain(migration);
    await db.exec(canonical);
}, 30_000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
    await db.exec(`RESET ROLE; TRUNCATE auth.users CASCADE; INSERT INTO auth.users(id) VALUES('${OWNER}'); SET ROLE service_role;`);
    await db.query("INSERT INTO public.words(id,user_id,word,meaning,language) VALUES($1,$2,'Haus','房子','de')", [WORD, OWNER]);
});
/** 依次作答，返回每次是否计入排期，以及最后的状态。 */
async function answer(...events: [string, Row?][]) {
    const applied: unknown[] = []; let state: Row = {};
    for (const [practiced_at, more] of events) {
        const payload = { id: randomUUID(), word_id: WORD, grade: 'known', source: 'web', practiced_at, timezone: 'Europe/Berlin', ...more };
        const { result } = (await db.query<{ result: { event: Row; state: Row } }>('SELECT public.learning_record_event($1,$2) AS result', [OWNER, payload])).rows[0];
        applied.push(result.event.scheduling_applied); state = result.state;
    }
    return { applied, reps: state.reps, due: state.due, days: state.interval_days };
}

it('除了是否计入排期的条件，函数与原来逐字相同，权限不变', async () => {
    const strip = (sql: string) => body(sql).split('\n').filter(line => !line.trim().startsWith('--')).join('\n');
    expect(strip(migration).replace(/v_applied := [^;]+;/, 'X')).toBe(strip(read('supabase/migrations/20260923164639_codex_learning_api.sql')).replace(/v_applied := [^;]+;/, 'X'));
    const { rows } = await db.query("SELECT r, has_function_privilege(r,'public.learning_record_event(uuid,jsonb)','EXECUTE') AS can FROM unnest(ARRAY['anon','authenticated','service_role']) r");
    expect(rows).toEqual([{ r: 'anon', can: false }, { r: 'authenticated', can: false }, { r: 'service_role', can: true }]);
});
it('同一天在两台设备上都答了，只算第一次；后一次留在历史里', async () => {
    expect(await answer(['2025-06-15T08:00:00Z'], ['2025-06-15T19:00:00Z', { grade: 'forgot' }])).toEqual({ applied: [true, false], reps: 1, due: '2025-06-18', days: 3 });
    expect((await db.query('SELECT 1 FROM public.review_events')).rows).toHaveLength(2);
    // 离线答得早、晚上才传上来的也不计
    expect((await answer(['2025-06-15T07:00:00Z'])).applied).toEqual([false]);
});
it('隔天照常计入，按作答所在时区分天', async () => {
    // 柏林时间 15 日 23:30 和 16 日 00:30，UTC 是同一天
    expect(await answer(['2025-06-15T21:30:00Z'], ['2025-06-15T22:30:00Z'])).toMatchObject({ applied: [true, true], reps: 2 });
    // UTC 已换天，柏林还是同一天
    expect((await answer(['2025-06-16T23:30:00Z'], ['2025-06-17T00:30:00Z'])).applied).toEqual([true, false]);
});
it('Codex 练习的规则不变，同一天的每次都计入', async () => {
    expect(await answer(['2025-06-15T08:00:00Z', { source: 'codex' }], ['2025-06-15T09:00:00Z', { source: 'codex' }])).toMatchObject({ applied: [true, true], reps: 2 });
    expect((await answer(['2025-06-15T10:00:00Z'])).applied).toEqual([false]);
});
