export function stripAnsiAndControl(value) {
  const input = String(value);
  let output = '';
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    const next = input.charCodeAt(index + 1);
    const csi = code === 155 || (code === 27 && next === 91);
    const stringSequence = [144, 157, 158, 159].includes(code) || (code === 27 && [80, 93, 94, 95].includes(next));
    if (csi) {
      index += 1;
      if (code === 27) index += 1;
      while (index < input.length && (input.charCodeAt(index) < 64 || input.charCodeAt(index) > 126)) index += 1;
      continue;
    }
    if (stringSequence) {
      index += 1;
      if (code === 27) index += 1;
      while (index < input.length) {
        if (input.charCodeAt(index) === 7) break;
        if (input.charCodeAt(index) === 27 && input.charCodeAt(index + 1) === 92) { index += 1; break; }
        index += 1;
      }
      continue;
    }
    if (code === 27) {
      if (next >= 64 && next <= 95) index += 1;
      continue;
    }
    if (code <= 31 || (code >= 127 && code <= 159)) output += ' ';
    else output += input[index];
  }
  return output;
}

// Takes the argv array so argument boundaries survive (a quoted password keeps its spaces).
// Self-contained: the collector embeds this function through toString().
export function redactCommand(value) {
  const secret = /(?:^|[-_.])(?:token|password|passwd|pwd|secret|authorization|auth|cookie|credentials?|api[-_]?key|apikey|access[-_]?key|private[-_]?key)$/i;
  const hidden = '<redacted>';
  const redactUrl = text => text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, raw => {
    let url;
    try { url = new URL(raw); } catch { return '<redacted URL>'; }
    const auth = url.username || url.password ? hidden + '@' : '';
    const query = url.search ? '?' + url.search.slice(1).split('&').map(pair => {
      const name = pair.split('=')[0];
      return secret.test(decodeURIComponent(name)) ? name + '=' + hidden : pair;
    }).join('&') : '';
    return url.protocol + '//' + auth + url.host + url.pathname + query + url.hash;
  });
  const tokens = Array.isArray(value) ? value.map(item => stripAnsiAndControl(String(item))) : stripAnsiAndControl(String(value)).split(' ');
  let hideNext = false;
  return tokens.map(token => {
    if (hideNext) { hideNext = false; return hidden; }
    const header = token.match(/^\s*((?:proxy-)?authorization|cookie|x-api-key)\s*:/i);
    if (header) { hideNext = !token.slice(header[0].length).trim(); return header[1] + ': ' + hidden; }
    const flag = token.match(/^-{1,2}([A-Za-z][\w.-]*)$/);
    if ((flag && secret.test(flag[1])) || /^(?:bearer|basic)$/i.test(token)) { hideNext = true; return token; }
    const pair = token.match(/^(-{0,2}[A-Za-z][\w.-]*)=/);
    if (pair && secret.test(pair[1].replace(/^-+/, ''))) return pair[0] + hidden;
    return redactUrl(token);
  }).join(' ');
}
