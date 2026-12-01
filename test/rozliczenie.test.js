'use strict';
// Faktury z rozliczeniem (Fa/Rozliczenie): „do zapłaty” ≠ wartość faktury – opłaty wspólnoty, raty za sprzęt,
// nadpłata do rozliczenia. Wzory z prawdziwych faktur, dane zanonimizowane.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const F = require('../lib/faktury');
const { czytajPlatnosc } = require('../lib/platnosc');
const { stronaFaktur } = require('../lib/strona');
const { faktura } = require('./fixtures/atrapa');

const xml = (plik) => fs.readFileSync(path.join(__dirname, 'fixtures', plik), 'utf8');
const MY = { nip: '1111111111', nazwa: 'Przychodnia Przykładowa sp. z o.o.' };
const biez = F.miesiacChwili(Date.now());

/** Faktura kosztowa z metadanych KSeF + płatność z XML (jak w węźle po pobraniu faktury). */
function koszt(plik, { netto, brutto, nip = '5555555555', nazwa = 'Sprzedawca', numer = 'FS 1' }) {
  const f = F.normalizuj(
    faktura({ ksef: `${nip}-${biez.replace('-', '')}02-0100000000AA-01`, numer, data: `${biez}-02`, sprzedawca: { nip, nazwa }, nabywca: MY, netto, brutto }),
    'koszt',
  );
  f.platnosc = czytajPlatnosc(plik.startsWith('<') ? plik : xml(plik));
  return f;
}
const tekst = (html) => html.replace(/<style>[\s\S]*?<\/style>|<svg[\s\S]*?<\/svg>|<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/\s+/g, ' ');
/** Strona w obu widokach kosztów: kafelki (karty przelewów) + lista (tabela). */
const strona = (koszty, opcje = {}) => {
  const st = { miesiace: { [biez]: F.dziennik(biez, [], koszty) }, firma: MY.nazwa, nip: MY.nip, tryb: 'brutto', przelewy: true, trybPrzelewu: 'brutto', separator: ',', czas: new Date().toISOString(), ...opcje };
  return stronaFaktur(st, {}) + stronaFaktur(st, { widok: 'lista' });
};

test('XML: rozliczenie – obciążenia (z sumą i bez), do zapłaty', () => {
  const w = czytajPlatnosc(xml('fa3-rozliczenie.xml'));
  assert.deepEqual(w.rozliczenie, { obciazenia: 1128.4, ileObciazen: 18, odliczenia: 0, ileOdliczen: 0, doZaplaty: 1708.46, doRozliczenia: null });
  assert.equal(w.doZaplaty, 1708.46);
  assert.equal(w.konta[0].poprawny, true);
  // bez <SumaObciazen> – suma z pozycji
  const p = czytajPlatnosc(xml('fa3-rata-bez-sumy.xml'));
  assert.equal(p.rozliczenie.obciazenia, 241.1);
  assert.equal(p.doZaplaty, 564.91);
  // stopka „płać wg kwoty na wizualizacji” – mówi o płatności (pokazywana w karcie, choć bez kwoty)
  const o = czytajPlatnosc(xml('fa3-rata.xml'));
  assert.equal(o.doZaplaty, 581.22);
  assert.ok(o.uwagi.find((u) => u.skad === 'stopka').oPlatnosci);
});

test('kwota przelewu: brutto = do zapłaty, netto = do zapłaty − VAT; bez XML – wartość faktury', () => {
  const f = koszt('fa3-rozliczenie.xml', { netto: 474.84, brutto: 580.06 });
  assert.equal(F.doplataRozliczenia(f), 1128.4);
  assert.equal(F.kwotaPrzelewu(f, 'brutto'), 1708.46);
  assert.equal(F.kwotaPrzelewu(f, 'netto'), 1603.24);
  const bez = { ...f, platnosc: undefined };
  assert.equal(F.kwotaPrzelewu(bez, 'brutto'), 580.06);
  assert.equal(F.kwotaPrzelewu(bez, 'netto'), 474.84);
  assert.equal(F.kwotaPrzelewu(koszt('fa3-rata-bez-sumy.xml', { netto: 263.26, brutto: 323.81 }), 'brutto'), 564.91);
});

test('strona: karta „Do zapłaty” z rozliczeniem, znaczek w tabeli, kafle: koszt z faktury, przelew z rozliczeniem', () => {
  const f = koszt('fa3-rozliczenie.xml', { netto: 474.84, brutto: 580.06, nazwa: 'Wspólnota Mieszkaniowa "PRZYKŁADOWA"', numer: 'FS 12/11/2026' });
  const html = strona([f]);
  const t = tekst(html);
  // karta przelewu
  assert.match(html, /<dt>Do zapłaty<\/dt><dd><span class="duza cv">1708,46<\/span>/);
  assert.match(t, /Rozliczenie faktura 580,06 zł \+ obciążenia 1 128,40 zł \(18 poz\.\) = 1 708,46 zł – pozycje w PDF/);
  assert.match(t, /Do przelewu: 1 faktura do zapłaty · 1 708,46 zł/);
  assert.match(t, /Komentarz: Naliczenia 11\/2026/); // opis dodatkowy zostaje
  assert.doesNotMatch(t, /obciążenie 179\.55/); // pozycje rozliczenia – tylko w PDF
  // tabela: wartość faktury + znaczek „do zapłaty”
  assert.match(html, /<span class="bd b-r" title="Rozliczenie na fakturze: faktura 580,06 zł \+ obciążenia 1 128,40 zł \(18 poz\.\)">do zapłaty 1 708,46 zł<\/span>/);
  assert.match(t, /Razem \(1\) 580,06/);
  // kafle: koszt = wartość faktury, do wydania = przelew (z rozliczeniem), zysk z wartości faktur
  assert.match(t, /Koszty brutto 580,06 zł przelewy poza wartością faktur \+1 128,40 zł ✓ wydano \(0\) 0,00 zł ⏳ do wydania \(1\) 1 708,46 zł/);
  assert.match(t, /oczekiwany \(przychody − koszty\) -580,06 zł/);
  // tryb netto
  assert.match(strona([f], { trybPrzelewu: 'netto' }), /<dt>Do zapłaty netto<\/dt><dd><span class="duza cv">1603,24<\/span>/);
  // rozliczenie w payload
  const r = F.rozliczenieMiesiaca(F.dziennik(biez, [], [f]), {}).PLN;
  assert.equal(r.koszty.brutto, 580.06);
  assert.equal(r.doWydania.brutto, 1708.46);
  assert.equal(r.rozliczenia.koszty, 1128.4);
  const zap = F.rozliczenieMiesiaca(F.dziennik(biez, [], [f]), { [f.ksef]: { czas: '' } }).PLN;
  assert.equal(zap.wydano.brutto, 1708.46);
  assert.equal(zap.zyskObecny.brutto, -580.06);
});

test('strona: stopka operatora „płać wg wizualizacji” w uwagach karty, rata w rozliczeniu', () => {
  const f = koszt('fa3-rata.xml', { netto: 166.54, brutto: 204.84, nip: '6666666666', nazwa: 'Operator Przykładowy S.A.', numer: '26110100000001' });
  const t = tekst(strona([f]));
  assert.match(t, /Do zapłaty 581,22 zł/);
  assert.match(t, /faktura 204,84 zł \+ obciążenia 376,38 zł = 581,22 zł/);
  assert.match(t, /Uwagi Uwaga! Informacje o saldzie/);
});

test('SMS: „do zapłaty” z rozliczeniem w %platnosc% i %przelew%', () => {
  const f = koszt('fa3-rata-bez-sumy.xml', { netto: 263.26, brutto: 323.81, nazwa: 'Sieć Komórkowa Przykład sp. z o.o.', numer: '2611200000001' });
  const pola = F.polaSms(f, { tryb: 'brutto' });
  assert.equal(pola.przelew, '564,91 zł');
  assert.match(pola.platnosc, /^do zapłaty 564,91 zł \(faktura 323,81 zł \+ rozliczenie 241,10 zł\), konto 80 3333 4444 5555 6666 7777 8888/);
  assert.match(F.tekstSms(F.DOMYSLNY_SZABLON_KOSZTU, pola), /^Koszt 323,81 zł brutto – Sieć Komórkowa Przykład sp\. z o\.o\., FV 2611200000001, do zapłaty 564,91 zł/);
});

test('nadpłata „do rozliczenia” – nic do zapłaty: bez karty przelewu, znaczek w tabeli', () => {
  const x = xml('fa3-rata-bez-sumy.xml').replace(
    /<Rozliczenie>[\s\S]*<\/Rozliczenie>/,
    '<Rozliczenie><Odliczenia><Kwota>400.00</Kwota><Powod>Nadpłata z poprzedniego okresu</Powod></Odliczenia><DoRozliczenia>76.19</DoRozliczenia></Rozliczenie>',
  );
  const f = koszt(x, { netto: 263.26, brutto: 323.81 });
  assert.equal(F.kwotaPrzelewu(f, 'brutto'), 0);
  assert.equal(F.nadplata(f), 76.19);
  const html = strona([f]);
  assert.match(html, /nadpłata 76,19 – nic do zapłaty/);
  assert.doesNotMatch(html, /<article class="pz/); // bez karty przelewu
  assert.match(F.polaSms(f).platnosc, /nadpłata do rozliczenia 76,19 zł – nic do zapłaty/);
});

test('leasing: na fakturze odsetki 90,08 (koszt), do zapłaty 3 311,60 z ratą kapitałową; stopka z instrukcją przelewu', () => {
  const f = koszt('fa3-leasing.xml', { netto: 90.08, brutto: 90.08, nip: '3333333333', nazwa: 'Leasing Przykładowy S.A.', numer: '100001/11/2026/17' });
  assert.equal(F.kwotaPrzelewu(f, 'brutto'), 3311.6);
  assert.equal(F.kwotaPrzelewu(f, 'netto'), 3311.6); // zwolniona z VAT – netto = brutto
  const t = tekst(strona([f]));
  assert.match(t, /Do zapłaty 3311,60 zł/);
  assert.match(t, /faktura 90,08 zł \+ obciążenia 3 221,52 zł = 3 311,60 zł/);
  assert.match(t, /Koszty brutto 90,08 zł przelewy poza wartością faktur \+3 221,52 zł/);
  assert.match(t, /oczekiwany \(przychody − koszty\) -90,08 zł/);
  assert.match(t, /Konto PLN do wpłaty kwoty brutto \(3 311,60\)/);
  assert.match(t, /Prosimy w tytule przelewu podać nr faktury/);
  assert.doesNotMatch(t, /Kapitał zakładowy/);
  assert.doesNotMatch(t, /W opisie faktury jest inna kwota/);
});

test('laboratorium: prefiks n0:, IBAN z PL i SWIFT, 59 pozycji zw, bez rozliczenia; stopka „kapitał … wpłacony” to nie płatność', () => {
  const x = xml('fa3-prefiks-zw.xml');
  const p = czytajPlatnosc(x);
  assert.equal(p.rozliczenie, null);
  assert.equal(p.doZaplaty, null);
  assert.equal(p.termin, '2026-12-02');
  assert.deepEqual([p.konta[0].nr.length, p.konta[0].poprawny, p.konta[0].swift], [26, true, 'BPRZPLPWXXX']);
  assert.equal(p.uwagi.find((u) => u.skad === 'stopka').oPlatnosci, false);
  const f = koszt(x, { netto: 3215.38, brutto: 3215.38, nip: '7777777777', nazwa: 'LABORATORIUM PRZYKŁAD SPÓŁKA AKCYJNA', numer: '3000000001' });
  assert.equal(F.kwotaPrzelewu(f, 'brutto'), 3215.38);
  const t = tekst(strona([f]));
  assert.match(t, /Kwota brutto 3215,38 zł/);
  assert.match(t, /Opis dokumentu: badania za okres od: 2026-10-01 do: 2026-10-31/);
  assert.doesNotMatch(t, /KAPITAŁ ZAKŁADOWY|Rozliczenie faktura|do zapłaty \d/);
  const { podgladFaktury } = require('../lib/podglad');
  const pdf = tekst(podgladFaktury(x, {}));
  assert.match(pdf, /59 Wymaz z pochwy/);
  assert.match(pdf, /59 Wymaz z pochwy \(bad\. bakter\.\) · 000000000000001045 1\.0 SZT 17,37 17,37 zw 0,00 17,37/); // netto, VAT, kwota VAT, brutto
  assert.match(pdf, /Razem pozycje 3 215,38 0,00 3 215,38 zł/);
  assert.match(pdf, /zwolnione \(zw\) 3 215,38 – 3 215,38/);
  assert.match(pdf, /Należność ogółem \(brutto\) 3 215,38 zł/);
  assert.doesNotMatch(pdf, /Rabat|wyliczone ze stawki/);
});

test('PDF: brutto każdej pozycji i każdej stawki, rozliczenie z sumami – wspólnota (23% i 8%)', () => {
  const { podgladFaktury } = require('../lib/podglad');
  const pdf = tekst(podgladFaktury(xml('fa3-rozliczenie.xml'), {}));
  // pozycje: netto · stawka · kwota VAT · brutto (VAT wyliczony ze stawki)
  assert.match(pdf, /Zimna woda i odprowadzanie ścieków · O0034 1\.92 m3 13,89 26,67 8% 2,13 28,80/);
  assert.match(pdf, /Centralne ogrzewanie - opłata stała · O0043 113\.64 m2 2,08 236,37 23% 54,37 290,74/);
  assert.match(pdf, /Centralne ogrzewanie - opłata zmienna · O0044 1\.88 GJ 107,35 201,82 23% 46,42 248,24/);
  assert.match(pdf, /Podgrzanie wody · O0045 0\.31 m3 32,20 9,98 23% 2,30 12,28/);
  assert.match(pdf, /Razem pozycje 474,84 105,22 580,06 zł/);
  assert.match(pdf, /wyliczone ze stawki/);
  // podsumowanie: brutto dla każdej stawki i razem
  assert.match(pdf, /Netto VAT Brutto stawka podstawowa \(23% \/ 22%\) 448,17 103,09 551,26 stawka obniżona \(8% \/ 7%\) 26,67 2,13 28,80 Razem 474,84 105,22 580,06 Należność ogółem \(brutto\) 580,06 zł/);
  // rozliczenie: faktura + suma obciążeń = do zapłaty
  assert.match(pdf, /Faktura \(brutto\) 580,06 Suma obciążeń \+1 128,40 Do zapłaty 1 708,46 zł/);
  // rata bez <SumaObciazen> – suma z pozycji
  assert.match(tekst(podgladFaktury(xml('fa3-rata-bez-sumy.xml'), {})), /Faktura \(brutto\) 323,81 Suma obciążeń \+241,10 Do zapłaty 564,91 zł/);
  // leasing – brutto z faktury, stawka „ zw” ze spacją
  assert.match(tekst(podgladFaktury(xml('fa3-leasing.xml'), {})), /Rata odsetkowa nr 57 do umowy nr 1000001\/P 1 szt\. 90,08 90,08 zw 0,00 90,08/);
});
