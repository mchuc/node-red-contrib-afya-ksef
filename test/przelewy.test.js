'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { plikPrzelewow, przelewFaktury, czysc, nrb } = require('../lib/przelewy');
const { zarejestrujStrone, stronaFaktur } = require('../lib/strona');
const F = require('../lib/faktury');
const { fakturyTestowe, MY } = require('./fixtures/atrapa');

const MOJE = '27114020040000300201355387'; // przykładowe konta z poprawną sumą kontrolną
const ICH = '61109010140000071219812874';

const koszt = (o = {}) => ({
  rodzaj: 'koszt',
  ksef: '5555555555-20261103-02000000B1-04',
  numer: 'HM/77/2026',
  kontrahent: 'Hurtownia „Zdrowie” & Syn – Sp. z o.o.',
  nipKontrahenta: '5555555555',
  netto: 1240,
  vat: 285.2,
  brutto: 1525.2,
  waluta: 'PLN',
  platnosc: { konta: [{ nr: ICH }], termin: '2026-12-10' },
  ...o,
});

test('przelewy: NRB i dozwolone znaki banku', () => {
  assert.equal(nrb('PL61 1090-1014 0000 0712 1981 2874'), ICH);
  assert.equal(nrb('61 1090 1014 0000 0712 1981 2875'), ''); // zła suma kontrolna
  assert.equal(nrb('DE89370400440532013000'), '');
  assert.equal(czysc('Hurtownia „Zdrowie” & Syn – Sp. z o.o.'), 'Hurtownia Zdrowie & Syn - Sp. z o.o.');
  assert.equal(czysc('Café Müller * #1 | żółć'), 'Cafe Muller 1 żółć');
  assert.equal(czysc('x'.repeat(200)).length, 140);
});

test('przelewy: przelew z faktury – zwykły, split payment, czego nie da się zapłacić plikiem', () => {
  const p = przelewFaktury(koszt());
  assert.deepEqual(p, { ok: true, rachunek: ICH, nazwa: 'Hurtownia Zdrowie & Syn - Sp. z o.o.', kwota: '1525.20', tresc: 'HM/77/2026 KSeF 5555555555-20261103-02000000B1-04', tytul: 'HM/77/2026 KSeF 5555555555-20261103-02000000B1-04', mpp: false, vat: '' });
  assert.equal(przelewFaktury(koszt(), { trybPrzelewu: 'netto' }).kwota, '1240.00');
  // konto faktora ma pierwszeństwo
  assert.equal(przelewFaktury(koszt({ platnosc: { konta: [{ nr: ICH }], kontaFaktora: [{ nr: MOJE }] } })).rachunek, MOJE);
  // MPP: brutto + /VAT/…/IDC/…/INV/…/TXT/…, także przy ustawieniu netto
  const m = przelewFaktury(koszt({ platnosc: { konta: [{ nr: ICH }], mpp: true } }), { trybPrzelewu: 'netto' });
  assert.equal(m.kwota, '1525.20');
  assert.equal(m.tresc, '/VAT/285.20/IDC/5555555555/INV/HM/77/2026/TXT/KSeF 5555555555-20261103-02000000B1-04');
  assert.ok(m.mpp);
  assert.match(przelewFaktury(koszt({ waluta: 'EUR' })).powod, /tylko PLN/);
  assert.match(przelewFaktury(koszt({ platnosc: null })).powod, /nie pobrana/);
  assert.match(przelewFaktury(koszt({ platnosc: { konta: [{ nr: 'DE89370400440532013000' }] } })).powod, /brak polskiego konta/);
  assert.match(przelewFaktury(koszt({ platnosc: { konta: [{ nr: ICH }], mpp: true }, nipKontrahenta: '' })).powod, /bez NIP-u/);
  assert.match(przelewFaktury({ ...koszt(), rodzaj: 'przychod' }).powod, /nie jest faktura kosztowa/);
});

test('przelewy: plik XML do importu paczki w banku – struktura, data, suma, błędy', () => {
  const druga = koszt({ ksef: '6666666666-20261105-03000000B2-05', numer: 'E/2026/11/0412', kontrahent: 'Energia <Przykład> S.A.', brutto: 1057.8, vat: 197.8, nipKontrahenta: '6666666666', platnosc: { konta: [{ nr: ICH }], mpp: true } });
  const { xml, przelewy, suma } = plikPrzelewow({ rachunekNadawcy: 'PL27 1140 2004 0000 3002 0135 5387', data: '2026-12-10', faktury: [koszt(), druga] });
  assert.equal(przelewy.length, 2);
  assert.equal(suma, '2583.00');
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\r\n<przelewy>\r\n  <przelew>\r\n'));
  assert.ok(xml.endsWith('</przelewy>\r\n'));
  assert.equal((xml.match(/<przelew>/g) || []).length, 2);
  assert.equal((xml.match(/<rach_obc>27114020040000300201355387<\/rach_obc>/g) || []).length, 2);
  assert.match(xml, /<rachunek>61109010140000071219812874<\/rachunek>\r\n    <nazwa>Hurtownia Zdrowie &amp; Syn - Sp\. z o\.o\.<\/nazwa>\r\n    <kwota>1525\.20<\/kwota>\r\n    <tresc>HM\/77\/2026 KSeF 5555555555-20261103-02000000B1-04<\/tresc>\r\n    <data>2026-12-10<\/data>/);
  assert.match(xml, /<nazwa>Energia Przykład S\.A\.<\/nazwa>/); // < > poza dozwolonymi znakami
  assert.match(xml, /<tresc>\/VAT\/197\.80\/IDC\/6666666666\/INV\/E\/2026\/11\/0412\/TXT\/KSeF 6666666666-20261105-03000000B2-05<\/tresc>/);

  const blad = (o, re) => assert.throws(() => plikPrzelewow({ rachunekNadawcy: MOJE, data: '2026-12-10', faktury: [koszt()], ...o }), re);
  blad({ rachunekNadawcy: '123' }, /poprawny numer swojego konta/);
  blad({ data: '10.12.2026' }, /Wybierz datę/);
  blad({ faktury: [] }, /Zaznacz faktury/);
  blad({ faktury: [koszt({ waluta: 'EUR' })] }, /HM\/77\/2026: waluta EUR/);
  blad({ rachunekNadawcy: ICH }, /takie samo jak Twoje/);
  blad({ faktury: Array.from({ length: 1001 }, () => koszt()) }, /Najwyżej 1000/);
});

test('przelewy: CSV (UTF-8, pola zakończone „;”, linie po 35 znaków) i Excel (XLSX) do wyboru', () => {
  const dlugi = koszt({ kontrahent: 'Hurtownia Medyczna Przykład Spółka z ograniczoną odpowiedzialnością; oddział' });
  const mpp = koszt({ ksef: '6666666666-20261105-03000000B2-05', numer: 'E/2026/0412', nipKontrahenta: '6666666666', vat: 197.8, brutto: 1057.8, platnosc: { konta: [{ nr: ICH }], mpp: true } });
  const csv = plikPrzelewow({ rachunekNadawcy: MOJE, data: '2026-12-10', faktury: [dlugi, mpp], format: 'csv' });
  assert.equal(csv.nazwaPliku, 'przelewy-2026-12-10.csv');
  assert.equal(csv.typ, 'text/csv; charset=utf-8');
  const [w1, w2, reszta] = csv.tresc.toString('utf8').split('\r\n');
  assert.equal(w1, `${MOJE};Hurtownia Medyczna Przykład Spółka|z ograniczoną odpowiedzialnością,;;${ICH};;1525.20;HM/77/2026 KSeF|5555555555-20261103-02000000B1-04;20261210;`);
  assert.equal(w2, `${MOJE};Hurtownia Zdrowie & Syn - Sp. z|o.o.;;${ICH};;1057.80;/VAT/197.80/IDC/6666666666/INV/E/2026/0412/TXT/KSeF 6666666666-20261105-03000000B2-05;20261210;`);
  assert.equal(reszta, '');
  assert.ok(w1.split('|').every((l) => l.split(';').every((x) => x.length <= 35 || /^\d{26}$/.test(x) || x.startsWith('/VAT/'))));

  const x = plikPrzelewow({ rachunekNadawcy: MOJE, data: '2026-12-10', faktury: [dlugi, mpp], format: 'xlsx' });
  assert.equal(x.nazwaPliku, 'przelewy-2026-12-10.xlsx');
  assert.ok(Buffer.isBuffer(x.tresc) && x.tresc.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])), 'ZIP');
  const zlib = require('zlib');
  // arkusz: wyciągamy sheet1.xml z ZIP-a (nagłówki lokalne)
  const pliki = {};
  for (let i = 0; i + 30 < x.tresc.length && x.tresc.readUInt32LE(i) === 0x04034b50; ) {
    const dl = x.tresc.readUInt32LE(i + 18);
    const nazwa = x.tresc.subarray(i + 30, i + 30 + x.tresc.readUInt16LE(i + 26)).toString();
    const start = i + 30 + x.tresc.readUInt16LE(i + 26);
    pliki[nazwa] = zlib.inflateRawSync(x.tresc.subarray(start, start + dl)).toString();
    i = start + dl;
  }
  assert.deepEqual(Object.keys(pliki).sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
  const ark = pliki['xl/worksheets/sheet1.xml'];
  assert.match(ark, /<t xml:space="preserve">61 1090 1014 0000 0712 1981 2874<\/t>/); // konto jako tekst
  assert.match(ark, /<c r="F2" s="2"><v>1525\.2<\/v><\/c>/);
  assert.match(ark, /<c r="F4" s="2"><v>2583<\/v><\/c>/); // Razem
  assert.match(ark, /Hurtownia Zdrowie &amp; Syn/);
  assert.throws(() => plikPrzelewow({ rachunekNadawcy: MOJE, data: '2026-12-10', faktury: [mpp], format: 'pdf' }), /Wybierz format/);
});

test('przelewy: Elixir-0 (mBank UTF-8, ING Windows-1250), VeloBank XML w ISO-8859-2, PKO BP pain.001.001.09', () => {
  const zwykla = koszt({ kontrahent: 'Łódzka Hurtownia Śródmieście' });
  const mpp = koszt({ ksef: '6666666666-20261105-03000000B2-05', numer: 'E/2026/0412', nipKontrahenta: '6666666666', vat: 197.8, brutto: 1057.8, platnosc: { konta: [{ nr: ICH }], mpp: true } });
  const o = { rachunekNadawcy: MOJE, data: '2026-12-10', faktury: [zwykla, mpp], nadawca: 'Przychodnia Przykładowa sp. z o.o.' };

  const mb = plikPrzelewow({ ...o, format: 'mbank' });
  assert.equal(mb.nazwaPliku, 'przelewy-2026-12-10-mbank.txt');
  const [e1, e2] = mb.tresc.toString('utf8').split('\r\n');
  assert.equal(e1, `110,20261210,152520,11402004,0,"${MOJE}","${ICH}","Przychodnia Przykładowa sp. z o.o.","Łódzka Hurtownia Śródmieście",0,10901014,"HM/77/2026 KSeF|5555555555-20261103-02000000B1-04","","","51"`);
  const tytul = /,"(\/VAT\/[^"]+)","","","53"$/.exec(e2)[1];
  assert.equal(tytul.replace(/\|/g, ''), '/VAT/197,80/IDC/6666666666/INV/E/2026/0412/TXT/KSeF 6666666666-20261105-03000000'); // TXT najwyżej 33 znaki
  assert.ok(tytul.split('|').slice(0, -1).every((l) => l.length === 35), '„|” dokładnie co 35 znaków');
  assert.ok(e2.startsWith('110,20261210,105780,11402004,0,'));
  assert.throws(() => plikPrzelewow({ ...o, format: 'mbank', faktury: Array.from({ length: 51 }, () => zwykla) }), /Najwyżej 50 przelewów/);

  const ing = plikPrzelewow({ ...o, format: 'ing' });
  assert.equal(ing.nazwaPliku, 'przelewy-2026-12-10-ing.pli');
  assert.equal(ing.typ, 'text/plain; charset=windows-1250');
  assert.ok(ing.tresc.includes(Buffer.from([0xa3, 0xf3, 0x64, 0x7a, 0x6b, 0x61])), 'Łódzka w Windows-1250');
  assert.ok(!ing.tresc.includes(Buffer.from('Ł', 'utf8')));

  const velo = plikPrzelewow({ ...o, format: 'velo-xml' });
  assert.ok(velo.tresc.subarray(0, 60).toString('latin1').startsWith('<?xml version="1.0" encoding="iso-8859-2"?>'));
  assert.ok(velo.tresc.includes(Buffer.from([0xa3, 0xf3, 0x64, 0x7a, 0x6b, 0x61])), 'Łódzka w ISO-8859-2');
  assert.ok(velo.tresc.toString('latin1').includes('<tresc>/VAT/197,80/IDC/6666666666/INV/E/2026/0412/TXT/'));

  assert.throws(() => plikPrzelewow({ ...o, format: 'pko-pain001' }), /E\/2026\/0412: split payment – w formacie PKO BP/);
  const pko = plikPrzelewow({ ...o, format: 'pko-pain001', faktury: [zwykla], teraz: Date.parse('2026-12-01T20:00:00Z') });
  const x = pko.tresc.toString('utf8');
  assert.equal(pko.nazwaPliku, 'przelewy-2026-12-10-pain001.xml');
  assert.match(x, /<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09"/);
  assert.match(x, /<GrpHdr><MsgId>AFYA-20261201200000-\d{6}<\/MsgId><CreDtTm>2026-12-01T20:00:00<\/CreDtTm><NbOfTxs>1<\/NbOfTxs><CtrlSum>1525.20<\/CtrlSum><InitgPty><Nm>Przychodnia Przykładowa sp\. z o\.o\.<\/Nm>/);
  assert.match(x, /<ReqdExctnDt><Dt>2026-12-10<\/Dt><\/ReqdExctnDt>[\s\S]*<DbtrAcct><Id><IBAN>PL27114020040000300201355387<\/IBAN><\/Id><Ccy>PLN<\/Ccy><\/DbtrAcct>/);
  assert.match(x, /<CdtTrfTxInf><PmtId><EndToEndId>HM\/77\/2026<\/EndToEndId><\/PmtId><Amt><InstdAmt Ccy="PLN">1525.20<\/InstdAmt><\/Amt><Cdtr><Nm>Łódzka Hurtownia Śródmieście<\/Nm><\/Cdtr><CdtrAcct><Id><IBAN>PL61109010140000071219812874<\/IBAN><\/Id><\/CdtrAcct><RmtInf><Ustrd>HM\/77\/2026 KSeF 5555555555-20261103-02000000B1-04<\/Ustrd><\/RmtInf><\/CdtTrfTxInf>/);
  // stare nazwy formatów działają dalej
  assert.equal(plikPrzelewow({ ...o, format: 'xml' }).nazwaPliku, 'przelewy-2026-12-10.xml');
});

/** Strona z fałszywym, otwartym sejfem (konto do przelewów) i dziennikiem z kontami na fakturach. */
function strona({ rachunek = MOJE } = {}) {
  const { biez, poprz, lista } = fakturyTestowe();
  const n = lista.map((f) => F.normalizuj(f, f.seller.nip === MY.nip ? 'przychod' : 'koszt'));
  n.filter((f) => f.rodzaj === 'koszt').forEach((f, i) => (f.platnosc = { konta: [{ nr: ICH }], termin: i ? `${biez}-20` : `${biez}-28` }));
  const dz = (m) => F.dziennik(m, n.filter((f) => f.miesiac === m && f.rodzaj === 'przychod'), n.filter((f) => f.miesiac === m && f.rodzaj === 'koszt'));
  const s = { miesiace: { [poprz]: dz(poprz), [biez]: dz(biez) }, firma: MY.nazwa, nip: MY.nip, srodowisko: 'prod', tryb: 'brutto', typDaty: 'Issue', trybPrzelewu: 'brutto', zaplacone: {}, czas: new Date().toISOString() };
  const stack = [];
  const dodaj = (method) => (sciezka, handle) => stack.push({ route: { path: sciezka, methods: { [method]: true }, stack: [{ handle }] } });
  const RED = { httpNode: { _router: { stack }, get: dodaj('get'), post: dodaj('post') } };
  const plany = [];
  const sejf = { stan: () => 'otwarty', dane: () => ({ metoda: 'token', token: 'x', rachunek }), opis: () => ({ metoda: 'token', token: true }) };
  const zamknij = zarejestrujStrone(RED, { id: 'pp1', warn() {} }, {
    sciezka: '/afya/ksef',
    token: 'tok',
    stan: () => s,
    sejf,
    oznacz: (k, v, plan) => {
      plany.push([k, plan]);
      s.zaplacone = { ...s.zaplacone, [k]: { plan, czas: new Date().toISOString() } };
    },
  });
  const zadanie = (method, { body, query = {}, accept = '' } = {}) =>
    new Promise((resolve) => {
      const w = stack.find((x) => x.route.methods[method]);
      const res = { kod: 200, naglowki: {}, status(k) { this.kod = k; return this; }, set(o) { Object.assign(this.naglowki, o); return this; }, send(b) { resolve({ status: this.kod, naglowki: this.naglowki, body: String(b) }); } };
      w.route.stack[0].handle({ headers: { host: 'nr:1880', accept }, query: { token: 'tok', ...query }, body, baseUrl: '', path: '/afya/ksef', ip: '10.0.0.3' }, res);
    });
  const koszty = Object.values(s.miesiace).flatMap((d) => d.koszty);
  return { s, biez, koszty, plany, zadanie, zamknij };
}

test('plik przelewów na stronie: zaznaczenie w kartach, kalendarz z podpowiedzią terminu, pobranie XML, plan przelewu', async () => {
  const { biez, koszty, plany, zadanie, zamknij } = strona();
  const dzis = F.dzisWarszawa();
  const html = (await zadanie('get')).body;
  // przyciski w sekcjach, panel z kalendarzem i 6 cyframi rachunku (pełnego numeru nie ma na stronie)
  assert.match(html, /<h2 id="t-koszty">Koszty[\s\S]*?<a class="pp-sek" href="#pp" data-ksef="[^"]+"[^>]*>🏦 Zaznacz wszystkie możliwe do paczki przelewów \(\d+\)<\/a><\/h2>/);
  assert.match(html, /<form id="pp" class="pp"[^>]*>[\s\S]*?<button type="button" class="pp-czysc">Wyczyść<\/button>[\s\S]*?<details class="pp-okno"><summary>🏦 Przelewy – wygeneruj plik<\/summary>/);
  // „do paczki przelewów” – w rogu karty (kafelki) i w wierszu listy
  assert.match(html, /<div class="pz-r"><label class="pk" title="Zaznacz do paczki przelewów"><input type="checkbox" name="ksef"[^>]*><span class="pk-n">＋ Do paczki przelewów<\/span><span class="pk-t">✓ W paczce przelewów<\/span><\/label>/);
  const lista = (await zadanie('get', { query: { w: 'lista' } }));
  assert.equal(lista.naglowki['Set-Cookie'], 'afya_ksef_pp1_w=lista; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax');
  assert.match(lista.body, /<td class="zc"><form[\s\S]*?<span class="zb-t">Oznacz jako zapłaconą<\/span><\/button><\/form><label class="pk pk-m"/);
  assert.match(html, /<span class="pp-k">•••• 355387 <a class="pp-rb" href="[^"]*sejf=1[^"]*">Zmień numer rachunku<\/a>/);
  assert.ok(!html.includes(MOJE));
  assert.match(html, /<p class="pp-rek" hidden><\/p>/); // rekomendacja: termin pierwszej płatności (skrypt)
  // pasek: dwie rubryki – do zapłaty łącznie i wartość faktur netto / brutto (przełącznik; domyślnie wg kwot strony – tu brutto)
  assert.match(html, /<span class="pp-rl">Do zapłaty łącznie<\/span><b class="pp-rdz">0,00 zł<\/b>/);
  assert.match(html, /<span class="pp-rl">Wartość FV <span class="pp-nb" role="group" aria-label="netto czy brutto"><button type="button" data-nb="netto">netto<\/button><button type="button" data-nb="brutto" aria-pressed="true">brutto<\/button><\/span><\/span><b class="pp-rfv">0,00 zł<\/b>/);
  assert.ok(html.includes(`<input type="date" id="pp-data" name="data" value="${dzis}" min="${dzis}" required>`));
  for (const f of koszty) {
    assert.ok(
      html.includes(
        `<input type="checkbox" name="ksef" value="${f.ksef}" form="pp" data-kw="${f.brutto.toFixed(2)}" data-netto="${f.netto.toFixed(2)}" data-brutto="${f.brutto.toFixed(2)}" data-termin="${f.platnosc.termin}" data-numer="${f.numer}">`,
      ),
      f.numer,
    );
  }

  // data wcześniej niż dziś, brak zaznaczenia, nieznana faktura
  const wczoraj = new Date(Date.parse(`${dzis}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
  let odp = await zadanie('post', { body: { akcja: 'plik-przelewow', ksef: koszty.map((f) => f.ksef), data: wczoraj }, accept: 'application/json' });
  assert.equal(odp.status, 400);
  assert.match(JSON.parse(odp.body).blad, /nie może być wcześniejsza niż dziś/);
  odp = await zadanie('post', { body: { akcja: 'plik-przelewow', data: dzis }, accept: 'application/json' });
  assert.match(JSON.parse(odp.body).blad, /Zaznacz faktury/);
  odp = await zadanie('post', { body: { akcja: 'plik-przelewow', ksef: 'X'.repeat(30), data: dzis } });
  assert.equal(odp.status, 404);
  assert.deepEqual(plany, []);

  // plik: wszystkie zaznaczone z tą samą datą – sam plik niczego w fakturach nie zmienia
  const dzien = `${biez}-25` < dzis ? dzis : `${biez}-25`;
  odp = await zadanie('post', { body: { akcja: 'plik-przelewow', ksef: koszty.map((f) => f.ksef), data: dzien, format: 'xml' }, accept: 'application/xml, application/json' });
  assert.equal(odp.status, 200, odp.body);
  assert.equal(odp.naglowki['Content-Type'], 'application/xml; charset=utf-8');
  assert.equal(odp.naglowki['Content-Disposition'], `attachment; filename="przelewy-${dzien}.xml"`);
  assert.equal((odp.body.match(/<przelew>/g) || []).length, koszty.length);
  assert.equal((odp.body.match(new RegExp(`<data>${dzien}</data>`, 'g')) || []).length, koszty.length);
  assert.deepEqual(plany, [], 'bez pytania nic nie jest planowane');
  // CSV i Excel tą samą drogą
  odp = await zadanie('post', { body: { akcja: 'plik-przelewow', ksef: koszty[0].ksef, data: dzien, format: 'csv' } });
  assert.equal(odp.naglowki['Content-Type'], 'text/csv; charset=utf-8');
  assert.equal(odp.naglowki['Content-Disposition'], `attachment; filename="przelewy-${dzien}.csv"`);
  assert.ok(odp.body.endsWith(`;${dzien.replace(/-/g, '')};\r\n`));
  odp = await zadanie('post', { body: { akcja: 'plik-przelewow', ksef: koszty[0].ksef, data: dzien, format: 'xlsx' } });
  assert.equal(odp.naglowki['Content-Disposition'], `attachment; filename="przelewy-${dzien}.xlsx"`);
  assert.match(html, /<select id="pp-fmt" name="format"><option value="nest-xml" selected>Nest Bank – XML \(UTF-8\)<\/option><option value="nest-csv">[\s\S]*<option value="mbank">[\s\S]*<option value="ing">[\s\S]*<option value="velo-xml">[\s\S]*<option value="pko-pain001">[\s\S]*<option value="xlsx">/);
  assert.match(html, /nazwy banków służą tylko do identyfikacji formatu i należą do ich właścicieli/);
  assert.match(html, /⚠ Plik to tylko projekt\. Przed zatwierdzeniem w banku sprawdź każdy przelew/);
  assert.match(html, /<div class="pp-pyt" hidden role="alertdialog"[^>]*><p class="pp-pyt-t"><\/p><button type="button" class="pp-tak">Tak, oznacz jako zaplanowane<\/button><button type="button" class="pp-nie">Nie teraz<\/button><\/div>/);
  assert.doesNotMatch((await zadanie('get')).body, /class="pz zapl"/);
  // „Tak” na pytaniu po pobraniu → plan przelewu na ten dzień
  odp = await zadanie('post', { body: { akcja: 'zaplanuj-wiele', ksef: koszty.map((f) => f.ksef), data: dzien }, accept: 'application/json' });
  assert.equal(odp.status, 200, odp.body);
  assert.deepEqual(JSON.parse(odp.body), { ok: true, ile: koszty.length, data: dzien });
  assert.deepEqual(plany, koszty.map((f) => [f.ksef, dzien]));
  const poPlanie = (await zadanie('get')).body;
  assert.match(poPlanie, /class="pz zapl"/);
  // zaplanowane – już nie do paczki: bez „＋ Do paczki”, bez paska, serwer odmawia
  assert.doesNotMatch(poPlanie, /name="ksef" value="[^"]+" form="pp"/);
  assert.match(poPlanie, /<span class="pk pk-x pk-pl"[^>]*>🗓 przelew zaplanowany<\/span>/);
  assert.doesNotMatch(poPlanie, /<form id="pp"|class="pp-sek"/);
  odp = await zadanie('post', { body: { akcja: 'plik-przelewow', ksef: koszty[0].ksef, data: dzien }, accept: 'application/json' });
  assert.equal(odp.status, 400);
  assert.match(JSON.parse(odp.body).blad, /ma już zaplanowany przelew na \d{4}-\d{2}-\d{2} – usuń plan w karcie/);
  // bez zaznaczenia / z datą z przeszłości – nic
  assert.equal((await zadanie('post', { body: { akcja: 'zaplanuj-wiele', data: dzien }, accept: 'application/json' })).status, 400);
  assert.equal((await zadanie('post', { body: { akcja: 'zaplanuj-wiele', ksef: koszty[0].ksef, data: '2000-01-01' }, accept: 'application/json' })).status, 400);
  assert.equal(plany.length, koszty.length);
  zamknij();
});

test('plik przelewów: bez rachunku w sejfie przycisk jest nieaktywny, a serwer odmawia', async () => {
  const { koszty, zadanie, zamknij } = strona({ rachunek: '' });
  const html = (await zadanie('get')).body;
  assert.match(html, /<button type="button" class="pp-gen" disabled aria-disabled="true"[^>]*>🏦 Przelewy – wygeneruj plik<\/button>/);
  assert.match(html, /<a class="pp-rb" href="[^"]*s=konto[^"]*">＋ Dodaj rachunek do przelewów<\/a>/);
  assert.doesNotMatch(html, /<details class="pp-okno">/);
  const odp = await zadanie('post', { body: { akcja: 'plik-przelewow', ksef: koszty[0].ksef, data: F.dzisWarszawa() }, accept: 'application/json' });
  assert.equal(odp.status, 400);
  assert.match(JSON.parse(odp.body).blad, /Najpierw dodaj rachunek/);
  zamknij();
});

test('strona: kolejność – firma, miesiąc i kafle (zysk), tabele, na dole karty przelewów; przycisk „Kopiuj tytuł + nr KSeF”', () => {
  const { s } = strona();
  const html = stronaFaktur(s, { rachunek: MOJE });
  const poz = ['<header>', '<div class="mies">', '<div class="kafle">', '<h2 id="t-przychody">', '<h2 id="t-koszty">', '<div id="przelewy">', '<form id="pp"'].map((x) => html.indexOf(x));
  assert.ok(poz.every((p, i) => p > 0 && (i === 0 || p > poz[i - 1])), poz.join());
  assert.match(html, /<br><button type="button" class="kp kpd" data-c="HM\/77\/2026 KSeF [^"]+"[^>]*>📋 Kopiuj tytuł \+ nr KSeF<\/button>/);
});
