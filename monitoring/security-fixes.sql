-- Correções da auditoria de segurança (dezembro de 2026) nas visões do Grafana. Rodar uma vez no Supabase:
-- SQL Editor > New query > colar tudo > Run. Não mexe no login nem nas outras visões, e pode rodar de novo.
--
-- 1. monitoring.num aceitava expoente de qualquer tamanho: um relatório anônimo com "1e999999" fazia
--    toda consulta que lê esse campo falhar ("value overflows numeric format"), inclusive dois gráficos do
--    painel público e o alerta de travamento. Agora número comprido demais vira vazio, como qualquer texto.
-- 2. monitoring.viewer_quality devolvia como "motivo do travamento" qualquer texto que um relatório
--    anônimo mandasse, e o painel público mostra esse motivo. Agora o que não é um dos sete motivos que a
--    página da sala manda vira "outro". (O servidor também já descarta motivos desconhecidos ao gravar.)

create or replace function monitoring.num(v text) returns numeric
language sql immutable as $$
  select case when length(v) <= 50 and v ~ '^-?[0-9]{1,20}(\.[0-9]{1,20})?([eE][-+]?[0-9]{1,2})?$' then v::numeric end
$$;

-- Quem assiste: uma linha por pessoa por minuto (página da sala)
create or replace view monitoring.viewer_quality as
select
  l.created_at as time,
  l.app_version,
  monitoring.browser(l.user_agent) as browser,
  monitoring.platform(l.user_agent) as platform,
  monitoring.num(j.c->>'avgFps') as avg_fps,
  monitoring.num(j.c->>'minFps') as min_fps,
  coalesce(monitoring.num(j.c->>'freezes'), 0) as freezes,
  coalesce(monitoring.num(j.c->>'freezeMs'), 0) / 1000.0 as frozen_s,
  monitoring.num(j.c->>'lossPct') as loss_pct,
  monitoring.num(j.c->>'rttMs') as rtt_ms,
  monitoring.num(j.c->>'avgJbMs') as buffer_ms,
  monitoring.num(j.c->>'avgKbps') as kbps,
  coalesce(monitoring.flag(j.c->>'sfu'), false) as via_sfu,
  coalesce(monitoring.flag(j.c->>'relay'), false) as via_relay,
  coalesce(monitoring.flag(j.c->>'dataSaver'), false) as data_saver,
  nullif(j.c->>'codec', '') as codec,
  nullif(j.c->>'res', '') as resolution,
  case coalesce(j.c->>'diag', '')
    when '' then 'sem problema'
    when 'network-loss' then 'perda na internet de quem assiste'
    when 'network-delay' then 'atraso na internet de quem assiste'
    when 'device' then 'aparelho de quem assiste'
    when 'host-capture' then 'captura de quem transmite'
    when 'host-upload' then 'upload de quem transmite'
    when 'host-cpu' then 'processador de quem transmite'
    when 'host-slow' then 'lentidão de quem transmite'
    else 'outro'
  end as diagnosis
from public.error_logs l
cross join lateral (select l.context::jsonb as c) j
where l.source = 'viewer-stats';
