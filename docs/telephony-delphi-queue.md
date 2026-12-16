# Seleção operacional da próxima ligação Delphi

O seletor canônico fica em `src/telephony-runtime/delphi-queue.ts`. Ele usa as regras de `TfrmAtivo.DisparaLigacao` de `sgr/sgr/uAtivo.pas` e o relógio civil do CRM capturado na transação. Busca uma agenda por vez, na ordem abaixo. O chamador da transação controla a reserva, a concorrência e a retomada.

| Etapa Delphi | Critério |
| --- | --- |
| `q7`, linhas 492–537 | Recupera a última chamada iniciada pelo operador, marcada como concluída e com resultado nulo ou zero, quando o cliente continua ativo e a campanha existe. Considera as datas zero legadas. |
| `q-1`, linhas 563–638 | Busca agendas prioritárias próprias ou de representante elegível, mesmo com campanha pausada. |
| `q0`, linhas 773–842 | Busca agendas prioritárias compartilhadas em campanhas já iniciadas e vinculadas ao operador. Aplica seus filtros de DDD e UF. Considera campanhas pausadas nesta etapa. |
| `q1`, linhas 922–1082 | Busca agendas próprias ou de representante elegível em campanha despausada. A conferência preliminar do representante usa o mesmo vínculo exigido na busca. |
| `q2`, linhas 1222–1290 | Busca agendas compartilhadas em campanhas já iniciadas, vinculadas ao operador e despausadas. Aplica seus filtros de DDD e UF. Preserva o deslocamento `LIMIT 1,1` do Delphi. A etapa precisa de pelo menos duas agendas elegíveis. |

As quatro buscas de novas agendas usam `CONCLUIDO='NAO'`, data de agendamento até o instante da consulta, `FONE1` com pelo menos 10 caracteres, cliente ativo e `OPERADOR_LIGACAO` vazio ou zero. Aplicam as exclusões de cidade, UF, ERP e segmento. As agendas prioritárias são `-200, -102, -250, -240, -245, -260, -270, -280`. Agendas compartilhadas usam `OPERADOR=0`. No SQL Delphi, `OPERADOR IS NULL` é combinado com `OPERADOR <> -2` e a comparação com nulo elimina a linha.

Quando o operador recebe agendas de representante, a vaga `OPERADOR=-2` exige vínculo em `campanhasxoperadores`. Com prazo de última compra positivo, o cliente precisa ter comprado antes do limite. Sem prazo positivo, a regra legada mantém excluídos os clientes marcados como representante. As duas etapas compartilhadas excluem esses clientes independentemente do perfil. Com `FUSO_HORARIO='S'`, as novas agendas verificam o primeiro horário do operador com o ajuste de hora da UF do cliente. Uma UF vazia passa por esse filtro.

O seletor reconhece as expressões fixas gravadas pelo Delphi e o formato compilado pelo cadastro web. Usa o código da agenda para resolver empates. Se `ORDERBY` estiver ausente ou usar uma expressão desconhecida, a seleção retorna erro de configuração. A mensagem deve orientar a conferência em **Campanhas → Ordenação**.

A consulta de `prioridade_campanha` ocorre depois da escolha da agenda, como no Delphi. Uma janela ativa que abrange a UF da agenda reverte a transação. A consulta mantém a agenda de maior precedência e registra as instruções executadas antes do bloqueio.

As opções de discagem usam os três telefones gravados na agenda, em ordem. A validação considera 10 a 12 dígitos após normalizar a apresentação. A descrição vem da agenda ou da posição correspondente no cadastro quando a descrição da agenda estiver nula. A rediscagem `-100` é gerada por `uFinaliza.pas:1655` com o número escolhido no primeiro telefone. Ela participa de `q1` conforme a ordenação configurada.

O retorno do comando interno assinado lista as instruções da consulta em ordem de execução. Cada item contém o SQL parametrizado e os valores vinculados em `params`, na ordem dos marcadores. A seleção, a consulta da agenda reservada e as operações de reserva já registradas nessa trilha usam o mesmo formato.

O campo interno `delphiFile` identifica o arquivo correspondente à etapa. Em uma reserva, cada fase `q-1.txt`, `q0.txt`, `q1.txt` e `q2.txt` é um único UPDATE com a seleção ordenada na subconsulta. O UPDATE materializa até uma agenda candidata e confirma o mesmo estado antes de marcá-la como atendida. A trilha registra cada fase executada, com o número de agendas afetadas pelo comando. Zero abrange uma fase vazia ou uma alteração concorrente detectada pelas condições do UPDATE. A prévia usa SELECT e `q7.txt` usa SELECT em ambos os fluxos.

Para uma nova reserva confirmada, a releitura da agenda tem o nome `q1_3.txt` após `q-1`, `q1_4.txt` após `q0`, `q1_1.txt` após `q1` ou rediscagem e `q1_2.txt` após `q2`. A consulta de reserva existente e as releituras de `q7` ficam sem esse rótulo. `Q5.TXT` e `Q6.TXT` estão comentados no Delphi.

Para validar a compatibilidade SQL, execute `npm run build` e `node --test tests/telephony-delphi-queue.test.cjs`. A variável `DELPHI_QUEUE_MYSQL_PORTS` aceita portas de instâncias descartáveis locais.

## Reserva e finalização

A operação assinada `telephony.runtime` usa `reserve` para selecionar e reservar uma agenda. A transação registra o operador da ligação, preserva o responsável da carteira e abre ou reaproveita uma tentativa em `historico_cli`. Outra aba do mesmo operador recupera a reserva existente. O identificador da operação permite repetir a mesma consulta mesmo depois da liberação, sem avançar de novo.

A confirmação do UPDATE devolve o código da agenda e distingue o operador anterior zero de nulo. A releitura da agenda travada recupera o responsável e o resultado anteriores, preservados pelo UPDATE. A reserva serializa as aquisições pelo bloqueio do Delphi quando ele possui uma linha. Nos demais casos, usa uma chave transitória no registro de operações, liberada na mesma transação.

`currentReservation` retoma o atendimento do operador e `preview` consulta a seleção sem criar reserva. A próxima ligação automática usa o identificador do recibo do atendimento concluído e exclui o agendamento encerrado. A reserva requer `telephony_queue_reservations` e `telephony_queue_operations` em InnoDB. Somente em Infotec homolog, com destino fixado no CRM compartilhado, as tabelas têm prefixo `homolog_p03_`.

A finalização encerra o histórico aberto e libera a reserva no mesmo commit. Quando há retorno, cria uma agenda sucessora baseada no horário civil e no cadastro de telefones vigente no CRM. A reserva reconhece alterações externas à sessão e recupera casos obsoletos na próxima consulta com uma nova operação. Para reclassificar tentativas perdidas do cliente como `-10`, o Web exige fim registrado e preserva outras reservas em andamento.

## Cópia local de desenvolvimento

Somente no lançador isolado de testes, defina `CRM_LOCAL_QUEUE_TENANTS` com a mesma lista em Instances e Customers, por exemplo `empresa_a,empresa_b`. Use nomes em minúsculas separados por vírgula, sem espaços. Deixe a variável ausente em homologação e produção.

O Instances requer `NODE_ENV=development`, `ADMIN_ENVIRONMENT=homolog`, `CRM_LOCAL_SERVICE=instances-service`, `LISTEN_PORT=8000` e um catálogo MySQL em `127.0.0.1:3307/homolog_local_instances`. Confira no catálogo o destino de cada empresa e use uma conta limitada às cópias. A fila exige `127.0.0.1:3306/local_<empresa>` e conserva o prefixo das tabelas de origem. A transação rejeita uma divergência de destino antes de abrir o pool. O modo local não habilita discagem.
