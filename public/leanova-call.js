/* Leanova call button — "Powered by Leanova"
   Usage on any website:
   <script src="https://YOUR-LEANOVA-HOST/leanova-call.js" data-agent="AGENT_ID" data-name="Ava" async></script>
   Or from code: LeanovaCall.mount({ agentId, name, inline: element }) */
(function () {
  if (window.LeanovaCall) return;
  const SDK = 'https://cdn.jsdelivr.net/npm/@elevenlabs/client/+esm';
  const css = `
  .lnc{font-family:'Plus Jakarta Sans',system-ui,sans-serif;color:#0E1726;z-index:2147483000}
  .lnc.float{position:fixed;right:22px;bottom:22px}
  .lnc-card{background:#fff;border:1px solid #E2E8F0;border-radius:20px;box-shadow:0 18px 50px rgba(14,23,38,.18);padding:16px;width:300px}
  .lnc.inline .lnc-card{width:100%;max-width:380px;margin:0 auto;box-shadow:0 10px 30px rgba(14,23,38,.12)}
  .lnc-head{display:flex;align-items:center;gap:12px}
  .lnc-orb{width:46px;height:46px;border-radius:50%;flex:none;background:radial-gradient(circle at 35% 30%,#5EEAD4,#0F9D8A 55%,#0E1726);transition:transform .15s}
  .lnc.live .lnc-orb{box-shadow:0 0 0 6px #E6F6F3}
  .lnc.speaking .lnc-orb{animation:lncp 1s ease-in-out infinite}
  @keyframes lncp{50%{transform:scale(1.12);box-shadow:0 0 0 10px #E6F6F3}}
  .lnc-t{text-align:left}.lnc-t b{display:block;font-size:15px}.lnc-t span{font-size:13px;color:#64748B}
  .lnc-btn{margin-top:14px;width:100%;border:0;border-radius:99px;padding:12px;font:inherit;font-weight:700;font-size:15px;cursor:pointer;background:#0E1726;color:#fff;display:flex;gap:8px;justify-content:center;align-items:center}
  .lnc-btn:hover{background:#1e293b}.lnc.live .lnc-btn{background:#DC2626}
  .lnc-btn:disabled{opacity:.6;cursor:wait}
  .lnc-log{max-height:180px;overflow:auto;margin-top:12px;font-size:13px;display:none}
  .lnc.live .lnc-log,.lnc.has-log .lnc-log{display:block}
  .lnc-log div{padding:7px 10px;border-radius:12px;margin:5px 0;max-width:90%}
  .lnc-log .ai{background:#F1F5F9}.lnc-log .user{background:#0F9D8A;color:#fff;margin-left:auto}
  .lnc-foot{text-align:center;font-size:11px;color:#94A3B8;margin-top:10px;font-weight:600}
  .lnc-foot b{color:#0B7A6B}
  .lnc-err{color:#DC2626;font-size:13px;margin-top:8px}
  .lnc-min{display:none}
  .lnc.float.closed .lnc-card{display:none}
  .lnc.float.closed .lnc-min{display:flex;align-items:center;gap:10px;background:#0E1726;color:#fff;border:0;border-radius:99px;padding:10px 18px 10px 10px;font:inherit;font-weight:700;cursor:pointer;box-shadow:0 12px 30px rgba(14,23,38,.25)}
  .lnc-min i{width:32px;height:32px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#5EEAD4,#0F9D8A 55%,#0E1726)}
  .lnc-x{margin-left:auto;background:none;border:0;font-size:18px;color:#94A3B8;cursor:pointer}`;

  function mount({ agentId, name = 'our AI receptionist', inline = null, startClosed = false }) {
    if (!agentId) return;
    if (!document.getElementById('lnc-css')) {
      const s = document.createElement('style'); s.id = 'lnc-css'; s.textContent = css; document.head.appendChild(s);
    }
    const root = document.createElement('div');
    root.className = 'lnc ' + (inline ? 'inline' : 'float' + (startClosed ? ' closed' : ''));
    const safe = String(name).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    root.innerHTML = `
      <button class="lnc-min" type="button"><i></i>Talk to ${safe}</button>
      <div class="lnc-card">
        <div class="lnc-head"><div class="lnc-orb"></div>
          <div class="lnc-t"><b>${safe}</b><span class="lnc-st">AI receptionist · ready to talk</span></div>
          ${inline ? '' : '<button class="lnc-x" type="button" aria-label="Close">×</button>'}</div>
        <div class="lnc-log"></div>
        <div class="lnc-err"></div>
        <button class="lnc-btn" type="button">📞 Start a call</button>
        <div class="lnc-foot">Powered by <b>Leanova</b></div>
      </div>`;
    (inline || document.body).appendChild(root);
    const $ = s => root.querySelector(s);
    const st = $('.lnc-st'), btn = $('.lnc-btn'), log = $('.lnc-log'), err = $('.lnc-err');
    let conv = null;
    const add = (who, text) => { const d = document.createElement('div'); d.className = who; d.textContent = text; log.appendChild(d); log.scrollTop = log.scrollHeight; root.classList.add('has-log'); };
    const idle = () => { conv = null; root.classList.remove('live', 'speaking'); btn.disabled = false; btn.textContent = '📞 Start a call'; st.textContent = 'Call ended · tap to talk again'; };

    $('.lnc-min').onclick = () => root.classList.remove('closed');
    const x = $('.lnc-x'); if (x) x.onclick = () => { root.classList.add('closed'); if (conv) conv.endSession(); };

    btn.onclick = async () => {
      err.textContent = '';
      if (conv) { btn.disabled = true; await conv.endSession(); return; }
      btn.disabled = true; btn.textContent = 'Connecting…'; st.textContent = 'Asking for your microphone…';
      try {
        await navigator.mediaDevices.getUserMedia({ audio: true });
        const { Conversation } = await import(SDK);
        log.innerHTML = '';
        conv = await Conversation.startSession({
          agentId,
          onConnect: () => { root.classList.add('live'); btn.disabled = false; btn.textContent = '■ End call'; st.textContent = 'Connected · listening'; root.dispatchEvent(new CustomEvent('lnc:start', { bubbles: true })); },
          onDisconnect: idle,
          onError: e => { err.textContent = 'Call problem: ' + (e?.message || e); },
          onModeChange: m => { const sp = m.mode === 'speaking'; root.classList.toggle('speaking', sp); st.textContent = sp ? 'Speaking…' : 'Listening…'; },
          onMessage: m => m?.message && add(m.source === 'user' ? 'user' : 'ai', m.message),
        });
      } catch (e) {
        err.textContent = e?.name === 'NotAllowedError' ? 'Please allow microphone access to talk.' : 'Could not start the call. ' + (e?.message || '');
        idle(); st.textContent = 'AI receptionist · ready to talk';
      }
    };
    return root;
  }
  window.LeanovaCall = { mount };

  // auto-mount when used as an embed script
  const me = document.currentScript;
  if (me && me.dataset.agent) {
    const go = () => mount({ agentId: me.dataset.agent, name: me.dataset.name || 'our AI receptionist', startClosed: true });
    document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', go) : go();
  }
})();
