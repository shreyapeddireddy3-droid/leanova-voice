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
  <div><b>Company</b><br><a href="/demo" style="text-decoration:none">Book a demo</a><br><a href="/signup" style="text-decoration:none">Try for free</a><br><a href="/login" style="text-decoration:none">Login</a><br><a href="/privacy" style="text-decoration:none">Privacy policy</a><br><a href="/terms" style="text-decoration:none">Terms of service</a></div>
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
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || 'Something went wrong. Please try again.'); e.field = j.field; throw e; }
  return j;
}

// the small red message under a field (created on first use)
function errEl(input) {
  const box = input.closest('.field') || input.parentElement;
  let s = box.querySelector('.ferr');
  if (!s) { s = document.createElement('small'); s.className = 'ferr'; s.style.cssText = 'display:block;color:#DC2626;margin-top:5px;font-weight:600'; box.appendChild(s); }
  return s;
}
// show an error under one field (or clear it)
function fieldError(form, name, msg) {
  const input = form.querySelector(`[name="${name}"]`);
  if (!input) return;
  errEl(input).textContent = msg || '';
  input.style.borderColor = msg ? '#DC2626' : '';
  if (msg) input.focus();
}
// rules for each field name; returns an error message or ''
const NAME_OK = /^[\p{L}][\p{L} .'-]{1,59}$/u;
const RULES = {
  name: v => !NAME_OK.test(v) ? 'Please enter your full name (letters only).' : '',
  firstName: v => !NAME_OK.test(v) ? 'Please use letters only.' : '',
  lastName: v => !NAME_OK.test(v) ? 'Please use letters only.' : '',
  agentName: v => !/^[\p{L}][\p{L} .'-]{1,29}$/u.test(v) ? 'Agent name should be 2–30 letters, like "Ava".' : '',
  email: v => !/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(v) ? 'Please enter a valid email address, like name@company.com.' : '',
  password: (v, f) => v.length < 8 ? 'Password must be at least 8 characters.'
    : (f.dataset.strict && (!/[a-z]/i.test(v) || !/\d/.test(v))) ? 'Password must have at least one letter and one number.' : '',
  company: v => v.length < 2 ? 'Please enter your company name.' : '',
  website: v => !/^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/.*)?$/i.test(v) ? 'Please enter a valid website, like www.yourcompany.com.' : '',
  phone: v => { const d = v.replace(/\D/g, ''); return (!/^\+?[\d\s()-]{7,20}$/.test(v) || d.length < 10 || d.length > 13) ? 'Please enter a valid phone number (10 digits, with country code if outside India).' : ''; },
  firstMessage: v => v.length < 10 ? 'Greeting is too short (at least 10 characters).' : v.length > 300 ? 'Greeting is too long (max 300 characters).' : '',
};
// checks every field; shows the message under each wrong field; returns true when all is fine
function validateForm(form) {
  let first = null;
  form.querySelectorAll('input[name],textarea[name],select[name]').forEach(el => {
    if (el.disabled || el.type === 'radio' || el.type === 'checkbox' || el.closest('[hidden]')) return;
    const v = el.value.trim(), rule = RULES[el.name];
    let err = '';
    if (!v) err = el.required ? 'This field is required.' : '';
    else if (rule) err = rule(v, form);
    const s = errEl(el);
    if (!err && el.dataset.remoteErr) err = el.dataset.remoteErr; // error found by the server check (typo domain, site not found)
    s.textContent = err;
    el.style.borderColor = err ? '#DC2626' : '';
    if (err && !first) first = el;
  });
  if (first) first.focus();
  return !first;
}
// password show / hide
function addPasswordToggle(form) {
  const pw = form.querySelector('input[type=password]');
  if (!pw) return;
  const wrap = document.createElement('div'); wrap.style.position = 'relative';
  pw.parentNode.insertBefore(wrap, pw); wrap.appendChild(pw);
  const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Show';
  b.style.cssText = 'position:absolute;right:10px;top:50%;transform:translateY(-50%);border:0;background:none;color:#0B7A6B;font:inherit;font-weight:700;font-size:13px;cursor:pointer';
  b.onclick = () => { const show = pw.type === 'password'; pw.type = show ? 'text' : 'password'; b.textContent = show ? 'Hide' : 'Show'; };
  wrap.appendChild(b);
}

// check email + website as soon as the user leaves the field
function liveCheck(form) {
  ['email', 'website'].forEach(name => {
    const input = form.querySelector(`[name="${name}"]`);
    if (!input) return;
    const show = (msg, color) => {
      errEl(input).textContent = msg; input.style.borderColor = color;
    };
    input.addEventListener('input', () => { input.dataset.remoteErr = ''; show('', ''); });
    input.addEventListener('blur', async () => {
      const v = input.value.trim();
      if (!v) return;
      const local = RULES[name](v, form);
      if (local) return show(local, '#DC2626');
      if (name === 'website') show('Checking website…', '#F59E0B');
      try {
        const r = await postJSON('/api/check', { [name]: v });
        if (input.value.trim() !== v) return;
        input.dataset.remoteErr = r.error || '';
        r.error ? show(r.error, '#DC2626') : show('', '#0F9D8A');
      } catch { show('', ''); }
    });
  });
}
function industryOptions(selected) {
  return DOMAINS.map(d => `<option value="${d.key}" ${d.key === selected ? 'selected' : ''}>${d.name}</option>`).join('');
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

renderNav();
document.addEventListener('DOMContentLoaded', renderFooter);

// "Continue with Google / Microsoft / Apple" buttons (only the providers the server has switched on)
const SIGNIN_LOGOS = {
  google: '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>',
  apple: '<svg width="16" height="18" viewBox="0 0 814 1000" aria-hidden="true"><path fill="currentColor" d="M788 341c-6 4-108 62-108 190 0 149 131 201 135 203-1 3-21 72-69 142-43 62-88 124-156 124s-86-40-164-40c-77 0-104 41-167 41s-106-57-156-127C45 792 0 668 0 551c0-188 122-287 243-287 64 0 117 42 157 42 38 0 98-45 171-45 28 0 128 3 194 80zM554 166c30-36 52-86 52-136 0-7-1-14-2-20-49 2-108 33-143 74-28 32-54 82-54 133 0 8 1 15 2 18 3 1 9 1 14 1 45 0 101-30 131-70z"/></svg>',
  microsoft: '<svg width="18" height="18" viewBox="0 0 21 21" aria-hidden="true"><rect x="1" y="1" width="9" height="9" fill="#F25022"/><rect x="11" y="1" width="9" height="9" fill="#7FBA00"/><rect x="1" y="11" width="9" height="9" fill="#00A4EF"/><rect x="11" y="11" width="9" height="9" fill="#FFB900"/></svg>',
};
function signInButtons(el, providers, verb = 'Continue', link = false) {
  if (!el || !providers || !providers.length) return;
  el.innerHTML = providers.map(p => `<a class="btn ${p.key === 'apple' ? 'btn-dark' : 'btn-line'} signin-btn" href="/auth/${p.key}/start${link ? '?link=1' : ''}">${SIGNIN_LOGOS[p.key] || ''}${verb} with ${p.label}</a>`).join('')
    + (link ? '' : '<div class="signin-or"><span>or use your email</span></div>');
  el.style.display = 'block';
}
const signinCss = document.createElement('style');
signinCss.textContent = `.signin-btn{width:100%;margin-bottom:10px}
.signin-or{display:flex;align-items:center;gap:12px;color:#94A3B8;font-size:13px;margin:6px 0 16px}
.signin-or:before,.signin-or:after{content:"";flex:1;height:1px;background:#E2E8F0}`;
document.head.appendChild(signinCss);
