'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const x = require('../lib/xades');
const { certyfikat, weryfikujXades } = require('./fixtures/atrapa');

const CH = '20250604-CR-461EA5B000-537A6BA15D-D7';

for (const typ of ['rsa', 'ec']) {
  test(`XAdES (${typ}): podpis przechodzi weryfikację, dokument zgodny ze schematem KSeF`, () => {
    const p = certyfikat({ typ, haslo: 'Tajne-1!' });
    const { cert, klucz } = x.wczytajPare(p.crt, p.key, 'Tajne-1!');
    const xml = x.podpiszAuthTokenRequest({ challenge: CH, nip: '5265877635', cert, klucz });
    assert.equal(weryfikujXades(xml, p.crt), null);
    assert.match(xml, /^<\?xml version="1.0" encoding="utf-8"\?><AuthTokenRequest xmlns="http:\/\/ksef.mf.gov.pl\/auth\/token\/2.0">/);
    assert.match(xml, new RegExp(`<Challenge>${CH}</Challenge><ContextIdentifier><Nip>5265877635</Nip></ContextIdentifier><SubjectIdentifierType>certificateSubject</SubjectIdentifierType><ds:Signature`));
    assert.match(xml, typ === 'ec' ? /ecdsa-sha256/ : /rsa-sha256/);
    assert.match(xml, /<xades:SigningTime>\d{4}-\d{2}-\d{2}T[\d:.]+Z<\/xades:SigningTime>/);
    // skrót certyfikatu w SigningCertificate
    const skrot = crypto.createHash('sha256').update(cert.raw).digest('base64');
    assert.ok(xml.includes(`<ds:DigestValue xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${skrot}</ds:DigestValue>`));

    // zmiana treści po podpisie → podpis nieważny
    const zmieniony = xml.replace('<Nip>5265877635</Nip>', '<Nip>5265877636</Nip>');
    assert.notEqual(weryfikujXades(zmieniony, p.crt), null);
  });
}

test('XAdES: identyfikacja odciskiem certyfikatu, numer seryjny dziesiętnie, wystawca od CN', () => {
  const p = certyfikat({ typ: 'ec' });
  const { cert, klucz } = x.wczytajPare(p.crt, p.key);
  const xml = x.podpiszAuthTokenRequest({ challenge: CH, nip: '5265877635', cert, klucz, identyfikator: 'certificateFingerprint' });
  assert.match(xml, /<SubjectIdentifierType>certificateFingerprint<\/SubjectIdentifierType>/);
  assert.ok(xml.includes(`>${BigInt('0x' + cert.serialNumber).toString(10)}</ds:X509SerialNumber>`));
  assert.match(x.nazwaWystawcy(cert), /^CN=Jan Kowalski, serialNumber=TINPL-5265877635, GN=Jan, SN=Kowalski, C=PL$/);
  assert.throws(() => x.podpiszAuthTokenRequest({ challenge: CH, nip: '1', cert, klucz, identyfikator: 'zly' }), /Nieznany sposób/);
  assert.equal(x.opisCertyfikatu(cert).podmiot, 'Jan Kowalski');
});

test('pliki: hasło klucza, para cert/klucz, DER, czytelne błędy', () => {
  const p = certyfikat({ typ: 'rsa', haslo: 'abc' });
  assert.throws(() => x.wczytajKlucz(p.key, ''), /zaszyfrowany – podaj hasło/);
  assert.throws(() => x.wczytajKlucz(p.key, 'zle'), /Nieprawidłowe hasło klucza/);
  assert.equal(x.wczytajKlucz(p.key, 'abc').asymmetricKeyType, 'rsa');

  const inny = certyfikat({ typ: 'rsa' });
  assert.throws(() => x.wczytajPare(p.crt, inny.key), /nie pasuje do certyfikatu/);

  // certyfikat i klucz jako base64 DER (tak edytor zapisuje pliki binarne)
  const der = new crypto.X509Certificate(p.crt).raw.toString('base64');
  const kluczDer = x.wczytajKlucz(p.key, 'abc').export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const para = x.wczytajPare(der, kluczDer);
  assert.equal(para.cert.raw.toString('base64'), der);

  assert.throws(() => x.wczytajCertyfikat(''), /Brak certyfikatu/);
  assert.throws(() => x.wczytajCertyfikat('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'), /Nie można odczytać certyfikatu/);
  assert.throws(() => x.wczytajKlucz(''), /Brak klucza/);
});
