// Passkey client for NIRAPAD. Uses the browser's WebAuthn API directly; no third-party code.
import { api } from '/shared/api.js';

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export const passkeysSupported = () => !!(window.PublicKeyCredential && navigator.credentials);

/** Signs in with a passkey already on this device. Resolves to the signed-in user. */
export async function signInWithPasskey() {
  const { key, options } = await api('/passkeys/login/options', { method: 'POST' });
  const cred = await navigator.credentials.get({
    publicKey: { challenge: fromB64u(options.challenge), rpId: options.rpId, userVerification: 'required', timeout: options.timeout ?? 60000 },
  });
  const response = {
    id: cred.id,
    rawId: b64u(cred.rawId),
    type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
    response: {
      authenticatorData: b64u(cred.response.authenticatorData),
      clientDataJSON: b64u(cred.response.clientDataJSON),
      signature: b64u(cred.response.signature),
      userHandle: cred.response.userHandle ? b64u(cred.response.userHandle) : undefined,
    },
  };
  const out = await api('/passkeys/login/verify', { method: 'POST', body: { key, response } });
  return out.user;
}

/** Adds a passkey for the signed-in user on this device. */
export async function addPasskey(name) {
  const { key, options } = await api('/passkeys/register/options', { method: 'POST' });
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: fromB64u(options.challenge),
      rp: options.rp,
      user: { id: fromB64u(options.user.id), name: options.user.name, displayName: options.user.displayName },
      pubKeyCredParams: options.pubKeyCredParams,
      timeout: options.timeout ?? 60000,
      excludeCredentials: (options.excludeCredentials || []).map((c) => ({ type: c.type, id: fromB64u(c.id), transports: c.transports })),
      authenticatorSelection: options.authenticatorSelection,
      attestation: 'none',
    },
  });
  const response = {
    id: cred.id,
    rawId: b64u(cred.rawId),
    type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
    response: {
      attestationObject: b64u(cred.response.attestationObject),
      clientDataJSON: b64u(cred.response.clientDataJSON),
      transports: cred.response.getTransports?.() ?? [],
    },
  };
  return api('/passkeys/register/verify', { method: 'POST', body: { key, response, name } });
}

/** Signs in with a mobile number and the passkey on that number's account. No SMS is sent. */
export async function signInWithPhonePasskey(phone) {
  const { key, options } = await api('/passkeys/phone-login/options', { method: 'POST', body: { phone } });
  const cred = await navigator.credentials.get({
    publicKey: { challenge: fromB64u(options.challenge), rpId: options.rpId, userVerification: 'required', timeout: options.timeout ?? 60000,
      allowCredentials: (options.allowCredentials || []).map((c) => ({ type: 'public-key', id: fromB64u(c.id) })) },
  });
  const response = {
    id: cred.id,
    rawId: b64u(cred.rawId),
    type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
    response: {
      authenticatorData: b64u(cred.response.authenticatorData),
      clientDataJSON: b64u(cred.response.clientDataJSON),
      signature: b64u(cred.response.signature),
      userHandle: cred.response.userHandle ? b64u(cred.response.userHandle) : undefined,
    },
  };
  const out = await api('/passkeys/phone-login/verify', { method: 'POST', body: { key, response } });
  return out.user;
}

/** Asks the browser for a passkey assertion for the given server options and returns it in the server's format. */
async function getAssertion(options) {
  const cred = await navigator.credentials.get({
    publicKey: { challenge: fromB64u(options.challenge), rpId: options.rpId, userVerification: 'required', timeout: options.timeout ?? 60000,
      allowCredentials: (options.allowCredentials || []).map((c) => ({ type: 'public-key', id: fromB64u(c.id) })) },
  });
  return {
    id: cred.id, rawId: b64u(cred.rawId), type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
    response: {
      authenticatorData: b64u(cred.response.authenticatorData),
      clientDataJSON: b64u(cred.response.clientDataJSON),
      signature: b64u(cred.response.signature),
      userHandle: cred.response.userHandle ? b64u(cred.response.userHandle) : undefined,
    },
  };
}

/** Confirms one protected action with a passkey on this account. The server accepts it for five minutes, once. */
export async function confirmWithPasskey(action) {
  const { key, options } = await api('/passkeys/stepup/options', { method: 'POST', body: { action } });
  const response = await getAssertion(options);
  await api('/passkeys/stepup/verify', { method: 'POST', body: { key, action, response } });
}

/** Runs a protected action. If the server asks for a passkey confirmation, asks for it and retries once. */
export async function withPasskeyConfirmation(action, run) {
  try {
    return await run();
  } catch (err) {
    if (err.status !== 403 || !/passkey confirmation required/.test(err.message)) throw err;
    await confirmWithPasskey(action);
    return run();
  }
}
