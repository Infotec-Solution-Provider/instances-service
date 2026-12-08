# Regras de novo dígito (G05)

Execute `20261207-phone-digit-rules.sql` no banco CRM de cada empresa incluída na
publicação. Comece por um banco descartável e confira `SELECT DATABASE()` antes
de executar o DDL em homologação. As duas tabelas devem ter engine InnoDB e as
chaves primárias do script. Se a execução parar entre os dois `CREATE TABLE`,
confira `SHOW CREATE TABLE` da tabela existente e execute o segundo `CREATE`
separadamente. Depois, publique `instances-service` e `customers-service` antes
de liberar a tela.

As tabelas começam vazias. A ausência de uma regra equivale ao modo `legacy` na
revisão zero. O comando assinado salva o modo anterior, o novo modo e a revisão
resultante no histórico, com operador da sessão e horário UTC, na mesma transação
da mudança. Voltar a `legacy` incrementa a revisão e mantém a linha para impedir
que uma edição antiga seja aceita novamente.

Para validar em dois MySQL locais descartáveis de senha vazia, disponíveis
somente em loopback nas portas 13491 e 13492:

```powershell
npm run build
$env:RUN_PHONE_DIGIT_RULES_MYSQL = 'true'
node --test tests/phone-digit-rules.mysql.test.cjs
Remove-Item Env:RUN_PHONE_DIGIT_RULES_MYSQL
```

O teste cria bancos com prefixo `phone_digit_rules_` e remove somente os bancos
que criou. Use `PHONE_DIGIT_RULES_MYSQL_PORTS` para trocar as portas. Para
reverter o código, restaure as versões anteriores dos serviços e preserve as
tabelas para manter o histórico de configuração.
