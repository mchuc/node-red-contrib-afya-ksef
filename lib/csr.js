/**
 * Klucz EC P-256 i wniosek certyfikacyjny PKCS#10 (CSR) dla KSeF – bez zewnętrznych bibliotek.
 * Podmiot (DN) budowany dokładnie jak w bibliotece MF (ksef-client-csharp, CreateSubjectDistinguishedName):
 * CN, SN, givenName, O, organizationIdentifier – UTF8String; C, serialNumber – PrintableString;
 * uniqueIdentifier – UTF8String. Podpis ECDSA z SHA-256 (DER, RFC 3279), atrybuty puste.
 * (C) 2026 Marcin Chuć · MIT
 */
'use strict';
const crypto = require('crypto');

// ------------------------------------------------------------------ DER

function dlugosc(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bajty = [];
  for (let x = n; x > 0; x = Math.floor(x / 256)) bajty.unshift(x & 0xff);
  return Buffer.from([0x80 | bajty.length, ...bajty]);
}
const tlv = (tag, tresc) => Buffer.concat([Buffer.from([tag]), dlugosc(tresc.length), tresc]);
const sekwencja = (...el) => tlv(0x30, Buffer.concat(el));
const zbior = (...el) => tlv(0x31, Buffer.concat(el));

function oid(tekst) {
  const czesci = tekst.split('.').map(Number);
  const bajty = [czesci[0] * 40 + czesci[1]];
  for (const c of czesci.slice(2)) {
    const grupy = [];
    let x = c;
    do {
      grupy.unshift(x & 0x7f);
      x = Math.floor(x / 128);
    } while (x > 0);
    grupy.forEach((g, i) => bajty.push(i < grupy.length - 1 ? g | 0x80 : g));
  }
  return tlv(0x06, Buffer.from(bajty));
}

const UTF8 = 0x0c;
const PRINTABLE = 0x13;
const PRINTABLE_ZNAKI = /^[A-Za-z0-9 '()+,\-./:=?]*$/;

/** Atrybuty podmiotu w kolejności biblioteki MF. */
const ATRYBUTY = [
  ['commonName', '2.5.4.3', UTF8],
  ['surname', '2.5.4.4', UTF8],
  ['givenName', '2.5.4.42', UTF8],
  ['organizationName', '2.5.4.10', UTF8],
  ['organizationIdentifier', '2.5.4.97', UTF8],
  ['countryName', '2.5.4.6', PRINTABLE],
  ['serialNumber', '2.5.4.5', PRINTABLE],
  ['uniqueIdentifier', '2.5.4.45', UTF8],
];

/** Name (DN) z odpowiedzi GET /certificates/enrollments/data – bez zmiany żadnej wartości. */
function podmiotDer(dane = {}) {
  const rdn = [];
  for (const [pole, numer, typ] of ATRYBUTY) {
    const wartosci = (Array.isArray(dane[pole]) ? dane[pole] : [dane[pole]]).filter((v) => v !== undefined && v !== null && String(v) !== '');
    for (const v of wartosci) {
      const tekst = String(v);
      if (typ === PRINTABLE && !PRINTABLE_ZNAKI.test(tekst)) throw new Error(`KSeF podał ${pole} ze znakami spoza PrintableString: ${tekst}`);
      rdn.push(zbior(sekwencja(oid(numer), tlv(typ, Buffer.from(tekst, typ === PRINTABLE ? 'latin1' : 'utf8')))));
    }
  }
  if (!rdn.length) throw new Error('KSeF nie podał danych do wniosku certyfikacyjnego');
  return sekwencja(...rdn);
}

/** Nowy klucz EC P-256 (zalecany przez KSeF). Klucz prywatny jako PEM PKCS#8 – tylko do sejfu. */
function nowyKlucz() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { kluczPrywatny: privateKey, kluczPubliczny: publicKey, kluczPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/**
 * CSR PKCS#10 (DER, Base64) dla danych z /certificates/enrollments/data.
 * @param {object} dane            odpowiedź KSeF (commonName, countryName, givenName, surname, serialNumber, …)
 * @param {crypto.KeyObject} kluczPrywatny  klucz EC P-256
 */
function zbudujCsr(dane, kluczPrywatny) {
  if (kluczPrywatny.asymmetricKeyType !== 'ec') throw new Error('CSR: oczekiwany klucz EC');
  const spki = crypto.createPublicKey(kluczPrywatny).export({ type: 'spki', format: 'der' });
  const info = sekwencja(
    tlv(0x02, Buffer.from([0])), // version 0
    podmiotDer(dane),
    spki,
    Buffer.from([0xa0, 0x00]), // attributes [0] – puste
  );
  const podpis = crypto.sign('sha256', info, kluczPrywatny); // ECDSA, podpis DER (RFC 3279)
  const csr = sekwencja(info, sekwencja(oid('1.2.840.10045.4.3.2')), tlv(0x03, Buffer.concat([Buffer.from([0]), podpis])));
  return csr.toString('base64');
}

/** PEM certyfikatu z Base64 DER (odpowiedź /certificates/retrieve). */
function pemCertyfikatu(base64) {
  const czysty = String(base64).replace(/\s+/g, '');
  return `-----BEGIN CERTIFICATE-----\n${czysty.match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
}

module.exports = { nowyKlucz, zbudujCsr, podmiotDer, pemCertyfikatu };
