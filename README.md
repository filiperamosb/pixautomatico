# Bot Discord + Pix (Asaas) + Render Key Value (Redis) — Prefixo "!"

Este projeto:
- Cria **canais privados de pagamento** por compra
- Gera cobrança **Pix** no **Asaas**
- Recebe confirmação via **Webhook**
- Entrega automaticamente **serial/código** do item comprado
- Sempre gera e salva um **código de compra** (purchaseCode) para uso futuro

## Requisitos
- Node **20+**
- Uma conta no Asaas e uma API Key
- Render Web Service (free) + Render Key Value (free)

## 1) Configurar Asaas
1. Crie/pegue sua **API Key** no Asaas.
2. Crie um **Cliente (Customer)** no painel do Asaas e copie o `id` (ex: `cus_...`) para `ASAAS_CUSTOMER_ID`.
3. Crie um **Webhook** apontando para:
   - `https://SEUAPP.onrender.com/webhook/asaas`
   E configure um token (o Asaas envia no header `asaas-access-token`). Coloque esse token em `ASAAS_WEBHOOK_TOKEN`.

Eventos necessários: pelo menos `PAYMENT_CONFIRMED` e/ou `PAYMENT_RECEIVED`.

## 2) Configurar Render (grátis)
1. Crie um **Key Value** no Render e copie o `REDIS_URL`.
2. Crie um **Web Service** no Render apontando para este repositório.
   - Build Command: `npm install`
   - Start Command: `npm start`
3. Defina as variáveis de ambiente do `.env.example` no Render:
   - `DISCORD_TOKEN`, `ASAAS_API_KEY`, `ASAAS_CUSTOMER_ID`, `ASAAS_WEBHOOK_TOKEN`, `REDIS_URL`, etc.

## 3) Usar o painel admin
Abra:
- `https://SEUAPP.onrender.com/admin`

Login via Basic Auth usando `ADMIN_USER` e `ADMIN_PASS`.

No painel você:
- Cria itens (nome, preço, foto)
- Adiciona estoque (1 serial por linha)
- Ativa/desativa item

## 4) Comandos do bot (prefixo "!")
- `!itens` — lista itens disponíveis
- `!comprar <itemId> <qtd>` — cria canal privado, gera Pix e entrega automático após pagamento
- `!fechar` — fecha o canal privado (apenas no canal de pagamento)

## Observações importantes
- Se o usuário fechar DM, o bot tenta DM primeiro e, se falhar, envia no canal privado de pagamento.
- Render free pode "dormir" em inatividade; a entrega pode atrasar alguns segundos no primeiro acesso.
