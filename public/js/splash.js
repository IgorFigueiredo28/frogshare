// The splash: what the app is doing before it opens (src/main.js, updateBeforeOpening)
const statusText = document.getElementById('status');
const detail = document.getElementById('detail');
const bar = document.getElementById('bar');
const skip = document.getElementById('skip');
const mb = (bytes) => Math.max(0, Math.round(bytes / 1048576));
let shownSeq = 0;

function render(state) {
  // The newest wins: the first question and the messages can arrive in either order
  if (!state || (state.seq || 0) < shownSeq) return;
  shownSeq = state.seq || 0;
  document.body.dataset.step = state.step;
  const downloading = state.step === 'downloading';
  statusText.textContent = {
    checking: 'Procurando atualizações',
    downloading: `Baixando a versão ${state.version}`,
    installing: `Instalando a versão ${state.version}`
  }[state.step] || 'Abrindo o FrogShare';
  bar.hidden = !downloading;
  if (downloading && state.total) bar.value = Math.min(100, Math.round((state.received / state.total) * 100));
  detail.textContent = downloading && state.total ? `${mb(state.received)} de ${mb(state.total)} MB`
    : state.step === 'installing' ? 'O FrogShare fecha e abre de novo sozinho.' : '';
  skip.hidden = !(downloading && state.canSkip);
}

skip.addEventListener('click', () => {
  skip.disabled = true;
  window.splash.skip();
});
window.splash.onStatus(render);
window.splash.current().then(render);
