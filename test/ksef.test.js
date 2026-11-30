'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { KlientKsef, BladKsef, poprawnyNip, opisBledu, SRODOWISKA } = require('../lib/ksef');
const F = require('../lib/faktury');
const { atrapaKsef, certyfikat, fakturyTestowe, MY } = require('./fixtures/atrapa');

const bezCzekania = () => Promise.resolve();
const klient = (a, o = {}) =>
  new KlientKsef({ srodowisko: 'test', nip: MY.nip, metoda: 'token', token: 'ksef-token-123', fetch: a.fetch, czekaj: bezCzekania, ...o });

test('NIP: suma kontrolna; adresy środowisk', () => {
  assert.ok(poprawnyNip('1111111111'));
  assert.ok(poprawnyNip('526-587-76-35'));
  assert.ok(!poprawnyNip('1111111112'));
  assert.ok(!poprawnyNip('123'));
  assert.equal(SRODOWISKA.prod, 'https://api.ksef.mf.gov.pl/v2');
  assert.equal(SRODOWISKA.demo, 'https://api-demo.ksef.mf.gov.pl/v2');
  assert.equal(SRODOWISKA.test, 'https://api-test.ksef.mf.gov.pl/v2');
  assert.throws(() => new KlientKsef({ nip: '1234567890', token: 'x' }), /Nieprawidłowy NIP/);
  assert.throws(() => new KlientKsef({ nip: MY.nip, token: '' }), /Wpisz token KSeF/);
  assert.throws(() => new KlientKsef({ nip: MY.nip, srodowisko: 'xx', token: 'x' }), /Nieznane środowisko/);
});

test('logowanie tokenem: challenge → RSA-OAEP(token|timestampMs) → status → redeem; potem refresh', async () => {
  const a = atrapaKsef({ statusyWToku: 2 });
  const k = klient(a);
  const token = await k.tokenDostepu();
  assert.match(token, /^acc-/);
  assert.deepEqual(a.stan.wywolania, [
    'POST /auth/challenge',
    'GET /security/public-key-certificates',
    'POST /auth/ksef-token',
    'GET /auth/rev2/' + [...a.stan.operacje.keys()][0],
    'GET /auth/rev2/' + [...a.stan.operacje.keys()][0],
    'GET /auth/rev2/' + [...a.stan.operacje.keys()][0],
    'POST /auth/token/redeem',
  ]);
  // token z pamięci, bez nowych wywołań
  assert.equal(await k.tokenDostepu(), token);
  assert.equal(a.stan.wywolania.length, 7);
  // wygasły access token → refresh (bez pełnego logowania)
  k.dostep.wazny = Date.now() - 1;
  const nowy = await k.tokenDostepu();
  assert.notEqual(nowy, token);
  assert.equal(a.stan.wywolania.at(-1), 'POST /auth/token/refresh');
  // wygasły też refresh token → pełne logowanie; klucz MF z pamięci
  k.dostep.wazny = Date.now() - 1;
  k.odswiezanie.wazny = Date.now() - 1;
  await k.tokenDostepu();
  assert.equal(a.stan.wywolania.filter((w) => w === 'GET /security/public-key-certificates').length, 1);
  assert.equal(a.stan.wywolania.filter((w) => w === 'POST /auth/challenge').length, 2);
});

test('logowanie: środowisko bez /auth/rev2 → stary GET /auth/{ref}; zły token → czytelny błąd', async () => {
  const a = atrapaKsef({ rev2: false, token: 'inny-token' });
  const k = klient(a);
  await assert.rejects(k.zaloguj(), (err) => {
    assert.ok(err instanceof BladKsef);
    assert.match(err.message, /Logowanie do KSeF nieudane \(450\).*Nieprawidłowy token/);
    return true;
  });
  assert.ok(a.stan.wywolania.some((w) => /^GET \/auth\/rev2\//.test(w)));
  assert.ok(a.stan.wywolania.some((w) => /^GET \/auth\/\d{8}-AU-/.test(w)));
  assert.equal(k.statusRev2, false);
});

for (const typ of ['rsa', 'ec']) {
  test(`logowanie certyfikatem KSeF (${typ}): podpis XAdES przyjęty`, async () => {
    const p = certyfikat({ typ, haslo: 'h4slo' });
    const a = atrapaKsef({ certPem: p.crt });
    const k = klient(a, { metoda: 'cert', cert: p.crt, klucz: p.key, hasloKlucza: 'h4slo' });
    assert.match(await k.zaloguj(), /^acc-/);
    assert.ok(a.stan.wywolania.includes('POST /auth/xades-signature'));
    assert.ok(!a.stan.wywolania.includes('GET /security/public-key-certificates'));
  });
}

test('certyfikat: błąd certyfikatu po stronie KSeF (460) i złe hasło klucza', async () => {
  const p = certyfikat({ typ: 'ec' });
  const inny = certyfikat({ typ: 'ec' });
  const a = atrapaKsef({ certPem: inny.crt });
  const k = klient(a, { metoda: 'cert', cert: p.crt, klucz: p.key });
  await assert.rejects(k.zaloguj(), /nieudane \(460\).*Inny certyfikat/);
  const z = certyfikat({ typ: 'rsa', haslo: 'dobre' });
  assert.throws(() => klient(a, { metoda: 'cert', cert: z.crt, klucz: z.key, hasloKlucza: 'zle' }), /Nieprawidłowe hasło klucza/);
});

test('faktury: Subject1 / Subject2, zakres dat z przesunięciem strefy, stronicowanie', async () => {
  const { biez, poprz, lista } = fakturyTestowe();
  const a = atrapaKsef({ faktury: lista, rozmiarStrony: 1 });
  const k = klient(a);
  const sprzedaz = await k.faktury({ podmiot: 'Subject1', typDaty: 'Issue', od: F.poczatekMiesiaca(biez) });
  assert.equal(sprzedaz.faktury.length, 2);
  assert.equal(sprzedaz.zapytan, 2); // po jednej fakturze na stronę
  assert.deepEqual(a.stan.zapytania[0], { subjectType: 'Subject1', dateRange: { dateType: 'Issue', from: F.poczatekMiesiaca(biez) } });

  const zakupyPoprz = await k.faktury({ podmiot: 'Subject2', typDaty: 'Issue', od: F.poczatekMiesiaca(poprz), do: F.poczatekMiesiaca(biez) });
  assert.deepEqual(zakupyPoprz.faktury.map((f) => f.invoiceNumber), ['E/2026/0099']);
  assert.equal(a.stan.zapytania.at(-1).dateRange.to, F.poczatekMiesiaca(biez));
});

test('faktury: 401 → ponowne logowanie raz; 429 → błąd z Retry-After', async () => {
  const a = atrapaKsef();
  const k = klient(a);
  await k.tokenDostepu();
  a.stan.wymus401 = 1;
  const { faktury } = await k.faktury({ podmiot: 'Subject1', typDaty: 'Issue', od: F.poczatekMiesiaca(F.miesiacChwili(Date.now())) });
  assert.equal(faktury.length, 2);
  assert.equal(a.stan.wywolania.filter((w) => w === 'POST /auth/challenge').length, 2);

  a.stan.wymus429 = 1;
  await assert.rejects(k.faktury({ podmiot: 'Subject2', typDaty: 'Issue', od: '2026-11-01T00:00:00+01:00' }), (err) => {
    assert.equal(err.status, 429);
    assert.equal(err.ponowZa, 120);
    assert.match(err.message, /limit zapytań – ponów za 120 s/);
    return true;
  });
});

test('opis błędu: problem+json i starszy ExceptionResponse', () => {
  assert.equal(
    opisBledu(400, { title: 'Bad Request', detail: 'x', errors: [{ code: 21405, description: 'Błąd walidacji danych wejściowych.', details: ['dateRange: max 100 dni'] }] }),
    'KSeF 400: Błąd walidacji danych wejściowych.: dateRange: max 100 dni',
  );
  assert.equal(
    opisBledu(400, { exception: { exceptionDetailList: [{ exceptionCode: 21111, exceptionDescription: 'Nieprawidłowe wyzwanie autoryzacyjne.' }] } }),
    'KSeF 400: 21111 Nieprawidłowe wyzwanie autoryzacyjne.',
  );
  assert.equal(opisBledu(403, { title: 'Forbidden', detail: 'Brak wymaganych uprawnień', reasonCode: 'missing-permissions' }), 'KSeF 403: Brak wymaganych uprawnień');
  assert.equal(opisBledu(502, '<html>Bad gateway</html>'), 'KSeF 502: <html>Bad gateway</html>');
});

test('brak połączenia: czytelny komunikat', async () => {
  const k = klient({ fetch: () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })) });
  await assert.rejects(k.zaloguj(), /Nie można połączyć się z KSeF \(api-test.ksef.mf.gov.pl\): ENOTFOUND/);
});
