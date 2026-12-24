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
   | `npx electron tests/e2e-viewer.js` | Página de quem assiste: link curto, nomes, reações, economia de dados, volume equilibrado, print, clipe, zoom, modo cinema, atalhos, "por que trava" (em 120 fps com o jogo a 55 não culpa o PC de quem transmite), tirado/trancada, salas recentes, mixer do grupo |
   | `npx electron tests/e2e-webhost.js` | Transmitir pelo navegador (`/transmitir`, e o endereço antigo levando até ele), sozinho e entrando no grupo de um amigo, tela parada e tela que quase não mexe (sem travada falsa), e a volta ao direto quando o servidor recusa a sessão do servidor de mídia |
   | `npx electron tests/e2e-app.js` | O app (escondido, perfil próprio): link fixo e com nome, a janela de um jogo aberto já vem escolhida (com um aviso só), câmera falsa no canto, lista de quem assiste, reações, economia de dados, pausa rápida, janela que não dá para capturar nunca vira a tela inteira, jogo minimizado com "já volta" até voltar, nome do jogo, câmera em qualquer lugar e com a tela parada, tela parada ou que quase não mexe (sem travada falsa, quem chega depois vê a imagem, repete menos com jogo, pausa rápida na hora), servidor de mídia que não manda vídeo ou que o servidor recusa, convite de grupo que chega no meio do início, atalho global, trancar e expulsar, GPU ocupada (o encoder demora a aceitar cada frame: o app não desenha frames para jogar fora e a imagem segue), captura mais rápida que a transmissão (um jogo a 100 fps numa transmissão de 60: fica um quadro por tempo de quadro, não a metade), 120 fps (o ritmo de envio deixa passar 120 por segundo, a captura é pedida a 240 e o PC ocupado desce para 60 e depois 30, um degrau por vez), bitrate pelos quadros que saem de verdade (jogo a 35 no 60 recebe o planejado por quadro) e no máximo 0,075 bit por pixel numa placa AMD, tamanhos sempre pares (a GPU recusa ímpar: uma janela 1906x1073 sai 1906x1072, e a cópia leve de quem economiza dados também), uma transmissão que acabou em 30 automático deixa a próxima começar no fps escolhido, relatório do minuto com o bitrate que saiu e o QP de cada link, PC sem codificador de vídeo na placa (encenado e, num segundo app aberto com a codificação por hardware do Chromium desligada, de verdade): a escolha guardada de 1080p 120 sai em 720p 60 no OpenH264 com o aviso e continua guardada, um link visto na GPU devolve a escolha, e 1080p escolhido à mão sai na hora e continua na próxima vez que o app abre |
   | `npx electron tests/e2e-update.js` | A tela de carregamento que atualiza antes de abrir (não usa o servidor local: sobe um servidor de atualização falso e um "instalador" que só anota como foi aberto): procura, baixa mostrando o progresso e instala antes da janela do app; download demorado oferece "Abrir e atualizar depois" e segue no aviso; servidor que demora a responder não segura o app; com o app aberto nada reinicia sozinho e fechar instala; versão já baixada instala ao abrir sem perguntar ao servidor, para depois de duas tentativas; ignora instalador alterado, apaga instaladores velhos, convite de grupo abre direto, e rodando do código nunca instala sem o modo de teste |
   | `npx electron tests/e2e-native.js` | A captura direta (só no Windows): 60 e 30 fps até quem assiste, câmera junto, o capturador que cai e volta sozinho, trocar para a captura do Chromium ao vivo e voltar, pausa, um início que falha (a sala não responde) não deixa captura nem som rodando, e a captura de 1 fps ao lado, que deixa o app ver qual codificador está em uso |

O teste do app usa a câmera falsa do Chromium e entrega ao app um canvas no lugar da captura (a captura
rápida do Windows não pega janelas fora dos monitores); todo o resto é o código de verdade.

O teste da captura direta põe o capturador nativo no modo cartão de teste (uma imagem laranja no lugar da
tela). A captura de 1 fps ao lado abre de verdade, mas na tela de teste do próprio Chromium (id -3, um
desenho): nenhum dos dois olha a tela.

## Medir com um jogo de verdade

`tests\medir-captura.ps1` mede quanto cada captura custa ao jogo e quantos fps a transmissão manda. São
8 medições de cerca de 1,5 min (uns 15 min no total): o jogo sozinho, a captura antiga (a de quem tem
Windows 10), a captura direta e a captura de hoje deste PC, duas vezes cada, em ordem trocada. O
FrogShare de teste e quem assiste falam com um servidor local, e os resultados ficam em
`tests\resultados` (fora do Git). Nada sai do PC.

1. **PresentMon**, a ferramenta da Intel que mede o FPS do jogo: em
   https://github.com/GameTechDev/PresentMon/releases, na versão 2.x mais nova, baixe
   `PresentMon-<versão>-x64.exe`. Não precisa instalar.
2. Feche o FrogShare instalado (ícone perto do relógio > Sair).
3. Abra o jogo e vá para um lugar onde dá para ficar parado (treino, menu de prática). Para saber o nome
   do executável: Gerenciador de Tarefas > Detalhes (por exemplo `League of Legends.exe`).
4. Num PowerShell comum, na pasta do projeto:

   ```
   powershell -ExecutionPolicy Bypass -File tests\medir-captura.ps1 -Jogo "League of Legends.exe" -PresentMon "$env:USERPROFILE\Downloads\PresentMon-2.3.0-x64.exe"
   ```

5. Em cada medição: clique em **Sim** no aviso do Windows (o PresentMon precisa de administrador), volte
   para o jogo com Alt+Tab e fique parado, olhando para o mesmo ponto. Depois de 1,5 min, volte ao
   PowerShell e aperte Enter.
6. No fim ele mostra a tabela e salva `relatorio.md` na pasta da medição.

Se o jogo estiver na segunda tela, acrescente `-Tela 1`. Para conferir o roteiro sem jogo e sem
PresentMon (com o cartão de teste no lugar da tela): `tests\medir-captura.ps1 -Ensaio`.

O espectador de teste roda no mesmo PC, então o custo absoluto inclui ele decodificar a imagem: compare
as capturas entre si.

`/api/room/create` aceita 20 salas por minuto por IP: espere um pouco entre rodadas seguidas.
