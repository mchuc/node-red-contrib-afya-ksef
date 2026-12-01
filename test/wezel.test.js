'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { atrapaKsef, certyfikat, fakturyTestowe, faktura, xmlFaktury, MY, PACJENT, DOSTAWCA, PRAD } = require('./fixtures/atrapa');
const { utworzSejf } = require('../lib/sejf');

const HASLO_SEJFU = 'haslo-sejfu-123';
const sejfW = (userDir) => utworzSejf(path.join(userDir, 'afya-ksef', 'n1-sejf.json'));
/** Zaszyfrowany plik węzła (dziennik, odhaczenia) – odczyt przez otwarty sejf. */
const odczytaj = (userDir, nazwa) => {
  const t = sejfW(userDir).czytajZaszyfrowany(path.join(userDir, 'afya-ksef', nazwa));
  return t === null ? null : JSON.parse(t);
};

/**
 * Minimalny „RED” wystarczający do uruchomienia węzła bez Node-RED.
 * Token / certyfikat z `credentials` trafia do sejfu (otwartego – jak po podaniu hasła na stronie);
 * w ustawieniach węzła zostają tylko hasło / token strony.
 */
async function uruchomWezel({ credentials = { token: 'ksef-token-123' }, config = {}, userDir } = {}) {
  userDir = userDir || fs.mkdtempSync(path.join(os.tmpdir(), 'afya-ksef-'));
  const { token, cert, klucz, hasloKlucza, ...zostaje } = credentials;
  if (token || cert) {
    const s = sejfW(userDir);
    if (s.stan() === 'brak') {
      await s.utworz({ metoda: 'token', token: 'x'.repeat(24) }, HASLO_SEJFU);
      await s.zastap(HASLO_SEJFU, cert ? { metoda: 'cert', cert, klucz, hasloKlucza } : { metoda: 'token', token }); // bez walidacji – też złe dane
    } else if (s.stan() === 'zamkniety') await s.otworz(HASLO_SEJFU);
  }
  credentials = zostaje;
  let Konstruktor;
  const kontekst = { global: new Map(), flow: new Map() };
  const sklep = (m) => ({
    get: (k, s) => m.get(`${s || 'default'}::${k}`),
    set: (k, v, s) => m.set(`${s || 'default'}::${k}`, v),
  });
  const stack = [];
  const dodaj = (method) => (sciezka, handle) => stack.push({ route: { path: sciezka, methods: { [method]: true }, stack: [{ handle }] } });
  const RED = {
    settings: { userDir },
    httpNode: { _router: { stack }, get: dodaj('get'), post: dodaj('post') },
    util: {
      parseContextStore(key) {
        const m = /^#:\((\S+?)\)::(.*)$/.exec(key);
        return m ? { store: m[1], key: m[2] } : { key };
      },
      cloneMessage: (v) => (v === undefined ? v : structuredClone(v)),
    },
    nodes: {
      createNode(node, cfg) {
        node.id = cfg.id;
        node.credentials = credentials;
        node.handlers = {};
        node.statusy = [];
        node.ostrzezenia = [];
        node.on = (zdarzenie, fn) => (node.handlers[zdarzenie] = fn);
        node.status = (s) => node.statusy.push(s);
        node.warn = (w) => node.ostrzezenia.push(w);
        node.error = (e) => node.ostrzezenia.push(e);
        node.context = () => ({ global: sklep(kontekst.global), flow: sklep(kontekst.flow) });
      },
      registerType(nazwa, ctor, opcje) {
        assert.equal(nazwa, 'afya-ksef');
        assert.deepEqual(Object.keys(opcje.credentials), ['token', 'cert', 'klucz', 'hasloKlucza', 'hasloStrony', 'tokenStrony']);
        Konstruktor = ctor;
      },
    },
  };
  delete require.cache[require.resolve('../afya-ksef.js')];
  require('../afya-ksef.js')(RED);
  const node = new Konstruktor({ id: 'n1', nip: MY.nip, srodowisko: 'test', ...config });
  node.wyslij = (msg) => new Promise((resolve, reject) => node.handlers.input(msg, resolve, (err) => err && reject(err)));
  return { node, userDir, RED, kontekst };
}

function podmienFetch(t, a) {
  const prawdziwy = globalThis.fetch;
  t.after(() => (globalThis.fetch = prawdziwy));
  globalThis.fetch = a.fetch;
}

test('węzeł: pierwszy odczyt cichy, potem tylko nowe faktury; teksty przychodów i kosztów; zapis stanu', async (t) => {
  const { biez, poprz, lista } = fakturyTestowe();
  const a = atrapaKsef({ faktury: [...lista], statusyWToku: 0 });
  podmienFetch(t, a);
  const { node, userDir, kontekst } = await uruchomWezel({ config: { variableName: 'ksef_klinika', scope: 'global' } });

  let msg = await node.wyslij({});
  let p = msg.payload;
  assert.equal(p.ok, true, p.blad);
  assert.equal(p.pierwszyOdczyt, true);
  assert.deepEqual(p.nowe, []);
  assert.equal(p.tekst, '');
  assert.equal(p.firma, MY.nazwa);
  assert.equal(p.miesiac, biez);
  assert.deepEqual(Object.keys(p.miesiace), [poprz, biez]);
  assert.deepEqual(p.przychody.map((f) => f.numer), [`FV/1/${biez}`, `FV/2/${biez}`]);
  assert.deepEqual(p.koszty.map((f) => f.numer), ['HM/77/2026']);
  assert.deepEqual(p.sumy.przychody.PLN, { ile: 2, netto: 1234.5, vat: 133.94, brutto: 1368.44 });
  assert.deepEqual(p.sumy.wynik.PLN, { netto: 734.5, vat: 18.94, brutto: 753.44 });
  assert.deepEqual(p.miesiace[poprz].koszty.map((f) => f.numer), ['E/2026/0099']); // wystawiona w poprzednim miesiącu
  assert.equal(p.zapytan, 4); // 2 miesiące × (sprzedaż + zakupy)
  assert.deepEqual(kontekst.global.get('default::ksef_klinika').miesiac, biez);

  const stan = odczytaj(userDir, 'n1-dziennik.enc');
  assert.equal(stan.widziane.length, 5);
  assert.equal(stan.nip, MY.nip);

  // bez zmian → nic nowego
  msg = await node.wyslij({});
  assert.deepEqual(msg.payload.nowe, []);
  assert.equal(msg.payload.pierwszyOdczyt, false);
  assert.match(node.statusy.at(-1).text, /^ok, nothing new/);

  // nowa faktura kosztowa i nowa sprzedaż
  a.stan.faktury.push(
    faktura({ ksef: `${DOSTAWCA.nip}-${biez.replace('-', '')}20-0200000000FF-06`, numer: 'HM/80/2026', data: `${biez}-03`, sprzedawca: DOSTAWCA, nabywca: MY, netto: 100, brutto: 123 }),
    faktura({ ksef: `${MY.nip}-${biez.replace('-', '')}20-0100000000GG-07`, numer: `FV/3/${biez}`, data: `${biez}-03`, sprzedawca: MY, nabywca: PACJENT, netto: 50, brutto: 54 }),
  );
  msg = await node.wyslij({});
  p = msg.payload;
  assert.deepEqual(p.nowe.map((f) => f.numer).sort(), [`FV/3/${biez}`, 'HM/80/2026']);
  assert.equal(p.tekstPrzychody, `Przychód 50,00 zł netto – ${PACJENT.nazwa}, FV FV/3/${biez}, KSeF ${MY.nip}-${biez.replace('-', '')}20-0100000000GG-07`);
  assert.equal(
    p.tekstKoszty,
    `Koszt 100,00 zł netto – ${DOSTAWCA.nazwa}, FV HM/80/2026, konto 61 1090 1014 0000 0712 1981 2874, termin ${biez}-03, KSeF ${DOSTAWCA.nip}-${biez.replace('-', '')}20-0200000000FF-06`,
  );
  assert.equal(p.tekst, `${p.tekstPrzychody}\n${p.tekstKoszty}`);
  assert.match(node.statusy.at(-1).text, /^new: revenue 1, costs 1/);
  assert.equal(p.zapytan, 4);
  // token dostępu z pamięci – logowanie tylko raz na trzy sprawdzenia
  assert.equal(a.stan.wywolania.filter((w) => w === 'POST /auth/challenge').length, 1);
});

test('węzeł: restart nie powoduje powtórki SMS; msg.test; brutto, sumy w SMS, bez polskich znaków', async (t) => {
  const { biez } = fakturyTestowe();
  const a = atrapaKsef({ statusyWToku: 0 });
  podmienFetch(t, a);
  const pierwszy = await uruchomWezel({ config: { kwoty: 'brutto', zSuma: true, bezPl: true, poprzedni: false } });
  await pierwszy.node.wyslij({});

  const { node } = await uruchomWezel({ userDir: pierwszy.userDir, config: { kwoty: 'brutto', zSuma: true, bezPl: true, poprzedni: false } });
  let msg = await node.wyslij({});
  assert.equal(msg.payload.pierwszyOdczyt, false);
  assert.deepEqual(msg.payload.nowe, []);
  assert.equal(msg.payload.zapytan, 2); // tylko bieżący miesiąc

  msg = await node.wyslij({ test: true });
  const p = msg.payload;
  assert.equal(p.nowe.length, 2); // najnowsza sprzedaż i najnowszy zakup
  const mm = `${biez.slice(5)}.${biez.slice(0, 4)}`;
  assert.equal(
    p.tekstPrzychody,
    `Przychod 288,44 zl brutto - ${PACJENT.nazwa}, FV FV/2/${biez}, KSeF ${MY.nip}-${biez.replace('-', '')}02-0100000000BB-02 | ${mm}: przychody 1 368,44 zl, koszty 615,00 zl, wynik 753,44 zl brutto`,
  );
  assert.match(p.tekstKoszty, /^Koszt 615,00 zl brutto - Hurtownia Medyczna Sp\. z o\.o\., FV HM\/77\/2026, konto 61 1090 1014 0000 0712 1981 2874, termin \d{4}-\d{2}-\d{2}, KSeF /);
  assert.match(p.tekst, /^[\x20-\x7e\n]+$/);
});

test('węzeł: wyłączone info o kosztach – teksty puste, faktury nadal w nowe', async (t) => {
  const a = atrapaKsef({ statusyWToku: 0 });
  podmienFetch(t, a);
  const { node } = await uruchomWezel({ config: { koszty: false } });
  await node.wyslij({});
  const msg = await node.wyslij({ test: true });
  assert.equal(msg.payload.nowe.length, 1);
  assert.equal(msg.payload.noweKoszty.length, 0);
  assert.equal(msg.payload.tekstKoszty, '');
  assert.notEqual(msg.payload.tekstPrzychody, '');
});

test('węzeł: miesiąc wg daty otrzymania w KSeF', async (t) => {
  const { biez } = fakturyTestowe();
  const a = atrapaKsef({ statusyWToku: 0 });
  podmienFetch(t, a);
  const { node } = await uruchomWezel({ config: { typDaty: 'PermanentStorage' } });
  const msg = await node.wyslij({});
  // faktura za prąd wystawiona w poprzednim miesiącu, otrzymana w bieżącym → koszt bieżącego miesiąca
  assert.deepEqual(msg.payload.koszty.map((f) => f.numer).sort(), ['E/2026/0099', 'HM/77/2026']);
  assert.ok(a.stan.zapytania.every((z) => z.dateRange.dateType === 'PermanentStorage'));
  assert.equal(msg.payload.miesiac, biez);
});

test('węzeł: 429 – błąd i przerwa bez zapytań do KSeF; brak NIP-u; zły token', async (t) => {
  const a = atrapaKsef({ statusyWToku: 0 });
  podmienFetch(t, a);
  const { node } = await uruchomWezel();
  a.stan.wymus429 = 1;
  let msg = await node.wyslij({});
  assert.equal(msg.payload.ok, false);
  assert.equal(msg.payload.status, 429);
  assert.match(msg.payload.blad, /limit zapytań.*następna próba po \d{2}:\d{2}/);
  const ile = a.stan.wywolania.length;
  msg = await node.wyslij({});
  assert.equal(msg.payload.ok, false);
  assert.match(msg.payload.blad, /następna próba po/);
  assert.equal(a.stan.wywolania.length, ile); // nie pytamy KSeF w czasie blokady

  const bezNipu = await uruchomWezel({ config: { nip: '' } });
  assert.equal(bezNipu.node.statusy[0].text, 'set the company NIP');
  msg = await bezNipu.node.wyslij({});
  assert.match(msg.payload.blad, /Nieprawidłowy NIP/);

  const zlyToken = await uruchomWezel({ credentials: { token: 'zly' } });
  msg = await zlyToken.node.wyslij({});
  assert.match(msg.payload.blad, /Logowanie do KSeF nieudane \(450\)/);
});

test('węzeł: logowanie certyfikatem KSeF (.crt + .key + hasło)', async (t) => {
  const p = certyfikat({ typ: 'ec', haslo: 'Klucz-123' });
  const a = atrapaKsef({ certPem: p.crt, statusyWToku: 0 });
  podmienFetch(t, a);
  const { node } = await uruchomWezel({ config: { metoda: 'cert' }, credentials: { cert: p.crt, klucz: p.key, hasloKlucza: 'Klucz-123' } });
  const msg = await node.wyslij({});
  assert.equal(msg.payload.ok, true, msg.payload.blad);
  assert.equal(msg.payload.certyfikat.podmiot, 'Jan Kowalski');
  assert.ok(a.stan.wywolania.includes('POST /auth/xades-signature'));

  const zleHaslo = await uruchomWezel({ config: { metoda: 'cert' }, credentials: { cert: p.crt, klucz: p.key, hasloKlucza: 'x' } });
  assert.match((await zleHaslo.node.wyslij({})).payload.blad, /Nieprawidłowe hasło klucza/);
});

test('węzeł: strona rejestrowana pod ścieżką i sprzątana przy zamknięciu', async (t) => {
  const a = atrapaKsef({ statusyWToku: 0 });
  podmienFetch(t, a);
  const { node, RED } = await uruchomWezel({ config: { strona: true, sciezka: '/afya/ksef/' }, credentials: { token: 'ksef-token-123', tokenStrony: 'abc' } });
  assert.deepEqual(RED.httpNode._router.stack.map((w) => w.route.path), ['/afya/ksef', '/afya/ksef']);
  await node.wyslij({});
  const warstwa = RED.httpNode._router.stack[0];
  const body = await new Promise((resolve) => {
    const res = { status() { return this; }, set() { return this; }, send: resolve };
    warstwa.route.stack[0].handle({ headers: {}, query: { token: 'abc' }, ip: '1.1.1.1', baseUrl: '', path: '/afya/ksef' }, res);
  });
  assert.match(body, /Przychody/);
  assert.match(body, /HM\/77\/2026/);
  await new Promise((r) => node.handlers.close(true, r));
  assert.equal(RED.httpNode._router.stack.length, 0);
});

test('węzeł: dane do przelewu z XML faktur kosztowych – raz na fakturę, nowe najpierw, konto w SMS', async (t) => {
  const { biez, lista } = fakturyTestowe();
  const a = atrapaKsef({ faktury: [...lista], statusyWToku: 0 });
  podmienFetch(t, a);
  const { node, userDir } = await uruchomWezel({
    config: { szablonKoszty: 'Koszt %przelew% – %kontrahent%, konto %konto%, termin %termin%, FV %numer%' },
  });
  let p = (await node.wyslij({})).payload;
  assert.equal(p.ok, true, p.blad);
  assert.equal(p.pobranoFaktur, 2); // dwie faktury kosztowe (bieżący + poprzedni miesiąc)
  assert.deepEqual(a.stan.pobraneXml.sort(), lista.filter((f) => f.buyer.identifier.value === MY.nip).map((f) => f.ksefNumber).sort());
  assert.equal(p.koszty[0].platnosc.konta[0].nr, '61109010140000071219812874');
  assert.equal(p.przychody[0].platnosc, undefined); // sprzedaży nie pobieramy

  // drugi raz – z pamięci, bez pobierania
  p = (await node.wyslij({})).payload;
  assert.equal(p.pobranoFaktur, 0);
  assert.equal(a.stan.pobraneXml.length, 2);
  assert.equal(p.koszty[0].platnosc.konta[0].czytelny, '61 1090 1014 0000 0712 1981 2874');

  // nowa faktura kosztowa → XML pobrany przed SMS-em
  const nowa = faktura({ ksef: `${PRAD.nip}-${biez.replace('-', '')}21-0300000000HH-08`, numer: 'E/2026/0100', data: `${biez}-04`, sprzedawca: PRAD, nabywca: MY, netto: 100, brutto: 123 });
  a.stan.faktury.push(nowa);
  a.stan.xml[nowa.ksefNumber] = xmlFaktury(nowa, { termin: '2026-12-14' });
  p = (await node.wyslij({})).payload;
  assert.equal(p.tekstKoszty, `Koszt 123,00 zł – ${PRAD.nazwa}, konto 27 1140 2004 0000 3002 0135 5387, termin 2026-12-14, FV E/2026/0100`);
  const stan = odczytaj(userDir, 'n1-dziennik.enc');
  assert.equal(Object.keys(stan.platnosci).length, 3);
});

test('węzeł: limit przy pobieraniu XML (429) nie psuje sprawdzenia; przelewy wyłączone – bez pobierania', async (t) => {
  const a = atrapaKsef({ statusyWToku: 0 });
  podmienFetch(t, a);
  const { node } = await uruchomWezel();
  a.stan.wymus429Xml = 1;
  let p = (await node.wyslij({})).payload;
  assert.equal(p.ok, true);
  assert.equal(p.pobranoFaktur, 0);
  p = (await node.wyslij({})).payload; // przy następnym sprawdzeniu dociąga
  assert.equal(p.pobranoFaktur, 2);

  const b = atrapaKsef({ statusyWToku: 0 });
  globalThis.fetch = b.fetch;
  const bez = await uruchomWezel({ config: { przelewy: false } });
  p = (await bez.node.wyslij({})).payload;
  assert.equal(p.pobranoFaktur, 0);
  assert.equal(b.stan.pobraneXml.length, 0);
});

test('węzeł: XML faktur w cache 30 dni (strona nie pyta KSeF drugi raz), sprzątanie starszych, termin sprzedaży z cache', async (t) => {
  const { biez } = fakturyTestowe();
  const a = atrapaKsef({ statusyWToku: 0 });
  podmienFetch(t, a);
  const { node, userDir, RED } = await uruchomWezel({
    config: { strona: true, sciezka: 'afya/ksef' },
    credentials: { token: 'ksef-token-123', tokenStrony: 'tok' },
  });
  await node.wyslij({});
  const katalogXml = path.join(userDir, 'afya-ksef', 'n1-xml');
  assert.equal(fs.readdirSync(katalogXml).length, 2); // XML faktur kosztowych zapisane przy sprawdzeniu

  const get = RED.httpNode._router.stack.find((w) => w.route.methods.get).route.stack[0].handle;
  const otworz = (query) =>
    new Promise((resolve) => {
      const res = { kod: 200, naglowki: {}, status(k) { this.kod = k; return this; }, set(n) { Object.assign(this.naglowki, n); return this; }, send(b) { resolve({ status: this.kod, body: String(b), naglowki: this.naglowki }); } };
      get({ headers: {}, query: { token: 'tok', ...query }, ip: '10.0.0.9', baseUrl: '', path: '/afya/ksef' }, res);
    });

  // koszt: XML z cache – bez pobierania z KSeF
  const koszt = a.stan.faktury.find((f) => f.invoiceNumber === 'HM/77/2026').ksefNumber;
  const ileXml = a.stan.pobraneXml.length;
  let odp = await otworz({ pdf: koszt });
  assert.equal(odp.status, 200);
  assert.match(odp.body, /Faktura VAT nr HM\/77\/2026/);
  assert.equal(a.stan.pobraneXml.length, ileXml);

  // sprzedaż: pierwszy podgląd pobiera z KSeF i zapisuje, drugi już z cache
  const sprzedaz = a.stan.faktury.find((f) => f.invoiceNumber === `FV/1/${biez}`);
  a.stan.xml[sprzedaz.ksefNumber] = xmlFaktury(sprzedaz, { termin: `${biez}-28` });
  odp = await otworz({ xml: sprzedaz.ksefNumber });
  assert.match(odp.body, /<P_2>FV\/1\//);
  await otworz({ pdf: sprzedaz.ksefNumber });
  assert.equal(a.stan.pobraneXml.filter((k) => k === sprzedaz.ksefNumber).length, 1);
  // przy następnym sprawdzeniu termin sprzedaży trafia do dziennika (z cache, bez pobierania)
  const p = (await node.wyslij({})).payload;
  assert.equal(p.przychody.find((f) => f.ksef === sprzedaz.ksefNumber).platnosc.termin, `${biez}-28`);

  // pliki starsze niż 30 dni są usuwane, nieznane numery odrzucane
  const stary = path.join(katalogXml, `${koszt}.xml.enc`);
  const dawno = new Date(Date.now() - 31 * 24 * 3600 * 1000);
  fs.utimesSync(stary, dawno, dawno);
  await node.wyslij({});
  assert.ok(!fs.existsSync(stary)); // dane do przelewu zostają w stanie, sam XML znika po 30 dniach
  const przed = a.stan.pobraneXml.length;
  assert.equal((await otworz({ pdf: koszt })).status, 200); // po wygaśnięciu – pobrany z KSeF od nowa
  assert.equal(a.stan.pobraneXml.length, przed + 1);
  assert.ok(fs.existsSync(stary));
  odp = await otworz({ xml: '../../etc/passwd' });
  assert.equal(odp.status, 404);
  await new Promise((r) => node.handlers.close(true, r));
});

test('węzeł: odhaczenie „zapłacona” ze strony – osobny plik, przetrwa sprawdzenie i restart, trafia do payload', async (t) => {
  const a = atrapaKsef({ statusyWToku: 0 });
  podmienFetch(t, a);
  const opcje = { config: { strona: true, sciezka: 'afya/ksef2' }, credentials: { token: 'ksef-token-123', tokenStrony: 'tok' } };
  const { node, userDir, RED } = await uruchomWezel(opcje);
  await node.wyslij({});
  const koszt = a.stan.faktury.find((f) => f.invoiceNumber === 'HM/77/2026').ksefNumber;
  const post = RED.httpNode._router.stack.find((w) => w.route.methods.post).route.stack[0].handle;
  const odp = await new Promise((resolve) => {
    const res = { kod: 200, naglowki: {}, status(k) { this.kod = k; return this; }, set(n) { Object.assign(this.naglowki, n); return this; }, send() { resolve(this); } };
    post({ headers: {}, query: { token: 'tok' }, body: { akcja: 'zaplacono', ksef: koszt, wartosc: '1' }, ip: '10.0.0.9', baseUrl: '', path: '/afya/ksef2' }, res);
  });
  assert.equal(odp.kod, 303);
  const plik = 'n1-zaplacone.enc';
  assert.ok(odczytaj(userDir, plik)[koszt].czas);
  assert.ok(!fs.readFileSync(path.join(userDir, 'afya-ksef', plik)).includes(koszt), 'odhaczenia zaszyfrowane');

  let p = (await node.wyslij({})).payload;
  const f = p.koszty.find((x) => x.ksef === koszt);
  assert.equal(f.zaplacona, true);
  assert.ok(f.oznaczonaZaplacona);
  assert.equal(p.rozliczenie.PLN.wydano.netto, 500); // odhaczony koszt liczy się jako wydany
  assert.equal(p.rozliczenie.PLN.doWydania.netto, 0);
  assert.ok(odczytaj(userDir, plik)[koszt]); // sprawdzenie nie nadpisało
  await new Promise((r) => node.handlers.close(true, r));

  const po = await uruchomWezel({ ...opcje, userDir });
  p = (await po.node.wyslij({})).payload;
  assert.equal(p.koszty.find((x) => x.ksef === koszt).zaplacona, true);

  // plan przelewu: przyszły dzień – niezapłacona, zaplanowana; dzień, który minął – zapłacona
  const postPo = po.RED.httpNode._router.stack.find((w) => w.route.methods.post).route.stack[0].handle;
  const wyslijPost = (body) =>
    new Promise((resolve) => {
      const res = { kod: 200, naglowki: {}, status(k) { this.kod = k; return this; }, set(n) { Object.assign(this.naglowki, n); return this; }, send() { resolve(this); } };
      postPo({ headers: {}, query: { token: 'tok' }, body, ip: '10.0.0.9', baseUrl: '', path: '/afya/ksef2' }, res);
    });
  assert.equal((await wyslijPost({ akcja: 'zaplanuj', ksef: koszt, data: '2099-01-15' })).kod, 303);
  assert.equal(odczytaj(userDir, plik)[koszt].plan, '2099-01-15');
  p = (await po.node.wyslij({})).payload;
  let fk = p.koszty.find((x) => x.ksef === koszt);
  assert.equal(fk.zaplacona, false);
  assert.equal(fk.zaplanowana, '2099-01-15');
  assert.equal((await wyslijPost({ akcja: 'zaplanuj', ksef: koszt, data: '2026-01-02' })).kod, 303);
  fk = (await po.node.wyslij({})).payload.koszty.find((x) => x.ksef === koszt);
  assert.equal(fk.zaplacona, true, 'dzień przelewu minął');
  assert.equal((await wyslijPost({ akcja: 'zaplanuj', ksef: koszt, data: '2026-02-30x' })).kod, 400);
  assert.equal((await wyslijPost({ akcja: 'zaplanuj', ksef: koszt, data: '' })).kod, 303);
  assert.equal(odczytaj(userDir, plik)[koszt], undefined, 'plan usunięty');
  await new Promise((r) => po.node.handlers.close(true, r));
});
