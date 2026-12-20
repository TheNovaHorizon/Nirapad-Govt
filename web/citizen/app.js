import { $, esc, api, loadLang, applyI18n, t, fmtTime } from '/shared/api.js';
import { keepCurrent } from '/shared/update.js';
import { signInWithPasskey, signInWithPhonePasskey, addPasskey, passkeysSupported } from '/shared/passkeys.js';

async function loadSignInOptions() {
  const box = $('#social');
  let socialOn = false;
  try {
    const { providers } = await api('/social/providers');
    box.innerHTML = providers.filter((p) => p.available).map((p) => `<a class="btn ghost" href="/api/oauth/${encodeURIComponent(p.id)}/start">${esc(t('social.' + p.id, 'Continue with ' + p.label))}</a>`).join('');
    socialOn = Boolean(box.innerHTML);
    box.hidden = !socialOn;
  } catch { /* providers unavailable */ }
  let codesOn = false;
  try {
    const { available } = await api('/otp/status');
    codesOn = Boolean(available);
    show('#otp-form', codesOn);
  } catch { /* codes unavailable */ }
  if (socialOn || codesOn) show('#alt-signin', true);
  if (new URLSearchParams(location.search).get('oauth') === 'failed') say('#signin-msg', t('social.failed', 'That sign-in did not work. Try another way.'), true);
}

const langPref = (() => { try { return localStorage.getItem('nirapad-lang') || 'en'; } catch { return 'en'; } })();
let lang = langPref;

const show = (id, on) => { $(id).hidden = !on; };
const say = (id, text, isError = false) => { const el = $(id); el.textContent = text; el.hidden = !text; el.dataset.state = isError ? 'error' : 'ok'; };
const CATEGORY_KEYS = { drainage: 'cz.cat.drainage', embankment: 'cz.cat.embankment', shelter: 'cz.cat.shelter', warning_message: 'cz.cat.warning_message', data_gap: 'cz.cat.data_gap', other: 'cz.cat.other' };

async function boot() {
  await loadLang(lang);
  applyI18n();
  document.documentElement.lang = lang === 'hi' ? 'hi' : 'en';
  // Verification link from the email: ?verify=TOKEN
  const token = new URLSearchParams(location.search).get('verify');
  if (token) {
    history.replaceState(null, '', '/citizen/');
    try {
      await api('/citizen/verify', { method: 'POST', body: { token } });
      say('#verify-msg', t('cz.verified', 'Your account is verified. You can sign in now.'));
    } catch (err) {
      say('#verify-msg', err.message || t('cz.verify.bad', 'This link is invalid or has expired.'), true);
    }
    show('#verify-msg', true);
  }
  try {
    const me = await api('/me', { quiet: true });
    if (me.user.role === 'citizen') return enterHome(me.user);
  } catch { /* not signed in */ }
  show('#guest', true);
}

async function loadPasskeys() {
  try {
    const { passkeys } = await api('/me/passkeys');
    $('#pk-list').innerHTML = passkeys.length
      ? passkeys.map((p) => `<li class="small">${esc(p.name)} · <span class="hint">${esc(fmtTime(p.createdAt))}</span> <button class="btn small ghost" data-pk-remove="${esc(p.id)}" type="button">${esc(t('pk.remove', 'Remove'))}</button></li>`).join('')
      : `<li class="hint">${esc(t('pk.none', 'No passkeys yet.'))}</li>`;
    document.querySelectorAll('[data-pk-remove]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/me/passkeys/${encodeURIComponent(b.dataset.pkRemove)}/remove`, { method: 'POST' });
      loadPasskeys();
    }));
  } catch {
    $('#pk-list').innerHTML = '';
  }
}

function enterHome(user) {
  $('#who').textContent = user.name;
  show('#signout', true);
  show('#guest', false);
  show('#home', true);
  loadMine();
  loadPasskeys();
  show('#pk-add', passkeysSupported());
  show('#phone-link-form', passkeysSupported());
}

async function loadMine() {
  try {
    const { recommendations } = await api('/me/recommendations');
    $('#mine').innerHTML = recommendations.length
      ? recommendations.map((r) => `<li class="card small"><div><strong>${esc(t(CATEGORY_KEYS[r.category] || 'cz.cat.other', r.category))}</strong> · <span class="badge neutral">${esc(t('cz.status.' + r.status, r.status))}</span></div><div>${esc(r.text)}</div><div class="hint small">${esc(fmtTime(r.submittedAt))}${r.reviewNote ? ' · ' + esc(r.reviewNote) : ''}</div></li>`).join('')
      : `<li class="hint">${esc(t('cz.mine.none', 'Nothing sent yet.'))}</li>`;
  } catch {
    $('#mine').innerHTML = '';
  }
}

$('#signup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const r = await api('/citizen/signup', { method: 'POST', body: { name: f.get('name'), email: f.get('email'), password: f.get('password') } });
    say('#signup-msg', r.message);
    e.target.reset();
  } catch (err) {
    say('#signup-msg', err.message, true);
  }
});

$('#signin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const r = await api('/auth/login', { method: 'POST', body: { email: f.get('email'), password: f.get('password') } });
    if (r.user.role !== 'citizen') {
      try { await api('/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
      throw new Error(t('cz.signin.wrong', 'This is the citizen sign-in. Staff use the staff sign-in page.'));
    }
    enterHome(r.user);
  } catch (err) {
    say('#signin-msg', err.message || t('cz.signin.fail', 'Sign-in failed.'), true);
  }
});

if (passkeysSupported()) { show('#passkey-in', true); show('#phone-pk-form', true); show('#alt-signin', true); }
loadSignInOptions();
let otpPhone = '';
$('#passkey-in').addEventListener('click', async () => {
  try {
    const u = await signInWithPasskey();
    if (u.role !== 'citizen') {
      try { await api('/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
      throw new Error(t('cz.signin.wrong', 'This is the citizen sign-in. Staff use the staff sign-in page.'));
    }
    enterHome(u);
  } catch (err) {
    say('#signin-msg', err.message || t('pk.fail', 'Passkey sign-in failed.'), true);
  }
});
$('#otp-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    otpPhone = String(f.get('phone') || '').trim();
    const r = await api('/otp/request', { method: 'POST', body: { phone: otpPhone } });
    say('#otp-msg', r.message);
    show('#otp-code-wrap', true);
    show('#otp-verify', true);
  } catch (err) {
    say('#otp-msg', err.message, true);
  }
});
$('#otp-verify').addEventListener('click', async () => {
  try {
    const code = String($('[name=code]').value || '').trim();
    const r = await api('/otp/verify', { method: 'POST', body: { phone: otpPhone, code } });
    if (r.user.role !== 'citizen') throw new Error(t('cz.signin.wrong', 'This is the citizen sign-in.'));
    enterHome(r.user);
  } catch (err) {
    say('#otp-msg', err.message || t('pk.fail', 'Sign-in failed.'), true);
  }
});
$('#phone-pk-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const phone = String(new FormData(e.target).get('phone') || '').trim();
    enterHome(await signInWithPhonePasskey(phone));
  } catch (err) {
    say('#phone-pk-msg', err.name === 'NotAllowedError' ? t('pk.cancel', 'Cancelled.') : (err.message || t('pk.fail', 'Passkey sign-in failed.')), true);
  }
});
$('#phone-link-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const phone = String(new FormData(e.target).get('phone') || '').trim();
    await api('/me/phone', { method: 'POST', body: { phone } });
    say('#phone-link-msg', t('phone.linked', 'Your number is linked. You can now sign in with it and a passkey.'));
  } catch (err) {
    say('#phone-link-msg', err.message || t('pk.fail', 'Could not link the number.'), true);
  }
});
$('#phone-unlink').addEventListener('click', async () => {
  try {
    await api('/me/phone/remove', { method: 'POST' });
    say('#phone-link-msg', t('phone.unlinked', 'The linked number was removed.'));
  } catch (err) {
    say('#phone-link-msg', err.message, true);
  }
});
$('#pk-add').addEventListener('click', async () => {
  try {
    await addPasskey('This device');
    say('#pk-msg', t('pk.added', 'Passkey added to this account.'));
    loadPasskeys();
  } catch (err) {
    say('#pk-msg', err.name === 'NotAllowedError' ? t('pk.cancel', 'Cancelled.') : (err.message || t('pk.fail', 'Passkey sign-in failed.')), true);
  }
});

$('#use-loc').addEventListener('click', () => {
  if (!navigator.geolocation) return say('#loc-msg', t('cz.loc.none', 'Location is not available on this device.'), true);
  $('#loc-msg').textContent = t('cz.loc.wait', 'Getting location…');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      $('[name=lat]').value = pos.coords.latitude.toFixed(5);
      $('[name=lon]').value = pos.coords.longitude.toFixed(5);
      say('#loc-msg', t('cz.loc.ok', 'Location added to your report.'));
    },
    () => say('#loc-msg', t('cz.loc.denied', 'Location was not shared. You can still send the report.'), true),
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
  );
});

$('#report-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const body = { category: f.get('category'), text: f.get('text'), placeText: f.get('placeText'), language: lang };
  if (f.get('lat') && f.get('lon')) { body.lat = f.get('lat'); body.lon = f.get('lon'); }
  try {
    await api('/recommendations', { method: 'POST', body });
    say('#report-msg', t('cz.report.sent', 'Thank you. Your recommendation has been saved for review.'));
    e.target.reset();
    loadMine();
  } catch (err) {
    say('#report-msg', err.message, true);
  }
});

$('#signout').addEventListener('click', async () => {
  try { await api('/auth/logout', { method: 'POST' }); } catch { /* already signed out */ }
  location.reload();
});

$('#lang').addEventListener('click', () => {
  lang = lang === 'hi' ? 'en' : 'hi';
  try { localStorage.setItem('nirapad-lang', lang); } catch { /* private window */ }
  location.reload();
});

keepCurrent('/citizen/sw.js');
boot();
