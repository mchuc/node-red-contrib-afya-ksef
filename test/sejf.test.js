'use strict';
// Sejf na token / certyfikat KSeF, CSR z kluczem z sejfu i wniosek o certyfikat KSeF (atrapa KSeF + openssl).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { utworzSejf, sprawdzDane, _otwarte } = require('../lib/sejf');
const { zbudujCsr, nowyKlucz, podmiotDer } = require('../lib/csr');
const { wystawCertyfikat, numerSeryjny } = require('../lib/certyfikat');
const { KlientKsef } = require('../lib/ksef');
const { podpiszAuthTokenRequest, wczytajPare } = require('../lib/xades');
const { atrapaKsef, certyfikat, MY } = require('./fixtures/atrapa');

const TOKEN = 'ksef-token-123-abcdefghijklmnop';
const HASLO = 'bardzo tajne hasło';
const katalog = () => fs.mkdtempSync(path.join(os.tmpdir(), 'afya-ksef-sejf-'));
const restart = () => _otwarte.clear(); // restart Node-RED: pamięć procesu znika

test('sejf: tylko szyfrogram na dysku (0600), zamknięty po restarcie, złe hasło, deploy go nie zamyka', async () => {
  const plik = path.join(katalog(), 'n1-sejf.json');
  const s = utworzSejf(plik);
  assert.equal(s.stan(), 'brak');
  await assert.rejects(s.utworz({ metoda: 'token', token: TOKEN }, 'krótkie'), /co najmniej 10 znaków/);
  await assert.rejects(s.utworz({ metoda: 'token', token: 'za krótki' }, HASLO), /Wklej cały token/);
  const opis = await s.utworz({ metoda: 'token', token: TOKEN }, HASLO);
  assert.deepEqual(opis, { metoda: 'token', token: true });
  assert.equal(s.stan(), 'otwarty');
  assert.equal(s.dane().token, TOKEN);

  const naDysku = fs.readFileSync(plik, 'utf8');
  assert.ok(!naDysku.includes(TOKEN) && !naDysku.includes(HASLO), 'bez tokena i hasła jawnym tekstem');
  const z = JSON.parse(naDysku);
  assert.equal(z.szyfr, 'aes-256-gcm');
  assert.deepEqual([z.kdf.alg, z.kdf.N, z.kdf.r, z.kdf.p], ['scrypt', 32768, 8, 1]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(plik).mode & 0o777, 0o600);

  // deploy: nowy obiekt sejfu tego samego węzła – dalej otwarty
  assert.equal(utworzSejf(plik).stan(), 'otwarty');
  // restart Node-RED: zamknięty, dane tylko po haśle
  restart();
  const po = utworzSejf(plik);
  assert.equal(po.stan(), 'zamkniety');
  assert.equal(po.dane(), null);
  assert.deepEqual(po.opis().metoda, 'token');
  await assert.rejects(po.otworz('złe hasło 12345'), (e) => e.kod === 'HASLO');
  assert.equal(po.stan(), 'zamkniety');
  await po.otworz(HASLO);
  assert.equal(po.dane().token, TOKEN);

  // zmiana hasła, zamknięcie, usunięcie tylko z hasłem
  await assert.rejects(po.zmienHaslo('złe hasło 12345', 'nowe hasło 67890'), /Nieprawidłowe hasło/);
  await po.zmienHaslo(HASLO, 'nowe hasło 67890');
  po.zamknij();
  await assert.rejects(po.otworz(HASLO), (e) => e.kod === 'HASLO');
  await po.otworz('nowe hasło 67890');
  await assert.rejects(po.usun(HASLO), (e) => e.kod === 'HASLO');
  await po.usun('nowe hasło 67890');
  assert.equal(po.stan(), 'brak');
  assert.ok(!fs.existsSync(plik));
});

test('sejf: zmieniony plik – szyfrogram nie przechodzi (GCM), podmieniony plik zamyka sejf', async () => {
  const plik = path.join(katalog(), 'n1-sejf.json');
  const s = utworzSejf(plik);
  await s.utworz({ metoda: 'token', token: TOKEN }, HASLO);
  const z = JSON.parse(fs.readFileSync(plik, 'utf8'));
  const dane = Buffer.from(z.dane, 'base64');
  dane[0] ^= 1;
  fs.writeFileSync(plik, JSON.stringify({ ...z, dane: dane.toString('base64') }));
  assert.equal(s.stan(), 'zamkniety', 'inny plik niż otwarty – zapominamy dane');
  await assert.rejects(s.otworz(HASLO), (e) => e.kod === 'HASLO');
  fs.writeFileSync(plik, JSON.stringify({ ...z, kdf: { ...z.kdf, N: 2 } }));
  await assert.rejects(s.otworz(HASLO), /Nieznany format/);
});

test('sejf: certyfikat z kluczem (też zaszyfrowanym hasłem) – klucz musi pasować do certyfikatu', () => {
  const a = certyfikat({ typ: 'ec', haslo: 'hasło-klucza' });
  const b = certyfikat({ typ: 'rsa' });
  const ok = sprawdzDane({ metoda: 'cert', cert: a.crt, klucz: a.key, hasloKlucza: 'hasło-klucza' });
  assert.equal(ok.opis.metoda, 'cert');
  assert.match(ok.opis.podmiot, /CN=Jan Kowalski/);
  assert.throws(() => sprawdzDane({ metoda: 'cert', cert: a.crt, klucz: a.key, hasloKlucza: 'złe' }), /zły plik \.key albo hasło/);
  assert.throws(() => sprawdzDane({ metoda: 'cert', cert: a.crt, klucz: b.key }), /nie pasuje do certyfikatu/);
  assert.throws(() => sprawdzDane({ metoda: 'cert', cert: 'x', klucz: b.key }), /To nie jest certyfikat/);
});

test('CSR: PKCS#10 z podpisem ECDSA, podmiot w kolejności i typach biblioteki MF (openssl)', () => {
  const { kluczPrywatny } = nowyKlucz();
  assert.equal(kluczPrywatny.asymmetricKeyDetails.namedCurve, 'prime256v1');
  const csr = zbudujCsr({ commonName: 'Jan Kowalski', surname: 'Kowalski', givenName: ['Jan', 'Maria'], countryName: 'PL', serialNumber: 'TINPL-1111111111', uniqueIdentifier: 'ąę-1' }, kluczPrywatny);
  const plik = path.join(katalog(), 'w.csr');
  fs.writeFileSync(plik, `-----BEGIN CERTIFICATE REQUEST-----\n${csr.match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE REQUEST-----\n`);
  execFileSync('openssl', ['req', '-in', plik, '-verify', '-noout'], { stdio: 'ignore' }); // podpis CSR poprawny
  const asn = execFileSync('openssl', ['asn1parse', '-in', plik]).toString();
  const typy = [...asn.matchAll(/:(commonName|surname|givenName|countryName|serialNumber|x500UniqueIdentifier)\s*\n\s*\d+:d=5\s+hl=\d+\s+l=\s*\d+\s+prim: (\w+)/g)].map((m) => `${m[1]}:${m[2]}`);
  assert.deepEqual(typy, [
    'commonName:UTF8STRING',
    'surname:UTF8STRING',
    'givenName:UTF8STRING',
    'givenName:UTF8STRING',
    'countryName:PRINTABLESTRING',
    'serialNumber:PRINTABLESTRING',
    'x500UniqueIdentifier:UTF8STRING',
  ]);
  assert.match(asn, /ecdsa-with-SHA256/);
  assert.match(asn, /cont \[ 0 \]/); // atrybuty – puste
  assert.throws(() => podmiotDer({ commonName: 'X', countryName: 'PL', serialNumber: 'PESEL-ąę' }), /PrintableString/);
  assert.throws(() => podmiotDer({}), /nie podał danych/);
});

/** Klient KSeF z atrapą. */
const klient = (a, o) => new KlientKsef({ srodowisko: 'test', nip: MY.nip, fetch: a.fetch, czekaj: async () => {}, ...o });

test('wniosek o certyfikat: logowanie certyfikatem → CSR z nowym kluczem → certyfikat pasuje do klucza; token nie wystarcza', async () => {
  const stary = certyfikat({ typ: 'rsa' });
  const a = atrapaKsef();
  const k = klient(a, { metoda: 'cert', cert: stary.crt, klucz: stary.key });
  const nowy = await wystawCertyfikat(k, { czekaj: async () => {} });
  assert.match(nowy.numerSeryjny, /^[0-9A-F]{16}$/);
  assert.match(nowy.cert, /^-----BEGIN CERTIFICATE-----/);
  assert.match(nowy.klucz, /^-----BEGIN PRIVATE KEY-----/);
  const x509 = new crypto.X509Certificate(nowy.cert);
  assert.ok(x509.checkPrivateKey(crypto.createPrivateKey(nowy.klucz)));
  assert.equal(numerSeryjny(nowy.cert), nowy.numerSeryjny);
  assert.match(nowy.podmiot, /CN=Jan Kowalski/);
  assert.deepEqual(
    a.stan.wywolania.filter((w) => w.includes('/certificates')).map((w) => w.replace(/\/certificates\/enrollments\/(?!data$)[^/]+$/, '/certificates/enrollments/{ref}')),
    ['GET /certificates/limits', 'GET /certificates/enrollments/data', 'POST /certificates/enrollments', 'GET /certificates/enrollments/{ref}', 'GET /certificates/enrollments/{ref}', 'POST /certificates/retrieve'],
  );
  // nowym certyfikatem da się zalogować (XAdES z kluczem EC z sejfu)
  const { cert, klucz } = wczytajPare(nowy.cert, nowy.klucz);
  assert.ok(cert && klucz);
  await klient(a, { metoda: 'cert', cert: nowy.cert, klucz: nowy.klucz }).zaloguj();

  // logowanie tokenem KSeF – KSeF nie przyjmuje wniosku
  const zTokenem = klient(a, { metoda: 'token', token: 'ksef-token-123' });
  await assert.rejects(wystawCertyfikat(zTokenem, { czekaj: async () => {} }), /tokenem KSeF nie pozwala/);
});

test('wniosek o certyfikat: dokument podpisany poza Node-RED (jak Profil Zaufany na gov.pl)', async () => {
  const pz = certyfikat({ typ: 'rsa', cn: 'Jan Kowalski' });
  const a = atrapaKsef();
  const k = klient(a, { metoda: 'podpis' });
  const { xml } = await k.dokumentDoPodpisu();
  assert.match(xml, /^<\?xml version="1\.0" encoding="utf-8"\?>\n<AuthTokenRequest xmlns="http:\/\/ksef\.mf\.gov\.pl\/auth\/token\/2\.0"><Challenge>/);
  assert.match(xml, new RegExp(`<Nip>${MY.nip}</Nip>`));
  await assert.rejects(k.zalogujPodpisanym(xml), /brak podpisu XAdES/);
  // „podpis na gov.pl”: ten sam dokument z podpisem XAdES
  const challenge = /<Challenge>([^<]+)</.exec(xml)[1];
  const { cert, klucz } = wczytajPare(pz.crt, pz.key);
  await k.zalogujPodpisanym(podpiszAuthTokenRequest({ challenge, nip: MY.nip, cert, klucz }));
  const nowy = await wystawCertyfikat(k, { czekaj: async () => {} });
  assert.match(nowy.numerSeryjny, /^[0-9A-F]{16}$/);
  // sesja z podpisu jest jednorazowa – bez ponownego logowania
  k.dostep = null;
  k.odswiezanie = null;
  await assert.rejects(k.zaloguj(), /podpisz dokument jeszcze raz/);
});

// ------------------------------------------------------------------ węzeł + strona WWW

function uruchom({ config = {}, credentials = {}, userDir = katalog(), fetch } = {}) {
  let Konstruktor;
  const zapisaneDane = [];
  const stack = [];
  const dodaj = (method) => (sciezka, handle) => stack.push({ route: { path: sciezka, methods: { [method]: true }, stack: [{ handle }] } });
  const RED = {
    settings: { userDir },
    httpNode: { _router: { stack }, get: dodaj('get'), post: dodaj('post') },
    util: { parseContextStore: (key) => ({ key }), cloneMessage: (v) => (v === undefined ? v : structuredClone(v)) },
    nodes: {
      createNode(node, cfg) {
        node.id = cfg.id;
        node.credentials = credentials;
        node.handlers = {};
        node.statusy = [];
        node.wyslane = [];
        node.on = (z, fn) => (node.handlers[z] = fn);
        node.status = (s) => node.statusy.push(s);
        node.warn = () => {};
        node.error = () => {};
        node.receive = (msg) => node.handlers.input(msg, (m) => node.wyslane.push(m), () => {});
        node.context = () => ({ global: { set() {} }, flow: { set() {} } });
      },
      registerType(nazwa, ctor) {
        Konstruktor = ctor;
      },
      addCredentials(id, c) {
        zapisaneDane.push([id, c]);
      },
    },
  };
  const prawdziwy = globalThis.fetch;
  if (fetch) globalThis.fetch = fetch;
  delete require.cache[require.resolve('../afya-ksef.js')];
  require('../afya-ksef.js')(RED);
  const node = new Konstruktor({ id: 'n1', nip: MY.nip, srodowisko: 'test', strona: true, sciezka: 'afya/ksef', sejf: true, ...config });
  node.wyslij = (msg) => new Promise((resolve) => node.handlers.input(msg, (m) => resolve(m), () => {}));
  const zadanie = (method, { cookie = '', body, query = {}, origin } = {}) => {
    const w = stack.find((x) => x.route.path === '/afya/ksef' && x.route.methods[method]);
    return new Promise((resolve) => {
      const res = {
        kod: 200,
        naglowki: {},
        status(k) { this.kod = k; return this; },
        set(n) { Object.assign(this.naglowki, n); return this; },
        send(b) { resolve({ status: this.kod, naglowki: this.naglowki, body: String(b) }); },
      };
      const headers = { cookie, host: 'nr.local:1880' };
      if (origin) headers.origin = origin;
      w.route.stack[0].handle({ headers, query, body, baseUrl: '', path: '/afya/ksef', ip: '10.0.0.9', secure: false }, res);
    });
  };
  return { node, zadanie, userDir, zapisaneDane, przywroc: () => (globalThis.fetch = prawdziwy) };
}

const ciastko = (odp) => (odp.naglowki['Set-Cookie'] || '').split(';')[0];
const czekajNa = async (warunek) => {
  for (let i = 0; i < 200 && !warunek(); i++) await new Promise((r) => setTimeout(r, 10));
};

test('węzeł + strona: tworzenie sejfu na stronie, restart = sejf zamknięty (SMS raz), hasło sejfu otwiera i loguje', async (t) => {
  restart();
  const a = atrapaKsef();
  const userDir = katalog();
  let w = uruchom({ credentials: { hasloStrony: 'haslo-strony' }, userDir, fetch: a.fetch });
  t.after(() => w.przywroc());
  assert.match(w.node.statusy.at(-1).text, /vault: create it on the web page/);

  // bez sejfu: KSeF nie jest pytany, tekst SMS mówi, co zrobić
  const m0 = await w.node.wyslij({});
  assert.equal(m0.payload.sejf, 'brak');
  assert.match(m0.payload.tekstSejf, /sejf nie jest utworzony – otwórz stronę \/afya\/ksef/);
  assert.equal(a.stan.wywolania.length, 0);

  // logowanie na stronę → formularz „Utwórz sejf”
  const login = await w.zadanie('post', { body: { haslo: 'haslo-strony' } });
  const c = ciastko(login);
  const strona = await w.zadanie('get', { cookie: c });
  assert.match(strona.body, /<h1>Utwórz sejf<\/h1>/);
  assert.match(strona.body, /tylko z uprawnieniem <b>przeglądanie faktur<\/b>/);
  // CSRF: z innej strony – nie
  assert.equal((await w.zadanie('post', { cookie: c, origin: 'https://zla.example', body: { akcja: 'sejf-utworz', metoda: 'token', token: TOKEN, hasloSejfu: HASLO, hasloSejfu2: HASLO } })).status, 403);
  // różne hasła
  assert.match((await w.zadanie('post', { cookie: c, body: { akcja: 'sejf-utworz', metoda: 'token', token: TOKEN, hasloSejfu: HASLO, hasloSejfu2: 'inne hasło 123' } })).body, /nie są takie same/);
  // utworzenie: token z atrapy
  a.stan.token = TOKEN;
  const utw = await w.zadanie('post', { cookie: c, origin: 'http://nr.local:1880', body: { akcja: 'sejf-utworz', metoda: 'token', token: TOKEN, hasloSejfu: HASLO, hasloSejfu2: HASLO } });
  assert.equal(utw.status, 303);
  await czekajNa(() => w.node.wyslane.length > 0); // od razu sprawdzenie KSeF
  assert.equal(w.node.wyslane[0].payload.ok, true);
  assert.equal(w.node.wyslane[0].payload.sejf, 'otwarty');
  const pliki = fs.readdirSync(path.join(userDir, 'afya-ksef')).map((f) => path.join(userDir, 'afya-ksef', f)).filter((f) => fs.statSync(f).isFile());
  assert.ok(pliki.some((f) => f.endsWith('-sejf.json')));
  assert.ok(!pliki.some((f) => fs.readFileSync(f, 'utf8').includes(TOKEN)), 'tokena nie ma w żadnym pliku');
  // strona z fakturami: link do sejfu
  assert.match((await w.zadanie('get', { cookie: c })).body, /🔓 Sejf/);

  // restart Node-RED
  restart();
  w.przywroc();
  w = uruchom({ credentials: { hasloStrony: 'haslo-strony' }, userDir, fetch: a.fetch, config: { przypomnienieSejfu: 'raz' } });
  assert.match(w.node.statusy.at(-1).text, /vault locked/);
  const przed = a.stan.wywolania.length;
  const m1 = await w.node.wyslij({});
  const m2 = await w.node.wyslij({});
  assert.equal(a.stan.wywolania.length, przed, 'zamknięty sejf – zero zapytań do KSeF');
  assert.match(m1.payload.tekstSejf, /sejf zamknięty po restarcie Node-RED – faktury nie są sprawdzane/);
  assert.equal(m2.payload.tekstSejf, '', 'SMS tylko raz');
  assert.equal(m1.payload.tekstPrzychody, '');

  // wejście na stronę bez logowania: pyta o hasło do sejfu
  const zamkniety = await w.zadanie('get');
  assert.match(zamkniety.body, /🔒 Sejf zamknięty/);
  assert.match(zamkniety.body, /W sejfie: <b>token KSeF<\/b>/);
  const zle = await w.zadanie('post', { body: { akcja: 'sejf-otworz', hasloSejfu: 'złe hasło 12345' } });
  assert.equal(zle.status, 401);
  assert.match(zle.body, /Nieprawidłowe hasło do sejfu/);
  const otw = await w.zadanie('post', { body: { akcja: 'sejf-otworz', hasloSejfu: HASLO } });
  assert.equal(otw.status, 303);
  const c2 = ciastko(otw);
  assert.ok(c2, 'hasło do sejfu loguje też na stronę');
  await czekajNa(() => w.node.wyslane.length > 0);
  assert.equal(w.node.wyslane[0].payload.ok, true);
  assert.match((await w.zadanie('get', { cookie: c2 })).body, /Do przelewu|Przychody/);

  // zarządzanie: zamknij → strona znowu pyta o hasło
  const zarz = (await w.zadanie('get', { cookie: c2, query: { sejf: '1' } })).body;
  assert.match(zarz, /🔓 Sejf otwarty[\s\S]*Zmień hasło do sejfu[\s\S]*Wymień token albo certyfikat[\s\S]*Certyfikat KSeF z kluczem wygenerowanym w sejfie[\s\S]*Zalecane jest logowanie tokenem KSeF[\s\S]*Usuń sejf/);
  assert.equal((zarz.match(/<details class="sek[^"]*">/g) || []).length, 6, 'wszystkie sekcje (5 + droga z podpisem) zwinięte');
  assert.match(zarz, /<summary>Rachunek do przelewów <span class="sk sk-b">nie dodany<\/span><\/summary>/);
  assert.doesNotMatch(zarz, /<details[^>]* open>/);

  // wymiana tokena (np. po unieważnieniu starego): złe hasło – sekcja rozwinięta z błędem, dobre – nowy token działa
  const NOWY = `${TOKEN}-nowy`;
  const zleW = await w.zadanie('post', { cookie: c2, body: { akcja: 'sejf-wymien', metoda: 'token', token: NOWY, hasloSejfu: 'złe hasło 12345' } });
  assert.equal(zleW.status, 401);
  assert.match(zleW.body, /<details class="sek" open><summary>Wymień token albo certyfikat<\/summary><p class="err">Nieprawidłowe hasło/);
  const krotki = await w.zadanie('post', { cookie: c2, body: { akcja: 'sejf-wymien', metoda: 'token', token: 'krótki', hasloSejfu: HASLO } });
  assert.equal(krotki.status, 400);
  assert.match(krotki.body, /Wklej cały token KSeF/);
  a.stan.token = NOWY;
  w.node.wyslane.length = 0;
  const wym = await w.zadanie('post', { cookie: c2, body: { akcja: 'sejf-wymien', metoda: 'token', token: NOWY, hasloSejfu: HASLO } });
  assert.equal(wym.status, 200);
  assert.match(wym.body, /<details class="sek" open><summary>Wymień token albo certyfikat<\/summary><p class="ok">Nowy token jest w sejfie/);
  await czekajNa(() => w.node.wyslane.length > 0);
  assert.equal(w.node.wyslane[0].payload.ok, true, 'logowanie nowym tokenem');
  const zSejfu = await utworzSejf(fs.readdirSync(path.join(userDir, 'afya-ksef')).map((f) => path.join(userDir, 'afya-ksef', f)).find((f) => f.endsWith('-sejf.json'))).otworz(HASLO);
  assert.equal(zSejfu.token, NOWY);
  assert.equal((await w.zadanie('post', { cookie: c2, body: { akcja: 'sejf-zamknij' } })).status, 303);
  assert.match((await w.zadanie('get', { cookie: c2 })).body, /🔒 Sejf zamknięty/);
  w.przywroc();
});

test('węzeł + strona: nowy certyfikat z kluczem z sejfu – z certyfikatu w sejfie, stary unieważniony', async (t) => {
  restart();
  const a = atrapaKsef();
  const stary = certyfikat({ typ: 'rsa' });
  const userDir = katalog();
  const w = uruchom({ credentials: { hasloStrony: 'haslo-strony' }, userDir, fetch: a.fetch });
  t.after(() => w.przywroc());
  const c = ciastko(await w.zadanie('post', { body: { haslo: 'haslo-strony' } }));
  assert.equal((await w.zadanie('post', { cookie: c, body: { akcja: 'sejf-utworz', metoda: 'cert', cert: stary.crt, klucz: stary.key, hasloSejfu: HASLO, hasloSejfu2: HASLO } })).status, 303);
  await czekajNa(() => w.node.wyslane.length > 0);
  assert.equal(w.node.wyslane[0].payload.ok, true, 'logowanie certyfikatem z sejfu');

  // złe hasło – bez pytania KSeF
  const przed = a.stan.wywolania.length;
  const zle = await w.zadanie('post', { cookie: c, body: { akcja: 'sejf-certyfikat', zrodlo: 'sejf', hasloSejfu: 'złe hasło 12345', uniewaznijStary: '1' } });
  assert.equal(zle.status, 401);
  assert.equal(a.stan.wywolania.length, przed);

  w.node.wyslane.length = 0;
  const odp = await w.zadanie('post', { cookie: c, body: { akcja: 'sejf-certyfikat', zrodlo: 'sejf', hasloSejfu: HASLO, uniewaznijStary: '1' } });
  assert.equal(odp.status, 200, odp.body.slice(0, 300));
  assert.match(odp.body, /KSeF wystawił certyfikat [0-9A-F]{16}[\s\S]*Logujemy się nim od teraz\. Stary certyfikat [0-9A-F]+ unieważniony\./);
  assert.match(odp.body, /klucz wygenerowany w sejfie/);
  assert.deepEqual(a.stan.uniewaznione.map((u) => u.powod), ['Superseded']);
  // nowe dane w sejfie: certyfikat z atrapy CA + klucz EC; po restarcie też się otwiera
  await czekajNa(() => w.node.wyslane.length > 0);
  assert.equal(w.node.wyslane[0].payload.ok, true, 'logowanie nowym certyfikatem');
  restart();
  const s = utworzSejf(path.join(userDir, 'afya-ksef', 'n1-sejf.json'));
  const dane = await s.otworz(HASLO);
  assert.equal(dane.metoda, 'cert');
  assert.equal(dane.kluczZSejfu, true);
  assert.match(new crypto.X509Certificate(dane.cert).issuer, /CCK KSeF TEST/);
  assert.equal(crypto.createPrivateKey(dane.klucz).asymmetricKeyDetails.namedCurve, 'prime256v1');
  assert.ok(!fs.readFileSync(s.plik, 'utf8').includes('PRIVATE KEY'));
});

test('węzeł + strona: token w sejfie + dokument podpisany „Profilem Zaufanym” – certyfikat w zapasie, logowanie dalej tokenem', async (t) => {
  restart();
  const a = atrapaKsef();
  a.stan.token = TOKEN;
  const pz = certyfikat({ typ: 'ec' });
  const w = uruchom({ credentials: { hasloStrony: 'haslo-strony' }, fetch: a.fetch });
  t.after(() => w.przywroc());
  const c = ciastko(await w.zadanie('post', { body: { haslo: 'haslo-strony' } }));
  await w.zadanie('post', { cookie: c, body: { akcja: 'sejf-utworz', metoda: 'token', token: TOKEN, hasloSejfu: HASLO, hasloSejfu2: HASLO } });
  await czekajNa(() => w.node.wyslane.length > 0);

  // bez pobranego dokumentu
  assert.match((await w.zadanie('post', { cookie: c, body: { akcja: 'sejf-certyfikat', zrodlo: 'podpis', xmlPodpisany: '<x/>', hasloSejfu: HASLO } })).body, /Dokument do podpisu wygasł/);
  // 1) dokument do podpisu
  const dok = await w.zadanie('get', { cookie: c, query: { sejf: '1', podpis: '1' } });
  assert.equal(dok.naglowki['Content-Disposition'], 'attachment; filename="AuthTokenRequest.xml"');
  const challenge = /<Challenge>([^<]+)</.exec(dok.body)[1];
  // 2) „podpis na gov.pl”
  const { cert, klucz } = wczytajPare(pz.crt, pz.key);
  const podpisany = podpiszAuthTokenRequest({ challenge, nip: MY.nip, cert, klucz });
  // 3) wgranie podpisanego pliku
  w.node.wyslane.length = 0;
  const odp = await w.zadanie('post', { cookie: c, body: { akcja: 'sejf-certyfikat', zrodlo: 'podpis', xmlPodpisany: podpisany, hasloSejfu: HASLO } });
  assert.equal(odp.status, 200, odp.body.slice(0, 300));
  assert.match(odp.body, /Logujemy się nadal tokenem \(zalecane\), certyfikat jest w zapasie\./);
  assert.match(odp.body, /<b>token KSeF<\/b> – nim się logujemy<br><b>certyfikat KSeF<\/b> · klucz wygenerowany w sejfie<br>/);
  await czekajNa(() => w.node.wyslane.length > 0);
  assert.equal(w.node.wyslane[0].payload.ok, true);
  assert.ok(a.stan.wywolania.includes('POST /auth/ksef-token'), 'dalej logowanie tokenem');
  // dokument jednorazowy
  assert.match((await w.zadanie('post', { cookie: c, body: { akcja: 'sejf-certyfikat', zrodlo: 'podpis', xmlPodpisany: podpisany, hasloSejfu: HASLO } })).body, /Dokument do podpisu wygasł/);
});

test('węzeł: dane ze starszej wersji – token z ustawień do sejfu jednorazowo, jawne pliki zaszyfrowane i skasowane; rachunek w sejfie', async (t) => {
  restart();
  const a = atrapaKsef();
  a.stan.token = TOKEN;
  const userDir = katalog();
  const k = path.join(userDir, 'afya-ksef');
  // jawne pliki z wersji 1.2.1
  fs.mkdirSync(path.join(k, 'n1-xml'), { recursive: true });
  fs.writeFileSync(path.join(k, 'n1.json'), JSON.stringify({ nip: MY.nip, srodowisko: 'test', typDaty: 'Issue', firma: 'Firma Stara Sp. z o.o.', widziane: [], miesiace: {}, aktualizacja: new Date().toISOString() }));
  fs.writeFileSync(path.join(k, 'n1-zaplacone.json'), JSON.stringify({ 'KSEF-STARY-NUMER-000000000001': { czas: '2026-11-01T10:00:00.000Z' } }));
  fs.writeFileSync(path.join(k, 'n1-xml', 'KSEF-STARY-NUMER-000000000001.xml'), '<Faktura>jawna</Faktura>');
  let w = uruchom({ credentials: { token: TOKEN, hasloStrony: 'haslo-strony' }, config: { metoda: 'token' }, userDir, fetch: a.fetch });
  t.after(() => w.przywroc());
  assert.match(w.node.statusy.at(-1).text, /vault: create it on the web page/);
  const m0 = await w.node.wyslij({});
  assert.equal(m0.payload.sejf, 'brak');
  assert.equal(a.stan.wywolania.length, 0, 'token z ustawień nie jest używany – tylko sejf');

  // strona proponuje przeniesienie tokena z ustawień
  const c = ciastko(await w.zadanie('post', { body: { haslo: 'haslo-strony' } }));
  const formularz = (await w.zadanie('get', { cookie: c })).body;
  assert.match(formularz, /<input type="radio" name="metoda" value="ustawienia" checked> token z ustawień węzła/);
  assert.match(formularz, /Przeniesiemy go do sejfu jednorazowo/);
  assert.ok(!formularz.includes(TOKEN), 'token nie trafia na stronę');
  // zły rachunek → błąd, nic nie zapisane
  const zly = await w.zadanie('post', { cookie: c, body: { akcja: 'sejf-utworz', metoda: 'ustawienia', rachunek: '61 1090 1014 0000 0712 1981 2875', hasloSejfu: HASLO, hasloSejfu2: HASLO } });
  assert.equal(zly.status, 400);
  assert.match(zly.body, /Numer rachunku do przelewów jest niepoprawny/);
  assert.ok(!fs.existsSync(path.join(k, 'n1-sejf.json')));
  // przeniesienie: PL, spacje i myślniki w numerze rachunku nie przeszkadzają
  const utw = await w.zadanie('post', { cookie: c, body: { akcja: 'sejf-utworz', metoda: 'ustawienia', rachunek: 'PL61 1090-1014 0000 0712 1981 2874', hasloSejfu: HASLO, hasloSejfu2: HASLO } });
  assert.equal(utw.status, 303);
  await czekajNa(() => w.node.wyslane.length > 0);
  assert.equal(w.node.wyslane[0].payload.ok, true, 'logowanie tokenem z sejfu');
  assert.deepEqual(w.zapisaneDane, [['n1', { hasloStrony: 'haslo-strony' }]], 'token usunięty z ustawień węzła');
  assert.equal(w.node.credentials.token, undefined);
  // jawne pliki → zaszyfrowane, jawne skasowane
  assert.ok(!fs.existsSync(path.join(k, 'n1.json')) && !fs.existsSync(path.join(k, 'n1-zaplacone.json')) && !fs.existsSync(path.join(k, 'n1-xml', 'KSEF-STARY-NUMER-000000000001.xml')));
  const s = utworzSejf(path.join(k, 'n1-sejf.json'));
  assert.deepEqual(JSON.parse(s.czytajZaszyfrowany(path.join(k, 'n1-zaplacone.enc'))), { 'KSEF-STARY-NUMER-000000000001': { czas: '2026-11-01T10:00:00.000Z' } });
  assert.equal(s.czytajZaszyfrowany(path.join(k, 'n1-xml', 'KSEF-STARY-NUMER-000000000001.xml.enc')), '<Faktura>jawna</Faktura>');
  assert.equal(s.dane().rachunek, '61109010140000071219812874');
  const wszystkie = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? wszystkie(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const plik of wszystkie(k)) {
    const tresc = fs.readFileSync(plik);
    assert.ok(!tresc.includes(TOKEN) && !tresc.includes('Firma Stara') && !tresc.includes('KSEF-STARY') && !tresc.includes('61109010140000071219812874'), `jawne dane w ${plik}`);
  }
  // strona: rachunek widać tylko jako 6 ostatnich cyfr
  const zarz = (await w.zadanie('get', { cookie: c, query: { sejf: '1' } })).body;
  assert.match(zarz, /rachunek do przelewów <b>•••• 812874<\/b>/);
  assert.ok(!zarz.includes('61109010140000071219812874') && !zarz.includes('61 1090'));

  // po restarcie zamknięty sejf = nieczytelne faktury, strona ich nie pokazuje
  restart();
  w.przywroc();
  w = uruchom({ credentials: { hasloStrony: 'haslo-strony' }, userDir, fetch: a.fetch });
  assert.match(w.node.statusy.at(-1).text, /vault locked/);
  assert.match((await w.zadanie('get', { cookie: c })).body, /🔒 Sejf zamknięty/);
  assert.equal((await w.zadanie('post', { cookie: c, body: { akcja: 'zaplacono', ksef: 'KSEF-STARY-NUMER-000000000001', wartosc: '1' } })).status, 423);

  // bez hasła i tokenu strony – nie ma gdzie otworzyć sejfu
  restart();
  w.przywroc();
  const bezStrony = uruchom({ credentials: {} });
  assert.match(bezStrony.node.statusy.at(-1).text, /set a page password or token/);
  bezStrony.przywroc();
});
