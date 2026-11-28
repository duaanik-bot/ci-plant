// General Accounting's keyboard vocabulary, the pure half: how a key press is named, so that a binding written as
// 'Ctrl+F8' or 'Alt+C' matches the event a browser hands over. PURE: no React, no DOM beyond reading the event object
// passed in, so a server test can import it by relative path. hotkeys.js (the React hook) is the other half.
//
// A key's name is its modifiers in a fixed order — Ctrl, Alt, Shift — then the key: 'Ctrl+Alt+W', 'Alt+F6', 'F8', 'Esc',
// 'Enter', 'Space', 'PageUp', 'Up', 'Plus', 'Minus', a letter in capitals ('C'), a digit ('2'). Meta (Cmd on a Mac) is
// named 'Meta' and placed first; Tally's keys never use it, and on a Mac Ctrl+letter is free because the system key is Cmd.

const NAMED = {
  Escape: 'Esc', Esc: 'Esc', Enter: 'Enter', ' ': 'Space', Spacebar: 'Space', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Up: 'Up', Down: 'Down', Left: 'Left', Right: 'Right',
  PageUp: 'PageUp', PageDown: 'PageDown', Home: 'Home', End: 'End', Insert: 'Insert', '+': 'Plus', '-': 'Minus', '=': 'Plus', '?': '?',
};
const ORDER = ['Meta', 'Ctrl', 'Alt', 'Shift'];
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// The key part of an event. Alt on a Mac turns letters into symbols (Option+C is 'ç'), and Shift turns digits into
// punctuation, so letters and digits are read from `code` ('KeyC', 'Digit2') whenever it is there; everything else
// from `key`.
function gaBaseKey(e) {
  const code = typeof e.code === 'string' ? e.code : '';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
  if (code === 'NumpadAdd') return 'Plus';
  if (code === 'NumpadSubtract') return 'Minus';
  if (code === 'NumpadEnter') return 'Enter';
  const key = typeof e.key === 'string' ? e.key : '';
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return key;
  if (has(NAMED, key)) return NAMED[key];
  if (key.length === 1) return key.toUpperCase();
  return key;
}

// The full name of a KeyboardEvent, e.g. 'Ctrl+F8'. Shift is left out for 'Plus' and '?', which need it on most layouts.
export function gaKeyOf(e) {
  if (!e) return '';
  const base = gaBaseKey(e);
  if (!base || base === 'Control' || base === 'Alt' || base === 'Shift' || base === 'Meta' || base === 'AltGraph') return '';
  const mods = [];
  if (e.metaKey) mods.push('Meta');
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey && base !== 'Plus' && base !== '?') mods.push('Shift');
  return [...mods, base].join('+');
}

// A binding as written ('ctrl + f8', 'Alt+c', 'Escape') in the one spelling gaKeyOf produces ('Ctrl+F8', 'Alt+C', 'Esc').
export function gaNormKey(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const parts = text.split('+').map(p => p.trim()).filter(Boolean);
  if (text.trim().endsWith('++')) parts.push('Plus');
  const mods = new Set();
  let base = '';
  for (const raw of parts) {
    const p = raw.toLowerCase();
    if (p === 'ctrl' || p === 'control') mods.add('Ctrl');
    else if (p === 'alt' || p === 'option') mods.add('Alt');
    else if (p === 'shift') mods.add('Shift');
    else if (p === 'meta' || p === 'cmd' || p === 'command') mods.add('Meta');
    else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(p)) base = p.toUpperCase();
    else if (p === 'esc' || p === 'escape') base = 'Esc';
    else if (p === 'space' || p === 'spacebar') base = 'Space';
    else if (p === 'enter' || p === 'return') base = 'Enter';
    else if (p === 'pgup' || p === 'pageup') base = 'PageUp';
    else if (p === 'pgdn' || p === 'pagedown') base = 'PageDown';
    else if (p === 'up' || p === 'down' || p === 'left' || p === 'right' || p === 'home' || p === 'end' || p === 'tab' ||
      p === 'backspace' || p === 'delete' || p === 'insert' || p === 'plus' || p === 'minus') base = p[0].toUpperCase() + p.slice(1);
    else if (raw.length === 1) base = raw === '?' ? '?' : raw.toUpperCase();
    else base = raw;
  }
  return [...ORDER.filter(m => mods.has(m)), base].filter(Boolean).join('+');
}

// Whether a key press is plain typing: a printable character with no Ctrl, Alt or Meta. Plain typing inside a text field
// belongs to the field; function keys, Esc, Enter and anything with Ctrl or Alt belong to the hotkey layer.
const TYPING_KEYS = ['Space', 'Plus', 'Minus', 'Backspace', 'Delete', 'Left', 'Right', 'Home', 'End', 'Up', 'Down', '?'];
export function gaIsTyping(name) {
  if (!name) return true;
  const parts = name.split('+');
  const base = parts.pop();
  if (parts.some(m => m === 'Ctrl' || m === 'Alt' || m === 'Meta')) return false;
  return base.length === 1 || TYPING_KEYS.includes(base);
}

// Keys a web page in Chrome on Windows cannot keep from the browser (or should not try to). A binding on one of these is a
// mistake that only shows on the office PC; keys.js gives each its documented alternative instead. Ctrl+F4 closes the tab in
// Chrome on Windows exactly as Ctrl+W does (it is Tally's Payroll key: keys.js moves payroll to Shift+F4), and Ctrl+Shift+Q is
// Chrome's own Exit there.
export const GA_BROWSER_RESERVED = Object.freeze(['Ctrl+N', 'Ctrl+W', 'Ctrl+T', 'Ctrl+F4', 'Ctrl+Shift+N', 'Ctrl+Shift+T', 'Ctrl+Shift+W',
  'Ctrl+Shift+Q', 'Ctrl+Q', 'Alt+F4', 'F11', 'F12', 'Ctrl+Shift+I', 'Ctrl+Shift+J', 'Ctrl+Tab', 'Ctrl+Shift+Tab']);

// How a key is shown on screen and in the shortcut sheet.
export function gaKeyLabel(name) {
  return gaNormKey(name).replace(/\+/g, ' + ');
}
