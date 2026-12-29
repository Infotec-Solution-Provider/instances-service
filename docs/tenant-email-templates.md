# Templates de e-mail do CRM

O Marketing envia o comando interno `crm.email.template` à rota assinada de [transações do tenant](tenant-database.md). Ele autentica a sessão, exige o módulo de e-mail e uma sessão direta, sanitiza o HTML e cifra os anexos antes de assinar. O Instances identifica a empresa pela rota e pelo catálogo e revalida o operador e as permissões na própria transação.

## Preparação do banco da empresa

1. Conferir que `operadores`, `w_setores`, `config_mail` e `config_mail_operador` usam InnoDB. O modelo compartilhado deve ter `CODIGO` como chave primária INT assinada com incremento automático. Os vínculos precisam de `CODIGO` com incremento automático e índices em `CODIGOOPERADORES` e `CODIGOCONFIGEMAIL`. Verificar se há gatilhos nas tabelas de escrita. O comando recusa gravar em tabelas com gatilhos sem revisão.
2. Aplicar [a migração do CRM](sql/20261228-crm-email-templates.sql) antes de habilitar o catálogo web. Ela cria duas tabelas InnoDB e mantém os modelos e vínculos atuais. Em uma nova execução, conferir a estrutura existente com `SHOW CREATE TABLE`. Não há migração no startup.
3. Conferir as chaves estrangeiras e a capacidade de leitura e escrita do usuário da aplicação. Os vínculos seguem no Delphi. A exclusão de um modelo no Delphi remove as informações web desse modelo e seus anexos por `ON DELETE CASCADE`.
4. Em importações e restaurações, preservar os códigos. Um `REPLACE` no registro pai pode eliminar regras e anexos. Usar `UPDATE` para registros existentes. A chave estrangeira impede `TRUNCATE` do pai. Restaurar primeiro os modelos, depois os metadados e por último os anexos. Para reverter a aplicação, preservar as tabelas de extensão enquanto os dados forem necessários. As alterações compartilhadas continuam visíveis no Delphi.

## Gravação

- `actorId` vem da sessão autenticada pelo Marketing. Só um administrador ativo cria modelos e edita acessos. Um editor delegado interno e ativo pode alterar somente o assunto e o corpo do modelo delegado. O bloqueio de uso e a delegação de edição são independentes.
- Na criação, `changes` exige `description`, `subject` e `html`. Na edição, informar `id`, `expected` e ao menos `changes.subject`. Omitir `html` preserva o corpo legado. A descrição comporta 50 caracteres, o assunto e cada lista de cópias comportam 60. O corpo aceita até 65.535 caracteres representáveis em Windows-1252. O Marketing codifica caracteres adicionais do HTML como entidades numéricas.
- `config_mail` recebe os campos comuns, incluindo `ALTERAR_DADOS_EMAIL`. Apenas as diferenças em `userIds` alteram os vínculos diretos em `config_mail_operador`. Os campos `active`, `locations`, `blockedIds`, `sectorIds`, `profiles` e `editorIds` ficam na extensão web. Os modelos legados começam ativos nos quatro locais de uso. Os novos começam no e-mail individual quando o administrador não especifica os locais.
- `expected` é o SHA-256 hexadecimal de `JSON.stringify([id,description,subject,html,cc,bcc,editable,revision,userIds])` em UTF-8. Usar textos brutos com nulos convertidos para strings vazias, `editable` booleano pelo valor `S`, revisão zero para modelos sem extensão e IDs diretos positivos distintos em ordem numérica crescente. Os locks em `REPEATABLE READ` acompanham a conferência dos dados do Delphi e da revisão web até o commit.
- O retorno confirmado é `{"data":{"id":33}}` para o modelo 33. Em conflito de revisão, reler o modelo. Em resultado incerto de commit, conferir o catálogo antes de qualquer nova gravação. O serviço não repete comandos automaticamente.

## Anexos

A operação aceita até 8 MiB de JSON assinado. O orçamento cumulativo de parâmetros SQL nessa operação é configurável em `TENANT_DB_EMAIL_TEMPLATE_PARAMETER_BYTES` e tem padrão e máximo de 8 MiB. As outras operações continuam usando `TENANT_DB_MAX_PARAMETER_BYTES`. Um servidor com `max_allowed_packet` de 1 MiB comporta os blocos individuais de 512 KiB.

Omitir `attachments` conserva os arquivos. A string vazia remove os anexos. Quando há conteúdo, o Marketing envia o conjunto cifrado em uma única string ASCII de até 8.000.000 de caracteres. O Instances a divide em blocos numerados a partir de zero e salva `attachment_parts` junto com a revisão do modelo. A leitura deve filtrar pela mesma revisão, ordenar por `part` e conferir a sequência e a quantidade antes de decifrar. Uma falha durante a gravação reverte a transação inteira.

## Validação

Executar `npm run build` e `node --test tests/email-template.test.cjs`. O teste usa uma conexão simulada e o roteador assinado real. No CRM local, verificar um modelo legado com vínculos existentes, uma edição concorrente, uma edição delegada e uma gravação com anexos. Conferir a prévia sem enviar e-mails externos.
