// MHS Cards admin sign-in.
(function () {
  'use strict';
  var form = document.getElementById('loginForm');
  var btn = document.getElementById('loginBtn');
  var err = document.getElementById('loginError');

  function showError(msg) { err.textContent = msg; err.hidden = !msg; }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var email = form.elements.email.value.trim();
    var password = form.elements.password.value;
    if (!email || !password) { showError('Enter your email and password.'); return; }
    showError('');
    btn.disabled = true;
    btn.textContent = 'Signing in…';
    fetch('/api/admin/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email: email, password: password })
    })
      .then(function (res) { return res.json().catch(function () { return {}; }).then(function (b) { return { res: res, body: b }; }); })
      .then(function (r) {
        if (r.res.ok && r.body.ok) { location.replace('/admin/'); return; }
        form.elements.password.value = '';
        showError(r.body.message || 'Sign-in failed (' + r.res.status + ').');
        form.elements.password.focus();
      })
      .catch(function () { showError('Could not reach the server. Check your connection and try again.'); })
      .then(function () { btn.disabled = false; btn.textContent = 'Sign in'; });
  });
})();
