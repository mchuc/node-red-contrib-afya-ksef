'use strict';
/**
 * Atrapa API KSeF 2.0 dla testów – podstawiana jako fetch.
 * Sprawdza to, co sprawdza KSeF: zaszyfrowany token (RSA-OAEP SHA-256, „token|timestampMs”),
 * podpis XAdES (xml-crypto dla RSA, ręcznie dla EC), tokeny Bearer, filtry zapytania o faktury.
 */

const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const F = require('../../lib/faktury');

/** Samopodpisany certyfikat + klucz (openssl). typ: 'rsa' | 'ec'; haslo – szyfruje klucz PKCS#8. */
function certyfikat({ typ = 'rsa', haslo = '', cn = 'Jan Kowalski', serial = 'TINPL-1111111111' } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'afya-ksef-cert-'));
  const k = path.join(d, 'k.pem');
  if (typ === 'ec') execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', k]);
  else execFileSync('openssl', ['genrsa', '-out', k, '2048'], { stdio: 'ignore' });
  execFileSync('openssl', [
    'req', '-new', '-x509', '-key', k, '-out', path.join(d, 'c.crt'), '-days', '30',
    '-subj', `/C=PL/SN=Kowalski/GN=Jan/serialNumber=${serial}/CN=${cn}`,
  ]);
  const plikKlucza = path.join(d, 'k.key');
  const args = ['pkcs8', '-topk8', '-in', k, '-out', plikKlucza];
  if (haslo) args.push('-v2', 'aes-256-cbc', '-passout', `pass:${haslo}`);
  else args.push('-nocrypt');
  execFileSync('openssl', args);
  return { crt: fs.readFileSync(path.join(d, 'c.crt'), 'utf8'), key: fs.readFileSync(plikKlucza, 'utf8'), katalog: d };
}

/** Faktura w formacie InvoiceMetadata z KSeF. */
function faktura({ ksef, numer, data, sprzedawca, nabywca, netto, brutto, waluta = 'PLN', typ = 'Vat', otrzymana }) {
  const czas = otrzymana || `${data}T10:00:00.000+00:00`;
  return {
    ksefNumber: ksef,
    invoiceNumber: numer,
    issueDate: data,
    invoicingDate: czas,
    acquisitionDate: czas,
    permanentStorageDate: czas,
    seller: { nip: sprzedawca.nip, name: sprzedawca.nazwa },
    buyer: { identifier: { type: 'Nip', value: nabywca.nip }, name: nabywca.nazwa },
    netAmount: netto,
    grossAmount: brutto,
    vatAmount: Math.round((brutto - netto) * 100) / 100,
    currency: waluta,
    invoicingMode: 'Online',
    invoiceType: typ,
    formCode: { systemCode: 'FA (3)', schemaVersion: '1-0E', value: 'FA' },
    isSelfInvoicing: false,
    hasAttachment: false,
    invoiceHash: crypto.randomBytes(32).toString('base64'),
  };
}

const MY = { nip: '1111111111', nazwa: 'Przychodnia Przykładowa sp. z o.o.' };
const PACJENT = { nip: '2222222222', nazwa: 'Firma Pacjenta S.A.' };
const DOSTAWCA = { nip: '5555555555', nazwa: 'Hurtownia Medyczna Sp. z o.o.' };
const PRAD = { nip: '6666666666', nazwa: 'Energia Polska S.A.' };

/** Faktury w bieżącym i poprzednim miesiącu (wg czasu Warszawy w chwili testu). */
function fakturyTestowe() {
  const biez = F.miesiacChwili(Date.now());
  const poprz = F.przesunMiesiac(biez, -1);
  return {
    biez,
    poprz,
    lista: [
      faktura({ ksef: `${MY.nip}-${biez.replace('-', '')}01-0100000000AA-01`, numer: `FV/1/${biez}`, data: `${biez}-01`, sprzedawca: MY, nabywca: PACJENT, netto: 1000, brutto: 1080 }),
      faktura({ ksef: `${MY.nip}-${biez.replace('-', '')}02-0100000000BB-02`, numer: `FV/2/${biez}`, data: `${biez}-02`, sprzedawca: MY, nabywca: PACJENT, netto: 234.5, brutto: 288.44 }),
      faktura({ ksef: `${DOSTAWCA.nip}-${biez.replace('-', '')}01-0200000000CC-03`, numer: 'HM/77/2026', data: `${biez}-01`, sprzedawca: DOSTAWCA, nabywca: MY, netto: 500, brutto: 615 }),
      faktura({ ksef: `${PRAD.nip}-${poprz.replace('-', '')}28-0300000000DD-04`, numer: 'E/2026/0099', data: `${poprz}-28`, sprzedawca: PRAD, nabywca: MY, netto: 300, brutto: 369, otrzymana: `${biez}-01T08:00:00.000+00:00` }),
      faktura({ ksef: `${MY.nip}-${poprz.replace('-', '')}15-0100000000EE-05`, numer: `FV/9/${poprz}`, data: `${poprz}-15`, sprzedawca: MY, nabywca: PACJENT, netto: 2000, brutto: 2160 }),
    ],
  };
}

/** Poprawne (mod 97) numery NRB do testów. */
const KONTA = {
  [DOSTAWCA.nip]: '61109010140000071219812874',
  [PRAD.nip]: '27114020040000300201355387',
};

/** XML faktury FA(3) z sekcją płatności (jak zwraca GET /invoices/ksef/{numer}). */
function xmlFaktury(f, { konto, termin, zaplacono = false, mpp = false, faktor = '', forma = 6, prefiks = '', opis = '', zalacznik = '' } = {}) {
  const t = (n) => `${prefiks}${n}`;
  const nr = konto === undefined ? KONTA[f.seller.nip] || '' : konto;
  return `<?xml version="1.0" encoding="UTF-8"?>
<${t('Faktura')} xmlns${prefiks ? `:${prefiks.slice(0, -1)}` : ''}="http://crd.gov.pl/wzor/2025/06/25/13775/">
  <${t('Naglowek')}><${t('KodFormularza')} kodSystemowy="FA (3)" wersjaSchemy="1-0E">FA</${t('KodFormularza')}></${t('Naglowek')}>
  <${t('Podmiot1')}><${t('DaneIdentyfikacyjne')}><${t('NIP')}>${f.seller.nip}</${t('NIP')}><${t('Nazwa')}>${f.seller.name.replace(/&/g, '&amp;')}</${t('Nazwa')}></${t('DaneIdentyfikacyjne')}></${t('Podmiot1')}>
  <${t('Fa')}>
    <${t('KodWaluty')}>${f.currency}</${t('KodWaluty')}><${t('P_1')}>${f.issueDate}</${t('P_1')}><${t('P_2')}>${f.invoiceNumber}</${t('P_2')}>
    <${t('P_15')}>${f.grossAmount}</${t('P_15')}>
    <${t('Adnotacje')}><${t('P_16')}>2</${t('P_16')}><${t('P_18A')}>${mpp ? 1 : 2}</${t('P_18A')}></${t('Adnotacje')}>
    <${t('RodzajFaktury')}>VAT</${t('RodzajFaktury')}>
    ${opis ? `<${t('DodatkowyOpis')}><${t('Klucz')}>Uwagi</${t('Klucz')}><${t('Wartosc')}>${opis}</${t('Wartosc')}></${t('DodatkowyOpis')}>` : ''}
    <${t('FaWiersz')}><${t('NrWierszaFa')}>1</${t('NrWierszaFa')}><${t('P_7')}>Rękawiczki nitrylowe &amp; maseczki</${t('P_7')}><${t('P_8A')}>szt.</${t('P_8A')}><${t('P_8B')}>10</${t('P_8B')}><${t('P_9A')}>${(f.netAmount / 10).toFixed(2)}</${t('P_9A')}><${t('P_11')}>${f.netAmount}</${t('P_11')}><${t('P_12')}>23</${t('P_12')}></${t('FaWiersz')}>
    <${t('Platnosc')}>
      ${zaplacono ? `<${t('Zaplacono')}>1</${t('Zaplacono')}><${t('DataZaplaty')}>${f.issueDate}</${t('DataZaplaty')}>` : ''}
      <${t('TerminPlatnosci')}><${t('Termin')}>${termin || f.issueDate}</${t('Termin')}></${t('TerminPlatnosci')}>
      <${t('FormaPlatnosci')}>${forma}</${t('FormaPlatnosci')}>
      ${nr ? `<${t('RachunekBankowy')}><${t('NrRB')}>${nr}</${t('NrRB')}><${t('NazwaBanku')}>Bank &amp; Spółka S.A.</${t('NazwaBanku')}></${t('RachunekBankowy')}>` : ''}
      ${faktor ? `<${t('RachunekBankowyFaktora')}><${t('NrRB')}>${faktor}</${t('NrRB')}></${t('RachunekBankowyFaktora')}>` : ''}
    </${t('Platnosc')}>
  </${t('Fa')}>
  <${t('Stopka')}><${t('Informacje')}><${t('StopkaFaktury')}>Kapitał zakładowy 5 000,00 zł</${t('StopkaFaktury')}></${t('Informacje')}></${t('Stopka')}>
  ${zalacznik ? `<${t('Zalacznik')}><${t('BlokDanych')}><${t('ZNaglowek')}>Harmonogram</${t('ZNaglowek')}><${t('Tekst')}><${t('Akapit')}>${zalacznik}</${t('Akapit')}></${t('Tekst')}></${t('BlokDanych')}></${t('Zalacznik')}>` : ''}
</${t('Faktura')}>`;
}

/** Data/czas z zakresu zapytania → ms (daty wystawienia porównujemy jako północ w Warszawie). */
function wZakresie(f, zakres) {
  const pole = { Issue: 'issueDate', Invoicing: 'invoicingDate', PermanentStorage: 'permanentStorageDate' }[zakres.dateType];
  let v = f[pole];
  if (zakres.dateType === 'Issue') v = F.poczatekMiesiaca(v.slice(0, 7)).replace(/-01T/, `-${v.slice(8, 10)}T`);
  const t = Date.parse(v);
  return t >= Date.parse(zakres.from) && (!zakres.to || t < Date.parse(zakres.to));
}

/**
 * @param {object} o
 * @param {string} [o.token]        poprawny token KSeF
 * @param {string} [o.nip]
 * @param {object[]} [o.faktury]    InvoiceMetadata
 * @param {boolean} [o.rev2=true]   czy środowisko zna GET /auth/rev2/{ref}
 * @param {number} [o.statusyWToku] ile razy status zwraca 100 zanim 200
 * @param {string} [o.certPem]      certyfikat, którym ma być podpisany XAdES
 */
function atrapaKsef(o = {}) {
  const mf = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const mfCert = o.mfCertDer || null; // domyślnie SPKI zamiast certyfikatu (jak przykład w OpenAPI)
  const st = {
    token: o.token || 'ksef-token-123',
    nip: o.nip || MY.nip,
    faktury: o.faktury || fakturyTestowe().lista,
    rev2: o.rev2 !== false,
    statusyWToku: o.statusyWToku ?? 1,
    certPem: o.certPem || null,
    wywolania: [],
    zapytania: [], // ciała /invoices/query/metadata
    challenge: null,
    operacje: new Map(), // ref → { tokenOperacji, ile, blad }
    dostep: new Set(),
    odswiezanie: new Set(),
    licznik: 0,
    wymus429: 0, // ile kolejnych zapytań o faktury ma dostać 429
    wymus401: 0,
    wygasDostep: false, // access token od razu nieważny (wymusza refresh)
    rozmiarStrony: o.rozmiarStrony || 0, // 0 = jak pageSize z zapytania
    xml: o.xml || {}, // ksef → XML faktury (domyślnie generowany z metadanych)
    pobraneXml: [],
    wymus429Xml: 0,
    // certyfikaty KSeF (wnioski z CSR)
    dostepXades: new Set(), // tokeny dostępu z logowania podpisem – tylko one mogą składać wnioski
    daneWniosku: o.daneWniosku || { commonName: 'Jan Kowalski', countryName: 'PL', givenName: 'Jan', surname: 'Kowalski', serialNumber: 'TINPL-1111111111' },
    wnioski: new Map(), // ref → { serial, der, nazwa, ile }
    uniewaznione: [],
    ca: null,
  };

  const odp = (status, cialo, naglowki = {}) =>
    new Response(cialo === undefined ? null : typeof cialo === 'string' ? cialo : JSON.stringify(cialo), {
      status,
      headers: { 'Content-Type': 'application/json', ...naglowki },
    });
  const problem = (status, detail) => odp(status, { title: 'Error', status, detail, errors: [{ code: 21405, description: detail }] });

  async function fetch(url, { method = 'GET', headers = {}, body } = {}) {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/v2/, '');
    st.wywolania.push(`${method} ${p}`);
    const bearer = String(headers.Authorization || '').replace(/^Bearer /, '');
    const nowy = (prefix) => `${prefix}-${++st.licznik}`;

    if (method === 'GET' && p === '/security/public-key-certificates') {
      const spki = mf.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
      return odp(200, [
        { certificate: 'stary', certificateId: 'x', publicKeyId: 'S'.repeat(43) + '=', validFrom: '2020-01-01T00:00:00Z', validTo: '2021-01-01T00:00:00Z', usage: ['KsefTokenEncryption'] },
        { certificate: mfCert || spki, certificateId: 'y', publicKeyId: 'K'.repeat(43) + '=', validFrom: '2024-07-11T12:00:00Z', validTo: '2099-01-01T00:00:00Z', usage: ['KsefTokenEncryption'] },
        { certificate: spki, certificateId: 'z', publicKeyId: 'Z'.repeat(43) + '=', validFrom: '2025-01-01T00:00:00Z', validTo: '2099-01-01T00:00:00Z', usage: ['SymmetricKeyEncryption'] },
      ]);
    }
    if (method === 'POST' && p === '/auth/challenge') {
      const ts = Date.now();
      st.challenge = { challenge: `20261130-CR-${crypto.randomBytes(5).toString('hex').toUpperCase()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}-AB`, timestamp: new Date(ts).toISOString(), timestampMs: ts, clientIp: '127.0.0.1' };
      return odp(200, st.challenge);
    }
    const startOperacji = (blad, xades = false) => {
      const ref = `20261130-AU-${crypto.randomBytes(5).toString('hex').toUpperCase()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}-01`;
      const tokenOperacji = nowy('op');
      st.operacje.set(ref, { tokenOperacji, ile: 0, blad, xades });
      return odp(202, { referenceNumber: ref, authenticationToken: { token: tokenOperacji, validUntil: new Date(Date.now() + 600000).toISOString() } });
    };
    if (method === 'POST' && p === '/auth/ksef-token') {
      const c = JSON.parse(body);
      if (!st.challenge || c.challenge !== st.challenge.challenge) return problem(400, 'Nieprawidłowe wyzwanie autoryzacyjne.');
      if (c.contextIdentifier.type !== 'Nip' || c.contextIdentifier.value !== st.nip) return problem(400, 'Zły kontekst');
      if (c.publicKeyId !== 'K'.repeat(43) + '=') return problem(400, 'Nieznany klucz');
      let jawny = '';
      try {
        jawny = crypto.privateDecrypt({ key: mf.privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(c.encryptedToken, 'base64')).toString();
      } catch (_) {
        return startOperacji({ code: 450, description: 'Uwierzytelnianie zakończone niepowodzeniem z powodu błędnego tokenu', details: ['Nieprawidłowe szyfrowanie tokena'] });
      }
      const ok = jawny === `${st.token}|${st.challenge.timestampMs}`;
      return startOperacji(ok ? null : { code: 450, description: 'Uwierzytelnianie zakończone niepowodzeniem z powodu błędnego tokenu', details: ['Nieprawidłowy token'] });
    }
    if (method === 'POST' && p === '/auth/xades-signature') {
      const xml = String(body);
      if (!/^<\?xml/.test(xml) || !String(headers['Content-Type'] || '').startsWith('application/xml')) return problem(400, 'Nieczytelna treść.');
      const ch = /<Challenge>([^<]+)</.exec(xml);
      if (!st.challenge || !ch || ch[1] !== st.challenge.challenge) return problem(400, 'Nieprawidłowe wyzwanie autoryzacyjne.');
      if (!xml.includes(`<Nip>${st.nip}</Nip>`)) return problem(400, 'Zły kontekst');
      const blad = weryfikujXades(xml, st.certPem);
      return startOperacji(blad ? { code: 460, description: 'Uwierzytelnianie zakończone niepowodzeniem z powodu błędu certyfikatu', details: [blad] } : null, true);
    }
    const mStatus = /^\/auth\/(rev2\/)?([^/]+)$/.exec(p);
    if (method === 'GET' && mStatus && !['challenge', 'sessions'].includes(mStatus[2])) {
      if (mStatus[1] && !st.rev2) return odp(404, '');
      const op = st.operacje.get(mStatus[2]);
      if (!op || op.tokenOperacji !== bearer) return odp(401, { title: 'Unauthorized', status: 401, detail: 'Brak autoryzacji' });
      if (op.blad) return odp(200, { startDate: new Date().toISOString(), authenticationMethodInfo: { category: 'Token', code: 'token', displayName: 'Token' }, status: op.blad });
      const wToku = op.ile++ < st.statusyWToku;
      return odp(200, { startDate: new Date().toISOString(), authenticationMethodInfo: { category: 'Token', code: 'token', displayName: 'Token' }, status: wToku ? { code: 100, description: 'Uwierzytelnianie w toku' } : { code: 200, description: 'Uwierzytelnianie zakończone sukcesem' } });
    }
    if (method === 'POST' && p === '/auth/token/redeem') {
      const op = [...st.operacje.values()].find((x) => x.tokenOperacji === bearer);
      if (!op || op.wykorzystana) return problem(400, 'Tokeny zostały już pobrane.');
      op.wykorzystana = true;
      const a = nowy('acc');
      const r = nowy('ref');
      st.dostep.add(a);
      if (op.xades) st.dostepXades.add(a);
      st.odswiezanie.add(r);
      const wazny = st.wygasDostep ? Date.now() - 1000 : Date.now() + 15 * 60000;
      return odp(200, { accessToken: { token: a, validUntil: new Date(wazny).toISOString() }, refreshToken: { token: r, validUntil: new Date(Date.now() + 7 * 86400000).toISOString() } });
    }
    if (method === 'POST' && p === '/auth/token/refresh') {
      if (!st.odswiezanie.has(bearer)) return odp(401, { title: 'Unauthorized', status: 401, detail: 'Nieważny refresh token' });
      const a = nowy('acc');
      st.dostep.add(a);
      return odp(200, { accessToken: { token: a, validUntil: new Date(Date.now() + 15 * 60000).toISOString() } });
    }
    if (method === 'POST' && p === '/invoices/query/metadata') {
      if (st.wymus429 > 0) {
        st.wymus429--;
        return odp(429, { title: 'Too Many Requests', status: 429, detail: 'Przekroczono limit 20 żądań na godzinę.' }, { 'Retry-After': '120' });
      }
      if (st.wymus401 > 0) {
        st.wymus401--;
        st.dostep.clear();
      }
      if (!st.dostep.has(bearer)) return odp(401, { title: 'Unauthorized', status: 401, detail: 'Token wygasł' });
      const c = JSON.parse(body);
      st.zapytania.push(c);
      if (!['Subject1', 'Subject2'].includes(c.subjectType) || !c.dateRange || !c.dateRange.from) return problem(400, 'Błąd walidacji');
      if (!/[+-]\d{2}:\d{2}$|Z$/.test(c.dateRange.from)) return problem(400, 'Zły format daty');
      const rozmiar = st.rozmiarStrony || Number(u.searchParams.get('pageSize'));
      const strona = Number(u.searchParams.get('pageOffset'));
      const wszystkie = st.faktury
        .filter((f) => (c.subjectType === 'Subject1' ? f.seller.nip === st.nip : f.buyer.identifier.value === st.nip))
        .filter((f) => wZakresie(f, c.dateRange));
      const kawalek = wszystkie.slice(strona * rozmiar, (strona + 1) * rozmiar);
      return odp(200, { hasMore: (strona + 1) * rozmiar < wszystkie.length, isTruncated: false, permanentStorageHwmDate: null, invoices: kawalek });
    }
    const mFaktura = /^\/invoices\/ksef\/(.+)$/.exec(p);
    if (method === 'GET' && mFaktura) {
      if (st.wymus429Xml > 0) {
        st.wymus429Xml--;
        return odp(429, { title: 'Too Many Requests', status: 429, detail: 'Limit 16/min' }, { 'Retry-After': '30' });
      }
      if (!st.dostep.has(bearer)) return odp(401, { title: 'Unauthorized', status: 401, detail: 'Token wygasł' });
      if (!/xml/.test(String(headers.Accept || ''))) return odp(406, { title: 'Not Acceptable', status: 406, detail: 'Accept' });
      const numer = decodeURIComponent(mFaktura[1]);
      const f = st.faktury.find((x) => x.ksefNumber === numer);
      if (!f) return problem(400, `Faktura ${numer} nie istnieje`);
      st.pobraneXml.push(numer);
      return new Response(st.xml[numer] || xmlFaktury(f), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }
    // ---- certyfikaty KSeF
    if (p.startsWith('/certificates')) {
      if (!st.dostep.has(bearer)) return odp(401, { title: 'Unauthorized', status: 401, detail: 'Token wygasł' });
      if (!st.dostepXades.has(bearer)) return problem(400, 'Uwierzytelnienie tokenem KSeF nie pozwala na operacje na certyfikatach.');
    }
    if (method === 'GET' && p === '/certificates/limits') {
      return odp(200, { canRequest: true, enrollment: { remaining: 300, limit: 300 }, certificate: { remaining: 2, limit: 2 } });
    }
    if (method === 'GET' && p === '/certificates/enrollments/data') return odp(200, st.daneWniosku);
    if (method === 'POST' && p === '/certificates/enrollments') {
      const c = JSON.parse(body);
      if (!/^[a-zA-Z0-9_\- ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]{5,100}$/.test(c.certificateName || '')) return problem(400, 'Zła nazwa certyfikatu');
      if (c.certificateType !== 'Authentication') return problem(400, 'Zły typ certyfikatu');
      const wydany = wydajZCsr(st, c.csr);
      if (wydany.blad) return problem(400, wydany.blad);
      const ref = `20261201-CE-${crypto.randomBytes(5).toString('hex').toUpperCase()}-01`;
      st.wnioski.set(ref, { ...wydany, nazwa: c.certificateName, ile: 0 });
      return odp(202, { referenceNumber: ref, timestamp: new Date().toISOString() });
    }
    const mWniosek = /^\/certificates\/enrollments\/([^/]+)$/.exec(p);
    if (method === 'GET' && mWniosek) {
      const w = st.wnioski.get(decodeURIComponent(mWniosek[1]));
      if (!w) return problem(400, 'Nie ma takiego wniosku');
      if (w.ile++ < 1) return odp(200, { requestDate: new Date().toISOString(), status: { code: 100, description: 'Wniosek przyjęty do realizacji' } });
      return odp(200, { requestDate: new Date().toISOString(), status: { code: 200, description: 'Wniosek obsłużony (certyfikat wygenerowany)' }, certificateSerialNumber: w.serial });
    }
    if (method === 'POST' && p === '/certificates/retrieve') {
      const c = JSON.parse(body);
      const lista = [...st.wnioski.values()].filter((w) => (c.certificateSerialNumbers || []).includes(w.serial));
      return odp(200, { certificates: lista.map((w) => ({ certificate: w.der.toString('base64'), certificateName: w.nazwa, certificateSerialNumber: w.serial, certificateType: 'Authentication' })) });
    }
    const mUniewaz = /^\/certificates\/([^/]+)\/revoke$/.exec(p);
    if (method === 'POST' && mUniewaz) {
      const c = JSON.parse(body || '{}');
      st.uniewaznione.push({ serial: decodeURIComponent(mUniewaz[1]), powod: c.revocationReason });
      return new Response(null, { status: 204 });
    }
    return odp(404, { title: 'Not Found', status: 404, detail: `${method} ${p}` });
  }

  return { fetch, stan: st, mf };
}

/**
 * „Centrum certyfikacji KSeF” atrapy: sprawdza CSR (podpis, podmiot = dane do wniosku, klucz EC P-256 / RSA 2048)
 * i wystawia certyfikat openssl-em. Zwraca { serial, der } albo { blad }.
 */
function wydajZCsr(st, csrB64) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'afya-ksef-ca-'));
  if (!st.ca) {
    execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', path.join(d, 'ca.key')]);
    execFileSync('openssl', ['req', '-new', '-x509', '-key', path.join(d, 'ca.key'), '-out', path.join(d, 'ca.crt'), '-days', '30', '-subj', '/C=PL/O=Atrapa KSeF/CN=CCK KSeF TEST']);
    st.ca = { key: path.join(d, 'ca.key'), crt: path.join(d, 'ca.crt') };
  }
  const csr = path.join(d, 'w.csr');
  fs.writeFileSync(csr, `-----BEGIN CERTIFICATE REQUEST-----\n${String(csrB64).match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE REQUEST-----\n`);
  try {
    execFileSync('openssl', ['req', '-in', csr, '-verify', '-noout'], { stdio: 'ignore' });
  } catch (_) {
    return { blad: 'Nieprawidłowy podpis CSR' };
  }
  const tekst = execFileSync('openssl', ['req', '-in', csr, '-noout', '-text']).toString();
  if (!/ASN1 OID: prime256v1|Public-Key: \(2048 bit\)/.test(tekst)) return { blad: 'Niedozwolony typ klucza' };
  const podmiot = execFileSync('openssl', ['req', '-in', csr, '-noout', '-subject', '-nameopt', 'sep_comma_plus,utf8,sname']).toString();
  const oczekiwane = Object.entries({ CN: st.daneWniosku.commonName, SN: st.daneWniosku.surname, GN: st.daneWniosku.givenName, C: st.daneWniosku.countryName, serialNumber: st.daneWniosku.serialNumber })
    .filter(([, v]) => v)
    .every(([k, v]) => podmiot.includes(`${k}=${v}`));
  if (!oczekiwane) return { blad: `Dane w CSR różnią się od danych do wniosku: ${podmiot.trim()}` };
  const serial = crypto.randomBytes(8).toString('hex').toUpperCase().replace(/^0/, '1');
  const crt = path.join(d, 'w.crt');
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', st.ca.crt, '-CAkey', st.ca.key, '-set_serial', `0x${serial}`, '-days', '730', '-out', crt, '-outform', 'DER'], { stdio: 'ignore' });
  return { serial, der: fs.readFileSync(crt) };
}

/** Weryfikacja XAdES jak po stronie KSeF (uproszczona): skróty referencji, podpis, certyfikat. */
function weryfikujXades(xml, certPem) {
  const { DOMParser } = require('@xmldom/xmldom');
  const { SignedXml, ExclusiveCanonicalization } = require('xml-crypto');
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const DS = 'http://www.w3.org/2000/09/xmldsig#';
  const podpis = doc.getElementsByTagNameNS(DS, 'Signature')[0];
  if (!podpis) return 'Brak podpisu';
  const certB64 = doc.getElementsByTagNameNS(DS, 'X509Certificate')[0].textContent;
  const cert = new crypto.X509Certificate(Buffer.from(certB64, 'base64'));
  if (certPem && !cert.raw.equals(new crypto.X509Certificate(certPem).raw)) return 'Inny certyfikat';
  const alg = doc.getElementsByTagNameNS(DS, 'SignatureMethod')[0].getAttribute('Algorithm');
  if (/rsa-sha256$/.test(alg)) {
    const sx = new SignedXml({ publicCert: cert.toString(), getCertFromKeyInfo: () => cert.toString() });
    sx.loadSignature(podpis);
    try {
      return sx.checkSignature(xml) ? null : 'Nieprawidłowy podpis';
    } catch (err) {
      return `Nieprawidłowy podpis: ${err.message}`;
    }
  }
  // EC: xml-crypto nie zna ecdsa – liczymy skróty i weryfikujemy R||S sami
  const c14n = (n) => new ExclusiveCanonicalization().process(n, {}).toString();
  const sha = (t) => crypto.createHash('sha256').update(t).digest('base64');
  const signedInfo = doc.getElementsByTagNameNS(DS, 'SignedInfo')[0];
  const refy = signedInfo.getElementsByTagNameNS(DS, 'Reference');
  const sp = doc.getElementsByTagNameNS('http://uri.etsi.org/01903/v1.3.2#', 'SignedProperties')[0];
  const korzen = doc.documentElement.cloneNode(true);
  korzen.removeChild(korzen.getElementsByTagNameNS(DS, 'Signature')[0]);
  const wartosc = (r) => r.getElementsByTagNameNS(DS, 'DigestValue')[0].textContent;
  if (wartosc(refy[0]) !== sha(c14n(korzen))) return 'Zły skrót dokumentu';
  if (wartosc(refy[1]) !== sha(c14n(sp))) return 'Zły skrót SignedProperties';
  const sv = Buffer.from(doc.getElementsByTagNameNS(DS, 'SignatureValue')[0].textContent, 'base64');
  const ok = crypto.verify('sha256', Buffer.from(c14n(signedInfo)), { key: cert.publicKey, dsaEncoding: 'ieee-p1363' }, sv);
  return ok ? null : 'Nieprawidłowy podpis EC';
}

module.exports = { atrapaKsef, certyfikat, faktura, fakturyTestowe, weryfikujXades, xmlFaktury, KONTA, MY, PACJENT, DOSTAWCA, PRAD };
