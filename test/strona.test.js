'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const F = require('../lib/faktury');
const { zarejestrujStrone, normalizujSciezke, stronaFaktur, fragmentyPoOdhaczeniu } = require('../lib/strona');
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
  assert.match(html, /<h2 id="t-przychody">Przychody <span class="ile">sprzedaż · 2 faktury/);
  assert.match(html, /<h2 id="t-koszty">Koszty <span class="ile">zakupy · 1 faktura/);
  assert.ok(html.includes(`${MY.nip}-${biez.replace('-', '')}01-0100000000AA-01`));
  assert.match(html, /<th class="n">Netto<\/th><\/tr>/);
  assert.doesNotMatch(html, /<th class="n">Brutto/);
  assert.match(html, /Razem \(2\)<\/td><td class="n" data-l="Netto"><button type="button" class="kw" data-c="1234.50"[^>]*>1 234,50<\/button><\/td>/);
  // numer KSeF z przyciskiem „kopiuj”
  const nr = `${MY.nip}-${biez.replace('-', '')}01-0100000000AA-01`;
  assert.ok(html.includes(`<span class="ks" title="otrzymana w KSeF`));
  assert.ok(html.includes(`<button type="button" class="kp" data-c="${nr}" title="Kopiuj numer KSeF: ${nr}">kopiuj</button>`));
  // pieniądze: nic nie odhaczone → wszystko „czekamy” / „do wydania”, zysk obecny 0, oczekiwany 734,50
  assert.match(html, /<small>Przychody netto<\/small><div class="v">1 234,50 zł<\/div><div class="rw"><span>✓ otrzymano <small>\(0\)<\/small><\/span><b>0,00 zł<\/b><\/div><div class="rw"><span>⏳ czekamy <small>\(2\)<\/small><\/span><b>1 234,50 zł<\/b>/);
  assert.match(html, /⏳ do wydania <small>\(1\)<\/small><\/span><b>500,00 zł<\/b>/);
  assert.match(html, /obecny <small>\(otrzymane − zapłacone faktury\)<\/small><\/span><b>0,00 zł<\/b>/);
  assert.match(html, /oczekiwany <small>\(przychody − koszty\)<\/small><\/span><b>734,50 zł<\/b>/);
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
  // + niezapłacony koszt z poprzedniego miesiąca (369,00) – przechodzi do „Do przelewu”
  assert.match(html, /<div id="przelewy"><p class="prz-ile">Do przelewu: <span class="ile">2 faktury do zapłaty · 984,00 zł<\/span>/);
  // koszty: domyślnie kafelki (bez tabeli kosztów), przełącznik na listę
  assert.match(html, /<h2 id="t-koszty">Koszty <span class="ile">zakupy · 1 faktura<\/span><span class="wid"[^>]*><b aria-current="true">▦ Kafelki<\/b><a href="\?w=lista#t-koszty">☰ Lista<\/a><\/span>/);
  assert.doesNotMatch(html.slice(html.indexOf('id="t-koszty"')), /<table>/);
  const lista = stronaFaktur(s, { widok: 'lista' });
  assert.match(lista.slice(lista.indexOf('id="t-koszty"')), /<table>/);
  assert.doesNotMatch(lista, /id="przelewy"/);
  assert.match(html, /<dt>Konto<\/dt><dd><span class="mono">61 1090 1014 0000 0712 1981 2874<\/span><button type="button" class="kp" data-c="61109010140000071219812874"/);
  assert.match(html, /<dt>Kwota brutto<\/dt><dd><span class="duza cv">615,00<\/span><span class="wal">zł<\/span><button type="button" class="kp" data-c="615,00"/);
  assert.match(html, /<dt>VAT \(MPP\)<\/dt><dd><span class="cv tyt">115,00<\/span>/);
  assert.match(html, /<dt>Tytuł<\/dt><dd><span class="tyt">HM\/77\/2026<\/span><button type="button" class="kp" data-c="HM\/77\/2026"/);
  // numer KSeF w karcie – osobno i razem z tytułem
  assert.ok(html.includes(`<dt>Nr KSeF</dt><dd><span class="mono">${hm.ksef}</span><button type="button" class="kp" data-c="${hm.ksef}" title="Kopiuj numer KSeF: ${hm.ksef}">kopiuj</button></dd>`));
  assert.ok(html.includes(`data-c="HM/77/2026 KSeF ${hm.ksef}"`));
  // kolejność: wystawiona, DUŻY termin, znaczek PO TERMINIE, potem kwota, tytuł, nr KSeF, konto
  assert.match(html, /<div class="pz-t po"><div><small>Wystawiona<\/small><span class="wyst">\d{4}-\d{2}-\d{2}<\/span><\/div>\s*<div><small>Termin płatności<\/small><span class="term">2000-01-10<\/span><\/div><span class="beacon bc-po">po terminie · \d+ dni<\/span><\/div>/);
  const karta = html.slice(html.indexOf(`id="p-${hm.ksef}"`));
  const kolejnosc = ['Wystawiona', 'Termin płatności', 'Kwota brutto', 'Tytuł', 'Nr KSeF', 'Konto'].map((t) => karta.indexOf(t));
  assert.deepEqual([...kolejnosc].sort((a, b) => a - b), kolejnosc);
  assert.match(html, /Bank &amp; Spółka S.A./);

  hm.platnosc = czytajPlatnosc(xmlFaktury(surowa, { zaplacono: true }));
  const zap = stronaFaktur({ ...s, trybPrzelewu: 'netto', separator: '.' }, {});
  assert.match(zap, /Do przelewu: <span class="ile">1 faktura do zapłaty · 300.00 zł/); // tylko zaległy z poprzedniego miesiąca
  assert.match(zap, /<article class="pz zap"/);
  assert.match(zap, /<dt>Kwota netto<\/dt><dd><span class="duza cv">500.00<\/span>/);

  delete hm.platnosc;
  assert.match(stronaFaktur(s, {}), /pojawi się po pobraniu faktury z KSeF/);
  hm.platnosc = { blad: 'KSeF 403: Brak uprawnień' };
  assert.match(stronaFaktur(s, {}), /nie udało się pobrać faktury: KSeF 403: Brak uprawnień/);
  const bezPrzelewow = stronaFaktur({ ...s, przelewy: false }, {});
  assert.doesNotMatch(bezPrzelewow, /Do przelewu|class="wid"|id="pp"/); // bez danych do przelewu – tylko lista
  assert.match(bezPrzelewow.slice(bezPrzelewow.indexOf('id="t-koszty"')), /<table>/);
});

test('strona: brak danych i błąd ostatniego sprawdzenia', () => {
  assert.match(stronaFaktur({ miesiace: {} }, { tytul: 'Klinika' }), /pojawią się po pierwszym sprawdzeniu/);
  assert.match(stronaFaktur({ miesiace: {}, blad: 'KSeF 500' }, {}), /Nie udało się jeszcze odczytać faktur z KSeF: KSeF 500/);
  const { stan: s } = stan();
  s.blad = 'KSeF: przekroczony limit zapytań';
  s.czasBledu = new Date(Date.now() + 1000).toISOString();
  assert.match(stronaFaktur(s, {}), /<div class="spr bl"><b>Sprawdzono: \d{4}-\d{2}-\d{2} [\d:]+<\/b><span class="st2">✗ sprawdzenie nieudane<\/span><span>KSeF: przekroczony limit zapytań<\/span><span class="sub">ostatnie udane: /);
  s.blad = 'Logowanie do KSeF nieudane (450): Nieprawidłowy token';
  assert.match(stronaFaktur(s, {}), /✗ logowanie do KSeF nieudane/);
  // udane sprawdzenie: duży zielony pasek z datą i sposobem logowania
  s.blad = null;
  s.metoda = 'cert';
  assert.match(stronaFaktur(s, {}), /<div class="spr ok"><b>Sprawdzono: \d{4}-\d{2}-\d{2} \d{2}:\d{2}<\/b><span class="st2">✓ zalogowano do KSeF certyfikatem KSeF<\/span><\/div>/);
  // 4 godziny bez sprawdzenia – ostrzeżenie, że coś nie działa
  s.czas = new Date(Date.now() - 4 * 3600 * 1000).toISOString();
  assert.match(stronaFaktur(s, {}), /<div class="spr st">.*⚠ 4 godz\. bez sprawdzenia/);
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

test('strona: termin płatności, sortowanie, konto w tabeli kosztów, linki PDF / XML, ostrzeżenie o innej kwocie', () => {
  const { biez, stan: s } = stan('netto');
  const d = s.miesiace[biez];
  const surowe = fakturyTestowe().lista;
  const [hm] = d.koszty;
  hm.platnosc = czytajPlatnosc(xmlFaktury(surowe.find((f) => f.invoiceNumber === hm.numer), { termin: `${biez}-20`, opis: 'Do zapłaty 600,00 zł' }));
  d.przychody[0].platnosc = czytajPlatnosc(xmlFaktury(surowe.find((f) => f.invoiceNumber === d.przychody[0].numer), { termin: `${biez}-28` }));
  d.przychody[1].platnosc = czytajPlatnosc(xmlFaktury(surowe.find((f) => f.invoiceNumber === d.przychody[1].numer), { termin: `${biez}-10` }));

  const html = stronaFaktur(s, { token: 'T' }) + stronaFaktur(s, { token: 'T', widok: 'lista' }); // karty + lista
  // nagłówki „Data wyst.” / „Termin” sortują (z kotwicą tabeli), aktywny ze strzałką
  assert.match(html, /<th><a class="so on" href="\?token=T#t-przychody" title="Sortuj: data wystawienia">Data wyst\. ▾<\/a><\/th><th><a class="so" href="\?s=termin&amp;token=T#t-przychody" title="Sortuj: termin płatności">Termin<\/a><\/th>/);
  assert.match(html, /<div class="sort">Sortuj: <b>data wystawienia<\/b><a href="\?m=\d{4}-\d{2}&amp;s=termin&amp;token=T">termin płatności<\/a>/);
  // tabela kosztów: konto pod sprzedawcą z „kopiuj”
  assert.match(html, /<span class="konto"><span class="cv nr">61 1090 1014 0000 0712 1981 2874<\/span><button type="button" class="kp" data-c="61109010140000071219812874"/);
  // linki do faktury z tokenem
  assert.ok(html.includes(`href="?pdf=${hm.ksef}&amp;token=T"`));
  assert.ok(html.includes(`href="?xml=${hm.ksef}&amp;token=T"`));
  // inna kwota w opisie: znaczek w tabeli i alarm w karcie przelewu, uwaga z podświetleniem
  assert.match(html, /<span class="bd b-x"[^>]*>⚠ w opisie 600,00<\/span>/);
  assert.match(html, /<div class="alarm">⚠ W opisie faktury jest inna kwota: <b>600,00 zł<\/b>/);
  assert.match(html, /<dt>Uwagi<\/dt><dd class="uwagi"><div><b>Uwagi:<\/b> Do zapłaty <mark>600,00<\/mark> zł<\/div><\/dd>/);
  assert.doesNotMatch(html, /Kapitał zakładowy/); // stopka bez kwoty płatności nie trafia do uwag

  // sortowanie: wg daty wystawienia FV/1 (01) przed FV/2 (02); wg terminu FV/2 (termin 10) przed FV/1 (28)
  const kolejnosc = (h) => [...h.slice(h.indexOf('id="t-przychody"'), h.indexOf('id="t-koszty"')).matchAll(/<td data-l="Faktura">(FV\/\d)/g)].map((m) => m[1]);
  assert.deepEqual(kolejnosc(html), ['FV/1', 'FV/2']);
  assert.deepEqual(kolejnosc(stronaFaktur(s, { sort: 'termin' })), ['FV/2', 'FV/1']);
});

test('strona: odhaczenie „zapłacona” – kółko w tabeli, przycisk w karcie, zapłacona wg faktury na stałe', () => {
  const { biez, stan: s } = stan('netto');
  const [hm] = s.miesiace[biez].koszty;
  let html = (stronaFaktur(s, {}) + stronaFaktur(s, { widok: 'lista' }));
  assert.ok(html.includes(`<input type="hidden" name="ksef" value="${hm.ksef}"><input type="hidden" name="wartosc" value="1"><button type="submit" class="zb"`));
  assert.match(html, /<button type="submit" class="pzb"[^>]*><span class="ik"><\/span>Oznacz jako zapłaconą<\/button>/);
  assert.match(html, /<button type="submit" class="zb"[^>]*><span class="ik"><\/span><span class="zb-t">Oznacz jako zapłaconą<\/span><\/button>/);
  assert.doesNotMatch(html, /[☐☑]/);
  s.zaplacone = { [hm.ksef]: { czas: new Date().toISOString() } };
  html = (stronaFaktur(s, {}) + stronaFaktur(s, { widok: 'lista' }));
  assert.ok(html.includes(`<tr id="k-${hm.ksef}" class="zap">`));
  assert.ok(html.includes(`name="wartosc" value="0"><button type="submit" class="zb on"`));
  assert.match(html, /<button type="submit" class="pzb on"[^>]*><span class="ik"><\/span>Odznacz jako zapłaconą<\/button>/);
  assert.match(html, /<button type="submit" class="zb on"[^>]*><span class="ik"><\/span><span class="zb-t">zapłacona · odznacz<\/span><\/button>/);
  assert.match(html, /<span class="beacon bc-zap">✓ zapłacona<\/span>/);
  assert.match(html, /Do przelewu: <span class="ile">1 faktura do zapłaty · 369,00 zł/); // zostaje zaległy z poprzedniego miesiąca
  // zapłacone: karty zwinięte pod przyciskiem, w tabeli – pod paskiem „Zapłacone”
  assert.match(html, /<details class="kreska-d"><summary class="kreska"><span class="kb"><span class="zw-p">▸<\/span><span class="pk-p">Pokaż zapłacone<\/span><span class="pk-u">Ukryj zapłacone<\/span><small>· 1 faktura · 615,00 zł<\/small>/);
  assert.match(html, /<tr class="zw-t"><td colspan="8"><input type="checkbox" class="zw-c" id="zw-koszty"><label for="zw-koszty"><span class="zw-p">▸<\/span>Zapłacone · 1 faktura · 500,00 zł/);
  assert.ok(html.indexOf(`<tbody class="zw"><tr id="k-${hm.ksef}" class="zap">`) > 0);
  // zapłacona według XML – bez przycisku
  s.zaplacone = {};
  hm.platnosc = { zaplacono: true, dataZaplaty: '2026-11-03', konta: [], kontaFaktora: [], uwagi: [] };
  html = (stronaFaktur(s, {}) + stronaFaktur(s, { widok: 'lista' }));
  assert.match(html, /<span class="zb on" title="zapłacona – według faktury \(2026-11-03\)"><span class="ik"><\/span><span class="zb-t">zapłacona wg faktury<\/span><\/span>/);
});

test('trasy: PDF (podgląd) i XML z cache węzła, odhaczanie POST – sesja, token, inne pochodzenie', async () => {
  const RED = { httpNode: serwer() };
  const { biez, stan: s } = stan();
  const [hm] = s.miesiace[biez].koszty;
  const surowa = fakturyTestowe().lista.find((f) => f.invoiceNumber === hm.numer);
  const pobrane = [];
  const oznaczone = [];
  const zamknij = zarejestrujStrone(RED, wezel(), {
    sciezka: '/afya/ksef',
    haslo: 'tajne-123',
    token: 'tok-ABC',
    stan: () => s,
    xml: async (k) => {
      pobrane.push(k);
      return { xml: xmlFaktury(surowa, { opis: 'Do zapłaty 600,00 zł' }) };
    },
    oznacz: (k, v) => {
      oznaczone.push([k, v]);
      s.zaplacone = v ? { [k]: { czas: new Date().toISOString() } } : {};
    },
  });

  // bez logowania – nic
  assert.match((await zadanie(RED.httpNode, 'get', '/afya/ksef', { query: { pdf: hm.ksef } })).body, /type="password"/);
  assert.deepEqual(pobrane, []);

  // XML z tokenem
  let odp = await zadanie(RED.httpNode, 'get', '/afya/ksef', { query: { xml: hm.ksef, token: 'tok-ABC' } });
  assert.equal(odp.status, 200);
  assert.equal(odp.naglowki['Content-Type'], 'application/xml; charset=utf-8');
  assert.match(odp.naglowki['Content-Disposition'], /^inline; filename="HM_77_2026_/);
  assert.match(odp.body, /^<\?xml/);
  odp = await zadanie(RED.httpNode, 'get', '/afya/ksef', { query: { xml: hm.ksef, pobierz: '1', token: 'tok-ABC' } });
  assert.match(odp.naglowki['Content-Disposition'], /^attachment;/);

  // PDF / podgląd: czytelna faktura, przycisk druku ze skryptem z nonce, ostrzeżenie
  odp = await zadanie(RED.httpNode, 'get', '/afya/ksef', { query: { pdf: hm.ksef, token: 'tok-ABC' } });
  assert.equal(odp.status, 200);
  assert.match(odp.body, /<title>Faktura HM\/77\/2026 – Hurtownia Medyczna Sp\. z o\.o\.<\/title>/);
  assert.match(odp.body, /<button type="button" id="druk">Zapisz PDF \/ drukuj<\/button>/);
  assert.match(odp.body, /<div class="alarm">⚠ W opisie faktury jest inna kwota niż na fakturze: <b>600,00<\/b>/);
  const nonce = /script-src 'nonce-([^']+)'/.exec(odp.naglowki['Content-Security-Policy'])[1];
  assert.ok(odp.body.includes(`<script nonce="${nonce}">`));
  assert.ok(odp.body.includes(`href="?m=${biez}&amp;token=tok-ABC#k-${hm.ksef}"`)); // powrót do faktur

  // nieznany numer
  odp = await zadanie(RED.httpNode, 'get', '/afya/ksef', { query: { xml: 'X'.repeat(30), token: 'tok-ABC' } });
  assert.equal(odp.status, 404);

  // odhaczenie z linku z tokenem → przekierowanie z powrotem (token zachowany)
  const zapytanie = { token: 'tok-ABC', m: biez };
  odp = await zadanie(RED.httpNode, 'post', '/afya/ksef', { query: zapytanie, body: { akcja: 'zaplacono', ksef: hm.ksef, wartosc: '1' } });
  assert.equal(odp.status, 303);
  assert.equal(odp.naglowki.Location, `/afya/ksef?m=${biez}&token=tok-ABC#k-${hm.ksef}`);
  assert.deepEqual(oznaczone, [[hm.ksef, true]]);

  // sesja (hasło) – cofnięcie
  odp = await zadanie(RED.httpNode, 'post', '/afya/ksef', { body: { haslo: 'tajne-123' } });
  const cookie = ciastko(odp);
  odp = await zadanie(RED.httpNode, 'post', '/afya/ksef', { cookie, body: { akcja: 'zaplacono', ksef: hm.ksef, wartosc: '0' } });
  assert.equal(odp.status, 303);
  assert.deepEqual(oznaczone.at(-1), [hm.ksef, false]);

  // bez dostępu, zły token, obca strona, nieznana faktura
  assert.equal((await zadanie(RED.httpNode, 'post', '/afya/ksef', { body: { akcja: 'zaplacono', ksef: hm.ksef, wartosc: '1' } })).status, 403);
  assert.equal((await zadanie(RED.httpNode, 'post', '/afya/ksef', { query: { token: 'zly' }, body: { akcja: 'zaplacono', ksef: hm.ksef, wartosc: '1' } })).status, 403);
  const obca = await new Promise((resolve) => {
    const warstwa = RED.httpNode._router.stack.find((w) => w.route.methods.post);
    const res = { kod: 200, status(k) { this.kod = k; return this; }, set() { return this; }, send() { resolve(this.kod); } };
    warstwa.route.stack[0].handle({ headers: { cookie, origin: 'https://zla.example', host: 'node-red:1880' }, query: {}, body: { akcja: 'zaplacono', ksef: hm.ksef, wartosc: '1' }, baseUrl: '', path: '/afya/ksef', ip: '1.2.3.4' }, res);
  });
  assert.equal(obca, 403);
  assert.equal((await zadanie(RED.httpNode, 'post', '/afya/ksef', { cookie, body: { akcja: 'zaplacono', ksef: 'Z'.repeat(30), wartosc: '1' } })).status, 404);
  assert.equal(oznaczone.length, 2);
  zamknij();
});

test('znaczek terminu: po terminie / dziś / jutro / za N dni / bez terminu / zapłacona', () => {
  const { znaczekTerminu } = require('../lib/strona');
  const f = (t) => ({ rodzaj: 'koszt', platnosc: t ? { termin: t } : null });
  const nie = { zaplacona: false };
  assert.deepEqual(znaczekTerminu(f('2026-11-27'), nie, '2026-11-30'), { klasa: 'bc-po', tekst: 'po terminie · 3 dni', tlo: ' po' });
  assert.deepEqual(znaczekTerminu(f('2026-11-29'), nie, '2026-11-30').tekst, 'po terminie · 1 dzień');
  assert.deepEqual(znaczekTerminu(f('2026-11-30'), nie, '2026-11-30').tekst, 'zapłać dziś');
  assert.deepEqual(znaczekTerminu(f('2026-12-01'), nie, '2026-11-30').tekst, 'jutro');
  assert.deepEqual(znaczekTerminu(f('2026-12-03'), nie, '2026-11-30').klasa, 'bc-wkrotce');
  assert.deepEqual(znaczekTerminu(f('2026-12-14'), nie, '2026-11-30'), { klasa: 'bc-ok', tekst: 'za 14 dni', tlo: '' });
  assert.deepEqual(znaczekTerminu(f(''), nie, '2026-11-30').tekst, 'bez terminu');
  assert.deepEqual(znaczekTerminu(f('2026-11-01'), { zaplacona: true }, '2026-11-30').tekst, '✓ zapłacona');
  assert.deepEqual(znaczekTerminu({ ...f('2026-11-01'), rodzaj: 'przychod' }, { zaplacona: true }, '2026-11-30').tekst, '✓ otrzymana');
  // plan przelewu
  assert.deepEqual(znaczekTerminu(f('2026-12-10'), { zaplacona: false, plan: '2026-12-05' }, '2026-11-30'), { klasa: 'bc-plan', tekst: '🗓 przelew 2026-12-05', tlo: ' plan' });
  assert.deepEqual(znaczekTerminu(f('2026-11-30'), { zaplacona: false, plan: '2026-11-30' }, '2026-11-30').tekst, '🗓 przelew dziś');
  assert.deepEqual(znaczekTerminu(f('2026-12-01'), { zaplacona: false, plan: '2026-12-03' }, '2026-11-30'), { klasa: 'bc-plan bc-plan-po', tekst: '🗓 przelew 2026-12-03 · po terminie', tlo: ' plan' });
  assert.deepEqual(znaczekTerminu(f('2026-12-01'), { zaplacona: true, zrodlo: 'plan', plan: '2026-11-28' }, '2026-11-30').tekst, '✓ zapłacona · przelew 2026-11-28');
});

test('plan przelewu ze strony: formularz „Zaplanuj”, niebieska ramka do dnia przelewu, potem zielona z tickiem; „Usuń plan”', async () => {
  const RED = { httpNode: serwer() };
  const { biez, stan: s } = stan('netto');
  const [hm] = s.miesiace[biez].koszty;
  const wywolania = [];
  const zamknij = zarejestrujStrone(RED, wezel(), {
    sciezka: '/afya/ksef',
    token: 'tok',
    stan: () => s,
    oznacz: (k, v, plan) => {
      wywolania.push([k, v, plan]);
      if (plan === undefined) s.zaplacone = v ? { [k]: { czas: new Date().toISOString() } } : {};
      else if (plan === '') s.zaplacone = {};
      else if (!/^\d{4}-\d{2}-\d{2}$/.test(plan)) throw new Error('nieprawidłowa data przelewu');
      else s.zaplacone = { [k]: { plan, czas: new Date().toISOString() } };
    },
  });
  const karta = (html) => (new RegExp(`<article class="pz[^"]*" id="p-${hm.ksef}">[\\s\\S]*?</article>`).exec(html) || [''])[0];
  const strona = async () => (await zadanie(RED.httpNode, 'get', '/afya/ksef', { query: { token: 'tok', m: biez } })).body;

  let k = karta(await strona());
  assert.match(k, /^<article class="pz" /);
  assert.match(k, /<form method="post" action="[^"]*" class="zpl"><span class="pl-i">🗓 Zaplanuj przelew na<\/span>[\s\S]*name="akcja" value="zaplanuj"[\s\S]*type="date" name="data"/);

  // plan na jutro (wg Warszawy) – jeszcze niezapłacona, niebieska ramka i znaczek z datą
  const jutro = new Date(Date.parse(`${F.dzisWarszawa()}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  let odp = await zadanie(RED.httpNode, 'post', '/afya/ksef', { query: { token: 'tok', m: biez }, body: { akcja: 'zaplanuj', ksef: hm.ksef, data: jutro } });
  assert.equal(odp.status, 303);
  assert.deepEqual(wywolania.at(-1), [hm.ksef, false, jutro]);
  k = karta(await strona());
  assert.match(k, /^<article class="pz zapl" /);
  assert.ok(k.includes(`🗓 przelew ${jutro}`));
  assert.match(k, /Przelew zaplanowany na <b>\d{4}-\d{2}-\d{2}<\/b>[\s\S]*>Zmień<\/button><button type="submit" name="data" value="" formnovalidate class="pl-x"/);

  // dzień przelewu minął → zapłacona: zielona ramka, tick, bez formularza planu
  s.zaplacone = { [hm.ksef]: { plan: '2026-01-02', czas: 'x' } };
  k = karta(await strona());
  assert.match(k, /^<article class="pz zap" /);
  assert.match(k, /✓ zapłacona · przelew 2026-01-02/);
  assert.doesNotMatch(k, /class="zpl/);

  // usuń plan; zła data → błąd bez zmian
  s.zaplacone = { [hm.ksef]: { plan: jutro, czas: 'x' } };
  odp = await zadanie(RED.httpNode, 'post', '/afya/ksef', { query: { token: 'tok' }, body: { akcja: 'zaplanuj', ksef: hm.ksef, data: '' } });
  assert.equal(odp.status, 303);
  assert.deepEqual(s.zaplacone, {});
  odp = await zadanie(RED.httpNode, 'post', '/afya/ksef', { query: { token: 'tok' }, body: { akcja: 'zaplanuj', ksef: hm.ksef, data: 'jutro' } });
  assert.equal(odp.status, 400);
  assert.match(odp.body, /nieprawidłowa data przelewu/);
  // bez dostępu – nic
  assert.equal((await zadanie(RED.httpNode, 'post', '/afya/ksef', { body: { akcja: 'zaplanuj', ksef: hm.ksef, data: jutro } })).status, 403);
  zamknij();
});

test('odhaczenie bez przeładowania: POST z Accept: application/json → fragmenty do podmiany (wiersz, karta, kafle, suma)', async () => {
  const RED = { httpNode: serwer() };
  const { biez, stan: s } = stan('netto');
  const [hm] = s.miesiace[biez].koszty;
  const zamknij = zarejestrujStrone(RED, wezel(), {
    sciezka: '/afya/ksef',
    token: 'tok',
    stan: () => s,
    oznacz: (k, v) => (s.zaplacone = v ? { [k]: { czas: new Date().toISOString() } } : {}),
  });
  const odp = await new Promise((resolve) => {
    const warstwa = RED.httpNode._router.stack.find((w) => w.route.methods.post);
    const res = { kod: 200, naglowki: {}, status(k) { this.kod = k; return this; }, set(n) { Object.assign(this.naglowki, n); return this; }, send(b) { resolve({ status: this.kod, naglowki: this.naglowki, body: String(b) }); } };
    warstwa.route.stack[0].handle({ headers: { accept: 'application/json', host: 'nr:1880', origin: 'http://nr:1880' }, query: { token: 'tok', m: biez }, body: { akcja: 'zaplacono', ksef: hm.ksef, wartosc: '1' }, baseUrl: '', path: '/afya/ksef', ip: '10.0.0.2' }, res);
  });
  assert.equal(odp.status, 200);
  assert.match(odp.naglowki['Content-Type'], /application\/json/);
  const j = JSON.parse(odp.body);
  assert.equal(j.ok, true);
  assert.equal(j.ksef, hm.ksef);
  assert.equal(j.zaplacona, true);
  assert.ok(j.wiersz.startsWith(`<tr id="k-${hm.ksef}" class="zap">`));
  assert.match(j.wiersz, /<button type="submit" class="zb on"/);
  assert.ok(j.karta.startsWith(`<article class="pz zap" id="p-${hm.ksef}">`));
  assert.match(j.kafle, /✓ wydano <small>\(1\)<\/small><\/span><b>500,00 zł/);
  assert.equal(j.przelewyIle, '1 faktura do zapłaty · 369,00 zł'); // zaległy koszt z poprzedniego miesiąca
  assert.equal(j.zalegleId, '');
  // formularze we fragmentach wysyłają dalej na ten sam adres (z tokenem i miesiącem)
  assert.ok(j.karta.includes(`action="?m=${biez}&amp;token=tok"`));
  zamknij();
});

test('strona: skrypt odhaczania (fetch + podmiana w miejscu) i CSP pozwalająca na fetch tylko do siebie', async () => {
  const RED = { httpNode: serwer() };
  const { stan: s } = stan();
  const zamknij = zarejestrujStrone(RED, wezel(), { sciezka: '/afya/ksef', token: 'tok', stan: () => s });
  const odp = await zadanie(RED.httpNode, 'get', '/afya/ksef', { query: { token: 'tok' } });
  assert.match(odp.naglowki['Content-Security-Policy'], /script-src 'nonce-[^']+'; connect-src 'self';/);
  assert.match(odp.body, /addEventListener\('submit'/);
  assert.match(odp.body, /'Accept':'application\/json'/);
  assert.match(odp.body, /replaceWith/);
  assert.match(odp.body, /\.catch\(function\(\)\{f\.submit\(\)\}\)/); // bez JS / przy błędzie – zwykły formularz
  zamknij();
});

test('stopka: logo i link dobry.doctor, ORCID – na stronie faktur, logowania i komunikatach', () => {
  const { stopka, stronaLogowania } = require('../lib/strona');
  const st = stopka();
  assert.match(st, /<footer class="ddf"><a href="https:\/\/dobry\.doctor\/" target="_blank" rel="noopener"[^>]*><svg class="ddl"/);
  assert.match(st, /href="https:\/\/orcid\.org\/0000-0002-8430-9763"/);
  assert.match(st, /Marcin Chuć · 0000-0002-8430-9763/);
  assert.doesNotMatch(st, /<script|<metadata|c2pa|<\?xml|id="leaf"/);
  assert.match(st, /id="dd-leaf"/);
  assert.match(st, /class="c1"/); // kolory z klas – ciemny motyw
  assert.ok(st.length < 9000, `stopka ${st.length} B`);
  const { stan: s } = stan();
  for (const html of [stronaFaktur(s, {}), stronaLogowania({ tytul: 'KSeF' }), stronaFaktur({ miesiace: {} }, {})]) {
    assert.ok(html.includes(st));
    assert.ok(html.indexOf(st) > html.lastIndexOf('</div>'));
  }
});

test('strona: nieotrzymane przychody z poprzednich miesięcy na samej górze, do odhaczenia; znikają po odhaczeniu', () => {
  const { biez, poprz, stan: s } = stan('brutto');
  const stary = s.miesiace[poprz].przychody[0];
  let html = stronaFaktur(s, {});
  const gora = html.indexOf('<section class="zal" id="zalegle">');
  // kolejność: firma → miesiąc i kafle (zysk) → zaległe → tabele → karty przelewów
  assert.ok(html.indexOf('<div class="mies">') < html.indexOf('<div class="kafle">') && html.indexOf('<div class="kafle">') < gora, 'miesiąc i kafle nad sekcją');
  assert.ok(gora > 0 && gora < html.indexOf('<h2 id="t-przychody">'), 'sekcja nad tabelami');
  assert.match(html, /⏳ Nieotrzymane z poprzednich miesięcy <span class="ile">1 faktura · 2 160,00 zł brutto<\/span>/);
  assert.ok(html.slice(gora).includes(`<tr id="k-${stary.ksef}">`));
  // w poprzednim miesiącu – bez sekcji (nic wcześniejszego)
  assert.doesNotMatch(stronaFaktur(s, { miesiac: poprz }), /id="zalegle"/);
  // po odhaczeniu „otrzymana” – nagłówek do podmiany w miejscu, kafle bieżącego miesiąca (nie poprzedniego)
  s.zaplacone = { [stary.ksef]: { czas: new Date().toISOString() } };
  const fr = fragmentyPoOdhaczeniu(s, stary, {});
  assert.equal(fr.zalegleIle, 'wszystko otrzymane ✓');
  assert.equal(fr.kafle, fragmentyPoOdhaczeniu(s, s.miesiace[biez].przychody[0], {}).kafle);
  assert.equal(fr.przelewyIle, '');
  html = stronaFaktur(s, {});
  assert.doesNotMatch(html, /id="zalegle"/);
  // otrzymane w tabeli miesiąca – zwinięte pod paskiem „Otrzymane”
  s.zaplacone = { [s.miesiace[biez].przychody[0].ksef]: { czas: new Date().toISOString() } };
  html = stronaFaktur(s, {});
  assert.match(html, /<label for="zw-przychody"><span class="zw-p">▸<\/span>Otrzymane · 1 faktura · 1 080,00 zł<span class="zw-h">pokaż<\/span><\/label>/);
  assert.match(html, /<th title="otrzymana"><label for="zw-przychody" class="so"/);
});

test('strona: niezapłacone koszty z poprzednich miesięcy przechodzą na bieżący – na górę i do „Do przelewu”', () => {
  const { biez, poprz, stan: s } = stan('brutto');
  const stary = s.miesiace[poprz].koszty[0];
  let html = stronaFaktur(s, {});
  const gora = html.indexOf('<section class="zal zal-k" id="zalegle-k">');
  // kolejność: firma → miesiąc i kafle (zysk) → zaległe → tabele → karty przelewów
  assert.ok(html.indexOf('<div class="mies">') < html.indexOf('<div class="kafle">') && html.indexOf('<div class="kafle">') < gora, 'miesiąc i kafle nad sekcją');
  assert.ok(gora > 0 && gora < html.indexOf('<h2 id="t-przychody">'), 'sekcja nad tabelami');
  assert.match(html, /⏳ Niezapłacone z poprzednich miesięcy <span class="ile">1 faktura · 369,00 zł brutto<\/span>/);
  assert.ok(html.slice(gora).includes(`<tr id="k-${stary.ksef}">`));
  // karta w „Do przelewu” ze znaczkiem miesiąca, przed kartą bieżącego miesiąca
  const prz = html.slice(html.indexOf('<div id="przelewy">'));
  assert.match(prz, /Do przelewu: <span class="ile">2 faktury do zapłaty · 984,00 zł/);
  assert.ok(prz.includes(`<article class="pz" id="p-${stary.ksef}">`));
  assert.ok(prz.indexOf(`id="p-${stary.ksef}"`) < prz.indexOf(`id="p-${s.miesiace[biez].koszty[0].ksef}"`));
  const DOP = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia'];
  assert.match(prz, new RegExp(`<span class="bd b-r pz-m"[^>]*>z ${DOP[Number(poprz.slice(5)) - 1]} ${poprz.slice(0, 4)}</span>`));
  // kafle bieżącego miesiąca: osobny wiersz zaległych (nie zmienia sum miesiąca ani zysku)
  assert.match(html, /<div class="rw zl"><span>↩ do zapłaty z poprzednich miesięcy <small>\(1\)<\/small><\/span><b>369,00 zł<\/b><\/div>/);
  assert.match(html, /<div class="rw zl"><span>↩ czekamy z poprzednich miesięcy <small>\(1\)<\/small><\/span><b>2 160,00 zł<\/b><\/div>/);
  // w swoim miesiącu – bez sekcji zaległych i bez znaczka
  const wPoprz = stronaFaktur(s, { miesiac: poprz });
  assert.doesNotMatch(wPoprz, /id="zalegle-k"|class="bd b-r pz-m"/);
  // odhaczenie zaległego kosztu: nagłówki do podmiany w miejscu
  s.zaplacone = { [stary.ksef]: { czas: new Date().toISOString() } };
  const fr = fragmentyPoOdhaczeniu(s, stary, {});
  assert.equal(fr.zalegleId, 'zalegle-k');
  assert.equal(fr.zalegleIle, 'wszystko zapłacone ✓');
  assert.equal(fr.przelewyIle, '1 faktura do zapłaty · 615,00 zł');
  assert.doesNotMatch(fr.kafle, /do zapłaty z poprzednich/);
  assert.ok(fr.karta.startsWith(`<article class="pz zap" id="p-${stary.ksef}">`));
  assert.match(fr.karta, /class="bd b-r pz-m"/);
  html = stronaFaktur(s, {});
  assert.doesNotMatch(html, /id="zalegle-k"/);
  assert.ok(!html.slice(html.indexOf('<div id="przelewy">')).includes(`id="p-${stary.ksef}"`));
  // korekta na minus i nadpłata – nie przechodzą
  s.zaplacone = {};
  stary.brutto = -369;
  assert.doesNotMatch(stronaFaktur(s, {}), /id="zalegle-k"/);
});
