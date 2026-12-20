// Account recovery for a locked-out account. Each step calls the recovery API. Nothing on this page signs anyone in.
const main = document.getElementById('main');
const params = new URLSearchParams(location.search);
const post = (path, body) => fetch(path, {
  method: 'POST', credentials: 'same-origin',
  headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' },
  body: JSON.stringify(body),
}).then(async (r) => ({ ok: r.ok, data: await r.json().catch(() => ({})) }));

const box = document.createElement('section');
box.className = 'stack';
box.setAttribute('aria-labelledby', 'recover-title');
const title = document.createElement('h2');
title.id = 'recover-title';
title.textContent = 'Recover your account';
box.append(title);
main.append(box);

const say = (node, text, isError = false) => {
  node.textContent = text;
  node.className = isError ? 'msg err' : 'hint';
  node.setAttribute('role', 'status');
  node.hidden = false;
};
const field = (id, label, type, extra = {}) => {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  const l = document.createElement('label');
  l.htmlFor = id;
  l.textContent = label;
  const input = Object.assign(document.createElement('input'), { id, name: id, type, required: true }, extra);
  wrap.append(l, input);
  return { wrap, input };
};
const submitButton = (text) => Object.assign(document.createElement('button'), { className: 'btn primary', type: 'submit', textContent: text });

// Step 1 (default view): ask for the account email. The reply is the same whether or not the account exists.
function requestView() {
  box.replaceChildren(title);
  const intro = document.createElement('p');
  intro.className = 'hint';
  intro.textContent = 'If you have lost your password or your passkey, enter your account email. We will send a confirmation link. An administrator must also approve the recovery.';
  const f = document.createElement('form');
  f.noValidate = true;
  const email = field('recover-email', 'Email', 'email', { autocomplete: 'username' });
  const msg = document.createElement('p');
  msg.hidden = true;
  f.append(email.wrap, submitButton('Send confirmation link'), msg);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const { ok, data } = await post('/api/auth/recover/request', { email: email.input.value });
    say(msg, ok ? data.message : (data.error || 'Could not send the link. Try again later.'), !ok);
  });
  box.append(intro, f);
}

// Step 2: the confirmation link. Confirming opens the approval request; it does not change the account yet.
async function confirmView(token) {
  box.replaceChildren(title);
  const msg = document.createElement('p');
  say(msg, 'Confirming…');
  box.append(msg);
  const { ok, data } = await post('/api/auth/recover/confirm', { token });
  say(msg, ok ? data.message : (data.error || 'This link is invalid or has expired.'), !ok);
  history.replaceState(null, '', '/login/');
}

// Step 3: the completion link, sent only after two administrators approve. It sets a new password.
function completeView(token) {
  box.replaceChildren(title);
  const intro = document.createElement('p');
  intro.className = 'hint';
  intro.textContent = 'Your recovery was approved. Set a new password (at least 12 characters). You will then set up two-step sign-in and add a passkey.';
  const f = document.createElement('form');
  f.noValidate = true;
  const pw = field('recover-password', 'New password', 'password', { minLength: 12, autocomplete: 'new-password' });
  const again = field('recover-password2', 'Repeat new password', 'password', { minLength: 12, autocomplete: 'new-password' });
  const msg = document.createElement('p');
  msg.hidden = true;
  f.append(pw.wrap, again.wrap, submitButton('Set new password'), msg);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (pw.input.value !== again.input.value) return say(msg, 'The two passwords do not match.', true);
    const { ok, data } = await post('/api/auth/recover/complete', { token, password: pw.input.value });
    if (!ok) return say(msg, data.error || 'This link is invalid or has expired.', true);
    f.remove();
    box.append(msg); // the form held the message; keep it on screen after the form is removed
    say(msg, 'Your password is set. Sign in with it, then complete two-step sign-in and add a passkey.');
    const link = document.createElement('a');
    link.href = '/login/';
    link.textContent = 'Go to sign-in';
    msg.after(link);
  });
  box.append(intro, f);
  history.replaceState(null, '', '/login/');
}

if (params.get('recover')) completeView(params.get('recover'));
else if (params.get('recover-confirm')) confirmView(params.get('recover-confirm'));
else {
  requestView();
  // Offer the recovery path from the sign-in page itself, without making it the default.
  const toggle = Object.assign(document.createElement('button'), { className: 'btn ghost', type: 'button', textContent: 'Lost access? Recover your account' });
  toggle.addEventListener('click', () => { toggle.hidden = true; requestView(); });
  document.querySelector('form#form')?.after(toggle);
  box.hidden = true;
  toggle.addEventListener('click', () => { box.hidden = false; });
}
