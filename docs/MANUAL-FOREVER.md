# Rascunho — fluxo Forever no manual

Trechos prontos para colar em `public/manual/manual-logvale.html` **no go-live**
(passo "Piloto" de `docs/MILLENIUM.md`, quando `millenium_settings.active`
vira `true`). Ficam fora do manual até lá porque ele é público e vai ao ar com
o merge, quando o fluxo ainda está desligado.

Convenções seguidas: mesma marcação do manual (`<h3 id>`, `callout`, `pill`,
`<table>` com `scope="col"`), capturas novas numeradas a partir de **20**, com o
`shot-box` de "pendente" até você tirar os prints.

**Nome do cliente:** as partes do **operador**, do **gerente** e da referência
dizem "Forever" (é o nome da aba e do bloco do dashboard). A parte do
**cliente** não cita o depositante — as telas do cliente só falam em
"Logvale", como já é feito com os depositantes sem prazo. Se preferir que o
nome não apareça em lugar nenhum do manual público, troque "Forever" por
"decididas pela Logvale" na referência (5.2, 5.5).

---

## 1. Sumário (Parte 2)

Trocar a linha de "2.6 Problemas comuns" por:

```html
        <li><a href="#op-forever">2.6 Aba Forever</a></li>
        <li><a href="#op-erros">2.7 Problemas comuns</a></li>
```

E na Parte 3, depois de "3.10 Dúvidas do cliente":

```html
        <li><a href="#cli-logvale-decide">3.11 Devoluções decididas pela Logvale</a></li>
```

## 2. Guia rápido do operador (1.1)

Novo item, antes de "Para consultar o que você já recebeu…":

```html
    <li>Devoluções <strong>Forever</strong>: abra a aba <strong>Forever</strong> e, quando a NF estiver <strong>pronta</strong>, <strong>decida</strong> você mesmo (Estoque, Tratativa ou Retirada). A tratativa segue em <strong>Tratativas</strong>, como as outras.</li>
```

## 3. Parte 2 — nova seção 2.6 (antes de "Problemas comuns")

Inserir logo antes de `<h3 id="op-erros">` e renumerar aquele título para
**2.7 Problemas comuns**.

```html
  <h3 id="op-forever">2.6 Aba Forever</h3>
  <p>Nas devoluções da <strong>Forever</strong> recebidas a partir da data de virada, <strong>quem decide é a Logvale</strong> — o operador —, e não o cliente. O sistema emite e busca sozinho a <strong>NF de devolução</strong> no ERP da Forever; com a NF pronta, a decisão é sua. O cliente só acompanha o andamento.</p>
  <p>O recebimento não muda nada: as 7 etapas são as de sempre. Depois de registrada, a devolução aparece na aba <strong>Forever</strong> do menu (logo abaixo de Tratativas).</p>
  <h4>O caminho de uma devolução Forever</h4>
  <ol class="steps">
    <li><strong>Em carência</strong> — por <strong>10 minutos</strong> depois do recebimento, o sistema espera antes de pedir a NF ao ERP. É o tempo para corrigir a chave, o depositante ou o estado dos produtos, se algo foi registrado errado.</li>
    <li><strong>Buscando NF</strong> — o sistema consulta o ERP a cada 10 minutos (e pede a emissão, se a NF ainda não existir). Mostra a tentativa atual (ex.: "tentativa 2/18").</li>
    <li><strong>NF pronta</strong> — a NF de devolução chegou: <strong>decida</strong>. Não é preciso anexar nada.</li>
    <li><strong>Decidida</strong> — a devolução vai para <strong>Tratativas</strong>, onde você conclui normalmente.</li>
  </ol>
  <p>Os <strong>contadores</strong> no topo mostram quantas devoluções há em cada situação; clique num deles para filtrar a lista:</p>
  <table>
    <thead><tr><th scope="col">Contador</th><th scope="col">O que significa</th><th scope="col">O que fazer</th></tr></thead>
    <tbody>
      <tr><td>NF pronta</td><td>A NF de devolução chegou.</td><td>Decidir.</td></tr>
      <tr><td>Falha ao buscar NF</td><td>O ERP não devolveu a NF depois de todas as tentativas (cerca de 3 horas). O motivo aparece na linha.</td><td>Clicar em <strong>Tentar de novo</strong> ou decidir anexando o <strong>XML da NF de devolução</strong> à mão.</td></tr>
      <tr><td>Sem NF automática</td><td>A devolução não tem NF automática: <strong>Caixa vazia</strong>, <strong>Produto não corresponde</strong>, <strong>sem chave de acesso</strong> ou <strong>fora do piloto</strong>.</td><td>Ver a tabela de decisões abaixo. Sem chave: use <strong>Informar chave</strong> e a devolução entra na busca automática.</td></tr>
      <tr><td>Em carência</td><td>Os 10 minutos de conferência. Mostra "emissão em N min".</td><td>Conferir a devolução; corrigir com <strong>Editar</strong>, se preciso.</td></tr>
      <tr><td>Buscando NF</td><td>O sistema está emitindo ou buscando a NF.</td><td>Aguardar.</td></tr>
      <tr><td>Decididas</td><td>Já decididas, aguardando a tratativa.</td><td>Concluir em <strong>Tratativas</strong>.</td></tr>
    </tbody>
  </table>
  <p>A lista abre em <strong>Aguardando decisão</strong>, das mais antigas para as mais novas, e se atualiza sozinha a cada minuto. O campo <strong>Buscar por RV</strong> aceita a bipagem da etiqueta. Quando a NF existe, o botão de download baixa o XML já com o nome da RV.</p>
  <figure class="shot">
    <div class="shot-box"><div><strong>Captura 20 — pendente</strong>Aba Forever — contadores por situação, filtro, busca por RV e a lista com a situação de cada devolução.</div></div>
    <figcaption>Captura 20 — Aba Forever.</figcaption>
  </figure>
  <h4>Decidir</h4>
  <p>Os botões são os mesmos do cliente: <span class="pill green"><span class="dot"></span>Estoque</span> <span class="pill orange"><span class="dot"></span>Tratativa</span> <span class="pill red"><span class="dot"></span>Retirada</span>. Ao clicar, abre a confirmação (com a contagem de 2 segundos) e, quando a situação pede, o campo do <strong>XML da NF de devolução</strong>:</p>
  <table>
    <thead><tr><th scope="col">Situação</th><th scope="col">Estoque / Retirada</th><th scope="col">Tratativa</th></tr></thead>
    <tbody>
      <tr><td>Em carência / Buscando NF</td><td colspan="2">Botões bloqueados — aguarde a NF.</td></tr>
      <tr><td>NF pronta</td><td>Sem anexo</td><td>Sem anexo</td></tr>
      <tr><td>Falha ao buscar NF</td><td>XML <strong>obrigatório</strong></td><td>XML opcional</td></tr>
      <tr><td>Sem chave de acesso / fora do piloto</td><td>XML <strong>obrigatório</strong></td><td>XML opcional</td></tr>
      <tr><td>Caixa vazia / Produto não corresponde</td><td>XML opcional</td><td>XML opcional</td></tr>
    </tbody>
  </table>
  <figure class="shot">
    <div class="shot-box"><div><strong>Captura 21 — pendente</strong>Confirmação da decisão na aba Forever, com o campo do XML da NF de devolução.</div></div>
    <figcaption>Captura 21 — Decisão na aba Forever.</figcaption>
  </figure>
  <div class="callout note"><strong>Depois que a NF é pedida ao ERP</strong>, a chave de acesso, o depositante, o número de itens e os estados Caixa vazia / Produto não corresponde <strong>não podem mais ser alterados</strong> — a NF já foi emitida com eles. Bom/Avaria, RV, CEP/código e cliente final continuam editáveis.</div>
  <div class="callout warn">Se aparecer no topo o aviso <strong>"A busca automática da NF está parada"</strong> (ou "falhando"), as NFs não chegam enquanto isso. Avise o gerente. As devoluções não perdem tentativas nesse período: voltam a ser buscadas quando a integração voltar.</div>
```

## 4. Parte 2 — "Problemas comuns" (agora 2.7)

Novas linhas na tabela:

```html
      <tr><td>Devolução Forever em "Falha ao buscar NF"</td><td>Na aba Forever, clique em <strong>Tentar de novo</strong>. Se continuar, decida anexando o XML da NF de devolução à mão (ou escolha Tratativa).</td></tr>
      <tr><td>Registrei errado uma devolução Forever</td><td>Corrija com <strong>Editar</strong> na aba Forever durante os 10 minutos de carência. Depois que a NF é pedida ao ERP, chave, depositante e itens ficam travados — fale com o gerente.</td></tr>
      <tr><td>Aviso "busca automática da NF parada"</td><td>Avise o gerente. Enquanto isso, decida só as devoluções que já estão com a NF pronta.</td></tr>
```

## 5. Parte 3 — nova seção 3.11 (depois de "Dúvidas do cliente")

```html
  <h3 id="cli-logvale-decide">3.11 Devoluções decididas pela Logvale</h3>
  <p>Para alguns depositantes, por acordo com a Logvale, <strong>a própria Logvale decide</strong> o destino das devoluções, com a NF de devolução emitida automaticamente. Nesses casos você <strong>só acompanha</strong>: na tela de pendentes, no lugar dos botões de decisão, aparece a situação da devolução.</p>
  <table>
    <thead><tr><th scope="col">Situação</th><th scope="col">O que significa</th></tr></thead>
    <tbody>
      <tr><td>Buscando NF</td><td>A NF de devolução está sendo emitida ou buscada.</td></tr>
      <tr><td>NF emitida — aguardando decisão</td><td>A NF está pronta; a Logvale vai decidir. Você já pode baixar o XML.</td></tr>
      <tr><td>Falha ao buscar NF</td><td>A NF não veio automaticamente; a Logvale está tratando.</td></tr>
      <tr><td>Em análise pela Logvale</td><td>A devolução não tem NF automática (por exemplo, caixa vazia ou sem a chave da NF de origem); a Logvale decide.</td></tr>
    </tbody>
  </table>
  <p>Essas devoluções <strong>não têm prazo</strong> (a coluna Tempo Restante mostra "Sem prazo"), não geram o e-mail de 48h nem a auto-decisão de 72h. Depois de decididas, vão para o <strong>Histórico</strong> com a etiqueta <strong>Logvale</strong>, e a exportação XLSX mostra "Operador (Logvale)" em quem decidiu. Se faltar a chave da NF de origem, você ainda pode informá-la em <a href="#cli-nfs-pendentes">NFs Pendentes</a>.</p>
  <figure class="shot">
    <div class="shot-box"><div><strong>Captura 22 — pendente</strong>Devoluções pendentes decididas pela Logvale — a situação no lugar dos botões e "Sem prazo".</div></div>
    <figcaption>Captura 22 — Devoluções decididas pela Logvale.</figcaption>
  </figure>
```

E na seção **3.6 Prazos**, depois do callout dos depositantes sem prazo:

```html
  <div class="callout note"><strong>Devoluções decididas pela Logvale:</strong> também não têm prazo, e-mail de 48h nem auto-decisão — veja a <a href="#cli-logvale-decide">seção 3.11</a>.</div>
```

## 6. Parte 4 — Gerente

**4.1 Dashboard**, novo parágrafo antes da captura 11:

```html
  <p>Com o fluxo Forever ligado, o dashboard ganha o bloco <strong>Fluxo Forever</strong> (no fim da página): o estado da <strong>integração com o ERP</strong> (funcionando, parada ou falhando, com a última execução), um cartão por situação (NF pronta, Falha, Sem NF automática, Em carência, Buscando NF, Decididas) que leva à lista filtrada, um alerta para NFs prontas há mais de 24h sem decisão, as falhas por motivo e, no período escolhido, as NFs automáticas e manuais, os tempos (recebimento → NF, NF → decisão, decisão → tratativa) e as decisões do operador. Se a integração parar, um aviso aparece também no <strong>topo</strong> do dashboard. No quadro de prazos das pendentes, essas devoluções aparecem à parte, como "Fluxo Forever (operador decide)".</p>
  <figure class="shot">
    <div class="shot-box"><div><strong>Captura 23 — pendente</strong>Bloco Fluxo Forever do dashboard — integração, cartões por situação e números do período.</div></div>
    <figcaption>Captura 23 — Bloco Fluxo Forever.</figcaption>
  </figure>
```

**4.5 Visão geral de devoluções**, novo item na lista:

```html
    <li><strong>Filtro Forever</strong> — os cartões do bloco Fluxo Forever abrem esta lista já filtrada pela situação (aparece como um chip removível, ex.: "Forever: NF pronta"). Nos detalhes, "Decidido por" mostra <strong>Operador</strong> e o nome de quem decidiu.</li>
```

**4.6 Relatórios**, completar os itens das abas:

```html
    <li><strong>Resumo</strong> — os indicadores do período (os mesmos do Dashboard), incluindo <strong>quem decidiu</strong>: cliente, automático (72h) ou operador (Logvale).</li>
```

e, em "Por depositante": `… (só no relatório com todos os depositantes), com a coluna <strong>Pelo operador</strong>.`

## 7. Parte 5 — Referência

**5.2 Ciclo de vida**, frase ao fim do parágrafo:

```html
 Nas devoluções decididas pela Logvale (fluxo Forever), antes do <strong>Aguardando decisão</strong> virar <strong>Decidido</strong> a NF de devolução é emitida e buscada automaticamente, e quem decide é o operador.
```

**5.3 Prazos do sistema**, nova linha:

```html
      <tr><td>10 minutos após o recebimento (fluxo Forever)</td><td>Carência: o sistema só pede a NF de devolução ao ERP depois desse tempo, para dar chance de corrigir o registro.</td></tr>
```

E no callout da 5.3: `… não recebem o aviso de 48h nem a auto-decisão de 72h — assim como as devoluções decididas pela Logvale.`

**5.5 Glossário**, novas linhas (em ordem alfabética):

```html
      <tr><td>Carência</td><td>No fluxo Forever, os 10 minutos depois do recebimento em que a devolução ainda pode ser corrigida antes de a NF de devolução ser pedida ao ERP.</td></tr>
      <tr><td>Fluxo Forever</td><td>Devoluções da Forever recebidas a partir da data de virada: a NF de devolução é emitida automaticamente e quem decide é a Logvale (operador), na aba Forever.</td></tr>
      <tr><td>NF automática</td><td>NF de devolução emitida e buscada pelo sistema no ERP do depositante, sem anexo manual.</td></tr>
```
