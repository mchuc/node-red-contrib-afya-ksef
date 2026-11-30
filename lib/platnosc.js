'use strict';
/**
 * Dane do przelewu z XML faktury (FA(2) / FA(3), sekcja Fa/Platnosc): konto, bank, termin,
 * forma płatności, czy zapłacono, split payment (MPP, Adnotacje/P_18A), link do płatności.
 * Metadane KSeF tego nie zawierają – XML pobieramy raz na fakturę (GET /invoices/ksef/{numer}).
 */

const FORMY = { 1: 'gotówka', 2: 'karta', 3: 'bon', 4: 'czek', 5: 'kredyt', 6: 'przelew', 7: 'płatność mobilna' };

const ENCJE = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const odkoduj = (s) =>
  String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (c, e) =>
      e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENCJE[e.toLowerCase()],
    )
    .trim();

/** Wszystkie bloki <Nazwa>…</Nazwa> (z dowolnym prefiksem przestrzeni nazw). */
function bloki(xml, nazwa) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${nazwa}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${nazwa}>`, 'g');
  const wynik = [];
  let m;
  while ((m = re.exec(xml))) wynik.push(m[1]);
  return wynik;
}
const pole = (xml, nazwa) => {
  const b = bloki(xml, nazwa);
  return b.length ? odkoduj(b[0]) : '';
};

/** Numer rachunku: same znaki alfanumeryczne; polski NRB bez „PL” (26 cyfr). */
function normalizujKonto(nr) {
  const s = String(nr || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  return /^PL\d{26}$/.test(s) ? s.slice(2) : s;
}

/** Zapis do oczu: „61 1090 1014 0000 0712 1981 2874” (NRB) albo IBAN w grupach po 4. */
function kontoCzytelne(nr) {
  const s = normalizujKonto(nr);
  if (/^\d{26}$/.test(s)) return `${s.slice(0, 2)} ${s.slice(2).replace(/(\d{4})(?=\d)/g, '$1 ')}`;
  return s.replace(/(.{4})(?=.)/g, '$1 ');
}

/** Suma kontrolna IBAN / NRB (mod 97) – ostrzeżenie przy literówce w fakturze. */
function poprawneKonto(nr) {
  let s = normalizujKonto(nr);
  if (/^\d{26}$/.test(s)) s = `PL${s}`;
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const przestawione = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, (z) => String(z.charCodeAt(0) - 55));
  let r = 0;
  for (const c of przestawione) r = (r * 10 + Number(c)) % 97;
  return r === 1;
}

/** Kwoty zapisane w tekście: 1 234,56 / 1.234,56 / 1234.56 – bez dat (30.11.2026) i godzin. */
function kwotyZTekstu(tekst) {
  const wynik = [];
  const re = /(?<![\d.,])(\d{1,3}(?:[ \u00a0.]\d{3})+|\d+)[,.](\d{2})(?![.,]?\d)/g;
  let m;
  while ((m = re.exec(String(tekst)))) wynik.push(Number(`${m[1].replace(/[ \u00a0.]/g, '')}.${m[2]}`));
  return wynik;
}

/** Słowa, przy których kwota w opisie dotyczy płatności (a nie np. kapitału zakładowego w stopce). */
const O_PLATNOSCI = /zapła|płat|przelew|należn|\brat[ay]?\b|wpła|dopła|nadpła|potrąc|kompensat|rozlicz|zaliczk|do zapł/i;

/** Formułki rejestrowe bez związku z płatnością: „kapitał zakładowy … w całości wpłacony / opłacony”. */
const bezKapitalu = (t) => String(t).replace(/kapita[łl]\s+zak[łl]adow\w*[^.;\n]*/giu, ' ');

/** Uwagi z faktury: opisy dodatkowe, opis płatności, stopka, załącznik – to, co ludzie piszą „w komentarzu”. */
function uwagiZFaktury(xml, fa) {
  const uwagi = [];
  const dodaj = (skad, klucz, tekst) => {
    const t = String(tekst || '').replace(/\s+/g, ' ').trim();
    if (t) uwagi.push({ skad, klucz: String(klucz || '').trim(), tekst: t });
  };
  bloki(fa, 'DodatkowyOpis').forEach((b) => dodaj('opis dodatkowy', pole(b, 'Klucz'), pole(b, 'Wartosc')));
  const p = bloki(fa, 'Platnosc')[0] || '';
  dodaj('płatność', 'opis płatności', pole(p, 'OpisPlatnosci'));
  bloki(p, 'TerminPlatnosci').forEach((t) => dodaj('płatność', 'termin', pole(t, 'TerminOpis')));
  const rozl = bloki(fa, 'Rozliczenie')[0] || '';
  bloki(rozl, 'Obciazenia').forEach((b) => dodaj('rozliczenie', `obciążenie ${pole(b, 'Kwota')}`, pole(b, 'Powod')));
  bloki(rozl, 'Odliczenia').forEach((b) => dodaj('rozliczenie', `odliczenie ${pole(b, 'Kwota')}`, pole(b, 'Powod')));
  const stopka = bloki(xml, 'Stopka')[0] || '';
  bloki(stopka, 'Informacje').forEach((b) => dodaj('stopka', '', pole(b, 'StopkaFaktury')));
  bloki(xml, 'BlokDanych').forEach((b) => {
    const tytul = pole(b, 'ZNaglowek');
    bloki(b, 'MetaDane').forEach((md) => dodaj('załącznik', [tytul, pole(md, 'ZKlucz')].filter(Boolean).join(' – '), pole(md, 'ZWartosc')));
    bloki(b, 'Akapit').forEach((a) => dodaj('załącznik', tytul, odkoduj(a)));
    bloki(b, 'Tabela').forEach((t) => dodaj('załącznik', tytul, pole(t, 'Opis')));
  });
  return uwagi.map((u) => {
    const tekst = bezKapitalu(`${u.klucz} ${u.tekst}`);
    const oPlatnosci = O_PLATNOSCI.test(tekst);
    return { ...u, kwoty: oPlatnosci ? kwotyZTekstu(bezKapitalu(u.tekst)) : [], oPlatnosci };
  });
}

function rachunki(xml, nazwa) {
  return bloki(xml, nazwa)
    .map((b) => ({
      nr: normalizujKonto(pole(b, 'NrRB')),
      swift: pole(b, 'SWIFT'),
      bank: pole(b, 'NazwaBanku'),
      opis: pole(b, 'OpisRachunku'),
    }))
    .filter((r) => r.nr)
    .map((r) => ({ ...r, czytelny: kontoCzytelne(r.nr), poprawny: poprawneKonto(r.nr) }));
}

/**
 * XML faktury → dane do przelewu.
 * @returns {{ konta, kontaFaktora, terminy, termin, forma, formaOpis, zaplacono, dataZaplaty, czesciowo,
 *            mpp, link, ipksef, skonto, doZaplaty, rozliczenie }}
 */
function czytajPlatnosc(xml) {
  const tekst = String(xml || '');
  if (!/<(?:[\w.-]+:)?Faktura[\s>]/.test(tekst)) throw new Error('to nie jest XML faktury');
  const fa = bloki(tekst, 'Fa')[0] || tekst;
  const p = bloki(fa, 'Platnosc')[0] || '';
  const terminy = bloki(p, 'TerminPlatnosci')
    .map((t) => pole(t, 'Termin'))
    .filter((t) => /^\d{4}-\d{2}-\d{2}$/.test(t))
    .sort();
  const kod = pole(p.replace(/<(?:[\w.-]+:)?ZaplataCzesciowa[\s\S]*?<\/(?:[\w.-]+:)?ZaplataCzesciowa>/g, ''), 'FormaPlatnosci');
  const adnotacje = bloki(fa, 'Adnotacje')[0] || '';
  const rozliczenie = czytajRozliczenie(bloki(fa, 'Rozliczenie')[0]);
  const uwagi = uwagiZFaktury(tekst, fa);
  return {
    uwagi,
    kwotyWUwagach: [...new Set(uwagi.flatMap((u) => u.kwoty))],
    konta: rachunki(p, 'RachunekBankowy'),
    kontaFaktora: rachunki(p, 'RachunekBankowyFaktora'),
    terminy,
    termin: terminy[0] || '',
    forma: kod ? FORMY[kod] || `forma ${kod}` : pole(p, 'OpisPlatnosci'),
    formaOpis: pole(p, 'OpisPlatnosci'),
    zaplacono: pole(p, 'Zaplacono') === '1' || pole(p, 'ZnacznikZaplatyCzesciowej') === '2',
    dataZaplaty: pole(p, 'DataZaplaty'),
    czesciowo: pole(p, 'ZnacznikZaplatyCzesciowej') === '1',
    mpp: pole(adnotacje, 'P_18A') === '1',
    link: pole(p, 'LinkDoPlatnosci'),
    ipksef: pole(p, 'IPKSeF'),
    skonto: pole(bloki(p, 'Skonto')[0] || '', 'WysokoscSkonta'),
    doZaplaty: rozliczenie ? rozliczenie.doZaplaty : null,
    rozliczenie,
  };
}

const liczba = (t) => (t !== '' && !Number.isNaN(Number(t)) ? Number(t) : null);
const suma = (lista) => Math.round(lista.reduce((a, v) => a + Math.round((v || 0) * 100), 0)) / 100;

/**
 * Rozliczenie z faktury (Fa/Rozliczenie): obciążenia (np. rata za sprzęt, opłaty wspólnoty) i odliczenia
 * poza wartością faktury → „do zapłaty” różne od brutto albo nadpłata „do rozliczenia”.
 * @returns {{ obciazenia, ileObciazen, odliczenia, ileOdliczen, doZaplaty, doRozliczenia } | null}
 */
function czytajRozliczenie(rozl) {
  if (!rozl) return null;
  const ob = bloki(rozl, 'Obciazenia').map((b) => liczba(pole(b, 'Kwota')));
  const od = bloki(rozl, 'Odliczenia').map((b) => liczba(pole(b, 'Kwota')));
  const sumaOb = liczba(pole(rozl, 'SumaObciazen'));
  const sumaOd = liczba(pole(rozl, 'SumaOdliczen'));
  return {
    obciazenia: sumaOb !== null ? sumaOb : suma(ob),
    ileObciazen: ob.length,
    odliczenia: sumaOd !== null ? sumaOd : suma(od),
    ileOdliczen: od.length,
    doZaplaty: liczba(pole(rozl, 'DoZaplaty')),
    doRozliczenia: liczba(pole(rozl, 'DoRozliczenia')),
  };
}

/** Kwoty z uwag, które nie są żadną z kwot faktury (netto, VAT, brutto, do zapłaty) – powód do ostrzeżenia. */
function inneKwoty(f) {
  const p = f && f.platnosc;
  if (!p || !Array.isArray(p.kwotyWUwagach) || !p.kwotyWUwagach.length) return [];
  const znane = [f.netto, f.vat, f.brutto, p.doZaplaty].filter((v) => typeof v === 'number').map((v) => Math.round(Math.abs(v) * 100));
  return p.kwotyWUwagach.filter((k) => !znane.includes(Math.round(k * 100)));
}

module.exports = { czytajPlatnosc, normalizujKonto, kontoCzytelne, poprawneKonto, kwotyZTekstu, inneKwoty, bloki, pole, odkoduj, FORMY };
