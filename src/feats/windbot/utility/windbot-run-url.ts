export function windbotRunUrl(endpoint: string, host: string, port: string) {
  const url = new URL(endpoint);
  url.pathname = url.pathname.replace(/\/?$/, '/runbot');
  url.searchParams.set('host', host);

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(host);
  if (url.protocol === 'ws:' || url.protocol === 'wss:') {
    if (!hasScheme) url.searchParams.set('port', port);
    return url;
  }

  // HTTP /runbot requires a port even when the callback is a full URL.
  if (hasScheme) {
    const callback = new URL(host);
    port =
      callback.port ||
      ({ 'ws:': '80', 'wss:': '443' }[callback.protocol] ?? port);
  }
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw new Error('Invalid WindBot callback port');
  url.searchParams.set('port', port);
  return url;
}
