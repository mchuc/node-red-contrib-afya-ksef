'use strict';
/**
 * Podpis XAdES-BES dokumentu AuthTokenRequest (logowanie do KSeF certyfikatem).
 *
 * Bez zewnętrznych bibliotek: dokument budujemy sami, od razu w postaci kanonicznej
 * (exclusive C14N), więc skróty i podpis liczymy wprost z tekstu. Obsługa kluczy RSA
 * (rsa-sha256) i EC (ecdsa-sha256/384/512, podpis R||S) – certyfikat KSeF z Aplikacji
 * Podatnika to para plików .crt (PEM) + .key (klucz prywatny, zwykle zaszyfrowany hasłem).
 */

const crypto = require('crypto');

const NS_AUTH = 'http://ksef.mf.gov.pl/auth/token/2.0';
const DS = 'http://www.w3.org/2000/09/xmldsig#';
const XADES = 'http://uri.etsi.org/01903/v1.3.2#';
const EXC_C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#';
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';
const SHA256 = 'http://www.w3.org/2001/04/xmlenc#sha256';
const TYP_SIGNED_PROPERTIES = 'http://uri.etsi.org/01903#SignedProperties';

const ALG_EC = {
  'prime256v1': ['sha256', 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256'],
  'secp384r1': ['sha384', 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384'],
  'secp521r1': ['sha512', 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512'],
};
const ALG_RSA = ['sha256', 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'];

/** Tekst węzła w postaci kanonicznej (C14N): &, <, > i CR jako encje. */
const tekstXml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');

const sha256 = (dane, kod = 'base64') => crypto.createHash('sha256').update(dane).digest(kod);

// ------------------------------------------------------------------ pliki certyfikatu

/** Treść pliku (PEM, sam base64 albo binarny DER) → bufor DER albo tekst PEM. */
function rozpoznaj(dane) {
  if (Buffer.isBuffer(dane)) {
    const t = dane.toString('latin1');
    return t.includes('-----BEGIN') ? { pem: t } : { der: dane };
  }
  const t = String(dane || '').trim();
  if (!t) return {};
  if (t.includes('-----BEGIN')) return { pem: t };
  if (/^[A-Za-z0-9+/=\s]+$/.test(t)) return { der: Buffer.from(t.replace(/\s+/g, ''), 'base64') };
  return { pem: t };
}

/** Certyfikat X.509 z pliku .crt / .cer / .pem / .der (tekst albo bufor). */
function wczytajCertyfikat(dane) {
  const { pem, der } = rozpoznaj(dane);
  if (!pem && !der) throw new Error('Brak certyfikatu – wgraj plik .crt z KSeF');
  try {
    if (pem) {
      const blok = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem);
      return new crypto.X509Certificate(blok ? blok[0] : pem);
    }
    return new crypto.X509Certificate(der);
  } catch (err) {
    throw new Error(`Nie można odczytać certyfikatu (.crt): ${err.message}`);
  }
}

/** Klucz prywatny z pliku .key (PEM albo DER; PKCS#8 zaszyfrowany hasłem, PKCS#8, SEC1, PKCS#1). */
function wczytajKlucz(dane, haslo = '') {
  const { pem, der } = rozpoznaj(dane);
  if (!pem && !der) throw new Error('Brak klucza prywatnego – wgraj plik .key z KSeF');
  const passphrase = haslo ? String(haslo) : undefined;
  const proby = pem
    ? [{ key: pem, format: 'pem', passphrase }]
    : ['pkcs8', 'sec1', 'pkcs1'].map((type) => ({ key: der, format: 'der', type, passphrase }));
  let ostatni;
  for (const p of proby) {
    try {
      return crypto.createPrivateKey(p);
    } catch (err) {
      ostatni = err;
    }
  }
  const opis = String((ostatni && ostatni.message) || '');
  if (/passphrase|decrypt|bad password|interrupted or cancelled/i.test(opis)) {
    throw new Error(haslo ? 'Nieprawidłowe hasło klucza prywatnego' : 'Klucz prywatny jest zaszyfrowany – podaj hasło klucza');
  }
  throw new Error(`Nie można odczytać klucza prywatnego (.key): ${opis}`);
}

/** Certyfikat + klucz + sprawdzenie, czy to para. */
function wczytajPare(certDane, kluczDane, haslo) {
  const cert = wczytajCertyfikat(certDane);
  const klucz = wczytajKlucz(kluczDane, haslo);
  if (!cert.checkPrivateKey(klucz)) throw new Error('Klucz prywatny nie pasuje do certyfikatu');
  return { cert, klucz };
}

/**
 * Wystawca w zapisie RFC 4514 (od najbardziej szczegółowego), np. „CN=…, O=…, C=PL”.
 * Node podaje go od ogółu (C=…) po jednym RDN w linii, z już zabezpieczonymi znakami (\,).
 */
function nazwaWystawcy(cert) {
  return String(cert.issuer || '')
    .split('\n')
    .filter(Boolean)
    .reverse()
    .join(', ');
}

/** Krótki opis certyfikatu do statusu węzła i logów. */
function opisCertyfikatu(cert) {
  const cn = /(?:^|\n)CN=([^\n]+)/.exec(cert.subject || '');
  return {
    podmiot: cn ? cn[1] : cert.subject,
    wazneOd: new Date(cert.validFrom).toISOString(),
    wazneDo: new Date(cert.validTo).toISOString(),
    odcisk: sha256(cert.raw, 'hex'),
  };
}

// ------------------------------------------------------------------ podpis

function algorytm(klucz) {
  if (klucz.asymmetricKeyType === 'rsa') return ALG_RSA;
  if (klucz.asymmetricKeyType === 'ec') {
    const krzywa = (klucz.asymmetricKeyDetails || {}).namedCurve;
    if (ALG_EC[krzywa]) return ALG_EC[krzywa];
    throw new Error(`Nieobsługiwana krzywa klucza EC: ${krzywa}`);
  }
  throw new Error(`Nieobsługiwany typ klucza: ${klucz.asymmetricKeyType} (KSeF przyjmuje RSA i EC)`);
}

/**
 * Buduje i podpisuje AuthTokenRequest (XAdES-BES, podpis otaczany).
 * @returns {string} gotowy XML do POST /auth/xades-signature
 */
function podpiszAuthTokenRequest({ challenge, nip, cert, klucz, identyfikator = 'certificateSubject', teraz = new Date() }) {
  if (!['certificateSubject', 'certificateFingerprint'].includes(identyfikator)) {
    throw new Error(`Nieznany sposób identyfikacji: ${identyfikator}`);
  }
  const [skrot, algPodpisu] = algorytm(klucz);

  // 1) dokument bez podpisu – od razu w postaci kanonicznej (brak białych znaków między elementami)
  const poczatek =
    `<AuthTokenRequest xmlns="${NS_AUTH}"><Challenge>${tekstXml(challenge)}</Challenge>` +
    `<ContextIdentifier><Nip>${tekstXml(nip)}</Nip></ContextIdentifier>` +
    `<SubjectIdentifierType>${identyfikator}</SubjectIdentifierType>`;
  const koniec = '</AuthTokenRequest>';
  const skrotDokumentu = sha256(poczatek + koniec);

  // 2) SignedProperties – zapisane tak, jak wygląda ich exc-c14n (deklaracje ns tam, gdzie są używane)
  const czas = new Date(teraz.getTime() - 60 * 1000).toISOString(); // jak biblioteka MF: minuta zapasu
  const ds = `xmlns:ds="${DS}"`;
  const wlasciwosci =
    `<xades:SignedProperties xmlns:xades="${XADES}" Id="SignedProperties">` +
    '<xades:SignedSignatureProperties>' +
    `<xades:SigningTime>${czas}</xades:SigningTime>` +
    '<xades:SigningCertificate><xades:Cert><xades:CertDigest>' +
    `<ds:DigestMethod ${ds} Algorithm="${SHA256}"></ds:DigestMethod>` +
    `<ds:DigestValue ${ds}>${sha256(cert.raw)}</ds:DigestValue>` +
    '</xades:CertDigest><xades:IssuerSerial>' +
    `<ds:X509IssuerName ${ds}>${tekstXml(nazwaWystawcy(cert))}</ds:X509IssuerName>` +
    `<ds:X509SerialNumber ${ds}>${BigInt('0x' + cert.serialNumber).toString(10)}</ds:X509SerialNumber>` +
    '</xades:IssuerSerial></xades:Cert></xades:SigningCertificate>' +
    '</xades:SignedSignatureProperties></xades:SignedProperties>';

  // 3) SignedInfo (exc-c14n) i podpis
  const transform = (alg) => `<ds:Transform Algorithm="${alg}"></ds:Transform>`;
  const skrotRef = (wartosc) => `<ds:DigestMethod Algorithm="${SHA256}"></ds:DigestMethod><ds:DigestValue>${wartosc}</ds:DigestValue>`;
  const signedInfo =
    `<ds:SignedInfo ${ds}>` +
    `<ds:CanonicalizationMethod Algorithm="${EXC_C14N}"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="${algPodpisu}"></ds:SignatureMethod>` +
    `<ds:Reference URI=""><ds:Transforms>${transform(ENVELOPED)}${transform(EXC_C14N)}</ds:Transforms>${skrotRef(skrotDokumentu)}</ds:Reference>` +
    `<ds:Reference Type="${TYP_SIGNED_PROPERTIES}" URI="#SignedProperties"><ds:Transforms>${transform(EXC_C14N)}</ds:Transforms>` +
    `${skrotRef(sha256(wlasciwosci))}</ds:Reference>` +
    '</ds:SignedInfo>';
  const opcje = klucz.asymmetricKeyType === 'ec' ? { key: klucz, dsaEncoding: 'ieee-p1363' } : klucz;
  const wartoscPodpisu = crypto.sign(skrot, Buffer.from(signedInfo, 'utf8'), opcje).toString('base64');

  const podpis =
    `<ds:Signature ${ds} Id="Signature">${signedInfo}` +
    `<ds:SignatureValue>${wartoscPodpisu}</ds:SignatureValue>` +
    `<ds:KeyInfo><ds:X509Data><ds:X509Certificate>${cert.raw.toString('base64')}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>` +
    `<ds:Object><xades:QualifyingProperties xmlns:xades="${XADES}" Target="#Signature">${wlasciwosci}</xades:QualifyingProperties></ds:Object>` +
    '</ds:Signature>';

  return `<?xml version="1.0" encoding="utf-8"?>${poczatek}${podpis}${koniec}`;
}

/**
 * AuthTokenRequest bez podpisu – do podpisania poza Node-RED (Profil Zaufany na gov.pl, podpis kwalifikowany).
 * Challenge z POST /auth/challenge jest ważny 10 minut.
 */
function authTokenRequest({ challenge, nip, identyfikator = 'certificateSubject' }) {
  if (!['certificateSubject', 'certificateFingerprint'].includes(identyfikator)) {
    throw new Error(`Nieznany sposób identyfikacji: ${identyfikator}`);
  }
  return (
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    `<AuthTokenRequest xmlns="${NS_AUTH}"><Challenge>${tekstXml(challenge)}</Challenge>` +
    `<ContextIdentifier><Nip>${tekstXml(nip)}</Nip></ContextIdentifier>` +
    `<SubjectIdentifierType>${identyfikator}</SubjectIdentifierType></AuthTokenRequest>\n`
  );
}

module.exports = {
  authTokenRequest,
  wczytajCertyfikat,
  wczytajKlucz,
  wczytajPare,
  podpiszAuthTokenRequest,
  opisCertyfikatu,
  nazwaWystawcy,
  NS_AUTH,
};
