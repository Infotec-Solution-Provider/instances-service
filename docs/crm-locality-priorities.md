# Prioridades por localidades no CRM

O catálogo oficial de municípios fica no cache do Instances e é copiado para o CRM quando um administrador importa as prioridades. A fila e a previsão consultam o banco CRM. O catálogo também atende as associações de DDD, com leitura dos vínculos antigos durante a transição. Endereços continuam armazenando os campos do ERP. O código IBGE acompanha gravações de endereço do CRM após o provisionamento.

## Ativação por empresa

1. No banco CRM confirmado para a empresa, conferir os consumidores de `parametros.ORDERBY` e a compatibilidade do cliente legado. Anotar o valor original e guardar cópia de segurança. Aplicar `sql/20261127-crm-locality-priorities.sql`, uma vez para o ALTER.
2. Publicar versões compatíveis dos três serviços e do frontend antes de ativar. O modo anterior continua até a ativação. Em **Campanhas → Ordenação → Localidades**, escolher **Importar prioridades atuais**. A importação usa `MAX` para duplicatas e mantém os pesos e empates do cadastro anterior quando resolvidos pelo IBGE.
3. Verificar o preenchimento dos códigos de endereço em lotes. No Instances, definir a conexão no ambiente e rodar `node scripts/backfill-crm-municipalities.cjs --database NOME`. Conferir a contagem e acrescentar `--apply` para atualizar o campo. O comando pode ser repetido. Registros ambíguos ou sem correspondência conservam o endereço textual com código vazio.
4. Em Localidades, comparar com a ordem atual. A comparação usa os critérios geográficos configurados e identifica divergências de pesos de clientes ativos com agendamentos em aberto. Revisar as localidades legadas sem vínculo único. Registrar também a ordem prevista para um mesmo operador e horário de referência.
5. Após ativar, conferir a fila prevista e a próxima discagem com a mesma referência. Validar filtros, exceções e vínculos DDD da empresa. Os atalhos de cadastro manual ficam disponíveis no painel enquanto a prioridade antiga está em uso.

Para reverter a ativação, restaurar o `ORDERBY` e a sequência/modo a partir do snapshot anterior, considerando quaisquer alterações de critérios feitas entre a ativação e o rollback. Preservar as tabelas aditivas e os registros legados. Uma atualização dos nomes e códigos oficiais pode ser iniciada no painel sem reimportar as listas.
