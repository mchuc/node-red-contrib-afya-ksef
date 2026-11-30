/**
 * AFYA KSeF – revenue and cost invoices of the month from KSeF (Polish National e-Invoice System),
 * new invoices as ready-made SMS text, and a web page with both journals.
 * (C) 2026 Marcin Chuć · MIT
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { KlientKsef, poprawnyNip } = require('./lib/ksef');
const { opisCertyfikatu } = require('./lib/xades');
const { czytajPlatnosc } = require('./lib/platnosc');
const F = require('./lib/faktury');
const { zarejestrujStrone, normalizujSciezke } = require('./lib/strona');

const MIESIECY_HISTORII = 13; // tyle miesięcy dziennika trzymamy w pliku stanu (i na stronie)
const MAKS_XML = 12; // tyle faktur kosztowych (XML → konto do przelewu) pobieramy przy jednym sprawdzeniu
const PONOW_BLAD_MS = 24 * 3600 * 1000; // nieudane pobranie XML ponawiamy po dobie
const CACHE_XML_MS = 30 * 24 * 3600 * 1000; // pobrane XML faktur trzymamy na dysku przez 30 dni
const NUMER_KSEF = /^[0-9A-Za-z-]{20,64}$/;

function wczytajStan(plik) {
  try {
    return JSON.parse(fs.readFileSync(plik, 'utf8'));
  } catch (_) {
    return null;
  }
}

function zapiszStan(plik, stan) {
  fs.mkdirSync(path.dirname(plik), { recursive: true });
  fs.writeFileSync(plik, JSON.stringify(stan));
}

/** Najnowsza faktura wg daty otrzymania w KSeF (do msg.test). */
function najnowsza(lista) {
  return lista.reduce((a, b) => ((b.otrzymana || '') >= (a.otrzymana || '') ? b : a));
}

const godzina = (ms) => new Date(ms).toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit' });

module.exports = function (RED) {
  function AfyaKsefNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const nip = String(config.nip || '').replace(/[\s-]/g, '');
    const srodowisko = ['prod', 'demo', 'test'].includes(config.srodowisko) ? config.srodowisko : 'prod';
    const metoda = config.metoda === 'cert' ? 'cert' : 'token';
    const tryb = ['netto', 'brutto', 'oba'].includes(config.kwoty) ? config.kwoty : 'netto';
    const typDaty = config.typDaty === 'PermanentStorage' ? 'PermanentStorage' : 'Issue';
    const poprzedni = config.poprzedni !== false;
    const wysylajPrzychody = config.przychody !== false;
    const wysylajKoszty = config.koszty !== false;
    const bezPl = !!config.bezPl;
    const przelewy = config.przelewy !== false;
    const trybPrzelewu = config.kwotaPrzelewu === 'netto' ? 'netto' : 'brutto';
    const separator = config.separator === ',' ? ',' : '.';
    const doklejka = config.zSuma ? ' | %miesiac%: %suma%' : '';
    const szablonP = (config.szablonPrzychody || F.DOMYSLNY_SZABLON_PRZYCHODU) + doklejka;
    const szablonK = (config.szablonKoszty || F.DOMYSLNY_SZABLON_KOSZTU) + doklejka;
    // Widziane faktury i dziennik miesięcy – przetrwają restart Node-RED (bez duplikatów SMS)
    const katalog = path.join(RED.settings.userDir || process.cwd(), 'afya-ksef');
    const plikStanu = path.join(katalog, `${node.id}.json`);
    // „Zapłacona” zaznaczane na stronie – osobny plik, żeby sprawdzenie KSeF go nie nadpisało
    const plikZaplaconych = path.join(katalog, `${node.id}-zaplacone.json`);
    // XML faktur – cache na 30 dni (podgląd / PDF / pobieranie bez pytania KSeF)
    const katalogXml = path.join(katalog, `${node.id}-xml`);
    const plikXml = (ksef) => path.join(katalogXml, `${ksef}.xml`);
    const zakres = config.scope === 'flow' ? 'flow' : 'global';
    const { key: zmienna, store: magazyn } = RED.util.parseContextStore(String(config.variableName || '').trim());
    let trwa = false;
    let klient = null;
    let blokadaDo = 0; // po 429 nie pytamy KSeF do tej chwili

    // Ostatni dziennik (strona + start po restarcie)
    const zapisany = wczytajStan(plikStanu) || {};
    const ostatni = {
      miesiace: zapisany.nip === nip && zapisany.srodowisko === srodowisko ? zapisany.miesiace || {} : {},
      firma: zapisany.nip === nip ? zapisany.firma || '' : '',
      nip,
      srodowisko,
      tryb,
      typDaty,
      przelewy,
      trybPrzelewu,
      separator,
      metoda,
      czas: zapisany.nip === nip ? zapisany.aktualizacja || null : null,
      blad: null,
      czasBledu: null,
      zaplacone: wczytajStan(plikZaplaconych) || {},
    };

    /** XML z cache (młodszy niż 30 dni) albo null. */
    function xmlZCache(ksef) {
      try {
        const st = fs.statSync(plikXml(ksef));
        if (Date.now() - st.mtimeMs > CACHE_XML_MS) return null;
        return fs.readFileSync(plikXml(ksef), 'utf8');
      } catch (_) {
        return null;
      }
    }
    function zapiszXml(ksef, xml) {
      try {
        fs.mkdirSync(katalogXml, { recursive: true });
        fs.writeFileSync(plikXml(ksef), xml);
      } catch (err) {
        node.warn(`Cannot cache invoice XML: ${err.message}`);
      }
    }
    function sprzatnijXml() {
      try {
        for (const plik of fs.readdirSync(katalogXml)) {
          const pelna = path.join(katalogXml, plik);
          if (Date.now() - fs.statSync(pelna).mtimeMs > CACHE_XML_MS) fs.rmSync(pelna, { force: true });
        }
      } catch (_) {
        /* brak katalogu – nic do sprzątania */
      }
    }
    /** XML faktury: z cache, a gdy go nie ma – z KSeF (i do cache). */
    async function xmlFaktury(ksef) {
      if (!NUMER_KSEF.test(String(ksef))) throw new Error('nieprawidłowy numer KSeF');
      const zCache = xmlZCache(ksef);
      if (zCache) return { xml: zCache, zCache: true };
      const xml = await dajKlienta().pobierzFakture(ksef);
      zapiszXml(ksef, xml);
      return { xml, zCache: false };
    }
    /** Zaznaczenie / odznaczenie „zapłacona” ze strony. */
    function oznaczZaplacona(ksef, zaplacona) {
      if (!NUMER_KSEF.test(String(ksef))) throw new Error('nieprawidłowy numer KSeF');
      const z = { ...ostatni.zaplacone };
      if (zaplacona) z[ksef] = { czas: new Date().toISOString() };
      else delete z[ksef];
      zapiszStan(plikZaplaconych, z);
      ostatni.zaplacone = z;
    }

    if (!poprawnyNip(nip)) node.status({ fill: 'red', shape: 'ring', text: 'set the company NIP' });

    let zamknijStrone = null;
    if (config.strona) {
      const sciezka = normalizujSciezke(config.sciezka || 'afya/ksef');
      try {
        if (!sciezka) throw new Error(`invalid page path "${config.sciezka}"`);
        const { hasloStrony = '', tokenStrony = '' } = node.credentials || {};
        zamknijStrone = zarejestrujStrone(RED, node, {
          sciezka,
          haslo: hasloStrony,
          token: String(tokenStrony).trim(),
          tytul: String(config.tytulStrony || '').trim(),
          nazwa: config.name || '',
          stan: () => ostatni,
          xml: xmlFaktury,
          oznacz: oznaczZaplacona,
        });
        if (poprawnyNip(nip)) node.status({ fill: 'grey', shape: 'ring', text: `page ${sciezka}` });
        if (!hasloStrony && !tokenStrony) node.warn(`Page ${sciezka} is off until a page password or token is set`);
      } catch (err) {
        node.status({ fill: 'red', shape: 'ring', text: `page: ${err.message}`.slice(0, 60) });
        node.error(`KSeF page: ${err.message}`);
      }
    }

    node.on('close', (removed, done) => {
      if (zamknijStrone) zamknijStrone();
      done();
    });

    /** Klient KSeF tworzony raz (token dostępu i refresh token żyją między sprawdzeniami). */
    function dajKlienta() {
      if (klient) return klient;
      const c = node.credentials || {};
      klient = new KlientKsef({
        srodowisko,
        nip,
        metoda,
        token: c.token,
        cert: c.cert,
        klucz: c.klucz,
        hasloKlucza: c.hasloKlucza,
        identyfikator: config.identyfikator,
      });
      return klient;
    }

    node.on('input', async (msg, send, done) => {
      if (trwa) {
        node.warn('Previous KSeF check is still running – skipped');
        return done();
      }
      trwa = true;
      const czas = new Date().toISOString();

      try {
        if (Date.now() < blokadaDo) {
          throw new Error(`KSeF: limit zapytań – następna próba po ${godzina(blokadaDo)}`);
        }
        node.status({ fill: 'blue', shape: 'dot', text: 'checking KSeF…' });
        const k = dajKlienta();

        const biezacy = F.miesiacChwili(Date.now());
        const doSprawdzenia = poprzedni ? [F.przesunMiesiac(biezacy, -1), biezacy] : [biezacy];
        const pobrane = new Map(); // ksef → wiersz
        let firma = '';
        let zapytan = 0;
        for (const m of doSprawdzenia) {
          const od = F.poczatekMiesiaca(m);
          const doDaty = m === biezacy ? undefined : F.poczatekMiesiaca(F.przesunMiesiac(m, 1));
          for (const [podmiot, rodzaj] of [['Subject1', 'przychod'], ['Subject2', 'koszt']]) {
            const wynik = await k.faktury({ podmiot, typDaty, od, do: doDaty });
            zapytan += wynik.zapytan;
            for (const f of wynik.faktury) {
              if (!firma) firma = (rodzaj === 'przychod' ? (f.seller || {}).name : (f.buyer || {}).name) || '';
              pobrane.set(`${rodzaj}:${f.ksefNumber}`, F.normalizuj(f, rodzaj, typDaty));
            }
          }
        }
        const wszystkie = [...pobrane.values()].filter((f) => doSprawdzenia.includes(f.miesiac));

        const stan = wczytajStan(plikStanu) || {};
        const zgodny = stan.nip === nip && stan.srodowisko === srodowisko;
        const pierwszyOdczyt = !zgodny || !Array.isArray(stan.widziane);
        // Pierwszy odczyt tylko zapamiętuje faktury – bez zasypania SMS-ami całym miesiącem
        const widziane = new Set(pierwszyOdczyt ? wszystkie.map((f) => f.ksef) : stan.widziane);
        let nowe = wszystkie.filter((f) => !widziane.has(f.ksef));
        if (msg.test && !nowe.length) {
          const naTest = [];
          const p = wszystkie.filter((f) => f.rodzaj === 'przychod');
          const ko = wszystkie.filter((f) => f.rodzaj === 'koszt');
          if (wysylajPrzychody && p.length) naTest.push(najnowsza(p));
          if (wysylajKoszty && ko.length) naTest.push(najnowsza(ko));
          nowe = naTest;
        }

        // Dane do przelewu (konto, termin, MPP) z XML faktur kosztowych – każdą fakturę pobieramy raz,
        // najpierw nowe, potem najnowsze; limit KSeF to 16 faktur na minutę i 64 na godzinę
        const platnosci = zgodny ? { ...(stan.platnosci || {}) } : {};
        let pobranoFaktur = 0;
        if (przelewy) {
          const doPobrania = wszystkie
            .filter((f) => f.rodzaj === 'koszt')
            .filter((f) => !platnosci[f.ksef] || (platnosci[f.ksef].blad && Date.now() - Date.parse(platnosci[f.ksef].pobrano) > PONOW_BLAD_MS))
            .sort((a, b) => (nowe.includes(b) ? 1 : 0) - (nowe.includes(a) ? 1 : 0) || (b.otrzymana || '').localeCompare(a.otrzymana || ''))
            .slice(0, MAKS_XML);
          for (const f of doPobrania) {
            try {
              const xml = xmlZCache(f.ksef) || (await k.pobierzFakture(f.ksef));
              zapiszXml(f.ksef, xml);
              platnosci[f.ksef] = { ...czytajPlatnosc(xml), pobrano: czas };
              pobranoFaktur++;
            } catch (err) {
              if (err.status === 429) break; // reszta przy następnym sprawdzeniu
              platnosci[f.ksef] = { blad: err.message, pobrano: czas };
            }
          }
        }
        // sprzedaż: termin i konto tylko z XML, który już jest w cache (np. po otwarciu podglądu) – bez pobierania
        wszystkie
          .filter((f) => f.rodzaj === 'przychod' && !platnosci[f.ksef])
          .forEach((f) => {
            const xml = xmlZCache(f.ksef);
            if (!xml) return;
            try {
              platnosci[f.ksef] = { ...czytajPlatnosc(xml), pobrano: czas };
            } catch (_) {
              /* nieczytelny XML – pomijamy */
            }
          });
        const zaplacone = wczytajStan(plikZaplaconych) || {};
        ostatni.zaplacone = zaplacone;
        wszystkie.forEach((f) => {
          const p = platnosci[f.ksef];
          if (p && (przelewy || f.rodzaj === 'przychod')) f.platnosc = p.blad ? { blad: p.blad } : p;
          f.zaplacona = !!(zaplacone[f.ksef] || (f.platnosc && f.platnosc.zaplacono));
          if (zaplacone[f.ksef]) f.oznaczonaZaplacona = zaplacone[f.ksef].czas;
        });
        sprzatnijXml();

        // Dziennik: sprawdzone miesiące od nowa, starsze zostają (do 13 miesięcy wstecz)
        const miesiace = zgodny && stan.typDaty === typDaty ? { ...(stan.miesiace || {}) } : {};
        for (const m of doSprawdzenia) {
          const zMiesiaca = wszystkie.filter((f) => f.miesiac === m);
          miesiace[m] = F.dziennik(m, zMiesiaca.filter((f) => f.rodzaj === 'przychod'), zMiesiaca.filter((f) => f.rodzaj === 'koszt'));
        }
        Object.keys(miesiace)
          .sort()
          .slice(0, -MIESIECY_HISTORII)
          .forEach((m) => delete miesiace[m]);
        wszystkie.forEach((f) => widziane.add(f.ksef));
        const wDzienniku = new Set(Object.values(miesiace).flatMap((d) => [...d.przychody, ...d.koszty].map((f) => f.ksef)));
        firma = firma || (zgodny && stan.firma) || '';

        zapiszStan(plikStanu, {
          nip,
          srodowisko,
          typDaty,
          firma,
          widziane: [...widziane].filter((x) => wDzienniku.has(x)),
          platnosci: Object.fromEntries(Object.entries(platnosci).filter(([x]) => wDzienniku.has(x))),
          miesiace,
          aktualizacja: czas,
        });
        Object.assign(ostatni, { miesiace, firma, czas });

        // Teksty SMS: przychody i koszty osobno (inne szablony) + oba razem w „tekst”
        const tekstDla = (szablon) => (f) =>
          F.tekstSms(szablon, F.polaSms(f, { tryb, firma, trybPrzelewu, suma: F.sumaTekst(miesiace[f.miesiac], tryb) }), bezPl);
        const nowePrzychody = nowe.filter((f) => f.rodzaj === 'przychod');
        const noweKoszty = nowe.filter((f) => f.rodzaj === 'koszt');
        const tekstPrzychody = wysylajPrzychody ? nowePrzychody.map(tekstDla(szablonP)).join('\n') : '';
        const tekstKoszty = wysylajKoszty ? noweKoszty.map(tekstDla(szablonK)).join('\n') : '';

        const d = miesiace[biezacy];
        msg.payload = {
          ok: true,
          czas,
          nip,
          firma,
          srodowisko,
          miesiac: biezacy,
          kwoty: tryb,
          typDaty,
          nowe,
          nowePrzychody,
          noweKoszty,
          tekst: [tekstPrzychody, tekstKoszty].filter(Boolean).join('\n'),
          tekstPrzychody,
          tekstKoszty,
          pierwszyOdczyt,
          przychody: d.przychody,
          koszty: d.koszty,
          sumy: d.sumy,
          rozliczenie: F.rozliczenieMiesiaca(d, zaplacone),
          miesiace: Object.fromEntries(doSprawdzenia.map((m) => [m, miesiace[m]])),
          zapytan,
          pobranoFaktur,
        };
        if (metoda === 'cert' && k.cert) msg.payload.certyfikat = opisCertyfikatu(k.cert);

        const godz = godzina(Date.now());
        node.status(
          nowe.length
            ? { fill: 'yellow', shape: 'dot', text: `new: revenue ${nowePrzychody.length}, costs ${noweKoszty.length} · ${godz}` }
            : { fill: 'green', shape: 'dot', text: `ok, nothing new · ${godz}` },
        );
      } catch (err) {
        if (err.status === 429) blokadaDo = Date.now() + Math.max(err.ponowZa || 0, 60) * 1000;
        if (err.status === 401 || err.status === 403) klient = null; // następnym razem pełne logowanie
        const opis = err.status === 429 ? `${err.message} (następna próba po ${godzina(blokadaDo)})` : err.message;
        msg.payload = { ok: false, czas, blad: opis };
        if (err.status) msg.payload.status = err.status;
        ostatni.blad = opis;
        ostatni.czasBledu = czas;
        node.status({ fill: 'red', shape: 'ring', text: opis.slice(0, 60) });
        node.warn(opis);
      } finally {
        trwa = false;
      }

      if (zmienna) {
        try {
          node.context()[zakres].set(zmienna, RED.util.cloneMessage(msg.payload), magazyn);
        } catch (err) {
          node.warn(`Cannot store ${zakres}.${zmienna}: ${err.message}`);
        }
      }

      send(msg);
      done();
    });
  }

  RED.nodes.registerType('afya-ksef', AfyaKsefNode, {
    credentials: {
      token: { type: 'password' },
      cert: { type: 'text' },
      klucz: { type: 'password' },
      hasloKlucza: { type: 'password' },
      hasloStrony: { type: 'password' },
      tokenStrony: { type: 'text' },
    },
  });
};
