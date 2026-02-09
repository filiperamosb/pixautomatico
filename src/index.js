import express from 'express';
import axios from 'axios';
import Redis from 'ioredis';
import { nanoid } from 'nanoid';
import QRCode from 'qrcode';
import { Client, GatewayIntentBits, Partials, PermissionFlagsBits, ChannelType, EmbedBuilder } from 'discord.js';

// -------------------- ENV --------------------
const env = (k, d=null) => process.env[k] ?? d;

const DISCORD_TOKEN = env('DISCORD_TOKEN');
const DISCORD_PREFIX = env('DISCORD_PREFIX','!');
const DISCORD_GUILD_ID = env('DISCORD_GUILD_ID','');
const PAYMENTS_CATEGORY_ID = env('PAYMENTS_CATEGORY_ID','');
const STAFF_ROLE_ID = env('STAFF_ROLE_ID','');

const ASAAS_BASE_URL = env('ASAAS_BASE_URL','https://api.asaas.com/v3');
const ASAAS_API_KEY = env('ASAAS_API_KEY');
const ASAAS_CUSTOMER_ID = env('ASAAS_CUSTOMER_ID');
const ASAAS_WEBHOOK_TOKEN = env('ASAAS_WEBHOOK_TOKEN');

const PORT = Number(env('PORT','3000'));
const PUBLIC_BASE_URL = env('PUBLIC_BASE_URL','http://localhost:3000');
const ADMIN_USER = env('ADMIN_USER','admin');
const ADMIN_PASS = env('ADMIN_PASS','admin');

const REDIS_URL = env('REDIS_URL');

const ORDER_TTL_MINUTES = Number(env('ORDER_TTL_MINUTES','180'));

if (!DISCORD_TOKEN) throw new Error('DISCORD_TOKEN vazio.');
if (!ASAAS_API_KEY) throw new Error('ASAAS_API_KEY vazio.');
if (!ASAAS_CUSTOMER_ID) throw new Error('ASAAS_CUSTOMER_ID vazio (crie um customer no Asaas e cole o id).');
if (!ASAAS_WEBHOOK_TOKEN) throw new Error('ASAAS_WEBHOOK_TOKEN vazio.');
if (!REDIS_URL) throw new Error('REDIS_URL vazio (Render Key Value).');

// -------------------- REDIS --------------------
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 });

// Keys
const kItem = (id)=>`item:${id}`;
const kItemIndex = ()=>`items:index`; // set
const kItemStock = (id)=>`itemStock:${id}`; // list
const kOrder = (orderId)=>`order:${orderId}`; // json
const kOrdersIndex = ()=>`orders:index`; // list (push orderId)
const kPaymentToOrder = (paymentId)=>`paymentOrder:${paymentId}`; // string orderId

// -------------------- ASAAS CLIENT --------------------
const asaas = axios.create({
  baseURL: ASAAS_BASE_URL,
  headers: {
    'access_token': ASAAS_API_KEY,
    'Content-Type': 'application/json'
  },
  timeout: 20000
});

// Create PIX payment
async function createPixPayment({ value, description, externalReference, dueDateISO }) {
  // Docs: Create new payment POST /v3/payments citeturn1view0
  const payload = {
    customer: ASAAS_CUSTOMER_ID,
    billingType: 'PIX',
    value: Number(value),
    dueDate: dueDateISO,
    description,
    externalReference
  };
  const { data } = await asaas.post('/payments', payload);
  return data; // includes id
}

async function getPixQrCode(paymentId) {
  // GET /v3/payments/{id}/pixQrCode (exists in API reference list) citeturn1view0
  const { data } = await asaas.get(`/payments/${paymentId}/pixQrCode`);
  return data; // should include payload, encodedImage or something similar
}

// -------------------- HELPERS --------------------
function basicAuth(req, res, next){
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Basic ')) return res.status(401).set('WWW-Authenticate','Basic realm="admin"').send('Auth required');
  const raw = Buffer.from(auth.slice(6), 'base64').toString('utf8');
  const [u,p] = raw.split(':');
  if (u === ADMIN_USER && p === ADMIN_PASS) return next();
  return res.status(401).set('WWW-Authenticate','Basic realm="admin"').send('Invalid credentials');
}

function brMoney(v){
  const n = Number(v)||0;
  return n.toLocaleString('pt-BR', { style:'currency', currency:'BRL' });
}

function todayISO(){
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth()+1).padStart(2,'0');
  const dd = String(d.getDate()).padStart(2,'0');
  return `${yyyy}-${mm}-${dd}`;
}

function genPurchaseCode(){
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = (n)=>Array.from({length:n}, ()=>letters[Math.floor(Math.random()*letters.length)]).join('');
  return `${part(5)}-${part(2)}`;
}

async function ensurePaymentsCategory(guild){
  if (PAYMENTS_CATEGORY_ID) {
    const c = await guild.channels.fetch(PAYMENTS_CATEGORY_ID).catch(()=>null);
    if (c && c.type === ChannelType.GuildCategory) return c;
  }
  // find existing by name
  const existing = guild.channels.cache.find(ch => ch.type===ChannelType.GuildCategory && ch.name.toLowerCase()==='pagamentos');
  if (existing) return existing;
  // create
  return await guild.channels.create({
    name: 'PAGAMENTOS',
    type: ChannelType.GuildCategory,
    reason: 'Categoria de canais de pagamento'
  });
}

async function getItem(id){
  const raw = await redis.get(kItem(id));
  return raw ? JSON.parse(raw) : null;
}

async function listItems(){
  const ids = await redis.smembers(kItemIndex());
  const items = [];
  for (const id of ids){
    const it = await getItem(id);
    if (it) {
      const stockCount = await redis.llen(kItemStock(id));
      items.push({ ...it, stockCount });
    }
  }
  items.sort((a,b)=>a.name.localeCompare(b.name));
  return items;
}

async function reserveStock(itemId, qty){
  // pop qty serials from list
  const got = [];
  for (let i=0;i<qty;i++){
    const code = await redis.lpop(kItemStock(itemId));
    if (!code) break;
    got.push(code);
  }
  return got;
}

async function returnStock(itemId, codes){
  if (!codes || codes.length===0) return;
  // push back to left (keeps some order)
  await redis.lpush(kItemStock(itemId), ...codes.reverse());
}

// -------------------- DISCORD BOT --------------------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages
  ],
  partials: [Partials.Channel]
});

async function safeDmFirstThenChannel({ user, channel, content, embeds, files }){
  let dmOk = false;
  try {
    await user.send({ content, embeds, files });
    dmOk = true;
  } catch (e) {
    dmOk = false;
  }
  if (!dmOk) {
    const extra = `\n\n⚠️ **Tentei te enviar na DM, mas não consegui** (provavelmente DM fechada).`;
    await channel.send({ content: (content||'') + extra, embeds, files });
  }
}

client.on('ready', async ()=>{
  console.log(`[bot] logado como ${client.user.tag}`);
});

client.on('messageCreate', async (msg)=>{
  if (!msg.guild) return; // ignore DMs for commands
  if (msg.author.bot) return;
  if (!msg.content.startsWith(DISCORD_PREFIX)) return;

  const [cmdRaw, ...args] = msg.content.slice(DISCORD_PREFIX.length).trim().split(/\s+/);
  const cmd = (cmdRaw||'').toLowerCase();

  if (cmd === 'itens' || cmd === 'items'){
    const items = (await listItems()).filter(i=>i.active);
    if (items.length === 0) return msg.reply('Nenhum item disponível no momento.');
    const lines = items.map(i=>`• **${i.name}** — \`${i.id}\` — ${brMoney(i.price)} — estoque: **${i.stockCount}**`);
    return msg.reply(lines.join('\n'));
  }

  if (cmd === 'comprar'){
    const itemId = args[0];
    const qty = Math.max(1, Math.min(50, Number(args[1]||'1')));
    if (!itemId) return msg.reply(`Use: \`${DISCORD_PREFIX}comprar <itemId> <qtd>\`\nVeja itens com: \`${DISCORD_PREFIX}itens\``);

    const item = await getItem(itemId);
    if (!item || !item.active) return msg.reply('Item inválido ou inativo.');
    const stockCount = await redis.llen(kItemStock(itemId));
    if (stockCount < qty) return msg.reply(`Sem estoque suficiente. Estoque atual: ${stockCount}`);

    const guild = msg.guild;
    const category = await ensurePaymentsCategory(guild);

    const chanName = `🧾-pix-${msg.author.username}`.toLowerCase().replace(/[^a-z0-9\-]/g,'').slice(0,20);
    const unique = nanoid(6).toLowerCase();
    const channel = await guild.channels.create({
      name: `${chanName}-${unique}`,
      type: ChannelType.GuildText,
      parent: category.id,
      permissionOverwrites: [
        { id: guild.roles.everyone, deny: [PermissionFlagsBits.ViewChannel] },
        { id: msg.author.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] },
        { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageChannels] },
        ...(STAFF_ROLE_ID ? [{ id: STAFF_ROLE_ID, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] }] : [])
      ],
      reason: `Canal de pagamento para ${msg.author.tag}`
    });

    const orderId = `ord_${nanoid(10)}`;
    const purchaseCode = genPurchaseCode();
    const total = Number(item.price) * qty;

    const dueDate = todayISO(); // Pix dinâmico do dia (típico)
    const payment = await createPixPayment({
      value: total,
      description: `${item.name} x${qty} (Discord: ${msg.author.tag})`,
      externalReference: orderId,
      dueDateISO: dueDate
    });

    // store order and mapping
    const order = {
      orderId,
      status: 'PENDING',
      itemId,
      itemName: item.name,
      qty,
      total,
      discordUserId: msg.author.id,
      discordUserTag: msg.author.tag,
      guildId: guild.id,
      channelId: channel.id,
      purchaseCode,
      asaasPaymentId: payment.id,
      createdAt: Date.now()
    };
    await redis.set(kOrder(orderId), JSON.stringify(order), 'EX', ORDER_TTL_MINUTES * 60);
    await redis.set(kPaymentToOrder(payment.id), orderId, 'EX', ORDER_TTL_MINUTES * 60);
    await redis.lpush(kOrdersIndex(), orderId);
    await redis.ltrim(kOrdersIndex(), 0, 199);

    let qr = null;
    try {
      qr = await getPixQrCode(payment.id);
    } catch (e) {
      // fallback: some accounts might not have endpoint; keep going with invoice URL
      qr = null;
    }

    const embed = new EmbedBuilder()
      .setTitle('Pagamento via Pix (Asaas)')
      .setDescription([
        `**Item:** ${item.name}`,
        `**Quantidade:** ${qty}`,
        `**Total:** ${brMoney(total)}`,
        `**Código da compra:** \`${purchaseCode}\``,
        '',
        `📌 Após o pagamento ser confirmado, o bot entrega automaticamente o(s) serial(is).`,
      ].join('\n'))
      .setFooter({ text: 'Canal privado de pagamento' });

    if (item.photoUrl) embed.setThumbnail(item.photoUrl);

    const lines = [];
    lines.push(`Olá <@${msg.author.id}>! Este é seu canal privado de pagamento.`);
    lines.push(`**Código da compra:** \`${purchaseCode}\``);

    const files = [];
    if (qr && (qr.payload || qr.qrCodePayload || qr.encodedImage || qr.image)){
      const payload = qr.payload || qr.qrCodePayload || qr.qrCode || null;
      if (payload) {
        lines.push('\n**Pix Copia e Cola:**');
        lines.push('```');
        lines.push(payload);
        lines.push('```');
        const png = await QRCode.toBuffer(payload, { type:'png', errorCorrectionLevel:'M', margin:2, scale:8 });
        files.push({ attachment: png, name: 'pix.png' });
      } else if (qr.encodedImage){
        // some APIs return base64 image
        const b64 = qr.encodedImage.replace(/^data:image\/png;base64,/, '');
        files.push({ attachment: Buffer.from(b64,'base64'), name:'pix.png' });
      }
    }

    // Asaas invoice URL
    if (payment.invoiceUrl) {
      lines.push(`\n🔗 Link da fatura: ${payment.invoiceUrl}`);
    } else {
      lines.push(`\n🔗 Link: ${PUBLIC_BASE_URL}/p/${payment.id}`);
    }

    await channel.send({ content: lines.join('\n'), embeds:[embed], files });

    return msg.reply(`Canal de pagamento criado: <#${channel.id}>`);
  }

  if (cmd === 'fechar'){
    // only allow in payment channel created by bot
    const ch = msg.channel;
    const topic = ch.topic || '';
    // We didn't set topic, so check if it's under PAGAMENTOS category
    if (ch.parent && ch.parent.name.toLowerCase() === 'pagamentos') {
      await msg.reply('Fechando canal em 3 segundos...');
      setTimeout(()=>ch.delete('Canal de pagamento fechado').catch(()=>{}), 3000);
    } else {
      await msg.reply('Use este comando dentro do canal de pagamento.');
    }
  }
});

// -------------------- WEB SERVER --------------------
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended:true }));

app.get('/health', (req,res)=>res.json({ ok:true }));

// Admin panel
app.get('/admin', basicAuth, (req,res)=>res.sendFile(new URL('../public/admin.html', import.meta.url).pathname));

// Simple public route for payment fallback
app.get('/p/:paymentId', (req,res)=>{
  const paymentId = req.params.paymentId;
  res.status(200).send(`Pagamento Asaas: ${paymentId}`);
});

// Admin APIs
app.get('/api/admin/items', basicAuth, async (req,res)=>{
  const items = await listItems();
  res.json(items);
});

app.get('/api/admin/items/:id', basicAuth, async (req,res)=>{
  const it = await getItem(req.params.id);
  if (!it) return res.status(404).json({ error:'not_found' });
  const stockCount = await redis.llen(kItemStock(it.id));
  res.json({ ...it, stockCount });
});

app.post('/api/admin/items', basicAuth, async (req,res)=>{
  const { id, name, price, photoUrl, active } = req.body || {};
  if (!name || typeof name !== 'string') return res.status(400).json({ error:'name_required' });
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return res.status(400).json({ error:'price_invalid' });

  const itemId = id && typeof id === 'string' && id.trim() ? id.trim() : `item_${nanoid(8)}`;
  const item = {
    id: itemId,
    name: name.trim(),
    price: p,
    photoUrl: (photoUrl || '').trim() || null,
    active: Boolean(active),
    updatedAt: Date.now()
  };
  await redis.set(kItem(itemId), JSON.stringify(item));
  await redis.sadd(kItemIndex(), itemId);
  res.json({ id: itemId });
});

app.delete('/api/admin/items/:id', basicAuth, async (req,res)=>{
  const id = req.params.id;
  await redis.del(kItem(id));
  await redis.srem(kItemIndex(), id);
  await redis.del(kItemStock(id));
  res.json({ ok:true });
});

app.post('/api/admin/items/:id/stock', basicAuth, async (req,res)=>{
  const id = req.params.id;
  const it = await getItem(id);
  if (!it) return res.status(404).json({ error:'item_not_found' });
  const lines = (req.body?.lines || []).map(s=>String(s).trim()).filter(Boolean);
  if (lines.length===0) return res.status(400).json({ error:'no_lines' });
  await redis.rpush(kItemStock(id), ...lines); // queue
  const stockCount = await redis.llen(kItemStock(id));
  res.json({ added: lines.length, stockCount });
});

app.get('/api/admin/orders', basicAuth, async (req,res)=>{
  const ids = await redis.lrange(kOrdersIndex(), 0, 49);
  const out = [];
  for (const id of ids){
    const raw = await redis.get(kOrder(id));
    if (raw) out.push(JSON.parse(raw));
  }
  res.json(out);
});

// Webhook Asaas
app.post('/webhook/asaas', async (req,res)=>{
  const token = req.header('asaas-access-token') || '';
  if (token !== ASAAS_WEBHOOK_TOKEN) return res.status(401).json({ error:'invalid_webhook_token' });

  const evt = req.body || {};
  const eventName = evt.event;
  const payment = evt.payment || evt.data || evt?.payment; // defensive
  const paymentId = payment?.id;

  // We accept confirmed/received
  // Event list is documented by Asaas citeturn4search2turn4search12
  if (!paymentId || !eventName) return res.status(200).json({ ok:true });

  const orderId = await redis.get(kPaymentToOrder(paymentId));
  if (!orderId) return res.status(200).json({ ok:true });

  const orderRaw = await redis.get(kOrder(orderId));
  if (!orderRaw) return res.status(200).json({ ok:true });

  const order = JSON.parse(orderRaw);

  if (order.status === 'DELIVERED') return res.status(200).json({ ok:true });

  const paidEvents = new Set(['PAYMENT_CONFIRMED','PAYMENT_RECEIVED']);
  if (!paidEvents.has(eventName)) return res.status(200).json({ ok:true });

  // Deliver
  const item = await getItem(order.itemId);
  if (!item) {
    order.status = 'PAID_NO_ITEM';
    await redis.set(kOrder(orderId), JSON.stringify(order), 'EX', ORDER_TTL_MINUTES*60);
    return res.status(200).json({ ok:true });
  }

  const serials = await reserveStock(order.itemId, order.qty);
  if (serials.length < order.qty) {
    // return what we took
    await returnStock(order.itemId, serials);
    order.status = 'PAID_NO_STOCK';
    await redis.set(kOrder(orderId), JSON.stringify(order), 'EX', ORDER_TTL_MINUTES*60);
    // notify channel
    try {
      const guild = await client.guilds.fetch(order.guildId);
      const ch = await guild.channels.fetch(order.channelId);
      await ch.send(`✅ Pagamento confirmado, mas **sem estoque** para entrega automática. Avise um staff.\nCódigo da compra: \`${order.purchaseCode}\``);
    } catch {}
    return res.status(200).json({ ok:true });
  }

  order.status = 'DELIVERED';
  order.deliveredAt = Date.now();
  order.serials = serials;
  await redis.set(kOrder(orderId), JSON.stringify(order), 'EX', ORDER_TTL_MINUTES*60);

  // Notify user DM first, fallback to payment channel
  try {
    const guild = await client.guilds.fetch(order.guildId);
    const channel = await guild.channels.fetch(order.channelId);
    const user = await client.users.fetch(order.discordUserId);

    const msgLines = [];
    msgLines.push('✅ **Pagamento confirmado!**');
    msgLines.push(`**Item:** ${order.itemName}`);
    msgLines.push(`**Quantidade:** ${order.qty}`);
    msgLines.push(`**Código da compra:** \`${order.purchaseCode}\``);
    msgLines.push('');
    msgLines.push('🎁 **Seu(s) serial(is):**');
    msgLines.push('```');
    msgLines.push(serials.join('\n'));
    msgLines.push('```');

    await safeDmFirstThenChannel({
      user,
      channel,
      content: msgLines.join('\n')
    });

  } catch (e) {
    // If anything fails, we keep delivered in DB anyway
  }

  res.json({ ok:true });
});

// -------------------- START --------------------
app.listen(PORT, ()=>{
  console.log(`[web] listening on :${PORT}`);
});

await client.login(DISCORD_TOKEN);
