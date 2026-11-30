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
 *            mpp, link, ipksef, skonto, doZaplaty }}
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
  const doZaplaty = pole(bloki(fa, 'Rozliczenie')[0] || '', 'DoZaplaty');
  return {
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
    doZaplaty: doZaplaty && !Number.isNaN(Number(doZaplaty)) ? Number(doZaplaty) : null,
  };
}

module.exports = { czytajPlatnosc, normalizujKonto, kontoCzytelne, poprawneKonto, FORMY };
