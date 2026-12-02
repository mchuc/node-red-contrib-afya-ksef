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
const fs = require('fs');
const path = require('path');
const { nazwaMiesiaca, dataPl, kwotaTekst, kwotaDoKopii, kwotaPrzelewu, doplataRozliczenia, nadplata, zRozliczeniem, wpisZaplaty, dzisWarszawa, symbol, przesunMiesiac, miesiacChwili, rozliczenieMiesiaca, sumy, TYPY } = require('./faktury');
const { inneKwoty, czytajPlatnosc, kontoCzytelne } = require('./platnosc');
const { podgladFaktury, STYL_PODGLADU, podswietl } = require('./podglad');
const { sprawdzDane } = require('./sejf');
const { plikPrzelewow, przelewFaktury, nrb, formatZ, FORMATY } = require('./przelewy');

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
  return d.toLocaleString('sv-SE', { timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); // RRRR-MM-DD GG:MM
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

function czytajFormularz(req, limit = 262144) {
  return new Promise((resolve) => {
    if (req.body && typeof req.body === 'object') return resolve(req.body);
    let dane = '';
    req.on('data', (c) => {
      dane += c;
      if (dane.length > limit) req.destroy();
    });
    req.on('end', () => {
      const wynik = Object.create(null); // powtórzone pole (np. zaznaczone faktury) → tablica
      for (const [k, v] of new URLSearchParams(dane)) wynik[k] = k in wynik ? [].concat(wynik[k], v) : v;
      resolve(wynik);
    });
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
main{max-width:min(1880px,100%);margin:0 auto;padding:20px 28px 40px}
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
.kafel .rw{display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:13.5px;margin-top:4px;border-top:1px solid rgba(127,127,127,.18);padding-top:4px}
.kafel .rw b{font-size:15.5px;font-variant-numeric:tabular-nums;white-space:nowrap;text-align:right}.kafel .rw small,.kafel .v small{opacity:.8;font-weight:400}
.t-w .rw b{font-size:18px}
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
form.pp{position:sticky;bottom:10px;z-index:6;margin:14px 0;border:2px solid var(--acc);border-radius:14px;background:var(--card);padding:10px 14px;box-shadow:0 6px 24px rgba(0,0,0,.18);max-height:85vh;overflow:auto}
form.pp[hidden]{display:none}form.pp{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px}form.pp>details{flex:0 1 auto}form.pp>details[open]{flex-basis:100%}
form.pp details.pp-okno>summary{margin-top:0}
.pp-pasek{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px}.pp-info{font-size:14px;font-weight:600}
.pp-rubs{display:inline-flex;align-items:stretch}.pp-rub{display:inline-flex;flex-direction:column;padding:2px 12px;border-left:1px solid var(--ln);line-height:1.25}
@media (max-width:600px){.pp-rubs{flex-basis:100%;flex-wrap:wrap;row-gap:6px}.pp-rub{flex:1 1 auto;padding:2px 8px}.pp-rub b{font-size:15px}.pp-rl{flex-wrap:wrap;row-gap:2px}}.pp-rl{font-size:11.5px;color:var(--tx2);display:inline-flex;align-items:center;gap:6px}
.pp-rub b{font-size:16px;font-variant-numeric:tabular-nums;white-space:nowrap}.pp-roz{font-size:11.5px;color:var(--wt)}
.pp-pasek .pp-nb{display:inline-flex;border:1px solid var(--ln);border-radius:999px;overflow:hidden}.pp-pasek .pp-nb button{border:0;border-radius:0;padding:0 8px;font-size:11px;line-height:17px;color:var(--tx2)}
.pp-pasek .pp-nb button[aria-pressed=true]{background:var(--n);color:var(--nt);font-weight:600}
.pp-pasek button,.dp input{cursor:pointer}.pp-pasek button{font:inherit;font-size:13px;color:var(--acc);background:none;border:1px solid var(--ln);border-radius:999px;padding:3px 12px}
details.pp-okno>summary{list-style:none;cursor:pointer;display:inline-flex;align-items:center;gap:6px;margin-top:8px;padding:8px 16px;border-radius:10px;background:var(--acc);color:#fff;font-weight:600;font-size:14px}
details.pp-okno>summary::-webkit-details-marker{display:none}details.pp-okno[open]>summary{background:var(--nt)}
.pp-pola{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px 12px;align-items:center;margin-top:12px}.pp-pola>.rada,.pp-pola>.pp-blad,.pp-pola>button{grid-column:1/-1}
.pp-pola input[type=date]{font:inherit;padding:7px 10px;border:1px solid var(--ln);border-radius:8px;background:var(--bg);color:var(--tx)}.pp-l{font-size:14px}
.pp-off{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;margin-top:8px}.pp-off .rada{margin:0}
button.pp-gen{font:inherit;font-weight:600;font-size:14px;padding:8px 16px;border-radius:10px;border:0;background:var(--ln);color:var(--tx2);cursor:not-allowed}
.pp-k{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;font:600 15px ui-monospace,SFMono-Regular,Menlo,monospace}
.pp-uw{grid-column:1/-1;margin:0;font-size:13px;background:var(--w);color:var(--wt);border-radius:10px;padding:8px 12px}
.pp-pola select{justify-self:start;font:inherit;font-size:15px;padding:8px 12px;border:1px solid var(--ln);border-radius:10px;background:var(--bg);color:var(--tx);max-width:100%}
.pp-pyt{grid-column:1/-1;display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;padding:12px 14px;border-radius:12px;background:var(--p);color:var(--pt)}
.pp-pyt p{margin:0;flex-basis:100%;font-size:15px}.pp-pyt button{font:inherit;font-weight:600;font-size:14px;padding:8px 16px;border-radius:10px;border:0;cursor:pointer}
.pp-pyt .pp-tak{background:var(--acc);color:#fff}.pp-pyt .pp-nie{background:none;color:var(--pt);border:1px solid currentColor}.pp-pyt button:disabled{opacity:.5}
.pp-suma{grid-column:1/-1;margin:0;font-size:15px}.pp-suma b{font-variant-numeric:tabular-nums}
.pp-dz{min-width:0}.pp-pola input[type=date]{font-size:16px;padding:8px 12px}
.pp-rek{margin:8px 0 0;padding:8px 12px;border-radius:10px;background:var(--n);color:var(--nt);font-size:14px}.pp-rek b{font-size:15px}
.pp-rek button{font:inherit;font-size:12.5px;color:var(--nt);background:none;border:1px solid currentColor;border-radius:999px;padding:1px 10px;margin-left:6px;cursor:pointer}.pp-dr{margin:6px 0 0}
.pp-pola>label[for=pp-data]{align-self:start;padding-top:8px}
.wid{display:inline-flex;margin-left:auto;border:1px solid var(--ln);border-radius:999px;overflow:hidden;font-size:13px;font-weight:600}
.wid a,.wid b{padding:5px 12px;text-decoration:none;color:var(--tx2)}.wid b{background:var(--n);color:var(--nt)}.wid a:hover{color:var(--acc)}
h2:has(.wid){display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px}h2 .wid+a.pp-sek{margin-left:0}
label.fz{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:500;color:var(--tx2);cursor:pointer;border:1px solid var(--ln);border-radius:999px;padding:4px 12px}
label.fz:has(input:checked){border-color:#3b82f6;color:#1d4ed8;background:rgba(59,130,246,.08)}label.fz input{accent-color:#3b82f6}
body.bez-zapl .pz.zapl,body.bez-zapl tr.zplan{display:none}
.prz-ile{margin:4px 0 8px;font-size:14px;color:var(--tx2)}.prz-ile .ile{color:var(--tx);font-weight:600}.prz-bez{margin-top:10px}
a.pp-sek{margin-left:auto;font-size:13px;font-weight:600;text-decoration:none;color:#fff;background:var(--acc);border-radius:999px;padding:5px 14px;white-space:nowrap}
a.pp-sek:hover{filter:brightness(1.08)}h2:has(a.pp-sek){display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px}@media print{a.pp-sek{display:none}}
a.pp-rb{display:inline-block;font:600 13px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-decoration:none;color:var(--nt);background:var(--n);border-radius:999px;padding:5px 12px}a.pp-rb:hover{text-decoration:underline}
.pp-pola>button{justify-self:start;font:inherit;font-weight:600;padding:8px 16px;border-radius:10px;border:0;background:var(--acc);color:#fff;cursor:pointer}.pp-pola>button:disabled{opacity:.45;cursor:not-allowed}
.pz-r{display:flex;align-items:flex-start;gap:8px;flex:none}
.pk{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;border:1.5px solid var(--acc);color:var(--acc);font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;background:var(--card)}
.pk input{position:absolute;opacity:0;width:1px;height:1px}.pk .pk-t{display:none}.pk:has(input:checked){background:var(--acc);color:#fff}
.pk:has(input:checked) .pk-n{display:none}.pk:has(input:checked) .pk-t{display:inline}.pk:has(input:focus-visible){outline:2px solid var(--acc);outline-offset:2px}
.pk.pk-x.pk-pl{border:1.5px solid #3b82f6;color:#1d4ed8;background:rgba(59,130,246,.08);font-weight:600;white-space:nowrap}
.pk.pk-x{border-style:dashed;border-color:var(--ln);color:var(--tx2);font-weight:400;cursor:default;white-space:normal;max-width:220px}
.pk.pk-m{margin-top:6px;padding:3px 9px;font-size:12px}td.zc .zf{display:block}
@media (max-width:640px){.pp-pola{grid-template-columns:1fr}}
@media print{form.pp,.dp{display:none}}
button.kp.kpd{display:inline-flex;align-items:center;gap:6px;font-size:13.5px;font-weight:600;line-height:20px;padding:7px 14px;margin:8px 0 2px;
border-radius:10px;background:var(--n);color:var(--nt);border:1px solid transparent;vertical-align:0}button.kp.kpd:hover{border-color:var(--nt)}
button.ok::after{content:"skopiowano";position:absolute;left:50%;bottom:calc(100% + 4px);transform:translateX(-50%);background:var(--tx);color:var(--card);
font-size:11px;font-weight:500;padding:2px 7px;border-radius:6px;white-space:nowrap;pointer-events:none}
.cv{font-variant-numeric:tabular-nums;user-select:all}.cv.nr{font:12.5px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:nowrap}
@media (max-width:420px){.prz{grid-template-columns:1fr}.cv.nr{white-space:normal}}
.uw{color:var(--kt);font-size:12px}.bank{display:block;font-size:12px;color:var(--tx2)}
.lk{display:block;font-size:12px;margin-top:2px}.lk a{text-decoration:none}.lk a:hover{text-decoration:underline}
.konto{display:block;margin-top:2px;white-space:nowrap}.konto .cv.nr{font-size:12px}
.b-x{background:var(--k);color:var(--kt)}.b-r{background:var(--w);color:var(--wt)}.rozl{font-size:13px;color:var(--tx2)}.rozl b{color:var(--tx)}.st-w{background:var(--w);color:var(--wt)}
td.zc{width:1%;padding-right:0}form.zf{display:inline;margin:0}
button.zb{line-height:1;background:none;border:0;padding:2px;cursor:pointer;color:#b4bcc4;display:inline-flex}span.zb{line-height:1;color:var(--pt);padding:2px;display:inline-flex}
button.zb.on{color:#12b76a}button.zb:hover{color:var(--acc)}button.zb.on:hover{color:#0e9356}
.ik{display:inline-block;flex:none;width:26px;height:26px;border-radius:50%;border:2.5px solid currentColor;position:relative;vertical-align:-7px}
.on>.ik{background:currentColor}.on>.ik::after{content:"";position:absolute;left:33%;top:9%;width:28%;height:56%;border:solid var(--ikc,var(--card));border-width:0 3px 3px 0;transform:rotate(45deg)}
button.zb{padding:4px;font:inherit;align-items:center;gap:6px;text-align:left}button.zb:not(.on):hover .ik{background:var(--p)}td.zc{width:178px}
.zb-t{font-size:12.5px;font-weight:600;line-height:1.25;color:var(--tx)}button.zb.on .zb-t,span.zb .zb-t{color:var(--pt);font-weight:500}button.zb:hover .zb-t{color:var(--acc)}
span.zb{align-items:center;gap:6px}
.zal{background:var(--w);border-radius:12px;padding:4px 16px 12px;margin:4px 0 16px}.zal-k{background:var(--k)}.zal.zal-k h2,.zal.zal-k .sub{color:var(--kt)}.kafel .rw.zl{border-top-style:dashed}.kafel .rw.zl span{font-style:italic}.pz-m{display:inline-block;margin:5px 0 0}.zal h2{margin:12px 0 2px;color:var(--wt)}
.zal .sub{color:var(--wt);opacity:.85;margin:0 0 6px}.zal .tw{background:var(--card);border-radius:10px}
button.pzb .ik{margin-right:10px;width:22px;height:22px;border-width:2px}button.pzb .ik::after{border-width:0 2.5px 2.5px 0}button.pzb.on{--ikc:#12b76a}button.pzb.on>.ik{background:#fff;border-color:#fff}
button.pzb .cf{display:none;font-weight:400;opacity:.85;margin-left:6px}button.pzb.on:hover .cf{display:inline}
tr.zap td.zc{box-shadow:inset 3px 0 0 #12b76a}tr.zap td:not(.zc){color:var(--tx2)}
.sort{display:flex;gap:6px;align-items:center;font-size:13px;color:var(--tx2);margin:-4px 0 12px;flex-wrap:wrap}
.sort a,.sort b{padding:3px 10px;border-radius:999px;border:1px solid var(--ln);text-decoration:none;font-weight:400}.sort b{background:var(--hd);color:var(--tx)}
.alarm{background:var(--k);color:var(--kt);border-radius:8px;padding:7px 10px;font-size:13px;margin:0 0 8px}
.spr{display:flex;flex-wrap:wrap;align-items:center;gap:6px 16px;border-radius:12px;padding:10px 16px;margin:4px 0 14px}
.spr b{font-size:18px;font-weight:600}.spr .st2{font-size:15px;font-weight:500}.spr .sub{color:inherit;opacity:.8}
.spr.ok{background:var(--p);color:var(--pt)}.spr.bl{background:var(--k);color:var(--kt)}.spr.st{background:var(--w);color:var(--wt)}
.kreska{display:flex;align-items:center;gap:10px;margin:18px 0 10px;color:var(--tx2);font-size:13px;font-weight:500}
.kreska::before,.kreska::after{content:"";flex:1;border-top:1px dashed var(--ln)}
summary.kreska{cursor:pointer;list-style:none}summary.kreska::-webkit-details-marker{display:none}
.kb{display:inline-flex;align-items:center;gap:8px;padding:8px 18px;border:1.5px solid var(--acc);border-radius:999px;color:var(--acc);background:var(--card);font-weight:600;font-size:14px;transition:all .15s}
summary.kreska:hover .kb{background:var(--acc);color:#fff}.kb small{font-weight:500;opacity:.85;font-size:13px}
.kb .zw-p{display:inline-block;transition:transform .2s;font-size:12px}details[open] .kb .zw-p{transform:rotate(90deg)}
.pk-u{display:none}details[open] .pk-p{display:none}details[open] .pk-u{display:inline}
tbody.zw{display:none}table:has(.zw-c:checked) tbody.zw{display:table-row-group}
tr.zw-t td{padding:0;background:var(--hd);border-top:1px solid var(--ln)}.zw-c{position:absolute;opacity:0;width:1px;height:1px}
tr.zw-t label{display:flex;align-items:center;gap:10px;padding:11px 12px;cursor:pointer;color:var(--tx2);font-size:13.5px;font-weight:600}
tr.zw-t label:hover{color:var(--acc)}.zw-c:focus-visible+label{outline:2px solid var(--acc);outline-offset:-2px}
.zw-p{display:inline-block;transition:transform .2s;font-size:12px}table:has(.zw-c:checked) .zw-p{transform:rotate(90deg)}
.zw-h{margin-left:auto;font-weight:500;font-size:12.5px;color:var(--acc)}table:has(.zw-c:checked) .zw-h{font-size:0}table:has(.zw-c:checked) .zw-h::after{content:"ukryj";font-size:12.5px}
th a.so,th label.so{color:inherit;text-decoration:none;cursor:pointer}th a.so:hover,th label.so:hover{color:var(--acc)}th a.so.on{color:var(--tx)}
/* karty przelewów: 2 w rzędzie, duży termin, wyraźny znaczek kiedy zapłacić */
.prz{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
@media (max-width:1100px){.prz{grid-template-columns:1fr}}
.pz{border:1px solid var(--ln);border-radius:18px;padding:20px 24px;background:var(--card);transition:opacity .3s,background-color .3s,filter .3s;box-shadow:0 1px 3px rgba(0,0,0,.04)}
.pz.zap{border:2px solid #12b76a;box-shadow:0 0 0 3px rgba(18,183,106,.12)}.pz.zapl{border:2px solid #3b82f6}
.pz-t.plan{background:var(--n)}.bc-plan{background:#3b82f6;color:#fff}.bc-plan-po{background:#b45309}
.zpl{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:12px;padding-top:12px;border-top:1px dashed var(--ln);font-size:13.5px;color:var(--tx2)}
.zpl.na{color:var(--nt)}.zpl input[type=date]{font:inherit;padding:6px 8px;border:1px solid var(--ln);border-radius:8px;background:var(--bg);color:var(--tx)}
.zpl button{font:inherit;font-weight:600;padding:6px 12px;border-radius:8px;border:1.5px solid #3b82f6;background:var(--card);color:#3b82f6;cursor:pointer}
.zpl button:hover{background:#3b82f6;color:#fff}.zpl button.pl-x{border-color:var(--ln);color:var(--tx2)}.zpl button.pl-x:hover{background:var(--k);color:var(--kt)}
.zpl .pl-i{flex:1 1 auto}.tpl{display:block;font-size:12px;color:#3b82f6;font-weight:600}
.pz-g{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px}
.pz-g h3{margin:0;font-size:18px;font-weight:600;line-height:1.3}.pz-g .nip{display:block;font-size:13px;color:var(--tx2);margin-top:2px}
.pz-t{display:grid;grid-template-columns:auto 1fr auto;align-items:center;gap:6px 26px;padding:14px 18px;border-radius:14px;background:var(--hd);margin-bottom:16px}
.pz-t small{display:block;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:var(--tx2);margin-bottom:2px}
.pz-t .wyst{font-size:15px;font-variant-numeric:tabular-nums}
.pz-t .term{font-size:30px;font-weight:700;line-height:1.1;font-variant-numeric:tabular-nums}
.pz-t.po{background:var(--k)}.pz-t.po .term{color:var(--kt)}.pz-t.dzis{background:var(--w)}
.beacon{justify-self:end;font-size:16px;font-weight:800;padding:8px 16px;border-radius:999px;letter-spacing:.03em;white-space:nowrap;text-align:center}
.bc-po{background:#d92d20;color:#fff;text-transform:uppercase;box-shadow:0 0 0 4px rgba(217,45,32,.15)}
.bc-dzis{background:#f79009;color:#fff;text-transform:uppercase}.bc-wkrotce{background:#fdb022;color:#3a2600}
.beacon.beacon-m{display:inline-block;margin-top:5px;font-size:12.5px;font-weight:800;padding:4px 11px;letter-spacing:.02em;box-shadow:none}
.beacon-m.bc-po{box-shadow:0 0 0 3px rgba(217,45,32,.15)}.beacon-m.bc-plan{box-shadow:0 0 0 3px rgba(59,130,246,.18)}
.bc-ok{background:var(--p);color:var(--pt)}.bc-zap{background:#12b76a;color:#fff}.bc-brak{background:var(--card);color:var(--tx2);border:1px dashed var(--ln)}
.pz-f{display:grid;grid-template-columns:120px minmax(0,1fr);gap:12px 18px;align-items:center;margin:0}
.pz-f dt{font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--tx2)}
.pz-f dd{margin:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.pz-f .duza{font-size:26px;font-weight:700;font-variant-numeric:tabular-nums}.pz-f .wal{font-size:16px;color:var(--tx2)}
.pz-f .mono{font:16px/1.35 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;user-select:all;overflow-wrap:anywhere}
.pz-f .tyt{font-size:17px;font-weight:600;user-select:all}
.pz-f .bank{flex-basis:100%;font-size:12.5px;color:var(--tx2)}
.pz-f .uwagi{display:block;font-size:13px;line-height:1.5}.pz-f .uwagi div{margin-bottom:3px}
.uw-z>summary{list-style:none;cursor:pointer}.uw-z>summary::-webkit-details-marker{display:none}
.uw-z:not([open]) .uw-t{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden}
.uw-z:not([open]) .uw-t div{display:inline;margin:0}.uw-z:not([open]) .uw-t div+div::before{content:" · "}
.uw-w{display:inline-block;margin-top:2px;font-size:12.5px;font-weight:600;color:var(--acc)}.uw-z[open] .uw-wi,.uw-z:not([open]) .uw-zw{display:none}
@media print{.uw-z .uw-t{display:block!important;-webkit-line-clamp:unset}.uw-w{display:none}}
.pz-d{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:18px;padding-top:14px;border-top:1px solid var(--ln);font-size:14px}
button.pzb{font:inherit;font-size:15px;font-weight:600;padding:9px 18px 9px 14px;border-radius:12px;border:2px solid var(--acc);background:var(--acc);color:#fff;cursor:pointer;transition:all .2s;display:inline-flex;align-items:center}
button.pzb.on{background:#12b76a;border-color:#12b76a;color:#fff}button.pzb:disabled{opacity:.6;cursor:progress}
.pz.zap button.pzb.on{filter:none}
tr{transition:opacity .3s}button.zb:disabled{opacity:.5}
mark{background:#ffe27a;color:#3a2a00;border-radius:3px;padding:0 2px}
.empty{color:var(--tx2);font-size:13px;padding:10px 0}
footer{color:var(--tx2);font-size:12px;margin-top:16px;line-height:1.6}
.ddf{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px 22px;margin:26px 0 6px;font-size:13px;color:var(--tx2)}
.ddf a{color:inherit;text-decoration:none;display:inline-flex;align-items:center;gap:6px}.ddf a:hover{color:var(--acc)}
.ddl{display:block;height:30px;width:auto}.ddl .c1{fill:#1E2530}.ddl .c2{fill:#519705}.ddo{width:16px;height:16px;flex:none}
@media (prefers-color-scheme:dark){.ddl .c1{fill:#e9ecef}.ddl .c2{fill:#8cd300}}@media print{.ddf{display:none}}
.login{max-width:360px;margin:12vh auto 0}.login input{width:100%;padding:10px 12px;border:1px solid var(--ln);border-radius:9px;background:var(--bg);color:var(--tx);font-size:15px}
.login button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:9px;background:var(--acc);color:#fff;font-size:15px;cursor:pointer}
.err{color:var(--kt);font-size:13px;margin-top:8px}
.sejf{max-width:640px;margin:8vh auto 0}.sejf h1{margin:0 0 6px}.sejf label{display:block;font-size:13px;color:var(--tx2);margin:12px 0 4px}
.sejf input[type=password],.sejf input[type=text],.sejf textarea{width:100%;padding:9px 11px;border:1px solid var(--ln);border-radius:9px;background:var(--bg);color:var(--tx);font:14px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
.sejf textarea{min-height:92px;resize:vertical}.sejf .wybor{display:flex;gap:18px;margin-top:10px}.sejf .wybor label{display:flex;gap:6px;align-items:center;margin:0;color:var(--tx);font-size:14.5px}
.sejf button{margin-top:16px;padding:10px 18px;border:0;border-radius:9px;background:var(--acc);color:#fff;font-size:15px;cursor:pointer}
.sejf button.uw{background:var(--k);color:var(--kt)}.op{background:var(--hd);border-radius:10px;padding:10px 12px;font-size:13.5px;margin:12px 0}
.op b{font-weight:600}.sejf .rada{font-size:13px;color:var(--tx2);margin:8px 0 0}.sejf fieldset{border:1px solid var(--ln);border-radius:12px;padding:6px 14px 14px;margin:16px 0 0}
.sejf legend{font-weight:600;padding:0 6px}.sejf .ok{color:var(--pt);font-size:13.5px}.sejf .plik{font-size:13px;margin-top:6px}
.sejf details.sek{border:1px solid var(--ln);border-radius:12px;margin:12px 0 0;padding:0 14px}.sejf details.sek[open]{padding-bottom:14px}
.sejf details.sek>summary{cursor:pointer;list-style:none;font-weight:600;padding:12px 0;display:flex;align-items:center;gap:8px}
.sejf details.sek>summary::-webkit-details-marker,.sejf details.sek2>summary::-webkit-details-marker{display:none}
.sejf details.sek>summary::before,.sejf details.sek2>summary::before{content:"▸";font-size:12px;color:var(--acc);transition:transform .2s}
.sejf details[open]>summary::before{transform:rotate(90deg)}.sejf details.sek>summary:hover{color:var(--acc)}
.sejf details.sek-uw>summary{color:var(--kt)}.sejf details.sek2{border-top:1px dashed var(--ln);margin-top:10px}
.sejf details.sek2>summary{cursor:pointer;list-style:none;font-weight:600;font-size:14.5px;padding:10px 0;display:flex;align-items:center;gap:8px}
.sejf form.zam{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px}.sejf form.zam button{margin-top:6px}.sejf form.zam .rada{margin:6px 0 0}
.sejf .nrb-i{display:block;font-size:12.5px;margin:4px 0 0;color:var(--tx2)}.sejf .nrb-i.ok{color:var(--pt)}.sejf .nrb-i.zle{color:var(--kt)}
.sejf .sk{font:600 13px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--tx2);margin-left:auto}.sejf .sk-b{font-family:inherit;font-weight:400;color:var(--wt)}
.sejf .ch{display:flex;gap:8px;align-items:flex-start;color:var(--tx);font-size:13.5px;margin-top:10px}.sejf .ch input{margin-top:3px}
.sejf form.cz{margin-top:0}.sejf h3{font-size:15px;margin:12px 0 4px}.sejf ol{padding-left:20px;margin:6px 0}
.sejfpasek{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;font-size:12.5px;color:var(--tx2);margin:-4px 0 10px}.sejfpasek a{color:var(--acc)}
@media (max-width:760px){.kafle{grid-template-columns:1fr}header nav{margin-left:0}table:has(.zw-c:checked) tbody.zw{display:block}
table,tbody,tr,td{display:block}thead{display:none}tr{border-top:1px solid var(--ln);padding:6px 0}td{border:0;padding:2px 0}
td.lp{display:none}td.n{text-align:left}td[data-l]::before{content:attr(data-l) ": ";color:var(--tx2);font-size:12px}
tr.razem td{border:0}}
`;

function szkielet(tytul, tresc, { odswiez = 0, styl = '' } = {}) {
  return `<!doctype html><html lang="pl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
${odswiez ? `<meta http-equiv="refresh" content="${odswiez}">` : ''}<title>${esc(tytul)}</title><style>${STYL}${styl}</style></head>
<body><main>${tresc}${stopka()}</main></body></html>`;
}

// ------------------------------------------------------------------ stopka: dobry.doctor + ORCID

const DD_URL = 'https://dobry.doctor/';
const ORCID = '0000-0002-8430-9763';
const ORCID_SVG =
  '<svg class="ddo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72" aria-hidden="true"><path fill="#A6CE39" d="M72 36c0 19.9-16.1 36-36 36S0 55.9 0 36 16.1 0 36 0s36 16.1 36 36z"/>' +
  '<g fill="#fff" transform="translate(18.869 12.91)"><path d="M5.037 39.125H.695V9.144h4.342v29.981z"/><path d="M11.409 9.144h11.729c11.165 0 16.071 7.922 16.071 15.005 0 7.698-6.062 15.004-16.015 15.004H11.409V9.144zm4.342 26.118h6.908c9.84 0 12.095-7.418 12.095-11.113 0-6.019-3.862-11.114-12.321-11.114h-6.682v22.227z"/>' +
  '<path d="M5.714 2.902c0 1.539-1.269 2.827-2.848 2.827S.019 4.441.019 2.902C.019 1.334 1.288.075 2.866.075s2.848 1.287 2.848 2.827z"/></g></svg>';
let logoSvg;

/**
 * Logo dobry.doctor z resources/dd-logo.svg jako SVG w treści strony – działa przy CSP default-src 'none'
 * i bez dostępu do /resources edytora. Bez metadanych (C2PA), współrzędne zaokrąglone (~4× mniej bajtów),
 * kolory z klas → jasny i ciemny motyw.
 */
function logoDD() {
  if (logoSvg !== undefined) return logoSvg;
  try {
    logoSvg = fs
      .readFileSync(path.join(__dirname, '..', 'resources', 'dd-logo.svg'), 'utf8')
      .replace(/<\?xml[^>]*\?>\s*/, '')
      .replace(/<metadata[\s\S]*?<\/metadata>/g, '')
      .replace(/\s+xmlns:c2pa="[^"]*"/g, '')
      .replace(/ d="([^"]*)"/g, (_, d) => ` d="${d.replace(/-?\d*\.\d+/g, (n) => String(Math.round(Number(n))))}"`)
      .replace(/id="leaf"/g, 'id="dd-leaf"')
      .replace(/href="#leaf"/g, 'href="#dd-leaf"')
      .replace(/fill="#1E2530"/gi, 'class="c1"')
      .replace(/fill="#519705"/gi, 'class="c2"')
      .replace('<svg ', '<svg class="ddl" aria-hidden="true" ')
      .trim();
    if (!logoSvg.startsWith('<svg')) logoSvg = '';
  } catch (_) {
    logoSvg = '';
  }
  return logoSvg;
}

/** Stopka każdej strony: logo i link dobry.doctor, ORCID autora (bez skryptów, nie drukuje się). */
function stopka() {
  const logo = logoDD();
  return `<footer class="ddf"><a href="${DD_URL}" target="_blank" rel="noopener" title="dobry.doctor" aria-label="dobry.doctor">${logo || 'dobry.doctor'}</a>
<a href="https://orcid.org/${ORCID}" target="_blank" rel="noopener" title="ORCID iD: Marcin Chuć" aria-label="ORCID iD Marcina Chucia: ${ORCID}">${ORCID_SVG}<span>Marcin Chuć · ${ORCID}</span></a></footer>`;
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

// ------------------------------------------------------------------ sejf (dane logowania do KSeF)

/** Jawny opis zawartości sejfu: token albo certyfikat (czyj, ważny do). */
function opisSejfu(o, konto = '') {
  if (!o || !o.metoda) return '';
  const czesci = [];
  if (o.metoda === 'token' || o.token) czesci.push(`<b>token KSeF</b>${o.metoda === 'token' ? ' – nim się logujemy' : ''}`);
  if (o.podmiot) {
    czesci.push(
      `<b>certyfikat KSeF</b>${o.kluczZSejfu ? ' · klucz wygenerowany w sejfie' : ' z kluczem prywatnym'}${o.metoda === 'cert' ? ' – nim się logujemy' : ''}<br>${esc(o.podmiot)}${
        o.waznyDo ? `<br>ważny do <b>${esc(dataPl(o.waznyDo))}</b>` : ''
      }`,
    );
  }
  if (konto) czesci.push(`rachunek do przelewów <b>${esc(koncowkaKonta(konto))}</b>`);
  return `<div class="op">W sejfie: ${czesci.join('<br>')}</div>`;
}

const SKRYPT_PLIKOW = `function nrbOk(n){var s=n.slice(2)+'2521'+n.slice(0,2),r=0;for(var k=0;k<s.length;k++)r=(r*10+(+s[k]))%97;return r===1}
document.querySelectorAll('input[data-nrb]').forEach(function(i){var o=document.getElementById(i.dataset.nrb);function f(){
var v=i.value.replace(/[\\s-]/g,'').replace(/^PL/i,'');if(v!==i.value)i.value=v;var ok=/^\\d{26}$/.test(v)&&nrbOk(v);
o.textContent=!v?'':ok?'✓ 26 cyfr, suma kontrolna OK · końcówka '+v.slice(-6):/\\D/.test(v)?'tylko cyfry (PL, spacje i myślniki usuwamy)':v.length+'/26 cyfr'+(v.length===26?' – zła suma kontrolna':'');
o.className='nrb-i'+(ok?' ok':v?' zle':'');i.setCustomValidity(v&&!ok?'Numer rachunku: 26 cyfr NRB z poprawną sumą kontrolną':'')}
i.addEventListener('input',f);f()});
document.querySelectorAll('input[type=file][data-do]').forEach(function(i){i.addEventListener('change',function(){
var f=i.files&&i.files[0];if(!f)return;var r=new FileReader();r.onload=function(){document.getElementById(i.dataset.do).value=String(r.result)};r.readAsText(f)})});
var m=document.querySelectorAll('input[name=metoda]');function pokaz(){var c=document.querySelector('input[name=metoda]:checked');
document.querySelectorAll('[data-metoda]').forEach(function(e){e.hidden=!c||e.dataset.metoda!==c.value})}m.forEach(function(x){x.addEventListener('change',pokaz)});pokaz();`;

/**
 * Strony sejfu: 'zamkniety' – hasło do sejfu (po restarcie Node-RED), 'brak' – utworzenie sejfu,
 * 'zarzadzaj' – zamknij / zmień hasło / usuń.
 */
const GOV_PODPIS = 'https://www.gov.pl/web/gov/podpisz-dokument-elektronicznie-wykorzystaj-podpis-zaufany';

/** Sekcja „certyfikat z kluczem z sejfu”: logowanie certyfikatem z sejfu albo dokumentem podpisanym poza Node-RED. */
function sekcjaCertyfikatu(opis, adresPodpisu, otworz = '', komunikaty = '') {
  const zCertem = !!(opis && opis.podmiot);
  const zTokenem = !!(opis && opis.token);
  const uniewaznij = zCertem
    ? '<label class="ch"><input type="checkbox" name="uniewaznijStary" value="1" checked> Unieważnij obecny certyfikat (jego plik .key mógł zostać skopiowany)</label>'
    : '';
  const logujCertem = zTokenem
    ? '<label class="ch"><input type="checkbox" name="logujCertyfikatem" value="1"> Loguj się nowym certyfikatem zamiast tokena (niezalecane – token z samym przeglądaniem faktur daje mniej uprawnień)</label>'
    : '';
  const haslo = (id) => `<label for="${id}">Hasło do sejfu</label><input type="password" id="${id}" name="hasloSejfu" autocomplete="current-password" required>`;
  const tu = (droga) => (otworz === droga ? ' open' : '');
  return `<details class="sek"${otworz ? ' open' : ''}><summary>Certyfikat KSeF z kluczem wygenerowanym w sejfie</summary>${komunikaty}
<p class="rada"><b>Zalecane jest logowanie tokenem KSeF</b> – osobnym, tylko z uprawnieniem przeglądania faktur. Jeśli wolisz certyfikat: klucz prywatny powstaje tutaj, w sejfie, i nigdy go nie opuszcza – do KSeF idzie tylko wniosek (CSR), a wraca gotowy certyfikat. Nie ma pliku .key, który ktoś mógłby skopiować.</p>
<p class="rada">KSeF przyjmuje wniosek tylko po logowaniu <b>podpisem</b>: certyfikatem KSeF, Profilem Zaufanym albo podpisem kwalifikowanym – nie tokenem. Certyfikat dostaje osoba, która się podpisała (PESEL / NIP), z jej uprawnieniami w KSeF.</p>
${
  zCertem
    ? `<details class="sek2"${tu('sejf')}><summary>Odnów certyfikatem, który jest w sejfie</summary><form method="post" autocomplete="off" class="cz"><input type="hidden" name="akcja" value="sejf-certyfikat"><input type="hidden" name="zrodlo" value="sejf">
<p class="rada">Logowanie obecnym certyfikatem z sejfu, nowy klucz EC P-256, wniosek do KSeF – do 2 minut.</p>
${haslo('c-h1')}${uniewaznij}${logujCertem}<button type="submit">Wygeneruj klucz i poproś o nowy certyfikat</button></form></details>`
    : ''
}
<details class="sek2"${tu('podpis')}><summary>Podpisz dokument Profilem Zaufanym albo podpisem kwalifikowanym</summary>
<form method="post" autocomplete="off" class="cz"><input type="hidden" name="akcja" value="sejf-certyfikat"><input type="hidden" name="zrodlo" value="podpis">
<ol class="rada"><li><a href="${esc(adresPodpisu)}">Pobierz dokument do podpisu</a> (AuthTokenRequest.xml) – ważny <b>10 minut</b>.</li>
<li>Podpisz go <a href="${GOV_PODPIS}" target="_blank" rel="noopener noreferrer">Profilem Zaufanym na gov.pl</a> albo podpisem kwalifikowanym (XAdES, podpis wewnętrzny).</li>
<li>Wgraj podpisany plik i podaj hasło do sejfu.</li></ol>
<label for="c-x">Podpisany plik</label><textarea id="c-x" name="xmlPodpisany" spellcheck="false" placeholder="&lt;AuthTokenRequest …&gt; z podpisem" required></textarea>
<input type="file" class="plik" accept=".xml,.xades" data-do="c-x" aria-label="Podpisany plik">
${haslo('c-h2')}${uniewaznij}${logujCertem}<button type="submit">Poproś KSeF o certyfikat</button></form></details></details>`;
}

/**
 * Pola: token albo certyfikat + klucz (z plikami) – tworzenie sejfu i wymiana zawartości.
 * zUstawien: { metoda } – w ustawieniach węzła został token / certyfikat ze starszej wersji: pierwsza opcja (zaznaczona)
 * przenosi go do sejfu jednorazowo.
 */
const polaLogowania = (zUstawien = null) => `<div class="wybor">${
  zUstawien ? `<label><input type="radio" name="metoda" value="ustawienia" checked> ${zUstawien.metoda === 'cert' ? 'certyfikat' : 'token'} z ustawień węzła</label>` : ''
}<label><input type="radio" name="metoda" value="token"${zUstawien ? '' : ' checked'}> token KSeF</label><label><input type="radio" name="metoda" value="cert"> certyfikat KSeF (.crt + .key)</label></div>
${
  zUstawien
    ? `<div data-metoda="ustawienia"><p class="rada">W ustawieniach węzła jest ${zUstawien.metoda === 'cert' ? 'certyfikat KSeF z kluczem' : 'token KSeF'} ze starszej wersji. <b>Przeniesiemy go do sejfu jednorazowo</b> i usuniemy z ustawień Node-RED (z pliku <code>flows_cred.json</code> zniknie przy najbliższym wdrożeniu). Leżał tam jawnie – mógł trafić do kopii zapasowych, więc najlepiej potem wygenerować w KSeF nowy token i wymienić go w sejfie.</p></div>\n`
    : ''
}<div data-metoda="token"${zUstawien ? ' hidden' : ''}><label for="s-token">Token KSeF</label><input type="password" id="s-token" name="token" autocomplete="off" spellcheck="false">
<p class="rada">Najbezpieczniej: osobny token tylko z uprawnieniem <b>przeglądanie faktur</b> – jego wyciek nie pozwoli wystawiać faktur.</p></div>
<div data-metoda="cert" hidden><label for="s-cert">Certyfikat (.crt / .pem)</label><textarea id="s-cert" name="cert" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----"></textarea>
<input type="file" class="plik" accept=".crt,.cer,.pem" data-do="s-cert" aria-label="Plik certyfikatu">
<label for="s-klucz">Klucz prywatny (.key)</label><textarea id="s-klucz" name="klucz" spellcheck="false" placeholder="-----BEGIN ENCRYPTED PRIVATE KEY-----"></textarea>
<input type="file" class="plik" accept=".key,.pem" data-do="s-klucz" aria-label="Plik klucza">
<label for="s-hk">Hasło klucza (jeśli jest)</label><input type="password" id="s-hk" name="hasloKlucza" autocomplete="off"></div>`;

function stronaSejfu(rodzaj, { tytul, opis = null, blad = '', ok = '', powrot = '', nonce = '', adresPodpisu = '', otworz = '', zUstawien = null, konto = '', podpowiedzKonta = '' } = {}) {
  const komunikaty = `${blad ? `<p class="err">${esc(blad)}</p>` : ''}${ok ? `<p class="ok">${esc(ok)}</p>` : ''}`;
  if (rodzaj === 'zamkniety') {
    return szkielet(
      tytul,
      `<form class="card login" method="post"><input type="hidden" name="akcja" value="sejf-otworz">
<h1>🔒 Sejf zamknięty</h1><p class="sub">Po restarcie Node-RED dane logowania do KSeF i zapisane faktury są zaszyfrowane. Podaj hasło do sejfu – do tego czasu faktury nie są sprawdzane ani pokazywane.</p>
${opisSejfu(opis)}<input type="password" name="hasloSejfu" autocomplete="current-password" autofocus required minlength="1" aria-label="Hasło do sejfu" placeholder="Hasło do sejfu">
${komunikaty}<button type="submit">Otwórz sejf</button></form>`,
    );
  }
  if (rodzaj === 'brak') {
    return szkielet(
      tytul,
      `<form class="card sejf" method="post" autocomplete="off"><input type="hidden" name="akcja" value="sejf-utworz">
<h1>Utwórz sejf</h1>
<p class="sub">Token albo certyfikat KSeF trafia tylko do pliku zaszyfrowanego Twoim hasłem. W sejfie jest też klucz, którym szyfrujemy faktury zapisane na dysku. Hasła nie zapisujemy nigdzie – po każdym restarcie Node-RED strona poprosi o nie, a do tego czasu węzeł nie łączy się z KSeF.</p>
${polaLogowania(zUstawien)}
<fieldset><legend>Rachunek do przelewów (opcjonalnie)</legend><label for="s-konto">Twój rachunek – z niego płacisz faktury (NRB)</label>
<input type="password" id="s-konto" name="rachunek" data-nrb="s-konto-i" inputmode="numeric" autocomplete="off" data-lpignore="true" data-1p-ignore spellcheck="false" placeholder="wklej numer – PL, spacje i myślniki usuniemy"><span class="nrb-i" id="s-konto-i" aria-live="polite"></span>
<p class="rada">Potrzebny do pliku przelewów (import paczki w banku). Trafia do sejfu – na stronie widać potem tylko 6 ostatnich cyfr. Można dodać później w 🔓 Sejf.</p></fieldset>
<fieldset><legend>Hasło do sejfu</legend><label for="s-h1">Hasło (co najmniej 10 znaków)</label><input type="password" id="s-h1" name="hasloSejfu" autocomplete="new-password" required minlength="10">
<label for="s-h2">Powtórz hasło</label><input type="password" id="s-h2" name="hasloSejfu2" autocomplete="new-password" required minlength="10">
<p class="rada">Zapisz je w menedżerze haseł. Bez niego sejfu nie da się otworzyć – trzeba go usunąć i utworzyć od nowa.</p></fieldset>
${komunikaty}<button type="submit">Zaszyfruj i zapisz w sejfie</button></form>${nonce ? `<script nonce="${esc(nonce)}">${SKRYPT_PLIKOW}</script>` : ''}`,
    );
  }
  // zarządzanie otwartym sejfem – po jednej rozwijanej sekcji, żeby nie było wszystkiego naraz
  // komunikat (błąd / ok) trafia do sekcji, której dotyczy – ta jedna jest rozwinięta
  const [sekcja, droga = ''] = String(otworz || '').split(':');
  const sek = (klucz, tytulSekcji, tresc, klasa = '') =>
    `<details class="sek${klasa}"${sekcja === klucz ? ' open' : ''}><summary>${tytulSekcji}</summary>${sekcja === klucz ? komunikaty : ''}${tresc}</details>`;
  return szkielet(
    tytul,
    `<div class="card sejf"><h1>🔓 Sejf otwarty</h1><p class="sub">Dane logowania do KSeF i klucz do zapisanych faktur są w pamięci Node-RED do restartu albo do zamknięcia sejfu.</p>${opisSejfu(opis, konto)}
${sekcja ? '' : komunikaty}
<form method="post" class="zam"><input type="hidden" name="akcja" value="sejf-zamknij"><button type="submit">🔒 Zamknij sejf teraz</button>
<span class="rada">węzeł przestanie łączyć się z KSeF, aż ktoś poda hasło</span></form>
${sek(
  'konto',
  `Rachunek do przelewów${konto ? ` <span class="sk">${esc(koncowkaKonta(konto))}</span>` : ' <span class="sk sk-b">nie dodany</span>'}`,
  `<form method="post" autocomplete="off"><input type="hidden" name="akcja" value="sejf-konto">
<p class="rada">Rachunek, z którego płacisz faktury – trafia do pliku przelewów (import paczki w banku). Jest tylko w sejfie; na stronie widać 6 ostatnich cyfr.${
    ''
  } Numer nie jest pokazywany – po wklejeniu sprawdzamy 26 cyfr i sumę kontrolną.</p>
<label for="k-nr">${konto ? 'Nowy numer rachunku' : 'Numer rachunku'} (NRB, 26 cyfr)</label><input type="password" id="k-nr" name="rachunek" data-nrb="k-nr-i" inputmode="numeric" autocomplete="off" data-lpignore="true" data-1p-ignore spellcheck="false" placeholder="wklej numer – PL, spacje i myślniki usuniemy"><span class="nrb-i" id="k-nr-i" aria-live="polite"></span>${
    !konto && podpowiedzKonta
      ? `<label class="ch"><input type="checkbox" name="zFaktur" value="1"> albo użyj rachunku z Twoich faktur sprzedaży (${esc(koncowkaKonta(podpowiedzKonta))})</label>`
      : ''
  }
<label for="k-h">Hasło do sejfu</label><input type="password" id="k-h" name="hasloSejfu" autocomplete="current-password" required>
<button type="submit">${konto ? 'Zmień numer rachunku' : 'Dodaj rachunek'}</button>${konto ? ' <button type="submit" name="usun" value="1" formnovalidate class="uw">Usuń rachunek z sejfu</button>' : ''}</form>`,
)}
${sek(
  'haslo',
  'Zmień hasło do sejfu',
  `<form method="post" autocomplete="off"><input type="hidden" name="akcja" value="sejf-zmien">
<label for="z-s">Obecne hasło</label><input type="password" id="z-s" name="hasloSejfu" autocomplete="current-password" required>
<label for="z-n1">Nowe hasło (co najmniej 10 znaków)</label><input type="password" id="z-n1" name="noweHaslo" autocomplete="new-password" required minlength="10">
<label for="z-n2">Powtórz nowe hasło</label><input type="password" id="z-n2" name="noweHaslo2" autocomplete="new-password" required minlength="10">
<button type="submit">Zmień hasło</button></form>`,
)}
${sek(
  'wymien',
  'Wymień token albo certyfikat',
  `<form method="post" autocomplete="off"><input type="hidden" name="akcja" value="sejf-wymien">
<p class="rada">Np. nowy token po unieważnieniu starego. Hasło do sejfu zostaje to samo.${opis && opis.kluczZSejfu ? ' Certyfikat z kluczem wygenerowanym w sejfie zostaje w zapasie, gdy wpiszesz nowy token.' : ''}</p>${polaLogowania()}
<label for="w-h">Hasło do sejfu</label><input type="password" id="w-h" name="hasloSejfu" autocomplete="current-password" required>
<button type="submit">Zapisz w sejfie</button></form>`,
)}
${adresPodpisu ? sekcjaCertyfikatu(opis, adresPodpisu, sekcja === 'certyfikat' ? droga || 'podpis' : '', sekcja === 'certyfikat' ? komunikaty : '') : ''}
${sekcja === 'certyfikat' && !adresPodpisu ? komunikaty : ''}
${sek(
  'usun',
  'Usuń sejf',
  `<form method="post" autocomplete="off"><input type="hidden" name="akcja" value="sejf-usun">
<p class="rada">Usuwa zaszyfrowany plik z tokenem / certyfikatem <b>i zaszyfrowane faktury</b> (dziennik, odhaczenia „zapłacona”, plany przelewów, XML) – bez klucza z sejfu nie da się ich już otworzyć. Potem można utworzyć sejf od nowa; faktury pobierzemy z KSeF jeszcze raz (pierwsze sprawdzenie bez SMS).</p>
<label for="u-h">Hasło do sejfu</label><input type="password" id="u-h" name="hasloSejfu" autocomplete="current-password" required>
<label class="ch"><input type="checkbox" name="potwierdz" value="1" required> Tak, usuń sejf</label><button type="submit" class="uw">Usuń sejf</button></form>`,
  ' sek-uw',
)}
${powrot ? `<p class="rada"><a href="${esc(powrot)}">← wróć do faktur</a></p>` : ''}</div>${nonce ? `<script nonce="${esc(nonce)}">${SKRYPT_PLIKOW}</script>` : ''}`,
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

const SKRYPT_PLIKU = `(function(){var pp=document.getElementById('pp');
var fz=document.querySelectorAll('input.fz-c');function filtr(on){document.body.classList.toggle('bez-zapl',on);fz.forEach(function(c){c.checked=on});
try{localStorage.setItem('afyaKsefBezZapl',on?'1':'')}catch(e){}
if(on)document.querySelectorAll('.pz.zapl input[form=pp],tr.zplan input[form=pp]').forEach(function(i){if(i.checked){i.checked=false;i.dispatchEvent(new Event('change',{bubbles:true}))}})}
fz.forEach(function(c){c.addEventListener('change',function(){filtr(c.checked)})});try{if(localStorage.getItem('afyaKsefBezZapl')==='1')filtr(true)}catch(e){}
if(!pp)return;
var ukryta=function(i){return document.body.classList.contains('bez-zapl')&&!!i.closest('.pz.zapl,tr.zplan')};
var pola=function(){return document.querySelectorAll('input[form=pp][name=ksef]')};
var d=pp.querySelector('input[name=data]'),rek=pp.querySelector('.pp-rek'),dzis=d?d.min:'',recznie=false;
function pl(v){return v}
function dzienTyg(v){return(new Date(v+'T12:00:00Z').getUTCDay()+6)%7}
if(d)d.addEventListener('input',function(){recznie=true;opisz()});
var pierwsza=null;
function opisz(){if(!rek)return;if(!pierwsza){rek.hidden=true;return}rek.hidden=false;var t=pierwsza.t,txt;
if(t<dzis)txt='⚠ Pierwsza płatność ('+pierwsza.n+') była do '+pl(t)+' – jest po terminie, rekomendujemy przelew <b>dziś</b>.';
else{txt='Rekomendujemy <b>'+pl(t)+'</b> – termin pierwszej płatności, która musi wyjść ('+pierwsza.n+').';var w=dzienTyg(t);if(w>4)txt+=' To '+(w===5?'sobota':'niedziela')+' – bank wyśle przelew w poniedziałek, więc rozważ piątek.'}
if(recznie&&d.value!==(t<dzis?dzis:t))txt+=' <button type="button" class="pp-rb2">wróć do rekomendacji</button>';rek.innerHTML=txt}
function sugeruj(){pierwsza=null;pola().forEach(function(i){if(i.checked&&i.dataset.termin&&(!pierwsza||i.dataset.termin<pierwsza.t))pierwsza={t:i.dataset.termin,n:i.dataset.numer||''}});
if(d&&!recznie)d.value=pierwsza?(pierwsza.t<dzis?dzis:pierwsza.t):dzis;opisz()}
if(rek)rek.addEventListener('click',function(e){if(e.target.classList.contains('pp-rb2')){recznie=false;sugeruj()}});
function ileF(n){return n+(n===1?' fakturę':n%10>=2&&n%10<=4&&(n%100<10||n%100>=20)?' faktury':' faktur')}
function kwotaT(g){return(g/100).toFixed(2).replace('.',',').replace(/\\B(?=(\\d{3})+(?!\\d))/g,' ')}
var nb=(pp.querySelector('.pp-nb [aria-pressed=true]')||{}).dataset;nb=nb?nb.nb:'brutto';try{var nbz=localStorage.getItem('afyaKsefWartosc');if(nbz==='netto'||nbz==='brutto')nb=nbz}catch(e){}
pp.querySelectorAll('.pp-nb button').forEach(function(b){b.addEventListener('click',function(){nb=b.dataset.nb;try{localStorage.setItem('afyaKsefWartosc',nb)}catch(e){}licz()})});
function licz(){var s=0,n=0,sn=0,sb=0,byly={};pola().forEach(function(i){if(i.checked&&!byly[i.value]){byly[i.value]=1;n++;s+=Math.round(parseFloat(i.dataset.kw||'0')*100);sn+=Math.round(parseFloat(i.dataset.netto||'0')*100);sb+=Math.round(parseFloat(i.dataset.brutto||'0')*100)}});
var fv=nb==='netto'?sn:sb;pp.querySelectorAll('.pp-nb button').forEach(function(b){b.setAttribute('aria-pressed',b.dataset.nb===nb?'true':'false')});
pp.querySelector('.pp-rdz').textContent=kwotaT(s)+' zł';pp.querySelector('.pp-rfv').textContent=kwotaT(fv)+' zł';
var roz=pp.querySelector('.pp-roz');roz.hidden=!(nb==='brutto'&&n&&s!==sb);if(!roz.hidden)roz.textContent=(s>sb?'do zapłaty więcej o ':'do zapłaty mniej o ')+kwotaT(Math.abs(s-sb))+' zł';
pp.hidden=!n;if(!n){var o0=pp.querySelector('details');if(o0)o0.open=false}
var su=pp.querySelector('.pp-suma');if(su)su.innerHTML=n?'Do pliku: <b>'+ileF(n)+'</b> · do zapłaty łącznie <b>'+kwotaT(s)+' PLN</b> · wartość FV '+nb+' <b>'+kwotaT(fv)+' PLN</b>':'Nic nie zaznaczono – dodaj faktury przyciskiem „＋ Do paczki przelewów”.';
var bt=pp.querySelector('.pp-wyslij');if(bt)bt.textContent=n?'Pobierz plik przelewów · '+ileF(n)+' · '+kwotaT(s)+' PLN':'Pobierz plik przelewów';
pp.querySelector('.pp-info').textContent=n?('Zaznaczono '+ileF(n)):'Zaznacz faktury „do paczki przelewów”';
var w=pp.querySelector('.pp-wyslij');if(w)w.disabled=!n;sugeruj()}
document.addEventListener('change',function(e){var t=e.target;if(!t.getAttribute||t.getAttribute('form')!=='pp')return;
pola().forEach(function(i){if(i!==t&&i.value===t.value)i.checked=t.checked});licz()});
document.addEventListener('afya-podmiana',function(){licz()});
pp.querySelector('.pp-czysc').addEventListener('click',function(){pola().forEach(function(i){i.checked=false});licz()});
document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a.pp-sek');if(!a)return;e.preventDefault();
var lista=(a.dataset.ksef||'').split(' ');pola().forEach(function(i){if(lista.indexOf(i.value)>=0&&!ukryta(i))i.checked=true});licz()});
pp.querySelector('.pp-wsz').addEventListener('click',function(){var l=[].filter.call(pola(),function(i){return!ukryta(i)}),wl=l.some(function(i){return!i.checked});l.forEach(function(i){i.checked=wl});licz()});
var ok=pp.querySelector('details');if(ok)ok.addEventListener('toggle',function(){if(ok.open&&d){try{d.focus()}catch(e){}}});
pp.addEventListener('submit',function(e){if(!window.fetch||!window.URL)return;e.preventDefault();var b=pp.querySelector('.pp-blad');b.hidden=true;
var btn=pp.querySelector('.pp-wyslij');if(!btn)return;btn.disabled=true;
var fd=new FormData(pp);fetch(pp.action,{method:'POST',body:new URLSearchParams(fd),headers:{Accept:'application/xml, text/csv, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/json'},credentials:'same-origin'})
.then(function(r){if(!r.ok)return r.json().then(function(j){throw new Error(j.blad||'Nie udało się')},function(){throw new Error('Nie udało się ('+r.status+')')});
var m=/filename="([^"]+)"/.exec(r.headers.get('Content-Disposition')||'');return r.blob().then(function(x){var a=document.createElement('a');
a.href=URL.createObjectURL(x);a.download=m?m[1]:'przelewy.xml';document.body.appendChild(a);a.click();setTimeout(function(){URL.revokeObjectURL(a.href);a.remove()},900);
pytaj(m?m[1]:'przelewy.xml',fd)})})
.catch(function(err){b.textContent=err.message;b.hidden=false;btn.disabled=false})});
var py=pp.querySelector('.pp-pyt'),zbior=null;
function pytaj(plik,fd){zbior=fd;var n=fd.getAll('ksef').length,s=0;pola().forEach(function(i){if(i.checked)s+=Math.round(parseFloat(i.dataset.kw||'0')*100)});
pp.querySelector('.pp-pyt-t').innerHTML='✓ Plik <b>'+plik.replace(/[<>&"]/g,'')+'</b> gotowy ('+ileF(n)+' · '+kwotaT(s)+' PLN). Oznaczyć te faktury jako <b>zaplanowane do zapłaty na '+fd.get('data')+'</b>?';
py.hidden=false;var w=pp.querySelector('.pp-wyslij');if(w){w.disabled=false;w.hidden=true}py.querySelector('.pp-tak').focus()}
if(py){py.querySelector('.pp-nie').addEventListener('click',function(){py.hidden=true;var w=pp.querySelector('.pp-wyslij');if(w)w.hidden=false});
py.querySelector('.pp-tak').addEventListener('click',function(){if(!zbior)return;var t=this;t.disabled=true;zbior.set('akcja','zaplanuj-wiele');
fetch(pp.action,{method:'POST',body:new URLSearchParams(zbior),headers:{Accept:'application/json'},credentials:'same-origin'})
.then(function(r){return r.json().then(function(j){if(!r.ok||!j.ok)throw new Error(j.blad||'Nie udało się');location.reload()})})
.catch(function(err){var b=pp.querySelector('.pp-blad');b.textContent=err.message;b.hidden=false;t.disabled=false})})}licz()})();`;

const SKRYPT = `(function(){function z(t){var a=document.createElement('textarea');a.value=t;a.setAttribute('readonly','');
a.style.position='fixed';a.style.top='-1000px';document.body.appendChild(a);a.select();var r=false;
try{r=document.execCommand('copy')}catch(e){}document.body.removeChild(a);return r}
function ok(b){b.classList.add('ok');clearTimeout(b._t);b._t=setTimeout(function(){b.classList.remove('ok')},1300)}
document.addEventListener('click',function(e){var b=e.target.closest('[data-c]');if(!b)return;var t=b.getAttribute('data-c');
if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(t).then(function(){ok(b)},function(){if(z(t))ok(b)})}
else if(z(t))ok(b)});
function zamien(el,html){if(!el||!html)return null;var t=document.createElement('template');t.innerHTML=html.trim();var n=t.content.firstElementChild;if(n)el.replaceWith(n);return n}
function podmien(j){setTimeout(function(){document.dispatchEvent(new Event('afya-podmiana'))},0);var tr=document.getElementById('k-'+j.ksef);if(tr){var lp=tr.querySelector('.lp');var n=zamien(tr,j.wiersz);if(n&&lp&&n.querySelector('.lp'))n.querySelector('.lp').textContent=lp.textContent}
var k=document.getElementById('p-'+j.ksef);if(k)zamien(k,j.karta);var kf=document.querySelector('.kafle');if(kf)zamien(kf,j.kafle);
var ile=document.querySelector('#przelewy .ile');if(ile&&j.przelewyIle)ile.innerHTML=j.przelewyIle;
var za=document.querySelector('#'+(j.zalegleId||'zalegle')+' .ile');if(za&&j.zalegleIle)za.innerHTML=j.zalegleIle}
document.addEventListener('submit',function(e){var f=e.target;if(!f.classList||!window.fetch)return;var plan=f.classList.contains('zpl');
if(!plan&&!f.classList.contains('zf'))return;e.preventDefault();
var ksef=f.querySelector('[name=ksef]').value,dane=new URLSearchParams(new FormData(f));
if(e.submitter&&e.submitter.name)dane.set(e.submitter.name,e.submitter.value);
if(!plan){var nowa=f.querySelector('[name=wartosc]').value==='1';
['k-','p-'].forEach(function(p){var el=document.getElementById(p+ksef);if(el)el.classList.toggle('zap',nowa)});
document.querySelectorAll('form.zf').forEach(function(x){if(x.querySelector('[name=ksef]').value===ksef){var b=x.querySelector('button');if(b){b.disabled=true;b.classList.toggle('on',nowa)}}})}
else f.querySelectorAll('button').forEach(function(b){b.disabled=true});
fetch(f.getAttribute('action')||location.href,{method:'POST',credentials:'same-origin',headers:{'Accept':'application/json','Content-Type':'application/x-www-form-urlencoded'},
body:dane.toString()}).then(function(r){if(!r.ok)throw r.status;return r.json()}).then(podmien).catch(function(){f.submit()})})})();`;

const kw = (v, waluta) => `${kwotaTekst(v)}${waluta && waluta !== 'PLN' ? ` ${esc(waluta)}` : ''}`;

/** Kolumny kwot wg ustawienia: netto / brutto / oba (netto, VAT, brutto). */
const kolumny = (tryb) => (tryb === 'brutto' ? ['brutto'] : tryb === 'oba' ? ['netto', 'vat', 'brutto'] : ['netto']);
const NAGLOWKI = { netto: 'Netto', vat: 'VAT', brutto: 'Brutto' };

/** Czy zapłacona: wg faktury (XML: Zaplacono) albo odhaczona na stronie. */
function stanZaplaty(f, zaplacone = {}, dzis = dzisWarszawa()) {
  if (f.platnosc && f.platnosc.zaplacono) return { zaplacona: true, zrodlo: 'faktura', czas: f.platnosc.dataZaplaty || '', plan: '' };
  const w = wpisZaplaty(zaplacone[f.ksef], dzis);
  if (w.zaplacona) return { zaplacona: true, zrodlo: w.zPlanu ? 'plan' : 'strona', czas: w.czas, plan: w.plan };
  return { zaplacona: false, zrodlo: '', czas: '', plan: w.plan };
}

const termin = (f) => (f.platnosc && f.platnosc.termin) || '';

/** Kolejność: data wystawienia albo termin płatności (bez terminu na końcu). */
function sortuj(lista, sort) {
  if (sort !== 'termin') return lista;
  return [...lista].sort((a, b) => (termin(a) || '9999').localeCompare(termin(b) || '9999') || (a.data || '').localeCompare(b.data || ''));
}

/** Odhaczenie „zapłacona” – formularz POST na ten sam adres (bez JavaScriptu). */
function przelacznik(f, ctx, { duzy = false } = {}) {
  const z = stanZaplaty(f, ctx.zaplacone, ctx.dzis);
  if (z.zrodlo === 'faktura') {
    return duzy
      ? ''
      : `<span class="zb on" title="${f.rodzaj === 'przychod' ? 'otrzymana' : 'zapłacona'} – według faktury${z.czas ? ` (${esc(dataPl(z.czas))})` : ''}"><span class="ik"></span><span class="zb-t">${f.rodzaj === 'przychod' ? 'otrzymana' : 'zapłacona'} wg faktury</span></span>`;
  }
  const slowo = f.rodzaj === 'przychod' ? 'otrzymana' : 'zapłacona';
  const tytul = z.zaplacona
    ? z.zrodlo === 'plan'
      ? `${slowo} – przelew zaplanowany na ${dataPl(z.plan)} – kliknij, żeby cofnąć`
      : `${slowo} (odhaczona ${czasPl(z.czas)}) – kliknij, żeby cofnąć`
    : `odhacz: ${f.rodzaj === 'przychod' ? 'pieniądze otrzymane' : 'zapłacona'}`;
  // kółko z ptaszkiem (CSS) – puste: do odhaczenia, zielone z ✓: zapłacona / otrzymana
  const biernik = slowo === 'zapłacona' ? 'zapłaconą' : 'otrzymaną';
  const napis = z.zaplacona ? `Odznacz jako ${biernik}` : `Oznacz jako ${biernik}`;
  const przycisk = duzy
    ? `<button type="submit" class="pzb${z.zaplacona ? ' on' : ''}" title="${esc(tytul)}"><span class="ik"></span>${napis}</button>`
    : `<button type="submit" class="zb${z.zaplacona ? ' on' : ''}" title="${esc(tytul)}"><span class="ik"></span><span class="zb-t">${z.zaplacona ? `${slowo} · odznacz` : napis}</span></button>`;
  return `<form method="post" action="${esc(ctx.adres({}))}" class="zf"><input type="hidden" name="akcja" value="zaplacono">` +
    `<input type="hidden" name="ksef" value="${esc(f.ksef)}"><input type="hidden" name="wartosc" value="${z.zaplacona ? 0 : 1}">${przycisk}</form>`;
}

/** Plan przelewu na dzień (koszty): data + Zaplanuj; zaplanowany – zmień albo usuń. Po tym dniu = zapłacona. */
function planPrzelewu(f, ctx) {
  const z = stanZaplaty(f, ctx.zaplacone, ctx.dzis);
  if (f.rodzaj !== 'koszt' || z.zaplacona) return '';
  const t = termin(f);
  const domyslna = z.plan || (t && t >= ctx.dzis ? t : ctx.dzis);
  const pola = `<input type="hidden" name="akcja" value="zaplanuj"><input type="hidden" name="ksef" value="${esc(f.ksef)}">`;
  const data = `<input type="date" name="data" value="${esc(domyslna)}" min="${esc(ctx.dzis)}" required aria-label="Dzień przelewu">`;
  if (z.plan) {
    return `<form method="post" action="${esc(ctx.adres({}))}" class="zpl na"><span class="pl-i">🗓 Przelew zaplanowany na <b>${esc(dataPl(z.plan))}</b> – następnego dnia faktura będzie zapłacona</span>${pola}${data}<button type="submit">Zmień</button>` +
      `<button type="submit" name="data" value="" formnovalidate class="pl-x" title="Usuń plan przelewu">Usuń plan</button></form>`;
  }
  return `<form method="post" action="${esc(ctx.adres({}))}" class="zpl"><span class="pl-i">🗓 Zaplanuj przelew na</span>${pola}${data}<button type="submit">Zaplanuj</button></form>`;
}

/** Linki do faktury: podgląd do wydruku / PDF i plik XML. */
const linkiFaktury = (f, ctx) =>
  `<a href="${esc(ctx.adres({ pdf: f.ksef }))}" target="_blank" rel="noopener" title="Czytelna faktura – zapisz jako PDF">PDF</a> · ` +
  `<a href="${esc(ctx.adres({ xml: f.ksef }))}" target="_blank" rel="noopener" title="Plik XML z KSeF">XML</a>`;

/** Konto do przelewu pod nazwą sprzedawcy (tabela kosztów). */
function kontoKrotko(f) {
  const p = f.platnosc;
  if (!p) return '<span class="konto sub">konto: po pobraniu faktury z KSeF</span>';
  if (p.blad) return `<span class="konto uw" title="${esc(p.blad)}">konto: nie udało się pobrać faktury</span>`;
  const konta = (p.kontaFaktora || []).length ? p.kontaFaktora : p.konta || [];
  if (!konta.length) return `<span class="konto sub">${p.forma && p.forma !== 'przelew' ? esc(p.forma) : 'brak konta na fakturze'}</span>`;
  return konta
    .map((k) => `<span class="konto"><span class="cv nr">${esc(k.czytelny)}</span>${kop(k.nr, 'Kopiuj numer konta')}${k.poprawny ? '' : ' <span class="uw">(zła suma kontrolna)</span>'}</span>`)
    .join('');
}

/** „faktura 580,06 zł + obciążenia 1 128,40 zł (18 poz.) − odliczenia …” – skąd „do zapłaty” inne niż brutto. */
function opisRozliczenia(f, tryb = 'brutto') {
  const r = f.platnosc && f.platnosc.rozliczenie;
  const s = symbol(f.waluta);
  const poz = (n) => (n > 1 ? ` (${n} poz.)` : '');
  const czesci = [`faktura ${kwotaTekst(tryb === 'netto' ? f.netto : f.brutto)} ${s}${tryb === 'netto' ? ' netto' : ''}`];
  if (r && r.obciazenia) czesci.push(`+ obciążenia ${kwotaTekst(r.obciazenia)} ${s}${poz(r.ileObciazen)}`);
  if (r && r.odliczenia) czesci.push(`− odliczenia ${kwotaTekst(r.odliczenia)} ${s}${poz(r.ileOdliczen)}`);
  if (czesci.length === 1) {
    const dopl = doplataRozliczenia(f);
    czesci.push(`${dopl > 0 ? '+' : '−'} rozliczenie ${kwotaTekst(Math.abs(dopl))} ${s}`);
  }
  return czesci.join(' ');
}

/** Znaczek w tabeli: do zapłaty inna kwota niż wartość faktury (rozliczenie) albo nadpłata. */
function znaczekRozliczenia(f) {
  const nadpl = nadplata(f);
  if (nadpl !== null) {
    return `<span class="bd b-r" title="Na fakturze: kwota nadpłacona do rozliczenia – nic do zapłaty">nadpłata ${esc(kwotaTekst(nadpl))} – nic do zapłaty</span>`;
  }
  if (!doplataRozliczenia(f)) return '';
  return `<span class="bd b-r" title="${esc(`Rozliczenie na fakturze: ${opisRozliczenia(f)}`)}">do zapłaty ${esc(kwotaTekst(kwotaPrzelewu(f, 'brutto')))} ${esc(symbol(f.waluta))}</span>`;
}

/** Jeden wiersz tabeli (też do podmiany po odhaczeniu – bez przeładowania strony). */
function wierszTabeli(f, i, ctx, { kontrahent, koszty = false, kol }) {
  const { teraz, sep, dzis } = ctx;
  const nowa = f.otrzymana && teraz - Date.parse(f.otrzymana) < NOWA_GODZ * 3600 * 1000;
  const inne = inneKwoty(f);
  const z = stanZaplaty(f, ctx.zaplacone, ctx.dzis);
  const znaczki =
    (nowa ? '<span class="bd b-n" title="otrzymana w KSeF w ciągu ostatnich 48 godzin">nowa</span>' : '') +
    (f.typ && f.typ !== 'Vat' ? `<span class="bd b-k">${esc(TYPY[f.typ] || f.typ)}</span>` : '') +
    (inne.length ? `<span class="bd b-x" title="W opisie faktury jest inna kwota – sprawdź w PDF, ile zapłacić">⚠ w opisie ${esc(inne.map((k) => kwotaTekst(k)).join(', '))}</span>` : '') +
    znaczekRozliczenia(f);
  const t = termin(f);
  // stan w liście jak w kartach – wyraźny znaczek (beacon): zaplanowany przelew, po terminie, dziś, wkrótce, zapłacona
  const zn = znaczekTerminu(f, z, dzis);
  const status =
    zn.klasa === 'bc-ok' || zn.klasa === 'bc-brak'
      ? ''
      : `<span class="beacon beacon-m ${zn.klasa}"${z.plan && !z.zaplacona ? ' title="Przelew zaplanowany – następnego dnia faktura będzie zapłacona"' : ''}>${esc(zn.tekst)}</span>`;
  const kwoty = kol.map((k) => `<td class="n" data-l="${NAGLOWKI[k]}">${kwKop(f[k], f.waluta, sep)}</td>`).join('');
  return `<tr id="k-${esc(f.ksef)}"${z.zaplacona ? ' class="zap"' : z.plan ? ' class="zplan"' : ''}><td class="zc">${przelacznik(f, ctx)}${koszty ? doPaczki(f, ctx, { maly: true }) : ''}</td><td class="lp">${i + 1}</td>
<td class="d" data-l="Data wyst.">${esc(dataPl(f.data))}</td>
<td class="d" data-l="Termin">${t ? esc(dataPl(t)) : '–'}${status ? `<br>${status}` : ''}</td>
<td data-l="Faktura">${esc(f.numer)}${znaczki}<span class="lk">${linkiFaktury(f, ctx)}</span></td>
<td data-l="${kontrahent}">${esc(f.kontrahent || '–')}${f.nipKontrahenta ? `<span class="nip">NIP ${esc(f.nipKontrahenta)}</span>` : ''}${koszty && ctx.przelewy ? kontoKrotko(f) : ''}</td>
<td data-l="KSeF"><span class="ks" title="otrzymana w KSeF ${esc(czasPl(f.otrzymana))}">${esc(f.ksef)}</span>${kop(f.ksef, 'Kopiuj numer KSeF')}</td>${kwoty}</tr>`;
}

/**
 * Tabela faktur. zwijaj: zapłacone (koszty) / otrzymane (przychody) zwinięte pod paskiem „▸ Zapłacone · N” –
 * rozwijane bez JavaScriptu (checkbox + :has), w tej samej tabeli, więc kolumny się nie rozjeżdżają.
 * Nagłówki „Data wyst.” i „Termin” sortują (to samo co „Sortuj:” nad tabelami).
 */
function tabela(lista, sumyWalut, tryb, ctx, { kontrahent, koszty = false, zwijaj = false, id = '' }) {
  if (!lista.length) return '<p class="empty">Brak faktur w tym miesiącu.</p>';
  const kol = kolumny(tryb);
  const posortowane = sortuj(lista, ctx.sort);
  const zamknieta = (f) => zwijaj && stanZaplaty(f, ctx.zaplacone, ctx.dzis).zaplacona;
  const otwarte = posortowane.filter((f) => !zamknieta(f));
  const zamkniete = posortowane.filter(zamknieta);
  const wiersze = otwarte.map((f, i) => wierszTabeli(f, i, ctx, { kontrahent, koszty, kol }));
  const ukryte = zamkniete.map((f, i) => wierszTabeli(f, otwarte.length + i, ctx, { kontrahent, koszty, kol }));
  const idZw = `zw-${id || (koszty ? 'koszty' : 'przychody')}`;
  const pole = tryb === 'netto' ? 'netto' : 'brutto';
  const grupa = zamkniete.length
    ? `<tbody><tr class="zw-t"><td colspan="${7 + kol.length}"><input type="checkbox" class="zw-c" id="${idZw}"><label for="${idZw}"><span class="zw-p">▸</span>${
        koszty ? 'Zapłacone' : 'Otrzymane'
      } · ${ileFaktur(zamkniete.length)} · ${Object.entries(sumy(zamkniete)).map(([w, x]) => `${kwotaTekst(x[pole])} ${esc(symbol(w))}`).join(' + ')}<span class="zw-h">pokaż</span></label></td></tr></tbody>
<tbody class="zw">${ukryte.join('')}</tbody>`
    : '';
  const kotwica = id ? `#${id}` : koszty ? '#t-koszty' : '#t-przychody';
  const naglSortu = (wartosc, tekst) =>
    `<a class="so${ctx.sort === wartosc ? ' on' : ''}" href="${esc(ctx.adres({ s: wartosc }))}${kotwica}" title="Sortuj: ${wartosc ? 'termin płatności' : 'data wystawienia'}">${tekst}${ctx.sort === wartosc ? ' ▾' : ''}</a>`;
  const razem = Object.entries(sumyWalut).map(
    ([w, s]) =>
      `<tr class="razem"><td class="zc"></td><td class="lp"></td><td colspan="5">Razem${w !== 'PLN' ? ` ${esc(w)}` : ''} (${s.ile})</td>${kol
        .map((k) => `<td class="n" data-l="${NAGLOWKI[k]}">${kwKop(s[k], w, ctx.sep)}</td>`)
        .join('')}</tr>`,
  );
  const naglZn = grupa
    ? `<label for="${idZw}" class="so" title="Pokaż / ukryj ${koszty ? 'zapłacone' : 'otrzymane'}">✓</label>`
    : '✓';
  return `<div class="tw"><table><thead><tr><th title="${koszty ? 'zapłacona' : 'otrzymana'}">${naglZn}</th><th>Lp.</th><th>${naglSortu('', 'Data wyst.')}</th><th>${naglSortu('termin', 'Termin')}</th><th>Numer faktury</th><th>${kontrahent}</th><th>Numer KSeF</th>${kol
    .map((k) => `<th class="n">${NAGLOWKI[k]}</th>`)
    .join('')}</tr></thead><tbody>${wiersze.join('')}</tbody>${grupa}<tbody>${razem.join('')}</tbody></table></div>`;
}

/** Ile dni do terminu (ujemne = po terminie). Daty YYYY-MM-DD. */
const dniDo = (termin, dzis) => Math.round((Date.parse(`${termin}T00:00:00Z`) - Date.parse(`${dzis}T00:00:00Z`)) / 86400000);
const dni = (n) => `${n} ${n === 1 ? 'dzień' : 'dni'}`;

/** Znaczek „kiedy zapłacić”: PO TERMINIE / DZIŚ / jutro / za N dni / zapłacona. */
function znaczekTerminu(f, z, dzis) {
  if (z.zaplacona) {
    return { klasa: 'bc-zap', tekst: f.rodzaj === 'przychod' ? '✓ otrzymana' : `✓ zapłacona${z.zrodlo === 'plan' ? ` · przelew ${dataPl(z.plan)}` : ''}`, tlo: '' };
  }
  const t = termin(f);
  if (z.plan) {
    const poTerminie = t && z.plan > t;
    return { klasa: poTerminie ? 'bc-plan bc-plan-po' : 'bc-plan', tekst: `🗓 przelew ${z.plan === dzis ? 'dziś' : dataPl(z.plan)}${poTerminie ? ' · po terminie' : ''}`, tlo: ' plan' };
  }
  if (!t) return { klasa: 'bc-brak', tekst: 'bez terminu', tlo: '' };
  const n = dniDo(t, dzis);
  if (n < 0) return { klasa: 'bc-po', tekst: `po terminie · ${dni(-n)}`, tlo: ' po' };
  if (n === 0) return { klasa: 'bc-dzis', tekst: 'zapłać dziś', tlo: ' dzis' };
  if (n === 1) return { klasa: 'bc-wkrotce', tekst: 'jutro', tlo: '' };
  if (n <= 3) return { klasa: 'bc-wkrotce', tekst: `za ${dni(n)}`, tlo: '' };
  return { klasa: 'bc-ok', tekst: `za ${dni(n)}`, tlo: '' };
}

/** Karta przelewu: sprzedawca, data wystawienia, DUŻY termin + znaczek, kwota, tytuł, nr KSeF, konto – wszystko do skopiowania. */
function kartaPrzelewu(f, ctx) {
  const { trybPrzelewu, sep, dzis } = ctx;
  const p = f.platnosc || null;
  const kwota = kwotaPrzelewu(f, trybPrzelewu);
  const s = symbol(f.waluta);
  const z = stanZaplaty(f, ctx.zaplacone, ctx.dzis);
  const zn = znaczekTerminu(f, z, dzis);
  const t = termin(f);

  const wiersze = [];
  const dopl = doplataRozliczenia(f);
  const netto = trybPrzelewu === 'netto' ? ' netto' : '';
  wiersze.push(
    `<dt>${dopl ? `Do zapłaty${netto}` : `Kwota ${netto ? 'netto' : 'brutto'}`}</dt><dd><span class="duza cv">${esc(kwotaDoKopii(kwota, sep))}</span><span class="wal">${esc(s)}</span>${kop(kwotaDoKopii(kwota, sep), 'Kopiuj kwotę')}</dd>`,
  );
  if (dopl) wiersze.push(`<dt>Rozliczenie</dt><dd class="rozl">${esc(opisRozliczenia(f, trybPrzelewu))} = <b>${esc(kwotaTekst(kwota))} ${esc(s)}</b> – pozycje w PDF</dd>`);
  if (p && p.mpp) {
    wiersze.push(`<dt>VAT (MPP)</dt><dd><span class="cv tyt">${esc(kwotaDoKopii(f.vat, sep))}</span><span class="wal">${esc(s)}</span>${kop(kwotaDoKopii(f.vat, sep), 'Kopiuj kwotę VAT')}<span class="st">split payment</span></dd>`);
  }
  const tytulZKsef = `${f.numer} KSeF ${f.ksef}`;
  wiersze.push(
    `<dt>Tytuł</dt><dd><span class="tyt">${esc(f.numer)}</span>${kop(f.numer, 'Kopiuj tytuł przelewu')}` +
      `<br><button type="button" class="kp kpd" data-c="${esc(tytulZKsef)}" title="Kopiuj tytuł z numerem KSeF: ${esc(tytulZKsef)}">📋 Kopiuj tytuł + nr KSeF</button></dd>`,
  );
  wiersze.push(`<dt>Nr KSeF</dt><dd><span class="mono">${esc(f.ksef)}</span>${kop(f.ksef, 'Kopiuj numer KSeF')}</dd>`);
  const konta = p && p.kontaFaktora && p.kontaFaktora.length ? p.kontaFaktora : (p && p.konta) || [];
  if (!p) {
    wiersze.push('<dt>Konto</dt><dd class="sub">pojawi się po pobraniu faktury z KSeF (przy następnym sprawdzeniu)</dd>');
  } else if (p.blad) {
    wiersze.push(`<dt>Konto</dt><dd class="uw">nie udało się pobrać faktury: ${esc(p.blad)}</dd>`);
  } else if (konta.length) {
    konta.forEach((k, i) => {
      const etykieta = p.kontaFaktora && p.kontaFaktora.length ? 'Konto faktora' : konta.length > 1 ? `Konto ${i + 1}` : 'Konto';
      wiersze.push(
        `<dt>${etykieta}</dt><dd><span class="mono">${esc(k.czytelny)}</span>${kop(k.nr, 'Kopiuj numer konta')}` +
          `${k.bank || k.swift ? `<span class="bank">${esc([k.bank, k.swift && `SWIFT ${k.swift}`, k.opis].filter(Boolean).join(' · '))}</span>` : ''}` +
          `${k.poprawny ? '' : '<span class="bank uw">suma kontrolna numeru się nie zgadza – sprawdź na fakturze</span>'}</dd>`,
      );
    });
  } else {
    wiersze.push(`<dt>Konto</dt><dd class="sub">brak na fakturze${p.forma ? ` · forma płatności: ${esc(p.forma)}` : ''}</dd>`);
  }
  if (p && p.skonto) wiersze.push(`<dt>Skonto</dt><dd>${esc(p.skonto)}</dd>`);
  if (p && Array.isArray(p.uwagi) && p.uwagi.length) {
    // te same klucze (np. opis każdej pozycji: „ItemClassificationCode” × 30) – jedna linia: wartość ×N
    const grupy = new Map();
    p.uwagi
      .filter((u) => u.skad !== 'rozliczenie' && (u.skad !== 'stopka' || u.kwoty.length || u.oPlatnosci))
      .forEach((u) => {
        const k = `${u.skad}|${u.klucz}`;
        if (!grupy.has(k)) grupy.set(k, { klucz: u.klucz, wartosci: new Map() });
        const w = grupy.get(k).wartosci;
        w.set(u.tekst, (w.get(u.tekst) || 0) + 1);
      });
    const lista = [...grupy.values()].map(({ klucz, wartosci }) => {
      const tekst = [...wartosci].map(([t, ile]) => (ile > 1 ? `${t} ×${ile}` : t)).join(wartosci.size > 1 ? ', ' : '');
      return `<div>${klucz ? `<b>${esc(klucz)}:</b> ` : ''}${podswietl(tekst.length > 400 ? `${tekst.slice(0, 400)}…` : tekst)}</div>`;
    });
    const dlugie = lista.length > 1 || lista.some((l) => l.length > 160);
    // domyślnie 2 linijki i „…” – całość po kliknięciu „więcej” (karta nie zajmuje całego ekranu)
    if (lista.length) {
      wiersze.push(
        dlugie
          ? `<dt>Uwagi</dt><dd class="uwagi"><details class="uw-z"><summary><div class="uw-t">${lista.join('')}</div><span class="uw-w"><span class="uw-wi">… więcej ▾</span><span class="uw-zw">zwiń ▴</span></span></summary></details></dd>`
          : `<dt>Uwagi</dt><dd class="uwagi">${lista.join('')}</dd>`,
      );
    }
  }
  if (p && p.link && /^https?:\/\//i.test(p.link)) {
    wiersze.push(`<dt>Online</dt><dd><a href="${esc(p.link)}" target="_blank" rel="noopener noreferrer">zapłać przez link z faktury</a></dd>`);
  }
  const inne = inneKwoty(f);
  const alarm = inne.length
    ? `<div class="alarm">⚠ W opisie faktury jest inna kwota: <b>${esc(inne.map((k) => `${kwotaTekst(k)} ${symbol(f.waluta)}`).join(', '))}</b> – sprawdź w <a href="${esc(ctx.adres({ pdf: f.ksef }))}" target="_blank" rel="noopener">PDF</a>, ile zapłacić.</div>`
    : '';
  const czesciowo = p && p.czesciowo ? '<span class="st">zapłacona w części</span>' : '';
  return `<article class="pz${z.zaplacona ? ' zap' : z.plan ? ' zapl' : ''}" id="p-${esc(f.ksef)}">
<div class="pz-g"><div><h3>${esc(f.kontrahent || 'Sprzedawca')}</h3>${f.nipKontrahenta ? `<span class="nip">NIP ${esc(f.nipKontrahenta)}</span>` : ''}${
    ctx.widok && f.miesiac && f.miesiac < ctx.widok ? `<span class="bd b-r pz-m" title="Faktura z wcześniejszego miesiąca – jeszcze niezapłacona">z ${esc(zMiesiaca(f.miesiac))}</span>` : ''
  }</div><div class="pz-r">${doPaczki(f, ctx)}${kop(f.kontrahent || '', 'Kopiuj nazwę odbiorcy')}</div></div>
<div class="pz-t${z.zaplacona ? '' : zn.tlo}"><div><small>Wystawiona</small><span class="wyst">${esc(dataPl(f.data))}</span></div>
<div><small>Termin płatności</small><span class="term">${t ? esc(dataPl(t)) : '—'}</span></div><span class="beacon ${zn.klasa}">${esc(zn.tekst)}</span></div>
${alarm}<dl class="pz-f">${wiersze.join('')}</dl>
<div class="pz-d"><span>Faktura: ${linkiFaktury(f, ctx)} ${czesciowo}</span>${przelacznik(f, ctx, { duzy: true })}</div>${planPrzelewu(f, ctx)}</article>`;
}

/**
 * Zaznaczenie faktury do paczki przelewów (pole formularza #pp) – tylko niezapłacone PLN z polskim kontem.
 * maly: w wierszu listy; inaczej w rogu karty.
 */
function doPaczki(f, ctx, { maly = false } = {}) {
  if (!ctx.przelewy || f.rodzaj !== 'koszt') return '';
  const z = stanZaplaty(f, ctx.zaplacone, ctx.dzis);
  if (z.zaplacona) return '';
  // zaplanowany przelew – już nie do paczki (najpierw „Usuń plan” w karcie)
  if (z.plan) return maly ? '' : `<span class="pk pk-x pk-pl" title="Przelew już zaplanowany – usuń plan w karcie, żeby dodać fakturę do paczki">🗓 przelew zaplanowany</span>`;
  const p = przelewFaktury(f, ctx);
  if (!p.ok) return maly ? '' : `<span class="pk pk-x" title="Nie do paczki przelewów: ${esc(p.powod)}">🏦 bez paczki – ${esc(p.powod)}</span>`;
  return `<label class="pk${maly ? ' pk-m' : ''}" title="Zaznacz do paczki przelewów${p.mpp ? ' (split payment)' : ''}"><input type="checkbox" name="ksef" value="${esc(f.ksef)}" form="pp" data-kw="${esc(p.kwota)}" data-netto="${esc(Number(f.netto || 0).toFixed(2))}" data-brutto="${esc(Number(f.brutto || 0).toFixed(2))}" data-termin="${esc(termin(f))}" data-numer="${esc(f.numer)}"><span class="pk-n">＋ Do paczki przelewów</span><span class="pk-t">✓ W paczce przelewów</span></label>`;
}

/** Końcówka konta do pokazania – 6 ostatnich cyfr: „•••• 812874”. */
const koncowkaKonta = (nr) => (nr ? `•••• ${String(nr).slice(-6)}` : '');

/** Czy fakturę można dodać do paczki przelewów: koszt, niezapłacona, bez zaplanowanego przelewu, PLN z polskim kontem. */
function doWyboru(f, ctx) {
  if (f.rodzaj !== 'koszt') return false;
  const z = stanZaplaty(f, ctx.zaplacone, ctx.dzis);
  return !z.zaplacona && !z.plan && przelewFaktury(f, ctx).ok;
}

/** Przycisk w sekcji: „Zaznacz wszystkie możliwe do paczki przelewów (N)” – zaznacza faktury tej sekcji, które da się dodać. */
function przyciskPliku(lista, ctx) {
  if (!ctx.przelewy) return '';
  const numery = lista.filter((f) => doWyboru(f, ctx)).map((f) => f.ksef);
  if (!numery.length) return '';
  return `<a class="pp-sek" href="#pp" data-ksef="${esc(numery.join(' '))}" title="Zaznacza wszystkie faktury z tej sekcji, które można zapłacić plikiem: niezapłacone, bez zaplanowanego przelewu, PLN z polskim kontem">🏦 Zaznacz wszystkie możliwe do paczki przelewów (${numery.length})</a>`;
}

/** Pasek „Wygeneruj plik przelewów”: data z kalendarza, konto z sejfu (widać tylko końcówkę), plik XML do importu w banku. */
function panelPliku(ctx) {
  const pasek = `<form id="pp" class="pp" method="post" action="${esc(ctx.adres({}))}"><input type="hidden" name="akcja" value="plik-przelewow">
<div class="pp-pasek"><span class="pp-info">Zaznacz faktury „do paczki przelewów”</span>
<span class="pp-rubs"><span class="pp-rub" title="Suma kwot przelewów – tyle wyjdzie z konta (z rozliczeniami z faktur: obciążenia, odliczenia, zapłacone części)"><span class="pp-rl">Do zapłaty łącznie</span><b class="pp-rdz">0,00 zł</b></span>
<span class="pp-rub" title="Wartość zaznaczonych faktur – może się różnić od kwoty do zapłaty"><span class="pp-rl">Wartość FV <span class="pp-nb" role="group" aria-label="netto czy brutto"><button type="button" data-nb="netto"${ctx.tryb === 'netto' ? ' aria-pressed="true"' : ''}>netto</button><button type="button" data-nb="brutto"${ctx.tryb === 'netto' ? '' : ' aria-pressed="true"'}>brutto</button></span></span><b class="pp-rfv">0,00 zł</b><small class="pp-roz" hidden></small></span></span>
<button type="button" class="pp-wsz">Zaznacz wszystkie możliwe</button><button type="button" class="pp-czysc">Wyczyść</button></div>`;
  if (!ctx.rachunek) {
    // bez konta w sejfie przycisk jest nieaktywny
    return `${pasek}<div class="pp-off"><button type="button" class="pp-gen" disabled aria-disabled="true" title="Najpierw dodaj rachunek, z którego płacisz">🏦 Przelewy – wygeneruj plik</button>
<a class="pp-rb" href="${esc(ctx.adresSejfu)}">＋ Dodaj rachunek do przelewów</a>
<span class="rada">Plik przelewów jest nieaktywny, dopóki nie dodasz rachunku, z którego płacisz – trafia do sejfu, na stronie widać tylko 6 ostatnich cyfr.</span></div></form>`;
  }
  return `${pasek}<details class="pp-okno"><summary>🏦 Przelewy – wygeneruj plik</summary><div class="pp-pola">
<label for="pp-data">Data przelewów</label><div class="pp-dz"><input type="date" id="pp-data" name="data" value="${esc(ctx.dzis)}" min="${esc(ctx.dzis)}" required>
<p class="pp-rek" hidden></p><p class="rada pp-dr">Wszystkie przelewy w pliku dostaną tę datę – możesz ją zmienić.</p></div>
<label for="pp-fmt">Format pliku</label><select id="pp-fmt" name="format">${Object.entries(FORMATY)
    .map(([v, f]) => `<option value="${v}"${ctx.format === v ? ' selected' : ''}>${esc(f.nazwa)}</option>`)
    .join('')}</select>
<span class="pp-l">Z rachunku</span><span class="pp-k">${esc(koncowkaKonta(ctx.rachunek))} <a class="pp-rb" href="${esc(ctx.adresSejfu)}">Zmień numer rachunku</a></span>
<p class="rada">Formaty importu paczki przelewów opracowane wyłącznie na podstawie publicznie dostępnych w internecie opisów – sprawdź, czy Twój bank przyjmuje plik; nazwy banków służą tylko do identyfikacji formatu i należą do ich właścicieli. Tylko PLN; Excel – zestawienie do wglądu. Po pobraniu pliku zapytamy, czy oznaczyć faktury jako zaplanowane do zapłaty na ten dzień (następnego dnia będą zapłacone).</p>
<p class="pp-uw">⚠ Plik to tylko projekt. Przed zatwierdzeniem w banku sprawdź każdy przelew – odbiorcę, numer rachunku, kwotę, tytuł i datę; za zatwierdzone przelewy odpowiada osoba, która je zatwierdza (zob. LICENSE).</p>
<p class="pp-suma">Do pliku: <b>0 faktur</b></p><p class="pp-blad err" hidden></p><button type="submit" class="pp-wyslij">Pobierz plik przelewów</button>
<div class="pp-pyt" hidden role="alertdialog" aria-live="polite"><p class="pp-pyt-t"></p><button type="button" class="pp-tak">Tak, oznacz jako zaplanowane</button><button type="button" class="pp-nie">Nie teraz</button></div></div></details></form>`;
}

/** Suma kwot przelewów (wg ustawienia brutto / netto i rozliczeń z faktur), osobno waluty. */
function sumaPrzelewow(lista, ctx) {
  const g = {};
  lista.forEach((f) => (g[f.waluta || 'PLN'] = (g[f.waluta || 'PLN'] || 0) + Math.round(kwotaPrzelewu(f, ctx.trybPrzelewu) * 100)));
  return Object.entries(g).map(([w, x]) => `${kwotaTekst(x / 100)} ${esc(symbol(w))}`).join(' + ');
}

/** „3 faktury do zapłaty · 1 234,00 zł” albo „wszystko zapłacone”. */
function opisPrzelewow(koszty, ctx) {
  const { trybPrzelewu } = ctx;
  const otwarte = koszty.filter((f) => kwotaPrzelewu(f, trybPrzelewu) > 0 && !stanZaplaty(f, ctx.zaplacone, ctx.dzis).zaplacona);
  if (!otwarte.length) return 'wszystko zapłacone';
  const sumy = {};
  otwarte.forEach((f) => (sumy[f.waluta] = (sumy[f.waluta] || 0) + Math.round(kwotaPrzelewu(f, trybPrzelewu) * 100)));
  return `${ileFaktur(otwarte.length)} do zapłaty · ${Object.entries(sumy).map(([w, g]) => `${kwotaTekst(g / 100)} ${esc(symbol(w))}`).join(' + ')}`;
}

function sekcjaPrzelewow(koszty, ctx, zalegleKoszty = []) {
  const { trybPrzelewu } = ctx;
  const doZaplaty = [...zalegleKoszty, ...koszty].filter((f) => kwotaPrzelewu(f, trybPrzelewu) > 0);
  const bezPlatnosci = koszty.filter((f) => !(kwotaPrzelewu(f, trybPrzelewu) > 0)).length;
  const notka = bezPlatnosci
    ? `<p class="sub prz-bez">+ ${ileFaktur(bezPlatnosci)} bez płatności (korekta / nadpłata) – widać w <a href="${esc(ctx.adres({ w: 'lista' }))}#t-koszty">widoku listy</a></p>`
    : '';
  if (!doZaplaty.length) return `<div id="przelewy"><p class="empty">Nic do zapłaty w tym miesiącu.</p>${notka}</div>`;
  const otwarte = (f) => !stanZaplaty(f, ctx.zaplacone, ctx.dzis).zaplacona;
  const t = (f) => termin(f) || '9999';
  const lista = [...doZaplaty].sort((a, b) => Number(otwarte(b)) - Number(otwarte(a)) || t(a).localeCompare(t(b)) || (a.data || '').localeCompare(b.data || ''));
  const ile = lista.filter(otwarte).length;
  const zaplacone = lista.filter((f) => !otwarte(f));
  return `<div id="przelewy"><p class="prz-ile">Do przelewu: <span class="ile">${opisPrzelewow(doZaplaty, ctx)}</span></p>
${ile ? `<div class="prz">${lista.filter(otwarte).map((f) => kartaPrzelewu(f, ctx)).join('')}</div>` : ''}
${zaplacone.length ? `<details class="kreska-d"><summary class="kreska"><span class="kb"><span class="zw-p">▸</span><span class="pk-p">Pokaż zapłacone</span><span class="pk-u">Ukryj zapłacone</span><small>· ${ileFaktur(zaplacone.length)} · ${sumaPrzelewow(zaplacone, ctx)}</small></span></summary><div class="prz">${zaplacone.map((f) => kartaPrzelewu(f, ctx)).join('')}</div></details>` : ''}${notka}</div>`;
}

/** Przełącznik widoku kosztów: kafelki (karty przelewów) albo lista (tabela). */
function przelacznikWidoku(ctx) {
  const opcja = (w, tekst) =>
    ctx.widokKosztow === w ? `<b aria-current="true">${tekst}</b>` : `<a href="${esc(ctx.adres({ w }))}#t-koszty">${tekst}</a>`;
  return `<span class="wid" title="Pokaż koszty jako kafelki albo listę">${opcja('kafle', '▦ Kafelki')}${opcja('lista', '☰ Lista')}</span>` +
    '<label class="fz" title="Przy wybieraniu do paczki przelewów – ukryj faktury, które mają już zaplanowany przelew"><input type="checkbox" class="fz-c"> Ukryj zaplanowane</label>';
}

const DOPELNIACZ = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia'];
/** „2026-11” → „listopada 2026” (do „z listopada 2026”). */
const zMiesiaca = (m) => {
  const [r, n] = String(m).split('-').map(Number);
  return DOPELNIACZ[n - 1] ? `${DOPELNIACZ[n - 1]} ${r}` : String(m);
};

/**
 * Faktury z wcześniejszych miesięcy, które wciąż są otwarte – przychody nieotrzymane, koszty niezapłacone.
 * Przechodzą na następne miesiące (na górę strony, koszty też do „Do przelewu”), aż zostaną odhaczone.
 * Bez korekt na minus i bez nadpłat „nic do zapłaty”.
 */
function zalegle(stan, miesiac, rodzaj, zaplacone = {}) {
  const pole = rodzaj === 'koszt' ? 'koszty' : 'przychody';
  return Object.keys(stan.miesiace || {})
    .filter((m) => m < miesiac)
    .sort()
    .flatMap((m) => (stan.miesiace[m] && stan.miesiace[m][pole]) || [])
    .filter((f) => (rodzaj === 'koszt' ? kwotaPrzelewu(f, 'brutto') > 0 : f.brutto > 0) && !stanZaplaty(f, zaplacone).zaplacona);
}
const zaleglePrzychody = (stan, miesiac, zaplacone) => zalegle(stan, miesiac, 'przychod', zaplacone);

/** „2 faktury · 4 944,00 zł brutto” albo „wszystko otrzymane / zapłacone ✓”. */
function opisZaleglych(lista, tryb, koszty = false) {
  if (!lista.length) return koszty ? 'wszystko zapłacone ✓' : 'wszystko otrzymane ✓';
  const pole = tryb === 'brutto' ? 'brutto' : 'netto';
  const s = sumy(lista);
  return `${ileFaktur(lista.length)} · ${Object.entries(s).map(([w, x]) => `${kwotaTekst(x[pole])} ${esc(symbol(w))}`).join(' + ')} ${pole}`;
}

const ZALEGLE = {
  przychod: { id: 'zalegle', tytul: 'Nieotrzymane z poprzednich miesięcy', kontrahent: 'Nabywca', rada: 'Kliknij kółko, gdy pieniądze przyjdą' },
  koszt: { id: 'zalegle-k', tytul: 'Niezapłacone z poprzednich miesięcy', kontrahent: 'Sprzedawca', rada: 'Kliknij kółko, gdy zapłacisz' },
};

function sekcjaZaleglych(stan, miesiac, tryb, ctx, rodzaj = 'przychod') {
  const lista = zalegle(stan, miesiac, rodzaj, ctx.zaplacone);
  if (!lista.length) return '';
  const z = ZALEGLE[rodzaj];
  const koszty = rodzaj === 'koszt';
  return `<section class="zal${koszty ? ' zal-k' : ''}" id="${z.id}"><h2>⏳ ${z.tytul} <span class="ile">${opisZaleglych(lista, tryb, koszty)}</span>${koszty ? przyciskPliku(lista, ctx) : ''}</h2>
<p class="sub">${z.rada}${koszty && ctx.przelewy ? ' (karty z kontem i kwotą są niżej, w sekcji przelewów)' : ''} – faktura zniknie stąd przy następnym otwarciu strony.</p>
${tabela(lista, sumy(lista), tryb, ctx, { kontrahent: z.kontrahent, koszty, id: z.id })}</section>`;
}

/** Miesiąc pokazywany na stronie: wybrany (?m=), domyślnie bieżący albo ostatni z dziennika. */
function miesiacWidoku(stan, miesiac, teraz) {
  const dostepne = Object.keys(stan.miesiace || {}).sort();
  const biezacy = miesiacChwili(teraz);
  if (dostepne.includes(miesiac)) return miesiac;
  return dostepne.includes(biezacy) ? biezacy : dostepne[dostepne.length - 1];
}

/** Kafle pieniędzy: przychody (otrzymano / czekamy), koszty (wydano / do wydania), zysk operacyjny (obecny / oczekiwany). */
function kafleRozliczenia(d, tryb, zaplacone, zal = { przychody: [], koszty: [] }) {
  const r = rozliczenieMiesiaca(d, zaplacone);
  const pole = tryb === 'brutto' ? 'brutto' : 'netto';
  const waluty = Object.keys(r);
  const kwota = (klucz) =>
    waluty.map((w) => `${kwotaTekst(r[w][klucz][pole])} ${esc(symbol(w))}`).join(' + ') +
    (tryb === 'oba' ? `<small> · brutto ${waluty.map((w) => `${kwotaTekst(r[w][klucz].brutto)} ${esc(symbol(w))}`).join(' + ')}</small>` : '');
  const ile = (klucz) => waluty.reduce((n, w) => n + (r[w][klucz].ile || 0), 0);
  const suma = (klucz) => waluty.map((w) => `${kwotaTekst(r[w][klucz][pole] || 0)} ${esc(symbol(w))}`).join(' + ');
  // koszt (wartość faktur) ≠ pieniądze (przelewy z ratami / opłatami spoza wartości faktur) – dopisek pod kwotą
  const rozl = (klucz) => {
    const czesci = waluty.filter((w) => r[w].rozliczenia[klucz]).map((w) => `${r[w].rozliczenia[klucz] > 0 ? '+' : '−'}${kwotaTekst(Math.abs(r[w].rozliczenia[klucz]))} ${esc(symbol(w))}`);
    if (!czesci.length) return '';
    return `<div class="rozl" title="Rozliczenie na fakturach (np. rata kapitałowa, rata za sprzęt, opłaty) – nie jest kosztem, ale trzeba to ${
      klucz === 'koszty' ? 'zapłacić' : 'otrzymać'
    }">${klucz === 'koszty' ? 'przelewy' : 'wpływy'} poza wartością faktur ${czesci.join(', ')}</div>`;
  };
  const wiersz = (ikona, etykieta, klucz, liczba = true) =>
    `<div class="rw"><span>${ikona} ${etykieta}${liczba ? ` <small>(${ile(klucz)})</small>` : ''}</span><b>${kwota(klucz)}</b></div>`;
  // zaległe z poprzednich miesięcy – osobny wiersz (nie wchodzą do sum miesiąca ani do zysku); kwoty jak przelewy
  const zaleglosci = (lista, etykieta) => {
    if (!lista || !lista.length) return '';
    const s = sumy(lista.map(zRozliczeniem));
    return `<div class="rw zl"><span>↩ ${etykieta} <small>(${lista.length})</small></span><b>${Object.entries(s)
      .map(([w, x]) => `${kwotaTekst(x[pole])} ${esc(symbol(w))}`)
      .join(' + ')}</b></div>`;
  };
  return `<div class="kafle">
<div class="kafel t-p"><small>Przychody ${pole}</small><div class="v">${suma('przychody')}</div>${rozl('przychody')}${wiersz('✓', 'otrzymano', 'otrzymano')}${wiersz('⏳', 'czekamy', 'czekamy')}${zaleglosci(zal.przychody, 'czekamy z poprzednich miesięcy')}</div>
<div class="kafel t-k"><small>Koszty ${pole}</small><div class="v">${suma('koszty')}</div>${rozl('koszty')}${wiersz('✓', 'wydano', 'wydano')}${wiersz('⏳', 'do wydania', 'doWydania')}${zaleglosci(zal.koszty, 'do zapłaty z poprzednich miesięcy')}</div>
<div class="kafel t-w"><small>Zysk operacyjny ${pole}</small>${wiersz('', 'obecny <small>(otrzymane − zapłacone faktury)</small>', 'zyskObecny', false)}${wiersz('', 'oczekiwany <small>(przychody − koszty)</small>', 'zyskOczekiwany', false)}</div>
</div>`;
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
const czasPelny = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('sv-SE', { timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); // RRRR-MM-DD GG:MM
};
const STARE_GODZ = 3; // przy sprawdzaniu co godzinę: 3 h bez udanego sprawdzenia = coś nie działa

/** Duży pasek: kiedy sprawdzono KSeF i czy logowanie się udało – żeby mieć pewność, że system działa. */
function pasekStanu(stan, teraz) {
  const metoda = stan.metoda === 'cert' ? 'certyfikatem KSeF' : 'tokenem KSeF';
  const bladNowszy = stan.blad && (!stan.czas || stan.czasBledu > stan.czas);
  if (bladNowszy) {
    const logowanie = /logowan|401|403|token|certyfikat|klucz|hasło/i.test(stan.blad);
    return `<div class="spr bl"><b>Sprawdzono: ${esc(czasPelny(stan.czasBledu))}</b><span class="st2">✗ ${
      logowanie ? 'logowanie do KSeF nieudane' : 'sprawdzenie nieudane'
    }</span><span>${esc(stan.blad)}</span>${stan.czas ? `<span class="sub">ostatnie udane: ${esc(czasPelny(stan.czas))} – poniżej faktury z tej chwili</span>` : ''}</div>`;
  }
  if (!stan.czas) return '';
  const godzin = (teraz - Date.parse(stan.czas)) / 3600000;
  if (godzin > STARE_GODZ) {
    return `<div class="spr st"><b>Sprawdzono: ${esc(czasPelny(stan.czas))}</b><span class="st2">⚠ ${Math.floor(godzin)} godz. bez sprawdzenia</span>` +
      '<span>sprawdź, czy Node-RED działa i czy inject uruchamia węzeł</span></div>';
  }
  return `<div class="spr ok"><b>Sprawdzono: ${esc(czasPelny(stan.czas))}</b><span class="st2">✓ zalogowano do KSeF ${metoda}</span>${
    stan.srodowisko && stan.srodowisko !== 'prod' ? `<span>środowisko ${esc(stan.srodowisko.toUpperCase())}</span>` : ''
  }</div>`;
}

/** Adres na tej samej stronie z parametrami (token z linku jest zachowywany). */
function budujAdres(baza) {
  return (param) => {
    const q = new URLSearchParams();
    const { token, ...reszta } = { ...baza, ...param };
    Object.entries({ ...reszta, token }).forEach(([k, v]) => v !== undefined && v !== '' && v !== null && q.set(k, v)); // token na końcu
    const t = q.toString();
    return t ? `?${t}` : '?';
  };
}

/** Wspólne ustawienia renderowania (strona i odpowiedź po odhaczeniu). */
function kontekst(stan, { miesiac = '', sort = '', token = '', teraz = Date.now(), rachunek = '' } = {}) {
  const sortowanie = sort === 'termin' ? 'termin' : '';
  return {
    sep: stan.separator === ',' ? ',' : '.',
    trybPrzelewu: stan.trybPrzelewu === 'netto' ? 'netto' : 'brutto',
    tryb: ['netto', 'brutto', 'oba'].includes(stan.tryb) ? stan.tryb : 'netto', // kwoty na stronie
    teraz,
    dzis: new Date(teraz).toLocaleDateString('sv-SE', { timeZone: 'Europe/Warsaw' }), // YYYY-MM-DD
    zaplacone: stan.zaplacone || {},
    sort: sortowanie,
    przelewy: stan.przelewy !== false,
    adres: budujAdres({ m: miesiac, s: sortowanie, token }),
    rachunek: nrb(rachunek), // konto, z którego płacimy – z sejfu
    format: formatZ(stan.formatPrzelewow) || 'nest-xml', // ulubiony format z ustawień węzła
    adresSejfu: budujAdres({ token })({ sejf: '1', s: 'konto' }),
  };
}

/** Podpowiedź konta, z którego płacimy: z naszych faktur sprzedaży (pobranych z KSeF). */
function rachunekZFaktur(stan) {
  for (const m of Object.keys(stan.miesiace || {}).sort().reverse()) {
    for (const f of stan.miesiace[m].przychody || []) {
      const konto = ((f.platnosc && f.platnosc.konta) || []).map((k) => nrb(k.nr)).find(Boolean);
      if (konto) return konto;
    }
  }
  return '';
}

/** Fragmenty strony po odhaczeniu jednej faktury – podmieniane w miejscu, bez przeładowania. */
function fragmentyPoOdhaczeniu(stan, f, { miesiac = '', sort = '', token = '', teraz = Date.now() } = {}) {
  const ctx = kontekst(stan, { miesiac, sort, token, teraz });
  const widok = miesiacWidoku(stan, miesiac, teraz);
  const d = stan.miesiace[widok];
  const koszty = f.rodzaj === 'koszt';
  const tryb = stan.tryb || 'netto';
  ctx.widok = widok;
  const zaleglaFaktura = f.miesiac < widok;
  const zalegleKoszty = koszty ? zalegle(stan, widok, 'koszt', ctx.zaplacone) : [];
  return {
    zalegleId: zaleglaFaktura ? ZALEGLE[koszty ? 'koszt' : 'przychod'].id : '',
    zalegleIle: zaleglaFaktura ? opisZaleglych(zalegle(stan, widok, koszty ? 'koszt' : 'przychod', ctx.zaplacone), tryb, koszty) : '',
    ok: true,
    ksef: f.ksef,
    zaplacona: stanZaplaty(f, ctx.zaplacone, ctx.dzis).zaplacona,
    wiersz: wierszTabeli(f, 0, ctx, { kontrahent: koszty ? 'Sprzedawca' : 'Nabywca', koszty, kol: kolumny(tryb) }),
    karta: koszty && ctx.przelewy ? kartaPrzelewu(f, ctx) : '',
    kafle: d ? kafleRozliczenia(d, tryb, ctx.zaplacone, { przychody: zalegle(stan, widok, 'przychod', ctx.zaplacone), koszty: zalegle(stan, widok, 'koszt', ctx.zaplacone) }) : '',
    przelewyIle: koszty && f.miesiac <= widok ? opisPrzelewow([...zalegleKoszty, ...((d && d.koszty) || [])], ctx) : '',
  };
}

function stronaFaktur(stan, { tytul = '', nazwa = '', miesiac = '', sort = '', wyloguj = true, token = '', teraz = Date.now(), nonce = '', sejf = '', rachunek = '', widok = 'kafle' } = {}) {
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
  const d = stan.miesiace[wybrany];
  const tryb = stan.tryb || 'netto';
  const ctx = kontekst(stan, { miesiac: miesiac ? wybrany : '', sort, token, teraz, rachunek });
  ctx.widok = wybrany;
  // koszty: kafelki (karty przelewów, domyślnie) albo lista (tabela) – nie oba naraz
  ctx.widokKosztow = ctx.przelewy && widok !== 'lista' ? 'kafle' : 'lista';
  const zalegleKoszty = zalegle(stan, wybrany, 'koszt', ctx.zaplacone);
  const { adres } = ctx;
  const sortowanie = ctx.sort;
  const poprz = przesunMiesiac(wybrany, -1);
  const nast = przesunMiesiac(wybrany, 1);
  const nawigacja = (m, tekst) => (dostepne.includes(m) ? `<a href="${esc(adres({ m }))}">${tekst}</a>` : `<span class="x">${tekst}</span>`);
  const opcjaSortu = (wartosc, tekst) =>
    sortowanie === wartosc ? `<b>${tekst}</b>` : `<a href="${esc(adres({ m: wybrany, s: wartosc }))}">${tekst}</a>`;
  const inicjaly = String(stan.firma || 'KSeF').replace(/[^\p{L}\p{N} ]/gu, '').split(/\s+/).filter(Boolean).map((s) => s[0]).join('').slice(0, 2).toUpperCase() || 'KS';
  const blad = pasekStanu(stan, teraz);
  const wgDaty = stan.typDaty === 'PermanentStorage' ? 'daty otrzymania w KSeF' : 'daty wystawienia';
  return szkielet(
    `${naglowek} – ${nazwaMiesiaca(wybrany)}`,
    `<div class="card">
<header><div class="av" aria-hidden="true">${esc(inicjaly)}</div>
<div><h1>${esc(naglowek)}</h1><div class="sub">${tytul && stan.firma ? `${esc(stan.firma)} · ` : ''}NIP ${esc(stan.nip || '–')} · KSeF${
      stan.srodowisko && stan.srodowisko !== 'prod' ? ` (${esc(stan.srodowisko.toUpperCase())})` : ''
    }</div></div>
<nav>${sejf === 'otwarty' ? `<a href="${esc(budujAdres({ token })({ sejf: '1' }))}" title="Dane logowania do KSeF są w sejfie – zamknij, zmień hasło">🔓 Sejf</a>` : ''}<a href="https://ksef.podatki.gov.pl/" target="_blank" rel="noopener noreferrer">KSeF</a>${wyloguj ? '<a href="?wyloguj=1">Wyloguj</a>' : ''}</nav></header>
<div class="mies">${nawigacja(poprz, '‹')}<b>${esc(nazwaMiesiaca(wybrany))}</b>${nawigacja(nast, '›')}</div>
${kafleRozliczenia(d, tryb, ctx.zaplacone, { przychody: zalegle(stan, wybrany, 'przychod', ctx.zaplacone), koszty: zalegle(stan, wybrany, 'koszt', ctx.zaplacone) })}
${blad}
${sekcjaZaleglych(stan, wybrany, tryb, ctx, 'przychod')}
${sekcjaZaleglych(stan, wybrany, tryb, ctx, 'koszt')}
<div class="sort">Sortuj: ${opcjaSortu('', 'data wystawienia')}${opcjaSortu('termin', 'termin płatności')}</div>
<h2 id="t-przychody">Przychody <span class="ile">sprzedaż · ${ileFaktur(d.przychody.length)}</span></h2>
${tabela(d.przychody, d.sumy.przychody, tryb, ctx, { kontrahent: 'Nabywca', zwijaj: true })}
<h2 id="t-koszty">Koszty <span class="ile">zakupy · ${ileFaktur(d.koszty.length)}</span>${ctx.przelewy ? przelacznikWidoku(ctx) : ''}${przyciskPliku(
    ctx.widokKosztow === 'kafle' ? [...zalegleKoszty, ...d.koszty] : d.koszty,
    ctx,
  )}</h2>
${ctx.widokKosztow === 'kafle' ? sekcjaPrzelewow(d.koszty, ctx, zalegleKoszty) : tabela(d.koszty, d.sumy.koszty, tryb, ctx, { kontrahent: 'Sprzedawca', koszty: true, zwijaj: true })}
${ctx.przelewy && [...zalegleKoszty, ...d.koszty].some((f) => doWyboru(f, ctx)) ? panelPliku(ctx) : ''}
<footer>Miesiąc według ${wgDaty}. Kwoty z KSeF; VAT = brutto − netto. Faktury w walutach obcych sumowane osobno.
„nowa” – otrzymana w KSeF w ciągu ostatnich 48 godzin; korekty i faktury inne niż podstawowe mają opis typu.
„kopiuj” kopiuje numer KSeF, konto, kwotę albo tytuł przelewu; kliknięcie kwoty w tabeli kopiuje ją jako ${esc(kwotaDoKopii(1234.5, ctx.sep))}.
Kółko w pierwszej kolumnie – odhaczenie: koszty „zapłacona”, przychody „otrzymana” (zapisywane w Node-RED, kliknij jeszcze raz, żeby cofnąć); faktury oznaczone w XML jako zapłacone mają ✓ na stałe.
Zysk operacyjny – z wartości faktur: obecny = otrzymane przychody − zapłacone koszty, oczekiwany = wszystkie przychody − wszystkie koszty miesiąca; otrzymano / wydano / do wydania to przelewy, razem z ratami i opłatami z rozliczenia na fakturze (np. rata kapitałowa leasingu – to nie koszt, ale trzeba ją zapłacić).
Nieotrzymane przychody i niezapłacone koszty z poprzednich miesięcy są na górze (koszty także wśród kart przelewów), dopóki ich nie odhaczysz.
Termin płatności faktur sprzedaży pojawia się po otwarciu ich PDF / XML (pobrany XML jest trzymany 30 dni).</footer></div>
${nonce ? `<script nonce="${esc(nonce)}">${SKRYPT}${ctx.przelewy ? SKRYPT_PLIKU : ''}</script>` : ''}`,
    { odswiez: 900 },
  );
}

/** Faktura z dziennika po numerze KSeF (tylko takie można otworzyć / odhaczyć). */
function znajdzFakture(stan, ksef) {
  for (const d of Object.values((stan && stan.miesiace) || {})) {
    const f = [...(d.przychody || []), ...(d.koszty || [])].find((x) => x.ksef === ksef);
    if (f) return f;
  }
  return null;
}

/** Strona z czytelną fakturą (podgląd → „Zapisz PDF / drukuj” w przeglądarce). */
function stronaPodgladu(xml, f, { srodowisko = 'prod', powrot = '?', xmlAdres = '?', nonce = '' } = {}) {
  const tytul = `Faktura ${f.numer}${f.kontrahent ? ` – ${f.kontrahent}` : ''}`;
  let inne = [];
  try {
    inne = inneKwoty({ ...f, platnosc: czytajPlatnosc(xml) }); // z tego XML, także dla sprzedaży
  } catch (_) {
    /* nie FA – podgląd pokaże komunikat */
  }
  return szkielet(
    tytul,
    `<div class="akcje"><a href="${esc(powrot)}">← faktury</a><button type="button" id="druk">Zapisz PDF / drukuj</button>
<a href="${esc(xmlAdres)}" target="_blank" rel="noopener">XML</a><a href="${esc(`${xmlAdres}&pobierz=1`)}">pobierz XML</a></div>
${inne.length ? `<div class="alarm">⚠ W opisie faktury jest inna kwota niż na fakturze: <b>${esc(inne.map((k) => kwotaTekst(k)).join(', '))}</b> – podświetlona poniżej.</div>` : ''}
<div class="card">${podgladFaktury(xml, { ksef: f.ksef, srodowisko })}</div>
${nonce ? `<script nonce="${esc(nonce)}">document.getElementById('druk').addEventListener('click',function(){window.print()});</script>` : ''}`,
    { styl: STYL_PODGLADU },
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
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; ${nonce ? `script-src 'nonce-${nonce}'; connect-src 'self'; ` : ''}form-action 'self'; frame-ancestors 'none'`,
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
function zarejestrujStrone(RED, node, { sciezka, haslo = '', token = '', tytul = '', nazwa = '', stan, xml: pobierzXml, oznacz, sejf = null, naSejf = () => {}, certyfikat = null, zUstawien = () => null }) {
  if (!RED.httpNode) throw new Error('no Node-RED HTTP server (is httpNodeRoot disabled?)');
  const wlasciciel = zajete.get(sciezka);
  if (wlasciciel && wlasciciel !== node.id) throw new Error(`path ${sciezka} is already used by another node`);
  zajete.set(sciezka, node.id);

  const naglowek = tytul || nazwa || 'KSeF – faktury';
  /** Konto, z którego płacimy – tylko z otwartego sejfu. */
  const kontoZSejfu = () => (sejf && sejf.stan() === 'otwarty' && (sejf.dane() || {}).rachunek) || '';
  /** Czy w ustawieniach węzła został token / certyfikat (do przeniesienia do sejfu) – sama metoda, bez sekretu. */
  const opisZUstawien = () => {
    const d = zUstawien();
    return d ? { metoda: d.metoda } : null;
  };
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
  const sortZ = (q) => (q.s === 'termin' ? 'termin' : '');
  const nonce = () => crypto.randomBytes(16).toString('base64');

  const loguj = (tekst) => (typeof node.log === 'function' ? node.log(tekst) : undefined);

  /** POST z innej strony (CSRF) – nagłówek Origin inny niż nasz host. */
  const zInnejStrony = (req) => {
    const pochodzenie = req.headers.origin;
    if (!pochodzenie || pochodzenie === 'null') return false;
    try {
      return new URL(pochodzenie).host !== req.headers.host;
    } catch (_) {
      return true;
    }
  };

  /** Dostęp: token z linku (bez logowania) albo ciasteczko sesji. null = brak; 'zly-token' = zły token. */
  async function dostep(req, tokenZ) {
    if (tokenZ !== undefined) {
      const ip = req.ip || '?';
      if (zablokowany(ip)) return 'blokada';
      if (token && rowne(String(tokenZ), token)) {
        nieudane.delete(ip);
        return { token: String(tokenZ) };
      }
      await porazka(ip, 'token');
      return 'zly-token';
    }
    return zalogowany(req) ? { token: '' } : null;
  }

  /** XML / podgląd jednej faktury z dziennika. */
  async function faktura(req, res, q, kto, co) {
    const ksef = String(q[co] || '');
    const f = znajdzFakture(stan(), ksef);
    if (!f) return wyslij(res, 404, komunikat(naglowek, 'Nie ma takiej faktury w dzienniku.'));
    if (!pobierzXml) return wyslij(res, 503, komunikat(naglowek, 'Pobieranie faktur jest niedostępne.'));
    let wynik;
    try {
      wynik = await pobierzXml(ksef);
    } catch (err) {
      const opis = err.status === 429 ? `KSeF: za dużo pobrań faktur – spróbuj za ${err.ponowZa || 60} s.` : `Nie udało się pobrać faktury z KSeF: ${err.message}`;
      return wyslij(res, err.status === 429 ? 429 : 502, komunikat(naglowek, opis));
    }
    const adres = budujAdres({ m: miesiacZ(q) || f.miesiac, s: sortZ(q), token: kto.token });
    if (co === 'xml') {
      const plik = `${String(f.numer || 'faktura').replace(/[^\p{L}\p{N}._-]+/gu, '_')}_${ksef}.xml`;
      res.status(200);
      res.set({
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Disposition': `${q.pobierz ? 'attachment' : 'inline'}; filename="${plik.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(plik)}`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      });
      return res.send(wynik.xml);
    }
    const n = nonce();
    return wyslij(
      res,
      200,
      stronaPodgladu(wynik.xml, f, { srodowisko: (stan() || {}).srodowisko, powrot: `${adres({})}#k-${ksef}`, xmlAdres: adres({ xml: ksef }), nonce: n }),
      {},
      n,
    );
  }

  const get = async (req, res) => {
    if (!haslo && !token) return wylaczona(res);
    const q = req.query || {};
    if (q.wyloguj !== undefined) {
      return wyslij(res, 303, '', { Location: req.baseUrl + req.path, 'Set-Cookie': ciasteczko(req, '', 0) });
    }
    const kto = await dostep(req, q.token);
    if (kto === 'blokada') return wyslij(res, 429, komunikat(naglowek, 'Za dużo prób. Spróbuj za kilkanaście minut.'));
    if (kto === 'zly-token') {
      return haslo ? wyslij(res, 401, stronaLogowania({ tytul: naglowek, blad: 'Nieprawidłowy token w linku.' })) : tylkoLink(res);
    }
    const stanSejfu = sejf ? sejf.stan() : '';
    if (!kto) {
      // po restarcie: hasło do sejfu wystarcza też do zalogowania na stronę
      if (stanSejfu === 'zamkniety' && haslo) return wyslij(res, 200, stronaSejfu('zamkniety', { tytul: naglowek, opis: sejf.opis() }));
      return haslo ? wyslij(res, 200, stronaLogowania({ tytul: naglowek })) : tylkoLink(res);
    }
    if (stanSejfu === 'zamkniety') return wyslij(res, 200, stronaSejfu('zamkniety', { tytul: naglowek, opis: sejf.opis() }));
    if (stanSejfu === 'brak') {
      const n = nonce();
      return wyslij(res, 200, stronaSejfu('brak', { tytul: naglowek, nonce: n, zUstawien: opisZUstawien() }), {}, n);
    }
    if (stanSejfu && q.sejf !== undefined) {
      const sekcjaZAdresu = ['konto', 'haslo', 'wymien', 'certyfikat', 'usun'].includes(q.s) ? q.s : '';
      if (q.podpis !== undefined && certyfikat) {
        // AuthTokenRequest do podpisania poza Node-RED (ważny 10 minut)
        let dok;
        try {
          dok = await certyfikat.dokumentDoPodpisu();
        } catch (err) {
          return wyslij(res, 502, komunikat(naglowek, `Nie udało się pobrać challenge z KSeF: ${err.message}`));
        }
        res.status(200);
        res.set({
          'Content-Type': 'application/xml; charset=utf-8',
          'Content-Disposition': 'attachment; filename="AuthTokenRequest.xml"',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        });
        return res.send(dok.xml);
      }
      const n = nonce();
      return wyslij(res, 200, stronaZarzadzania(kto, { nonce: n, otworz: sekcjaZAdresu }), {}, n);
    }

    if (q.xml !== undefined) return faktura(req, res, q, kto, 'xml');
    if (q.pdf !== undefined) return faktura(req, res, q, kto, 'pdf');
    const n = nonce();
    // widok kosztów: ?w=kafle|lista zapamiętany w ciasteczku (rok), domyślnie kafelki
    const ciastkoWidoku = `${ciastko}_w`;
    const widok = q.w === 'lista' || q.w === 'kafle' ? q.w : ciasteczka(req)[ciastkoWidoku] === 'lista' ? 'lista' : 'kafle';
    const html = stronaFaktur(stan(), { tytul, nazwa, miesiac: miesiacZ(q), sort: sortZ(q), wyloguj: !kto.token, token: kto.token, nonce: n, sejf: stanSejfu, rachunek: kontoZSejfu(), widok });
    const zapamietaj = q.w === 'lista' || q.w === 'kafle' ? { 'Set-Cookie': `${ciastkoWidoku}=${q.w}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax` } : {};
    return wyslij(res, 200, html, zapamietaj, n);
  };

  const post = async (req, res) => {
    if (!haslo && !token) return wylaczona(res);
    const ip = req.ip || '?';
    const q = req.query || {};
    const formularz = await czytajFormularz(req);

    if (String(formularz.akcja || '').startsWith('sejf-')) return postSejf(req, res, q, formularz);

    // plik przelewów (XML do importu w banku) z zaznaczonych faktur + plan przelewu na wybrany dzień
    if (formularz.akcja === 'plik-przelewow' || formularz.akcja === 'zaplanuj-wiele') return postPlikPrzelewow(req, res, q, formularz);

    // odhaczenie „zapłacona” albo plan przelewu – dla zalogowanych albo z linku z tokenem
    if (formularz.akcja === 'zaplacono' || formularz.akcja === 'zaplanuj') {
      if (zInnejStrony(req)) return wyslij(res, 403, komunikat(naglowek, 'Niedozwolone żądanie z innej strony.'));
      const kto = await dostep(req, q.token);
      if (!kto || typeof kto === 'string') return wyslij(res, 403, komunikat(naglowek, 'Zaloguj się, żeby odhaczać faktury.'));
      if (sejf && sejf.stan() !== 'otwarty') return wyslij(res, 423, komunikat(naglowek, 'Sejf jest zamknięty – otwórz stronę i podaj hasło do sejfu.'));
      const ksef = String(formularz.ksef || '');
      if (!znajdzFakture(stan(), ksef) || !oznacz) return wyslij(res, 404, komunikat(naglowek, 'Nie ma takiej faktury w dzienniku.'));
      try {
        if (formularz.akcja === 'zaplanuj') oznacz(ksef, false, String(formularz.data || ''));
        else oznacz(ksef, formularz.wartosc === '1');
      } catch (err) {
        return wyslij(res, /nieprawidłow/.test(err.message) ? 400 : 500, komunikat(naglowek, `Nie udało się zapisać: ${err.message}`));
      }
      if (/application\/json/.test(String(req.headers.accept || ''))) {
        // odhaczenie z przeglądarki (fetch) – tylko fragmenty do podmiany, bez przeładowania strony
        const st = stan();
        res.status(200);
        res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.send(JSON.stringify(fragmentyPoOdhaczeniu(st, znajdzFakture(st, ksef), { miesiac: miesiacZ(q), sort: sortZ(q), token: kto.token })));
      }
      const wroc = budujAdres({ m: miesiacZ(q), s: sortZ(q), token: kto.token })({});
      return wyslij(res, 303, '', { Location: `${req.baseUrl}${req.path}${wroc === '?' ? '' : wroc}#k-${ksef}` });
    }

    // logowanie hasłem
    if (!haslo) return tylkoLink(res, 403);
    if (zablokowany(ip)) {
      return wyslij(res, 429, stronaLogowania({ tytul: naglowek, blad: 'Za dużo prób. Spróbuj za kilkanaście minut.' }));
    }
    if (rowne(formularz.haslo || '', haslo)) {
      nieudane.delete(ip);
      return wyslij(res, 303, '', { Location: req.baseUrl + req.path, 'Set-Cookie': ciasteczko(req, sesja, DNI_SESJI * 24 * 3600) });
    }
    await porazka(ip, 'password');
    return wyslij(res, 401, stronaLogowania({ tytul: naglowek, blad: 'Nieprawidłowe hasło.' }));
  };

  /**
   * Plik przelewów: zaznaczone faktury → plik do pobrania (bez zmian w fakturach).
   * „zaplanuj-wiele” – te same faktury dostają plan przelewu na wybrany dzień (po potwierdzeniu na stronie).
   */
  async function postPlikPrzelewow(req, res, q, formularz) {
    const json = /application\/json/.test(String(req.headers.accept || ''));
    const blad = (status, tekst) =>
      json
        ? (res.status(status), res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }), res.send(JSON.stringify({ ok: false, blad: tekst })))
        : wyslij(res, status, komunikat(naglowek, tekst));
    if (zInnejStrony(req)) return blad(403, 'Niedozwolone żądanie z innej strony.');
    const kto = await dostep(req, q.token);
    if (!kto || typeof kto === 'string') return blad(403, 'Zaloguj się, żeby przygotować plik przelewów.');
    if (sejf && sejf.stan() !== 'otwarty') return blad(423, 'Sejf jest zamknięty – otwórz stronę i podaj hasło do sejfu.');
    if (!oznacz) return blad(404, 'Plik przelewów jest niedostępny.');
    const rachunekNadawcy = kontoZSejfu();
    if (!rachunekNadawcy) return blad(400, 'Najpierw dodaj rachunek, z którego płacisz (🔓 Sejf → Rachunek do przelewów).');
    const data = String(formularz.data || '');
    const st = stan();
    const dzis = dzisWarszawa();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || Number.isNaN(Date.parse(data))) return blad(400, 'Wybierz datę przelewów.');
    if (data < dzis) return blad(400, 'Data przelewów nie może być wcześniejsza niż dziś.');
    const faktury = [];
    for (const ksef of [...new Set([].concat(formularz.ksef || []).map(String))]) {
      const f = znajdzFakture(st, ksef);
      if (!f || f.rodzaj !== 'koszt') return blad(404, `Nie ma takiej faktury kosztowej w dzienniku: ${ksef}`);
      const z = stanZaplaty(f, st.zaplacone || {}, dzis);
      if (z.zaplacona) return blad(400, `${f.numer} jest już zapłacona.`);
      if (z.plan) return blad(400, `${f.numer} ma już zaplanowany przelew na ${dataPl(z.plan)} – usuń plan w karcie, żeby dodać ją do paczki.`);
      faktury.push(f);
    }
    if (formularz.akcja === 'zaplanuj-wiele') {
      // po pobraniu pliku – na pytanie „oznaczyć jako zaplanowane?” odpowiedź „Tak”
      if (!faktury.length) return blad(400, 'Zaznacz faktury do zapłaty.');
      try {
        faktury.forEach((f) => oznacz(f.ksef, false, data)); // plan przelewu na ten dzień – następnego dnia zapłacona
      } catch (err) {
        return blad(500, `Nie udało się zapisać planu przelewów: ${err.message}`);
      }
      loguj(`Page ${sciezka}: ${faktury.length} invoice(s) planned for ${data}`);
      if (json) {
        res.status(200);
        res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.send(JSON.stringify({ ok: true, ile: faktury.length, data }));
      }
      return wyslij(res, 303, '', { Location: `${req.baseUrl}${req.path}${kto.token ? budujAdres({ token: kto.token })({}) : ''}#przelewy` });
    }
    let plik;
    try {
      plik = plikPrzelewow({
        rachunekNadawcy,
        data,
        faktury,
        trybPrzelewu: st.trybPrzelewu === 'netto' ? 'netto' : 'brutto',
        format: String(formularz.format || st.formatPrzelewow || 'nest-xml'),
        nadawca: st.firma || '',
      });
    } catch (err) {
      return blad(err.kod ? 400 : 500, err.message);
    }
    loguj(`Page ${sciezka}: transfer file (${plik.nazwaPliku}) for ${faktury.length} invoice(s), ${plik.suma} PLN`);
    res.status(200);
    res.set({
      'Content-Type': plik.typ,
      'Content-Disposition': `attachment; filename="${plik.nazwaPliku}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    });
    return res.send(plik.tresc);
  }

  /** Strona „Sejf” (zarządzanie) dla zalogowanego. */
  const stronaZarzadzania = (kto, o = {}) =>
    stronaSejfu('zarzadzaj', {
      tytul: naglowek,
      opis: sejf.opis(),
      konto: kontoZSejfu(),
      podpowiedzKonta: rachunekZFaktur(stan()),
      powrot: budujAdres({ token: kto.token })({}),
      adresPodpisu: certyfikat ? budujAdres({ token: kto.token })({ sejf: '1', podpis: '1' }) : '',
      ...o,
    });

  /** Sejf: otwórz (też jako logowanie), utwórz, zamknij, zmień hasło, usuń. */
  async function postSejf(req, res, q, formularz) {
    if (!sejf) return wyslij(res, 404, komunikat(naglowek, 'Ten węzeł nie używa sejfu.'));
    if (zInnejStrony(req)) return wyslij(res, 403, komunikat(naglowek, 'Niedozwolone żądanie z innej strony.'));
    const ip = req.ip || '?';
    const akcja = formularz.akcja;
    const kto = await dostep(req, q.token);
    if (kto === 'blokada' || zablokowany(ip)) return wyslij(res, 429, komunikat(naglowek, 'Za dużo prób. Spróbuj za kilkanaście minut.'));
    if (kto === 'zly-token') return haslo ? wyslij(res, 401, stronaLogowania({ tytul: naglowek, blad: 'Nieprawidłowy token w linku.' })) : tylkoLink(res);
    const zalogowanyLubToken = kto && typeof kto === 'object';
    const naStrone = (naglowki = {}) =>
      wyslij(res, 303, '', { Location: `${req.baseUrl}${req.path}${zalogowanyLubToken && kto.token ? budujAdres({ token: kto.token })({}) : ''}`, ...naglowki });
    const stanSejfu = sejf.stan();

    if (akcja === 'sejf-otworz') {
      if (!zalogowanyLubToken && !haslo) return tylkoLink(res, 403);
      if (stanSejfu !== 'zamkniety') return naStrone();
      try {
        await sejf.otworz(String(formularz.hasloSejfu || ''));
      } catch (err) {
        if (err.kod !== 'HASLO') return wyslij(res, 500, stronaSejfu('zamkniety', { tytul: naglowek, opis: sejf.opis(), blad: err.message }));
        await porazka(ip, 'vault password');
        return wyslij(res, 401, stronaSejfu('zamkniety', { tytul: naglowek, opis: sejf.opis(), blad: 'Nieprawidłowe hasło do sejfu.' }));
      }
      nieudane.delete(ip);
      loguj(`Page ${sciezka}: vault opened (${ip})`);
      naSejf('otwarty');
      // hasło do sejfu loguje też na stronę (gdy strona ma hasło i nie weszliśmy linkiem z tokenem)
      return naStrone(sesja && !(zalogowanyLubToken && kto.token) ? { 'Set-Cookie': ciasteczko(req, sesja, DNI_SESJI * 24 * 3600) } : {});
    }

    if (!zalogowanyLubToken) return haslo ? wyslij(res, 401, stronaLogowania({ tytul: naglowek })) : tylkoLink(res, 403);

    if (akcja === 'sejf-utworz') {
      if (stanSejfu !== 'brak') return naStrone();
      const n = nonce();
      const zle = (tekst, status = 400) => wyslij(res, status, stronaSejfu('brak', { tytul: naglowek, nonce: n, blad: tekst, zUstawien: opisZUstawien() }), {}, n);
      if (String(formularz.hasloSejfu || '') !== String(formularz.hasloSejfu2 || '')) return zle('Hasła do sejfu nie są takie same.');
      // jednorazowo: token / certyfikat z ustawień węzła (starsza wersja) → sejf
      const stare = formularz.metoda === 'ustawienia' ? zUstawien() : null;
      if (formularz.metoda === 'ustawienia' && !stare) return zle('W ustawieniach węzła nie ma już tokena ani certyfikatu – wklej token albo wgraj certyfikat.');
      try {
        const wpisaneKonto = String(formularz.rachunek || '').trim();
        const rachunek = wpisaneKonto ? nrb(wpisaneKonto) : '';
        if (wpisaneKonto && !rachunek) return zle('Numer rachunku do przelewów jest niepoprawny (26 cyfr NRB, suma kontrolna) – popraw go albo zostaw puste.');
        await sejf.utworz(
          { ...(stare || { metoda: formularz.metoda, token: formularz.token, cert: formularz.cert, klucz: formularz.klucz, hasloKlucza: formularz.hasloKlucza }), rachunek },
          String(formularz.hasloSejfu || ''),
        );
      } catch (err) {
        return zle(err.kod ? err.message : `Nie udało się utworzyć sejfu: ${err.message}`, err.kod ? 400 : 500);
      }
      loguj(`Page ${sciezka}: vault created${stare ? ' from the node settings' : ''} (${ip})`);
      naSejf('otwarty');
      return naStrone();
    }

    if (stanSejfu !== 'otwarty') return naStrone();
    const zarzadzaj = (status, o) => {
      const n = nonce();
      return wyslij(res, status, stronaZarzadzania(kto, { nonce: n, ...o }), {}, n);
    };

    if (akcja === 'sejf-certyfikat') {
      const droga = formularz.zrodlo === 'sejf' ? 'sejf' : 'podpis';
      if (!certyfikat) return zarzadzaj(404, { blad: 'Wnioski o certyfikat są niedostępne.', otworz: 'certyfikat' });
      let wynik;
      try {
        wynik = await certyfikat.wystaw({
          zrodlo: droga,
          xmlPodpisany: String(formularz.xmlPodpisany || ''),
          haslo: String(formularz.hasloSejfu || ''),
          uniewaznijStary: formularz.uniewaznijStary === '1',
          logujCertyfikatem: formularz.logujCertyfikatem === '1',
        });
      } catch (err) {
        if (err.kod === 'HASLO') await porazka(ip, 'vault password');
        return zarzadzaj(err.kod === 'HASLO' ? 401 : 502, { blad: err.message, otworz: `certyfikat:${droga}` });
      }
      loguj(`Page ${sciezka}: new KSeF certificate ${wynik.numerSeryjny} (${ip})`);
      const tekst =
        `KSeF wystawił certyfikat ${wynik.numerSeryjny} (ważny do ${dataPl(wynik.waznyDo)}) – jest w sejfie razem z kluczem. ` +
        `${wynik.metoda === 'cert' ? 'Logujemy się nim od teraz.' : 'Logujemy się nadal tokenem (zalecane), certyfikat jest w zapasie.'}` +
        `${wynik.uniewazniony ? ` Stary certyfikat ${wynik.uniewazniony} unieważniony.` : ''}`;
      return zarzadzaj(200, { ok: tekst, blad: wynik.ostrzezenie || '', otworz: `certyfikat:${droga}` });
    }

    if (akcja === 'sejf-zamknij') {
      sejf.zamknij();
      loguj(`Page ${sciezka}: vault closed (${ip})`);
      naSejf('zamkniety');
      return naStrone();
    }
    if (akcja === 'sejf-zmien') {
      if (String(formularz.noweHaslo || '') !== String(formularz.noweHaslo2 || '')) return zarzadzaj(400, { blad: 'Nowe hasła nie są takie same.', otworz: 'haslo' });
      try {
        await sejf.zmienHaslo(String(formularz.hasloSejfu || ''), String(formularz.noweHaslo || ''));
      } catch (err) {
        if (err.kod === 'HASLO' && /Nieprawidłowe/.test(err.message)) await porazka(ip, 'vault password');
        return zarzadzaj(err.kod ? 400 : 500, { blad: err.message, otworz: 'haslo' });
      }
      loguj(`Page ${sciezka}: vault password changed (${ip})`);
      return zarzadzaj(200, { ok: 'Hasło do sejfu zmienione.' });
    }
    if (akcja === 'sejf-konto') {
      const usun = formularz.usun === '1';
      const wpisany = String(formularz.rachunek || '').trim();
      const rachunek = usun ? '' : wpisany ? nrb(wpisany) : formularz.zFaktur === '1' ? rachunekZFaktur(stan()) : '';
      if (!usun && !rachunek) return zarzadzaj(400, { blad: 'Numer rachunku jest niepoprawny – 26 cyfr NRB z poprawną sumą kontrolną.', otworz: 'konto' });
      try {
        await sejf.ustawRachunek(String(formularz.hasloSejfu || ''), rachunek);
      } catch (err) {
        if (err.kod === 'HASLO') await porazka(ip, 'vault password');
        return zarzadzaj(err.kod === 'HASLO' ? 401 : err.kod ? 400 : 500, { blad: err.message, otworz: 'konto' });
      }
      loguj(`Page ${sciezka}: vault transfer account ${usun ? 'removed' : 'saved'} (${ip})`);
      return zarzadzaj(200, { ok: usun ? 'Rachunek usunięty z sejfu.' : `Rachunek ${koncowkaKonta(rachunek)} zapisany w sejfie – plik przelewów gotowy do użycia.`, otworz: 'konto' });
    }
    if (akcja === 'sejf-wymien') {
      let nowe;
      try {
        const { opis: _o, ...dane } = sprawdzDane({
          metoda: formularz.metoda,
          token: formularz.token,
          cert: formularz.cert,
          klucz: formularz.klucz,
          hasloKlucza: formularz.hasloKlucza,
        });
        nowe = dane;
        // certyfikat z kluczem wygenerowanym w sejfie zostaje w zapasie przy nowym tokenie
        const stare = sejf.dane() || {};
        if (nowe.metoda === 'token' && stare.kluczZSejfu && stare.cert && stare.klucz) {
          Object.assign(nowe, { cert: stare.cert, klucz: stare.klucz, kluczZSejfu: true });
        }
        await sejf.zastap(String(formularz.hasloSejfu || ''), nowe);
      } catch (err) {
        if (err.kod === 'HASLO') await porazka(ip, 'vault password');
        return zarzadzaj(err.kod === 'HASLO' ? 401 : err.kod ? 400 : 500, { blad: err.message, otworz: 'wymien' });
      }
      loguj(`Page ${sciezka}: vault contents replaced (${ip})`);
      naSejf('otwarty');
      return zarzadzaj(200, {
        ok: nowe.metoda === 'token' ? 'Nowy token jest w sejfie – sprawdzam KSeF.' : 'Nowy certyfikat jest w sejfie – sprawdzam KSeF.',
        otworz: 'wymien',
      });
    }
    if (akcja === 'sejf-usun') {
      if (formularz.potwierdz !== '1') return zarzadzaj(400, { blad: 'Zaznacz „Tak, usuń sejf”.', otworz: 'usun' });
      try {
        await sejf.usun(String(formularz.hasloSejfu || ''));
      } catch (err) {
        if (err.kod === 'HASLO') await porazka(ip, 'vault password');
        return zarzadzaj(err.kod ? 400 : 500, { blad: err.message, otworz: 'usun' });
      }
      node.warn(`Page ${sciezka}: vault deleted (${ip})`);
      naSejf('usuniety');
      return naStrone();
    }
    return wyslij(res, 400, komunikat(naglowek, 'Nieznana akcja.'));
  }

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

module.exports = { stopka, stronaSejfu, zarejestrujStrone, normalizujSciezke, stronaFaktur, stronaLogowania, stronaPodgladu, znajdzFakture, stanZaplaty, fragmentyPoOdhaczeniu, znaczekTerminu, tokenSesji, esc, ileFaktur };
