// Shared nav, footer and domain graphics for Leanova Voice
const LOGO = `<a class="logo" href="/"><span class="logo-mark">◐</span>Leanova<small>Voice</small></a>`;

function renderNav() {
  const el = document.getElementById('nav');
  if (!el) return;
  el.innerHTML = `<nav class="nav"><div class="wrap">${LOGO}
    <div class="nav-links">
      <a href="/#product">Product</a><a href="/#domains">Solutions</a><a href="/#how">How it works</a>
      <a href="/#pricing">Pricing</a><a href="/#faq">FAQ</a>
    </div>
    <div class="nav-cta"><a class="login" href="/login">Login</a>
      <a class="btn btn-line btn-sm" href="/demo">Book a demo</a>
      <a class="btn btn-dark btn-sm" href="/signup">Try for free</a></div>
  </div></nav>`;
}
function renderFooter() {
  const el = document.getElementById('footer');
  if (!el) return;
  el.innerHTML = `<footer><div class="wrap"><div>${LOGO}<p class="muted" style="margin-top:10px">AI receptionists and voice agents for six industries.<br>Powered by Leanova.</p></div>
  <div><b>Solutions</b><br>${DOMAINS.map(d => `<a href="/#domains" style="text-decoration:none">${d.name}</a>`).join('<br>')}</div>
  <div><b>Company</b><br><a href="/demo" style="text-decoration:none">Book a demo</a><br><a href="/signup" style="text-decoration:none">Try for free</a><br><a href="/login" style="text-decoration:none">Login</a></div>
  <div>© ${new Date().getFullYear()} Leanova. All rights reserved.</div></div></footer>`;
}

// The six Leanova domains
const DOMAINS = [
  { key: 'hospital-clinic', name: 'Hospital & Clinic', icon: '🏥', color: '#0F9D8A',
    text: 'Books and reschedules patient appointments, answers department questions and sends urgent calls to staff.',
    q: '“Can I book a check-up for Thursday?”', a: 'Booked: Thursday 10:30 AM with Dr. Rao.' },
  { key: 'veterinary', name: 'Veterinary', icon: '🐾', color: '#F59E0B',
    text: 'Schedules pet visits and vaccinations, collects pet details and flags emergencies straight away.',
    q: '“My dog needs his vaccine.”', a: 'Max is booked for Saturday 11 AM.' },
  { key: 'manufacturing', name: 'Industrial Manufacturing', icon: '🏭', color: '#2563EB',
    text: 'Takes RFQs, answers capability and lead-time questions and routes supplier and order-status calls.',
    q: '“I need a quote for 500 flanges.”', a: 'RFQ logged and sent to the sales team.' },
  { key: 'electronics-manufacturing', name: 'Electronics Manufacturing', icon: '🔌', color: '#7C3AED',
    text: 'Handles PCB and assembly enquiries, collects quote details and gives order updates.',
    q: '“What is the lead time for PCB assembly?”', a: 'Standard: 10 working days. Quote request taken.' },
  { key: 'distribution-warehousing', name: 'Distribution & Warehousing', icon: '📦', color: '#DB2777',
    text: 'Answers shipping and storage questions, books dock slots and takes new-customer enquiries.',
    q: '“Where is my pallet delivery?”', a: 'Out for delivery, arriving by 4 PM.' },
  { key: 'packaging', name: 'Packaging', icon: '🎁', color: '#EA580C',
    text: 'Answers material, MOQ and custom-print questions and takes sample and quote requests.',
    q: '“Can you print our logo on boxes?”', a: 'Yes. Sample request created for 1,000 boxes.' },
];

// Animated SVG scene per domain (lightweight "video" loops)
function domainScene(d) {
  const c = d.color;
  const scenes = {
    'hospital-clinic': `<rect x="70" y="40" width="120" height="90" rx="8" fill="#fff" stroke="${c}" stroke-width="3"/>
      <rect x="117" y="55" width="26" height="60" rx="4" fill="${c}"/><rect x="100" y="72" width="60" height="26" rx="4" fill="${c}"/>
      <polyline class="ecg" points="10,150 60,150 75,125 90,175 105,150 250,150" fill="none" stroke="${c}" stroke-width="3"/>`,
    veterinary: `<g class="bob"><circle cx="130" cy="95" r="30" fill="${c}"/><circle cx="98" cy="58" r="13" fill="${c}"/><circle cx="122" cy="45" r="13" fill="${c}"/>
      <circle cx="148" cy="45" r="13" fill="${c}"/><circle cx="170" cy="60" r="13" fill="${c}"/></g>
      <g class="heart"><path d="M200 150c-12-10-22-16-22-26 0-6 5-11 11-11 5 0 9 3 11 7 2-4 6-7 11-7 6 0 11 5 11 11 0 10-10 16-22 26z" fill="#F43F5E"/></g>`,
    manufacturing: `<g class="spin" style="transform-origin:95px 95px"><circle cx="95" cy="95" r="34" fill="none" stroke="${c}" stroke-width="14" stroke-dasharray="12 8"/><circle cx="95" cy="95" r="14" fill="${c}"/></g>
      <g class="spin-r" style="transform-origin:165px 120px"><circle cx="165" cy="120" r="22" fill="none" stroke="${c}" stroke-width="10" stroke-dasharray="8 6" opacity=".7"/></g>
      <rect x="20" y="165" width="220" height="8" rx="4" fill="${c}" opacity=".3"/>`,
    'electronics-manufacturing': `<rect x="50" y="40" width="160" height="120" rx="10" fill="#fff" stroke="${c}" stroke-width="3"/>
      <rect x="105" y="75" width="50" height="50" rx="6" fill="${c}"/>
      <path class="trace" d="M50 70H105M155 100H210M130 40V75M130 125V160M50 130H105" stroke="${c}" stroke-width="3" fill="none"/>`,
    'distribution-warehousing': `<rect x="20" y="160" width="220" height="6" rx="3" fill="${c}" opacity=".3"/>
      <g class="drive"><rect x="30" y="100" width="90" height="55" rx="6" fill="${c}"/><rect x="120" y="118" width="40" height="37" rx="6" fill="${c}" opacity=".8"/>
      <circle cx="60" cy="160" r="10" fill="#0E1726"/><circle cx="140" cy="160" r="10" fill="#0E1726"/></g>
      <g class="drop"><rect x="175" y="40" width="40" height="34" rx="4" fill="#FCD34D" stroke="#B45309" stroke-width="2"/></g>`,
    packaging: `<g class="bob"><path d="M80 80l50-25 50 25v60l-50 25-50-25z" fill="${c}" opacity=".9"/><path d="M80 80l50 25 50-25M130 105v60" stroke="#fff" stroke-width="3" fill="none"/></g>
      <g class="spark"><path d="M205 45l5 12 12 5-12 5-5 12-5-12-12-5 12-5z" fill="#FCD34D"/></g>`,
  };
  return `<svg viewBox="0 0 260 190" class="scene" aria-hidden="true"><rect width="260" height="190" rx="14" fill="${c}14"/>${scenes[d.key]}</svg>`;
}

const sceneCss = document.createElement('style');
sceneCss.textContent = `
.scene{width:100%;display:block;border-radius:12px;margin-bottom:14px}
.ecg{stroke-dasharray:300;stroke-dashoffset:300;animation:draw 2.4s linear infinite}
@keyframes draw{to{stroke-dashoffset:0}}
.bob{animation:bob 2.4s ease-in-out infinite}@keyframes bob{50%{transform:translateY(-8px)}}
.heart{transform-origin:200px 135px;animation:beat 1.2s infinite}@keyframes beat{15%{transform:scale(1.25)}30%{transform:scale(1)}}
.spin{animation:spin 6s linear infinite}.spin-r{animation:spin 4s linear infinite reverse}@keyframes spin{to{transform:rotate(360deg)}}
.trace{stroke-dasharray:20 10;animation:flow 1.2s linear infinite}@keyframes flow{to{stroke-dashoffset:-30}}
.drive{animation:drive 4s ease-in-out infinite}@keyframes drive{0%{transform:translateX(-30px)}50%{transform:translateX(70px)}100%{transform:translateX(-30px)}}
.drop{animation:drop 2s ease-in infinite}@keyframes drop{0%{transform:translateY(-30px);opacity:0}30%{opacity:1}100%{transform:translateY(80px);opacity:0}}
.spark{transform-origin:205px 62px;animation:tw 1.6s infinite}@keyframes tw{50%{transform:scale(.5) rotate(45deg);opacity:.4}}
.mini-call{background:#0E1726;color:#fff;border-radius:10px;padding:10px 12px;font-size:13px;margin-top:12px}
.mini-call .q{color:#CBD5E1}.mini-call .a{color:#5EEAD4;font-weight:600;margin-top:4px}
@media (prefers-reduced-motion:reduce){.scene *{animation:none!important}}
`;
document.head.appendChild(sceneCss);

async function postJSON(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || 'Something went wrong. Please try again.'); e.field = j.field; throw e; }
  return j;
}

// show an error under one field (or clear it)
function fieldError(form, name, msg) {
  const input = form.querySelector(`[name="${name}"]`);
  if (!input) return;
  let el = input.parentElement.querySelector('.ferr');
  if (!el) { el = document.createElement('small'); el.className = 'ferr'; el.style.cssText = 'display:block;color:#DC2626;margin-top:5px;font-weight:600'; input.after(el); }
  el.textContent = msg || '';
  input.style.borderColor = msg ? '#DC2626' : '';
  if (msg) input.focus();
}
// check email + website as soon as the user leaves the field
function liveCheck(form) {
  ['email', 'website'].forEach(name => {
    const input = form.querySelector(`[name="${name}"]`);
    if (!input) return;
    input.addEventListener('input', () => fieldError(form, name, ''));
    input.addEventListener('blur', async () => {
      const v = input.value.trim();
      if (!v) return;
      const el = input.parentElement.querySelector('.ferr');
      if (name === 'website') { fieldError(form, name, ''); input.style.borderColor = '#F59E0B'; }
      try {
        const r = await postJSON('/api/check', { [name]: v });
        if (input.value.trim() !== v) return;
        if (r.error) { const e = r.error; fieldError(form, name, ''); const s = input.parentElement.querySelector('.ferr'); s.textContent = e; input.style.borderColor = '#DC2626'; }
        else { input.style.borderColor = '#0F9D8A'; if (el) el.textContent = ''; }
      } catch {}
    });
  });
}
function industryOptions(selected) {
  return DOMAINS.map(d => `<option value="${d.key}" ${d.key === selected ? 'selected' : ''}>${d.name}</option>`).join('');
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

renderNav();
document.addEventListener('DOMContentLoaded', renderFooter);
