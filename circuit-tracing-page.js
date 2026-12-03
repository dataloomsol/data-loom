import {getWallets} from '@wallet-standard/app';
import bs58 from 'bs58';
import {initPrivateCircuitTracing} from './private-circuit-tracing.js';

const select = document.querySelector('#trace-wallet');
const login = document.querySelector('#trace-login');
const logout = document.querySelector('#trace-logout');
const status = document.querySelector('#trace-account-status');
const registry = getWallets();
let identity;
let wallets = [];

function renderWallets() {
  wallets = registry.get().filter(wallet => wallet.chains.includes('solana:mainnet') &&
    wallet.features['standard:connect'] && wallet.features['solana:signMessage']);
  select.replaceChildren(...wallets.map((wallet, index) => new Option(wallet.name, String(index))));
  login.disabled = wallets.length === 0;
}
function renderIdentity() {
  login.hidden = select.hidden = Boolean(identity);
  logout.hidden = !identity;
  status.textContent = identity ? 'Signed in as ' + identity : 'Sign in using a Solana Wallet Standard wallet.';
  document.dispatchEvent(new Event('loom-identity-change'));
}
async function api(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
  });
  const value = await response.json();
  if (!response.ok) {
    if (response.status === 401) {
      identity = undefined;
      renderIdentity();
    }
    throw Error(value.error || 'Request failed.');
  }
  return value;
}
function requireIdentity() {
  if (!identity) throw Error('Sign in with your wallet first.');
}
login.addEventListener('click', async () => {
  const wallet = wallets[Number(select.value)];
  if (!wallet) return;
  login.disabled = true;
  try {
    const {accounts} = await wallet.features['standard:connect'].connect();
    const account = accounts.find(item => item.chains.includes('solana:mainnet'));
    if (!account) throw Error('Choose a Solana mainnet account.');
    const {id, message} = await api('/api/auth/challenge', {wallet: account.address});
    const [signed] = await wallet.features['solana:signMessage'].signMessage({account, message: new TextEncoder().encode(message)});
    identity = (await api('/api/auth/verify', {id, signature: bs58.encode(signed.signature)})).wallet;
    renderIdentity();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    login.disabled = false;
  }
});
logout.addEventListener('click', async () => {
  try {
    await api('/api/logout', {});
    identity = undefined;
    renderIdentity();
  } catch (error) {
    status.textContent = error.message;
  }
});
initPrivateCircuitTracing({api, requireIdentity, identity: () => identity});
registry.on('register', renderWallets);
registry.on('unregister', renderWallets);
renderWallets();
try {
  identity = (await api('/api/me')).wallet;
} catch {
  identity = undefined;
}
renderIdentity();
