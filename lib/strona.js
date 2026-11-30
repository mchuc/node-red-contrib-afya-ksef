'use strict';
/**
 * Strona z dziennikiem KSeF serwowana przez węzeł (np. http://node-red:1880/afya/ksef):
 * miesiąc, dwie tabele – przychody (sprzedaż) i koszty (zakupy) – z numerami KSeF i sumami.
 *
 * Dostęp jak w afya-librus: hasło (formularz → ciasteczko HttpOnly z HMAC hasła, więc
 * zmiana hasła wylogowuje wszystkich) i/lub token w linku ?token=… (bez logowania).
 * Bez hasła i tokenu strona się nie otwiera. Każda ścieżka należy do jednego węzła.
 */

const crypto = require('crypto');
const { nazwaMiesiaca, dataPl, kwotaTekst, kwotaDoKopii, kwotaPrzelewu, symbol, przesunMiesiac, miesiacChwili, TYPY } = require('./faktury');

const SCIEZKA = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/i;
const DNI_SESJI = 30;
const NOWA_GODZ = 48; // znaczek „nowa” – otrzymana w KSeF w ciągu ostatnich 48 h
const zajete = new Map(); // ścieżka → id węzła

// ------------------------------------------------------------------ pomocnicze

const esc = (v) =>
  String(v === undefined || v === null ? '' : v).replace(/[&<>"']/g, (z) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[z]);

function czasPl(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** Normalizuje ścieżkę z konfiguracji: „/afya/ksef/” → „/afya/ksef”; null, gdy niepoprawna. */
function normalizujSciezke(tekst) {
  const s = String(tekst || '').trim().replace(/^\/+|\/+$/g, '');
  return SCIEZKA.test(s) ? `/${s}` : null;
}

function tokenSesji(haslo, id) {
  return crypto.createHmac('sha256', String(haslo)).update(`afya-ksef:${id}`).digest('base64url');
}

function rowne(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function ciasteczka(req) {
  const wynik = {};
  for (const para of String(req.headers.cookie || '').split(';')) {
    const i = para.indexOf('=');
    if (i > 0) {
      try {
        wynik[para.slice(0, i).trim()] = decodeURIComponent(para.slice(i + 1).trim());
      } catch (_) {
        /* zepsute ciasteczko – pomijamy */
      }
    }
  }
  return wynik;
}

function czytajFormularz(req, limit = 4096) {
  return new Promise((resolve) => {
    if (req.body && typeof req.body === 'object') return resolve(req.body);
    let dane = '';
    req.on('data', (c) => {
      dane += c;
      if (dane.length > limit) req.destroy();
    });
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(dane))));
    req.on('error', () => resolve({}));
  });
}

// ------------------------------------------------------------------ HTML

const STYL = `
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--tx:#1d2125;--tx2:#5f6870;--ln:#e3e6ea;--hd:#f2f4f6;
--p:#e3f4ea;--pt:#17663a;--k:#fbe5e4;--kt:#9b2420;--n:#e4effb;--nt:#174f86;--w:#fbf1d9;--wt:#7a5300;--acc:#3e9c86}
@media (prefers-color-scheme:dark){:root{--bg:#121416;--card:#1b1e21;--tx:#e9ecef;--tx2:#9aa4ad;--ln:#2c3136;--hd:#202427;
--p:#163525;--pt:#8fdcae;--k:#3d1918;--kt:#f4a19d;--n:#152c44;--nt:#9cc8f5;--w:#3a2f12;--wt:#f2cf7e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1180px;margin:0 auto;padding:20px 16px 40px}
.card{background:var(--card);border:1px solid var(--ln);border-radius:14px;padding:18px 20px}
header{display:flex;align-items:center;gap:14px;margin-bottom:10px;flex-wrap:wrap}
.av{width:46px;height:46px;border-radius:50%;background:var(--n);color:var(--nt);display:flex;align-items:center;justify-content:center;font-weight:600;font-size:14px}
h1{font-size:19px;margin:0;font-weight:600}.sub{color:var(--tx2);font-size:13px}
header nav{margin-left:auto;display:flex;gap:12px;font-size:13px}a{color:var(--acc)}
.warn{background:var(--w);color:var(--wt);border-radius:10px;padding:9px 12px;font-size:13px;margin:8px 0 12px}
.mies{display:flex;align-items:center;gap:10px;margin:8px 0 14px;flex-wrap:wrap}
.mies b{font-size:17px;font-weight:600;text-transform:capitalize;min-width:160px;text-align:center}
.mies a,.mies span.x{padding:5px 12px;border:1px solid var(--ln);border-radius:999px;text-decoration:none;font-size:13px;color:var(--tx2)}
.mies span.x{opacity:.4}
.kafle{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-bottom:6px}
.kafel{border-radius:12px;padding:10px 14px}.kafel small{display:block;font-size:12px;opacity:.85}
.kafel .v{font-size:19px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.kafel .v2{font-size:12px;font-variant-numeric:tabular-nums}
.t-p{background:var(--p);color:var(--pt)}.t-k{background:var(--k);color:var(--kt)}.t-w{background:var(--n);color:var(--nt)}
h2{font-size:16px;margin:22px 0 8px;font-weight:600;display:flex;align-items:baseline;gap:8px}
h2 .ile{font-size:13px;font-weight:400;color:var(--tx2)}
.tw{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th{background:var(--hd);color:var(--tx2);font-weight:500;font-size:12px;text-align:left;padding:7px 8px;white-space:nowrap}
td{padding:7px 8px;border-top:1px solid var(--ln);vertical-align:top}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
td.lp{color:var(--tx2);width:1%}td.d{white-space:nowrap}
.ks{font:12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;user-select:all;word-break:break-all;color:var(--tx2)}
.nip{display:block;font-size:12px;color:var(--tx2)}
.bd{display:inline-block;font-size:11px;font-weight:600;padding:0 6px;border-radius:5px;margin-left:5px;vertical-align:1px}
.b-n{background:var(--n);color:var(--nt)}.b-k{background:var(--w);color:var(--wt)}
tr.razem td{font-weight:600;border-top:2px solid var(--ln)}
button.kp,button.kw{position:relative;font:inherit;color:inherit;background:none;border:0;padding:0;cursor:copy}
button.kp{font-size:11px;color:var(--acc);border:1px solid var(--ln);border-radius:6px;padding:0 6px;margin-left:6px;vertical-align:1px;line-height:18px;white-space:nowrap}
button.kp:hover{border-color:var(--acc)}button.kw:hover{text-decoration:underline dotted}
button.ok::after{content:"skopiowano";position:absolute;left:50%;bottom:calc(100% + 4px);transform:translateX(-50%);background:var(--tx);color:var(--card);
font-size:11px;font-weight:500;padding:2px 7px;border-radius:6px;white-space:nowrap;pointer-events:none}
.prz{display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:10px}
.pz{border:1px solid var(--ln);border-radius:12px;padding:10px 14px}.pz.zap{opacity:.6}
.pz h3{margin:0 0 6px;font-size:14px;font-weight:600;display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px}
.pz h3 .nip{display:inline;font-weight:400}
.st{font-size:12px;font-weight:500;padding:1px 7px;border-radius:6px;background:var(--hd);color:var(--tx2)}
.st-po{background:var(--k);color:var(--kt)}.st-ok{background:var(--p);color:var(--pt)}
.pz dl{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:0;font-size:13.5px}
.pz dt{color:var(--tx2);font-size:12px;padding-top:2px}.pz dd{margin:0}
.cv{font-variant-numeric:tabular-nums;user-select:all}.cv.nr{font:12.5px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:nowrap}
@media (max-width:420px){.prz{grid-template-columns:1fr}.cv.nr{white-space:normal}}
.uw{color:var(--kt);font-size:12px}.bank{display:block;font-size:12px;color:var(--tx2)}
.empty{color:var(--tx2);font-size:13px;padding:10px 0}
footer{color:var(--tx2);font-size:12px;margin-top:16px;line-height:1.6}
.login{max-width:360px;margin:12vh auto 0}.login input{width:100%;padding:10px 12px;border:1px solid var(--ln);border-radius:9px;background:var(--bg);color:var(--tx);font-size:15px}
.login button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:9px;background:var(--acc);color:#fff;font-size:15px;cursor:pointer}
.err{color:var(--kt);font-size:13px;margin-top:8px}
@media (max-width:760px){.kafle{grid-template-columns:1fr}header nav{margin-left:0}
table,tbody,tr,td{display:block}thead{display:none}tr{border-top:1px solid var(--ln);padding:6px 0}td{border:0;padding:2px 0}
td.lp{display:none}td.n{text-align:left}td[data-l]::before{content:attr(data-l) ": ";color:var(--tx2);font-size:12px}
tr.razem td{border:0}}
`;

function szkielet(tytul, tresc, { odswiez = 0 } = {}) {
  return `<!doctype html><html lang="pl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
${odswiez ? `<meta http-equiv="refresh" content="${odswiez}">` : ''}<title>${esc(tytul)}</title><style>${STYL}</style></head>
<body><main>${tresc}</main></body></html>`;
}

function stronaLogowania({ tytul, blad = '' } = {}) {
  return szkielet(
    tytul,
    `<form class="card login" method="post">
<h1>${esc(tytul)}</h1><p class="sub">Podaj hasło do strony z fakturami.</p>
<input type="password" name="haslo" autocomplete="current-password" autofocus required aria-label="Hasło">
${blad ? `<p class="err">${esc(blad)}</p>` : ''}<button type="submit">Pokaż faktury</button></form>`,
  );
}

function komunikat(tytul, tresc) {
  return szkielet(tytul, `<div class="card login"><h1>${esc(tytul)}</h1><p class="sub">${esc(tresc)}</p></div>`);
}

/** 1 faktura, 2–4 faktury (ale 12–14 faktur), 5+ faktur. */
function ileFaktur(n) {
  const j = n % 10;
  const d = n % 100;
  if (n === 1) return '1 faktura';
  return `${n} ${j >= 2 && j <= 4 && (d < 12 || d > 14) ? 'faktury' : 'faktur'}`;
}

/** Przycisk „kopiuj” (działa też przez zwykłe http – wtedy kopiujemy przez zaznaczenie). */
const kop = (wartosc, opis = 'Kopiuj') => `<button type="button" class="kp" data-c="${esc(wartosc)}" title="${esc(opis)}: ${esc(wartosc)}">kopiuj</button>`;

/** Kwota w tabeli – kliknięcie kopiuje ją w formacie do przelewu (np. 1518.44). */
const kwKop = (v, waluta, sep) =>
  `<button type="button" class="kw" data-c="${esc(kwotaDoKopii(v, sep))}" title="Kliknij, aby skopiować: ${esc(kwotaDoKopii(v, sep))}">${kw(v, waluta)}</button>`;

const SKRYPT = `(function(){function z(t){var a=document.createElement('textarea');a.value=t;a.setAttribute('readonly','');
a.style.position='fixed';a.style.top='-1000px';document.body.appendChild(a);a.select();var r=false;
try{r=document.execCommand('copy')}catch(e){}document.body.removeChild(a);return r}
function ok(b){b.classList.add('ok');clearTimeout(b._t);b._t=setTimeout(function(){b.classList.remove('ok')},1300)}
document.addEventListener('click',function(e){var b=e.target.closest('[data-c]');if(!b)return;var t=b.getAttribute('data-c');
if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(t).then(function(){ok(b)},function(){if(z(t))ok(b)})}
else if(z(t))ok(b)})})();`;

const kw = (v, waluta) => `${kwotaTekst(v)}${waluta && waluta !== 'PLN' ? ` ${esc(waluta)}` : ''}`;

/** Kolumny kwot wg ustawienia: netto / brutto / oba (netto, VAT, brutto). */
const kolumny = (tryb) => (tryb === 'brutto' ? ['brutto'] : tryb === 'oba' ? ['netto', 'vat', 'brutto'] : ['netto']);
const NAGLOWKI = { netto: 'Netto', vat: 'VAT', brutto: 'Brutto' };

function tabela(lista, sumyWalut, tryb, { kontrahent, teraz, sep = '.' }) {
  if (!lista.length) return '<p class="empty">Brak faktur w tym miesiącu.</p>';
  const kol = kolumny(tryb);
  const wiersze = lista.map((f, i) => {
    const nowa = f.otrzymana && teraz - Date.parse(f.otrzymana) < NOWA_GODZ * 3600 * 1000;
    const znaczki =
      (nowa ? '<span class="bd b-n" title="otrzymana w KSeF w ciągu ostatnich 48 godzin">nowa</span>' : '') +
      (f.typ && f.typ !== 'Vat' ? `<span class="bd b-k">${esc(TYPY[f.typ] || f.typ)}</span>` : '');
    const kwoty = kol.map((k) => `<td class="n" data-l="${NAGLOWKI[k]}">${kwKop(f[k], f.waluta, sep)}</td>`).join('');
    return `<tr><td class="lp">${i + 1}</td><td class="d" data-l="Data">${esc(dataPl(f.data))}</td>
<td data-l="Faktura">${esc(f.numer)}${znaczki}</td>
<td data-l="${kontrahent}">${esc(f.kontrahent || '–')}${f.nipKontrahenta ? `<span class="nip">NIP ${esc(f.nipKontrahenta)}</span>` : ''}</td>
<td data-l="KSeF"><span class="ks" title="otrzymana w KSeF ${esc(czasPl(f.otrzymana))}">${esc(f.ksef)}</span>${kop(f.ksef, 'Kopiuj numer KSeF')}</td>${kwoty}</tr>`;
  });
  const razem = Object.entries(sumyWalut).map(
    ([w, s]) =>
      `<tr class="razem"><td class="lp"></td><td colspan="4">Razem${w !== 'PLN' ? ` ${esc(w)}` : ''} (${s.ile})</td>${kol
        .map((k) => `<td class="n" data-l="${NAGLOWKI[k]}">${kwKop(s[k], w, sep)}</td>`)
        .join('')}</tr>`,
  );
  return `<div class="tw"><table><thead><tr><th>Lp.</th><th>Data wyst.</th><th>Numer faktury</th><th>${kontrahent}</th><th>Numer KSeF</th>${kol
    .map((k) => `<th class="n">${NAGLOWKI[k]}</th>`)
    .join('')}</tr></thead><tbody>${wiersze.join('')}${razem.join('')}</tbody></table></div>`;
}

/** Karta przelewu jednej faktury kosztowej: odbiorca, konto, kwota, tytuł – wszystko do skopiowania. */
function kartaPrzelewu(f, { trybPrzelewu, sep, dzis }) {
  const p = f.platnosc || null;
  const kwota = kwotaPrzelewu(f, trybPrzelewu);
  const s = symbol(f.waluta);
  let status = '';
  if (p && p.zaplacono) status = `<span class="st st-ok">zapłacona${p.dataZaplaty ? ` ${esc(dataPl(p.dataZaplaty))}` : ''}</span>`;
  else if (p && p.termin && p.termin < dzis) status = `<span class="st st-po">po terminie ${esc(dataPl(p.termin))}</span>`;
  else if (p && p.termin) status = `<span class="st">termin ${esc(dataPl(p.termin))}</span>`;
  if (p && p.czesciowo) status += '<span class="st">zapłacona w części</span>';

  const wiersze = [];
  const konta = p && p.kontaFaktora && p.kontaFaktora.length ? p.kontaFaktora : (p && p.konta) || [];
  if (!p) {
    wiersze.push('<dt>Konto</dt><dd class="sub">pojawi się po pobraniu faktury z KSeF (przy następnym sprawdzeniu)</dd>');
  } else if (p.blad) {
    wiersze.push(`<dt>Konto</dt><dd class="uw">nie udało się pobrać faktury: ${esc(p.blad)}</dd>`);
  } else if (konta.length) {
    konta.forEach((k, i) => {
      const etykieta = p.kontaFaktora && p.kontaFaktora.length ? 'Konto faktora' : konta.length > 1 ? `Konto ${i + 1}` : 'Konto';
      wiersze.push(
        `<dt>${etykieta}</dt><dd><span class="cv nr">${esc(k.czytelny)}</span>${kop(k.nr, 'Kopiuj numer konta')}` +
          `${k.bank || k.swift ? `<span class="bank">${esc([k.bank, k.swift && `SWIFT ${k.swift}`, k.opis].filter(Boolean).join(' · '))}</span>` : ''}` +
          `${k.poprawny ? '' : '<span class="uw">suma kontrolna numeru się nie zgadza – sprawdź na fakturze</span>'}</dd>`,
      );
    });
  } else {
    wiersze.push(`<dt>Konto</dt><dd class="sub">brak na fakturze${p.forma ? ` · forma płatności: ${esc(p.forma)}` : ''}</dd>`);
  }
  wiersze.push(
    `<dt>Kwota ${trybPrzelewu === 'netto' ? 'netto' : 'brutto'}</dt><dd><span class="cv">${esc(kwotaDoKopii(kwota, sep))}</span> ${esc(s)}${kop(kwotaDoKopii(kwota, sep), 'Kopiuj kwotę')}</dd>`,
  );
  if (p && p.mpp) {
    wiersze.push(`<dt>VAT (MPP)</dt><dd><span class="cv">${esc(kwotaDoKopii(f.vat, sep))}</span> ${esc(s)}${kop(kwotaDoKopii(f.vat, sep), 'Kopiuj kwotę VAT')} <span class="st">split payment</span></dd>`);
  }
  wiersze.push(`<dt>Tytuł</dt><dd><span class="cv">${esc(f.numer)}</span>${kop(f.numer, 'Kopiuj tytuł przelewu')}</dd>`);
  if (p && p.skonto) wiersze.push(`<dt>Skonto</dt><dd>${esc(p.skonto)}</dd>`);
  if (p && p.link && /^https?:\/\//i.test(p.link)) {
    wiersze.push(`<dt>Online</dt><dd><a href="${esc(p.link)}" target="_blank" rel="noopener noreferrer">zapłać przez link z faktury</a></dd>`);
  }
  return `<article class="pz${p && p.zaplacono ? ' zap' : ''}"><h3><span>${esc(f.kontrahent || 'Sprzedawca')}</span>${kop(f.kontrahent || '', 'Kopiuj nazwę odbiorcy')}${
    f.nipKontrahenta ? `<span class="nip">NIP ${esc(f.nipKontrahenta)}</span>` : ''
  }${status}</h3><dl>${wiersze.join('')}</dl></article>`;
}

function sekcjaPrzelewow(koszty, { trybPrzelewu, sep, teraz }) {
  const dzis = new Date(teraz).toLocaleDateString('sv-SE', { timeZone: 'Europe/Warsaw' }); // YYYY-MM-DD
  const doZaplaty = koszty.filter((f) => kwotaPrzelewu(f, trybPrzelewu) > 0);
  if (!doZaplaty.length) return '';
  const otwarte = (f) => !(f.platnosc && f.platnosc.zaplacono);
  const termin = (f) => (f.platnosc && f.platnosc.termin) || '9999';
  const lista = [...doZaplaty].sort((a, b) => Number(otwarte(b)) - Number(otwarte(a)) || termin(a).localeCompare(termin(b)));
  const sumy = {};
  lista.filter(otwarte).forEach((f) => (sumy[f.waluta] = (sumy[f.waluta] || 0) + Math.round(kwotaPrzelewu(f, trybPrzelewu) * 100)));
  const ile = lista.filter(otwarte).length;
  const opisSum = Object.entries(sumy).map(([w, g]) => `${kwotaTekst(g / 100)} ${esc(symbol(w))}`).join(' + ');
  return `<h2 id="przelewy">Do przelewu <span class="ile">${ile ? `${ileFaktur(ile)} do zapłaty · ${opisSum}` : 'wszystko zapłacone'}</span></h2>
<div class="prz">${lista.map((f) => kartaPrzelewu(f, { trybPrzelewu, sep, dzis })).join('')}</div>`;
}

function kafel(klasa, etykieta, sumyWalut, tryb) {
  const waluty = Object.keys(sumyWalut);
  if (!waluty.length) waluty.push('PLN');
  const glowne = tryb === 'brutto' ? 'brutto' : 'netto';
  const linie = waluty.map((w) => {
    const s = sumyWalut[w] || { netto: 0, vat: 0, brutto: 0 };
    return `<div class="v">${kwotaTekst(s[glowne])} ${esc(symbol(w))}</div>${
      tryb === 'oba' ? `<div class="v2">brutto ${kwotaTekst(s.brutto)} ${esc(symbol(w))} · VAT ${kwotaTekst(s.vat)}</div>` : ''
    }`;
  });
  return `<div class="kafel ${klasa}"><small>${etykieta} ${glowne}</small>${linie.join('')}</div>`;
}

/**
 * Cała strona. stan = { miesiace: { 'YYYY-MM': dziennik }, firma, nip, czas, blad, czasBledu, tryb, typDaty }
 * miesiac – wybrany 'YYYY-MM' (domyślnie najnowszy), link – (miesiac) => href z zachowaniem tokenu.
 */
function stronaFaktur(stan, { tytul = '', nazwa = '', miesiac = '', wyloguj = true, link = (m) => `?m=${m}`, teraz = Date.now(), nonce = '' } = {}) {
  const dostepne = Object.keys(stan.miesiace || {}).sort();
  const naglowek = tytul || stan.firma || nazwa || 'KSeF – faktury';
  if (!dostepne.length) {
    return komunikat(
      naglowek,
      stan.blad ? `Nie udało się jeszcze odczytać faktur z KSeF: ${stan.blad}` : 'Faktury pojawią się po pierwszym sprawdzeniu KSeF.',
    );
  }
  const biezacy = miesiacChwili(teraz);
  const domyslny = dostepne.includes(biezacy) ? biezacy : dostepne[dostepne.length - 1];
  const wybrany = dostepne.includes(miesiac) ? miesiac : domyslny;
  const sep = stan.separator === ',' ? ',' : '.';
  const trybPrzelewu = stan.trybPrzelewu === 'netto' ? 'netto' : 'brutto';
  const d = stan.miesiace[wybrany];
  const tryb = stan.tryb || 'netto';
  const poprz = przesunMiesiac(wybrany, -1);
  const nast = przesunMiesiac(wybrany, 1);
  const nawigacja = (m, tekst) => (dostepne.includes(m) ? `<a href="${esc(link(m))}">${tekst}</a>` : `<span class="x">${tekst}</span>`);
  const inicjaly = String(stan.firma || 'KSeF').replace(/[^\p{L}\p{N} ]/gu, '').split(/\s+/).filter(Boolean).map((s) => s[0]).join('').slice(0, 2).toUpperCase() || 'KS';
  const blad =
    stan.blad && (!stan.czas || stan.czasBledu > stan.czas)
      ? `<div class="warn">Ostatnie sprawdzenie (${esc(czasPl(stan.czasBledu))}) nie udało się: ${esc(stan.blad)}. Poniżej faktury z ${esc(czasPl(stan.czas))}.</div>`
      : '';
  const wgDaty = stan.typDaty === 'PermanentStorage' ? 'daty otrzymania w KSeF' : 'daty wystawienia';
  return szkielet(
    `${naglowek} – ${nazwaMiesiaca(wybrany)}`,
    `<div class="card">
<header><div class="av" aria-hidden="true">${esc(inicjaly)}</div>
<div><h1>${esc(naglowek)}</h1><div class="sub">${tytul && stan.firma ? `${esc(stan.firma)} · ` : ''}NIP ${esc(stan.nip || '–')} · KSeF${
      stan.srodowisko && stan.srodowisko !== 'prod' ? ` (${esc(stan.srodowisko.toUpperCase())})` : ''
    } · stan na ${esc(czasPl(stan.czas))}</div></div>
<nav><a href="https://ksef.podatki.gov.pl/" target="_blank" rel="noopener noreferrer">KSeF</a>${wyloguj ? '<a href="?wyloguj=1">Wyloguj</a>' : ''}</nav></header>
${blad}
<div class="mies">${nawigacja(poprz, '‹')}<b>${esc(nazwaMiesiaca(wybrany))}</b>${nawigacja(nast, '›')}</div>
<div class="kafle">${kafel('t-p', 'Przychody', d.sumy.przychody, tryb)}${kafel('t-k', 'Koszty', d.sumy.koszty, tryb)}${kafel('t-w', 'Wynik', d.sumy.wynik, tryb)}</div>
<h2>Przychody <span class="ile">sprzedaż · ${ileFaktur(d.przychody.length)}</span></h2>
${tabela(d.przychody, d.sumy.przychody, tryb, { kontrahent: 'Nabywca', teraz, sep })}
<h2>Koszty <span class="ile">zakupy · ${ileFaktur(d.koszty.length)}</span></h2>
${tabela(d.koszty, d.sumy.koszty, tryb, { kontrahent: 'Sprzedawca', teraz, sep })}
${stan.przelewy === false ? '' : sekcjaPrzelewow(d.koszty, { trybPrzelewu, sep, teraz })}
<footer>Miesiąc według ${wgDaty}. Kwoty z KSeF; VAT = brutto − netto. Faktury w walutach obcych sumowane osobno.
„nowa” – otrzymana w KSeF w ciągu ostatnich 48 godzin; korekty i faktury inne niż podstawowe mają opis typu.
„kopiuj” kopiuje numer KSeF, konto, kwotę albo tytuł przelewu; kliknięcie kwoty w tabeli kopiuje ją jako ${esc(kwotaDoKopii(1234.5, sep))}.</footer></div>
${nonce ? `<script nonce="${esc(nonce)}">${SKRYPT}</script>` : ''}`,
    { odswiez: 900 },
  );
}

// ------------------------------------------------------------------ trasy HTTP

function wyslij(res, status, html, naglowki = {}, nonce = '') {
  res.status(status);
  res.set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; ${nonce ? `script-src 'nonce-${nonce}'; ` : ''}form-action 'self'; frame-ancestors 'none'`,
    ...naglowki,
  });
  res.send(html);
}

function usunTrasy(router, sciezka) {
  if (!router || !Array.isArray(router.stack)) return;
  for (let i = router.stack.length - 1; i >= 0; i--) {
    const warstwa = router.stack[i];
    if (warstwa.route && warstwa.route.path === sciezka && warstwa.route._afyaKsef) router.stack.splice(i, 1);
  }
}

/**
 * Rejestruje stronę węzła. Zwraca funkcję sprzątającą (na node.on('close')).
 * opcje: { sciezka, haslo, token, tytul, nazwa, stan: () => stan dla stronaFaktur }
 */
function zarejestrujStrone(RED, node, { sciezka, haslo = '', token = '', tytul = '', nazwa = '', stan }) {
  if (!RED.httpNode) throw new Error('no Node-RED HTTP server (is httpNodeRoot disabled?)');
  const wlasciciel = zajete.get(sciezka);
  if (wlasciciel && wlasciciel !== node.id) throw new Error(`path ${sciezka} is already used by another node`);
  zajete.set(sciezka, node.id);

  const naglowek = tytul || nazwa || 'KSeF – faktury';
  const ciastko = `afya_ksef_${String(node.id).replace(/[^a-z0-9]/gi, '')}`;
  const sesja = haslo ? tokenSesji(haslo, node.id) : '';
  const nieudane = new Map(); // ip → { ile, od }
  const OKNO = 15 * 60 * 1000;

  const zablokowany = (ip) => {
    const n = nieudane.get(ip);
    return !!n && Date.now() - n.od < OKNO && n.ile >= 10;
  };
  const porazka = (ip, co) => {
    const n = nieudane.get(ip);
    const teraz = Date.now();
    nieudane.set(ip, n && teraz - n.od < OKNO ? { ile: n.ile + 1, od: n.od } : { ile: 1, od: teraz });
    node.warn(`Page ${sciezka}: wrong ${co} (${ip})`);
    return new Promise((r) => setTimeout(r, 800));
  };
  const zalogowany = (req) => !!sesja && rowne(ciasteczka(req)[ciastko] || '', sesja);
  const ciasteczko = (req, wartosc, wiek) => {
    const https = req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
    return `${ciastko}=${wartosc}; Path=/; Max-Age=${wiek}; HttpOnly; SameSite=Strict${https ? '; Secure' : ''}`;
  };
  const wylaczona = (res) =>
    wyslij(res, 503, komunikat(naglowek, 'Strona jest wyłączona: ustaw hasło strony albo token w konfiguracji węzła.'));
  const tylkoLink = (res, status = 401) => wyslij(res, status, komunikat(naglowek, 'Ta strona otwiera się tylko z linku z tokenem.'));
  const miesiacZ = (q) => (/^\d{4}-\d{2}$/.test(String(q.m || '')) ? String(q.m) : '');

  const get = async (req, res) => {
    if (!haslo && !token) return wylaczona(res);
    const ip = req.ip || '?';
    const q = req.query || {};

    if (q.token !== undefined) {
      if (zablokowany(ip)) return wyslij(res, 429, komunikat(naglowek, 'Za dużo prób. Spróbuj za kilkanaście minut.'));
      if (token && rowne(String(q.token), token)) {
        nieudane.delete(ip);
        const link = (m) => `?m=${m}&token=${encodeURIComponent(String(q.token))}`;
        const nonce = crypto.randomBytes(16).toString('base64');
        return wyslij(res, 200, stronaFaktur(stan(), { tytul, nazwa, miesiac: miesiacZ(q), wyloguj: false, link, nonce }), {}, nonce);
      }
      await porazka(ip, 'token');
      return haslo ? wyslij(res, 401, stronaLogowania({ tytul: naglowek, blad: 'Nieprawidłowy token w linku.' })) : tylkoLink(res);
    }
    if (q.wyloguj !== undefined) {
      return wyslij(res, 303, '', { Location: req.baseUrl + req.path, 'Set-Cookie': ciasteczko(req, '', 0) });
    }
    if (zalogowany(req)) {
      const nonce = crypto.randomBytes(16).toString('base64');
      return wyslij(res, 200, stronaFaktur(stan(), { tytul, nazwa, miesiac: miesiacZ(q), nonce }), {}, nonce);
    }
    return haslo ? wyslij(res, 200, stronaLogowania({ tytul: naglowek })) : tylkoLink(res);
  };

  const post = async (req, res) => {
    if (!haslo && !token) return wylaczona(res);
    if (!haslo) return tylkoLink(res, 403);
    const ip = req.ip || '?';
    if (zablokowany(ip)) {
      return wyslij(res, 429, stronaLogowania({ tytul: naglowek, blad: 'Za dużo prób. Spróbuj za kilkanaście minut.' }));
    }
    const formularz = await czytajFormularz(req);
    if (rowne(formularz.haslo || '', haslo)) {
      nieudane.delete(ip);
      return wyslij(res, 303, '', { Location: req.baseUrl + req.path, 'Set-Cookie': ciasteczko(req, sesja, DNI_SESJI * 24 * 3600) });
    }
    await porazka(ip, 'password');
    return wyslij(res, 401, stronaLogowania({ tytul: naglowek, blad: 'Nieprawidłowe hasło.' }));
  };

  RED.httpNode.get(sciezka, get);
  RED.httpNode.post(sciezka, post);
  const router = RED.httpNode._router || RED.httpNode.router;
  if (router && Array.isArray(router.stack)) {
    router.stack.forEach((w) => {
      if (w.route && w.route.path === sciezka && (w.route.stack || []).some((s) => s.handle === get || s.handle === post)) {
        w.route._afyaKsef = true;
      }
    });
  }

  return () => {
    usunTrasy(RED.httpNode._router || RED.httpNode.router, sciezka);
    if (zajete.get(sciezka) === node.id) zajete.delete(sciezka);
  };
}

module.exports = { zarejestrujStrone, normalizujSciezke, stronaFaktur, stronaLogowania, tokenSesji, esc, ileFaktur };
