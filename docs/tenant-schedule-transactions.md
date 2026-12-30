# Transporte transacional da edição de agendas

`POST /api/instances/:instance/transactions` recebe comandos assinados de serviços internos. A operação `telephony.schedule.edit` executa um UPDATE em campanhas_clientes e um INSERT do recibo/auditoria em telephony_schedule_edits. Cada uma exige uma linha afetada. O tenant resolve a conexão pelo catálogo existente. Host, banco e credenciais ficam fora do pedido.

Configurar o mesmo `TENANT_TRANSACTION_SECRET`, aleatório com pelo menos 32 bytes, no customers-service e instances-service do ambiente. Não colocar essa chave no frontend. A assinatura HMAC SHA-256 vincula timestamp, nonce, caminho e JSON completo. Pedidos sem configuração/assinatura válida, fora de 60 segundos ou com nonce repetido não executam SQL. Não existe fallback para a rota SQL legada nem retry automático.

A camada transacional existente mantém uma conexão e exige InnoDB para todas as tabelas declaradas. A API confere triggers sob os locks de metadados e recusa escritas com triggers ainda não revisadas. As regras de edição, escopo, elegibilidade, CAS e recibo ficam no customers-service. O transporte aceita SQL produzido por esse serviço confiável; a assinatura é uma credencial de serviço e não deve ser entregue a usuários.

Erros retornam somente `code` e `outcome` (`NOT_COMMITTED` ou `UNKNOWN`), sem SQL, parâmetros ou dados de driver. `TENANT_TRANSACTION_AFFECTED_ROWS` aborta e faz rollback antes do próximo comando. Falha na confirmação do COMMIT permanece UNKNOWN. Cabe ao domínio reconciliar pelo recibo durável, nunca por mera igualdade dos campos.

Antes de disponibilizar: validar schema/triggers no tenant de destino, aplicar a migration revisada do customers-service e configurar as chaves por ambiente. Nenhum DDL ou alteração de produção ocorre no startup. Publicar instances-service compatível antes do customers-service e frontend. A validação local não comprova funcionamento do CRM real; tenants com triggers não revisadas permanecem bloqueados.

Testes: `npm test` inclui contrato HTTP/assinatura/CAS/outcome e a fundação transacional. A suíte MySQL da fundação e a de edição no customers-service são opt-in, com bancos sintéticos locais.
## Propostas (frente G16–G18, branch isolada)

O comando `crm.proposal.change` aceita somente os templates exatos de `src/crm-proposals/sql.ts`, com dois statements (mutação e evento). A finalização pode anexar pares exatos de criação/cancelamento e auditoria após agenda/histórico/recibo. Templates são espelhados no customers-service. A operação mantém HMAC, tenant do catálogo, validação de engines e triggers e não abre execução SQL ao navegador.

Propostas usam REPEATABLE READ, locks por operação/proposta/vínculos de compra e CAS com revisão de auditoria para evitar aceitação de um snapshot após alteração e reversão do valor. FKs desconhecidas para propostas bloqueiam exclusão. A atomicidade continua dependente de tabelas InnoDB e triggers revisados. Não houve validação MySQL real ou publicação nesta frente.

## Janela local de ligação (T16)

O piloto exige `ADMIN_ENVIRONMENT=homolog` e `SCHEDULE_WINDOW_ENABLED_INSTANCES=infotec,suprimaxxi`. Uma lista vazia desativa a regra. Apenas essas duas empresas são elegíveis. Antes da ativação, validar as tabelas InnoDB e os índices do CRM de cada empresa, os turnos, as permissões da fila e o relógio da conexão. Preparar Instances primeiro, seguido de Customers, WhatsApp e frontend. Coordenar a ativação e a reversão entre os serviços para que prévia e gravação usem a mesma política. O WhatsApp também requer a chave da transação assinada.

### Consulta interna

Enviar o comando assinado ao endpoint acima com as propriedades na raiz do JSON.

```json
{
  "operation": "crm.schedule.window",
  "actorId": 5,
  "operatorId": 5,
  "customerId": 7,
  "scheduledAt": "2026-12-15T09:00:00",
  "scheduleId": 11
}
```

O campo opcional `scheduleId` identifica o vínculo a excluir da ocupação. O operador precisa estar ativo e a ficha deve pertencer ao cliente indicado. Um operador comum só consulta outro responsável a partir de ficha própria ou reserva ativa da fila, obedecendo à permissão de delegação. Um administrador pode escolher o responsável. O valor zero indica ausência de responsável e bloqueia o horário.

O objeto `data` inclui `enabled`, `allowed`, `reason`, `offsetHours`, `customerAt`, `nextAt` e `nextCustomerAt`. Datas seguem o formato civil do exemplo, sem conversão pelo fuso do servidor Node. A prévia não reserva vaga. Se a escolha for inválida, oferecer a sugestão para confirmação. Se os campos de sugestão forem nulos, manter a agenda original. Fora do piloto a consulta responde com `enabled=false`.

### Regras no CRM

- O horário do CRM é o de Brasília. A agenda e a fila Web usam as regras de `src/geo/customer-time-zone.ts`. O arquivo deve ser idêntico em Instances e Customers para a seleção de chamadas e o relatório de ordem prevista. O filtro de fuso da fila continua respeitando `parametros.FUSO_HORARIO`. A prioridade de ordenação por estado continua independente desse cálculo.
- As diferenças em relação a Brasília são as do [Observatório Nacional](https://www.gov.br/observatorio/pt-br/assuntos/areas-de-atuacao/tempo-e-frequencia/brasil). A regra municipal distingue Fernando de Noronha e os [11 municípios do oeste do Amazonas](https://www.tre-am.jus.br/comunicacao/noticias/2026/Setembro/eleitorado-do-amazonas-deve-ficar-atento-aos-horarios-de-votacao-nas-eleicoes-2026). Revisar estes dados se houver mudança oficial. A tabela legada `uf` não fornece o fuso à versão Web.
- Usar cidade e UF do cliente. Para endereços incompletos, consultar a cópia GEO do IBGE em `crm_municipalities` pelo código compatível com os dados preenchidos ou, sem UF válida, pelo nome único. Na ausência de catálogo, usar os dados preenchidos. Para UF conhecida sem município identificado, usar o fuso principal da UF. Se a localização não puder ser determinada, usar Brasília e informar `fallbackCount: 1` na prévia individual ou no item do lote. O deslocamento zero de uma localização conhecida não produz alerta.
- Os turnos ativos de `operadores.HORARIO` em `horarios` definem o expediente nos dois relógios. O início da ligação precisa cair dentro de um dos três turnos em cada relógio, com entrada inclusiva e saída exclusiva. Sem turno válido, a regra responde `MISSING_SHIFT`.
- A pesquisa respeita a data civil em ambos os relógios, os fins de semana e feriados conforme `parametros` e `feriados`, o limite de dias e o teto diário por responsável. Busca o próximo minuto disponível por até 42 dias, limitada pelo prazo configurado. Acima de 30 mil compromissos na consulta, a operação sinaliza indisponibilidade.
- Ao agendar, reagendar ou [transferir ligações do CRM](schedule-coverages.md#operação-e-recuperação), o operador pode receber clientes diferentes com a mesma data e hora de início. A fila define a ordem pela prioridade e cada ligação conta para os limites diários configurados. A prévia, as sugestões e a gravação exigem pelo menos 15 minutos entre horários de início distintos, inclusive fora da grade e na virada do dia. A geração de campanhas continua verificando a ocupação também no horário exato.
- A validação na gravação bloqueia o registro do responsável, verifica a ocupação atual e preserva a regra de feriados G02. Inclui criação individual, edição de data ou responsável, finalizações com horário escolhido (V1, reserva Delphi e V2), geração de campanhas e retorno individual vindo do WhatsApp. Rediscagens automáticas e retornos calculados pelo resultado seguem as regras específicas desses fluxos.

### Recompra na agenda

Nas empresas com Solicitar ou Bloquear, o limite inclusivo usa a previsão da Monitoria. A consulta considera os dias distintos de compras desde 01/01/1970 com situação diferente de C, inclusive quando a situação é nula. Soma à última compra o intervalo médio entre dias de compra, arredondado em segundos. A comparação usa a data civil resultante. Sem dois dias válidos, vale a última compra mais o período do cadastro. Sem prazo calculável ou em Permitir, a recompra não restringe a agenda.

Na prévia da Monitoria, uma data posterior ao limite inclui `repurchase` com `dueDate`, `daysOverdue` e `basis` (history ou registration). Em Solicitar o item continua apto, sujeito à confirmação do supervisor. Em Bloquear ele recebe `REPURCHASE_BLOCKED`. A confirmação recalcula o prazo e confere a versão da prévia. Alterar só a prioridade ou o responsável sem alterar a data e a hora não exige nova autorização de recompra.

### Liberação de um lote de campanha

O comando assinado `crm.schedule.batchWindow` recebe `actorId` de um administrador ativo, `operatorId` positivo, `customerIds` com 1 a 2.000 códigos únicos e `scheduledAt` no mesmo formato civil da consulta individual. Retorna `data` com `enabled`, `allowed`, `reason`, `nextAt` e `offsets`. Os deslocamentos conhecidos aparecem em ordem crescente, sem repetição. O campo opcional `fallbackCount` conta os clientes para os quais se aplicou Brasília por falta de localização. Eles participam da validação com deslocamento zero.

A campanha define o público elegível, inclusive clientes inativos quando previstos pelos critérios. A hora comum de liberação deve atender todos os fusos, os turnos do operador e o calendário. A ocupação anterior é verificada uma vez por horário. Cada novo vínculo entra no cálculo do limite diário.

A gravação em `crm.campaign.generate` bloqueia o operador e a campanha. Após o INSERT SELECT, a transação relê os vínculos da campanha a partir da primeira chave gerada, aceita lacunas entre as chaves e confere a contagem, o estado pendente, o operador e a data de cada linha. A revalidação desconsidera apenas as chaves efetivamente inseridas. Divergência ou janela inválida reverte todos os vínculos novos e a atualização de `GERADO_LISTA`. A próxima janela exige confirmação explícita.

### Gravação do WhatsApp

O comando `crm.schedule.whatsapp` exige `customerId`, `operatorId`, `scheduledAt`, `scheduleId`, `expectedCompleted` booleano, `expectedOperatorId` e `expectedScheduledAt`. Os dois últimos campos podem ser nulos e precisam refletir o valor original, inclusive a diferença entre zero e nulo. Com a última ficha bloqueada, a transação confere vínculo, conclusão, operador e data. Atualiza a pendência ou cria um novo compromisso na campanha da ficha concluída. O retorno contém `data.scheduleId`.

Alteração concorrente retorna `TENANT_SCHEDULE_WINDOW_CHANGED`. Conflito de janela retorna `TENANT_SCHEDULE_WINDOW_BLOCKED`. Ambos respondem HTTP 409 e exigem nova conferência. O fechamento do chat e o commit no CRM são operações separadas. Em caso de resultado incerto, conferir a Monitoria antes de repetir qualquer gravação.

### Validação local

`npm test` executa os testes de contrato, autorização e cálculo. Para a suíte transacional, usar bancos descartáveis em loopback com `RUN_SCHEDULE_WINDOW_MYSQL=1` e `SCHEDULE_WINDOW_MYSQL_PORTS` contendo as portas locais separadas por vírgula. A suíte `FINISH_V2_MYSQL_PORTS` cobre rollback da janela em telefonia e repetição de um recibo confirmado.
