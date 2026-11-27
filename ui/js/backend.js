// Thin wrapper over the Rust commands in src-tauri/src/main.rs.

const core = window.__TAURI__?.core;

export const available = Boolean(core);

export function invoke(command, args) {
  if (!core) return Promise.reject(new Error('Tauri アプリとして起動してください'));
  return core.invoke(command, args);
}

// Files of the open folder are served by the `canvas` protocol.
// Windows/Android expose custom schemes as http://<scheme>.localhost/.
export const PROTOCOL = location.protocol === 'tauri:' ? 'canvas://localhost/' : 'http://canvas.localhost/';

export const CONFLICT = 'CONFLICT';
