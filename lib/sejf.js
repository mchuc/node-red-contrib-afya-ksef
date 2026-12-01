/**
 * Sejf na dane logowania do KSeF (token albo certyfikat + klucz prywatny).
 *
 * Plik `<userDir>/afya-ksef/<id-węzła>-sejf.json` (prawa 0600) zawiera tylko szyfrogram:
 * klucz z hasła przez scrypt (N=2^15, r=8, p=1, sól 16 B), szyfrowanie AES-256-GCM (IV 12 B, znacznik 16 B).
 * Hasła sejfu nie zapisujemy nigdzie – po starcie Node-RED sejf jest zamknięty, aż ktoś poda hasło
 * (strona WWW węzła). Otwarty sejf trzyma dane tylko w pamięci procesu; przeżywa ponowne wdrożenie
 * przepływu (deploy), ale nie restart Node-RED ani komputera.
 *
 * W sejfie jest też losowy klucz danych (32 B). Nim – przez HKDF-SHA256 – szyfrujemy pliki z fakturami
 * (dziennik, odhaczenia, XML faktur): AES-256-GCM, IV 12 B, AAD = nazwa pliku. Zamknięty sejf = nieczytelne faktury.
 * Zmiana hasła nie zmienia klucza danych (pliki nie są szyfrowane od nowa).
 * (C) 2026 Marcin Chuć · MIT
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const WERSJA = 1;
const KDF = { N: 1 << 15, r: 8, p: 1 };
const MAXMEM = 64 * 1024 * 1024;
const AAD = Buffer.from('afya-ksef-sejf:v1');
const MIN_HASLO = 10;
const MAGIA = Buffer.from('AFYA-KSEF-DANE1\n'); // nagłówek zaszyfrowanego pliku danych
const AAD_DANYCH = 'afya-ksef-dane:v1:';
const INFO_HKDF = Buffer.from('afya-ksef-pliki:v1');

/** Otwarte sejfy w tym procesie: plik → { odcisk, dane } (żeby deploy nie zamykał sejfu). */
const otwarte = new Map();

const blad = (tekst, kod) => Object.assign(new Error(tekst), { kod });

function wyprowadzKlucz(haslo, sol, kdf = KDF) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(Buffer.from(String(haslo), 'utf8'), sol, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: MAXMEM }, (err, klucz) =>
      err ? reject(err) : resolve(klucz),
    ),
  );
}

/** Sprawdza hasło sejfu: co najmniej 10 znaków. */
function sprawdzHaslo(haslo) {
  if (typeof haslo !== 'string' || [...haslo].length < MIN_HASLO) throw blad(`Hasło do sejfu musi mieć co najmniej ${MIN_HASLO} znaków.`, 'HASLO');
}

/** Jawny opis zawartości (bez sekretów): czym logujemy, czy jest token, dane certyfikatu. */
function opisDanych(dane) {
  const opis = { metoda: dane.metoda, token: !!dane.token };
  if (dane.cert) {
    try {
      const x509 = new crypto.X509Certificate(dane.cert);
      Object.assign(opis, {
        podmiot: x509.subject.replace(/\n/g, ', '),
        waznyDo: new Date(x509.validTo).toISOString(),
        odcisk: x509.fingerprint256,
        kluczZSejfu: !!dane.kluczZSejfu,
      });
    } catch (_) {
      /* opis bez certyfikatu */
    }
  }
  return opis;
}

/**
 * Sprawdza, co idzie do sejfu: token KSeF albo certyfikat z pasującym kluczem prywatnym.
 * @returns {{ metoda: 'token'|'cert', token?, cert?, klucz?, hasloKlucza?, opis }}
 */
function sprawdzDane(dane = {}) {
  if (dane.metoda === 'token') {
    const token = String(dane.token || '').trim();
    if (token.length < 20 || /\s/.test(token)) throw blad('Wklej cały token KSeF (bez spacji).', 'DANE');
    const wynik = { metoda: 'token', token };
    return { ...wynik, opis: opisDanych(wynik) };
  }
  if (dane.metoda === 'cert') {
    const cert = String(dane.cert || '').trim();
    const klucz = String(dane.klucz || '').trim();
    const hasloKlucza = String(dane.hasloKlucza || '');
    let x509;
    let kluczPrywatny;
    try {
      x509 = new crypto.X509Certificate(cert);
    } catch (_) {
      throw blad('To nie jest certyfikat (.crt / .pem).', 'DANE');
    }
    try {
      kluczPrywatny = crypto.createPrivateKey(hasloKlucza ? { key: klucz, passphrase: hasloKlucza } : { key: klucz });
    } catch (_) {
      throw blad('Nie da się odczytać klucza prywatnego – zły plik .key albo hasło klucza.', 'DANE');
    }
    if (!x509.checkPrivateKey(kluczPrywatny)) throw blad('Klucz prywatny nie pasuje do certyfikatu.', 'DANE');
    const wynik = { metoda: 'cert', cert, klucz, hasloKlucza };
    return { ...wynik, opis: opisDanych(wynik) };
  }
  throw blad('Wybierz token albo certyfikat.', 'DANE');
}

async function zaszyfruj(dane, haslo, opis) {
  const sol = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const klucz = await wyprowadzKlucz(haslo, sol);
  const szyfr = crypto.createCipheriv('aes-256-gcm', klucz, iv);
  szyfr.setAAD(AAD);
  const jawne = Buffer.from(JSON.stringify(dane), 'utf8');
  const szyfrogram = Buffer.concat([szyfr.update(jawne), szyfr.final()]);
  jawne.fill(0);
  klucz.fill(0);
  return {
    sejf: 'afya-ksef',
    wersja: WERSJA,
    kdf: { alg: 'scrypt', ...KDF, sol: sol.toString('base64') },
    szyfr: 'aes-256-gcm',
    iv: iv.toString('base64'),
    znacznik: szyfr.getAuthTag().toString('base64'),
    dane: szyfrogram.toString('base64'),
    opis, // jawne: metoda, podmiot i ważność certyfikatu (bez sekretów) – do strony przy zamkniętym sejfie
    utworzono: new Date().toISOString(),
  };
}

async function odszyfruj(plik, haslo) {
  if (!plik || plik.sejf !== 'afya-ksef' || plik.wersja !== WERSJA || plik.szyfr !== 'aes-256-gcm' || !plik.kdf || plik.kdf.alg !== 'scrypt') {
    throw blad('Nieznany format pliku sejfu.', 'PLIK');
  }
  const kdf = { N: Number(plik.kdf.N), r: Number(plik.kdf.r), p: Number(plik.kdf.p) };
  if (!(kdf.N >= 1 << 14 && kdf.N <= 1 << 20 && kdf.r >= 8 && kdf.r <= 16 && kdf.p >= 1 && kdf.p <= 4)) throw blad('Nieznany format pliku sejfu.', 'PLIK');
  const klucz = await wyprowadzKlucz(haslo, Buffer.from(plik.kdf.sol, 'base64'), kdf);
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', klucz, Buffer.from(plik.iv, 'base64'));
    d.setAAD(AAD);
    d.setAuthTag(Buffer.from(plik.znacznik, 'base64'));
    const jawne = Buffer.concat([d.update(Buffer.from(plik.dane, 'base64')), d.final()]);
    const dane = JSON.parse(jawne.toString('utf8'));
    jawne.fill(0);
    return dane;
  } catch (_) {
    throw blad('Nieprawidłowe hasło do sejfu.', 'HASLO');
  } finally {
    klucz.fill(0);
  }
}

/** Zapis atomowy z prawami 0600 (tylko właściciel procesu Node-RED). */
function zapiszPlik(plik, zawartosc) {
  fs.mkdirSync(path.dirname(plik), { recursive: true });
  const tymczasowy = `${plik}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tymczasowy, Buffer.isBuffer(zawartosc) ? zawartosc : JSON.stringify(zawartosc, null, 1), { mode: 0o600 });
  fs.renameSync(tymczasowy, plik);
  try {
    fs.chmodSync(plik, 0o600);
  } catch (_) {
    /* system bez chmod – trudno */
  }
}

function czytajPlik(plik) {
  try {
    return JSON.parse(fs.readFileSync(plik, 'utf8'));
  } catch (_) {
    return null;
  }
}

const odcisk = (zawartosc) => crypto.createHash('sha256').update(JSON.stringify(zawartosc)).digest('hex');

/** Losowy klucz danych – trzymany tylko w sejfie. */
const nowyKluczDanych = () => crypto.randomBytes(32).toString('base64');

/** Klucz do plików z fakturami: HKDF-SHA256 z klucza danych z sejfu. */
function kluczPlikow(kluczDanych) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(kluczDanych), 'base64'), Buffer.alloc(0), INFO_HKDF, 32));
}
const aadPliku = (plik) => Buffer.from(AAD_DANYCH + path.basename(plik), 'utf8');

/**
 * Sejf jednego węzła.
 *   stan()  → 'brak' | 'zamkniety' | 'otwarty'
 *   opis()  → jawne dane z pliku (metoda, certyfikat: podmiot, ważność) albo null
 *   dane()  → { metoda, token | cert, klucz, hasloKlucza, kluczDanych, rachunek? } gdy otwarty, inaczej null
 */
function utworzSejf(plik) {
  const pamiec = () => {
    const o = otwarte.get(plik);
    const z = czytajPlik(plik);
    // plik zmieniony albo usunięty poza sejfem – zapominamy otwarte dane
    if (o && (!z || odcisk(z) !== o.odcisk)) {
      otwarte.delete(plik);
      return null;
    }
    return o || null;
  };
  return {
    plik,
    stan() {
      if (!fs.existsSync(plik)) return 'brak';
      return pamiec() ? 'otwarty' : 'zamkniety';
    },
    opis() {
      const z = czytajPlik(plik);
      return z ? { ...(z.opis || {}), utworzono: z.utworzono || null } : null;
    },
    dane() {
      const o = pamiec();
      return o ? o.dane : null;
    },
    /** Nowy sejf (tylko gdy go nie ma). Od razu otwarty. */
    async utworz(daneWejsciowe, haslo) {
      if (fs.existsSync(plik)) throw blad('Sejf już istnieje.', 'ISTNIEJE');
      sprawdzHaslo(haslo);
      const { opis, ...dane } = sprawdzDane(daneWejsciowe);
      dane.kluczDanych = nowyKluczDanych();
      if (/^\d{26}$/.test(String(daneWejsciowe.rachunek || ''))) dane.rachunek = daneWejsciowe.rachunek; // konto do pliku przelewów
      const zawartosc = await zaszyfruj(dane, haslo, opis);
      zapiszPlik(plik, zawartosc);
      otwarte.set(plik, { odcisk: odcisk(zawartosc), dane });
      return opis;
    },
    async otworz(haslo) {
      const z = czytajPlik(plik);
      if (!z) throw blad('Nie ma sejfu.', 'BRAK');
      const dane = await odszyfruj(z, haslo);
      if (!dane.kluczDanych) {
        // sejf sprzed szyfrowania faktur – dokładamy klucz danych (mamy hasło)
        dane.kluczDanych = nowyKluczDanych();
        const zawartosc = await zaszyfruj(dane, haslo, z.opis);
        zawartosc.utworzono = z.utworzono || zawartosc.utworzono;
        zapiszPlik(plik, zawartosc);
        otwarte.set(plik, { odcisk: odcisk(zawartosc), dane });
        return dane;
      }
      otwarte.set(plik, { odcisk: odcisk(z), dane });
      return dane;
    },
    zamknij() {
      otwarte.delete(plik);
    },
    async zmienHaslo(stare, nowe) {
      sprawdzHaslo(nowe);
      const z = czytajPlik(plik);
      if (!z) throw blad('Nie ma sejfu.', 'BRAK');
      const dane = await odszyfruj(z, stare);
      const zawartosc = await zaszyfruj(dane, nowe, z.opis);
      zawartosc.utworzono = z.utworzono || zawartosc.utworzono;
      zapiszPlik(plik, zawartosc);
      otwarte.set(plik, { odcisk: odcisk(zawartosc), dane });
    },
    /** Sprawdza hasło (odszyfrowuje plik) – np. przed wnioskiem o certyfikat. Zwraca dane z pliku. */
    async weryfikuj(haslo) {
      const z = czytajPlik(plik);
      if (!z) throw blad('Nie ma sejfu.', 'BRAK');
      return odszyfruj(z, haslo);
    },
    /** Nowa zawartość (np. certyfikat z kluczem z sejfu) – zaszyfrowana tym samym hasłem. */
    async zastap(haslo, noweDane) {
      const z = czytajPlik(plik);
      if (!z) throw blad('Nie ma sejfu.', 'BRAK');
      const stare = await odszyfruj(z, haslo);
      // klucz danych i konto do przelewów zostają – zaszyfrowane faktury dalej się otwierają
      const dane = { ...noweDane, kluczDanych: stare.kluczDanych || noweDane.kluczDanych || nowyKluczDanych() };
      if (stare.rachunek && !('rachunek' in noweDane)) dane.rachunek = stare.rachunek;
      const zawartosc = await zaszyfruj(dane, haslo, opisDanych(dane));
      zawartosc.utworzono = z.utworzono || zawartosc.utworzono;
      zawartosc.zmieniono = new Date().toISOString();
      zapiszPlik(plik, zawartosc);
      otwarte.set(plik, { odcisk: odcisk(zawartosc), dane });
      return zawartosc.opis;
    },
    /** Konto, z którego płacimy (plik przelewów) – w sejfie; '' usuwa. */
    async ustawRachunek(haslo, rachunek) {
      const z = czytajPlik(plik);
      if (!z) throw blad('Nie ma sejfu.', 'BRAK');
      const dane = await odszyfruj(z, haslo);
      if (rachunek) {
        if (!/^\d{26}$/.test(String(rachunek))) throw blad('Konto musi mieć 26 cyfr (NRB).', 'DANE');
        dane.rachunek = String(rachunek);
      } else delete dane.rachunek;
      const zawartosc = await zaszyfruj(dane, haslo, z.opis);
      zawartosc.utworzono = z.utworzono || zawartosc.utworzono;
      zawartosc.zmieniono = new Date().toISOString();
      zapiszPlik(plik, zawartosc);
      otwarte.set(plik, { odcisk: odcisk(zawartosc), dane });
    },
    /** Usuwa sejf – tylko z poprawnym hasłem. */
    async usun(haslo) {
      const z = czytajPlik(plik);
      if (!z) throw blad('Nie ma sejfu.', 'BRAK');
      await odszyfruj(z, haslo);
      otwarte.delete(plik);
      fs.rmSync(plik, { force: true });
    },
    /**
     * Plik z fakturami zaszyfrowany kluczem danych z sejfu (atomowo, 0600). Sejf musi być otwarty.
     * @param {string} plikDanych
     * @param {string|Buffer} tresc
     */
    zapiszZaszyfrowany(plikDanych, tresc) {
      const o = pamiec();
      if (!o || !o.dane.kluczDanych) throw blad('Sejf jest zamknięty.', 'ZAMKNIETY');
      const klucz = kluczPlikow(o.dane.kluczDanych);
      const iv = crypto.randomBytes(12);
      const szyfr = crypto.createCipheriv('aes-256-gcm', klucz, iv);
      szyfr.setAAD(aadPliku(plikDanych));
      const jawne = Buffer.isBuffer(tresc) ? tresc : Buffer.from(String(tresc), 'utf8');
      const szyfrogram = Buffer.concat([szyfr.update(jawne), szyfr.final()]);
      klucz.fill(0);
      zapiszPlik(plikDanych, Buffer.concat([MAGIA, iv, szyfr.getAuthTag(), szyfrogram]));
    },
    /** Odszyfrowany plik z fakturami (tekst) albo null, gdy go nie ma. Błąd, gdy sejf zamknięty albo plik obcy / uszkodzony. */
    czytajZaszyfrowany(plikDanych) {
      const o = pamiec();
      if (!o || !o.dane.kluczDanych) throw blad('Sejf jest zamknięty.', 'ZAMKNIETY');
      let b;
      try {
        b = fs.readFileSync(plikDanych);
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
      const n = MAGIA.length;
      if (b.length < n + 28 || !b.subarray(0, n).equals(MAGIA)) throw blad(`Nieznany format pliku ${path.basename(plikDanych)}.`, 'PLIK');
      const klucz = kluczPlikow(o.dane.kluczDanych);
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', klucz, b.subarray(n, n + 12));
        d.setAAD(aadPliku(plikDanych));
        d.setAuthTag(b.subarray(n + 12, n + 28));
        return Buffer.concat([d.update(b.subarray(n + 28)), d.final()]).toString('utf8');
      } catch (_) {
        throw blad(`Plik ${path.basename(plikDanych)} nie pasuje do sejfu (inny sejf albo uszkodzony).`, 'PLIK');
      } finally {
        klucz.fill(0);
      }
    },
  };
}

module.exports = { utworzSejf, sprawdzDane, sprawdzHaslo, opisDanych, MIN_HASLO, _otwarte: otwarte };
