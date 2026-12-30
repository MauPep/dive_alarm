/**
 * messages.js - In-app notices and confirmations, instead of the browser's own dialogs
 */

const SHOW_MS = { ok: 4000, warn: 6000, error: 0 }; // 0: stays until closed

function show(kind, text) {
  const list = document.getElementById('notices');
  const item = document.createElement('div');
  item.className = `notice notice-${kind}`;

  const label = document.createElement('span');
  label.textContent = text;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'notice-close';
  close.setAttribute('aria-label', 'Close message');
  close.textContent = '\u00d7';
  close.addEventListener('click', () => item.remove());

  item.append(label, close);
  list.append(item);
  if (SHOW_MS[kind]) setTimeout(() => item.remove(), SHOW_MS[kind]);
}

export const notify = {
  ok: (text) => show('ok', text),
  warn: (text) => show('warn', text),
  error: (text) => show('error', text)
};

// Resolves to true only if the action button is pressed; Escape and Cancel give false.
export function askConfirm(text, actionLabel, isDanger = false) {
  const dialog = document.getElementById('confirmDialog');
  const action = document.getElementById('confirmAction');
  document.getElementById('confirmText').textContent = text;
  action.textContent = actionLabel;
  action.className = `btn btn-sm ${isDanger ? 'btn-danger' : 'btn-primary'}`;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true });
  });
}
