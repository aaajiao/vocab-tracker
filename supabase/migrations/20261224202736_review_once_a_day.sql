-- 同一个词同一天在两台设备上都答过时（一台离线，或还没刷新），排期只按第一次计算，不会连推两次。
-- 只替换这个函数里判断是否计入排期的条件，其余逐字不变；已有数据、权限和 Codex 练习的规则不受影响。
CREATE OR REPLACE FUNCTION public.learning_record_event(p_user_id uuid, p_event jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET timezone = 'UTC' AS $$
DECLARE
    v_id uuid;
    v_word_id uuid;
    v_session_id uuid;
    v_practiced_at timestamptz;
    v_timezone text;
    v_tags text[];
    v_hints integer;
    v_payload jsonb;
    v_event public.review_events%ROWTYPE;
    v_word public.words%ROWTYPE;
    v_session public.practice_sessions%ROWTYPE;
    v_state public.review_states%ROWTYPE;
    v_interval integer;
    v_ease double precision;
    v_reps integer;
    v_lapses integer;
    v_applied boolean;
BEGIN
    IF p_user_id IS NULL OR p_event IS NULL OR jsonb_typeof(p_event) <> 'object'
       OR NOT (p_event ?& ARRAY['id','word_id','grade','source','practiced_at','timezone'])
       OR (p_event - ARRAY['id','word_id','session_id','grade','source','practiced_at','timezone','answer','feedback','error_tags','hint_count']) <> '{}'::jsonb
       OR p_event->>'grade' IS NULL OR p_event->>'grade' NOT IN ('forgot','fuzzy','known')
       OR p_event->>'source' IS NULL OR p_event->>'source' NOT IN ('web','codex')
       OR (p_event ? 'error_tags' AND jsonb_typeof(p_event->'error_tags') <> 'array')
       OR (p_event ? 'hint_count' AND jsonb_typeof(p_event->'hint_count') <> 'number')
       OR (p_event ? 'answer' AND jsonb_typeof(p_event->'answer') NOT IN ('string','null'))
       OR (p_event ? 'feedback' AND jsonb_typeof(p_event->'feedback') NOT IN ('string','null'))
       OR p_event->>'practiced_at' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$'
       OR char_length(COALESCE(p_event->>'answer','')) > 8000 OR char_length(COALESCE(p_event->>'feedback','')) > 8000 THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'invalid_event';
    END IF;
    BEGIN
        v_id := (p_event->>'id')::uuid;
        v_word_id := (p_event->>'word_id')::uuid;
        v_session_id := (p_event->>'session_id')::uuid;
        v_practiced_at := (p_event->>'practiced_at')::timestamptz;
        v_hints := COALESCE((p_event->>'hint_count')::integer, 0);
        SELECT COALESCE(array_agg(value ORDER BY ordinal), '{}'::text[]) INTO v_tags
        FROM jsonb_array_elements_text(COALESCE(p_event->'error_tags','[]'::jsonb)) WITH ORDINALITY AS item(value, ordinal);
    EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow OR numeric_value_out_of_range THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'invalid_event';
    END;
    v_timezone := p_event->>'timezone';
    IF v_id IS NULL OR v_word_id IS NULL OR v_practiced_at IS NULL
       OR NOT isfinite(v_practiced_at) OR v_practiced_at < timestamptz '2000-01-01 00:00:00+00'
       OR v_practiced_at > now() + interval '5 minutes'
       OR NOT public.learning_valid_timezone(v_timezone) OR v_hints NOT BETWEEN 0 AND 100
       OR NOT public.learning_valid_text_array(v_tags,20,80) THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'invalid_event';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p_event->'error_tags','[]'::jsonb)) value
        WHERE jsonb_typeof(value) <> 'string') THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'invalid_event';
    END IF;
    v_payload := jsonb_build_object('id',v_id,'word_id',v_word_id,'session_id',v_session_id,
        'grade',p_event->>'grade','source',p_event->>'source','practiced_at',v_practiced_at,'timezone',v_timezone,
        'answer',p_event->>'answer','feedback',p_event->>'feedback','error_tags',to_jsonb(v_tags),'hint_count',v_hints);
    -- 幂等 ID 先加锁；相同 ID 的并行请求只能有一次产生副作用。
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('event:' || v_id::text,0));
    SELECT * INTO v_event FROM public.review_events WHERE id = v_id;
    IF FOUND THEN
        IF v_event.user_id <> p_user_id OR v_event.request_payload <> v_payload THEN
            RAISE EXCEPTION USING ERRCODE = 'PT409', MESSAGE = 'event_id_conflict';
        END IF;
        -- 重试返回当前排期，避免客户端把旧事件的快照覆盖到新状态。
        SELECT * INTO v_state FROM public.review_states WHERE word_id = v_word_id AND user_id = p_user_id;
        RETURN jsonb_build_object('event',to_jsonb(v_event)-'request_payload','state',
            CASE WHEN v_state.word_id IS NULL THEN NULL ELSE to_jsonb(v_state) END,'replayed',true);
    END IF;
    IF v_session_id IS NOT NULL THEN
        -- 会话关闭与新事件共享行锁，已完成会话不会再接受作答。
        SELECT * INTO v_session FROM public.practice_sessions WHERE id = v_session_id AND user_id = p_user_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'PT404', MESSAGE = 'session_not_found'; END IF;
        IF v_session.status <> 'active' THEN
            RAISE EXCEPTION USING ERRCODE = 'PT409', MESSAGE = 'session_already_closed';
        END IF;
        IF NOT (v_word_id = ANY(v_session.word_ids)) THEN
            RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'word_not_in_session';
        END IF;
    END IF;
    -- 词行是串行化锚点：即使尚无 review_states 行也能正确处理首次并发作答。
    SELECT * INTO v_word FROM public.words WHERE id = v_word_id AND user_id = p_user_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'PT404', MESSAGE = 'word_not_found'; END IF;
    INSERT INTO public.review_states(word_id,user_id,due)
    VALUES(v_word_id,p_user_id,(v_practiced_at AT TIME ZONE v_timezone)::date + 1)
    ON CONFLICT(word_id) DO NOTHING;
    SELECT * INTO v_state FROM public.review_states WHERE word_id = v_word_id FOR UPDATE;
    IF v_state.user_id <> p_user_id THEN
        RAISE EXCEPTION USING ERRCODE = 'PT409', MESSAGE = 'review_owner_conflict';
    END IF;
    -- 迟到的离线事件只记入历史，不覆盖更新的排期。相同时间的不同事件按到达顺序计算。
    -- 网页每天只有第一次作答影响排期：同一天在两台设备上都答了同一个词，后一次也只记入历史。
    v_applied := v_state.last_reviewed_at IS NULL OR (v_practiced_at >= v_state.last_reviewed_at
        AND (p_event->>'source' <> 'web'
            OR (v_practiced_at AT TIME ZONE v_timezone)::date > (v_state.last_reviewed_at AT TIME ZONE v_timezone)::date));
    IF v_applied THEN
        v_interval := v_state.interval_days;
        v_ease := v_state.ease;
        v_reps := v_state.reps;
        v_lapses := v_state.lapses;
        IF p_event->>'grade' = 'forgot' THEN
            v_reps := 0;
            v_lapses := v_lapses + 1;
            v_ease := greatest(1.3::double precision,v_ease-0.2::double precision);
            v_interval := 1;
        ELSIF p_event->>'grade' = 'fuzzy' THEN
            v_reps := v_reps + 1;
            v_ease := greatest(1.3::double precision,v_ease-0.15::double precision);
            v_interval := least(365,greatest(1,ceil(v_interval*1.2::double precision)))::integer;
        ELSE
            v_reps := v_reps + 1;
            v_interval := CASE WHEN v_interval < 1 THEN 3 ELSE least(365,ceil(v_interval*v_ease))::integer END;
        END IF;
        UPDATE public.review_states SET interval_days = v_interval, ease = v_ease, reps = v_reps, lapses = v_lapses,
            due = (v_practiced_at AT TIME ZONE v_timezone)::date + v_interval,
            last_reviewed_at = v_practiced_at, updated_at = clock_timestamp()
        WHERE word_id = v_word_id RETURNING * INTO v_state;
    END IF;
    INSERT INTO public.review_events(id,user_id,word_id,session_id,grade,source,practiced_at,timezone,
        answer,feedback,error_tags,hint_count,scheduling_applied,state_after,word_snapshot,request_payload)
    VALUES(v_id,p_user_id,v_word_id,v_session_id,p_event->>'grade',p_event->>'source',v_practiced_at,v_timezone,
        p_event->>'answer',p_event->>'feedback',v_tags,v_hints,v_applied,to_jsonb(v_state),
        jsonb_build_object('id',v_word.id,'word',v_word.word,'meaning',v_word.meaning,'language',v_word.language),v_payload)
    RETURNING * INTO v_event;
    RETURN jsonb_build_object('event',to_jsonb(v_event)-'request_payload','state',to_jsonb(v_state),'replayed',false);
END;
$$;
