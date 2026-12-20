const form = document.getElementById('form');
const msg = document.getElementById('msg');
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  msg.hidden = true;
  const btn = document.getElementById('go');
  btn.disabled = true;
  try {
    const r = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' },
      body: JSON.stringify({ email: form.email.value, password: form.password.value, otp: form.otp.value }),
    });
    const data = await r.json();
    if (!r.ok) {
      if (data.mfaRequired || data.mfaSetupRequired) {
        document.getElementById('otpField').hidden = false;
        form.otp.focus();
      }
      if (data.mfaSetupRequired) {
        const k = document.getElementById('setupKey');
        k.textContent = 'Add this key to your authenticator app, then enter the code: ' + data.mfaSecret;
        k.hidden = false;
      }
      throw new Error(data.error || 'sign-in failed');
    }
    const next = new URLSearchParams(location.search).get('next');
    const safe = next && /^\/(?![\/\\])[^\s\\\x00-\x1f]*$/.test(next) ? next : null;
    location.href = safe || (data.user.role === 'citizen' ? '/citizen/' : data.user.role === 'viewer' || data.user.role === 'field_officer' ? '/control-room/' : '/admin/');
  } catch (err) {
    msg.textContent = err.message;
    msg.hidden = false;
  } finally {
    btn.disabled = false;
  }
});
