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

test('uwagi z faktury: opis dodatkowy, załącznik, stopka; inna kwota tylko przy słowach o płatności', () => {
  const { inneKwoty } = require('../lib/platnosc');
  const xml = xmlFaktury(f, { opis: 'Do zapłaty 4 000,00 zł – reszta potrącona z nadpłaty', zalacznik: 'Rata 1: 1 068,22 zł do 15.12.2026' });
  const p = czytajPlatnosc(xml);
  assert.deepEqual(
    p.uwagi.map((u) => [u.skad, u.klucz]),
    [['opis dodatkowy', 'Uwagi'], ['stopka', ''], ['załącznik', 'Harmonogram']],
  );
  assert.deepEqual(p.kwotyWUwagach, [4000, 1068.22]); // kapitał zakładowy ze stopki pominięty
  const k = { ...F.normalizuj(f, 'koszt'), platnosc: p };
  assert.deepEqual(inneKwoty(k), [4000, 1068.22]);
  // kwota zgodna z fakturą nie jest „inna”
  const zgodna = czytajPlatnosc(xmlFaktury(f, { opis: 'Prosimy o wpłatę 5 068,22 zł' }));
  assert.deepEqual(inneKwoty({ ...k, platnosc: zgodna }), []);
  // SMS ostrzega
  assert.match(F.polaSms(k, {}).platnosc, /UWAGA: w opisie faktury kwota 4 000,00 zł, 1 068,22 zł$/);
});

test('podgląd faktury: strony, pozycje, VAT, płatność, uwagi z podświetloną kwotą, załącznik, link weryfikacyjny', () => {
  const { podgladFaktury } = require('../lib/podglad');
  const xml = xmlFaktury(f, { termin: '2026-11-16', opis: 'Do zapłaty 4 000,00 zł', zalacznik: 'Rata 1: 1 068,22 zł' });
  const html = podgladFaktury(xml, { ksef: 'K1', srodowisko: 'test' });
  assert.match(html, /<h1>Faktura VAT nr HM\/77\/2026<\/h1>/);
  assert.match(html, /Sprzedawca[\s\S]*Hurtownia Medyczna Sp\. z o\.o\.[\s\S]*NIP 5555555555/);
  assert.match(html, /Rękawiczki nitrylowe &amp; maseczki/);
  assert.match(html, /Należność ogółem \(brutto\)<\/td><td class="n" colspan="3">5 068,22 zł/);
  assert.match(html, /Konto: <b class="ks">61 1090 1014 0000 0712 1981 2874<\/b>/);
  assert.match(html, /Termin płatności: <b>16\.11\.2026<\/b>/);
  assert.match(html, /<dd>Do zapłaty <mark>4 000,00<\/mark> zł<\/dd>/);
  assert.match(html, /<h2>Załącznik<\/h2>[\s\S]*Harmonogram[\s\S]*<mark>1 068,22<\/mark>/);
  const skrot = require('crypto').createHash('sha256').update(Buffer.from(xml, 'utf8')).digest('base64url');
  assert.ok(html.includes(`https://qr-test.ksef.mf.gov.pl/invoice/5555555555/02-11-2026/${skrot}`));
  assert.doesNotMatch(html, /<script/);

  const wzor = podgladFaktury(fs.readFileSync(path.join(__dirname, 'fixtures', 'fa3-wzor.xml'), 'utf8'), {});
  assert.match(wzor, /Faktura VAT nr/);
  assert.match(wzor, /73 1111 1111 1111 1111 1111 1111/);
  assert.match(podgladFaktury('<x/>'), /Podgląd obsługuje faktury FA\(2\) i FA\(3\)/);
  // akcyza „w kwocie 0,10 zł” to nie kwota do zapłaty – bez fałszywego alarmu
  const { inneKwoty } = require('../lib/platnosc');
  const mf = czytajPlatnosc(fs.readFileSync(path.join(__dirname, 'fixtures', 'fa3-wzor.xml'), 'utf8'));
  assert.deepEqual(mf.kwotyWUwagach, []);
  assert.deepEqual(inneKwoty({ netto: 43.6, vat: 10.03, brutto: 53.63, platnosc: mf }), []);
});
