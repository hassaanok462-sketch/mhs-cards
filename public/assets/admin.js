// MHS Cards admin dashboard. All customer data is rendered with textContent
// (never innerHTML) so submitted text can't inject markup.
(function () {
  'use strict';

  var STATUS_LABELS = {
    new: 'New', confirmed: 'Confirmed', in_production: 'In production',
    shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled'
  };
  var PAYMENT_LABELS = { pending: 'COD pending', collected: 'COD collected', refused: 'COD refused' };
  var EVENT_LABELS = {
    created: 'Order placed', status_changed: 'Status changed', payment_changed: 'Payment changed',
    cod_collected: 'Cash collected', cod_amount_corrected: 'Collected amount corrected'
  };

  var state = { page: 1, pageSize: 25, total: 0, filters: {}, current: null, lastFocus: null };

  function $(id) { return document.getElementById(id); }
  function h(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null || v === false) return;
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), v);
        else n.setAttribute(k, v === true ? '' : v);
      });
    }
    (children || []).forEach(function (c) {
      if (c == null || c === false) return;
      n.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    });
    return n;
  }
  function money(n) { return 'Rs. ' + String(Math.trunc(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d) ? iso : d.toLocaleString('en-PK', { dateStyle: 'medium', timeStyle: 'short' });
  }
  function badge(kind, value, labels) { return h('span', { class: 'badge ' + value, text: (labels || {})[value] || value }); }
  function waLink(phone) { return 'https://wa.me/' + String(phone || '').replace(/\D/g, ''); }
  function isHttpUrl(s) { return /^https?:\/\/[^\s]+$/i.test(s || ''); }

  function showError(msg) {
    var box = $('globalError');
    box.textContent = msg;
    box.hidden = !msg;
  }

  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin' };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(path, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (res.status === 401) {
          location.replace('/admin/login');
          throw new Error('Your session has expired. Redirecting to sign in…');
        }
        if (res.status === 403) throw new Error(body.message || 'This account is not authorised.');
        if (!res.ok || body.ok === false) {
          var e = new Error(body.message || ('Request failed (' + res.status + ')'));
          e.fields = body.fields;
          throw e;
        }
        return body;
      });
    });
  }

  // ------------------------------------------------------------ overview
  function loadStats() {
    return api('/api/admin/stats').then(function (r) {
      var s = r.stats;
      document.querySelectorAll('[data-stat]').forEach(function (el) {
        var v = s[el.dataset.stat];
        el.textContent = el.hasAttribute('data-money') ? money(v) : String(v == null ? 0 : v);
      });
      document.querySelectorAll('[data-pay]').forEach(function (el) {
        el.textContent = String(s.paymentCounts[el.dataset.pay] || 0);
      });
      var chips = $('statusChips');
      chips.replaceChildren();
      Object.keys(STATUS_LABELS).forEach(function (key) {
        chips.appendChild(h('button', {
          type: 'button',
          class: 'chip' + (state.filters.status === key ? ' active' : ''),
          'aria-pressed': String(state.filters.status === key),
          onclick: function () {
            var form = $('filters');
            form.elements.status.value = state.filters.status === key ? '' : key;
            applyFilters();
          }
        }, [STATUS_LABELS[key], h('b', { text: String(s.statusCounts[key] || 0) })]));
      });
    });
  }

  // ------------------------------------------------------------ list
  function loadOrders() {
    var params = new URLSearchParams();
    Object.keys(state.filters).forEach(function (k) { if (state.filters[k]) params.set(k, state.filters[k]); });
    params.set('page', String(state.page));
    params.set('pageSize', String(state.pageSize));
    var body = $('ordersBody');
    return api('/api/admin/orders?' + params.toString()).then(function (r) {
      state.total = r.total;
      body.replaceChildren();
      if (!r.orders.length) {
        body.appendChild(h('tr', null, [h('td', { colspan: '8', class: 'empty', text: 'No orders match these filters.' })]));
      }
      r.orders.forEach(function (o) {
        var link = h('a', { href: '#' + o.order_number, class: 'order-link', text: o.order_number });
        var row = h('tr', { onclick: function (e) { e.preventDefault(); openOrder(o.order_number); } }, [
          h('td', null, [link, o.file_count ? h('span', { class: 'cell-sub', text: '📎 design file' }) : null]),
          h('td', null, [when(o.created_at)]),
          h('td', null, [o.customer_name, h('span', { class: 'cell-sub', text: o.whatsapp })]),
          h('td', null, [o.city]),
          h('td', null, [o.package_label, h('span', { class: 'cell-sub', text: o.quantity + ' card' + (o.quantity === 1 ? '' : 's') })]),
          h('td', { class: 'num' }, [money(o.total_pkr)]),
          h('td', null, [badge('status', o.status, STATUS_LABELS)]),
          h('td', null, [badge('payment', o.payment_status, PAYMENT_LABELS)])
        ]);
        body.appendChild(row);
      });
      var pages = Math.max(1, Math.ceil(r.total / state.pageSize));
      $('resultCount').textContent = r.total + ' order' + (r.total === 1 ? '' : 's');
      $('pageInfo').textContent = 'Page ' + state.page + ' of ' + pages;
      $('prevPage').disabled = state.page <= 1;
      $('nextPage').disabled = state.page >= pages;
    });
  }

  function applyFilters() {
    var f = $('filters').elements;
    state.filters = { q: f.q.value.trim(), status: f.status.value, payment: f.payment.value, from: f.from.value, to: f.to.value };
    state.page = 1;
    refresh();
  }

  function refresh() {
    showError('');
    return Promise.all([loadStats(), loadOrders()]).catch(function (e) { showError(e.message); });
  }

  // ------------------------------------------------------------ detail drawer
  function openDrawer() {
    state.lastFocus = document.activeElement;
    $('drawer').hidden = false;
    $('drawerBackdrop').hidden = false;
    document.body.style.overflow = 'hidden';
    $('drawerClose').focus();
  }
  function closeDrawer() {
    $('drawer').hidden = true;
    $('drawerBackdrop').hidden = true;
    document.body.style.overflow = '';
    state.current = null;
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    if (state.lastFocus && state.lastFocus.focus) state.lastFocus.focus();
  }

  function openOrder(orderNumber) {
    $('drawerTitle').textContent = orderNumber;
    $('drawerCreated').textContent = '';
    $('drawerBody').replaceChildren(h('p', { class: 'muted', text: 'Loading…' }));
    if ($('drawer').hidden) openDrawer();
    history.replaceState(null, '', '#' + orderNumber);
    return api('/api/admin/orders/' + encodeURIComponent(orderNumber))
      .then(renderDetail)
      .catch(function (e) { $('drawerBody').replaceChildren(h('p', { class: 'alert', text: e.message })); });
  }

  function dl(pairs) {
    var list = h('dl', { class: 'kv' });
    pairs.forEach(function (p) {
      if (p[1] == null || p[1] === '') return;
      list.appendChild(h('dt', { text: p[0] }));
      list.appendChild(h('dd', null, [p[1]]));
    });
    return list;
  }

  function renderDetail(d) {
    var o = d.order;
    state.current = o.order_number;
    $('drawerTitle').textContent = o.order_number;
    $('drawerCreated').textContent = 'Placed ' + when(o.created_at);

    // Customer
    var customer = h('section', { class: 'card' }, [
      h('h3', { text: 'Customer' }),
      dl([
        ['Name', o.customer_name],
        ['WhatsApp', o.whatsapp],
        ['Email', o.email],
        ['City', o.city],
        ['Address', h('span', { class: 'pre', text: o.delivery_address })]
      ]),
      h('div', { class: 'contact-actions' }, [
        h('a', { class: 'btn gold sm', href: waLink(o.whatsapp) + '?text=' + encodeURIComponent('Hello ' + o.customer_name + ', this is MHS Cards about your order ' + o.order_number + '.'), target: '_blank', rel: 'noopener noreferrer', text: 'WhatsApp customer' }),
        h('a', { class: 'btn ghost sm', href: 'mailto:' + o.email + '?subject=' + encodeURIComponent('Your MHS Cards order ' + o.order_number), text: 'Email' }),
        h('a', { class: 'btn ghost sm', href: 'tel:' + o.whatsapp, text: 'Call' })
      ])
    ]);

    // Order
    var nfc = o.nfc_url
      ? (isHttpUrl(o.nfc_url) ? h('a', { href: o.nfc_url, target: '_blank', rel: 'noopener noreferrer nofollow', text: o.nfc_url }) : o.nfc_url)
      : null;
    var orderCard = h('section', { class: 'card' }, [
      h('h3', { text: 'Order' }),
      dl([
        ['Package', o.package_label],
        ['Quantity', String(o.quantity)],
        ['Total', h('span', { class: 'total-line', text: money(o.total_pkr) })],
        ['Payment', 'Cash on Delivery'],
        ['NFC link', nfc],
        ['Design details', o.design_details ? h('span', { class: 'pre', text: o.design_details }) : null]
      ])
    ]);

    // Files
    var filesCard = h('section', { class: 'card' }, [h('h3', { text: 'Design files' })]);
    if (!d.files.length) filesCard.appendChild(h('p', { class: 'muted', text: 'No file uploaded.' }));
    d.files.forEach(function (f) {
      var base = '/api/admin/orders/' + encodeURIComponent(o.order_number) + '/files/' + f.id;
      var canPreview = f.content_type === 'image/png' || f.content_type === 'image/jpeg' || f.content_type === 'image/webp';
      filesCard.appendChild(h('div', { class: 'file-row' }, [
        h('div', null, [f.original_name, h('span', { class: 'cell-sub', text: f.content_type + ' · ' + Math.max(1, Math.round(f.size_bytes / 1024)) + ' KB' })]),
        h('div', { class: 'contact-actions' }, [
          canPreview ? h('a', { class: 'btn ghost sm', href: base + '?inline=1', target: '_blank', rel: 'noopener', text: 'Open' }) : null,
          h('a', { class: 'btn ghost sm', href: base, text: 'Download' })
        ])
      ]));
      if (canPreview) filesCard.appendChild(h('img', { class: 'file-preview', src: base + '?inline=1', alt: 'Uploaded design preview', loading: 'lazy' }));
    });

    // Status & COD management
    var statusSel = h('select', { name: 'status' });
    Object.keys(STATUS_LABELS).forEach(function (k) { statusSel.appendChild(h('option', { value: k, selected: k === o.status, text: STATUS_LABELS[k] })); });
    var paySel = h('select', { name: 'paymentStatus' });
    Object.keys(PAYMENT_LABELS).forEach(function (k) { paySel.appendChild(h('option', { value: k, selected: k === o.payment_status, text: PAYMENT_LABELS[k] })); });
    var amount = h('input', { type: 'number', min: '0', step: '1', inputmode: 'numeric', name: 'codAmountCollected', value: o.cod_amount_collected != null ? String(o.cod_amount_collected) : '', placeholder: String(o.total_pkr) });
    var saveMsg = h('span', { class: 'save-msg', role: 'status' });
    var saveBtn = h('button', { class: 'btn gold sm', type: 'submit', text: 'Save changes' });
    var manage = h('form', {
      class: 'card',
      onsubmit: function (e) {
        e.preventDefault();
        saveBtn.disabled = true;
        saveMsg.className = 'save-msg';
        saveMsg.textContent = 'Saving…';
        var body = { status: statusSel.value, paymentStatus: paySel.value };
        if (paySel.value === 'collected' && amount.value !== '') body.codAmountCollected = Number(amount.value);
        api('/api/admin/orders/' + encodeURIComponent(o.order_number), { method: 'PATCH', body: body })
          .then(function (r) {
            renderDetail(r);
            loadStats().catch(function () {});
            loadOrders().catch(function () {});
          })
          .catch(function (err) {
            saveBtn.disabled = false;
            saveMsg.className = 'save-msg err';
            saveMsg.textContent = err.message;
          });
      }
    }, [
      h('h3', { text: 'Status & Cash on Delivery' }),
      h('div', { class: 'form-row' }, [
        h('label', null, ['Order status', statusSel]),
        h('label', null, ['COD payment', paySel])
      ]),
      h('div', { class: 'form-row' }, [
        h('label', null, ['Cash collected (Rs.)', amount]),
        h('div', { class: 'small muted' }, [o.cod_collected_at ? 'Collected ' + when(o.cod_collected_at) : 'Expected on delivery: ' + money(o.total_pkr)])
      ]),
      h('div', { class: 'form-actions' }, [saveBtn, saveMsg])
    ]);

    // Notes
    var noteInput = h('textarea', { name: 'body', maxlength: '2000', placeholder: 'Internal note (not visible to the customer)', required: true });
    var noteMsg = h('span', { class: 'save-msg', role: 'status' });
    var notesList = h('div');
    function noteEl(n) { return h('div', { class: 'note' }, [h('div', { class: 'pre', text: n.body }), h('div', { class: 'meta', text: n.author + ' · ' + when(n.created_at) })]); }
    d.notes.forEach(function (n) { notesList.appendChild(noteEl(n)); });
    var notes = h('form', {
      class: 'card',
      onsubmit: function (e) {
        e.preventDefault();
        if (!noteInput.value.trim()) return;
        noteMsg.textContent = 'Saving…';
        noteMsg.className = 'save-msg';
        api('/api/admin/orders/' + encodeURIComponent(o.order_number) + '/notes', { method: 'POST', body: { body: noteInput.value } })
          .then(function (r) {
            notesList.insertBefore(noteEl(r.note), notesList.firstChild);
            noteInput.value = '';
            noteMsg.className = 'save-msg ok';
            noteMsg.textContent = 'Note added.';
          })
          .catch(function (err) { noteMsg.className = 'save-msg err'; noteMsg.textContent = err.message; });
      }
    }, [
      h('h3', { text: 'Internal notes' }),
      noteInput,
      h('div', { class: 'form-actions' }, [h('button', { class: 'btn ghost sm', type: 'submit', text: 'Add note' }), noteMsg]),
      notesList
    ]);

    // History
    var history = h('section', { class: 'card' }, [h('h3', { text: 'History' })]);
    d.events.forEach(function (ev) {
      var label = EVENT_LABELS[ev.event_type] || ev.event_type;
      var change = ev.from_value ? (ev.from_value + ' → ' + ev.to_value) : (ev.to_value || '');
      history.appendChild(h('div', { class: 'event' }, [
        h('div', null, [label, change ? ': ' + change : '']),
        h('div', { class: 'meta', text: ev.actor + ' · ' + when(ev.created_at) })
      ]));
    });

    // Permanent delete
    var deleteMsg = h('span', { class: 'save-msg', role: 'status' });
    var deleteBtn = h('button', {
      class: 'btn danger sm',
      type: 'button',
      text: 'Delete order permanently',
      onclick: function () {
        if (!window.confirm('Permanently delete order ' + o.order_number + '?\n\nThe order, its notes, history and design files will be erased. This cannot be undone.')) return;
        deleteBtn.disabled = true;
        deleteMsg.className = 'save-msg';
        deleteMsg.textContent = 'Deleting…';
        api('/api/admin/orders/' + encodeURIComponent(o.order_number), { method: 'DELETE', body: { confirm: o.order_number } })
          .then(function () {
            closeDrawer();
            refresh();
          })
          .catch(function (err) {
            deleteBtn.disabled = false;
            deleteMsg.className = 'save-msg err';
            deleteMsg.textContent = err.message;
          });
      }
    });
    var danger = h('section', { class: 'card' }, [
      h('h3', { text: 'Delete order' }),
      h('p', { class: 'small muted', text: 'Erases this order, its notes, history and design files. To keep a record, set the status to Cancelled instead.' }),
      h('div', { class: 'form-actions' }, [deleteBtn, deleteMsg])
    ]);

    $('drawerBody').replaceChildren(manage, customer, orderCard, filesCard, notes, history, danger);
  }

  // ------------------------------------------------------------ wiring
  document.addEventListener('DOMContentLoaded', function () {
    api('/api/admin/me').then(function (r) { $('adminEmail').textContent = r.email; }).catch(function (e) { showError(e.message); });

    $('filters').addEventListener('submit', function (e) { e.preventDefault(); applyFilters(); });
    $('filters').addEventListener('reset', function () { setTimeout(applyFilters, 0); });
    $('refreshBtn').addEventListener('click', refresh);
    $('logoutBtn').addEventListener('click', function () {
      api('/api/admin/logout', { method: 'POST', body: {} })
        .catch(function () {})
        .then(function () { location.replace('/admin/login'); });
    });
    $('prevPage').addEventListener('click', function () { if (state.page > 1) { state.page--; loadOrders().catch(function (e) { showError(e.message); }); } });
    $('nextPage').addEventListener('click', function () { state.page++; loadOrders().catch(function (e) { showError(e.message); }); });
    $('drawerClose').addEventListener('click', closeDrawer);
    $('drawerBackdrop').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('drawer').hidden) closeDrawer(); });

    refresh();
    var hash = decodeURIComponent(location.hash.slice(1));
    if (/^MHS-\d{6}-[0-9A-Z]{6}$/.test(hash)) openOrder(hash);
  });
})();
