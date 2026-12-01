'use strict';
const { inneKwoty } = require('./platnosc');
/**
 * Faktury z KSeF → dziennik miesiąca: przychody (sprzedaż) i koszty (zakupy),
 * sumy netto / VAT / brutto, gotowe teksty SMS. Miesiące liczone w strefie Europe/Warsaw.
 */

const STREFA = 'Europe/Warsaw';

const DOMYSLNY_SZABLON_PRZYCHODU = 'Przychód %kwota% – %kontrahent%, FV %numer%, KSeF %ksef%';
const DOMYSLNY_SZABLON_KOSZTU = 'Koszt %kwota% – %kontrahent%, FV %numer%, %platnosc%, KSeF %ksef%';

const MIESIACE = ['styczeń', 'luty', 'marzec', 'kwiecień', 'maj', 'czerwiec', 'lipiec', 'sierpień', 'wrzesień', 'październik', 'listopad', 'grudzień'];

const TYPY = {
  Vat: 'VAT',
  Zal: 'zaliczkowa',
  Kor: 'korygująca',
  Roz: 'rozliczeniowa',
  Upr: 'uproszczona',
  KorZal: 'korekta zaliczkowej',
  KorRoz: 'korekta rozliczeniowej',
  VatPef: 'PEF',
  VatPefSp: 'PEF specjalizowana',
  KorPef: 'korekta PEF',
  VatRr: 'VAT RR',
  KorVatRr: 'korekta VAT RR',
};

// ------------------------------------------------------------------ czas i miesiące

const czesciCzasu = new Intl.DateTimeFormat('en-US', {
  timeZone: STREFA,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** Data/czas w Warszawie: { rok, miesiac (1–12), dzien, godzina, minuta, sekunda }. */
function wWarszawie(chwila) {
  const p = {};
  czesciCzasu.formatToParts(new Date(chwila)).forEach((x) => (p[x.type] = Number(x.value)));
  return { rok: p.year, miesiac: p.month, dzien: p.day, godzina: p.hour, minuta: p.minute, sekunda: p.second };
}

/** Przesunięcie Warszawy względem UTC w minutach (60 zimą, 120 latem). */
function przesuniecie(chwila) {
  const ms = Math.floor(new Date(chwila).getTime() / 1000) * 1000;
  const w = wWarszawie(ms);
  return Math.round((Date.UTC(w.rok, w.miesiac - 1, w.dzien, w.godzina, w.minuta, w.sekunda) - ms) / 60000);
}

const dwa = (n) => String(n).padStart(2, '0');

/** 'YYYY-MM' miesiąca, w którym w Warszawie wypada podana chwila. */
function miesiacChwili(chwila) {
  const w = wWarszawie(chwila);
  return `${w.rok}-${dwa(w.miesiac)}`;
}

function przesunMiesiac(miesiac, o) {
  const [r, m] = miesiac.split('-').map(Number);
  const d = new Date(Date.UTC(r, m - 1 + o, 1));
  return `${d.getUTCFullYear()}-${dwa(d.getUTCMonth() + 1)}`;
}

/** Północ 1. dnia miesiąca w Warszawie, ISO 8601 z przesunięciem, np. 2026-11-01T00:00:00+01:00. */
function poczatekMiesiaca(miesiac) {
  const [r, m] = miesiac.split('-').map(Number);
  // zmiana czasu nigdy nie wypada o północy 1. dnia – wystarczy przesunięcie z tej doby
  const off = przesuniecie(Date.UTC(r, m - 1, 1, 0));
  const znak = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${r}-${dwa(m)}-01T00:00:00${znak}${dwa(Math.floor(a / 60))}:${dwa(a % 60)}`;
}

/** „listopad 2026”. */
const nazwaMiesiaca = (miesiac) => {
  const [r, m] = miesiac.split('-').map(Number);
  return `${MIESIACE[m - 1]} ${r}`;
};

/** „11.2026”. */
const krotkiMiesiac = (miesiac) => `${miesiac.slice(5, 7)}.${miesiac.slice(0, 4)}`;

/** Data do pokazania – zawsze RRRR-MM-DD (na stronie, w PDF i w SMS-ach). */
function dataPl(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

// ------------------------------------------------------------------ kwoty

const grosze = (v) => Math.round(Number(v || 0) * 100);
const zGroszy = (g) => g / 100;

/** 1234.5 → „1 234,50” (zwykła spacja – bez znaków spoza alfabetu GSM w SMS-ie). */
function kwotaTekst(v) {
  const g = grosze(v);
  const znak = g < 0 ? '-' : '';
  const a = Math.abs(g);
  const zl = String(Math.floor(a / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${znak}${zl},${dwa(a % 100)}`;
}

const symbol = (waluta) => (!waluta || waluta === 'PLN' ? 'zł' : waluta);

/** Kwota do wklejenia w przelew: bez spacji, z kropką albo przecinkiem, np. 1518.44. */
function kwotaDoKopii(v, separator = '.') {
  const g = grosze(v);
  const a = Math.abs(g);
  return `${g < 0 ? '-' : ''}${Math.floor(a / 100)}${separator === ',' ? ',' : '.'}${dwa(a % 100)}`;
}

/**
 * Rozliczenie na fakturze (Fa/Rozliczenie): „do zapłaty” − brutto, czyli obciążenia − odliczenia poza wartością
 * faktury (np. rata za sprzęt, opłaty wspólnoty). 0, gdy faktury nie ma w XML albo nie ma rozliczenia.
 */
function doplataRozliczenia(f) {
  const p = f && f.platnosc;
  if (!p || typeof p.doZaplaty !== 'number' || typeof f.brutto !== 'number') return 0;
  return zGroszy(grosze(p.doZaplaty) - grosze(f.brutto));
}

/** Nadpłata „do rozliczenia” zamiast kwoty do zapłaty – nic nie przelewamy. */
const nadplata = (f) => {
  const r = f && f.platnosc && f.platnosc.rozliczenie;
  return r && typeof r.doZaplaty !== 'number' && typeof r.doRozliczenia === 'number' ? r.doRozliczenia : null;
};

/**
 * Kwota przelewu dla faktury kosztowej: brutto albo netto – z rozliczeniem z faktury („do zapłaty” = brutto
 * + obciążenia − odliczenia; w trybie netto: do zapłaty − VAT). Nadpłata „do rozliczenia” → 0.
 */
function kwotaPrzelewu(f, tryb = 'brutto') {
  if (nadplata(f) !== null) return 0;
  const dopl = doplataRozliczenia(f);
  return zGroszy(grosze(tryb === 'netto' ? f.netto : f.brutto) + grosze(dopl));
}

/** Faktura z kwotami „do zapłaty” (netto i brutto powiększone o rozliczenie) – do kafli pieniędzy. */
function zRozliczeniem(f) {
  const dopl = doplataRozliczenia(f);
  return dopl ? { ...f, netto: zGroszy(grosze(f.netto) + grosze(dopl)), brutto: zGroszy(grosze(f.brutto) + grosze(dopl)) } : f;
}

/** Kwota faktury wg ustawienia: netto / brutto / oba. */
function kwotaFaktury(f, tryb) {
  const s = symbol(f.waluta);
  if (tryb === 'brutto') return `${kwotaTekst(f.brutto)} ${s} brutto`;
  if (tryb === 'oba') return `${kwotaTekst(f.netto)} ${s} netto (${kwotaTekst(f.brutto)} ${s} brutto)`;
  return `${kwotaTekst(f.netto)} ${s} netto`;
}

// ------------------------------------------------------------------ faktury

/**
 * Metadane KSeF → wiersz dziennika.
 * @param {object} f  InvoiceMetadata z KSeF
 * @param {'przychod'|'koszt'} rodzaj
 * @param {'Issue'|'PermanentStorage'} typDaty – według której daty przypisać miesiąc
 */
function normalizuj(f, rodzaj, typDaty = 'Issue') {
  const przychod = rodzaj === 'przychod';
  const druga = przychod ? f.buyer || {} : f.seller || {};
  const nipDrugiej = przychod ? ((f.buyer || {}).identifier || {}).value || '' : (f.seller || {}).nip || '';
  const netto = zGroszy(grosze(f.netAmount));
  const brutto = zGroszy(grosze(f.grossAmount));
  const otrzymana = f.acquisitionDate || f.permanentStorageDate || f.invoicingDate || '';
  const dataMiesiaca = typDaty === 'Issue' ? f.issueDate : f.permanentStorageDate || otrzymana;
  return {
    ksef: f.ksefNumber,
    numer: f.invoiceNumber || '',
    data: f.issueDate || '',
    otrzymana,
    rodzaj,
    typ: f.invoiceType || '',
    korekta: /^Kor/.test(f.invoiceType || ''),
    kontrahent: druga.name || '',
    nipKontrahenta: nipDrugiej,
    netto,
    vat: zGroszy(grosze(brutto) - grosze(netto)),
    brutto,
    vatPln: f.vatAmount === undefined || f.vatAmount === null ? null : zGroszy(grosze(f.vatAmount)),
    waluta: f.currency || 'PLN',
    miesiac: /^\d{4}-\d{2}-\d{2}$/.test(dataMiesiaca || '') ? dataMiesiaca.slice(0, 7) : miesiacChwili(dataMiesiaca || Date.now()),
  };
}

/** Kolejność w dzienniku: data wystawienia, potem data otrzymania. */
const porzadek = (a, b) => (a.data || '').localeCompare(b.data || '') || (a.otrzymana || '').localeCompare(b.otrzymana || '');

/** Sumy wg waluty: { PLN: { ile, netto, vat, brutto } }. */
function sumy(lista) {
  const g = {};
  for (const f of lista) {
    const w = f.waluta || 'PLN';
    g[w] = g[w] || { ile: 0, netto: 0, vat: 0, brutto: 0 };
    g[w].ile++;
    g[w].netto += grosze(f.netto);
    g[w].vat += grosze(f.vat);
    g[w].brutto += grosze(f.brutto);
  }
  const wynik = {};
  Object.keys(g)
    .sort((a, b) => (a === 'PLN' ? -1 : b === 'PLN' ? 1 : a.localeCompare(b)))
    .forEach((w) => (wynik[w] = { ile: g[w].ile, netto: zGroszy(g[w].netto), vat: zGroszy(g[w].vat), brutto: zGroszy(g[w].brutto) }));
  return wynik;
}

/** Wynik = przychody − koszty, wg waluty. */
function wynikMiesiaca(sP, sK) {
  const wynik = {};
  new Set([...Object.keys(sP), ...Object.keys(sK)]).forEach((w) => {
    const p = sP[w] || { netto: 0, vat: 0, brutto: 0 };
    const k = sK[w] || { netto: 0, vat: 0, brutto: 0 };
    wynik[w] = {
      netto: zGroszy(grosze(p.netto) - grosze(k.netto)),
      vat: zGroszy(grosze(p.vat) - grosze(k.vat)),
      brutto: zGroszy(grosze(p.brutto) - grosze(k.brutto)),
    };
  });
  return wynik;
}

/** Zapłacona / otrzymana: według XML faktury (Zaplacono) albo odhaczona na stronie. */
/** Dzisiejsza data w Polsce (YYYY-MM-DD). */
const dzisWarszawa = (teraz = Date.now()) => new Date(teraz).toLocaleDateString('sv-SE', { timeZone: 'Europe/Warsaw' });

/**
 * Wpis ze strony: odhaczona (zapłacona / otrzymana) albo przelew zaplanowany na dzień – po tym dniu
 * faktura liczy się jako zapłacona.
 * @returns {{ zaplacona: boolean, plan: string, czas: string, zPlanu: boolean }}
 */
function wpisZaplaty(wpis, dzis = dzisWarszawa()) {
  if (!wpis) return { zaplacona: false, plan: '', czas: '', zPlanu: false };
  if (wpis.plan) {
    return dzis > wpis.plan
      ? { zaplacona: true, plan: wpis.plan, czas: wpis.plan, zPlanu: true }
      : { zaplacona: false, plan: wpis.plan, czas: wpis.czas || '', zPlanu: false };
  }
  return { zaplacona: true, plan: '', czas: wpis.czas || '', zPlanu: false };
}

const czyZaplacona = (f, zaplacone = {}, dzis = dzisWarszawa()) =>
  !!((f.platnosc && f.platnosc.zaplacono) || wpisZaplaty(zaplacone[f.ksef], dzis).zaplacona);

/**
 * Pieniądze miesiąca (wg waluty): otrzymano / czekamy (przychody), wydano / do wydania (koszty),
 * zysk operacyjny obecny (otrzymano − wydano) i oczekiwany (wszystkie przychody − wszystkie koszty).
 */
function rozliczenieMiesiaca(d, zaplacone = {}) {
  // Dwie różne rzeczy: KOSZT = wartość faktury (np. odsetki leasingu 90,08), PIENIĄDZE = kwota „do zapłaty”
  // z rozliczeniem z faktury (odsetki + rata kapitałowa = 3 311,60). Otrzymano / czekamy / wydano / do wydania
  // to pieniądze (przelewy), zysk operacyjny – z wartości faktur (raty kapitałowe, sprzęt na raty itp. nie są kosztem).
  const P = d.przychody.map(zRozliczeniem);
  const K = d.koszty.map(zRozliczeniem);
  const czesc = (lista, zaplacona) => sumy(lista.filter((f) => czyZaplacona(f, zaplacone) === zaplacona));
  const otrzymano = czesc(P, true);
  const czekamy = czesc(P, false);
  const wydano = czesc(K, true);
  const doWydania = czesc(K, false);
  const fakturyOtrzymane = czesc(d.przychody, true);
  const fakturyZaplacone = czesc(d.koszty, true);
  const sP = d.sumy.przychody;
  const sK = d.sumy.koszty;
  const roznice = (lista) => {
    const r = {};
    lista.forEach((f) => {
      const dopl = doplataRozliczenia(f);
      if (dopl) r[f.waluta || 'PLN'] = zGroszy(grosze(r[f.waluta || 'PLN'] || 0) + grosze(dopl));
    });
    return r;
  };
  const rozP = roznice(d.przychody);
  const rozK = roznice(d.koszty);
  const waluty = [...new Set([...Object.keys(d.sumy.przychody), ...Object.keys(d.sumy.koszty)])];
  const pusta = { ile: 0, netto: 0, vat: 0, brutto: 0 };
  const wynik = {};
  (waluty.length ? waluty : ['PLN']).forEach((w) => {
    const r = (x) => x[w] || pusta;
    const roznica = (a, b) => ({
      netto: zGroszy(grosze(a.netto) - grosze(b.netto)),
      vat: zGroszy(grosze(a.vat) - grosze(b.vat)),
      brutto: zGroszy(grosze(a.brutto) - grosze(b.brutto)),
    });
    wynik[w] = {
      otrzymano: r(otrzymano),
      czekamy: r(czekamy),
      wydano: r(wydano),
      doWydania: r(doWydania),
      zyskObecny: roznica(r(fakturyOtrzymane), r(fakturyZaplacone)),
      zyskOczekiwany: roznica(sP[w] || pusta, sK[w] || pusta),
      przychody: r(sP),
      koszty: r(sK),
      rozliczenia: { przychody: rozP[w] || 0, koszty: rozK[w] || 0 },
    };
  });
  return wynik;
}

/** Dziennik jednego miesiąca: { miesiac, przychody, koszty, sumy: { przychody, koszty, wynik } }. */
function dziennik(miesiac, przychody, koszty) {
  const p = [...przychody].sort(porzadek);
  const k = [...koszty].sort(porzadek);
  const sP = sumy(p);
  const sK = sumy(k);
  return { miesiac, przychody: p, koszty: k, sumy: { przychody: sP, koszty: sK, wynik: wynikMiesiaca(sP, sK) } };
}

/** „przychody 45 000,00 zł, koszty 12 000,00 zł, wynik 33 000,00 zł netto” (+ inne waluty). */
function sumaTekst(d, tryb) {
  const pole = tryb === 'brutto' ? 'brutto' : 'netto';
  const waluty = [...new Set([...Object.keys(d.sumy.przychody), ...Object.keys(d.sumy.koszty)])];
  if (!waluty.length) waluty.push('PLN');
  const czesci = waluty.map((w) => {
    const p = (d.sumy.przychody[w] || {})[pole] || 0;
    const k = (d.sumy.koszty[w] || {})[pole] || 0;
    const s = symbol(w);
    return `przychody ${kwotaTekst(p)} ${s}, koszty ${kwotaTekst(k)} ${s}, wynik ${kwotaTekst(zGroszy(grosze(p) - grosze(k)))} ${s}`;
  });
  return `${czesci.join(' + ')} ${pole}`;
}

// ------------------------------------------------------------------ SMS

const POLSKIE = { ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z' };
const TYPOGRAFIA = { '–': '-', '—': '-', '„': '"', '”': '"', '“': '"', '’': "'", '‘': "'", '…': '...', ' ': ' ', ' ': ' ' };

/** ą → a, ł → l … oraz typograficzne znaki (–, „”) → ASCII, żeby SMS miał 160, a nie 70 znaków. */
function bezPolskichZnakow(tekst) {
  return String(tekst)
    .replace(/[ąćęłńóśźż]/gi, (z) => {
      const m = POLSKIE[z.toLowerCase()];
      return z === z.toLowerCase() ? m : m.toUpperCase();
    })
    .replace(/[–—„”“’‘…  ]/g, (z) => TYPOGRAFIA[z]);
}

/** Pola do szablonu SMS dla jednej faktury. */
function polaSms(f, { tryb = 'netto', firma = '', suma = '', trybPrzelewu = 'brutto' } = {}) {
  const s = symbol(f.waluta);
  const p = f.platnosc || {};
  const konto = ((p.kontaFaktora || []).length ? p.kontaFaktora : p.konta || [])[0];
  const inne = inneKwoty(f);
  // „konto …, termin …, UWAGA …” – tylko te części, które są na fakturze
  const dopl = doplataRozliczenia(f);
  const nadpl = nadplata(f);
  const platnosc = [
    dopl ? `do zapłaty ${kwotaTekst(kwotaPrzelewu(f, 'brutto'))} ${s} (faktura ${kwotaTekst(f.brutto)} ${s} ${dopl > 0 ? '+' : '−'} rozliczenie ${kwotaTekst(Math.abs(dopl))} ${s})` : '',
    nadpl !== null ? `nadpłata do rozliczenia ${kwotaTekst(nadpl)} ${s} – nic do zapłaty` : '',
    konto ? `konto ${konto.czytelny}` : '',
    p.termin ? `termin ${dataPl(p.termin)}` : '',
    p.zaplacono ? 'zapłacona' : '',
    inne.length ? `UWAGA: w opisie faktury kwota ${inne.map((k) => `${kwotaTekst(k)} ${s}`).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(', ');
  return {
    konto: konto ? konto.czytelny : '',
    termin: dataPl(p.termin),
    platnosc,
    przelew: f.rodzaj === 'koszt' ? `${kwotaTekst(kwotaPrzelewu(f, trybPrzelewu))} ${s}` : '',
    numer: f.numer,
    ksef: f.ksef,
    kontrahent: f.kontrahent || f.nipKontrahenta || '',
    nip: f.nipKontrahenta,
    netto: `${kwotaTekst(f.netto)} ${s}`,
    vat: `${kwotaTekst(f.vat)} ${s}`,
    brutto: `${kwotaTekst(f.brutto)} ${s}`,
    kwota: kwotaFaktury(f, tryb),
    waluta: f.waluta,
    data: dataPl(f.data),
    typ: TYPY[f.typ] || f.typ,
    miesiac: krotkiMiesiac(f.miesiac),
    firma,
    suma,
  };
}

/** Podstawia %pola% w szablonie (nieznane zostawia), sprząta puste nawiasy i spacje. */
function tekstSms(szablon, pola, bezPl = false) {
  const tekst = String(szablon || '')
    .replace(/%(\w+)%/g, (cale, klucz) =>
      klucz in pola ? (pola[klucz] === null || pola[klucz] === undefined ? '' : String(pola[klucz])) : cale,
    )
    .replace(/\(\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .replace(/(,\s*)+(?=,|$)/g, '') // puste pole w środku: „FV 1, , KSeF” → „FV 1, KSeF”
    .replace(/\s+,/g, ',')
    .trim();
  return bezPl ? bezPolskichZnakow(tekst) : tekst;
}

module.exports = {
  DOMYSLNY_SZABLON_PRZYCHODU,
  DOMYSLNY_SZABLON_KOSZTU,
  TYPY,
  wWarszawie,
  miesiacChwili,
  przesunMiesiac,
  poczatekMiesiaca,
  nazwaMiesiaca,
  krotkiMiesiac,
  dataPl,
  kwotaTekst,
  kwotaFaktury,
  kwotaDoKopii,
  kwotaPrzelewu,
  doplataRozliczenia,
  nadplata,
  zRozliczeniem,
  symbol,
  normalizuj,
  porzadek,
  sumy,
  dziennik,
  czyZaplacona,
  wpisZaplaty,
  dzisWarszawa,
  rozliczenieMiesiaca,
  sumaTekst,
  polaSms,
  tekstSms,
  bezPolskichZnakow,
};
