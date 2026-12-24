-- 收藏的整句进入复习：逐次记录“看中文说原句”的作答，排期由服务端按记录计算，不另存状态。
-- 只新增一张表，不改动已有的表、函数和权限；旧版应用不读写它，回退代码时保留即可。
CREATE TABLE public.sentence_review_events (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    sentence_id uuid NOT NULL REFERENCES public.saved_sentences(id) ON DELETE CASCADE,
    grade text NOT NULL CHECK (grade IN ('forgot', 'fuzzy', 'known')),
    practiced_at timestamptz NOT NULL CHECK (practiced_at >= timestamptz '2000-01-01 00:00:00+00'),
    timezone text NOT NULL CHECK (public.learning_valid_timezone(timezone)),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_sentence_review_events_sentence ON public.sentence_review_events(sentence_id, practiced_at, id);
CREATE INDEX idx_sentence_review_events_user ON public.sentence_review_events(user_id, practiced_at DESC, id);

-- 仅经项目 API 读取和追加。先撤销可能由默认权限带来的授权，作答一旦写入就不能修改。
ALTER TABLE public.sentence_review_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sentence_review_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.sentence_review_events TO service_role;
