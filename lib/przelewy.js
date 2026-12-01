/**
 * Plik przelewów z zaznaczonych faktur – formaty importu paczki przelewów w bankach, opracowane wyłącznie na podstawie
 * publicznie dostępnych w internecie opisów (nazwy banków tylko dla identyfikacji formatu, należą do ich właścicieli):
 *   nest-xml    – <przelewy><przelew>rach_obc, rachunek, nazwa, kwota, tresc, data</przelew></przelewy>, UTF-8
 *   nest-csv    – RACH_OBC;NAZWA;ADRES;RACHUNEK;BANK;KWOTA;TYTUL;DATA_ZLECENIA; (linie po 35 znaków „|”), UTF-8
 *   mbank, ing  – Elixir-0 (PLI): 110,data,grosze,bank,0,"nadawca","odbiorca",…,"51"/"53"; mBank UTF-8 (do 50 przelewów),
 *                 ING Windows-1250
 *   velo-xml    – jak nest-xml, ISO-8859-2
 *   pko-pain001 – ISO 20022 pain.001.001.09 (XML, UTF-8), bez podzielonej płatności
 *   xlsx        – arkusz Excel do wglądu / dla księgowej (wszystkie dane przelewów i faktur)
 * Zwykłe przelewy krajowe i podzielona płatność (MPP: /VAT/…/IDC/…/INV/…/TXT/…), tylko PLN i polskie konta
 * (NRB, 26 cyfr z poprawną sumą kontrolną).
 * (C) 2026 Marcin Chuć · MIT
 */
'use strict';
const { kwotaPrzelewu } = require('./faktury');
const { normalizujKonto, poprawneKonto, kontoCzytelne } = require('./platnosc');
const { arkusz } = require('./xlsx');

/**
 * Formaty pliku przelewów. vat – separator dziesiętny kwoty VAT w podzielonej płatności;
 * maks – najwięcej przelewów w pliku; bajty – największy plik.
 */
const FORMATY = {
  'nest-xml': { nazwa: 'Nest Bank – XML (UTF-8)', rodzaj: 'xml', kodowanie: 'utf-8', typ: 'application/xml; charset=utf-8', rozszerzenie: 'xml', vat: '.', maks: 1000 },
  'nest-csv': { nazwa: 'Nest Bank – CSV (UTF-8)', rodzaj: 'csv', kodowanie: 'utf-8', typ: 'text/csv; charset=utf-8', rozszerzenie: 'csv', vat: '.', maks: 1000 },
  mbank: { nazwa: 'mBank – Elixir-0 (UTF-8, do 50 przelewów)', rodzaj: 'elixir', kodowanie: 'utf-8', typ: 'text/plain; charset=utf-8', rozszerzenie: 'txt', przyrostek: '-mbank', vat: ',', maks: 50, bajty: 10240 },
  ing: { nazwa: 'ING – Elixir-0 / PLI (Windows-1250)', rodzaj: 'elixir', kodowanie: 'windows-1250', typ: 'text/plain; charset=windows-1250', rozszerzenie: 'pli', przyrostek: '-ing', vat: ',', maks: 1000 },
  'velo-xml': { nazwa: 'VeloBank – XML (ISO-8859-2)', rodzaj: 'xml', kodowanie: 'iso-8859-2', typ: 'application/xml; charset=iso-8859-2', rozszerzenie: 'xml', przyrostek: '-velobank', vat: ',', maks: 1000 },
  'pko-pain001': { nazwa: 'PKO BP – ISO 20022 pain.001.001.09 (XML, bez split payment)', rodzaj: 'pain001', kodowanie: 'utf-8', typ: 'application/xml; charset=utf-8', rozszerzenie: 'xml', przyrostek: '-pain001', vat: '.', maks: 1000, bezMpp: true },
  xlsx: { nazwa: 'Excel (XLSX) – do wglądu, dla księgowej', rodzaj: 'xlsx', typ: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', rozszerzenie: 'xlsx', vat: '.', maks: 1000 },
};
/** Stare nazwy formatów (wcześniejsze ustawienia). */
const ALIASY = { xml: 'nest-xml', csv: 'nest-csv' };
const formatZ = (f) => (FORMATY[ALIASY[f] || f] ? ALIASY[f] || f : '');

/** Polskie litery w kodowaniach jednobajtowych (reszta tekstu po czysc() to ASCII). */
const ZNAKI = {
  'iso-8859-2': { ą: 0xb1, ć: 0xe6, ę: 0xea, ł: 0xb3, ń: 0xf1, ó: 0xf3, ś: 0xb6, ź: 0xbc, ż: 0xbf, Ą: 0xa1, Ć: 0xc6, Ę: 0xca, Ł: 0xa3, Ń: 0xd1, Ó: 0xd3, Ś: 0xa6, Ź: 0xac, Ż: 0xaf },
  'windows-1250': { ą: 0xb9, ć: 0xe6, ę: 0xea, ł: 0xb3, ń: 0xf1, ó: 0xf3, ś: 0x9c, ź: 0x9f, ż: 0xbf, Ą: 0xa5, Ć: 0xc6, Ę: 0xca, Ł: 0xa3, Ń: 0xd1, Ó: 0xd3, Ś: 0x8c, Ź: 0x8f, Ż: 0xaf },
};
/** Tekst → bajty w kodowaniu pliku. */
function koduj(tekst, kodowanie = 'utf-8') {
  const mapa = ZNAKI[kodowanie];
  if (!mapa) return Buffer.from(tekst, 'utf8');
  const bajty = [];
  for (const z of tekst) {
    const k = z.charCodeAt(0);
    bajty.push(mapa[z] !== undefined ? mapa[z] : k < 0x80 ? k : 0x3f); // spoza kodowania → „?” (po czysc() nie występuje)
  }
  return Buffer.from(bajty);
}

const MAKS_PRZELEWOW = 1000;
const MAKS_POLA = 140;

/** NRB (26 cyfr, poprawna suma kontrolna) albo ''. */
function nrb(konto) {
  const s = normalizujKonto(konto);
  return /^\d{26}$/.test(s) && poprawneKonto(s) ? s : '';
}

const POLSKIE = 'ąćęłńóśźżĄĆĘŁŃÓŚŹŻ';
const DOZWOLONY = new RegExp(`[A-Za-z0-9${POLSKIE} ()_+\\-:;,.?/=@&]`);

/**
 * Tekst z dozwolonych znaków banku: litery (polskie też), cyfry, spacja ( ) _ + - : ; , . ? / = @ &.
 * Inne litery bez ogonków (é → e), myślniki → „-”, reszta → spacja; najwyżej `max` znaków.
 */
function czysc(tekst, max = MAKS_POLA) {
  let wynik = '';
  for (const z of String(tekst || '').normalize('NFC')) {
    if (DOZWOLONY.test(z)) wynik += z;
    else if (/[‐-―−]/.test(z)) wynik += '-';
    else {
      const baza = z.normalize('NFD').replace(/[̀-ͯ]/g, '');
      wynik += /^[A-Za-z]$/.test(baza) ? baza : /["'„”“‚’`]/.test(z) ? '' : ' ';
    }
  }
  return wynik.replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

/** Tekst w liniach po `szer` znaków (dzielenie po spacjach, za długie słowa cięte), najwyżej `linii` linii. */
function linie(tekst, szer = 35, linii = 4) {
  const wynik = [];
  let biezaca = '';
  for (let slowo of String(tekst).split(' ').filter(Boolean)) {
    while (slowo.length > szer) {
      if (biezaca) wynik.push(biezaca);
      biezaca = '';
      wynik.push(slowo.slice(0, szer));
      slowo = slowo.slice(szer);
    }
    if (!biezaca) biezaca = slowo;
    else if (biezaca.length + 1 + slowo.length <= szer) biezaca += ` ${slowo}`;
    else {
      wynik.push(biezaca);
      biezaca = slowo;
    }
  }
  if (biezaca) wynik.push(biezaca);
  return wynik.slice(0, linii);
}

const xmlTekst = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const kwotaZl = (v) => (Math.round(Number(v) * 100) / 100).toFixed(2);

/** Konto do przelewu z faktury: najpierw konto faktora, potem sprzedawcy – pierwsze poprawne NRB. */
function kontoFaktury(f) {
  const p = f.platnosc;
  if (!p || p.blad) return '';
  const konta = (p.kontaFaktora || []).length ? p.kontaFaktora : p.konta || [];
  for (const k of konta) {
    const n = nrb(typeof k === 'string' ? k : k.nr);
    if (n) return n;
  }
  return '';
}

/**
 * Przelew dla faktury kosztowej albo powód, dla którego nie trafi do pliku.
 * @returns {{ ok: true, rachunek, nazwa, kwota, tresc, mpp } | { ok: false, powod }}
 */
function przelewFaktury(f, { trybPrzelewu = 'brutto' } = {}) {
  if (!f || f.rodzaj !== 'koszt') return { ok: false, powod: 'to nie jest faktura kosztowa' };
  if ((f.waluta || 'PLN') !== 'PLN') return { ok: false, powod: `waluta ${f.waluta} – tylko PLN` };
  if (!f.platnosc) return { ok: false, powod: 'brak konta – faktura jeszcze nie pobrana z KSeF' };
  const rachunek = kontoFaktury(f);
  if (!rachunek) return { ok: false, powod: 'brak polskiego konta (NRB) na fakturze' };
  const mpp = !!f.platnosc.mpp;
  const kwota = kwotaPrzelewu(f, mpp ? 'brutto' : trybPrzelewu);
  if (!(kwota > 0)) return { ok: false, powod: 'nic do zapłaty' };
  const nazwa = czysc(f.kontrahent || f.nipKontrahenta || 'Odbiorca');
  let tresc;
  if (mpp) {
    const nip = String(f.nipKontrahenta || '').replace(/\D/g, '');
    if (!/^\d{10}$/.test(nip)) return { ok: false, powod: 'split payment bez NIP-u sprzedawcy' };
    tresc = `/VAT/${kwotaZl(f.vat)}/IDC/${nip}/INV/${czysc(f.numer, 35)}/TXT/${czysc(`KSeF ${f.ksef}`, 40)}`;
  } else {
    tresc = czysc(`${f.numer} KSeF ${f.ksef}`);
  }
  return { ok: true, rachunek, nazwa, kwota: kwotaZl(kwota), tresc, tytul: czysc(`${f.numer} KSeF ${f.ksef}`), mpp, vat: mpp ? kwotaZl(f.vat) : '' };
}

/** Tytuł podzielonej płatności: /VAT/…/IDC/…/INV/…/TXT/… (VAT z kropką albo przecinkiem, TXT najwyżej `txt` znaków). */
const tytulMpp = (p, sep, txt = 40) => `/VAT/${p.vat.replace('.', sep)}/IDC/${p.nip}/INV/${czysc(p.numer, 35)}/TXT/${czysc(`KSeF ${p.ksef}`, txt)}`;

/** Co 35 znaków „|” (Elixir-0: linie pola tekstowego). */
const co35 = (t) => (String(t).match(/.{1,35}/g) || ['']).join('|');

/**
 * Plik przelewów.
 * @param {{ rachunekNadawcy: string, data: string, faktury: object[], trybPrzelewu?: 'brutto'|'netto', format?: string, nadawca?: string, teraz?: number }} o
 * @returns {{ tresc: string|Buffer, xml?: string, typ: string, nazwaPliku: string, przelewy: object[], suma: string }}
 */
function plikPrzelewow({ rachunekNadawcy, data, faktury, trybPrzelewu = 'brutto', format = 'nest-xml', nadawca = '', teraz = Date.now() }) {
  const klucz = formatZ(format);
  const fmt = FORMATY[klucz];
  if (!fmt) throw Object.assign(new Error('Wybierz format pliku przelewów.'), { kod: 'DANE' });
  const maks = Math.min(fmt.maks, MAKS_PRZELEWOW);
  const rachObc = nrb(rachunekNadawcy);
  if (!rachObc) throw Object.assign(new Error('Wpisz poprawny numer swojego konta (26 cyfr NRB).'), { kod: 'DANE' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data)) || Number.isNaN(Date.parse(data))) {
    throw Object.assign(new Error('Wybierz datę przelewów.'), { kod: 'DANE' });
  }
  if (!faktury.length) throw Object.assign(new Error('Zaznacz faktury do zapłaty.'), { kod: 'DANE' });
  if (faktury.length > maks) throw Object.assign(new Error(`Najwyżej ${maks} przelewów w jednym pliku (${fmt.nazwa}) – zaznacz mniej faktur.`), { kod: 'DANE' });
  const przelewy = faktury.map((f) => {
    const p = przelewFaktury(f, { trybPrzelewu });
    if (!p.ok) throw Object.assign(new Error(`${f.numer}: ${p.powod}`), { kod: 'DANE' });
    if (p.rachunek === rachObc) throw Object.assign(new Error(`${f.numer}: konto odbiorcy jest takie samo jak Twoje`), { kod: 'DANE' });
    if (p.mpp && fmt.bezMpp) throw Object.assign(new Error(`${f.numer}: split payment – w formacie ${fmt.nazwa} nieobsługiwany; wybierz inny format albo zapłać ręcznie`), { kod: 'DANE' });
    return { ...p, ksef: f.ksef, numer: f.numer, nip: String(f.nipKontrahenta || '').replace(/\D/g, ''), termin: (f.platnosc && f.platnosc.termin) || '', dataFaktury: f.data || '' };
  });
  const grosze = przelewy.reduce((s, p) => s + Math.round(Number(p.kwota) * 100), 0);
  const suma = (grosze / 100).toFixed(2);
  const nazwaPliku = `przelewy-${data}${fmt.przyrostek || ''}.${fmt.rozszerzenie}`;
  const wynik = (tekst) => ({ tresc: koduj(tekst, fmt.kodowanie), typ: fmt.typ, nazwaPliku, przelewy, suma });
  if (fmt.rodzaj === 'csv') {
    // bez średników w polach (separator), linie po 35 znaków oddzielone „|”, data RRRRMMDD
    const pole = (t) => String(t).replace(/;/g, ',');
    const tresc = przelewy
      .map((p) =>
        [
          rachObc,
          linie(pole(p.nazwa), 35, 2).join('|'),
          '',
          p.rachunek,
          '',
          p.kwota,
          p.mpp ? pole(tytulMpp(p, fmt.vat)) : linie(pole(p.tytul), 35, 4).join('|'),
          data.replace(/-/g, ''),
        ]
          .map((x) => `${x};`)
          .join('') + '\r\n',
      )
      .join('');
    return wynik(tresc);
  }
  if (fmt.rodzaj === 'elixir') {
    // Elixir-0: 110,data,kwota w groszach,bank nadawcy,0,"rachunek nadawcy","rachunek odbiorcy","nadawca","odbiorca",0,
    // bank odbiorcy,"tytuł","","","51" (53 – podzielona płatność; tytuł /VAT/…, „|” co 35 znaków)
    const q = (t) => `"${String(t).replace(/"/g, '')}"`;
    const nad = linie(czysc(nadawca), 35, 4).join('|');
    const tresc = przelewy
      .map((p) =>
        [
          '110',
          data.replace(/-/g, ''),
          String(Math.round(Number(p.kwota) * 100)),
          rachObc.slice(2, 10),
          '0',
          q(rachObc),
          q(p.rachunek),
          q(nad),
          q(linie(p.nazwa, 35, 4).join('|')),
          '0',
          p.rachunek.slice(2, 10),
          q(p.mpp ? co35(tytulMpp(p, fmt.vat, 33)) : linie(p.tytul, 35, 4).join('|')),
          q(''),
          q(''),
          q(p.mpp ? '53' : '51'),
        ].join(',') + '\r\n',
      )
      .join('');
    const plik = wynik(tresc);
    if (fmt.bajty && plik.tresc.length > fmt.bajty) {
      throw Object.assign(new Error(`Plik ma ${plik.tresc.length} B – ${fmt.nazwa} przyjmuje najwyżej ${fmt.bajty} B; zaznacz mniej faktur.`), { kod: 'DANE' });
    }
    return plik;
  }
  if (fmt.rodzaj === 'pain001') {
    // ISO 20022 pain.001.001.09 – jedna paczka (PmtInf) z datą wykonania, przelewy krajowe w PLN
    const x = xmlTekst;
    const nazwa = czysc(nadawca || 'Zleceniodawca');
    const czas = new Date(teraz);
    const id = `AFYA-${czas.toISOString().replace(/\D/g, '').slice(0, 14)}-${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
    const tresc =
      '<?xml version="1.0" encoding="UTF-8"?>\r\n' +
      '<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\r\n' +
      '  <CstmrCdtTrfInitn>\r\n' +
      `    <GrpHdr><MsgId>${id}</MsgId><CreDtTm>${czas.toISOString().slice(0, 19)}</CreDtTm><NbOfTxs>${przelewy.length}</NbOfTxs><CtrlSum>${suma}</CtrlSum><InitgPty><Nm>${x(nazwa)}</Nm></InitgPty></GrpHdr>\r\n` +
      `    <PmtInf><PmtInfId>${id}-1</PmtInfId><PmtMtd>TRF</PmtMtd><NbOfTxs>${przelewy.length}</NbOfTxs><CtrlSum>${suma}</CtrlSum>\r\n` +
      `      <ReqdExctnDt><Dt>${data}</Dt></ReqdExctnDt><Dbtr><Nm>${x(nazwa)}</Nm></Dbtr>\r\n` +
      `      <DbtrAcct><Id><IBAN>PL${rachObc}</IBAN></Id><Ccy>PLN</Ccy></DbtrAcct><DbtrAgt><FinInstnId><Othr><Id>NOTPROVIDED</Id></Othr></FinInstnId></DbtrAgt>\r\n` +
      przelewy
        .map(
          (p, i) =>
            `      <CdtTrfTxInf><PmtId><EndToEndId>${x(czysc(p.numer, 35).replace(/\s/g, '') || `F${i + 1}`)}</EndToEndId></PmtId>` +
            `<Amt><InstdAmt Ccy="PLN">${p.kwota}</InstdAmt></Amt><Cdtr><Nm>${x(p.nazwa)}</Nm></Cdtr>` +
            `<CdtrAcct><Id><IBAN>PL${p.rachunek}</IBAN></Id></CdtrAcct><RmtInf><Ustrd>${x(p.tytul)}</Ustrd></RmtInf></CdtTrfTxInf>\r\n`,
        )
        .join('') +
      '    </PmtInf>\r\n  </CstmrCdtTrfInitn>\r\n</Document>\r\n';
    return wynik(tresc);
  }
  if (fmt.rodzaj === 'xlsx') {
    const wiersze = [
      ['Lp.', 'Data przelewu', 'Odbiorca', 'NIP odbiorcy', 'Rachunek odbiorcy', 'Kwota', 'Waluta', 'Tytuł przelewu', 'Split payment – VAT', 'Numer faktury', 'Data faktury', 'Termin płatności', 'Numer KSeF', 'Rachunek nadawcy'],
      ...przelewy.map((p, i) => [i + 1, data, p.nazwa, p.nip, kontoCzytelne(p.rachunek), Number(p.kwota), 'PLN', p.mpp ? tytulMpp(p, '.') : p.tytul, p.vat ? Number(p.vat) : '', p.numer, p.dataFaktury, p.termin, p.ksef, kontoCzytelne(rachObc)]),
      ['', '', `Razem (${przelewy.length})`, '', '', Number(suma), 'PLN'],
    ];
    const tresc = arkusz(wiersze, { nazwa: `Przelewy ${data}`, szerokosci: [5, 13, 38, 13, 34, 13, 7, 60, 12, 20, 12, 14, 38, 34] });
    return { tresc, typ: fmt.typ, nazwaPliku, przelewy, suma };
  }
  const xml =
    `<?xml version="1.0" encoding="${fmt.kodowanie === 'utf-8' ? 'UTF-8' : fmt.kodowanie}"?>\r\n<przelewy>\r\n` +
    przelewy
      .map(
        (p) =>
          '  <przelew>\r\n' +
          `    <rach_obc>${rachObc}</rach_obc>\r\n` +
          `    <rachunek>${p.rachunek}</rachunek>\r\n` +
          `    <nazwa>${xmlTekst(p.nazwa)}</nazwa>\r\n` +
          `    <kwota>${p.kwota}</kwota>\r\n` +
          `    <tresc>${xmlTekst(p.mpp ? tytulMpp(p, fmt.vat) : p.tytul)}</tresc>\r\n` +
          `    <data>${data}</data>\r\n` +
          '  </przelew>\r\n',
      )
      .join('') +
    '</przelewy>\r\n';
  return { ...wynik(xml), xml };
}

module.exports = { plikPrzelewow, przelewFaktury, kontoFaktury, czysc, nrb, linie, koduj, formatZ, FORMATY, MAKS_PRZELEWOW };
