/* Local-only IndexedDB + Web Crypto layer.
 * Zero network calls, zero third-party dependencies.
 */

const DB_NAME = 'InboxTodoDB';
const DB_VERSION = 1;
const STORE_TASKS = 'tasks';
const STORE_SETTINGS = 'settings';

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_TASKS)) {
        const taskStore = db.createObjectStore(STORE_TASKS, { keyPath: 'id' });
        taskStore.createIndex('bucket', 'bucket', { unique: false });
        taskStore.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(storeName, mode, callback) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;
    try {
      result = callback(store);
    } catch (err) {
      db.close();
      reject(err);
      return;
    }
    tx.oncomplete = () => {
      db.close();
      resolve(result && typeof result.result !== 'undefined' ? result.result : result);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error || new Error('Transaction aborted'));
    };
  });
}

const TodoDB = {
  async getAllTasks() {
    const tasks = await withStore(STORE_TASKS, 'readonly', (store) => store.getAll());
    return Array.isArray(tasks) ? tasks : [];
  },

  async saveTask(task) {
    await withStore(STORE_TASKS, 'readwrite', (store) => store.put(task));
    return task;
  },

  async deleteTask(id) {
    await withStore(STORE_TASKS, 'readwrite', (store) => store.delete(id));
  },

  async clearAllTasks() {
    await withStore(STORE_TASKS, 'readwrite', (store) => store.clear());
  },

  async getSetting(key, fallback = null) {
    const record = await withStore(STORE_SETTINGS, 'readonly', (store) => store.get(key));
    return record ? record.value : fallback;
  },

  async setSetting(key, value) {
    await withStore(STORE_SETTINGS, 'readwrite', (store) => store.put({ key, value }));
  },

  async deleteSetting(key) {
    await withStore(STORE_SETTINGS, 'readwrite', (store) => store.delete(key));
  },

  async estimateStorage() {
    if (navigator.storage && navigator.storage.estimate) {
      const { usage = 0, quota = 0 } = await navigator.storage.estimate();
      return { usage, quota };
    }
    return { usage: 0, quota: 0 };
  },

  async requestPersistentStorage() {
    if (navigator.storage && navigator.storage.persist) {
      try {
        return await navigator.storage.persist();
      } catch {
        return false;
      }
    }
    return false;
  },

  // --- Crypto helpers (Web Crypto API) ---
  bytesToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, slice);
    }
    return btoa(binary);
  },

  base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  },

  async blobToBase64(blob) {
    const buffer = await blob.arrayBuffer();
    return this.bytesToBase64(new Uint8Array(buffer));
  },

  base64ToBlob(base64, mimeType = 'audio/webm') {
    const bytes = this.base64ToBytes(base64);
    return new Blob([bytes], { type: mimeType });
  },

  async hashPin(pin, saltBase64) {
    const enc = new TextEncoder();
    const salt = saltBase64 ? this.base64ToBytes(saltBase64) : crypto.getRandomValues(new Uint8Array(16));
    const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
      keyMaterial,
      256
    );
    return {
      hash: this.bytesToBase64(new Uint8Array(bits)),
      salt: this.bytesToBase64(salt)
    };
  },

  async encryptPayload(plainText, passphrase) {
    const enc = new TextEncoder();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 200000, hash: 'SHA-256' },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plainText));
    return JSON.stringify({
      format: 'inbox-todo-encrypted-v1',
      kdf: 'PBKDF2-SHA256-200k',
      cipher: 'AES-256-GCM',
      salt: this.bytesToBase64(salt),
      iv: this.bytesToBase64(iv),
      data: this.bytesToBase64(new Uint8Array(cipherBuf))
    });
  },

  async decryptPayload(encryptedJson, passphrase) {
    const pkg = JSON.parse(encryptedJson);
    if (pkg.format !== 'inbox-todo-encrypted-v1') {
      throw new Error('Невідомий формат зашифрованого файлу.');
    }
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const salt = this.base64ToBytes(pkg.salt);
    const iv = this.base64ToBytes(pkg.iv);
    const data = this.base64ToBytes(pkg.data);
    const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 200000, hash: 'SHA-256' },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
    return dec.decode(plainBuf);
  }
};

window.TodoDB = TodoDB;
