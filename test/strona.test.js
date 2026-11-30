'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const F = require('../lib/faktury');
const { zarejestrujStrone, normalizujSciezke, stronaFaktur } = require('../lib/strona');
const { czytajPlatnosc } = require('../lib/platnosc');
const { fakturyTestowe, faktura, xmlFaktury, MY, PACJENT } = require('./fixtures/atrapa');

/** Atrapa serwera HTTP Node-RED (express): trasy w _router.stack. */
function serwer() {
  const stack = [];
  const dodaj = (method) => (sciezka, handle) => stack.push({ route: { path: sciezka, methods: { [method]: true }, stack: [{ handle }] } });
  return { _router: { stack }, get: dodaj('get'), post: dodaj('post') };
}

/** Wywołuje trasę jak przeglądarka; zwraca { status, naglowki, body }. */
function zadanie(app, method, sciezka, { cookie = '', body, query = {} } = {}) {
  const warstwa = app._router.stack.find((w) => w.route.path === sciezka && w.route.methods[method]);
  if (!warstwa) return Promise.resolve({ status: 404, naglowki: {}, body: '' });
  return new Promise((resolve) => {
    const res = {
      kod: 200,
      naglowki: {},
      status(k) { this.kod = k; return this; },
      set(n) { Object.assign(this.naglowki, n); return this; },
      send(b) { resolve({ status: this.kod, naglowki: this.naglowki, body: String(b) }); },
    };
    const req = { headers: { cookie }, query, body, baseUrl: '', path: sciezka, ip: '10.0.0.1', secure: false };
    warstwa.route.stack[0].handle(req, res);
  });
}

/** Stan strony jak w węźle: dziennik dwóch miesięcy. */
function stan(tryb = 'netto') {
  const { biez, poprz, lista } = fakturyTestowe();
  const n = lista.map((f) => F.normalizuj(f, f.seller.nip === MY.nip ? 'przychod' : 'koszt'));
  const dz = (m) => F.dziennik(m, n.filter((f) => f.miesiac === m && f.rodzaj === 'przychod'), n.filter((f) => f.miesiac === m && f.rodzaj === 'koszt'));
  return {
    biez,
    poprz,
    stan: { miesiace: { [poprz]: dz(poprz), [biez]: dz(biez) }, firma: MY.nazwa, nip: MY.nip, srodowisko: 'prod', tryb, typDaty: 'Issue', czas: new Date().toISOString() },
  };
}

const wezel = (id = 'n1') => ({ id, warn() {} });
const ciastko = (odp) => odp.naglowki['Set-Cookie'].split(';')[0];

test('ścieżka strony: normalizacja i walidacja', () => {
  assert.equal(normalizujSciezke('afya/ksef/'), '/afya/ksef');
  for (const zla of ['', '/', '../x', 'a b', 'a//b', 'ksef?x=1']) assert.equal(normalizujSciezke(zla), null, zla);
});

test('strona: dwie tabele z numerami KSeF, sumy, wynik, nawigacja miesięcy', () => {
  const { biez, poprz, stan: s } = stan('netto');
  const html = stronaFaktur(s, { miesiac: '' });
  assert.match(html, new RegExp(`<b>${F.nazwaMiesiaca(biez)}</b>`)); // domyślnie najnowszy miesiąc
  assert.match(html, /<h2>Przychody <span class="ile">sprzedaż · 2 faktury/);
  assert.match(html, /<h2>Koszty <span class="ile">zakupy · 1 faktura/);
  assert.ok(html.includes(`${MY.nip}-${biez.replace('-', '')}01-0100000000AA-01`));
  assert.match(html, /<th class="n">Netto<\/th><\/tr>/);
  assert.doesNotMatch(html, /<th class="n">Brutto/);
  assert.match(html, /Razem \(2\)<\/td><td class="n" data-l="Netto"><button type="button" class="kw" data-c="1234.50"[^>]*>1 234,50<\/button><\/td>/);
  // numer KSeF z przyciskiem „kopiuj”
  const nr = `${MY.nip}-${biez.replace('-', '')}01-0100000000AA-01`;
  assert.ok(html.includes(`<span class="ks" title="otrzymana w KSeF`));
  assert.ok(html.includes(`<button type="button" class="kp" data-c="${nr}" title="Kopiuj numer KSeF: ${nr}">kopiuj</button>`));
  assert.match(html, /<small>Wynik netto<\/small><div class="v">734,50 zł/);
  assert.match(html, new RegExp(`href="\\?m=${poprz}"`)); // strzałka do poprzedniego miesiąca
  assert.match(html, /<span class="x">›<\/span>/); // następnego brak
  assert.match(html, new RegExp(`NIP ${PACJENT.nip}`));

  const poprzedni = stronaFaktur(s, { miesiac: poprz });
  assert.match(poprzedni, /E\/2026\/0099/);
  assert.match(poprzedni, new RegExp(`FV/9/${poprz}`));
});

test('strona: tryb oba – netto, VAT, brutto; znaczki „nowa” i typ faktury; escapowanie', () => {
  const { biez, stan: s } = stan('oba');
  const d = s.miesiace[biez];
  d.przychody.push(
    F.normalizuj(
      faktura({ ksef: 'K-<x>', numer: 'FK/1"<script>', data: `${biez}-05`, sprzedawca: MY, nabywca: { nip: '1', nazwa: '<b>Zła & Firma</b>' }, netto: -10, brutto: -12.3, typ: 'Kor', otrzymana: new Date().toISOString() }),
      'przychod',
    ),
  );
  const html = stronaFaktur(s, {});
  assert.match(html, /<th class="n">Netto<\/th><th class="n">VAT<\/th><th class="n">Brutto<\/th>/);
  assert.match(html, /<span class="bd b-n"[^>]*>nowa<\/span>/);
  assert.match(html, /<span class="bd b-k">korygująca<\/span>/);
  assert.ok(html.includes('&lt;b&gt;Zła &amp; Firma&lt;/b&gt;'));
  assert.ok(html.includes('FK/1&quot;&lt;script&gt;'));
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /-12,30/);
});

test('odmiana: faktura / faktury / faktur', () => {
  const { ileFaktur } = require('../lib/strona');
  assert.deepEqual([0, 1, 2, 4, 5, 12, 14, 21, 22, 104, 112].map(ileFaktur), [
    '0 faktur', '1 faktura', '2 faktury', '4 faktury', '5 faktur', '12 faktur', '14 faktur', '21 faktur', '22 faktury', '104 faktury', '112 faktur',
  ]);
});

test('strona: sekcja „Do przelewu” – konto, kwota, tytuł do skopiowania; termin, zapłacone, MPP', () => {
  const { biez, stan: s } = stan('netto');
  s.separator = ',';
  const d = s.miesiace[biez];
  const [hm] = d.koszty;
  const surowa = fakturyTestowe().lista.find((f) => f.invoiceNumber === hm.numer);
  hm.platnosc = czytajPlatnosc(xmlFaktury(surowa, { termin: '2000-01-10', mpp: true }));
  const html = stronaFaktur(s, {});
  assert.match(html, /<h2 id="przelewy">Do przelewu <span class="ile">1 faktura do zapłaty · 615,00 zł<\/span>/);
  assert.match(html, /<span class="cv nr">61 1090 1014 0000 0712 1981 2874<\/span><button type="button" class="kp" data-c="61109010140000071219812874"/);
  assert.match(html, /<dt>Kwota brutto<\/dt><dd><span class="cv">615,00<\/span> zł<button type="button" class="kp" data-c="615,00"/);
  assert.match(html, /<dt>VAT \(MPP\)<\/dt><dd><span class="cv">115,00<\/span>/);
  assert.match(html, /<dt>Tytuł<\/dt><dd><span class="cv">HM\/77\/2026<\/span><button type="button" class="kp" data-c="HM\/77\/2026"/);
  assert.match(html, /<span class="st st-po">po terminie 10.01.2000<\/span>/);
  assert.match(html, /Bank &amp; Spółka S.A./);

  hm.platnosc = czytajPlatnosc(xmlFaktury(surowa, { zaplacono: true }));
  const zap = stronaFaktur({ ...s, trybPrzelewu: 'netto', separator: '.' }, {});
  assert.match(zap, /wszystko zapłacone/);
  assert.match(zap, /<article class="pz zap">/);
  assert.match(zap, /<dt>Kwota netto<\/dt><dd><span class="cv">500.00<\/span>/);

  delete hm.platnosc;
  assert.match(stronaFaktur(s, {}), /pojawi się po pobraniu faktury z KSeF/);
  hm.platnosc = { blad: 'KSeF 403: Brak uprawnień' };
  assert.match(stronaFaktur(s, {}), /nie udało się pobrać faktury: KSeF 403: Brak uprawnień/);
  assert.doesNotMatch(stronaFaktur({ ...s, przelewy: false }, {}), /Do przelewu/);
});

test('strona: brak danych i błąd ostatniego sprawdzenia', () => {
  assert.match(stronaFaktur({ miesiace: {} }, { tytul: 'Klinika' }), /pojawią się po pierwszym sprawdzeniu/);
  assert.match(stronaFaktur({ miesiace: {}, blad: 'KSeF 500' }, {}), /Nie udało się jeszcze odczytać faktur z KSeF: KSeF 500/);
  const { stan: s } = stan();
  s.blad = 'KSeF: przekroczony limit zapytań';
  s.czasBledu = new Date(Date.now() + 1000).toISOString();
  assert.match(stronaFaktur(s, {}), /<div class="warn">Ostatnie sprawdzenie .* nie udało się: KSeF: przekroczony limit zapytań/);
});

test('dostęp: bez hasła wyłączona; hasło → ciasteczko; token w linku zachowany w nawigacji', async () => {
  const RED = { httpNode: serwer() };
  const { poprz, stan: s } = stan();

  let zamknij = zarejestrujStrone(RED, wezel(), { sciezka: '/afya/ksef', stan: () => s });
  assert.equal((await zadanie(RED.httpNode, 'get', '/afya/ksef')).status, 503);
  zamknij();
  assert.equal(RED.httpNode._router.stack.length, 0);

  zamknij = zarejestrujStrone(RED, wezel(), { sciezka: '/afya/ksef', haslo: 'tajne-123', token: 'tok-ABC', stan: () => s });
  let odp = await zadanie(RED.httpNode, 'get', '/afya/ksef');
  assert.match(odp.body, /type="password"/);
  assert.doesNotMatch(odp.body, /Przychody/);
  assert.doesNotMatch(odp.body, /<script/); // formularz logowania bez skryptów
  assert.doesNotMatch(odp.naglowki['Content-Security-Policy'], /script-src/);
  assert.equal(odp.naglowki['Cache-Control'], 'no-store');
  assert.match(odp.naglowki['Content-Security-Policy'], /default-src 'none'/);

  odp = await zadanie(RED.httpNode, 'post', '/afya/ksef', { body: { haslo: 'zle' } });
  assert.equal(odp.status, 401);
  odp = await zadanie(RED.httpNode, 'post', '/afya/ksef', { body: { haslo: 'tajne-123' } });
  assert.equal(odp.status, 303);
  const cookie = ciastko(odp);
  odp = await zadanie(RED.httpNode, 'get', '/afya/ksef', { cookie, query: { m: poprz } });
  assert.equal(odp.status, 200);
  assert.match(odp.body, /E\/2026\/0099/);
  assert.match(odp.body, /Wyloguj/);

  // skrypt kopiowania tylko z nonce z nagłówka CSP
  const nonce = /script-src 'nonce-([^']+)'/.exec(odp.naglowki['Content-Security-Policy'])[1];
  assert.ok(odp.body.includes(`<script nonce="${nonce}">`));
  assert.match(odp.body, /navigator\.clipboard/);
  assert.match(odp.body, /execCommand\('copy'\)/); // zwykłe http w sieci lokalnej

  odp = await zadanie(RED.httpNode, 'get', '/afya/ksef', { query: { token: 'tok-ABC' } });
  assert.equal(odp.status, 200);
  assert.match(odp.naglowki['Content-Security-Policy'], /script-src 'nonce-/);
  assert.match(odp.body, new RegExp(`href="\\?m=${poprz}&amp;token=tok-ABC"`));
  assert.doesNotMatch(odp.body, /Wyloguj/);
  odp = await zadanie(RED.httpNode, 'get', '/afya/ksef', { query: { token: 'zly' } });
  assert.equal(odp.status, 401);

  // druga ścieżka dla innego węzła – konflikt
  assert.throws(() => zarejestrujStrone(RED, wezel('n2'), { sciezka: '/afya/ksef', haslo: 'x', stan: () => s }), /already used/);
  zamknij();
});
