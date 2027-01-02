// Single source of truth: normalize untrusted options once behind a scoped test seam.
const defaults = Object.freeze({
  opAccount: '',
  opBinary: 'op',
  maskEmails: false,
  maskIpAddresses: false,
  secretFileReadWarnings: true,
  ownerChannelRedaction: true,
  chatToolPrefix: '',
});

let configured = defaults;

function chatPrefix(value) {
  if (typeof value !== 'string') return '';
  return chatPrefixes(value).join(',');
}

const warned = new Set();
export function chatPrefixes(value = '') {
  const prefixes = value.split(',').map((part) => part.trim()).filter(Boolean);
  const valid = (prefix) => /^mcp__(?:(?!__)[\w-])+__$/.test(prefix);
  if (prefixes.some((prefix) => !valid(prefix)) && !warned.has(value)) {
    warned.add(value);
    console.warn('chatToolPrefix: expected comma-separated mcp__server__ prefixes (including the final __).');
  }
  return [...new Set(prefixes.filter(valid))];
}

export function configure(options = {}) {
  configured = Object.freeze({
    opAccount: typeof options.opAccount === 'string' ? options.opAccount.trim() : '',
    opBinary: typeof options.opBinary === 'string' && options.opBinary.trim() ? options.opBinary.trim() : 'op',
    maskEmails: options.maskEmails === true || options.maskEmails === 'true',
    maskIpAddresses: options.maskIpAddresses === true || options.maskIpAddresses === 'true',
    secretFileReadWarnings: options.secretFileReadWarnings !== false && options.secretFileReadWarnings !== 'false',
    ownerChannelRedaction: options.ownerChannelRedaction !== false && options.ownerChannelRedaction !== 'false',
    chatToolPrefix: chatPrefix(options.chatToolPrefix),
  });
  return configured;
}

export function config() { return configured; }
