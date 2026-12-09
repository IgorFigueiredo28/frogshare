# Testes automáticos

Rodam contra um servidor local e não capturam a tela de verdade: os streams são de canvas e todas as
janelas de teste ficam escondidas e mudas (nada toca no alto-falante, nada rouba o foco).

1. Suba o servidor numa porta livre:

   ```
   node -e "process.env.PORT='3041'; require('./server/index.js')"
   ```

2. Rode os testes (o endereço é opcional; o padrão é `http://127.0.0.1:3041`):

   | Comando | O que testa |
   |---|---|
   | `node tests/server-events.js http://127.0.0.1:3041` | Eventos do servidor: nomes, reações, economia de dados, saúde da transmissão, tirar e trancar, salas com nome, prévia do link, servidor de mídia ("Main" e motivo de ir direto) |
   | `node tests/server-stats.js` | O retrato para o Grafana (sobe um servidor próprio na porta 3043 e um banco de mentira na 3044): contagens ao vivo sem ids, e que ninguém grava esse retrato pelo site |
   | `node tests/server-security.js` | As correções da auditoria de segurança (sobe um servidor próprio na porta 3045 e, na 3046, um banco e uma Cloudflare de mentira; nada sai da máquina): mensagens malformadas, relay e servidor de mídia só para quem está na sala, donos de sala, expulsão e tranca para quem transmite junto, logs anônimos (sem o nome da conta do Windows nos caminhos), limites por hora, consumo oficial e o que sobrevive a um reinício. Com um caminho no fim (`node tests/server-security.js caminho/index.js`), roda contra outra cópia do servidor, por exemplo uma antiga, para comparar. |
   | `npx electron tests/e2e-viewer.js` | Página de quem assiste: link curto, nomes, reações, economia de dados, volume equilibrado, print, clipe, zoom, modo cinema, atalhos, "por que trava", tirado/trancada, salas recentes, mixer do grupo |
   | `npx electron tests/e2e-webhost.js` | Transmitir pelo navegador (`/transmitir`, e o endereço antigo levando até ele), sozinho e entrando no grupo de um amigo, e a volta ao direto quando o servidor recusa a sessão do servidor de mídia |
   | `npx electron tests/e2e-app.js` | O app (escondido, perfil próprio): link fixo e com nome, câmera falsa no canto, lista de quem assiste, reações, economia de dados, pausa rápida, janela que não dá para capturar nunca vira a tela inteira, jogo minimizado com "já volta" até voltar, nome do jogo, câmera em qualquer lugar e com a tela parada, servidor de mídia que não manda vídeo ou que o servidor recusa, convite de grupo que chega no meio do início, atalho global, trancar e expulsar |

O teste do app usa a câmera falsa do Chromium e entrega ao app um canvas no lugar da captura (a captura
rápida do Windows não pega janelas fora dos monitores); todo o resto é o código de verdade.

`/api/room/create` aceita 20 salas por minuto por IP: espere um pouco entre rodadas seguidas.
