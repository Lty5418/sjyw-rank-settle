-- ============================================================
-- 时空跃动 · 排位反作弊 · Supabase 数据库脚本
-- github.com/Lty5418 版权所有
-- 
-- 执行顺序：1 → 2 → 3 → 4 → 5
-- 注意：本脚本会改变线上排位结算权限，请确认后再执行。
-- ============================================================

-- ---------- 1. 封禁表 rank_bans ----------
CREATE TABLE IF NOT EXISTS public.rank_bans (
  user_id        bigint PRIMARY KEY REFERENCES public.users(id),
  violations     integer NOT NULL DEFAULT 0,          -- 累计犯规次数
  banned_until   timestamptz NOT NULL DEFAULT now(),   -- 封禁到何时
  total_minutes  integer NOT NULL DEFAULT 0,          -- 累计封禁分钟
  last_reason    text DEFAULT '',
  last_ban_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.rank_bans ENABLE ROW LEVEL SECURITY;
-- 客户端可读自己的封禁状态；写入只能通过 SECURITY DEFINER 函数
DROP POLICY IF EXISTS "rank_bans_select_own" ON public.rank_bans;
CREATE POLICY "rank_bans_select_own" ON public.rank_bans
  FOR SELECT USING (auth.uid() = (SELECT auth_user_id FROM public.users WHERE id = user_id));

-- ---------- 2. 处罚函数 rpc_apply_ban（仅 service_role 可调）----------
-- 规则（阶梯累加）：第 n 次犯规封禁 2^n 小时上限 30 天；每次扣 p_penalty_mmr 段位分
CREATE OR REPLACE FUNCTION public.rpc_apply_ban(
  p_uid bigint,
  p_reason text,
  p_season varchar DEFAULT 'R1',
  p_penalty_mmr integer DEFAULT 50
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_violations integer;
  v_hours integer;
  v_new_until timestamptz;
  v_base timestamptz;
  v_old_mmr integer;
  v_new_mmr integer;
  v_old_tier varchar;
  v_new_tier varchar;
BEGIN
  -- 只允许 service_role 调用（结算服务器持有；客户端无该角色）
  IF current_setting('request.jwt.claims', true)::jsonb ->> 'role' IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'forbidden: service_role only';
  END IF;

  INSERT INTO public.rank_bans (user_id, violations, last_reason, last_ban_at)
  VALUES (p_uid, 1, p_reason, now())
  ON CONFLICT (user_id) DO UPDATE
    SET violations = public.rank_bans.violations + 1,
        last_reason = EXCLUDED.last_reason,
        last_ban_at = now(),
        updated_at = now()
  RETURNING violations INTO v_violations;

  -- 封禁时长：2^n 小时，n 从 1 起，封顶 720 小时（30 天）
  v_hours := LEAST(720, POWER(2, v_violations)::integer);
  SELECT GREATEST(banned_until, now()) INTO v_base FROM public.rank_bans WHERE user_id = p_uid;
  v_new_until := v_base + (v_hours || ' hours')::interval;
  UPDATE public.rank_bans
    SET banned_until = v_new_until,
        total_minutes = total_minutes + v_hours * 60
    WHERE user_id = p_uid;

  -- 扣段位分
  SELECT mmr, tier INTO v_old_mmr, v_old_tier
    FROM public.rank_ladder WHERE user_id = p_uid AND season_id = p_season;
  IF v_old_mmr IS NOT NULL THEN
    v_new_mmr := GREATEST(0, v_old_mmr - p_penalty_mmr);
    v_new_tier := CASE
      WHEN v_new_mmr >= 5000 THEN 'eternal'
      WHEN v_new_mmr >= 4000 THEN 'timerail'
      WHEN v_new_mmr >= 3000 THEN 'envoy'
      WHEN v_new_mmr >= 2000 THEN 'breaker'
      WHEN v_new_mmr >= 1000 THEN 'firefly'
      ELSE 'stardust' END;
    UPDATE public.rank_ladder
      SET mmr = v_new_mmr, tier = v_new_tier,
          losses = losses + 1, win_streak = 0, updated_at = now()
      WHERE user_id = p_uid AND season_id = p_season;
    INSERT INTO public.rank_history
      (user_id, season_id, old_mmr, new_mmr, old_tier, new_tier, reason)
      VALUES (p_uid, p_season, v_old_mmr, v_new_mmr, v_old_tier, v_new_tier, 'cheat_penalty');
  END IF;

  RETURN jsonb_build_object(
    'user_id', p_uid,
    'violations', v_violations,
    'ban_hours', v_hours,
    'banned_until', v_new_until,
    'mmr_penalty', p_penalty_mmr,
    'reason', p_reason
  );
END;
$$;

-- ---------- 3. 查询封禁函数 rpc_check_ban（客户端可读）----------
CREATE OR REPLACE FUNCTION public.rpc_check_ban(p_uid bigint)
RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  SELECT CASE WHEN b.user_id IS NULL THEN
    jsonb_build_object('banned', false, 'violations', 0)
  ELSE
    jsonb_build_object(
      'banned', b.banned_until > now(),
      'banned_until', b.banned_until,
      'violations', b.violations,
      'total_minutes', b.total_minutes,
      'last_reason', b.last_reason
    )
  END
  FROM (SELECT * FROM public.rank_bans WHERE user_id = p_uid) b;
$$;

-- ---------- 4. 堵死客户端直调结算 RPC ----------
-- 现状：rpc_rank_settle 是 SECURITY DEFINER，anon/authenticated 都能调 → 作弊者可绕过结算服务器直接刷分。
-- 处理：撤销 anon/authenticated 的执行权，只留 service_role（结算服务器持有）。
REVOKE EXECUTE ON FUNCTION public.rpc_rank_settle(
  character varying, bigint[], bigint[], smallint, boolean, character varying, integer, character varying
) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rank_settle(
  character varying, bigint[], bigint[], smallint, boolean, character varying, integer, character varying
) TO service_role;

-- 同样收紧处罚函数：只有 service_role 能罚人
REVOKE EXECUTE ON FUNCTION public.rpc_apply_ban(bigint, text, character varying, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_apply_ban(bigint, text, character varying, integer) TO service_role;

-- 查询封禁保持开放（客户端进排位前自查）
GRANT EXECUTE ON FUNCTION public.rpc_check_ban(bigint) TO anon, authenticated;

-- ---------- 5. 授权说明 ----------
-- rpc_login 保持 anon 可调（登录需要），不改。
-- 客户端现有的直接 rpcCall('rpc_rank_settle', ...) 在第 4 步后会报权限错误，
-- 这正是预期——必须改为走结算服务器。前端接线见配套文档。
