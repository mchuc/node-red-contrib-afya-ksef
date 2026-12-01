/**
 * Certyfikat KSeF z kluczem wygenerowanym w sejfie: klucz EC P-256 powstaje w Node-RED, do KSeF idzie
 * tylko wniosek PKCS#10 (CSR), a gotowy certyfikat wraca do sejfu. Klucz prywatny nie opuszcza sejfu.
 *
 * KSeF przyjmuje wniosek tylko po logowaniu podpisem XAdES (certyfikat KSeF, Profil Zaufany, podpis
 * kwalifikowany) – nie tokenem KSeF.
 * (C) 2026 Marcin Chuć · MIT
 */
'use strict';
const crypto = require('crypto');
const { nowyKlucz, zbudujCsr, pemCertyfikatu } = require('./csr');

const czekajMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** Nazwa certyfikatu w KSeF (5–100 znaków: litery, cyfry, spacja, _ i -). */
const nazwaCertyfikatu = (teraz = new Date()) => `Node-RED afya-ksef ${teraz.toISOString().slice(0, 10)}`;

/**
 * Wniosek o certyfikat KSeF (Authentication) z nowym kluczem z sejfu.
 * @param {import('./ksef').KlientKsef} klient  zalogowany podpisem XAdES
 * @returns {Promise<{ cert, klucz, numerSeryjny, nazwa, podmiot, waznyDo }>}
 */
async function wystawCertyfikat(klient, { nazwa = nazwaCertyfikatu(), czekaj = czekajMs, maksProb = 60 } = {}) {
  let limity = null;
  try {
    limity = await klient.limityCertyfikatow();
  } catch (err) {
    if (err.status === 401 || err.status === 403) throw err;
    // brak limitów nie blokuje wniosku – KSeF i tak go oceni
  }
  if (limity && limity.canRequest === false) {
    throw new Error('KSeF: osiągnięty limit wniosków albo certyfikatów – unieważnij nieużywany certyfikat i spróbuj ponownie');
  }
  const dane = await klient.daneDoWniosku();
  const { kluczPrywatny, kluczPem } = nowyKlucz();
  const csr = zbudujCsr(dane, kluczPrywatny);
  const wniosek = await klient.zlozWniosek({ nazwa, csr });
  const numer = wniosek && wniosek.referenceNumber;
  if (!numer) throw new Error('KSeF nie zwrócił numeru wniosku certyfikacyjnego');

  let numerSeryjny = '';
  for (let proba = 0; ; proba++) {
    const odp = (await klient.statusWniosku(numer)) || {};
    const st = odp.status || {};
    if (st.code === 200 && odp.certificateSerialNumber) {
      numerSeryjny = odp.certificateSerialNumber;
      break;
    }
    if (st.code !== 100 && st.code !== 200) {
      const szczegoly = (st.details || []).join(', ');
      throw new Error(`KSeF odrzucił wniosek o certyfikat (${st.code}): ${st.description || 'nieznany status'}${szczegoly ? ` – ${szczegoly}` : ''}`);
    }
    if (proba >= maksProb) throw new Error(`KSeF nie wystawił certyfikatu w ciągu 2 minut (wniosek ${numer}) – spróbuj później`);
    await czekaj(proba < 5 ? 1000 : 2000);
  }

  const lista = ((await klient.pobierzCertyfikaty([numerSeryjny])) || {}).certificates || [];
  const pozycja = lista.find((c) => c.certificateSerialNumber === numerSeryjny) || lista[0];
  if (!pozycja || !pozycja.certificate) throw new Error('KSeF nie zwrócił wystawionego certyfikatu');
  const cert = pemCertyfikatu(pozycja.certificate);
  const x509 = new crypto.X509Certificate(cert);
  if (!x509.checkPrivateKey(kluczPrywatny)) throw new Error('Wystawiony certyfikat nie pasuje do klucza z sejfu');
  return {
    cert,
    klucz: kluczPem,
    numerSeryjny,
    nazwa: pozycja.certificateName || nazwa,
    podmiot: x509.subject.replace(/\n/g, ', '),
    waznyDo: new Date(x509.validTo).toISOString(),
  };
}

/** Numer seryjny certyfikatu w zapisie KSeF (16 znaków szesnastkowych, wielkie litery). */
function numerSeryjny(certPem) {
  try {
    return new crypto.X509Certificate(certPem).serialNumber.toUpperCase().replace(/^0+(?=[0-9A-F]{16}$)/, '');
  } catch (_) {
    return '';
  }
}

module.exports = { wystawCertyfikat, numerSeryjny, nazwaCertyfikatu };
