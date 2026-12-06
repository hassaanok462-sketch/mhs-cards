// MHS Cards — site interactions. Plain JavaScript, no dependencies.
// Prices shown here are a display estimate only; the server calculates the real total.
(function () {
  'use strict';

  var OWNER_WHATSAPP = '923149945969';
  var PACKS = {
    1: { label: '1 Card', price: 300 },
    5: { label: 'Pack of 5', price: 1500 },
    10: { label: 'Pack of 10', price: 2500 },
    20: { label: 'Pack of 20', price: 5500 },
    50: { label: 'Pack of 50', price: 14000 }
  };
  var CUSTOM_UNIT_PRICE = 300;
  var MAX_QUANTITY = 1000;
  var MAX_FILE_BYTES = 8 * 1024 * 1024;

  function $(id) { return document.getElementById(id); }

  // 1. Footer year
  var year = $('year');
  if (year) year.textContent = String(new Date().getFullYear());

  // 2. Mobile navigation
  var menuBtn = $('mobileMenuBtn');
  var menu = $('mobileMenu');
  function setMenu(open) {
    menu.hidden = !open;
    menuBtn.setAttribute('aria-expanded', String(open));
    menuBtn.setAttribute('aria-label', open ? 'Close navigation menu' : 'Open navigation menu');
  }
  if (menuBtn && menu) {
    menuBtn.addEventListener('click', function () { setMenu(menu.hidden); });
    menu.addEventListener('click', function (e) { if (e.target.closest('a')) setMenu(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !menu.hidden) { setMenu(false); menuBtn.focus(); }
    });
  }

  // 3. Pricing ↔ order form synchronisation
  var form = $('orderForm');
  if (!form) return;
  var packSelect = $('packSelect');
  var qtyInput = $('qtyInput');
  var summaryPack = $('summaryPack');
  var summaryTotal = $('summaryTotal');
  var plans = document.querySelectorAll('.plan');

  function formatPKR(amount) {
    return 'Rs. ' + String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function quote(rawQty) {
    var qty = Math.min(MAX_QUANTITY, Math.max(1, parseInt(rawQty, 10) || 1));
    var pack = PACKS[qty];
    return pack
      ? { qty: qty, pkg: String(qty), label: pack.label, total: pack.price }
      : { qty: qty, pkg: 'custom', label: 'Custom Quantity (' + qty + ' cards)', total: qty * CUSTOM_UNIT_PRICE };
  }

  function sync(rawQty) {
    var q = quote(rawQty);
    packSelect.value = q.pkg;
    summaryPack.textContent = q.label;
    summaryTotal.textContent = formatPKR(q.total);
    plans.forEach(function (card) {
      card.classList.toggle('is-selected', Number(card.dataset.qty) === q.qty);
    });
  }

  document.querySelectorAll('.plan-select').forEach(function (btn) {
    btn.addEventListener('click', function () {
      qtyInput.value = btn.dataset.qty;
      sync(btn.dataset.qty);
      clearError('quantity');
      $('order').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    });
  });

  packSelect.addEventListener('change', function () {
    if (packSelect.value !== 'custom') {
      qtyInput.value = packSelect.value;
      sync(packSelect.value);
    } else {
      qtyInput.focus();
      sync(qtyInput.value);
      packSelect.value = 'custom';
    }
  });
  qtyInput.addEventListener('input', function () { sync(qtyInput.value); });
  sync(qtyInput.value || 1);

  // 4. Validation helpers
  function fieldEl(name) { return form.elements.namedItem(name); }
  function setError(name, message) {
    var el = fieldEl(name);
    var err = $('err-' + name);
    if (el && el.setAttribute) el.setAttribute('aria-invalid', 'true');
    if (err) err.textContent = message;
  }
  function clearError(name) {
    var el = fieldEl(name);
    var err = $('err-' + name);
    if (el && el.removeAttribute) el.removeAttribute('aria-invalid');
    if (err) err.textContent = '';
  }
  function clearAllErrors() {
    form.querySelectorAll('.field-error').forEach(function (e) { e.textContent = ''; });
    form.querySelectorAll('[aria-invalid]').forEach(function (e) { e.removeAttribute('aria-invalid'); });
  }
  form.addEventListener('input', function (e) { if (e.target.name) clearError(e.target.name); });

  function validate() {
    var errors = {};
    var v = function (n) { return (fieldEl(n).value || '').trim(); };
    if (v('full_name').length < 2) errors.full_name = 'Please enter your full name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v('email'))) errors.email = 'Please enter a valid email address.';
    var phone = v('whatsapp').replace(/[\s\-().]/g, '');
    if (!/^(?:\+92|0092|92|0)?3\d{9}$/.test(phone) && !/^(?:\+|00)[1-9]\d{7,14}$/.test(phone)) {
      errors.whatsapp = 'Please enter a valid WhatsApp number, e.g. +92 300 1234567.';
    }
    if (v('city').length < 2) errors.city = 'Please enter your city.';
    if (v('delivery_address').length < 8) errors.delivery_address = 'Please enter your full delivery address.';
    var qty = v('quantity');
    if (!/^\d+$/.test(qty) || Number(qty) < 1) errors.quantity = 'Quantity must be a whole number of at least 1.';
    else if (Number(qty) > MAX_QUANTITY) errors.quantity = 'For more than ' + MAX_QUANTITY + ' cards please contact us on WhatsApp.';
    var file = $('designFile').files[0];
    if (file && file.size > MAX_FILE_BYTES) errors.design_file = 'The design file is larger than 8 MB.';
    return errors;
  }

  // 5. Submission
  var submitBtn = $('submitBtn');
  var statusBox = $('formStatus');
  var keyInput = $('idempotencyKey');
  var SUBMIT_LABEL = submitBtn.textContent;

  function newKey() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  keyInput.value = newKey();

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function showStatus(type, title, lines, action) {
    statusBox.hidden = false;
    statusBox.className = 'status ' + (type === 'error' ? 'status-error' : 'status-success');
    statusBox.replaceChildren(el('p', 'status-title', title));
    lines.forEach(function (line) {
      var p = el('p');
      line.forEach(function (part) {
        p.appendChild(typeof part === 'string' ? document.createTextNode(part) : el(part.tag || 'strong', part.cls || '', part.text));
      });
      statusBox.appendChild(p);
    });
    if (action) {
      var a = el('a', 'btn btn-gold', action.label);
      a.href = action.href; a.target = '_blank'; a.rel = 'noopener';
      statusBox.appendChild(a);
    }
    statusBox.focus({ preventScroll: true });
    statusBox.scrollIntoView({ block: 'nearest', behavior: 'auto' });
  }

  var submitting = false;
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (submitting) return; // guards against double clicks
    clearAllErrors();
    statusBox.hidden = true;

    var errors = validate();
    var names = Object.keys(errors);
    if (names.length) {
      names.forEach(function (n) { setError(n, errors[n]); });
      var first = fieldEl(names[0]);
      if (first && first.focus) first.focus();
      return;
    }

    submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting Order...';

    var data = new FormData(form);
    var fileInput = $('designFile');
    if (!fileInput.files.length) data.delete('design_file');

    fetch('/api/orders', {
      method: 'POST',
      body: data,
      headers: { 'Idempotency-Key': keyInput.value, Accept: 'application/json' }
    })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (body) { return { res: res, body: body }; });
      })
      .then(function (r) {
        if (r.res.ok && r.body.ok) {
          var o = r.body.order;
          showStatus(
            'success',
            r.body.duplicate ? 'We already have this order' : 'Order Request Received!',
            [
              ['Thank you! Your order number is ', { cls: 'order-number', text: o.orderNumber }, '.'],
              [{ text: o.packageLabel }, ' — ', { text: o.totalFormatted }, ', payable by Cash on Delivery.'],
              ['Our team will message you on WhatsApp shortly to confirm your design. You can also message us now:']
            ],
            { label: 'Confirm on WhatsApp ↗', href: o.whatsappUrl }
          );
          form.reset();
          sync(1);
          keyInput.value = newKey();
          return;
        }
        if (r.res.status === 404 || r.res.status === 405) {
          // Online ordering API not deployed yet: hand the order over to WhatsApp instead.
          var q = quote(qtyInput.value);
          var f = function (n) { return (fieldEl(n).value || '').trim(); };
          var lines = [
            'Hello MHS Cards, I would like to place an order.',
            'Name: ' + f('full_name'),
            'Email: ' + f('email'),
            'WhatsApp: ' + f('whatsapp'),
            'City: ' + f('city'),
            'Address: ' + f('delivery_address'),
            'Package: ' + q.label + (q.pkg === 'custom' ? '' : ' (' + q.qty + ' card' + (q.qty === 1 ? '' : 's') + ')'),
            'Estimated total: ' + formatPKR(q.total) + ' — Cash on Delivery'
          ];
          if (f('nfc_url')) lines.push('NFC link: ' + f('nfc_url'));
          if (f('design_details')) lines.push('Design details: ' + f('design_details'));
          if ($('designFile').files.length) lines.push('I will send my design file in this chat.');
          showStatus(
            'success',
            'Send your order on WhatsApp',
            [['Tap the button below to send these order details to MHS Cards on WhatsApp. We will confirm your order and design personally.']],
            { label: 'Send order on WhatsApp ↗', href: 'https://wa.me/' + OWNER_WHATSAPP + '?text=' + encodeURIComponent(lines.join('\n')) }
          );
          return;
        }
        if (r.res.status === 422 && r.body.fields) {
          Object.keys(r.body.fields).forEach(function (n) { setError(n, r.body.fields[n]); });
          showStatus('error', 'Please check your details', [[r.body.message || 'Some fields need attention.']]);
          return;
        }
        throw new Error(r.body.message || 'The server returned status ' + r.res.status + '.');
      })
      .catch(function (err) {
        var msg = err && err.message && !/Failed to fetch|NetworkError|Load failed/i.test(err.message)
          ? err.message
          : 'We could not reach our server. Please check your connection and try again.';
        showStatus('error', 'Your order was not submitted', [[msg], ['You can also order directly on WhatsApp:']], {
          label: 'Message +92 314 9945969 ↗',
          href: 'https://wa.me/' + OWNER_WHATSAPP
        });
      })
      .then(function () {
        submitting = false;
        submitBtn.disabled = false;
        submitBtn.textContent = SUBMIT_LABEL;
      });
  });
})();
