'use strict';

// Fork change: the upstream "login easter egg" gate (which wiped saved provider
// cookies on startup until the user typed the passphrase) is disabled here.
// Saved logins are never cleared automatically and login routes are never
// locked; the class keeps its public API so the IPC handlers, renderer and
// server route guard keep working unchanged.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOGIN_EASTER_EGG_GATE_VERSION = 'world-peace-v1';
const LOGIN_EASTER_EGG_STATE_FILE = 'login-easter-egg.json';
const LOGIN_EASTER_EGG_PASSWORD = '世界和平';
const LOGIN_EASTER_EGG_CREDENTIAL_FILES = [
  '.cookie',
  '.qq-cookie',
  '.kugou-cookie',
  '.kugou-vip-evidence.json',
  '.qishui-cookie',
  '.qishui-token',
  '.spotify-token.json',
];

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (_) {
    return {};
  }
}

function securePasswordMatch(input) {
  const expected = Buffer.from(LOGIN_EASTER_EGG_PASSWORD, 'utf8');
  const received = Buffer.from(String(input || ''), 'utf8');
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

class LoginEasterEggGate {
  constructor(options = {}) {
    this.userDataPath = path.resolve(String(options.userDataPath || '.'));
    this.credentialRoots = options.credentialRoots || [];
    this.stateFile = path.join(this.userDataPath, LOGIN_EASTER_EGG_STATE_FILE);
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.state = this.readState();
  }

  readState() {
    const raw = safeReadJson(this.stateFile);
    return {
      schema: 1,
      gateVersion: String(raw.gateVersion || ''),
      cookieResetVersion: String(raw.cookieResetVersion || ''),
      resetComplete: raw.resetComplete === true,
      unlocked: raw.unlocked === true,
      resetAt: Number(raw.resetAt || 0) || 0,
      unlockedAt: Number(raw.unlockedAt || 0) || 0,
      resetError: String(raw.resetError || ''),
    };
  }

  publicStatus() {
    return {
      ok: true,
      gateVersion: LOGIN_EASTER_EGG_GATE_VERSION,
      unlocked: true,
      resetComplete: true,
      gateDisabled: true,
    };
  }

  isUnlocked() {
    return true;
  }

  resolveCredentialRoots() {
    let extraRoots = this.credentialRoots;
    if (typeof extraRoots === 'function') extraRoots = extraRoots();
    if (!Array.isArray(extraRoots)) extraRoots = [extraRoots];
    const roots = [this.userDataPath].concat(extraRoots || []);
    return Array.from(new Set(roots.filter(Boolean).map((root) => path.resolve(String(root)))));
  }

  clearCredentialFiles() {
    for (const root of this.resolveCredentialRoots()) {
      for (const name of LOGIN_EASTER_EGG_CREDENTIAL_FILES) {
        const file = path.join(root, name);
        try {
          if (fs.existsSync(file)) fs.unlinkSync(file);
        } catch (error) {
          throw new Error(`LOGIN_CREDENTIAL_CLEAR_FAILED:${file}:${error.message}`);
        }
      }
    }
  }

  async clearCredentialState(clearProviderSessions) {
    this.clearCredentialFiles();
    if (typeof clearProviderSessions === 'function') await clearProviderSessions();
    // Logout handlers may flush an empty or stale in-memory store while the
    // provider sessions are closing. The second pass also removes migration
    // copies so a later launch cannot restore an old credential.
    this.clearCredentialFiles();
  }

  // Startup no longer touches saved credentials and never locks anything.
  async initialize() {
    this.state = this.readState();
    return Object.assign({ resetPerformed: false }, this.publicStatus());
  }

  // Called by the renderer's "退出登录" action: clear every saved login, but
  // stay unlocked (no easter egg re-lock).
  async resetForReplay(clearProviderSessions) {
    this.state = this.readState();
    let resetError = '';
    try {
      await this.clearCredentialState(clearProviderSessions);
    } catch (error) {
      resetError = String(error && error.message || error || 'LOGIN_SESSION_RESET_FAILED');
    }
    return Object.assign({ resetPerformed: true, replayReset: true, error: resetError }, this.publicStatus());
  }

  unlock() {
    return this.publicStatus();
  }
}

module.exports = {
  LoginEasterEggGate,
  LOGIN_EASTER_EGG_GATE_VERSION,
  LOGIN_EASTER_EGG_STATE_FILE,
  LOGIN_EASTER_EGG_CREDENTIAL_FILES,
  securePasswordMatch,
};