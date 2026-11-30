'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { czytajPlatnosc, normalizujKonto, kontoCzytelne, poprawneKonto } = require('../lib/platnosc');
const F = require('../lib/faktury');
const { faktura, xmlFaktury, MY, DOSTAWCA } = require('./fixtures/atrapa');

const f = faktura({ ksef: 'K1', numer: 'HM/77/2026', data: '2026-11-02', sprzedawca: DOSTAWCA, nabywca: MY, netto: 4120.5, brutto: 5068.22 });

test('XML faktury → konto, bank, termin, forma płatności', () => {
  const p = czytajPlatnosc(xmlFaktury(f, { termin: '2026-11-16' }));
  assert.equal(p.konta.length, 1);
  assert.deepEqual(p.konta[0], {
    nr: '61109010140000071219812874',
    swift: '',
    bank: 'Bank & Spółka S.A.',
    opis: '',
    czytelny: '61 1090 1014 0000 0712 1981 2874',
    poprawny: true,
  });
  assert.equal(p.termin, '2026-11-16');
  assert.equal(p.forma, 'przelew');
  assert.equal(p.zaplacono, false);
  assert.equal(p.mpp, false);
});

test('XML z prefiksami przestrzeni nazw, zapłacona, MPP, faktor, brak konta', () => {
  const p = czytajPlatnosc(xmlFaktury(f, { prefiks: 'fa:', zaplacono: true, mpp: true, faktor: 'PL27 1140 2004 0000 3002 0135 5387' }));
  assert.equal(p.zaplacono, true);
  assert.equal(p.dataZaplaty, '2026-11-02');
  assert.equal(p.mpp, true);
  assert.equal(p.kontaFaktora[0].nr, '27114020040000300201355387');
  const bez = czytajPlatnosc(xmlFaktury(f, { konto: '', forma: 1 }));
  assert.deepEqual(bez.konta, []);
  assert.equal(bez.forma, 'gotówka');
  assert.throws(() => czytajPlatnosc('{"x":1}'), /to nie jest XML faktury/);
});

test('prawdziwy wzór faktury FA(3) z biblioteki MF', () => {
  const wzor = path.join(__dirname, 'fixtures', 'fa3-wzor.xml');
  const p = czytajPlatnosc(fs.readFileSync(wzor, 'utf8'));
  assert.equal(p.termin, '2026-03-15');
  assert.equal(p.forma, 'przelew');
  assert.equal(p.konta[0].nr, '73111111111111111111111111');
  assert.equal(p.konta[0].bank, 'Bank Bankowości Bankowej S. A.');
  assert.equal(p.doZaplaty, 53.63);
  assert.equal(p.mpp, false);
});

test('konto: NRB / IBAN, zapis czytelny, suma kontrolna', () => {
  assert.equal(normalizujKonto('PL61 1090-1014 0000 0712 1981 2874'), '61109010140000071219812874');
  assert.equal(kontoCzytelne('61109010140000071219812874'), '61 1090 1014 0000 0712 1981 2874');
  assert.equal(kontoCzytelne('de89370400440532013000'), 'DE89 3704 0044 0532 0130 00');
  assert.ok(poprawneKonto('61109010140000071219812874'));
  assert.ok(!poprawneKonto('61109010140000071219812875'));
  assert.ok(!poprawneKonto('123'));
});

test('kwota do przelewu: brutto / netto / „do zapłaty”, kopia z kropką albo przecinkiem', () => {
  const k = F.normalizuj(f, 'koszt');
  assert.equal(F.kwotaPrzelewu(k, 'brutto'), 5068.22);
  assert.equal(F.kwotaPrzelewu(k, 'netto'), 4120.5);
  assert.equal(F.kwotaPrzelewu({ ...k, platnosc: { doZaplaty: 5000 } }, 'brutto'), 5000);
  assert.equal(F.kwotaDoKopii(5068.22), '5068.22');
  assert.equal(F.kwotaDoKopii(1234567.8, ','), '1234567,80');
  assert.equal(F.kwotaDoKopii(-0.05), '-0.05');
  const pola = F.polaSms({ ...k, platnosc: czytajPlatnosc(xmlFaktury(f, { termin: '2026-11-16' })) }, { trybPrzelewu: 'brutto' });
  assert.equal(pola.konto, '61 1090 1014 0000 0712 1981 2874');
  assert.equal(pola.termin, '16.11.2026');
  assert.equal(pola.przelew, '5 068,22 zł');
});
