'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const F = require('../lib/faktury');
const { faktura, MY, PACJENT, DOSTAWCA } = require('./fixtures/atrapa');

test('miesiące w strefie Warszawy: granice z przesunięciem (zima / lato), przesuwanie', () => {
  assert.equal(F.poczatekMiesiaca('2026-11'), '2026-11-01T00:00:00+01:00');
  assert.equal(F.poczatekMiesiaca('2026-07'), '2026-07-01T00:00:00+02:00');
  assert.equal(F.poczatekMiesiaca('2027-01'), '2027-01-01T00:00:00+01:00');
  assert.equal(F.przesunMiesiac('2026-01', -1), '2025-12');
  assert.equal(F.przesunMiesiac('2026-12', 1), '2027-01');
  // 30.11 23:30 UTC to już 1 grudnia w Warszawie
  assert.equal(F.miesiacChwili('2026-11-30T23:30:00Z'), '2026-12');
  assert.equal(F.miesiacChwili('2026-11-30T22:59:00Z'), '2026-11');
  assert.equal(F.nazwaMiesiaca('2026-11'), 'listopad 2026');
  assert.equal(F.krotkiMiesiac('2026-03'), '03.2026');
});

test('kwoty: grupowanie tysięcy zwykłą spacją, przecinek, minus', () => {
  assert.equal(F.kwotaTekst(1234.5), '1 234,50');
  assert.equal(F.kwotaTekst(1000000), '1 000 000,00');
  assert.equal(F.kwotaTekst(-0.5), '-0,50');
  assert.equal(F.kwotaTekst(0.1 + 0.2), '0,30');
  assert.equal(F.kwotaTekst(undefined), '0,00');
  assert.doesNotMatch(F.kwotaTekst(1234567.89), /[  ]/);
});

test('normalizacja: przychód → nabywca, koszt → sprzedawca; VAT = brutto − netto', () => {
  const s = faktura({ ksef: 'K1', numer: 'FV/1', data: '2026-11-03', sprzedawca: MY, nabywca: PACJENT, netto: 100.1, brutto: 123.12 });
  const p = F.normalizuj(s, 'przychod');
  assert.equal(p.kontrahent, PACJENT.nazwa);
  assert.equal(p.nipKontrahenta, PACJENT.nip);
  assert.equal(p.vat, 23.02);
  assert.equal(p.miesiac, '2026-11');
  assert.equal(p.korekta, false);

  const z = faktura({ ksef: 'K2', numer: 'HM/1', data: '2026-10-31', sprzedawca: DOSTAWCA, nabywca: MY, netto: 10, brutto: 12.3, typ: 'Kor', otrzymana: '2026-11-02T09:00:00Z' });
  const k = F.normalizuj(z, 'koszt');
  assert.equal(k.kontrahent, DOSTAWCA.nazwa);
  assert.equal(k.nipKontrahenta, DOSTAWCA.nip);
  assert.equal(k.korekta, true);
  assert.equal(k.miesiac, '2026-10'); // wg daty wystawienia
  assert.equal(F.normalizuj(z, 'koszt', 'PermanentStorage').miesiac, '2026-11'); // wg daty otrzymania w KSeF
});

test('dziennik: sumy w groszach, osobno waluty, wynik = przychody − koszty', () => {
  const n = (o) => F.normalizuj(faktura({ sprzedawca: MY, nabywca: PACJENT, data: '2026-11-05', ...o }), o.rodzaj || 'przychod');
  const d = F.dziennik(
    '2026-11',
    [n({ ksef: 'A', numer: '2', netto: 0.1, brutto: 0.12 }), n({ ksef: 'B', numer: '1', netto: 0.2, brutto: 0.25, data: '2026-11-01' }), n({ ksef: 'C', numer: 'E', netto: 100, brutto: 100, waluta: 'EUR' })],
    [n({ ksef: 'D', numer: 'K', netto: 0.05, brutto: 0.06, rodzaj: 'koszt' })],
  );
  assert.deepEqual(d.przychody.map((f) => f.ksef), ['B', 'A', 'C']); // wg daty wystawienia
  assert.deepEqual(d.sumy.przychody.PLN, { ile: 2, netto: 0.3, vat: 0.07, brutto: 0.37 });
  assert.deepEqual(Object.keys(d.sumy.przychody), ['PLN', 'EUR']);
  assert.deepEqual(d.sumy.wynik.PLN, { netto: 0.25, vat: 0.06, brutto: 0.31 });
  assert.equal(F.sumaTekst(d, 'netto'), 'przychody 0,30 zł, koszty 0,05 zł, wynik 0,25 zł + przychody 100,00 EUR, koszty 0,00 EUR, wynik 100,00 EUR netto');
  assert.equal(F.sumaTekst(F.dziennik('2026-11', [], []), 'brutto'), 'przychody 0,00 zł, koszty 0,00 zł, wynik 0,00 zł brutto');
});

test('SMS: szablon, kwota wg trybu, bez polskich znaków i typografii', () => {
  const f = F.normalizuj(faktura({ ksef: '5265877635-20261103-0100000000AA-01', numer: 'FV/1/11', data: '2026-11-03', sprzedawca: MY, nabywca: PACJENT, netto: 1234.5, brutto: 1518.44 }), 'przychod');
  const pola = (tryb) => F.polaSms(f, { tryb, firma: 'Brilliant Care' });
  assert.equal(pola('netto').kwota, '1 234,50 zł netto');
  assert.equal(pola('brutto').kwota, '1 518,44 zł brutto');
  assert.equal(pola('oba').kwota, '1 234,50 zł netto (1 518,44 zł brutto)');
  const t = F.tekstSms(F.DOMYSLNY_SZABLON_PRZYCHODU, pola('netto'));
  assert.equal(t, 'Przychód 1 234,50 zł netto – Firma Pacjenta S.A., FV FV/1/11, KSeF 5265877635-20261103-0100000000AA-01');
  const ascii = F.tekstSms(F.DOMYSLNY_SZABLON_PRZYCHODU + ' „%typ%” %data% %nieznane%', pola('netto'), true);
  assert.equal(ascii, 'Przychod 1 234,50 zl netto - Firma Pacjenta S.A., FV FV/1/11, KSeF 5265877635-20261103-0100000000AA-01 "VAT" 03.11.2026 %nieznane%');
  assert.match(ascii, /^[\x20-\x7e]+$/); // sam ASCII → 160 znaków w SMS
});
