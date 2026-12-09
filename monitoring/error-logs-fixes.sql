-- Correções na tabela error_logs (dezembro de 2026, depois da auditoria). Rodar uma vez no Supabase:
-- SQL Editor > New query > colar tudo > Run. Pode rodar de novo.
--
-- 1. A tabela tinha uma regra de acesso ("anon insere logs") que deixava qualquer um com a chave anon do
--    projeto gravar linhas direto nela, sem passar pelo servidor. Por esse caminho dava para forjar as linhas
--    que o servidor grava e depois confia: dono de sala, expulsões, nomes, salas bloqueadas e total de uso.
--    Nada do FrogShare usa esse caminho: o servidor grava com a chave de serviço, que não depende de regra
--    nenhuma, e o Grafana lê pelas visões, que rodam como o dono delas. A regra sai, e os papéis da API
--    (anon e authenticated) perdem os privilégios que tinham na tabela e no contador do id: eram todos,
--    inclusive TRUNCATE, que o RLS não cobre (a API não oferece TRUNCATE, mas ninguém precisa dele).
-- 2. Erros do processo principal do app gravavam o caminho da pasta do usuário do Windows, com o nome da
--    conta dentro (C:\Users\<nome>\...). O servidor agora tira o nome antes de gravar. Aqui, a visão dos
--    erros esconde o que já estava gravado, e as linhas antigas (24 em dezembro) trocam o nome por ***.
--    Só o nome dentro do caminho muda; o resto da mensagem fica igual.

drop policy if exists "anon insere logs" on public.error_logs;
revoke all on table public.error_logs from anon, authenticated;
do $$
declare seq text := pg_get_serial_sequence('public.error_logs', 'id');
begin
  if seq is not null then
    execute format('revoke all on sequence %s from anon, authenticated', seq);
  end if;
end
$$;

-- Erros do app, da sala e da transmissão pelo navegador; números e códigos (ids de sala, sessões) viram
-- N e # na mensagem, para erros iguais se juntarem e nenhum id aparecer, e o nome da conta nos caminhos
-- (C:\Users\<nome>, /Users/<nome>) vira ***
create or replace view monitoring.errors as
select
  l.created_at as time,
  case l.source
    when 'host' then 'app (tela)'
    when 'main' then 'app (processo)'
    when 'viewer' then 'sala'
    when 'web-host' then 'transmitir pelo navegador'
    else l.source
  end as origin,
  l.app_version,
  monitoring.browser(l.user_agent) as browser,
  monitoring.platform(l.user_agent) as platform,
  left(regexp_replace(regexp_replace(regexp_replace(regexp_replace(coalesce(l.message, ''),
    '([A-Za-z]:[\\/]+Users[\\/]+)[^\\/:*?"<>|[:cntrl:]]+', '\1***', 'gi'),
    '(/(Users|home)/)[^/[:space:]''"():]+', '\1***', 'g'),
    '[0-9a-f]{8,}', '#', 'gi'), '[0-9]+', 'N', 'g'), 200) as message
from public.error_logs l
where l.source in ('host', 'main', 'viewer', 'web-host');

-- As linhas já gravadas: o nome da conta dentro dos caminhos vira ***
update public.error_logs
set message = regexp_replace(regexp_replace(message,
      '([A-Za-z]:[\\/]+Users[\\/]+)[^\\/:*?"<>|[:cntrl:]]+', '\1***', 'gi'),
      '(/(Users|home)/)[^/[:space:]''"():]+', '\1***', 'g'),
    stack = regexp_replace(regexp_replace(stack,
      '([A-Za-z]:[\\/]+Users[\\/]+)[^\\/:*?"<>|[:cntrl:]]+', '\1***', 'gi'),
      '(/(Users|home)/)[^/[:space:]''"():]+', '\1***', 'g')
where source in ('host', 'main', 'viewer', 'web-host')
  and (message ~* '[A-Za-z]:[\\/]+Users[\\/]+[^*\\/]' or stack ~* '[A-Za-z]:[\\/]+Users[\\/]+[^*\\/]'
    or message ~ '/(Users|home)/[^*/]' or stack ~ '/(Users|home)/[^*/]');
