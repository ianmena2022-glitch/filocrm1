// FILO — modo demo de la app (CRM y panel del profesional), para la demo pública de /demo.
// Se activa solo si la página se abre con ?demo=<cuenta> (ej. /app?demo=staff). Entonces:
//  · el navegador usa un almacenamiento propio en memoria: no toca la sesión real de nadie;
//  · ninguna consulta va al servidor: se responde con datos grabados (demo-data/<cuenta>.json),
//    corridos para que "hoy" sea hoy;
//  · lo que la persona hace (crear y cobrar turnos, clientes, ventas, gastos, servicios, productos,
//    ajustes) se refleja mientras está en la página; al salir o recargar vuelve a la demo de fábrica.
(function () {
  'use strict';
  var qs = new URLSearchParams(location.search);
  var ACCT = qs.get('demo');
  if (!ACCT || !/^[a-z][a-z.]{0,40}$/.test(ACCT)) return;

  // ── Datos grabados (carga sincrónica: la app pide datos apenas arranca) ──
  var F = null;
  try {
    var x = new XMLHttpRequest();
    x.open('GET', '/demo-data/' + ACCT + '.json', false);
    x.send(null);
    if (x.status === 200) F = JSON.parse(x.responseText);
  } catch (e) { /* sin datos: la app queda en su pantalla de ingreso */ }
  if (!F) return;
  window.FILO_DEMO = { account: ACCT, isBarber: !!F.is_barber };

  // ── Almacenamiento en memoria (no pisa la sesión real del mismo navegador) ──
  function mem() {
    var m = new Map();
    return {
      getItem: function (k) { k = String(k); return m.has(k) ? m.get(k) : null; },
      setItem: function (k, v) { m.set(String(k), String(v)); },
      removeItem: function (k) { m.delete(String(k)); },
      clear: function () { m.clear(); },
      key: function (i) { return Array.from(m.keys())[i] || null; },
      get length() { return m.size; }
    };
  }
  var LS = mem(), SS = mem();
  try { Object.defineProperty(window, 'localStorage', { configurable: true, get: function () { return LS; } }); } catch (e) {}
  try { Object.defineProperty(window, 'sessionStorage', { configurable: true, get: function () { return SS; } }); } catch (e) {}

  // ── Fechas: lo grabado se corre para que el día de la grabación sea hoy ──
  function pad(n) { return String(n).padStart(2, '0'); }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function addDays(s, n) { var d = new Date(s + 'T12:00:00'); d.setDate(d.getDate() + n); return ymd(d); }
  function addMonths(s, n) { var p = s.split('-').map(Number); var d = new Date(p[0], p[1] - 1 + n, 1); return d.getFullYear() + '-' + pad(d.getMonth() + 1); }
  var TODAY = ymd(new Date());
  var REC = F.recorded_on;
  var DELTA = Math.round((new Date(TODAY + 'T12:00:00') - new Date(REC + 'T12:00:00')) / 86400000);
  var MDELTA = (+TODAY.slice(0, 4) * 12 + +TODAY.slice(5, 7)) - (+REC.slice(0, 4) * 12 + +REC.slice(5, 7));
  var RE_DATE = /^(\d{4}-\d{2}-\d{2})([\s\S]*)$/, RE_MONTH = /^\d{4}-\d{2}$/;
  function shiftStr(s, dir) {
    if (RE_MONTH.test(s)) return MDELTA ? addMonths(s, dir * MDELTA) : s;
    var m = RE_DATE.exec(s);
    if (m && DELTA) return addDays(m[1], dir * DELTA) + m[2];
    return s;
  }
  function shift(o) {
    if (typeof o === 'string') return shiftStr(o, 1);
    if (Array.isArray(o)) return o.map(shift);
    if (o && typeof o === 'object') {
      var r = {};
      for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) r[RE_DATE.test(k) || RE_MONTH.test(k) ? shiftStr(k, 1) : k] = shift(o[k]);
      return r;
    }
    return o;
  }
  function dayOf(v) { return v ? String(v).slice(0, 10) : ''; }
  // Las fechas de la base vienen como timestamp UTC (2026-11-30T03:00:00Z = 30/11 en Argentina)
  function apptDay(a) {
    var s = String(a.date || '');
    if (s.length > 10 && s.indexOf('T') === 10) { var d = new Date(s); if (!isNaN(d)) return ymd(d); }
    return dayOf(s);
  }

  // ── Búsqueda de la respuesta grabada ──
  var RESP = F.responses || {};
  function parse(urlLike) {
    var u = new URL(urlLike, location.origin);
    var path = u.pathname.replace(/^\/api/, '');
    var params = [];
    u.searchParams.forEach(function (v, k) { if (k !== '_t' && k !== 'token') params.push([k, v]); });
    return { path: path, params: params, q: Object.fromEntries(params) };
  }
  function keyFor(r) {
    var p = r.params.map(function (kv) { return [kv[0], shiftStr(kv[1], -1)]; }).sort(function (a, b) { return a[0] < b[0] ? -1 : 1; });
    return r.path + (p.length ? '?' + p.map(function (kv) { return kv[0] + '=' + kv[1]; }).join('&') : '');
  }
  function recorded(r) {
    var k = keyFor(r);
    if (RESP[k]) return shift(RESP[k].b);
    if (r.path === '/appointments' && r.q.date) return [];
    // Misma ruta con otros filtros: la más parecida
    var same = Object.keys(RESP).filter(function (x) { return x.split('?')[0] === r.path; });
    if (same.length) return shift(RESP[same[0]].b);
    return undefined;
  }

  // ── Lo que la persona va cambiando (solo en memoria) ──
  var nextId = 9000000;
  var S = {
    appt: new Map(),        // id → turno modificado o nuevo
    apptOrig: new Map(),    // id → cómo estaba grabado (para calcular la diferencia en caja)
    apptDel: new Set(),
    lists: {},              // ruta → { add: [], mod: Map, del: Set }
    stock: new Map(),       // product_id → stock
    sales: [],              // ventas hechas en la demo
    expenses: [],           // gastos cargados en la demo
    settings: {}
  };
  function list(path) { return S.lists[path] || (S.lists[path] = { add: [], mod: new Map(), del: new Set() }); }
  function applyList(path, base) {
    var L = list(path);
    var out = (Array.isArray(base) ? base : []).filter(function (x) { return !L.del.has(String(x.id)); })
      .map(function (x) { return L.mod.has(String(x.id)) ? Object.assign({}, x, L.mod.get(String(x.id))) : x; });
    return out.concat(L.add.filter(function (x) { return !L.del.has(String(x.id)); }).map(function (x) {
      return L.mod.has(String(x.id)) ? Object.assign({}, x, L.mod.get(String(x.id))) : x;
    }));
  }

  // Índice de todos los turnos grabados (para encontrar uno por id)
  var apptIndex = null;
  function findAppt(id) {
    id = String(id);
    if (S.appt.has(id)) return S.appt.get(id);
    if (!apptIndex) {
      apptIndex = new Map();
      Object.keys(RESP).forEach(function (k) {
        var b = RESP[k].b;
        var arr = Array.isArray(b) ? b : (b && Array.isArray(b.appointments) ? b.appointments : null);
        if (arr) arr.forEach(function (a) { if (a && a.id != null && a.time_start) apptIndex.set(String(a.id), a); });
      });
    }
    var a = apptIndex.get(id);
    return a ? shift(a) : null;
  }
  function overlayAppts(base, day) {
    var arr = (Array.isArray(base) ? base : []).filter(function (a) { return !S.apptDel.has(String(a.id)); })
      .map(function (a) { return S.appt.has(String(a.id)) ? S.appt.get(String(a.id)) : a; })
      .filter(function (a) { return !day || apptDay(a) === day; });
    S.appt.forEach(function (a, id) {
      if (S.apptDel.has(id) || (day && apptDay(a) !== day)) return;
      if (!arr.some(function (x) { return String(x.id) === id; })) arr.push(a);
    });
    return arr.sort(function (x, y) { return String(x.time_start).localeCompare(String(y.time_start)); });
  }
  // Diferencias de caja de un día por lo que se cobró en la demo
  function cashDelta(day) {
    var d = { revenue: 0, cuts: 0, tips: 0, byMethod: {}, commissions: 0, moves: [] };
    S.appt.forEach(function (a, id) {
      if (apptDay(a) !== day || S.apptDel.has(id)) return;
      var before = S.apptOrig.get(id);
      var wasDone = before && before.status === 'completed';
      if (a.status === 'completed' && !wasDone) {
        var price = parseFloat(a.price) || 0, tip = parseFloat(a.tip) || 0, m = a.payment_method || 'cash';
        var com = Math.round(price * (parseFloat(a.commission_pct) || 0) / 100);
        d.revenue += price; d.cuts += 1; d.tips += tip; d.commissions += com;
        d.byMethod[m] = (d.byMethod[m] || 0) + price + tip;
        d.moves.push({ kind: 'appointment', id: a.id, time: String(a.time_start).slice(0, 5), sign: 1, amount: price, title: a.client_name || 'Cliente',
          subtitle: a.service_name || '', barber_name: a.barber_name || null, profit: price - com, commission_amount: com, sena_applied: 0, is_split: false, method: m });
      }
    });
    var sales = 0, exp = 0;
    S.sales.forEach(function (v) {
      if (dayOf(v.sold_at) !== day) return;
      sales += v.total; d.byMethod[v.payment_method] = (d.byMethod[v.payment_method] || 0) + v.total;
      d.moves.push({ kind: 'product_sale', id: v.id, time: v.time, sign: 1, amount: v.total, title: v.product_name + ' x' + v.quantity, subtitle: 'Venta', method: v.payment_method });
    });
    S.expenses.forEach(function (e) {
      if (dayOf(e.date) !== day) return;
      exp += e.amount;
      d.moves.push({ kind: 'expense', id: e.id, time: e.time, sign: -1, amount: e.amount, title: e.description || e.category, subtitle: 'Gasto', method: e.payment_method });
    });
    d.sales = sales; d.expenses = exp;
    return d;
  }

  // ── Respuestas ──
  var BLOCKED = /^\/(payments|push|whatsapp\/official|media\/sign-upload|settings\/whatsapp\/connect|settings\/plan|auth\/register|notifications\/test|yield\/send-flash-offer|memberships\/\d+\/send-reminder|enterprise\/split-main-site|settings\/revenue-pin)/;
  var BLOCK_MSG = 'Esto no se puede usar en la demo. Creá tu cuenta gratis para probarlo de verdad.';
  function readBody(b) { try { return typeof b === 'string' ? JSON.parse(b) : (b || {}); } catch (e) { return {}; } }
  function nowHM() { var d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function svcList() { return applyList('/settings/services', recorded({ path: '/settings/services', params: [], q: {} }) || []); }
  function prodList() {
    var arr = applyList('/products', recorded({ path: '/products', params: [], q: {} }) || []);
    return arr.map(function (p) { return S.stock.has(String(p.id)) ? Object.assign({}, p, { stock: S.stock.get(String(p.id)) }) : p; });
  }

  function handle(method, r, body) {
    var p = r.path, q = r.q;
    if (method !== 'GET' && BLOCKED.test(p)) return [400, { error: BLOCK_MSG }];

    if (method === 'GET') {
      if (p === '/events/stream') return [200, {}];
      if (p === '/appointments' && q.date) return [200, overlayAppts(recorded(r), q.date)];
      if (p === '/dashboard/today') {
        var t = recorded(r) || {};
        var arr = overlayAppts(t.appointments || [], TODAY);
        var met = Object.assign({}, t.metrics || {});
        var done = arr.filter(function (a) { return a.status === 'completed'; });
        var rev = done.reduce(function (s, a) { return s + (parseFloat(a.price) || 0); }, 0);
        met.net_profit = Math.round((met.net_profit || 0) + (rev - (met.revenue || 0)) * 0.45);
        met.revenue = rev; met.completed = done.length;
        met.pending = arr.filter(function (a) { return a.status === 'pending' || a.status === 'confirmed'; }).length;
        met.noshows = arr.filter(function (a) { return a.status === 'noshow'; }).length;
        var dd = cashDelta(TODAY); met.prod_revenue = (met.prod_revenue || 0) + dd.sales;
        return [200, Object.assign({}, t, { metrics: met, appointments: arr })];
      }
      if (p === '/dashboard/cash' && q.date) {
        var c = recorded(r); if (!c || typeof c !== 'object') return [200, c || {}];
        var d = cashDelta(q.date);
        c.revenue_total = (c.revenue_total || 0) + d.revenue; c.cuts_count = (c.cuts_count || 0) + d.cuts; c.tips_total = (c.tips_total || 0) + d.tips;
        c.extra_income = (c.extra_income || 0) + d.sales; c.expenses_total = (c.expenses_total || 0) + d.expenses;
        c.commissions_total = (c.commissions_total || 0) + d.commissions;
        c.net_total = (c.net_total || 0) + d.revenue + d.tips + d.sales - d.commissions - d.expenses;
        ['cash', 'debit', 'credit', 'transfer'].forEach(function (m) { if (d.byMethod[m]) c[m + '_total'] = (c[m + '_total'] || 0) + d.byMethod[m]; });
        if (Array.isArray(c.method_breakdown)) Object.keys(d.byMethod).forEach(function (m) {
          var row = c.method_breakdown.find(function (x) { return x.key === m; });
          if (row) row.total = String((parseFloat(row.total) || 0) + d.byMethod[m]); else c.method_breakdown.push({ key: m, total: String(d.byMethod[m]) });
        });
        S.sales.forEach(function (v) { if (dayOf(v.sold_at) === q.date && Array.isArray(c.income_items)) c.income_items.push({ id: v.id, amount: v.total, description: 'Venta: ' + v.product_name + ' x' + v.quantity, source_type: 'product_sale', kind: 'product_sale', payment_method: v.payment_method }); });
        S.expenses.forEach(function (e) { if (dayOf(e.date) === q.date && Array.isArray(c.expenses_items)) c.expenses_items.push(e); });
        if (c.net_parts) { c.net_parts.facturado += d.revenue; c.net_parts.cuts += d.cuts; c.net_parts.net = c.net_total; }
        return [200, c];
      }
      if (p === '/dashboard/cash/movements' && q.date) {
        var mv = recorded(r) || { date: q.date, movements: [] };
        var dm = cashDelta(q.date);
        mv.movements = (mv.movements || []).concat(dm.moves).sort(function (a, b) { return String(a.time).localeCompare(String(b.time)); });
        return [200, mv];
      }
      if (p === '/clients' && !q.q && !q.search) return [200, applyList('/clients', recorded(r))];
      if (p === '/settings/services') return [200, svcList()];
      if (p === '/products') return [200, prodList()];
      if (p === '/products/ventas') {
        var base = recorded(r) || [];
        var mine = S.sales.filter(function (v) { return !q.date || dayOf(v.sold_at) === q.date; }).slice().reverse();
        return [200, mine.concat(base)];
      }
      if (p === '/settings') return [200, Object.assign({}, recorded(r) || {}, S.settings)];
      if (p === '/auth/me') { var me = recorded(r) || {}; if (me.shop) me.shop = Object.assign({}, me.shop, S.settings.name ? { name: S.settings.name } : {}); return [200, me]; }
      var rec = recorded(r);
      if (rec !== undefined) return [200, rec];
      return [200, /s$|list|history|stats$/.test(p) ? [] : {}];
    }

    // ── Cambios ──
    var m;
    if (p === '/appointments' && method === 'POST') {
      var svc = svcList().find(function (s) { return String(s.id) === String(body.service_id); });
      var id = String(++nextId);
      var a = Object.assign({ id: +id, status: 'confirmed', tip: '0.00', created_at: new Date().toISOString() }, body, {
        id: +id, date: body.date || TODAY, time_start: (body.time_start || '10:00').slice(0, 5) + ':00',
        service_name: body.service_name || (svc && svc.name) || 'Turno', price: String(body.price != null ? body.price : (svc ? svc.price : 0)),
        client_name: body.client_name || 'Cliente', barber_name: body.barber_name || null
      });
      if (!a.time_end && svc) { var tm = a.time_start.split(':').map(Number); var e = tm[0] * 60 + tm[1] + (svc.duration_minutes || 30); a.time_end = pad(Math.floor(e / 60)) + ':' + pad(e % 60) + ':00'; }
      S.appt.set(id, a);
      return [201, a];
    }
    if ((m = /^\/appointments\/(\d+)(\/status|\/sena)?$/.exec(p)) && (method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
      var cur = findAppt(m[1]);
      if (!cur) return [404, { error: 'Turno no encontrado' }];
      if (!S.apptOrig.has(m[1])) S.apptOrig.set(m[1], Object.assign({}, cur));
      if (method === 'DELETE') { S.apptDel.add(m[1]); return [200, { ok: true }]; }
      var upd = Object.assign({}, cur, body);
      if (body.status === 'completed' && !body.payment_method && !cur.payment_method) upd.payment_method = 'cash';
      if (body.tip != null) upd.tip = String(body.tip);
      S.appt.set(m[1], upd);
      return [200, upd];
    }
    var LISTS = { '/clients': 'cliente', '/settings/services': 'servicio', '/products': 'producto', '/memberships': 'membresía', '/recurring': 'turno fijo', '/payment-methods': 'medio de pago', '/points/store': 'premio' };
    for (var base in LISTS) {
      if (p === base && method === 'POST') {
        var nid = ++nextId, item = Object.assign({ id: nid, created_at: new Date().toISOString(), active: true }, body, { id: nid });
        if (base === '/products') { item.stock = parseFloat(body.stock) || 0; item.kind = body.kind === 'insumo' ? 'insumo' : 'producto'; }
        list(base).add.push(item);
        return [201, item];
      }
      if ((m = new RegExp('^' + base.replace(/\//g, '\\/') + '\\/(\\d+)$').exec(p))) {
        if (method === 'DELETE') { list(base).del.add(m[1]); return [200, { ok: true }]; }
        if (method === 'PUT' || method === 'PATCH') { var L = list(base); L.mod.set(m[1], Object.assign({}, L.mod.get(m[1]) || {}, body)); return [200, Object.assign({ id: +m[1], ok: true }, body)]; }
      }
    }
    if ((m = /^\/products\/(\d+)\/sell$/.exec(p)) && method === 'POST') {
      var prod = prodList().find(function (x) { return String(x.id) === m[1]; });
      if (!prod) return [404, { error: 'Producto no encontrado' }];
      var qty = parseInt(body.quantity) || 1, stockNow = parseFloat(prod.stock) || 0;
      if (qty > stockNow) return [400, { error: 'Stock insuficiente. Disponible: ' + stockNow }];
      S.stock.set(m[1], stockNow - qty);
      var price = parseFloat(body.unit_price != null ? body.unit_price : prod.precio_venta) || 0;
      var sale = { id: ++nextId, product_id: +m[1], product_name: prod.nombre, quantity: qty, unit_price: String(price), total: price * qty, total_price: String(price * qty),
        payment_method: body.payment_method || 'cash', client_name: body.client_name || null, sold_at: TODAY + 'T' + nowHM() + ':00', time: nowHM() };
      S.sales.push(sale);
      return [200, { ok: true, venta: sale, stock_restante: stockNow - qty }];
    }
    if ((m = /^\/products\/(\d+)\/stock$/.exec(p)) && method === 'POST') {
      var pr = prodList().find(function (x) { return String(x.id) === m[1]; }); if (!pr) return [404, { error: 'Producto no encontrado' }];
      var cq = parseFloat(String(body.cantidad).replace(',', '.')) || 0, st = parseFloat(pr.stock) || 0;
      var after = body.tipo === 'entrada' ? st + cq : body.tipo === 'salida' ? Math.max(0, st - cq) : cq;
      S.stock.set(m[1], Math.round(after * 1000) / 1000);
      return [200, { ok: true, stock: S.stock.get(m[1]) }];
    }
    if (p === '/products/consume' && method === 'POST') {
      var used = (body.items || []).map(function (it) {
        var pp = prodList().find(function (x) { return String(x.id) === String(it.product_id); }); if (!pp) return null;
        var left = Math.round(((parseFloat(pp.stock) || 0) - (parseFloat(it.cantidad) || 0)) * 1000) / 1000;
        S.stock.set(String(pp.id), Math.max(0, left));
        return { product_id: pp.id, nombre: pp.nombre, unidad: pp.unidad, cantidad: parseFloat(it.cantidad) || 0, stock_restante: Math.max(0, left) };
      }).filter(Boolean);
      return [200, { ok: true, used: used }];
    }
    if (p === '/dashboard/expenses' && method === 'POST') {
      var ex = { id: ++nextId, amount: parseFloat(body.amount) || 0, category: body.category || 'otros', description: body.description || '', date: body.date || TODAY,
        payment_method: body.payment_method || 'cash', time: nowHM(), created_at: new Date().toISOString() };
      S.expenses.push(ex);
      return [201, ex];
    }
    if ((m = /^\/dashboard\/expenses\/(\d+)$/.exec(p)) && method === 'DELETE') { S.expenses = S.expenses.filter(function (e) { return String(e.id) !== m[1]; }); return [200, { ok: true }]; }
    if (p === '/settings' && method === 'PUT') { Object.assign(S.settings, body); return [200, Object.assign({}, recorded({ path: '/settings', params: [], q: {} }) || {}, S.settings)]; }
    // Todo lo demás: se acepta sin guardar nada
    return [200, Object.assign({ ok: true, id: ++nextId }, body)];
  }

  // ── fetch y EventSource interceptados ──
  var realFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf('/api/') === -1 || (url.indexOf('http') === 0 && url.indexOf(location.origin) !== 0)) return realFetch(input, init);
    var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    var r = parse(url), out;
    try { out = handle(method, r, readBody(init && init.body)); }
    catch (e) { console.warn('[demo]', e); out = [200, {}]; }
    return new Promise(function (res) {
      setTimeout(function () {
        res(new Response(JSON.stringify(out[1] === undefined ? {} : out[1]), { status: out[0], headers: { 'Content-Type': 'application/json', 'Date': new Date().toUTCString() } }));
      }, method === 'GET' ? 60 : 160);
    });
  };
  function FakeES() { this.readyState = 1; }
  FakeES.prototype.addEventListener = function () {};
  FakeES.prototype.removeEventListener = function () {};
  FakeES.prototype.close = function () { this.readyState = 2; };
  window.EventSource = FakeES;
  try { if (navigator.serviceWorker) navigator.serviceWorker.register = function () { return Promise.reject(new Error('demo')); }; } catch (e) {}
  try { Object.defineProperty(window, 'Notification', { configurable: true, value: { permission: 'denied', requestPermission: function () { return Promise.resolve('denied'); } } }); } catch (e) {}

  // ── Sesión de la cuenta demo ya iniciada ──
  var shop = shift(F.shop || {});
  if (F.is_barber) { LS.setItem('barber_token', 'demo'); LS.setItem('barber_me', JSON.stringify(shop)); }
  else { LS.setItem('filo_token', 'demo'); LS.setItem('filo_shop', JSON.stringify(shop)); }

  // Sin carteles de bienvenida, instalación ni notificaciones dentro de la demo
  var css = document.createElement('style');
  css.textContent = '#onb-card,#onb-pill,.onb-pill,#push-float-banner,#tour-overlay,#pwa-install-banner,.pwa-install,.pwa-banner,#wpp-alert-banner,#referral-banner,#copilot-widget{display:none!important}';
  (document.head || document.documentElement).appendChild(css);
})();
