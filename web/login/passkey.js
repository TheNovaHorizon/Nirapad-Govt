import { signInWithPasskey, passkeysSupported } from '/shared/passkeys.js';
const form = document.querySelector('form');
if (form && passkeysSupported()) {
  const wrap = document.createElement('div');
  wrap.className = 'stack';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn ghost';
  btn.textContent = 'Sign in with a passkey';
  const note = document.createElement('p');
  note.className = 'hint';
  note.setAttribute('role', 'alert');
  note.hidden = true;
  wrap.append(btn, note);
  form.after(wrap);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const user = await signInWithPasskey();
      const next = new URLSearchParams(location.search).get('next');
      const safe = next && /^\/(?![\/\\])[^\s\\\x00-\x1f]*$/.test(next) ? next : null;
      location.href = safe || (user.role === 'citizen' ? '/citizen/' : user.role === 'viewer' || user.role === 'field_officer' ? '/control-room/' : '/admin/');
    } catch (err) {
      note.textContent = err.name === 'NotAllowedError' ? 'Cancelled.' : (err.message || 'Passkey sign-in failed.');
      note.hidden = false;
      btn.disabled = false;
    }
  });
}
