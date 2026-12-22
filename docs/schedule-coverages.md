# Transferência de agendamentos durante afastamentos

Esta operação troca o operador de agendamentos selecionados no CRM da empresa. A origem vem de `campanhas_clientes.OPERADOR`. Data, hora, prioridade, ordem, cadastro e fidelização são preservados na transferência. O encerramento segue a regra registrada na confirmação. A origem pode estar inativa durante a consulta. Para receber devoluções precisa estar apta.

## Antes de habilitar uma empresa

1. Verifique o destino do catálogo, o ambiente e o fuso global do MySQL da empresa. Teste a versão e o esquema em ambiente isolado. Confira os mecanismos InnoDB de `campanhas_clientes`, `clientes`, `operadores`, `campanhas`, `horarios`, `parametros` e `feriados`, as colunas de agenda, cadastro e telefonia, os índices por operador e horário e as rotinas externas que escrevem nesses registros. A transação recusa gatilhos de atualização na agenda e gatilhos nas tabelas novas. Verifique a visibilidade de metadados com o usuário do serviço.
2. Aplique [a migração aditiva](sql/20261218-schedule-coverages.sql) no CRM de cada empresa aprovada. Verifique as cinco tabelas, índices e a linha de configuração. A inicialização do serviço não executa DDL. O padrão inicial é `preserve`. Alterações pela engrenagem incrementam a revisão e valem para confirmações futuras. O parâmetro não ativa telefonia V2.
3. Confira a finalização usada nessa empresa. Os caminhos Web V1 e V2 encerram o vínculo na mesma transação do atendimento. Na V1 a linha pode ser reutilizada. Na V2 a regra de preservação impede que efeitos de fidelização do substituto mudem a carteira ou as outras ligações e mantém autoria da venda. Na regra `company` segue o comportamento existente da empresa. Verifique integrações Delphi ou outras que gravem diretamente no banco, pois elas podem ignorar essas proteções. Valide uma venda, uma remarcação, uma ligação comum e uma chamada da fila antes de liberar a empresa.
4. Atualize os dois serviços e confira `TENANT_TRANSACTION_SECRET`, conectividade e assinatura. Liste os nomes exatos separados por vírgulas em `SCHEDULE_TRANSFER_ENABLED_INSTANCES` no `customers-service` e no `instances-service`. Use `SCHEDULE_TRANSFER_PAUSED_INSTANCES` no `instances-service` durante a preparação. Aplique a mesma configuração a todas as réplicas. Libere novas transferências somente após todas as réplicas de atendimento protegerem os vínculos. Sem habilitação explícita as requisições da funcionalidade são recusadas.
5. A partir do frontend atualizado, use uma sessão de administrador e confira a ação `options`, os nomes, o relógio do CRM e `automaticEnabled`. Para Agenda Pública, valide a política do runtime, armazenamento de reservas, campanha, regras de elegibilidade e ao menos outro operador habilitado. A fila não está disponível a administradores com restrição de setor. Na Nunes o setor vem da sessão e é conferido novamente no CRM. O setor 3 tem escopo geral.

## Seletor de clientes

A ação assinada `customers` usa `context=list` para agendamentos ou `context=history` para o Histórico. A consulta recebe os mesmos filtros da operação, a página e `filters`. A autorização exige administrador da empresa. No Histórico, se um cliente do lote estiver fora do setor permitido ou tiver sido removido, o administrador restrito não acessa aquele lote. Os nomes antigos seguem esse mesmo escopo.

- O servidor filtra e agrupa antes de paginar. Cada página traz até 25 clientes, ordenados pelo nome e código interno. O total de cada cliente considera todos os agendamentos correspondentes. Atrasos anteriores na lista seguem os mesmos clientes escolhidos.
- A busca rápida aceita razão social, fantasia, documento, telefone e códigos. Os campos específicos de código usam igualdade. A pesquisa avançada usa o cadastro atual em `clientes`, `operadores` e `campanhas`. O filtro de campanha da tela de origem continua usando `campanhas_clientes.CAMPANHA`. A Transferência recusa filtros de compras.
- O seletor aceita uma ou várias opções de `ownerId`, `unitId`, `segmentId`, `groupId`, `originId`, `mediaId`, `campaignId` e `contactRoleId` em `filters`. Cada campo recebe um inteiro positivo em texto ou uma lista de 1 a 1.000 desses textos, sem repetições. Basta uma opção do campo corresponder. O cliente precisa atender simultaneamente aos demais campos, ao setor autorizado e aos critérios da operação. Se houver nome e cargos de contato, a mesma pessoa precisa satisfazer os dois critérios.
- `assignment` aceita uma opção ou uma lista de opções distintas entre `operator`, `representative` e `none`. Ao combinar esse filtro com `ownerId`, inclua `operator`. As escolhas de operadores identificam os responsáveis atuais do cadastro.
- `state` aceita uma UF ou uma lista de até 27 siglas distintas. Para vários municípios, envie de 1 a 1.000 pares distintos em `cityExact`, por exemplo `[{"state":"RS","city":"Caxias do Sul"},{"state":"SC","city":"Blumenau"}]`. Inclua as respectivas UFs em `state`. Cada município só corresponde à sua UF. A consulta agrupa os pares por UF e compara o nome completo do município, ignorando acentos, maiúsculas e espaços nas extremidades do nome cadastrado. A forma anterior de `cityExact` em texto e os campos legados de busca parcial continuam disponíveis. Cada critério aceita uma única forma por consulta.
- Verifique o mecanismo InnoDB dos catálogos opcionais antes de usar seus filtros. A transação inclui `segmentos`, `grupos`, `origens_sgr`, `unidades`, `midias`, `contatos` e `cargos` conforme a busca. Nome e cargo são conferidos no mesmo contato, sem multiplicar o número de agendamentos. No Histórico, critérios de presença ou ausência de dados cadastrais exigem um cadastro atual. A busca pelo nome histórico continua disponível mesmo para clientes removidos.
- Após a confirmação, `list` e `history` aceitam `customerIds` com 1 a 1.000 chaves distintas. Omitir o campo mantém a consulta sem esse filtro. No Histórico, o campo de texto legado `customer` continua aceito separadamente. Cliente, destino e programação devem coincidir no mesmo item.
- Ao marcar um agendamento, a interface conserva o cliente exibido e envia `items[].expectedCustomerId` na prévia e na confirmação. O servidor confere essa precondição com o vínculo atual e a inclui na assinatura da prévia. Se o vínculo mudar, o administrador deve retirar o item e marcá-lo novamente. Os demais continuam disponíveis. O campo é opcional para solicitações legadas e não atribui clientes.
- O Histórico retorna `scheduledIds` para todo o lote e `matchingScheduledIds` para a parte que atende aos filtros. A alteração de prazo envia a revisão e todos os `scheduledIds` vistos pelo administrador. Sob bloqueio, o serviço verifica a composição exata de cada lote antes de alterar o prazo. Uma divergência preserva aquele prazo e devolve conflito para nova confirmação. Os demais lotes podem ser atualizados na mesma operação. Clientes legados que omitem as chaves de programação continuam sujeitos à revisão e à existência de pendências.

## Operação e recuperação

- O operador de origem e o administrador aparecem pelo nome. A consulta usa páginas de 50 e o histórico usa 25. Uma confirmação cobre até 100 agendamentos. Equilibrar o dia inclui a carga existente, com cada atraso contado uma vez no dia atual. Dividir o lote usa apenas os selecionados. A escolha manual tem precedência e a fila exige escolha explícita.
- A prévia guarda por 30 minutos as atribuições vistas, a revisão da regra e a assinatura. Ela não altera a agenda. Na confirmação o servidor confere a mesma seleção, verifica os destinos e grava juntos os registros aptos, o histórico e o comprovante. Conflitos voltam para revisão. Uma falha de banco reverte a transação. Uma prévia vencida ou uma mudança na regra requer outra confirmação.
- Se a resposta se perder, consulte `receipt` com a mesma operação e o mesmo administrador. Somente o erro específico de comprovante ausente libera uma nova tentativa após encerrar aquela chave. Falhas de transporte não confirmam se houve gravação. Não reaproveite identificadores de operação.
- A devolução utiliza o agendamento, cliente, campanha e destino vinculados à transferência. O encerramento e o repasse encerram o vínculo. Uma remarcação mantendo o responsável conserva a cobertura e o horário mais recente. O administrador escolhe se a devolução automática inclui os remarcados. Os demais ficam para revisão manual. Ajustes de prazo e cancelamento têm revisão por transferência e aceitam até 100 por operação.
- Cada processo inicia um ciclo por empresa habilitada e aguarda 15 segundos após o ciclo para executar outro. Processa até dez transferências por ciclo, uma por transação. O prazo é a primeira hora permitida no relógio civil do CRM. A disponibilidade da automação requer ciclo bem-sucedido nos últimos 90 segundos. Atrasos no serviço são recuperados no próximo ciclo. Uma reserva ou atendimento em curso posterga a tentativa por um minuto. Confira finalizações abandonadas no AMI legado antes de intervir.
- Acompanhe os registros de devolução automática e os erros por empresa. Confira o histórico e os itens pendentes ou em revisão após reinícios. Para investigar, consulte `crm_schedule_coverages`, `crm_schedule_coverage_items`, `crm_schedule_coverage_events`, `crm_schedule_coverage_receipts` e `crm_schedule_coverage_settings` no CRM autorizado. Preserve o histórico e restrinja o acesso aos dados do cadastro.

## Suspensão e reversão

Inclua a empresa em `SCHEDULE_TRANSFER_PAUSED_INSTANCES` em todas as réplicas do `instances-service`. Mantenha as listas de ativação dos dois serviços, as proteções de telefonia e o processamento de prazos. Concilie os itens com `active_schedule_id` preenchido pelo histórico. Cancelar um prazo mantém a atribuição atual. Antes de retirar a versão, confirme o destino de cada item e a inexistência de devoluções ou vínculos ativos. Preserve as tabelas para consulta e recuperação. A reversão de código não implica excluir dados ou refazer transferências antigas.

## Ensaio local

Use dois MySQL descartáveis em loopback nas portas 14355 e 14380 com credenciais de teste compatíveis com os arquivos de ensaio. Os testes criam e removem bancos de nomes aleatórios. Nunca aponte para bases compartilhadas.

```powershell
npm.cmd run build
$env:RUN_SCHEDULE_COVERAGE_MYSQL='1'
$env:SCHEDULE_COVERAGE_MYSQL_PORTS='14355,14380'
$env:RUN_SCHEDULE_BATCH_MYSQL='1'
$env:SCHEDULE_BATCH_MYSQL_PORTS='14355,14380'
$env:DELPHI_QUEUE_MYSQL_PORTS='14355,14380'
$env:FINISH_V2_MYSQL_PORTS='14355,14380'
$env:RUN_TELEPHONY_RUNTIME_MYSQL='1'
$env:TELEPHONY_RUNTIME_MYSQL_PORTS='14355,14380'
node --test --test-concurrency=2 tests/schedule-coverage*.test.cjs tests/schedule-batch.mysql.test.cjs tests/telephony-delphi-queue.test.cjs tests/telephony-queue-reservations.mysql.test.cjs tests/telephony-finish-v2.mysql.test.cjs tests/telephony-runtime.mysql.test.cjs
```

O teste HTTP entre serviços está em `customers-service/tests/schedule-transfer-mysql.test.ts` e usa o build desta pasta.
