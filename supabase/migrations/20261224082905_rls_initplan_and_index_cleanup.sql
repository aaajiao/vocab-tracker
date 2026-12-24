-- 处理 Supabase performance advisor 的建议，访问规则不变：每个用户仍只能读写自己的数据。
-- 1. RLS 策略里的 auth.uid() 写成子查询，每条语句只计算一次，不再逐行计算。
--    用 ALTER POLICY 原地修改，不删除重建，过程中不会出现没有策略的空档。
-- 2. 删除 saved_sentences 单独的 language 索引：只有 en / de 两个值，按语言查询时都同时限定 user_id，
--    每个用户的句子不多，直接扫描就够快，这个索引没有实际收益。

-- 生产库的读取策略叫 "Users can read own words"，schema.sql 里叫 "Users can view own words"，先统一名称。
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = 'words' AND policyname = 'Users can read own words') THEN
        ALTER POLICY "Users can read own words" ON public.words RENAME TO "Users can view own words";
    END IF;
END;
$$;

ALTER POLICY "Users can view own words" ON public.words USING ((SELECT auth.uid()) = user_id);
ALTER POLICY "Users can insert own words" ON public.words WITH CHECK ((SELECT auth.uid()) = user_id);
ALTER POLICY "Users can update own words" ON public.words USING ((SELECT auth.uid()) = user_id);
ALTER POLICY "Users can delete own words" ON public.words USING ((SELECT auth.uid()) = user_id);

ALTER POLICY "Users can view own saved sentences" ON public.saved_sentences USING ((SELECT auth.uid()) = user_id);
ALTER POLICY "Users can insert own saved sentences" ON public.saved_sentences WITH CHECK ((SELECT auth.uid()) = user_id);
ALTER POLICY "Users can delete own saved sentences" ON public.saved_sentences USING ((SELECT auth.uid()) = user_id);

ALTER POLICY "Users can view own review states" ON public.review_states USING ((SELECT auth.uid()) = user_id);

DROP INDEX IF EXISTS public.idx_saved_sentences_language;
