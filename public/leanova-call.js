/* Leanova call button — "Powered by Leanova"
   Usage on any website:
   <script src="https://YOUR-LEANOVA-HOST/leanova-call.js" data-workspace="WORKSPACE_ID" data-name="Ava" async></script>
   Or from code: const el = LeanovaCall.mount({ workspaceId, name, inline: element }); ... el.destroy();
   Every call is approved by the Leanova server first (signed, time-limited), and the microphone and
   call are always released when the call ends, fails, the widget is removed or the page is left. */
(function () {
  if (window.LeanovaCall) return;
  const SDK = 'https://cdn.jsdelivr.net/npm/@elevenlabs/client@1.39.2/+esm'; // pinned version
  const me = document.currentScript;
  const HOST = me && me.src ? new URL(me.src).origin : location.origin;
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
  .lnc-note{font-size:11px;color:#64748B;margin-top:8px;text-align:center}
  .lnc-err{color:#DC2626;font-size:13px;margin-top:8px}
  .lnc-min{display:none}
  .lnc.float.closed .lnc-card{display:none}
  .lnc.float.closed .lnc-min{display:flex;align-items:center;gap:10px;background:#0E1726;color:#fff;border:0;border-radius:99px;padding:10px 18px 10px 10px;font:inherit;font-weight:700;cursor:pointer;box-shadow:0 12px 30px rgba(14,23,38,.25)}
  .lnc-min i{width:32px;height:32px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#5EEAD4,#0F9D8A 55%,#0E1726)}
  .lnc-x{margin-left:auto;background:none;border:0;font-size:18px;color:#94A3B8;cursor:pointer}`;

  function post(url, body) {
    return fetch(HOST + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: HOST === location.origin ? 'same-origin' : 'omit', signal: AbortSignal.timeout(15000) })
      .then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error(j.error || 'The call could not be started.'); e.reason = j.reason; throw e; } return j; });
  }

  function mount({ workspaceId, agentId, name = 'our AI receptionist', inline = null, startClosed = false }) {
    if (!workspaceId && !agentId) return null;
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
        <div class="lnc-log" aria-live="polite"></div>
        <div class="lnc-err" role="alert"></div>
        <button class="lnc-btn" type="button">📞 Start a call</button>
        <div class="lnc-note">You are talking to an AI assistant. The call may be recorded and transcribed.</div>
        <div class="lnc-foot">Powered by <b>Leanova</b></div>
      </div>`;
    (inline || document.body).appendChild(root);
    const $ = s => root.querySelector(s);
    const st = $('.lnc-st'), btn = $('.lnc-btn'), log = $('.lnc-log'), err = $('.lnc-err');

    // one attempt at a time; a newer attempt or destroy() makes older callbacks do nothing
    let conv = null, attempt = 0, session = null, limitTimer = null, destroyed = false, ending = false;
    const add = (who, text) => { const d = document.createElement('div'); d.className = who; d.textContent = text; log.appendChild(d); log.scrollTop = log.scrollHeight; root.classList.add('has-log'); };
    function report(useBeacon) {
      if (!session) return;
      const body = { sessionId: session.id, conversationId: session.conversationId || '' };
      session = null;
      if (useBeacon && navigator.sendBeacon) navigator.sendBeacon(HOST + '/api/call/end', new Blob([JSON.stringify(body)], { type: 'text/plain' }));
      else post('/api/call/end', body).catch(() => {});
    }
    function idle(text) {
      clearTimeout(limitTimer); limitTimer = null;
      conv = null; ending = false;
      root.classList.remove('live', 'speaking');
      btn.disabled = false; btn.textContent = '📞 Start a call';
      if (text) st.textContent = text;
    }
    async function end(reason, useBeacon) {
      const my = ++attempt; // stops any connection still in progress
      const c = conv; conv = null;
      if (c && !ending) { ending = true; try { await c.endSession(); } catch {} }
      if (my === attempt) report(useBeacon);
      if (!destroyed) idle(reason || 'Call ended · tap to talk again');
    }

    $('.lnc-min').onclick = () => root.classList.remove('closed');
    const x = $('.lnc-x'); if (x) x.onclick = () => { root.classList.add('closed'); end(); };

    btn.onclick = async () => {
      err.textContent = '';
      if (conv || btn.textContent.startsWith('■')) { btn.disabled = true; await end(); return; }
      const my = ++attempt;
      btn.disabled = true; btn.textContent = 'Connecting…'; st.textContent = 'Asking for your microphone…';
      try {
        // ask for permission, then release this test stream at once; the call opens its own
        const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
        probe.getTracks().forEach(t => t.stop());
        if (my !== attempt || destroyed) return;
        st.textContent = 'Connecting…';
        const ok = await post('/api/call/start', workspaceId ? { workspaceId } : { agentId });
        session = { id: ok.sessionId, conversationId: null };
        if (my !== attempt || destroyed) { report(); return; }
        const { Conversation } = await import(SDK);
        if (my !== attempt || destroyed) { report(); return; }
        log.innerHTML = '';
        const c = await Conversation.startSession({
          signedUrl: ok.signedUrl,
          onConnect: p => {
            if (my !== attempt) return;
            if (session && p && p.conversationId) session.conversationId = p.conversationId;
            root.classList.add('live'); btn.disabled = false; btn.textContent = '■ End call'; st.textContent = 'Connected · listening';
            root.dispatchEvent(new CustomEvent('lnc:start', { bubbles: true }));
          },
          onDisconnect: () => { if (my === attempt) end(); },
          onError: e => { if (my === attempt) { err.textContent = 'Call problem: ' + (e && e.message || e); end('Call ended'); } },
          onModeChange: m => { if (my !== attempt) return; const sp = m.mode === 'speaking'; root.classList.toggle('speaking', sp); st.textContent = sp ? 'Speaking…' : 'Listening…'; },
          onMessage: m => { if (my === attempt && m && m.message) add(m.source === 'user' ? 'user' : 'ai', m.message); },
        });
        if (my !== attempt || destroyed) { try { await c.endSession(); } catch {} report(); return; } // cancelled while connecting
        conv = c;
        if (session && !session.conversationId && c.getId) session.conversationId = c.getId();
        limitTimer = setTimeout(() => { if (my === attempt) end('Time limit reached for this call'); }, ok.maxSeconds * 1000);
      } catch (e) {
        if (my !== attempt) return;
        err.textContent = e && e.name === 'NotAllowedError' ? 'Please allow microphone access to talk.' : (e && e.reason ? e.message : 'Could not start the call. ' + (e && e.message || ''));
        report();
        idle('AI receptionist · ready to talk');
      }
    };

    const onLeave = () => end('Call ended', true);
    window.addEventListener('pagehide', onLeave);
    root.destroy = () => {
      if (destroyed) return;
      destroyed = true;
      window.removeEventListener('pagehide', onLeave);
      end('Call ended', false);
      root.remove();
    };
    return root;
  }
  window.LeanovaCall = { mount, host: HOST };

  // auto-mount when used as an embed script (data-agent is the older form and still works)
  if (me && (me.dataset.workspace || me.dataset.agent)) {
    const go = () => mount({ workspaceId: me.dataset.workspace, agentId: me.dataset.agent, name: me.dataset.name || 'our AI receptionist', startClosed: true });
    document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', go) : go();
  }
})();
