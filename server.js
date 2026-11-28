// Запуск: API_KEY=ключ_панели API_BASE=https://адрес-панели PAY_KEY=cis_sec_... SHOP_ID=uuid node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
 
const API_KEY = process.env.API_KEY;
const API_BASE = process.env.API_BASE || 'https://my.h1cloud.cc/api/v1/servers/123/clients';
const PAY_KEY = process.env.PAY_KEY; // cis_sec_... из кабинета CisPay
const SHOP_ID = process.env.SHOP_ID; // UUID магазина из кабинета CisPay
const CISPAY_BASE = 'https://api.cispay.app';
const PORT = process.env.PORT || 3000;
const TRIALS = path.join(__dirname, 'trials.json');
const ORDERS = path.join(__dirname, 'orders.json');
 
const CISPAY_CREATE_PATH = '/payments';
const CISPAY_STATUS_PATH = '/payments/status';
 
const PLANS = {
  '1m': { price: 105, days: 30 },
  '3m': { price: 250, days: 90 },
  '12m': { price: 650, days: 365 },
};
 
const readJson = (file, def) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : def;
const writeJson = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj, null, 2));
 
// Запрос в CisPay
const cispay = (p, opts = {}) => {
  console.log('>>> CisPay запрос:', opts.method || 'GET', CISPAY_BASE + p);
  return fetch(CISPAY_BASE + p, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': PAY_KEY,
      'X-Shop-ID': SHOP_ID,
      ...(opts.headers || {}),
    },
  });
};
 
// Запрос в VPN-панель
const panel = (p, opts = {}) =>
  fetch(API_BASE + p, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + API_KEY, ...(opts.headers || {}) },
  });
 
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};
 
// Сырое тело (для проверки подписи вебхука нельзя пересобирать JSON)
const rawBody = req => new Promise(r => {
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => r(Buffer.concat(chunks)));
});
 
// Выдача подписки через панель (общая для вебхука и fallback-опроса)
async function activateSubscription(order) {
  if (order.activated) return;
  const r = await panel('/subscriptions', { method: 'POST', body: JSON.stringify({ days: order.days, email: order.email }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Панель вернула ' + r.status + ' ' + JSON.stringify(d));
  order.activated = true;
  order.subscription = d.subscription;
  order.expires = d.expires;
  const all = readJson(ORDERS, {});
  all[order.order_id] = order;
  writeJson(ORDERS, all);
  console.log('=== Подписка выдана:', order.email, order.plan, '===');
}
 
http.createServer(async (req, res) => {
  try {
    // ---------- Создание счёта в CisPay ----------
    if (req.method === 'POST' && req.url === '/api/order') {
      const { plan, email } = JSON.parse((await rawBody(req)).toString() || '{}');
      const planInfo = PLANS[plan];
      if (!planInfo || !/^\S+@\S+\.\S+$/.test(email || '')) return send(res, 400, { error: 'Неверные данные' });
 
      const orderId = 'ord-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
 
      const r = await cispay(CISPAY_CREATE_PATH, {
        method: 'POST',
        body: JSON.stringify({
          amount: planInfo.price * 100, // в копейках
          currency: 'RUB',
          order_id: orderId,
          payment_method: 'SBP',
          customer_id: email,
          redirect_success_url: 'http://localhost:3000/?paid=1', // после хостинга поменяй на свой домен
          redirect_fail_url: 'http://localhost:3000/?fail=1',
          description: 'VPN подписка ' + plan,
          comment: 'Оплата VPN ' + plan,
        }),
      });
      const d = await r.json().catch(() => ({}));
      console.log('<<< CisPay ответ:', r.status, JSON.stringify(d));
      if (!r.ok) return send(res, 502, { error: 'Ошибка платёжного API' });
 
      const payUrl = d.payment_url;
      if (!payUrl) return send(res, 502, { error: 'CisPay не вернул payment_url — смотри логи' });
 
      const all = readJson(ORDERS, {});
      all[orderId] = { order_id: orderId, plan, days: planInfo.days, email, activated: false, created: Date.now() };
      writeJson(ORDERS, all);
      return send(res, 200, { order_id: orderId, payment_url: payUrl });
    }
 
    // ---------- Вебхук от CisPay ----------
    if (req.method === 'POST' && req.url === '/cispay-webhook') {
      const raw = await rawBody(req);
      const sig = req.headers['x-signature'];
      const expected = crypto.createHmac('sha256', PAY_KEY).update(raw).digest('hex');
      if (!sig || sig !== expected) {
        console.error('=== ВЕБХУК: неверная подпись ===');
        return send(res, 403, { error: 'Bad signature' });
      }
      const d = JSON.parse(raw.toString() || '{}');
      console.log('=== Вебхук:', JSON.stringify(d));
      const all = readJson(ORDERS, {});
      const order = all[d.order_id];
      if (d.status === 'PAID' && order) {
        try { await activateSubscription(order); }
        catch (e) { console.error('=== Вебхук: не удалось выдать подписку:', e.message); return send(res, 500, {}); }
      }
      return send(res, 200, {});
    }
 
    // ---------- Пробный период ----------
    if (req.method === 'POST' && req.url === '/api/trial') {
      const { email } = JSON.parse((await rawBody(req)).toString() || '{}');
      if (!/^\S+@\S+\.\S+$/.test(email || '')) return send(res, 400, { error: 'Неверный email' });
      const used = readJson(TRIALS, []);
      const key = email.toLowerCase();
      if (used.includes(key)) return send(res, 409, { error: 'Пробный период для этого email уже использован' });
      const r = await panel('/subscriptions', { method: 'POST', body: JSON.stringify({ days: 3, email, trial: true }) });
      const d = await r.json().catch(() => ({}));
      console.log('<<< Панель (триал):', r.status, JSON.stringify(d));
      if (!r.ok) return send(res, 502, { error: 'Ошибка API' });
      used.push(key);
      writeJson(TRIALS, used);
      return send(res, 200, { subscription: d.subscription, expires: d.expires });
    }
 
    // ---------- Статус заказа (fallback, если вебхук потерялся) ----------
    const m = req.url.match(/^\/api\/order\/([\w-]+)$/);
    if (req.method === 'GET' && m) {
      const all = readJson(ORDERS, {});
      const order = all[m[1]];
      if (!order) return send(res, 404, { status: 'unknown' });
 
      const r = await cispay(CISPAY_STATUS_PATH + '?order_id=' + encodeURIComponent(order.order_id));
      const d = await r.json().catch(() => ({}));
      console.log('<<< CisPay статус:', r.status, JSON.stringify(d));
      const st = d.status || (d.payment && d.payment.status);
      if (st === 'PAID' && !order.activated) {
        await activateSubscription(order).catch(e => console.error('=== Fallback: не выдана подписка:', e.message));
      }
      return send(res, 200, { status: st, subscription: order.subscription, expires: order.expires });
    }
 
    // ---------- Статика ----------
    if (req.url === '/' || req.url.startsWith('/?')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error('=== SERVER ERROR ===', e);
    send(res, 500, { error: 'Внутренняя ошибка' });
  }
}).listen(PORT, () => console.log('http://localhost:' + PORT));
