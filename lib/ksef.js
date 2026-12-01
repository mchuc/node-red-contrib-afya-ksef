'use strict';
/**
 * Klient API KSeF 2.0 (Krajowy System e-Faktur) – tylko to, czego potrzebuje węzeł:
 * logowanie (token KSeF albo certyfikat KSeF / XAdES), odświeżanie tokenu dostępu
 * i zapytanie o metadane faktur (POST /invoices/query/metadata).
 *
 * Bez zależności: fetch i crypto z Node.js. Dokumentacja: https://github.com/CIRFMF/ksef-docs
 */

const crypto = require('crypto');
const { wczytajPare, podpiszAuthTokenRequest, authTokenRequest } = require('./xades');

const SRODOWISKA = {
  prod: 'https://api.ksef.mf.gov.pl/v2',
  demo: 'https://api-demo.ksef.mf.gov.pl/v2',
  test: 'https://api-test.ksef.mf.gov.pl/v2',
};
const TIMEOUT_MS = 30000;
const ZAPAS_MS = 60 * 1000; // token uznajemy za nieważny minutę przed końcem
const ROZMIAR_STRONY = 250; // maksimum API
const MAKS_ZAPYTAN = 12; // bezpiecznik stronicowania (limit KSeF: 20 zapytań o metadane na godzinę)

class BladKsef extends Error {
  constructor(wiadomosc, { status = 0, ponowZa = 0, kod = '' } = {}) {
    super(wiadomosc);
    this.name = 'BladKsef';
    this.status = status;
    this.ponowZa = ponowZa; // sekundy (nagłówek Retry-After przy 429)
    this.kod = kod;
  }
}

/** Poprawny NIP: 10 cyfr i suma kontrolna. Myślniki i spacje są pomijane. */
function poprawnyNip(nip) {
  const n = String(nip || '').replace(/[\s-]/g, '');
  if (!/^\d{10}$/.test(n)) return false;
  const wagi = [6, 5, 7, 2, 3, 4, 5, 6, 7];
  const suma = wagi.reduce((s, w, i) => s + w * Number(n[i]), 0);
  return suma % 11 === Number(n[9]);
}

/** Czytelny opis błędu z odpowiedzi KSeF (problem+json albo starszy ExceptionResponse). */
function opisBledu(status, cialo) {
  const czesci = [];
  if (cialo && typeof cialo === 'object') {
    if (Array.isArray(cialo.errors)) {
      cialo.errors.forEach((e) => czesci.push([e.description, ...(e.details || [])].filter(Boolean).join(': ')));
    }
    const lista = cialo.exception && cialo.exception.exceptionDetailList;
    if (Array.isArray(lista)) {
      lista.forEach((e) =>
        czesci.push([`${e.exceptionCode || ''} ${e.exceptionDescription || ''}`.trim(), ...(e.details || [])].filter(Boolean).join(': ')),
      );
    }
    if (cialo.status && typeof cialo.status === 'object' && cialo.status.description) {
      czesci.push([cialo.status.description, ...(cialo.status.details || [])].join(': '));
    }
    if (!czesci.length && cialo.detail) czesci.push(cialo.detail);
    if (!czesci.length && cialo.title) czesci.push(cialo.title);
  } else if (typeof cialo === 'string' && cialo.trim()) {
    czesci.push(cialo.trim().slice(0, 200));
  }
  const opis = czesci.filter(Boolean).join('; ');
  return `KSeF ${status}${opis ? `: ${opis}` : ''}`;
}

class KlientKsef {
  /**
   * @param {object} o
   * @param {'prod'|'demo'|'test'} o.srodowisko
   * @param {string} o.nip              NIP firmy (kontekst logowania)
   * @param {'token'|'cert'} o.metoda
   * @param {string} [o.token]          token KSeF
   * @param {string|Buffer} [o.cert]    certyfikat KSeF (.crt)
   * @param {string|Buffer} [o.klucz]   klucz prywatny (.key)
   * @param {string} [o.hasloKlucza]
   * @param {'certificateSubject'|'certificateFingerprint'} [o.identyfikator]
   */
  constructor(o = {}) {
    this.url = SRODOWISKA[o.srodowisko || 'prod'];
    if (!this.url) throw new Error(`Nieznane środowisko KSeF: ${o.srodowisko}`);
    this.nip = String(o.nip || '').replace(/[\s-]/g, '');
    if (!poprawnyNip(this.nip)) throw new Error(`Nieprawidłowy NIP firmy: "${o.nip || ''}"`);
    this.metoda = ['cert', 'podpis'].includes(o.metoda) ? o.metoda : 'token';
    if (this.metoda === 'podpis') {
      // jednorazowo: AuthTokenRequest podpisany poza Node-RED (Profil Zaufany, podpis kwalifikowany) – zalogujPodpisanym()
    } else if (this.metoda === 'token') {
      this.token = String(o.token || '').trim();
      if (!this.token) throw new Error('Wpisz token KSeF w konfiguracji węzła');
    } else {
      const { cert, klucz } = wczytajPare(o.cert, o.klucz, o.hasloKlucza);
      this.cert = cert;
      this.klucz = klucz;
      this.identyfikator = o.identyfikator || 'certificateSubject';
    }
    this.fetch = o.fetch || globalThis.fetch;
    this.czekaj = o.czekaj || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.dostep = null; // { token, wazny }
    this.odswiezanie = null;
    this.kluczMf = null; // { klucz, id, pobrany }
    this.statusRev2 = true; // GET /auth/rev2/{ref}; gdy serwer go nie zna – stary GET /auth/{ref}
  }

  // ---------------------------------------------------------------- HTTP

  async zadanie(sciezka, { method = 'GET', json, xml, bearer, query, accept = 'application/json' } = {}) {
    const url = new URL(this.url + sciezka);
    Object.entries(query || {}).forEach(([k, v]) => v !== undefined && url.searchParams.set(k, String(v)));
    const headers = { Accept: accept, 'X-Error-Format': 'problem-details' };
    let body;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (xml !== undefined) {
      headers['Content-Type'] = 'application/xml; charset=utf-8';
      body = xml;
    }
    if (bearer) headers.Authorization = `Bearer ${bearer}`;

    let res;
    try {
      res = await this.fetch(url.toString(), { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      const powod = err.name === 'TimeoutError' ? 'brak odpowiedzi w 30 s' : (err.cause && err.cause.code) || err.message;
      throw new BladKsef(`Nie można połączyć się z KSeF (${url.host}): ${powod}`);
    }
    const tekst = await res.text();
    let cialo = null;
    if (tekst) {
      try {
        cialo = JSON.parse(tekst);
      } catch (_) {
        cialo = tekst;
      }
    }
    if (!res.ok) {
      const ponowZa = Number(res.headers.get('retry-after')) || 0;
      const opis = res.status === 429
        ? `KSeF: przekroczony limit zapytań${ponowZa ? ` – ponów za ${ponowZa} s` : ''}`
        : opisBledu(res.status, cialo);
      throw new BladKsef(opis, { status: res.status, ponowZa });
    }
    return cialo;
  }

  // ---------------------------------------------------------------- logowanie

  /** Klucz publiczny MF do szyfrowania tokenu KSeF (najnowszy ważny, z cache na 12 h). */
  async kluczPubliczny() {
    if (this.kluczMf && Date.now() - this.kluczMf.pobrany < 12 * 3600 * 1000) return this.kluczMf;
    const lista = await this.zadanie('/security/public-key-certificates');
    const teraz = Date.now();
    const pasujace = (Array.isArray(lista) ? lista : [])
      .filter((c) => (c.usage || []).includes('KsefTokenEncryption'))
      .filter((c) => !c.validFrom || Date.parse(c.validFrom) <= teraz)
      .filter((c) => !c.validTo || Date.parse(c.validTo) > teraz)
      .sort((a, b) => Date.parse(b.validFrom || 0) - Date.parse(a.validFrom || 0));
    if (!pasujace.length) throw new BladKsef('KSeF nie podał klucza publicznego do szyfrowania tokenu (KsefTokenEncryption)');
    const der = Buffer.from(pasujace[0].certificate, 'base64');
    let klucz;
    try {
      klucz = new crypto.X509Certificate(der).publicKey;
    } catch (_) {
      klucz = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    }
    this.kluczMf = { klucz, id: pasujace[0].publicKeyId || null, pobrany: Date.now() };
    return this.kluczMf;
  }

  async statusUwierzytelnienia(numer, tokenOperacji) {
    const sciezka = (rev2) => `/auth/${rev2 ? 'rev2/' : ''}${encodeURIComponent(numer)}`;
    if (this.statusRev2) {
      try {
        return await this.zadanie(sciezka(true), { bearer: tokenOperacji });
      } catch (err) {
        if (![404, 405, 410].includes(err.status)) throw err;
        this.statusRev2 = false; // środowisko jeszcze bez rev2 (PROD od 1.12.2026)
      }
    }
    return this.zadanie(sciezka(false), { bearer: tokenOperacji });
  }

  /** Challenge i AuthTokenRequest bez podpisu – do podpisania poza Node-RED w ciągu 10 minut. */
  async dokumentDoPodpisu(identyfikator = 'certificateSubject') {
    const wyzwanie = await this.zadanie('/auth/challenge', { method: 'POST' });
    return { challenge: wyzwanie.challenge, xml: authTokenRequest({ challenge: wyzwanie.challenge, nip: this.nip, identyfikator }), czas: Date.now() };
  }

  /** Logowanie dokumentem AuthTokenRequest podpisanym poza Node-RED (XAdES). Bez ponownego logowania później. */
  async zalogujPodpisanym(xmlPodpisany) {
    if (!/<(?:\w+:)?AuthTokenRequest[\s>]/.test(String(xmlPodpisany)) || !/<(?:\w+:)?Signature[\s>]/.test(String(xmlPodpisany))) {
      throw new BladKsef('To nie jest podpisany dokument AuthTokenRequest (brak podpisu XAdES)');
    }
    this.dostep = null;
    this.odswiezanie = null;
    const start = await this.zadanie('/auth/xades-signature', { method: 'POST', xml: String(xmlPodpisany) });
    return this.dokonczLogowanie(start);
  }

  /** Pełne uwierzytelnienie: challenge → token KSeF albo XAdES → status → redeem. */
  async zaloguj() {
    if (this.metoda === 'podpis') throw new BladKsef('Sesja z podpisu zewnętrznego wygasła – podpisz dokument jeszcze raz', { status: 401 });
    this.dostep = null;
    this.odswiezanie = null;
    const wyzwanie = await this.zadanie('/auth/challenge', { method: 'POST' });

    let start;
    if (this.metoda === 'token') {
      const { klucz, id } = await this.kluczPubliczny();
      const zaszyfrowany = crypto.publicEncrypt(
        { key: klucz, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        Buffer.from(`${this.token}|${wyzwanie.timestampMs}`, 'utf8'),
      );
      const cialo = {
        challenge: wyzwanie.challenge,
        contextIdentifier: { type: 'Nip', value: this.nip },
        encryptedToken: zaszyfrowany.toString('base64'),
      };
      if (id) cialo.publicKeyId = id;
      start = await this.zadanie('/auth/ksef-token', { method: 'POST', json: cialo });
    } else {
      const xml = podpiszAuthTokenRequest({
        challenge: wyzwanie.challenge,
        nip: this.nip,
        cert: this.cert,
        klucz: this.klucz,
        identyfikator: this.identyfikator,
      });
      start = await this.zadanie('/auth/xades-signature', { method: 'POST', xml });
    }
    return this.dokonczLogowanie(start);
  }

  /** Status operacji uwierzytelnienia → redeem → token dostępu i refresh token. */
  async dokonczLogowanie(start) {
    const numer = start.referenceNumber;
    const tokenOperacji = start.authenticationToken && start.authenticationToken.token;
    if (!numer || !tokenOperacji) throw new BladKsef('KSeF nie zwrócił numeru operacji uwierzytelnienia');

    // weryfikacja jest asynchroniczna – certyfikaty kwalifikowane czekają na OCSP/CRL
    for (let proba = 0; ; proba++) {
      const odp = await this.statusUwierzytelnienia(numer, tokenOperacji);
      const status = (odp && odp.status) || {};
      if (status.code === 200) break;
      if (status.code !== 100) {
        const szczegoly = (status.details || []).join(', ');
        throw new BladKsef(
          `Logowanie do KSeF nieudane (${status.code}): ${status.description || 'nieznany status'}${szczegoly ? ` – ${szczegoly}` : ''}`,
          { kod: String(status.code) },
        );
      }
      if (proba >= 60) throw new BladKsef('KSeF nie potwierdził logowania w ciągu 2 minut');
      await this.czekaj(proba < 5 ? 500 : 2000);
    }

    const tokeny = await this.zadanie('/auth/token/redeem', { method: 'POST', bearer: tokenOperacji });
    this.dostep = { token: tokeny.accessToken.token, wazny: Date.parse(tokeny.accessToken.validUntil) || Date.now() + 10 * 60000 };
    this.odswiezanie = tokeny.refreshToken
      ? { token: tokeny.refreshToken.token, wazny: Date.parse(tokeny.refreshToken.validUntil) || Date.now() + 24 * 3600000 }
      : null;
    return this.dostep.token;
  }

  /** Ważny token dostępu: z pamięci, odświeżony refresh tokenem albo z nowego logowania. */
  async tokenDostepu() {
    const teraz = Date.now();
    if (this.dostep && this.dostep.wazny - teraz > ZAPAS_MS) return this.dostep.token;
    if (this.odswiezanie && this.odswiezanie.wazny - teraz > ZAPAS_MS) {
      try {
        const odp = await this.zadanie('/auth/token/refresh', { method: 'POST', bearer: this.odswiezanie.token });
        this.dostep = { token: odp.accessToken.token, wazny: Date.parse(odp.accessToken.validUntil) || teraz + 10 * 60000 };
        return this.dostep.token;
      } catch (err) {
        if (err.status === 429) throw err;
        // refresh token unieważniony / wygasły – logujemy się od nowa
      }
    }
    return this.zaloguj();
  }

  /** Zapytanie z tokenem dostępu; po 401 jedno ponowne logowanie. */
  async zAutoryzacja(sciezka, opcje) {
    const token = await this.tokenDostepu();
    try {
      return await this.zadanie(sciezka, { ...opcje, bearer: token });
    } catch (err) {
      if (err.status !== 401) throw err;
      const nowy = await this.zaloguj();
      return this.zadanie(sciezka, { ...opcje, bearer: nowy });
    }
  }

  // ---------------------------------------------------------------- faktury

  /**
   * Metadane faktur (wszystkie strony).
   * @param {object} f
   * @param {'Subject1'|'Subject2'} f.podmiot   Subject1 – sprzedaż (przychody), Subject2 – zakup (koszty)
   * @param {'Issue'|'Invoicing'|'PermanentStorage'} f.typDaty
   * @param {string} f.od   ISO 8601 z przesunięciem strefy
   * @param {string} [f.do] ISO 8601; brak = teraz
   * @returns {Promise<{faktury: object[], zapytan: number}>}
   */
  async faktury({ podmiot, typDaty, od, do: doDaty }) {
    const wynik = new Map();
    let pageOffset = 0;
    let zakres = { dateType: typDaty, from: od };
    if (doDaty) zakres.to = doDaty;
    let zapytan = 0;
    for (;;) {
      if (zapytan >= MAKS_ZAPYTAN) throw new BladKsef(`Za dużo faktur w jednym miesiącu (ponad ${MAKS_ZAPYTAN} stron po ${ROZMIAR_STRONY})`);
      zapytan++;
      const odp = await this.zAutoryzacja('/invoices/query/metadata', {
        method: 'POST',
        query: { pageOffset, pageSize: ROZMIAR_STRONY, sortOrder: 'Asc' },
        json: { subjectType: podmiot, dateRange: zakres },
      });
      const lista = (odp && odp.invoices) || [];
      lista.forEach((f) => f && f.ksefNumber && wynik.set(f.ksefNumber, f));
      if (!odp || !odp.hasMore || !lista.length) break;
      if (odp.isTruncated) {
        // limit 10 000 rekordów na zestaw filtrów – zawężamy zakres od daty ostatniej faktury
        const ostatnia = lista[lista.length - 1];
        const data = { Issue: ostatnia.issueDate, Invoicing: ostatnia.invoicingDate, PermanentStorage: ostatnia.permanentStorageDate }[typDaty];
        zakres = { ...zakres, from: /^\d{4}-\d{2}-\d{2}$/.test(data || '') ? `${data}T00:00:00Z` : data };
        pageOffset = 0;
      } else {
        pageOffset++;
      }
    }
    return { faktury: [...wynik.values()], zapytan };
  }

  /** XML faktury po numerze KSeF (limit KSeF: 16 na minutę, 64 na godzinę). */
  async pobierzFakture(ksefNumber) {
    const odp = await this.zAutoryzacja(`/invoices/ksef/${encodeURIComponent(ksefNumber)}`, { accept: 'application/xml' });
    return typeof odp === 'string' ? odp : JSON.stringify(odp);
  }
}

// ------------------------------------------------------------------ certyfikaty KSeF (wniosek z CSR)

/** Limity wniosków i certyfikatów uwierzytelnionej osoby / podmiotu. */
KlientKsef.prototype.limityCertyfikatow = function () {
  return this.zAutoryzacja('/certificates/limits');
};
/** Dane do CSR (DN) – tylko po logowaniu podpisem XAdES (nie tokenem KSeF). */
KlientKsef.prototype.daneDoWniosku = function () {
  return this.zAutoryzacja('/certificates/enrollments/data');
};
KlientKsef.prototype.zlozWniosek = function ({ nazwa, csr, typ = 'Authentication' }) {
  return this.zAutoryzacja('/certificates/enrollments', { method: 'POST', json: { certificateName: nazwa, certificateType: typ, csr } });
};
KlientKsef.prototype.statusWniosku = function (numer) {
  return this.zAutoryzacja(`/certificates/enrollments/${encodeURIComponent(numer)}`);
};
KlientKsef.prototype.pobierzCertyfikaty = function (numerySeryjne) {
  return this.zAutoryzacja('/certificates/retrieve', { method: 'POST', json: { certificateSerialNumbers: numerySeryjne } });
};
/** Unieważnienie certyfikatu (nie dla logowania tokenem KSeF). Powód: Superseded | KeyCompromise | Unspecified. */
KlientKsef.prototype.uniewaznijCertyfikat = function (numerSeryjny, powod = 'Superseded') {
  return this.zAutoryzacja(`/certificates/${encodeURIComponent(numerSeryjny)}/revoke`, { method: 'POST', json: { revocationReason: powod } });
};

module.exports = { KlientKsef, BladKsef, SRODOWISKA, poprawnyNip, opisBledu };
