const $ = (selector) => document.querySelector(selector);
const defaultApiBaseUrl = 'https://api.kingdomsofveloria.com';
let settings = { apiBaseUrl: '', skyrimExecutable: '' };
let authenticated = false;
let account = null;

function setMessage(text, success = false) {
  $('#message').textContent = text;
  $('#message').classList.toggle('success', success);
}

function renderAuth() {
  $('#signedOut').hidden = authenticated;
  $('#signedIn').hidden = !authenticated;
  $('#welcome').textContent = `Welcome${account?.username ? `, ${account.username}` : ''}`;
  $('#playButton').disabled = !(authenticated && settings.skyrimExecutable);
  $('#playHint').textContent = !authenticated
    ? 'Sign in and choose Skyrim to play.'
    : settings.skyrimExecutable ? 'Ready to enter Veloria.' : 'Choose your Skyrim executable to continue.';
}

async function request(path, options = {}) {
  if (!settings.apiBaseUrl) {
    settings.apiBaseUrl = defaultApiBaseUrl;
    settings = await window.veloria.saveSettings(settings);
  }
  if (!/^https:\/\//i.test(settings.apiBaseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(settings.apiBaseUrl)) {
    throw new Error('Use HTTPS for remote APIs. HTTP is only allowed for local development.');
  }
  const authorization = options.headers?.Authorization || '';
  const result = await window.veloria.requestApi({
    baseUrl: settings.apiBaseUrl,
    path,
    method: options.method || 'GET',
    body: options.body ? JSON.parse(options.body) : undefined,
    token: authorization.startsWith('Bearer ') ? authorization.slice(7) : undefined
  });
  if (!result.ok) throw new Error(result.body.message || 'The request could not be completed.');
  return result.body;
}

async function restoreSession() {
  const token = await window.veloria.getSession();
  if (!token || !settings.apiBaseUrl) return;
  try {
    const body = await request('/auth/me', { headers: { Authorization: `Bearer ${token}` } });
    account = body.account;
    authenticated = true;
    setMessage('Session restored.', true);
  } catch {
    await window.veloria.clearSession();
  }
}

$('#loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  setMessage('Signing in…');
  try {
    const body = await request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identity: $('#identity').value, password: $('#password').value })
    });
    if (!body.accessToken || !body.account) throw new Error('The server returned an invalid login response.');
    await window.veloria.saveSession(body.accessToken, $('#remember').checked);
    account = body.account;
    authenticated = true;
    $('#password').value = '';
    setMessage('Signed in successfully.', true);
    renderAuth();
  } catch (error) { setMessage(error.message); }
});

$('#logoutButton').addEventListener('click', async () => {
  await window.veloria.clearSession();
  authenticated = false;
  account = null;
  setMessage('Signed out.', true);
  renderAuth();
});

$('#registerButton').addEventListener('click', () => {
  $('#registerMessage').textContent = '';
  $('#registerDialog').showModal();
});

$('#cancelRegister').addEventListener('click', () => {
  $('#registerForm').reset();
  $('#registerMessage').textContent = '';
  $('#registerDialog').close();
});

$('#registerForm').addEventListener('submit', async (event) => {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  $('#registerMessage').textContent = 'Creating account…';
  try {
    await request('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        username: $('#registerUsername').value,
        email: $('#registerEmail').value,
        password: $('#registerPassword').value
      })
    });
    $('#identity').value = $('#registerUsername').value;
    $('#registerForm').reset();
    $('#registerDialog').close();
    setMessage('Account created. You can sign in now.', true);
  } catch (error) {
    $('#registerMessage').textContent = /fetch failed|remote method/i.test(error.message)
      ? 'The account server could not be reached. Please try again in a moment.'
      : error.message;
  }
});

$('#browseButton').addEventListener('click', async () => {
  const selected = await window.veloria.pickSkyrim();
  if (!selected) return;
  settings.skyrimExecutable = selected;
  settings = await window.veloria.saveSettings(settings);
  $('#skyrimPath').value = selected;
  renderAuth();
});

$('#playButton').addEventListener('click', async () => {
  try {
    await window.veloria.launchSkyrim();
    setMessage('Skyrim launched.', true);
  } catch (error) { setMessage(error.message); }
});

$('#settingsButton').addEventListener('click', () => {
  $('#apiBaseUrl').value = settings.apiBaseUrl;
  $('#settingsDialog').showModal();
});

$('#cancelSettings').addEventListener('click', () => {
  $('#settingsDialog').close();
});

$('#settingsForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  settings.apiBaseUrl = $('#apiBaseUrl').value.trim();
  settings = await window.veloria.saveSettings(settings);
  $('#settingsDialog').close();
  setMessage('Settings saved.', true);
});

async function refreshServerStatus() {
  try {
    const status = await request('/server/status');
    $('#statusDot').classList.toggle('online', Boolean(status.online));
    $('#serverStatus').textContent = status.online ? 'Server online' : 'Server preparing';
    $('#playerCount').textContent = `${Number(status.players) || 0} players`;
  } catch {
    $('#statusDot').classList.remove('online');
    $('#serverStatus').textContent = 'Status unavailable';
    $('#playerCount').textContent = '— players';
  }
}

(async function initialize() {
  settings = await window.veloria.getSettings();
  if (!settings.apiBaseUrl) {
    settings.apiBaseUrl = defaultApiBaseUrl;
    settings = await window.veloria.saveSettings(settings);
  }
  $('#skyrimPath').value = settings.skyrimExecutable;
  await refreshServerStatus();
  await restoreSession();
  renderAuth();
})();
