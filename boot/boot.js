const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
retry.onclick = () => location.reload();
function unavailable() {
  status.textContent = '暂时无法连接 GPT 降智自动停用服务。';
  retry.hidden = false;
}
const timer = setTimeout(unavailable, 6000);
async function connect() {
  const theme = await window.magpie?.ready;
  const service = window.magpie?.service;
  let target;
  if (typeof service === 'string' && /^https?:\/\//.test(service)) {
    target = service;
  } else {
    const saved = await window.magpie?.options?.get?.();
    const customPort = Number(saved?.port);
    const port = Number.isInteger(customPort) && customPort >= 1024 && customPort <= 65535 ? customPort : 45677;
    status.textContent = '正在连接本机 GPT 降智自动停用服务…';
    target = `http://127.0.0.1:${port}/`;
  }
  if (theme) {
    const url = new URL(target);
    url.hash = 'theme=' + encodeURIComponent(JSON.stringify(theme));
    target = url.href;
  }
  // Magpie's sandbox lets this document navigate its own frame without opening network access.
  location.replace(target);
}
connect().catch(() => { clearTimeout(timer); unavailable(); });
