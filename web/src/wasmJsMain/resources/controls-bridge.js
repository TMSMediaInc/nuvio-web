// Desktop's controls talk to the app through its embedded browser; here the app is the parent page.
{
  const bridge = { postMessage: ({ type, value }) => window.frameElement.nuvioMessage(type, value) };
  window.chrome = Object.assign({}, window.chrome, { webview: bridge });
}
