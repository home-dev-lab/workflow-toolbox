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
  return /^mcp__[\w-]+__$/.test(value.trim()) ? value.trim() : '';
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
