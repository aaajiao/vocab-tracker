-- 连载小故事：选了哪个故事，已经写好的每一集，以及哪天读完。放在云端，手机和电脑才能接着读同一个故事。
-- 只新增两张表，不改动已有的表、函数和权限；旧版应用不读写它们，回退代码时保留即可。
CREATE TABLE public.stories (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    key text NOT NULL DEFAULT '',
    title text NOT NULL,
    script jsonb NOT NULL CHECK (jsonb_typeof(script) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_stories_user ON public.stories(user_id, created_at DESC, id);

-- 主键保证每一集只有一份：两台设备同时写时，先存进来的算数。
CREATE TABLE public.story_episodes (
    story_id uuid NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
    number smallint NOT NULL CHECK (number BETWEEN 1 AND 20),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    language text NOT NULL CHECK (language IN ('en', 'de')),
    content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
    read_on date,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (story_id, number)
);
CREATE INDEX idx_story_episodes_user ON public.story_episodes(user_id);

-- 仅经项目 API 读写。先撤销可能由默认权限带来的授权；写好的内容不再改，只能补记读完的日期。
ALTER TABLE public.stories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.story_episodes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stories, public.story_episodes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.stories, public.story_episodes TO service_role;
GRANT UPDATE (read_on) ON public.story_episodes TO service_role;
